const prisma = require('../config/prisma');
const AppError = require('../utils/AppError');
const { blockedUserIds } = require('../utils/blocks');
const { MANAGERS, EVERY_ROLE, loadTrybe, requireRole, notifyTrybeMembers } = require('./trybeController');
const {
  RANKING,
  recomputeFor,
  ranksFor,
  publishIfDue,
} = require('../services/challenges');
const {
  DISTANCE_FAMILIES,
  DAY_MS,
  dayCount,
  dayBoundaries,
  validDayOffsets,
  mergeDayOffsets,
  resultsFinalAt,
  isFinal,
} = require('../services/challengeProgress');
const { MAX_DAYS } = require('../validators/challengeValidators');

/** How many places a leaderboard shows. The caller's own is always added. */
const LEADERBOARD_SIZE = 100;
/** Challenges one Trybe can have on the go. */
const MAX_OPEN_PER_TRYBE = 10;
const MAX_START_AHEAD_DAYS = 180;

const CHALLENGE_INCLUDE = {
  trybe: { select: { id: true, name: true, imageUrl: true } },
  _count: { select: { participants: true } },
};

const dateOnly = (date) => date.toISOString().slice(0, 10);

/** Midnight UTC at the start of the day it is now, in UTC. */
function utcToday(now) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function serializeChallenge(challenge, { role, mine, rank, progress, now }) {
  const window = mine ? dayBoundaries(challenge.startsOn, mine.dayOffsets) : null;
  return {
    id: challenge.id,
    title: challenge.title,
    description: challenge.description,
    metric: challenge.metric,
    activityType: challenge.activityType,
    target: challenge.target,
    startsOn: dateOnly(challenge.startsOn),
    endsOn: dateOnly(challenge.endsOn),
    isOfficial: challenge.trybeId === null,
    trybe: challenge.trybe,
    participantCount: challenge._count.participants,
    resultsFinalAt: resultsFinalAt(challenge.endsOn),
    isFinal: isFinal(challenge, now),
    canManage: challenge.trybeId !== null && MANAGERS.includes(role),
    // Joining a Trybe's challenge takes being in the Trybe.
    canJoin: challenge.trybeId === null || EVERY_ROLE.includes(role),
    me: mine
      ? {
          value: progress ? progress.value : mine.value,
          completedAt: progress ? progress.completedAt : mine.completedAt,
          currentStreak: progress ? progress.currentStreak : 0,
          activeToday: progress ? progress.activeToday : false,
          rank: rank ?? null,
          joinedAt: mine.joinedAt,
          startsAt: new Date(window[0]),
          endsAt: new Date(window[window.length - 1]),
          dayOffsets: mine.dayOffsets,
        }
      : null,
  };
}

/** Turns challenge rows into what the app draws, with the caller's own place. */
async function present(challenges, userId, { now, progress, roles }) {
  const ids = challenges.map((c) => c.id);
  const [mine, ranks] = await Promise.all([
    prisma.challengeParticipant.findMany({ where: { userId, challengeId: { in: ids } } }),
    ranksFor(userId, ids),
  ]);
  const mineById = new Map(mine.map((m) => [m.challengeId, m]));
  return challenges.map((c) =>
    serializeChallenge(c, {
      now,
      role: c.trybeId ? roles.get(c.trybeId) : null,
      mine: mineById.get(c.id),
      rank: ranks.get(c.id),
      progress: progress.get(c.id),
    })
  );
}

/** The caller's role in each of these Trybes. */
async function rolesIn(trybeIds, userId) {
  if (trybeIds.length === 0) return new Map();
  const rows = await prisma.trybeMember.findMany({
    where: { userId, trybeId: { in: trybeIds } },
    select: { trybeId: true, role: true },
  });
  return new Map(rows.map((r) => [r.trybeId, r.role]));
}

/**
 * Everything the caller can take part in or has finished: the official
 * challenges, those of their Trybes, and their own past ones. With `trybeId`,
 * that Trybe's challenges and nothing else.
 */
async function listChallenges(req, res) {
  const { trybeId } = req.validatedQuery;
  const now = new Date();
  await publishIfDue();

  if (trybeId) await loadTrybe(trybeId, req.userId);
  const progress = await recomputeFor(req.userId, { now });

  const inMyTrybes = { trybe: { members: { some: { userId: req.userId } } } };
  // Yesterday in UTC is still today somewhere.
  const stillRunning = { endsOn: { gte: new Date(utcToday(now).getTime() - DAY_MS) } };
  const over = { endsOn: { lt: new Date(utcToday(now).getTime() - DAY_MS) } };

  const [current, past] = await Promise.all([
    prisma.challenge.findMany({
      where: {
        ...stillRunning,
        ...(trybeId ? { trybeId } : { OR: [{ trybeId: null }, inMyTrybes] }),
      },
      orderBy: [{ endsOn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      take: 100,
      include: CHALLENGE_INCLUDE,
    }),
    prisma.challenge.findMany({
      where: {
        ...over,
        ...(trybeId
          ? { trybeId }
          : {
              participants: { some: { userId: req.userId } },
              OR: [{ trybeId: null }, inMyTrybes, { trybe: { isPublic: true } }],
            }),
      },
      orderBy: [{ endsOn: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
      take: 30,
      include: CHALLENGE_INCLUDE,
    }),
  ]);

  const challenges = [...current, ...past];
  const roles = await rolesIn(
    [...new Set(challenges.map((c) => c.trybeId).filter(Boolean))],
    req.userId
  );
  res.json({ challenges: await present(challenges, req.userId, { now, progress, roles }) });
}

/** The challenge and the caller's role, or a 404 if they may not see it. */
async function loadChallenge(challengeId, userId) {
  const challenge = await prisma.challenge.findUnique({
    where: { id: challengeId },
    include: CHALLENGE_INCLUDE,
  });
  if (!challenge) throw new AppError(404, 'Challenge not found');
  if (challenge.trybeId === null) return { challenge, role: null, trybe: null };
  try {
    const ctx = await loadTrybe(challenge.trybeId, userId);
    return { challenge, role: ctx.role, trybe: ctx.trybe };
  } catch (err) {
    // Naming the Trybe here would confirm a private one exists.
    if (err.statusCode === 404) throw new AppError(404, 'Challenge not found');
    throw err;
  }
}

function leaderboardRow(row, rank, viewerId, hidden) {
  const isMe = row.userId === viewerId;
  // Hiding a workout history hides the name here too, and a block hides both
  // people from each other. The place stays, so everybody still sees the same
  // ranking.
  const isPrivate = !isMe && (!row.user.activitiesVisible || hidden.has(row.userId));
  const name = `${row.user.firstName || ''} ${row.user.lastName || ''}`.trim();
  return {
    rank: row.value > 0 ? rank : null,
    value: row.value,
    completed: row.completedAt !== null,
    isMe,
    isPrivate,
    userId: isPrivate ? null : row.userId,
    name: isPrivate ? null : name || 'Athlete',
    avatarUrl: isPrivate ? null : row.user.avatarUrl,
  };
}

/** One challenge with its leaderboard, as the detail screen shows it. */
async function challengeDetail(challengeId, userId, { notify = true } = {}) {
  const now = new Date();
  const { role } = await loadChallenge(challengeId, userId);
  const progress = await recomputeFor(userId, { now, notify });

  // Read after the caller's own progress is brought up to date, so their place
  // and the list below it agree.
  const [challenge, rows, blocked] = await Promise.all([
    prisma.challenge.findUnique({ where: { id: challengeId }, include: CHALLENGE_INCLUDE }),
    prisma.challengeParticipant.findMany({
      where: { challengeId },
      orderBy: RANKING,
      take: LEADERBOARD_SIZE,
      include: {
        user: {
          select: { firstName: true, lastName: true, avatarUrl: true, activitiesVisible: true },
        },
      },
    }),
    blockedUserIds(userId),
  ]);
  if (!challenge) throw new AppError(404, 'Challenge not found');

  const [serialized] = await present([challenge], userId, {
    now,
    progress,
    roles: new Map([[challenge.trybeId, role]]),
  });
  const hidden = new Set(blocked);
  return {
    challenge: serialized,
    leaderboard: rows.map((row, i) => leaderboardRow(row, i + 1, userId, hidden)),
  };
}

async function getChallenge(req, res) {
  res.json(await challengeDetail(req.params.challengeId, req.userId));
}

/** What a target may be, given what is measured and for how long. */
function checkTarget({ metric, activityType, target }, days) {
  if (metric === 'DISTANCE') {
    if (activityType && !DISTANCE_FAMILIES.includes(activityType)) {
      throw new AppError(400, `${activityType} is not measured in distance`);
    }
    if (target < 100 || target > 10000 * 1000) {
      throw new AppError(400, 'Pick a distance between 0.1 and 10,000 km');
    }
  } else if (metric === 'ACTIVE_TIME') {
    if (target < 60) throw new AppError(400, 'Pick at least one minute');
    if (target > days * 24 * 60 * 60) {
      throw new AppError(400, 'That is more time than the challenge has');
    }
  } else if (metric === 'WORKOUTS') {
    if (target > 1000) throw new AppError(400, 'Pick 1,000 workouts or fewer');
  } else {
    if (target < 2) throw new AppError(400, 'A streak needs at least 2 days');
    if (target > days) {
      throw new AppError(400, 'The streak is longer than the challenge');
    }
  }
}

/**
 * Starts a challenge in a Trybe and tells every member who has not muted it.
 * Whoever makes one is in it, the same as organising an event.
 */
async function createChallenge(req, res) {
  const { trybeId, title, description, metric, activityType, target, startsOn, endsOn, dayOffsets } =
    req.body;
  const ctx = await loadTrybe(trybeId, req.userId);
  requireRole(ctx, MANAGERS, 'Only the creator and captains can start a challenge');

  const now = new Date();
  const today = utcToday(now).getTime();
  const days = dayCount(startsOn, endsOn);
  if (days < 1) throw new AppError(400, 'A challenge has to end after it starts');
  if (days > MAX_DAYS) throw new AppError(400, `A challenge can run for up to ${MAX_DAYS} days`);
  if (startsOn.getTime() > today + MAX_START_AHEAD_DAYS * DAY_MS) {
    throw new AppError(400, 'Pick a start date within the next six months');
  }
  if (!validDayOffsets(startsOn, endsOn, dayOffsets)) {
    throw new AppError(400, 'Those dates could not be read. Check your phone’s date and time.');
  }
  // Judged by the creator's own clock: their first day has to be today or later.
  if (dayBoundaries(startsOn, dayOffsets)[1] <= now.getTime()) {
    throw new AppError(400, 'A challenge has to start today or later');
  }
  checkTarget({ metric, activityType, target }, days);

  const running = await prisma.challenge.count({
    where: { trybeId, endsOn: { gte: new Date(today - DAY_MS) } },
  });
  if (running >= MAX_OPEN_PER_TRYBE) {
    throw new AppError(
      400,
      `A Trybe can have ${MAX_OPEN_PER_TRYBE} challenges at once. Wait for one to end or delete one.`
    );
  }

  const challenge = await prisma.challenge.create({
    data: {
      trybeId,
      creatorId: req.userId,
      title,
      description: description || null,
      metric,
      activityType: activityType || null,
      target,
      startsOn,
      endsOn,
      participants: { create: { userId: req.userId, dayOffsets } },
    },
  });

  await notifyTrybeMembers(ctx.trybe, req.userId, {
    type: 'CHALLENGE',
    title: ctx.trybe.name,
    body: `started a challenge: "${title}".`,
    entityId: challenge.id,
  });

  res.status(201).json(await challengeDetail(challenge.id, req.userId));
}

/** Loads a challenge the caller may change, or refuses. */
async function loadManaged(req) {
  const ctx = await loadChallenge(req.params.challengeId, req.userId);
  if (ctx.challenge.trybeId === null) {
    throw new AppError(403, 'Official challenges cannot be changed');
  }
  requireRole(ctx, MANAGERS, 'Only the creator and captains can change this challenge');
  return ctx.challenge;
}

async function updateChallenge(req, res) {
  const challenge = await loadManaged(req);
  const { title, description } = req.body;
  await prisma.challenge.update({
    where: { id: challenge.id },
    data: {
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description: description || null } : {}),
    },
  });
  res.json(await challengeDetail(challenge.id, req.userId));
}

async function deleteChallenge(req, res) {
  const challenge = await loadManaged(req);
  await prisma.$transaction([
    // Notices about it would otherwise open onto nothing.
    prisma.notification.deleteMany({ where: { type: 'CHALLENGE', entityId: challenge.id } }),
    prisma.challenge.delete({ where: { id: challenge.id } }),
  ]);
  res.status(204).send();
}

/**
 * Joining. Workouts already done since the challenge began count, so nobody is
 * worse off for noticing it late.
 */
async function joinChallenge(req, res) {
  const { challenge, role } = await loadChallenge(req.params.challengeId, req.userId);
  if (challenge.trybeId !== null) {
    requireRole({ role }, EVERY_ROLE, 'Join this Trybe to take part in its challenges');
  }
  const { dayOffsets } = req.body;
  if (!validDayOffsets(challenge.startsOn, challenge.endsOn, dayOffsets)) {
    throw new AppError(400, 'Could not join. Check your phone’s date and time, then try again.');
  }
  const window = dayBoundaries(challenge.startsOn, dayOffsets);
  if (window[window.length - 1] <= Date.now()) {
    throw new AppError(400, 'This challenge has ended');
  }

  // Joining twice, from a double tap or two phones, changes nothing.
  await prisma.challengeParticipant.createMany({
    data: [{ challengeId: challenge.id, userId: req.userId, dayOffsets }],
    skipDuplicates: true,
  });
  // They are looking at the result already; no need to notify them of it.
  res.status(201).json(await challengeDetail(challenge.id, req.userId, { notify: false }));
}

/** Leaving, up to the end. Afterwards the result stands. */
async function leaveChallenge(req, res) {
  const { challenge } = await loadChallenge(req.params.challengeId, req.userId);
  const mine = await prisma.challengeParticipant.findUnique({
    where: { challengeId_userId: { challengeId: challenge.id, userId: req.userId } },
  });
  if (mine) {
    const window = dayBoundaries(challenge.startsOn, mine.dayOffsets);
    if (window[window.length - 1] <= Date.now()) {
      throw new AppError(400, 'This challenge has ended, so your result stays');
    }
    await prisma.challengeParticipant.deleteMany({ where: { id: mine.id } });
  }
  res.json(await challengeDetail(challenge.id, req.userId));
}

/**
 * Moves the days still to come to the timezone the athlete is in now. Offsets
 * that no longer make sense are ignored rather than refused: the challenge
 * simply carries on by the clock it had.
 */
async function updateTimezone(req, res) {
  const { challenge } = await loadChallenge(req.params.challengeId, req.userId);
  const now = new Date();
  const mine = await prisma.challengeParticipant.findUnique({
    where: { challengeId_userId: { challengeId: challenge.id, userId: req.userId } },
  });
  if (!mine) throw new AppError(404, 'You are not in this challenge');

  if (validDayOffsets(challenge.startsOn, challenge.endsOn, req.body.dayOffsets)) {
    const merged = mergeDayOffsets(challenge.startsOn, mine.dayOffsets, req.body.dayOffsets, now);
    if (validDayOffsets(challenge.startsOn, challenge.endsOn, merged)) {
      await prisma.challengeParticipant.updateMany({
        where: { id: mine.id },
        data: { dayOffsets: merged },
      });
    }
  }
  res.json(await challengeDetail(challenge.id, req.userId));
}

module.exports = {
  listChallenges,
  getChallenge,
  createChallenge,
  updateChallenge,
  deleteChallenge,
  joinChallenge,
  leaveChallenge,
  updateTimezone,
};
