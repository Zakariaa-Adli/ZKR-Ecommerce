import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import prisma from '@/lib/prisma';
import { forgotPasswordSchema } from '@/lib/validations';
import { normalizeEmail } from '@/lib/auth-policy';
import { sendPasswordResetEmail } from '@/lib/email';
import { createPurposeToken, tokenPrefix } from '@/lib/token-purpose';
import { checkAuthRateLimit, AUTH_RATE_LIMITS } from '@/lib/auth-rate-limit';
import { getClientIp } from '@/lib/request-ip';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = forgotPasswordSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Please enter a valid email address' },
        { status: 400 }
      );
    }

    const email = normalizeEmail(parsed.data.email);
    const ip = getClientIp(req.headers as unknown as Record<string, string | undefined>);
    const [ipLimit, emailLimit] = await Promise.all([
      checkAuthRateLimit(`forgot:ip:${ip}`, AUTH_RATE_LIMITS.forgotIp),
      checkAuthRateLimit(`forgot:email:${email}`, AUTH_RATE_LIMITS.forgotEmail),
    ]);

    if (!ipLimit.success || !emailLimit.success) {
      return NextResponse.json(
        { error: 'Too many reset requests. Please try again later.' },
        { status: 429 }
      );
    }

    const user = await prisma.user.findUnique({ where: { email } });

    // Always respond with success to avoid leaking which emails are registered.
    if (!user || !user.password) {
      return NextResponse.json({ success: true });
    }

    // Replace only previous reset tokens. Pending email-verification tokens
    // for the same address must stay valid.
    await prisma.verificationToken.deleteMany({
      where: {
        identifier: email,
        token: { startsWith: tokenPrefix('reset') },
      },
    });

    const token = createPurposeToken(
      'reset',
      crypto.randomBytes(32).toString('hex')
    );
    const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await prisma.verificationToken.create({
      data: { identifier: email, token, expires },
    });

    await sendPasswordResetEmail(email, token);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Forgot password error:', error);
    return NextResponse.json(
      { error: 'Something went wrong. Please try again.' },
      { status: 500 }
    );
  }
}
