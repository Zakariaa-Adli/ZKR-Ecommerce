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
| M5 | Refund records, partial/full logic, idempotency, verified refund events, audit/outbox | Completed; offline and real PostgreSQL tests pass; no real refunds issued |
| M6 | Bounded reconciliation worker, database lease and secret-protected schedule endpoint | Completed; offline and real PostgreSQL lease tests pass |
| M7 | Structured logs, metrics/health, dead-letter visibility, recovery controls, rate limiting | Completed; offline tests pass (Redis mocked) |
| M8 | Real Stripe test-mode verification | **M8 BLOCKED**; audit fixes pushed as `1b10973` and Linux CI run `50034303403` passed (DB-A–DB-H 8/8, 9 migrations and legacy rehearsal, build 48/48 pages, Redis 5/5, offline 165 passed, 0 skipped); Stripe Test Mode credentials, disposable infrastructure and webhook forwarding not provided; M8 not started |

## Batch dependencies

- M3 depends on M2.1 strict Session verification and atomic release.
- M4 depends on M3 reservation consumption and order transitions.
- M5 depends on M3 verification/inbox and M4 audit transitions.
- M6 depends on M3 inbox/outbox, M4 reservations and M5 verified refund application.
- M7 depends on M6 diagnostics and operational state.
- M8 depends on M3–M7 plus authorized `sk_test_...`, test webhook secret, webhook forwarding, disposable test database, and a running server.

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

## Current limitations and unresolved risks

- **M8 real Stripe Test Mode verification has not been performed and M8 has not started** because authorized Test Mode credentials and disposable infrastructure are not configured. Linux CI run `50034303403` on `1b10973` verified native Prisma + PostgreSQL DB-A–DB-H 8/8 (including updated DB-G review transition assertions), 9 migrations and legacy rehearsal, production build 48/48 pages, real Redis 5/5 and all offline suites/TypeScript/lint/Prisma with zero skipped tests.
- Windows host Application Control still blocks the native Prisma engine DLL and build static export; Linux CI is the authoritative native/build/Redis evidence. Earlier Windows WASM-adapter PostgreSQL 8/8 remains test-only historical evidence.
- Production migrations are intentionally not applied; all additive migrations (`20261215000000` through `20261216050000`) remain applied only to disposable test databases. `prisma migrate deploy` is the only supported apply command because Prisma does not model CHECK constraints or the M6 partial unique index. The deferred duplicate `orders.paymentId` unique index remains pending a clean precheck.
- Email delivery through Resend remains at-least-once/best-effort; Resend SDK 3.2.0 has no typed idempotency-key option.
- Real Stripe Test Mode E2E (scenarios A–F) has not been performed. `tests/stripe.webhook.test.ts` is now the offline strict signed suite (`test:stripe:offline`, 5 passed) with mocked Stripe responses; it is not a substitute for Test Mode E2E.
- No browser end-to-end test was run; admin refund UI exposure and refund restock UX remain follow-ups.
- M8 preflight requirements and safeguards are in `TESTING_AND_OPERATIONS.md`; configure secrets locally in untracked files or through approved GitHub Secrets, never in chat or committed `.env` files.

## Next actions

1. Keep baseline `1b10973` and passing Linux CI run `50034303403` as the verified code gate.
2. Configure authorized Stripe Test Mode credentials and disposable PostgreSQL/Redis/email infrastructure outside chat and Git, following the M8 preflight checklist in `TESTING_AND_OPERATIONS.md`; verify the safeguards before any external request.
3. Execute M8 scenarios A–F against the Linux app build with Stripe CLI or a Test Mode webhook endpoint; record exact event IDs/types, database transitions, stock, outbox/email, refunds, concurrency and recovery evidence.
4. Only after verified M8 evidence, record the final M8 verdict. Production migration/deployment remains unauthorized and was not performed.

## Audit remediation progress

- Batch A complete in code: F-01 and F-13 fixed, additive `consumedAt` migration added, shared PAID transaction, opt-in PostgreSQL integration test added. Real database execution remains blocked by unavailable disposable infrastructure.
- Batch B complete in code: F-02/F-03/F-04/F-07 fixed with row-lock serialization, monotonic refund attachment, metadata race handling, local review propagation and an authorized admin refund server action (`refunds:write`).
- Batch C complete in code: F-05/F-06/F-12 addressed with authoritative webhook release rules, outbox lease-token fencing and bounded requeue, reconciliation lease heartbeat/fencing, and honest at-least-once email delivery documentation.
- Batch D complete in code: F-09 (shared Redis rate limits, production fail-closed), F-11 (explicit Stripe mode) and F-15 (bounded request bodies/content-type, 413/415) addressed (`8d240b6`); F-14 email provider error redaction was added with structured logging (`8e942a6`) and hardened in Batch F (`f9cb500`).
- Batch E complete in code: F-10 addressed with additive `NOT VALID` CHECK constraints migration `20261216050000_payment_invariants`, DB-F integration tests, and documented precheck SQL/runbook (`85c6ecf`).
- Final verification / Batch F (`f9cb5001e2447f405a07a37dc7ace86568bdec68`): F-08 dead-letter requeue bounded with transactional `FOR UPDATE SKIP LOCKED` selection; F-14 email failure descriptions/recipient redaction hardened; DB-G webhook release and DB-H concurrent requeue/outbox tests added; lazy default Prisma client loading added in payment repositories. Real PostgreSQL 19 disposable verification: migration chain + legacy rehearsal PASS, DB-A–DB-H 8/8 PASS in two runs. Offline: M1 11, M2 38, recovery 3, M3 12, M4 6, M5 10, M6 7, M7 10, `npm test` 62, tsc/lint/prisma validate/generate PASS. Production build blocked at static export by Application Control engine policy. F-01–F-15 are PASS in code/tests with limitations recorded in `CURRENT_STATE.md`. Historical M8 verdict at that time: **NOT READY FOR M8** (build environment + external Stripe test credentials/webhook forwarding).
- M8 audit fixes (`1b10973`) verified in Linux CI run `50034303403`: native Prisma + PostgreSQL DB-A–DB-H 8/8 including updated DB-G assertions, 9 migrations and legacy rehearsal PASS, build 48/48 pages, real Redis 5/5, offline 165 passed, TypeScript/lint/Prisma PASS, zero skipped. Current M8 status remains **BLOCKED** pending authorized Test Mode infrastructure; M8 has not started.
