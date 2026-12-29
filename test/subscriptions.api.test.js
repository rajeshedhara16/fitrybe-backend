const { hasDatabase } = require('./env');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');

const app = require('../src/app');
const env = require('../src/config/env');
const prisma = require('../src/config/prisma');
const { signAccessToken } = require('../src/utils/jwt');
const { isAuthorized, isPro } = require('../src/services/subscriptions');

const options = { skip: hasDatabase ? false : 'TEST_DATABASE_URL is not set' };
const RUN = Date.now();
const DAY = 24 * 60 * 60 * 1000;
let people = 0;

test('who counts as Pro', () => {
  const later = new Date(Date.now() + DAY);
  const paid = { store: 'APP_STORE', status: 'ACTIVE', expiresAt: later };
  assert.equal(isPro(null), false);
  assert.equal(isPro(paid), true);
  assert.equal(isPro({ ...paid, status: 'CANCELLED' }), true, 'paid up to its end');
  assert.equal(isPro({ ...paid, status: 'EXPIRED' }), false);
  assert.equal(isPro({ ...paid, expiresAt: new Date(Date.now() - 1) }), false);
  assert.equal(isPro({ ...paid, store: null }), false, 'never paid for');
});

test('the webhook secret', () => {
  assert.equal(isAuthorized('right', 'right'), true);
  assert.equal(isAuthorized('wrong', 'right'), false);
  assert.equal(isAuthorized(undefined, 'right'), false);
  assert.equal(isAuthorized('', ''), false, 'an unset secret lets nobody in');
  assert.equal(isAuthorized(undefined, undefined), false);
});

test('subscriptions over the API', options, async (t) => {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await prisma.user.deleteMany({ where: { email: { startsWith: `s${RUN}-` } } });
    await prisma.$disconnect();
    await new Promise((r) => server.close(r));
  });

  async function person() {
    const n = ++people;
    const user = await prisma.user.create({
      data: { email: `s${RUN}-${n}@example.test`, passwordHash: 'x', firstName: 'S', lastName: 'T' },
    });
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${signAccessToken(user.id)}`,
      'X-Forwarded-For': `10.8.0.${n}`,
    };
    const call = async (method, path, body) => {
      const res = await fetch(`${base}${path}`, {
        method, headers, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json() };
    };
    return { id: user.id, call, status: async () => (await call('GET', '/subscription/status')).body };
  }

  async function send(body, authorization = 'test-webhook') {
    const res = await fetch(`${base}/subscription/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  const now = Date.now();
  const event = (id, type, over = {}) => ({
    type,
    id: randomUUID(),
    app_user_id: id,
    original_app_user_id: id,
    aliases: [id],
    entitlement_ids: ['fitrybe_pro'],
    event_timestamp_ms: now,
    purchased_at_ms: now,
    expiration_at_ms: now + 30 * DAY,
    product_id: 'fitrybe_pro_monthly',
    store: 'APP_STORE',
    environment: 'PRODUCTION',
    period_type: 'NORMAL',
    ...over,
  });
  const apply = async (e) => {
    const res = await send({ api_version: '1.0', event: e });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.applied;
  };

  await t.test('nobody can make themselves Pro', async () => {
    const p = await person();
    assert.deepEqual(await p.status(), { isPro: false, status: 'FREE_TIER', subscription: null });
    assert.equal((await p.call('POST', '/subscription/subscribe', { plan: 'ANNUAL' })).status, 404);
    assert.equal((await p.call('POST', '/subscription/webhook', { event: event(p.id, 'INITIAL_PURCHASE') })).status, 401);
    assert.equal((await send({ event: event(p.id, 'INITIAL_PURCHASE') }, 'nope')).status, 401);
    assert.equal((await send({ event: event(p.id, 'INITIAL_PURCHASE') }, null)).status, 401);
    assert.equal((await p.status()).isPro, false);
  });

  await t.test('a row from the old free endpoint counts for nothing', async () => {
    const p = await person();
    await prisma.subscription.create({
      data: { userId: p.id, plan: 'ANNUAL', status: 'ACTIVE', expiresAt: new Date(now + 300 * DAY) },
    });
    assert.deepEqual(await p.status(), { isPro: false, status: 'FREE_TIER', subscription: null });
    assert.equal(await apply(event(p.id, 'INITIAL_PURCHASE')), true);
    const status = await p.status();
    assert.equal(status.isPro, true);
    assert.equal(status.subscription.plan, 'MONTHLY', 'replaced by the real one');
  });

  await t.test('trial, renewal, cancellation, end', async () => {
    const p = await person();
    await apply(event(p.id, 'INITIAL_PURCHASE', {
      product_id: 'fitrybe_pro:yearly', store: 'PLAY_STORE', period_type: 'TRIAL', expiration_at_ms: now + 7 * DAY,
    }));
    let s = await p.status();
    assert.equal(s.status, 'PRO_ACTIVE');
    assert.deepEqual(
      [s.subscription.plan, s.subscription.store, s.subscription.isTrial, s.subscription.willRenew],
      ['ANNUAL', 'PLAY_STORE', true, true]
    );

    const yearly = { product_id: 'fitrybe_pro:yearly', store: 'PLAY_STORE', expiration_at_ms: now + 372 * DAY };
    await apply(event(p.id, 'RENEWAL', { ...yearly, event_timestamp_ms: now + 1 }));
    s = await p.status();
    assert.equal(s.subscription.isTrial, false);
    assert.equal(s.subscription.expiresAt, new Date(now + 372 * DAY).toISOString());

    await apply(event(p.id, 'CANCELLATION', { ...yearly, event_timestamp_ms: now + 2, cancel_reason: 'UNSUBSCRIBE' }));
    s = await p.status();
    assert.equal(s.isPro, true, 'already paid for');
    assert.equal(s.subscription.willRenew, false);

    await apply(event(p.id, 'EXPIRATION', { ...yearly, event_timestamp_ms: now + 3, expiration_at_ms: now + 3 }));
    s = await p.status();
    assert.equal(s.isPro, false);
    assert.equal(s.status, 'EXPIRED');
  });

  await t.test('a refund ends it at once', async () => {
    const p = await person();
    await apply(event(p.id, 'INITIAL_PURCHASE'));
    await apply(event(p.id, 'CANCELLATION', {
      event_timestamp_ms: now + 1, cancel_reason: 'CUSTOMER_SUPPORT', expiration_at_ms: now - 1000,
    }));
    assert.equal((await p.status()).isPro, false);
  });

  await t.test('a failed payment keeps Pro through the grace period', async () => {
    const p = await person();
    await apply(event(p.id, 'BILLING_ISSUE', {
      expiration_at_ms: now - 1000, grace_period_expiration_at_ms: now + 6 * DAY,
    }));
    assert.equal((await p.status()).isPro, true);
  });

  await t.test('late and repeated events change nothing', async () => {
    const p = await person();
    const bought = event(p.id, 'INITIAL_PURCHASE');
    await Promise.all([1, 2, 3].map(() => send({ event: bought })));
    assert.equal((await p.status()).isPro, true);
    await apply(event(p.id, 'EXPIRATION', { event_timestamp_ms: now + 10, expiration_at_ms: now + 9 }));
    assert.equal(await apply(bought), false);
    assert.equal((await p.status()).isPro, false);
  });

  await t.test('an old plan ending leaves the new one alone', async () => {
    const p = await person();
    await apply(event(p.id, 'INITIAL_PURCHASE'));
    await apply(event(p.id, 'RENEWAL', {
      product_id: 'fitrybe_pro_yearly', event_timestamp_ms: now + 1, expiration_at_ms: now + 365 * DAY,
    }));
    assert.equal(await apply(event(p.id, 'EXPIRATION', { event_timestamp_ms: now + 2 })), false);
    const s = await p.status();
    assert.equal(s.isPro, true);
    assert.equal(s.subscription.plan, 'ANNUAL');
  });

  await t.test('restoring on another account moves it', async () => {
    const [a, b] = [await person(), await person()];
    await apply(event(a.id, 'INITIAL_PURCHASE'));
    assert.equal(await apply({
      type: 'TRANSFER', id: randomUUID(), event_timestamp_ms: now + 1,
      transferred_from: [a.id, '$RCAnonymousID:x'], transferred_to: [b.id],
    }), true);
    assert.equal((await a.status()).isPro, false);
    const moved = await b.status();
    assert.equal(moved.isPro, true);
    assert.equal(moved.subscription.expiresAt, new Date(now + 30 * DAY).toISOString());
  });

  await t.test('other events, people and purchases are accepted and ignored', async () => {
    const p = await person();
    for (const e of [
      event(p.id, 'TEST'),
      event(p.id, 'PRODUCT_CHANGE'),
      event(p.id, 'SOMETHING_NEW'),
      event(p.id, 'INITIAL_PURCHASE', { entitlement_ids: null }),
      event(p.id, 'INITIAL_PURCHASE', { entitlement_ids: ['other'] }),
      event(p.id, 'INITIAL_PURCHASE', { expiration_at_ms: null }),
      event(p.id, 'INITIAL_PURCHASE', { event_timestamp_ms: undefined }),
      event(randomUUID(), 'INITIAL_PURCHASE'),
      event('$RCAnonymousID:abc', 'RENEWAL'),
      { type: 'TRANSFER', event_timestamp_ms: now },
    ]) {
      assert.equal(await apply(e), false, e.type);
    }
    assert.equal((await p.status()).isPro, false);
    assert.equal((await send({})).status, 400);
    assert.equal((await send({ event: 'x' })).status, 400);
  });

  await t.test('finds the account behind an alias', async () => {
    const p = await person();
    await apply(event('$RCAnonymousID:abc', 'INITIAL_PURCHASE', {
      original_app_user_id: '$RCAnonymousID:abc', aliases: ['$RCAnonymousID:abc', p.id],
    }));
    assert.equal((await p.status()).isPro, true);
  });

  await t.test('says so when it is not set up', async () => {
    env.revenueCat.enabled = false;
    try {
      assert.equal((await send({ event: {} })).status, 503);
    } finally {
      env.revenueCat.enabled = true;
    }
  });

  await t.test('a busy day is not turned away', async () => {
    for (let sent = 0; sent < 320; sent += 20) {
      const batch = await Promise.all(
        Array.from({ length: 20 }, () => send({ event: event(randomUUID(), 'TEST') }))
      );
      assert.ok(batch.every((r) => r.status === 200), `refused after ${sent}`);
    }
  });
});
