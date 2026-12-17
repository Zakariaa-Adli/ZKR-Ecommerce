# Current State

## Git

- Branch: `master`
- Remote: `origin` = `https://github.com/Zakariaa-Adli/ZKR-Ecommerce.git`
- Baseline at start of Linux CI verification gate: `7a6ca1ce1087445b8d3af251d5f128c80320ac09`
- Linux CI verification code commits: `d7f4cc696307b9a25b233346ef6e3e5fe1e9f974` (`ci(payments): add Linux verification workflow and real Redis tests`) and `db59f289320155e3b84742b6aeef4824eebf9f3d` (`ci(payments): clean legacy rows before validating rehearsal constraints`).
- Documentation update commit is on top of `db59f28`; all are pushed to `origin/master` on 2026-12-17. No force-push, amend or history rewrite was used.
- M8 baseline: `5ad79f66f37758eb4d5ba4cbc5f3457672190204`. M8 audit-fix commit `1b10973f75496701f30d88abc66d56356bdaadf6` is pushed to `origin/master`; `master` = `origin/master` = `1b10973`. Linux CI run `50034303403` succeeded on that exact SHA. M8 remains **BLOCKED** pending authorized Test Mode infrastructure.
- Earlier verification commits include `3ef4d50`, `7a6ca1c`, `f9cb500`, `85c6ecf`, `8d240b6`, `8e942a6`, `0945f31`, `4dc4c8f`, `966a13e`, `3f2160b`, `717e4eb`, `c7d42de`, `3eb7f28`, `b408432`, `0bd397b`.

## Uncommitted inherited user work

- Protected files `public/logo.png` (`D`) and `public/ZKR-Monochrome White.jpg` (`??`) remain untouched and uncommitted. They are never staged, deleted, restored, renamed or committed.
- M8 audit fixes and documentation are committed (`1b10973` plus this documentation follow-up); protected logo entries remain unstaged and untouched.

## Implementation status

- M1 data foundation, additive migrations.
- M2/M2.1 idempotent checkout, active-slot guard and strict Session verification.
- M3 durable webhook inbox, strict verification, shared atomic PAID transaction, reservation consumption, audit transitions, transactional outbox.
- M4 reservation guards and admin fulfillment policy/audit.
- M5 refund records, integer minor units, row-locked serialization, monotonic attachment, verified refund events, authorized `refunds:write` server action.
- M6 bounded leased reconciliation worker, lease renewal/fencing, secret-protected endpoint.
- M7 structured redacting logs, health/metrics, dead-letter visibility, bounded locked requeue, Redis fail-closed rate limits, bounded request bodies.
- M8 real Stripe test-mode verification: **BLOCKED**. Full offline audit and test preparation completed; two audit defects fixed and verified in Linux CI run `50034303403` on `1b10973`. Scenarios A–F were **not executed** because Stripe Test Mode credentials, disposable PostgreSQL/Redis/email configuration and webhook forwarding are not configured. Not production-ready.

## Independent finding status (2026-12-17)

| Finding | Status | Evidence and remaining risk |
|---|---|---|
| F-01 shared PAID transaction + `consumedAt` | PASS | `src/lib/payment-confirm-core.ts:24`, `src/lib/payment-webhook-repository.ts:265`, `src/lib/reconciliation-repository.ts:191`, migration `20261216030000_m1_consumed_at`; real PostgreSQL DB-A passes. |
| F-02 concurrent refund serialization | PASS | `src/lib/refund-repository.ts:58-88` (`FOR UPDATE` Order lock), retry wrapper, `validateRefundAmount`; real PostgreSQL DB-B passes with concurrent requests. |
| F-03 monotonic attachment + webhook race | PASS | `src/lib/refund-policy.ts:111-139`, `src/lib/refund-repository.ts:318+`; real PostgreSQL DB-C passes (concurrent attach + webhook, no downgrade, conflict rejected). |
| F-04 authenticated refund action + permission + actor/audit | PASS | `src/lib/permissions.ts:25,47,57,68` (`refunds:write`), `src/services/admin-refund.service.ts:16` (`requirePermission`), `src/lib/admin-refund.ts`; M5 unit test proves authorization before input/Stripe and actor propagation. No admin UI form was added or browser-tested. |
| F-05 unsafe `async_payment_failed` stock release | PASS | `src/lib/payment-webhook.ts:720-732`; only expired Session or async-failed complete/unpaid Session releases; open/paid/uncertain go to review. Real PostgreSQL DB-G covers open, paid, complete-unpaid, late-paid, duplicate and expired events. |
| F-06 transactional email outbox delivery/fencing | PASS (at-least-once limitation) | `src/lib/payment-outbox-repository.ts:62-131` unique `leaseToken` and guarded `markSent`/`markFailed`; `src/lib/payment-outbox.ts`; real PostgreSQL DB-D and DB-H pass. Resend SDK 3.2.0 has no idempotency-key option: delivery remains at-least-once/best-effort after provider acceptance before local `markSent`; recovery documented. |
| F-07 refund/order review propagation and audit | PASS | `src/lib/payment-webhook-repository.ts` flags event, Refund and Order review and now appends an unchanged-state `PAYMENT_VERIFICATION_REVIEW` OrderTransition in the same transaction; `src/lib/payment-webhook.ts` returns local refund/order IDs; M5 unit test covers failure propagation; DB-G assertions (reason, unchanged PENDING states, event ID metadata, count 2) passed in Linux CI run `50034303403` on `1b10973`. |
| F-08 dead-letter requeue limit | PASS | `src/lib/operational-repository.ts:119-133` selects only bounded rows with `FOR UPDATE SKIP LOCKED` inside a transaction then guarded `updateMany`; M7 unit test asserts SQL; real PostgreSQL DB-H passes concurrent requeue limits without duplicate processing. |
| F-09 shared Redis rate limiting fail-closed | PASS (real Redis verified) | `src/lib/operational-rate-limit.ts` atomic Lua script; production missing/error Redis returns 503 `RATE_LIMIT_UNAVAILABLE`; M7 mocked tests pass 10/10. Linux CI run `50028222967` on Redis 7.4.12 (`redis:7-alpine`) verified real Redis 5/5: shared counters across two ioredis clients, atomic concurrency, expiry/reset, pre/post-auth buckets, spoofed IP rejection, production fail-closed 503 and health endpoint HTTP 503. |
| F-10 migration safety/constraints/backfills | PASS | Native Linux CI applied all 9 migrations via `prisma migrate deploy` to disposable PostgreSQL 16 and ran native DB-A–DB-H 8/8 (0 skipped). Legacy rehearsal on second disposable database `zkr_ci_legacy` retained invalid rows under 5 `NOT VALID` constraints (`convalidated=false`), rejected new invalid writes, cleaned legacy rows, validated all 5 constraints (`convalidated=true`) and confirmed invalid writes remained rejected. Earlier embedded PostgreSQL 19 (WASM-test-adapter) rehearsal also passed. Duplicate `orders.paymentId` unique index stays deferred until its precheck is clean. |
| F-11 explicit Stripe mode | PASS (hardened in M8 audit) | `src/lib/payment-verification.ts:56-68` requires `STRIPE_EXPECTED_MODE=test|live` and matching key modes. Checkout now validates mode config before attempt/order creation, stock reservation or any Stripe call, returning 503 `stripe_mode_invalid`; existing review fallbacks remain. Webhook/reconciliation return 503. M3 unit tests plus new M2 regression test cover missing/mismatched settings; M2 39/39 passed in Linux CI run `50034303403` on `1b10973`. |
| F-12 reconciliation lease renewal/fencing | PASS | `src/lib/reconciliation.ts:267,283,637`, `src/lib/reconciliation-repository.ts:135+`; M6 unit tests plus real PostgreSQL DB-E pass renewal, takeover, stale-writer fencing and lease loss. |
| F-13 one PAID implementation | PASS | Webhook and reconciliation both call `confirmPaidInTransaction`; duplicate implementation removed; real PostgreSQL DB-A passes. |
| F-14 email provider error redaction | PASS | `src/lib/email.ts` `describeEmailFailure` logs only safe error code/name; `src/lib/structured-logger.ts:4,9` redacts recipient keys and email-like values; M7 10 tests pass, including nested provider error/header redaction. |
| F-15 request content-type/body-size | PASS | `src/lib/request-limits.ts:5-59` byte-limited reader returning 413/415; webhook route 256 KiB, internal routes 16 KiB with `requireJson: true`; M7 bounded body reader test passes. |

## Linux CI verification (2026-12-17, authoritative)

- GitHub Actions workflow `.github/workflows/payment-verification.yml`; triggers `push` to `master`, `pull_request` and `workflow_dispatch`; permissions `contents: read`; no secrets; no deployment job.
- Actual run: https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50028222967 — status **completed / success** on commit `db59f289320155e3b84742b6aeef4824eebf9f3d` (2026-12-17T10:09:27Z to 10:12:34Z). Job: https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50028222967/job/154218910355. An earlier run `50027464018` failed at legacy rehearsal because validation ran before legacy cleanup; fixed in `db59f28`.
- Environment: GitHub-hosted runner image `ubuntu-26.04` (Ubuntu 26.04.1 LTS, runner 2.338.2); Node `v20.20.2`, npm `10.8.2`; Prisma CLI/Client `5.14.0`; Next.js `14.2.35`. Dependencies installed with `npm ci` from the lockfile.
- Prisma engine: normal generated Linux native Prisma Client (`prisma generate`; `libquery_engine` native engine, not WASM). Workflow explicitly fails if `PAYMENT_DB_USE_PG_DRIVER`, `PAYMENT_DB_GENERATED_CLIENT` or `PAYMENT_DB_PG_ADAPTER_MODULE` is set. No `.env.local`, Neon or production URL was used. `npx prisma validate` passed.
- Disposable PostgreSQL: service container `postgres:16-alpine` at `127.0.0.1:5432`, database `zkr_ci`, local-only credential `postgres:zkr_ci_local_only`; workflow target guard checked `DATABASE_URL`/`DIRECT_URL` pattern before tests. Integration step uses `PAYMENT_DB_INTEGRATION_URL=postgresql://postgres:zkr_ci_local_only@127.0.0.1:5432/zkr_ci` and `PAYMENT_DB_INTEGRATION_CONFIRM_DISPOSABLE=1`, with `DATABASE_URL`/`DIRECT_URL` overridden to dummy `postgresql://local:local@127.0.0.1:5432/zkr_unused` so the suite's URL-difference guard is satisfied.
- Migration chain: `npx prisma migrate deploy` applied all 9 migrations in order (`20261214000000_init` through `20261216050000_payment_invariants`); `npx prisma migrate status` reported `Database schema is up to date!`.
- Native PostgreSQL integration suite: `npm run test:payments:db` = **8 passed, 0 failed, 0 skipped** (DB-A through DB-H), with no native engine loading errors. Mission-requested DB-D inventory release is covered by project DB-G; operational workers by DB-D, DB-E and DB-H; schema invariants by DB-F.
- Legacy rehearsal on second disposable database `zkr_ci_legacy`: migrations 1–8 applied via `prisma db execute`; representative legacy rows inserted (stock -3/-2, order amountRefundedMinor -5, refund amountMinor 0, reservation quantity 0); migration 9 applied successfully; 5 constraints verified `NOT VALID` with legacy rows retained; invalid updates rejected by `products_stock_nonnegative`; legacy rows cleaned; all 5 constraints validated (`convalidated=true`); invalid write remained rejected. No historical migration was modified.
- Production build: `npm run build` with the disposable database, dummy Stripe test values (`STRIPE_EXPECTED_MODE=test`, `sk_test_ci_dummy`, `pk_test_ci_dummy`, `whsec_ci_dummy`), dummy auth secret and `test@example.invalid` email: **exit code 0**; Next.js `✓ Compiled successfully`, lint/types passed, `✓ Generating static pages (48/48)`, static `/about` and `/sitemap.xml` generated. No static generation bypass.
- Real Redis integration: service container `redis:7-alpine` at `redis://127.0.0.1:6379/0`; `npm run test:redis:integration` = **5 passed, 0 failed, 0 skipped** on real ioredis clients (shared atomic Lua counters across two clients, concurrent 24 requests limited to 5, pre/post-auth bucket separation, spoofed forwarded IP headers rejected, window expiry/reset, production fail-closed 503 with unavailable Redis, health endpoint HTTP 503). No mocked Redis clients.
- Offline validation: `test:m1` 11, `test:m2` 38, `test:recovery` 3, `test:m3` 12, `test:m4` 6, `test:m5` 10, `test:m6` 7, `test:m7` 10, `npm test` 62, `test:stripe:offline` 5; `npx tsc --noEmit` PASS; `npm run lint` PASS; all 0 fail, 0 skipped. Local Windows checks gave the same offline counts; local real Redis run reports 5 skipped by design without `REDIS_INTEGRATION_URL`.

## M8 audit-fix Linux CI verification (2026-12-17, authoritative)

- Run: https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50034303403 — **completed / success** on commit `1b10973f75496701f30d88abc66d56356bdaadf6` (`push` to `master`, 2026-12-17T10:43:12Z to 10:45:32Z). All workflow steps succeeded.
- Native Prisma + disposable PostgreSQL 16: `npx prisma validate` and `npx prisma generate` passed; all 9 migrations applied via `prisma migrate deploy`; `prisma migrate status` reported 9 migrations found and schema up to date; `npm run test:payments:db` = **8 passed, 0 failed, 0 skipped** (DB-A–DB-H), including the new DB-G `PAYMENT_VERIFICATION_REVIEW` OrderTransition assertions. Legacy rehearsal on `zkr_ci_legacy` passed (5 NOT VALID constraints, cleanup, validation, enforced writes).
- Production build: `npm run build` exit 0; compiled successfully; 48/48 static pages generated.
- Real Redis: `npm run test:redis:integration` = **5 passed, 0 failed, 0 skipped**.
- Offline/static checks: M1 11, M2 39, recovery 3, M3 12, M4 6, M5 10, M6 7, M7 10, `npm test` 62, `test:stripe:offline` 5 = 165 passed, 0 failed, 0 skipped; `npx tsc --noEmit` PASS; `npm run lint` PASS.

## Windows host verification (historical; native Prisma and build still blocked on this host)

- Disposable PostgreSQL 19 cluster created from temporary npm package `embedded-postgres@19.0.0-beta.20` in `C:/Users/admin/AppData/Local/Temp/zkr-pg`, bound to loopback `127.0.0.1:55432`, databases `zkr_audit` and `zkr_legacy`; no Neon or `.env.local` used. WASM test-adapter suite passed 8/8 in two runs; **test-only evidence, not native Prisma evidence**.
- Native Prisma engines (DLL and EXE) remain blocked by this Windows host's Application Control policy (`{0283ac0f-fff1-49ae-ada1-8a933130cad6}`); native attempt was 0/8 and build static export failed on Windows. Use the passing Linux CI environment above for native/build/real-Redis evidence. No security policy was changed.
- Windows M7 mocked Redis tests pass 10/10 and remain mock evidence only; real Redis evidence is the Linux CI 5/5 run.

## Environment validation (2026-12-17)

### Native Prisma diagnosis

- Versions: Node.js `v24.21.0`, npm `11.19.0`, Prisma CLI/Client `5.14.0`, Windows x64; engine files exist in `node_modules/.prisma/client` and `node_modules/@prisma/engines`.
- Normal Prisma Client initialization fails: `PrismaClientInitializationError` — `Unable to require(C:\Users\admin\Documents\ZKR-Ecommerce\node_modules\.prisma\client\query_engine-windows.dll.node)`; `Details: An Application Control policy has blocked this file.` The same error occurs for `npx prisma --version` on the `@prisma/engines` DLL copy. `query-engine-windows.exe` returns Permission denied; `schema-engine-windows.exe --version`, `prisma validate`, `prisma generate` and `prisma migrate deploy` work.
- Windows Code Integrity Operational log shows Event IDs `3033` and `3077` for both DLL paths: `did not meet the Enterprise signing level requirements or violated code integrity policy (Policy ID:{0283ac0f-fff1-49ae-ada1-8a933130cad6})`. AppLocker effective policy is empty; registry shows `VerifiedAndReputablePolicyState=1`, `SAC_EnforcementReason=1`; VBS is running. No WSL distribution, Docker, local PostgreSQL or Redis binaries are available.
- Root cause is the host code-integrity policy, not project code or Prisma configuration. No security policy was disabled or bypassed. Native Prisma verification is **BLOCKED** on this host.

### Disposable PostgreSQL and native test attempt

- Fresh disposable PostgreSQL 19 cluster via temporary `embedded-postgres@19.0.0-beta.20`, loopback `127.0.0.1:55433`, database `zkr_native_verify`; SQL identity confirmed `current_database=zkr_native_verify`, user `postgres`, address `127.0.0.1/32`. No Neon or `.env.local` use.
- `npx prisma migrate deploy` applied all 9 migrations in order; `prisma migrate status` reported up to date. Schema inspection: 43 tables, 9 applied migrations, 5 `NOT VALID` CHECK constraints (`convalidated=false`), partial unique index present.
- `npm run test:payments:db` with normal generated Prisma Client and no WASM variables: **0 passed, 8 failed, 0 skipped**; DB-A–DB-H all fail before database work with the blocked DLL error. Native-engine PostgreSQL tests remain **NOT VERIFIED on this Windows host** (superseded by passing Linux CI native 8/8 above). Earlier WASM-adapter 8/8 result remains test-only evidence, not native evidence.

### Production build

- `npm run build` with explicit disposable PostgreSQL and dummy Stripe test/email values: `✓ Compiled successfully`, then type/lint checks and page data collection; static export exited `1` with the blocked DLL error for `/about` and `/sitemap.xml`. Build remains **NOT VERIFIED on this Windows host** (superseded by passing Linux CI build exit 0 above).

### Redis

- Windows host had no local `redis-server`, `redis-cli`, Docker or WSL, so no real Redis run happened on Windows. Real Redis integration is now **PASS** on Linux CI (`redis:7-alpine`, run `50028222967`, 5/5 passed, 0 skipped; see Linux CI section). Existing M7 mocked tests (10 passed) are retained as separate mock evidence.

### Legacy Stripe test

- Rewritten at `3ef4d506e5678d3b19a7a5330c2649846e235663`: local Stripe signature verification + mocked Session/PaymentIntent responses; no Stripe API calls, database or build. `npm run test:stripe:offline`: **5 passed, 0 failed, 0 skipped** locally and in Linux CI run `50028222967`. It covers signature, mode, association, amount, currency, release rules, duplicate delivery and unconfigured refund events.

## M8 Stripe Test Mode validation (2026-12-17, BLOCKED)

- Verdict: **M8 BLOCKED**. Real Stripe Test Mode operations were not started; no external Stripe request was made. No live key or live-mode setting was found; all Stripe, Redis, operational and email variables were unset in the shell and no repository secrets were listed (`gh secret list` empty). `.env.local` contains only remote Neon database URLs and app/auth URL values; it was not used, edited or exported. Never ask for secrets in chat.
- Host: Windows x64, Node `v24.21.0`, npm `11.19.0`; native Prisma engine DLL remains blocked by the host Application Control policy; no WSL, Docker, local PostgreSQL/Redis or Stripe CLI. Linux CI was run for `1b10973` and passed in run `50034303403` (see section above).
- Offline audit mapped cart validation, checkout idempotency, order/reservation creation, Session persistence, webhook signature/retrieval verification, PAID transaction, outbox, refunds, reconciliation and operational endpoints. Two confirmed defects were fixed locally:
  1. **High:** checkout called Stripe before validating mode configuration; a contradictory live key/test mode could have made an external live request before review. Fix: fail closed with 503 `stripe_mode_invalid` before repository/order/stock work, plus pre-call guards at all checkout Session paths; M2 regression covers missing mode, live keys with test mode, and test keys with live mode.
  2. **Medium:** `markEventNeedsReview` flagged event/attempt/order/refund but did not append the architecture-required `PAYMENT_VERIFICATION_REVIEW` OrderTransition. Fix: append unchanged-state transition with safe diagnostic metadata in the same transaction; DB-G assertions added.
- Local test results: `test:m1` 11, `test:m2` 39, `test:recovery` 3, `test:m3` 12, `test:m4` 6, `test:m5` 10, `test:m6` 7, `test:m7` 10, `npm test` 62, `test:stripe:offline` 5 = **165 passed, 0 failed, 0 skipped**. `npx tsc --noEmit` PASS, `npm run lint` PASS, `npx prisma validate` PASS and `npx prisma generate` PASS with dummy localhost URLs. `test:payments:db` = 0 passed / 8 skipped (no PostgreSQL URL); `test:redis:integration` = 0 passed / 5 skipped (no Redis URL). `npm run build` compiled then exited 1 at static export (`/about`, `/sitemap.xml`) because the host policy blocks `query_engine-windows.dll.node`; build remains unverified on this host.
- Linux CI confirmation on `1b10973` (run `50034303403`): native Prisma + PostgreSQL DB-A–DB-H 8/8 including updated DB-G assertions, all 9 migrations and legacy rehearsal PASS, build 48/48 static pages, real Redis integration 5/5, offline suites 165 passed, TypeScript/lint/Prisma PASS, 0 skipped.
- Scenarios A (successful payment), B (failed/abandoned), C (webhook security), D (idempotency/concurrency), E (refund lifecycle) and F (reconciliation/recovery) with real Stripe Test Mode: **not executed — blocked by missing Test Mode credentials and disposable infrastructure**. Offline signed/mocked suites are separate evidence and are not a substitute for Stripe Test Mode E2E.
- Missing to execute M8: authorized `sk_test_...`, `pk_test_...`, test `STRIPE_WEBHOOK_SECRET`, `STRIPE_EXPECTED_MODE=test`, disposable PostgreSQL `DATABASE_URL`/`DIRECT_URL`, disposable `REDIS_URL`, Stripe CLI or webhook forwarding to the test app, `NEXTAUTH_SECRET`/auth and `RECONCILIATION_SECRET`/`OPERATIONS_SECRET`, and an explicit test email sink/destination. The disposable database and Redis must be isolated, not Neon/production.
- Remaining limitations: Resend delivery is at-least-once/best-effort; refund policy does not auto-restock; admin refund has no browser UI; no real Stripe test-mode evidence yet.

## Remaining requirements and blockers

- **M8 status: BLOCKED — not production-ready.** Linux CI run `50034303403` passed on commit `1b10973` (native PostgreSQL DB-A–DB-H 8/8 including updated DB-G assertions, 9 migrations and legacy rehearsal, build 48/48 pages, Redis 5/5, offline suites 165 passed, TypeScript/lint/Prisma, 0 skipped). Real Stripe Test Mode E2E is blocked by missing authorized test-mode credentials and disposable infrastructure. M8 has not started.
- External service (required to execute M8): authorized Stripe test-mode `sk_test_...`, `pk_test_...`, `STRIPE_EXPECTED_MODE=test`, test `STRIPE_WEBHOOK_SECRET`, webhook forwarding endpoint/Stripe CLI for the 8 required event types, isolated PostgreSQL/Redis, Linux runtime with native Prisma and a safe test email sink. Not provided. Configure secrets locally in untracked files or through approved GitHub Secrets; never paste secrets into chat or commit `.env` files. See the M8 preflight checklist in `TESTING_AND_OPERATIONS.md`.
- Infrastructure note: Windows host code-integrity policy remains (not changed); use the passing GitHub Actions Ubuntu runner (`ubuntu-latest` currently `ubuntu-26.04`) for native Prisma/build verification. Runner shows a non-blocking Node 20 action-runtime deprecation warning for `actions/checkout@v4`/`actions/setup-node@v4`; the app still runs on Node `20.20.2`.
- Code/UX follow-ups (not blocking M8): refund restock policy and admin UI exposure of refund/review workflows need follow-up UX work and were not browser-tested; Resend delivery remains at-least-once/best-effort.
- Production migration/deployment not authorized and not performed. All migrations remain applied only to disposable databases. `prisma migrate deploy` is the only supported apply command; Prisma schema does not model the M6 partial index or CHECK constraints.
- Real Stripe Test Mode E2E (scenarios A–F, real test API calls and forwarding) is still part of M8; only the rewritten offline signed suite (5/5) is complete.

## Required environment configuration

- `STRIPE_EXPECTED_MODE=test|live` matching `STRIPE_SECRET_KEY` and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`; `STRIPE_WEBHOOK_SECRET`.
- Database: `DATABASE_URL` and `DIRECT_URL` (disposable/test only for verification; never reuse `.env.local`/Neon).
- Operational secrets: `RECONCILIATION_SECRET`, `OPERATIONS_SECRET`.
- Shared rate limit: `REDIS_URL` (production fails closed with 503 when missing); optional trusted proxy header `OPERATIONAL_CLIENT_IP_HEADER` (forwarding headers are rejected).
- Optional email: `RESEND_API_KEY`, `EMAIL_FROM`; email delivery is at-least-once/best-effort.

## Exact next steps for M8

1. Confirm baseline `1b10973` matches `origin/master` and Linux CI run `50034303403` passed (done).
2. Complete the M8 preflight checklist in `TESTING_AND_OPERATIONS.md`. Configure authorized Stripe Test Mode keys (`sk_test_...`, `pk_test_...`, `STRIPE_EXPECTED_MODE=test`, test `STRIPE_WEBHOOK_SECRET`), isolated PostgreSQL and Redis, Linux runtime with native Prisma, app auth/operational secrets and a safe test email sink locally or through approved GitHub Secrets. Verify the target is test/isolated before starting. Never paste secrets into chat.
3. Execute the M8 scenarios A–F in `TESTING_AND_OPERATIONS.md` against the Linux app build with Stripe CLI/webhook forwarding; record exact event IDs/types, database transitions, stock, outbox/email, refunds, concurrency and recovery evidence. Do not use live keys, Neon or production DB for tests.
4. Only after verified M8 evidence, record the final M8 verdict. Production migration/deployment is still not authorized; passing M8 is not production approval.
