import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

import { connectWithRetry } from './db-connect';

/**
 * End-to-end HTTP authentication lifecycle test.
 *
 * It starts the built Next.js production server (`next start`), then drives
 * the real HTTP endpoints:
 * - registration, email verification and password reset server actions
 *   (using Next.js's own action ids from the build output),
 * - NextAuth credentials login/logout/session endpoints,
 * - /api/auth/forgot-password and /api/auth/reset-password.
 *
 * Every account it creates uses a unique `@example.invalid` address from this
 * run and is deleted afterwards. No existing user is modified.
 *
 * Requires a prior `npm run build` and `DATABASE_URL`. Skips otherwise.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const databaseUrl = process.env.DATABASE_URL;
const hasBuild = existsSync(path.join(root, '.next', 'BUILD_ID'));
const skip = !databaseUrl
  ? 'DATABASE_URL is not configured; HTTP auth tests skipped.'
  : !hasBuild
    ? 'No production build found; run `npm run build` first.'
    : false;

const port = Number(process.env.AUTH_HTTP_PORT || 3126);
const base = `http://127.0.0.1:${port}`;
const run = `auth-http-${Date.now()}`;
const emails: string[] = [];

function nextEmail(label: string): string {
  const email = `${run}-${label}@example.invalid`;
  emails.push(email);
  return email;
}

type ActionName =
  | 'registerUser'
  | 'verifyEmail'
  | 'forgotPassword'
  | 'resetPassword';

function discoverActionIds(): Record<ActionName, string> {
  const names: ActionName[] = [
    'registerUser',
    'verifyEmail',
    'forgotPassword',
    'resetPassword',
  ];
  const chunkDir = path.join(root, '.next', 'server', 'chunks');
  const sources = readdirSync(chunkDir)
    .filter((file) => file.endsWith('.js'))
    .map((file) => readFileSync(path.join(chunkDir, file), 'utf8'));

  const ids = {} as Record<ActionName, string>;

  for (const name of names) {
    const marker = `.then(e=>e.${name})`;
    let found: string | undefined;

    for (const source of sources) {
      const pos = source.indexOf(marker);
      if (pos === -1) continue;
      const before = source.slice(Math.max(0, pos - 5000), pos);
      const matches = [...before.matchAll(/([0-9a-f]{40})"?:/g)];
      if (matches.length > 0) {
        found = matches[matches.length - 1][1];
      }
      if (found) break;
    }

    if (!found) {
      throw new Error(`Could not discover the server action id for ${name}`);
    }
    ids[name] = found;
  }

  return ids;
}

class CookieJar {
  private cookies = new Map<string, string>();

  header(): string {
    return [...this.cookies.entries()]
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }

  update(res: Response): void {
    const headers = res.headers as Headers & { getSetCookie?: () => string[] };
    const list =
      typeof headers.getSetCookie === 'function'
        ? headers.getSetCookie()
        : headers.get('set-cookie')
          ? [headers.get('set-cookie') as string]
          : [];

    for (const raw of list) {
      const [pair, ...attrs] = raw.split(';');
      const index = pair.indexOf('=');
      if (index < 0) continue;

      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      const cleared =
        value === '' ||
        attrs.some((attr) => /^\s*max-age\s*=\s*0\s*$/i.test(attr));

      if (cleared) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }
}

async function http(
  pathname: string,
  init: RequestInit = {},
  jar?: CookieJar
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (jar && jar.header()) headers.set('cookie', jar.header());
  const res = await fetch(`${base}${pathname}`, {
    ...init,
    headers,
    redirect: 'manual',
  });
  jar?.update(res);
  return res;
}

function parseActionResult(text: string): Record<string, unknown> {
  const lines = text.split('\n');
  let result: Record<string, unknown> | undefined;

  for (const line of lines) {
    const match = /^[0-9a-f]+:(\{.*\})$/.exec(line.trim());
    if (!match) continue;
    try {
      result = JSON.parse(match[1]);
    } catch {
      // Not a JSON chunk line.
    }
  }

  if (!result) {
    throw new Error('Server action did not return a JSON result');
  }
  return result;
}

async function callAction(
  ids: Record<ActionName, string>,
  name: ActionName,
  pagePath: string,
  args: unknown[]
): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${pagePath}`, {
    method: 'POST',
    headers: {
      Origin: base,
      'Next-Action': ids[name],
      'Content-Type': 'text/plain;charset=UTF-8',
      Accept: 'text/x-component',
    },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `${name} HTTP status`);
  return parseActionResult(text);
}

async function getSession(jar: CookieJar): Promise<Record<string, any> | null> {
  const res = await http('/api/auth/session', undefined, jar);
  assert.equal(res.status, 200, 'session endpoint status');
  const data = (await res.json()) as Record<string, any> | null;
  return data && data.user ? data : null;
}

async function getCsrf(jar: CookieJar): Promise<string> {
  const res = await http('/api/auth/csrf', undefined, jar);
  assert.equal(res.status, 200, 'csrf endpoint status');
  const data = (await res.json()) as { csrfToken: string };
  return data.csrfToken;
}

async function credentialsLogin(
  jar: CookieJar,
  email: string,
  password: string
): Promise<{ status: number; session: Record<string, any> | null }> {
  const csrfToken = await getCsrf(jar);
  const res = await http(
    '/api/auth/callback/credentials',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrfToken,
        email,
        password,
        callbackUrl: `${base}/account`,
        json: 'true',
      }),
    },
    jar
  );
  await res.text();
  return { status: res.status, session: await getSession(jar) };
}

async function nextAuthLogout(jar: CookieJar): Promise<Response> {
  const csrfToken = await getCsrf(jar);
  return http(
    '/api/auth/signout',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrfToken,
        callbackUrl: `${base}/`,
        json: 'true',
      }),
    },
    jar
  );
}

async function postJson(
  pathname: string,
  body: unknown
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: {
      Origin: base,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

async function startServer(): Promise<ChildProcess> {
  const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(
    process.execPath,
    [nextBin, 'start', '-H', '127.0.0.1', '-p', String(port)],
    {
      cwd: root,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let output = '';
  child.stdout?.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    output += chunk.toString();
  });

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`next start exited early: ${output.slice(-500)}`);
    }
    try {
      const res = await fetch(`${base}/login`);
      if (res.status === 200) return child;
    } catch {
      // Server still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  stopServer(child);
  throw new Error(`next start did not become ready: ${output.slice(-500)}`);
}

function stopServer(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
    });
  } else {
    child.kill('SIGTERM');
  }
}

async function cleanupTestRows(prisma: PrismaClient): Promise<void> {
  if (emails.length === 0) return;

  // Only rows whose identifier/email is one of this run's unique addresses.
  await prisma.verificationToken.deleteMany({
    where: { identifier: { in: emails } },
  });
  await prisma.user.deleteMany({ where: { email: { in: emails } } });
}

test('HTTP auth lifecycle against production server', { skip }, async () => {
  const prisma = new PrismaClient();
  const ids = discoverActionIds();
  let server: ChildProcess | null = null;

  const snapshot = async () => {
    const [users, products, orders, tokens, sessions, testUsers] =
      await Promise.all([
        prisma.user.count(),
        prisma.product.count(),
        prisma.order.count(),
        prisma.verificationToken.count(),
        prisma.session.count(),
        prisma.user.count({ where: { email: { endsWith: '@example.invalid' } } }),
      ]);
    return { users, products, orders, tokens, sessions, testUsers };
  };

  let before: Awaited<ReturnType<typeof snapshot>> | null = null;

  try {
    await connectWithRetry(prisma);
    before = await snapshot();
    server = await startServer();

    const email = nextEmail('lifecycle');
    const password1 = 'Str0ng!Passw0rd1';
    const password2 = 'Str0ng!Passw0rd2';
    const password3 = 'Str0ng!Passw0rd3';

    // ── Registration ──────────────────────────────────────────────────────
    const invalid = await callAction(ids, 'registerUser', '/register', [
      {
        firstName: 'A',
        lastName: 'B',
        email: 'not-an-email',
        password: 'short',
        confirmPassword: 'short',
      },
    ]);
    assert.equal(invalid.success, false);
    assert.equal(invalid.error, 'Invalid data');
    assert.equal(
      await prisma.user.count({ where: { email: { in: emails } } }),
      0
    );

    const mismatched = await callAction(ids, 'registerUser', '/register', [
      {
        firstName: 'Test',
        lastName: 'User',
        email,
        password: password1,
        confirmPassword: `${password1}-different`,
      },
    ]);
    assert.equal(mismatched.success, false);
    assert.equal(mismatched.error, 'Invalid data');
    assert.equal(await prisma.user.count({ where: { email } }), 0);

    const registered = await callAction(ids, 'registerUser', '/register', [
      {
        firstName: 'Test',
        lastName: 'User',
        email,
        password: password1,
        confirmPassword: password1,
      },
    ]);
    assert.equal(registered.success, true);
    // Resend is not configured in this environment: token is created, email
    // delivery is skipped and reported honestly.
    assert.equal(registered.emailSent, false);

    const created = await prisma.user.findUnique({ where: { email } });
    assert.ok(created);
    assert.equal(created!.emailVerified, null);
    assert.ok(created!.password);
    assert.notEqual(created!.password, password1);
    assert.match(created!.password!, /^\$2[aby]\$/);
    assert.equal(await bcrypt.compare(password1, created!.password!), true);
    assert.equal(await bcrypt.compare(`${password1}x`, created!.password!), false);

    const verifyTokens = await prisma.verificationToken.findMany({
      where: { identifier: email, token: { startsWith: 'verify-' } },
    });
    assert.equal(verifyTokens.length, 1);
    assert.ok(verifyTokens[0].expires.getTime() > Date.now() + 23 * 60 * 60 * 1000);
    const verifyToken = verifyTokens[0].token;

    const duplicate = await callAction(ids, 'registerUser', '/register', [
      {
        firstName: 'Test',
        lastName: 'User',
        email,
        password: password1,
        confirmPassword: password1,
      },
    ]);
    assert.equal(duplicate.success, false);
    assert.equal(duplicate.error, 'Email already registered');
    assert.equal(await prisma.user.count({ where: { email } }), 1);

    // Unverified account cannot log in over HTTP.
    const preVerifyJar = new CookieJar();
    const preVerify = await credentialsLogin(preVerifyJar, email, password1);
    assert.equal(preVerify.session, null);

    // ── Email verification ────────────────────────────────────────────────
    // Purpose check: a reset-prefixed token is rejected by verification.
    const wrongPurpose = await callAction(ids, 'verifyEmail', '/verify-email', [
      `reset-${run}`,
    ]);
    assert.equal(wrongPurpose.success, false);
    assert.equal(wrongPurpose.error, 'Invalid or expired token');

    // Invalid token that is not in the database.
    const invalidVerify = await callAction(ids, 'verifyEmail', '/verify-email', [
      `verify-${run}-unknown`,
    ]);
    assert.equal(invalidVerify.success, false);
    assert.equal(invalidVerify.error, 'Invalid or expired token');

    // Expired token must be rejected and must not verify the account.
    const expiredVerifyToken = `verify-${run}-expired`;
    await prisma.verificationToken.create({
      data: {
        identifier: email,
        token: expiredVerifyToken,
        expires: new Date(Date.now() - 60_000),
      },
    });
    const expiredVerify = await callAction(ids, 'verifyEmail', '/verify-email', [
      expiredVerifyToken,
    ]);
    assert.equal(expiredVerify.success, false);
    assert.equal(expiredVerify.error, 'Invalid or expired token');
    assert.equal(
      (await prisma.user.findUnique({ where: { email } }))!.emailVerified,
      null
    );

    const verified = await callAction(ids, 'verifyEmail', '/verify-email', [
      verifyToken,
    ]);
    assert.equal(verified.success, true);

    const verifiedUser = await prisma.user.findUnique({ where: { email } });
    assert.ok(verifiedUser!.emailVerified);
    assert.equal(
      await prisma.verificationToken.count({ where: { token: verifyToken } }),
      0
    );

    // Reused token is rejected.
    const reusedVerify = await callAction(ids, 'verifyEmail', '/verify-email', [
      verifyToken,
    ]);
    assert.equal(reusedVerify.success, false);
    assert.equal(reusedVerify.error, 'Invalid or expired token');

    // ── Login session and logout through NextAuth ─────────────────────────
    const sessionJar = new CookieJar();
    const login = await credentialsLogin(sessionJar, email, password1);
    assert.ok(login.session);
    assert.equal(login.session!.user.email, email);
    assert.equal(login.session!.user.role, 'CUSTOMER');

    const signOutRes = await nextAuthLogout(sessionJar);
    assert.ok(signOutRes.status === 200 || signOutRes.status === 302);
    assert.equal(await getSession(sessionJar), null);

    // ── Password reset ────────────────────────────────────────────────────
    // Forgot-password via the UI server action: existing and unknown addresses
    // get the same success response (no account enumeration).
    const forgotActionExisting = await callAction(
      ids,
      'forgotPassword',
      '/forgot-password',
      [email]
    );
    assert.deepEqual(forgotActionExisting, { success: true });

    const resetTokensAfterAction = await prisma.verificationToken.findMany({
      where: { identifier: email, token: { startsWith: 'reset-' } },
    });
    assert.equal(resetTokensAfterAction.length, 1);
    const firstResetToken = resetTokensAfterAction[0].token;
    assert.equal(
      resetTokensAfterAction[0].expires.getTime() > Date.now() + 59 * 60 * 1000,
      true
    );
    // The earlier email-verification tokens were not disturbed by reset tokens.
    const forgotUnknownEmail = nextEmail('unknown');
    const forgotActionUnknown = await callAction(
      ids,
      'forgotPassword',
      '/forgot-password',
      [forgotUnknownEmail]
    );
    assert.deepEqual(forgotActionUnknown, { success: true });
    assert.equal(
      await prisma.verificationToken.count({
        where: { identifier: forgotUnknownEmail },
      }),
      0
    );

    // HTTP API route: validation, non-enumerating responses, token rotation.
    const apiInvalid = await postJson('/api/auth/forgot-password', {
      email: 'not-an-email',
    });
    assert.equal(apiInvalid.status, 400);

    const apiUnknown = await postJson('/api/auth/forgot-password', {
      email: forgotUnknownEmail,
    });
    assert.equal(apiUnknown.status, 200);
    assert.deepEqual(apiUnknown.data, { success: true });

    const apiExisting = await postJson('/api/auth/forgot-password', { email });
    assert.equal(apiExisting.status, 200);
    assert.deepEqual(apiExisting.data, { success: true });

    const resetTokens = await prisma.verificationToken.findMany({
      where: { identifier: email, token: { startsWith: 'reset-' } },
    });
    assert.equal(resetTokens.length, 1);
    const resetToken = resetTokens[0].token;
    // Requesting a new reset link replaces the previous reset token.
    assert.notEqual(resetToken, firstResetToken);
    assert.equal(
      await prisma.verificationToken.count({
        where: { token: firstResetToken },
      }),
      0
    );

    // Purpose check: a verification token cannot reset a password.
    const wrongPurposeReset = await callAction(
      ids,
      'resetPassword',
      '/reset-password',
      [verifyToken, password2]
    );
    assert.equal(wrongPurposeReset.success, false);
    assert.equal(wrongPurposeReset.error, 'Invalid or expired token');

    const apiWrongPurpose = await postJson('/api/auth/reset-password', {
      token: verifyToken,
      password: password2,
      confirmPassword: password2,
    });
    assert.equal(apiWrongPurpose.status, 400);

    // Invalid reset token.
    const invalidReset = await callAction(
      ids,
      'resetPassword',
      '/reset-password',
      [`reset-${run}-unknown`, password2]
    );
    assert.equal(invalidReset.success, false);
    assert.equal(invalidReset.error, 'Invalid or expired token');

    // Expired reset token.
    const expiredResetToken = `reset-${run}-expired`;
    await prisma.verificationToken.create({
      data: {
        identifier: email,
        token: expiredResetToken,
        expires: new Date(Date.now() - 60_000),
      },
    });
    const expiredReset = await callAction(
      ids,
      'resetPassword',
      '/reset-password',
      [expiredResetToken, password2]
    );
    assert.equal(expiredReset.success, false);
    assert.equal(expiredReset.error, 'Invalid or expired token');
    assert.equal(
      await bcrypt.compare(
        password1,
        (await prisma.user.findUnique({ where: { email } }))!.password!
      ),
      true
    );

    // Weak password is rejected with a policy message.
    const weakReset = await callAction(
      ids,
      'resetPassword',
      '/reset-password',
      [resetToken, 'weak']
    );
    assert.equal(weakReset.success, false);

    // Valid reset token through the UI server action.
    const reset1 = await callAction(
      ids,
      'resetPassword',
      '/reset-password',
      [resetToken, password2]
    );
    assert.equal(reset1.success, true);

    const afterReset1 = await prisma.user.findUnique({ where: { email } });
    assert.ok(afterReset1!.passwordChangedAt);
    assert.equal(await bcrypt.compare(password2, afterReset1!.password!), true);
    assert.equal(await bcrypt.compare(password1, afterReset1!.password!), false);
    assert.equal(
      await prisma.verificationToken.count({
        where: { identifier: email, token: { startsWith: 'reset-' } },
      }),
      0
    );

    // Reused reset token is rejected by both the action and the API route.
    const reusedReset = await callAction(
      ids,
      'resetPassword',
      '/reset-password',
      [resetToken, password3]
    );
    assert.equal(reusedReset.success, false);
    assert.equal(reusedReset.error, 'Invalid or expired token');

    const apiReused = await postJson('/api/auth/reset-password', {
      token: resetToken,
      password: password3,
      confirmPassword: password3,
    });
    assert.equal(apiReused.status, 400);

    // Old password rejected, new password accepted over HTTP.
    const oldJar = new CookieJar();
    const oldLogin = await credentialsLogin(oldJar, email, password1);
    assert.equal(oldLogin.session, null);

    const newJar = new CookieJar();
    const newLogin = await credentialsLogin(newJar, email, password2);
    assert.ok(newLogin.session);
    assert.equal(newLogin.session!.user.email, email);

    // Let the password change land clearly after this JWT's `iat`.
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // Request another reset link and set password3 through the HTTP API route.
    const forgotAgain = await callAction(
      ids,
      'forgotPassword',
      '/forgot-password',
      [email]
    );
    assert.deepEqual(forgotAgain, { success: true });
    const tokenRecord = await prisma.verificationToken.findFirst({
      where: { identifier: email, token: { startsWith: 'reset-' } },
      orderBy: { expires: 'desc' },
    });
    assert.ok(tokenRecord);

    const apiMismatch = await postJson('/api/auth/reset-password', {
      token: tokenRecord!.token,
      password: password3,
      confirmPassword: `${password3}x`,
    });
    assert.equal(apiMismatch.status, 400);

    const apiReset = await postJson('/api/auth/reset-password', {
      token: tokenRecord!.token,
      password: password3,
      confirmPassword: password3,
    });
    assert.equal(apiReset.status, 200);
    assert.deepEqual(apiReset.data, { success: true });

    // The password reset revokes the session issued under password2.
    // NextAuth refreshes account state from the database at most once per
    // 60 seconds, so poll until the session becomes invalid.
    let revoked = false;
    const revokeDeadline = Date.now() + 75_000;
    while (Date.now() < revokeDeadline) {
      const session = await getSession(newJar);
      if (!session) {
        revoked = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    assert.equal(revoked, true, 'old session was not revoked after reset');

    const password2Jar = new CookieJar();
    const password2Login = await credentialsLogin(password2Jar, email, password2);
    assert.equal(password2Login.session, null);

    const password3Jar = new CookieJar();
    const password3Login = await credentialsLogin(password3Jar, email, password3);
    assert.ok(password3Login.session);
    assert.equal(password3Login.session!.user.email, email);
  } finally {
    stopServer(server);
    await cleanupTestRows(prisma);
    const after = await snapshot();
    await prisma.$disconnect();
    if (before) {
      assert.deepEqual(after, before, 'database state after cleanup');
    }
  }
});
