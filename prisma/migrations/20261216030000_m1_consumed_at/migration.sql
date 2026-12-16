-- Additive remediation: record when a RESERVED inventory reservation is consumed on verified PAID.
-- Nullable so existing reservation rows remain valid without a rewrite.
ALTER TABLE "inventory_reservations" ADD COLUMN "consumedAt" TIMESTAMP(3);
