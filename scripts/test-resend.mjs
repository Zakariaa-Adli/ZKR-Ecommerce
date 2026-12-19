#!/usr/bin/env node
/**
 * Guarded Resend test delivery check.
 *
 * Safety rules:
 * - Does nothing unless env variables are set explicitly in the shell.
 * - Never reads .env.local, never prints API keys or tokens.
 * - Only accepts Resend's reserved test recipients (@resend.dev, such as
 *   delivered@resend.dev) so no real customer or personal inbox is used.
 * - Dry-run by default. Pass --send to make one real Resend API call.
 *
 * Usage:
 *   RESEND_API_KEY=... EMAIL_FROM='ZKR <mail@your-verified-domain>' \
 *     RESEND_TEST_TO=delivered@resend.dev node scripts/test-resend.mjs
 *   # Add --send to actually send.
 *
 * Notes:
 * - Resend test addresses simulate delivery/bounce/complaint/suppression and
 *   do not reach a real inbox. They still count against the account quota.
 * - If EMAIL_FROM uses onboarding@resend.dev, Resend only allows sending to
 *   the email address on the Resend account. Verify your own domain first.
 */

const TEST_ADDRESS =
  /^(delivered|bounced|complained|suppressed)(\+[a-z0-9._-]+)?@resend\.dev$/i;

function mask(value) {
  const at = value.indexOf('@');
  if (at <= 1) return '***';
  return `${value[0]}***${value.slice(at)}`;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log(
      'Usage: RESEND_API_KEY=... EMAIL_FROM=... RESEND_TEST_TO=delivered@resend.dev node scripts/test-resend.mjs [--send]'
    );
    return;
  }

  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM?.trim();
  const to = process.env.RESEND_TEST_TO?.trim().toLowerCase();

  if (!apiKey) throw new Error('RESEND_API_KEY is not set.');
  if (!from) throw new Error('EMAIL_FROM is not set (use a verified sender).');
  if (!to || !TEST_ADDRESS.test(to)) {
    throw new Error(
      'RESEND_TEST_TO must be a Resend test address such as delivered@resend.dev (or delivered+label@resend.dev).'
    );
  }

  console.log(`From: ${from}`);
  console.log(`Test recipient: ${mask(to)}`);

  if (!args.has('--send')) {
    console.log('Dry run only. No request was sent. Re-run with --send to send one test email.');
    return;
  }

  const { Resend } = await import('resend');
  const resend = new Resend(apiKey);
  const { data, error } = await resend.emails.send({
    from,
    to: [to],
    subject: 'ZKR E-Commerce Resend test',
    html: '<p>This is a safe Resend test message sent only to a Resend test address.</p>',
    text: 'This is a safe Resend test message sent only to a Resend test address.',
  });

  if (error) {
    const code =
      typeof error === 'object' && error && 'name' in error
        ? String(error.name)
        : 'send_failed';
    console.error(`Resend returned an error (${code}). No delivery is confirmed.`);
    process.exitCode = 1;
    return;
  }

  console.log(`Resend accepted the test email (id: ${data?.id ?? 'unknown'}).`);
  console.log('Check the Resend dashboard for the final delivery event before claiming delivery.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Resend test failed.');
  process.exit(1);
});
