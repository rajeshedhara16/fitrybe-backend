/**
 * The rules of a challenge: which workouts count, on which day, and how far
 * along they put somebody. Nothing here touches the database, so every rule can
 * be tested with plain values.
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Offsets run from UTC-12 to UTC+14. */
const MIN_OFFSET = -12 * 60;
const MAX_OFFSET = 14 * 60;

/** A workout has to last this long to count as one, or towards a streak. */
const MIN_WORKOUT_SECONDS = 5 * 60;

/** Nobody trains for longer than this in one go; a longer row is a stuck timer. */
const MAX_WORKOUT_SECONDS = 24 * 60 * 60;

/**
 * How long after everybody's last day the results stay open, so a watch that
 * syncs a day late still counts. After this they never change.
 */
const SYNC_GRACE_MS = 48 * HOUR_MS;

/**
 * What a challenge can be limited to, and every name the app, a watch import or
 * an old client may have filed that kind of workout under. A watch swim arrives
 * as "Open Water Swimming" and one recorded in the app as "Swimming"; both are
 * swimming to anybody taking part.
 *
 * The keys are also what the app offers when creating a challenge
 * (lib/models/challenge.dart), and its test/challenge_contract_test.dart checks
 * that the two lists agree.
 */
const ACTIVITY_FAMILIES = {
  Running: ['running', 'run', 'trail run', 'trail running', 'running treadmill'],
  Walking: ['walking', 'walk', 'dog walking', 'nature walk', 'commute walk'],
  Cycling: ['cycling', 'ride', 'biking', 'commute ride'],
  Hiking: ['hiking', 'hike'],
  Swimming: ['swimming', 'swim', 'open water swimming'],
  'Rowing & Paddling': ['rowing', 'canoeing', 'kayaking', 'paddleboarding'],
  Skating: ['roller skating', 'skateboarding'],
  'Snow Sports': ['skiing', 'snowboarding'],
  'Gym Workout': [
    'gym workout',
    'workout',
    'lifting',
    'weightlifting',
    'strength training',
    'calisthenics (park)',
    'calisthenics',
    'high intensity interval training',
  ],
  Yoga: ['yoga', 'yoga (outdoor)'],
  'Football/Soccer': ['football/soccer', 'football', 'soccer'],
  Basketball: ['basketball'],
  Volleyball: ['volleyball'],
  Tennis: ['tennis'],
  Badminton: ['badminton'],
  Cricket: ['cricket'],
  Rugby: ['rugby'],
  Boxing: ['boxing'],
  'Martial Arts': ['martial arts'],
  'Rock Climbing': ['rock climbing'],
  Golf: ['golf', 'disc golf'],
};

/**
 * The fastest believable average speed, in km/h, for each kind of workout that
 * covers ground. Anything quicker was a car, a train or a GPS jump, and its
 * distance is left out. Set above the best humans manage, so nobody's real
 * effort is ever thrown away. A kind that is not listed has no distance at all.
 */
const MAX_AVERAGE_KMH = {
  running: 25,
  run: 25,
  'trail run': 25,
  'trail running': 25,
  'running treadmill': 25,
  walking: 15,
  walk: 15,
  'dog walking': 15,
  'nature walk': 15,
  'commute walk': 15,
  hiking: 15,
  hike: 15,
  cycling: 65,
  ride: 65,
  biking: 65,
  'commute ride': 65,
  'roller skating': 45,
  skateboarding: 45,
  'scooter riding': 45,
  'wheelchair activity': 45,
  swimming: 9,
  swim: 9,
  'open water swimming': 9,
  rowing: 25,
  canoeing: 25,
  kayaking: 25,
  paddleboarding: 25,
  skiing: 100,
  snowboarding: 100,
  football: 20,
  soccer: 20,
  'football/soccer': 20,
  basketball: 20,
  tennis: 20,
  rugby: 20,
  cricket: 20,
  hockey: 20,
  frisbee: 20,
  golf: 25,
  'disc golf': 25,
};

/** The choices above that can be measured in distance. */
const DISTANCE_FAMILIES = Object.keys(ACTIVITY_FAMILIES).filter((family) =>
  ACTIVITY_FAMILIES[family].some((type) => MAX_AVERAGE_KMH[type] !== undefined)
);

const typeKey = (type) => String(type || '').trim().toLowerCase();

/** Whether a workout is the kind this challenge is about. */
function matchesActivity(activityType, workoutType) {
  if (!activityType) return true;
  const family = ACTIVITY_FAMILIES[activityType];
  return Boolean(family && family.includes(typeKey(workoutType)));
}

/** Metres that count: none for a kind without distance, or at a car's speed. */
function countedMetres(activity) {
  const cap = MAX_AVERAGE_KMH[typeKey(activity.type)];
  const metres = Number(activity.distance) || 0;
  const seconds = Number(activity.duration) || 0;
  if (cap === undefined || metres <= 0 || seconds <= 0) return 0;
  const kmh = metres / 1000 / (seconds / 3600);
  return kmh <= cap ? metres : 0;
}

/** Seconds that count. */
function countedSeconds(activity) {
  return Math.min(Math.max(Number(activity.duration) || 0, 0), MAX_WORKOUT_SECONDS);
}

/** Calendar days covered, counting both ends. Dates are midnight UTC. */
function dayCount(startsOn, endsOn) {
  return Math.round((endsOn.getTime() - startsOn.getTime()) / DAY_MS) + 1;
}

/**
 * The instant each of an athlete's days begins, plus the one the last day ends.
 *
 * `dayOffsets` holds the phone's distance from UTC, in minutes, at each of those
 * midnights. Keeping one per day rather than one per athlete is what makes a
 * clock change in the middle of a challenge land on the right day.
 */
function dayBoundaries(startsOn, dayOffsets) {
  return dayOffsets.map(
    (offset, index) => startsOn.getTime() + index * DAY_MS - offset * MINUTE_MS
  );
}

/** Whether a set of offsets fits a challenge and gives days that run forwards. */
function validDayOffsets(startsOn, endsOn, dayOffsets) {
  if (!Array.isArray(dayOffsets)) return false;
  if (dayOffsets.length !== dayCount(startsOn, endsOn) + 1) return false;
  if (!dayOffsets.every((o) => Number.isInteger(o) && o >= MIN_OFFSET && o <= MAX_OFFSET)) {
    return false;
  }
  const boundaries = dayBoundaries(startsOn, dayOffsets);
  return boundaries.every((at, i) => i === 0 || at > boundaries[i - 1]);
}

/**
 * New offsets for somebody who changed timezone part way through. Days that
 * have already begun stay as they were lived; only the ones still to come move.
 */
function mergeDayOffsets(startsOn, stored, incoming, now) {
  const boundaries = dayBoundaries(startsOn, stored);
  return stored.map((offset, i) => (boundaries[i] <= now.getTime() ? offset : incoming[i]));
}

/** Which day an instant falls on, or -1 outside the challenge. */
function dayIndexAt(boundaries, at) {
  if (at < boundaries[0] || at >= boundaries[boundaries.length - 1]) return -1;
  let day = 0;
  while (at >= boundaries[day + 1]) day++;
  return day;
}

/** When nobody anywhere can change the results any more. */
function resultsFinalAt(endsOn) {
  // Midnight at UTC-12 is the last one on Earth to pass.
  return new Date(endsOn.getTime() + DAY_MS - MIN_OFFSET * MINUTE_MS + SYNC_GRACE_MS);
}

function isFinal(challenge, now = new Date()) {
  return now >= resultsFinalAt(challenge.endsOn);
}

/**
 * How far one athlete has got.
 *
 * `value` is in the challenge's own unit: metres, seconds, workouts, or days in
 * a row. `reachedAt` is the workout that brought it there, which settles ties in
 * favour of whoever got there first. `completedAt` is the workout that met the
 * target. For a streak, `value` is the best run of days, and `currentStreak` the
 * one still going.
 */
function computeProgress(challenge, dayOffsets, activities, now = new Date()) {
  const boundaries = dayBoundaries(challenge.startsOn, dayOffsets);
  const counted = activities
    .filter((a) => matchesActivity(challenge.activityType, a.type))
    .map((a) => ({ ...a, at: new Date(a.createdAt).getTime() }))
    .map((a) => ({ ...a, day: dayIndexAt(boundaries, a.at) }))
    .filter((a) => a.day >= 0)
    .sort((a, b) => a.at - b.at);

  if (challenge.metric === 'STREAK') {
    return streakProgress(challenge, boundaries, counted, now);
  }

  let total = 0;
  let value = 0;
  let reachedAt = null;
  let completedAt = null;
  for (const activity of counted) {
    let amount = 0;
    if (challenge.metric === 'DISTANCE') amount = countedMetres(activity);
    else if (challenge.metric === 'ACTIVE_TIME') amount = countedSeconds(activity);
    else if (countedSeconds(activity) >= MIN_WORKOUT_SECONDS) amount = 1;
    if (amount <= 0) continue;

    total += amount;
    value = Math.round(total);
    reachedAt = new Date(activity.at);
    if (!completedAt && value >= challenge.target) completedAt = reachedAt;
  }
  return { value, reachedAt, completedAt, currentStreak: 0, activeToday: false };
}

function streakProgress(challenge, boundaries, counted, now) {
  // The first workout long enough to count on each day.
  const firstOn = new Map();
  for (const activity of counted) {
    if (countedSeconds(activity) < MIN_WORKOUT_SECONDS) continue;
    if (!firstOn.has(activity.day)) firstOn.set(activity.day, activity.at);
  }

  let run = 0;
  let value = 0;
  let reachedAt = null;
  let completedAt = null;
  const runEndingOn = [];
  for (let day = 0; day < boundaries.length - 1; day++) {
    run = firstOn.has(day) ? run + 1 : 0;
    runEndingOn.push(run);
    if (run > value) {
      value = run;
      reachedAt = new Date(firstOn.get(day));
      if (!completedAt && value >= challenge.target) completedAt = reachedAt;
    }
  }

  const today = dayIndexAt(boundaries, now.getTime());
  const activeToday = today >= 0 && firstOn.has(today);
  let currentStreak = 0;
  if (today >= 0) {
    // An empty today has not broken anything yet; the day is not over.
    currentStreak = activeToday ? runEndingOn[today] : today > 0 ? runEndingOn[today - 1] : 0;
  }
  return { value, reachedAt, completedAt, currentStreak, activeToday };
}

module.exports = {
  ACTIVITY_FAMILIES,
  DISTANCE_FAMILIES,
  MAX_AVERAGE_KMH,
  MIN_WORKOUT_SECONDS,
  SYNC_GRACE_MS,
  DAY_MS,
  matchesActivity,
  countedMetres,
  dayCount,
  dayBoundaries,
  validDayOffsets,
  mergeDayOffsets,
  resultsFinalAt,
  isFinal,
  computeProgress,
};
