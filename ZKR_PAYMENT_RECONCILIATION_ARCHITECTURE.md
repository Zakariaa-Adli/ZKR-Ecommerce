# ZKR Ecommerce — Payment Reconciliation Architecture

**Document type:** Read-only technical architecture and audit  
**Date:** 2026-12-15  
**Revision:** 2 — incorporates the five mandatory review corrections; see §12 Revision history  
**Repository baseline:** `master` at `071d190` (`fix(checkout): harden payment failure recovery, cancellations and refund guards`)  
**Remote baseline:** `origin/master` = `071d190` at the time of this audit  
**Scope:** Stripe Checkout, webhook processing, strict payment verification, order/payment states, inventory, refunds, reconciliation, security and rollout  
**Implementation status:** Proposal only. No application code, tests, schema, migrations, environment, database or Stripe API was changed.

> Secrets were not read or printed. Credential checks only tested whether variable names exist. Stripe and Resend variables are absent in the local environment. No Stripe API call was made.

---

## 1. Executive summary

ZKR Ecommerce currently uses a **single-request, state-guarded checkout**:

1. `POST /api/checkout` authenticates the user.
2. `createOrderFromItems` validates items against the database, creates an order and decrements stock atomically.
3. After the transaction commits, the route creates a Stripe Checkout Session.
4. The webhook verifies the Stripe signature and changes order state with conditional `updateMany` guards.
5. Expired/failed unpaid checkouts restore stock once.
6. No Stripe Session ID is stored; no webhook event ID is stored; no scheduled reconciliation job exists.

The current state guards make the **implemented transitions** resistant to duplicate webhook delivery. They do **not** solve five structural problems:

- **Lost or uncertain checkout creation:** an application crash or network timeout after the order commit can leave an order `PENDING` and stock reserved without the application knowing the Stripe Session ID. Stripe may have created a session anyway.
- **Lost/delayed webhooks and lost email:** without a stored Session ID and reconciliation, there is no reliable way to discover the true state in Stripe or release stock safely. A lost confirmation webhook or a crash between the order update and the email send can permanently lose the confirmation email.
- **Refund incompleteness:** partial refunds are intentionally ignored today. There is no refund record, no refund ID uniqueness, and no refund amount history.
- **Overloaded state model and bypass paths:** `Order.status` mixes fulfillment and payment outcomes, `paymentStatus` has no partial-refund state, admin status updates bypass every transition guard, and the exported legacy `createOrder` path can still create orders outside the live checkout invariants.
- **Incomplete payment verification:** paid webhooks do not verify the Checkout Session/PaymentIntent association, exact amount, currency or Stripe test/live mode before confirming an order.

### Recommended target architecture

Use a **database-backed payment workflow** with a small number of durable records:

1. **`PaymentAttempt`** — one row per checkout attempt, unique client/request idempotency key, unique Stripe Session ID and PaymentIntent ID, status, expiry and review marker. It is the application's authoritative long-term idempotency mechanism; Stripe idempotency keys are only a short-term provider safeguard.
2. **`WebhookEvent` inbox** — unique `(provider, eventId)`, durable verified payload, atomic claim/lease, attempts, retry time, terminal dead-letter/review state.
3. **`OutboxMessage` transactional email outbox** — the confirmation email record is inserted in the **same DB transaction** as the verified `PAID` transition. Delivery runs asynchronously outside that transaction with bounded retries and a stable idempotency key; email provider failure never rolls back or corrupts payment confirmation.
4. **`InventoryReservation`** — one row per order item, state `RESERVED → CONSUMED` or `RESERVED → RELEASED`, with optional later `CONSUMED → RESTOCKED`; every stock mutation is guarded by a reservation state transition.
5. **`Refund`** — one row per Stripe refund, unique Stripe refund ID, amount in minor units, currency, status and order/payment link.
6. **`OrderTransition`** — append-only audit record for every privileged state transition: actor, previous state, new state, reason and timestamp.
7. **`ReconciliationRun`** — lightweight job execution log (start/end/status/counts), plus per-order locks and an advisory lock so webhook and worker never race on the same order.

Use a **transactional database inbox and email outbox plus a scheduled reconciliation job**. The confirmation email is never sent inline inside the payment transaction. Strict verification of signature, environment, order/attempt/session/payment association, exact minor-unit amount, currency and paid status is required before any `PAID/CONFIRMED` transition.

**Proposed scheduler:** a **Neon Function Trigger on a schedule** (not a confirmed or deployed capability). The Neon project region is **AWS US East 1**; official Neon documentation indicates Neon Functions are supported in that region, but actual project-level availability, plan eligibility and permissions remain unverified. Neon Functions are execution infrastructure, not a durable job queue; application tables, leases, retry schedules and idempotent workers provide durability. A secret-protected application endpoint invoked by an external scheduler is the documented fallback. The repository proves Neon is the database platform; it does not prove the Next.js app is deployed on Vercel or that any trigger/function is deployed.

---

## 2. Actual baseline and safety checks

| Check | Observed state |
| ----- | -------------- |
| Branch | `master` |
| Local HEAD | `071d190d8cdc84ce6dc1b4a55afc9d0914b3d776` |
| Remote `origin/master` | Same commit `071d190` |
| User-owned changes | `D public/logo.png` and untracked `public/ZKR-Monochrome White.jpg` — not touched |
| Worktree changes from this task | None except the existing architecture documents updated in place for Revision 2 |
| Env variable names present (values not inspected) | `DATABASE_URL`, `DIRECT_URL`, `NEXTAUTH_URL`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_APP_NAME`, `AUTH_SECRET`, `NEXTAUTH_SECRET` |
| Stripe variables | `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET` absent locally |
| Resend variable | `RESEND_API_KEY` absent locally |
| Redis variable | `REDIS_URL` absent locally (ioredis dependency exists, optional runtime path) |
| Existing infra files | `docker-compose.yml` contains only a local PostgreSQL 16 service |
| Deployment config | `Readme.md` recommends Vercel, but there is no `vercel.json`, CI workflow, Dockerfile, worker, cron or queue code; actual production hosting is unconfirmed |
| Background jobs | None found in application code; no cron, queue, worker or scheduled job |
| Neon project region | **AWS US East 1** (`aws-us-east-1`). Official Neon documentation indicates Neon Functions/Function Triggers support this region; actual project-level availability, plan eligibility and permissions are unverified |
| Neon Functions / deployment status | No `neon.ts`, no `@neon/functions` configuration and no trigger/function/scheduled job is deployed or present in this repository. Neon Functions are proposed, not confirmed |
| PDF tooling | `pdfkit` is already a project dependency (used to produce the companion PDF) |

No tests were rerun for this read-only task. Prior verified test claims are taken from the committed reports; the code paths cited below were read directly.

---

## 3. Current architecture — verified from source

### 3.1 Checkout request and order creation

**Entry point:** `POST /api/checkout` (`src/app/api/checkout/route.ts`)

1. `getServerSession(authOptions)` requires a signed-in user. Missing session → `401`.
2. Parses JSON body. Requires non-empty `items` and shipping address fields `address`, `city`, `postalCode`. `fullName`, `email`, and `phone` are accepted from the client form but not validated or used by the server path.
3. Maps each client item to only `productId`, `variantId`, `quantity`. Client prices, names and totals are ignored.
4. Calls `createOrderFromItems` (`src/services/order.service.ts`), which calls `auth()` again.
5. `mergeLineItems` (`src/lib/order-policy.ts`):
   - rejects non-array or empty items, malformed objects, missing product id, non-integer/outside-range quantity (1–100), more than 50 lines, merged duplicates over 100;
   - merges duplicate product/variant lines.
6. Reads products with `isActive: true, deletedAt: null` and requested variants; checks variant belongs to product.
7. Computes `subtotal` from database product/variant price; `tax = subtotal * 0.1`; `shipping = subtotal > 100 ? 0 : 10`; `total = subtotal + tax + shipping`; `discount = 0`; order currency defaults to `USD`.
8. Inside one Prisma `$transaction`:
   - creates `Order` (`status: PENDING`, `paymentStatus: PENDING`, `paymentMethod: 'card'`, address JSON) with `OrderItem` rows;
   - for each merged line decrements `ProductVariant.stock` or `Product.stock` with `updateMany({ where: { id, stock: { gte: quantity } }, data: { stock: { decrement: quantity } } })`;
   - zero updated rows throws inside the transaction and rolls back order and earlier decrements.
9. Revalidates `/account/orders` and `/cart`, returns order.

No `PaymentAttempt`, no checkout request key and no Stripe API call happens inside this transaction.

**Client behavior** (`src/app/checkout/page.tsx`):
- Cart is client-side Zustand/localStorage state.
- Submit button is disabled while the local request is in flight.
- On HTTP success with `result.url`, the client calls `clearCart()` **before** setting `window.location.href = result.url`.
- No idempotency key is sent. Two tabs, a network retry, a double-click before state updates, or returning and resubmitting create separate orders and reserve stock again.
- Cancel page `/checkout/cancel` is static; it does not update the order. The Stripe session remains open until expiry.

### 3.2 Stripe Checkout Session creation

**Code:** `createPaymentIntent` (`src/services/order.service.ts`) → `createCheckoutSession` (`src/lib/stripe.ts`)

1. Requires session and loads the order by `id + userId`.
2. Calls `stripe.checkout.sessions.create` with:
   - `mode: 'payment'`, `payment_method_types: ['card']`;
   - one line item with `price_data.unit_amount = Math.round(order.total * 100)`, quantity 1;
   - `metadata.orderId = order.orderNumber` (not the database order `id`, not an attempt id);
   - `customer_email` from session; `customerName` passed but unused;
   - `success_url = ${NEXT_PUBLIC_APP_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`;
   - `cancel_url = ${NEXT_PUBLIC_APP_URL}/checkout/cancel`;
   - no explicit `expires_at` (Stripe default lifetime applies);
   - **no `idempotencyKey`** on the Stripe request;
   - **no `payment_intent_data.metadata`**;
   - **no `client_reference_id`**.
3. Stripe SDK configuration in `src/lib/stripe.ts`: `apiVersion: '2024-04-10'`, no explicit timeout or retry options. `stripe` package version 15.8.0 defaults found in installed code: `DEFAULT_TIMEOUT = 80000` ms, `maxNetworkRetries = 1`.
4. The returned Session ID is not stored. Only `session.url` is returned to the browser.

**Failure handling in `/api/checkout`:**

| Error class | Current behavior |
| ----------- | ---------------- |
| Definitive Stripe errors: `StripeAuthenticationError`, `StripePermissionError`, `StripeInvalidRequestError` | Calls `releaseUnpaidOrder(orderNumber)` → order `PENDING → FAILED`, guarded stock restore once. Returns `502` with retry message. |
| Uncertain errors: `StripeConnectionError`, `StripeAPIError`, `StripeRateLimitError`, timeout, generic errors | Leaves order `PENDING`, stock reserved. Returns `502` with "check your orders before trying again". No session ID stored. |
| Stripe returns success with a null/empty URL | Leaves order `PENDING`, stock reserved. Returns `502`. |

### 3.3 Webhook processing

**Entry point:** `POST /api/webhooks/stripe` (`src/app/api/webhooks/stripe/route.ts`)

**Verification:**
1. Missing `STRIPE_WEBHOOK_SECRET` → logs error, returns `500`.
2. Reads raw request body text.
3. Missing `stripe-signature` header → `400 Missing signature`.
4. `stripe.webhooks.constructEvent(body, signature, secret)`; any error → logs message, returns `400 Invalid signature`.
5. No `event.id` persistence, no event type/status log, no signature-timestamp record beyond Stripe library verification, no `livemode` check, no body size guard in route code.

**Event handlers:**

| Event | Preconditions in code | Effect |
| ----- | --------------------- | ------ |
| `checkout.session.completed`, `checkout.session.async_payment_succeeded` | `payment_status === 'paid'`; `metadata.orderId` string | `markOrderPaid`: `updateMany` where `orderNumber`, `paymentStatus = 'PENDING'`, `status notIn [CANCELLED, REFUNDED, FAILED]` → `paymentStatus = PAID`, `status = CONFIRMED`, `paymentId = session.payment_intent` only if it is a string. If count is 1: loads order + user email and calls `sendOrderConfirmationEmail(...).catch(() => {})`. Duplicate/closed orders get count 0 and skip email. |
| `checkout.session.expired`, `checkout.session.async_payment_failed` | `metadata.orderId` string | `releaseUnpaidOrder(orderNumber)`: transaction loads order + items; checks `canReleaseOrderStock` (`paymentStatus = PENDING`, status not closed/shipped/delivered); conditional `updateMany` `id`, `paymentStatus = PENDING`, `status notIn [CANCELLED, REFUNDED, FAILED]` → `status = FAILED`; if count is 1, increments every item's variant or product stock. |
| `charge.refunded` | `classifyChargeRefund` returns `full` only when `refunded === true` or `amount_refunded >= amount`; `payment_intent` string | `updateMany` where `paymentId = paymentIntentId`, `paymentStatus = 'PAID'` → `paymentStatus = REFUNDED`, `status = REFUNDED`. Stock unchanged. Partial/unknown logs a warning and ignores. |
| Any other event | — | Ignored; returns `{ received: true }` `200`. |

**Errors:** Any thrown error in the switch is caught, logs `error.message`, and returns `500` so Stripe retries. Signature/parse failures return `400` (Stripe does not retry those). Confirmation email failures are swallowed after state update.

**Important webhook limitations confirmed in code:**
- Does not check that Stripe session amount/currency equals the order total/currency.
- Does not check that `payment_intent`/`session` is not already linked to another order; `Order.paymentId` has no unique constraint or index.
- Ignores expanded `payment_intent` objects (stores no `paymentId`), which makes later refund matching fail.
- Does not handle `refund.created`, `refund.updated`, `refund.failed`, `payment_intent.payment_failed`, or `checkout.session.async_payment_succeeded` with a non-string payment intent mapping.
- Persists no event ID or processing result, so idempotency depends entirely on current row state. Confirmation email is sent after the `markOrderPaid` update with errors swallowed; a crash or email-provider failure after the update can permanently lose the confirmation email because the Stripe retry sees an already-PAID order (count 0). There is no transactional email outbox.
- Does not verify the Stripe Checkout Session/PaymentIntent association with the intended order, exact expected amount in minor units, exact expected currency, or event `livemode` mode before confirming `PAID/CONFIRMED`.
- A late verified paid event for an order already moved to `FAILED` by expiry is ignored; money could be captured with no order confirmation, review flag or automatic refund.

### 3.4 Success / cancel / admin paths

- `/checkout/success` (`src/app/checkout/success/page.tsx`): protected by middleware because `/checkout` is a customer path. Server component gets session; only when signed in, `session_id` exists, and `STRIPE_SECRET_KEY` is non-empty does it call `retrieveCheckoutSession(sessionId)`, read `metadata.orderId`, load the order, and require `order.userId === viewerId`. `getCheckoutSuccessView` shows "Order confirmed" only for an owned order with `paymentStatus = PAID` and non-closed order status; otherwise "Payment processing" or "Payment not confirmed". The query string is not proof. Every page view with a key calls Stripe; Stripe errors are caught and show processing.
- `/checkout/cancel` is static and makes no order or Stripe state change.
- `cancelOrder` (`src/services/order.service.ts` → `cancelUnpaidOrderForUser` in `src/lib/order-recovery.ts`): authenticated owner only; requires `paymentStatus = PENDING`, `status = PENDING`; conditional `updateMany` to `CANCELLED`; restores product and variant stock once. Paid orders rejected with a support message, no refund claim.
- `adminUpdateOrderStatus` (`src/services/admin-order.service.ts`): requires `orders:write`; accepts any `VALID_STATUSES` value and performs `prisma.order.update({ data: { status } })` with no payment/stock/refund checks. An admin can mark a paid order `CANCELLED`, an unpaid order `DELIVERED`, or a paid order `REFUNDED` without any Stripe refund or stock change. Verified call sites: the client dropdown `src/components/admin/order-status-control.tsx` (all 8 statuses) imports this server action and is rendered only by `src/app/(admin)/admin/orders/[orderNumber]/page.tsx`. This is a significant invariant bypass independent of webhook guards.
- `createOrder` (legacy server-cart path): audited separately in §3.5. It decrements product stock only, ignores variant stock and has no Stripe/attempt integration.

### 3.5 Legacy `createOrder` audit (confirmed from source)

**Definition:** `export async function createOrder(data)` in `src/services/order.service.ts` lines 16–145. The module begins with `'use server'`, so the function is an exported Next.js server action.

**Behavior:**
- Requires an authenticated session and loads the Prisma `Cart` for that user with items, product and coupon.
- Validates stock on `Product.stock` only. It never reads, checks or decrements `ProductVariant.stock`; a cart line with a `variantId` still receives the product's name/price/SKU and product-level stock handling.
- Applies coupon discount, tax and shipping, creates `Order` (`PENDING`/`PENDING`) plus items, decrements only `Product.stock` with an atomic `stock >= quantity` guard, increments coupon usage/upserts `UserCoupon`, and clears the Prisma cart in one transaction.
- It creates **no** `PaymentAttempt`, no Stripe Checkout Session, no `InventoryReservation`, no webhook correlation metadata and no payment verification path. The resulting order can remain unpaid with stock held indefinitely.

**Call-site investigation (read-only search across `src/`, `tests/`, `scripts/`):**
- The only occurrences of `createOrder` are its definition and comments in `src/services/order.service.ts`; no source, test or script calls it.
- Files importing `order.service.ts`: `src/app/api/checkout/route.ts` imports only `createOrderFromItems` and `createPaymentIntent`; account order pages import `getOrders`/`getOrder`; the public track-order page imports `trackOrderPublic`; no importer references `createOrder`.
- The live cart is Zustand/localStorage; no live UI uses the Prisma `Cart`/`CartItem` path.
- This is evidence of no current call site, not proof that an exported server action cannot be reached if future code references it. It must be explicitly closed rather than assumed unused.

**Required closure strategy (Milestone 4, owner of this fix):** choose one of two compliant options and record the choice:
1. **Recommended default — disable/remove production order creation through `createOrder`:** remove the export or make it fail closed (throw `AppError` directing callers to the validated checkout service), then delete the Prisma-cart order branch once no caller remains. This eliminates the parallel inventory and payment path.
2. **Only if Prisma-cart/coupon checkout is a real product requirement — route it through the same validated order/payment/inventory service** used by `/api/checkout` (`PaymentAttempt`, strict verification, reservation ledger, Stripe Session metadata, same totals policy). It must not keep its own transaction, stock decrement or email logic; coupon validation and usage must occur inside that validated service.

**Acceptance evidence for M4:** code search confirms no caller can create an order through the legacy path; if the function is retained as a disabled stub, a unit/integration test proves it fails closed; if routed through the validated service, tests prove variant stock, reservations, attempts and payment verification behave identically to `/api/checkout`.

### 3.6 Database model relevant to payments

From `prisma/schema.prisma`:

- `Order`:
  - `orderNumber String @unique`; `userId`; `status OrderStatus @default(PENDING)`; `paymentStatus PaymentStatus @default(PENDING)`; `paymentMethod String`; `paymentId String?` (no unique, no index, no FK);
  - money `Decimal(12,2)` for subtotal/tax/shipping/discount/total; `currency String @default("USD")`;
  - `shippingAddress Json`; `billingAddress Json?`; `trackingNumber`, `notes`, `couponId`;
  - indexes only `userId`, `orderNumber`, `status`, `createdAt`.
- `OrderItem`: `orderId` (cascade), `productId`, `variantId?`, `name`, `sku`, `quantity`, `price`, `total`; index `orderId`.
- `Product.stock Int`, `ProductVariant.stock Int`; no inventory movement or reservation table; no DB check constraint for `stock >= 0` (only transactional `gte` guards on checkout and validation on forms).
- Enums:
  - `OrderStatus = PENDING | CONFIRMED | PROCESSING | SHIPPED | DELIVERED | CANCELLED | REFUNDED | FAILED`
  - `PaymentStatus = PENDING | PAID | FAILED | REFUNDED`
- No `Payment`, `PaymentAttempt`, `CheckoutSession`, `Refund`, `WebhookEvent`, `InventoryReservation`, `ReconciliationRun`, `OutboxMessage` or privileged-transition audit model.
- Migrations: `20261214000000_init`, `20261214000100_password_changed_at`.
- Reported current data: 3 users, 32 products, 13 categories, 0 variants, 0 orders, 0 order items.

### 3.7 Existing operational infrastructure

- Next.js 14 App Router; Prisma 5.14; Neon PostgreSQL 18.7 on `production` branch; pooled `DATABASE_URL` + direct `DIRECT_URL`.
- `src/lib/prisma.ts`: retries only transient pre-execution errors (`P1001`, `P1002`, `P2024`) up to 3 times with 1/2/3s delays; does not retry post-execution errors.
- `src/middleware.ts`: protects `/checkout`, `/account`, `/orders`, `/admin`; webhook not under middleware matcher for `api/auth` only; API routes are not globally middleware protected (webhook does its own signature check).
- Rate limiting: `src/lib/auth-rate-limit.ts` + optional `ioredis`; without `REDIS_URL` it uses a process-local map. No checkout rate limit.
- Email: Resend client is created only when `RESEND_API_KEY` exists; otherwise logs warning and returns `{ success: false }`. Confirmation email is sent inside webhook handling after paid transition.
- Logging: mostly `console.error` / `console.warn`; no structured logger, request IDs or alerting configured.
- Deployment: README recommends Vercel; no repository evidence of an actual Vercel project or `vercel.json`. Docker Compose is local PostgreSQL only (no app, Redis, worker, cron). No CI workflows.

---

## 4. Current transition audit

| # | Source / action | Preconditions | Database changes | Inventory | Duplicate behavior | Failure / retry | Atomic / idempotent? |
| - | --------------- | ------------- | ---------------- | --------- | ------------------ | --------------- | -------------------- |
| 1 | `POST /api/checkout` → `createOrderFromItems` | Auth session; valid merged items; active products; variant ownership; stock sufficient | Transaction: create `Order` PENDING/PENDING + items; decrement stock per line | Reserve/decrement product or variant atomically | No request key; each call creates a new order and reserves again | Transaction rollback on stock mismatch/DB error; no retry inside app except Prisma transient hook | Atomic at DB transaction; **not idempotent** across requests |
| 2 | Stripe session creation success | Order created; auth; Stripe key configured | None (Session ID not stored; URL returned) | None (already reserved) | Repeated call/retry creates another session for the same order | Uncertain failure leaves order PENDING + stock reserved; URL null leaves same | Not persisted; not idempotent at Stripe (no idempotency key) |
| 3 | Definitive Stripe session error | Order PENDING/PENDING | `releaseUnpaidOrder`: conditional `updateMany` PENDING→FAILED | Restore product/variant stock once | Second call finds status FAILED → no-op (`canReleaseOrderStock` false / count 0) | Route logs release error but still returns 502; if release call fails order stays reserved | Atomic transaction for release; idempotent by status guard |
| 4 | Uncertain Stripe session error/timeout | Order PENDING/PENDING | None | None (reserved) | Stuck until manual/expiry | No retry/recovery; user asked to check orders | Not recoverable automatically |
| 5 | Webhook paid (`checkout.session.completed` / `async_payment_succeeded` with paid) | Valid signature; metadata orderId; order exists | Conditional `updateMany` → PAID/CONFIRMED, optional `paymentId` | None (reservation already decremented) | Count 0 on duplicate → skips email | Email errors swallowed; DB error → `500` → Stripe retry | State-guarded update is idempotent; email is **not** atomic and can be lost |
| 6 | Webhook unpaid `completed` / unknown events | Valid signature | None | None | No-op | Returns 200 | Idempotent no-op |
| 7 | Webhook expired / async failed | Valid signature; order PENDING and not closed/shipped/delivered | Transaction: conditional `updateMany` PENDING→FAILED | Restore product/variant stock once | Second event no-op | Error → `500` retry | Atomic transaction; idempotent |
| 8 | Webhook full refund | Valid signature; `classifyChargeRefund = full`; string `payment_intent`; order matches `paymentId` and PAID | `updateMany` → REFUNDED/REFUNDED | None | Second event count 0 | Error → `500`; partial/unknown ignored 200 | State-guarded; no refund row/history |
| 9 | Webhook partial/unknown refund | Valid signature; classification not full | None (warning logged) | None | Repeats log warning | No retry | No-op by design; no record |
| 10 | Owner cancellation (`cancelOrder`) | Auth; owner; PENDING/PENDING | Transaction conditional → CANCELLED; restore items | Restore product/variant once | Second call `not_cancellable`; no restore | AppError messages; auth permission preserved | Atomic; idempotent |
| 11 | Admin status update | `orders:write` | `prisma.order.update({ status })` any valid enum | None | Repeats just overwrite | No guard | **Not state-machine safe; can break invariants** |
| 12 | Checkout success page | Auth; session; key configured; Stripe session metadata; owner check | None (read) | None | Read-only | Stripe error caught → processing state | Safe against query-string proof; depends on Stripe availability |
| 13 | Webhook signature failure | Missing/invalid signature or missing secret | None | None | — | 400/500 | No write before verification; replay not recorded |

---

## 5. Confirmed weaknesses and risks

Severity reflects impact on payment correctness and stock, not UI polish.

| ID | Severity | Finding | Evidence | Consequence |
| -- | -------- | ------- | -------- | ----------- |
| G1 | Critical | No persisted Stripe Session ID and no Stripe idempotency key for checkout creation; no application-level long-term idempotency | `src/lib/stripe.ts` has no `idempotencyKey`; `order.service.ts` returns only URL; no attempt model | A timeout/crash after Stripe created a session loses the mapping. Retrying creates duplicate sessions. No reliable reconciliation. Stripe idempotency keys alone cannot be treated as long-term dedupe (retained at least 24h, then may be pruned). |
| G2 | Critical | No reconciliation job; missing webhook leaves PENDING + reserved stock indefinitely | No cron/worker code; `releaseUnpaidOrder` only called by webhook/definitive creation failure | Lost webhook or lost session mapping causes permanent stock lock and stale orders. |
| G3 | High | Webhook event IDs are not persisted; no durable inbox; no transactional email outbox | Webhook route handles events directly from request; no event model; email sent after update with errors swallowed | No event history, no retryable failure state, no audit of duplicate/out-of-order deliveries. Crash or Resend failure after paid update loses confirmation email. |
| G4 | High | Admin order status update bypasses payment/inventory/refund state machine and has no transition audit | `adminUpdateOrderStatus` requires only `orders:write` and writes arbitrary `status`; called from `OrderStatusControl` on the admin order page | An unpaid order can be marked `CONFIRMED`/`SHIPPED`/`DELIVERED`, a paid order `CANCELLED`, or an order `REFUNDED` with no refund, stock update, actor/reason audit or state-machine check. |
| G5 | High | Refund model missing; partial refunds ignored; no refund IDs/amounts/history | Only `charge.refunded` classification; no `Refund` model; partial logs warning and returns 200 | Books and customer history understate partial refunds; operators cannot see/retry refund failures; no audit trail. |
| G6 | High | Order state model conflates payment and fulfillment; refund states overlap | `OrderStatus` includes REFUNDED/FAILED/CANCELLED; `PaymentStatus` has no PARTIALLY_REFUNDED | UI, admin and reporting cannot represent shipped+refunded or partial refund cleanly; transitions ambiguous. |
| G7 | High | No inventory reservation ledger; scalar stock only | `Product.stock`/`ProductVariant.stock`; restore based on order status + items; no DB check constraint | Restoring exactly once depends on order state guards; historical/partial/manual restocks have no per-line record; unable to prove stock accounting. |
| G8 | Medium | `Order.paymentId` is nullable non-unique and non-indexed; expanded PaymentIntent objects ignored | Schema `paymentId String?`; webhook checks `typeof payment_intent === 'string'` | Refund lookup can miss or affect multiple orders if duplicate IDs occur; expanded objects leave paymentId empty. |
| G9 | High | No strict payment verification before PAID/CONFIRMED | Paid handler only checks `payment_status` and `metadata.orderNumber`; it does not verify Session/PaymentIntent association, exact amount in minor units, exact currency, or livemode/test mode | If a session/order/amount/currency/mode ever diverges, an order could be confirmed for the wrong payment, amount or environment. Verification must run in both webhook and reconciliation before any `PAID/CONFIRMED` transition. |
| G10 | Medium | Late paid-after-expiry conflict is ignored | Paid transition excludes status `FAILED`; expiry sets FAILED | Customer could be charged without an active order; no automatic refund or review path. |
| G11 | Medium | Checkout has no idempotency or abuse limits; cart cleared before redirect | Checkout page clears local cart before navigation; no request key; no rate limit on `/api/checkout` | Duplicate orders/sessions, stock reservation DoS by repeated authenticated requests, lost cart if redirect fails. |
| G12 | Medium | No explicit Stripe timeout/retry configuration; default timeout 80s and 1 network retry | Installed `stripe` 15.8.0 defaults; `src/lib/stripe.ts` sets none | Request may hang near platform timeout; ambiguous failure likelihood increases; no clear retry budget. |
| G13 | Medium | Logs are unstructured and may include error objects | `console.error('checkout error:', error)`, raw Stripe errors | PII/request details may enter logs; difficult correlation and alerting. |
| G14 | Medium | Reconciliation cannot list "sessions created but not linked to orders" | No session ID stored; metadata only visible via Stripe API | Orphan sessions require manual Stripe lookup. |
| G15 | High | Legacy exported server action `createOrder` creates orders outside the validated payment flow | `order.service.ts` lines 16–145: uses Prisma cart, decrements product stock only (no variant stock), no PaymentAttempt/Stripe/reservation; no call sites found in `src/`, `tests/` or `scripts/`, but it remains exported from a `'use server'` module | If referenced or invoked later, it creates unpaid orders with stock held and bypasses variant stock, Stripe verification and reconciliation. M4 must close it (disable/remove or route through the validated service). |

### Assumptions and unverified areas

- **Confirmed project fact:** Neon project region is AWS US East 1 (`aws-us-east-1`). **Official platform capability:** Neon documentation indicates Neon Functions/Function Triggers are supported in this region. **Unverified:** project-level availability, plan eligibility and permissions for this Neon project. No `neon.ts`, dependency or deployed trigger/function exists in the repository; no scheduled job has been deployed.
- Neon Functions are execution infrastructure, not a durable job queue. Application tables, leases, retry schedules and idempotent workers provide durability; trigger delivery must not be assumed exactly-once or guaranteed.
- Production traffic, real order volume and actual hosting provider are unconfirmed. The architecture keeps the scheduler behind a thin adapter and provides a secret-protected endpoint fallback for an external scheduler.
- **Official Stripe behavior (Stripe documentation, not an application guarantee):** idempotency results are retained for at least 24 hours, after which Stripe may prune the key; reusing a key after pruning may create a new request or object. The architecture does not rely on Stripe keys beyond that retention window. `PaymentAttempt` rows and their unique constraints are the authoritative long-term duplicate-prevention mechanism.
- Stripe event semantics and the installed SDK source were read locally; no Stripe API or test-mode payment was executed in this task.
- Legacy `createOrder` call-site evidence covers the tracked application source, tests and scripts. Runtime/server-action call logs in production were not inspected; the function remains an exported server action until M4 closes it.
- Postgres default isolation in Prisma interactive transactions is read committed; current guarded `updateMany` is atomic for single-row state transitions, but the proposed design adds explicit per-order locks for multi-row invariants.

---

## 6. Proposed reconciliation architecture

### A. Checkout creation reliability

**Goal:** one user checkout intent produces at most one order/attempt and at most one payable Stripe Session per attempt; crashes and uncertain outcomes are recoverable without double charges or double reservations.

#### Operation sequence

**Precondition:** checkout page creates a client idempotency key per cart snapshot (UUID v4, stored in memory/sessionStorage across retries of that submit). Server treats it as a request key scoped to `userId`. Client sends it in `Idempotency-Key` header (or body field). Server rejects malformed/duplicate-across-users keys; lookup is always scoped by `userId`.

1. **Request validation (no Stripe call):** authenticate user; validate items, address, quantities; validate idempotency key.
2. **DB transaction 1 — intent, order and reservation:**
   - If a `PaymentAttempt` exists for `(userId, idempotencyKey)`:
     - return its existing state (OPEN → same session URL; PAID → success/order state; FAILED/CANCELLED → do not create a new order under same key; tell client to start a new checkout key);
     - CREATING → return `202`/retryable response and let reconciliation finish creation;
     - never return another user's attempt or order.
   - Otherwise re-read products/variants and compute prices server-side.
   - Create `Order` (PENDING/PENDING), `OrderItem`s, `PaymentAttempt` (status `CREATING`, unique `idempotencyKey`, unique `(userId,idempotencyKey)`, amount minor units, currency, `orderId`), and `InventoryReservation` rows (status `RESERVED`) in one transaction.
   - Atomically decrement product/variant stock using `stock >= quantity` guards; throw and roll back if any line fails.
   - Commit.
3. **Stripe call (outside any DB transaction — never hold a DB transaction open across network I/O):**
   - `checkout.sessions.create(params, { idempotencyKey: attempt.id })`.
   - Use the deterministic Stripe idempotency key derived from immutable `attempt.id` as a **short-term provider safeguard only**. **Official Stripe documentation states that idempotency results are retained for at least 24 hours, after which Stripe may prune the key; reusing a key after pruning may create a new request/object.** `PaymentAttempt` rows and their unique constraints are the **authoritative long-term duplicate-prevention mechanism**.
   - Pass the same immutable request parameters on any within-retention retry: `amount = attempt.amountMinor`, lowercase currency, `metadata: { orderId: order.id, orderNumber, attemptId: attempt.id }`, `client_reference_id: order.orderNumber`, `payment_intent_data.metadata: { orderId, orderNumber, attemptId }`, explicit `expires_at` within allowed Stripe range (business decision: e.g., 30–60 minutes; bounded reservation hold), success/cancel URLs.
   - Never create a new Stripe Session merely because a previous request timed out or the old idempotency key may have expired. A retry after the retention window must first reconcile the existing attempt/session/payment state using the protocol below.
   - Configure Stripe client explicitly: timeout e.g. 10–15s, `maxNetworkRetries: 2`. Automatic SDK retries are safe only when the idempotency key is stable, parameters are stored and the attempt is still within the provider retention window; without those conditions, do not auto-retry create.
4. **DB transaction 2 — persist session:**
   - Update attempt `CREATING → OPEN`, set `stripeSessionId` (unique), `stripeSessionUrl` (optional; or fetch by id later), `expiresAt` from Stripe response, clear failure code.
   - Store attempt metadata snapshot needed for exact retry (`amountMinor`, `currency`, `orderId`, `customerEmail` derived from user, URLs). Do not store card data.
   - If a webhook already moved the order to PAID (race), do not overwrite payment state; reconcile attempt status against order state.
5. **Response:** return session URL for `OPEN`; return appropriate status for other states. Client clears cart only after receiving a valid URL; if redirect fails, the same idempotency key allows retrieving the same session URL again instead of creating a duplicate.

#### Retry and reconciliation protocol for a `CREATING` attempt

A stale `CREATING` attempt (no stored Session ID, or uncertain creation result) must run this protocol **before any new Stripe Session creation** — both inside the retention window and after it:

1. **Inspect local state:** lock the order/attempt; reload `PaymentAttempt`, `Order`, reservations and inbox events. If the order is already `PAID` and verified, only repair attempt/session links; never create a session.
2. **Inspect Stripe state:** if `stripeSessionId` is stored, retrieve that Session (and its PaymentIntent if present). If no Session ID is stored, perform a bounded, rate-limited lookup of Checkout Sessions in the attempt's creation window and match `metadata.attemptId`/`metadata.orderId`/`client_reference_id`. Verify environment mode (`livemode`) before using any result.
3. **Resolve what exists:**
   - **Paid session/payment found:** run the strict payment verification sequence in §6 D.2. If valid, apply once; if mismatched or paid-after-release, mark `needsReview` and do not create a new session.
   - **Open session found:** persist its Session ID/URL/expiry on the existing attempt if unlinked; never create another session. Return/reuse it according to order state.
   - **Expired/unpaid session found:** do not create a new session under the same attempt. Apply guarded release once if the order is still unpaid/pending (`RESERVED → RELEASED`, order closed), then mark attempt `EXPIRED`.
   - **No session or payment found and the attempt is still within Stripe's idempotency retention window (created less than 24 hours ago):** retry the exact stored `sessions.create` request with the same deterministic Stripe idempotency key and the same immutable parameters; persist the returned Session ID/URL/expiry. Stripe's retention behavior is a provider safeguard, not the application guarantee.
   - **No session or payment found and the retention window may have expired (24 hours or more, or key not found):** **do not call `sessions.create` with the old key and do not create a new Session automatically.** Mark attempt/order `needsReview`, persist diagnostics and alert an operator. Only after the old attempt is explicitly resolved/closed with no live payment or session may a new `PaymentAttempt` with a new idempotency key (and new reservation under the approved hold policy) be created; recommended default is manual review first.
   - **Stripe retrieval/lookup itself fails (timeout/5xx/rate limit):** state is uncertain. Do not create a session and do not release stock; retry with bounded backoff and alert if persistent.
4. **Commit:** apply the verified transition in a short per-order-locked transaction. Never hold a database lock while calling Stripe.

#### Crash/timeout boundaries

| Failure point | DB state | Recovery |
| ------------- | -------- | -------- |
| Before DB transaction commits | No order, no attempt, no stock change | Client retries same key; safe. |
| After DB commit, before Stripe call | Order PENDING, attempt CREATING, stock reserved | Reconciliation runs the retry/reconciliation protocol. Within retention, the exact `sessions.create` call may be retried with the same key/params only after confirming no session/payment exists. |
| Stripe call succeeds, response lost/times out | Order PENDING, attempt CREATING, Stripe session may exist | Run the protocol: retrieve/reconcile existing Session first. Within retention, same-key retry recovers the original session and stores its ID/URL. Do **not** release stock before proof from Stripe. |
| Stripe call definitively fails (auth/permission/invalid request) | Order PENDING, attempt CREATING | Mark attempt FAILED, run guarded `releaseUnpaidOrder` (reservation RESERVED→RELEASED, stock restored once, order closed). Idempotent. |
| After Stripe success, before DB transaction 2 | Order PENDING, attempt CREATING, session exists at Stripe | Same as above: reconcile/retrieve the session first; store its ID/URL. A webhook may arrive first and be matched by verified `metadata.orderId`/`attemptId`; strict verification still applies. |
| Attempt at or after Stripe idempotency retention (≥24h) and still CREATING | Uncertain; keys may be pruned | Run the full protocol first. Never create a new Session solely because the old key may have expired. If no live session/payment can be established, mark `needsReview` and alert for manual handling; never auto-release without Stripe confirmation. |
| Two concurrent checkout requests with same key | One wins unique constraint; second reads existing attempt | Unique constraint `(userId, idempotencyKey)` and attempt lookup return same attempt; no duplicate order/session. |

**Preventing duplicate charges:** the application's `PaymentAttempt` lifecycle and unique constraints prevent more than one attempt/order/session for the same client key. Stripe's idempotency key reduces duplicate creation during its ≥24-hour retention window only; it is not the long-term dedupe mechanism. A user starting a fresh attempt creates a new order/attempt with a new server key; only one active session should be allowed per attempt. Add business rule: at most one active OPEN attempt per user/order or reuse the latest OPEN session for the same cart snapshot; cancel an old attempt only through the guarded transition service.

**Prevent duplicate orders:** unique attempt key + order link; if the client retries before DB commit with the same key, the DB transaction checks the existing attempt first and handles unique-constraint conflicts by reading the existing attempt. No new order is created under an existing key.

**Idempotency key scope:** the client key must be a high-entropy UUID stored server-side unique with `userId`; an attacker reusing another user's key cannot see or affect that user's attempt because lookup requires both `userId` and key. The Stripe idempotency key is server-generated from the immutable `attempt.id` and is scoped to one `PaymentAttempt`; client keys never go to Stripe.

---

### B. Payment reconciliation mechanism

**Goal:** find and resolve all disagreements between local order/attempt state and Stripe, without duplicate stock changes or accidental confirmation.

#### Reconciliation work queues (DB-driven)

1. **Stale attempt recovery:** `PaymentAttempt.status = CREATING` and `createdAt < now - retryGrace` (e.g., 2 min), bounded batch; run the retry/reconciliation protocol in §6 A for each attempt. Retrieve/lookup the existing session/payment first. Repeat `sessions.create` with the same idempotency key only inside Stripe's ≥24-hour retention window after confirming no session/payment exists. After retention, never create a new Session merely because the old key may have expired; resolve existing state or mark `needsReview` and alert.
2. **Stale PENDING order reconciliation:** orders `paymentStatus = PENDING` with `createdAt < now - threshold` (e.g., 10–15 min after latest attempt, or `expiresAt + grace`); retrieve attempt's Stripe Session by `stripeSessionId` if stored; otherwise follow the stale attempt protocol, including bounded Stripe lookup. Only after Stripe confirms no paid/open session exists invoke guarded release once (order → FAILED, reservation → RELEASED, stock restored).
3. **Expired session sweep:** attempts with `status = OPEN`, `expiresAt < now - grace`; retrieve session from Stripe:
   - `paid` → apply paid transition (only if order not already closed; handle paid-after-release via exception policy);
   - `expired` (or status `expired`) → guarded release once;
   - `open` and past local expiry → treat as expired? Stripe is authoritative: if Stripe still says open, update expiresAt from Stripe; if genuinely expired at Stripe, release.
4. **Webhook failure retry:** `WebhookEvent.status = FAILED` and `nextAttemptAt <= now` → claim and reprocess with backoff; dead-letter after max attempts; strict verification still applies.
5. **Outbox delivery retry:** claim `OutboxMessage.status = PENDING/FAILED` with lease; send outside transaction; bounded exponential backoff; dead-letter after max attempts and alert; never changes payment state.
6. **Full state audit (slower schedule, e.g., hourly):** recent orders/attempts with `PAID`/`PENDING`/refund states, compare against Stripe Sessions/PaymentIntents/Charges/Refunds where identifiers exist; flag mismatches (`needsReview`) and alert; resolve only with verified Stripe state and §6 D.2 checks.
7. **Optional expired pending sweep:** close unpaid orders older than maximum session lifetime + grace using the same guarded release path (only after Stripe confirmation if a session exists).

#### Scheduler comparison and recommendation

| Option | Cost | Operational complexity | Reliability | Fit to actual repository |
| ------ | ---- | ---------------------- | ----------- | ------------------------ |
| **Neon Function Trigger (scheduled) — proposed** | Neon plan dependent; project region is AWS US East 1 (`aws-us-east-1`); no separate cron host | New deployment surface (`neon.ts`, `@neon/functions` dependency/CLI), trigger delivery verification; Node 24 runtime; 15-minute handler limit; actual project-level availability, plan eligibility and permissions are **unverified** | Official Neon documentation indicates Neon Functions/Function Triggers are supported in AWS US East 1. Neon Functions are execution infrastructure, **not a durable job queue**; application tables, leases, retry schedules and idempotent workers provide durability. Trigger retries/duplicates must not be assumed. | **Proposed primary scheduler, not deployed:** same region as the confirmed Neon project. No trigger, function or scheduled job has been deployed or confirmed. Core job stays in a plain TS module so it can be tested offline. |
| **Vercel Cron** (if app is on Vercel) | Low if already on Vercel | Low on Vercel, but no `vercel.json`/project evidence in repo; cron limits depend on plan | Good, but only if app is actually deployed on Vercel and route duration fits; not verified | Conditional fallback only after confirming hosting. Do not assume Vercel. |
| **External cron calling authenticated Next.js route** | Low (scheduler service) | Adds third-party scheduler + public endpoint + secret management | Good if monitoring alerts on missed runs; cold starts can delay | Good fallback adapter; use same core job module + `RECONCILE_SECRET` + DB lock; host-agnostic. |
| **Dedicated long-running worker** (Railway/Fly/Render/etc.) | Hosting cost | Highest: new deploy, process supervision, logs/metrics, connection pooling | High, allows loops/queues, but overkill now | Not justified; no worker infrastructure exists. |
| **Queue-based** (QStash, BullMQ/Upstash, SQS, etc.) | Extra service; Redis not configured | Highest: queue semantics, DLQ, payload delivery auth, duplicates | High for high volume; needs idempotency anyway | Not needed now; low order volume and DB inbox already provides durability. Add later only if webhook throughput/latency requires. |

**Recommendation and platform status:** implement reconciliation as a **host-agnostic, database-leased job module** and propose a **Neon Function Trigger** schedule (every 5 minutes for attempt/session/webhook/outbox retries; hourly full audit). **This is a proposed scheduler, not a confirmed deployed capability.** The Neon project region is AWS US East 1; official documentation indicates Function Triggers are supported in that region, but project-level availability, plan eligibility and permissions remain unverified. No trigger, function or scheduled job is deployed.

Neon Functions are **execution infrastructure, not a durable job queue**. Durability comes from PostgreSQL application tables (`PaymentAttempt`, `WebhookEvent`, `OutboxMessage`, `ReconciliationRun`), row leases, retry schedules and idempotent workers. A trigger can be missed or delivered more than once; the job must tolerate both, and missed-run heartbeat alerts must fire if no successful run occurs for 2 intervals.

**Fallback:** expose the same job module through a secret-protected application endpoint invoked by an external scheduler. Vercel Cron is a conditional option only if the Next.js host is confirmed to be Vercel; it is not assumed. The core job logic must be identical regardless of trigger adapter.

**Concurrency/safety for every job:**
- Use `pg_try_advisory_lock(hashtext('zkr:reconciliation'))` or a DB lease row; exit immediately if another run holds the lock.
- Select bounded batches (e.g., 50 rows) with `FOR UPDATE SKIP LOCKED` in a transaction, or claim each order with per-order advisory lock (`pg_advisory_xact_lock(hashtext(orderId))`) in transition transactions.
- Never call Stripe inside a DB transaction that holds row locks. Pattern: claim/read → release lock → call Stripe with timeout/backoff → re-open short transaction, re-check state, apply guarded transition.
- Record every run in `ReconciliationRun` with counts and error; heartbeat alert if no successful run in 2 intervals.
- Use exponential backoff with jitter for retries; cap Stripe API retries; respect 429/5xx; stop batch on Stripe outage and retry next schedule.

---

### C. Inventory consistency design

**Guarantees required:**
- stock never restored twice;
- stock never negative;
- paid orders never lose reserved stock due to unrelated timeout;
- product and variant stock handled consistently;
- concurrent webhook and worker cannot corrupt stock.

#### Proposed explicit states

Introduce `InventoryReservation` per `OrderItem`:

| State | Meaning | Stock effect |
| ----- | ------- | ------------ |
| `RESERVED` | Stock decremented at order/attempt creation | Stock already decremented |
| `CONSUMED` | Payment confirmed; reservation becomes a sale allocation | No stock change (remains decremented) |
| `RELEASED` | Order closed unpaid/expired/failed/cancelled; reservation returned | Increment stock once |
| `RESTOCKED` | Optional later return/refund restock policy | Increment stock once (only if approved policy) |

**State transition table (inventory):**

| Action | Precondition | Reservation transition | Stock mutation | Forbidden / duplicate behavior |
| ------ | ------------ | ---------------------- | -------------- | ------------------------------ |
| Checkout reservation | Order/attempt creation transaction succeeds, `stock >= qty` | create `RESERVED` | decrement product or variant | If stock guard fails, whole transaction rolls back; no reservation row |
| Payment confirmed | Verified paid event/reconciliation; order payment `PENDING→PAID` | `RESERVED → CONSUMED` conditional | none | `RELEASED/CONSUMED` already → no-op; release cannot win after paid transition (per-order lock + conditional state) |
| Definitive failure / expired / async failed / unpaid cancel | Order unpaid pending; Stripe/state proof; conditional order transition | `RESERVED → RELEASED` conditional | increment product/variant once | Second call count 0; `CONSUMED` cannot release without a later approved return/refund policy |
| Paid-after-release exception | Stripe verified paid but reservation `RELEASED` | no automatic `RELEASED→RESERVED` | none until operator re-reserves | Order flagged `needsReview`; attempt to reserve again only if stock available and policy approved |
| Full refund (policy A: no restock, default) | Order paid/refunded | `CONSUMED` stays | none | Refund recorded; stock unchanged |
| Full refund (policy B: restock before shipment) | Order paid, not shipped/delivered; policy approved | `CONSUMED → RESTOCKED` conditional | increment once | Shipped/delivered excluded; duplicate refund no-op |
| Partial refund (policy A: no automatic restock, default) | Order paid | none | none | Refund recorded; restock via return workflow if later added |
| Partial refund (policy B: proportional/manual restock) | Return/inspection state, policy approved | `CONSUMED → RESTOCKED` for specific returned items only | increment selected quantities | Requires return-line data model; do not derive from refund amount blindly |

**Implementation rules:**
- Execute order transition, reservation transitions and stock increment/decrement in **one transaction** with `SELECT ... FOR UPDATE` on `Order` (or `pg_advisory_xact_lock(hashtext(orderId))`) so webhook and worker serialize per order. Conditional `updateMany` remains a second safety net.
- Stock decrement continues to use `stock >= quantity`; add a PostgreSQL `CHECK (stock >= 0)` constraint on products and product_variants in a migration after verifying no negative values (current reported stock is non-negative; precheck required).
- Reservation state is the prerequisite for stock increment: never increment directly from webhook code without confirming `RESERVED → RELEASED` (or approved `CONSUMED → RESTOCKED`) updated exactly one row.
- Backfill existing orders before switching restore paths: for each existing order, create reservation rows matching items; map `PENDING` orders → `RESERVED`; `PAID`/fulfillment orders → `CONSUMED`; `CANCELLED`/`FAILED` orders → `RELEASED` (verify stock was already restored); if any inconsistency exists, stop and report rather than guess. Reported current orders is 0, so risk is low, but migration must assert counts.
- Is a **movement ledger** necessary? A per-item reservation table is the minimum reliable structure for idempotent stock transitions. For accounting-grade audit history (who changed stock and why, including admin edits), an append-only `InventoryMovement` table is recommended later, not required for the first correctness milestone. Current scalar stock remains the fast read model; reservations are the controlled mutators.

---

### D. Webhook reliability design

**Goals:** durable deduplication and replay safety across restarts and multiple server instances; retryable failures; out-of-order safety; operator visibility.

#### D.1 Inbox flow

1. **Verify first:** read raw body; require `STRIPE_WEBHOOK_SECRET`; verify `stripe-signature` with `constructEvent` (raw body, timestamp tolerance from Stripe library). Reject missing/invalid with 400; missing config with 500. Check `event.livemode` matches expected mode. Enforce body size limit at edge/route if possible.
2. **Persist event (idempotent insert):**
   - `INSERT INTO webhook_events (provider, eventId, type, eventCreatedAt, payload, status=RECEIVED) VALUES (...) ON CONFLICT (provider, eventId) DO NOTHING`.
   - Unique key `(provider, eventId)` prevents duplicates across processes/restarts.
   - If conflict, load existing row: if `PROCESSED`/`IGNORED`/`NEEDS_REVIEW`, return `200` immediately; if `PROCESSING` with live lease, return `200` (already durably accepted; worker/this request will process; do not double process); if `RECEIVED`/`FAILED`, proceed to claim or let worker claim.
   - Only after durable insert/claim may the endpoint return `200`; if insert fails (DB unavailable), return `500` so Stripe retries.
3. **Atomic claim:**
   - Use a short transaction:
     ```sql
     UPDATE webhook_events
     SET status='PROCESSING', attempts=attempts+1, lease_expires_at=now()+interval '60 seconds', last_attempt_at=now()
     WHERE provider='stripe' AND event_id=$1
       AND (status IN ('RECEIVED','FAILED') OR (status='PROCESSING' AND lease_expires_at < now()))
     RETURNING *;
     ```
   - Exactly one instance wins. A concurrent instance that updates zero rows returns `200` (event is accepted and in progress).
   - Claim lease survives process restarts: if a worker crashes, another run reclaims after lease expiry; processing must be idempotent because it may repeat after a crash mid-transition.
4. **Process event (DB-only work in short transactions, idempotent):**
   - Acquire per-order lock (`FOR UPDATE` on order/attempt or advisory xact lock).
   - For any event that could move payment to `PAID` or fulfillment to `CONFIRMED`, run the strict payment verification sequence in §6 D.2 **before** any state change. A mismatch is not an automatic confirmation.
   - Apply state machine transition from the event plus, where needed, authoritative Stripe data (e.g., retrieve Session/PaymentIntent for verification or when event fields are incomplete).
   - Update `PaymentAttempt`/`InventoryReservation`/`Refund`/`Order` and, when the winning transition is `PENDING → PAID`, insert the `OutboxMessage` confirmation-email row in the **same database transaction** (§6 D.3). Never call the email provider inside the payment transaction.
   - Mark `WebhookEvent.status = PROCESSED`, `processedAt = now()`, clear lease, store result summary. Return `200` after processing (or after durable acceptance if processing happens asynchronously; either way event is persisted).
   - On mismatch requiring review: persist diagnostic information, mark the event `NEEDS_REVIEW`, mark the known order/attempt `needsReview`, make **no** `PAID/CONFIRMED` transition and **no** stock change, alert an operator, and return `200` so Stripe does not retry the mismatch indefinitely. Reconciliation/operator handles the review.
   - On transient processing error (DB/Stripe retrieval/network): increment attempts; set status `FAILED`, `nextAttemptAt` with exponential backoff, store sanitized error code/message, clear lease; return `500` while retryable so Stripe retries; background worker also retries from inbox. After max attempts (e.g., 8) mark `DEAD_LETTER` and alert; keep returning `500` for retryable failures until dead-lettered, then return `200` to stop noisy Stripe retries and require operator replay.
5. **Out-of-order handling:**
   - State guards prevent backward transitions (e.g., expired event ignored after paid).
   - For contradictory/unknown order state, never guess from event type alone: fetch authoritative Stripe Session/PaymentIntent/Charge and reconcile through state machine. Record conflict; if local state cannot accept transition (e.g., paid after release), apply exception handling (payment recorded, `needsReview=true`, alert; do not silently drop money).
   - Event ordering key: `event.created` plus processing time; handlers are commutative where possible (e.g., multiple refund events upsert by refund ID and recompute sum).
6. **Observability/operator tools:**
   - Log structured fields: eventId, type, orderId, attemptId, outcome, latency, sanitized error code; never full payload or PII by default.
   - Admin/internal view (read-only) of failed/dead-letter events with safe metadata, retry action that re-claims and reprocesses; require ADMIN `orders:write` or internal secret; audit who replayed.
   - Reconciliation job removes need for operators to rely on Stripe dashboard alone.

**Why this works across instances/restarts:** dedupe and claims live in PostgreSQL with unique constraints and row leases; no in-memory lock, Redis or single-instance assumption. Multiple Next.js instances and the scheduled worker can race safely.

#### D.2 Strict payment verification before PAID/CONFIRMED

No code path — webhook handler, reconciliation worker or admin action — may transition `paymentStatus` to `PAID` or fulfillment to `CONFIRMED` unless every check below passes. Implement this once as a shared verification function plus one transition service; do not duplicate logic in webhook and worker.

**Verification sequence:**

1. **Valid, verified webhook signature:** read the raw request body and verify `stripe-signature` with `constructEvent` and `STRIPE_WEBHOOK_SECRET` (Stripe library timestamp tolerance applies). Missing/invalid signature returns `400`; missing secret returns `500`; no business writes occur before verification. Query strings, UI state and unsigned metadata are never proof of payment.
2. **Correct Stripe environment mode:** compare `event.livemode` with the server's configured expected mode (test vs live) and with the retrieved Session/PaymentIntent `livemode` where present. The expected mode must be explicit configuration (proposed name `STRIPE_EXPECTED_MODE`, values `test`/`live`; this variable is not present now and no env change was made). A live event against test configuration (or the reverse) never confirms an order.
3. **Correct Stripe Checkout Session / PaymentIntent association with the intended order:**
   - Read `metadata.orderId` (internal `Order.id`), `metadata.orderNumber` and `metadata.attemptId` from the verified Session, plus `client_reference_id` when present.
   - Load the `PaymentAttempt`, its linked `Order`, and the reservation rows. Require the attempt to exist, belong to that order and user, and the order to exist.
   - Require `session.id === attempt.stripeSessionId` when the attempt already stores a Session ID. If the attempt is `CREATING` with no stored Session ID, attach this verified `session.id` once inside the locked transaction; unique constraint prevents two attempts/orders linking the same Session. If a different Session/PaymentIntent is already stored, treat it as a mismatch.
   - Require `metadata.orderNumber === order.orderNumber` and `client_reference_id === order.orderNumber` when `client_reference_id` is present.
   - Require the event's `payment_intent` and the retrieved PaymentIntent to match; require the PaymentIntent is not linked to another attempt/order. Never reassign an existing linked Session/PaymentIntent.
4. **Authoritative Stripe state:** retrieve the Checkout Session (and its PaymentIntent, expanded or retrieved separately) from Stripe using the server secret key. Require session/payment IDs to match the event and attempt. Require `payment_status === 'paid'` (for `checkout.session.completed` and `async_payment_succeeded`) and `session.status === 'complete'`; require PaymentIntent status `succeeded`. For `async_payment_succeeded`, the payment must actually be paid; an unpaid `completed` event is not confirmation.
5. **Exact expected amount in minor units:** convert the local order/attempt expected total to integer minor units using exact decimal arithmetic (no floating-point rounding drift). Require `session.amount_total` and the captured PaymentIntent amount to equal `attempt.amountMinor`, and require `attempt.amountMinor` to equal the local order expected total in minor units. A mismatch in either direction is a verification failure.
6. **Exact expected currency:** require lowercase `session.currency`, PaymentIntent currency, `attempt.currency` and `order.currency` to be equal. Case-normalize only for comparison; store one canonical lowercase form.
7. **Safe local state:** require the order to be `paymentStatus = PENDING`, fulfillment not `FAILED/CANCELLED/REFUNDED`, and reservations to be in the expected `RESERVED` state. If the order is already PAID/consumed with matching IDs, treat a duplicate verified event as an idempotent no-op. If the order was closed (`FAILED/CANCELLED`) or its reservation was `RELEASED`, this is a **paid-after-release exception**, not a normal confirmation.
8. **Apply atomically:** inside a per-order lock transaction, re-check all local conditions and apply together: `PaymentAttempt → PAID` with PaymentIntent ID; `Order.paymentStatus PENDING → PAID`, fulfillment `PENDING → CONFIRMED`, `paidAt`; `InventoryReservation RESERVED → CONSUMED` (no stock change); insert the `OutboxMessage` confirmation row with unique key `order-confirmed:<orderId>`; append an `OrderTransition` audit row with source (`STRIPE_WEBHOOK` or `RECONCILIATION`). Commit, then mark the `WebhookEvent` processed.

**Failure behavior — never confirm automatically:**

| Verification failure | Persistent state | Stock effect | HTTP / follow-up |
| -------------------- | ---------------- | ------------ | ---------------- |
| Missing/invalid signature | No business writes; security log only (no payload/PII) | None | `400`; Stripe does not retry |
| Missing webhook secret | No business writes | None | `500`; operational alert |
| Environment `livemode` mismatch | Persist diagnostic `WebhookEvent` (`NEEDS_REVIEW`) if signed; mark known attempt/order `needsReview` with reason `LIVEMODE_MISMATCH`; keep previous payment/fulfillment state | None | `200` to stop retries; alert operator; investigate keys/webhook endpoint configuration |
| Missing/unknown order or attempt association | Persist event with `NEEDS_REVIEW`, reason `UNKNOWN_ORDER` / `ATTEMPT_MISMATCH`; no order exists to flag if unknown | None | `200`; alert operator with event/session/payment intent IDs |
| Session/PaymentIntent belongs to different order/attempt or already linked elsewhere | Mark known order/attempt `needsReview`, reason `SESSION_ORDER_MISMATCH` / `PAYMENT_INTENT_MISMATCH`; persist IDs | None | `200`; alert; no reassignment |
| Amount mismatch | Mark order/attempt `needsReview`, store reason `AMOUNT_MISMATCH` plus expected vs actual minor units in diagnostics; persist attempt `lastError`/review reason and event payload | None | `200`; alert; never confirm |
| Currency mismatch | Same with `CURRENCY_MISMATCH`, expected vs actual currency | None | `200`; alert; never confirm |
| Payment not paid yet (unpaid `completed` or async pending) | No confirmation; retain event/attempt state for normal async completion/expiry handling; no review flag unless inconsistent IDs/amounts | None | Normal no-op/`200`; later paid event or worker handles |
| Paid-after-release (`FAILED/CANCELLED` order or `RELEASED` reservation) | Record verified payment evidence; set `needsReview` reason `PAID_AFTER_RELEASE`; do not set normal CONFIRMED; do not alter reservation/stock | **No stock change** (do not reserve, consume or release again) | `200`; alert operator to refund or re-reserve under approved policy |
| Already PAID/consumed with matching evidence | Idempotent no-op; no duplicate outbox row (unique key) or transition | None | `200` |
| Stripe retrieval/network/DB transient failure | Keep event `FAILED` with backoff; attempt/order unchanged; no confirmation | None | `500` so Stripe retries; worker retries from inbox |

**Diagnostic information persisted for mismatches:** `WebhookEvent.eventId`, type, safe payload/retention, reason code, expected/actual amount in minor units, expected/actual currency, expected/actual livemode, `orderId`, `orderNumber`, `attemptId`, Stripe Session ID, PaymentIntent ID, timestamp and sanitized error detail. Order/attempt receive `needsReview=true` and a reason code where they exist. When the order exists, append an `OrderTransition` row with action `PAYMENT_VERIFICATION_REVIEW`, unchanged previous/new payment and fulfillment states, reason code and safe metadata so the review decision is auditable. Never log card data or secrets; restrict payload access and retention.

#### D.3 Transactional email outbox (mandatory in Milestone 3)

**Outbox row in the payment transaction:** when a verified paid transition wins, the **same database transaction** updates `Order`/`PaymentAttempt`/`InventoryReservation` and inserts one `OutboxMessage` row for the confirmation email. The unique `dedupeKey` (e.g., `order-confirmed:<orderId>`) and unique `(orderId, type)` constraints make duplicate inserts impossible, including concurrent webhook retries or reconciliation. If the transaction rolls back, neither payment confirmation nor the outbox row exists. If the transaction commits, both exist together.

**Delivery outside the payment transaction:** a separate email worker claims `PENDING`/`FAILED` rows using a lease (`PROCESSING` with `leaseExpiresAt`) so multiple instances do not send concurrently. It resolves recipient/content from the order/user, sends through Resend outside any DB transaction, then marks `SENT` with `sentAt`. Resend failures do **not** roll back or alter the already-committed payment state. Failures increment `attempts`, set `nextAttemptAt` with bounded exponential backoff and jitter, and after max attempts mark `DEAD_LETTER` and alert. If `RESEND_API_KEY` is missing, the row stays queued/blocked with an operational alert; payment remains confirmed.

**At-most-once logical sending:** one outbox row per order/type via unique `dedupeKey`; the worker lease allows one active sender; the stable `dedupeKey` is also passed as the email provider's idempotency key (`Idempotency-Key` header) where supported, acting as an additional short-term provider guard (not the application guarantee). The worker records `sentAt` before releasing the lease. If a process crashes after the provider accepts the send but before `SENT` is committed, a retry can occur; the provider key reduces duplicates within its retention window, and the DB unique key prevents multiple outbox records. This is logical at-most-once at the application level; it does not require the payment transaction to wait for email.

**Why this prevents losing confirmation emails:** the current code commits `PAID` and then sends inline; a crash or swallowed Resend failure after the commit loses the email forever because retries see an already-PAID order. With the outbox, the decision to send is committed atomically with `PAID`; email-provider failure can only delay or dead-letter the delivery record, never undo or corrupt confirmation. A worker can retry it after restart using the same dedupe key, and an operator can replay dead-lettered rows.

**Outbox schema fields (proposed):** `id`, `orderId` (FK, required), `type` (e.g. `ORDER_CONFIRMED`), `dedupeKey` (unique), `recipientEmail` or recipient resolved from order/user with PII protection, minimal template data JSON, `status` (`PENDING | PROCESSING | SENT | FAILED | DEAD_LETTER`), `attempts`, `nextAttemptAt`, `leaseExpiresAt`, `lastError`, `sentAt`, `createdAt`, `updatedAt`. Index `(status, nextAttemptAt)`; unique `dedupeKey`. No card data.

---

### E. Partial and full refunds

#### Current behavior

- `charge.refunded` full classification (`refunded === true` or `amount_refunded >= amount`) → order `paymentStatus REFUNDED`, `status REFUNDED` if order matched by `paymentId` and currently `PAID`. No refund record, refund ID, amount, currency, reason or failure state stored.
- Partial/unknown → warning and ignored. Books are aware only if someone reads Stripe.
- Stock never restored automatically on refund.
- `Order.paymentId` may be missing if event used expanded object; refund lookup then misses.
- Admin can set status `REFUNDED` manually without Stripe refund or payment change (dangerous).

#### Proposed data model

`Refund` records each Stripe refund:

- `id` internal CUID/UUID primary key;
- `orderId` FK to `Order` (required, indexed);
- `paymentAttemptId` FK optional (if known) and/or `paymentIntentId` required string indexed;
- `stripeRefundId` unique string (required once Stripe ID is known; events without IDs should be handled via `refund.created`/`charge.refunded` with `charge.refunds.data[].id` or use a deterministic idempotency field; never create duplicate rows per event);
- `stripeChargeId` optional;
- `amountMinor` integer in smallest currency unit (e.g., cents), required > 0;
- `currency` char(3) required;
- `status` enum `PENDING | SUCCEEDED | FAILED | CANCELED` (match Stripe semantics; default `PENDING` when created via API, `SUCCEEDED` from `charge.refunded`);
- `reason` optional string (Stripe reason/requested_by/operator note sanitized);
- `failureReason` optional string;
- `createdAt`, `updatedAt`, `refundedAt` optional;
- indexes on `(orderId)`, `(paymentIntentId)`, `(status)`, unique `(stripeRefundId)`.

`Order` additions:
- `amountRefundedMinor Int @default(0)` (or Decimal if project standardizes on Decimal; choose one and document currency conversion);
- `refundedAt DateTime?`;
- `PaymentStatus` add `PARTIALLY_REFUNDED` (recommended; alternative: derive from `amountRefundedMinor` and keep `PAID`, but explicit state helps UI/admin/query clarity).
- `Order.status` should stop being used for payment outcomes; keep as fulfillment timeline with mapping (see section F).

#### Refund transitions and idempotency

- Sources: `refund.created`, `refund.updated`, `refund.failed` and/or `charge.refunded` with `charge.refunds.data`/`amount_refunded`. Use refund ID as idempotency key (unique DB constraint; event inbox unique too). Recompute `Order.amountRefundedMinor = SUM(Refund.amountMinor WHERE status SUCCEEDED)` inside the same transaction as order/refund update; never increment blindly from event payload without dedupe.
- Full vs partial:
  - `0 < refundedMinor < orderTotalMinor` → `PaymentStatus = PARTIALLY_REFUNDED`; fulfillment status unchanged; `Order.status` remains current fulfillment status; `Order.refundedAt` null until full.
  - `refundedMinor >= orderTotalMinor` → `PaymentStatus = REFUNDED`; `refundedAt = now`; fulfillment handling per policy (below). Guard against over-refund; log discrepancy and alert if sum exceeds total.
  - Failed/canceled refunds do not count toward refunded amount; update `Refund.status`; if a refund succeeded then later reversed (if supported) handle via explicit event, not silent subtraction.
- Creating refunds from admin/API: call Stripe Refund API with an idempotency key (e.g., `refund:<orderId>:<reason/line>:<requestId>`); record `Refund` PENDING in DB before/with request tracking; update via webhook/reconciliation. Never mark order/refund succeeded from HTTP response alone if relying on event; reconcile by retrieving refund.

#### Effects of partial refunds

| Area | Proposed effect (technical) | Notes / policy |
| ---- | --------------------------- | -------------- |
| Payment status | `PAID → PARTIALLY_REFUNDED` on first successful partial refund; remains until fully refunded | Full refund eventually `REFUNDED`; `PARTIALLY_REFUNDED` not a fulfillment failure |
| Fulfillment status | Unchanged (order can still be CONFIRMED/PROCESSING/SHIPPED/DELIVERED) | Refund does not auto-cancel shipment; business decision for returns |
| Customer history | Show refunded amount/status separately from payment status and order status | Order detail should show refund ledger/summary; never show "Refunded" only if partial |
| Inventory | Default: unchanged. Optional return workflow: restock only explicit returned/restocked items after receipt | Never infer restock quantity from partial refund amount alone |
| Accounting/audit | One `Refund` row per Stripe refund, event history in `WebhookEvent`, order `amountRefundedMinor` | Sum refunds = Stripe charge `amount_refunded`; reconcile mismatch alerts |

#### Full refund policies — alternatives and consequences

| Policy | Behavior | Consequences |
| ------ | -------- | ------------ |
| **A. No automatic restock (current default; recommended until returns process exists)** | Full refund sets payment REFUNDED; stock remains decremented | Simple, prevents putting possibly shipped/used goods back into sellable stock; inventory may understate physical returns until manual adjustment; needs admin stock adjustment/return flow. |
| **B. Auto-restock on full refund if not shipped/delivered** | `CONSUMED → RESTOCKED` once when order status in CONFIRMED/PROCESSING (not SHIPPED/DELIVERED), via reservation transition | Recovers sellable stock for canceled-before-ship orders; risk of restocking after goods were packed/shipped if status stale; requires strict status guard and audit. |
| **C. Restock only on explicit return received** | Separate return/order item return state; refund independent; restock when warehouse marks received | Most accurate physically; more UX/admin work; not part of current schema; recommended long-term if returns are supported. |
| **D. Automatic restock on every full refund** | Restock regardless of shipment state | Risky: refunded shipped/delivered items return to sellable stock, causing oversell; not recommended. |

Recommendation: choose **A** now (no automatic restock) and add explicit stock adjustment/return workflow later; if the store only refunds pre-shipment cancellations, **B** with strict status guard is acceptable. Do not choose D. Approval needed from owner.

---

### F. Proposed order/payment state model

Separate four concepts instead of overloading two fields:

1. **Payment status** (money state):
   - `PENDING` (no successful payment yet)
   - `PAID` (full payment captured)
   - `PARTIALLY_REFUNDED` (at least one successful partial refund, remaining paid amount > 0)
   - `REFUNDED` (full amount refunded)
   - `FAILED` (terminal unpaid failure/abandonment; no captured payment)
2. **Fulfillment status** (operational order lifecycle; keep `Order.status` for compatibility or introduce `fulfillmentStatus` in later phase):
   - `PENDING` (awaiting payment/confirmation)
   - `CONFIRMED` (paid and accepted)
   - `PROCESSING`, `SHIPPED`, `DELIVERED`
   - `CANCELLED` (not fulfilled; may be unpaid abandoned or refunded/cancelled with exception)
   - `ON_HOLD` / `NEEDS_REVIEW` (proposed for exception path; or use `needsReview` boolean if avoiding enum change initially)
   - `REFUNDED`/`FAILED` should not be fulfillment states long-term; map legacy values during transition.
3. **Inventory reservation status:** `RESERVED`, `CONSUMED`, `RELEASED`, `RESTOCKED` (per order item).
4. **Refund status:** per refund `PENDING`, `SUCCEEDED`, `FAILED`, `CANCELED`; aggregate derived from `Refund` + `Order.amountRefundedMinor`.

#### Allowed transitions (payment)

| From | To | Trigger | Guard |
| ---- | -- | ------- | ----- |
| PENDING | PAID | Verified paid webhook or verified Stripe reconciliation | All checks in §6 D.2 pass: signed webhook, matching livemode/test mode, Session/PaymentIntent belongs to intended Order and PaymentAttempt, exact amount in minor units, exact currency, paid/succeeded status, safe local state; otherwise `needsReview`, no confirmation |
| PENDING | FAILED | Expired/async failed webhook, definitive creation failure, reconciliation confirms no payment | No captured payment evidence; guarded reservation release |
| PAID | PARTIALLY_REFUNDED | Successful partial refund recorded | Sum refunds > 0 and < order total; refund id unique |
| PAID | REFUNDED | Successful full refund recorded | Sum refunds >= order total; not already refunded |
| PARTIALLY_REFUNDED | PARTIALLY_REFUNDED | Additional partial refund | Sum still < total; idempotent per refund id |
| PARTIALLY_REFUNDED | REFUNDED | Final refund | Sum >= total |
| PENDING | PENDING | Retry / delayed event | No state change; idempotent |
| FAILED/REFUNDED/PAID | BACK | — | Forbidden automatically. Exception: verified paid after local FAILED requires explicit review path (record money, flag `needsReview`, alert; no silent overwrite). |

#### Allowed transitions (fulfillment)

| From | To | Trigger | Guard |
| ---- | -- | ------- | ----- |
| PENDING | CONFIRMED | Payment PAID via strict verification and order accepted | Only via verified paid transition service; admin cannot confirm or mark an unpaid order CONFIRMED/PAID |
| PENDING | CANCELLED | Owner unpaid cancel or admin unpaid cancel via dedicated service | Payment PENDING; guarded stock release; reservation RELEASED; audited privilege transition |
| PENDING | FAILED / closed | Expiry/failure/reconciliation release | Payment PENDING; reservation RELEASED; audited |
| CONFIRMED | PROCESSING → SHIPPED → DELIVERED | Admin fulfillment action via `adminUpdateFulfillmentStatus` | Requires captured payment (`PAID` or policy-approved `PARTIALLY_REFUNDED`); sequential transitions only; reason + audit; never changes payment/refund fields |
| CONFIRMED/PROCESSING | CANCELLED | Dedicated admin cancel/refund workflow before shipment (M5) | If paid, refund must be initiated through validated refund service; never a direct status write; fulfillment cancellation follows confirmed Stripe refund/approved policy + audit |
| SHIPPED/DELIVERED | — | No automatic cancellation by expiry; returns/refunds handled separately | Shipment completed; refunds recorded in payment/refund state without erasing delivery state |
| Any eligible state | ON_HOLD/NEEDS_REVIEW | Exception (paid after release, verification mismatch) | Flag + alert; operator resolves with verified Stripe state; no automatic stock changes |

#### Admin and privileged transition protection (Milestone 4)

Admin authorization alone is not sufficient protection. `adminUpdateOrderStatus` currently writes arbitrary `status`; M4 replaces it with validated services and audit records:

- **No generic status setter:** remove direct `prisma.order.update({ status })` from admin service. The admin UI must not offer `REFUNDED`/`FAILED`/`PAID` as generic dropdown targets. `OrderStatusControl` becomes fulfillment-only controls plus dedicated action buttons.
- **Separate fulfillment from financial/payment actions:**
  - `adminUpdateFulfillmentStatus(orderNumber, targetStatus, reason)` accepts only allowed fulfillment transitions (for example `CONFIRMED → PROCESSING → SHIPPED → DELIVERED`). It requires a captured payment before fulfillment and refuses to mark an unpaid order `PAID` or `CONFIRMED`, refuses `REFUNDED`/`FAILED` targets, and never writes `paymentStatus`, `paymentId`, `amountRefundedMinor` or refund rows.
  - Financial/payment transitions go through dedicated validated services only: verified paid transition (webhook/reconciliation with §6 D.2), `initiateRefund`/refund workflow (M5, Stripe API with idempotency + webhook confirmation), guarded unpaid cancellation/release, and webhook/reconciliation replay. No admin route may directly set `paymentStatus = PAID/REFUNDED` or bypass refund workflows.
  - Paid cancellation before shipment is not a fulfillment-only change: it must go through the refund service; the fulfillment cancel step runs only after the refund workflow reaches its approved state. Unpaid cancellation goes through the release/cancel service with reservation restoration.
- **Every privileged transition is audited in the same transaction** via `OrderTransition`: actor user ID and role, action/source (`ADMIN`, `WEBHOOK`, `RECONCILIATION`, `SYSTEM`, owner), reason (required for admin/operator actions), previous payment state, new payment state, previous fulfillment state, new fulfillment state, timestamp, and safe metadata (Stripe/refund IDs, request/correlation ID). Audit rows are append-only; denied admin attempts are logged in the security log with actor, action, target, reason and timestamp.
- **Tests must prove denial:** admin attempting `CONFIRMED`/`DELIVERED` on a `PENDING` unpaid order fails; admin attempting `REFUNDED` fails unless through refund service; unshipped paid cancellation without refund fails; every successful/denied privileged action produces the required audit fields.
- **Legacy path closure:** M4 also closes the exported legacy `createOrder` path (disable/remove or route through the validated service) per §3.5, so no alternate service can create production orders outside these invariants.

#### Recovery paths

- Local PENDING, Stripe paid → strict verification runs (§6 D.2). If order/reservations remain safely PENDING/RESERVED, apply paid transition; if local FAILED/stock released, mark verified payment evidence + `needsReview`, alert; operator chooses refund or re-reserve/ship (business decision).
- Local PAID, Stripe unpaid/refunded → reconciliation flags mismatch; never downgrade PAID automatically; alert operator (could be test mode/key mismatch or manual DB edit).
- Local refund missing, Stripe charge refunded → reconciliation applies refund events/charge state; record `Refund` rows/amount.
- Local PARTIALLY_REFUNDED with refund sum mismatch → recompute from `Refund` rows; alert if conflict.

---

## 7. Database architecture proposal

Only the minimum reliable entities are proposed. No migration was executed.

### 7.1 Entity decisions

| Entity | Needed? | Reason |
| ------ | ------- | ------ |
| Stripe Checkout Session mapping | Yes, folded into `PaymentAttempt` | Needed for idempotency, session URL reuse, reconciliation, orphan detection and webhook correlation. |
| Payment attempt | Yes (`PaymentAttempt`) | Tracks creation lifecycle `CREATING → OPEN → PAID/EXPIRED/FAILED/CANCELLED`, store-exact retry params, unique request key, session/payment intent IDs. |
| Webhook event / inbox | Yes (`WebhookEvent`) | Durable dedupe across instances/restarts, retry/DLQ, `NEEDS_REVIEW` mismatch diagnostics, audit, replay safety, out-of-order diagnosis. |
| Refund | Yes (`Refund`) | Required for partial/full distinction, refund IDs/amount/currency/status/history. |
| Inventory reservation / movement | `InventoryReservation` yes; append-only `InventoryMovement` optional later | Reservation is the minimum idempotent stock control; movement ledger adds accounting audit later, not required for first correctness phase. |
| Reconciliation execution log | Yes, lightweight (`ReconciliationRun`) | Heartbeat, observability, batch counts and failure diagnosis. |
| Email outbox | **Yes, required in Milestone 3 (`OutboxMessage`)** | Inserted in the same transaction as the verified `PAID` transition. Fixes lost confirmation emails; worker delivery with retries/dead-letter outside the payment transaction; unique dedupe key. |
| Privileged transition audit | **Yes, required in Milestone 4 (`OrderTransition`)** | Append-only actor, previous state, new state, reason and timestamp for every privileged transition; supports admin protection and incident review. |

### 7.2 Proposed Prisma schema excerpt

This is a design excerpt, not applied to the repository. Existing fields such as `Order.paymentId` remain during transition and can be deprecated after backfill.

```prisma
enum PaymentAttemptStatus {
  CREATING
  OPEN
  PAID
  EXPIRED
  FAILED
  CANCELLED
}

enum ReservationStatus {
  RESERVED
  CONSUMED
  RELEASED
  RESTOCKED
}

enum RefundStatus {
  PENDING
  SUCCEEDED
  FAILED
  CANCELED
}

enum WebhookEventStatus {
  RECEIVED
  PROCESSING
  PROCESSED
  FAILED
  DEAD_LETTER
  NEEDS_REVIEW
  IGNORED
}

enum OutboxMessageStatus {
  PENDING
  PROCESSING
  SENT
  FAILED
  DEAD_LETTER
}

enum ReconciliationRunStatus {
  RUNNING
  SUCCEEDED
  FAILED
  PARTIAL
}

// Extend existing PaymentStatus with PARTIALLY_REFUNDED in a dedicated migration.

model PaymentAttempt {
  id                     String               @id @default(cuid())
  orderId                String
  order                  Order                @relation(fields: [orderId], references: [id], onDelete: Cascade)
  userId                 String
  idempotencyKey         String               // authoritative app-level long-term duplicate prevention
  amountMinor            Int
  currency               String               @db.VarChar(3)
  status                 PaymentAttemptStatus @default(CREATING)
  stripeSessionId        String?              @unique
  stripeSessionUrl       String?              @db.Text
  stripePaymentIntentId  String?              @unique
  expiresAt              DateTime?
  failureCode            String?
  lastError              String?              // sanitized diagnostic / verification failure code
  needsReview            Boolean              @default(false)
  needsReviewReason      String?
  lastSyncedAt           DateTime?
  createdAt              DateTime             @default(now())
  updatedAt              DateTime             @updatedAt

  @@unique([userId, idempotencyKey])
  @@index([orderId])
  @@index([status, createdAt])
  @@index([status, expiresAt])
  @@map("payment_attempts")
}

model WebhookEvent {
  id              String             @id @default(cuid())
  provider        String             @default("stripe")
  eventId         String
  type            String
  eventCreatedAt  DateTime
  payload         Json
  status          WebhookEventStatus  @default(RECEIVED)
  attempts        Int                @default(0)
  nextAttemptAt   DateTime?
  leaseExpiresAt  DateTime?
  lastError       String?            // sanitized error or verification mismatch reason code
  processedAt     DateTime?
  receivedAt      DateTime           @default(now())
  updatedAt       DateTime           @updatedAt

  @@unique([provider, eventId])
  @@index([status, nextAttemptAt])
  @@index([type, eventCreatedAt])
  @@map("webhook_events")
}

model OutboxMessage {
  id             String              @id @default(cuid())
  orderId        String
  order          Order               @relation(fields: [orderId], references: [id], onDelete: Cascade)
  type           String              @default("ORDER_CONFIRMED")
  dedupeKey      String              @unique // e.g. order-confirmed:<orderId>; also provider idempotency key
  recipientEmail String?             // PII: restrict access; or resolve from Order/User at send time
  payload        Json?
  status         OutboxMessageStatus  @default(PENDING)
  attempts       Int                 @default(0)
  nextAttemptAt  DateTime?
  leaseExpiresAt DateTime?
  lastError      String?
  sentAt         DateTime?
  createdAt      DateTime            @default(now())
  updatedAt      DateTime            @updatedAt

  @@unique([orderId, type])
  @@index([status, nextAttemptAt])
  @@map("outbox_messages")
}

model OrderTransition {
  id                       String         @id @default(cuid())
  orderId                  String
  order                    Order          @relation(fields: [orderId], references: [id], onDelete: Cascade)
  actorType                String         // ADMIN, CUSTOMER, SYSTEM, STRIPE_WEBHOOK, RECONCILIATION
  actorUserId              String?
  actorRole                String?
  source                   String
  action                   String
  reason                   String         // required operator/admin reason; system event code for automated transitions
  previousPaymentStatus    PaymentStatus?
  newPaymentStatus         PaymentStatus?
  previousFulfillmentStatus OrderStatus?
  newFulfillmentStatus     OrderStatus?
  metadata                 Json?
  createdAt                DateTime       @default(now())

  @@index([orderId, createdAt])
  @@index([actorUserId])
  @@map("order_transitions")
}

model InventoryReservation {
  id           String            @id @default(cuid())
  orderId      String
  order        Order             @relation(fields: [orderId], references: [id], onDelete: Cascade)
  orderItemId  String            @unique
  orderItem    OrderItem         @relation(fields: [orderItemId], references: [id], onDelete: Cascade)
  productId    String
  variantId    String?
  quantity     Int
  status       ReservationStatus @default(RESERVED)
  releasedAt   DateTime?
  restockedAt  DateTime?
  createdAt    DateTime          @default(now())
  updatedAt    DateTime          @updatedAt

  @@index([orderId])
  @@index([status])
  @@map("inventory_reservations")
}

model Refund {
  id                 String       @id @default(cuid())
  orderId            String
  order              Order        @relation(fields: [orderId], references: [id], onDelete: Cascade)
  paymentAttemptId   String?
  paymentIntentId    String
  stripeRefundId     String?      @unique
  stripeChargeId     String?
  amountMinor        Int
  currency           String       @db.VarChar(3)
  status             RefundStatus @default(PENDING)
  reason             String?
  failureReason      String?
  createdAt          DateTime     @default(now())
  updatedAt          DateTime     @updatedAt
  refundedAt         DateTime?

  @@index([orderId])
  @@index([paymentIntentId])
  @@index([status])
  @@map("refunds")
}

model ReconciliationRun {
  id          String                   @id @default(cuid())
  jobName     String
  startedAt   DateTime                 @default(now())
  finishedAt  DateTime?
  status      ReconciliationRunStatus  @default(RUNNING)
  counts      Json?
  error       String?

  @@index([jobName, startedAt])
  @@map("reconciliation_runs")
}

// Additions to Order (conceptual):
// amountRefundedMinor Int @default(0)
// paidAt DateTime?
// refundedAt DateTime?
// needsReview Boolean @default(false)
// needsReviewReason String?
// paymentAttempts PaymentAttempt[]
// refunds Refund[]
// inventoryReservations InventoryReservation[]
// outboxMessages OutboxMessage[]
// transitions OrderTransition[]
// paymentId: consider @unique after duplicate pre-check and backfill
// index: [paymentStatus, status, createdAt] for reconciliation scans

// Additions to OrderItem:
// reservation InventoryReservation?
```

**Index/constraint notes:**
- `PaymentAttempt` unique `(userId, idempotencyKey)` is the **authoritative long-term duplicate-prevention constraint**; unique `stripeSessionId` and `stripePaymentIntentId` prevent linking one Stripe object to multiple attempts/orders. Stripe idempotency keys are only a provider-side short-term safeguard (≥24h retention, then may be pruned) and are not represented as the long-term guarantee.
- `WebhookEvent` unique `(provider, eventId)` is the cross-instance idempotency boundary; `(status, nextAttemptAt)` supports worker polling; `NEEDS_REVIEW` plus `lastError` and retained payload hold verification-mismatch diagnostics.
- `OutboxMessage.dedupeKey` and `(orderId, type)` unique constraints allow at most one outbox row per order/email type; `(status, nextAttemptAt)` supports worker retry polling with leases.
- `OrderTransition` is append-only and indexed by `(orderId, createdAt)` and `actorUserId`; it stores actor, previous and new payment/fulfillment states, reason and timestamp.
- `InventoryReservation.orderItemId` unique guarantees one reservation per line; `(orderId, status)` supports restore/audit queries.
- `Refund.stripeRefundId` unique guarantees one refund row per Stripe refund; `(orderId)`/`(paymentIntentId)` support totals and lookups.
- Add Postgres `CHECK (stock >= 0)` on `products.stock` and `product_variants.stock` after verifying existing data.
- Store refund/payment amounts as integer minor units for Stripe parity; keep display conversion explicit (currency exponent handling; current store currency default USD but model supports currency field).

### 7.3 Migration plan (do not execute now)

1. **Preflight (read-only):** count orders by `paymentStatus`/`status`, count orders with non-null `paymentId`, check duplicate `paymentId`, check negative stock, verify `libpq`/Neon backup (create a Neon branch snapshot or PITR bookmark as rollback source). Reported baseline: 0 orders, 0 items, stock non-negative; still verify in target environment.
2. **Backup/rollback marker:** create a Neon branch or verified PITR restore point before any migration.
3. **Migration 1 — additive schema:** add enums/tables (`PaymentAttempt`, `WebhookEvent`, `OutboxMessage`, `OrderTransition`, `InventoryReservation`, `Refund`, `ReconciliationRun`), add PaymentAttempt review fields (`needsReview`, `needsReviewReason`), add nullable/default Order fields (`amountRefundedMinor`, `paidAt`, `refundedAt`, `needsReview`, `needsReviewReason`), add `PARTIALLY_REFUNDED` to `PaymentStatus`, and add `NEEDS_REVIEW` to `WebhookEventStatus`. New tables empty, defaults safe; existing code unaffected if it ignores new fields. No destructive changes, no enum value removal, no column renames. Outbox and transition tables are created here as foundations; they become mandatory behavior in M3 and M4 respectively.
4. **Migration 2 — constraints:** add unique/index/CHECK constraints after data checks. `paymentId` unique only after duplicate check/backfill; `stock >= 0` only after confirming no negatives. On a live database, creating indexes lock writes; current data volume is tiny, but schedule in a maintenance window or use `CREATE INDEX CONCURRENTLY` outside Prisma transaction if deployment requires.
5. **Backfill script (separate, idempotent, dry-run first):** create reservation rows for existing orders with state mapping; fail loudly on ambiguous orders; do not modify stock during backfill. Backfill `paymentAttempts` only for new orders; legacy orders fall back to legacy webhook path by `orderNumber` until closed.
6. **Application rollout (expand):** deploy new code that writes attempts/reservations/inbox and reads them; keep reading legacy fields for old rows. Webhook accepts both new metadata (`orderId` + `attemptId`) and legacy metadata (`orderNumber`) during transition; dual-write `Order.paymentId` for compatibility until all consumers use `PaymentAttempt.stripePaymentIntentId`/Refund.
7. **Contract phase (later, separate migrations):** after all old orders closed and verification, add NOT NULL constraints where appropriate, add new fulfillment status/remove legacy enum values only with a dedicated migration. Do not remove legacy columns/values in the same deployment as code switch.

**Migration risks:** enum alteration locks; unique constraint failure if duplicate `paymentId`; backfill misclassification of existing orders; concurrent write during backfill. Mitigations above; test on a Neon branch copied from production data first.

---

## 8. Security and operational design

### 8.1 Security controls

- **Webhook authentication:** keep raw-body `stripe.webhooks.constructEvent` with `STRIPE_WEBHOOK_SECRET`; reject missing/invalid signatures with 400; reject missing secret with 500; verify livemode mode; optionally restrict source IPs at edge but never rely on IP instead of signature; no state change before signature verification.
- **Replay protection:** Stripe signature timestamp tolerance plus unique `(provider,eventId)` and state guards; replay of processed event returns 200 without side effects; replayed older event that fails state guard is marked `IGNORED`/logged. Never trust metadata without signature.
- **Authorization boundaries and admin protection:** checkout endpoint requires NextAuth session; success page requires signed-in owner and database state; admin actions require `orders:write` permission **and** go through validated services with `OrderTransition` audit (actor, previous state, new state, reason, timestamp). Permission alone never permits direct `paymentStatus` writes, unpaid confirmation, refund bypass or stock changes. Internal reconciliation/outbox endpoints require a high-entropy secret header compared in constant time (plus optional IP allowlist) and should not be linked from the app; Neon Function Trigger uses signed trigger delivery verification. `adminUpdateOrderStatus` is replaced in M4 and the admin dropdown becomes fulfillment-only.
- **Strict verification configuration:** explicit Stripe mode configuration (proposed `STRIPE_EXPECTED_MODE=test|live`) must match signed event and retrieved Session/PaymentIntent `livemode`; mismatch flags review and never confirms. No such variable exists currently and no env file was changed.
- **Idempotency key safety:** client key is scoped by userId and format-validated; never expose another user's attempt/URL/order; server-derived Stripe idempotency key is immutable, attempt-scoped and used only as short-term provider protection (Stripe retains idempotency results for at least 24h and may prune keys afterward). `PaymentAttempt` unique constraints remain the long-term guarantee.
- **Email outbox safety:** `OutboxMessage` is written in the same transaction as verified `PAID`; worker claims rows with leases, sends outside the transaction, passes stable `dedupeKey` as provider idempotency key where supported, retries with bounded exponential backoff and dead-letters with alert. Provider failures or missing `RESEND_API_KEY` never alter payment confirmation. Recipient address is PII: restrict access and do not log it.
- **Sensitive data / logging:** never log `STRIPE_SECRET_KEY`, webhook secret, Authorization/cookies, full Stripe payloads with customer email/address, or full webhook bodies. Log structured IDs and sanitized error codes; scrub Stripe error requests; redact PII in worker errors. Webhook payload storage contains customer metadata: restrict DB access, minimize stored fields or encrypt/private retention; document retention (e.g., 30 days for raw payload, longer for sanitized event metadata) per privacy policy.
- **Rate limits and abuse:** add per-user/IP rate limit to checkout creation (e.g., 10 attempts per 10 minutes per user, max pending attempts per user) using existing auth rate limiter (and Redis when `REDIS_URL` exists); limit webhook body size; bounded reconciliation batches; do not store unlimited pending orders per user.
- **Stripe API timeouts/retries:** configure explicit timeout (e.g., 10–15s) and `maxNetworkRetries` (e.g., 2) on Stripe client for read/create calls; use automatic retries with stable idempotency keys only inside Stripe's ≥24-hour idempotency retention window and with unchanged parameters. After retention, first reconcile existing session/payment state; never create a new session merely because the key may have expired. Never retry non-idempotent refund calls without an idempotency key; handle 429/5xx with bounded exponential backoff + jitter in worker; never retry invalid request/auth errors.
- **Concurrency control:** don't hold DB transactions across Stripe network calls; per-order advisory lock/row lock for state transitions; conditional `updateMany` as second guard; PostgreSQL-backed locks (not Redis/in-memory) so multiple instances and workers are safe.
- **Neon Functions, cold starts and connections:** Neon Functions are execution infrastructure, not a durable queue. The Neon project region is AWS US East 1 and official documentation indicates support in that region; project-level availability, plan eligibility and permissions are unverified and no trigger/function is deployed. A missed or duplicated trigger must be harmless: `ReconciliationRun` heartbeat alerts on no successful run in 2 intervals, DB leases/advisory locks prevent overlap, and application tables/retry schedules provide durability. Fallback is a secret-protected application endpoint invoked by an external scheduler. Use pooled `DATABASE_URL` for runtime; bounded reconcile batch and short transactions; Prisma transient retry only pre-execution errors; webhook DB failure returns 500 so Stripe retries; worker wraps cold-start failures with bounded retry/backoff and records failure; avoid long transactions that hold Neon connections idle-in-transaction; align worker and app in same region if possible.
- **Monitoring/alerts:** metrics/log-based alerts for:
  - PENDING orders older than 15 min / 24h count > threshold;
  - PaymentAttempt CREATING older than 5 min, especially attempts at/after 24h retention (manual review required);
  - PaymentAttempt/Order `needsReview=true` count > 0 and WebhookEvent `NEEDS_REVIEW` count > 0;
  - WebhookEvent FAILED/DEAD_LETTER count > 0;
  - OutboxMessage FAILED/DEAD_LETTER count > 0 or PENDING older than 5–10 minutes (missing Resend key/provider outage);
  - no successful ReconciliationRun in 2 schedule intervals (heartbeat), even if trigger is missing;
  - paid-in-Stripe/local-not-PAID mismatch and local-PAID/Stripe-not-paid mismatch;
  - total Refund sum mismatch vs Stripe `amount_refunded`;
  - stock restore conflicts / negative stock attempts;
  - denied privileged admin transitions or missing `OrderTransition` audit writes;
  - repeated 401/400/429/5xx from Stripe/webhook.
- **Manual recovery procedures:** read-only inspect order/attempt/events; verify in Stripe dashboard/API; never manually set `PAID` without matching captured payment and amount; use guarded admin action with audit log for replay/reconciliation/re-reserve/refund; always take backup Neon branch before manual bulk corrections; document incident ticket fields (order id, attempt id, Stripe session/payment intent, action, operator).
- **Failure scenario behavior table:**

| Failure scenario | Expected system behavior | Operator action |
| ---------------- | ------------------------ | --------------- |
| Stripe session create timeout | Attempt CREATING, order PENDING/reserved; worker runs reconciliation protocol; within ≥24h retention, same-key retry only after confirming no session/payment exists; after retention never creates a new Session merely because the key may have expired | Wait for recovery; review alerts if ≥24h or ambiguous |
| App crash between order commit and Stripe call | Same as above; worker completes creation through the protocol | Monitor recovery; no manual order creation |
| Webhook lost/delayed | Order stays PENDING; worker retrieves session from Stripe and runs strict verification | None if worker succeeds; alert if stuck beyond threshold |
| Duplicate webhook | Unique event row + state guard; one transition, one side effect, one outbox row via unique dedupe key | None |
| Webhook out-of-order paid/expired | State guard + Stripe re-check; strict verification; conflict flagged `needsReview`; no double stock change | Resolve paid-after-release/refund decision |
| Strict verification mismatch (association/amount/currency/livemode) | Never `PAID`/`CONFIRMED`; event `NEEDS_REVIEW`; attempt/order `needsReview` with diagnostics; no stock change; alert | Investigate Stripe IDs/expected values; refund or resolve manually without direct PAID edit |
| Email provider failure or missing Resend key | Payment stays `PAID/CONFIRMED`; `OutboxMessage` remains PENDING/FAILED and retries with backoff; dead-letter warns; never rolls back payment | Configure Resend or replay dead-letter row after fix |
| Admin attempts unpaid confirm or direct refund status | Service rejects; security log records actor/reason; no state or stock change | Use approved payment/refund workflow |
| Legacy `createOrder` invoked | Fails closed (or routes through validated service) in M4; no parallel order/stock creation | Use `/api/checkout` |
| Webhook processing DB error | Transaction rolls back, event marked failed or request 500; Stripe/worker retries safely | Inspect event attempts; replay after fix |
| Worker crash mid-batch | Lease expires, next run reclaims; per-order locks/state guards make retries safe | None; monitor heartbeat |
| DB unavailable | Checkout fails before/within tx (no partial state); webhook returns 500 (Stripe retry); worker records failed run | Alert; restore DB |
| Stripe outage/rate limit | Create/retrieve calls fail bounded; attempts stay CREATING/PENDING; retry with backoff; no blind stock release | Wait/retry; alert if prolonged |
| Partial refund event | Refund recorded, order PARTIALLY_REFUNDED, fulfillment unchanged, stock unchanged by default | Confirm business return handling |
| Admin cancels paid order | State machine rejects direct cancel; admin must use refund workflow; order stays until confirmed refund | Process refund via approved flow |

---

## 9. Architecture diagrams

The HTML companion renders these diagrams with Mermaid. Source blocks are included here for review and version control.

### 9.1 CURRENT checkout flow

```mermaid
sequenceDiagram
  title CURRENT checkout flow (071d190)
  participant C as Browser
  participant A as Next.js /api/checkout
  participant DB as PostgreSQL (Neon)
  participant S as Stripe API
  C->>A: POST /api/checkout (items, shippingAddress)
  A->>A: getServerSession
  A->>DB: Transaction: create Order PENDING + items + decrement stock
  DB-->>A: Order committed
  A->>S: checkout.sessions.create (no idempotency key, no session id stored)
  alt Stripe success
    S-->>A: session.url
    A-->>C: 200 { url }
    C->>C: clear local cart before redirect
    C->>S: redirect to hosted Checkout
  else Definitive Stripe error
    A->>DB: releaseUnpaidOrder (FAILED + restore stock once)
    A-->>C: 502 retry
  else Uncertain error/timeout
    A-->>C: 502 check orders (order stays PENDING, stock reserved)
  end
```

### 9.2 PROPOSED idempotent checkout and Stripe Session persistence

```mermaid
sequenceDiagram
  title PROPOSED idempotent checkout and Stripe Session persistence
  participant C as Browser with Idempotency-Key K
  participant A as Checkout Route
  participant DB as PostgreSQL
  participant S as Stripe API
  participant W as Reconciliation Worker
  C->>A: POST /api/checkout + Idempotency-Key K
  A->>DB: Lookup PaymentAttempt by userId and K
  alt Existing attempt
    DB-->>A: Attempt state
    A-->>C: Reuse URL or return state, never another user's attempt
  else New intent
    A->>DB: One transaction: Order + Items + PaymentAttempt CREATING + Reservations RESERVED + stock decrement
    DB-->>A: Committed order + attempt id
    A->>S: checkout.sessions.create with idempotencyKey=attempt.id and timeout
    alt Success / recovered same session
      S-->>A: session id + url + expires_at
      A->>DB: Attempt CREATING to OPEN, store session id/url/expiresAt
      A-->>C: 200 with url
      C->>C: clear cart only after URL received
    else Definitive Stripe error
      A->>DB: Attempt FAILED + guarded release: RESERVED to RELEASED, stock once
      A-->>C: 502 retry with new attempt key
    else Uncertain error / timeout / crash
      A-->>C: 502 retry same key, no new order or session
      W->>DB: Claim stale CREATING attempt
      W->>S: First reconcile existing session/payment
      Note over W,S: Stripe retains idempotency at least 24h, then may prune
      alt No session/payment and within 24h retention
        W->>S: Retry exact create with same key + stored params
        S-->>W: Original or single new session
        W->>DB: Persist session, OPEN
      else At/after retention or ambiguous
        W->>DB: needsReview + alert. Do not create a new Session merely because the key may have expired
      end
    end
  end
```

### 9.3 PROPOSED webhook inbox, strict verification and email outbox

```mermaid
flowchart TD
  A["Stripe POST /api/webhooks/stripe"] --> B{"Secret configured?"}
  B -- no --> X500["500"]
  B -- yes --> C{"Raw signature valid?"}
  C -- no --> X400["400 Invalid signature"]
  C -- yes --> D["INSERT WebhookEvent (provider, eventId) unique<br/>status RECEIVED; payload stored"]
  D --> E{"Event already exists?"}
  E -->|"already handled"| OK200["200 no-op"]
  E -->|"new or retryable"| F["Atomic claim with lease<br/>status PROCESSING; attempts + 1"]
  F --> G{"Claim won?"}
  G -- no --> OK200
  G -- yes --> H["Per-order lock + state machine transition"]
  H --> V{"PAID / CONFIRMED transition?"}
  V -- yes --> S["Strict verification: session/attempt/order association<br/>exact amountMinor + currency + livemode + paid/succeeded"]
  S --> OK{"All checks pass?"}
  OK -- no --> R["Mark event NEEDS_REVIEW + diagnostics<br/>order/attempt needsReview; no stock change; alert"]
  R --> OK200
  OK -- yes --> T["SAME DB transaction:<br/>Order PENDING to PAID/CONFIRMED<br/>Attempt PAID; Reservation RESERVED to CONSUMED<br/>INSERT OutboxMessage + OrderTransition"]
  V -- no --> N["Apply non-paid transition, e.g. release or refund<br/>audit + no unsafe stock change"]
  T --> J["Mark WebhookEvent PROCESSED"]
  N --> J
  J --> OK200
  T -.->|"email outside payment tx"| O["Email worker claims OutboxMessage with lease<br/>send via Resend; bounded backoff; SENT or DEAD_LETTER"]
  H --> K["Transient error: mark FAILED<br/>nextAttemptAt backoff; sanitized error"]
  K --> X500
  K -.-> W["Reconciliation worker retries inbox events<br/>and outbox rows"]
```

### 9.4 PROPOSED reconciliation worker

```mermaid
flowchart TD
  T["Proposed Neon Function Trigger schedule<br/>or secret-protected endpoint + external scheduler"] --> L{"Advisory lock acquired?"}
  L -- no --> Exit["Exit: previous run active"]
  L -- yes --> R["Create ReconciliationRun RUNNING"]
  R --> A["Batch 1: stale CREATING attempts<br/>reconcile existing session/payment first"]
  A --> A2{"Within Stripe 24h retention?"}
  A2 -->|"within 24h, nothing found"| A3["Retry exact create with same key/params"]
  A2 -->|"at or after retention / ambiguous"| A4["needsReview + alert; never new Session just because key expired"]
  A3 --> B
  A4 --> B["Batch 2: PENDING / OPEN sessions<br/>retrieve from Stripe"]
  B --> C{"Verified Stripe state"}
  C -->|"paid + strict checks pass"| P["Apply PAID/CONFIRMED once + OutboxMessage<br/>same transaction; Reservation CONSUMED"]
  C -->|"expired / no payment"| F["Guarded release once<br/>RESERVED to RELEASED + stock increment"]
  C -->|"mismatch / paid after release"| H["needsReview + diagnostics + alert<br/>no confirmation; no stock change"]
  P --> D["Batch 3: FAILED webhook events<br/>claim + reprocess with backoff"]
  F --> D
  H --> D
  D --> O["Batch 4: OutboxMessage retries<br/>leases + bounded exponential backoff"]
  O --> E["Update ReconciliationRun SUCCEEDED/PARTIAL/FAILED<br/>counts + finishedAt"]
  E --> Exit
```

### 9.5 PROPOSED inventory reservation lifecycle

```mermaid
stateDiagram-v2
  title PROPOSED inventory reservation lifecycle (per order item)
  [*] --> RESERVED: checkout transaction (stock decremented atomically)
  RESERVED --> CONSUMED: verified payment paid after strict checks (no stock change)
  RESERVED --> RELEASED: definitive fail / expired / async failed / unpaid cancel (stock +1 once)
  CONSUMED --> RESTOCKED: approved return/refund restock policy only (stock +1 once)
  RELEASED --> [*]
  RESTOCKED --> [*]
```

### 9.6 PROPOSED payment, order and refund states

```mermaid
stateDiagram-v2
  title PROPOSED payment status (money)
  [*] --> PENDING
  PENDING --> PAID: signed + livemode + association + exact amount/currency + paid checks all pass
  PENDING --> FAILED: expired / failed / no payment confirmed
  PAID --> PARTIALLY_REFUNDED: successful partial refund sum < total
  PAID --> REFUNDED: successful full refund
  PARTIALLY_REFUNDED --> PARTIALLY_REFUNDED: another partial refund
  PARTIALLY_REFUNDED --> REFUNDED: refund total >= order total
  FAILED --> [*]
  REFUNDED --> [*]
```

```mermaid
stateDiagram-v2
  title PROPOSED fulfillment status (Order.status) with protected admin transitions
  [*] --> PENDING
  PENDING --> CONFIRMED: verified payment service only (strict checks pass)
  PENDING --> CANCELLED: owner unpaid cancel or dedicated admin unpaid cancel + audit
  PENDING --> FAILED_CLOSED: expiry/release via guarded service
  PENDING --> ON_HOLD: verification mismatch or paid-after-release, no auto-confirm, no stock change
  CONFIRMED --> PROCESSING: admin fulfillment service + audit
  PROCESSING --> SHIPPED: admin fulfillment service + audit
  SHIPPED --> DELIVERED: admin fulfillment service + audit
  CONFIRMED --> CANCELLED: dedicated pre-shipment refund/cancel workflow only
  ON_HOLD --> CONFIRMED: operator resolves paid evidence/stock per approved policy
  ON_HOLD --> CANCELLED: refunded/cancelled with verified evidence
  DELIVERED --> [*]
  CANCELLED --> [*]
  FAILED_CLOSED --> [*]
```

### 9.7 PROPOSED database relationships

```mermaid
erDiagram
  USER ||--o{ ORDER : places
  ORDER ||--|{ ORDER_ITEM : contains
  ORDER ||--o{ PAYMENT_ATTEMPT : "has attempts"
  ORDER ||--o{ INVENTORY_RESERVATION : reserves
  ORDER_ITEM ||--|| INVENTORY_RESERVATION : "one per line"
  ORDER ||--o{ REFUND : "has refunds"
  PAYMENT_ATTEMPT ||--o{ REFUND : optionally_links
  ORDER ||--o{ OUTBOX_MESSAGE : "queues email"
  ORDER ||--o{ ORDER_TRANSITION : "audit trail"
  WEBHOOK_EVENT {
    string eventId
    string type
    string status
  }
  OUTBOX_MESSAGE {
    string dedupeKey
    string orderId
    string status
    int attempts
    datetime nextAttemptAt
  }
  ORDER_TRANSITION {
    string orderId
    string actorType
    string actorUserId
    string action
    string reason
    datetime createdAt
  }
  RECONCILIATION_RUN {
    string jobName
    string status
    datetime startedAt
  }
  ORDER {
    string id
    string orderNumber
    string paymentStatus
    string status
    int amountRefundedMinor
  }
  PAYMENT_ATTEMPT {
    string id
    string orderId
    string idempotencyKey
    string stripeSessionId
    string stripePaymentIntentId
    string status
  }
  INVENTORY_RESERVATION {
    string orderItemId
    string status
    int quantity
  }
  REFUND {
    string id
    string orderId
    string stripeRefundId
    int amountMinor
    string currency
    string status
  }
```

### 9.8 PROPOSED failure recovery sequence

```mermaid
sequenceDiagram
  title PROPOSED recovery: Stripe created session, response lost
  participant A as Checkout Route
  participant DB as PostgreSQL
  participant S as Stripe
  participant W as Reconciliation Worker
  participant H as Webhook
  A->>DB: Commit order + attempt CREATING + reservation + stock decrement
  A->>S: create session idempotencyKey=attempt.id
  S-->>S: session created
  Note over A,S: response lost / timeout
  A-->>A: return retryable error, attempt stays CREATING
  W->>DB: claim stale CREATING attempt (lease)
  W->>S: first retrieve/lookup existing session and payment state
  alt within Stripe 24h retention and no session/payment exists
    W->>S: retry exact create with SAME idempotencyKey
    S-->>W: original single session
    W->>DB: attempt OPEN, store session id/expiresAt
  else at/after retention or ambiguous state
    W->>DB: needsReview + alert. Never create a new Session just because key may have expired
  end
  alt customer pays
    S->>H: checkout.session.completed paid
    H->>DB: event inbox insert + atomic claim
    H->>S: retrieve Session + PaymentIntent
    H->>DB: strict verification (livemode, association, amountMinor, currency, paid)
    H->>DB: SAME transaction: PENDING to PAID/CONFIRMED, RESERVED to CONSUMED, OutboxMessage, OrderTransition
    H-->>S: 200
  else session expires
    S->>H: checkout.session.expired
    H->>DB: guarded release + reservation RELEASED + stock once + audit
    H-->>S: 200
  end
```

### 9.9 PROPOSED transactional email outbox for confirmation email (Milestone 3)

```mermaid
sequenceDiagram
  title PROPOSED transactional email outbox outside the payment transaction
  participant H as Webhook or Reconciliation
  participant DB as PostgreSQL
  participant E as Email Worker
  participant R as Resend API
  H->>DB: Begin transaction + per-order lock
  H->>DB: Strict checks pass, Order PAID/CONFIRMED, Attempt PAID, Reservation CONSUMED
  H->>DB: INSERT OutboxMessage dedupeKey order-confirmed-ORDERID status PENDING, INSERT OrderTransition
  DB-->>H: Commit payment + outbox atomically
  Note over H,DB: Payment is committed even if email provider is down
  E->>DB: Claim PENDING/FAILED OutboxMessage with lease to PROCESSING
  E->>R: Send email outside DB transaction with stable idempotency key
  alt Provider accepts
    R-->>E: success
    E->>DB: Mark SENT with sentAt, release lease
  else Provider fails or times out
    R-->>E: error / timeout
    E->>DB: Mark FAILED, attempts+1, nextAttemptAt exponential backoff, DEAD_LETTER + alert after max attempts
  end
  Note over DB,E: Duplicate webhook/reconciliation cannot insert a second row because dedupeKey is unique. Payment is never rolled back by email failure
```

---

## 10. Implementation roadmap

The corrected milestone order is fixed: **M1** data foundation; **M2** idempotent checkout and Stripe Session persistence; **M3** durable webhook inbox + transactional email outbox; **M4** inventory reservation enforcement + admin transition protection + legacy `createOrder` closure; **M5** refund lifecycle; **M6** reconciliation worker and scheduler; **M7** monitoring, operational recovery, alerting and security hardening; **M8** real Stripe test-mode end-to-end verification. Each milestone is independently reviewable and testable without Stripe keys until Milestone 8.

**Dependency summary**

| Milestone | Depends on | Primary outputs | Cannot proceed without |
| --------- | ---------- | --------------- | ---------------------- |
| M1 | None | Additive tables, enums, fields, constraints | Verified Neon backup/prechecks |
| M2 | M1 | Idempotent checkout, `PaymentAttempt`, persisted Stripe Session ID/URL, retention-aware recovery protocol | M1 schema; Stripe mock/offline adapter tests |
| M3 | M1, M2 | `WebhookEvent` inbox, strict verification, same-transaction `OutboxMessage` + `OrderTransition`, async email worker | M2 attempt/order metadata; no real Stripe/Resend in tests |
| M4 | M1, M3 | Reservation enforcement, per-order locks, stock CHECK, `adminUpdateFulfillmentStatus` + audit, legacy `createOrder` closure | M3 paid transition service; admin workflow decision |
| M5 | M1, M3, M4 | `Refund` lifecycle, partial/full refunds, paid cancel/refund service | Business approvals B1, B2, B3, B6 |
| M6 | M2–M5 | DB-leased reconciliation/outbox worker, proposed Neon trigger or fallback adapter, `ReconciliationRun` heartbeat | Scheduler availability/permissions decision; fallback secret config |
| M7 | M2–M6 | Monitoring, alerts, operator recovery/replay, rate limits, retention cleanup, harden logging | M3 outbox, M4 audit, M5 refund, M6 job |
| M8 | M1–M7 | Real Stripe test-mode E2E verification | Stripe test keys/webhook secret/expected mode; Resend key if email delivery verified |

### Milestone 1 — Payment data foundation

- **Objective:** add the complete additive schema foundation with no behavior change.
- **Scope:** tables `PaymentAttempt`, `WebhookEvent`, `OutboxMessage`, `OrderTransition`, `InventoryReservation`, `Refund`, `ReconciliationRun`; PaymentAttempt fields `needsReview`, `needsReviewReason`; Order fields `amountRefundedMinor`, `paidAt`, `refundedAt`, `needsReview`, `needsReviewReason`; `PaymentStatus.PARTIALLY_REFUNDED`; `WebhookEventStatus.NEEDS_REVIEW`; unique constraints/indexes/CHECK constraints after prechecks. Outbox and transition tables are created empty; their mandatory behavior starts in M3 and M4. No application behavior changes except read/write feature flags if needed.
- **Dependencies:** none; verified Neon branch backup or PITR restore point.
- **Files/modules:** `prisma/schema.prisma`, new migration folder, backfill script only if existing orders/variants require it.
- **Migration:** additive tables/enums/fields; unique `(userId, idempotencyKey)`, unique Stripe IDs, `WebhookEvent(provider, eventId)`, `OutboxMessage.dedupeKey`, `Refund.stripeRefundId`; unique `paymentId` and `CHECK stock >= 0` after precheck; verify on a Neon branch copy first.
- **Tests:** migration on fresh DB and branch copy; constraint tests (unique attempt key, unique event ID, unique outbox dedupe key, unique refund ID, stock check); existing `npm run test:db`, `npm run test:orders`; no Stripe API.
- **Acceptance:** existing app builds/runs unchanged; all new constraints enforced; existing data intact; rollback by reverting code/feature flags and keeping additive tables.
- **Risks:** enum migration locks; duplicate `paymentId` (precheck); rollback: do not drop production columns without verified backup and separate migration.

### Milestone 2 — Idempotent checkout and Stripe Session persistence

- **Objective:** eliminate duplicate orders/sessions for the same checkout intent, persist Stripe Session linkage and make uncertain creation recoverable under Stripe's retention limits.
- **Scope:** checkout page generates/persists per-intent idempotency key; `POST /api/checkout` creates attempt/order/reservations atomically; Stripe create with deterministic `attempt.id` key, explicit timeout/retries, metadata `orderId` + `orderNumber` + `attemptId`, `client_reference_id`, `payment_intent_data.metadata`, explicit `expires_at`; persist Session ID/URL/expiry and retry parameters; return existing session URL on retry; definitive failure → guarded release; implement the §6 A retry/reconciliation protocol (within ≥24h retention may retry exact create after confirming no session/payment; at/after retention reconcile first and never create a new Session merely because the key may have expired); mark review/alert for ambiguous stale attempts; clear cart only after URL confirmation. No new Stripe idempotency retention assumption beyond official behavior.
- **Dependencies:** M1.
- **Files/modules:** `src/app/checkout/page.tsx`, `src/app/api/checkout/route.ts`, `src/lib/stripe.ts`, `src/services/order.service.ts`, new checkout/attempt service module, `src/lib/order-policy.ts`, `src/lib/order-recovery.ts`, `src/app/checkout/success/page.tsx`.
- **Migration:** none beyond M1.
- **Tests:** unit tests for key scoping, verification metadata, persistence; integration with a local Stripe mock/offline adapter (no real Stripe API) for duplicate key, concurrent click, crash before/after Stripe response, definitive vs uncertain errors; mock clock at ≥24h proving no new Session is created merely because the key may have expired; existing `test:orders`; component/page retry check; success page reads persisted order state.
- **Acceptance:** same key returns one order/attempt/session and does not reserve stock twice; persisted Session ID/URL/expiry; stale CREATING recovery protocol runs; after retention no blind new Session creation; no test calls external Stripe.
- **Risks:** provider retention behavior; Stripe lookup cost for unlinked attempts; client key storage; rollback behind feature flag to previous checkout path (accepting old risks) or stop using new path while keeping additive tables.

### Milestone 3 — Durable webhook inbox + transactional email outbox

- **Objective:** persist every verified Stripe event, verify payments strictly before PAID/CONFIRMED, and guarantee confirmation email intent in the same payment transaction while delivering email asynchronously.
- **Scope:** raw-body signature verification → unique `WebhookEvent` insert; atomic claim/lease; strict payment verification before `PAID/CONFIRMED` (§6 D.2): valid signature, matching livemode/test mode, Session/PaymentIntent association with intended order/attempt, exact amount in minor units, exact currency, paid/succeeded status; mismatch → `NEEDS_REVIEW` + order/attempt `needsReview` + diagnostics + alert, no confirmation/no stock change; on valid paid transition insert `OutboxMessage` row in the **same DB transaction** with unique `dedupeKey = order-confirmed:<orderId>` and write `OrderTransition`; email worker claims outbox rows with leases, sends via Resend outside the transaction with stable idempotency key, bounded exponential backoff, dead-letter + alert after max attempts; provider failure or missing `RESEND_API_KEY` never rolls back/corrupts payment; failed/dead-letter event status; safe legacy metadata compatibility (strict verification still applies); partial refunds remain conservatively ignored until M5.
- **Dependencies:** M1, M2 (attempt metadata/order IDs).
- **Files/modules:** `src/app/api/webhooks/stripe/route.ts`, new `src/lib/payment-verification.ts`, `src/lib/payment-state.ts`, `src/lib/webhook-inbox.ts`, new `src/lib/outbox.ts` / email worker service, `src/lib/email.ts`, `src/lib/order-recovery.ts`.
- **Migration:** none beyond M1 tables/enums/flags.
- **Tests:** offline signed webhook tests for duplicate event ID, concurrent claim race, forced handler transient failure retry, out-of-order events, expanded `payment_intent`, legacy metadata, and every strict verification failure (missing order, session/attempt mismatch, payment intent mismatch, amount mismatch, currency mismatch, livemode mismatch, unpaid completed, paid-after-release) proving no confirmation and no stock change; DB tests for outbox insertion in same transaction, unique dedupe key, worker lease race, resend failure preserving payment, bounded backoff/dead-letter; no real Resend call.
- **Acceptance:** duplicate delivery produces one transition and one outbox row; verified payment and outbox commit atomically or not at all; email provider failure cannot roll back or corrupt payment; mismatches flag `NEEDS_REVIEW` with diagnostics and never confirm; crash after inbox insert safely reprocessed; events/status/attempts observable.
- **Risks:** PII in stored payload/recipient; dead-letter/alert behavior; feature-flag rollout; rollback to previous route requires stopping duplicate processing and preserving inbox uniqueness — do not run old inline-email path concurrently with outbox.

### Milestone 4 — Inventory reservation enforcement + admin transition protection + legacy createOrder closure

- **Objective:** every stock mutation is reservation-guarded and concurrency-safe; admin status changes cannot bypass payment/refund/inventory invariants; no alternate createOrder path can create production orders outside the validated service.
- **Scope:**
  - Reservations: create rows in checkout; paid transition `RESERVED → CONSUMED`; expiry/failure/cancel/definitive-failure `RESERVED → RELEASED` with stock increment only on the winning conditional transition; per-order `FOR UPDATE`/advisory lock; DB `CHECK stock >= 0`; backfill and verify existing orders; product and variant consistency.
  - Admin protection: replace generic `adminUpdateOrderStatus` with validated `adminUpdateFulfillmentStatus` and dedicated financial services; admin cannot mark unpaid orders `PAID`/`CONFIRMED`, cannot set `REFUNDED`/`FAILED` as fulfillment targets, cannot cancel paid orders without the refund workflow (M5 service contract) and cannot write payment/refund fields directly; every privileged transition writes `OrderTransition` in the same transaction with actor (user/role/type), source/action, previous and new states, required reason and timestamp; denied attempts logged; admin dropdown reduced to allowed fulfillment targets. Separate fulfillment transitions from financial/payment transitions.
  - Legacy closure: close exported `createOrder` per §3.5 — recommended default disable/remove production order creation (fail-closed stub then delete dead Prisma-cart branch); only if product requires coupons/Prisma-cart checkout, delegate to the same validated order/payment/inventory service. No duplicate stock/total/email logic.
- **Dependencies:** M1, M3 (M2 creates attempts and reservations; M3 writes paid transitions/outbox).
- **Files/modules:** `src/services/order.service.ts` (remove/disable `createOrder`), `src/lib/order-recovery.ts`, `src/services/admin-order.service.ts`, `src/components/admin/order-status-control.tsx`, `src/app/(admin)/admin/orders/[orderNumber]/page.tsx`, `src/lib/order-policy.ts`, `src/lib/order-transition.ts` (new audit service), webhook/payment-state modules as needed for reservations.
- **Migration:** M1 tables (including `InventoryReservation`, `OrderTransition`); backfill existing order reservations if any; add stock CHECK if not already in M1; no destructive enum removal.
- **Tests:** DB concurrency test (parallel release/paid calls, stock restored once, paid wins), variant + product restore tests, backfill test; admin denial tests for unpaid confirm/deliver, direct refund, paid cancel without refund, plus audit assertions (actor/previous/new/reason/timestamp); test that disabled legacy action fails closed or validated delegation matches `/api/checkout`; existing `test:orders`, offline webhook, unit tests.
- **Acceptance:** stock unchanged on paid, restored once on release, never negative, no double restore under concurrent calls; admin cannot confirm unpaid order, bypass refund workflows or directly set financial state; every privileged transition has complete `OrderTransition` audit; legacy `createOrder` cannot create production orders outside the validated service.
- **Risks:** migration backfill misclassification; lock contention (low volume); admin UI users need clear new workflows; rollback: feature flag reservation writes/admin service, but never allow old generic status path alongside new audit path; reverting legacy closure would restore a known bypass — require explicit security exception if ever rolled back.

### Milestone 5 — Refund lifecycle

- **Objective:** record full/partial refunds and enforce separate payment/fulfillment/refund state model.
- **Scope:** Refund records from verified events (`charge.refunded`/refund events), unique `stripeRefundId`, refund amount sum reconciliation, `PARTIALLY_REFUNDED`, full refund transition; remove manual admin `REFUNDED` bypass (already removed as a fulfillment target in M4) and route paid cancellation/refund through the dedicated refund service (`initiateRefund` calls Stripe with idempotency key, records `Refund`, waits for verified webhook/reconciliation confirmation, writes `OrderTransition` audit); map legacy fulfillment states; stock policy per approved business decision; record verified refund transitions with audit.
- **Dependencies:** M1, M3, M4; **business decision approvals** for refund stock policy and paid cancellation/refund workflow.
- **Files:** webhook handler/state module, new refund service/lib, `src/lib/payment-state.ts`, `src/services/admin-order.service.ts`, order/account UI badges/details, dashboard queries.
- **Migration:** fields/entities already in M1; enum/fulfillment cleanup in later separate migration if needed; backfill existing refunded orders.
- **Tests:** unit refund classification/sum transitions; offline webhook tests for partial, multiple partials, full, failed/duplicate; refund idempotency; admin authorization and audit; paid cancellation only via refund service; stock policy enforced once; rollback feature flag.
- **Acceptance:** partial refunds stored/visible, totals match Stripe charge amount, order never shown fully refunded on partial, refund failure retryable, paid cancellation/refund cannot bypass validated service, stock policy enforced exactly once, audit rows complete.
- **Risks:** accounting rounding/currency; policy decision; rollback: keep refund rows, revert transitions/UI, financial actions remain behind validated service.

### Milestone 6 — Reconciliation worker and scheduler

- **Objective:** automatically resolve stale attempts, missing webhooks, expiries, failed events, outbox retries and local/Stripe mismatches using the same strict verification rules.
- **Scope:** host-agnostic reconciliation module using batches, leases, advisory lock and bounded exponential backoff; stale `CREATING` attempts use §6 A protocol — reconcile existing session/payment first, retry same idempotency key only inside Stripe's ≥24h retention window after confirming no session/payment exists, never create a new Session merely because the old key may have expired; post-retention unresolved attempts mark `needsReview` and alert; PENDING/OPEN/expired session reconciliation; strict verification (§6 D.2) shared before any PAID transition; mismatches/paid-after-release mark review with diagnostics and no unsafe stock change; retry FAILED webhook events and `OutboxMessage` rows; `ReconciliationRun` log and heartbeat; alert hooks; operator read-only report/replay endpoint with auth.
- **Scheduler status:** Neon Function Trigger is **proposed, not deployed**. Project region is AWS US East 1; official documentation indicates support there; actual project-level availability/plan/permissions are unverified. Neon Functions are execution infrastructure, not a durable job queue; application tables, leases, retry schedules and idempotent workers provide durability. Fallback: secret-protected application endpoint invoked by an external scheduler (Vercel Cron only if Vercel hosting is confirmed; not assumed).
- **Dependencies:** M2–M5.
- **Files/modules:** new `src/lib/reconciliation.ts`, scheduler/function adapter if approved (or fallback route), `src/app/api/internal/reconcile/route.ts`, env validation variable names (`RECONCILE_SECRET` fallback; no env files changed now), docs/runbook.
- **Migration:** M1 `ReconciliationRun` already present; no new business schema beyond M1.
- **Tests:** offline adapter tests with simulated Stripe client (no real API) for stale attempt recovery, within-retention same-key retry, mock-clock ≥24h proving no blind new Session, paid/expired/mismatch outcomes, strict verification reuse, job lock/no overlap, lease crash recovery, batch bounds, backoff/dead-letter, outbox retry; DB tests; build; no Stripe call in tests.
- **Acceptance:** stale CREATING/PENDING orders resolved safely; existing attempt/session/payment reconciled before any post-retention action; mismatches never confirmed/never unsafe stock change; duplicate triggers idempotent; lease crash recovery; run logs/heartbeat; fallback endpoint rejects unauthorized calls; no deployed-trigger claim until actually deployed and verified.
- **Risks:** scheduler availability/permissions unverified; missed triggers; false release if Stripe retrieval fails (treat retrieval failure as uncertain, never release); cost/runtime; rollback disable trigger or stop calling fallback endpoint.

### Milestone 7 — Monitoring, operational recovery, alerting, and security hardening

- **Objective:** make failures visible and recoverable; harden logging, limits and operational controls. (Email outbox is already delivered in M3; privileged-transition audit already delivered in M4.)
- **Scope:** structured redacted logging with correlation IDs; metrics/alerts for stale PENDING/CREATING (including ≥24h), `needsReview`, `NEEDS_REVIEW`/FAILED/DEAD_LETTER webhook events, outbox backlog/DEAD_LETTER, missing ReconciliationRun heartbeat, refund sum mismatch, outbox provider errors and stock/restore conflicts; admin replay/review/outbox replay tooling using audited services (fulfillment-only generic actions; refund action contract from M5); checkout rate limit and pending-attempt caps; webhook body size limit; explicit `STRIPE_EXPECTED_MODE` configuration validation; Stripe timeout/retry configuration checks; secret-protected internal endpoints; runbooks for manual recovery; retention/privacy cleanup job for raw payloads and outbox PII; audit review UI/read-only.
- **Dependencies:** M2–M6 (M3 outbox, M4 audit, M5 refunds, M6 reconciliation).
- **Files/modules:** logger/observability module, admin replay/review services and UI (reusing validated state services), middleware/route guards, env validation, retention job, docs/runbook.
- **Migration:** additive only if operational audit/retention markers require fields; `OutboxMessage` and `OrderTransition` tables already exist from M1. No new outbox build.
- **Tests:** unit tests for redaction, rate limits, replay authorization/audit, alert conditions; integration tests for retention cleanup and operator replay; existing suite; no provider calls.
- **Acceptance:** alerts configured for all listed conditions; no PII/secrets in logs; internal endpoints reject unauthorized calls; operator actions go through validated services and write audit records; retention cleanup safe/idempotent; outbox dead-letter replay works without altering payment incorrectly.
- **Risks:** alert noise; log/storage cost; overly broad operator permissions; rollback flags for strict limits/alerts.

### Milestone 8 — Real Stripe test-mode end-to-end verification

- **Objective:** prove all flows against real Stripe test mode with real signed webhooks and configured providers.
- **Scope:** test keys and webhook secret in local/gitignored env (no values in docs); Stripe CLI forwarding; test cards success/decline/3DS; async method if enabled; checkout duplicate submit/key retry; strict verification tests via controlled test-mode fixtures/events (amount/currency/session/attempt/livemode mismatch and missing association) proving no confirmation and review flag; test-mode payment + outbox email delivery (with Resend test key if available); admin transition protection E2E (unpaid confirm denied, direct refund denied, audit written); legacy `createOrder` disabled/closed or validated path E2E; refund partial/full/failed; reconciliation worker against test mode including outbox retries; stock/order checks; cleanup temp rows; update reports. Stripe's 24h idempotency retention is not waited out in real time; use offline/mock-clock tests for the retention boundary plus test-mode behavior inside the retention window.
- **Dependencies:** M1–M7 and available Stripe test credentials; Resend key if actual email delivery is verified end to end. Currently blocked until credentials are supplied.
- **Files/modules:** test harness integration tests (gated by env), env docs, reports.
- **Migration:** none expected.
- **Tests:** full required suite + new test-mode E2E; verify DB baselines before/after; no live mode used; no secrets recorded.
- **Acceptance:** all listed scenarios pass with real Stripe test API; mismatch cases never confirm; outbox email failure never rolls back payment; admin/legacy protections verified; reconciliation and outbox worker tested; no live mode or secret logged.
- **Risks:** test mode differs from live; clock/timeouts; Resend test deliverability; rollback disable checkout feature flag if needed and stop test run.

---

## 11. Deliverables and open questions

Companion documents:
- `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.md` (this file)
- `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.html` (branded responsive HTML with diagrams)
- `ZKR_PAYMENT_RECONCILIATION_DECISIONS.md` (technical and business decision register)
- `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.pdf` (printable companion)

**Questions that genuinely affect implementation but do not block this architecture:**
1. Which platform hosts the Next.js app in production (Vercel confirmed or another host)? Affects whether Vercel Cron is a usable fallback; do not assume Vercel.
2. Are Neon Functions/Function Triggers available and permitted for this Neon project on the current plan? The project region is AWS US East 1 and official documentation indicates support in that region, but project-level availability/plan/permissions are unverified and no trigger/function is deployed. If unavailable, use the secret-protected route + external scheduler fallback.
3. Owner decisions required in the decisions document: refund stock-restoration policy, partial-refund approval, paid-order cancellation/refund workflow, paid-after-release handling, checkout session lifetime/reservation hold, raw webhook payload retention/privacy and alert destination.
4. Should the legacy Prisma-cart/coupon `createOrder` path be permanently removed (recommended default), or restored later through the validated checkout/payment/inventory service? No current call site exists; M4 still must close the exported server action.
5. Stripe test credentials, webhook signing secret and expected mode (`STRIPE_EXPECTED_MODE`) are not configured locally; M8 remains blocked until supplied securely. Resend key is absent, so live outbox email delivery remains unverified.

No code was implemented and no external Stripe operation, email operation or database change was performed.

---

## 12. Revision history

| Revision | Date | Summary |
| -------- | ---- | ------- |
| 1 | 2026-12-15 | Initial read-only payment reconciliation architecture for baseline `071d190`: current-flow audit, proposed PaymentAttempt/WebhookEvent/Reservation/Refund/ReconciliationRun design, DB proposal, diagrams and milestone roadmap. |
| 2 | 2026-12-15 | Mandatory review corrections applied in place: (A) transactional email `OutboxMessage` moved into M3, inserted in the same transaction as verified PAID, delivered asynchronously with bounded backoff and stable dedupe key; (B) strict payment verification before any `PAID/CONFIRMED` transition (signature, mode, Session/PaymentIntent association, exact minor-unit amount, exact currency, paid/succeeded status, safe local state) with `NEEDS_REVIEW` diagnostics and no unsafe stock changes; (C) admin transition protection and append-only `OrderTransition` audit in M4; (D) legacy `createOrder` call-site audit and closure strategy in M4; (E) Stripe idempotency-key ≥24-hour retention clarified as short-term only, with application-level `PaymentAttempt` unique constraints authoritative and reconcile-before-new-session protocol; roadmap corrected to M1–M8; Neon Function Trigger documented as proposed, AWS US East 1 region support from official docs, project availability unverified, execution infrastructure not a durable queue, with fallback endpoint. Markdown, HTML, PDF and decisions register synchronized. |
