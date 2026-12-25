/** Overlapping workouts that start this close together are one session. */
const START_WINDOW_MS = 5 * 60 * 1000;

/** Longer than any one workout. How far back an overlapping one could start. */
const LONGEST_WORKOUT_MS = 24 * 60 * 60 * 1000;

/** A workout kept on a phone with no signal can arrive this much later. */
const LATEST_UPLOAD_MS = 60 * 24 * 60 * 60 * 1000;

/**
 * When a workout sent by the app happened: its start, its end, and the moment
 * it is filed under, which is when it finished.
 *
 * Builds that send no times save the moment the workout ends, so it is dated
 * back by its length. The finish time used to be stored as the start, which is
 * why a watch's copy of the same run never matched it.
 *
 * A phone whose clock is wrong could file a workout tomorrow or years ago. Its
 * end is then taken as now, keeping the length it reported.
 */
function workoutTimes({ startTime, endTime, duration }, now = new Date()) {
  const length = duration * 1000;
  if (!endTime) {
    return {
      startTime: startTime || new Date(now.getTime() - length),
      endTime: startTime ? undefined : now,
      createdAt: now,
    };
  }
  const span =
    startTime && startTime <= endTime
      ? Math.min(Math.max(endTime - startTime, length), LONGEST_WORKOUT_MS)
      : length;
  const believable = endTime <= now && now - endTime <= LATEST_UPLOAD_MS;
  const end = believable ? endTime : now;
  return { startTime: new Date(end.getTime() - span), endTime: end, createdAt: end };
}

/** A saved workout's start and end in milliseconds. */
function workoutSpan({ startTime, endTime, duration }) {
  const start = new Date(startTime).getTime();
  return { start, end: endTime ? new Date(endTime).getTime() : start + duration * 1000 };
}

/**
 * Whether two workouts are one session recorded twice: they overlap,
 * and either start within minutes of each other or share at least half of the
 * longer one. The longer one, so that a short run recorded in the middle of a
 * day's hike does not swallow the hike.
 */
function sameWorkout(a, b) {
  const shared = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  if (shared <= 0) return false;
  if (Math.abs(a.start - b.start) <= START_WINDOW_MS) return true;
  return shared >= Math.max(a.end - a.start, b.end - b.start) / 2;
}

module.exports = { workoutTimes, workoutSpan, sameWorkout, LONGEST_WORKOUT_MS };
