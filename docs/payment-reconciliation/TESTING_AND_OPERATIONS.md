# Testing and Operations

> Final status (2026-12-19): M8 real Stripe Test Mode E2E scenarios A–F passed on the running application with real Stripe Test Mode, Stripe CLI 1.56.4 webhook forwarding, disposable PostgreSQL 16 and disposable Redis 7. Linux CI `Payment Verification` also passed on the same verified code. Earlier sections labeled PREPARED — NOT EXECUTED or BLOCKED are historical preparation records and are superseded by the final M8 verification section below.

## Safe defaults

Never run migration, reset, seed, payment or refund commands against production without explicit approval and a verified backup. Never print credentials, webhook secrets or connection strings. A dummy URL is not a database.

## Offline test commands

```bash
npm run test:m1          # payment data foundation (11 tests)
npm run test:m2          # checkout M2/M2.1 (39 tests)
npm run test:recovery    # reservation/release transaction helpers (3 tests)
npm run test:m3          # webhook inbox, strict verification, outbox (12 tests)
npm run test:m4          # admin transitions and reservation guards (6 tests)
npm run test:m5          # refund lifecycle (10 tests)
npm run test:m6          # reconciliation worker and auth helper (7 tests)
npm run test:m7          # logging, rate limit, health snapshot, recovery, body/email redaction (10 tests)
npm test                 # base security/policy suite (65 tests)
npm run test:stripe:offline # strict local signed webhook verification with mocked Stripe responses (5 tests)
```

All M1–M7 suites are **offline/mocked/in-memory**; they do not contact Stripe or PostgreSQL and do not prove database concurrency. Real database concurrency is covered separately by `npm run test:payments:db` against a disposable PostgreSQL instance (see below). `npm run test:stripe:offline` is an offline suite with local Stripe signature verification and mocked Session/PaymentIntent responses; it makes no Stripe API calls and requires no database or production build.

## TypeScript, lint and Prisma validation

```bash
npx tsc --noEmit
npm run lint
DATABASE_URL='postgresql://local:local@127.0.0.1:5432/zkr_validate' \
DIRECT_URL='postgresql://local:local@127.0.0.1:5432/zkr_validate' \
npx prisma validate
DATABASE_URL='postgresql://local:local@127.0.0.1:5432/zkr_validate' \
DIRECT_URL='postgresql://local:local@127.0.0.1:5432/zkr_validate' \
npx prisma generate
```

`prisma validate` checks only schema syntax/relationships. It does not apply migrations.

## Migrations (all additive; applied only to disposable test databases)

- `20261215000000_m1_payment_data_foundation`
- `20261216000000_m2_1_active_checkout_slot`
- `20261216010000_m5_refund_idempotency` (adds nullable unique `refunds.idempotencyKey`)
- `20261216020000_m6_reconciliation_lease` (adds lease columns and partial unique index on `reconciliation_runs(jobName) WHERE status = 'RUNNING'`)
- `20261216030000_m1_consumed_at` (adds nullable `inventory_reservations.consumedAt`)
- `20261216040000_outbox_lease_token` (adds nullable `outbox_messages.leaseToken`)
- `20261216050000_payment_invariants` (adds `NOT VALID` CHECK constraints for positive refund amount, non-negative `orders.amountRefundedMinor`, positive reservation quantity and non-negative product/product variant stock)

Apply only to an approved disposable PostgreSQL database, using `prisma migrate deploy` only:

```bash
# Verify target host/database first; never use production.
npx prisma migrate deploy
npx prisma generate
```

Do **not** use `prisma migrate dev` or `prisma db push` on any shared database. Prisma schema cannot express the M6 partial unique index `reconciliation_runs_single_running_job_key` or the Batch E CHECK constraints, so those commands can report drift or try to drop database-only invariants. `prisma migrate deploy` applies committed SQL migrations without rewriting them.

### Migration prechecks and rehearsal

Run these read-only prechecks on the target database before applying migrations and before validating constraints:

```sql
-- 1. Duplicate Order.paymentId (before any UNIQUE index on orders.paymentId)
SELECT "paymentId", COUNT(*) FROM "orders"
WHERE "paymentId" IS NOT NULL
GROUP BY "paymentId" HAVING COUNT(*) > 1;

-- 2. Negative stock
SELECT id, stock FROM products WHERE stock < 0;
SELECT id, stock FROM product_variants WHERE stock < 0;

-- 3. Legacy active attempts
SELECT "userId", "activeSlot", COUNT(*) FROM payment_attempts
WHERE "activeSlot" IS NOT NULL
GROUP BY "userId", "activeSlot" HAVING COUNT(*) > 1;
SELECT id, status, "activeSlot" FROM payment_attempts
WHERE "activeSlot" IS NOT NULL AND status NOT IN ('CREATING', 'OPEN');

-- 4. Multiple RUNNING reconciliation runs per job
SELECT "jobName", COUNT(*) FROM reconciliation_runs
WHERE status = 'RUNNING'
GROUP BY "jobName" HAVING COUNT(*) > 1;

-- 5. Invalid financial values before checking Batch E constraints
SELECT id FROM refunds WHERE "amountMinor" <= 0;
SELECT id FROM orders WHERE "amountRefundedMinor" < 0;
SELECT id FROM inventory_reservations WHERE quantity <= 0;
```

After fixing legacy rows, validate the `NOT VALID` constraints explicitly:

```sql
ALTER TABLE "refunds" VALIDATE CONSTRAINT "refunds_amountMinor_positive";
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_amountRefundedMinor_nonnegative";
ALTER TABLE "inventory_reservations" VALIDATE CONSTRAINT "inventory_reservations_quantity_positive";
ALTER TABLE "products" VALIDATE CONSTRAINT "products_stock_nonnegative";
ALTER TABLE "product_variants" VALIDATE CONSTRAINT "product_variants_stock_nonnegative";
```

Migration rehearsal result (2026-12-17): **PASS** on disposable PostgreSQL 19 (embedded cluster on loopback `127.0.0.1:55432`, temporary data directory, databases `zkr_audit` and `zkr_legacy`; no Neon or `.env.local` use).

- Clean database `zkr_audit`: all 9 migrations applied in order with `npx prisma migrate deploy`; `npx prisma migrate status` reported up to date. Inspection after deploy: 43 tables, 5 NOT VALID CHECK constraints all with `convalidated=false`, partial unique index `reconciliation_runs_single_running_job_key ON reconciliation_runs("jobName") WHERE status='RUNNING'`, and expected foreign keys/uniqueness constraints present.
- Legacy rehearsal `zkr_legacy`: migrations 1–8 applied, then representative invalid legacy rows inserted (negative product stock -3/-2, negative `orders.amountRefundedMinor` -5, zero `refunds.amountMinor`, zero reservation quantity). Migration 9 (`20261216050000_payment_invariants`) applied successfully; invalid legacy rows were retained while `convalidated=false`; a new invalid update was rejected with PostgreSQL SQLSTATE `23514`; precheck SQL returned one row for each invalid condition. Cleanup plus `ALTER TABLE ... VALIDATE CONSTRAINT` for all five constraints succeeded (`convalidated=true`); invalid writes remained rejected afterward.
- No historical migration was modified. No application/schema mismatch was found in the rehearsed chain.

Linux CI rehearsal result (2026-12-17, authoritative native Linux environment): GitHub Actions run https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50028222967 **completed / success** on commit `db59f28` (Ubuntu `ubuntu-26.04` runner, Node `v20.20.2`, npm `10.8.2`, Prisma `5.14.0`, service containers `postgres:16-alpine` -> PostgreSQL 16.16 and `redis:7-alpine` -> Redis 7.4.12).

- Disposable PostgreSQL target guard confirmed `DATABASE_URL`/`DIRECT_URL` pattern `postgresql://postgres:*@127.0.0.1:5432/zkr_ci` and Redis target `redis://127.0.0.1:6379/0` before tests; no secrets, Neon, `.env.local` or production URLs were used.
- Clean `zkr_ci`: `npx prisma migrate deploy` applied all 9 migrations in order; `npx prisma migrate status` reported `Database schema is up to date!`.
- Native Prisma: normal generated Linux client, no WASM variables (workflow fails if `PAYMENT_DB_USE_PG_DRIVER`, `PAYMENT_DB_GENERATED_CLIENT` or `PAYMENT_DB_PG_ADAPTER_MODULE` is set). `npm run test:payments:db` = **8 passed, 0 failed, 0 skipped** (DB-A–DB-H).
- Legacy rehearsal `zkr_ci_legacy`: migrations 1–8 applied via `prisma db execute`; representative invalid rows inserted (stock -3/-2, order amountRefundedMinor -5, refund amountMinor 0, reservation quantity 0); migration 9 applied retaining invalid rows; all 5 constraints confirmed `NOT VALID` (`convalidated=false`); new invalid writes rejected by `products_stock_nonnegative`; legacy rows cleaned; all 5 constraints validated (`convalidated=true`) and invalid writes remained rejected. First CI run `50027464018` failed because validation ran before cleanup; fixed in commit `db59f28`. No historical migration was modified.

## Database integration tests

Use only an approved disposable PostgreSQL database. Verify the actual connection target before running. On 2026-12-17 a disposable PostgreSQL 19 cluster was started from temporary npm package `embedded-postgres@19.0.0-beta.20` under `C:/Users/admin/AppData/Local/Temp/zkr-pg` on loopback `127.0.0.1:55432` (databases `zkr_audit` and `zkr_legacy`). Isolation was verified in SQL (`current_database=zkr_audit`, user `postgres`, address `127.0.0.1/32`); no `.env.local` or Neon URL was used. Windows Application Control blocks the native Prisma engine DLL here, so integration tests used an optional test-only WASM driver-adapter client in the temp folder. Production runtime code was not changed; without those test env vars the suite skips.

### Payment PostgreSQL integration suite

`tests/payment-db.integration.test.ts` runs only when both variables below are set. The URL must differ from `DATABASE_URL` and `DIRECT_URL`; the suite refuses to run otherwise. Apply all migrations to that disposable database first.

```bash
PAYMENT_DB_INTEGRATION_URL='postgresql://USER:PASS@DISPOSABLE_HOST:5432/DISPOSABLE_DB' \
PAYMENT_DB_INTEGRATION_CONFIRM_DISPOSABLE=1 \
npm run test:payments:db
```

Without those variables the suite reports tests as skipped. A skipped result is not PostgreSQL verification.

Current integration coverage in `tests/payment-db.integration.test.ts` (8 tests): DB-A PAID confirmation/consumption/rollback/idempotency; DB-B concurrent refund reservation; DB-C refund attachment monotonicity/conflict and concurrent webhook-before-attachment race; DB-D outbox lease-token fencing and expired-lease reclaim; DB-E reconciliation lease renewal/takeover/fencing and bounded dead-letter requeue; DB-F `NOT VALID` CHECK constraints rejecting invalid money/quantity/stock values; DB-G webhook release rules for open, paid, complete-unpaid, late-paid, duplicate and expired events (and unchanged-state `PAYMENT_VERIFICATION_REVIEW` OrderTransition assertions added in M8); DB-H concurrent dead-letter requeues and concurrent outbox claims. Note: mission-requested DB-D inventory release is covered by project DB-G; operational workers by DB-D/DB-E/DB-H; schema invariants by DB-F.

Real PostgreSQL result (2026-12-17, `zkr_audit` after full migration chain, test-only WASM driver adapter): **8 passed, 0 failed, 0 skipped** in two consecutive runs. Without integration env: 8 skipped. This Windows result is WASM-adapter evidence only.

Native Linux CI result (2026-12-17, authoritative native Prisma evidence): GitHub Actions run https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50028222967 **completed / success** on commit `db59f28`, Ubuntu 26.04.1 LTS runner (`ubuntu-26.04`), Node `20.20.2`, npm `10.8.2`, Prisma `5.14.0`. Disposable PostgreSQL 16.16 service at `127.0.0.1:5432/zkr_ci`; integration step used `PAYMENT_DB_INTEGRATION_URL=postgresql://postgres:zkr_ci_local_only@127.0.0.1:5432/zkr_ci`, `PAYMENT_DB_INTEGRATION_CONFIRM_DISPOSABLE=1`, and overrode `DATABASE_URL`/`DIRECT_URL` to dummy different URL `postgresql://local:local@127.0.0.1:5432/zkr_unused` to satisfy the suite's URL-difference guard. `npm run test:payments:db`: **8 passed, 0 failed, 0 skipped** (DB-A through DB-H); no native engine loading errors.

### Windows host Prisma check (historical; superseded by Linux CI above)

- Host: Node `v24.21.0`, npm `11.19.0`, Prisma CLI/Client `5.14.0`, Windows x64. Native query engine loading fails in normal client initialization with `PrismaClientInitializationError` and `Details: An Application Control policy has blocked this file` for `node_modules/.prisma/client/query_engine-windows.dll.node`. `query-engine-windows.exe` returns Permission denied; `schema-engine-windows.exe` works.
- Code Integrity Operational log shows Event IDs `3033`/`3077`: the DLL `did not meet the Enterprise signing level requirements or violated code integrity policy (Policy ID:{0283ac0f-fff1-49ae-ada1-8a933130cad6})`. AppLocker policy is empty; registry shows `VerifiedAndReputablePolicyState=1`; no WSL, Docker, local PostgreSQL or Redis binaries exist.
- Fresh disposable PostgreSQL 19 cluster (`zkr_native_verify`, loopback `127.0.0.1:55433`, SQL identity `postgres@127.0.0.1/32`) applied all 9 migrations with `prisma migrate deploy`; schema inspection showed 43 tables, 5 `NOT VALID` checks (`convalidated=false`) and the partial unique index.
- Native-engine run of `npm run test:payments:db` (normal generated client, no WASM variables): **0 passed, 8 failed, 0 skipped** — DB-A–DB-H fail before database work with the blocked DLL error. This is **not** native database verification. The earlier WASM 8/8 result is test-only evidence. Native verification must be repeated on a Linux/CI/unrestricted Windows environment.
- Real local Redis integration on Windows: **NOT RUN** — no redis-server/redis-cli/Docker/WSL/Memurai/Valkey service is available. Real Redis integration is now **PASS** on Linux CI (`redis:7-alpine`, Redis 7.4.12, 5/5 passed, 0 skipped; see Final validation summary). M7 mocked Redis tests (10/10) remain separate mock evidence.

On Windows, only the earlier WASM-adapter PostgreSQL run and offline suites are verified; native Prisma engine execution and production build remain blocked by host policy. The passing Linux CI run above provides native Prisma, build and real Redis evidence; no Windows security policy was changed.

Email delivery note (F-06): outbox lease fencing prevents stale workers from marking rows sent/failed and DB-D/DB-H verify token fencing and concurrent claiming. Resend SDK 3.2.0 has no typed idempotency-key option. A crash after provider acceptance and before `markSent` can resend on retry; treat delivery as **at-least-once/best-effort**, not exactly-once. Recovery: confirm provider delivery status for the order/recipient before requeueing a stale/dead-letter confirmation email; never assume the first attempt failed just because local `markSent` is missing.

Email redaction note (F-14): `describeEmailFailure` logs only safe error code/name, and the structured logger redacts recipient keys (`to`, `cc`, `bcc`, `from`, `replyTo`, `recipient`, `recipientEmail`) and email-like values. Raw provider errors, headers and recipient data must not be written to logs.

## Operational endpoints and secrets

Set in untracked environment configuration:

- `RECONCILIATION_SECRET` — required by `POST /api/internal/reconciliation`.
- `OPERATIONS_SECRET` — required by `GET /api/internal/health`, `GET /api/internal/metrics`, `POST /api/internal/recovery`.
- `STRIPE_WEBHOOK_SECRET` — required by `/api/webhooks/stripe`.
- `STRIPE_EXPECTED_MODE` — required `test` or `live`; must match `STRIPE_SECRET_KEY` and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` key modes. Invalid or contradictory settings fail closed: checkout returns 503 `stripe_mode_invalid` before attempt/order creation, stock reservation or any Stripe call (existing verification sites also flag review); webhook and reconciliation return 503.
- `REDIS_URL` — enables the shared atomic Redis rate limiter for operational endpoints. In production, missing Redis or Redis errors return 503 `Rate limit service unavailable` (fail closed). Non-production falls back to an in-memory limiter.
- `OPERATIONAL_CLIENT_IP_HEADER` — optional trusted proxy header name (for example `x-edge-client-ip`) whose first value is used for rate-limit keys. `x-forwarded-for`, `x-real-ip` and `forwarded` are always rejected and map to `unknown-client`.

Headers accepted: `x-reconciliation-secret` / `x-operations-secret` or `Authorization: Bearer <secret>`. Missing server secret returns 503; wrong secret returns 401. Operational endpoints enforce separate pre-auth and post-auth limits (health/metrics 120/min each phase; recovery pre-auth 60/min and post-auth 10/min; reconciliation pre-auth 60/min and post-auth 30/min). Exceeded limits return 429 with `Retry-After`; unavailable rate-limit service in production returns 503. Webhook bodies are limited to 256 KiB; recovery and reconciliation JSON bodies are limited to 16 KiB. Oversized bodies return 413; non-empty non-JSON bodies return 415; malformed JSON returns 400. Endpoints return safe counts only.

### Run reconciliation manually

```bash
curl -X POST https://YOUR_HOST/api/internal/reconciliation \
  -H "x-reconciliation-secret: $RECONCILIATION_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"limit":25}'
```

Bounded work per run; overlapping runs are skipped by the database lease (`ALREADY_RUNNING`). A scheduler fallback is external cron calling this endpoint; do not assume Neon Functions/Triggers exist until verified in the project.

### Health and metrics

```bash
curl https://YOUR_HOST/api/internal/health \
  -H "x-operations-secret: $OPERATIONS_SECRET"
curl https://YOUR_HOST/api/internal/metrics \
  -H "x-operations-secret: $OPERATIONS_SECRET"
```

Health status is `ok`, `degraded` or `unhealthy`. Degraded triggers include dead-letter/failed webhooks, needs-review records, outbox dead letters/failures, stale RUNNING reconciliation lease or failed latest run. JSON metrics include attempt/webhook/outbox/refund status counts and needs-review gauges; alert integration can poll these or use the reconciliation alert callback.

### Dead letters and failed outbox inspection

Inspect non-production data with read-only SQL or Prisma Studio:

- `webhook_events` where `status IN ('DEAD_LETTER','NEEDS_REVIEW','FAILED')`.
- `outbox_messages` where `status IN ('DEAD_LETTER','FAILED')`.
- `orders`/`payment_attempts` where `needsReview = true`.
- `refunds` where `status = 'PENDING'` or `failureReason LIKE 'NEEDS_REVIEW:%'`.
- `reconciliation_runs` latest rows and `counts`.

Never log raw payloads, customer PII, secrets or connection strings.

### Recovery procedures

1. **Requeue dead-letter outbox messages** (bounded, rate limited, operationally safe):

```bash
curl -X POST https://YOUR_HOST/api/internal/recovery \
  -H "x-operations-secret: $OPERATIONS_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"action":"requeue_outbox","limit":25}'
```

Optional `"id":"<outboxId>"` targets one message. The message returns to PENDING with attempts reset; the next reconciliation/outbox run attempts delivery.

2. **Webhook retries**: failed events with `nextAttemptAt` become claimable on Stripe redelivery or replay. Stale PROCESSING leases are released to FAILED by reconciliation. Dead-letter webhook events require inspecting diagnostics and authoritative Stripe objects; resend from Stripe dashboard/CLI only after confirmation. No automatic financial correction is performed.
3. **Needs-review payment/refund records**: inspect Stripe Session/PaymentIntent/Refund IDs and local transitions before any manual correction. Do not change orders directly without audit and backup.
4. **Outbox delivery failures**: fix provider/configuration and requeue; outbox dedupe key prevents duplicate confirmation rows. Remember delivery is at-least-once: after a worker crash between provider acceptance and local success recording, check provider delivery logs before resending.
5. **Stale reconciliation run**: expired lease is reclaimed on next run; verify no long-running worker remains.

## Linux CI verification workflow

- Workflow: `.github/workflows/payment-verification.yml` (`Payment Verification`); triggers `push` to `master`, `pull_request` and `workflow_dispatch`; minimal `permissions: contents: read`; no secrets; no deployment job; concurrency cancels superseded runs on the same ref.
- Job on `ubuntu-latest` (actual image `ubuntu-26.04`): Node 20 LTS via `actions/setup-node@v4`; `npm ci`; PostgreSQL 16 and Redis 7 service containers with health checks; guards for disposable targets and absent WASM variables; Prisma validate/generate; `prisma migrate deploy` + `migrate status`; native `test:payments:db`; legacy rehearsal on `zkr_ci_legacy`; production build with disposable DB and dummy Stripe/email values; all offline suites, `tsc --noEmit`, `lint`; real Redis `test:redis:integration`.
- Actual run: https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50028222967 — **completed / success** on commit `db59f28`. M8 audit-fix run: https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50034303403 — **completed / success** on commit `1b10973f75496701f30d88abc66d56356bdaadf6` (see section below). To run manually: `gh workflow run payment-verification.yml` (or Actions UI). Local `npm run test:redis:integration` without `REDIS_INTEGRATION_URL` skips 5 tests by design and is not real Redis evidence.
- Runner note: GitHub reports a non-blocking Node 20 deprecation warning because `actions/checkout@v4` and `actions/setup-node@v4` run on Node 24 action runtime; application commands run on installed Node `20.20.2`.

## Playwright frontend browser audit (2026-12-19)

- Added `tests/frontend-audit.mjs` (plain Node ESM using the existing `playwright` devDependency) and a second independent job `frontend-browser-audit` in `.github/workflows/payment-verification.yml`.
- The job runs on `ubuntu-latest` with disposable `postgres:16-alpine` (`zkr_ci`) and `redis:7-alpine`, applies 9 migrations, seeds the demo catalog with disposable non-production credentials (`SEED_ADMIN_EMAIL=audit-admin@example.invalid`, `SEED_DEMO_USERS=true`), builds the production app with dummy Stripe test keys, starts it on `127.0.0.1:3000`, installs Playwright Chromium and runs the audit. No production credentials, Neon, live Stripe keys or real customer data are used.
- Coverage: customer desktop journey (login with open-redirect test, home, catalog, product detail/Add to Cart, cart quantity, checkout fields/summary, cancel page, track-order, account overview/orders/wishlist/settings, compare), admin desktop (dashboard/orders/products/new product/customers, hidden storefront chrome), mobile 390×844 (menu dialog/scroll lock/Escape/links, catalog, product, cart, checkout, account orders), tablet 768×1024 storefront and admin orders. Checks assert HTTP status, key content/labels, no broken images, no document-level horizontal overflow, no console/page errors or failed requests.
- Outputs: 27 full-page screenshots uploaded as artifact `frontend-audit-screenshots` (paths under `${{ runner.temp }}/frontend-audit`); review key screenshots for visual changes. Latest run https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50475997427 on `653daba` — **completed / success**, **111 checks passed, 0 failed**; Linux verification job also passed (build 48/48, DB 8/8, Redis 5/5, offline 167/167, TypeScript/lint).
- Local run requires a disposable migrated/seeded database, production build/start and Playwright Chromium; the Windows host cannot run native Prisma/build due Application Control, so Linux CI is authoritative. This browser audit covers UI rendering/layout/accessibility basics and client interactions only; real Stripe hosted Checkout/refund states remain covered by the separate M8 workflow.

## Final validation summary (2026-12-17, Linux CI authoritative)

- CI run: https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50028222967 (commit `db59f28`) — completed / success; Ubuntu 26.04.1 LTS runner, Node `v20.20.2`, npm `10.8.2`, Prisma `5.14.0`, Next.js `14.2.35`.
- `npx prisma validate` and `npx prisma generate`: PASS (normal Linux native client; no WASM variables).
- Disposable PostgreSQL 16.16 (`127.0.0.1:5432/zkr_ci`): all 9 migrations applied with `prisma migrate deploy`; `prisma migrate status` up to date; legacy rehearsal on `zkr_ci_legacy` PASS.
- `npm run test:payments:db`: **8 passed, 0 failed, 0 skipped** (DB-A–DB-H) with native Prisma; 0 native engine errors.
- `npm run build` with disposable DB and dummy Stripe test/email values: **exit code 0**; `✓ Compiled successfully`; lint/types PASS; `✓ Generating static pages (48/48)`; static `/about` and `/sitemap.xml` generated.
- `npm run test:redis:integration` on real Redis 7.4.12 (`redis:7-alpine`, `redis://127.0.0.1:6379/0`): **5 passed, 0 failed, 0 skipped** — real ioredis two-client shared atomic Lua counters, concurrent 24-request limit 5, pre/post-auth buckets, spoofed forwarded IP rejection, expiry/reset, production fail-closed 503, health endpoint HTTP 503.
- Offline: `test:m1` 11, `test:m2` 38, `test:recovery` 3, `test:m3` 12, `test:m4` 6, `test:m5` 10, `test:m6` 7, `test:m7` 10, `npm test` 62, `test:stripe:offline` 5: all pass, 0 fail, 0 skip; `npx tsc --noEmit` PASS; `npm run lint` PASS.
- Distinction: Linux native PostgreSQL = 8/8 (authoritative); Windows embedded PostgreSQL 19 WASM test adapter = 8/8 (test-only historical); M7 mocked Redis = 10/10; real Redis = 5/5 Linux CI; Stripe offline signed tests = 5/5; local Redis run without env = 5 skipped (guard).
- Windows status remains historical: native Prisma run 0 pass / 8 fail / 0 skip (blocked DLL); build static export failed on blocked DLL. Windows policy unchanged; Linux CI supersedes for native/build/Redis evidence.

## M8 audit-fix verification (2026-12-17, Linux CI authoritative)

- Commit `1b10973f75496701f30d88abc66d56356bdaadf6` was pushed to `origin/master` (fast-forward from `5ad79f6`). GitHub Actions `Payment Verification` run https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50034303403 — **completed / success** on that exact SHA.
- Prisma validate/generate PASS; native Linux Prisma engine loaded. All 9 migrations applied to disposable PostgreSQL 16; `prisma migrate status` reported 9 migrations found and schema up to date; legacy rehearsal on `zkr_ci_legacy` PASS.
- `npm run test:payments:db`: **8 passed, 0 failed, 0 skipped** (DB-A–DB-H). DB-G passed with the new unchanged-state `PAYMENT_VERIFICATION_REVIEW` OrderTransition assertions.
- `npm run build`: exit 0; compiled successfully; 48/48 static pages generated.
- `npm run test:redis:integration`: **5 passed, 0 failed, 0 skipped** on real Redis 7.
- Offline/static: M1 11, M2 39, recovery 3, M3 12, M4 6, M5 10, M6 7, M7 10, `npm test` 62, `test:stripe:offline` 5 = 165 passed, 0 failed, 0 skipped; `npx tsc --noEmit` PASS; `npm run lint` PASS.
- No integration tests were skipped.

## M8 Stripe Test Mode preflight checklist (historical pre-execution; completed before the 2026-12-19 run)

Historical execution status (2026-12-17, superseded 2026-12-19): **BLOCKED** — M8 had not started at that time; no Stripe API request, payment, refund or email was made then. Baseline preflight found all required Stripe, Redis, operational and email variables unset and no repository secrets; `.env.local` contained only remote Neon database URLs plus app/auth URL values and was not used. Stripe CLI, WSL, Docker and local PostgreSQL/Redis were unavailable; Windows native Prisma is blocked by host policy. Full offline audit found and fixed two defects: early checkout mode fail-closed before any Stripe request (M2 regression, 39 tests), and the required `PAYMENT_VERIFICATION_REVIEW` OrderTransition on webhook review (DB-G assertions). Both fixes were verified in Linux CI run `50034303403` on `1b10973` with zero skipped tests. At that earlier time scenarios A–F had not been executed because Test Mode credentials and disposable infrastructure were not yet configured; they passed on 2026-12-19 (see final section).

Historical readiness gate at that time (superseded 2026-12-19): **BLOCKED** — configuration and disposable infrastructure were missing. Linux CI on `1b10973` passed as recorded above. Do not use live keys. Do not paste credentials into chat or logs. Configure secrets locally in untracked files or through approved GitHub Secrets only.

### M8 preflight checklist (complete before any external request)

**Stripe**

- [ ] Authorized Stripe account with **Test Mode enabled**.
- [ ] `STRIPE_SECRET_KEY=sk_test_...` (Test Mode secret key).
- [ ] `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...` (Test Mode publishable key).
- [ ] Test Mode webhook signing secret `STRIPE_WEBHOOK_SECRET=whsec_...`.
- [ ] `STRIPE_EXPECTED_MODE=test`.
- [ ] Stripe CLI or an explicitly configured Test Mode webhook endpoint forwarding to `http://127.0.0.1:3000/api/webhooks/stripe` (or the chosen local app URL).

**Required webhook event types (already required by the architecture and code)**

- Payment confirmation: `checkout.session.completed`, `checkout.session.async_payment_succeeded`.
- Unpaid release: `checkout.session.expired`, `checkout.session.async_payment_failed`.
- Verified refunds: `refund.created`, `refund.updated`, `refund.failed`, `charge.refunded`.

Stripe CLI or Test Mode endpoint command:

```bash
stripe listen --forward-to http://127.0.0.1:3000/api/webhooks/stripe \
  --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.expired,checkout.session.async_payment_failed,refund.created,refund.updated,refund.failed,charge.refunded
```

Use the CLI-provided `whsec_...` in the local server environment, or configure a Test Mode webhook endpoint URL with the same events.

**Disposable infrastructure**

- [ ] Isolated PostgreSQL database with `DATABASE_URL` and `DIRECT_URL`; verify host/name before applying migrations with `prisma migrate deploy`.
- [ ] Isolated Redis instance with `REDIS_URL` for shared rate limits.
- [ ] Linux runtime with native Prisma (Windows host native Prisma remains blocked by host policy).
- [ ] Local application URL and authentication secrets: `NEXTAUTH_SECRET`, `NEXTAUTH_URL`, `NEXT_PUBLIC_APP_URL`.
- [ ] Operational secrets for endpoint checks: `RECONCILIATION_SECRET`, `OPERATIONS_SECRET`.
- [ ] Safe test email sink: `EMAIL_FROM` and optional test `RESEND_API_KEY` directed only to a controlled test destination; never real customer recipients.

**Verification safeguards**

- [ ] Verify `STRIPE_SECRET_KEY` starts with `sk_test_`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` starts with `pk_test_`, and `STRIPE_EXPECTED_MODE=test` before any external request. The app fails closed on missing or contradictory mode configuration.
- [ ] Verify the actual database host and database name are disposable, and set `PAYMENT_DB_INTEGRATION_CONFIRM_DISPOSABLE=1` for the integration suite.
- [ ] Verify the Redis endpoint is disposable and not shared with production.
- [ ] Verify no production or Neon connection is used; never reuse `.env.local` from this host.
- [ ] Never print, log, screenshot or commit secret values, connection strings or raw payment payloads.
- [ ] Never commit `.env` or `.env.local` files; configure them locally as untracked files or through approved GitHub Secrets. Never paste secrets into ChatGPT or any chat.
- [ ] Stop immediately on ambiguous or mixed configuration (missing value, live-prefixed key, unknown host, or shared infrastructure).
- [ ] Do not invent credentials or treat dummy values/offline mock suites as evidence of Stripe Test Mode connectivity.

### End-to-end M8 checklist (historical pre-execution; final verified results are in the last section)

- [ ] Complete the M8 preflight checklist above; verify safeguards and confirm M8 execution authorization.
- [ ] Migrations applied to disposable DB; `prisma generate` succeeds; no schema drift errors.
- [ ] Checkout happy path with Stripe test card creates one Order + PaymentAttempt + RESERVED reservations; duplicate key/active cart reuses attempt or returns 409.
- [ ] Duplicate/concurrent checkout attempts do not create duplicate orders/Sessions; expired/uncertain outcomes handled per policy.
- [ ] Real signed `checkout.session.completed` verifies Session + PaymentIntent (test livemode), marks PAID/CONFIRMED once, consumes reservations, writes OrderTransition and one outbox row; email sends once.
- [ ] Tampered signature, wrong secret, livemode mismatch, metadata mismatch, amount/currency mismatch, non-succeeded PI, and wrong stored session never mark PAID; review flags set.
- [ ] Duplicate and out-of-order webhook deliveries do not double-confirm or duplicate emails.
- [ ] Expired and async-failed sessions release stock once; paid/refunded/shipped order cannot be released.
- [ ] Partial refund via local refund service/test mode (mocked or controlled test approval) sets `PARTIALLY_REFUNDED`; second refund reaching total sets `REFUNDED`; duplicate refund events do not double-count; failed/canceled refunds do not downgrade succeeded.
- [ ] Outbox failure/retry/dead-letter and recovery requeue tested with controlled provider failure.
- [ ] Reconciliation endpoint confirms a missed verified paid session, releases authoritative expired session, applies verified pending refund, flags mismatches, skips concurrent run, respects limit.
- [ ] Health/metrics reflect states; unauthorized requests return 401/503; rate limit returns 429 when exceeded.
- [x] Rewrite legacy `tests/stripe.webhook.test.ts` as offline strict signed webhook tests (5 passed); still run genuine Stripe test-mode verification and record its results separately.
- [ ] No secrets/PII in logs or responses.

### Local webhook workflow without real Stripe calls

Offline tests use signed/generated events only through mocked Stripe adapters. To exercise the real HTTP route locally, use Stripe CLI test forwarding or generate signed test events with a test-only `STRIPE_WEBHOOK_SECRET`; the route will still call Stripe API to retrieve authoritative Session/PaymentIntent, so real test-mode objects/keys or a controlled test double are required. Do not claim M8 complete until genuine test-mode verification is recorded.

## M8 GitHub Actions Test Mode workflow (historical preparation record; FINAL: executed and passed 2026-12-19)

> Historical note: the statements below describe the pre-execution preparation on 2026-12-17/18 and are superseded. On 2026-12-19 the workflow was executed with the protected environment, configured secrets, verified account and deterministic driver; scenarios A–F passed. See the final M8 verification section below for actual evidence. The statements about a missing driver or failing final gate no longer describe the repository.

### Trigger and safeguards

- Trigger: **`workflow_dispatch` only** (manual). No `push`, `pull_request`, schedule or automatic trigger. Input `confirm_test_mode` must be exactly `I_UNDERSTAND_NON_PRODUCTION`. The job also refuses to run unless the ref is `refs/heads/master`.
- Permissions: `contents: read` only. No write permission, no deployment permission, no production environment.
- Concurrency: group `payment-m8-stripe-test-mode`, `cancel-in-progress: false` (simultaneous M8 runs are blocked; a running job is not cancelled).
- Job timeout: 25 minutes on `ubuntu-latest`. No secrets or logs are uploaded as artifacts.
- Environment: job references GitHub Environment `m8-stripe-test-mode`. Protection rules (required reviewers, for example the repository owner, and deployment branch restriction to `master`) must be configured in repository settings; this YAML does not enforce them. If the environment is not configured, GitHub may create it without protection; create and protect it before the first run. This environment is only for M8 non-production verification.
- Fail-closed guards before any install, build or Stripe CLI start:
  - `STRIPE_SECRET_KEY` starts with `sk_test_`; live key material is rejected.
  - `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` starts with `pk_test_`.
  - `STRIPE_EXPECTED_MODE` equals exactly `test`.
  - `M8_AUTH_SECRET` (32+ characters), `M8_OPERATIONS_SECRET` and `M8_RECONCILIATION_SECRET` are present.
  - `DATABASE_URL` and `DIRECT_URL` equal exactly `postgresql://postgres:zkr_m8_local_only@127.0.0.1:5432/zkr_m8`; `M8_TEST_DATABASE_URL` equals exactly `postgresql://postgres:zkr_m8_local_only@127.0.0.1:5432/zkr_m8_tests`; `REDIS_URL` equals exactly `redis://127.0.0.1:6379/0`; app URLs equal `http://127.0.0.1:3000`.
  - `STRIPE_WEBHOOK_SECRET` is read from GitHub Secrets/environment and must be empty. If it is configured, the guard fails. The workflow obtains the listener secret at runtime.
  - `RESEND_API_KEY` is read from GitHub Secrets/environment and must be empty. If it is configured, the guard fails. Email delivery is disabled (documented non-delivery adapter); no email is sent.
- Early driver gate before dependency install, build, Stripe CLI install/start or app start: the workflow checks for `tests/m8-stripe-e2e.test.ts`. If the file is missing, it exits with a clear message and no Stripe listener starts. If the file exists, the final gate still fails closed in Batch 1 because approved driver execution wiring is not implemented.

### Required GitHub Secrets (exact names)

Configure in repository settings (or on the protected `m8-stripe-test-mode` environment). Never paste secret values into chat, YAML, scripts or documentation.

| Secret name | Required value |
|---|---|
| `STRIPE_SECRET_KEY` | Stripe **Test Mode** secret key (`sk_test_...`) |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | Stripe **Test Mode** publishable key (`pk_test_...`) |
| `M8_AUTH_SECRET` | Random secret, at least 32 characters (used as `AUTH_SECRET`/`NEXTAUTH_SECRET`) |
| `M8_OPERATIONS_SECRET` | Random secret for `/api/internal/health` and `/api/internal/metrics` |
| `M8_RECONCILIATION_SECRET` | Random secret for `/api/internal/reconciliation` (not called by this workflow) |

Do **not** add `STRIPE_WEBHOOK_SECRET` or `RESEND_API_KEY` as GitHub Secrets. The guard reads both from GitHub Secrets/environment and fails if either is configured. The listener's `whsec_...` value is generated per listener session and supplied to the app at runtime.

### Disposable services created by the job

- PostgreSQL service container `postgres:16-alpine` on `127.0.0.1:5432`, local-only credentials `postgres:zkr_m8_local_only`, with two separate disposable databases:
  - `zkr_m8` for the application and production build.
  - `zkr_m8_tests` for `npm run test:payments:db` integration fixtures.
  - All 9 migrations are applied to both databases with `npx prisma migrate deploy`, and the applied count (9) is verified in each. The test suite cannot reset or collide with the live app database. Both databases are destroyed when the job ends.
- Redis service container `redis:7-alpine` on `127.0.0.1:6379/0`. Destroyed when the job ends.
- Ubuntu runner installs Node 20, dependencies from lockfile, and Stripe CLI `1.56.4` from the official `stripe/stripe-cli` GitHub release (`stripe_1.56.4_linux_x86_64.tar.gz`). The workflow verifies the tarball against the hardcoded expected SHA-256 `d0e3f0d3dcdd079cf5aa50358bac476da40d990b52b33bde7c714ee876abac2b` (from the official v1.56.4 release checksum file, verified 2026-12-17) and asserts the exact version `1.56.4`.
- GitHub Actions are pinned to full commit SHAs: `actions/checkout@11d5960a326750d5838078e36cf38b85af677262` (v4) with `persist-credentials: false`, and `actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020` (v4).
- No Neon, production database, production Redis, production Stripe key, live payment, real email or deployment is used or referenced. `.env.local` is never used.

### Dedicated Stripe Test Mode account isolation (required preflight)

M8 requires a **dedicated Stripe Test Mode account/sandbox with no unrelated activity**. Do not use a shared Test Mode account that has unrelated webhooks, events, payments, refunds or team activity. The workflow's `sk_test_`/`pk_test_` prefix checks do not prove account exclusivity, and the listener forwards account events. Before any real E2E run, confirm the dedicated account/sandbox in the Stripe Dashboard and confirm that no unrelated activity exists. This Batch 1 change does not make Stripe API calls to verify the account.

### Future account verification requirement (not implemented)

Before real Stripe Test Mode E2E, a safe, verified design must confirm Stripe Test Mode account identity and key consistency: the secret key and publishable key must belong to the same Test Mode account, and the expected account identity/mode must match. No unverified account-check implementation is added in Batch 1. The workflow remains blocked until this requirement has an approved design and the deterministic E2E driver exists.

### How Stripe CLI captures and supplies the webhook secret

1. The production build runs before the listener and app. Stripe CLI `1.56.4` then starts in its own process group on the runner with `STRIPE_API_KEY` from the Test Mode secret key, `--events` set to the exact 8 event types, `--forward-to http://127.0.0.1:3000/api/webhooks/stripe`, and `--skip-update`. It runs without `stripe login` and without a tunnel or public URL.
2. Listener output goes to a private file (`umask 077`, directory `700`, file `600`). The step waits up to 60 seconds for the exact `Ready!` line containing `Your webhook signing secret is`, strips ANSI escape sequences and carriage returns, and extracts the complete `whsec_...` secret from that same running listener session. The extraction supports Base64-style characters `+`, `/`, `=`, `-`, `_` and alphanumeric characters; quotes and whitespace around the secret are not included. It does not assume a secret from another session, and it does not use `set -x`. Raw listener output and the secret are never printed; on failure the step prints only a generic message.
3. The complete secret is registered with `::add-mask::` and written only to a `600` private env file in `$RUNNER_TEMP/m8`. It is not written to `$GITHUB_ENV`, step outputs, logs or artifacts. App error tails are redacted with the same full-secret pattern (`whsec_` including `+`, `/`, `=`), plus `sk_`, `rk_`, `pk_`, PostgreSQL URLs and email-like values.
4. The application reads `STRIPE_WEBHOOK_SECRET` from the private file and starts in its own process group on `127.0.0.1:3000`. Readiness is verified through the authenticated health endpoint (`/api/internal/health` returns 200; unauthenticated request returns 401). A signed-webhook rejection check posts a tampered signature and expects HTTP 400 `invalid_signature`; it makes no Stripe API call.
5. The listener stays alive while supported checks run; the job checks the listener PID before and after. Both the app (including its child Next.js server) and the Stripe CLI run in dedicated process groups via `setsid`. On completion, failure or normal cancellation the `if: always()` cleanup step sends TERM then KILL to each process group and deletes the private state directory and Stripe CLI files. Forced runner termination or a hard timeout cannot guarantee cleanup; the ephemeral runner is destroyed by GitHub.

Behavior evidence: Stripe CLI source `pkg/cmd/listen.go` (v1.56.4) prints `Ready! ... Your webhook signing secret is <whsec_...> (^C to quit)` on ready; official CLI docs state the `listen` secret is shown on ready; `--events` with `--forward-to` is required since CLI 1.51.0; `--print-secret` and `--api-key`/`STRIPE_API_KEY` exist. The Linux release asset name and SHA-256 were verified from the official v1.56.4 release checksum file on 2026-12-17. At preparation time the workflow had not been executed, so live listener behavior was not yet observed; live listener readiness and forwarding were verified on 2026-12-19. Synthetic tests verified extraction and redaction for secrets with `+`, `/`, `=`, and alphanumeric characters.

### What the workflow actually checks (supported)

- Test Mode/disposable guards; early driver gate; Prisma validate/generate; all 9 migrations on both disposable databases (`zkr_m8` and `zkr_m8_tests`); production build (`npm run build`).
- Stripe CLI installation with hardcoded SHA-256 and exact version check; listener readiness and same-session full-secret capture; app start in a process group and local readiness; operational health auth check; webhook route invalid-signature rejection.
- `npm run test:payments:db` — **local PostgreSQL integration** on the separate `zkr_m8_tests` database with native Prisma and mocked Stripe adapters (DB-A–DB-H, 8 tests).
- `npm run test:redis:integration` — **local Redis integration** on real Redis (5 tests).
- `npm run test:stripe:offline` — **offline/unit** signed webhook verification with mocked Stripe responses (5 tests, no Stripe API call).

### What the workflow does NOT test (historical preparation gap; superseded 2026-12-19)

At preparation time the repository had no deterministic E2E test script. Later, `tests/m8-stripe-e2e.test.ts` and approved execution wiring were added, verified, and executed: scenarios A–F passed against real Stripe Test Mode on 2026-12-19 (see final section). Offline/mocked and local PostgreSQL/Redis checks remain separate evidence and are not a substitute for that real E2E run.

### How to trigger M8 manually

After review, commit/push is authorized separately (this phase did not commit or push):

1. Confirm workflow file is on the default branch `master`.
2. Create/protect GitHub Environment `m8-stripe-test-mode` with required reviewers and deployment branch restriction to `master` in repository settings.
3. Confirm a dedicated Stripe Test Mode account/sandbox with no unrelated activity; confirm account/key verification design before real E2E.
4. Add the five GitHub Secrets listed above; keep `STRIPE_WEBHOOK_SECRET` and `RESEND_API_KEY` unset.
5. Add the approved deterministic driver at `tests/m8-stripe-e2e.test.ts` and approved execution wiring (not in Batch 1). Until then the workflow fails at the early driver gate before any Stripe listener starts.
6. Run from GitHub Actions UI: workflow `Payment M8 Stripe Test Mode E2E` → **Run workflow** → branch `master` → input `confirm_test_mode` = `I_UNDERSTAND_NON_PRODUCTION`.
7. Approve the protected environment deployment if prompted. Or from an authorized local CLI: `gh workflow run payment-m8-e2e.yml --ref master -f confirm_test_mode=I_UNDERSTAND_NON_PRODUCTION`.

### Interpreting failures and blocked checks

- Guard failure before install/build: missing or unsafe configuration (wrong key prefix, mode not `test`, missing secret, unexpected DB/Redis URL, configured `STRIPE_WEBHOOK_SECRET` or `RESEND_API_KEY`, or confirmation input missing). Fix configuration; do not weaken the guard.
- Early driver gate failure: `tests/m8-stripe-e2e.test.ts` is missing or the workflow wiring is incomplete. The driver and wiring now exist and passed on 2026-12-19; if this gate ever fails again, restore the tracked driver/wiring instead of bypassing the gate. Do not run a missing or unapproved driver.
- Stripe CLI install checksum or version failure: release asset mismatch or unexpected version; do not run an unverified binary.
- Listener failure before ready: key invalid/revoked, account/network issue, or CLI behavior changed; raw listener output is not printed. Do not switch to live keys or bypass the listener.
- App health or webhook smoke failure: build/runtime/configuration error; inspect redacted app log tail.
- Integration/offline test failure: real code or environment regression; do not treat as M8 pass.

## Final M8 real Stripe Test Mode verification (2026-12-19) — PASSED

> Historical result on `e4e3f34`. See `Final hardening verification (2026-12-19)` below for the current verified code commit and the pending M8 run on that commit.

- **Final status:** required test scope **COMPLETE — ALL REQUIRED TESTS PASSED**.
- Protected environment `m8-stripe-test-mode` (id `31287140377`, required reviewer `Zakariaa-Adli`, deployment branch policy `master`) configured with secrets (names only): `STRIPE_SECRET_KEY`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `M8_AUTH_SECRET`, `M8_OPERATIONS_SECRET`, `M8_RECONCILIATION_SECRET`. `STRIPE_WEBHOOK_SECRET` and `RESEND_API_KEY` remain unset; the listener secret is generated per session and captured privately. No secret value was printed or committed.
- Verified Stripe account: `acct_1UmXOH0n1mVoNZZH` via `accounts.retrieve()` plus same-account publishable-key PaymentMethod retrieval. Test Mode only; no live keys, live payments or real email delivery. Account reports `charges_enabled=false`/`details_submitted=false`, which did not block Test Mode hosted Checkout.
- M8 workflow run https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50313405546 on `d84089e4c7bbc62cd2275ee482d71e022ed7287a`: **completed / success**. Guards, driver SHA-256 gate, 9 migrations in each of `zkr_m8` and `zkr_m8_tests`, Playwright Chromium install, production build 48/48 pages, Stripe CLI 1.56.4 checksum/version, listener readiness, app readiness, DB-A–DB-H 8/8, real Redis 5/5, Stripe offline 5/5, and E2E 1/1 all passed. Clean workflow commit `e4e3f340d08a09714fb4d6864d32be7d9314c01b` removed the temporary failure-screenshot artifact step; rerun https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50469729551 — **completed / success**, including E2E 1/1 scenarios A–F.
- Linux CI `Payment Verification` run https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50313404280 on `d84089e`: **completed / success**. Prisma validate/generate, 9 migrations, legacy rehearsal, DB-A–DB-H 8/8, build 48/48, offline suites 167 passed (M1 11, M2 41, recovery 3, M3 12, M4 6, M5 10, M6 7, M7 10, `npm test` 62, Stripe offline 5), real Redis 5/5, TypeScript/lint; 0 failed, 0 skipped.
- Real scenarios verified: **A** successful hosted Checkout → real webhook → PAID/CONFIRMED once, reservation consumed, one outbox row, UI state; **B** cancelled checkout remained unpaid with stock reserved, owner cancel via UI server action cancelled and released stock once; **C** declined test card left order PENDING, attempt OPEN, stock reserved, zero completed events/outbox; **D** authoritative expiration released stock once and duplicate/replayed expiration safe; **E** concurrent/replayed/late/out-of-order events, invalid signature, premature completed, wrong mode/livemode, unknown object, wrong amount/currency, mismatched Session/PaymentIntent metadata, review visibility and late-expired paid-order protection all failed closed safely; **F** unauthorized/over-refund rejection, real Test Mode partial and full refunds, monotonic webhook application, idempotent repeat, duplicate refund events, audit transitions, refund outbox rows, no restock, final over-refund rejection, customer/admin refunded UI. Reconciliation endpoint returned 200 with real Stripe adapters and disposable DB. Total `SENT` outbox rows: 0.
- Hosted Checkout automation detail: full Chromium in headed mode under Xvfb; selects Card payment method, fills test card/expiry/CVC/cardholder name, US billing country/postal code, disables optional Link opt-in, waits for real success redirect. Diagnostic failure text is sanitized; no secret or real personal data is logged.
- Residual limitations: Resend delivery is at-least-once/best-effort; refunds do not auto-restock; production migration/deployment and live-mode payments remain unauthorized/unperformed; Test Mode objects remain in the Test Mode account; Windows native Prisma/build remains blocked by host Application Control (no policy changed); full manual visual/accessibility review not performed. Protected `public/logo.png` and `public/ZKR-Monochrome White.jpg` untouched.

## What must never be run against production without explicit approval

- `prisma migrate deploy`, `prisma db push`, `prisma migrate reset`, truncation or seeding.
- Production order/payment/refund mutations, replay of production webhooks for testing.
- Real Stripe charges, refunds, or live-mode webhook tests.
- Logging/printing secrets, connection strings, customer personal data or raw payment payloads.

## Final hardening verification (2026-12-19)

**Overall verdict: `NOT READY FOR PRODUCTION`.**

### Verified code and CI

- Verified code commit: `24192e7b1c432321ddaa8ced30e42abf472635a6` (`master`, `origin/master` before documentation-only commits).
- Hardening commits: `15bc944b58de68525a839d43de69f2d764e76eff`, `f817588e5a3ee51c81a02d8c1ab224dc01fe7b81`, `24192e7b1c432321ddaa8ced30e42abf472635a6`.
- Linux CI `Payment Verification` https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50483823570 — **completed / success** on `24192e7`:
  - Prisma validate/generate, migrations, schema status and legacy rehearsal: PASS.
  - Native PostgreSQL payment integration: **8/8** PASS.
  - Production build: **48/48** static pages PASS.
  - Offline suites: M1 11, M2 41, recovery 3, M3 12, M4 6, M5 10, M6 7, M7 10, security 65, Stripe offline 5 = **170/170** PASS.
  - TypeScript (`tsc --noEmit`) and ESLint: PASS (no warnings/errors).
  - Real Redis integration: **5/5** PASS.
  - Playwright browser audit: **238/238** checks PASS, 0 failed. Screenshots artifact uploaded by the run.
- Local Windows checks: `npx tsc --noEmit` PASS, `npm run lint` PASS, offline suites 170/170 PASS. Native Prisma/build/browser remains blocked by Application Control locally; Linux CI is authoritative.
- Browser audit coverage on `24192e7`: two disposable ADMIN accounts, role/permission checks, admin pages, order status update, refund form labels/zero validation/over-refund `409 EXCEEDS_REMAINING`, variants, approved review/rating, cart totals, customer order states and unpaid cancellation, API 401/403/400/415 checks, axe-core WCAG A/AA scans in light/dark and desktop/mobile, skip link, command palette and mobile menu focus trap/Escape/focus return, broken images and horizontal overflow.
- Real Stripe Test Mode workflow run https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50484468841 on `24192e7`: **waiting for manual environment approval** (`m8-stripe-test-mode`). Do not claim a pass on `24192e7` until approved and successful. Historical pass on `e4e3f34`: run `50469729551`.
- Resend delivery: **NOT VERIFIED** — no `RESEND_API_KEY` locally, in CI or M8. `scripts/test-resend.mjs` is dry-run by default and limited to Resend test addresses.
- Security blockers: `npm audit --omit=dev` reports 1 critical (`next`), 2 high (nested `nanoid`, `postcss`) and 2 moderate findings. The critical fix requires a major Next.js upgrade; `image/avif` was removed as a mitigation. This is a production blocker.
- Requested ADMIN accounts `zr7791474@gmail.com` and `zakariaaadlii@gmail.com`: **NOT FOUND** in the configured Neon database; no accounts or passwords were created. See `Admin account setup` below.

## Admin account setup (ADMIN role for requested emails)

Current check on the configured Neon database: both `zr7791474@gmail.com` and `zakariaaadlii@gmail.com` are absent. Existing accounts observed: `admin@zkrstore.com` (`SUPER_ADMIN`), `customer@zkrstore.com` (`CUSTOMER`), `viewer@zkrstore.com` (`EMPLOYEE`).

Do not create these accounts with a shared or hardcoded password. Never print or commit passwords or `.env.local`.

1. The account owner registers each email through the app's normal `/register` flow with a unique strong password, then completes email verification.
2. Run the read-only check (dry-run is the default):

```bash
node scripts/set-admin-role.mjs \
  --email zr7791474@gmail.com \
  --email zakariaaadlii@gmail.com
```

The script reads `DIRECT_URL`/`DATABASE_URL` from the environment or `.env.local`, uses the Neon HTTP SQL endpoint, and prints current role/status without passwords. It must show both accounts as found and active.

3. Apply the role change only after both accounts exist:

```bash
node scripts/set-admin-role.mjs \
  --email zr7791474@gmail.com \
  --email zakariaaadlii@gmail.com \
  --apply
```

Safety behavior of the script:

- It never creates accounts, never sets or prints passwords, and never reads or changes hashes.
- It refuses to write if any requested account is missing, deleted or inactive.
- It updates only existing active non-deleted `CUSTOMER`, `EMPLOYEE` or `MANAGER` accounts to `ADMIN`.
- It never downgrades `SUPER_ADMIN` and is idempotent for accounts that already have `ADMIN`/`SUPER_ADMIN`.
- It requires a Neon host. For another PostgreSQL host, run an equivalent reviewed parameterized `UPDATE` with a PostgreSQL client; do not use the script outside Neon.

4. Verify by signing in as each account: `/admin` opens, session role is `ADMIN`, and `/admin/roles` (SUPER_ADMIN only) is not available. Permission tests exist in `tests/security.test.ts`, and the browser audit exercises two disposable `ADMIN` accounts in CI.

## Resend configuration and safe test

Environment variables (set in the hosting secret manager and local shell only; never commit values):

- `RESEND_API_KEY` — Resend API key. If unset, the app does not send email.
- `EMAIL_FROM` — sender such as `ZKR E-Commerce <orders@your-verified-domain>`. Verify the sending domain in Resend (SPF/DKIM; DMARC recommended). The code default `noreply@zkrstore.com` requires that domain to be verified.
- `CONTACT_EMAIL_TO` — optional inbox for contact form submissions (defaults to an address in `src/lib/email.ts`).

Safe test script: `scripts/test-resend.mjs`

```bash
# Dry run (default): validates env and recipient guard, sends nothing
RESEND_API_KEY=... EMAIL_FROM='ZKR <mail@your-verified-domain>' \
  RESEND_TEST_TO=delivered@resend.dev node scripts/test-resend.mjs

# Send one real test message to a Resend test address
RESEND_API_KEY=... EMAIL_FROM='ZKR <mail@your-verified-domain>' \
  RESEND_TEST_TO=delivered@resend.dev node scripts/test-resend.mjs --send
```

- The script does not read `.env.local`, never prints the API key, and refuses any recipient outside Resend test addresses: `delivered@resend.dev`, `bounced@resend.dev`, `complained@resend.dev`, `suppressed@resend.dev` (labels like `delivered+test@resend.dev` are accepted). Resend blocks example/test domains with HTTP 422.
- Resend test addresses simulate delivery/bounce/complaint/suppression and do not reach a real customer inbox. They still consume account quota.
- `onboarding@resend.dev` can send only to the email address on the Resend account unless a domain is verified. Verify your domain before using any real `EMAIL_FROM`.
- Check the Resend dashboard for the final delivery event before claiming a message was delivered.
- **Current status: NOT VERIFIED.** No `RESEND_API_KEY` is available locally, in CI or in M8, so no email was sent and delivery is not claimed.

Duplicate prevention and error handling already in code:

- Transactional outbox rows have a unique `dedupeKey` and unique `(orderId, type)`; lease tokens fence workers, and retries/backoff and dead-letter handling are bounded. Stripe webhook retries do not create duplicate outbox rows in tests.
- Delivery remains at-least-once/best-effort: if the process crashes after Resend accepts a message but before the outbox row is marked `SENT`, the message can be sent again. The Resend client has no typed idempotency-key option in the current implementation.
- Templates escape HTML, sanitize subjects, encode token URLs, include text alternatives, and log safe failure descriptions without secrets.
- Inspect outbox/dead-letter state with the protected operations endpoints described above; do not enable email delivery in M8 or CI with a real customer recipient.

## Production deployment checklist

Do not run production migrations, deploy or activate Live Stripe without explicit human approval. No items below were executed in this mission.

### Blocking before production

- [ ] Upgrade Next.js/React to patched versions; run `npm audit --omit=dev` and reach zero critical/high findings. The current 1 critical and 2 high findings are blockers; `image/avif` is disabled as a temporary mitigation only.
- [ ] Create and verify both requested ADMIN accounts; run the admin role script dry-run then `--apply`; confirm each account is `ADMIN` (not `SUPER_ADMIN`) and can access `/admin` but not `/admin/roles`.
- [ ] Verify the Resend sending domain (SPF/DKIM/DMARC); set `RESEND_API_KEY`, `EMAIL_FROM` and `CONTACT_EMAIL_TO`; send the safe test with `--send` to a `@resend.dev` address and confirm delivery in the Resend dashboard.
- [ ] Approve and pass the M8 Test Mode workflow on the final code; keep Test Mode and Live accounts/keys separate. Configure Live Stripe keys, live webhook endpoint and `STRIPE_WEBHOOK_SECRET` only after separate approval.

### Production configuration and data checks

- [ ] Confirm hosting platform uses Node 20 LTS, HTTPS, the production domain, `NEXT_PUBLIC_APP_URL` and `NEXTAUTH_URL` set to the HTTPS origin.
- [ ] Set strong unique production `AUTH_SECRET`/`NEXTAUTH_SECRET`, `OPERATIONS_SECRET`, `RECONCILIATION_SECRET`, and database/Redis credentials in the hosting secret manager only. Do not reuse test or local values.
- [ ] Database: confirm pooled `DATABASE_URL` and unpooled `DIRECT_URL`; create a Neon backup/branch or verify point-in-time recovery; run the read-only prechecks in this document; apply migrations with `npx prisma migrate deploy` only (never `migrate dev`, `db push` or `migrate reset`); run `npx prisma generate`; confirm schema status and CHECK constraints.
- [ ] Redis: provision managed Redis with TLS/auth and persistence; set `REDIS_URL`; confirm production rate limiting fails closed without Redis; verify no `KEYS` command is used by cache invalidation.
- [ ] Stripe Live: set `STRIPE_EXPECTED_MODE=live`, live secret/publishable keys, live webhook endpoint URL and live `STRIPE_WEBHOOK_SECRET`; subscribe to the required payment/refund events; confirm webhook signature verification on a controlled live smoke test after approval.
- [ ] Email workers: run the outbox worker and reconciliation job on a schedule/worker with the protected secrets; configure dead-letter/retry monitoring; confirm no test recipients remain.
- [ ] Verify health/metrics/recovery endpoints are reachable only with their secrets; confirm structured logs redact secrets and personal data; add uptime, error-rate, webhook-failure, outbox-dead-letter and reconciliation alerts.
- [ ] Rollback plan: record previous deployment version, database migration compatibility, backup restore path, and an owner to approve rollback. Never run destructive schema commands as rollback.

### Post-deploy smoke (after approval)

- [ ] Admin login with both ADMIN accounts; `/admin`, orders, products and customers load; role restrictions behave as expected.
- [ ] Customer storefront: catalog, product detail, cart/checkout, order tracking and account pages load in both themes and on mobile.
- [ ] Send one controlled internal test email (not a customer) after Resend domain verification; confirm Resend dashboard and outbox `SENT` status.
- [ ] Make one controlled Live Stripe test purchase/refund only with explicit approval; verify webhook, order state, email and refund state.
- [ ] Check logs/alerts for errors and confirm no secrets or customer personal data are exposed.
