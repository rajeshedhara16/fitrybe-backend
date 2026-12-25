const { Prisma } = require('@prisma/client');
const prisma = require('../config/prisma');
const { createNotification } = require('../utils/notify');
const { DAY_MS, dayBoundaries, resultsFinalAt, computeProgress, isFinal } = require('./challengeProgress');

/**
 * Keeps every athlete's place in their challenges up to date, and puts out a
 * fresh set of official challenges each month.
 *
 * Progress is always worked out again from the workouts themselves rather than
 * added to, so deleting one takes it back and a watch that syncs late still
 * counts. The result is stored on the participant row, which is what lets a
 * leaderboard of thousands be read with one indexed query.
 */

// ── Progress ────────────────────────────────────────────────────────────────

/** The oldest last day a challenge can have and still be open to changes. */
function openSince(now) {
  // resultsFinalAt(endsOn) > now, solved for endsOn.
  const offset = resultsFinalAt(new Date(0)).getTime();
  return new Date(now.getTime() - offset);
}

/**
 * Works out one athlete's progress in every challenge of theirs that is still
 * open, and tells them about any they have just completed.
 *
 * Returns a map from challenge id to their progress.
 */
async function recomputeFor(userId, { now = new Date(), notify = true } = {}) {
  const open = { userId, challenge: { endsOn: { gt: openSince(now) } } };
  // Most athletes at most times are in no challenge, so logging a workout
  // should not open a transaction to find that out.
  if ((await prisma.challengeParticipant.count({ where: open })) === 0) return new Map();

  const { progress, completed } = await prisma.$transaction(
    async (tx) => {
      // One at a time per athlete. Two workouts landing together would
      // otherwise each work from a list missing the other, and the older
      // answer could be written last.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`challenges:${userId}`}, 0))`;

      const rows = await tx.challengeParticipant.findMany({
        where: open,
        include: { challenge: true },
      });
      const windows = rows.map((r) => dayBoundaries(r.challenge.startsOn, r.dayOffsets));
      const activities =
        rows.length === 0
          ? []
          : await tx.activity.findMany({
              where: {
                userId,
                createdAt: {
                  gte: new Date(Math.min(...windows.map((w) => w[0]))),
                  lt: new Date(Math.max(...windows.map((w) => w[w.length - 1]))),
                },
              },
              select: { type: true, distance: true, duration: true, createdAt: true },
            });

      const progress = new Map();
      const completed = [];
      for (const row of rows) {
        const result = computeProgress(row.challenge, row.dayOffsets, activities, now);
        progress.set(row.challengeId, result);

        const justCompleted = result.completedAt !== null && row.congratulatedAt === null;
        const same =
          row.value === result.value &&
          sameInstant(row.reachedAt, result.reachedAt) &&
          sameInstant(row.completedAt, result.completedAt);
        if (same && !justCompleted) continue;

        await tx.challengeParticipant.update({
          where: { id: row.id },
          data: {
            value: result.value,
            reachedAt: result.reachedAt,
            completedAt: result.completedAt,
            // Kept even if the workout is deleted afterwards, so earning it
            // again does not congratulate them twice.
            ...(justCompleted ? { congratulatedAt: now } : {}),
          },
        });
        if (justCompleted) completed.push(row.challenge);
      }
      return { progress, completed };
    },
    { maxWait: 10000, timeout: 15000 }
  );

  if (notify) {
    for (const challenge of completed) {
      await createNotification({
        recipientId: userId,
        type: 'CHALLENGE',
        title: 'Challenge completed',
        body: `You finished "${challenge.title}". See where you stand.`,
        entityId: challenge.id,
      });
    }
  }
  return progress;
}

const sameInstant = (a, b) => (a ? a.getTime() : null) === (b ? b.getTime() : null);

/**
 * Same, for a request that was about something else. Saving a workout must
 * never fail because of a challenge, and the next read works it out again.
 */
async function refreshAfterActivity(userId) {
  try {
    await recomputeFor(userId);
  } catch (err) {
    console.error(`[challenges] could not update progress: ${err.message}`);
  }
}

// ── Ranking ─────────────────────────────────────────────────────────────────

/**
 * One order everywhere: most first, then whoever got there first. The id only
 * ever decides an exact tie, so two people never swap places between reads.
 */
const RANKING = [{ value: 'desc' }, { reachedAt: 'asc' }, { id: 'asc' }];

/**
 * The athlete's place in each of these challenges, for those they have made any
 * progress in. Nobody is "third" for having done nothing.
 */
async function ranksFor(userId, challengeIds) {
  if (challengeIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw`
    SELECT me."challengeId" AS id,
           (1 + COUNT(o."id"))::int AS rank
    FROM "ChallengeParticipant" me
    LEFT JOIN "ChallengeParticipant" o
      ON o."challengeId" = me."challengeId"
     AND (o."value" > me."value"
          OR (o."value" = me."value"
              AND (o."reachedAt" < me."reachedAt"
                   OR (o."reachedAt" = me."reachedAt" AND o."id" < me."id"))))
    WHERE me."userId" = ${userId}
      AND me."value" > 0
      AND me."challengeId" IN (${Prisma.join(challengeIds)})
    GROUP BY me."challengeId"`;
  return new Map(rows.map((r) => [r.id, r.rank]));
}

/**
 * What the challenge badges are earned from.
 *
 * Places only count once results are final, and only against enough people for
 * the place to mean something: a podium needs somebody to have missed it, and a
 * win needs somebody to have beaten.
 */
async function statsFor(userId, now = new Date()) {
  const mine = await prisma.challengeParticipant.findMany({
    where: { userId },
    select: {
      challengeId: true,
      value: true,
      completedAt: true,
      challenge: {
        select: { endsOn: true, trybeId: true, _count: { select: { participants: true } } },
      },
    },
  });

  const placed = mine
    .filter((p) => p.value > 0 && isFinal(p.challenge, now))
    .map((p) => p.challengeId);
  const [ranks, rivals] = await Promise.all([
    ranksFor(userId, placed),
    placed.length === 0
      ? []
      : prisma.challengeParticipant.groupBy({
          by: ['challengeId'],
          where: { challengeId: { in: placed }, value: { gt: 0 } },
          _count: { _all: true },
        }),
  ]);
  const active = new Map(rivals.map((r) => [r.challengeId, r._count._all]));

  const completed = mine.filter((p) => p.completedAt);
  return {
    joined: mine.length,
    completed: completed.length,
    podiums: placed.filter((id) => ranks.get(id) <= 3 && active.get(id) > 3).length,
    wins: placed.filter((id) => ranks.get(id) === 1 && active.get(id) > 1).length,
    // The biggest Trybe challenge they have completed, by people in it.
    largestGroupCompleted: completed
      .filter((p) => p.challenge.trybeId)
      .reduce((max, p) => Math.max(max, p.challenge._count.participants), 0),
  };
}

// ── Official challenges ─────────────────────────────────────────────────────

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** How long before a month starts its challenges can be seen and joined. */
const PUBLISH_AHEAD_MS = 7 * DAY_MS;

/**
 * A month already this far gone gets no set of its own. It would only offer
 * goals there is no longer time to reach.
 */
const LATEST_START_DAY = 10;

/** One month's official set. The key is what stops it being made twice. */
function officialSetFor(year, month) {
  const name = MONTHS[month];
  const prefix = `${year}-${String(month + 1).padStart(2, '0')}`;
  const dates = {
    startsOn: new Date(Date.UTC(year, month, 1)),
    endsOn: new Date(Date.UTC(year, month + 1, 0)),
  };
  return [
    {
      officialKey: `${prefix}:run`,
      title: `${name} Run`,
      description: 'Cover the distance over the month, at whatever pace and in as many runs as you like.',
      metric: 'DISTANCE',
      activityType: 'Running',
      target: 50 * 1000,
      ...dates,
    },
    {
      officialKey: `${prefix}:active-time`,
      title: `${name} Active Time`,
      description: 'Every kind of workout counts. A little most days gets you there.',
      metric: 'ACTIVE_TIME',
      activityType: null,
      target: 600 * 60,
      ...dates,
    },
    {
      officialKey: `${prefix}:workouts`,
      title: `${name} Workouts`,
      description: 'Three workouts a week, all month. Any activity counts.',
      metric: 'WORKOUTS',
      activityType: null,
      target: 12,
      ...dates,
    },
    {
      officialKey: `${prefix}:streak`,
      title: `${name} Streak`,
      description: 'Work out every day for a full week, starting any day of the month.',
      metric: 'STREAK',
      activityType: null,
      target: 7,
      ...dates,
    },
  ];
}

/**
 * Makes sure this month's official challenges exist, and next month's once it
 * is close. Safe to run as often as anything likes, and from two servers at
 * once: the unique key means a second attempt adds nothing.
 */
async function ensureOfficialChallenges(now = new Date()) {
  const wanted = [];
  if (now.getUTCDate() <= LATEST_START_DAY) {
    wanted.push(...officialSetFor(now.getUTCFullYear(), now.getUTCMonth()));
  }
  const ahead = new Date(now.getTime() + PUBLISH_AHEAD_MS);
  if (ahead.getUTCMonth() !== now.getUTCMonth()) {
    wanted.push(...officialSetFor(ahead.getUTCFullYear(), ahead.getUTCMonth()));
  }
  if (wanted.length === 0) return 0;
  const { count } = await prisma.challenge.createMany({ data: wanted, skipDuplicates: true });
  if (count > 0) console.log(`[challenges] published ${count} official challenge(s)`);
  return count;
}

const PUBLISH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const REQUEST_PUBLISH_MIN_GAP_MS = 60 * 60 * 1000;
let lastPublishAt = 0;

/**
 * Publishes before a request reads the list, at most once an hour, so a server
 * that has only just started never shows an empty month. Never fails the request.
 */
async function publishIfDue() {
  if (Date.now() - lastPublishAt < REQUEST_PUBLISH_MIN_GAP_MS) return;
  lastPublishAt = Date.now();
  try {
    await ensureOfficialChallenges();
  } catch (err) {
    lastPublishAt = 0;
    console.error(`[challenges] could not publish official challenges: ${err.message}`);
  }
}

/** Starts publishing. Called once, from the server's entry point. */
function startOfficialChallenges() {
  const tick = () => {
    ensureOfficialChallenges().catch((err) =>
      console.error(`[challenges] could not publish official challenges: ${err.message}`)
    );
  };
  setTimeout(tick, 10 * 1000).unref();
  setInterval(tick, PUBLISH_INTERVAL_MS).unref();
}

module.exports = {
  RANKING,
  openSince,
  recomputeFor,
  refreshAfterActivity,
  ranksFor,
  statsFor,
  officialSetFor,
  ensureOfficialChallenges,
  publishIfDue,
  startOfficialChallenges,
};
