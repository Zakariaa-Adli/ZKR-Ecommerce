import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');
const migrationName = '20261215000000_m1_payment_data_foundation';
const migrationDir = path.join(root, 'prisma/migrations', migrationName);
const migration = fs.readFileSync(path.join(migrationDir, 'migration.sql'), 'utf8');
const migrationWithoutComments = migration
  .split(/\r?\n/)
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

function model(name: string): string {
  const match = schema.match(new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, `model ${name} must exist in prisma/schema.prisma`);
  return match[1];
}

function enumBody(name: string): string {
  const match = schema.match(new RegExp(`enum ${name} \\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, `enum ${name} must exist in prisma/schema.prisma`);
  return match[1];
}

function statements(sql: string): string[] {
  return sql
    .split(';')
    .map((statement) => statement.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

test('M1 defines explicit enums for payment, reservation, refund, webhook, outbox and reconciliation states', () => {
  const expected: Record<string, string[]> = {
    PaymentStatus: ['PENDING', 'PAID', 'PARTIALLY_REFUNDED', 'FAILED', 'REFUNDED'],
    PaymentAttemptStatus: ['CREATING', 'OPEN', 'PAID', 'EXPIRED', 'FAILED', 'CANCELLED'],
    ReservationStatus: ['RESERVED', 'CONSUMED', 'RELEASED', 'RESTOCKED'],
    RefundStatus: ['PENDING', 'SUCCEEDED', 'FAILED', 'CANCELED'],
    WebhookEventStatus: [
      'RECEIVED',
      'PROCESSING',
      'PROCESSED',
      'FAILED',
      'DEAD_LETTER',
      'NEEDS_REVIEW',
      'IGNORED',
    ],
    OutboxMessageStatus: ['PENDING', 'PROCESSING', 'SENT', 'FAILED', 'DEAD_LETTER'],
    ReconciliationRunStatus: ['RUNNING', 'SUCCEEDED', 'FAILED', 'PARTIAL'],
  };

  for (const [name, values] of Object.entries(expected)) {
    const members = enumBody(name)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    assert.deepEqual(members, values, `unexpected enum values for ${name}`);
  }
});

test('M1 defines the additive payment foundation models and Order/OrderItem additions', () => {
  for (const name of [
    'PaymentAttempt',
    'WebhookEvent',
    'OutboxMessage',
    'OrderTransition',
    'InventoryReservation',
    'Refund',
    'ReconciliationRun',
  ]) {
    assert.ok(model(name).length > 0);
  }

  const order = model('Order');
  assert.match(order, /\bamountRefundedMinor\s+Int\s+@default\(0\)/);
  assert.match(order, /\bpaidAt\s+DateTime\?/);
  assert.match(order, /\brefundedAt\s+DateTime\?/);
  assert.match(order, /\bneedsReview\s+Boolean\s+@default\(false\)/);
  assert.match(order, /\bneedsReviewReason\s+String\?/);
  assert.match(order, /\bpaymentAttempts\s+PaymentAttempt\[\]/);
  assert.match(order, /\brefunds\s+Refund\[\]/);
  assert.match(order, /\binventoryReservations\s+InventoryReservation\[\]/);
  assert.match(order, /\boutboxMessages\s+OutboxMessage\[\]/);
  assert.match(order, /\btransitions\s+OrderTransition\[\]/);
  assert.match(order, /@@index\(\[paymentStatus, status, createdAt\]\)/);
  assert.match(order, /\bpaymentId\s+String\?/, 'legacy paymentId must stay optional and non-unique until precheck');

  const orderItem = model('OrderItem');
  assert.match(orderItem, /\breservation\s+InventoryReservation\?/);
});

test('M1 stores payment and refund money in integer minor units and caps currency to 3 characters', () => {
  const attempt = model('PaymentAttempt');
  const refund = model('Refund');
  const order = model('Order');

  assert.match(attempt, /\bamountMinor\s+Int\b/);
  assert.match(attempt, /\bcurrency\s+String\s+@db\.VarChar\(3\)/);
  assert.match(refund, /\bamountMinor\s+Int\b/);
  assert.match(refund, /\bcurrency\s+String\s+@db\.VarChar\(3\)/);
  assert.match(order, /\bamountRefundedMinor\s+Int\s+@default\(0\)/);
  assert.doesNotMatch(attempt, /\bDecimal\b/);
  assert.doesNotMatch(refund, /\bDecimal\b/);
});

test('M1 enforces database-level idempotency, uniqueness and lookup indexes in Prisma schema', () => {
  const attempt = model('PaymentAttempt');
  assert.match(attempt, /@@unique\(\[userId, idempotencyKey\]\)/);
  assert.match(attempt, /@unique\s*\r?\n\s*stripeSessionId|stripeSessionId\s+String\?\s+@unique/);
  assert.match(attempt, /@unique\s*\r?\n\s*stripePaymentIntentId|stripePaymentIntentId\s+String\?\s+@unique/);
  assert.match(attempt, /@@index\(\[status, createdAt\]\)/);
  assert.match(attempt, /@@index\(\[status, expiresAt\]\)/);

  const webhook = model('WebhookEvent');
  assert.match(webhook, /@@unique\(\[provider, eventId\]\)/);
  assert.match(webhook, /@@index\(\[status, nextAttemptAt\]\)/);
  assert.match(webhook, /@@index\(\[type, eventCreatedAt\]\)/);

  const outbox = model('OutboxMessage');
  assert.match(outbox, /\bdedupeKey\s+String\s+@unique/);
  assert.match(outbox, /@@unique\(\[orderId, type\]\)/);
  assert.match(outbox, /@@index\(\[status, nextAttemptAt\]\)/);

  const transition = model('OrderTransition');
  assert.match(transition, /@@index\(\[orderId, createdAt\]\)/);
  assert.match(transition, /@@index\(\[actorUserId\]\)/);

  const reservation = model('InventoryReservation');
  assert.match(reservation, /\borderItemId\s+String\s+@unique/);
  assert.match(reservation, /@@index\(\[orderId\]\)/);
  assert.match(reservation, /@@index\(\[status\]\)/);

  const refund = model('Refund');
  assert.match(refund, /\bstripeRefundId\s+String\?\s+@unique/);
  assert.match(refund, /@@index\(\[orderId\]\)/);
  assert.match(refund, /@@index\(\[paymentIntentId\]\)/);
  assert.match(refund, /@@index\(\[status\]\)/);

  const run = model('ReconciliationRun');
  assert.match(run, /@@index\(\[jobName, startedAt\]\)/);
});

test('M1 relations use Restrict to retain payment, refund, audit, outbox and inventory history', () => {
  const attempt = model('PaymentAttempt');
  assert.match(attempt, /order\s+Order\s+@relation\([^)]*onDelete:\s*Restrict/);
  assert.match(attempt, /user\s+User\s+@relation\([^)]*onDelete:\s*Restrict/);

  const outbox = model('OutboxMessage');
  assert.match(outbox, /order\s+Order\s+@relation\([^)]*onDelete:\s*Restrict/);

  const transition = model('OrderTransition');
  assert.match(transition, /order\s+Order\s+@relation\([^)]*onDelete:\s*Restrict/);
  assert.match(transition, /actorUser\s+User\?\s+@relation\([^)]*onDelete:\s*Restrict/);

  const reservation = model('InventoryReservation');
  assert.match(reservation, /order\s+Order\s+@relation\([^)]*onDelete:\s*Restrict/);
  assert.match(reservation, /orderItem\s+OrderItem\s+@relation\([^)]*onDelete:\s*Restrict/);
  assert.match(reservation, /product\s+Product\s+@relation\([^)]*onDelete:\s*Restrict/);
  assert.match(reservation, /variant\s+ProductVariant\?\s+@relation\([^)]*onDelete:\s*Restrict/);

  const refund = model('Refund');
  assert.match(refund, /order\s+Order\s+@relation\([^)]*onDelete:\s*Restrict/);
  assert.match(refund, /paymentAttempt\s+PaymentAttempt\?\s+@relation\([^)]*onDelete:\s*Restrict/);

  for (const name of ['PaymentAttempt', 'OutboxMessage', 'OrderTransition', 'InventoryReservation', 'Refund']) {
    assert.doesNotMatch(model(name), /onDelete:\s*(Cascade|SetNull)/, `${name} must not cascade or null history links`);
  }

  const user = model('User');
  assert.match(user, /\bpaymentAttempts\s+PaymentAttempt\[\]/);
  assert.match(user, /\borderTransitions\s+OrderTransition\[\]/);
  const product = model('Product');
  assert.match(product, /\binventoryReservations\s+InventoryReservation\[\]/);
  const variant = model('ProductVariant');
  assert.match(variant, /\binventoryReservations\s+InventoryReservation\[\]/);
});

test('M1 migration uses ON DELETE RESTRICT for all 11 M1 foreign keys and no history-erasing action', () => {
  const fkStatements = statements(migrationWithoutComments).filter((statement) =>
    /^ALTER TABLE "[^"]+" ADD CONSTRAINT "[^"]+" FOREIGN KEY /.test(statement)
  );
  assert.equal(fkStatements.length, 11);
  for (const statement of fkStatements) {
    assert.match(statement, /ON DELETE RESTRICT ON UPDATE CASCADE$/, `unsafe delete action: ${statement}`);
  }
  assert.doesNotMatch(migrationWithoutComments, /ON DELETE (CASCADE|SET NULL)/);
  assert.match(migration, /M1.1 foreign-key retention review/);
});

test('M1 migration contains only additive SQL and no destructive statements', () => {
  const forbidden = [
    /\bDROP\s+(TABLE|COLUMN|TYPE|CONSTRAINT|INDEX)\b/i,
    /\bTRUNCATE\b/i,
    /\bDELETE\s+FROM\b/i,
    /\bUPDATE\s+"[^"]+"\s+SET\b/i,
    /\bALTER\s+COLUMN\b/i,
    /\bRENAME\b/i,
    /\bALTER\s+TABLE\s+"[^"]+"\s+(?!ADD\s+COLUMN|ADD\s+CONSTRAINT)\w+/i,
  ];
  for (const pattern of forbidden) {
    assert.doesNotMatch(migrationWithoutComments, pattern, `destructive SQL detected: ${pattern}`);
  }

  const allowedStatements = [
    /^CREATE TYPE "/,
    /^ALTER TYPE "PaymentStatus" ADD VALUE 'PARTIALLY_REFUNDED'$/,
    /^ALTER TABLE "orders" ADD COLUMN /,
    /^CREATE TABLE "/,
    /^CREATE (UNIQUE )?INDEX "/,
    /^ALTER TABLE "[^"]+" ADD CONSTRAINT "[^"]+" FOREIGN KEY /,
  ];
  for (const statement of statements(migrationWithoutComments)) {
    assert.ok(
      allowedStatements.some((pattern) => pattern.test(statement)),
      `unexpected migration statement: ${statement.slice(0, 120)}`
    );
  }
});

test('M1 migration creates the required tables, defaults, indexes and foreign keys', () => {
  for (const table of [
    'payment_attempts',
    'webhook_events',
    'outbox_messages',
    'order_transitions',
    'inventory_reservations',
    'refunds',
    'reconciliation_runs',
  ]) {
    assert.match(migrationWithoutComments, new RegExp(`CREATE TABLE "${table}"`));
  }

  assert.match(
    migrationWithoutComments,
    /ALTER TABLE "orders" ADD COLUMN\s+"amountRefundedMinor" INTEGER NOT NULL DEFAULT 0/
  );
  assert.match(migrationWithoutComments, /ADD COLUMN\s+"needsReview" BOOLEAN NOT NULL DEFAULT false/);
  assert.match(migrationWithoutComments, /ADD COLUMN\s+"paidAt" TIMESTAMP\(3\)/);
  assert.match(migrationWithoutComments, /ADD COLUMN\s+"refundedAt" TIMESTAMP\(3\)/);
  assert.match(migrationWithoutComments, /ADD COLUMN\s+"needsReviewReason" TEXT/);

  for (const index of [
    'payment_attempts_userId_idempotencyKey_key',
    'payment_attempts_stripeSessionId_key',
    'payment_attempts_stripePaymentIntentId_key',
    'webhook_events_provider_eventId_key',
    'outbox_messages_dedupeKey_key',
    'outbox_messages_orderId_type_key',
    'inventory_reservations_orderItemId_key',
    'refunds_stripeRefundId_key',
    'orders_paymentStatus_status_createdAt_idx',
  ]) {
    assert.match(migrationWithoutComments, new RegExp(`CREATE (UNIQUE )?INDEX "${index}"`));
  }

  for (const fk of [
    'payment_attempts_orderId_fkey',
    'payment_attempts_userId_fkey',
    'outbox_messages_orderId_fkey',
    'order_transitions_orderId_fkey',
    'order_transitions_actorUserId_fkey',
    'inventory_reservations_orderId_fkey',
    'inventory_reservations_orderItemId_fkey',
    'inventory_reservations_productId_fkey',
    'inventory_reservations_variantId_fkey',
    'refunds_orderId_fkey',
    'refunds_paymentAttemptId_fkey',
  ]) {
    assert.match(migrationWithoutComments, new RegExp(`ADD CONSTRAINT "${fk}" FOREIGN KEY`));
  }
});

test('migration SQL keeps deferred constraints out until legacy prechecks pass', () => {
  assert.doesNotMatch(migrationWithoutComments, /\bCHECK\s*\(/);
  assert.doesNotMatch(
    migrationWithoutComments,
    /CREATE UNIQUE INDEX "[^"]*" ON "orders"\("paymentId"\)/,
    'Order.paymentId unique index requires duplicate precheck first'
  );
  assert.match(migration, /Duplicate Order\.paymentId check before UNIQUE/i);
  assert.match(migration, /Negative stock check before CHECK/i);
  assert.match(migration, /NOT applied to Neon\s*\r?\n-- production during M1 implementation/i);
  assert.match(migration, /Rollback: prefer reverting application use while keeping these additive/i);
});

test('M1 remediation adds nullable consumedAt matching the Prisma model', () => {
  const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');
  const consumedMigration = fs.readFileSync(
    path.join(
      root,
      'prisma/migrations/20261216030000_m1_consumed_at/migration.sql'
    ),
    'utf8'
  );
  const reservationModel = schema.slice(
    schema.indexOf('model InventoryReservation'),
    schema.indexOf('model Refund')
  );
  assert.match(reservationModel, /consumedAt\s+DateTime\?/);
  assert.match(
    consumedMigration,
    /ALTER TABLE "inventory_reservations" ADD COLUMN "consumedAt" TIMESTAMP\(3\)/i
  );
  assert.doesNotMatch(consumedMigration, /\bDROP\b|\bDELETE\b|\bTRUNCATE\b/i);
});

test('M1 migration follows the existing migration history and PostgreSQL lock provider', () => {
  const migrationsRoot = path.join(root, 'prisma/migrations');
  const dirs = fs
    .readdirSync(migrationsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.ok(dirs.includes(migrationName));
  assert.ok(dirs.indexOf(migrationName) > dirs.indexOf('20261214000100_password_changed_at'));
  assert.match(fs.readFileSync(path.join(migrationsRoot, 'migration_lock.toml'), 'utf8'), /provider\s*=\s*"postgresql"/);
});
