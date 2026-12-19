#!/usr/bin/env node
/**
 * Safely assign the ADMIN role to existing user accounts.
 *
 * Safety rules:
 * - Never creates accounts and never sets or prints passwords.
 * - Never downgrades SUPER_ADMIN.
 * - Only updates accounts that already exist and are not deleted.
 * - Default mode is a read-only check. Pass --apply to write.
 * - Needs a Neon PostgreSQL connection string in DATABASE_URL or DIRECT_URL
 *   (from the environment or .env.local). Uses the Neon HTTP SQL endpoint, so
 *   it does not need a local native Prisma engine.
 *
 * Usage:
 *   node scripts/set-admin-role.mjs --email a@example.com --email b@example.com
 *   node scripts/set-admin-role.mjs --email a@example.com --email b@example.com --apply
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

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
      'This script uses the Neon HTTP SQL endpoint and needs a Neon database host. ' +
        'For other PostgreSQL hosts, run the equivalent parameterized UPDATE with a reviewed PostgreSQL client.'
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
  const emails = [];
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') apply = true;
    else if (arg === '--email') {
      const value = argv[i + 1];
      if (!value) throw new Error('--email needs a value.');
      emails.push(value.trim().toLowerCase());
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const unique = Array.from(new Set(emails.filter(Boolean)));
  if (unique.length === 0) throw new Error('Pass at least one --email.');
  for (const email of unique) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error(`Refusing invalid email: ${email}`);
    }
  }
  return { emails: unique, apply };
}

async function main() {
  const { emails, apply } = parseArgs(process.argv.slice(2));
  const direct = process.env.DIRECT_URL || loadEnvFile(resolve(process.cwd(), '.env.local')).DIRECT_URL;
  const connection = direct || connectionString();
  if (!connection) {
    throw new Error('DATABASE_URL or DIRECT_URL is required.');
  }

  const placeholders = emails.map((_, index) => `$${index + 1}`).join(', ');
  const rows = await neonQuery(
    connection,
    `select email, role::text as role, status, "deletedAt" is not null as deleted
       from users
      where lower(email) in (${placeholders})
      order by email`,
    emails
  );

  const found = new Map(rows.map((row) => [row.email.toLowerCase(), row]));
  const missing = emails.filter((email) => !found.has(email));

  console.log('Requested accounts:');
  for (const email of emails) {
    const row = found.get(email);
    if (!row) {
      console.log(`- ${email}: NOT FOUND (no account created)`);
    } else {
      console.log(
        `- ${email}: role=${row.role} status=${row.status} deleted=${row.deleted ? 'yes' : 'no'}`
      );
    }
  }

  if (!apply) {
    console.log('Dry run only. No rows changed. Re-run with --apply to assign ADMIN to existing accounts.');
    return;
  }

  if (missing.length > 0) {
    throw new Error(
      'Refusing to write because one or more accounts do not exist. Create them through the normal secure registration and verification flow first.'
    );
  }

  const ineligible = rows.filter((row) => row.deleted || row.status !== 'active');
  if (ineligible.length > 0) {
    throw new Error(
      'Refusing to write because one or more accounts are deleted or not active.'
    );
  }

  const targets = rows.filter(
    (row) => row.role === 'CUSTOMER' || row.role === 'EMPLOYEE' || row.role === 'MANAGER'
  );
  if (targets.length === 0) {
    console.log('No changes needed: all requested accounts already have ADMIN or SUPER_ADMIN.');
    return;
  }

  for (const row of targets) {
    const updated = await neonQuery(
      connection,
      `update users
          set role = 'ADMIN'::"UserRole", "updatedAt" = now()
        where lower(email) = $1
          and "deletedAt" is null
          and status = 'active'
          and role in ('CUSTOMER'::"UserRole", 'EMPLOYEE'::"UserRole", 'MANAGER'::"UserRole")
        returning email, role::text as role`,
      [row.email.toLowerCase()]
    );
    if (updated.length !== 1) {
      throw new Error(`Expected exactly one row update for ${row.email}.`);
    }
    console.log(`- ${row.email}: role=${row.role} -> ${updated[0].role}`);
  }

  const after = await neonQuery(
    connection,
    `select email, role::text as role from users where lower(email) in (${placeholders}) order by email`,
    emails
  );
  console.log('Final roles:');
  for (const row of after) console.log(`- ${row.email}: ${row.role}`);
  console.log('Done. No passwords or secrets were read, written or printed.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
