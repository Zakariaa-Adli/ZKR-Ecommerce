# Implementation Log

## 2026-12-16 — Baseline review and documentation

### Objective

Verify inherited M1/M2/M2.1 work, preserve user changes, establish documentation.

### State observed

- Branch `master`; baseline HEAD `071d190d8cdc84ce6dc1b4a55afc9d0914b3d776`.
- User-owned changes preserved: deleted `public/logo.png` and untracked `public/ZKR-Monochrome White.jpg`.
- No database or Stripe API contact.

### Files / commits

- Created `docs/payment-reconciliation/` with six required documents.
- Preserved existing `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.*` and `ZKR_PAYMENT_RECONCILIATION_DECISIONS.md`.
- Commit `0bd397b docs(payments): establish reconciliation project documentation`.

### Validation

Documentation review only; no code behavior changed.

## 2026-12-16 — M1/M2/M2.1 foundation and safety corrections

### Objective

Commit inherited payment foundation and close M2.1 audit findings before M3.

### Implementation

- M1 schema/migration and M1 tests preserved.
- M2 checkout idempotency, Session persistence, reconciliation lookup, duplicate-cart client guards and tests preserved.
- H1: atomic release/cancel paths update active `PaymentAttempt` in the same transaction (`order-recovery-core.ts`, `order-recovery.ts`); generic release marks attempts FAILED.
- M2: lookup window includes bounded 15-minute trailing grace after Stripe retention (`SESSION_LOOKUP_TRAILING_GRACE_MS`); uncertain post-retention outcomes still refuse automatic second Session creation.
- M3 audit finding: additive `PaymentAttempt.cartFingerprint`, `activeSlot`, unique `(userId, activeSlot)` and server-side active cart conflict handling; terminal states clear the slot.
- L2 start: strict Session/PaymentIntent verification module and stricter `verifyStripeSessionForAttempt`.
- Reservation rows created at checkout and released only under guarded status.
- Removed legacy unsafe order creation exports from `src/services/order.service.ts` in the earlier working tree.

### Files / commits

- Additive migration `prisma/migrations/20261216000000_m2_1_active_checkout_slot/migration.sql`.
- Commit `b408432 feat(payments): add idempotent checkout foundation and safety corrections`.

### Tests / validation

- `npm run test:m1`: 10 passed.
- `npm run test:m2`: 38 passed.
- `npm run test:recovery`: 3 passed.
- `npm test`: 62 passed.
- `npx tsc --noEmit`, `npm run lint`, `npx prisma validate`, `npx prisma generate`: passed (dummy localhost URL only).
- No real DB or Stripe call.

## 2026-12-16 — M3/M4/M5 verified webhooks, outbox, fulfillment protection and refunds

### Objective

Close strict verification gap, implement durable webhook inbox and transactional outbox, enforce reservation/admin transition rules, and add refund lifecycle.

### Implementation

- Strict verification module `src/lib/payment-verification.ts`: checks event/session/PaymentIntent livemode, configured mode, stored session ID, metadata attempt/order DB ID/order number/legacy orderId, `client_reference_id`, exact integer minor amount/currency, paid/complete Session, succeeded PaymentIntent and received amount, local pending order and no prior refunds.
- Webhook processor `src/lib/payment-webhook.ts`: raw body signature verification via adapter, inbox persistence/claim/lease/retry/dead-letter/review, duplicate/paid shortcut, authoritative Session/PaymentIntent retrieval, release handling for expired/async-failed sessions only when authoritative and not paid, safe diagnostics.
- Prisma webhook repository: atomic `confirmPaid`, guarded attempt/order updates, reservation consumption via core helper, `OrderTransition`, outbox upsert; release path uses guarded `releaseUnpaidOrderInTransaction`; review flags known records; retry/backoff/dead letter.
- Replaced legacy `/api/webhooks/stripe` route with the new processor and Prisma adapters.
- Stripe adapter maps `payment_intent`, PaymentIntent retrieval, refund creation/retrieval and charge refund listing (no API calls in tests).
- Outbox processor/repository: bounded claim with lease, idempotent send callback, retry backoff, dead letter, confirmation and refund email formatting via existing Resend helpers.
- M4: reservation consumption helper guarded by `RESERVED`; admin fulfillment policy and service restrict generic admin status changes to forward fulfillment transitions for paid/partially-refunded orders and write actor/source/reason `OrderTransition`; `adminUpdateOrderStatus` uses it.
- M5: additive `Refund.idempotencyKey` unique nullable migration; integer minor-unit money parser and amount policy; idempotent `requestRefund` with deterministic Stripe idempotency key; definitive vs uncertain Stripe creation failure handling; verified refund event processor for `refund.created`, `refund.updated`, `refund.failed`, `charge.refunded`; guarded partial/full application, failure recording, refund transition audit and notification outbox. Succeeded refunds cannot downgrade; unknown/mismatched refunds go to review.

### Files / commits

- `prisma/schema.prisma` additive fields (`Refund.idempotencyKey`, later M6 lease fields in same schema commit), migrations `20261216010000_m5_refund_idempotency/`.
- New: `payment-verification.ts`, `payment-webhook.ts`, `payment-webhook-repository.ts`, `payment-outbox.ts`, `payment-outbox-repository.ts`, `order-transition-policy.ts`, `order-transition-service.ts`, `refund-policy.ts`, `refund-service.ts`, `refund-repository.ts`, `structured-logger.ts` (core logger included here because checkout service imports it).
- Modified: `checkout-idempotency.ts`, `checkout-service.ts`, `checkout-types.ts`, `order-recovery-core.ts`, `stripe.ts`, `admin-order.service.ts`, webhook route, `package.json`.
- Tests: `tests/payment-m3.test.ts` (9), `tests/payment-m4.test.ts` (6), `tests/payment-m5.test.ts` (7).
- Commit `3eb7f28 feat(payments): add verified webhook inbox, fulfillment policy and refund lifecycle`.

### Validation after implementation

- M3 9 passed; M4 6 passed; M5 7 passed.
- TypeScript and lint passed; Prisma validate/generate passed with dummy localhost URL.
- All tests are offline/mock/in-memory; no real Stripe/DB calls.

## 2026-12-16 — M6 bounded reconciliation worker and scheduling fallback

### Objective

Detect and safely reconcile inconsistent payment states with bounded work, leasing and secret-protected scheduling.

### Implementation

- Additive `ReconciliationRun.leaseOwner`, `leaseExpiresAt` plus partial unique index for one RUNNING row per job; stale leases expire to FAILED.
- `payment-confirm-core.ts` shares atomic PAID transaction for reconciliation with `source='reconciliation'`.
- `reconciliation.ts` bounded worker:
  - scans stale CREATING/OPEN attempts, verifies authoritative Session/PaymentIntent association and payment confirmation, releases only authoritative expired unpaid sessions, flags mismatches/review;
  - distinguishes transient Stripe errors (retry next run) from definitive/review errors;
  - scans stale PENDING refunds with Stripe refund ID, retrieves and applies verified refund; flags missing Stripe ID for review without re-issuing;
  - releases expired webhook PROCESSING leases, counts dead-letter/failed/review events;
  - invokes bounded outbox processor;
  - flags local paid-without-paid-attempt and consumed-reservation-on-unpaid inconsistencies without destructive correction;
  - emits integration-ready alert callback and structured counts.
- `reconciliation-repository.ts` Prisma implementation; `operational-auth.ts` constant-time secret verification.
- Endpoint `POST /api/internal/reconciliation` requires `RECONCILIATION_SECRET`/header or Bearer, rate limited, bounded limit, returns safe counts only.
- Neon Functions/Triggers not assumed; external scheduler fallback documented.

### Files / commits

- Migration `prisma/migrations/20261216020000_m6_reconciliation_lease/migration.sql`.
- New: `payment-confirm-core.ts`, `reconciliation.ts`, `reconciliation-repository.ts`, `operational-auth.ts`, `rate-limit.ts` (needed by endpoint), internal reconciliation route, `tests/payment-m6.test.ts`.
- Commit `c7d42de feat(payments): add bounded reconciliation worker and safe scheduling endpoint`.

### Validation

- M6 5 passed; TypeScript/lint passed; Prisma validate/generate passed with dummy URL.
- No real DB/Stripe call.

## 2026-12-16 — M7 monitoring, security and operational recovery

### Objective

Provide structured logs, health/metrics, dead-letter visibility, safe recovery controls and endpoint protection.

### Implementation

- Structured logger `structured-logger.ts` redacts sensitive keys/values and PII-like fields, bounds depth/length, emits JSON with timestamp. Checkout console logger now uses it.
- In-memory fixed-window rate limiter (best-effort layer) used on internal endpoints.
- Operational repository aggregates counts by model status without PII and reads latest reconciliation run; health snapshot classifier returns `ok | degraded | unhealthy`, checks and flat metrics; stale RUNNING lease and failed run degrade health.
- `GET /api/internal/health` and `GET /api/internal/metrics`: require `OPERATIONS_SECRET` header/Bearer, rate limited 120/min, return safe snapshot/metrics, 503 if DB down.
- `POST /api/internal/recovery`: requires `OPERATIONS_SECRET`, rate limited 10/min, supports bounded `requeue_outbox` (resets DEAD_LETTER outbox to PENDING with attempts 0) with optional ID validation.
- Reconciliation endpoint rate limited 30/min.
- Legacy `tests/stripe.webhook.test.ts` gated behind `STRIPE_TEST_MODE_E2E=1` with explicit M8 blocked message because it asserts pre-M3 metadata-only behavior; not claimed as passed.

### Files / commits

- New: `operational-health.ts`, `operational-repository.ts`, internal health/metrics/recovery routes, `tests/payment-m7.test.ts`.
- Modified: `tests/stripe.webhook.test.ts` (explicit opt-in gate), `checkout-service.ts` logger (in earlier commit), `reconciliation/route.ts` rate limit (in M6 commit).
- Commit `717e4eb feat(payments): add operational health, metrics and recovery controls`.

### Validation

- M7 4 passed; full focused matrix M1 10, M2 38, recovery 3, M3 9, M4 6, M5 7, M6 5, M7 4 all passed; `npm test` 62 passed; TypeScript/lint/Prisma validate passed.
- Build not run (requires reachable build-time DB); no DB integration/browser/Stripe tests run.

## 2026-12-16 — Documentation delivery and push

### Objective

Publish verified code and operational documentation.

### Commit / push

- Documentation commit `3f2160b docs(payments): record reconciliation implementation, operations and handoff`.
- Fast-forward pushed commits `0bd397b`, `b408432`, `3eb7f28`, `c7d42de`, `717e4eb`, `3f2160b` to `origin/master`; remote was 0 behind / 6 ahead before push; no force push used.
- User-owned `public/logo.png` deletion and `public/ZKR-Monochrome White.jpg` remain uncommitted and untouched.

## 2026-12-16 — M8 test-mode preparation and remaining blocker

### Objective

Prepare real Stripe test-mode verification infrastructure/checklist without claiming unperformed tests.

### Status

**BLOCKED BY EXTERNAL CREDENTIALS.** Offline/mocked coverage for M3–M7 is implemented. Real test-mode checkout, webhook delivery, retry, refund and database integration verification have NOT been performed. Exact required setup and checklist are in `TESTING_AND_OPERATIONS.md`. Missing: authorized `sk_test_...`, test webhook secret, webhook forwarding endpoint, disposable PostgreSQL, optional test email key, and confirmation that Neon Functions/Triggers or external scheduler should be used.

### Known limitations

- Legacy `tests/stripe.webhook.test.ts` must be updated to strict verification and passing Stripe test-mode fixtures before it can be counted as passing.
- M1–M7 DB transactions/constraints were validated by schema validation and mocked repositories, not executed against PostgreSQL in this session.

## 2026-12-16 — Independent audit remediation Batch A

### Findings verified

- **F-01 confirmed:** `consumeReservationsInTransaction` wrote a nonexistent `InventoryReservation.consumedAt` field, so real Prisma PAID confirmation failed.
- **F-13 confirmed:** webhook repository duplicated `confirmPaidInTransaction` instead of calling the shared core.

### Implementation

- Added nullable `InventoryReservation.consumedAt` to Prisma schema and additive migration `20261216030000_m1_consumed_at`.
- `payment-webhook-repository.confirmPaid` now delegates to `confirmPaidInTransaction`; webhook and reconciliation share one atomic PAID transaction.
- Added `tests/payment-db.integration.test.ts` with opt-in disposable PostgreSQL checks for PAID confirmation/rollback and concurrent refund reservation.
- Added `npm run test:payments:db`; tests require `PAYMENT_DB_INTEGRATION_URL` and `PAYMENT_DB_INTEGRATION_CONFIRM_DISPOSABLE=1` and refuse the configured DATABASE_URL/DIRECT_URL.

### Files changed

- `prisma/schema.prisma`, `prisma/migrations/20261216030000_m1_consumed_at/migration.sql`
- `src/lib/payment-webhook-repository.ts`
- `tests/payment-foundation.test.ts`, `tests/payment-db.integration.test.ts`, `package.json`

### Validation

- `npx prisma validate`: PASS.
- `npx prisma generate`: PASS (Prisma Client 5.14.0).
- `npx tsc --noEmit`: PASS.
- `npm run test:m1`: 11 passed.
- `npm run test:m3`: 9 passed.
- `npm run test:recovery`: 3 passed.
- `npm run test:payments:db`: 2 skipped (no disposable PostgreSQL URL; configured URL is Neon production and was not used).
- Code commit: `966a13ed3546e8b9a195339ede3ca260e213bcec` (`fix(payments): unify PAID confirmation and add consumedAt migration`). Documentation follow-up commit records and pushes this result.

## 2026-12-16 — Independent audit remediation Batch B

### Findings verified

- **F-02 confirmed:** refund validation read pending totals without a lock; concurrent different-key refunds could both pass.
- **F-03 confirmed:** `attachStripeRefund` unconditionally reset status to PENDING and cleared `refundedAt`; webhook before attachment returned not found.
- **F-04 confirmed:** `requestRefund` had no production route/server action or dedicated authorization permission.
- **F-07 confirmed:** refund review outcomes flagged only the webhook event, not the local Refund/Order.

### Implementation

- `createPending` locks the Order row with `SELECT ... FOR UPDATE` before re-reading pending refunds and inserting; retries serialization/deadlock failures up to 3 attempts in `refund-repository.ts`.
- `applyVerifiedRefund` locks the Order row before applying and re-reads; supports webhook-before-attachment using Stripe creation metadata `refundDbId` only after payment/amount/currency verification and conflict checks.
- Added `decideRefundAttachment` in `refund-policy.ts`: conflicting Stripe IDs reject, terminal SUCCEEDED/FAILED/CANCELED states are never downgraded, attachment only fills provider IDs and terminal failure state.
- Refund webhook review outcomes now return local refund/order IDs; `markEventNeedsReview` flags Refund with `NEEDS_REVIEW:<reason>` and Order `needsReview`.
- Added dedicated `refunds:write` permission (MANAGER/ADMIN/SUPER_ADMIN), pure `executeAdminRefund`/validation in `admin-refund.ts`, and authenticated server action `adminRequestRefund` in `src/services/admin-refund.service.ts`. Actor identity comes from `requirePermission('refunds:write')`; authorization runs before validation and Stripe.
- Added unit regressions in `tests/payment-m5.test.ts` (now 10 tests) and DB-C integration test for attachment monotonicity, conflicting IDs, and metadata attach race.

### Files changed

- `src/lib/refund-policy.ts`, `src/lib/refund-repository.ts`, `src/lib/refund-service.ts`
- `src/lib/payment-webhook.ts`, `src/lib/payment-webhook-repository.ts`
- `src/lib/permissions.ts`, `src/lib/admin-refund.ts`, `src/services/admin-refund.service.ts`
- `tests/payment-m5.test.ts`, `tests/payment-db.integration.test.ts`

### Validation

- `npx tsc --noEmit`: PASS.
- `npm run test:m5`: 10 passed.
- `npm run test:m3`: 9 passed; `npm run test:m2`: 38 passed.
- Real PostgreSQL integration tests remain not run (no disposable DB).
- Code commit: `4dc4c8fa9d94385ec3ee9a8ceea803aee485fea2` (`fix(payments): serialize refunds and add authorized refund action`).

## 2026-12-16 — Independent audit remediation Batch C

### Findings verified

- **F-05 confirmed:** outbox claim did not fence completion with a lease token, so a stale worker could overwrite a newly claimed row's status; dead-letter requeue selected and updated rows without a hard bounded selected set.
- **F-06 confirmed:** Resend SDK 3.2.0 exposes no typed idempotency-key option, so exactly-once email delivery cannot be claimed. Delivery is at-least-once/best-effort.
- **F-12 confirmed:** reconciliation had no lease renewal heartbeat and mutations/finish were not fenced by run ownership, so a paused worker could mutate or finish after lease loss.
- Also hardened webhook unpaid release: only authoritative expired Sessions or async-failed complete/unpaid Sessions release orders; open/uncertain Sessions go to review instead of releasing stock.

### Implementation

- Added nullable `OutboxMessage.leaseToken` (`prisma/schema.prisma`) and additive migration `20261216040000_outbox_lease_token`.
- `payment-outbox-repository.ts` writes a per-claim UUID token; `markSent`/`markFailed` are conditional on status plus token and return `STALE`/`false` when stale. `payment-outbox.ts` accepts and passes the token and ignores stale completions.
- `operational-repository.ts` requeues dead-letter outbox in a transaction: bounded `findMany` selection (clamped limit) then guarded `updateMany` by selected IDs, resetting attempts and clearing lease fields.
- `payment-webhook.ts` release rules require `session.status === 'expired'` or (`checkout.session.async_payment_failed` with complete + unpaid); other states flag review with `SESSION_NOT_AUTHORITATIVELY_RELEASABLE`.
- `reconciliation.ts` generates a UUID worker owner, renews the lease periodically and before mutations, treats lost leases as `ReconciliationLeaseLost` and stops/fails the run without further writes; `finishRun` includes owner and stale finishes do not overwrite newer runs. `reconciliation-repository.ts` verifies run ID/owner/unexpired lease inside mutation transactions and guards renew/finish/lease-sensitive operations.
- Updated M3/M6/M7 unit tests and added DB-D/DB-E integration coverage (not executed without disposable PostgreSQL).

### Files changed

- `prisma/schema.prisma`, `prisma/migrations/20261216040000_outbox_lease_token/migration.sql`
- `src/lib/payment-outbox.ts`, `src/lib/payment-outbox-repository.ts`, `src/lib/operational-repository.ts`
- `src/lib/payment-webhook.ts`, `src/lib/reconciliation.ts`, `src/lib/reconciliation-repository.ts`
- `tests/payment-m3.test.ts`, `tests/payment-m6.test.ts`, `tests/payment-m7.test.ts`, `tests/payment-db.integration.test.ts`

### Validation

- `npx prisma validate`: PASS.
- `npx prisma generate`: PASS (Prisma Client 5.14.0).
- `npx tsc --noEmit`: PASS.
- `npm run test:m1`: 11 passed.
- `npm run test:m2`: 38 passed.
- `npm run test:recovery`: 3 passed.
- `npm run test:m3`: 11 passed.
- `npm run test:m4`: 6 passed.
- `npm run test:m5`: 10 passed.
- `npm run test:m6`: 7 passed.
- `npm run test:m7`: 5 passed.
- `npm run test:payments:db`: 5 skipped (no disposable PostgreSQL URL; configured Neon production URL was not used).
- Code commit: `0945f31` (`fix(payments): fence outbox and reconciliation leases`). Documentation follow-up commit records and pushes this result.

### Migration impact

- `20261216040000_outbox_lease_token` is additive and adds nullable `outbox_messages.leaseToken`; no backfill. Real PostgreSQL execution of DB-D/DB-E remains NOT RUN.
