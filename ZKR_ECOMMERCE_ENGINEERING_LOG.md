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
and reset. `isSessionRevokedByPasswordChange` compares it with the
`sessionIssuedAt` claim written at sign-in. Do not use JWT `iat`: NextAuth
re-encodes the JWT on every session read and overwrites `iat` with the current
time, so a check against `iat` never fires over HTTP. Revocation is evaluated
during the at-most-60-second database refresh.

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

**Session-creation failure recovery (2026-12-15).** Only definitive Stripe
creation errors (`Authentication`, `Permission`, `InvalidRequest`) prove no
session exists and may release the order (`releaseUnpaidOrder`, order
`PENDING -> FAILED`, stock restored once). Uncertain errors (connection,
timeout, API/5xx, rate limit) must keep the reservation. Do not release stock
for uncertain errors without a stored session id/idempotency recovery.

**Cancellation and stock recovery.** `cancelUnpaidOrderForUser` cancels only an
owner's `PENDING`/`PENDING` order; paid orders are refused without claiming a
refund. All restore paths use `restoreOrderStock` inside a guarded transaction
so product and variant stock restore exactly once.

**Success page is database-authoritative.** `/checkout/success` shows
"Order confirmed" only for the signed-in owner's order with `paymentStatus =
PAID` and a non-closed status. Query strings are never proof of payment.

**Refund classification.** `charge.refunded` applies a full transition only
when `refunded === true` or `amount_refunded >= amount`. Partial or unclear
refunds are logged and ignored until a partial-refund data model exists.

**Still open.** Missing/late webhook reconciliation, uncertain session outcome
recovery, partial refunds schema, refund stock policy, paid-order refund
workflow. See `ZKR_CHECKOUT_SAFETY_REPORT.md`.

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

`tests/order-safety.integration.test.ts` (`npm run test:orders`) tests
cancellation and stock recovery against the real database with temporary rows.

`tests/stripe.webhook.test.ts` (`npm run test:stripe:offline`) starts the
production server with a random test-only `STRIPE_WEBHOOK_SECRET`, sends signed
events to `/api/webhooks/stripe` and checks the real database transitions. It
makes no Stripe API call and does not prove Stripe's own delivery. It creates a
temporary user, product and orders and asserts the counts return to baseline.

`tests/auth.http.test.ts` (`npm run test:auth:http`) starts the production
server, discovers the built server action ids from `.next/server/chunks`, and
tests registration, verification, logout, forgot/reset and session revocation
over real HTTP. It creates only uniquely named `@example.invalid` rows and
asserts the before/after database counts match. It needs `.next` from
`npm run build`. Reset revocation waits for the 60-second refresh window, so
the whole test takes about 90 seconds.

A passing TypeScript check does not prove runtime behaviour. Every claim about
unverified runtime behaviour must say it is unverified.

---

## Neon and migration history (2026-12-14)

**The live database predates the committed migrations.** The `production`
branch was created in June 2026 while `prisma/migrations/` was gitignored, so
it recorded a single migration named `20260621095157_init`. The folder was
later recreated as a new baseline (`20261214000000_init`), so the recorded name
and the repo name diverged. `prisma migrate deploy` would have tried to create
existing tables.

**Measure the drift before touching history.**
`prisma migrate diff --from-url <direct> --to-schema-datamodel prisma/schema.prisma`
showed exactly one difference: the nullable `users.passwordChangedAt` column.
That proved the live schema matched the repo baseline and that no destructive
change was pending.

**Reconciliation used, and why.** The single history row was renamed to the
repo baseline name and given the SHA-256 checksum of the baseline file. This
keeps one honest "init applied" record instead of deleting history or
baselining blindly. The row was backed up first. Then `migrate deploy` applied
only the additive migration. Do not repeat this unless the same evidence
(single legacy row, empty drift except the pending migration) is reproduced.

**Never run `db push` or `migrate reset` on this branch.** It holds real
catalog and user data and there is no second branch to fall back to.

**`NODE_ENV` must stay out of `.env.local`.** Next.js sets it per command.
A file value of `development` leaks into `next build`, mixes the dev and prod
React runtimes and fails prerendering with
`Cannot read properties of null (reading 'useContext')`.

**Neon compute suspends when idle.** A cold connection returns `P1001`. Start
the endpoint through the Neon MCP tool or retry. The direct host is also
unreachable over IPv6 from this machine, so the first CLI attempt can fail
before IPv4 is used.

**Database tests import `PrismaClient` directly.** Importing
`src/lib/prisma` through `tsx` in a test returns a module namespace whose
default export is not the client instance. The app itself is unaffected.

**Cold starts are retried, but only before execution.** `src/lib/prisma.ts`
extends the client with a query hook that retries `P1001`, `P1002` and `P2024`
up to 3 times (1s, 2s, 3s). These errors mean the query never reached the
server, so retrying a write cannot apply it twice. Errors that can arrive after
the statement ran (`P1017`, closed socket) are not retried. The last error is
always rethrown; failures are never hidden.

**A loading boundary above a `notFound()` page turns 404 into 200.** Next.js
streams the response with status 200 before the page throws `notFound()`. The
product listing and its skeleton live in `products/(browse)` so that group has
the loading UI. The detail route sits outside that group with no `loading.tsx`,
and the root `src/app/loading.tsx` was removed for the same reason, so an
unknown slug returns a real 404. Do not add a `loading.tsx` above a route that
can call `notFound()` without re-checking the status code in a production
server.
