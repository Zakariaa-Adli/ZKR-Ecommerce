# Testing and Operations

## Safe defaults

Never run migration, reset, seed, payment or refund commands against production without explicit approval and a verified backup. Never print credentials, webhook secrets or connection strings. A dummy URL is not a database.

## Offline test commands

```bash
npm run test:m1          # payment data foundation (11 tests)
npm run test:m2          # checkout M2/M2.1 (38 tests)
npm run test:recovery    # reservation/release transaction helpers (3 tests)
npm run test:m3          # webhook inbox, strict verification, outbox (12 tests)
npm run test:m4          # admin transitions and reservation guards (6 tests)
npm run test:m5          # refund lifecycle (10 tests)
npm run test:m6          # reconciliation worker and auth helper (7 tests)
npm run test:m7          # logging, rate limit, health snapshot, recovery (9 tests)
npm test                 # base security/policy suite (62 tests)
```

All M3–M7 suites are **offline/mocked/in-memory**; they do not contact Stripe or PostgreSQL and do not prove database concurrency. `npm run test:stripe:offline` is gated behind M8 (`STRIPE_TEST_MODE_E2E=1`) and is not counted as passing.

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

## Migrations (all additive, unapplied)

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

Migration rehearsal result: **NOT RUN**. No disposable PostgreSQL server/client is available in this environment, and the configured Neon database is production and must not be used. The M6 partial index and Batch E constraints therefore remain verified only by migration SQL review, not by execution.

## Database integration tests

Use only an approved disposable PostgreSQL database. Verify the actual connection target before running. No approved disposable DB was available in this session, and the Prisma runtime engine was blocked by Windows Application Control here. Document real DB results separately from mocked tests.

### Payment PostgreSQL integration suite

`tests/payment-db.integration.test.ts` runs only when both variables below are set. The URL must differ from `DATABASE_URL` and `DIRECT_URL`; the suite refuses to run otherwise. Apply all migrations to that disposable database first.

```bash
PAYMENT_DB_INTEGRATION_URL='postgresql://USER:PASS@DISPOSABLE_HOST:5432/DISPOSABLE_DB' \
PAYMENT_DB_INTEGRATION_CONFIRM_DISPOSABLE=1 \
npm run test:payments:db
```

Without those variables the suite reports tests as skipped. A skipped result is not PostgreSQL verification.

Current integration coverage in `tests/payment-db.integration.test.ts` (all 6 skipped without a disposable DB): DB-A PAID confirmation/rollback/idempotency, DB-B concurrent refund reservation, DB-C refund attachment monotonicity/conflict and webhook-before-attachment metadata race, DB-D outbox lease-token fencing/reclaim, DB-E reconciliation lease renewal/takeover/fencing and bounded dead-letter requeue, DB-F `NOT VALID` CHECK constraints rejecting invalid money/quantity/stock values.

Email delivery note: outbox lease fencing prevents stale workers from marking rows sent/failed, but Resend SDK 3.2.0 has no typed idempotency-key option. A crash after provider acceptance and before `markSent` can resend on retry; treat delivery as **at-least-once/best-effort**, not exactly-once.

## Operational endpoints and secrets

Set in untracked environment configuration:

- `RECONCILIATION_SECRET` — required by `POST /api/internal/reconciliation`.
- `OPERATIONS_SECRET` — required by `GET /api/internal/health`, `GET /api/internal/metrics`, `POST /api/internal/recovery`.
- `STRIPE_WEBHOOK_SECRET` — required by `/api/webhooks/stripe`.
- `STRIPE_EXPECTED_MODE` — required `test` or `live`; must match `STRIPE_SECRET_KEY` and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` key modes. Invalid or contradictory settings fail closed: checkout flags review, webhook and reconciliation return 503.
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
4. **Outbox delivery failures**: fix provider/configuration and requeue; outbox dedupe key prevents duplicate confirmation rows.
5. **Stale reconciliation run**: expired lease is reclaimed on next run; verify no long-running worker remains.

## M8 Stripe test-mode setup (BLOCKED until external credentials supplied)

Do not use live keys. Do not paste credentials into chat/logs. Required:

1. Authorized Stripe **test-mode** account/keys: `STRIPE_SECRET_KEY=sk_test_...`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...` (existing checkout config), `STRIPE_EXPECTED_MODE=test`, and test webhook signing secret `STRIPE_WEBHOOK_SECRET=whsec_...`.
2. A disposable approved PostgreSQL database with `DATABASE_URL` and `DIRECT_URL`; verify target host/name before migrating. Run migrations on it only.
3. A running app configured with `NEXTAUTH_SECRET`, `NEXTAUTH_URL`/`NEXT_PUBLIC_APP_URL`, and (optional) test Resend key. Ensure build/start works against the disposable DB.
4. Stripe CLI or equivalent webhook forwarding:

```bash
stripe listen --forward-to http://127.0.0.1:3000/api/webhooks/stripe \
  --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.expired,checkout.session.async_payment_failed,refund.created,refund.updated,refund.failed,charge.refunded
```

Use the CLI-provided `whsec_...` in the local server environment, or configure a test-mode webhook endpoint URL with the same events.
5. Set operational secrets (`RECONCILIATION_SECRET`, `OPERATIONS_SECRET`) for local endpoint checks, and set `REDIS_URL` for shared rate limits where available. Without Redis in production, operational endpoints fail closed with 503.

### End-to-end M8 checklist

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
- [ ] Rewrite/run legacy `tests/stripe.webhook.test.ts` for strict verification or retire it with documented replacement; record exact real test results separately from mocks.
- [ ] No secrets/PII in logs or responses.

### Local webhook workflow without real Stripe calls

Offline tests use signed/generated events only through mocked Stripe adapters. To exercise the real HTTP route locally, use Stripe CLI test forwarding or generate signed test events with a test-only `STRIPE_WEBHOOK_SECRET`; the route will still call Stripe API to retrieve authoritative Session/PaymentIntent, so real test-mode objects/keys or a controlled test double are required. Do not claim M8 complete until genuine test-mode verification is recorded.

## What must never be run against production without explicit approval

- `prisma migrate deploy`, `prisma db push`, `prisma migrate reset`, truncation or seeding.
- Production order/payment/refund mutations, replay of production webhooks for testing.
- Real Stripe charges, refunds, or live-mode webhook tests.
- Logging/printing secrets, connection strings, customer personal data or raw payment payloads.
