# ZKR Ecommerce — Stripe Integration Audit and Offline Verification

**Date:** 2026-12-15
**Branch:** `master`
**Scope:** Stage C audit of checkout, webhooks, orders and inventory; offline
webhook verification; report blocked external Stripe testing.

No secret, key, connection string or token appears in this document.

---

## 1. Credential status

Checked only for existence, never printed:

| Variable | State |
| -------- | ----- |
| `STRIPE_SECRET_KEY` | Missing from `.env.local` and the shell |
| `STRIPE_PUBLISHABLE_KEY` | Missing from `.env.local` and the shell (the code does not read it) |
| `STRIPE_WEBHOOK_SECRET` | Missing from `.env.local` and the shell |

**External Stripe testing is blocked.** No checkout session, real or test-mode
payment, Stripe test card, `stripe listen` delivery, Stripe retry or refund API
call was executed. Everything below about Stripe's own behaviour is code audit,
not runtime proof.

The offline webhook test described in section 5 starts its own server with a
temporary random signing secret for that test process only. It does not change
`.env.local` or production configuration, and it makes no Stripe API call.

---

## 2. Implementation audit

### Checkout and pricing

- `POST /api/checkout` requires a NextAuth session (`401` otherwise), a
  non-empty item list and `address`, `city`, `postalCode` in the shipping
  address.
- The route passes only `productId`, `variantId` and `quantity` to
  `createOrderFromItems`. The client price, name and line total are ignored.
- `mergeLineItems` rejects malformed items, non-integer or out-of-range
  quantities (1 to 100), more than 50 lines, and merged duplicates above 100.
- Products are re-read with `isActive: true` and `deletedAt: null`. A variant
  must belong to its product. Price and stock come from the database, with the
  variant price/stock used when a variant is selected.
- Totals: 10% tax, shipping 10 unless subtotal is over 100, discount 0 on this
  path.
- The order and stock reservation commit in one Prisma transaction with an
  atomic `updateMany({ where: { id, stock: { gte: quantity } } })` per line.
  Zero updated rows rolls the whole transaction back.
- After the transaction, `createPaymentIntent(order.id)` checks order ownership
  and creates a Stripe Checkout session with `mode: 'payment'`,
  `price_data.unit_amount = round(order.total * 100)`,
  `metadata.orderId = order.orderNumber`, the session's own currency, and
  success/cancel URLs under `NEXT_PUBLIC_APP_URL`. Both pages exist.
- No custom `expires_at` is set, so Stripe's default session lifetime applies
  (24 hours).

### Webhook

- `POST /api/webhooks/stripe` returns `500` when `STRIPE_WEBHOOK_SECRET` is
  missing (so Stripe retries once configured), `400` when the
  `stripe-signature` header is missing or `constructEvent` fails, and verifies
  the signature before any database write.
- `checkout.session.completed` and `checkout.session.async_payment_succeeded`
  confirm an order only when `payment_status === 'paid'` and
  `metadata.orderId` is present.
- `markOrderPaid` uses one conditional `updateMany`: order number matches,
  `paymentStatus = 'PENDING'`, status not `CANCELLED`, `REFUNDED` or `FAILED`.
  It sets `PAID`/`CONFIRMED` and stores `payment_intent` as `paymentId`. The
  confirmation email is sent only when the update count is 1; email errors are
  swallowed.
- `checkout.session.expired` and `checkout.session.async_payment_failed` call
  `releaseUnpaidOrder`: a transaction re-reads items, checks
  `canReleaseOrderStock` (`PENDING`, not cancelled/refunded/failed/shipped/
  delivered), then uses a conditional `updateMany` guard for the transition to
  `FAILED`. Only the winning transition increments product or variant stock.
- `charge.refunded` matches `paymentId` and `paymentStatus = 'PAID'` and sets
  `REFUNDED`/`REFUNDED`. Duplicate events are no-ops.
- Handled errors return `500` so Stripe retries.

---

## 3. Inventory policy (current, unchanged)

| Question | Current behaviour |
| -------- | ----------------- |
| When is stock reserved? | Inside the order-creation transaction in `createOrderFromItems`, before the Stripe session is created. Reservation is a decrement of product or variant stock with the `stock >= quantity` guard. |
| When is it decremented? | At the same moment as reservation. There is no separate later decrement. |
| When is it released? | On `checkout.session.expired` or `checkout.session.async_payment_failed` for an order that is still `PENDING` and not in a terminal/shipped state. Stock is incremented by the order quantity, once. |
| Stripe succeeds but the webhook is delayed or unavailable? | The order stays `PENDING` and its stock stays reserved until the event arrives. There is no scheduled reconciliation or automatic timeout in the app. An operator must investigate. |
| When checkout expires? | Stripe sends `checkout.session.expired`; the handler marks the order `FAILED` and restores stock. The order keeps `paymentStatus = PENDING`. |
| Duplicate or out-of-order events? | State guards make repeated paid, expired/failed and refund events no-ops. Paid and release events cannot both win for the same order because each requires `paymentStatus = 'PENDING'` and the first transition changes it or closes the status. |

Refunds do not restore stock. This remains a business decision to make.

---

## 4. Gap analysis

These are audit findings. No policy or checkout code was changed because the
behaviour cannot be fully verified without Stripe test keys.

1. **Session creation failure leaks a reservation.** `createOrderFromItems`
   commits the order and stock decrement before `createPaymentIntent` calls
   Stripe. If the Stripe call fails (missing key, network, bad configuration),
   the route returns `500` but the order stays `PENDING` and stock stays
   decremented. No Stripe session exists, so no expiry event will arrive.
   Proposed fix: wrap session creation so a failure moves the order to `FAILED`
   and restores stock in one transaction, or create the session before
   committing and clean up on failure.
2. **Missing webhook has no recovery.** A delayed or lost webhook leaves stock
   reserved indefinitely. Proposed fix: a scheduled job that expires `PENDING`
   orders older than the session lifetime, restores stock with the same guarded
   transition, and optionally reconciles with Stripe `checkout.sessions.retrieve`.
3. **Partial refunds are marked as full refunds.** Any `charge.refunded` for the
   payment turns the whole order `REFUNDED`. There is no partial amount or
   `refunded` flag handling.
4. **Card failure does not release at once.** `payment_intent.payment_failed` is
   ignored; an order whose card attempt fails keeps stock reserved until the
   Checkout session expires (or an async failure event). Releasing on a failed
   attempt must be careful because the customer can retry on the same session.
   Proposed fix: decide whether release waits for expiry or checks the session
   state first.
5. **Expiry/payment race.** Once `expired` sets the order `FAILED`, a later
   `checkout.session.async_payment_succeeded` or paid `completed` event cannot
   confirm it because paid transitions exclude `FAILED`. Decide whether a
   verified paid event should reopen a failed order or refund automatically.
6. **Refund does not restore stock.** Documented policy; needs a business
   decision, including partial refunds.
7. **Success page overstates payment.** `/checkout/success` shows "Order
   confirmed" whenever a `session_id` resolves, without checking
   `payment_status`. Any retrieved session can show that text.
8. **`payment_intent` as an expanded object.** The webhook stores `paymentId`
   only when `payment_intent` is a string. An expanded object would leave
   `paymentId` empty and later refund matching would fail.
9. **`cancelOrder` is inconsistent and unused by the UI.** It restores base
   product stock only (not variant stock) and allows cancelling a `CONFIRMED`
   order without changing payment status or calling Stripe.
10. **Environment validation.** `validateEnv` warns about half-configured
    Stripe variables, but does not report both Stripe variables missing.

---

## 5. Offline verification executed

`npm run test:stripe:offline` (`tests/stripe.webhook.test.ts`):

- Builds nothing; uses the existing production build and starts `next start`
  with a random test-only `STRIPE_WEBHOOK_SECRET` in the child process.
- Creates a temporary `@example.invalid` user, a temporary product with stock 12
  and four temporary orders whose stock is reserved with the same guarded
  decrement. Every row is deleted in `finally`, and the test asserts that the
  user, product, order and order-item counts match the before snapshot.
- Sends events to `/api/webhooks/stripe` over HTTP, signed with the test-only
  secret. No Stripe API request is made.

| Scenario | Result |
| -------- | ------ |
| Unauthenticated `POST /api/checkout` | `401`, no database change |
| Webhook without signature | `400 Missing signature`, no state change |
| Webhook with invalid signature | `400 Invalid signature`, order stays `PENDING` |
| `checkout.session.completed` with `payment_status=unpaid` | `200`, order stays `PENDING`/`PENDING` |
| Paid `checkout.session.completed` | Order `PAID`/`CONFIRMED`, `paymentId` stored; stock unchanged (already reserved) |
| Duplicate paid event | `200`, no second transition, stock unchanged |
| Paid event for unknown order | `200`, no crash |
| `charge.refunded` for paid order | Order `REFUNDED`/`REFUNDED`; stock unchanged |
| Duplicate refund | `200`, state unchanged |
| `checkout.session.expired` | Order `FAILED` with `paymentStatus=PENDING`; stock restored by 2 |
| Duplicate expiry | `200`, stock restored only once |
| Expiry event for a paid/refunded order | `200`, no release |
| `checkout.session.async_payment_failed` | Order `FAILED`, stock restored once; duplicate no-op |
| `payment_intent.payment_failed` | `200 received`, order and stock unchanged (documented gap) |
| Final stock | 10 from 12: 8 restored for the three released orders, 2 still held by the refunded order (refund policy) |

Not verified offline: checkout session creation, server-side price
manipulation through the full `/api/checkout` path, real Stripe test cards,
Stripe's own retry delivery, real refund API, and Stripe-hosted success/cancel
flows. These need test-mode keys and `stripe listen`.

---

## 6. Database state

| Item | Before | After |
| ---- | ------ | ----- |
| Users | 3 | 3 |
| Products | 32 | 32 |
| Categories | 13 | 13 |
| Orders | 0 | 0 |
| Order items | 0 | 0 |
| Verification tokens | 0 | 0 |
| Sessions | 0 | 0 |
| `@example.invalid` users | 0 | 0 |
| Temporary `stripe-test-` products | 0 | 0 |

No existing customer, product, order or catalog row was modified.

---

## 6a. Update — Stage C.1 (2026-12-15)

Safe fixes implemented without Stripe credentials; details in
`ZKR_CHECKOUT_SAFETY_REPORT.md`. Session-creation failures with definitive
Stripe errors now release the reservation once; uncertain errors stay
reserved. Paid orders cannot be cancelled through `cancelOrder`. The checkout
success page requires a signed-in owner and a database-paid order, and shows
pending states otherwise. Partial refunds are no longer recorded as full
refunds. Cancellation and recovery restore variant and product stock once.
Remaining: uncertain session outcomes, missing-webhook reconciliation,
partial-refund data model and stock/refund policy decisions.

## 7. Next steps when keys exist

1. Add `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY` and
   `STRIPE_WEBHOOK_SECRET` (test mode) to the gitignored `.env.local`.
2. Run `stripe listen --forward-to localhost:3000/api/webhooks/stripe` and test
   checkout with Stripe test cards (success, decline, cancel), invalid price and
   quantity requests, and stock checks.
3. Before enabling checkout, fix gap 1 (session creation failure releases the
   reservation) and decide the policies in gaps 3 to 6.
4. Re-run `npm run test:stripe:offline` plus the full check set after any
   checkout or webhook change.
