# ZKR Ecommerce — Handoff

**Last updated:** 2026-12-14
**Branch:** `master` (tracking `origin/master`)
**Latest commit:** `9387bdd`
**Working tree:** clean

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

## What is not complete

- No database has been connected and no migration has been applied.
- No Stripe, Resend or OAuth credentials are configured; those flows are not
  executed.
- Reviews are read-only; submission and moderation do not exist.
- Most admin sections are honest "coming soon" placeholders.
- No browser or responsive testing.
- No design-system pass.

## Files changed in this mission

| Area | Files |
| ---- | ----- |
| Auth policy | `src/lib/auth.ts`, `src/lib/auth-policy.ts`, `src/lib/authz.ts`, `src/lib/permissions.ts`, `src/lib/auth-rate-limit.ts`, `src/lib/rate-limit-core.ts`, `src/lib/request-ip.ts`, `src/lib/token-purpose.ts`, `src/types/next-auth.d.ts` |
| Auth flows | `src/services/auth.service.ts`, `src/services/user.service.ts`, `src/app/api/auth/forgot-password/route.ts`, `src/app/api/auth/reset-password/route.ts` |
| Admin | `src/app/(admin)/admin/layout.tsx`, `admin/page.tsx`, `admin/[...section]/page.tsx`, product/order/customer pages, `src/components/admin/sidebar.tsx`, `src/components/layout/profile-dropdown.tsx`, `src/services/admin-*.service.ts` |
| Cart | `src/lib/cart-ownership.ts`, `src/services/cart.service.ts` |
| Database | `prisma/schema.prisma`, `prisma/migrations/**`, `prisma/seed.ts`, `src/lib/prisma.ts`, `src/lib/env.ts`, `src/instrumentation.ts` |
| Checkout | `src/lib/order-policy.ts`, `src/services/order.service.ts`, `src/app/api/webhooks/stripe/route.ts`, `src/app/api/checkout/route.ts` |
| Storefront | `src/app/(public)/about/page.tsx`, `src/components/ecommerce/product-card.tsx` |
| Docs | `ZKR_ECOMMERCE_AUDIT.md`, `ZKR_ECOMMERCE_PHASE1_BATCH1_REPORT.md`, `ZKR_ECOMMERCE_PROGRESS.md`, `ZKR_ECOMMERCE_ENGINEERING_LOG.md`, `ZKR_ECOMMERCE_HANDOFF.md`, `ZKR_ECOMMERCE_FINAL_REPORT.md` |
| Tests | `tests/security.test.ts`, `tests/db.integration.test.ts` |

## Verify the project

```bash
npm install
npm test          # 56 unit tests, no database needed
npm run lint
npx tsc --noEmit
DATABASE_URL=postgresql://u:p@localhost:5432/db \
DIRECT_URL=postgresql://u:p@localhost:5432/db \
  npx prisma validate
```

With a real database:

```bash
npm run db:deploy
npm run test:db
npm run build
npm run dev
```

## Blockers

- `DATABASE_URL` and `DIRECT_URL` are not configured.
- No PostgreSQL server or Docker on this machine.
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RESEND_API_KEY`,
  `AUTH_SECRET` are not configured.

## Do not regress

- Do not confirm an order from `checkout.session.completed` without
  `payment_status === 'paid'`.
- Do not replace the conditional stock decrement with read-then-write.
- Do not use one token for both verification and password reset.
- Do not let the seed promote an existing account.
- Do not show a rating for a product without ratings.
