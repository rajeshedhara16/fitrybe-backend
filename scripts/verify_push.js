/**
 * Checks that push notifications actually work with the current environment.
 *
 * Run locally after filling in .env:
 *     node scripts/verify_push.js
 *
 * Or against the deployed environment, without copying secrets anywhere:
 *     railway run node scripts/verify_push.js
 *
 * Give it an email address to send a real notification to every phone that
 * account has registered — the end-to-end check, and the only one that proves
 * Apple's side of it works:
 *     railway run node scripts/verify_push.js you@example.com
 *
 * Nothing is printed that would expose a credential — only lengths and shapes,
 * and registration tokens are shown truncated.
 */
require('dotenv').config();

const env = require('../src/config/env');
const prisma = require('../src/config/prisma');
const push = require('../src/services/push');

const ok = (m) => console.log(`  [PASS] ${m}`);
const bad = (m, hint) => {
  console.log(`  [FAIL] ${m}`);
  if (hint) console.log(`         -> ${hint}`);
};
const note = (m) => console.log(`  [INFO] ${m}`);

async function main() {
  const email = process.argv[2];

  console.log('\nFitrybe push notification check\n');

  console.log('Configuration');
  if (!env.push.enabled) {
    bad(
      'Firebase is not configured',
      'Set FIREBASE_SERVICE_ACCOUNT to the downloaded service-account JSON ' +
        '(raw or base64), or set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL ' +
        'and FIREBASE_PRIVATE_KEY individually.'
    );
    process.exitCode = 1;
    return;
  }
  ok(`Project: ${env.push.projectId}`);
  ok(`Service account: ${env.push.clientEmail}`);

  // A key pasted through a web form usually arrives with its newlines still
  // escaped, which fails inside the JWT signer with an unhelpful message. This
  // is the shape check that catches it before a send does.
  const key = env.push.privateKey;
  if (!key.includes('BEGIN PRIVATE KEY')) {
    bad(
      'The private key does not look like a PEM block',
      'It should start with -----BEGIN PRIVATE KEY-----. Copy the whole ' +
        'private_key field, including the header and footer lines.'
    );
    process.exitCode = 1;
    return;
  }
  if (!key.includes('\n')) {
    bad(
      'The private key has no line breaks',
      'Keep it on one line in the environment with the newlines written as ' +
        '\\n, exactly like APPLE_PRIVATE_KEY; they are restored on load.'
    );
    process.exitCode = 1;
    return;
  }
  ok(`Private key: PEM block, ${key.length} characters`);

  console.log('\nCredentials');
  // Deliberately the sender's own initialiser, not a copy of it. When this
  // script built its own credential, a sender that could not start at all
  // still reached the next check, and the failure was reported as Google's.
  const fcm = push.messaging();
  if (!fcm) {
    bad(
      'The sender could not start with these credentials',
      'The line above beginning [push] says why. A message about a property ' +
        'of undefined is a fault in the code, not in your credentials.'
    );
    process.exitCode = 1;
    return;
  }
  ok('The sender started');

  // Only now ask Google, so a local fault and a rejected key cannot be
  // confused for one another. Built through the documented entry point rather
  // than reached out of the app object, whose shape is internal.
  try {
    const { cert } = require('firebase-admin/app');
    const token = await cert({
      projectId: env.push.projectId,
      clientEmail: env.push.clientEmail,
      privateKey: env.push.privateKey,
    }).getAccessToken();
    ok(`Google accepted the service account (token expires in ${token.expires_in}s)`);
  } catch (err) {
    bad(
      `Google rejected the service account: ${err.message}`,
      'Check the project and key match, and that the key has not been revoked.'
    );
    process.exitCode = 1;
    return;
  }

  console.log('\nRegistered devices');
  const [androidCount, iosCount] = await Promise.all([
    prisma.deviceRegistration.count({ where: { platform: 'ANDROID' } }),
    prisma.deviceRegistration.count({ where: { platform: 'IOS' } }),
  ]);
  if (!androidCount && !iosCount) {
    note(
      'No phone has registered yet. Sign in on a device with push configured ' +
        'in the app and it will register on launch.'
    );
  } else {
    ok(`${androidCount} Android, ${iosCount} iOS`);
  }

  if (!email) {
    console.log(
      '\nConfiguration looks right. Pass an email address to send a real ' +
        'notification:\n    node scripts/verify_push.js you@example.com\n'
    );
    return;
  }

  console.log(`\nSending to ${email}`);
  const user = await prisma.user.findUnique({
    where: { email: email.toLowerCase() },
    select: { id: true, firstName: true },
  });
  if (!user) {
    bad(`No account with that email`);
    process.exitCode = 1;
    return;
  }

  const devices = await prisma.deviceRegistration.findMany({
    where: { userId: user.id },
    select: { fid: true, platform: true, lastSeenAt: true },
  });
  if (!devices.length) {
    bad(
      'That account has no registered phone',
      'Open the app signed in as them; it registers on launch, after the ' +
        'notification permission prompt is accepted.'
    );
    process.exitCode = 1;
    return;
  }
  for (const d of devices) {
    note(`${d.platform} ...${d.fid.slice(-6)} last seen ${d.lastSeenAt.toISOString()}`);
  }

  const preferences = await push.preferencesFor(user.id);
  if (!preferences.pushEnabled) {
    note('That account has push switched off in settings — the send will be skipped.');
  }

  const reached = await push.sendToUser(user.id, {
    type: 'SYSTEM',
    title: 'Fitrybe',
    body: 'Push notifications are working.',
    data: { entityId: '' },
  });

  if (reached > 0) {
    ok(`Delivered to ${reached} of ${devices.length} device(s)`);
    console.log('\nIf nothing appeared on the phone, the token was accepted but the');
    console.log('notification was not shown. On iOS that is almost always the APNs key');
    console.log('missing from the Firebase project; on Android, notifications turned off');
    console.log('for the app at the system level.\n');
  } else {
    bad(
      'Nothing was delivered',
      'Read the FCM error code printed above. messaging/third-party-auth-error ' +
        'means Apple refused the APNs key uploaded to Firebase (wrong Key ID or ' +
        'Team ID, a revoked key, or a key limited to Sandbox while TestFlight and ' +
        'the App Store use Production); the phone stays registered, so fix the ' +
        'key and run this again. registration-token-not-registered means the ' +
        'registration was dead and has been removed: re-open the app to register again.'
    );
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(`\nUnexpected failure: ${err.message}\n`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
