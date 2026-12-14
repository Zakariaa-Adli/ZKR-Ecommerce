# ZKR E-Commerce — Technical & Design Audit (Phase 0)

**Repository:** https://github.com/Zakariaa-Adli/ZKR-Ecommerce.git
**Audited commit:** `95c0ff4a8476cc19156604d6fbe905f1bb746890` (`screens`, 2026-08-05)
**Branch:** `master` (tracks `origin/master`, working tree clean before and after this audit)
**Audit date:** 2026-12-14
**Mode:** Assessment only. No application source, schema, dependency, environment or lockfile was changed. The only new file is this report.

> Note on credentials: this report refers to demo accounts and default passwords **by location, not by value**. No secret values are printed here.

---

## 0. Scope, method and limits

### What was inspected

- Full file tree (~130 source files) under `src/`, `prisma/`, `public/`, plus config files, README and screenshots.
- Every service, API route, auth/Auth config, Prisma schema, seed script, store, middleware and the major pages/components.
- Git metadata, installed dependency versions, environment-file presence (names only), migrations folder, test tooling.
- Safe checks: `npm run lint`, `npx tsc --noEmit`, `npm run build`, `npm audit`, image asset sizes.

### What could NOT be verified (and why)

| Area | Status | Reason |
|---|---|---|
| Live database connection / real rows | NOT VERIFIED | No `.env` / `.env.local` exists in the workspace. No DB commands were run, by instruction. |
| Neon / production connection | NOT VERIFIED | No connection string present; production must not be touched. |
| Stripe checkout, webhook, refunds | NOT VERIFIED (code-reviewed only) | No `STRIPE_*` env vars; real payment must not be triggered. |
| Resend / transactional email | NOT VERIFIED (code-reviewed only) | No `RESEND_API_KEY`. |
| Runtime browser review (desktop/tablet/mobile) | BLOCKED | App cannot boot without `DATABASE_URL` (Prisma throws at import); `next build` also fails on this. Playwright is not installed and adding it would modify `package.json`. |
| Visual review | PARTIAL | Read the 7 committed screenshots in `screenshots/` (desktop only). They are **stale**: e.g. the hero shows “50K+ Happy Customers / 4.9★”, but current code at `src/app/(public)/page.tsx:96-107` computes live stats. |
| `unslop` skill / design skills | NOT AVAILABLE | `cloud_manage_skills` returned no skills and `unslop` does not exist in this environment. The frontend audit below is done from first principles. |
| Automated tests / E2E | NONE EXIST | No test script, no vitest/jest/playwright binaries or config in the repo. |

**Method note:** README claims were checked against code. Several are inaccurate (see §H.6). Screenshots were not treated as proof of current behaviour.

---

## A. Executive Summary

### Current quality

This is a **visually ambitious, feature-wide prototype with a real database model behind many screens — but it is not production-safe yet.** The storefront and admin panel are far above “template with fake data”: there are real Prisma queries, server actions with role checks, a real JWT session, real Stripe Checkout session creation, real analytics SQL, and honest empty states. That is the strongest part of the project.

The weakest parts are **money and identity integrity**. An order is created (and stock decremented) *before* payment; an abandoned or failed payment leaves a permanent unpaid stock leak and an order in history. Cart mutations trust a client-supplied cart-item ID (IDOR). Email verification is cosmetic because login never checks it, and suspended/deleted accounts can still sign in. There are no migrations, no tests, no rate limiting on auth, and the dependency tree carries critical advisories (including a Next.js RCE advisory range).

### Technical maturity

| Dimension | Level | Comment |
|---|---|---|
| Architecture | Medium | Clear App Router + services split, but two carts, two password-reset paths, dead services, and placeholder admin sections. |
| Data layer | Medium-low | Rich schema, but no migrations, no `directUrl`, destructive seed, nullable-unique pitfalls, duplicated rating models. |
| Auth & security | Low-medium | Correct bcrypt/JWT basics and server-side role re-checks; missing verification gate, revocation, lockout, rate limits, headers, 2FA. |
| Commerce correctness | Low | Order/stock/payment lifecycle is not transactional with the payment provider. |
| UI/UX craft | Medium | Strong ambition; inconsistent identity (navy/blue/orange/rose), generic admin, mixed radii/spacing, some fake signals and misleading payment icons. |
| Quality gates | Low | Lint/type pass; build fails without DB/fonts; zero tests; no CI. |

### Biggest strengths

1. **Real server-side authorization in depth** for admin actions (`requireAdmin()` in three admin services) and account-scoped order/wishlist queries.
2. **Server re-pricing of cart items** in `createOrderFromItems` — client prices are never trusted (`src/services/order.service.ts:148-266`).
3. **Real analytics** — revenue, MoM deltas, 12-month chart and top products come from Prisma aggregates, not mock arrays (`src/app/(admin)/admin/page.tsx:46-130`).
4. **Zod validation** on every public form and API, plus strong password policy (`src/lib/validations.ts:5-12`).
5. **Genuine empty/error states** in most storefront pages and admin lists, and Redis cache invalidation after admin product changes.
6. **Coherent base design tokens** (navy/butterscotch/rose in `src/app/globals.css:45-122`) and a consistent component primitive layer.

### Biggest weaknesses (one line each)

1. Order and stock are committed before payment; there is no reservation, expiry, failure or refund lifecycle.
2. Confirmation page shows “Order confirmed” without checking that the session was paid.
3. Cart item update/delete has no ownership check (IDOR).
4. Email verification, account status and role changes are not enforced on the session.
5. Demo SUPER_ADMIN credentials are published in the README and created by the seed script.
6. No migrations, no DB branch strategy, no `DIRECT_URL`, destructive non-idempotent seed.
7. No rate limiting on login/register/reset/contact/track-order when Redis is absent (and Redis is optional).
8. Critical dependency advisories (Next.js, next-auth, sharp, zod, nanoid).
9. Product detail can crash when a product has ratings (wrong model/missing relation include).
10. Visual identity is split between storefront and admin, and several UI signals are false (payment methods, newsletter, “50K+” in stale shots).

---

## B. Architecture Map

### B.1 Runtime shape

```
Browser
 ├─ React Server Components (App Router pages)
 │   ├─ (public)/*        storefront, legal, account-adjacent
 │   ├─ (auth)/*          login, register, forgot/reset, verify
 │   ├─ account/*         gated by layout + middleware
 │   ├─ (admin)/admin/*   gated by layout + middleware
 │   └─ cart, checkout    client-heavy pages
 ├─ Client state: Zustand cart (localStorage), wishlist (server-synced), compare (localStorage)
 ├─ NextAuth v4 (JWT strategy, Prisma adapter)
 │   ├─ Credentials (bcrypt) + conditional Google/GitHub
 │   └─ /api/auth/[...nextauth]
 ├─ Server Actions ("use server" services) — auth, cart, orders, products, admin
 ├─ Route Handlers — /api/checkout, /api/contact, /api/products/search,
 │                    /api/auth/forgot-password, /api/auth/reset-password,
 │                    /api/webhooks/stripe
 └─ Prisma Client → PostgreSQL (expected Neon)
      ↳ optional ioredis cache/rate-limit (no-op if REDIS_URL missing)
```

### B.2 Folder map (actual)

| Path | Role | Notes |
|---|---|---|
| `src/app/(public)` | Storefront + content pages | Blog links to a route that does not exist. |
| `src/app/(auth)` | Auth screens | Login/register are client pages calling NextAuth or a server action. |
| `src/app/account` | Customer area | Layout re-checks session; orders are user-scoped. |
| `src/app/(admin)/admin` | Admin | Layout re-checks role; most sidebar entries fall into `[...section]` “coming soon”. |
| `src/app/api` | 7 route handlers | README lists 9; `/api/cart`, `/api/wishlist`, `/api/compare`, `/api/orders` do not exist. |
| `src/services` | “Use server” actions + queries | Cart, auth, order, product, category, wishlist, user, 3 admin services. |
| `src/lib` | Infra | auth, prisma, stripe, email, redis, validations, utils, demo catalog. |
| `src/stores` | Zustand | cart (persisted), wishlist (server), compare (persisted), admin UI. |
| `prisma` | `schema.prisma`, `seed.ts` | **No `migrations/` directory** (also gitignored). |

### B.3 Key data flows

**Login**

1. `login-form.tsx` → `signIn('credentials')`.
2. `src/lib/auth.ts:66-120` validates with `loginSchema`, loads user by lowercased email, compares bcrypt hash.
3. JWT callback copies `id`, `role`, `twoFactorEnabled` into the token; session callback exposes them.
4. Middleware (`src/middleware.ts`) reads the JWT for `/account`, `/checkout`, `/admin`.
5. **No `emailVerified` check, no `status` check, no `lastLoginAt`/security-log write, no rate limit, no lockout, `rememberMe` ignored.**

**Catalog**

`HomePage` → `getFeaturedProducts/getNewArrivals/getBestSellers/getHomeStats/getFeaturedTestimonials` → Prisma (optional Redis 5-min cache). `ProductPage` → `getProductBySlug` → product + category/brand/images/variants/**ratings** and 4 same-category related products.

**Add to cart → checkout → order (the critical path)**

1. Product cards/hero/purchase panel write to `useCartStore` (localStorage). Auth is required client-side via `useRequireAuth`.
2. `/cart` and `/checkout` compute totals **client-side**; cart uses 15% tax (`src/app/cart/page.tsx:47`), checkout uses 10% (`src/app/checkout/page.tsx:85`).
3. `/checkout` POSTs items + address to `/api/checkout`.
4. `createOrderFromItems` re-reads products/variants, re-prices, validates stock, then in a Prisma transaction: creates order + items, **decrements stock**, returns order.
5. `/api/checkout` then creates a Stripe Checkout Session for `order.total`.
6. Client **clears the cart before redirect** (`src/app/checkout/page.tsx:134`).
7. If payment completes, the Stripe webhook sets `paymentStatus=PAID`, `status=CONFIRMED`, `paymentId`.
8. If the user abandons or payment fails, nothing reverts stock or cancels the order.

**Wishlist**

Server-authoritative: `WishlistSync` fetches on login, Zustand keeps an in-memory copy, mutations go through server actions scoped to the session user. Good model.

**Admin mutations**

Server action → `requireAdmin()` (ADMIN | SUPER_ADMIN | MANAGER) → Zod parse → Prisma → `revalidatePath` + Redis prefix invalidation. Correct pattern.

---

## C. Backend & Architecture Audit

### C.1 Strengths (verified)

- Consistent `services/*.service.ts` layer with `'use server'`; no ORM calls inside presentational components except the admin dashboard (acceptable but inconsistent).
- Server actions re-check the session and role instead of trusting middleware (`admin-product.service.ts:17-27`, `admin-order.service.ts:25-35`, `admin-user.service.ts:7-16`).
- Orders are always scoped to the session user on read (`order.service.ts:270-303`, `324-343`); public tracking requires the matching email (`306-321`).
- Server-side re-validation of price and stock on checkout (`order.service.ts:163-207`).
- Zod schemas cover auth, profile, password, address, review, coupon, contact and admin product.
- Prisma singleton pattern prevents dev connection storms (`src/lib/prisma.ts:8-18`) — though it hard-codes the datasource URL.
- Real cache invalidation after admin product mutations (`cacheDelPattern('products:')`, `product:slug:`).

### C.2 Findings

| # | Severity | Finding | Evidence |
|---|---|---|---|
| B1 | High | **Two cart systems.** The Prisma `Cart`/`CartItem` model is fully implemented in `cart.service.ts` but **never imported by any UI**. The live cart is Zustand + localStorage. Coupons, stock-aware cart and "persistent cart across devices" do not work in the live path. | `src/services/cart.service.ts:9-250`; only the store is used (`src/app/cart/page.tsx:13-16`) |
| B2 | High | **Duplicate order-creation logic.** `createOrder` (server-cart path, coupon logic) is dead; `createOrderFromItems` duplicates totals and is the live path. Two tax/shipping implementations will drift. | `order.service.ts:12-146` vs `148-268` |
| B3 | High | **Duplicate password-reset implementations** with different behaviour: server action (`auth.service.ts:86-140`) and route handlers (`api/auth/forgot-password/route.ts`, `api/auth/reset-password/route.ts`). The server action does not clear old tokens; the API route does. | See files |
| B4 | High | **Order/stock committed before payment** (see §F). | `api/checkout/route.ts:40-52`, `order.service.ts:212-267` |
| B5 | High | **IDOR on cart items.** `updateCartItem`/`removeCartItem` take an `itemId` and mutate it after only checking that *a* session exists — not that the item belongs to that user. | `cart.service.ts:114-150` |
| B6 | Medium | `getCurrentUserProfile` selects the password hash to the server component just to test truthiness. It is not sent to the client form, but the hash should never leave the query. | `user.service.ts:21-38` |
| B7 | Medium | Admin `updateProduct` derives a new slug from the name and can silently change public URLs; it also rewrites only the first image. | `admin-product.service.ts:132-168` |
| B8 | Medium | No transactional idempotency on webhook/order: a retried or duplicated order request (double click, retry) creates two orders and decrements stock twice. | `order.service.ts:212+` |
| B9 | Medium | `cancelOrder` restores stock but has **no UI** and does not touch payment/refund. | `order.service.ts:345-377`; no import anywhere |
| B10 | Medium | Product/order/customer admin reads are paginated, but there is no service for coupons, categories, brands, inventory, reviews, roles, logs, settings, media, pages, blog, newsletter, messages. The sidebar exposes all of them as “coming soon”. | `components/admin/sidebar.tsx:29-105`; `(admin)/admin/[...section]/page.tsx` |
| B11 | Medium | Typed as `any` in critical paths (`Map<string, any>`, `tx: any`, `product` `any`), so TypeScript cannot catch schema drift in services. | `order.service.ts:155-162`, `product.service.ts:40+` |
| B12 | Medium | Search filter pushes a new URL **per keystroke** (no debounce) → full server re-render per character. | `components/ecommerce/product-filters.tsx:39-45` and input at `69-76` |
| B13 | Low | Admin dashboard bypasses the service layer and queries Prisma directly. | `(admin)/admin/page.tsx:46-130` |
| B14 | Low | `sortBy=popular` sorts by `isBestSeller`, `rating` sorts by rating **count**, not average — labels misrepresent behaviour. | `product.service.ts:106-113` |
| B15 | Low | Sitemap reads Prisma at build time → build fails without a database. | `src/app/sitemap.ts:1-25` |

### C.3 Error handling & validation

- App errors are typed (`AppError`, `UnauthorizedError`, `ForbiddenError`, `ValidationError`) in `lib/auth-errors.ts`, but most service functions catch **all** errors and return `{ success: false }`, which hides real failures (DB down, schema errors) and makes debugging hard. Examples: `auth.service.ts:49-54`, `cart.service.ts:102-110`.
- `user.service.ts` throws typed errors (good) but the client only shows `err.message`.
- Admin services throw; page-level `catch(() => null)` converts everything to 404 (`admin/orders/[orderNumber]/page.tsx:22`), which hides authorization failures as “not found” (acceptable privacy-wise, poor diagnosability).
- Validation coverage is good on inputs; **outputs** are not validated/typed (Prisma results flow as `any` into components).

### C.4 Server/client boundaries

- Storefront pages are mostly Server Components. Cart, checkout, compare, wishlist and auth are client pages.
- `ProductCard` is a client component (`'use client'` + framer-motion) and is used on every listing — it drags framer-motion into all catalog views and marks every card as interactive.
- Root layout renders the public `Navbar` and `Footer` for **all** routes, including `/admin` and `/login`/`/register` (see §G).

### C.5 Environment configuration

- `.env.example` documents app URL, `AUTH_SECRET`, `NEXTAUTH_URL`, `DATABASE_URL`, `REDIS_URL`, OAuth, Resend, Stripe, UploadThing.
- **No `DIRECT_URL`** for migrations; **no zod env validation**; no fail-fast message.
- The example file begins with a stray `[TEMPLATE]` line (line 1) that would break naive `dotenv` parsers.
- `AUTH_SECRET` vs `NEXTAUTH_SECRET` is handled in `auth.ts` but **not** in middleware, which reads only `AUTH_SECRET` (`src/middleware.ts:50-55`).
- `UPLOADTHING_*` is documented but unused; uploads are “image URL” strings only.

---

## D. Neon PostgreSQL & Real Database Audit

### D.1 Current status (facts)

| Item | Status | Evidence |
|---|---|---|
| Persistent PostgreSQL connection | **NOT CONFIGURED in this workspace** | No `.env`; `DATABASE_URL` undefined |
| Prisma ↔ Neon compatibility | Compatible in principle (standard PostgreSQL provider) | `prisma/schema.prisma:5-8` |
| Pooled vs direct URLs | **Not implemented** | No `DIRECT_URL` in `.env.example`; no `directUrl` in schema |
| Migration history | **MISSING** | No `prisma/migrations/`; `/prisma/migrations/` is **gitignored** (`.gitignore:33-34`) |
| Schema sync strategy | `prisma db push` only | `package.json` scripts `db:push`, `db:migrate` |
| Connection handling | Singleton, but URL is injected manually | `src/lib/prisma.ts:8-16` |
| Transactions | Used for order creation/cancel | `order.service.ts:66-140`, `212-267`, `364-376` |
| Seed | Destructive and partially non-idempotent | `prisma/seed.ts:12-17`, coupon `create` later |
| Demo data | Products from `demo-products.ts` + local images | `seed.ts:150-260` |
| Mock/static dependency | The **live cart is localStorage**, and blog/testimonials/trending search are static | `stores/cart.store.ts`, `(public)/blog/page.tsx:4-40`, `command-palette.tsx:31` |
| Build without DB | **Fails** | `npm run build` → `PrismaClientConstructorValidationError` at `/sitemap.xml` |

**Conclusion:** the codebase is clearly built to talk to a persistent PostgreSQL database, but in this checkout it is **not connected**. The live commerce path depends on the DB; several “content” features depend on static arrays or unused models. I could not determine whether a deployed instance has a real Neon database.

### D.2 Schema findings

**Good:** money as `Decimal(12,2)`, enums for order/payment status, soft delete on products, sensible unique constraints, order-item snapshots (name/sku/price), `onDelete: Cascade` on child rows, useful indexes on product/order lookups.

| # | Severity | Issue | Evidence |
|---|---|---|---|
| D1 | High | No migrations in git. Production schema cannot be reproduced or rolled forward safely. | `.gitignore:33-34` |
| D2 | High | Seed deletes `product`, `category`, `brand`, `coupon`, `page` on every run. With existing orders this can fail on FK constraints; categories/brands used by products are wiped. | `seed.ts:12-17` |
| D3 | High | Demo SUPER_ADMIN is created by the seed with a password published in the README. | `seed.ts:20-45`, `Readme.md:38-45` |
| D4 | Medium | `VerificationToken` is shared by email verification **and** password reset with no token purpose field. A verification link (24 h) can be replayed at the reset endpoint. | `schema.prisma` `VerificationToken`; `auth.service.ts:117-140` |
| D5 | Medium | `CartItem` unique is `(cartId, productId, variantId)` with nullable `variantId`; PostgreSQL treats NULLs as distinct, so duplicates are possible. | `schema.prisma` |
| D6 | Medium | Two rating concepts: `Review` (content, moderation) and `Rating` (value). The product page reads `Rating` but renders fields that only `Review` has (see §F). | `schema.prisma`; `reviews-section.tsx:47` |
| D7 | Medium | `Order` stores the address only as untyped `Json` and has no customer email snapshot; order email is resolved from the live user. | `schema.prisma` `Order` |
| D8 | Medium | No index on `products(deletedAt)` or `orders(userId, createdAt)` despite list queries; `users.email` and `categories.slug` have redundant indexes on already-unique columns. | `schema.prisma` |
| D9 | Medium | Soft-deleted products still appear in some counts/queries that filter only `isActive` (e.g. `getFeaturedProducts`, sitemap, admin dashboard product count). | `product.service.ts:241-265`; `sitemap.ts:6-9` |
| D10 | Low | Unused models: `Brand` (used), `Tag`, `FlashSale*`, `Invoice`, `Address`, `Page`, `BlogPost`, `Newsletter`, `ContactMessage`, `Role`, `Setting`, `Media`, `Notification`, `ActivityLog`, `SecurityLog` — schema surface far exceeds implemented features. | `schema.prisma` |
| D11 | Low | `ProductVariant` has no image relation; variants cannot be presented properly. | `schema.prisma` |
| D12 | Low | `docker-compose.yml` uses `postgres/postgres` defaults — fine for local only, but easy to reuse by mistake. | `docker-compose.yml` |

### D.3 Recommended Neon setup (for Phase 1, not implemented here)

**Target shape**

- One Neon project, three branches: `production`, `preview` (per PR optional), `development`.
- App runtime uses the **pooled** string (`-pooler` host). Prisma CLI uses the **direct** string for DDL.
- Keep both URLs out of git; `.env.example` gets names only.

```prisma
datasource db {
  provider  = "postgresql"
  url       = env("DATABASE_URL")        // pooled
  directUrl = env("DIRECT_URL")          // direct, CLI only
}
```

```ini
# .env.example (names only)
DATABASE_URL="postgresql://USER:PASSWORD@EP-XXXX-pooler.REGION.aws.neon.tech/DB?sslmode=require"
DIRECT_URL="postgresql://USER:PASSWORD@EP-XXXX.REGION.aws.neon.tech/DB?sslmode=require"
```

Neon documents exactly this split: the app uses the pooled PgBouncer endpoint, while `prisma migrate` needs a single direct session ([Neon: Connect from Prisma](https://neon.com/docs/guides/prisma), [Neon: Schema migrations with Prisma](https://neon.com/docs/guides/prisma-migrations), [Neon: Connection pooling](https://neon.com/docs/connect/connection-pooling)). For Prisma 5 + Neon, the pooled URL alone is enough at runtime (no `pgbouncer=true` requirement per [Neon's Prisma announcement](https://neon.com/blog/better-postgres-with-prisma-experience)); migrations still go direct.

**Migration strategy (do this in Phase 1, not now)**

1. Remove `/prisma/migrations/` from `.gitignore`.
2. Against the **development** branch, run `npx prisma migrate dev --name init` to capture the current schema as a baseline.
3. Never use `db push` on production.
4. Deploy with `prisma migrate deploy` in a release step / CI job (not during `next build`).
5. Replace the destructive seed:
   - `seed:demo` for local only, idempotent `upsert`, refuses to run when `NODE_ENV=production`;
   - a separate one-time admin bootstrap that reads email/password from env and never prints them.
6. Add `src/lib/env.ts` with a Zod schema; fail fast with a clear message at boot (and make `prisma.ts` not hard-code `datasources`).
7. Make build independent of the DB: `export const dynamic = 'force-dynamic'` for `sitemap.ts` (or wrap queries in try/catch), and avoid DB access at module scope.
8. Operational: connection limit per serverless instance, PITR/backups on, region near the app, `sslmode=require`. Use Neon's serverless pooling guidance if deployed on Vercel/Cloud Run ([Neon docs](https://neon.com/docs/guides/serverless-connection-pooling)).

**Expected cost/limits:** Neon free tier is fine for development/preview; production needs a paid plan for PITR and higher compute. Verify current limits in the console rather than hard-coding assumptions.

---

## E. Authentication & Security Audit

### E.1 Feature-by-feature status

| Feature | Status | Evidence / notes |
|---|---|---|
| Registration | IMPLEMENTED | `auth.service.ts:11-55`; strong password policy; creates verification token + sends email |
| Email uniqueness / normalisation | PARTIAL | Lowercased on create/lookup, but login and API reset do not normalise consistently (`api/auth/forgot-password` looks up raw email) |
| Login (credentials) | IMPLEMENTED | bcrypt compare, generic error, NextAuth JWT |
| Login rate limiting / lockout | MISSING | No calls to `rateLimit` in auth |
| Email verification gate at login | **MISSING** | `auth.ts:80-105` never checks `emailVerified` |
| Resend verification | MISSING | Verify page only links back to register |
| Remember me | **MOCKED / NO EFFECT** | UI checkbox exists, schema accepts it, `authorize`/session ignore it; session is always 30 days (`auth.ts:37-40`) |
| Logout | IMPLEMENTED | `signOut` in dropdown/mobile menu |
| Session persistence | IMPLEMENTED (JWT, 30 days) | No session table use; no revocation/rotation |
| Role in session | IMPLEMENTED but STALE | JWT callback only sets role on sign-in; role changes need re-login (`auth.ts:150-195`) |
| Google/GitHub OAuth | PARTIAL | Providers only register when client IDs exist, but the buttons **always render**; failure shows a NextAuth error page (`/auth/error`) that does not exist |
| Password change | IMPLEMENTED | Current-password check, bcrypt 12 (`user.service.ts:61-83`) |
| Forgot password | IMPLEMENTED (duplicated) | Server action + API route; no rate limit; no session invalidation |
| Password reset | IMPLEMENTED (duplicated) | 1 h token, single use, but token namespace shared with verification; old sessions stay valid |
| Account profile | IMPLEMENTED | Name/phone only; email immutable; no avatar upload |
| Addresses | **MISSING** | `Address` model + `addressSchema` exist; no UI/actions |
| Two-factor auth | **MISSING** | Schema fields + `otplib`/`qrcode` deps + token flag, no enrolment/verification flow |
| Role-based access control | PARTIAL | Server checks on admin services; managers can do everything admins can; EMPLOYEE has no defined access (README disagrees) |
| Super Admin permissions | **NOT IMPLEMENTED** | No role mutation, no super-admin-only actions |
| User management | **READ-ONLY** | List/detail customers only (`admin-user.service.ts`); no suspend/delete/role change |
| Middleware protection | PARTIAL | `/admin`, `/account`, `/checkout` gated; `/cart` intentionally public; dead code for logged-in redirect |
| Server-side authorization | GOOD (admin actions, orders, wishlist) | Except cart-item IDOR |
| Account status enforcement | **MISSING** | `status` never checked; suspended/deleted users can log in |
| Audit/security logging | **MISSING** | Models exist, never written |

### E.2 Vulnerabilities & risks (prioritised)

| # | Severity | Issue | Location |
|---|---|---|---|
| S1 | **Critical** | **Order + stock before payment** enables unpaid orders and permanent stock loss; no expiry or reconciliation. | `order.service.ts:212-267`; `api/checkout/route.ts:40-52` |
| S2 | **Critical** | Published demo SUPER_ADMIN credentials + seeded known password. Anyone with the repo can sign in to a deployed instance that ran the seed. | `Readme.md:38-45`; `seed.ts:20-45` |
| S3 | **High** | **IDOR**: any signed-in user can update/delete any cart item by ID. | `cart.service.ts:114-150` |
| S4 | **High** | **Email verification not enforced**; registration does not grant access restrictions, so verification is decorative. | `auth.ts:80-105` |
| S5 | **High** | **Account status/deletion not enforced**; `deletedAt`/`status` ignored at login and in session. | `auth.ts`; `admin-user.service.ts:18-68` |
| S6 | **High** | **Role changes do not revoke access** for up to 30 days (JWT carries role). | `auth.ts:150-195` |
| S7 | **High** | Password reset does **not** invalidate existing sessions; a compromised account keeps working after reset. | `api/auth/reset-password/route.ts`; `auth.service.ts:117-140` |
| S8 | **High** | No rate limiting on login, register, forgot/reset, contact or track-order when Redis is absent (default). Brute force, mail bombing and reset-token guessing are unthrottled. | `lib/redis.ts:196-202`; auth routes |
| S9 | **High** | Vulnerable dependencies: 5 critical, 6 high advisories (Next.js 14.2.35 range includes RCE/DoS/middleware cache poisoning; next-auth 4.24.14; sharp; zod; nanoid). | `npm audit --omit=dev` |
| S10 | **High** | No security headers (CSP, HSTS, X-Frame-Options, Referrer-Policy, Permissions-Policy) and no `poweredByHeader: false`. | `next.config.js:1-24` |
| S11 | **Medium** | Email verification token can be used as a password-reset token (shared table, no purpose). | `schema.prisma`; `api/auth/reset-password` |
| S12 | **Medium** | Account enumeration on registration (“Email already registered”). | `auth.service.ts:23-25` |
| S13 | **Medium** | Middleware uses only `AUTH_SECRET`; `auth.ts` supports `AUTH_SECRET || NEXTAUTH_SECRET`. A deployment with only `NEXTAUTH_SECRET` will break protected routes or error. | `middleware.ts:50-55` vs `auth.ts:31` |
| S14 | **Medium** | `next-auth` v4 combined with `@auth/prisma-adapter` v2 (an Auth.js v5 package) and `as any` cast — unsupported pairing; adapter/session bugs are likely. | `auth.ts:3`, `33` |
| S15 | **Medium** | OAuth buttons shown without provider configuration → dead-end errors for users. | `login-form.tsx:110-130` |
| S16 | **Medium** | No CSRF token on `/api/checkout` (mitigated by JSON + SameSite cookies, but not explicitly defended). | `api/checkout/route.ts` |
| S17 | **Medium** | Contact form interpolates user input into HTML email unescaped; also unauthenticated and unthrottled (spam/phishing vector, Resend cost). | `lib/email.ts:99-125` |
| S18 | **Medium** | `trackOrderPublic` has no rate limit → order-number/email enumeration. | `order.service.ts:306-321` |
| S19 | **Low** | `/api/products/search` rate limit silently disabled when Redis is absent. | `lib/redis.ts:180-200` |
| S20 | **Low** | Checkout success page trusts `session_id` query and never checks `payment_status` or session ownership. | `checkout/success/page.tsx:8-22` |
| S21 | **Low** | No account deletion / data export (privacy obligations). | — |
| S22 | **Low** | Password policy rejects valid long passphrases without a special character (usability, not security). | `validations.ts:5-12` |

### E.3 Authorization enforcement — verified behaviour

- **Enforced on the server:** `/admin` layout, all admin services, order reads, order tracking (email match), wishlist (session user), profile/password, checkout session.
- **Enforced only/chiefly in the client:** add-to-cart requires login, “Buy now”, wishlist toggles — but this is a UX gate only; the server-side order and wishlist checks still hold.
- **Not enforced anywhere:** email verification, account status, role freshness, ownership of cart-item IDs, admin role hierarchy (MANAGER can do everything ADMIN can), Super Admin-only actions.

---

## F. E-commerce Functionality Matrix

Legend: **IMPLEMENTED** (code complete, DB-dependent) · **PARTIAL** · **MOCKED** (visual/static only) · **BROKEN** · **MISSING** · **NOT VERIFIED** (needs live services).

### F.1 Storefront

| Feature | Status | Evidence / notes |
|---|---|---|
| Homepage | IMPLEMENTED | Real product rows/stats; hero hides itself if no featured products (large blank area) |
| Product listing | IMPLEMENTED | Server-side pagination/filter/sort |
| Search | IMPLEMENTED | Sidebar + command palette (debounced only in palette) |
| Filtering | PARTIAL | Category/brand/price/sale; search re-renders per keystroke |
| Sorting | PARTIAL | “Most popular”/“most reviewed” semantics wrong |
| Pagination | IMPLEMENTED | URL-driven, with page numbers |
| Product details | **BROKEN** | Reviews section expects `review.user.name` and `review.content` but receives `Rating` rows with no `user` include → runtime error when ratings exist (`reviews-section.tsx:47`; `product.service.ts:143-213`) |
| Image gallery | MOCKED | Thumbnails look clickable but have no handler (`products/[slug]/page.tsx:112-135`) |
| Product reviews (submit/moderate) | MISSING | Display only; no server action; `reviewSchema` unused |
| Ratings | PARTIAL | Aggregated from `Rating`; no way for users to rate |
| Wishlist | IMPLEMENTED | Server-persisted, auth-gated, optimistic sync |
| Compare | IMPLEMENTED | Local-only, max 4 |
| Recently viewed | IMPLEMENTED | localStorage, max 8 |
| Flash deals | PARTIAL | Real discounted products, but timer is “end of local day”, not the `FlashSale` table |
| Categories page | IMPLEMENTED | Data quality problem: duplicate taxonomies (`Home` vs `Home & Garden`), empty categories shown |
| Blog | **BROKEN** | Static list; cards link to `/blog/[slug]` which does not exist → 404 |
| Newsletter | MOCKED | Form `preventDefault`, nothing saved |
| Contact form | IMPLEMENTED server-side | Needs Resend; no rate limit |
| Legal/FAQ/help pages | IMPLEMENTED (static) | Content references PayPal/Apple/Google Pay that checkout does not offer |
| PWA | BROKEN | `public/sw.js` never registered, `/offline` missing; manifest icons missing; two conflicting manifests |

### F.2 Cart, checkout, orders

| Feature | Status | Evidence / notes |
|---|---|---|
| Add to cart | IMPLEMENTED (client) | Requires login; localStorage |
| Cart persistence | PARTIAL | Per-browser only; not server-persisted, not cross-device |
| Cart sync | MISSING | Prisma cart unused |
| Cart quantity/remove | IMPLEMENTED | Client store; server actions exist but are unused and IDOR-prone |
| Coupons | MISSING in live path | Server cart `applyCoupon` dead; checkout `discount: 0`; seeded WELCOME10 never applies |
| Checkout form | PARTIAL | No address country/state, no prefill, no saved addresses, no validation summary |
| Totals consistency | **BROKEN** | Cart 15% tax vs checkout 10% vs server 10% (`cart/page.tsx:47`, `checkout/page.tsx:85`, `order.service.ts:208`) |
| Stripe session creation | IMPLEMENTED (code) | NOT VERIFIED live |
| Payment verification | PARTIAL | Webhook sets PAID on `checkout.session.completed`; success page does not verify payment |
| Webhooks | PARTIAL | Failure event is a no-op; `charge.refunded` is a no-op; no idempotency record |
| Order creation | IMPLEMENTED | Created **before** payment |
| Inventory consistency | **BROKEN** | Stock decremented pre-payment; abandoned/failed orders never restore; cancel exists but no UI |
| Order history | IMPLEMENTED | Includes unpaid `PENDING` orders |
| Order detail | IMPLEMENTED | User-scoped |
| Order cancel | PARTIAL (API only) | Service exists, unused |
| Order tracking | IMPLEMENTED | Public by order number + email; unthrottled |
| Shipping info | MOCKED/static | Fixed `$10`, free over `$100`; “Express $25” on shipping page is not offered |
| Refunds | MISSING | No refund action, no `charge.refunded` handling, status can be set manually without payment change |
| Invoices / PDF | MISSING | `Invoice` model + `pdfkit` dependency unused |
| Guest checkout | MISSING | Login required by design |

### F.3 Admin

| Feature | Status | Evidence / notes |
|---|---|---|
| Dashboard analytics | IMPLEMENTED | Real revenue/orders/customers/products + MoM + 12-month chart + top products |
| Product list/search/pagination | IMPLEMENTED | — |
| Product create/edit | IMPLEMENTED | Single image URL, no variants/tags/SEO fields |
| Product soft delete | IMPLEMENTED | Server-side role check |
| Category management | MISSING (placeholder) | `[...section]` “Coming Soon” |
| Brand management | MISSING | — |
| Inventory view | MISSING | Only the stock field on product form |
| Coupons | MISSING | Model exists, no UI |
| Reviews moderation | MISSING | — |
| Order list/detail/status | IMPLEMENTED | Status change does not sync `paymentStatus`; no tracking number field |
| Refunds | MISSING | — |
| Customer list/detail | IMPLEMENTED (read-only) | Lifetime spend from PAID orders |
| User/role management | MISSING | No suspend, delete, or role mutation |
| Employees/managers | MISSING | — |
| Reports/export | MISSING | Chart only |
| Media library | MISSING | — |
| Pages/blog/newsletter/messages/settings/logs/notifications | MISSING (placeholder) | All routed to “Coming Soon” |
| Activity/security logs | MISSING | Models unused |
| Admin UI coherence with storefront | POOR | Different visual language (see §G) |

---

## G. Frontend & UNSLOP Audit

> The `unslop` skill was not available in this environment. This section is an independent design critique based on the committed screenshots (desktop only) and all relevant component source.

### G.1 What the design is trying to be

A dark, “premium glass” storefront: navy background, butterscotch primary buttons, rose accents, rounded 20–28 px surfaces, blurred ambient glows, a rotating hero product showcase, and a command palette. The ambition is visible and some of it works: the hero composition, the logo mark, and the product-detail layout have a real point of view.

The problem is not lack of style. It is **too many competing signals, applied at uniform intensity**, plus a completely different visual language in the admin area.

### G.2 Observed from screenshots

| Screen | Observation |
|---|---|
| `screenshots/Hero.JPG` | Strong headline and CTA. Hero product panel is cut off at the fold. Social-proof pills show “50K+ Happy Customers” and “4.9★”, but current code computes live stats — **the screenshot is stale and the current empty-DB state would collapse this section**. Product image is a lifestyle stock photo with a plant behind a smartwatch; not a catalog product shot. |
| `screenshots/Products.JPG` | No page title or result count in the viewport; the filter card is taller than the grid. Product photos have inconsistent backgrounds/zoom (headphones on snow, wallet on wood, T-shirt on hedge, controller on yellow) → marketplace feel, not a curated brand. Three columns at ~1456 px leaves very large cards. |
| `screenshots/Category.JPG` | Every category uses the same generic box icon; 12 tiles including near-duplicates “Home” and “Home & Garden”; zero-product categories shown with “0 products”. Cards look like a template. |
| `screenshots/Login.JPG` | Login card sits on a large empty dark field; the storefront navbar still shows **Sign In / Sign Up** above a sign-in form (duplicate auth actions). Three brand colours compete: blue wordmark, orange CTA, blue glows. |
| `screenshots/Register.JPG`, `Blog.JPG`, `Featured Products.JPG` | Same patterns: heavy empty space, stock imagery, box-icon tiles. |

I did **not** view tablet/mobile screenshots or a live mobile layout. Responsive classes exist (`grid-cols-2 md:grid-cols-3`, `lg:` sidebars, mobile drawer), but phone/tablet behaviour is unverified.

### G.3 Design-system findings

| Area | Finding | Location |
|---|---|---|
| Identity | Three accent systems compete: `primary` blue `#1F6590`, `accent` rose `#E62A34`, `warm` butterscotch `#FCB34F`. The primary button is **warm**; secondary is **primary**; destructive is a fourth red; success/warning add two more. | `globals.css:45-122`; `ui/button.tsx:14-40` |
| Theme default | README says light theme by default; code defaults to **dark** and disables system preference. Root CSS declares `color-scheme: light`. | `providers/theme-provider.tsx:10-16`; `Readme.md:105` |
| Brand mismatch | Wordmark “E-Commerce” is rendered in the blue `primary`, while every CTA is orange; manifest theme colours are `#2563eb` and `#6366f1` (Tailwind blue/indigo), unrelated to the palette. | `navbar.tsx:82-84`; `manifest.ts:12`; `public/manifest.json` |
| Typography | Inter for everything (body + headings), JetBrains Mono declared but unused outside the Tailwind config. No display face, no editorial hierarchy; global `h1` 4xl→6xl is overridden per page (hero 7xl, product 3xl), so heading sizes are page-specific rather than systematic. | `layout.tsx:19-26`; `globals.css:135-176`; `page.tsx:80-88` |
| Spacing | Section rhythm is hard-coded `py-20`/`py-16`/`py-24`; `container` config adds `2rem` padding but pages also apply `px-4`; cards use `p-3`, `p-4`, `p-5`, `p-6` without a scale. | `tailwind.config.ts:13-18`; multiple |
| Radii | Everything is pill/“blob”: buttons fully rounded, cards 24–28 px, inputs 12 px, `--radius: 1.25rem`. The result is soft everywhere, with no crisp contrast between actions and surfaces. | `globals.css:90`; `card.tsx:13`; `page.tsx:130` |
| Component variants | Semantic names are misused (`variant="glass"` for icon buttons, `secondary` = blue, `default` = orange). Icon buttons are 36–40 px circles inside product images. | `product-card.tsx:284-330`; `button.tsx` |
| Product cards | 3D `rotateX/rotateY` on hover + `scale-110` image + glow shadow + up to four stacked badges + three floating icon buttons. Framer Motion is pulled into every listing. On touch devices the hover-only actions (`md:opacity-0`) are hidden by design but the persistent badges remain. | `product-card.tsx:195-216`, `232-271` |
| Fake/placeholder signals | Product rating defaults to `4.5` when no rating exists (`product-card.tsx:181`); compare page inherits it; “Best Seller” labels come from seed heuristics, not sales; “Flash Deals” timer is arbitrary. | `product-card.tsx:181`; `flash-deals.tsx:8-26` |
| Admin design | Stock shadcn look: gradient “Z” tile, “ZKR Admin / Management Panel”, 20+ sidebar links (most dead), default blue primary on a different surface system. It does not feel like the same product. | `components/admin/sidebar.tsx:59-150`; `admin/page.tsx` |
| Layout bug | Public `Navbar` + `Footer` wrap **all** routes, so admin pages show the storefront header/footer, offset by `pt-[68px]`, with a fixed admin sidebar starting at `top-0` under the navbar. | `app/layout.tsx:85-100`; `(admin)/admin/layout.tsx:20-30` |
| Login/register | Same global chrome on auth screens (navbar/footer), dual logo (nav logo + card logo), marketing line “PREMIUM SHOPPING EXPERIENCE” repeated on every auth card. | `(auth)/*` |
| Misleading commerce UI | Checkout shows Visa/Mastercard/**PayPal/Apple Pay/Google Pay** icons, but only card payments are enabled; FAQ asserts the same. | `checkout/page.tsx:57-62`; `faq/page.tsx:15` |
| Trust copy | “256-bit SSL”, “Money Back Guarantee”, “24/7 Support”, “Fast Worldwide Shipping” are asserted without operational backing. | `page.tsx:44-67`, `checkout/page.tsx:49-54` |

### G.4 Accessibility

| Issue | Evidence |
|---|---|
| No skip-to-content link (README claims one) | `app/layout.tsx` |
| Many `Label` components are not associated with inputs (`htmlFor`/`id` missing), errors not linked via `aria-describedby` | `login-form.tsx:160-215`; `checkout/page.tsx:225-320` |
| Command palette is a custom overlay: no `role="dialog"`, `aria-modal`, focus trap, or restore focus | `command-palette.tsx:150-260` |
| Mobile drawer: no focus trap, no `aria-expanded` on trigger, background not `inert` | `mobile-menu.tsx:65-150` |
| Carousel auto-advances every 4.5 s with no pause control; pauses only on mouse hover, not keyboard focus; no `prefers-reduced-motion` handling anywhere | `hero-showcase.tsx:46-90` |
| Product thumbnails are `div`s with cursor pointer, not buttons | `products/[slug]/page.tsx:117-133` |
| Colour-only status cues in some places (stock, trends) without text alternatives | `order-status-badge.tsx` is fine; stock badges rely on colour + text (acceptable) |
| Icon-only buttons mostly have labels (good), but “quick view” link wraps a button (nested interactive) | `product-card.tsx:300-312` |

### G.5 Loading, empty and error states

- Good: route-level skeletons for products, product detail, admin products/orders; empty states for cart, wishlist, compare, orders, admin lists.
- Missing: error boundaries (`error.tsx`) anywhere, `not-found.tsx` custom page, retry UI, offline route referenced by the service worker.
- Homepage with zero products renders an empty hero container and hides all rows — no guidance for a new store.
- Admin customers page has no `loading.tsx` while products/orders do.

### G.6 Prioritised design problems

**P0 (identity-breaking, fix with redesign)**

1. Unify the brand: one accent for action (currently three), one type system, one surface language. Decide light-first vs dark-first and make it true in code, README and screenshots.
2. Bring the admin into the same design language; remove 15 placeholder nav items or mark them clearly as disabled.
3. Fix the global chrome: auth screens and admin must not show the storefront navbar/footer.
4. Stop false commerce signals (payment icons, trust metrics, fake ratings, arbitrary timers).

**P1 (quality)**

5. Art direction for product imagery: consistent crops/backgrounds, 1:1, compressed assets (66 MB of product JPEGs; largest is 7.3 MB).
6. Establish type scale + spacing/radius scale; reduce pill radius on surfaces; keep pills for actions only.
7. Simplify product cards (one badge max, no 3D tilt, actions revealed on focus as well as hover).
8. Cart/checkout totals: one source of truth, same numbers everywhere.
9. Empty/error states for the zero-data store and all data fetches.

**P2 (polish)**

10. Motion budget + reduced-motion support; pause control on the hero.
11. Accessible dialogs/drawers, labels, focus rings.
12. Skeleton parity across admin/customer pages.

---

## H. Performance, Security & Code Quality

### H.1 Baseline command results

| Check | Result | Notes |
|---|---|---|
| `npm run lint` | **PASS** (0 warnings, 0 errors) | `next lint`, `next/core-web-vitals` only |
| `npx tsc --noEmit` | **PASS** | `strict: true`; but many `any` escape hatches |
| `npm run build` | **FAIL** | Compile + lint + types pass, then `Collecting page data` fails at `/sitemap.xml`: `PrismaClientConstructorValidationError: Invalid value undefined for datasource "db"` (no `DATABASE_URL`). Google Fonts downloads also failed (network) with retries. |
| Unit tests | **NONE** | No test script/deps |
| E2E tests | **NONE** | No Playwright/Cypress |
| `npm audit --omit=dev` | **FAIL** — 21 vulnerabilities: 5 critical, 6 high, 10 moderate | Next.js (RCE/DoS/cache poisoning advisories), next-auth, @auth/core, sharp, zod, nanoid, postcss, qs, uuid, cross-spawn (dev transitive) |
| Git status after audit | Clean; no source changes | Only this report added |

The build failure has **two** parts: (a) environment limitation (no DB, blocked font downloads) and (b) a real coupling problem: `/sitemap.xml` queries Prisma at build time, and `prisma.ts` throws during module init when `DATABASE_URL` is absent. Any CI/preview build without DB secrets will fail the same way.

### H.2 Performance findings

| # | Finding | Evidence |
|---|---|---|
| P1 | 66 MB of product JPEGs in `public/products` (largest 7.3 MB), 4.6 MB blog images; many served at thumbnail size through `next/image`, so runtime compression helps but repo/deploy weight and first-byte are unnecessarily heavy. | `du -sh public/products` → 66M |
| P2 | No App Router caching strategy: `revalidate`/`unstable_cache`/tags unused. Product list/detail/home rely on optional Redis only; with Redis absent (default) every request hits Postgres. | `services/product.service.ts` |
| P3 | All catalog cards are client components with Framer Motion; the storefront hero, navbar and footer are also client. This ships substantial JS for mostly static content. | `product-card.tsx:1`, `navbar.tsx:1`, `footer.tsx:1` |
| P4 | Search/filter causes a full server navigation per keystroke (no debounce in sidebar). | `product-filters.tsx:39-45` |
| P5 | `next/font/google` fetches fonts at build time; offline/air-gapped builds fail repeatedly and slow CI. | `app/layout.tsx:19-26`; build log |
| P6 | Sitemap queries all products/categories/posts on every request without caching. | `sitemap.ts` |
| P7 | Unused dependencies increase install/attack surface: `otplib`, `qrcode`, `pdfkit`, `next-intl`, `react-dropzone`, `date-fns`, `@tanstack/react-query` (provider only, no queries), `ioredis` (optional), `sharp` is Next-required. | `package.json`; grep for imports |
| P8 | Command palette fires a request after 300 ms per query, but no abort of stale requests; results can arrive out of order. | `command-palette.tsx:104-130` |

### H.3 SEO

- Per-page metadata exists and is generally good.
- Missing: `metadataBase`, canonical URLs, JSON-LD (Product/Offer/BreadcrumbList), sitemap `lastModified` correctness for static routes (always “now”), OG image file (`/og-image.jpg` referenced but absent), and a real blog route.
- `sitemap.ts` emits `/categories/[slug]` and `/blog/[slug]` URLs that do not exist.
- `robots.ts` disallows `/admin/`, `/account/`, `/checkout/` (good) but not `/api/`.

### H.4 Dependency & code hygiene

- Version reality: Next **14.2.35**, React **18.3.1**, Prisma **5.14.0**, NextAuth **4.24.14**, TypeScript **5.4.5**, Tailwind **3.4.3**, Node used for audit **v24.21.0**, npm **11.19.0**.
- `package.json` scripts reference `db:generate` (README) but no such script exists; `postinstall` runs `prisma generate`.
- README installation says `cp .env.example .env` then `npm run db:generate` — will fail (no script, stray `[TEMPLATE]` line).
- No CI workflow, no Dockerfile, no `error.tsx`/`not-found.tsx`, no tests.
- Dead code: `cart.service.ts` (all), `createOrder`, `cancelOrder`, `reviewSchema`, `addressSchema`, `productSchema`, `couponSchema`, most schema models, `public/sw.js`, `UPLOADTHING_*`.
- Code style is inconsistent (very different formatting between files: compact vs airy, comments explaining “FIX” in production code, emoji comments).

### H.5 Security headers / hardening checklist

| Control | Status |
|---|---|
| CSP | Missing |
| HSTS | Missing |
| X-Frame-Options / frame-ancestors | Missing |
| Referrer-Policy | Missing |
| Permissions-Policy | Missing |
| `poweredByHeader: false` | Missing |
| Cookie flags | NextAuth defaults (`httpOnly`, `sameSite=lax`, secure in prod) — acceptable |
| Image domains | Restricted via `remotePatterns` (good) |
| File upload validation | N/A (URL-only) |
| Password hashing | bcrypt cost 12 (good) |
| SQL injection | Prisma parameterisation (good) |
| XSS | React escaping (storefront); email HTML not escaped (S17) |
| CSRF | NextAuth + server actions built-in; checkout route relies on JSON/SameSite |

### H.6 README vs reality (material drift)

| README claim | Reality |
|---|---|
| “Light theme by default” | Dark is default (`theme-provider.tsx:14`) |
| “Persistent cart … synced across devices” | Cart is localStorage only; server cart unused |
| API list includes `/api/cart`, `/api/wishlist`, `/api/compare`, `/api/orders` | Those routes do not exist |
| “User management / role management / categories” | Read-only customers, no role mutation, categories are “Coming Soon” |
| “Automated tests” listed under Future | Accurate — there are none |
| Demo credentials published | Security risk; see S2 |
| `npm run db:generate` | Script does not exist |
| Email verification required | Not enforced at login |
| “Secure HTTP headers” | No headers configured |
| “Skip to content links” | None present |
| Flash deals with live countdown | Countdown to midnight, not a sale window |
| Product reviews system | Display is broken; submission absent |

---

## I. Prioritised Roadmap

### P0 — Critical security / data integrity (stop-ship)

1. **Rework checkout so payment drives order state.** Create a `PENDING` payment attempt (not a stock-decrementing order) or reserve stock with an expiry; create the order/commit stock only on `checkout.session.completed` (or use an idempotent, reconciling flow). Never clear the client cart before confirmation.
2. **Complete the Stripe lifecycle:** handle `checkout.session.expired`, `payment_intent.payment_failed`, `charge.refunded`; store webhook event IDs for idempotency; verify paid status on the success page.
3. **Fix cart IDOR** (scope mutations by `cart.userId`) or delete the unused server cart.
4. **Remove/rotate demo SUPER_ADMIN credentials**; make the seed refuse production; document a safe bootstrap.
5. **Enforce identity state:** block login for unverified (or make verification explicitly optional and remove the claim), suspended and deleted accounts; refresh role/state from DB per request (or short JWT TTL with revalidation); invalidate sessions after password reset.
6. **Add rate limiting** to login, register, forgot/reset, contact, track-order and search — fail closed or use a DB-backed fallback when Redis is absent.
7. **Patch dependencies** to supported, non-vulnerable versions (plan Next 14.2 latest patch / 15 upgrade, next-auth/Auth.js alignment, sharp, zod, nanoid).
8. **Add security headers** and remove `X-Powered-By`.

### P1 — Core backend and authentication

9. Put migrations under version control, add `DIRECT_URL`/`directUrl`, define Neon branch strategy, replace destructive seed, add env validation.
10. Unify password reset into one implementation; add token purpose/expiry index; invalidate sessions; throttle.
11. Implement real role management (Super Admin only), hierarchy (Manager ≠ Admin), and EMPLOYEE read-only scope; add audit/security logging.
12. Implement 2FA or remove the fields/dependencies/claims.
13. Address book (CRUD + checkout prefill) or remove the model/claim.
14. Make `/sitemap.xml` and the build independent of a live DB; add CI that runs lint/type/build/tests with a disposable DB.

### P2 — Main e-commerce functionality

15. One cart architecture: decide server-authoritative (recommended for accounts) vs guest localStorage + merge-on-login; delete the other.
16. One totals engine shared by cart, checkout and server; add coupons end-to-end.
17. Fix reviews: use one model, include the user relation, add submit (verified purchase) and moderation.
18. Cart/checkout UX: prefill, country/state, validation summary, address save, retry, unpaid-order handling.
19. Admin completeness in small slices: categories/brands, coupons, inventory, order tracking number, refunds, customer suspend.
20. Fix dead links and static content: blog route or remove links, newsletter action, PWA registration/offline route/manifest icons.

### P3 — Frontend redesign and design system

21. Brand decision + token overhaul: one action colour, one surface system, light/dark parity, real type scale.
22. Redesign storefront shell (home, PLP, PDP, cart, checkout, auth) and admin shell in the same language.
23. Product imagery direction and compression; category art; empty-store states.
24. Motion/interaction system: reduced motion, focus-visible parity, pause hero, remove 3D card tilt.
25. Remove false signals (payment icons, trust metrics, arbitrary timers).

### P4 — Performance, accessibility, polish

26. Caching: `unstable_cache`/tags for catalog reads, revalidate on admin mutations; cache sitemap.
27. Reduce client JS on catalog (server cards, motion only where needed); debounce filters.
28. A11y pass: labels, dialogs, drawer focus trap, skip link, contrast, keyboard carousel.
29. SEO: `metadataBase`, canonicals, JSON-LD, OG image, sitemap correctness.
30. Tests: unit (totals, auth guards, Zod), integration (orders/webhooks with a test DB), Playwright for the purchase path; CI.

---

## J. Proposed Implementation Batches

Each batch is small, independent and verifiable. Do them in order unless noted.

### Batch 1 — Safe baseline & quality gates

- **Objective:** make the project buildable in CI without a live DB and lock the baseline.
- **Files:** `prisma/schema.prisma` (only if needed), `src/lib/prisma.ts`, `src/app/sitemap.ts`, `next.config.js`, new `.github/workflows/ci.yml`, `.env.example`.
- **Dependencies:** none functional.
- **Risks:** hiding real DB errors; keep a clear error when the DB is genuinely required.
- **Tests:** `lint`, `tsc --noEmit`, `next build` in a clean environment with a throwaway Postgres service; confirm no Prisma call at module scope.
- **Acceptance:** a fresh clone builds with only `.env.example` values + a CI Postgres service; sitemap works dynamically; no secrets in logs.

### Batch 2 — Neon, migrations, env validation, safe seed

- **Objective:** reproducible schema and safe demo data.
- **Files:** `prisma/schema.prisma` (`directUrl`), `.gitignore`, `.env.example`, `prisma/migrations/*`, `prisma/seed.ts` (split demo/bootstrap), new `src/lib/env.ts`.
- **Dependencies:** Batch 1.
- **Risks:** baseline migration on an existing DB; seed must never run in production.
- **Tests:** `prisma migrate deploy` on an empty test DB; re-run seed twice (idempotent); FK check with an existing order.
- **Acceptance:** schema reproduced from zero; second seed run changes nothing; production guard exits with a clear message; no destructive `deleteMany` in the demo seed.

### Batch 3 — Auth hardening

- **Objective:** close identity gaps.
- **Files:** `src/lib/auth.ts`, `src/middleware.ts`, `src/services/auth.service.ts`, `api/auth/forgot-password`, `api/auth/reset-password`, `login-form.tsx`, new rate-limit helper + security logging.
- **Dependencies:** Batch 2 (for real users), Redis or DB fallback.
- **Risks:** locking out demo accounts; session invalidation UX.
- **Tests:** unverified user cannot sign in; suspended user cannot sign in; reset invalidates old JWT; 5 failed logins throttled; `rememberMe` documented or removed; role change takes effect without waiting 30 days.
- **Acceptance:** all of the above verified with integration tests; no duplicate reset logic; single `AUTH_SECRET` contract.

### Batch 4 — Checkout/payment/order lifecycle (P0)

- **Objective:** money- and stock-safe purchase flow.
- **Files:** `api/checkout/route.ts`, `api/webhooks/stripe/route.ts`, `services/order.service.ts`, `checkout/page.tsx`, `checkout/success/page.tsx`, `cart/page.tsx` (totals), new shared `lib/pricing.ts`.
- **Dependencies:** Batch 2; Stripe test keys.
- **Risks:** double orders, webhook replay, stock races. Use idempotency keys and DB constraints.
- **Tests:** success, cancel, expiry, failure, duplicate webhook, duplicate submit, stock restored on expiry; totals identical in cart/checkout/order.
- **Acceptance:** no order exists without a paid session (or an explicit `PENDING_PAYMENT` record separate from paid orders); stock restored on abandon/expiry; success page only confirms paid sessions.

### Batch 5 — Single cart + addresses + coupons

- **Objective:** one authoritative cart and working discounts.
- **Files:** choose server cart (wire `cart.service.ts`, remove localStorage or keep guest merge), `services/cart.service.ts` (ownership checks), `applyCoupon`, checkout, account addresses page/actions.
- **Dependencies:** Batch 4 (pricing engine).
- **Risks:** guest→user merge; stock validation.
- **Tests:** cross-device cart; IDOR test (user B cannot mutate user A's item); coupon limits/dates; address CRUD + prefill.
- **Acceptance:** cart survives login/device; no IDOR; WELCOME10 applies exactly once per user.

### Batch 6 — Reviews & content integrity

- **Objective:** make reviews and content real.
- **Files:** `reviews-section.tsx`, `product.service.ts`, new review actions, `/blog/[slug]` or remove links, newsletter action, PWA files.
- **Dependencies:** Batch 3 (verified purchase).
- **Risks:** approval/moderation policy.
- **Tests:** product page with ratings renders; submit → pending → approved visible; blog 404s removed; newsletter persists a row.
- **Acceptance:** no runtime error with ratings; verified-purchase badge correct; no dead links.

### Batch 7 — Admin completion (first slice)

- **Objective:** replace placeholders that block operations.
- **Files:** category/brand services + pages, coupon CRUD, inventory view, order tracking number, refund action, customer suspend, sidebar pruning.
- **Dependencies:** Batch 2, Batch 4.
- **Risks:** role matrix; refund side effects.
- **Tests:** role matrix integration tests (Employee/Manager/Admin/Super Admin); refund updates payment + order status + stock policy.
- **Acceptance:** every sidebar item either works or is visibly disabled; no placeholder “Coming Soon” for core operations.

### Batch 8 — Design foundation

- **Objective:** one coherent visual language for storefront + admin.
- **Files:** `globals.css`, `tailwind.config.ts`, `ui/*`, `layout.tsx`, `(admin)/admin/layout.tsx`, theme provider, navbar/footer/auth shells.
- **Dependencies:** none (can run parallel after Batch 1).
- **Risks:** regressions across all pages; do it with a visual checklist.
- **Tests:** build; visual review at 375/768/1440; contrast check; focus states; no layout shift.
- **Acceptance:** single accent system; documented type/spacing/radius scale; admin shares tokens; auth/admin do not render storefront chrome; light and dark both intentional.

### Batch 9 — Storefront redesign (core pages)

- **Objective:** premium, recognisable catalog and purchase experience.
- **Files:** homepage, PLP, PDP, cart, checkout, product card, filters, hero, images.
- **Dependencies:** Batch 8; Batch 5 for cart/checkout logic.
- **Risks:** scope creep; keep functionality identical while changing presentation.
- **Tests:** purchase path E2E; mobile screenshots; empty/loading/error states.
- **Acceptance:** consistent imagery and cards; no fake ratings; one badge max; filters debounced; responsive at 375/768/1440.

### Batch 10 — Performance, a11y, SEO, tests

- **Objective:** launch readiness.
- **Files:** catalog caching, sitemap/robots, metadata, JSON-LD, dialogs, skeletons, tests, CI.
- **Dependencies:** Batches 1-9.
- **Risks:** cache invalidation bugs.
- **Tests:** Lighthouse/axe, Playwright purchase flow, unit tests for pricing/auth, `npm audit` clean, `next build` in CI.
- **Acceptance:** no critical audit findings; a11y checks pass on core pages; purchase E2E green; documented cache invalidation.

---

## K. Baseline (recorded)

| Item | Value |
|---|---|
| Original HEAD | `95c0ff4a8476cc19156604d6fbe905f1bb746890` |
| Commit subject / date | `screens` — 2026-08-05 |
| Current branch | `master` (tracks `origin/master`) |
| Remote | `https://github.com/Zakariaa-Adli/ZKR-Ecommerce.git` |
| Git status at start / end | clean / clean (this report is the only new untracked file) |
| Clone handling | Repository already existed at `C:\Users\admin\Documents\ZKR-Ecommerce`; it was not overwritten or re-cloned. |
| Dependencies | Already installed (`node_modules` present); **not reinstalled or upgraded**. Prisma client generated by existing `postinstall`. |
| Node / npm | v24.21.0 / 11.19.0 |
| Next / React / Prisma / NextAuth / TS | 14.2.35 / 18.3.1 / 5.14.0 / 4.24.14 / 5.4.5 |
| Environment files | No `.env` or `.env.local`; only `.env.example` (names/insecure local defaults) |
| Migrations | None (`prisma/migrations` absent and gitignored) |
| Lint | **PASS** — “No ESLint warnings or errors” |
| TypeScript (`tsc --noEmit`) | **PASS** (strict mode) |
| Production build | **FAIL** — `PrismaClientConstructorValidationError` at `/sitemap.xml` page-data collection (no `DATABASE_URL`); Google Fonts fetches also failed |
| Unit tests | **None configured** |
| E2E tests | **None configured** |
| Dependency audit | **21 vulnerabilities**: 5 critical, 6 high, 10 moderate (prod deps) |
| Commands deliberately not run | `prisma db push`, `prisma migrate`, `prisma db seed`, DB queries, Stripe calls, email sends, deploys, commits |
| Files changed | `ZKR_ECOMMERCE_AUDIT.md` only |

---

## Appendix — Quick file index for Phase 1 work

| Concern | Primary files |
|---|---|
| Auth/session | `src/lib/auth.ts`, `src/middleware.ts`, `src/types/next-auth.d.ts`, `src/app/(auth)/**`, `src/services/auth.service.ts`, `src/api/auth/**` |
| Checkout/orders | `src/app/api/checkout/route.ts`, `src/app/api/webhooks/stripe/route.ts`, `src/services/order.service.ts`, `src/app/checkout/**`, `src/app/cart/page.tsx` |
| Cart | `src/stores/cart.store.ts`, `src/services/cart.service.ts` (dead), `src/components/ecommerce/*cart*` |
| Catalog | `src/services/product.service.ts`, `src/services/category.service.ts`, `src/app/(public)/products/**`, `src/app/(public)/page.tsx` |
| Admin | `src/app/(admin)/admin/**`, `src/services/admin-*.service.ts`, `src/components/admin/**` |
| DB | `prisma/schema.prisma`, `prisma/seed.ts`, `src/lib/prisma.ts`, `.env.example`, `.gitignore` |
| Design | `src/app/globals.css`, `tailwind.config.ts`, `src/components/ui/**`, `src/components/layout/**`, `src/components/ecommerce/product-card.tsx` |
| Docs to correct | `Readme.md` (env, scripts, features, API list, theme, security, demo accounts) |

---

*End of Phase 0 audit. No implementation has been started.*
