const prisma = require('../config/prisma');
const AppError = require('../utils/AppError');
const {
  ACTIVITIES_VISIBLE_TO_OTHERS,
  profileActivitiesVisible,
  canViewActivity,
} = require('../utils/visibility');
const { isBlockedBetween } = require('../utils/blocks');
const { refreshAfterActivity } = require('../services/challenges');
const { workoutTimes, workoutSpan, sameWorkout, LONGEST_WORKOUT_MS } = require('../utils/workoutTimes');

const ACTIVITY_OWNER = {
  user: {
    select: { id: true, firstName: true, lastName: true, avatarUrl: true },
  },
};

async function logActivity(req, res) {
  const {
    title,
    type = 'Run',
    duration,
    distance,
    calories = 0,
    avgPace,
    maxSpeed,
    elevationGain = 0,
    routeData,
    startTime,
    endTime,
    isPublic,
    createPost = false,
    cliqueSessionId,
    clientId,
    avgHeartRate,
  } = req.body;

  // The phone keeps a workout until it hears that it arrived, so one whose
  // answer was lost on the way is sent again. The second copy is answered with
  // the first rather than filed twice.
  const externalId = clientId ? `app:${clientId}` : null;
  const alreadySaved = () =>
    prisma.activity.findUnique({
      where: { userId_externalId: { userId: req.userId, externalId } },
      include: ACTIVITY_OWNER,
    });
  if (externalId) {
    const existing = await alreadySaved();
    if (existing) return res.json({ activity: existing });
  }

  // A clique workout has to belong to a session its athlete is actually in,
  // or anyone could file workouts under someone else's clique.
  if (cliqueSessionId) {
    const session = await prisma.cliqueSession.findUnique({
      where: { id: cliqueSessionId },
      select: { creatorId: true },
    });
    const participant = session
      ? await prisma.cliqueParticipant.findUnique({
          where: { sessionId_userId: { sessionId: cliqueSessionId, userId: req.userId } },
          select: { id: true },
        })
      : null;
    if (!session || (session.creatorId !== req.userId && !participant)) {
      throw new AppError(403, 'You are not part of that clique session');
    }
  }

  // Only the post audience needs the account read at logging time. Whether
  // anyone else sees this workout is decided when it is read, by the owner's
  // profile visibility, so it is stored public unless explicitly made private.
  const owner = createPost
    ? await prisma.user.findUnique({
        where: { id: req.userId },
        select: { defaultPostAudience: true },
      })
    : null;

  const visible = isPublic ?? true;

  // Compute avgPace (min/km) if distance > 0 and not provided
  let computedPace = avgPace;
  if (!computedPace && distance > 0) {
    const distanceKm = distance / 1000;
    const durationMins = duration / 60;
    computedPace = parseFloat((durationMins / distanceKm).toFixed(2));
  }

  const times = workoutTimes({ startTime, endTime, duration });

  let activity;
  try {
    activity = await prisma.activity.create({
      data: {
        userId: req.userId,
        title,
        type,
        duration,
        distance,
        calories,
        avgPace: computedPace,
        avgHeartRate,
        maxSpeed,
        elevationGain,
        routeData,
        ...times,
        isPublic: visible,
        source: cliqueSessionId ? 'CLIQUE' : 'RECORDED',
        cliqueSessionId: cliqueSessionId || null,
        externalId,
      },
      include: ACTIVITY_OWNER,
    });
  } catch (err) {
    // Two copies of the same upload arriving together: the other one won.
    const existing = externalId && err.code === 'P2002' ? await alreadySaved() : null;
    if (!existing) throw err;
    return res.json({ activity: existing });
  }

  await replaceWatchCopy(req.userId, activity);

  await refreshAfterActivity(req.userId);

  // Optionally create a social post for this activity
  if (createPost) {
    const distanceKm = (distance / 1000).toFixed(2);
    const durationMins = Math.round(duration / 60);
    const caption = `Completed a ${distanceKm} km ${type.toLowerCase()} in ${durationMins} mins! 🏃‍♂️⚡`;

    await prisma.post.create({
      data: {
        authorId: req.userId,
        caption,
        type: 'Activity',
        // Follows the athlete's default rather than always going out to
        // everyone. Someone who posts to their Trybes by choice should not be
        // published wider by the share toggle on the recorder.
        audience: owner?.defaultPostAudience || 'EVERYONE',
        activityId: activity.id,
      },
    });
  }

  res.status(201).json({ activity });
}

/**
 * Drops the watch's copy of a workout that has just been saved from the app.
 *
 * The import refuses a workout the app already recorded, but the watch often
 * gets there first: its copy is brought in when the app is opened to press
 * Stop. The app's version is kept, since it has the route, and any post about
 * the watch's copy moves over to it.
 */
async function replaceWatchCopy(userId, activity) {
  const span = workoutSpan(activity);
  const imported = await prisma.activity.findMany({
    where: {
      userId,
      source: 'HEALTH',
      startTime: {
        gte: new Date(span.start - LONGEST_WORKOUT_MS),
        lte: new Date(span.end),
      },
    },
    select: { id: true, startTime: true, endTime: true, duration: true },
  });
  const copies = imported.filter((a) => sameWorkout(workoutSpan(a), span)).map((a) => a.id);
  if (copies.length === 0) return;
  await prisma.$transaction([
    prisma.post.updateMany({
      where: { activityId: { in: copies } },
      data: { activityId: activity.id },
    }),
    prisma.activity.deleteMany({ where: { id: { in: copies } } }),
  ]);
}

/**
 * Files workouts read out of Apple Health or Health Connect.
 *
 * Two kinds of duplicate are refused. The same health-store workout arriving
 * twice is caught by `externalId`. A run recorded in Fitrybe that the watch
 * also wrote to the health store is caught by its times: one that starts
 * within minutes of an app-recorded workout, or mostly overlaps it, is left
 * alone rather than counted again.
 *
 * An imported workout is filed under the time it happened, not the time it was
 * imported, so a Saturday run synced on Monday still lands on Saturday for
 * goals, streaks, the calendar and Trybe leaderboards.
 */
async function importActivities(req, res) {
  const { activities } = req.body;

  const earliest = activities.reduce(
    (min, a) => (a.startTime < min ? a.startTime : min),
    activities[0].startTime
  );

  const [alreadyImported, recorded] = await Promise.all([
    prisma.activity.findMany({
      where: {
        userId: req.userId,
        externalId: { in: activities.map((a) => a.externalId) },
      },
      select: { externalId: true },
    }),
    prisma.activity.findMany({
      where: {
        userId: req.userId,
        source: { in: ['RECORDED', 'CLIQUE'] },
        startTime: { gte: new Date(earliest.getTime() - LONGEST_WORKOUT_MS) },
      },
      select: { startTime: true, endTime: true, duration: true },
    }),
  ]);

  const seen = new Set(alreadyImported.map((a) => a.externalId));
  const recordedSpans = recorded.map(workoutSpan);
  const rows = [];
  let duplicates = 0;

  for (const a of activities) {
    const start = a.startTime.getTime();
    const span = workoutSpan(a);
    const clashesWithRecorded = recordedSpans.some((r) => sameWorkout(r, span));
    if (seen.has(a.externalId) || clashesWithRecorded) {
      duplicates++;
      continue;
    }
    seen.add(a.externalId);

    rows.push({
      userId: req.userId,
      title: a.title,
      type: a.type,
      duration: a.duration,
      distance: a.distance,
      calories: a.calories,
      elevationGain: a.elevationGain ?? 0,
      avgPace:
        a.distance > 0
          ? parseFloat((a.duration / 60 / (a.distance / 1000)).toFixed(2))
          : null,
      startTime: a.startTime,
      endTime: a.endTime || new Date(start + a.duration * 1000),
      isPublic: a.isPublic ?? true,
      source: 'HEALTH',
      externalId: a.externalId,
      sourceName: a.sourceName || null,
      createdAt: a.startTime,
    });
  }

  if (rows.length > 0) {
    await prisma.activity.createMany({ data: rows, skipDuplicates: true });
    await refreshAfterActivity(req.userId);
  }

  res.status(201).json({
    received: activities.length,
    imported: rows.length,
    duplicates,
  });
}

async function listActivities(req, res) {
  const { userId, type, source, cliqueSessionId, cursor, limit } = req.validatedQuery;

  // Asking for no one in particular means asking for yourself. This used to
  // fall through to every athlete's public activities, so the recorder's
  // "recent activities" list showed strangers' workouts.
  const targetUserId = userId || req.userId;
  const isSelf = targetUserId === req.userId;

  if (!isSelf && (await isBlockedBetween(req.userId, targetUserId))) {
    return res.json({ activities: [], nextCursor: null });
  }

  const whereClause = {
    userId: targetUserId,
    // Someone else's list holds only what they let others see, which takes
    // both the workout being public and their profile being visible.
    ...(isSelf ? {} : ACTIVITIES_VISIBLE_TO_OTHERS),
    ...(type ? { type } : {}),
    ...(source ? { source } : {}),
    ...(cliqueSessionId ? { cliqueSessionId } : {}),
  };

  const activities = await prisma.activity.findMany({
    take: limit,
    ...(cursor && { skip: 1, cursor: { id: cursor } }),
    where: whereClause,
    orderBy: { createdAt: 'desc' },
    // Thousands of points for a long run, and a list draws none of them. The
    // full trace comes with the single workout.
    omit: { routeData: true },
    include: {
      ...ACTIVITY_OWNER,
      // Whether it has been posted, so a finished Clique shows "Shared to
      // feed" rather than offering to post the same workout twice.
      ...(cliqueSessionId ? { _count: { select: { posts: true } } } : {}),
    },
  });

  const nextCursor = activities.length === limit ? activities[activities.length - 1].id : null;

  res.json({ activities, nextCursor });
}

async function getActivity(req, res) {
  const activity = await prisma.activity.findUnique({
    where: { id: req.params.activityId },
    include: {
      user: {
        select: { id: true, firstName: true, lastName: true, avatarUrl: true },
      },
    },
  });

  if (!activity) {
    throw new AppError(404, 'Activity not found');
  }

  // Don't confirm that a hidden activity exists to anyone but its owner,
  // whether it is hidden on its own or because its owner hid their profile.
  if (
    !(await canViewActivity(req.userId, activity)) ||
    (await isBlockedBetween(req.userId, activity.userId))
  ) {
    throw new AppError(404, 'Activity not found');
  }

  res.json({ activity });
}

/** How far back the analytics screen's calendars and heatmaps can be scrolled. */
const ANALYTICS_WINDOW_DAYS = 730;

/** The only fields the analytics screen reads off an activity. */
const ANALYTICS_SELECT = {
  id: true,
  type: true,
  title: true,
  duration: true,
  distance: true,
  calories: true,
  avgPace: true,
  createdAt: true,
};

async function getAnalytics(req, res) {
  const { userId } = req.validatedQuery;
  const targetUserId = userId || req.userId;
  const isSelf = targetUserId === req.userId;
  // Your own figures include everything you logged. Another athlete's come
  // from their public workouts, and from nothing at all if they hid their
  // profile, in which case every query below matches no rows and the reply
  // has the same zeroed shape as a brand new account's.
  // A block either way hides them just the same.
  const hidden =
    !isSelf &&
    (!(await profileActivitiesVisible(targetUserId)) ||
      (await isBlockedBetween(req.userId, targetUserId)));
  const scope = {
    userId: targetUserId,
    ...(isSelf ? {} : { isPublic: true }),
    ...(hidden ? { id: { in: [] } } : {}),
  };

  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const windowStart = new Date(
    now.getTime() - ANALYTICS_WINDOW_DAYS * 24 * 60 * 60 * 1000
  );

  const [allTime, weekAgg, activities, perType] = await Promise.all([
    // Totals are summed by the database over every activity ever logged, so
    // they stay right however long the athlete has been training — and no
    // longer disagree with a truncated list.
    prisma.activity.aggregate({
      where: scope,
      _sum: { distance: true, duration: true, calories: true },
      _count: { _all: true },
    }),
    prisma.activity.aggregate({
      where: { ...scope, createdAt: { gte: sevenDaysAgo } },
      _sum: { distance: true, duration: true, calories: true },
      _count: { _all: true },
    }),
    // A date window, not a row count. `slice(0, 365)` meant 365 *activities*,
    // so someone training twice a day ran out of calendar after six months
    // while someone training weekly had seven years of it.
    //
    // `select` matters as much: this used to return every row in full,
    // including routeData. A few months of traced runs made this response
    // several megabytes to draw a screen that reads five fields per activity.
    prisma.activity.findMany({
      where: { ...scope, createdAt: { gte: windowStart } },
      orderBy: { createdAt: 'desc' },
      select: ANALYTICS_SELECT,
    }),
    // Personal bests, all-time and held separately per activity type — a yoga
    // session and a run should not compete for one "longest".
    prisma.activity.groupBy({
      by: ['type'],
      where: scope,
      _max: { distance: true, duration: true, calories: true },
      _min: { avgPace: true },
      _sum: { distance: true, duration: true },
      _count: { _all: true },
    }),
  ]);

  const totalDistanceMeters = allTime._sum.distance || 0;
  const totalDurationSecs = allTime._sum.duration || 0;
  const totalCalories = allTime._sum.calories || 0;
  const totalWorkouts = allTime._count._all;

  const weeklyDistanceKm = parseFloat(
    ((weekAgg._sum.distance || 0) / 1000).toFixed(2)
  );
  const weeklyDurationMins = Math.round((weekAgg._sum.duration || 0) / 60);
  const weeklyCalories = weekAgg._sum.calories || 0;

  const records = perType.map((row) => ({
    type: row.type,
    sessions: row._count._all,
    longestDistanceKm: parseFloat(((row._max.distance || 0) / 1000).toFixed(2)),
    longestDurationSecs: row._max.duration || 0,
    mostCalories: row._max.calories || 0,
    // A null pace means nothing in this type was distance-tracked.
    bestPace: row._min.avgPace,
    totalDistanceKm: parseFloat(((row._sum.distance || 0) / 1000).toFixed(2)),
    totalDurationSecs: row._sum.duration || 0,
  }));

  res.json({
    summary: {
      totalDistanceKm: parseFloat((totalDistanceMeters / 1000).toFixed(2)),
      totalDurationHours: parseFloat((totalDurationSecs / 3600).toFixed(1)),
      totalCalories,
      totalWorkouts,
    },
    // A rolling seven days from now, in UTC — NOT the Monday-to-Sunday week the
    // app's goal rings and health figures use, and not the athlete's timezone
    // either. Kept for older builds; the current app counts its own week from
    // `recentActivities`, which is the only way the two agree on screen.
    weekly: {
      distanceKm: weeklyDistanceKm,
      durationMins: weeklyDurationMins,
      calories: weeklyCalories,
      workoutCount: weekAgg._count._all,
    },
    // Two years of activity, trimmed to the fields the screen reads. Keeps the
    // existing key so the calendar, heatmap, breakdown and trends carry on
    // working unchanged.
    recentActivities: activities,
    windowDays: ANALYTICS_WINDOW_DAYS,
    // All-time bests per activity type. Unlike the list above these are never
    // truncated, so a record cannot vanish once it ages out of the window.
    records,
  });
}

async function deleteActivity(req, res) {
  const activity = await prisma.activity.findUnique({ where: { id: req.params.activityId } });
  if (!activity) {
    throw new AppError(404, 'Activity not found');
  }
  if (activity.userId !== req.userId) {
    throw new AppError(403, 'You can only delete your own activities');
  }

  await prisma.activity.delete({ where: { id: activity.id } });
  await refreshAfterActivity(req.userId);
  res.status(204).send();
}

module.exports = {
  logActivity,
  importActivities,
  listActivities,
  getActivity,
  getAnalytics,
  deleteActivity,
};
