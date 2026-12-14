# ZKR Ecommerce — Progress

**Updated:** 2026-12-14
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
| 7 | this commit | Neon connection, migration reconciliation, real database verification |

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

---

## Validation (last run)

| Check | Result |
| ----- | ------ |
| `npm test` | 56 passed, 0 failed |
| `npm run test:db` | 2 passed, 0 failed (real Neon) |
| `npm run lint` | Passed |
| `npx tsc --noEmit` | Passed |
| `npm run build` | Passed, 47 routes |
| `prisma migrate status` | Up to date |
| `prisma migrate diff` | Empty |
| Route smoke test (`/`, `/products`, `/about`, `/categories`, `/sitemap.xml`, `/login`, `/cart`, `/track-order`) | All HTTP 200 |
| Browser interaction | Not performed |
| Stripe / Resend / OAuth | Not tested, no credentials |

---

## Remaining roadmap

1. **Stage B** — authentication flows against the real database: register,
   verify, login, logout, forgot/reset, password change, suspension. Email
   steps stay blocked without `RESEND_API_KEY`.
2. **Stage C** — Stripe test-mode checkout and webhooks. Blocked without keys.
   Decide the stock-release policy for a missing webhook.
3. **Stage D** — storefront review: search, filter, sort, cart, checkout,
   account, order history, empty/loading/error states, mobile layout.
4. **Stage E** — review submission, moderation, purchase verification.
5. **Stage F** — admin sections beyond products, orders and customers.
6. **Stage G** — design-system pass.
7. **Stage H** — browser tests, dependency audit, release report.

---

## Known blockers and risks

- **No Stripe keys.** Checkout and webhook behaviour is code-reviewed only.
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
