# ZKR Ecommerce — Progress

**Updated:** 2026-12-15
**Branch:** `master`
**Latest verified commit:** see `git log -1` (this file is committed with it)
**Remote:** `origin/master`

---

## Current state

The application now runs against the real Neon database. Migrations are
applied, the production build succeeds, and the database-backed pages render
live data. Payments and email are still unverified because no Stripe or Resend
credentials exist.

---

## Completed milestones

| # | Commit | Milestone |
| - | ------ | --------- |
| 1 | `f188576` | Authentication, session, authorization, cart and seed hardening |
| 2 | `cc6cf52` | Baseline Prisma migration, Neon URL support, environment validation |
| 3 | `15f14c3` | Session revocation after password change/reset, resend verification |
| 4 | `e57a813` | Payment-safe checkout, idempotent webhooks, atomic stock, stock release |
| 5 | `9387bdd` | Live store figures instead of invented trust signals |
| 6 | `ab926d4` | Documentation and commit-attribution cleanup |
| 7 | `3ef3e50` | Neon connection, migration reconciliation, real database verification |
| 8 | `abad491` | Storefront route fixes, Prisma cold-start retry, auth integration tests |
| 9 | `e0588af` | Real HTTP login verification |
| 10 | `920296a` | Auth lifecycle verified over HTTP; session revocation fix |
| 11 | `5d2bb41` | Stripe implementation audit and offline webhook verification |
| 12 | this commit | Checkout and payment safety hardening, cancellation and refund guards |

### 7. Neon connection and real database

- Neon MCP verified against project `ZKR-Ecommerce`
  (`holy-shadow-24489112`), branch `production` (`br-fragrant-fog-at5qes90`).
- Prisma connected with pooled `DATABASE_URL` and direct `DIRECT_URL` in a
  gitignored `.env.local`.
- The live database already held the full schema and real data. Its single
  recorded migration used an old name that was not in the repo.
- Drift was measured: only `users.passwordChangedAt` was missing.
- The single history row was aligned to the repo baseline, then
  `prisma migrate deploy` applied `20261214000100_password_changed_at`.
- Data unchanged: 3 users, 32 products, 13 categories, 3 pages, 0 orders.
- `prisma migrate status` reports the schema is up to date and the drift diff
  is empty.
- `npm run build` now succeeds for all 47 routes, including `/about` and
  `/sitemap.xml`.
- Fixed the database test import so it uses `PrismaClient` directly.
- Removed `NODE_ENV` from `.env.local`; it broke the production build.

Details: `ZKR_NEON_CONNECTION_REPORT.md`.

### 8. Route fixes, retry and auth tests

- Unknown product slugs now return a real HTTP 404. A loading boundary above
  the page streamed a 200 before `notFound()` ran. The listing page and its
  loading skeleton moved into a `(browse)` route group, and the root
  `src/app/loading.tsx` added by the frontend redesign was removed for the same
  reason. Per-section skeletons remain.
- This milestone was rebased on the merged frontend redesign (`c5ede57`).
- Unknown `sort` values fall back to `newest` instead of leaving the query
  unordered.
- Prisma retries transient pre-execution connection errors (`P1001`, `P1002`,
  `P2024`) up to 3 times with 1s, 2s, 3s delays. Neon suspends when idle, so
  this prevents cold-start failures in builds and page renders. Errors that can
  arrive after a write reached the server are not retried.
- Added `npm run test:auth` with four real-database tests: verification gate,
  suspended and deleted accounts, password reset revocation, password policy.

### 9. HTTP login verification

Against a production server and the real database, with a temporary verified
user that was deleted afterwards:

| Case | Result |
| ---- | ------ |
| Correct credentials | Session cookie created; `/api/auth/session` returns the user and role `CUSTOMER` |
| Wrong password | `CredentialsSignin`; session stays empty |
| Unverified account | `CredentialsSignin`; no session |
| Suspended account | `CredentialsSignin`; no session |

Test user removed; no `@example.invalid` rows remain.

### 10. Auth lifecycle HTTP verification

`npm run test:auth:http` starts the production server and drives the real
HTTP endpoints with a temporary `@example.invalid` account that is deleted
afterwards. Passed scenarios:

| Area | Scenarios and result |
| ---- | -------------------- |
| Registration | Invalid input and mismatched confirm rejected with `Invalid data`; valid registration created a hashed bcrypt password (not plaintext), an unverified account and one `verify-` token; duplicate email rejected with `Email already registered`; `emailSent: false` because Resend is not configured |
| Email verification | Unverified account cannot log in; wrong-purpose (`reset-`) token rejected; unknown token rejected; expired token rejected without verifying; valid token set `emailVerified` and deleted the token; reused token rejected; login succeeded after verification |
| Logout | NextAuth credentials login created a session; `/api/auth/session` returned the user with role `CUSTOMER`; NextAuth signout cleared the session and the session became unusable |
| Password reset | Forgot-password server action and API route returned the same success for known and unknown emails (no enumeration); reset tokens replaced earlier reset tokens; wrong-purpose (`verify-`) token rejected on both paths; unknown, expired, weak-password and reused tokens rejected; valid token (action and API route) changed the hash, set `passwordChangedAt`, deleted reset tokens; old password rejected, new password accepted |
| Session revocation | A session issued before the reset was rejected after the database refresh window |

Defect found and fixed: NextAuth re-encodes the JWT on every session read and
overwrites `iat`, so the old password-change check never fired over HTTP. The
JWT now stores a stable `sessionIssuedAt` claim at sign-in and the revocation
check uses it.

No email was delivered: token generation, storage and the delivery boundary
are verified, but `RESEND_API_KEY` is absent.

### 11. Stripe audit and offline webhook verification

`STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY` and `STRIPE_WEBHOOK_SECRET` are
missing, so external Stripe testing stopped. The audit is in
`ZKR_STRIPE_INTEGRATION_REPORT.md`.

Added `npm run test:stripe:offline` (`tests/stripe.webhook.test.ts`). It starts
the production server with a temporary test-only webhook secret, sends signed
webhook events over HTTP and checks signature rejection, unpaid vs paid
confirmation, duplicate delivery, refund, expiry and async-failure stock
release on the real database. Temporary rows are removed and counts are
compared before and after. It makes no Stripe API call.

Gaps recorded, no policy changed: Stripe session creation failure leaves an
order PENDING with stock reserved; a missing webhook has no automatic recovery;
partial refunds are marked full; `payment_intent.payment_failed` is ignored;
refunds do not restore stock; the success page does not check payment status.

### 12. Checkout and payment safety hardening

`ZKR_CHECKOUT_SAFETY_REPORT.md` records the fixes and policy report:

- Definitive Stripe session-creation errors (authentication, permission,
  invalid request) release the order stock once through the shared guarded
  `releaseUnpaidOrder`. Uncertain errors (timeout, network, 5xx, rate limit)
  leave the order `PENDING` and reserved on purpose; the limitation and
  idempotency-key/reconciliation design are documented.
- `cancelOrder` only cancels an owner's `PENDING`/`PENDING` order. Paid orders
  are refused with a support message, no refund is claimed, and product and
  variant stock is restored exactly once.
- `/checkout/success` confirms only the signed-in owner's database-paid order;
  pending, refunded, unowned or unknown orders show non-confirmed states.
- `charge.refunded` applies only a full refund (`refunded=true` or
  `amount_refunded >= amount`); partial or unclear refunds are not recorded as
  full refunds. Partial-refund schema and stock policies remain decisions.
- Added `npm run test:orders` with real-database cancellation and recovery
  tests; extended unit tests and the offline webhook test (partial refund,
  success-page states).

---

## Validation (last run)

| Check | Result |
| ----- | ------ |
| `npm test` | 62 passed, 0 failed |
| `npm run test:db` | 2 passed, 0 failed (real Neon) |
| `npm run test:auth` | 4 passed, 0 failed (real Neon) |
| `npm run test:auth:http` | 1 passed, 0 failed (production server + real Neon) |
| `npm run test:stripe:offline` | 1 passed, 0 failed (local signed webhooks + real Neon, no Stripe API) |
| `npm run test:orders` | 1 passed, 0 failed (cancellation/recovery + real Neon) |
| `npm run lint` | Passed |
| `npx tsc --noEmit` | Passed |
| `npm run build` | Passed, 47 routes |
| `prisma migrate status` | Up to date |
| `prisma migrate diff` | Empty |
| Production route check (`/`, `/products`, search, category, sort, product detail, `/about`, `/categories`, `/sitemap.xml`) | All HTTP 200 |
| Unknown product slug `/products/does-not-exist` | HTTP 404 |
| HTTP credentials login (valid, wrong password, unverified, suspended) | Verified against a production server |
| HTTP auth lifecycle (register, verify, logout, forgot/reset, session revocation, cleanup) | Verified against a production server |
| Database after HTTP test | Same as before: 3 users, 32 products, 13 categories, 3 pages, 0 orders, 0 tokens, 0 sessions, 0 `@example.invalid` users |
| Browser interaction | Not performed |
| Stripe external flows | Blocked — no Stripe credentials; offline webhook handling verified only |
| Resend / OAuth | Not tested, no credentials |

---

## Remaining roadmap

1. **Stage B** — done: auth lifecycle verified over HTTP (register, verify, login, logout, forgot/reset, session revocation). Email delivery stays blocked without `RESEND_API_KEY`.
2. **Stage C** — Stripe test-mode checkout and webhooks. Audit, offline webhook tests and safe safety fixes done; external test mode blocked without `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`. Remaining policy decisions are listed in `ZKR_CHECKOUT_SAFETY_REPORT.md`.
3. **Stage D** — storefront review: search, filter, sort, cart, checkout,
   account, order history, empty/loading/error states, mobile layout.
4. **Stage E** — review submission, moderation, purchase verification.
5. **Stage F** — admin sections beyond products, orders and customers.
6. **Stage G** — design-system pass.
7. **Stage H** — browser tests, dependency audit, release report.

---

## Known blockers and risks

- **No Stripe keys.** Checkout and real webhook delivery are unverified; only offline signed webhook handling is tested.
- **No Resend key.** Verification and reset emails cannot be sent.
- **No OAuth credentials.** Google and GitHub sign-in stay disabled.
- **One branch only.** Local work runs against the `production` branch data.
  Create a Neon branch before risky data work.
- **Direct host IPv6 is unreachable here.** The first Prisma CLI call can fail
  with `P1001`; retry it.
- **Compute suspends when idle.** Start the endpoint or retry the connection.
- **Rate limits without Redis are per process.**
- **Legacy email rows** may still have uppercase addresses.

---

## Exact next actions

```bash
# Load the local environment (gitignored)
set -a; . ./.env.local; set +a

npm run db:status      # expect "Database schema is up to date!"
npm run test:db
npm test
npm run lint
npx tsc --noEmit
npm run build
npm run dev
```

Then continue with Stage B: exercise registration, verification, login,
password reset and suspension against the real database. Stripe work needs
test keys and `stripe listen --forward-to localhost:3000/api/webhooks/stripe`.
