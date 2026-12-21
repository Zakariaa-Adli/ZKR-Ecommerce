'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { ZkrMark } from '@/components/brand/zkr-mark';
import { useSearchParams } from 'next/navigation';
import { motion } from 'framer-motion';
import { CheckCircle2, XCircle, Loader2, Mail } from 'lucide-react';

import { verifyEmail, resendVerificationEmail } from '@/services/auth.service';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { toast } from 'sonner';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';

type Status = 'verifying' | 'success' | 'error' | 'missing';

function VerifyEmailInner() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token');

  const [status, setStatus] = useState<Status>(token ? 'verifying' : 'missing');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [resendEmail, setResendEmail] = useState('');
  const [isResending, setIsResending] = useState(false);

  useEffect(() => {
    if (!token) {
      setStatus('missing');
      return;
    }

    let cancelled = false;

    verifyEmail(token)
      .then((result) => {
        if (cancelled) return;
        if (result.success) {
          setStatus('success');
        } else {
          setErrorMsg(result.error || 'Verification failed');
          setStatus('error');
        }
      })
      .catch(() => {
        if (cancelled) return;
        setErrorMsg('Verification failed');
        setStatus('error');
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleResend = async () => {
    const email = resendEmail.trim();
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

  const showResend = status === 'missing' || status === 'error';

  return (
    <div className="min-h-[calc(100vh-68px)] flex items-center justify-center bg-secondary/40 p-4">
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3 }}
        className="w-full max-w-md"
      >
        <Card className="shadow-premium">
          <CardHeader className="text-center space-y-2.5">
            <div className="mx-auto w-12 h-12 relative rounded-lg bg-secondary border border-border flex items-center justify-center">
              <ZkrMark size={28} priority />
            </div>

            {status === 'verifying' && (
              <>
                <CardTitle className="text-2xl font-bold">Verifying your email</CardTitle>
                <CardDescription>Hang tight, this only takes a second.</CardDescription>
              </>
            )}

            {status === 'success' && (
              <>
                <CardTitle className="text-2xl font-bold">Email verified</CardTitle>
                <CardDescription>Your account is confirmed and ready to go.</CardDescription>
              </>
            )}

            {status === 'error' && (
              <>
                <CardTitle className="text-2xl font-bold">Verification failed</CardTitle>
                <CardDescription>
                  This link is invalid or expired, or it was already used. Enter your email below to request a new link.
                </CardDescription>
              </>
            )}

            {status === 'missing' && (
              <>
                <CardTitle className="text-2xl font-bold">Missing verification link</CardTitle>
                <CardDescription>
                  This page needs a verification token to continue. Enter your email below to request a new link.
                </CardDescription>
              </>
            )}
          </CardHeader>

          <CardContent>
            <div className="flex flex-col items-center gap-4 py-2">
              {status === 'verifying' && (
                <Loader2 className="w-10 h-10 text-primary animate-spin" />
              )}
              {status === 'success' && (
                <motion.div
                  initial={{ scale: 0.8, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  className="w-14 h-14 rounded-full bg-success/10 flex items-center justify-center"
                >
                  <CheckCircle2 className="w-7 h-7 text-success" />
                </motion.div>
              )}

              {(status === 'error' || status === 'missing') && (
                <div className="w-14 h-14 rounded-full bg-accent/10 flex items-center justify-center">
                  {status === 'missing' ? (
                    <Mail className="w-7 h-7 text-accent" />
                  ) : (
                    <XCircle className="w-7 h-7 text-accent" />
                  )}
                </div>
              )}

              {status === 'error' && errorMsg && (
                <p className="text-sm text-muted-foreground text-center">{errorMsg}</p>
              )}

              <p className="text-xs text-muted-foreground text-center">
                Email delivery may be unavailable in this portfolio demo. If a
                message does not arrive, the account stays unverified until a
                valid link is opened. Demo accounts are listed in the project
                README and demo guide.
              </p>

              {showResend && (
                <div className="w-full space-y-3 pt-2">
                  <div className="space-y-2">
                    <Label htmlFor="resend-email">Email address</Label>
                    <Input
                      id="resend-email"
                      type="email"
                      autoComplete="email"
                      placeholder="you@example.com"
                      value={resendEmail}
                      onChange={(e) => setResendEmail(e.target.value)}
                    />
                  </div>
                  <Button
                    className="w-full"
                    disabled={isResending || !resendEmail.trim()}
                    onClick={handleResend}
                  >
                    {isResending ? 'Sending...' : 'Resend verification email'}
                  </Button>
                </div>
              )}

              {(status === 'success' || status === 'error' || status === 'missing') && (
                <Button asChild className="w-full mt-2">
                  <Link href={status === 'success' ? '/login' : '/register'}>
                    {status === 'success' ? 'Continue to Sign In' : 'Back to Sign Up'}
                  </Link>
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </motion.div>
    </div>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<div className="min-h-screen" />}>
      <VerifyEmailInner />
    </Suspense>
  );
}
