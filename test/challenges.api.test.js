const { hasDatabase } = require('./env');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const app = require('../src/app');
const prisma = require('../src/config/prisma');
const { signAccessToken } = require('../src/utils/jwt');
const { ensureOfficialChallenges, statsFor, recomputeFor } = require('../src/services/challenges');
const { DAY_MS } = require('../src/services/challengeProgress');

const options = { skip: hasDatabase ? false : 'TEST_DATABASE_URL is not set' };
const RUN = Date.now();
let server;
let base;
let people = 0;

const dateOnly = (d) => d.toISOString().slice(0, 10);
const today = () => new Date(`${dateOnly(new Date())}T00:00:00.000Z`);
const inDays = (n) => dateOnly(new Date(today().getTime() + n * DAY_MS));
const utc = (days) => Array(days + 1).fill(0);

async function person(firstName, extra = {}) {
  const n = ++people;
  const user = await prisma.user.create({
    data: { email: `c${RUN}-${n}@example.test`, passwordHash: 'x', firstName, lastName: 'Test', ...extra },
  });
  const token = signAccessToken(user.id);
  const call = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        // Each person on their own address, as they would be.
        'X-Forwarded-For': `10.0.${n >> 8}.${n & 255}`,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return { id: user.id, call };
}

const log = (who, over = {}) =>
  who.call('POST', '/activities', { title: 'Run', type: 'Running', duration: 1800, distance: 5000, ...over });

/** A Trybe with a creator, a captain and a member. */
async function trybeOf(isPublic = true) {
  const [creator, captain, member] = [await person('Cara'), await person('Cap'), await person('Mem')];
  const trybe = await prisma.trybe.create({
    data: {
      name: 'Testers',
      isPublic,
      creatorId: creator.id,
      members: {
        create: [
          { userId: creator.id, role: 'CREATOR' },
          { userId: captain.id, role: 'CAPTAIN' },
          { userId: member.id },
        ],
      },
    },
  });
  return { trybe, creator, captain, member };
}

const draft = (trybeId, over = {}) => ({
  trybeId,
  title: 'Ten K',
  metric: 'DISTANCE',
  activityType: 'Running',
  target: 10000,
  startsOn: inDays(0),
  endsOn: inDays(6),
  dayOffsets: utc(7),
  ...over,
});

/** Moves a challenge into the past, results and all. */
async function finish(challengeId) {
  await prisma.challenge.update({
    where: { id: challengeId },
    data: { startsOn: new Date(inDays(-20)), endsOn: new Date(inDays(-14)) },
  });
}

test('challenges API', options, async (t) => {
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await prisma.user.deleteMany({ where: { email: { startsWith: `c${RUN}-` } } });
    await prisma.challenge.deleteMany({ where: { trybeId: null } });
    await prisma.$disconnect();
    await new Promise((r) => server.close(r));
  });

  await t.test('official challenges are published once, however often it runs', async () => {
    await prisma.challenge.deleteMany({ where: { trybeId: null } });
    const at = new Date('2031-03-02T10:00:00Z');
    const counts = await Promise.all([1, 2, 3].map(() => ensureOfficialChallenges(at)));
    assert.equal(counts.reduce((a, b) => a + b), 4);
    assert.equal(await ensureOfficialChallenges(new Date('2031-03-15T10:00:00Z')), 0);
    // A week ahead of April, and across a year end.
    assert.equal(await ensureOfficialChallenges(new Date('2031-03-27T10:00:00Z')), 4);
    assert.equal(await ensureOfficialChallenges(new Date('2031-12-28T10:00:00Z')), 4);
    assert.equal(await prisma.challenge.count({ where: { officialKey: { startsWith: '2032-01' } } }), 4);
    await prisma.challenge.deleteMany({ where: { trybeId: null } });
  });

  await t.test('joining, progress, completion, deleting and leaving', async () => {
    const official = await prisma.challenge.create({
      data: {
        officialKey: `test-${RUN}`, title: 'Test Run', metric: 'DISTANCE', activityType: 'Running',
        target: 10000, startsOn: new Date(inDays(0)), endsOn: new Date(inDays(6)),
      },
    });
    const ann = await person('Ann');
    await log(ann); // before joining, but inside the dates

    let r = await ann.call('GET', '/challenges');
    assert.equal(r.status, 200);
    let mine = r.body.challenges.find((c) => c.id === official.id);
    assert.equal(mine.me, null);
    assert.equal(mine.isOfficial, true);
    assert.equal(mine.canJoin, true);
    assert.equal(mine.canManage, false);

    const joins = await Promise.all(
      [1, 2, 3].map(() => ann.call('POST', `/challenges/${official.id}/join`, { dayOffsets: utc(7) }))
    );
    assert.deepEqual(joins.map((j) => j.status), [201, 201, 201]);
    r = await ann.call('GET', `/challenges/${official.id}`);
    assert.equal(r.body.challenge.participantCount, 1);
    assert.equal(r.body.challenge.me.value, 5000);
    assert.equal(r.body.challenge.me.rank, 1);
    assert.equal(r.body.challenge.me.completedAt, null);

    // Several workouts saved at the same moment all count.
    const saved = await Promise.all([log(ann), log(ann), log(ann, { type: 'Yoga', distance: 0 })]);
    const row = await prisma.challengeParticipant.findFirst({ where: { userId: ann.id } });
    assert.equal(row.value, 15000);
    assert.ok(row.completedAt);
    const told = () => prisma.notification.count({ where: { recipientId: ann.id, type: 'CHALLENGE' } });
    assert.equal(await told(), 1);

    // Deleting takes it back, and earning it again does not congratulate twice.
    await ann.call('DELETE', `/activities/${saved[0].body.activity.id}`);
    await ann.call('DELETE', `/activities/${saved[1].body.activity.id}`);
    r = await ann.call('GET', `/challenges/${official.id}`);
    assert.equal(r.body.challenge.me.value, 5000);
    assert.equal(r.body.challenge.me.completedAt, null);
    await log(ann);
    assert.equal(await told(), 1);

    // A watch workout from earlier today counts, and only once.
    const imported = {
      activities: [{
        externalId: 'w1', title: 'Watch', type: 'Running', duration: 1500, distance: 4000,
        startTime: new Date(today().getTime() + 60000).toISOString(),
      }],
    };
    await ann.call('POST', '/activities/import', imported);
    await ann.call('POST', '/activities/import', imported);
    r = await ann.call('GET', `/challenges/${official.id}`);
    assert.equal(r.body.challenge.me.value, 14000);

    r = await ann.call('DELETE', `/challenges/${official.id}/join`);
    assert.equal(r.status, 200);
    assert.equal(r.body.challenge.me, null);
    assert.equal(r.body.challenge.participantCount, 0);
    assert.deepEqual(r.body.leaderboard, []);
  });

  await t.test('only the creator and captains run a Trybe challenge', async () => {
    const { trybe, creator, captain, member } = await trybeOf(false);
    const outsider = await person('Out');

    assert.equal((await member.call('POST', '/challenges', draft(trybe.id))).status, 403);
    assert.equal((await outsider.call('POST', '/challenges', draft(trybe.id))).status, 404);
    const made = await captain.call('POST', '/challenges', draft(trybe.id));
    assert.equal(made.status, 201);
    const id = made.body.challenge.id;
    assert.equal(made.body.challenge.participantCount, 1);
    assert.equal(made.body.challenge.canManage, true);
    assert.ok(made.body.challenge.me);

    // Everyone else in the Trybe hears about it, the person who made it does not.
    const heard = await prisma.notification.findMany({ where: { type: 'CHALLENGE', entityId: id } });
    assert.deepEqual(heard.map((n) => n.recipientId).sort(), [creator.id, member.id].sort());

    // A private Trybe's challenge does not exist to anybody outside it.
    assert.equal((await outsider.call('GET', `/challenges/${id}`)).status, 404);
    assert.equal((await outsider.call('POST', `/challenges/${id}/join`, { dayOffsets: utc(7) })).status, 404);
    assert.ok(!(await outsider.call('GET', '/challenges')).body.challenges.some((c) => c.id === id));
    assert.equal((await outsider.call('GET', `/challenges?trybeId=${trybe.id}`)).status, 404);

    assert.equal((await member.call('POST', `/challenges/${id}/join`, { dayOffsets: utc(7) })).status, 201);
    assert.equal((await member.call('PATCH', `/challenges/${id}`, { title: 'Mine' })).status, 403);
    assert.equal((await member.call('DELETE', `/challenges/${id}`)).status, 403);
    const edited = await creator.call('PATCH', `/challenges/${id}`, { title: 'Renamed', description: '' });
    assert.equal(edited.body.challenge.title, 'Renamed');
    assert.equal(edited.body.challenge.description, null);

    // Leaving the Trybe leaves its open challenges.
    assert.ok((await member.call('DELETE', `/trybes/${trybe.id}/join`)).status < 300);
    assert.equal(await prisma.challengeParticipant.count({ where: { challengeId: id, userId: member.id } }), 0);

    assert.equal((await creator.call('DELETE', `/challenges/${id}`)).status, 204);
    assert.equal(await prisma.notification.count({ where: { type: 'CHALLENGE', entityId: id } }), 0);

    // Deleting the Trybe takes challenges and their notices with it.
    const again = await creator.call('POST', '/challenges', draft(trybe.id));
    assert.equal((await creator.call('DELETE', `/trybes/${trybe.id}`)).status, 204);
    assert.equal(await prisma.challenge.count({ where: { id: again.body.challenge.id } }), 0);
    assert.equal(await prisma.notification.count({ where: { entityId: again.body.challenge.id } }), 0);
  });

  await t.test('a public Trybe’s challenge can be seen, but joining it takes membership', async () => {
    const { trybe, creator } = await trybeOf(true);
    const visitor = await person('Vis');
    const { body } = await creator.call('POST', '/challenges', draft(trybe.id));
    const seen = await visitor.call('GET', `/challenges/${body.challenge.id}`);
    assert.equal(seen.status, 200);
    assert.equal(seen.body.challenge.canJoin, false);
    const join = await visitor.call('POST', `/challenges/${body.challenge.id}/join`, { dayOffsets: utc(7) });
    assert.equal(join.status, 403);
  });

  await t.test('impossible challenges are refused', async () => {
    const { trybe, creator } = await trybeOf();
    const bad = [
      { title: '  ' },
      { target: 0 },
      { target: 1.5 },
      { metric: 'CALORIES' },
      { activityType: 'Chess' },
      { activityType: 'Yoga' }, // distance
      { startsOn: '2026-02-31' },
      { startsOn: inDays(-1), dayOffsets: utc(8) },
      { endsOn: inDays(-1), dayOffsets: utc(0) },
      { endsOn: inDays(120), dayOffsets: utc(90) },
      { startsOn: inDays(300), endsOn: inDays(306) },
      { dayOffsets: utc(6) },
      { dayOffsets: Array(8).fill(2000) },
      { metric: 'STREAK', activityType: null, target: 8 },
      { metric: 'STREAK', activityType: null, target: 1 },
      { metric: 'ACTIVE_TIME', activityType: null, target: 7 * 86400 + 1 },
    ];
    for (const over of bad) {
      const r = await creator.call('POST', '/challenges', draft(trybe.id, over));
      assert.equal(r.status, 400, JSON.stringify(over));
    }
    assert.equal(await prisma.challenge.count({ where: { trybeId: trybe.id } }), 0);
    // A one-day challenge is fine.
    const one = await creator.call('POST', '/challenges', draft(trybe.id, { endsOn: inDays(0), dayOffsets: utc(1) }));
    assert.equal(one.status, 201);
    for (let i = 0; i < 9; i++) await creator.call('POST', '/challenges', draft(trybe.id));
    assert.equal((await creator.call('POST', '/challenges', draft(trybe.id))).status, 400);
    assert.equal((await creator.call('GET', '/challenges/not-an-id')).status, 404);
  });

  await t.test('ranking: most first, earliest on a tie, and nobody named who should not be', async () => {
    const { trybe, creator, captain, member } = await trybeOf();
    const hider = await person('Hidden', { activitiesVisible: false });
    const idle = await person('Idle');
    await prisma.trybeMember.createMany({
      data: [hider, idle].map((u) => ({ trybeId: trybe.id, userId: u.id })),
    });
    const { body } = await creator.call('POST', '/challenges', draft(trybe.id));
    const id = body.challenge.id;
    for (const who of [captain, member, hider, idle]) {
      await who.call('POST', `/challenges/${id}/join`, { dayOffsets: utc(7) });
    }
    await log(hider, { distance: 9000 });
    await log(creator, { distance: 5000 });
    await log(captain, { distance: 5000 });
    await log(member, { distance: 3000 });
    await prisma.userBlock.create({ data: { blockerId: member.id, blockedId: creator.id } });

    const view = async (who) => (await who.call('GET', `/challenges/${id}`)).body;
    const seen = await view(captain);
    assert.deepEqual(
      seen.leaderboard.map((l) => [l.rank, l.value, l.name]),
      [[1, 9000, null], [2, 5000, 'Cara Test'], [3, 5000, 'Cap Test'], [4, 3000, 'Mem Test'], [null, 0, 'Idle Test']]
    );
    assert.equal(seen.leaderboard[0].isPrivate, true);
    assert.equal(seen.leaderboard[0].userId, null);
    assert.equal(seen.challenge.me.rank, 3);

    // You always see yourself, hidden or not.
    const own = await view(hider);
    assert.equal(own.leaderboard[0].name, 'Hidden Test');
    assert.equal(own.challenge.me.rank, 1);
    // A block hides both sides from each other without moving anybody.
    assert.equal((await view(member)).leaderboard[1].name, null);
    assert.equal((await view(creator)).leaderboard[3].name, null);
    assert.equal((await view(idle)).challenge.me.rank, null);

    // Every row's place matches the place each person is told.
    for (const who of [creator, captain, member, hider]) {
      const mine = await view(who);
      assert.equal(mine.leaderboard.find((l) => l.isMe).rank, mine.challenge.me.rank);
    }
  });

  await t.test('final results never move, and badges count them', async () => {
    const { trybe, creator, captain, member } = await trybeOf();
    const { body } = await creator.call('POST', '/challenges', draft(trybe.id, { target: 4000 }));
    const id = body.challenge.id;
    for (const who of [captain, member]) {
      await who.call('POST', `/challenges/${id}/join`, { dayOffsets: utc(7) });
    }
    const saved = await log(creator, { distance: 6000 });
    await log(captain, { distance: 5000 });
    await log(member, { distance: 1000 });
    assert.equal((await statsFor(creator.id)).wins, 0, 'not before it is over');

    await finish(id);
    await creator.call('DELETE', `/activities/${saved.body.activity.id}`);
    await recomputeFor(creator.id);
    const after = (await creator.call('GET', `/challenges/${id}`)).body;
    assert.equal(after.challenge.isFinal, true);
    assert.equal(after.challenge.me.value, 6000);
    assert.equal(after.challenge.me.rank, 1);
    assert.equal((await creator.call('DELETE', `/challenges/${id}/join`)).status, 400);
    const late = await person('Late');
    await prisma.trybeMember.create({ data: { trybeId: trybe.id, userId: late.id } });
    assert.equal((await late.call('POST', `/challenges/${id}/join`, { dayOffsets: utc(7) })).status, 400);

    const stats = (await creator.call('GET', '/achievements')).body.challengeStats;
    // Third of three is not a podium anybody missed.
    assert.deepEqual(stats, { joined: 1, completed: 1, podiums: 0, wins: 1, largestGroupCompleted: 3 });
    assert.equal((await statsFor(member.id)).completed, 0);

    // It is in their finished list, and stays there after leaving the Trybe.
    await captain.call('DELETE', `/trybes/${trybe.id}/join`);
    const list = (await captain.call('GET', '/challenges')).body.challenges;
    assert.ok(list.some((c) => c.id === id && c.me.rank === 2));
  });

  await t.test('moving timezone changes only the days to come', async () => {
    const { trybe, creator } = await trybeOf();
    const { body } = await creator.call('POST', '/challenges', draft(trybe.id));
    const r = await creator.call('PUT', `/challenges/${body.challenge.id}/timezone`, { dayOffsets: Array(8).fill(330) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.challenge.me.dayOffsets, [0, ...Array(7).fill(330)]);
    // Nonsense is ignored rather than breaking anything.
    const junk = await creator.call('PUT', `/challenges/${body.challenge.id}/timezone`, { dayOffsets: utc(3) });
    assert.equal(junk.status, 200);
    assert.deepEqual(junk.body.challenge.me.dayOffsets, [0, ...Array(7).fill(330)]);
  });

  await t.test('the switch for challenge notifications is stored', async () => {
    const pat = await person('Pat');
    assert.equal((await pat.call('GET', '/notifications/preferences')).body.preferences.challenges, true);
    const r = await pat.call('PATCH', '/notifications/preferences', { challenges: false });
    assert.equal(r.body.preferences.challenges, false);
  });
});
