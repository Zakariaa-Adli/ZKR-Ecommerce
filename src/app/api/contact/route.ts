import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { sendContactFormEmail } from '@/lib/email';
import { readBoundedTextBody } from '@/lib/request-limits';
import { checkSharedRateLimit } from '@/lib/auth-rate-limit';
import { getClientIpFromHeaders } from '@/lib/request-ip';

const contactSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100),
  email: z.string().email('Invalid email address').max(254),
  subject: z.string().min(1, 'Subject is required').max(150),
  message: z.string().min(5, 'Message is too short').max(5000),
});

const CONTACT_RATE_LIMIT = { limit: 5, windowSeconds: 10 * 60 };
const MAX_CONTACT_BODY_BYTES = 16 * 1024;

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIpFromHeaders(req.headers);
    const limit = await checkSharedRateLimit(`contact:ip:${ip}`, CONTACT_RATE_LIMIT);

    if (!limit.success) {
      return NextResponse.json(
        { error: 'Too many messages. Please try again later.' },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.max(1, limit.retryAfterSeconds)) },
        }
      );
    }

    const bodyResult = await readBoundedTextBody(req, {
      maxBytes: MAX_CONTACT_BODY_BYTES,
      requireJson: true,
    });

    if (!bodyResult.ok) {
      const error =
        bodyResult.status === 413
          ? 'Message is too large.'
          : bodyResult.status === 415
            ? 'Content type must be application/json.'
            : 'Invalid request body.';
      return NextResponse.json({ error }, { status: bodyResult.status });
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyResult.text);
    } catch {
      return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
    }

    const parsed = contactSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid submission' },
        { status: 400 }
      );
    }

    const result = await sendContactFormEmail(parsed.data);

    if (!result.success) {
      return NextResponse.json(
        { error: 'Could not send your message right now. Please try again shortly.' },
        { status: 502 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(
      'Contact form error:',
      error instanceof Error ? error.name : 'UnknownError'
    );
    return NextResponse.json(
      { error: 'Something went wrong. Please try again.' },
      { status: 500 }
    );
  }
}
