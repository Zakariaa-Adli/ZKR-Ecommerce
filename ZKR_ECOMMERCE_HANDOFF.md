# ZKR Ecommerce — Handoff

**Last updated:** 2026-12-15
**Branch:** `master` (tracking `origin/master`)
**Working tree:** user logo changes (`public/logo.png` deletion and `public/ZKR-Monochrome White.jpg`) stay uncommitted; do not touch them

---

## What is complete

1. Security hardening: credentials login enforces verification/status,
   database role refresh, permission matrix, admin page and action guards,
   analytics boundary for `EMPLOYEE`, cart ownership scoping.
2. Database foundation: two versioned migrations, Neon pooled/direct URLs,
   environment validation, safe seed, database smoke tests.
3. Account lifecycle: `passwordChangedAt` session revocation, sign-out after
   password change, resend verification.
4. Checkout: server-side repricing, quantity validation and line merging,
   atomic stock guards, paid-only order confirmation, idempotent webhook,
   stock release on expired sessions, refund handling.
5. Storefront: live about-page figures, no default fake ratings.
6. **Neon connected.** Migrations applied to the real `production` branch,
   drift empty, data intact, production build passes, database-backed pages
   render live data.
7. **Route fixes and auth tests.** Unknown product slugs return a real 404.
   Unknown sort values fall back to newest. Prisma retries transient
   pre-execution connection errors on cold starts. Four real-database auth
   tests run with `npm run test:auth`.
8. **Auth lifecycle over HTTP.** `npm run test:auth:http` starts the production
   server and verifies registration, email verification, logout, forgot/reset
   password, token purpose, old/new password and session revocation over real
   HTTP with a temporary account that is deleted afterwards.
9. **Stripe audit and offline webhook tests.** External Stripe testing is
   blocked without keys. `npm run test:stripe:offline` verifies signed webhook
   handling, idempotency, stock release and refund state on the real database
   with a test-only signing secret and temporary rows. Gaps are listed in
   `ZKR_STRIPE_INTEGRATION_REPORT.md`.
10. **Checkout safety hardening.** Definitive Stripe session-creation failures
    release stock once; uncertain failures stay reserved. Paid orders cannot
    be cancelled through `cancelOrder`; unpaid cancellation restores product
    and variant stock once. `/checkout/success` only confirms the owner's
    database-paid order. Partial refunds are not recorded as full refunds.
    See `ZKR_CHECKOUT_SAFETY_REPORT.md`.

## What is not complete

- Stripe, Resend and OAuth are not configured; those flows are not executed.
- Reviews are read-only; submission and moderation do not exist.
- Most admin sections are honest "coming soon" placeholders.
- No browser or responsive testing.
- No design-system pass.

## Current database state

| Item | Value |
| ---- | ----- |
| Neon project | `ZKR-Ecommerce` / `holy-shadow-24489112` |
| Branch | `production` / `br-fragrant-fog-at5qes90` |
| Endpoint | `ep-late-dust-atqusmju` (suspends when idle) |
| Database | `neondb`, PostgreSQL 18.7 |
| Migrations | `20261214000000_init`, `20261214000100_password_changed_at` — both applied |
| Drift | None |
| Data | 3 users, 32 products, 13 categories, 3 pages, 0 orders |

The live database originally recorded a single migration named
`20260621095157_init` from a gitignored era. That one row was aligned to the
repo baseline after measuring the drift (only `users.passwordChangedAt` was
missing). See `ZKR_NEON_CONNECTION_REPORT.md`.

## Local environment

`.env.local` exists and is gitignored. It holds the pooled and direct Neon
URLs, `NEXTAUTH_URL`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_APP_NAME` and a
generated `AUTH_SECRET` / `NEXTAUTH_SECRET`.

**Do not add `NODE_ENV` to `.env.local`.** It overrides the value Next.js sets
for `next build` and breaks prerendering with
`Cannot read properties of null (reading 'useContext')`.

Load it in a shell with:

```bash
set -a; . ./.env.local; set +a
```

## Verify the project

```bash
npm install
npm test            # 56 unit tests, no database needed
npm run lint
npx tsc --noEmit
set -a; . ./.env.local; set +a
npm run db:status   # expect "Database schema is up to date!"
npm run test:db     # 2 tests against the real Neon database
npm run test:auth   # 4 tests against the real Neon database
npm run build       # required before the HTTP test
npm run test:auth:http # starts production server, full HTTP auth lifecycle
npm run test:stripe:offline # starts production server, local signed webhooks
npm run test:orders # cancellation and stock recovery against the real database

npm run dev
```

## Verified over HTTP

Credentials login through NextAuth was tested on a production server against
the real database: valid credentials create a session, while a wrong password,
an unverified account and a suspended account all fail with
`CredentialsSignin` and no session.

The full auth lifecycle is covered by `npm run test:auth:http`: valid,
duplicate and invalid registration; password hash persistence; verification
token purpose, valid, unknown, expired and reused tokens; NextAuth logout;
forgot-password non-enumeration; reset token purpose, unknown, expired, weak
and reused rejection; password change; old password rejected and new password
accepted; and session revocation after a reset. Email delivery is not
configured, so no email is sent; token creation and the delivery boundary are
verified.

## Blockers

- `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`,
  `RESEND_API_KEY`, `GOOGLE_*`, `GITHUB_*` are not configured.
- Before enabling live checkout, decide the remaining policies and reconciliation
  design in `ZKR_CHECKOUT_SAFETY_REPORT.md` (uncertain session outcomes,
  missing webhook, partial-refund schema and stock/refund policy).
- The direct Neon host is unreachable over IPv6 from this machine. The first
  Prisma CLI call can fail with `P1001`; retry it.
- Only one Neon branch exists, so local work uses production data.

## Do not regress

- Do not confirm an order from `checkout.session.completed` without
  `payment_status === 'paid'`.
- Do not replace the conditional stock decrement with read-then-write.
- Do not use one token for both verification and password reset.
- Do not rely on JWT `iat` for password-change revocation. NextAuth rewrites
  `iat` when it re-encodes the JWT on session reads; use the `sessionIssuedAt`
  claim set at sign-in. Revocation is picked up at the next database refresh
  (within 60 seconds).
- Do not let the seed promote an existing account.
- Do not show a rating for a product without ratings.
- Do not run `prisma db push`, `migrate reset` or manual DDL against the
  `production` branch.
- Do not add a `loading.tsx` above `products/[slug]`; it turns the 404 into a
  200. The listing loading UI lives in `products/(browse)/loading.tsx`.
- Do not retry errors that can arrive after a write reached the server
  (`P1017`, closed socket). Only pre-execution errors are retried.
- Do not commit `.env.local` or any connection string.

## `.agents/`

`.agents/mcp.json` (public MCP URL only) and `.agents/skills/` (seven official
Neon skill documents) are committed so a fresh clone keeps the same agent
setup. They contain no credentials. The user-level
`C:\Users\admin\.agents\mcp.json` is outside the repo and is not touched.

## Next steps

1. Stage B is complete over HTTP. Configure Resend before verifying real email delivery.
2. Stage C: Stripe test mode once keys exist. Decide the stock-release policy
   for a missing webhook and fix the audit gaps in `ZKR_STRIPE_INTEGRATION_REPORT.md`.
3. Stage D: storefront review of search, filter, sort, cart, checkout,
   account, order history and mobile layout.
