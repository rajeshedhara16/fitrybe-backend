const { createHash, timingSafeEqual } = require('node:crypto');
const prisma = require('../config/prisma');

/**
 * Who has paid for Fitrybe Pro.
 *
 * RevenueCat tells this server about every payment, renewal and ending, after
 * checking it with Apple or Google. Nothing the app itself sends can change a
 * subscription.
 */

/** The entitlement's identifier in RevenueCat. The app looks for the same one. */
const ENTITLEMENT = 'fitrybe_pro';

/** What each kind of event leaves the subscription as. Others change nothing. */
const STATUS_AFTER = {
  INITIAL_PURCHASE: 'ACTIVE',
  RENEWAL: 'ACTIVE',
  UNCANCELLATION: 'ACTIVE',
  SUBSCRIPTION_EXTENDED: 'ACTIVE',
  REFUND_REVERSED: 'ACTIVE',
  // The last payment failed. The store keeps trying, with access until then.
  BILLING_ISSUE: 'ACTIVE',
  // Will not renew. Still Pro until the time already paid for runs out.
  CANCELLATION: 'CANCELLED',
  EXPIRATION: 'EXPIRED',
};

/** Those that can arrive about an old plan after a new one has begun. */
const ENDINGS = new Set(['BILLING_ISSUE', 'CANCELLATION', 'EXPIRATION']);

function isPro(subscription, now = new Date()) {
  return Boolean(
    subscription &&
      subscription.store &&
      subscription.status !== 'EXPIRED' &&
      subscription.expiresAt > now
  );
}

/** Compares in the same time whether or not it matches. */
function isAuthorized(header, secret) {
  const digest = (text) => createHash('sha256').update(String(text)).digest();
  return Boolean(secret) && timingSafeEqual(digest(header || ''), digest(secret));
}

const idsIn = (...lists) =>
  [...new Set(lists.flat())].filter((id) => typeof id === 'string' && id);

/** The account an event is about, or null if it has since been deleted. */
async function accountFor(ids) {
  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true },
  });
  const known = new Set(users.map((u) => u.id));
  return ids.find((id) => known.has(id)) || null;
}

/**
 * Writes [data] unless something newer is already there. Events can arrive
 * late, twice, or out of order.
 */
async function write(userId, at, data) {
  const { count } = await prisma.subscription.updateMany({
    where: { userId, OR: [{ lastEventAt: null }, { lastEventAt: { lte: at } }] },
    data: { ...data, lastEventAt: at },
  });
  if (count > 0) return true;
  if (await prisma.subscription.findUnique({ where: { userId } })) return false;
  await prisma.subscription.create({ data: { userId, ...data, lastEventAt: at } });
  return true;
}

/** The same store account signed in to another Fitrybe account and restored. */
async function transfer(event, at) {
  const from = idsIn(event.transferred_from || []);
  const to = await accountFor(idsIn(event.transferred_to || []));
  const [moved] = await prisma.subscription.findMany({
    where: { userId: { in: from }, store: { not: null } },
    orderBy: { expiresAt: 'desc' },
    take: 1,
  });
  if (!moved || moved.userId === to) return false;

  if (to) {
    const { plan, status, startDate, expiresAt, store, productId, environment, isTrial } = moved;
    await write(to, at, {
      plan, status, startDate, expiresAt, store, productId, environment, isTrial,
    });
  }
  return write(moved.userId, at, { status: 'EXPIRED', expiresAt: at });
}

/**
 * Applies one RevenueCat event. Answers whether it changed anything; one that
 * does not is still a success, so RevenueCat stops sending it.
 */
async function applyEvent(event) {
  const at = new Date(event.event_timestamp_ms);
  if (Number.isNaN(at.getTime())) return false;
  if (event.type === 'TRANSFER') return transfer(event, at);

  const status = STATUS_AFTER[event.type];
  if (!status || !(event.entitlement_ids || []).includes(ENTITLEMENT)) return false;

  const ends = Math.max(
    event.expiration_at_ms || 0,
    event.grace_period_expiration_at_ms || 0
  );
  if (!ends) return false;

  const userId = await accountFor(
    idsIn(event.app_user_id, event.original_app_user_id, event.aliases || [])
  );
  if (!userId) return false;

  const productId = event.product_id || null;
  if (ENDINGS.has(event.type)) {
    const current = await prisma.subscription.findUnique({ where: { userId } });
    const isAnother =
      current && (current.productId !== productId || current.store !== event.store);
    if (isAnother && isPro(current)) return false;
  }

  return write(userId, at, {
    plan: /year|annual/i.test(productId || '') ? 'ANNUAL' : 'MONTHLY',
    status,
    startDate: new Date(event.purchased_at_ms || at),
    expiresAt: new Date(status === 'EXPIRED' ? Math.min(ends, at.getTime()) : ends),
    store: event.store || 'UNKNOWN',
    productId,
    environment: event.environment || null,
    isTrial: event.period_type === 'TRIAL',
  });
}

module.exports = { applyEvent, isAuthorized, isPro };
