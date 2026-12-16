# Changelog

## Unreleased / 2026-12-16

- Established `docs/payment-reconciliation/` and preserved inherited architecture docs (`0bd397b`).
- M1/M2/M2.1: committed payment data foundation, idempotent checkout, atomic release/cancel consistency, lookup trailing grace, server-side active checkout slot, reservation creation and stricter Session verification (`b408432`).
- M3/M4/M5: verified webhook inbox with strict Stripe Session/PaymentIntent checks, retry/dead-letter/review lifecycle, atomic PAID transition, reservation consumption, OrderTransition audit, transactional email outbox, admin fulfillment transition policy, refund idempotency migration and verified partial/full refund lifecycle (`3eb7f28`).
- M6: bounded leased reconciliation worker, authoritative paid/expired/refund checks, outbox processing hook, alerts callback, secret-protected schedule fallback endpoint and additive lease migration (`c7d42de`).
- M7: structured redacting logger, in-process rate limiter, secret-protected health/metrics/recovery endpoints and legacy webhook integration test opt-in gate (`717e4eb`).
- M8: offline/mock infrastructure and exact test-mode setup checklist prepared; real Stripe test-mode verification remains **BLOCKED BY EXTERNAL CREDENTIALS**.
- Published implementation and operational documentation to `origin/master` (`3f2160b`).
- Independent audit remediation Batch A: unified webhook/reconciliation PAID transaction, added nullable `InventoryReservation.consumedAt` migration, added opt-in real PostgreSQL integration suite (`966a13e`).
- Independent audit remediation Batch B: serialized refund creation/apply with Order row locks, monotonic attachment and metadata webhook race handling, refund review propagation, and authenticated `adminRequestRefund` server action with `refunds:write` (`4dc4c8f`).
- Independent audit remediation Batch C: authoritative webhook release rules, outbox lease-token fencing and bounded dead-letter requeue, reconciliation lease heartbeat/fencing, and documented at-least-once email delivery (`0945f31`).
