import { DefaultSession } from 'next-auth';

declare module 'next-auth' {
  interface Session {
    user: {
      id: string;
      role: string;
      twoFactorEnabled: boolean;
    } & DefaultSession['user'];
  }

  interface User {
    id: string;
    role: string;
    twoFactorEnabled: boolean;
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    id: string;
    role: string;
    twoFactorEnabled: boolean;
    /** Set when the database account is missing, deleted or suspended. */
    invalid?: boolean;
    /** Timestamp of the last database refresh of role/account state. */
    roleCheckedAt?: number;
  }
}
