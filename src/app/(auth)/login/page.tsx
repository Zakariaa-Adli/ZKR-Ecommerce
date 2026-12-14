import { Suspense } from 'react';
import LoginForm from './login-form';

export default function Page() {
  // Only expose providers that are actually configured. The buttons must not
  // lead to a dead-end error when a provider is disabled.
  const providers = {
    google: Boolean(
      process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ),
    github: Boolean(
      process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET
    ),
  };

  return (
    <Suspense fallback={<div>Loading...</div>}>
      <LoginForm providers={providers} />
    </Suspense>
  );
}
