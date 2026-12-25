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
  CHALLENGE: 'challenges',
  SYSTEM: null,
};

/// Notifications that carry buttons on the phone, and the category each is
/// tagged with. The app registers the same categories and decides the buttons
/// in each (lib/services/notification_actions.dart); the app's
/// test/push_contract_test.dart checks the two lists agree, because a category
/// the app never registered shows no buttons at all.
///
/// A follow only offers "Follow back" to someone not already following them,
/// so it is tagged per notification rather than by type alone.
const ACTION_CATEGORIES = {
  CLIQUE_INVITE: 'clique_invite',
  TRYBE_INVITE: 'trybe_invite',
  MESSAGE: 'message',
  FOLLOW: 'follow',
  COMMENT: 'comment',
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
  challenges: true,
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
 * The FCM message for one notification, apart from who it is addressed to.
 * Pure, so the tests can check what each platform is sent without Firebase.
 */
function buildMessage({ type, title, body, data = {}, badge, collapseKey, category }) {
  // A notification with buttons is drawn by the app on Android, because a
  // notification Android draws itself from a push cannot have any. So it
  // goes as data only, carrying its own title and body, and the app puts it
  // on screen with its buttons. iOS draws its own either way, adding the
  // buttons the app registered for the category.
  const drawnByApp = Boolean(category);

  return {
    ...(!drawnByApp && { notification: { title, body } }),
    data: stringifyData({
      ...data,
      type,
      ...(drawnByApp && { title, body, category }),
    }),
    android: {
      // Fitness invitations and messages are time-sensitive enough to be
      // worth waking a dozing phone for. A data-only push needs this to be
      // delivered promptly at all.
      priority: 'high',
      ...(collapseKey && { collapseKey }),
      ...(!drawnByApp && {
        notification: {
          channelId: ANDROID_CHANNEL_ID,
          sound: 'default',
          icon: 'ic_notification',
          color: '#FF5722',
          ...(collapseKey && { tag: collapseKey }),
        },
      }),
    },
    apns: {
      headers: {
        'apns-priority': '10',
        ...(collapseKey && { 'apns-collapse-id': collapseKey.slice(0, 64) }),
      },
      payload: {
        aps: {
          // Given here as well as in `notification`, so iOS still shows it
          // when Android is sent data only.
          alert: { title, body },
          sound: 'default',
          ...(category && { category }),
          ...(typeof badge === 'number' && { badge }),
        },
      },
    },
  };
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
async function sendToUser(
  userId,
  { type, title, body, data = {}, badge, collapseKey, category } = {}
) {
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

    const payload = buildMessage({ type, title, body, data, badge, collapseKey, category });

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
 * A heading for each kind of notification, shown above the sentence saying
 * what happened. Kinds missing here use the row's own title, which for a
 * Trybe event is the Trybe's name — the most useful heading it could have.
 */
const PUSH_TITLES = {
  LIKE: 'New like',
  FOLLOW: 'New follower',
  TRYBE_INVITE: 'Trybe invitation',
  CLIQUE_INVITE: 'Clique invitation',
};

/**
 * Makes a fragment into a sentence: a capital at the start, and a full stop at
 * the end unless it already ends in punctuation or a closing quote. A quoted
 * comment is left as it was written rather than given a stop of its own.
 */
function asSentence(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return trimmed;
  const capitalised = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[\p{L}\p{N})]$/u.test(capitalised) ? `${capitalised}.` : capitalised;
}

/**
 * What a stored notification row looks like on a lock screen.
 *
 * The row's body is the continuation of the actor's name — "liked your
 * post." — because that is how the notifications list shows it, after the name
 * in bold. On a lock screen the name and the fragment were shown as separate
 * lines, which left every notification starting in lower case. So the push is
 * written out whole instead: a heading saying what kind of thing happened, and
 * one sentence saying who did what — "New like" / "Aarav Shah liked your
 * post." Separated out from the sending so it can be read back in a test
 * without a Firebase project.
 */
function pushText(notification) {
  const actor = notification.actor;
  const actorName = actor
    ? [actor.firstName, actor.lastName].filter(Boolean).join(' ').trim()
    : '';
  const fragment = notification.body || '';

  let title;
  if (notification.type === 'COMMENT') {
    title = /reply/i.test(notification.title || '') ? 'New reply' : 'New comment';
  } else {
    title = PUSH_TITLES[notification.type] || notification.title || 'Fitrybe';
  }

  return {
    title,
    // Someone deleted since keeps their notifications, without a name to put
    // to them.
    body: asSentence(actorName ? `${actorName} ${fragment}` : `Someone ${fragment}`),
  };
}

/** Which buttons a notification gets, if any. See ACTION_CATEGORIES. */
async function categoryFor(notification) {
  const category = ACTION_CATEGORIES[notification.type];
  if (!category) return null;
  switch (notification.type) {
    case 'COMMENT':
      // Replying and liking both need the post and the comment itself.
      return notification.entityId && notification.commentId ? category : null;
    case 'FOLLOW': {
      // The one kind that points at a person rather than a thing.
      if (!notification.actorId) return null;
      const already = await prisma.follow.findUnique({
        where: {
          followerId_followingId: {
            followerId: notification.recipientId,
            followingId: notification.actorId,
          },
        },
        select: { id: true },
      });
      return already ? null : category;
    }
    default:
      // An invitation or a chat with nothing to act on gets no buttons.
      return notification.entityId ? category : null;
  }
}

function pushForNotification(notification, unreadCount, category = null) {
  const { title, body } = pushText(notification);
  return {
    type: notification.type,
    title,
    body,
    category,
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
  let category = null;
  try {
    category = await categoryFor(notification);
  } catch (err) {
    // Buttons are an extra. Without them the notification still goes.
    console.error(`[push] could not decide buttons: ${err.message}`);
  }
  return sendToUser(
    notification.recipientId,
    pushForNotification(notification, unreadCount, category)
  );
}

module.exports = {
  // Exported so verify_push.js can check the real initialiser rather than a
  // copy of it. A copy is how a broken sender once passed verification.
  messaging,
  sendToUser,
  sendForNotification,
  pushForNotification,
  pushText,
  asSentence,
  buildMessage,
  categoryFor,
  isEnabled,
  allows,
  preferencesFor,
  ANDROID_CHANNEL_ID,
  CATEGORY_BY_TYPE,
  DEFAULT_PREFERENCES,
  ACTION_CATEGORIES,
};
