// firebase-admin v13 dropped the namespaced API from the package root, so
// `admin.credential.cert` and `admin.messaging` are both undefined there now.
// These sub-path entry points are the supported form.
const { initializeApp, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const prisma = require('../config/prisma');
const env = require('../config/env');

/**
 * Sends push notifications to an athlete's phones through Firebase Cloud
 * Messaging, which reaches Android directly and iOS by way of APNs.
 *
 * Everything here is best-effort and never throws at its caller. A push is an
 * extra on top of the notification row and the socket event, both of which have
 * already happened by the time this runs; a dead token or an FCM outage must not
 * turn liking a post into a 500.
 */

/// Must match the channel the Android app creates. A push naming a channel the
/// app never created is silently dropped by Android 8 and up, so these two
/// strings being the same is load-bearing.
const ANDROID_CHANNEL_ID = 'fitrybe_default';

/// Which preference switch governs each kind of notification. A type mapped to
/// null cannot be switched off individually — account and security messages
/// are not promotional — though the master switch still silences it.
const CATEGORY_BY_TYPE = {
  LIKE: 'likes',
  COMMENT: 'comments',
  FOLLOW: 'follows',
  TRYBE_INVITE: 'invites',
  CLIQUE_INVITE: 'invites',
  MESSAGE: 'messages',
  TRYBE_EVENT: 'trybeEvents',
  SYSTEM: null,
};

/// What an account gets before it has ever opened the notification settings.
/// A missing row means all of this rather than silence, so nobody has to opt in
/// to hear that they were invited to something.
const DEFAULT_PREFERENCES = {
  pushEnabled: true,
  likes: true,
  comments: true,
  follows: true,
  invites: true,
  messages: true,
  trybeEvents: true,
};

let app = null;
let initFailed = false;

/** Whether credentials are present at all. */
function isEnabled() {
  return env.push.enabled && !initFailed;
}

/**
 * The Firebase app, built on first use.
 *
 * Deferred rather than done at boot so an unconfigured or misconfigured
 * deployment still starts and serves everything else, which is how storage,
 * mail and social sign-in behave here too.
 */
function messaging() {
  if (!isEnabled()) return null;
  if (!app) {
    try {
      app = initializeApp({
        credential: cert({
          projectId: env.push.projectId,
          clientEmail: env.push.clientEmail,
          privateKey: env.push.privateKey,
        }),
      });
    } catch (err) {
      // A key that will not parse would otherwise be re-attempted on every
      // notification, once per like, for the lifetime of the process.
      initFailed = true;
      console.error(`[push] Firebase could not be initialised, push is off: ${err.message}`);
      return null;
    }
  }
  return getMessaging(app);
}

/** This athlete's switches, falling back to the defaults when they have none. */
async function preferencesFor(userId) {
  const stored = await prisma.notificationPreference.findUnique({
    where: { userId },
  });
  return { ...DEFAULT_PREFERENCES, ...(stored || {}) };
}

/**
 * Whether a given kind of notification should light up this athlete's phone.
 * Exported so the preferences endpoint and the tests can ask the same question
 * the sender asks.
 */
function allows(preferences, type) {
  if (!preferences.pushEnabled) return false;
  const category = CATEGORY_BY_TYPE[type];
  // An unknown type is let through: a notification nobody thought to map is
  // better delivered than silently dropped.
  if (!category) return true;
  return preferences[category] !== false;
}

/**
 * FCM insists every data value is a string, and a null or a number sent as
 * itself fails the whole message rather than that one field.
 */
function stringifyData(data) {
  const out = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === null || value === undefined) continue;
    out[key] = typeof value === 'string' ? value : String(value);
  }
  return out;
}

/**
 * Forgets registrations FCM has told us are dead.
 *
 * A failed send is the only reliable way to learn that an app was uninstalled,
 * so it is worth acting on: without it a deleted app is retried on every
 * notification forever, and a phone that was handed on could keep a stranger's
 * badge count climbing.
 */
const DEAD_REGISTRATION_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

async function pruneDeadRegistrations(fids, responses) {
  const dead = [];
  responses.forEach((response, index) => {
    if (response.success) return;
    const code = response.error && response.error.code;
    if (DEAD_REGISTRATION_CODES.has(code)) dead.push(fids[index]);
    else if (code) console.error(`[push] send failed (${code})`);
  });
  if (!dead.length) return;
  try {
    await prisma.deviceRegistration.deleteMany({ where: { fid: { in: dead } } });
  } catch (err) {
    console.error(`[push] could not prune ${dead.length} dead registration(s): ${err.message}`);
  }
}

/**
 * Sends one notification to every phone an athlete has registered.
 *
 * `type` decides which preference switch applies. `collapseKey` replaces an
 * earlier unread push instead of stacking a new one beside it, which is what
 * keeps a busy chat from leaving thirty separate notifications on a lock
 * screen. `badge` is the athlete's unread total, shown on the iOS app icon.
 *
 * Returns the number of phones reached, for the verification script and tests.
 * Never rejects.
 */
async function sendToUser(userId, { type, title, body, data = {}, badge, collapseKey } = {}) {
  const fcm = messaging();
  if (!fcm || !userId || !body) return 0;

  try {
    const [preferences, devices] = await Promise.all([
      preferencesFor(userId),
      prisma.deviceRegistration.findMany({ where: { userId }, select: { fid: true } }),
    ]);

    if (!allows(preferences, type)) return 0;
    const fids = devices.map((d) => d.fid);
    if (!fids.length) return 0;

    const payload = {
      notification: { title, body },
      data: stringifyData({ ...data, type }),
      android: {
        // Fitness invitations and messages are time-sensitive enough to be
        // worth waking a dozing phone for.
        priority: 'high',
        ...(collapseKey && { collapseKey }),
        notification: {
          channelId: ANDROID_CHANNEL_ID,
          sound: 'default',
          icon: 'ic_notification',
          color: '#FF5722',
          ...(collapseKey && { tag: collapseKey }),
        },
      },
      apns: {
        headers: {
          'apns-priority': '10',
          ...(collapseKey && { 'apns-collapse-id': collapseKey.slice(0, 64) }),
        },
        payload: {
          aps: {
            sound: 'default',
            ...(typeof badge === 'number' && { badge }),
          },
        },
      },
    };

    // Addressed by FID rather than registration token: FCM is moving targeted
    // sends onto installation ids and has deprecated the token field. The
    // per-recipient outcomes are what the pruning below reads.
    const result = await fcm.sendEachForMulticast({ fids, ...payload });
    if (result.failureCount) await pruneDeadRegistrations(fids, result.responses);
    return result.successCount;
  } catch (err) {
    console.error(`[push] send to ${userId} failed: ${err.message}`);
    return 0;
  }
}

/**
 * What a stored notification row looks like on a lock screen.
 *
 * Written so the two lines read as one sentence: the actor's name on top, what
 * they did underneath — "Aarav Shah" / "liked your post." Every body in the
 * codebase is phrased as that continuation, which is why it is not repeated
 * here. Separated out from the sending so it can be read back in a test
 * without a Firebase project.
 */
function pushForNotification(notification, unreadCount) {
  const actor = notification.actor;
  const actorName = actor
    ? [actor.firstName, actor.lastName].filter(Boolean).join(' ').trim()
    : '';

  return {
    type: notification.type,
    title: actorName || notification.title || 'Fitrybe',
    body: notification.body,
    badge: unreadCount,
    data: {
      notificationId: notification.id,
      entityId: notification.entityId,
      commentId: notification.commentId,
      // So a tapped follow can open the follower's profile; the only kind
      // whose destination is the actor rather than the thing acted on.
      actorId: notification.actorId,
    },
  };
}

/** Pushes a stored notification row to the recipient's phones. */
async function sendForNotification(notification, unreadCount) {
  if (!notification) return 0;
  return sendToUser(
    notification.recipientId,
    pushForNotification(notification, unreadCount)
  );
}

module.exports = {
  // Exported so verify_push.js can check the real initialiser rather than a
  // copy of it. A copy is how a broken sender once passed verification.
  messaging,
  sendToUser,
  sendForNotification,
  pushForNotification,
  isEnabled,
  allows,
  preferencesFor,
  ANDROID_CHANNEL_ID,
  CATEGORY_BY_TYPE,
  DEFAULT_PREFERENCES,
};
