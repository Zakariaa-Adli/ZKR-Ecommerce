# ZKR Ecommerce — Engineering Log

Decisions that matter for future work. Keep this factual; do not repeat the
progress table.

---

## Authentication

**Server-side account state is authoritative.** `getLoginRejectionReason`
(pure) decides whether credentials login is allowed. The password is compared
before the state check so a suspended account is not distinguishable from a
wrong password by timing.

**Role changes must not wait for JWT expiry.** The JWT callback re-reads
`role`, `status`, `deletedAt` and `passwordChangedAt` at most every 60 seconds.
Admin server actions call `requirePermission`, which always reads the database.
Middleware trusts the JWT for routing only; it is never the only check for a
sensitive action.

**One permission matrix.** `src/lib/permissions.ts` is imported by middleware,
the admin layout, the sidebar and server actions. Do not add role checks that
compare strings elsewhere.

| Permission | CUSTOMER | EMPLOYEE | MANAGER | ADMIN | SUPER_ADMIN |
| ---------- | -------- | -------- | ------- | ----- | ----------- |
| admin:access | – | ✓ | ✓ | ✓ | ✓ |
| analytics:read | – | – | ✓ | ✓ | ✓ |
| catalog:read | – | ✓ | ✓ | ✓ | ✓ |
| catalog:write | – | – | ✓ | ✓ | ✓ |
| orders:read | – | ✓ | ✓ | ✓ | ✓ |
| orders:write | – | – | ✓ | ✓ | ✓ |
| customers:read | – | – | ✓ | ✓ | ✓ |
| users:manage | – | – | – | ✓ | ✓ |
| roles:manage | – | – | – | – | ✓ |

**One token table, two purposes.** Email tokens are stored as
`verify-<random>` and `reset-<random>`. Both the server actions and API routes
reject a token used for the wrong purpose. Verification and reset tokens for
the same address no longer delete each other.

**Session revocation.** `User.passwordChangedAt` is written on password change
and reset. `isSessionRevokedByPasswordChange` compares it with the JWT `iat`.
A password change signs the current session out and invalidates older ones.

**Rate limiting.** `checkAuthRateLimit` uses Redis when `REDIS_URL` is set and
a bounded in-memory fixed window otherwise. It never fails open. Limits:
login 30/5min per IP and 10/15min per email, register 5/10min per IP, forgot
5/15min per IP and 3/15min per email, reset 10/15min per IP.

**OAuth** is registered only when both client id and secret exist. NextAuth v4
is retained.

---

## Database

**Migrations are version controlled.** Never use `prisma db push` on a real
database. `prisma migrate deploy` is the production command.

**Neon uses two URLs.** `DATABASE_URL` is the pooled runtime connection.
`DIRECT_URL` is the unpooled connection used by the migration engine. Both are
required by the Prisma schema, so local development must set `DIRECT_URL` too
(it can equal `DATABASE_URL`).

**One Prisma client per process** (`src/lib/prisma.ts`). Query logging is
reduced to errors and warnings because per-query logs are noisy and expensive.

**Environment validation is advisory.** `src/instrumentation.ts` logs exact
missing variable names at startup. It does not throw, because a build without a
database must still surface its own clear Prisma error.

**Seed safety.** `SEED_RESET_CATALOG` is the only way to delete catalog data,
and it refuses any `DATABASE_URL` that is not localhost. An existing account is
never promoted by seeding; password rotation requires
`SEED_ADMIN_ROTATE_PASSWORD=true`. The seed refuses `NODE_ENV=production`.

---

## Checkout and payments

**The client never sets a price.** `createOrderFromItems` re-reads products and
variants, resolves the price and stock from the database, and builds order
items from those values.

**Stock is reserved at order creation.** This prevents overselling while the
customer is on Stripe. The reservation is released when Stripe reports the
session expired or the async payment failed. A missing webhook therefore holds
stock until an operator intervenes — configure the webhook before enabling
checkout.

**Atomic stock guard.** The decrement uses
`updateMany({ where: { id, stock: { gte: quantity } } })`. A zero count throws
and rolls back the whole order transaction. Do not replace this with a
read-then-update sequence.

**Orders become PAID only from a verified webhook.** `checkout.session.completed`
is not enough: async methods can complete before payment. The handler requires
`payment_status === 'paid'` and also handles `async_payment_succeeded`.

**Webhook idempotency is state based.** Every write is a conditional
`updateMany` guarded by the current payment status and order status. Duplicate
or out-of-order events are no-ops. A handling error returns 500 so Stripe
retries.

**Confirmation email timing.** Email is sent from the webhook after payment,
not when the order row is created. An unpaid order must not tell the customer
it is confirmed.

**Refunds** are detected from `charge.refunded` and match the stored
`paymentId`. Stock is not restored automatically on refund; that is a business
decision still to be made.

---

## Storefront

**No invented trust signals.** About-page figures come from the database.
Product cards show stars only when `_count.ratings > 0`. Demo catalog items are
identifiable by the `demo-` id prefix and link to a filtered browse page
instead of a detail page that does not exist.

---

## Testing

Tests use Node's built-in runner with `tsx`; no test framework is added.
`tests/security.test.ts` covers pure policy: login rejection, session identity,
permissions, token purpose, password policy, rate-limit windows, environment
validation, cart ownership and order/payment policy. Database tests live in
`tests/db.integration.test.ts` and skip without `DATABASE_URL`.

A passing TypeScript check does not prove runtime behaviour. Every claim about
unverified runtime behaviour must say it is unverified.
