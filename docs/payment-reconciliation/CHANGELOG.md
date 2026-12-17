# Changelog

## 2026-12-17 — Linux CI verification and M8 readiness gate

- Added `.github/workflows/payment-verification.yml`: GitHub Actions `Payment Verification` (`push` to `master`, `pull_request`, `workflow_dispatch`; `contents: read`; no secrets; no deploy) on `ubuntu-latest` (actual image `ubuntu-26.04`, Ubuntu 26.04.1 LTS) with Node `20.20.2`, npm `10.8.2`, disposable `postgres:16-alpine` (PostgreSQL 16.16) and `redis:7-alpine` (Redis 7.4.12) service containers and health checks, `npm ci`, target guards, Prisma validate/generate, `prisma migrate deploy`/`status`, native `test:payments:db`, legacy rehearsal, production build, offline suites, `tsc --noEmit`, `lint`, and real Redis integration.
- Added `tests/operational-redis.integration.test.ts` (real ioredis clients + production Lua script; skips only without `REDIS_INTEGRATION_URL`) and `package.json` script `test:redis:integration`.
- Commits `d7f4cc6` (`ci(payments): add Linux verification workflow and real Redis tests`) and `db59f28` (`ci(payments): clean legacy rows before validating rehearsal constraints`), pushed to `origin/master`; no force-push/amend/history rewrite. Initial CI run `50027464018` failed at legacy rehearsal because validation preceded cleanup; fixed in `db59f28` without changing historical migrations.
- Actual CI run https://github.com/Zakariaa-Adli/ZKR-Ecommerce/actions/runs/50028222967 — **completed / success** on commit `db59f28`.
- Linux native Prisma + PostgreSQL: all 9 migrations applied via `prisma migrate deploy` on disposable `zkr_ci`; `prisma migrate status` up to date; `npm run test:payments:db` **8 passed, 0 failed, 0 skipped** (DB-A–DB-H), normal native Linux Prisma client, no WASM variables (workflow rejects them). Legacy rehearsal on `zkr_ci_legacy` passed: 5 `NOT VALID` constraints retained invalid rows, invalid writes rejected, cleanup, `VALIDATE CONSTRAINT` for all 5, invalid writes remained rejected.
- Production build: `npm run build` with disposable DB and dummy Stripe/email values exited **0**; compiled successfully, lint/types passed, 48/48 static pages generated including static `/about` and `/sitemap.xml`. Windows build remains blocked by host Application Control policy; no policy changed.
- Real Redis integration: **5/5 passed, 0 skipped** on real Redis 7.4.12 at `redis://127.0.0.1:6379/0` — two-client shared atomic Lua counters, concurrent 24 requests limited to 5, pre/post-auth buckets, spoofed forwarded-header rejection, expiry/reset, production fail-closed 503, health endpoint HTTP 503 with Redis unavailable.
- Offline validation in Linux CI: `test:m1` 11, `test:m2` 38, `test:recovery` 3, `test:m3` 12, `test:m4` 6, `test:m5` 10, `test:m6` 7, `test:m7` 10, `npm test` 62, `test:stripe:offline` 5 — all passed, 0 fail, 0 skip; `tsc --noEmit`, `lint`, `prisma validate` passed. Earlier Windows WASM-adapter PostgreSQL 8/8 remains test-only evidence; Windows native run 0/8 blocked; M7 mocked Redis 10/10 remains mock evidence.
- M8 readiness verdict: **READY FOR M8** (ready to begin M8 only; **not production-ready**). Remaining external requirement to execute M8: authorized Stripe test-mode keys, test webhook secret/forwarding and disposable test email configuration. Production migration/deploy not performed.

## 2026-12-17 — Environment validation and native Prisma verification

- Native Prisma diagnosis: Node `v24.21.0`, npm `11.19.0`, Prisma `5.14.0`. Normal client initialization fails with `PrismaClientInitializationError` because Windows Code Integrity policy blocks `query_engine-windows.dll.node` (Event IDs 3033/3077, Enterprise signing level policy `{0283ac0f-fff1-49ae-ada1-8a933130cad6}`). `query-engine-windows.exe` is Permission denied; schema engine, `prisma migrate deploy`, `prisma validate` and `prisma generate` work. Cause is host policy, not project code. No security policy changed.
- Fresh disposable PostgreSQL 19 (`zkr_native_verify`, loopback `127.0.0.1:55433`) applied all 9 migrations; 43 tables, 5 `NOT VALID` checks and partial unique index verified. Native-engine `npm run test:payments:db` result: 0 passed, 8 failed, 0 skipped (blocked DLL; not native verification). WASM-adapter 8/8 result remains test-only evidence.
- `npm run build` with explicit disposable DB and dummy Stripe test/email values: `✓ Compiled successfully`, then static export failed (`/about`, `/sitemap.xml`) due blocked Prisma DLL. Build NOT VERIFIED.
- Real local Redis integration NOT RUN: no redis-server/redis-cli/Docker/WSL/Memurai/Valkey available. M7 mocked Redis tests remain 10/10; real service verification is pending.
- `tests/stripe.webhook.test.ts` rewritten at `3ef4d506e5678d3b19a7a5330c2649846e235663` for strict offline signed webhook verification with mocked Stripe responses; `npm run test:stripe:offline` 5 passed. All offline suites pass; tsc, lint, prisma validate/generate pass. M8 remains **NOT READY** due host native/build blocker and missing Stripe test credentials/webhook forwarding.

## 2026-12-17 — Final verification, Batch F fixes, PostgreSQL integration and migration rehearsal

- Code commit `f9cb5001e2447f405a07a37dc7ace86568bdec68`: `fix(payments): bound dead-letter requeue and redact email errors`.
  - F-08: dead-letter requeue now selects bounded rows inside a transaction with `SELECT ... LIMIT $1 FOR UPDATE SKIP LOCKED`, then guarded `updateMany` only selected IDs.
  - F-14: exported `describeEmailFailure`; email failure logs emit only safe provider/error code; structured logger redacts recipient keys (`to`, `cc`, `bcc`, `from`, `replyTo`, `recipient`, `recipientEmail`) and email-like values.
  - Lazy default Prisma client loading in payment repositories so injected test clients do not initialise the native engine.
  - Tests: PostgreSQL DB-G webhook release rules and DB-H concurrent dead-letter requeues/outbox claims; M7 email redaction test (10 tests).
- Real PostgreSQL verification on disposable embedded PostgreSQL 19 (loopback, temp data, DBs `zkr_audit` and `zkr_legacy`): 8/8 integration tests pass in two consecutive runs (DB-A through DB-H); `npm run test:payments:db` skips 8 without integration env by design.
- Full migration rehearsal PASS: all 9 migrations apply in order; partial unique index and 5 `NOT VALID` CHECK constraints inspected; legacy invalid rows retained with `convalidated=false`, new invalid writes rejected with SQLSTATE `23514`, prechecks returned rows, cleanup + `VALIDATE CONSTRAINT` succeeded (`convalidated=true`).
- Offline validation: tsc, lint, prisma validate/generate, M1 11, M2 38, recovery 3, M3 12, M4 6, M5 10, M6 7, M7 10, `npm test` 62 all pass. Production build compiled but static export failed because Windows Application Control blocks the Prisma engine DLL; recorded as environment blocker.
- M8 verdict: **NOT READY FOR M8** (build blocked in this environment; Stripe test credentials/webhook forwarding not provided). Docs updated in follow-up commit and pushed with `f9cb500` to `origin/master`.

## Unreleased / 2026-12-16

- Established `docs/payment-reconciliation/` and preserved inherited architecture docs (`0bd397b`).
- M1/M2/M2.1: committed payment data foundation, idempotent checkout, atomic release/cancel consistency, lookup trailing grace, server-side active checkout slot, reservation creation and stricter Session verification (`b408432`).
- M3/M4/M5: verified webhook inbox with strict Stripe Session/PaymentIntent checks, retry/dead-letter/review lifecycle, atomic PAID transition, reservation consumption, OrderTransition audit, transactional email outbox, admin fulfillment transition policy, refund idempotency migration and verified partial/full refund lifecycle (`3eb7f28`).
- M6: bounded leased reconciliation worker, authoritative paid/expired/refund checks, outbox processing hook, alerts callback, secret-protected schedule fallback endpoint and additive lease migration (`c7d42de`).
- M7: structured redacting logger, rate limiter, secret-protected health/metrics/recovery endpoints and legacy webhook integration test opt-in gate (`717e4eb`).
- M8: offline/mock infrastructure and exact test-mode setup checklist prepared; real Stripe test-mode verification remains blocked by external credentials.
- Published implementation and operational documentation to `origin/master` (`3f2160b`).
- Independent audit remediation Batch A: unified webhook/reconciliation PAID transaction, added nullable `InventoryReservation.consumedAt` migration, added opt-in real PostgreSQL integration suite (`966a13e`).
- Independent audit remediation Batch B: serialized refund creation/apply with Order row locks, monotonic attachment and metadata webhook race handling, refund review propagation, and authenticated `adminRequestRefund` server action with `refunds:write` (`4dc4c8f`).
- Independent audit remediation Batch C: authoritative webhook release rules, outbox lease-token fencing and bounded dead-letter requeue, reconciliation lease heartbeat/fencing, and documented at-least-once email delivery (`0945f31`).
- Independent audit remediation Batch D (part 1): structured redacting email failure logger and explicit fail-closed Stripe mode configuration helper (`8e942a6`).
- Independent audit remediation Batch D (part 2): explicit Stripe mode validation wired into checkout/webhook/reconciliation, atomic Redis operational rate limiting with production 503 fail-closed behavior and trusted IP header configuration, and bounded JSON body limits with 413/415 responses (`8d240b6`).
- Independent audit remediation Batch E: additive `NOT VALID` CHECK constraints migration `20261216050000_payment_invariants`, DB-F integration tests, and migration precheck/runbook documentation (`85c6ecf`).
