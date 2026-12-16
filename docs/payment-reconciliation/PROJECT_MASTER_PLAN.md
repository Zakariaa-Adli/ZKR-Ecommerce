# Payment Reconciliation Project Master Plan

## Objective

Complete a safe payment lifecycle for ZKR Ecommerce: idempotent checkout, durable Stripe webhooks, strict payment verification, transactional email outbox, inventory reservations, refunds, reconciliation, and operational recovery.

## Existing architecture references

- `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.md`
- `ZKR_PAYMENT_RECONCILIATION_DECISIONS.md`
- `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.html`
- `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.pdf`

These files are preserved as project history. This folder is the current operational documentation.

## Current status

| Batch | Scope | Status |
|---|---|---|
| M1 | Payment data foundation | Completed locally; migration not applied to production |
| M2 | Idempotent checkout and Stripe Session persistence | Completed locally |
| M2.1 | Audit safety corrections | In progress at the start of this handoff |
| M3 | Durable webhook inbox, strict verification, transactional outbox | Planned / in progress in following batches |
| M4 | Inventory reservations and admin transition protection | Planned |
| M5 | Refund lifecycle | Planned |
| M6 | Reconciliation worker and scheduling fallback | Planned |
| M7 | Monitoring, security and operational recovery | Planned |
| M8 | Real Stripe test-mode verification | Planned; blocked by external credentials until authorized test keys are available |

## Batch dependencies

- M3 depends on M2.1 atomic release and strict Session verification.
- M4 depends on M3 payment transition and reservation creation.
- M5 depends on M3 strict verification and M4 audit records.
- M6 depends on M3 inbox/outbox, M4 reservations and M5 refunds.
- M7 depends on M6 diagnostics and operational endpoints.
- M8 depends on M3–M7 and real Stripe test-mode credentials.

## Core financial and security invariants

1. The database is authoritative for order and payment state.
2. `PaymentAttempt(userId, idempotencyKey)` is authoritative for checkout idempotency.
3. Stripe keys are a short-term provider safeguard, not application state.
4. No order may become PAID without signature verification and authoritative Stripe object verification.
5. A mismatch never confirms payment and never changes stock.
6. Stock restoration is guarded and idempotent.
7. Email is sent only from a durable outbox row created in the verified PAID transaction.
8. Refund amounts use integer minor units; partial refunds are never recorded as full refunds.
9. No secrets, credentials, customer personal data or raw payment payloads are logged.
10. Production database and live Stripe credentials must never be used for local tests.

## Current limitations

- Production database migration is not applied.
- Real Stripe test-mode verification is blocked until authorized test credentials are configured.
- Existing browser-cart state and legacy checkout content must be migrated with care.

## Next actions

Complete M2.1 corrections, then implement M3–M7 as documented in `IMPLEMENTATION_LOG.md` and `CURRENT_STATE.md`.
