-- Push notifications: the phones to send to, and what each athlete wants sent.

-- Which store a registration belongs to. Needed when a send fails, since the
-- two platforms report a dead installation differently.
DO $$ BEGIN
    CREATE TYPE "DevicePlatform" AS ENUM ('ANDROID', 'IOS');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- One phone registered to receive push, addressed by its Firebase Installation
-- ID. An FID rather than the older FCM registration token: Firebase is moving
-- targeted sends onto FIDs and deprecating the token APIs on both sides.
CREATE TABLE IF NOT EXISTS "DeviceRegistration" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "fid" TEXT NOT NULL,
    "platform" "DevicePlatform" NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeviceRegistration_pkey" PRIMARY KEY ("id")
);

-- Unique on the FID alone, not on (user, fid): a phone handed to someone else
-- must stop receiving the previous account's notifications, which is what lets
-- registering move the row rather than add a second one.
CREATE UNIQUE INDEX IF NOT EXISTS "DeviceRegistration_fid_key" ON "DeviceRegistration"("fid");
CREATE INDEX IF NOT EXISTS "DeviceRegistration_userId_idx" ON "DeviceRegistration"("userId");

DO $$ BEGIN
    ALTER TABLE "DeviceRegistration" ADD CONSTRAINT "DeviceRegistration_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- What an athlete is willing to be interrupted by. No row means every default
-- here, so nobody has to opt in to be told they were invited to something.
CREATE TABLE IF NOT EXISTS "NotificationPreference" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "pushEnabled" BOOLEAN NOT NULL DEFAULT true,
    "likes" BOOLEAN NOT NULL DEFAULT true,
    "comments" BOOLEAN NOT NULL DEFAULT true,
    "follows" BOOLEAN NOT NULL DEFAULT true,
    "invites" BOOLEAN NOT NULL DEFAULT true,
    "messages" BOOLEAN NOT NULL DEFAULT true,
    "trybeEvents" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationPreference_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "NotificationPreference_userId_key"
    ON "NotificationPreference"("userId");

DO $$ BEGIN
    ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
