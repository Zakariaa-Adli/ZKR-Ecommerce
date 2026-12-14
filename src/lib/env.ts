/**
 * Environment validation.
 *
 * Pure and side-effect free so it can be unit tested and reused by startup
 * code. Errors are configuration that cannot work; warnings are optional
 * integrations that will silently do nothing when missing.
 */

export type EnvSeverity = 'error' | 'warning';

export type EnvIssue = {
  key: string;
  severity: EnvSeverity;
  message: string;
};

export type EnvOptions = {
  production?: boolean;
};

type Env = Record<string, string | undefined>;

function value(env: Env, key: string): string {
  return (env[key] || '').trim();
}

export function validateEnv(env: Env, options: EnvOptions = {}): EnvIssue[] {
  const issues: EnvIssue[] = [];
  const production = Boolean(options.production);

  const databaseUrl = value(env, 'DATABASE_URL');
  if (!databaseUrl) {
    issues.push({
      key: 'DATABASE_URL',
      severity: 'error',
      message: 'DATABASE_URL is required. Use the pooled Neon connection string.',
    });
  } else if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
    issues.push({
      key: 'DATABASE_URL',
      severity: 'error',
      message: 'DATABASE_URL must be a PostgreSQL connection string.',
    });
  }

  const secret = value(env, 'AUTH_SECRET') || value(env, 'NEXTAUTH_SECRET');
  if (!secret) {
    issues.push({
      key: 'AUTH_SECRET',
      severity: 'error',
      message: 'AUTH_SECRET (or NEXTAUTH_SECRET) is required to sign sessions.',
    });
  } else if (production && secret.length < 32) {
    issues.push({
      key: 'AUTH_SECRET',
      severity: 'error',
      message: 'AUTH_SECRET must be at least 32 characters in production.',
    });
  }

  if (production && !value(env, 'NEXTAUTH_URL')) {
    issues.push({
      key: 'NEXTAUTH_URL',
      severity: 'error',
      message: 'NEXTAUTH_URL is required in production.',
    });
  }

  // Neon pooled connections cannot run migrations. The direct URL is optional
  // for runtime, but migrations need it.
  if (databaseUrl && databaseUrl.includes('-pooler.') && !value(env, 'DIRECT_URL')) {
    issues.push({
      key: 'DIRECT_URL',
      severity: 'warning',
      message:
        'DATABASE_URL looks pooled. Set DIRECT_URL to the unpooled Neon URL for migrations.',
    });
  }

  const integrationPairs: Array<[string, string, string]> = [
    ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'Stripe checkout and webhooks'],
    ['RESEND_API_KEY', 'EMAIL_FROM', 'verification and reset emails'],
    ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'Google sign-in'],
    ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GitHub sign-in'],
  ];

  for (const [first, second, feature] of integrationPairs) {
    const hasFirst = Boolean(value(env, first));
    const hasSecond = Boolean(value(env, second));

    if (hasFirst !== hasSecond) {
      issues.push({
        key: hasFirst ? second : first,
        severity: 'warning',
        message: `Only one half of the ${feature} configuration is set. The feature stays disabled.`,
      });
    }
  }

  return issues;
}

export function formatEnvIssues(issues: EnvIssue[]): string {
  return issues
    .map((issue) => `[${issue.severity.toUpperCase()}] ${issue.key}: ${issue.message}`)
    .join('\n');
}
