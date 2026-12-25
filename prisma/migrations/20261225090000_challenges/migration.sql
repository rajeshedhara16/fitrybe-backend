-- Challenges: official ones published each month and ones run by a Trybe, with
-- everyone's progress kept beside them so a leaderboard is a single read.

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CHALLENGE';

ALTER TABLE "NotificationPreference"
  ADD COLUMN "challenges" BOOLEAN NOT NULL DEFAULT true;

CREATE TYPE "ChallengeMetric" AS ENUM ('DISTANCE', 'ACTIVE_TIME', 'WORKOUTS', 'STREAK');

CREATE TABLE "Challenge" (
  "id"           TEXT NOT NULL,
  "officialKey"  TEXT,
  "trybeId"      TEXT,
  "creatorId"    TEXT,
  "title"        TEXT NOT NULL,
  "description"  TEXT,
  "metric"       "ChallengeMetric" NOT NULL,
  "activityType" TEXT,
  "target"       INTEGER NOT NULL,
  "startsOn"     DATE NOT NULL,
  "endsOn"       DATE NOT NULL,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Challenge_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Challenge_officialKey_key" ON "Challenge"("officialKey");
CREATE INDEX "Challenge_trybeId_endsOn_idx" ON "Challenge"("trybeId", "endsOn");
CREATE INDEX "Challenge_endsOn_idx" ON "Challenge"("endsOn");

CREATE TABLE "ChallengeParticipant" (
  "id"              TEXT NOT NULL,
  "challengeId"     TEXT NOT NULL,
  "userId"          TEXT NOT NULL,
  "dayOffsets"      INTEGER[],
  "value"           INTEGER NOT NULL DEFAULT 0,
  "reachedAt"       TIMESTAMP(3),
  "completedAt"     TIMESTAMP(3),
  "congratulatedAt" TIMESTAMP(3),
  "joinedAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ChallengeParticipant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ChallengeParticipant_challengeId_userId_key" ON "ChallengeParticipant"("challengeId", "userId");
CREATE INDEX "ChallengeParticipant_userId_idx" ON "ChallengeParticipant"("userId");
CREATE INDEX "ChallengeParticipant_challengeId_value_reachedAt_idx" ON "ChallengeParticipant"("challengeId", "value" DESC, "reachedAt");

ALTER TABLE "Challenge" ADD CONSTRAINT "Challenge_trybeId_fkey"
  FOREIGN KEY ("trybeId") REFERENCES "Trybe"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Challenge" ADD CONSTRAINT "Challenge_creatorId_fkey"
  FOREIGN KEY ("creatorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ChallengeParticipant" ADD CONSTRAINT "ChallengeParticipant_challengeId_fkey"
  FOREIGN KEY ("challengeId") REFERENCES "Challenge"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ChallengeParticipant" ADD CONSTRAINT "ChallengeParticipant_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
