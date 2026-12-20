import { Resend } from 'resend';
import { createStructuredLogger } from './structured-logger';

const resendApiKey = process.env.RESEND_API_KEY?.trim();
const resend = resendApiKey ? new Resend(resendApiKey) : null;

function appBaseUrl(): string | null {
  const raw = (process.env.NEXT_PUBLIC_APP_URL || '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

type EmailOptions = {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
};

const emailLogger = createStructuredLogger({});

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

export function describeEmailFailure(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UnknownError';
  const record = error as { name?: unknown; code?: unknown; message?: unknown };
  if (typeof record.message === 'string' && record.message.length > 0) return record.message;
  if (typeof record.code === 'string') return record.code;
  if (typeof record.name === 'string') return record.name;
  return 'UnknownError';
}

export async function sendEmail({ to, subject, html, text, replyTo }: EmailOptions) {
  if (!resend) {
    emailLogger.warn('email.not_configured', { provider: 'resend' });
    return { success: false, error: 'Email service not configured' };
  }

  const from = process.env.EMAIL_FROM?.trim();
  if (!from) {
    emailLogger.error('email.missing_from_address', { provider: 'resend' });
    return { success: false, error: 'EMAIL_FROM is not configured' };
  }

  try {
    const safeSubject = subject.replace(/[\r\n]+/g, ' ').trim();

    const { data, error } = await resend.emails.send({
      from,
      to: Array.isArray(to) ? to : [to],
      subject: safeSubject,
      html,
      text,
      ...(replyTo ? { replyTo } : {}),
    });

    if (error) {
      emailLogger.error('email.send_failed', { provider: 'resend', errorCode: describeEmailFailure(error) });
      return { success: false, error };
    }

    return { success: true, data };
  } catch (error) {
    emailLogger.error('email.send_failed', { provider: 'resend', errorCode: describeEmailFailure(error) });
    return { success: false, error };
  }
}

export async function sendVerificationEmail(email: string, token: string) {
  const appUrl = appBaseUrl();
  if (!appUrl) {
    emailLogger.error('email.missing_app_url', { provider: 'resend' });
    return { success: false, error: 'NEXT_PUBLIC_APP_URL is not configured' };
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
  const appUrl = appBaseUrl();
  if (!appUrl) {
    emailLogger.error('email.missing_app_url', { provider: 'resend' });
    return { success: false, error: 'NEXT_PUBLIC_APP_URL is not configured' };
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
