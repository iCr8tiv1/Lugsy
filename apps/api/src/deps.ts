import type { IdentityVerifier } from '@lugsy/identity';
import type { PaymentsProvider } from '@lugsy/payments-adapter';
import type { Tenancy } from '@lugsy/core';
import type { RateLimiter } from './rate-limit';

/** Everything the API needs from the outside world. server.ts wires real ones; tests wire fakes. */
export interface ApiDeps {
  identity: IdentityVerifier;
  tenancy: Tenancy;
  /** The card processor (Stripe in production, the test provider elsewhere). */
  payments: PaymentsProvider;
  rateLimiter: RateLimiter;
  limits: { ipPerMinute: number; userPerMinute: number };
  /** Read the client address from X-Forwarded-For. Only behind a proxy that sets it. */
  trustProxy: boolean;
  now: () => number;
}
