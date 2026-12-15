# ZKR Ecommerce — Checkout and Payment Safety Report (Stage C.1)

**Date:** 2026-12-15
**Branch:** `master`
**Scope:** Safe fixes without Stripe credentials, inventory and recovery policy
report, regression tests. No Stripe API call was made.

No secret, key or connection string appears in this document.

---

## 1. Implemented fixes

### A. Stripe session creation failure

- `POST /api/checkout` still creates the order and reserves stock in one
  transaction, then creates the Stripe Checkout session.
- If session creation throws a **definitive** Stripe error
  (`StripeAuthenticationError`, `StripePermissionError`,
  `StripeInvalidRequestError`), the route calls the shared
  `releaseUnpaidOrder(orderNumber)`. That moves the order `PENDING -> FAILED`
  with a conditional update and restores product/variant stock exactly once.
  The user gets HTTP `502` with a retry message.
- **Uncertain** failures (`StripeConnectionError`, `StripeAPIError`,
  `StripeRateLimitError`, timeouts) are **not** auto-released. The request may
  have reached Stripe, so the order stays `PENDING` with stock reserved and the
  user sees a message to check their orders before retrying. This avoids
  releasing stock for a session that might exist and later be paid.
- No schema change and no external call.

### B. Order cancellation

- `cancelOrder` now calls `cancelUnpaidOrderForUser(orderNumber, userId)` in
  `src/lib/order-recovery.ts`.
- Only the owner can cancel (wrong user or missing order returns `not_found`,
  which the service maps to the existing `Order not found` 404).
- Only `paymentStatus = PENDING` and `status = PENDING` orders can be
  cancelled. A paid/refunded/failed payment returns `paid`; the service throws
  `"Paid orders cannot be cancelled here. Contact support for a refund."` No
  refund is claimed and no Stripe call is made.
- The transition is a conditional `updateMany` guarded by `userId`,
  `paymentStatus = PENDING`, `status = PENDING`, so stock is restored exactly
  once. Product and variant lines both restore the correct stock through the
  shared `restoreOrderStock` helper.

### C. Checkout success page

- `/checkout/success` is server-rendered. It resolves the order only when the
  viewer is signed in, `STRIPE_SECRET_KEY` is configured, and the Stripe
  session lookup returns metadata `orderId`; it then loads that order from the
  database and requires `order.userId === viewerId`.
- The page shows "Order confirmed" only when the database order has
  `paymentStatus = PAID` and a non-closed status. Pending orders show "Payment
  processing". Refunded/cancelled/failed orders show "Payment not confirmed".
- The query string is never proof of payment. Another user's order is never
  shown or linked, and no order number is displayed for a missing or unowned
  order. Without a Stripe key or when lookup fails, the page shows the neutral
  processing state.
- Pure logic is in `getCheckoutSuccessView` in `src/lib/order-policy.ts`.

### D. Refund handling

- `charge.refunded` now classifies the charge with `classifyChargeRefund`:
  full only when `refunded === true` or `amount_refunded >= amount`.
- A **partial** or unclear refund is not applied. The order stays
  `PAID`/`CONFIRMED`; the handler logs a non-sensitive warning and returns
  `200 received`. It no longer silently records a partial refund as a full
  refund.
- A full refund still transitions `PAID -> REFUNDED` and `order.status` to
  `REFUNDED` with the existing conditional update. Stock is not restored
  (existing policy, unchanged).

---

## 2. Inventory and recovery policy report

### Implemented behaviour today

| Situation | Current behaviour |
| --------- | ----------------- |
| Stripe session creation fails with a definitive error (bad key, permission, invalid request) | Order becomes `FAILED`; product and variant stock is restored once; user gets a retry message. |
| Stripe session creation fails with an uncertain error (timeout, network, 5xx, rate limit) | Order stays `PENDING`; stock stays reserved; no automatic release. User is told to check orders before retrying. |
| Missing or delayed webhook | Order stays `PENDING`; stock stays reserved until the event arrives. No reconciliation job exists. |
| Checkout expires (`checkout.session.expired`) | Order becomes `FAILED` (`paymentStatus` stays `PENDING`); product and variant stock restored once. Duplicate or late expiry for a paid/closed order is a no-op. |
| Async payment fails (`checkout.session.async_payment_failed`) | Same release path as expiry. |
| Partial refund | Not recorded; order stays `PAID`/`CONFIRMED`; stock unchanged. Warning logged. |
| Full refund | Order and payment become `REFUNDED`; stock unchanged. Duplicate no-op. |
| Paid-order cancellation | Refused with a support message; no refund claim and no Stripe call. |
| Unpaid pending cancellation (owner) | Order becomes `CANCELLED`; product and variant stock restored once. |
| Variant inventory restoration | All restore paths use `restoreOrderStock`; variant lines increment `ProductVariant.stock`, base lines increment `Product.stock`. |

### Recommended policies (need decisions before more code)

1. **Stripe session timeout / uncertain result.** Persist a checkout attempt
   state and the Stripe session id (or use a deterministic idempotency key
   derived from the order id) before/while creating the session. On an
   uncertain result, retry with the same idempotency key or retrieve the
   session by id, then either continue with its URL or, only after confirming
   no session exists, release stock. A scheduled job should expire attempted
   orders older than the session lifetime and release stock with the same
   guarded transition. Without a stored session id, safe automatic recovery
   for uncertain outcomes cannot be guaranteed; leaving the reservation in
   place is the conservative choice.
   - Alternative rejected: always release on any Stripe failure. It is unsafe
     because a timed-out request may already have created a session.
2. **Missing or delayed webhook.** Add a scheduled reconciliation job that
   finds `PENDING` orders older than 24 hours, retrieves their Stripe session
   when an id is stored, and either confirms payment or releases stock once.
   Alert on orders that remain pending. Do not restore stock manually without
   checking Stripe first.
3. **Expired checkout.** Keep the current guarded release. Add the scheduled
   sweep above as a fallback when `checkout.session.expired` is lost. Decide
   whether the order status should remain `FAILED` (current).
4. **Partial refund.** Add a data model before recording partial refunds:
   - `Order.amountRefunded Decimal @default(0)` and `refundedAt DateTime?`, or
     a `Refund` table keyed by Stripe refund id (`stripeRefundId` unique) with
     amount, reason and status. A `PaymentStatus` value
     `PARTIALLY_REFUNDED` (migration) or deriving state from refunded amount
     against order total.
   - Transition on `charge.refunded` / refund events: record the refund
     idempotently, add to `amountRefunded`, set `PARTIALLY_REFUNDED` when
     `0 < amountRefunded < total`, `REFUNDED` when `>= total`. Current code
     conservatively ignores partial/unclear refunds until this exists.
5. **Full refund.** Decide whether stock is restored. If yes, use the shared
   guarded helper only for paid-and-not-shipped orders so it restores once
   and includes variants. If no, keep manual handling. Decide how a full
   refund affects an order already shipped/delivered.
6. **Paid-order cancellation.** Only an admin flow should cancel a paid order,
   and only after a Stripe refund API call is confirmed (for example by the
   verified refund webhook). Never set `CANCELLED` before the refund is
   confirmed, and never claim a refund occurred from a request that only
   returns a redirect or error.
7. **Variant inventory restoration.** Keep all future stock restore paths on
   `restoreOrderStock` and guard them with a single order transition. Consider
   an inventory ledger later for auditability.

---

## 3. Tests

- `tests/order-safety.integration.test.ts` (`npm run test:orders`): real
  database test with a temporary user, product, variant and orders covering
  owner-only cancellation, refusal on paid orders, variant and product stock
  restoration exactly once, duplicate cancellation/recovery no-ops, and
  release on unpaid failure. Rows are removed and counts compared before and
  after.
- `tests/security.test.ts`: added pure tests for definitive vs uncertain
  Stripe creation failures, full/partial/unknown refund classification, and
  checkout success states (owner paid, pending, missing, other customer,
  refunded/cancelled).
- `tests/stripe.webhook.test.ts` (`npm run test:stripe:offline`): updated for
  full refund payloads, added a partial-refund event that must not change the
  order, added success-page checks (login redirect, and a logged-in viewer
  with a fake session id sees "Payment processing", not "Order confirmed").

Not verified: real Stripe session creation, real test payments, Stripe retry
delivery, real refund API and any Stripe-hosted page. These need test-mode
credentials.

---

## 4. Database state

Before and after all tests: 3 users, 32 products, 0 variants, 13 categories,
0 orders, 0 order items, 0 tokens, 0 sessions, 0 `@example.invalid` users.
No existing row was changed and no migration was run.

---

## 5. Remaining decisions and blockers

Blocked: `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`,
`STRIPE_WEBHOOK_SECRET` are absent; Resend key is also absent.

Decisions needed before implementing more payment policy: uncertain
session-creation reconciliation design, webhook reconciliation schedule,
partial-refund schema/state and stock policy, full-refund stock policy, and
paid-order cancellation/refund workflow.
