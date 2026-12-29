const env = require('../config/env');
const prisma = require('../config/prisma');
const AppError = require('../utils/AppError');
const { applyEvent, isAuthorized, isPro } = require('../services/subscriptions');

async function getSubscriptionStatus(req, res) {
  const subscription = await prisma.subscription.findUnique({
    where: { userId: req.userId },
  });

  // Without a store it was never paid for: it dates from before payments.
  if (!subscription || !subscription.store) {
    return res.json({ isPro: false, status: 'FREE_TIER', subscription: null });
  }

  const pro = isPro(subscription);
  const { plan, status, startDate, expiresAt, store, isTrial } = subscription;
  res.json({
    isPro: pro,
    status: pro ? 'PRO_ACTIVE' : 'EXPIRED',
    subscription: {
      plan,
      status: pro ? status : 'EXPIRED',
      startDate,
      expiresAt,
      store,
      isTrial,
      willRenew: pro && status === 'ACTIVE',
    },
  });
}

/** Called by RevenueCat, never by the app. */
async function receiveRevenueCatEvent(req, res) {
  if (!env.revenueCat.enabled) {
    throw new AppError(503, 'Subscriptions are not configured on this server');
  }
  if (!isAuthorized(req.headers.authorization, env.revenueCat.webhookSecret)) {
    throw new AppError(401, 'Not authorized');
  }
  const event = req.body && req.body.event;
  if (!event || typeof event !== 'object') {
    throw new AppError(400, 'No event in the request');
  }
  // Any failure past here answers with an error, and RevenueCat sends it again.
  res.json({ applied: await applyEvent(event) });
}

module.exports = { getSubscriptionStatus, receiveRevenueCatEvent };
