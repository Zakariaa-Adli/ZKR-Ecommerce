'use client';

import { useState } from 'react';
import { signIn, getSession } from 'next-auth/react';
import { ZkrMark } from '@/components/brand/zkr-mark';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Mail, Lock, Eye, EyeOff, Loader2, Github } from 'lucide-react';
import { loginSchema, LoginInput } from '@/lib/validations';
import { resendVerificationEmail } from '@/services/auth.service';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { toast } from 'sonner';

export default function LoginPage({
  providers,
}: {
  providers: { google: boolean; github: boolean };
}) {
  const router = useRouter();
  const searchParams = useSearchParams();

  // Read the redirect target at submit time (not render time) so it reflects
  // the current URL after hydration. Default to /account for customers.
  function getSafeRedirect(): string {
    const requestedRedirect = searchParams.get('redirect') || '/account';
    return requestedRedirect.startsWith('/') &&
      !requestedRedirect.startsWith('//') &&
      !requestedRedirect.includes('\\') &&
      !/[\u0000-\u001f]/.test(requestedRedirect)
      ? requestedRedirect
      : '/account';
  }

  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isResending, setIsResending] = useState(false);

  const hasOAuth = providers.google || providers.github;

  const {
    register,
    handleSubmit,
    control,
    getValues,
    formState: { errors },
  } = useForm<LoginInput>({
    resolver: zodResolver(loginSchema),
    defaultValues: {
      email: '',
      password: '',
      rememberMe: false,
    },
  });

  const onSubmit = async (data: LoginInput) => {
    setIsLoading(true);
    try {
      const result = await signIn('credentials', {
        email: data.email,
        password: data.password,
        redirect: false,
      });

      if (result?.error) {
        toast.error('Invalid email or password');
        return;
      }

      // Determine the correct destination based on the user's role.
      // Admins always go to /admin; customers go to their account.
      const session = await getSession();
      const role = (session?.user as any)?.role;
      const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';

      const requestedRedirect = getSafeRedirect();
      const destination = isAdmin
        ? requestedRedirect.startsWith('/admin')
          ? requestedRedirect
          : '/admin'
        : requestedRedirect.startsWith('/admin')
          ? '/account'
          : requestedRedirect;

      toast.success('Welcome back!');
      router.replace(destination);
      router.refresh();
    } catch {
      toast.error('Something went wrong');
    } finally {
      setIsLoading(false);
    }
  };

  const handleResend = async () => {
    const email = getValues('email')?.trim();

    if (!email) {
      toast.error('Enter your email address first');
      return;
    }

    setIsResending(true);

    try {
      const result = await resendVerificationEmail(email);

      if (!result.success) {
        toast.error(result.error || 'Could not resend the email');
        return;
      }

      if (result.emailSent === false) {
        if (result.emailDevOutbox) {
          toast.message('Development mode: a new verification link was saved to the local dev outbox instead of being emailed.');
          return;
        }
        toast.warning(
          'We could not send the verification email right now. Email delivery is not available. Please try again later.'
        );
        return;
      }
      toast.success(
        'If this account needs verification, a new verification link is on its way.'
      );
    } catch {
      toast.error('Could not resend the email');
    } finally {
      setIsResending(false);
    }
  };

  const handleOAuth = async (provider: 'google' | 'github') => {
    setIsLoading(true);
    try {
      await signIn(provider, { callbackUrl: getSafeRedirect() });
    } catch {
      toast.error('Authentication failed');
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-[calc(100vh-68px)] flex items-center justify-center bg-secondary/40 p-4">
      <div className="w-full max-w-md">
        <Card className="shadow-premium">

          <CardHeader className="text-center space-y-2.5">
            <div className="mx-auto w-12 h-12 relative rounded-lg bg-secondary border border-border flex items-center justify-center">
              <ZkrMark size={28} priority />
            </div>

            <CardTitle className="font-editorial text-3xl text-foreground">
              Sign in to ZKR
            </CardTitle>

            <CardDescription>
              Sign in to your ZKR E-Commerce account
            </CardDescription>
          </CardHeader>

          <CardContent className="space-y-4">
            <p className="rounded-lg border border-border bg-secondary/50 p-3 text-xs text-muted-foreground">
              Portfolio demo: use the demo accounts listed in the project
              README. Checkout offers a clearly labeled unpaid demo order; no
              real payment is collected. Demo details are in the project demo
              guide.
            </p>

            {/* OAuth — only shown when the provider is configured */}
            {hasOAuth && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  {providers.google && (
                    <Button
                      variant="outline"
                      onClick={() => handleOAuth('google')}
                      disabled={isLoading}
                    >
                      Google
                    </Button>
                  )}

                  {providers.github && (
                    <Button
                      variant="outline"
                      onClick={() => handleOAuth('github')}
                      disabled={isLoading}
                    >
                      <Github className="w-4 h-4 mr-2" />
                      GitHub
                    </Button>
                  )}
                </div>

                <div className="relative">
                  <div className="absolute inset-0 flex items-center">
                    <span className="w-full border-t" />
                  </div>
                  <div className="relative flex justify-center text-xs uppercase">
                    <span className="bg-background px-2 text-muted-foreground">
                      Or continue with
                    </span>
                  </div>
                </div>
              </>
            )}

            {/* Form */}
            <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">

              {/* Email */}
              <div className="space-y-2">
                <Label htmlFor="login-email">Email</Label>
                <div className="relative">
                  <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                  <Input
                    id="login-email"
                    className="pl-10"
                    type="email"
                    autoComplete="email"
                    aria-invalid={!!errors.email}
                    aria-describedby={errors.email ? 'login-email-error' : undefined}
                    {...register('email')}
                  />
                </div>
                {errors.email && (
                  <p id="login-email-error" role="alert" className="text-sm text-destructive">
                    {errors.email.message}
                  </p>
                )}
              </div>

              {/* Password */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="login-password">Password</Label>
                  <Link
                    href="/forgot-password"
                    className="text-xs font-medium text-primary hover:underline"
                  >
                    Forgot password?
                  </Link>
                </div>
                <div className="relative">
                  <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                  <Input
                    id="login-password"
                    className="pl-10 pr-10"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    aria-invalid={!!errors.password}
                    aria-describedby={errors.password ? 'login-password-error' : undefined}
                    {...register('password')}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    aria-pressed={showPassword}
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>

                {errors.password && (
                  <p id="login-password-error" role="alert" className="text-sm text-destructive">
                    {errors.password.message}
                  </p>
                )}
              </div>

              {/* Remember me FIXED */}
              <Controller
                control={control}
                name="rememberMe"
                render={({ field }) => (
                  <div className="flex items-center space-x-2">
                    <Checkbox
                      id="login-remember"
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                    <Label htmlFor="login-remember" className="text-sm font-normal">
                      Remember me for 30 days
                    </Label>
                  </div>
                )}
              />

              {/* Submit */}
              <Button type="submit" className="w-full" disabled={isLoading}>
                {isLoading ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    Signing in...
                  </>
                ) : (
                  'Sign in'
                )}
              </Button>

              <p className="text-center text-xs text-muted-foreground">
                New accounts must verify their email before signing in.
              </p>

              <button
                type="button"
                onClick={handleResend}
                disabled={isResending}
                className="mx-auto block text-xs font-medium text-primary hover:underline disabled:opacity-50"
              >
                {isResending ? 'Sending...' : 'Resend verification email'}
              </button>

            </form>
          </CardContent>

          <CardFooter className="justify-center">
            <p className="text-sm text-muted-foreground">
              Don&apos;t have an account?{' '}
              <Link href="/register" className="text-primary font-medium">
                Sign up
              </Link>
            </p>
          </CardFooter>

        </Card>
      </div>
    </div>
  );
}