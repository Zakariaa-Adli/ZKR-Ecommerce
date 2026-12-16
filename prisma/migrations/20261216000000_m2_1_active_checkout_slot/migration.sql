-- M2.1: additive server-side active checkout slot and cart fingerprint.
-- Existing rows keep NULL values. PostgreSQL allows multiple NULL values in a
-- unique index, so only active attempts participate in the duplicate-cart guard.
ALTER TABLE "payment_attempts"
  ADD COLUMN "cartFingerprint" TEXT,
  ADD COLUMN "activeSlot" TEXT;

CREATE UNIQUE INDEX "payment_attempts_userId_activeSlot_key"
  ON "payment_attempts"("userId", "activeSlot");
