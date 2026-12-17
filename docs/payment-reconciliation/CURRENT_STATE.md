# Current State

## Git

- Branch: `master`
- Remote: `origin` = `https://github.com/Zakariaa-Adli/ZKR-Ecommerce.git`
- Baseline at start of final verification: `71d1f0b1119dc8e67610767d3a0670b765a402cb`
- Final verification code commit: `f9cb5001e2447f405a07a37dc7ace86568bdec68` (`fix(payments): bound dead-letter requeue and redact email errors`)
- Documentation update commit is on top of `f9cb500`; both are pushed to `origin/master` on 2026-12-17. No force-push or history rewrite was used.
- Earlier commits: `0bd397b`, `b408432`, `3eb7f28`, `c7d42de`, `717e4eb`, `3f2160b`, `966a13e`, `4dc4c8f`, `0945f31`, `8e942a6`, `8d240b6`, `85c6ecf`, `7ea4718`, `7b90958`, `a9ba4aa`.

## Uncommitted inherited user work

- Protected files `public/logo.png` (`D`) and `public/ZKR-Monochrome White.jpg` (`??`) remain untouched and uncommitted. They are never staged, deleted, restored, renamed or committed.
- No other project files are uncommitted after the documentation commit.

## Implementation status

- M1 data foundation, additive migrations.
- M2/M2.1 idempotent checkout, active-slot guard and strict Session verification.
- M3 durable webhook inbox, strict verification, shared atomic PAID transaction, reservation consumption, audit transitions, transactional outbox.
- M4 reservation guards and admin fulfillment policy/audit.
- M5 refund records, integer minor units, row-locked serialization, monotonic attachment, verified refund events, authorized `refunds:write` server action.
- M6 bounded leased reconciliation worker, lease renewal/fencing, secret-protected endpoint.
- M7 structured redacting logs, health/metrics, dead-letter visibility, bounded locked requeue, Redis fail-closed rate limits, bounded request bodies.
- M8 real Stripe test-mode verification: **NOT STARTED / NOT READY** (see blockers).

## Independent finding status (2026-12-17)

| Finding | Status | Evidence and remaining risk |
|---|---|---|
| F-01 shared PAID transaction + `consumedAt` | PASS | `src/lib/payment-confirm-core.ts:24`, `src/lib/payment-webhook-repository.ts:265`, `src/lib/reconciliation-repository.ts:191`, migration `20261216030000_m1_consumed_at`; real PostgreSQL DB-A passes. |
| F-02 concurrent refund serialization | PASS | `src/lib/refund-repository.ts:58-88` (`FOR UPDATE` Order lock), retry wrapper, `validateRefundAmount`; real PostgreSQL DB-B passes with concurrent requests. |
| F-03 monotonic attachment + webhook race | PASS | `src/lib/refund-policy.ts:111-139`, `src/lib/refund-repository.ts:318+`; real PostgreSQL DB-C passes (concurrent attach + webhook, no downgrade, conflict rejected). |
| F-04 authenticated refund action + permission + actor/audit | PASS | `src/lib/permissions.ts:25,47,57,68` (`refunds:write`), `src/services/admin-refund.service.ts:16` (`requirePermission`), `src/lib/admin-refund.ts`; M5 unit test proves authorization before input/Stripe and actor propagation. No admin UI form was added or browser-tested. |
| F-05 unsafe `async_payment_failed` stock release | PASS | `src/lib/payment-webhook.ts:720-732`; only expired Session or async-failed complete/unpaid Session releases; open/paid/uncertain go to review. Real PostgreSQL DB-G covers open, paid, complete-unpaid, late-paid, duplicate and expired events. |
| F-06 transactional email outbox delivery/fencing | PASS (at-least-once limitation) | `src/lib/payment-outbox-repository.ts:62-131` unique `leaseToken` and guarded `markSent`/`markFailed`; `src/lib/payment-outbox.ts`; real PostgreSQL DB-D and DB-H pass. Resend SDK 3.2.0 has no idempotency-key option: delivery remains at-least-once/best-effort after provider acceptance before local `markSent`; recovery documented. |
| F-07 refund/order review propagation | PASS | `src/lib/payment-webhook-repository.ts:191-230` flags event, Refund and Order review; `src/lib/payment-webhook.ts` returns local refund/order IDs; M5 unit test covers failure propagation. |
| F-08 dead-letter requeue limit | PASS | `src/lib/operational-repository.ts:119-133` selects only bounded rows with `FOR UPDATE SKIP LOCKED` inside a transaction then guarded `updateMany`; M7 unit test asserts SQL; real PostgreSQL DB-H passes concurrent requeue limits without duplicate processing. |
| F-09 shared Redis rate limiting fail-closed | PASS (Redis mocked) | `src/lib/operational-rate-limit.ts` atomic Lua script; production missing/error Redis returns 503 `RATE_LIMIT_UNAVAILABLE`; M7 tests cover script, fail-closed and separate pre/post-auth buckets. No live Redis server was available for an external-service test. |
| F-10 migration safety/constraints/backfills | PASS | All 9 migrations applied in order on disposable PostgreSQL 19; legacy rehearsal retained invalid rows under `NOT VALID` constraints (`convalidated=false`), rejected new invalid writes (`23514`), prechecks detected rows, cleanup + `VALIDATE CONSTRAINT` succeeded (`convalidated=true`) and invalid writes remained rejected. Duplicate `orders.paymentId` unique index stays deferred until its precheck is clean. |
| F-11 explicit Stripe mode | PASS | `src/lib/payment-verification.ts:56-68` requires `STRIPE_EXPECTED_MODE=test|live` and matching key modes; checkout flags review, webhook/reconciliation return 503; M3 unit tests cover missing/mismatched settings. |
| F-12 reconciliation lease renewal/fencing | PASS | `src/lib/reconciliation.ts:267,283,637`, `src/lib/reconciliation-repository.ts:135+`; M6 unit tests plus real PostgreSQL DB-E pass renewal, takeover, stale-writer fencing and lease loss. |
| F-13 one PAID implementation | PASS | Webhook and reconciliation both call `confirmPaidInTransaction`; duplicate implementation removed; real PostgreSQL DB-A passes. |
| F-14 email provider error redaction | PASS | `src/lib/email.ts` `describeEmailFailure` logs only safe error code/name; `src/lib/structured-logger.ts:4,9` redacts recipient keys and email-like values; M7 10 tests pass, including nested provider error/header redaction. |
| F-15 request content-type/body-size | PASS | `src/lib/request-limits.ts:5-59` byte-limited reader returning 413/415; webhook route 256 KiB, internal routes 16 KiB with `requireJson: true`; M7 bounded body reader test passes. |

## PostgreSQL verification (2026-12-17)

- Disposable PostgreSQL 19 cluster created from temporary npm package `embedded-postgres@19.0.0-beta.20` in `C:/Users/admin/AppData/Local/Temp/zkr-pg`, bound to loopback `127.0.0.1:55432`, data in temp. Databases `zkr_audit` and `zkr_legacy`; no Neon, `.env.local` or production URL was used.
- Verified target in SQL: `current_database=zkr_audit`, user `postgres`, address `127.0.0.1/32`; suite also rejects any integration URL equal to `DATABASE_URL`/`DIRECT_URL`.
- Full chain: 9 migrations applied in order with `npx prisma migrate deploy`; `prisma migrate status` reported up to date. Schema inspection: 43 tables, 5 `NOT VALID` CHECK constraints (`convalidated=false`), partial unique index `reconciliation_runs_single_running_job_key ON reconciliation_runs("jobName") WHERE status='RUNNING'`, expected foreign keys/uniques present.
- Native Prisma engines (DLL and binary EXE) are blocked by this machine's Windows Application Control policy. Tests use a temporary generated WASM driver-adapter client, selected only by test-only env vars in `tests/payment-db.integration.test.ts`. Production runtime code is unchanged. Without those env vars the suite reports 8 skipped.
- Real PostgreSQL suite: 8/8 passed in two consecutive runs (DB-A through DB-H). Mission-requested DB-D inventory release is covered by project DB-G; operational workers are covered by DB-D, DB-E and DB-H; schema invariants by DB-F.

## Last validation (2026-12-17, after final code commit)

- `npx tsc --noEmit`: PASS.
- `npm run lint`: PASS.
- `npx prisma validate` with dummy localhost URLs: PASS.
- `npx prisma generate`: PASS (default client regenerated after temporary binary-engine experiment).
- `npm run test:m1`: 11 passed.
- `npm run test:m2`: 38 passed.
- `npm run test:recovery`: 3 passed.
- `npm run test:m3`: 12 passed.
- `npm run test:m4`: 6 passed.
- `npm run test:m5`: 10 passed.
- `npm run test:m6`: 7 passed.
- `npm run test:m7`: 10 passed.
- `npm test`: 62 passed.
- `npm run test:payments:db` with disposable PostgreSQL + WASM test adapter: 8 passed, 0 failed, 0 skipped (two runs).
- `npm run test:payments:db` without integration env: 8 skipped (expected guard).
- `npm run test:stripe:offline`: 5 passed, 0 failed, 0 skipped (rewritten strict offline suite).
- `npm run build` with explicit disposable DB and dummy Stripe test env: compiled, then FAILED at static export (`/about`, `/sitemap.xml`) because the Application Control policy blocked `query_engine-windows.dll.node`. This is an environment blocker, not a code regression; production build remains NOT VERIFIED.

## Environment validation (2026-12-17)

### Native Prisma diagnosis

- Versions: Node.js `v24.21.0`, npm `11.19.0`, Prisma CLI/Client `5.14.0`, Windows x64; engine files exist in `node_modules/.prisma/client` and `node_modules/@prisma/engines`.
- Normal Prisma Client initialization fails: `PrismaClientInitializationError` — `Unable to require(C:\Users\admin\Documents\ZKR-Ecommerce\node_modules\.prisma\client\query_engine-windows.dll.node)`; `Details: An Application Control policy has blocked this file.` The same error occurs for `npx prisma --version` on the `@prisma/engines` DLL copy. `query-engine-windows.exe` returns Permission denied; `schema-engine-windows.exe --version`, `prisma validate`, `prisma generate` and `prisma migrate deploy` work.
- Windows Code Integrity Operational log shows Event IDs `3033` and `3077` for both DLL paths: `did not meet the Enterprise signing level requirements or violated code integrity policy (Policy ID:{0283ac0f-fff1-49ae-ada1-8a933130cad6})`. AppLocker effective policy is empty; registry shows `VerifiedAndReputablePolicyState=1`, `SAC_EnforcementReason=1`; VBS is running. No WSL distribution, Docker, local PostgreSQL or Redis binaries are available.
- Root cause is the host code-integrity policy, not project code or Prisma configuration. No security policy was disabled or bypassed. Native Prisma verification is **BLOCKED** on this host.

### Disposable PostgreSQL and native test attempt

- Fresh disposable PostgreSQL 19 cluster via temporary `embedded-postgres@19.0.0-beta.20`, loopback `127.0.0.1:55433`, database `zkr_native_verify`; SQL identity confirmed `current_database=zkr_native_verify`, user `postgres`, address `127.0.0.1/32`. No Neon or `.env.local` use.
- `npx prisma migrate deploy` applied all 9 migrations in order; `prisma migrate status` reported up to date. Schema inspection: 43 tables, 9 applied migrations, 5 `NOT VALID` CHECK constraints (`convalidated=false`), partial unique index present.
- `npm run test:payments:db` with normal generated Prisma Client and no WASM variables: **0 passed, 8 failed, 0 skipped**; DB-A–DB-H all fail before database work with the blocked DLL error. Native-engine PostgreSQL tests remain **NOT VERIFIED**. Earlier WASM-adapter 8/8 result remains test-only evidence, not native evidence.

### Production build

- `npm run build` with explicit disposable PostgreSQL and dummy Stripe test/email values: `✓ Compiled successfully`, then type/lint checks and page data collection; static export exited `1` with the blocked DLL error for `/about` and `/sitemap.xml`. Build remains **NOT VERIFIED** on this host.

### Redis

- No local `redis-server`, `redis-cli`, Docker, WSL, Memurai or Valkey service is available. Real Redis integration was **NOT RUN**. Existing M7 mocked tests cover the atomic Lua script, fail-closed production behavior, trusted IP handling and pre/post-auth buckets (10 passed); they do not replace real Redis verification.

### Legacy Stripe test

- Rewritten at `3ef4d506e5678d3b19a7a5330c2649846e235663`: local Stripe signature verification + mocked Session/PaymentIntent responses; no Stripe API calls, database or build. `npm run test:stripe:offline`: **5 passed, 0 failed, 0 skipped**. It covers signature, mode, association, amount, currency, release rules, duplicate delivery and unconfigured refund events.

## Remaining / blocked

- **M8 readiness: NOT READY FOR M8.** F-01–F-15 are PASS in code/tests and WASM-adapter PostgreSQL tests passed 8/8, but native Prisma verification and production build are blocked by host code-integrity policy, and M8 needs real Stripe test-mode credentials/webhook forwarding.
- External Stripe test mode: authorized `sk_test_...`, `pk_test_...`, `STRIPE_EXPECTED_MODE=test`, test `STRIPE_WEBHOOK_SECRET`, webhook forwarding endpoint/Stripe CLI, and a running app build. Not provided.
- Real Redis integration test for shared rate limits: not run; no local disposable Redis service is available. M7 mocked tests pass 10/10.
- Host restriction: Windows code-integrity policy blocks the Prisma query engine DLL/EXE (Enterprise signing level, policy `{0283ac0f-fff1-49ae-ada1-8a933130cad6}`). Native database tests and `npm run build` static export cannot run here. A supported clean Linux/CI runner or unrestricted Windows dev environment is required.
- Legacy `tests/stripe.webhook.test.ts` was rewritten for strict offline verification and passes 5/5; real Stripe test-mode API verification is still part of M8.
- Production migration/deployment not authorized and not performed. All migrations remain applied only to the disposable databases.
- Refund restock policy and admin UI exposure of refund/review workflows need follow-up UX work; not browser-tested.
- `prisma migrate deploy` is the only supported apply command; Prisma schema does not model the M6 partial index or CHECK constraints.

## Required environment configuration

- `STRIPE_EXPECTED_MODE=test|live` matching `STRIPE_SECRET_KEY` and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`; `STRIPE_WEBHOOK_SECRET`.
- Database: `DATABASE_URL` and `DIRECT_URL` (disposable/test only for verification; never reuse `.env.local`/Neon).
- Operational secrets: `RECONCILIATION_SECRET`, `OPERATIONS_SECRET`.
- Shared rate limit: `REDIS_URL` (production fails closed with 503 when missing); optional trusted proxy header `OPERATIONAL_CLIENT_IP_HEADER` (forwarding headers are rejected).
- Optional email: `RESEND_API_KEY`, `EMAIL_FROM`; email delivery is at-least-once/best-effort.

## Exact next steps for M8

1. Move to a clean supported Linux environment or unrestricted Windows/CI runner where the native Prisma engine is allowed. Confirm `npm run build` succeeds and run native `npm run test:payments:db` against a fresh disposable PostgreSQL database (expected DB-A–DB-H 8/8).
2. Provide authorized Stripe test-mode credentials, test webhook secret and webhook forwarding; run the M8 checklist in `TESTING_AND_OPERATIONS.md`.
3. Run the Redis integration checks against a real local disposable Redis/Valkey service on that environment; retain M7 mock results separately until then.
4. Only after approval and backup, plan production migration and scheduler configuration. Do not use production Stripe keys, Neon or production DB for tests.
