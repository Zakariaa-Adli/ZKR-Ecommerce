# Architecture Decisions

This file records decisions that guide the payment reconciliation implementation. Earlier decisions remain in `ZKR_PAYMENT_RECONCILIATION_DECISIONS.md`; this file records implementation-level decisions and supersessions.

## ADR-001 — Database-authoritative checkout idempotency

**Decision:** `PaymentAttempt` with unique `(userId, idempotencyKey)` is authoritative. Stripe idempotency keys are deterministic provider safeguards only.

**Reason:** Stripe idempotency keys can expire and do not represent order state.

## ADR-002 — Atomic release and attempt transition

**Decision:** Order release, stock restoration and attempt terminal transition must commit in one database transaction for application checkout paths. Legacy webhook and cancellation paths must update active attempts in the same transaction.

**Reason:** Divergent order/attempt state can cause false retries or lost stock.

## ADR-003 — Strict webhook verification before PAID

**Decision:** Signature verification, inbox deduplication, configured Stripe mode, `livemode`, Session/PaymentIntent association, metadata, amount, currency and payment status are all required before a PAID transition.

**Reason:** Webhook metadata alone is not proof of payment.

## ADR-004 — Durable inbox and transactional outbox

**Decision:** Webhook events are stored by unique `(provider, eventId)`. Confirmation emails are inserted as `OutboxMessage` rows in the same transaction as the verified PAID transition. Delivery is asynchronous with bounded retries and provider idempotency.

**Reason:** Provider retries and crashes must not duplicate financial transitions or emails.

## ADR-005 — Inventory reservations

**Decision:** Checkout creates an `InventoryReservation` for each order item. Paid orders consume reservations. Unpaid release/cancel moves RESERVED to RELEASED and restores stock once. Legacy orders without reservation rows retain guarded fallback behavior.

**Reason:** Stock mutations must be traceable and idempotent.

## ADR-006 — Refunds in integer minor units

**Decision:** Refund records are keyed by unique Stripe refund ID, summed in integer minor units, and classified as partial or full from persisted refund data. Client-provided amounts are never trusted.

**Reason:** Partial refunds must not become full refunds and floating-point drift must be avoided.

## ADR-007 — Reconciliation scheduling fallback

**Decision:** The reconciliation worker is callable by a secret-protected application endpoint. Neon Functions/Triggers are not assumed to exist. A database-backed single-run lease prevents concurrent runs.

**Reason:** Scheduling infrastructure availability is unverified and external schedulers need a safe endpoint.

## ADR-008 — Operational security

**Decision:** Internal operational endpoints require a dedicated secret. Logs and health snapshots contain codes and counts, not customer personal data, secrets or raw payment payloads.

**Reason:** Payment operations need diagnostics without exposing sensitive data.
