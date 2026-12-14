# ZKR Ecommerce — Phase 1 / Batch 1 Report

**Scope:** Security & identity hardening only (authentication, authorization, cart ownership, demo credentials, focused tests).

**Date:** 2026-12-14

---

## 1. Git state

| Item | Value |
| --- | --- |
| Branch | `master` |
| Starting HEAD | `95c0ff4a8476cc19156604d6fbe905f1bb746890` |
| Final HEAD | `95c0ff4a8476cc19156604d6fbe905f1bb746890` |
| Commits made | None |
| Working tree at start | Clean except untracked `ZKR_ECOMMERCE_AUDIT.md` |
| Working tree at end | 22 modified files, 5 new files, plus the pre-existing audit file |

No repository reset, checkout, commit, push, migration, seed run or database command was performed.

---

## 2. Files changed

### Modified (22)

- `.env.example`
- `Readme.md`
- `package.json`
- `prisma/seed.ts`
- `src/app/(admin)/admin/customers/[id]/page.tsx`
- `src/app/(admin)/admin/customers/page.tsx`
- `src/app/(admin)/admin/layout.tsx`
- `src/app/(admin)/admin/products/[id]/edit/page.tsx`
- `src/app/(admin)/admin/products/new/page.tsx`
- `src/app/(auth)/login/login-form.tsx`
- `src/app/(auth)/login/page.tsx`
- `src/app/api/auth/forgot-password/route.ts`
- `src/components/admin/sidebar.tsx`
- `src/components/layout/profile-dropdown.tsx`
- `src/lib/auth.ts`
- `src/middleware.ts`
- `src/services/admin-order.service.ts`
- `src/services/admin-product.service.ts`
- `src/services/admin-user.service.ts`
- `src/services/auth.service.ts`
- `src/services/cart.service.ts`
- `src/types/next-auth.d.ts`

### New (5)

- `src/lib/permissions.ts` — shared role/permission matrix
- `src/lib/auth-policy.ts` — pure login/session policy helpers
- `src/lib/cart-ownership.ts` — ownership-scoped cart mutations
- `src/lib/authz.ts` — database-backed authorization helpers
- `tests/security.test.ts` — focused security tests

### Pre-existing, not modified in this batch

- `ZKR_ECOMMERCE_AUDIT.md` (Phase 0 output, still untracked)

---

## 3. Security issues fixed

### 3.1 Credentials login

`src/lib/auth.ts` now:

- Normalizes the submitted email before lookup.
- Compares the password first, so account-state failures are not distinguishable from a wrong password by timing.
- Rejects accounts that are unverified, suspended, deleted or have no password.
- Updates `lastLoginAt` on successful login (best effort; a logging failure does not block login).
- Returns the normalized role and `twoFactorEnabled` flag.

The decision logic lives in `src/lib/auth-policy.ts` (`getLoginRejectionReason`) so it is testable without a database.

### 3.2 Role changes and stale JWTs

- The JWT callback refreshes `role`, `status` and `deletedAt` from the database at most every 60 seconds.
- A missing, deleted or suspended account marks the token `invalid`.
- The session callback returns no user for an invalid token, so server checks treat the session as signed out.
- Admin server actions use `requirePermission()` from `src/lib/authz.ts`, which always reads the current database record. A role change therefore applies immediately to admin actions, not after the 30-day JWT lifetime.

### 3.3 Authorization model

`src/lib/permissions.ts` defines one matrix used by middleware, server actions and client navigation:

| Role | Permissions |
| --- | --- |
| `CUSTOMER` | none |
| `EMPLOYEE` | `admin:access`, `catalog:read`, `orders:read` |
| `MANAGER` | employee reads + `catalog:write`, `orders:write`, `customers:read` |
| `ADMIN` | manager permissions + `users:manage` |
| `SUPER_ADMIN` | all permissions + `roles:manage` |

Applied in:

- `src/middleware.ts` — admin/customer route protection, invalid-token handling.
- `src/app/(admin)/admin/layout.tsx` — database-backed admin gate.
- `src/components/admin/sidebar.tsx` — navigation filtered by permission.
- `src/components/layout/profile-dropdown.tsx` — admin link uses `canAccessAdmin`.
- `src/services/admin-product.service.ts`, `admin-order.service.ts`, `admin-user.service.ts` — replaced local `requireAdmin()` with `requirePermission(...)`.
- `src/app/(admin)/admin/products/new/page.tsx` and `[id]/edit/page.tsx` — write-permission page guards.
- `src/app/(admin)/admin/customers/page.tsx` and `[id]/page.tsx` — customer-read page guards.

### 3.4 Role escalation

- `registerSchema` and `updateProfileSchema` strip unknown fields, including `role`. Tests confirm this.
- No role-update endpoint or admin role-management page exists in the current codebase, so there is no path for a normal admin to promote themselves.
- `normalizeRole()` downgrades unknown or missing roles to `CUSTOMER`.
- The seed no longer creates a privileged account unless explicitly configured.

### 3.5 OAuth

- NextAuth v4 is retained; no provider migration.
- Google/GitHub providers are registered only when both the client ID and client secret are set.
- The login page passes provider flags to the form, and OAuth buttons are hidden when a provider is not configured.
- `AUTH_SECRET` is wired explicitly, with `NEXTAUTH_SECRET` as a fallback.

### 3.6 Middleware

- `AUTH_SECRET || NEXTAUTH_SECRET` is used consistently.
- Invalid tokens are treated as signed out.
- The logged-in redirect for `/login` and `/register` now works; previously the public-path early return made it dead code.
- `/` matches only the homepage, not every path as a prefix.
- Missing secret on an auth page renders the page instead of throwing in middleware.

### 3.7 Email normalization

Normalization is applied in:

- Credentials `authorize`.
- `registerUser`.
- `forgotPassword` server action.
- `/api/auth/forgot-password` route.

### 3.8 Authentication behavior before/after

| Area | Before | After |
| --- | --- | --- |
| Unverified credentials login | Allowed | Rejected |
| Suspended account login | Allowed with correct password | Rejected |
| Soft-deleted account login | Allowed with correct password | Rejected |
| Email case/whitespace | Raw lookup | Trimmed and lowercased |
| Role change | JWT role fixed for up to 30 days | DB refresh at most every 60s; admin actions read DB immediately |
| Admin authorization | Session role in middleware/services | Shared matrix + DB-backed `requirePermission` |
| `EMPLOYEE` admin access | Denied by middleware | Read-only admin access (`catalog:read`, `orders:read`) |
| OAuth buttons | Always shown | Shown only when provider is configured |
| Demo credentials | Published in README | Removed; seed is env-gated |
| Invalid/deleted session | JWT remained usable | Token marked invalid; session user cleared |

---

## 4. Cart ownership verification

### Finding

`src/services/cart.service.ts` previously mutated cart items by raw client-provided item ID:

- `updateCartItem(itemId, quantity)` used `prisma.cartItem.update({ where: { id: itemId } })`.
- `removeCartItem(itemId)` used `prisma.cartItem.delete({ where: { id: itemId } })`.

Any authenticated user who knew or guessed another user's cart item ID could modify or delete it.

### Decision

The service is not used by the storefront. The live cart is the Zustand/localStorage store. The service is retained for a possible future server cart, but it remains disconnected from the storefront. No second cart architecture was introduced.

### Fix

`src/lib/cart-ownership.ts` scopes every mutation through the authenticated user's cart:

```ts
where: {
  id: itemId,
  cart: { userId },
}
```

- Updates use `updateMany`.
- Deletes use `deleteMany`.
- A zero affected-row count returns `{ success: false, error: 'Cart item not found' }` instead of revealing whether the item exists.
- `updateCartItem` and `removeCartItem` call these helpers with `session.user.id`.

`clearCart`, `applyCoupon`, `removeCoupon` and `addToCart` were already scoped by the authenticated user's cart and were not changed.

### Tests

`tests/security.test.ts` uses a fake `CartItemStore` to verify:

- User A can update their own item.
- User B cannot update User A's item.
- User B cannot remove User A's item.
- Quantity `0` removes only an owned item.
- The generated `where` clause includes `cart.userId`.

---

## 5. Demo credentials and seed

- Removed the published demo credentials table from `Readme.md`.
- Removed the hardcoded demo passwords from `prisma/seed.ts`.
- Admin creation now requires `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD`.
- Demo customer/viewer creation now requires `SEED_DEMO_USERS=true` and `SEED_DEMO_PASSWORD`.
- The seed refuses to run when `NODE_ENV=production`.
- Re-running the seed with configured values rotates the seeded passwords.
- The seed does not print passwords or the configured admin email.
- `.env.example` documents the new variables with empty values.
- The seed was **not** executed against any database.

The seed still performs destructive catalog cleanup (`deleteMany` on products, categories, brands, coupons and pages). That behavior was not changed in this batch.

---

## 6. Tests created and results

**Command:** `npm test`

**Runner:** Node's built-in test runner via the already-installed `tsx`. No new test framework or dependency was added.

**Result:** 26 tests, 26 passed, 0 failed.

Coverage:

- Email normalization.
- Unknown account rejection.
- Account without a password rejection.
- Unverified account rejection.
- Suspended account rejection.
- Soft-deleted account rejection.
- Active verified account acceptance.
- Role change reflected by session identity.
- Suspended, deleted and missing users invalidate the session.
- Missing status treated as active.
- Unknown role downgraded to `CUSTOMER`.
- Customer denied admin access.
- Employee read-only permissions.
- Manager write/customer permissions without user management.
- Admin user management without role management.
- Super-admin role management.
- Registration and profile input cannot set `role`.
- Cart ownership: own update, cross-user update denial, cross-user removal denial, quantity-zero removal.
- `401`/`403`/`404` authorization error status codes.

These are unit tests of the exact policy and ownership helpers used by the application. They do not start Next.js or connect to a database.

---

## 7. Build, lint and TypeScript results

| Check | Result |
| --- | --- |
| `npm run lint` | **PASS** — no ESLint warnings or errors |
| `npx tsc --noEmit` | **PASS** |
| `git diff --check` | **PASS** — no whitespace errors |
| `npm run build` | **FAIL at page-data collection** |

### Build failure

The production build compiles successfully and passes lint/type checking, then fails while collecting page data:

```text
PrismaClientConstructorValidationError: Invalid value undefined for datasource "db"
provided to PrismaClient constructor.
...
Failed to collect page data for /api/auth/[...nextauth]
```

Root cause: no `.env`/`DATABASE_URL` is present in this environment. The same class of failure existed in the Phase 0 baseline (then at `/sitemap.xml`). It is an environment limitation, not a regression from this batch. No database configuration was added because that is outside this batch's scope.

---

## 8. Remaining vulnerabilities and limitations

1. **No end-to-end auth tests.** The policy helpers are tested, but the full NextAuth `authorize` → JWT → session flow was not executed against a live database.
2. **Password reset/change does not revoke existing JWTs.** A user with an active JWT remains signed in after a password change or reset until the token expires. Fixing this needs a `passwordChangedAt` or `tokenVersion` field and a migration.
3. **No rate limiting on login, registration or password reset.** Only the product search route uses the existing rate-limit helper. Credential stuffing and reset-email abuse are still possible.
4. **No resend-verification flow.** If the verification email fails (for example, `RESEND_API_KEY` is missing), the account is created unverified and the user cannot sign in. Registration still returns success.
5. **Legacy email casing.** New writes are normalized, but existing rows with uppercase or whitespace-padded emails are not migrated. A case-insensitive unique index and data normalization need a migration.
6. **OAuth email verification is provider-trusted.** The credentials path enforces `emailVerified`; OAuth accounts rely on the provider's email verification.
7. **`rememberMe` is still ignored.** The JWT lifetime remains 30 days regardless of the checkbox.
8. **Some admin write controls remain visible to `EMPLOYEE`.** Order-status controls and product delete buttons are rendered, but the server actions reject them with `403`. Page guards were added for product create/edit and customer pages.
9. **`EMPLOYEE` can view the admin dashboard/analytics summary.** This is read-only, but it may expose revenue or customer counts that should be manager-only.
10. **`getCurrentUserProfile` selects the password hash server-side.** It is not passed to the client form, but the query should be minimized.
11. **Admin authorization adds a database read per action.** This is intentional for freshness, but it increases latency and database load.
12. **Middleware still trusts the JWT for page routing.** Database checks exist in the admin layout and server actions; any future admin page that queries data directly must add its own `requirePermission` or page guard.
13. **Seed remains destructive for catalog data.** It deletes products, categories, brands, coupons and pages before reseeding. It was not run.
14. **Seed admin upsert can promote an existing account** whose email matches `SEED_ADMIN_EMAIL`. This requires an explicit environment configuration and is documented, but it is still a privileged operation.

---

## 9. Deferred changes requiring database migrations or broader decisions

- Add a dedicated `VIEWER` role if the product needs it. The current schema has no `VIEWER`; `EMPLOYEE` is used as the read-only role.
- Add `passwordChangedAt` or `tokenVersion` to invalidate existing JWTs after password reset/change.
- Add a case-insensitive email index and normalize existing email data.
- Add an audit log for role changes and privileged admin actions.
- Add a persistent or Redis-backed rate-limit policy for login, registration and password reset.
- Add a SUPER_ADMIN role-management UI/API. The `roles:manage` permission exists, but no page or action currently uses it.
- Decide whether `EMPLOYEE` should see dashboard revenue/analytics, or only product/order read views.

These were not implemented because they require a schema migration, a new data store, or a broader product decision.

---

## 10. Blockers and limitations

- No `.env`, `DATABASE_URL`, database or migrations are available. The seed and integration tests could not be run.
- No Resend or Stripe credentials are configured. Email and payment flows were not executed.
- The production build cannot complete page-data collection without a database URL. Compilation, lint and TypeScript checks pass.
- No browser or visual verification was performed. The login page, admin sidebar and page guards were checked by type/lint/build compilation only.
- No commit or push was made, per the batch instructions.

---

## 11. Scope confirmation

Completed within the requested boundaries:

- No Neon configuration.
- No Prisma schema change.
- No migration or database command.
- No seed execution.
- No Stripe checkout or webhook change.
- No product functionality change.
- No frontend redesign.
- No unrelated dependency upgrade.
- No NextAuth replacement.
- No feature deletion without proof of non-use.
- No commit or push.

**Status:** Batch 1 implementation is complete and awaiting review. Phase 2 has not been started.
