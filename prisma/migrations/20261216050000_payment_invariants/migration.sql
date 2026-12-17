-- Additive remediation F-10: CHECK constraints for financial and inventory
-- invariants. All constraints use NOT VALID so the migration does not scan or
-- reject historical rows. PostgreSQL still enforces NOT VALID constraints for
-- all new inserts and updates.
--
-- Run the read-only prechecks in docs/payment-reconciliation/TESTING_AND_OPERATIONS.md
-- ("Migration prechecks and rehearsal") on the target database before applying.
-- After cleanup, validate each constraint explicitly with ALTER TABLE ... VALIDATE CONSTRAINT.
--
-- This migration must be applied with `prisma migrate deploy` only. Do not use
-- `prisma migrate dev` or `prisma db push`: Prisma does not model CHECK
-- constraints or the partial unique index on reconciliation_runs, so both tools
-- can report drift or try to drop them.

ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_amountMinor_positive"
  CHECK ("amountMinor" > 0) NOT VALID;

ALTER TABLE "orders"
  ADD CONSTRAINT "orders_amountRefundedMinor_nonnegative"
  CHECK ("amountRefundedMinor" >= 0) NOT VALID;

ALTER TABLE "inventory_reservations"
  ADD CONSTRAINT "inventory_reservations_quantity_positive"
  CHECK ("quantity" > 0) NOT VALID;

ALTER TABLE "products"
  ADD CONSTRAINT "products_stock_nonnegative"
  CHECK ("stock" >= 0) NOT VALID;

ALTER TABLE "product_variants"
  ADD CONSTRAINT "product_variants_stock_nonnegative"
  CHECK ("stock" >= 0) NOT VALID;
