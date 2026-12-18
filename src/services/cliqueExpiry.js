const prisma = require('../config/prisma');
const { emitToClique } = require('../sockets');

/**
 * Tidies up Clique sessions that were abandoned.
 *
 * Nothing else ends a session nobody finishes: a lobby that never started sat
 * as UPCOMING forever, and a run where everyone closed the app stayed LIVE on
 * every member's screen the next day. Three rules settle them:
 *
 * - A session that never started is deleted once it is well past its
 *   scheduled time. Nothing was recorded in it, so there is nothing to keep,
 *   and an invite to it then reads as expired in the notifications list.
 * - A live session with nobody still running is closed straight away. That is
 *   normally done by the last athlete to finish, but two finishing at the same
 *   moment can each see the other still running and leave it open.
 * - A live session that has run for longer than a phone will hold on to an
 *   unfinished workout is closed, keeping whatever each athlete last reported.
 *   The limit matches the app's own, so the server never ends a workout a phone
 *   could still bring back after being restarted.
 */

/** How long after its scheduled time a session that never started is kept. */
const UPCOMING_EXPIRY_MS = 4 * 60 * 60 * 1000;

/** The longest a session may stay live. Matches LiveSession.staleAfter. */
const LIVE_EXPIRY_MS = 12 * 60 * 60 * 1000;

/**
 * How long a newly started session is left alone before "nobody is running"
 * is taken to mean it is over. Starting moves everyone to ACTIVE in one
 * transaction, but a late joiner or a slow phone should not be raced.
 */
const LIVE_SETTLE_MS = 10 * 60 * 1000;

/**
 * How long after a session closes an athlete who never pressed finish is left
 * before their row is settled on what they last reported. Their phone finishes
 * them itself within seconds of hearing the session closed; this is for the
 * phone that was dead or offline when it did.
 */
const STRAGGLER_SETTLE_MS = 30 * 60 * 1000;

/** How often the background sweep runs. */
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/** The least time between sweeps run on behalf of a request. */
const REQUEST_SWEEP_MIN_GAP_MS = 60 * 1000;

/**
 * Runs the three rules once. Returns what it did, for the tests and the log.
 * `now` is injectable so the tests do not have to wait hours.
 */
async function sweep(now = new Date()) {
  const nowMs = now.getTime();

  // ── Never started ────────────────────────────────────────────────────
  const expiredLobbies = await prisma.cliqueSession.findMany({
    where: {
      status: 'UPCOMING',
      startedAt: null,
      scheduledAt: { lt: new Date(nowMs - UPCOMING_EXPIRY_MS) },
    },
    select: { id: true },
  });
  const deletedIds = expiredLobbies.map((s) => s.id);
  if (deletedIds.length) {
    await prisma.cliqueSession.deleteMany({ where: { id: { in: deletedIds } } });
    // Anyone still sitting in the lobby is told it is gone.
    for (const id of deletedIds) {
      emitToClique(id, 'clique:status_updated', { sessionId: id, status: 'CANCELLED' });
    }
  }

  // ── Live, but over ───────────────────────────────────────────────────
  const live = await prisma.cliqueSession.findMany({
    where: { status: 'LIVE' },
    select: {
      id: true,
      startedAt: true,
      scheduledAt: true,
      endedAt: true,
      _count: { select: { participants: { where: { status: 'ACTIVE' } } } },
    },
  });

  const closedIds = [];
  for (const session of live) {
    // A session that went live without a start time recorded is aged from
    // when it was due, so it cannot escape the limit.
    const started = (session.startedAt || session.scheduledAt).getTime();
    const age = nowMs - started;
    const stillRunning = session._count.participants;

    const overrun = age > LIVE_EXPIRY_MS;
    const empty = stillRunning === 0 && age > LIVE_SETTLE_MS;
    if (!overrun && !empty) continue;

    // Conditional on still being LIVE, so a sweep racing the last athlete's
    // own finish closes it once rather than twice.
    const closed = await prisma.$transaction(async (tx) => {
      const { count } = await tx.cliqueSession.updateMany({
        where: { id: session.id, status: 'LIVE' },
        data: { status: 'COMPLETED', endedAt: session.endedAt || now },
      });
      if (!count) return false;
      // Whoever never pressed finish keeps what they last reported, which the
      // socket has been writing to their row throughout the run.
      await tx.cliqueParticipant.updateMany({
        where: { sessionId: session.id, status: { in: ['ACTIVE', 'JOINED'] } },
        data: { status: 'COMPLETED', isReady: false },
      });
      return true;
    });
    if (!closed) continue;

    closedIds.push(session.id);
    emitToClique(session.id, 'clique:status_updated', {
      sessionId: session.id,
      status: 'COMPLETED',
    });
  }

  // ── Closed, with someone who never finished ──────────────────────────
  // Meeting the goal closes a session while others are still out, and each of
  // them finishes on their own. One whose phone never did would otherwise be
  // left out of the completed results for good.
  const { count: settled } = await prisma.cliqueParticipant.updateMany({
    where: {
      status: 'ACTIVE',
      session: {
        status: 'COMPLETED',
        endedAt: { lt: new Date(nowMs - STRAGGLER_SETTLE_MS) },
      },
    },
    data: { status: 'COMPLETED', isReady: false },
  });

  if (deletedIds.length || closedIds.length || settled) {
    console.log(
      `[cliques] expired ${deletedIds.length} unstarted, closed ${closedIds.length} abandoned, ` +
        `settled ${settled} unfinished`
    );
  }
  return { deleted: deletedIds, closed: closedIds, settled };
}

let lastSweepAt = 0;
let running = null;

/**
 * Sweeps before a request reads sessions, at most once a minute. The timer
 * alone would leave a stale session showing for up to its interval; this means
 * a list is right the moment it is asked for. Never fails the request.
 */
async function sweepIfDue() {
  if (running) return running;
  if (Date.now() - lastSweepAt < REQUEST_SWEEP_MIN_GAP_MS) return null;
  lastSweepAt = Date.now();
  running = sweep()
    .catch((err) => {
      console.error(`[cliques] sweep failed: ${err.message}`);
      return null;
    })
    .finally(() => {
      running = null;
    });
  return running;
}

/** Starts the background sweep. Called once, from the server's entry point. */
function startSweeper() {
  const tick = () => {
    lastSweepAt = Date.now();
    sweep().catch((err) => console.error(`[cliques] sweep failed: ${err.message}`));
  };
  // Shortly after boot, so a restart clears anything that went stale while
  // the server was down, without competing with startup itself.
  setTimeout(tick, 30 * 1000).unref();
  setInterval(tick, SWEEP_INTERVAL_MS).unref();
}

module.exports = {
  sweep,
  sweepIfDue,
  startSweeper,
  UPCOMING_EXPIRY_MS,
  LIVE_EXPIRY_MS,
  LIVE_SETTLE_MS,
  STRAGGLER_SETTLE_MS,
};
