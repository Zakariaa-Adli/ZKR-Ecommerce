'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import prisma from '@/lib/prisma';
import { hashPassword } from '@/lib/auth';
import {
  registerSchema,
  RegisterInput,
  passwordSchema,
} from '@/lib/validations';
import { sendVerificationEmail } from '@/lib/email';
import { normalizeEmail } from '@/lib/auth-policy';
import {
  createPurposeToken,
  isPurposeToken,
  tokenPrefix,
} from '@/lib/token-purpose';
import { checkAuthRateLimit, AUTH_RATE_LIMITS } from '@/lib/auth-rate-limit';
import { getClientIp } from '@/lib/request-ip';
import { nanoid } from 'nanoid';

function currentIp(): string {
  return getClientIp(headers() as unknown as Record<string, string | string[] | undefined>);
}

export async function registerUser(data: RegisterInput) {
  try {
    const parsed = registerSchema.safeParse(data);
    if (!parsed.success) {
      return { success: false, error: 'Invalid data' };
    }

    const limit = await checkAuthRateLimit(
      `register:ip:${currentIp()}`,
      AUTH_RATE_LIMITS.registerIp
    );

    if (!limit.success) {
      return {
        success: false,
        error: 'Too many attempts. Please try again later.',
      };
    }

    const { firstName, lastName, password } = parsed.data;
    const email = normalizeEmail(parsed.data.email);

    const existing = await prisma.user.findUnique({
      where: { email },
    });

    if (existing) {
      return { success: false, error: 'Email already registered' };
    }

    const hashedPassword = await hashPassword(password);
    const verificationToken = createPurposeToken('verify', nanoid(32));

    const user = await prisma.user.create({
      data: {
        firstName,
        lastName,
        name: `${firstName} ${lastName}`,
        email,
        password: hashedPassword,
        emailVerified: null,
      },
    });

    // Replace any previous verification token for this address so only the
    // newest link works.
    await prisma.verificationToken.deleteMany({
      where: {
        identifier: email,
        token: { startsWith: tokenPrefix('verify') },
      },
    });

    await prisma.verificationToken.create({
      data: {
        identifier: email,
        token: verificationToken,
        expires: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });

    await sendVerificationEmail(email, verificationToken);

    return { success: true, userId: user.id };
  } catch (error) {
    console.error('Register error:', error);
    return { success: false, error: 'Registration failed' };
  }
}

export async function verifyEmail(token: string) {
  try {
    // Only tokens issued for email verification are accepted here.
    if (!isPurposeToken(token, 'verify')) {
      return { success: false, error: 'Invalid or expired token' };
    }

    const verificationToken = await prisma.verificationToken.findUnique({
      where: { token },
    });

    if (!verificationToken || verificationToken.expires < new Date()) {
      return { success: false, error: 'Invalid or expired token' };
    }

    await prisma.user.update({
      where: { email: verificationToken.identifier },
      data: { emailVerified: new Date() },
    });

    await prisma.verificationToken.delete({
      where: { token },
    });

    revalidatePath('/');
    return { success: true };
  } catch (error) {
    console.error('verifyEmail error:', error);
    return { success: false, error: 'Verification failed' };
  }
}

export async function forgotPassword(email: string) {
  try {
    const normalizedEmail = normalizeEmail(email);

    const ipLimit = await checkAuthRateLimit(
      `forgot:ip:${currentIp()}`,
      AUTH_RATE_LIMITS.forgotIp
    );
    const emailLimit = await checkAuthRateLimit(
      `forgot:email:${normalizedEmail}`,
      AUTH_RATE_LIMITS.forgotEmail
    );

    if (!ipLimit.success || !emailLimit.success) {
      return {
        success: false,
        error: 'Too many reset requests. Please try again later.',
      };
    }

    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    // Always report success so the response does not reveal registered emails.
    if (!user || !user.password) {
      return { success: true };
    }

    // Only replace password-reset tokens. Pending email-verification tokens
    // must keep working.
    await prisma.verificationToken.deleteMany({
      where: {
        identifier: normalizedEmail,
        token: { startsWith: tokenPrefix('reset') },
      },
    });

    const token = createPurposeToken('reset', nanoid(32));

    await prisma.verificationToken.create({
      data: {
        identifier: normalizedEmail,
        token,
        expires: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    await import('@/lib/email').then(({ sendPasswordResetEmail }) =>
      sendPasswordResetEmail(normalizedEmail, token)
    );

    return { success: true };
  } catch (error) {
    console.error('forgotPassword error:', error);
    return { success: false, error: 'Failed to send reset email' };
  }
}

export async function resetPassword(token: string, newPassword: string) {
  try {
    // Only tokens issued by forgotPassword can change a password. An
    // email-verification token must not be usable here.
    if (!isPurposeToken(token, 'reset')) {
      return { success: false, error: 'Invalid or expired token' };
    }

    const limit = await checkAuthRateLimit(
      `reset:ip:${currentIp()}`,
      AUTH_RATE_LIMITS.resetIp
    );

    if (!limit.success) {
      return {
        success: false,
        error: 'Too many attempts. Please try again later.',
      };
    }

    // Validate with the same password policy used at registration.
    const parsedPassword = passwordSchema.safeParse(newPassword);

    if (!parsedPassword.success) {
      return {
        success: false,
        error:
          parsedPassword.error.errors[0]?.message || 'Invalid new password',
      };
    }

    const verificationToken = await prisma.verificationToken.findUnique({
      where: { token },
    });

    if (!verificationToken || verificationToken.expires < new Date()) {
      return { success: false, error: 'Invalid or expired token' };
    }

    const hashedPassword = await hashPassword(parsedPassword.data);

    await prisma.user.update({
      where: { email: verificationToken.identifier },
      data: { password: hashedPassword },
    });

    // Invalidate every outstanding reset link for this account, including the
    // one just used.
    await prisma.verificationToken.deleteMany({
      where: {
        identifier: verificationToken.identifier,
        token: { startsWith: tokenPrefix('reset') },
      },
    });

    return { success: true };
  } catch (error) {
    console.error('resetPassword error:', error);
    return { success: false, error: 'Password reset failed' };
  }
}
