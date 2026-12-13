/*
 * Sign-in for technicians. The app only knows this interface; the one file that names the identity
 * provider is supabase.ts (rule 9). Tokens are kept on the phone so a technician stays signed in
 * through a day without signal; the API checks them on every request.
 */

export interface AuthSession {
  accessToken: string;
  refreshToken: string;
  /** Seconds since the epoch. */
  expiresAt: number;
  userId: string;
  email: string | null;
}

export interface AuthClient {
  current(): AuthSession | null;
  signIn(email: string, password: string): Promise<AuthSession>;
  /** Creates an account. Signed in straight away, or after the person confirms their email. */
  signUp(email: string, password: string): Promise<{ session: AuthSession | null }>;
  /** A token that is good for at least another minute, refreshing it when there is signal. */
  token(): Promise<string | undefined>;
  signOut(): Promise<void>;
}

export class AuthError extends Error {
  constructor(message: string, readonly kind: 'invalid' | 'network' | 'other') {
    super(message);
  }
}
