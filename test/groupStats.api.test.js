const { hasDatabase } = require('./env');
const test = require('node:test');
const assert = require('node:assert/strict');

const prisma = require('../src/config/prisma');
const { groupStatsFor } = require('../src/services/groupStats');

const options = { skip: hasDatabase ? false : 'TEST_DATABASE_URL is not set' };
const RUN = Date.now();

test('training together counts only Cliques somebody else also trained in', options, async (t) => {
  t.after(async () => {
    await prisma.user.deleteMany({ where: { email: { startsWith: `g${RUN}-` } } });
    await prisma.$disconnect();
  });
  const [me, ana, ben] = await Promise.all(
    ['me', 'ana', 'ben'].map((name) =>
      prisma.user.create({
        data: { email: `g${RUN}-${name}@example.test`, passwordHash: 'x', firstName: name, lastName: 'Test' },
      })
    )
  );
  const clique = async (...people) => {
    const session = await prisma.cliqueSession.create({ data: { title: 'Run', creatorId: me.id } });
    await prisma.activity.createMany({
      data: people.map((p) => ({
        userId: p.id, title: 'Run', duration: 600, distance: 1000, cliqueSessionId: session.id,
      })),
    });
  };

  assert.deepEqual(await groupStatsFor(me.id), { sessions: 0, mostWithOnePartner: 0 });

  await clique(me); // Nobody else turned up.
  await clique(ana, ben); // Theirs, not mine.
  await prisma.activity.create({ data: { userId: me.id, title: 'Solo', duration: 600, distance: 1000 } });
  assert.deepEqual(await groupStatsFor(me.id), { sessions: 0, mostWithOnePartner: 0 });

  await clique(me, ana);
  await clique(me, ana, ben);
  await clique(me, me, ben, ben, ben); // Saved more than once, still one time.
  await clique(me, ben);
  assert.deepEqual(await groupStatsFor(me.id), { sessions: 4, mostWithOnePartner: 3 });
  assert.deepEqual(await groupStatsFor(ana.id), { sessions: 3, mostWithOnePartner: 2 });
});
