-- Subscriptions are now filled in only by RevenueCat, once Apple or Google has
-- taken the payment. Rows from before this have no store and count for nothing.
ALTER TABLE "Subscription" ADD COLUMN "store" TEXT,
ADD COLUMN "productId" TEXT,
ADD COLUMN "environment" TEXT,
ADD COLUMN "isTrial" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "lastEventAt" TIMESTAMP(3);
