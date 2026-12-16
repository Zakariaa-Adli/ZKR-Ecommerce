-- Additive: explicit lease fields and a partial unique index that permits at
-- most one RUNNING reconciliation row per job. Prisma does not model partial
-- indexes, so the invariant is enforced by this migration.
ALTER TABLE "reconciliation_runs" ADD COLUMN "leaseOwner" TEXT;
ALTER TABLE "reconciliation_runs" ADD COLUMN "leaseExpiresAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "reconciliation_runs_single_running_job_key"
  ON "reconciliation_runs"("jobName")
  WHERE "status" = 'RUNNING';

CREATE INDEX "reconciliation_runs_jobName_status_leaseExpiresAt_idx"
  ON "reconciliation_runs"("jobName", "status", "leaseExpiresAt");
