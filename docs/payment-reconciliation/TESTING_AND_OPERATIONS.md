# Testing and Operations

## Safe defaults

Never run migration, reset, seed, payment or refund commands against production without explicit approval and a verified backup. Never print credentials or connection strings.

## Test commands

```bash
npm run test:m1
npm run test:m2
npm test
npm run test:m3
npm run test:m4
npm run test:m5
npm run test:m6
npm run test:m7
```

## TypeScript, lint and Prisma

```bash
npx tsc --noEmit
npm run lint
DATABASE_URL='postgresql://local:local@127.0.0.1:5432/zkr_validate' \
DIRECT_URL='postgresql://local:local@127.0.0.1:5432/zkr_validate' \
npx prisma validate
```

`prisma validate` checks the schema only. A dummy URL is not a database.

## Database integration tests

Use only an approved disposable PostgreSQL database. Verify the connection target first. Do not run integration tests when only production credentials exist.

## Stripe test mode

Use only `sk_test_...` and a test webhook secret. Keep secrets in untracked environment files. Never use live keys in development. M8 stays blocked until authorized test credentials are supplied.

## Webhook testing locally

Use Stripe CLI forwarding to the local server, or generate signed test events with a test-only webhook secret. The webhook verifies the raw body and retrieves authoritative Stripe Session/PaymentIntent objects.

## Recovery and reconciliation

Call `POST /api/internal/reconciliation` with header `x-reconciliation-secret`. Configure `RECONCILIATION_SECRET` in the environment. The endpoint is bounded and returns counts only. Inspect `WebhookEvent`, `OutboxMessage`, `ReconciliationRun`, `Order.needsReview` and `PaymentAttempt.needsReview` for operational state.

## Dead letters and failed outbox

Use read-only SQL or Prisma Studio on a non-production database to inspect `webhook_events.status = 'DEAD_LETTER'`, `outbox_messages.status = 'DEAD_LETTER'` and `needsReview = true`. Replay only after reading diagnostics and confirming the provider state.

## Never without approval

- `prisma migrate deploy` or `prisma db push` against production.
- Production data changes, resets, truncation or seeding.
- Real Stripe charges, refunds or live webhooks.
- Logging secrets or personal data.
