/**
 * Settings for the tests. Loaded first, and set outright rather than defaulted,
 * so a .env pointing at a real database or real credentials is never used.
 *
 * The API tests need a throwaway PostgreSQL with the migrations applied:
 *
 *   DATABASE_URL=<throwaway> npx prisma migrate deploy
 *   TEST_DATABASE_URL=<throwaway> npm test
 *
 * Without TEST_DATABASE_URL they are skipped.
 */
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://nobody@127.0.0.1:1/none';
process.env.JWT_ACCESS_SECRET = 'test-access';
process.env.JWT_REFRESH_SECRET = 'test-refresh';
process.env.REVENUECAT_WEBHOOK_SECRET = 'test-webhook';
for (const name of [
  'FIREBASE_SERVICE_ACCOUNT',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'RESEND_API_KEY',
  'SMTP_HOST',
  'R2_ACCOUNT_ID',
]) {
  process.env[name] = '';
}

module.exports = { hasDatabase: Boolean(process.env.TEST_DATABASE_URL) };
