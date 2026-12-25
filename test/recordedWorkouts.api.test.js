const { hasDatabase } = require('./env');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');

const app = require('../src/app');
const prisma = require('../src/config/prisma');
const { signAccessToken } = require('../src/utils/jwt');
const { workoutTimes, sameWorkout } = require('../src/utils/workoutTimes');

const options = { skip: hasDatabase ? false : 'TEST_DATABASE_URL is not set' };
const RUN = Date.now();
const MIN = 60 * 1000;
let server;
let base;
let people = 0;

test('when a workout happened', () => {
  const now = new Date('2026-12-26T10:00:00Z');
  const at = (iso) => new Date(iso);

  // A build that sends no times saves as the workout ends.
  let t = workoutTimes({ duration: 1800 }, now);
  assert.equal(t.startTime.toISOString(), '2026-12-26T09:30:00.000Z');
  assert.equal(t.endTime.toISOString(), now.toISOString());

  // Uploaded two days late, with ten minutes spent paused.
  t = workoutTimes(
    { startTime: at('2026-12-24T07:00:00Z'), endTime: at('2026-12-24T07:40:00Z'), duration: 1800 },
    now
  );
  assert.equal(t.startTime.toISOString(), '2026-12-24T07:00:00.000Z');
  assert.equal(t.createdAt.toISOString(), '2026-12-24T07:40:00.000Z');

  // Clocks a day fast and years slow both end now and keep their length.
  for (const day of ['2026-12-27', '2020-01-01']) {
    t = workoutTimes(
      { startTime: at(`${day}T09:00:00Z`), endTime: at(`${day}T09:30:00Z`), duration: 1800 },
      now
    );
    assert.equal(t.createdAt.toISOString(), now.toISOString());
    assert.equal(t.startTime.toISOString(), '2026-12-26T09:30:00.000Z');
  }
});

test('what counts as the same workout twice', () => {
  const span = (from, to) => ({ start: from * MIN, end: to * MIN });
  assert.equal(sameWorkout(span(0, 30), span(2, 31)), true);
  assert.equal(sameWorkout(span(0, 60), span(12, 60)), true, 'phone started late');
  assert.equal(sameWorkout(span(0, 3), span(4, 40)), false, 'a warm-up walk, then a run');
  assert.equal(sameWorkout(span(0, 480), span(100, 120)), false, 'a run inside a long hike');
});

test('recorded workouts over the API', options, async (t) => {
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await prisma.user.deleteMany({ where: { email: { startsWith: `w${RUN}-` } } });
    await prisma.$disconnect();
    await new Promise((r) => server.close(r));
  });

  async function person() {
    const n = ++people;
    const user = await prisma.user.create({
      data: { email: `w${RUN}-${n}@example.test`, passwordHash: 'x', firstName: 'W', lastName: 'T' },
    });
    const token = signAccessToken(user.id);
    return async (method, path, body) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Forwarded-For': `10.9.0.${n}`,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
  }
  const ago = (minutes) => new Date(Date.now() - minutes * MIN).toISOString();
  const run = (over = {}) => ({
    title: 'Running', type: 'Running', duration: 1800, distance: 5000, ...over,
  });
  const watch = (over = {}) => ({
    externalId: randomUUID(), title: 'Morning Running', type: 'Running',
    duration: 1800, distance: 5000, startTime: ago(30), endTime: ago(0), ...over,
  });
  const all = async (call) => (await call('GET', '/activities')).body.activities;

  await t.test('an upload sent again is not filed twice', async () => {
    const call = await person();
    const body = run({ clientId: randomUUID(), startTime: ago(90), endTime: ago(60), avgHeartRate: 148 });
    const first = await call('POST', '/activities', body);
    assert.equal(first.status, 201);
    assert.equal(first.body.activity.avgHeartRate, 148);
    const again = await call('POST', '/activities', body);
    assert.equal(again.status, 200);
    assert.equal(again.body.activity.id, first.body.activity.id);
    assert.equal((await all(call)).length, 1);

    const twin = run({ clientId: randomUUID(), startTime: ago(200), endTime: ago(170) });
    const both = await Promise.all([1, 2, 3].map(() => call('POST', '/activities', twin)));
    assert.equal(new Set(both.map((r) => r.body.activity.id)).size, 1);
    assert.equal((await all(call)).length, 2);
  });

  await t.test('the same id from two athletes is two workouts', async () => {
    const [a, b] = [await person(), await person()];
    const body = run({ clientId: randomUUID() });
    const one = await a('POST', '/activities', body);
    const two = await b('POST', '/activities', body);
    assert.notEqual(one.body.activity.id, two.body.activity.id);
  });

  await t.test("the watch's copy is refused after the app's", async () => {
    const call = await person();
    await call('POST', '/activities', run());
    const res = await call('POST', '/activities/import', { activities: [watch()] });
    assert.deepEqual([res.body.imported, res.body.duplicates], [0, 1]);
  });

  await t.test("the app's replaces the watch's copy, and its post moves over", async () => {
    const call = await person();
    const earlier = watch({ startTime: ago(300), endTime: ago(270) });
    await call('POST', '/activities/import', { activities: [watch(), earlier] });
    const copy = (await all(call)).find((a) => a.externalId !== earlier.externalId);
    const post = await prisma.post.create({
      data: { authorId: copy.userId, caption: 'x', type: 'Activity', activityId: copy.id },
    });
    const saved = await call('POST', '/activities', run({ startTime: ago(29), endTime: ago(0) }));
    const left = await all(call);
    assert.deepEqual(left.map((a) => a.source).sort(), ['HEALTH', 'RECORDED']);
    assert.ok(left.some((a) => a.externalId === earlier.externalId), 'an earlier one is untouched');
    const moved = await prisma.post.findUnique({ where: { id: post.id } });
    assert.equal(moved.activityId, saved.body.activity.id);
  });

  await t.test('the list leaves the route out and the single workout has it', async () => {
    const call = await person();
    const routeData = [{ lat: 1, lng: 2 }, { lat: 1.001, lng: 2 }];
    const { body } = await call('POST', '/activities', run({ routeData }));
    const [row] = await all(call);
    assert.equal('routeData' in row, false);
    const one = await call('GET', `/activities/${body.activity.id}`);
    assert.deepEqual(one.body.activity.routeData, routeData);
  });
});
