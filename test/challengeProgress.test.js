require('./env');
const test = require('node:test');
const assert = require('node:assert/strict');
const p = require('../src/services/challengeProgress');
const { officialSetFor } = require('../src/services/challenges');

const day = (text) => new Date(`${text}T00:00:00.000Z`);
const offsets = (count, minutes = 0) => Array(count + 1).fill(minutes);
const workout = (createdAt, over = {}) => ({
  type: 'Running',
  distance: 5000,
  duration: 1800,
  createdAt: new Date(createdAt),
  ...over,
});
const challenge = (over = {}) => ({
  metric: 'DISTANCE',
  activityType: null,
  target: 10000,
  startsOn: day('2026-06-01'),
  endsOn: day('2026-06-07'),
  ...over,
});
const run = (c, activities, { off = offsets(7), now = new Date('2026-06-05T12:00:00Z') } = {}) =>
  p.computeProgress(c, off, activities, now);

test('distance adds up and completes on the workout that crosses the target', () => {
  const r = run(challenge(), [
    workout('2026-06-03T08:00:00Z'),
    workout('2026-06-01T08:00:00Z'),
    workout('2026-06-04T08:00:00Z'),
  ]);
  assert.equal(r.value, 15000);
  assert.equal(r.completedAt.toISOString(), '2026-06-03T08:00:00.000Z');
  assert.equal(r.reachedAt.toISOString(), '2026-06-04T08:00:00.000Z');
});

test('workouts outside the dates do not count, and both end days do', () => {
  const r = run(challenge({ metric: 'WORKOUTS', target: 5 }), [
    workout('2026-05-31T23:59:59.999Z'),
    workout('2026-06-01T00:00:00Z'),
    workout('2026-06-07T23:59:59.999Z'),
    workout('2026-06-08T00:00:00Z'),
  ]);
  assert.equal(r.value, 2);
});

test('a day is the athlete’s own day', () => {
  // 20:00 UTC on 31 May is already 1:30 am on 1 June in India.
  const late = [workout('2026-05-31T20:00:00Z')];
  assert.equal(run(challenge(), late, { off: offsets(7, 330) }).value, 5000);
  assert.equal(run(challenge(), late, { off: offsets(7, 0) }).value, 0);
  // 03:00 UTC on 8 June is still 11 pm on 7 June in New York.
  const early = [workout('2026-06-08T03:00:00Z')];
  assert.equal(run(challenge(), early, { off: offsets(7, -240) }).value, 5000);
});

test('a clock change in the middle keeps every day right', () => {
  // US clocks go back at 2 am on 1 November 2026: midnight on the 1st is
  // UTC-4 and midnight on the 2nd is UTC-5.
  const c = challenge({ metric: 'STREAK', target: 3, startsOn: day('2026-10-31'), endsOn: day('2026-11-02') });
  const off = [-240, -240, -300, -300];
  const r = p.computeProgress(
    c,
    off,
    [
      workout('2026-10-31T16:00:00Z'),
      workout('2026-11-02T04:30:00Z'), // 11:30 pm on the 1st
      workout('2026-11-03T04:30:00Z'), // 11:30 pm on the 2nd
    ],
    new Date('2026-11-03T04:45:00Z')
  );
  assert.equal(r.value, 3);
  assert.equal(r.currentStreak, 3);
});

test('a challenge about one activity counts every name it goes by', () => {
  const c = challenge({ metric: 'WORKOUTS', activityType: 'Swimming', target: 9 });
  const r = run(c, [
    workout('2026-06-01T08:00:00Z', { type: 'Swimming' }),
    workout('2026-06-02T08:00:00Z', { type: 'Open Water Swimming' }),
    workout('2026-06-03T08:00:00Z', { type: 'Running' }),
  ]);
  assert.equal(r.value, 2);
});

test('distance at a car’s speed is left out, and so is distance that means nothing', () => {
  const r = run(challenge(), [
    workout('2026-06-01T08:00:00Z', { distance: 40000, duration: 1800 }), // 80 km/h "run"
    workout('2026-06-02T08:00:00Z', { type: 'Yoga', distance: 3000 }),
    workout('2026-06-03T08:00:00Z', { type: 'Cycling', distance: 20000, duration: 2400 }), // 30 km/h
    workout('2026-06-04T08:00:00Z', { distance: 21097, duration: 3451 }), // world record half
  ]);
  assert.equal(r.value, 41097);
});

test('a workout has to last five minutes to count as one, but its time still counts', () => {
  const short = [workout('2026-06-01T08:00:00Z', { duration: 299 }), workout('2026-06-02T08:00:00Z', { duration: 300 })];
  assert.equal(run(challenge({ metric: 'WORKOUTS' }), short).value, 1);
  assert.equal(run(challenge({ metric: 'ACTIVE_TIME' }), short).value, 599);
});

test('a stuck timer counts as a day at most', () => {
  const r = run(challenge({ metric: 'ACTIVE_TIME' }), [workout('2026-06-01T08:00:00Z', { duration: 900000 })]);
  assert.equal(r.value, 86400);
});

test('a streak keeps its best run and says how the current one stands', () => {
  const c = challenge({ metric: 'STREAK', target: 3 });
  const on = (...days) => days.map((d) => workout(`2026-06-0${d}T08:00:00Z`));
  const at = (d) => ({ now: new Date(`2026-06-0${d}T20:00:00Z`) });

  let r = run(c, on(1, 2, 3, 5), at(6));
  assert.deepEqual([r.value, r.currentStreak, r.activeToday], [3, 1, false]);
  assert.equal(r.completedAt.toISOString(), '2026-06-03T08:00:00.000Z');

  r = run(c, on(1, 2), at(4));
  assert.deepEqual([r.value, r.currentStreak], [2, 0]);

  r = run(c, on(1, 2), at(3));
  assert.deepEqual([r.value, r.currentStreak, r.activeToday], [2, 2, false]);

  r = run(c, [...on(1), workout('2026-06-01T18:00:00Z')], at(1));
  assert.deepEqual([r.value, r.currentStreak, r.activeToday], [1, 1, true]);
  assert.equal(r.reachedAt.toISOString(), '2026-06-01T08:00:00.000Z');
});

test('nothing logged is nothing, not an error', () => {
  for (const metric of ['DISTANCE', 'ACTIVE_TIME', 'WORKOUTS', 'STREAK']) {
    const r = run(challenge({ metric }), []);
    assert.deepEqual([r.value, r.reachedAt, r.completedAt], [0, null, null]);
  }
});

test('day offsets have to fit the challenge', () => {
  const [a, b] = [day('2026-06-01'), day('2026-06-07')];
  assert.equal(p.validDayOffsets(a, b, offsets(7, 330)), true);
  assert.equal(p.validDayOffsets(a, b, offsets(6, 330)), false);
  assert.equal(p.validDayOffsets(a, b, offsets(7, 900)), false);
  // Days that would run backwards.
  assert.equal(p.validDayOffsets(a, b, [-720, 840, 840, 840, 840, 840, 840, 840]), false);
});

test('moving timezone leaves days already begun alone', () => {
  const merged = p.mergeDayOffsets(day('2026-06-01'), offsets(7, 330), offsets(7, 0), new Date('2026-06-03T10:00:00Z'));
  assert.deepEqual(merged, [330, 330, 330, 0, 0, 0, 0, 0]);
});

test('results settle two days after the last place on Earth finishes', () => {
  assert.equal(p.resultsFinalAt(day('2026-06-07')).toISOString(), '2026-06-10T12:00:00.000Z');
});

test('the official set covers the whole month and can be reached in it', () => {
  for (let month = 0; month < 12; month++) {
    const set = officialSetFor(2028, month);
    assert.equal(set.length, 4);
    assert.equal(new Set(set.map((c) => c.officialKey)).size, 4);
    for (const c of set) {
      assert.equal(c.startsOn.getUTCDate(), 1);
      assert.equal(new Date(c.endsOn.getTime() + p.DAY_MS).getUTCDate(), 1);
      if (c.activityType) assert.ok(p.ACTIVITY_FAMILIES[c.activityType]);
    }
  }
  assert.equal(officialSetFor(2028, 1)[0].endsOn.toISOString().slice(0, 10), '2028-02-29');
});
