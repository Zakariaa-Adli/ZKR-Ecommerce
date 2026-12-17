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
| M1 | Payment data foundation, additive schema and migration | Completed and committed; migration not applied anywhere |
| M2 | Idempotent checkout and Stripe Session persistence | Completed and committed |
| M2.1 | Audit corrections: alternate release paths, lookup grace, server active slot, strict verification | Completed and committed |
| M3 | Durable webhook inbox, strict verification, atomic PAID, transactional outbox, async email retries | Completed with offline tests; real Stripe test-mode verification is M8 |
| M4 | Reservation consumption/release guards and admin fulfillment policy/audit | Completed with offline tests |
| M5 | Refund records, partial/full logic, idempotency, verified refund events, audit/outbox | Completed with offline tests; no real refunds issued |
| M6 | Bounded reconciliation worker, database lease and secret-protected schedule endpoint | Completed with offline tests |
| M7 | Structured logs, metrics/health, dead-letter visibility, recovery controls, rate limiting | Completed with offline tests |
| M8 | Real Stripe test-mode verification | **BLOCKED BY EXTERNAL CREDENTIALS**; offline mocks implemented and checklist documented |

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

- M8 real Stripe test-mode verification has not been performed because authorized test credentials and webhook infrastructure are unavailable.
- No disposable approved PostgreSQL target was available here; all new M3–M7 tests are mocked/in-memory, not database integration tests. Prisma runtime engine was also blocked by Windows Application Control in this environment.
- Production migrations are intentionally not applied; all additive migrations (`20261215000000` through `20261216050000`) remain unapplied outside disposable testing. `prisma migrate deploy` is the only supported apply command because Prisma does not model CHECK constraints or the M6 partial unique index.
- Production build was not completed because static generation needs a reachable build-time database.
- `tests/stripe.webhook.test.ts` is a legacy DB/build HTTP test that asserts pre-M3 behavior; it is explicitly opt-in via `STRIPE_TEST_MODE_E2E=1` and must be rewritten/verified under M8 before claiming pass.
- No browser end-to-end test was run.

## Next actions

1. Provide authorized Stripe test-mode credentials and a disposable PostgreSQL test database.
2. Apply migrations to the disposable database, generate client, and verify real concurrency/reservation/refund behavior.
3. Follow M8 checklist in `TESTING_AND_OPERATIONS.md`; update/rewrite legacy HTTP test; record verified results.
4. Only after approval and backup, plan production migration deployment and scheduler configuration.

## Audit remediation progress

- Batch A complete in code: F-01 and F-13 fixed, additive `consumedAt` migration added, shared PAID transaction, opt-in PostgreSQL integration test added. Real database execution remains blocked by unavailable disposable infrastructure.
- Batch B complete in code: F-02/F-03/F-04/F-07 fixed with row-lock serialization, monotonic refund attachment, metadata race handling, local review propagation and an authorized admin refund server action (`refunds:write`).
- Batch C complete in code: F-05/F-06/F-12 addressed with authoritative webhook release rules, outbox lease-token fencing and bounded requeue, reconciliation lease heartbeat/fencing, and honest at-least-once email delivery documentation.
- Batch D complete in code: F-09/F-11/F-14 addressed with Redis atomic operational rate limiting and production fail-closed 503 behavior, explicit `STRIPE_EXPECTED_MODE` validation wired into checkout/webhook/reconciliation, and bounded JSON body limits (413/415). Email failure logging is structured and redacted (`8e942a6`, `8d240b6`).
- Batch E complete in code: F-10 addressed with additive `NOT VALID` CHECK constraints migration `20261216050000_payment_invariants`, skipped-without-DB DB-F integration tests, and documented precheck SQL/runbook. Real PostgreSQL rehearsal remains NOT RUN (`85c6ecf`).
