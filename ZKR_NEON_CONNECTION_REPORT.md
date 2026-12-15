# ZKR Ecommerce — Neon Connection Report

**Date:** 2026-12-14
**Branch:** `master`
**Scope:** Verify the Neon MCP connection, connect Prisma to the existing Neon
project, reconcile the migration history and deploy the pending migration
without losing data.

No credential, connection string, password or key appears in this document.

---

## 1. Existing Neon project

| Item | Value |
| ---- | ----- |
| Project name | `ZKR-Ecommerce` |
| Project ID | `holy-shadow-24489112` |
| Default branch | `production` |
| Branch ID | `br-fragrant-fog-at5qes90` |
| Compute endpoint | `ep-late-dust-atqusmju` |
| Region | AWS US East 1 (N. Virginia) |
| PostgreSQL | 18.7 |
| Database | `neondb` |
| Owner role | `neondb_owner` |

No new project or branch was created. The existing project was used as-is.

## 2. MCP connection verification

The Neon MCP server is reachable and authenticated (account `neon_uria-raw`).

| Call | Result |
| ---- | ------ |
| `NEON_GET_BRANCHES_FOR_PROJECT` | Passed — returned the `production` branch, marked default and primary |
| `NEON_FETCH_DATABASE_FOR_BRANCH` | Passed — one database, `neondb` |
| `NEON_LIST_BRANCH_ENDPOINTS` | Passed — endpoint `ep-late-dust-atqusmju`, state `idle` |
| `NEON_START_ENDPOINT_FOR_PROJECT` | Passed — compute moved to `active` |
| `NEON_GET_SCHEMA_FOR_PROJECT_BRANCH` | Passed — full DDL dump of `public` |
| `NEON_RETRIEVE_PROJECTS_LIST` | Failed — requires `org_id`; not needed, the project ID was known |

The schema dump was used as read-only evidence. All writes were done through
Prisma with the direct connection.

## 3. Database connectivity

- The compute endpoint suspends when idle. The first connection attempt failed
  with `P1001` until the endpoint was started.
- The direct host resolves to IPv4 and IPv6. IPv6 is unreachable from this
  machine, so the first Prisma CLI attempt can fail with `P1001` before the
  IPv4 address is used. A retry succeeds. This is a local network condition,
  not a Neon fault.
- The pooled host (`-pooler`) worked on the first attempt for runtime queries.
- Because the endpoint suspends when idle, the first query of a build or a
  cold server can fail. `src/lib/prisma.ts` now retries `P1001`, `P1002` and
  `P2024` up to 3 times (1s, 2s, 3s) and always rethrows the last error. The
  database tests use the same idea in `tests/db-connect.ts`.

## 4. Prisma configuration

- `prisma/schema.prisma` already used `DATABASE_URL` (pooled) and
  `DIRECT_URL` (direct). No schema change was needed.
- A local `.env.local` was created (gitignored, never committed) with the
  pooled and direct URLs for the `production` branch, `NEXTAUTH_URL`,
  `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_APP_NAME` and a freshly generated
  `AUTH_SECRET` / `NEXTAUTH_SECRET`.
- `NODE_ENV` must **not** be set in `.env.local`. It overrides the value Next.js
  sets for `next build` and mixes the development and production React
  runtimes, which fails prerendering with
  `Cannot read properties of null (reading 'useContext')`.

## 5. Migration history inspection

The live database was **not** empty and was **not** a fresh database.

| Check | Finding |
| ----- | ------- |
| Tables in `public` | Full application schema already present |
| `_prisma_migrations` rows | One row: `20260621095157_init`, applied 2026-07-13 |
| Repo migrations | `20261214000000_init`, `20261214000100_password_changed_at` |
| Match | No. The recorded name did not exist in the repo |

Cause: the original migrations were created in June while
`prisma/migrations/` was gitignored. The folder was later recreated as a new
baseline in December, so the recorded name and the repo name diverged.

**Drift measurement** (`prisma migrate diff --from-url <direct> --to-schema-datamodel`):

```sql
ALTER TABLE "users" ADD COLUMN "passwordChangedAt" TIMESTAMP(3);
```

That was the only difference. The existing schema matched the repo baseline
exactly, and the missing column is nullable, so no data loss was possible.

## 6. Reconciliation procedure (executed)

1. Backed up the `_prisma_migrations` row to `/tmp/prisma-migrations-backup.json`.
2. Confirmed the row was the only one and was finished, not rolled back.
3. Updated that single row: `migration_name` to `20261214000000_init` and
   `checksum` to the SHA-256 of the repo baseline file
   (`108b66a54bc7ffe6748f61e164d715cb16f03a61766d76f2c64f5f00026abd06`).
4. `prisma migrate status` then reported exactly one pending migration.
5. `prisma migrate deploy` applied `20261214000100_password_changed_at`.

No table, row or column was dropped. No `db push`, no `migrate reset`, no
manual SQL against application tables.

## 7. Verification after deployment

| Check | Result |
| ----- | ------ |
| `prisma migrate status` | `Database schema is up to date!` |
| `prisma migrate diff` (db → schema) | Empty migration |
| `prisma validate` | Passed |
| `prisma generate` | Passed |
| `npm run test:db` | 2 passed, 0 failed |
| `npm run test:auth` | 4 passed, 0 failed |
| `npm run test:auth:http` | 1 test passed, 0 failed (full HTTP auth lifecycle; temporary rows removed) |
| `npm run test:orders` / `npm run test:stripe:offline` | Passed; temporary user/product/variant/order rows removed, counts unchanged |
| Data before | 3 users, 32 products, 13 categories, 3 pages, 0 orders |
| Data after | 3 users, 32 products, 13 categories, 3 pages, 0 orders |

The database integration test creates one `@example.invalid` user and deletes
it again. It does not touch catalog or customer rows.

## 8. Application verification against the real database

`npm run build` now succeeds and prerenders all 47 routes, including `/about`
and `/sitemap.xml`, which previously failed without a database.

With `npm run dev`, these routes returned HTTP 200 and rendered live data:

| Route | Result |
| ----- | ------ |
| `/` | 200, real catalog |
| `/products` | 200, real product links |
| `/about` | 200, live counts 32 products / 13 categories / 0 orders |
| `/categories` | 200 |
| `/sitemap.xml` | 200, valid XML |
| `/login`, `/cart`, `/track-order` | 200 |
| `/products?search=`, `?category=`, `?sort=price_asc`, `?sort=price_desc` | 200, correct filtered and ordered results |
| `/products/does-not-exist` | 404 (in a production server) |

## 9. Storefront fixes found during verification

- Unknown product slugs returned HTTP 200 because a `loading.tsx` boundary
  above the page streamed the response before `notFound()`. The listing page
  and its loading skeleton moved to `products/(browse)`. The detail route is
  outside that group and now returns 404.
- Unknown `sort` values left the query unordered. They now fall back to
  `newest`.

## 10. Remaining blockers

- No Stripe keys: checkout and webhooks are still unverified.
- No Resend key: verification, reset and order emails are still unverified.
- No OAuth credentials: Google and GitHub sign-in stay disabled.
- The `production` branch is the only branch. There is no separate
  development or preview branch, so local work runs against production data.
  Create a branch before any risky data work.
