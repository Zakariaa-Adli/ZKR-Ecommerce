# ZKR Ecommerce — Progress Report

**Date:** 2026-12-14
**Branch:** `master`

## 1. Overall status

**Current project state:** Security and database foundations are implemented
and pushed. The application still cannot run against real data because no
PostgreSQL database is connected in this environment.

**Completed milestones:**
- Security hardening: login account-state checks, JWT role refresh,
  permission matrix, admin guards, analytics boundary, cart ownership.
- Database foundation: two versioned migrations, Neon URL support,
  environment validation, safe seed, database smoke tests.
- Account lifecycle: session revocation after password change/reset,
  resend verification.
- Checkout and payments: server-side repricing, quantity limits, atomic
  stock, paid-only confirmation, idempotent webhooks, stock release, refunds.
- Storefront honesty: live about-page figures, no fake default ratings.

**Remaining work:** apply migrations, test with Neon/Stripe/Resend, review
submission, admin sections, browser tests, design-system pass.

**Production readiness:** Not ready. Code quality checks pass, but no runtime
flow (login, checkout, email) has been executed against real services.

## 2. What changed

**Main features implemented:**
- Permission-based admin access with a shared matrix.
- Password reset and email verification use separate token purposes.
- Resend verification flow.
- Password changes invalidate existing sessions.
- Checkout validates cart lines, reprices from the database and reserves stock
  atomically.

**Security fixes:**
- Unverified, suspended and deleted accounts cannot log in.
- Role changes apply within 60 seconds; admin actions read the role from the
  database immediately.
- `EMPLOYEE` cannot read revenue analytics or see write controls.
- Cart item update/delete are scoped to the owner's cart.
- Cross-purpose token use is rejected; reset passwords follow the password
  policy.
- Login, registration, resend, forgot and reset are rate limited.
- Seed never publishes credentials, never promotes an existing account and
  does not delete catalog data unless explicitly allowed on localhost.
- Webhook verifies payment status before confirming an order.

**Database/backend:**
- `prisma/migrations/20261214000000_init/migration.sql` (full schema).
- `prisma/migrations/20261214000100_password_changed_at/migration.sql`.
- Migrations are tracked in Git.
- `DATABASE_URL` (pooled) + `DIRECT_URL` (migrations).
- Startup environment validation with exact variable names.
- Database integration tests that skip without `DATABASE_URL`.

**Frontend/UI:**
- About page uses live catalog counts.
- Product cards show no rating without real reviews.
- Admin sidebar and product/order controls respect permissions.
- Login page has a resend-verification action.
- Password change signs the user out with a clear message.

**Important files changed:**
- `src/lib/auth.ts`, `src/lib/auth-policy.ts`, `src/lib/authz.ts`,
  `src/lib/permissions.ts`, `src/lib/auth-rate-limit.ts`,
  `src/lib/token-purpose.ts`, `src/lib/order-policy.ts`,
  `src/lib/cart-ownership.ts`, `src/lib/env.ts`
- `src/services/auth.service.ts`, `src/services/order.service.ts`,
  `src/services/user.service.ts`, `src/services/admin-*.service.ts`
- `src/app/api/auth/forgot-password/route.ts`,
  `src/app/api/auth/reset-password/route.ts`,
  `src/app/api/webhooks/stripe/route.ts`
- `prisma/schema.prisma`, `prisma/migrations/**`, `prisma/seed.ts`
- `tests/security.test.ts`, `tests/db.integration.test.ts`
- Project docs: `ZKR_ECOMMERCE_PROGRESS.md`,
  `ZKR_ECOMMERCE_ENGINEERING_LOG.md`, `ZKR_ECOMMERCE_HANDOFF.md`

## 3. Git and progress saved

**Branch:** `master`

**Latest commit:** `9387bdd` — fix(storefront): show live store figures
instead of invented ones

**Commits pushed:**
- `f188576` fix(security): harden authentication, sessions and admin
  authorization
- `cc6cf52` feat(database): add baseline migrations and environment validation
- `15f14c3` fix(auth): revoke sessions after password changes
- `e57a813` fix(checkout): make order payment and stock handling safe
- `9387bdd` fix(storefront): show live store figures instead of invented ones

**Remote verification:** `git push origin master` reported
`95c0ff4..9387bdd master -> master`. `git status -sb` showed
`## master...origin/master` with no ahead/behind.

**Uncommitted changes:** only this report and the three project-knowledge
documents at the time of writing; they are committed with this report.

## 4. Validation

**Tests:** `npm test` — 56 passed, 0 failed. These are unit tests of pure
policy helpers; they do not start Next.js or connect to a database.

**Lint:** `npm run lint` — passed, no warnings or errors.

**TypeScript:** `npx tsc --noEmit` — passed.

**Prisma:** `prisma validate` passed with `DATABASE_URL` and `DIRECT_URL` set.
`prisma generate` passed.

**Production build:** Not successful. With placeholder database URLs the build
compiled and generated 47 static pages, then failed while exporting `/about`
and `/sitemap.xml` because `localhost:5432` was unreachable. Without any
`DATABASE_URL`, it fails earlier with the Prisma datasource error. The cause is
the missing database, not a type or lint error.

**Browser tests:** Not run.

**Database/integration tests:** Not run. `npm run test:db` skips when
`DATABASE_URL` is absent. No PostgreSQL server or Docker exists on this
machine.

**Migrations:** Created and reviewed, but not applied.

**Not tested at all:** real login, email delivery, Stripe checkout, webhook
delivery, admin pages in a browser, responsive layout.

## 5. Remaining risks and blockers

**Critical:**
- Migrations have never run. The app cannot start successfully until
  `npm run db:deploy` runs against a real database.
- Stripe webhook must be configured before checkout is enabled. Without it,
  orders stay `PENDING` and reserved stock is never released.
- No end-to-end payment test. The new paid-only and idempotent webhook logic
  is type-checked and unit-tested, but not executed against Stripe.

**High:**
- No database, Stripe, Resend or OAuth credentials are configured.
- Reviews can be read but not submitted; the product page has no review form.
- Most admin sections (categories, brands, inventory, coupons, reviews, pages,
  settings, employees, roles, logs) are placeholders.
- No browser or responsive verification of any UI change.

**Medium:**
- Rate limiting without Redis is per process, not shared across instances.
- Password-change revocation for navigation depends on the 60-second JWT
  refresh; server actions use the database immediately.
- Login rate limiting is per email, so one account can be temporarily locked
  by an attacker (an IP limit also applies).
- Legacy users with uppercase emails are not migrated; the unique index is
  case-sensitive.
- Refund processing does not restore stock automatically.
- The storefront still uses a demo catalog as fallback content in some
  recommendation areas.

**External requirements:** Neon PostgreSQL, Stripe keys and webhook secret,
Resend API key and verified sender, a strong `AUTH_SECRET`, and optionally
Google/GitHub OAuth credentials.

## 6. Next actions

1. Create a Neon project and set `DATABASE_URL` (pooled) and `DIRECT_URL`
   (direct).
2. Run `npm run db:deploy`, then `npm run test:db`.
3. Set `AUTH_SECRET`, `NEXTAUTH_URL`, `NEXT_PUBLIC_APP_URL`.
4. Configure Stripe test keys and forward webhooks locally:
   `stripe listen --forward-to localhost:3000/api/webhooks/stripe`.
5. Configure Resend and test verification, resend and reset emails.
6. Run `npm run build` with the real database.
7. Test critical journeys in a browser: register/verify/login, role
   boundaries, checkout with a test card, webhook confirmation, refund.
8. Implement real review submission and moderation.
9. Build the remaining admin sections.
10. Run the design-system and accessibility pass.

## 7. Instructions for the next session

- Read `ZKR_ECOMMERCE_PROGRESS.md`, `ZKR_ECOMMERCE_ENGINEERING_LOG.md` and
  `ZKR_ECOMMERCE_HANDOFF.md` first.
- Verify the working tree and `git log` before editing; do not reset history.
- The permission matrix in `src/lib/permissions.ts` is the single source of
  truth. Add a permission there before using it.
- Admin server actions must call `requirePermission`; pages need their own
  guard because middleware only checks the JWT.
- Never trust client prices, quantities or payment status.
- Keep the conditional stock decrement and the webhook state guards.
- Use `verify-` and `reset-` token prefixes; never accept one where the other
  belongs.
- Run `npm test`, `npm run lint` and `npx tsc --noEmit` after changes.
- A passing build does not prove payment, email or auth behaviour. Say what
  was actually executed.

## 8. User action required

- Provide Neon PostgreSQL credentials (pooled and direct connection strings).
- Provide Stripe test keys and a webhook signing secret.
- Provide a Resend API key and a verified sender address.
- Set a strong `AUTH_SECRET` and the public site URL.
- Optionally provide Google and GitHub OAuth credentials.
- Approve the stock/refund policy: refunds currently do not restore stock.
- Review and approve the permission table, especially whether `MANAGER`
  should see revenue analytics.
