# Email Setup (Portfolio / Demo, No Custom Domain)

This project sends account verification, password reset, order, refund, and
contact-form emails through Resend. Email verification is mandatory for
credentials login in every environment. There is no auto-verification and no
token bypass.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `NEXT_PUBLIC_APP_URL` | Yes | Public app origin used in verification and reset links. Keep the existing Vercel URL in production (for example `https://zkr-ecommerce.vercel.app`). |
| `RESEND_API_KEY` | For real sends | Resend API key. Without it, production sends fail and the app reports that delivery is unavailable. |
| `EMAIL_FROM` | For real sends | Sender, for example `ZKR E-Commerce <noreply@your-verified-domain>`. Must use a domain verified in Resend. Placeholder domains (`yourdomain.com`, `example.com`, `example.invalid`, and similar) are rejected by the app before calling Resend. |
| `CONTACT_EMAIL_TO` | Optional | Inbox for contact-form messages. |
| `EMAIL_DEV_OUTBOX` | Local only | Set to `true` in local development to force the local outbox even when a Resend key exists. Ignored in production and on Vercel. |
| `EMAIL_DEV_OUTBOX_DIR` | Local only | Optional folder for local outbox JSON files. Default: `.dev-mail-outbox/` in the project root (gitignored). |

`NEXT_PUBLIC_APP_URL` is inlined into the build for `NEXT_PUBLIC_*` usage. If
you change it, redeploy.

## What works without a custom domain

- Registration, verification tokens, login checks, password reset tokens, rate
  limits, and admin permissions work normally.
- The verification page works for missing, invalid, expired, used, and valid
  tokens.
- When email delivery is unavailable, the UI says so. It never says an email
  was sent when Resend did not accept the message.
- Local development works without a custom domain and without sending real
  email. See "Test locally" below.
- Password reset always returns the same generic response, whether or not the
  address exists, so the form cannot be used to discover accounts. Delivery
  failures are logged on the server with sanitized details.

## What requires a verified sending domain

Production delivery to arbitrary recipients requires a domain verified in
Resend (DNS records such as SPF and DKIM added in the Resend dashboard) and an
`EMAIL_FROM` address on that domain. Without this, Resend rejects the message
with a validation error such as "the domain is not verified", and no email is
sent.

## Resend test sender limitations

Resend provides `onboarding@resend.dev` as a restricted test sender:

- It can only send to the email address that owns the Resend account.
- It cannot send to arbitrary recipients or other Gmail addresses.
- It is not a replacement for a verified domain.

The app accepts `onboarding@resend.dev` as a sender, but it will not deliver to
other recipients. Do not use it to claim general email delivery works.

## Test locally without sending real email

1. Keep `NEXT_PUBLIC_APP_URL=http://localhost:3000` in `.env.local`.
2. Leave `RESEND_API_KEY` empty, or set `EMAIL_DEV_OUTBOX=true`.
3. Run `npm run dev`.
4. Register an account. In development (`NODE_ENV=development`, not on Vercel),
   the app writes the email as a JSON file to `.dev-mail-outbox/` and shows a
   development-mode message. It does not claim the email was sent.
5. Open the JSON file, copy the `verify-email?token=...` or
   `reset-password?token=...` link, and open it in the browser.

Safety rules for the local outbox:

- It is never enabled when `NODE_ENV=production`, when `VERCEL=1`, or when
  `NODE_ENV` is unset.
- Files contain live local tokens. They are written with owner-only
  permissions and `.dev-mail-outbox/` is gitignored. Do not commit or share it.
- Tokens are never written to application logs.

## What remains unavailable in production without a verified sender

- Verification emails to new users (including the two personal accounts) are
  not delivered.
- Password reset emails are not delivered.
- Order, refund, and contact-form notifications are not delivered.
- The registration and resend UI reports that delivery is unavailable; the
  account stays unverified until a valid token link is opened.

## Server-side behavior on failures

- Missing API key: logged as `email.not_configured`, send fails.
- Missing `EMAIL_FROM`: logged as `email.missing_from_address`, send fails.
- Placeholder sender domain: logged as `email.placeholder_sender`, send fails
  before calling Resend.
- Resend rejects the message: logged as `email.send_failed` with the provider
  error text redacted (emails, API keys, and bearer tokens removed). Send fails
  with code `provider_rejected`.
- Provider throws: same redacted log, send fails with code `provider_error`.
- `emailSent` is true only when Resend accepts the message. A local dev outbox
  write sets `emailDevOutbox: true` and keeps `emailSent: false`.
