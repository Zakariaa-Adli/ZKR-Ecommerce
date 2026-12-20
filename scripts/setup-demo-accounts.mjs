#!/usr/bin/env node
/**
 * Provision demo accounts for the portfolio deployment.
 *
 * Safety rules:
 * - Touch only the three exact @zkrstore.com demo addresses below.
 * - Never touch personal accounts, roles, or verification status of other users.
 * - Never print or store passwords in source or commits. Passwords come from
 *   environment variables or the gitignored .env.demo.local file.
 * - Dedicated demo admin is created with role ADMIN (not SUPER_ADMIN).
 * - Existing demo accounts keep their current role and verification status;
 *   only their password hash is rotated.
 * - Default mode is read-only. Pass --apply to write.
 * - Uses the Neon HTTP SQL endpoint (no native Prisma engine needed).
 *
 * Usage:
 *   node scripts/setup-demo-accounts.mjs
 *   node scripts/setup-demo-accounts.mjs --apply
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import bcrypt from 'bcryptjs';

const DEMO_ACCOUNTS = [
  {
    email: 'demo-admin@zkrstore.com',
    name: 'Demo Admin',
    firstName: 'Demo',
    lastName: 'Admin',
    role: 'ADMIN',
    passwordEnv: 'DEMO_ADMIN_PASSWORD',
  },
  {
    email: 'customer@zkrstore.com',
    name: 'Demo Customer',
    firstName: 'Demo',
    lastName: 'Customer',
    role: 'CUSTOMER',
    passwordEnv: 'DEMO_CUSTOMER_PASSWORD',
  },
  {
    email: 'viewer@zkrstore.com',
    name: 'Demo Viewer',
    firstName: 'Demo',
    lastName: 'Viewer',
    role: 'EMPLOYEE',
    passwordEnv: 'DEMO_VIEWER_PASSWORD',
  },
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
  const local = loadEnvFile(resolve(process.cwd(), '.env.local'));
  return (
    process.env.DIRECT_URL ||
    process.env.DATABASE_URL ||
    local.DIRECT_URL ||
    local.DATABASE_URL ||
    ''
  );
}

function demoPassword(envName) {
  const demo = loadEnvFile(resolve(process.cwd(), '.env.demo.local'));
  return (process.env[envName] || demo[envName] || '').trim();
}

async function neonQuery(connectionStringValue, query, params = []) {
  const url = new URL(connectionStringValue);
  if (!url.hostname.endsWith('.neon.tech')) {
    throw new Error(
      'This script uses the Neon HTTP SQL endpoint and needs a Neon database host.'
    );
  }
  const endpoint = `https://${url.hostname.replace(/-pooler\./, '.')}/sql`;
  let response;
  let body;
  // Neon's HTTP endpoint can intermittently reset a connection; retry only
  // transport failures a few times. Query errors still fail immediately.
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Neon-Connection-String': connectionStringValue,
          'Neon-Array-Mode': 'true',
        },
        body: JSON.stringify({ query, params }),
      });
      body = await response.json().catch(() => ({}));
      break;
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, attempt * 1500));
    }
  }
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

  const emails = DEMO_ACCOUNTS.map((account) => account.email);
  const placeholders = emails.map((_, index) => `$${index + 1}`).join(', ');
  const rows = await neonQuery(
    connection,
    `select email, role::text as role, status, "deletedAt" is not null as deleted,
            "emailVerified" is not null as verified
       from users
      where lower(email) in (${placeholders})
      order by email`,
    emails
  );
  const found = new Map(rows.map((row) => [row.email.toLowerCase(), row]));

  console.log('=== Demo accounts (current state) ===');
  for (const account of DEMO_ACCOUNTS) {
    const row = found.get(account.email);
    console.log(
      row
        ? `- ${account.email}: role=${row.role} status=${row.status} verified=${row.verified ? 'yes' : 'no'}`
        : `- ${account.email}: NOT FOUND (would be created as ${account.role})`
    );
  }

  if (!apply) {
    console.log('\nDry run only. No rows changed. Re-run with --apply to execute.');
    return;
  }

  console.log('\n=== Applying demo account setup ===');
  for (const account of DEMO_ACCOUNTS) {
    const password = demoPassword(account.passwordEnv);
    if (!password) {
      console.log(`- ${account.email}: SKIPPED (${account.passwordEnv} is not set)`);
      continue;
    }
    if (password.length < 12) {
      throw new Error(`${account.passwordEnv} must be at least 12 characters.`);
    }

    const hash = await bcrypt.hash(password, 12);
    const existing = found.get(account.email);

    if (existing) {
      if (existing.deleted) {
        console.log(`- ${account.email}: SKIPPED (account is deleted)`);
        continue;
      }
      const updated = await neonQuery(
        connection,
        `update users
            set password = $2, "updatedAt" = now()
          where lower(email) = $1
            and "deletedAt" is null
          returning email`,
        [account.email, hash]
      );
      if (updated.length !== 1) {
        throw new Error(`Expected one updated row for ${account.email}.`);
      }
      console.log(
        `- ${account.email}: password rotated (role=${existing.role}, verified=${existing.verified ? 'yes' : 'no'} unchanged)`
      );
    } else {
      const created = await neonQuery(
        connection,
        `insert into users
           (id, email, name, "firstName", "lastName", password, role, status, "emailVerified", "updatedAt")
         values
           ('demo-' || substr(md5(random()::text || clock_timestamp()::text), 1, 20), $1, $2, $3, $4, $5, $6::"UserRole", 'active', now(), now())
         on conflict (email) do nothing
         returning email, role::text as role`,
        [
          account.email,
          account.name,
          account.firstName,
          account.lastName,
          hash,
          account.role,
        ]
      );
      if (created.length === 1) {
        console.log(`- ${account.email}: created (role=${account.role}, verified=yes)`);
      } else {
        console.log(`- ${account.email}: already created by another request`);
      }
    }
  }

  console.log('\nDone. No passwords were printed. Demo credentials stay in .env.demo.local / environment variables.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
