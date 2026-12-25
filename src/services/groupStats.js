const prisma = require('../config/prisma');

/**
 * How often an athlete has trained with other people, for the group badges.
 *
 * Counts Cliques where they and at least one other person each saved a workout,
 * so inviting somebody who never turned up earns nothing. Several workouts
 * saved in one Clique still count as one time.
 */
async function groupStatsFor(userId) {
  const [row] = await prisma.$queryRaw`
    WITH mine AS (
      SELECT DISTINCT "cliqueSessionId" AS id
      FROM "Activity"
      WHERE "userId" = ${userId} AND "cliqueSessionId" IS NOT NULL
    ), together AS (
      SELECT DISTINCT a."userId" AS partner, a."cliqueSessionId" AS id
      FROM "Activity" a
      JOIN mine ON mine.id = a."cliqueSessionId"
      WHERE a."userId" <> ${userId}
    )
    SELECT
      (SELECT COUNT(DISTINCT id) FROM together)::int AS "sessions",
      COALESCE((
        SELECT MAX(n) FROM (SELECT COUNT(*) AS n FROM together GROUP BY partner) p
      ), 0)::int AS "mostWithOnePartner"`;
  return row;
}

module.exports = { groupStatsFor };
