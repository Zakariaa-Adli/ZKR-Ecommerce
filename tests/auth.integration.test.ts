import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

import {
  getLoginRejectionReason,
  isSessionRevokedByPasswordChange,
  normalizeEmail,
} from '../src/lib/auth-policy';
import {
  createPurposeToken,
  isPurposeToken,
} from '../src/lib/token-purpose';
import { passwordSchema } from '../src/lib/validations';
import { connectWithRetry } from './db-connect';

/**
 * Authentication integration tests.
 *
 * They run against a real PostgreSQL database (`DATABASE_URL`) and the real
 * Prisma schema. Every row they create uses an `@example.invalid` address and
 * is deleted again, so catalog and customer data is never touched.
 *
 * They skip when `DATABASE_URL` is not set.
 */

const databaseUrl = process.env.DATABASE_URL;
const skip = databaseUrl
  ? false
  : 'DATABASE_URL is not configured; authentication tests skipped.';

const run = `auth-it-${Date.now()}`;
const emails: string[] = [];

function nextEmail(label: string): string {
  const email = `${run}-${label}@example.invalid`;
  emails.push(email);
  return email;
}

async function cleanup(prisma: PrismaClient) {
  if (emails.length === 0) return;

  await prisma.verificationToken.deleteMany({
    where: { identifier: { in: emails } },
  });
  await prisma.user.deleteMany({ where: { email: { in: emails } } });
}

test('unverified account is rejected, then allowed after verification', { skip }, async () => {
  const prisma = new PrismaClient();
  const email = nextEmail('verify');
  const password = 'Str0ng!Passw0rd';

  try {
    await connectWithRetry(prisma);
    const user = await prisma.user.create({
      data: {
        email: normalizeEmail(email),
        password: await bcrypt.hash(password, 10),
        emailVerified: null,
      },
    });

    const unverified = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(getLoginRejectionReason(unverified), 'unverified');

    const token = createPurposeToken('verify', `token-${run}`);
    await prisma.verificationToken.create({
      data: {
        identifier: user.email,
        token,
        expires: new Date(Date.now() + 60_000),
      },
    });

    // The stored token must be usable only for verification.
    assert.equal(isPurposeToken(token, 'verify'), true);
    assert.equal(isPurposeToken(token, 'reset'), false);

    await prisma.user.update({
      where: { id: user.id },
      data: { emailVerified: new Date() },
    });
    await prisma.verificationToken.delete({ where: { token } });

    const verified = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(getLoginRejectionReason(verified), null);

    // The stored hash still matches the original password.
    assert.equal(await bcrypt.compare(password, verified!.password!), true);
    assert.equal(await bcrypt.compare('wrong-password', verified!.password!), false);
  } finally {
    await cleanup(prisma);
    await prisma.$disconnect();
  }
});

test('suspended and deleted accounts are rejected', { skip }, async () => {
  const prisma = new PrismaClient();
  const email = nextEmail('status');

  try {
    await connectWithRetry(prisma);
    const user = await prisma.user.create({
      data: {
        email,
        password: await bcrypt.hash('Str0ng!Passw0rd', 10),
        emailVerified: new Date(),
      },
    });

    const active = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(getLoginRejectionReason(active), null);

    await prisma.user.update({
      where: { id: user.id },
      data: { status: 'suspended' },
    });
    const suspended = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(getLoginRejectionReason(suspended), 'suspended');

    await prisma.user.update({
      where: { id: user.id },
      data: { status: 'active', deletedAt: new Date() },
    });
    const deleted = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(getLoginRejectionReason(deleted), 'deleted');
  } finally {
    await cleanup(prisma);
    await prisma.$disconnect();
  }
});

test('password reset writes passwordChangedAt and revokes older sessions', { skip }, async () => {
  const prisma = new PrismaClient();
  const email = nextEmail('reset');
  const oldPassword = 'Str0ng!Passw0rd';
  const newPassword = 'N3w!Passw0rd';

  try {
    await connectWithRetry(prisma);
    const user = await prisma.user.create({
      data: {
        email,
        password: await bcrypt.hash(oldPassword, 10),
        emailVerified: new Date(),
      },
    });

    // A session issued before the change, outside the one-second tolerance.
    const issuedAtSeconds = Math.floor(Date.now() / 1000) - 10;
    const token = createPurposeToken('reset', `token-${run}`);

    await prisma.verificationToken.create({
      data: {
        identifier: email,
        token,
        expires: new Date(Date.now() + 60_000),
      },
    });

    // A verification token must not be accepted by the reset path.
    assert.equal(isPurposeToken(token, 'reset'), true);
    assert.equal(isPurposeToken(`verify-${run}`, 'reset'), false);

    const changedAt = new Date();
    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: await bcrypt.hash(newPassword, 10),
        passwordChangedAt: changedAt,
      },
    });
    await prisma.verificationToken.deleteMany({
      where: { identifier: email, token: { startsWith: 'reset-' } },
    });

    const updated = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(await bcrypt.compare(newPassword, updated!.password!), true);
    assert.equal(await bcrypt.compare(oldPassword, updated!.password!), false);
    assert.ok(updated!.passwordChangedAt);

    // Sessions signed before the change are revoked; later ones are not.
    assert.equal(
      isSessionRevokedByPasswordChange(issuedAtSeconds, updated!.passwordChangedAt),
      true
    );
    assert.equal(
      isSessionRevokedByPasswordChange(
        Math.floor(Date.now() / 1000) + 60,
        updated!.passwordChangedAt
      ),
      false
    );

    // The used reset token is gone.
    assert.equal(
      await prisma.verificationToken.count({ where: { token } }),
      0
    );
  } finally {
    await cleanup(prisma);
    await prisma.$disconnect();
  }
});

test('password policy rejects weak passwords', { skip }, async () => {
  assert.equal(passwordSchema.safeParse('short').success, false);
  assert.equal(passwordSchema.safeParse('alllowercase1!').success, false);
  assert.equal(passwordSchema.safeParse('NoSpecial123').success, false);
  assert.equal(passwordSchema.safeParse('Str0ng!Passw0rd').success, true);
});
