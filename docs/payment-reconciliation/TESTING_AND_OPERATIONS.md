# Testing and Operations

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
npm test                 # base security/policy suite (62 tests)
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

## M8 Stripe Test Mode preflight checklist and status (BLOCKED — external infrastructure not configured)

M8 execution status (2026-12-17): **BLOCKED**. M8 has **not started**. No Stripe API request was made, no payment or refund was executed and no email was sent. Baseline preflight found all required Stripe, Redis, operational and email variables unset and no repository secrets; `.env.local` contained only remote Neon database URLs plus app/auth URL values and was not used. Stripe CLI, WSL, Docker and local PostgreSQL/Redis were unavailable; Windows native Prisma is blocked by host policy. Full offline audit found and fixed two defects: early checkout mode fail-closed before any Stripe request (M2 regression, 39 tests), and the required `PAYMENT_VERIFICATION_REVIEW` OrderTransition on webhook review (DB-G assertions). Both fixes were verified in Linux CI run `50034303403` on `1b10973` with zero skipped tests. Scenarios A–F were **not executed** because authorized Test Mode credentials and disposable infrastructure are not configured.

M8 readiness gate: **BLOCKED** — configuration and disposable infrastructure are missing; not production-ready. Linux CI on `1b10973` passed as recorded above. Do not use live keys. Do not paste credentials into chat or logs. Configure secrets locally in untracked files or through approved GitHub Secrets only.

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

### End-to-end M8 checklist (not started)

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

## What must never be run against production without explicit approval

- `prisma migrate deploy`, `prisma db push`, `prisma migrate reset`, truncation or seeding.
- Production order/payment/refund mutations, replay of production webhooks for testing.
- Real Stripe charges, refunds, or live-mode webhook tests.
- Logging/printing secrets, connection strings, customer personal data or raw payment payloads.
