# Payment Reconciliation Project Master Plan

## Objective

Provide a safe, auditable payment lifecycle for ZKR Ecommerce: idempotent checkout, strict Stripe verification, durable webhook processing, transactional email outbox, inventory reservation enforcement, refunds, bounded reconciliation, and secret-protected operational recovery.

## Existing architecture references

Preserved as project history and not overwritten:

- `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.md`
- `ZKR_PAYMENT_RECONCILIATION_DECISIONS.md`
- `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.html`
- `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.pdf`

`docs/payment-reconciliation/` is the current operational documentation.

## Current implementation status

| Batch | Scope | Status |
|---|---|---|
| M1 | Payment data foundation, additive schema and migration | Completed and committed; migration chain rehearsed on disposable PostgreSQL 19; production not applied |
| M2 | Idempotent checkout and Stripe Session persistence | Completed and committed |
| M2.1 | Audit corrections: alternate release paths, lookup grace, server active slot, strict verification | Completed and committed |
| M3 | Durable webhook inbox, strict verification, atomic PAID, transactional outbox, async email retries | Completed; offline and real PostgreSQL tests pass; real Stripe test-mode verification is M8 |
| M4 | Reservation consumption/release guards and admin fulfillment policy/audit | Completed; offline and real PostgreSQL tests pass |
| M5 | Refund records, partial/full logic, idempotency, verified refund events, audit/outbox | Completed; authorized admin refund endpoint/UI added; real Stripe Test Mode partial/full refunds verified in M8 |
| M6 | Bounded reconciliation worker, database lease and secret-protected schedule endpoint | Completed; real Stripe adapter reconciliation endpoint verified in M8 |
| M7 | Structured logs, metrics/health, dead-letter visibility, recovery controls, rate limiting | Completed; offline tests pass and real Redis integration verified 5/5 in Linux CI |
| M8 | Real Stripe Test Mode verification | **COMPLETED — PASSED** on 2026-12-19: real hosted Checkout payments, real Stripe CLI webhook forwarding, disposable PostgreSQL/Redis, scenarios A–F and negative/reconciliation checks all passed; Linux CI `Payment Verification` also passed (DB 8/8, Redis 5/5, build 48/48, offline 167 passed, 0 skipped) |

## Batch dependencies

- M3 depends on M2.1 strict Session verification and atomic release.
- M4 depends on M3 reservation consumption and order transitions.
- M5 depends on M3 verification/inbox and M4 audit transitions.
- M6 depends on M3 inbox/outbox, M4 reservations and M5 verified refund application.
- M7 depends on M6 diagnostics and operational state.
- M8 was executed on M3–M7 using protected GitHub Environment `m8-stripe-test-mode`, five configured secrets, a dedicated Test Mode account verified to `acct_1UmXOH0n1mVoNZZH` with same-account publishable-key verification, Stripe CLI 1.56.4 webhook forwarding, separate disposable PostgreSQL databases (`zkr_m8`, `zkr_m8_tests`) and Redis, and the deterministic driver `tests/m8-stripe-e2e.test.ts` pinned by SHA-256. `STRIPE_WEBHOOK_SECRET` is generated per listener session and supplied to the app at runtime.

## Implemented architecture summary

### Checkout and attempts

- `PaymentAttempt` has unique `(userId, idempotencyKey)` and an active checkout slot `(userId, activeSlot)` where `activeSlot` stores the cart fingerprint only while an attempt is active.
- A duplicate active cart returns the existing attempt/session or a recoverable 409 conflict; terminal attempts clear the active slot.
- Session lookup uses 24-hour retention plus a bounded 15-minute trailing grace. Uncertain post-retention outcomes never create a second Stripe Session automatically.
- Checkout creates guarded `InventoryReservation` rows in `RESERVED` state.

### Webhooks and payment confirmation

- `POST /api/webhooks/stripe` reads the raw body, verifies the Stripe signature, and writes `WebhookEvent` with unique `(provider, eventId)`.
- Event lifecycle uses `RECEIVED -> PROCESSING -> PROCESSED | IGNORED | NEEDS_REVIEW | FAILED | DEAD_LETTER` with lease expiry and bounded exponential retry.
- `src/lib/payment-verification.ts` validates configured livemode, event/session/PaymentIntent livemode, stored Session ID, `metadata.attemptId`, `metadata.orderDbId`, `metadata.orderNumber`, legacy `metadata.orderId`, `client_reference_id`, exact integer minor-unit amount, currency, paid/complete Session state, succeeded PaymentIntent with received amount, and local order/attempt state.
- Any mismatch marks known order/attempt/event records for review and never marks PAID or changes stock.
- The verified PAID transaction (`confirmPaidInTransaction`) atomically updates attempt to PAID (`activeSlot` cleared), order to PAID/CONFIRMED, consumes `RESERVED` reservations, writes `OrderTransition`, and upserts one `OutboxMessage` keyed by `order-confirmed:<orderId>`.

### Outbox

- Email delivery is asynchronous through `OutboxMessage` with lease claim, bounded retries, exponential backoff, and dead-letter state.
- Sending happens through injected sender using existing Resend helpers; no email is sent before verified payment.

### Inventory and admin fulfillment

- Reservations move `RESERVED -> CONSUMED` only on verified PAID, and `RESERVED -> RELEASED` with guarded stock increment on unpaid release/cancel.
- Generic admin status action now uses `order-transition-policy.ts`/`order-transition-service.ts`: only forward fulfillment transitions for paid orders (`PENDING/CONFIRMED -> PROCESSING -> SHIPPED -> DELIVERED`), with guarded update and `OrderTransition` actor/role/reason audit.
- Payment/cancellation/refund states cannot be changed through the generic admin fulfillment action.

### Refunds

- `Refund` has additive `idempotencyKey` (unique nullable) in addition to unique `stripeRefundId`.
- `requestRefund` validates against captured total, already-refunded and pending amounts in exact integer minor units inside the transaction; deterministic Stripe idempotency key `zkr-refund:<orderId>:<idempotencyKey>` prevents duplicate provider refunds.
- Authoritative refund events (`refund.created`, `refund.updated`, `refund.failed`, `charge.refunded`) are retrieved from Stripe and verified for livemode, amount, currency, PaymentIntent and local refund/order consistency.
- Only verified succeeded refunds update order `amountRefundedMinor`, `PARTIALLY_REFUNDED` vs `REFUNDED` status, audit transition and refund notification outbox. Partial refunds never become full refunds; succeeded refunds cannot be downgraded.
- Uncertain creation outcomes remain PENDING with an uncertainty reason for reconciliation/manual review.

### Reconciliation

- `runReconciliation` is bounded per run and holds a single-running lease per job using `ReconciliationRun` lease fields plus a partial unique index in the additive M6 migration.
- It checks stale `CREATING`/`OPEN` attempts with authoritative Stripe Session/PaymentIntent data, confirms verified paid sessions, releases authoritatively expired unpaid sessions, applies pending verified refunds, flags stale refund creation, releases expired webhook leases, counts dead letters, processes bounded outbox batches, and flags local relational inconsistencies for review.
- It never automatically creates refunds, creates Sessions, or performs destructive financial corrections.
- Scheduling fallback: `POST /api/internal/reconciliation` with `RECONCILIATION_SECRET`. Neon Functions/Triggers are not assumed to exist.

### Operations

- Internal endpoints require secrets in headers (`x-operations-secret` or `Authorization: Bearer ...`; reconciliation accepts `x-reconciliation-secret` or Bearer).
- `GET /api/internal/health`, `GET /api/internal/metrics`, `POST /api/internal/recovery` (action `requeue_outbox`), and `POST /api/internal/reconciliation` are rate limited and return safe counts/status only.
- Structured JSON logger redacts sensitive keys/values and PII-like fields.

## Core financial and security invariants

1. The database is authoritative for order, attempt, reservation, refund, inbox and outbox state.
2. No order becomes PAID without raw-body signature verification and authoritative Stripe object verification.
3. Any verification mismatch never confirms payment and never changes stock; known records are moved to review.
4. Webhook dedupe by `(provider, eventId)` plus guarded transitions prevents duplicate financial effects.
5. Confirmation email rows are created in the same transaction as PAID; delivery is asynchronous and deduplicated.
6. Stock restoration and consumption are guarded by reservation status; no double restore.
7. Refund amounts use exact integer minor units; partial and full refunds are distinct; client amounts/statuses are not trusted.
8. Reconciliation is idempotent, bounded, leased and non-destructive.
9. Logs and operational endpoints expose no secrets, customer personal data or raw payment credentials.
10. Production databases and live Stripe credentials are never used for local tests.

## Current limitations and notes

- M8 real Stripe Test Mode E2E scenarios A–F passed on 2026-12-19 using the real application, Stripe Test Mode, Stripe CLI webhook forwarding, disposable PostgreSQL and Redis. Offline suites remain separate evidence.
- Windows host Application Control still blocks the native Prisma engine DLL and build static export; Linux CI is the authoritative native/build/Redis environment. No Windows security policy was changed.
- Production migrations are intentionally not applied; all additive migrations (`20261215000000` through `20261216050000`) remain applied only to disposable test databases. `prisma migrate deploy` is the only supported apply command because Prisma does not model CHECK constraints or the M6 partial unique index. The deferred duplicate `orders.paymentId` unique index remains pending a clean precheck.
- Email delivery through Resend remains at-least-once/best-effort; Resend SDK 3.2.0 has no typed idempotency-key option. M8 verified transactional outbox rows with zero `SENT` emails.
- Refunds do not automatically restock inventory, per established business rules.
- Full manual visual/accessibility review of every screen and responsive size was not performed; automated SSR and Playwright checks covered the checked states.
- Test Mode Stripe objects from verification remain in the dedicated Test Mode account; no live payments or real customer data were used. The account reports `charges_enabled=false`, which did not block Test Mode Checkout.
- Protected user files `public/logo.png` and `public/ZKR-Monochrome White.jpg` remain untouched and uncommitted.

## Next actions

1. No required backend, frontend-integration, CI or Stripe Test Mode E2E work remains for this mission.
2. Production rollout requires separate authorization: backup, prechecks, validated migration rollout, deployment configuration, live-mode Stripe activation and operational monitoring.
3. Optional future follow-ups: fuller visual/accessibility review, production observability tuning, and evaluation of exactly-once email delivery if the email provider adds idempotency support.

## Audit remediation progress

- Batch A complete in code: F-01 and F-13 fixed, additive `consumedAt` migration added, shared PAID transaction, opt-in PostgreSQL integration test added. Real database execution remains blocked by unavailable disposable infrastructure.
- Batch B complete in code: F-02/F-03/F-04/F-07 fixed with row-lock serialization, monotonic refund attachment, metadata race handling, local review propagation and an authorized admin refund server action (`refunds:write`).
- Batch C complete in code: F-05/F-06/F-12 addressed with authoritative webhook release rules, outbox lease-token fencing and bounded requeue, reconciliation lease heartbeat/fencing, and honest at-least-once email delivery documentation.
- Batch D complete in code: F-09 (shared Redis rate limits, production fail-closed), F-11 (explicit Stripe mode) and F-15 (bounded request bodies/content-type, 413/415) addressed (`8d240b6`); F-14 email provider error redaction was added with structured logging (`8e942a6`) and hardened in Batch F (`f9cb500`).
- Batch E complete in code: F-10 addressed with additive `NOT VALID` CHECK constraints migration `20261216050000_payment_invariants`, DB-F integration tests, and documented precheck SQL/runbook (`85c6ecf`).
- Final verification / Batch F (`f9cb5001e2447f405a07a37dc7ace86568bdec68`): F-08 dead-letter requeue bounded with transactional `FOR UPDATE SKIP LOCKED` selection; F-14 email failure descriptions/recipient redaction hardened; DB-G webhook release and DB-H concurrent requeue/outbox tests added; lazy default Prisma client loading added in payment repositories. Real PostgreSQL 19 disposable verification: migration chain + legacy rehearsal PASS, DB-A–DB-H 8/8 PASS in two runs. Offline: M1 11, M2 38, recovery 3, M3 12, M4 6, M5 10, M6 7, M7 10, `npm test` 62, tsc/lint/prisma validate/generate PASS. Production build blocked at static export by Application Control engine policy. F-01–F-15 are PASS in code/tests with limitations recorded in `CURRENT_STATE.md`. Historical M8 verdict at that time: **NOT READY FOR M8** (build environment + external Stripe test credentials/webhook forwarding).
- M8 final verification (2026-12-19): real Stripe Test Mode E2E workflow `.github/workflows/payment-m8-e2e.yml` passed scenarios A–F with real hosted Checkout payments, real webhook forwarding, disposable PostgreSQL/Redis, mismatch/review checks, real partial/full refunds and reconciliation. Linux CI `Payment Verification` passed on the same verified code: DB 8/8, real Redis 5/5, build 48/48, offline 167 passed, zero skipped. Earlier `1b10973`/`50034303403` results are historical. Final verdict: **COMPLETE — ALL REQUIRED TESTS PASSED** for the requested scope.
