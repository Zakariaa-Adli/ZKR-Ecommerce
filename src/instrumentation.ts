/**
 * Runs once when a Next.js server instance starts.
 *
 * It reports configuration problems with exact variable names instead of
 * letting a missing value surface later as an opaque Prisma or auth error.
 */

export async function register() {
  const { validateEnv, formatEnvIssues } = await import('./lib/env');

  const issues = validateEnv(process.env, {
    production: process.env.NODE_ENV === 'production',
  });

  if (issues.length === 0) return;

  const report = formatEnvIssues(issues);

  if (process.env.NODE_ENV === 'production') {
    console.error(`Environment configuration problems:\n${report}`);
  } else {
    console.warn(`Environment configuration problems:\n${report}`);
  }
}
