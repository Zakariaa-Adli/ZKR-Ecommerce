import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { hashPassword } from '@/lib/auth';
import { resetPasswordSchema } from '@/lib/validations';
import { isPurposeToken, tokenPrefix } from '@/lib/token-purpose';
import { checkAuthRateLimit, AUTH_RATE_LIMITS } from '@/lib/auth-rate-limit';
import { getClientIp } from '@/lib/request-ip';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { token, ...rest } = body;

    if (!isPurposeToken(token, 'reset')) {
      return NextResponse.json(
        { error: 'Reset link is invalid or missing.' },
        { status: 400 }
      );
    }

    const parsed = resetPasswordSchema.safeParse(rest);

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.errors[0]?.message || 'Invalid password' },
        { status: 400 }
      );
    }

    const ip = getClientIp(req.headers as unknown as Record<string, string | undefined>);
    const limit = await checkAuthRateLimit(
      `reset:ip:${ip}`,
      AUTH_RATE_LIMITS.resetIp
    );

    if (!limit.success) {
      return NextResponse.json(
        { error: 'Too many attempts. Please try again later.' },
        { status: 429 }
      );
    }

    const record = await prisma.verificationToken.findUnique({
      where: { token },
    });

    if (!record || record.expires < new Date()) {
      if (record) {
        await prisma.verificationToken
          .delete({ where: { token } })
          .catch(() => {});
      }
      return NextResponse.json(
        { error: 'This reset link has expired. Please request a new one.' },
        { status: 400 }
      );
    }

    const user = await prisma.user.findUnique({
      where: { email: record.identifier },
    });

    if (!user) {
      return NextResponse.json(
        { error: 'We could not find an account for this link.' },
        { status: 400 }
      );
    }

    const hashed = await hashPassword(parsed.data.password);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashed,
        // Revokes every session token issued before this reset.
        passwordChangedAt: new Date(),
      },
    });

    // Every outstanding reset link for this account becomes invalid.
    await prisma.verificationToken.deleteMany({
      where: {
        identifier: record.identifier,
        token: { startsWith: tokenPrefix('reset') },
      },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Reset password error:', error);
    return NextResponse.json(
      { error: 'Something went wrong. Please try again.' },
      { status: 500 }
    );
  }
}
