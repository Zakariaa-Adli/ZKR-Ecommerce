-- Additive: local idempotency key for admin/API refund requests.
-- Multiple NULL values remain allowed for historical rows.
ALTER TABLE "refunds" ADD COLUMN "idempotencyKey" TEXT;

CREATE UNIQUE INDEX "refunds_idempotencyKey_key" ON "refunds"("idempotencyKey");
