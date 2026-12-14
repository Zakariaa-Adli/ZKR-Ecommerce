# ZKR Ecommerce — Progress

**Updated:** 2026-12-14
**Branch:** `master`
**Latest verified commit:** `9387bdd`
**Remote:** `origin/master` — pushed and verified (`git status -sb` shows no ahead/behind)

---

## Current state

The security and data foundations are in place. The app is **not production
ready yet**: no database is connected, no migration has been applied, and the
production build cannot finish without `DATABASE_URL`.

---

## Completed milestones

| # | Commit | Milestone |
| - | ------ | --------- |
| 1 | `f188576` | Authentication, session, authorization, cart and seed hardening |
| 2 | `cc6cf52` | Baseline Prisma migration, Neon URL support, environment validation |
| 3 | `15f14c3` | Session revocation after password change/reset, resend verification |
| 4 | `e57a813` | Payment-safe checkout, idempotent webhooks, atomic stock, stock release |
| 5 | `9387bdd` | Live store figures instead of invented trust signals |

### 1. Security foundation

- Credentials login rejects unverified, suspended and deleted accounts.
- Email is normalized on login, registration and password reset.
- JWT role/status refresh from the database (at most every 60 seconds).
- Shared permission matrix (`src/lib/permissions.ts`) used by middleware,
  layout, sidebar and server actions.
- `analytics:read` separates revenue analytics from `EMPLOYEE` read access.
- Admin write controls are hidden from read-only roles.
- Cart item update/delete are scoped to the authenticated user's cart.
- Seed requires explicit configuration; it never promotes an existing account
  and preserves the catalog unless `SEED_RESET_CATALOG=true` on localhost.
- Password-reset and email-verification tokens are purpose-tagged and cannot
  be used for each other.
- Login, registration, resend, forgot and reset are rate limited (Redis when
  `REDIS_URL` is set, bounded in-memory window otherwise).

### 2. Database foundation

- `prisma/migrations/20261214000000_init/migration.sql` — full initial schema.
- `prisma/migrations/20261214000100_password_changed_at/migration.sql`.
- Migrations are no longer gitignored.
- `DATABASE_URL` (pooled) plus optional `DIRECT_URL` (migrations).
- `src/lib/env.ts` + `src/instrumentation.ts` report configuration problems
  with exact variable names at server start.
- `tests/db.integration.test.ts` runs when `DATABASE_URL` is set and skips
  otherwise.

### 3. Account lifecycle

- Password change/reset stores `passwordChangedAt`.
- JWTs issued before that time are rejected.
- Password change signs the user out.
- Resend verification action and button on the login page.
- Registration reports whether the verification email was actually sent.

### 4. Checkout and payments

- Client prices are ignored; products and variants are re-read from the DB.
- Duplicate cart lines are merged; quantity must be a whole number 1–100.
- Stock decrement uses a conditional `updateMany` (`stock >= quantity`), so
  concurrent checkouts cannot oversell.
- Orders are confirmed only when Stripe reports `payment_status = paid`.
- Webhook transitions are state-guarded and idempotent.
- Expired/failed unpaid sessions release reserved stock.
- `charge.refunded` marks a paid order refunded.
- Order confirmation email is sent after payment, not at order creation.

### 5. Storefront honesty

- About page shows live product, category, delivered-order and rating counts.
- Product cards show no stars unless the product has real ratings.

---

## Validation (last run)

| Check | Result |
| ----- | ------ |
| `npm test` | 56 passed, 0 failed |
| `npm run lint` | Passed |
| `npx tsc --noEmit` | Passed |
| `DATABASE_URL=... DIRECT_URL=... npx prisma validate` | Passed |
| `npx prisma generate` | Passed |
| `git diff --check` | Passed before each commit |
| `npm run build` | Blocked — no `DATABASE_URL` in this environment |
| `npm run test:db` | Blocked — no PostgreSQL/Neon and no Docker |
| Browser/UI checks | Not performed |

---

## Pending milestones

Follow the order in the mission roadmap:

1. **Stage C remainder** — apply migrations, run real auth/database tests,
   verify OAuth with credentials.
2. **Stage D remainder** — Stripe end-to-end with test keys and webhook
   forwarding; refund/cancel policy decisions; expired-checkout cleanup.
3. **Stage E** — responsive review of storefront, loading/empty/error states,
   remove remaining demo-catalog fallbacks once the real catalog is seeded.
4. **Stage F** — real review submission (currently read-only), moderation,
   purchase verification.
5. **Stage G** — admin placeholders: categories, brands, inventory, coupons,
   reviews, pages, settings, employees, roles, logs.
6. **Stage H** — design-system pass after the flows are stable.
7. **Stage I** — browser tests for critical journeys, dependency audit,
   release report.

---

## Known blockers and risks

- **No database:** migrations are not applied. `npm run db:deploy` must run
  against Neon before the app can start.
- **No Stripe/Resend keys:** payments, webhooks and emails are untested.
- **Webhook required:** without `STRIPE_WEBHOOK_SECRET`, orders stay PENDING
  and reserved stock is never released.
- **Rate limits without Redis are per process.**
- **Password-change revocation** takes effect within the 60-second JWT refresh
  window for navigation; server actions re-read the database.
- **Legacy email rows** may still have uppercase addresses; a case-insensitive
  unique index needs a data migration.
- **Login rate limit is per email**, so an attacker can temporarily block one
  account (30 requests per 5 minutes per IP still applies).

---

## Exact next actions

```bash
# 1. Connect Neon
#    DATABASE_URL = pooled connection
#    DIRECT_URL   = direct connection
npm run db:deploy
npm run test:db

# 2. Configure secrets in .env (see .env.example)
#    AUTH_SECRET, NEXTAUTH_URL, NEXT_PUBLIC_APP_URL
#    STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, RESEND_API_KEY

# 3. Seed a local/dev database (optional)
SEED_ADMIN_EMAIL=... SEED_ADMIN_PASSWORD=... npm run db:seed

# 4. Verify
npm test
npm run lint
npx tsc --noEmit
npm run build
npm run dev
```

Then test in a browser: register → verify → login, admin permission
boundaries, checkout with a Stripe test card, and the webhook with
`stripe listen --forward-to localhost:3000/api/webhooks/stripe`.
