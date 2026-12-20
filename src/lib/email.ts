import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Resend } from 'resend';
import { createStructuredLogger } from './structured-logger';

type EmailEnv = Record<string, string | undefined>;

export type EmailOptions = {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
};

export type EmailFailureCode =
  | 'not_configured'
  | 'missing_from'
  | 'placeholder_sender'
  | 'provider_rejected'
  | 'provider_error'
  | 'dev_outbox_failed'
  | 'missing_app_url';

export type EmailDeliveryResult =
  | { success: true; data?: unknown; devOutbox?: false }
  | { success: true; devOutbox: true; outboxFile: string }
  | { success: false; error: unknown; code: EmailFailureCode };

export type EmailConfig = {
  apiKey: string | null;
  from: string | null;
  appUrl: string | null;
  devOutbox: boolean;
  devOutboxDir: string;
  isProduction: boolean;
};

export type EmailProvider = {
  send: (payload: {
    from: string;
    to: string[];
    subject: string;
    html: string;
    text?: string;
    replyTo?: string;
  }) => Promise<{ data?: unknown; error?: unknown }>;
};

type EmailLogger = {
  info: (event: string, fields?: Record<string, unknown>) => void;
  warn: (event: string, fields?: Record<string, unknown>) => void;
  error: (event: string, fields?: Record<string, unknown>) => void;
};

type DevOutboxPayload = {
  to: string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
};

type EmailDeliveryDeps = {
  env?: EmailEnv;
  provider?: EmailProvider | null;
  logger?: EmailLogger;
  writeOutbox?: (dir: string, payload: DevOutboxPayload) => Promise<string>;
};

const emailLogger = createStructuredLogger({});

export function normalizeAppBaseUrl(raw: string | undefined): string | null {
  const value = (raw || '').trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!url.hostname) return null;
    return value.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

const PLACEHOLDER_DOMAINS = new Set([
  'yourdomain.com',
  'your-verified-domain.com',
  'example.com',
  'example.org',
  'example.net',
  'example.invalid',
  'example.test',
  'localhost',
]);

function senderDomain(from: string): string | null {
  const trimmed = from.trim();
  const bracketed = /<([^<>]+)>\s*$/.exec(trimmed);
  const address = (bracketed ? bracketed[1] : trimmed).trim();
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return null;
  return address.slice(at + 1).toLowerCase();
}

/**
 * True when EMAIL_FROM uses a documentation/placeholder domain or is not a
 * valid address. Resend rejects such senders, so the app reports a
 * configuration failure instead of pretending the message was sent.
 */
export function isPlaceholderSender(from: string): boolean {
  const domain = senderDomain(from);
  if (!domain) return true;
  if (PLACEHOLDER_DOMAINS.has(domain)) return true;
  return /\.(example|invalid|test|localhost)$/.test(domain);
}

export function resolveEmailConfig(env: EmailEnv = process.env): EmailConfig {
  const apiKey = (env.RESEND_API_KEY || '').trim() || null;
  const from = (env.EMAIL_FROM || '').trim() || null;
  const appUrl = normalizeAppBaseUrl(env.NEXT_PUBLIC_APP_URL);
  const nodeEnv = (env.NODE_ENV || '').trim();
  const isProduction = nodeEnv === 'production';

  // The local outbox is only for development/test runs on a developer
  // machine. It is never enabled in production, on Vercel, or when the
  // environment is unknown.
  const localRuntime =
    (nodeEnv === 'development' || nodeEnv === 'test') && env.VERCEL !== '1';
  const outboxFlag =
    (env.EMAIL_DEV_OUTBOX || '').trim().toLowerCase() === 'true';
  const devOutbox = localRuntime && (outboxFlag || !apiKey);
  const devOutboxDir =
    (env.EMAIL_DEV_OUTBOX_DIR || '').trim() ||
    path.join(process.cwd(), '.dev-mail-outbox');

  return { apiKey, from, appUrl, devOutbox, devOutboxDir, isProduction };
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

export function sanitizeFailureText(value: string): string {
  return value
    .replace(/\b(?:re|sk|rk|pk)_[A-Za-z0-9_-]+/g, '[redacted-key]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .slice(0, 300);
}

export function describeEmailFailure(error: unknown): string {
  // Provider error messages can contain recipient addresses, API keys or
  // raw response bodies. Logs only ever get a short, allowlisted code/name.
  if (!error || typeof error !== 'object') {
    return 'UnknownError';
  }
  const record = error as {
    name?: unknown;
    code?: unknown;
    safeDescription?: unknown;
  };
  // deliverEmail wraps provider failures in a sanitized description so logs
  // keep the useful reason (for example an unverified sender domain) without
  // exposing raw provider payloads.
  if (typeof record.safeDescription === 'string' && record.safeDescription.trim()) {
    return sanitizeFailureText(record.safeDescription.trim());
  }
  const safeToken = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || !/^[A-Za-z0-9_.-]{1,80}$/.test(trimmed)) return null;
    return trimmed;
  };
  return safeToken(record.code) ?? safeToken(record.name) ?? 'UnknownError';
}

function wrapProviderFailure(error: unknown): {
  name: string;
  safeDescription: string;
} {
  const record =
    error && typeof error === 'object'
      ? (error as { message?: unknown; code?: unknown; name?: unknown })
      : null;
  const raw =
    typeof error === 'string'
      ? error
      : record && typeof record.message === 'string' && record.message.trim()
        ? record.message
        : record && typeof record.code === 'string'
          ? record.code
          : record && typeof record.name === 'string'
            ? record.name
            : 'Provider error';
  return {
    name: 'EmailProviderError',
    safeDescription: sanitizeFailureText(raw),
  };
}

export async function writeDevOutboxFile(
  dir: string,
  payload: DevOutboxPayload
): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = `${Date.now()}-${randomBytes(6).toString('hex')}.json`;
  const file = path.join(dir, name);
  await writeFile(
    file,
    JSON.stringify(
      { ...payload, createdAt: new Date().toISOString() },
      null,
      2
    ),
    { encoding: 'utf8', mode: 0o600 }
  );
  return file;
}

export async function deliverEmail(
  options: EmailOptions,
  deps: EmailDeliveryDeps = {}
): Promise<EmailDeliveryResult> {
  const env = deps.env ?? process.env;
  const config = resolveEmailConfig(env);
  const logger = deps.logger ?? emailLogger;
  const safeSubject = options.subject.replace(/[\r\n]+/g, ' ').trim();
  const recipients = Array.isArray(options.to) ? options.to : [options.to];

  if (config.devOutbox) {
    const writer = deps.writeOutbox ?? writeDevOutboxFile;
    try {
      const outboxFile = await writer(config.devOutboxDir, {
        to: recipients,
        subject: safeSubject,
        html: options.html,
        text: options.text,
        replyTo: options.replyTo,
      });
      logger.info('email.dev_outbox_written', { provider: 'dev-outbox' });
      return { success: true, devOutbox: true, outboxFile };
    } catch {
      logger.error('email.dev_outbox_failed', { provider: 'dev-outbox' });
      return {
        success: false,
        error: 'Could not write development email outbox',
        code: 'dev_outbox_failed',
      };
    }
  }

  if (!config.apiKey) {
    logger.warn('email.not_configured', { provider: 'resend' });
    return {
      success: false,
      error: 'Email service not configured',
      code: 'not_configured',
    };
  }

  if (!config.from) {
    logger.error('email.missing_from_address', { provider: 'resend' });
    return {
      success: false,
      error: 'EMAIL_FROM is not configured',
      code: 'missing_from',
    };
  }

  if (isPlaceholderSender(config.from)) {
    logger.error('email.placeholder_sender', { provider: 'resend' });
    return {
      success: false,
      error: 'EMAIL_FROM uses an unverified placeholder domain',
      code: 'placeholder_sender',
    };
  }

  const provider: EmailProvider | null =
    deps.provider !== undefined
      ? deps.provider
      : {
          send: async (payload) => {
            const client = new Resend(config.apiKey as string);
            return client.emails.send(payload);
          },
        };

  if (!provider) {
    logger.warn('email.not_configured', { provider: 'resend' });
    return {
      success: false,
      error: 'Email service not configured',
      code: 'not_configured',
    };
  }

  try {
    const { data, error } = await provider.send({
      from: config.from,
      to: recipients,
      subject: safeSubject,
      html: options.html,
      text: options.text,
      ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    });

    if (error) {
      logger.error('email.send_failed', {
        provider: 'resend',
        errorCode: describeEmailFailure(error),
      });
      return {
        success: false,
        error: wrapProviderFailure(error),
        code: 'provider_rejected',
      };
    }

    return { success: true, data };
  } catch (error) {
    logger.error('email.send_failed', {
      provider: 'resend',
      errorCode: describeEmailFailure(error),
    });
    return {
      success: false,
      error: wrapProviderFailure(error),
      code: 'provider_error',
    };
  }
}

export async function sendEmail(options: EmailOptions) {
  return deliverEmail(options);
}

/**
 * True only when the email provider accepted the message. Development outbox
 * files are never counted as sent email.
 */
export function isEmailAccepted(result: EmailDeliveryResult): boolean {
  return result.success === true && result.devOutbox !== true;
}

export async function sendVerificationEmail(email: string, token: string) {
  const appUrl = normalizeAppBaseUrl(process.env.NEXT_PUBLIC_APP_URL);
  if (!appUrl) {
    emailLogger.error('email.missing_app_url', { provider: 'resend' });
    return {
      success: false,
      error: 'NEXT_PUBLIC_APP_URL is not configured',
      code: 'missing_app_url',
    } as EmailDeliveryResult;
  }
  const url = `${appUrl}/verify-email?token=${encodeURIComponent(token)}`;

  return sendEmail({
    to: email,
    subject: 'Verify your ZKR E-Commerce account',
    html: `
      <div style="font-family: system-ui, sans-serif; max-width: 600px; margin: 0 auto;">
        <h1 style="color: #0f172a;">Welcome to ZKR E-Commerce!</h1>
        <p>Click the button below to verify your email address:</p>
        <a href="${escapeHtml(url)}" style="display: inline-block; padding: 12px 24px; background: #1F6590; color: white; text-decoration: none; border-radius: 8px; margin: 16px 0;">
          Verify Email
        </a>
        <p style="color: #64748b; font-size: 14px;">This link expires in 24 hours.</p>
        <p style="color: #94a3b8; font-size: 12px;">If you didn't create an account, ignore this email.</p>
      </div>
    `,
    text: `Verify your ZKR E-Commerce account: ${url}`,
  });
}

export async function sendPasswordResetEmail(email: string, token: string) {
  const appUrl = normalizeAppBaseUrl(process.env.NEXT_PUBLIC_APP_URL);
  if (!appUrl) {
    emailLogger.error('email.missing_app_url', { provider: 'resend' });
    return {
      success: false,
      error: 'NEXT_PUBLIC_APP_URL is not configured',
      code: 'missing_app_url',
    } as EmailDeliveryResult;
  }
  const url = `${appUrl}/reset-password?token=${encodeURIComponent(token)}`;

  return sendEmail({
    to: email,
    subject: 'Reset your ZKR E-Commerce password',
    html: `
      <div style="font-family: system-ui, sans-serif; max-width: 600px; margin: 0 auto;">
        <h1 style="color: #0f172a;">Password Reset Request</h1>
        <p>Click the button below to reset your password:</p>
        <a href="${escapeHtml(url)}" style="display: inline-block; padding: 12px 24px; background: #1F6590; color: white; text-decoration: none; border-radius: 8px; margin: 16px 0;">
          Reset Password
        </a>
        <p style="color: #64748b; font-size: 14px;">This link expires in 1 hour.</p>
      </div>
    `,
    text: `Reset your ZKR E-Commerce password: ${url}`,
  });
}

export async function sendOrderConfirmationEmail(email: string, orderNumber: string, total: number) {
  const safeOrderNumber = escapeHtml(orderNumber);

  return sendEmail({
    to: email,
    subject: `Order ${orderNumber} confirmed`,
    html: `
      <div style="font-family: system-ui, sans-serif; max-width: 600px; margin: 0 auto;">
        <h1 style="color: #0f172a;">Order Confirmed! 🎉</h1>
        <p>Thank you for your order. Your order number is <strong>${safeOrderNumber}</strong>.</p>
        <p>Total: <strong>$${total.toFixed(2)}</strong></p>
        <p>We'll send you tracking information once your order ships.</p>
      </div>
    `,
    text: `Thank you for your order. Your order number is ${orderNumber}. Total: $${total.toFixed(2)}.`,
  });
}

export async function sendRefundNotificationEmail(
  email: string,
  orderNumber: string,
  fullRefund: boolean
) {
  const safeOrderNumber = escapeHtml(orderNumber);
  const label = fullRefund ? 'full' : 'partial';

  return sendEmail({
    to: email,
    subject: fullRefund
      ? `Refund completed for order ${orderNumber}`
      : `Partial refund processed for order ${orderNumber}`,
    html: `
      <div style="font-family: system-ui, sans-serif; max-width: 600px; margin: 0 auto;">
        <h1 style="color: #0f172a;">Refund processed</h1>
        <p>We processed a ${label} refund for order <strong>${safeOrderNumber}</strong>.</p>
        <p>Please check your account orders for details.</p>
      </div>
    `,
    text: `We processed a ${label} refund for order ${orderNumber}. Please check your account orders for details.`,
  });
}

const CONTACT_INBOX = process.env.CONTACT_EMAIL_TO || 'zr7791474@gmail.com';

export async function sendContactFormEmail(data: {
  name: string;
  email: string;
  subject: string;
  message: string;
}) {
  const safeName = escapeHtml(data.name);
  const safeEmail = escapeHtml(data.email);
  const safeSubject = escapeHtml(data.subject);
  const safeMessage = escapeHtml(data.message);

  return sendEmail({
    to: CONTACT_INBOX,
    subject: `[Contact Form] ${data.subject}`,
    html: `
      <div style="font-family: system-ui, sans-serif; max-width: 600px; margin: 0 auto;">
        <h1 style="color: #0f172a; font-size: 20px;">New contact form submission</h1>
        <p><strong>From:</strong> ${safeName} (${safeEmail})</p>
        <p><strong>Subject:</strong> ${safeSubject}</p>
        <p style="white-space: pre-wrap; border-left: 3px solid #1F6590; padding-left: 12px; margin-top: 16px;">${safeMessage}</p>
      </div>
    `,
    text: `New contact form submission\n\nFrom: ${data.name} (${data.email})\nSubject: ${data.subject}\n\n${data.message}`,
    replyTo: data.email,
  });
}
