#!/usr/bin/env node
/**
 * Set up personal admin accounts and demote demo accounts.
 *
 * Safety rules:
 * - Never creates accounts and never sets or prints passwords.
 * - Only promotes accounts that already exist, are active, not deleted, and
 *   have a verified email.
 * - Promotes only the two exact allowlisted personal emails to SUPER_ADMIN.
 * - Demotes @zkrstore.com demo accounts (admin@, viewer@) from elevated
 *   roles to CUSTOMER.
 * - Never deletes any user records or data.
 * - Default mode is a read-only check. Pass --apply to write.
 * - Needs a Neon PostgreSQL connection string in DATABASE_URL or DIRECT_URL.
 *   Uses the Neon HTTP SQL endpoint, so it does not need a local native
 *   Prisma engine.
 *
 * Usage:
 *   node scripts/setup-personal-admins.mjs
 *   node scripts/setup-personal-admins.mjs --apply
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

// The two exact personal admin emails (must match src/lib/admin-allowlist.ts).
const PERSONAL_ADMIN_EMAILS = [
  'zr7791474@gmail.com',
  'zakariaaadlii@gmail.com',
];

// Demo accounts that should be demoted from elevated roles.
const DEMO_ADMIN_EMAILS = [
  'admin@zkrstore.com',
  'viewer@zkrstore.com',
];

function loadEnvFile(path) {
  if (!existsSync(path)) return {};
  const env = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[match[1]] = value;
  }
  return env;
}

function connectionString() {
  const fileEnv = loadEnvFile(resolve(process.cwd(), '.env.local'));
  return (
    process.env.DIRECT_URL ||
    process.env.DATABASE_URL ||
    fileEnv.DIRECT_URL ||
    fileEnv.DATABASE_URL ||
    ''
  );
}

async function neonQuery(connectionStringValue, query, params = []) {
  const url = new URL(connectionStringValue);
  if (!url.hostname.endsWith('.neon.tech')) {
    throw new Error(
      'This script uses the Neon HTTP SQL endpoint and needs a Neon database host.'
    );
  }
  const endpoint = `https://${url.hostname.replace(/-pooler\./, '.')}/sql`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Neon-Connection-String': connectionStringValue,
      'Neon-Array-Mode': 'true',
    },
    body: JSON.stringify({ query, params }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = body?.code || body?.message || response.status;
    throw new Error(`Neon query failed (${code})`);
  }
  const names = (body.fields || []).map((field) => field.name);
  return (body.rows || []).map((row) =>
    Object.fromEntries(names.map((name, index) => [name, row[index]]))
  );
}

function parseArgs(argv) {
  let apply = false;
  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { apply };
}

async function main() {
  const { apply } = parseArgs(process.argv.slice(2));
  const connection = connectionString();
  if (!connection) {
    throw new Error('DATABASE_URL or DIRECT_URL is required.');
  }

  const allEmails = [...PERSONAL_ADMIN_EMAILS, ...DEMO_ADMIN_EMAILS];
  const placeholders = allEmails.map((_, i) => `$${i + 1}`).join(', ');
  const rows = await neonQuery(
    connection,
    `select email, role::text as role, status, "deletedAt" is not null as deleted,
            "emailVerified" is not null as verified
       from users
      where lower(email) in (${placeholders})
      order by email`,
    allEmails
  );

  const found = new Map(rows.map((row) => [row.email.toLowerCase(), row]));
  const missing = PERSONAL_ADMIN_EMAILS.filter((e) => !found.has(e));

  console.log('=== Personal Admin Accounts ===');
  for (const email of PERSONAL_ADMIN_EMAILS) {
    const row = found.get(email);
    if (!row) {
      console.log(`- ${email}: NOT FOUND (registration + email verification required)`);
    } else {
      console.log(
        `- ${email}: role=${row.role} status=${row.status} deleted=${row.deleted ? 'yes' : 'no'} verified=${row.verified ? 'yes' : 'no'}`
      );
    }
  }

  console.log('\n=== Demo Accounts ===');
  for (const email of DEMO_ADMIN_EMAILS) {
    const row = found.get(email);
    if (!row) {
      console.log(`- ${email}: NOT FOUND (no action needed)`);
    } else {
      console.log(
        `- ${email}: role=${row.role} status=${row.status} deleted=${row.deleted ? 'yes' : 'no'} verified=${row.verified ? 'yes' : 'no'}`
      );
    }
  }

  if (!apply) {
    console.log('\nDry run only. No rows changed. Re-run with --apply to execute.');
    return;
  }

  // Promote personal admins to SUPER_ADMIN (only if verified, active, not deleted)
  console.log('\n=== Promoting Personal Admins ===');
  for (const email of PERSONAL_ADMIN_EMAILS) {
    const row = found.get(email);
    if (!row) {
      console.log(`- ${email}: SKIPPED (account does not exist)`);
      continue;
    }
    if (row.deleted) {
      console.log(`- ${email}: SKIPPED (account is deleted)`);
      continue;
    }
    if (row.status !== 'active') {
      console.log(`- ${email}: SKIPPED (account is not active)`);
      continue;
    }
    if (!row.verified) {
      console.log(`- ${email}: SKIPPED (email not verified)`);
      continue;
    }
    if (row.role === 'SUPER_ADMIN') {
      console.log(`- ${email}: ALREADY SUPER_ADMIN (no change)`);
      continue;
    }

    const updated = await neonQuery(
      connection,
      `update users
          set role = 'SUPER_ADMIN'::"UserRole", "updatedAt" = now()
        where lower(email) = $1
          and "deletedAt" is null
          and status = 'active'
          and "emailVerified" is not null
        returning email, role::text as role`,
      [email]
    );
    if (updated.length !== 1) {
      throw new Error(`Expected exactly one row update for ${email}.`);
    }
    console.log(`- ${email}: ${row.role} -> ${updated[0].role}`);
  }

  // Demote demo accounts from elevated roles to CUSTOMER
  console.log('\n=== Demoting Demo Accounts ===');
  for (const email of DEMO_ADMIN_EMAILS) {
    const row = found.get(email);
    if (!row) {
      console.log(`- ${email}: SKIPPED (account does not exist)`);
      continue;
    }
    if (row.deleted) {
      console.log(`- ${email}: SKIPPED (account is deleted)`);
      continue;
    }
    if (row.status !== 'active') {
      console.log(`- ${email}: SKIPPED (account is not active)`);
      continue;
    }
    if (row.role === 'CUSTOMER') {
      console.log(`- ${email}: ALREADY CUSTOMER (no change)`);
      continue;
    }

    const updated = await neonQuery(
      connection,
      `update users
          set role = 'CUSTOMER'::"UserRole", "updatedAt" = now()
        where lower(email) = $1
          and "deletedAt" is null
          and status = 'active'
        returning email, role::text as role`,
      [email]
    );
    if (updated.length !== 1) {
      throw new Error(`Expected exactly one row update for ${email}.`);
    }
    console.log(`- ${email}: ${row.role} -> ${updated[0].role}`);
  }

  // Final verification
  console.log('\n=== Final Roles ===');
  const after = await neonQuery(
    connection,
    `select email, role::text as role, "emailVerified" is not null as verified
       from users
      where lower(email) in (${placeholders})
      order by email`,
    allEmails
  );
  for (const row of after) {
    console.log(`- ${row.email}: ${row.role} (verified=${row.verified ? 'yes' : 'no'})`);
  }

  console.log('\nDone. No passwords or secrets were read, written or printed.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
EOF
echo "Created setup-personal-admins.mjs"