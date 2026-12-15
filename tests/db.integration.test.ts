import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { connectWithRetry } from './db-connect';

/**
 * Database smoke tests.
 *
 * They need a real PostgreSQL database (`DATABASE_URL`) and a migrated schema.
 * Without one every test is skipped, so `npm test` stays green in an
 * environment that has no database.
 */

const databaseUrl = process.env.DATABASE_URL;
const skip = databaseUrl
  ? false
  : 'DATABASE_URL is not configured; database tests skipped.';

test('database connection and schema are reachable', { skip }, async () => {
  const prisma = new PrismaClient();

  try {
    await connectWithRetry(prisma);
    const [users, products, orders] = await Promise.all([
      prisma.user.count(),
      prisma.product.count(),
      prisma.order.count(),
    ]);

    assert.equal(typeof users, 'number');
    assert.equal(typeof products, 'number');
    assert.equal(typeof orders, 'number');
  } finally {
    await prisma.$disconnect();
  }
});

test('email uniqueness is enforced by the database', { skip }, async () => {
  const prisma = new PrismaClient();
  const email = `integration-${Date.now()}@example.invalid`;

  try {
    await connectWithRetry(prisma);
    await prisma.user.create({ data: { email } });

    await assert.rejects(
      () => prisma.user.create({ data: { email } }),
      /unique|constraint/i
    );
  } finally {
    await prisma.user.deleteMany({ where: { email } });
    await prisma.$disconnect();
  }
});
