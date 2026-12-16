-- Additive remediation: fencing token for transactional outbox claims.
ALTER TABLE "outbox_messages" ADD COLUMN "leaseToken" TEXT;
