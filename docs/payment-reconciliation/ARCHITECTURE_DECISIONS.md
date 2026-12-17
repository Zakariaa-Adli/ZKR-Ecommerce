# Architecture Decisions

This file records implementation decisions and reasons. Earlier decisions remain in `ZKR_PAYMENT_RECONCILIATION_DECISIONS.md`; this file records implementation-level decisions and any supersessions.

## ADR-001 — Database-authoritative checkout idempotency

**Decision:** `PaymentAttempt` with unique `(userId, idempotencyKey)` is authoritative. Stripe idempotency keys are deterministic provider safeguards only.

**Reason:** Stripe idempotency keys can expire and do not represent order state. Application state must stay durable and interpretable after provider retention ends.

## ADR-002 — Atomic release and attempt transition

**Decision:** Order release, stock restoration and attempt terminal transition commit in one database transaction for application checkout, webhook and owner-cancellation paths. Legacy orders without reservation rows retain guarded fallback behavior.

**Reason:** Divergent order/attempt state can cause false retries, duplicate Sessions, or lost stock.

**Implementation notes:** `order-recovery-core.ts` is Prisma-free and transaction-injected, allowing offline transaction tests. `releaseUnpaidOrderInTransaction` refuses SHIPPED/DELIVERED/CLOSED orders; webhook release only uses authoritative expired/async-failed Session data and never releases paid orders.

## ADR-003 — Strict webhook verification before PAID

**Decision:** Signature verification, inbox deduplication, configured Stripe mode, `livemode`, Session/PaymentIntent association, metadata (`attemptId`, `orderDbId`, `orderNumber`, legacy `orderId`), `client_reference_id`, exact minor-unit amount/currency, paid/complete Session, succeeded PaymentIntent with exact received amount, and local order/attempt state are all required before a PAID transition.

**Reason:** Webhook metadata alone is not proof of payment; an attacker or misconfigured environment could deliver crafted or cross-order metadata.

**Implementation notes:** Verification failures call `markEventNeedsReview`, flag known attempt/order review fields with safe diagnostics, and never modify payment state or stock.

## ADR-004 — Durable inbox and transactional outbox

**Decision:** Webhook events are stored by unique `(provider, eventId)` and processed with a lease. Confirmation emails are inserted as `OutboxMessage` rows in the same transaction as the verified PAID transition (`dedupeKey = order-confirmed:<orderId>`). Delivery is asynchronous with bounded retries, exponential backoff and dead-letter handling.

**Reason:** Provider retries and crashes must not duplicate financial transitions or emails. Email cannot be sent before verified payment.

## ADR-005 — Inventory reservations

**Decision:** Checkout creates an `InventoryReservation` for each order item. Verified PAID moves `RESERVED -> CONSUMED` using a guarded update. Unpaid release/cancel moves `RESERVED -> RELEASED` and increments stock only when the guarded transition succeeds. Later confirmed refunds do not automatically restock; restock policy requires explicit staff process.

**Reason:** Stock mutations must be traceable, atomic and idempotent. A partial failure must not restore stock twice.

## ADR-006 — Admin fulfillment transitions separated from financial transitions

**Decision:** Generic admin status action may only move paid/partially-refunded orders forward through fulfillment: `PENDING/CONFIRMED -> PROCESSING -> SHIPPED -> DELIVERED`. It uses guarded `updateMany` plus an `OrderTransition` with actor, role, source, reason and timestamp. Payment, refund and cancellation state changes use dedicated services.

**Reason:** Unsafe admin updates can otherwise skip payment checks, reopen closed orders or create illegal financial transitions.

## ADR-007 — Refunds in integer minor units with local idempotency

**Decision:** `Refund` has unique nullable `idempotencyKey` and unique `stripeRefundId`. Amounts are validated as exact integer minor units against order total minus succeeded and pending refunds inside the creation transaction. Stripe creation uses deterministic idempotency key `zkr-refund:<orderId>:<idempotencyKey>`. Verified refund events update order state; succeeded refunds cannot be downgraded; partial refunds never become full refunds. Partial refunds set `PARTIALLY_REFUNDED`; only reaching the captured total sets `REFUNDED`.

**Reason:** Client amounts/statuses are untrusted, retries must not issue duplicate refunds, and floating point or partial-refund misclassification can corrupt accounting.

**Supersession note:** This supersedes any earlier production-plan assumption that `charge.refunded` webhook fields alone are trusted to mark an order refunded. Refund state now requires local Refund records and authoritative Stripe Refund retrieval; out-of-band refunds without local records move to review instead of automatically mutating the order.

## ADR-008 — Reconciliation scheduling fallback

**Decision:** The reconciliation worker is callable by a secret-protected application endpoint. Neon Functions/Triggers are not assumed to exist. A database-backed single-running lease per job (`ReconciliationRun.leaseOwner/leaseExpiresAt` plus partial unique index on `jobName WHERE status = 'RUNNING'`) prevents concurrent runs and expires stale leases.

**Reason:** Scheduling infrastructure availability is unverified and external schedulers need a safe endpoint. Bounded per-run limits and idempotent guarded transitions protect against overlapping or repeated runs.

**Implementation notes:** Reconciliation may confirm verified paid sessions, release authoritative expired unpaid sessions, and apply verified pending refunds. It never auto-creates Sessions/refunds or performs destructive corrections; local relational inconsistencies are flagged for review.

## ADR-009 — Operational security, rate limits and logging

**Decision:** Internal operational endpoints require dedicated environment secrets (`RECONCILIATION_SECRET`, `OPERATIONS_SECRET`) compared in constant time via header or Bearer token. They apply in-process fixed-window rate limits and return only safe counts/status. Logs are structured JSON with key/value redaction and truncation; PII, secrets and raw payment credentials are not logged.

**Reason:** Payment operations need diagnostics without exposing sensitive data; edge platform rate limiting should also be configured in production because in-memory limits are best-effort per instance.

## ADR-010 — Legacy webhook HTTP integration test gating

**Decision:** `tests/stripe.webhook.test.ts` is explicitly opt-in via `STRIPE_TEST_MODE_E2E=1` and treated as blocked under M8 until rewritten to strict verification with real Stripe test-mode fixtures.

**Reason:** The inherited test asserts pre-M3 metadata-only webhook behavior (trusting event payload without authoritative Stripe retrieval). It contradicts the approved security architecture and cannot pass safely without test-mode infrastructure; it is not silently removed or claimed as passing.

## ADR-011 — One PAID transaction and explicit consumed timestamp (2026-12-16 remediation)

**Decision:** Add nullable `InventoryReservation.consumedAt` through an additive migration. Webhook and reconciliation confirmation both call `payment-confirm-core.confirmPaidInTransaction`; no repository may duplicate the PAID transaction.

**Reason:** The audit found a runtime-only Prisma error (`consumedAt`) hidden by in-memory tests, and duplicated logic had already put both confirmation paths at risk. A single transaction owns attempt PAID transition, order PAID/CONFIRMED transition, reservation consumption, OrderTransition, outbox upsert and webhook event processed marking.

**Supersedes:** Duplicate webhook confirmation implementation noted in the M3 implementation log.

## ADR-012 — Refund row locking, monotonic attachment and dedicated permission (2026-12-16 remediation, F-02/F-03/F-04/F-07)

**Decision:** Refund creation locks the Order row (`FOR UPDATE`) before validating pending/refunded totals and inserting. Refund apply also locks the Order row and re-reads. Attachment uses a pure monotonic decision: terminal states never downgrade, and conflicting Stripe refund IDs fail. Webhook-before-attachment may attach using verified Stripe metadata `refundDbId` only after matching local amount, currency, PaymentIntent and order, with no conflicting provider ID.

**Reason:** Application-level pre-insert sums are not safe under concurrent PostgreSQL transactions, and delayed attachment must not erase a webhook-applied success.

**Authorization:** Admin refunds use a dedicated `refunds:write` permission through `requirePermission` in a server action. The client cannot supply actor identity. Authorization runs before input validation and before Stripe.

## ADR-013 — Lease fencing, bounded requeue and authoritative release rules (2026-12-16 remediation, F-05/F-06/F-08/F-12)

**Decision:** Outbox claims write a unique `leaseToken`; completion/failure updates are guarded by the same token and return stale outcomes instead of overwriting a newer lease. Dead-letter requeue selects at most the clamped limit inside one transaction with `SELECT ... LIMIT $1 FOR UPDATE SKIP LOCKED` and updates only those selected rows with a guarded `updateMany`, clearing lease fields. Reconciliation renews its lease on a heartbeat and before mutations; every mutation checks run ID, owner and unexpired lease inside the transaction, and stale workers cannot renew, mutate or finish a newer run. Webhooks release unpaid orders only for an expired Session or an async-failed Session with `status='complete'` and `payment_status='unpaid'`; uncertain/open sessions go to review.

**Reason:** Without fencing, an expired worker can overwrite a re-claimed row, a large requeue can process unbounded rows, a paused reconciliation worker can mutate state after losing its lease, and a non-authoritative session state can release inventory incorrectly.

**Migration impact:** Additive migration `20261216040000_outbox_lease_token` adds nullable `outbox_messages.leaseToken`. No data backfill is required; old tokens are not used for new claims.

**Email delivery guarantee (F-06):** Resend SDK 3.2.0 exposes no typed idempotency-key option (`CreateEmailRequestOptions`/`PostOptions` only expose `query`). Lease fencing reduces double sends after stale workers, but provider delivery remains **at-least-once/best-effort**, not exactly-once. Documentation and operations must not claim exactly-once delivery.

## ADR-014 — Explicit Stripe mode and fail-closed configuration (2026-12-16 remediation; F-11)

**Decision:** `expectedStripeLivemodeWithConfig()` requires `STRIPE_EXPECTED_MODE=test|live`, requires a present secret key and known test/live prefixes for secret and publishable keys, and rejects a mode mismatch. Checkout validates mode configuration before attempt/order creation, stock reservation or any Stripe request and returns 503 `stripe_mode_invalid` on failure; pre-call guards at all Session paths and existing `STRIPE_MODE_CONFIG_<reason>` review flags remain as defense in depth. Webhook and reconciliation routes return 503. Mode is never guessed from a key prefix on these paths. (Hardened during M8 audit, 2026-12-17.)

**Reason:** Key-prefix guessing can silently accept live events in a test deployment or test events in a live deployment. Explicit configuration and fail-closed errors are auditable and safer.

## ADR-015 — Shared Redis operational rate limits and bounded request bodies (2026-12-16 remediation, F-09/F-15)

**Decision:** Operational endpoints (`health`, `metrics`, `recovery`, `reconciliation`) use a Redis fixed-window limiter with one atomic Lua script (`INCR`, `PEXPIRE`, `PTTL`). Production fails closed with 503 when Redis is missing or errors; non-production falls back to an in-memory limiter. Client IP is taken only from the explicitly configured `OPERATIONAL_CLIENT_IP_HEADER`; `x-forwarded-for`, `x-real-ip` and `forwarded` are never trusted. Each endpoint has separate pre-auth and post-auth buckets. Webhook and internal JSON routes read bodies through `readBoundedTextBody` with byte limits (256 KiB webhook, 16 KiB internal), returning 413 for oversized bodies and 415 for non-JSON non-empty bodies while preserving the raw Stripe webhook body.

**Reason:** In-memory limits are per-process and keys based on spoofable forwarding headers can be bypassed; unbounded bodies allow memory exhaustion.

**Operational note:** Set `REDIS_URL` in production and set `OPERATIONAL_CLIENT_IP_HEADER` only to a header overwritten by a trusted proxy. Without these, limits share one `unknown-client` bucket or fail closed as designed.

## ADR-016 — Database CHECK constraints with NOT VALID rollout (2026-12-16 remediation; F-10)

**Decision:** Add five `NOT VALID` CHECK constraints (`refunds.amountMinor > 0`, `orders.amountRefundedMinor >= 0`, `inventory_reservations.quantity > 0`, `products.stock >= 0`, `product_variants.stock >= 0`) in additive migration `20261216050000_payment_invariants`. Historical rows are not scanned; new writes are enforced. Operators run documented prechecks first and validate constraints after cleanup. Apply with `prisma migrate deploy` only.

**Reason:** Application-only checks can be bypassed by other writers or bugs, while validating constraints immediately could fail on legacy data. Prisma does not model CHECK constraints or the M6 partial unique index, so `migrate dev`/`db push` risk drift or constraint removal.

**Migration rehearsal (2026-12-17):** PASS on disposable PostgreSQL 19. Clean database applied all 9 migrations in order; legacy database rehearsal applied migrations 1–8, inserted invalid rows, applied migration 9, retained historical rows with `convalidated=false`, rejected new invalid writes with SQLSTATE `23514`, confirmed prechecks detected rows, and validated all 5 constraints successfully (`convalidated=true`) while invalid writes stayed rejected. Production was never used.

## ADR-017 — Email provider error redaction (2026-12-17, F-14)

**Decision:** `email.ts` exports `describeEmailFailure` and logs only provider name plus a safe `errorCode` derived from provider error `code` or `name` (never raw messages, payloads, headers or recipients). `structured-logger.ts` additionally redacts exact recipient keys (`to`, `cc`, `bcc`, `from`, `replyTo`, `recipient`, `recipientEmail`) and email-like values in all serialized paths.

**Reason:** Provider failures can embed recipient addresses, request headers, API keys or provider payloads. Operators need stable diagnostic codes without leaking personal data or credentials. Verified by M7 redaction tests.

## ADR-018 — Test-only PostgreSQL driver adapter and lazy Prisma default clients (2026-12-17)

**Decision:** Keep production runtime code unchanged while allowing `tests/payment-db.integration.test.ts` to run against real PostgreSQL when native Prisma engines are blocked by Windows Application Control. Test-only env vars select a temporary generated WASM driver-adapter client in the temp folder (`PAYMENT_DB_USE_PG_DRIVER=1`, `PAYMENT_DB_GENERATED_CLIENT`, `PAYMENT_DB_PG_ADAPTER_MODULE`); the suite still refuses any URL matching process `DATABASE_URL`/`DIRECT_URL` and skips 8 tests without integration env. Payment repositories load the default Prisma client lazily so injected test clients never initialise the native engine as a side effect.

**Reason:** Real PostgreSQL concurrency and migration evidence is mandatory; mocked tests cannot replace it. The workaround is test-only, and a rerun without the adapter is still required on an unrestricted environment before M8 sign-off.
