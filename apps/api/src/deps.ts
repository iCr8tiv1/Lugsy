import type { IdentityVerifier } from '@lugsy/identity';
import type { Geocoder } from '@lugsy/maps-adapter';
import type { PaymentsProvider } from '@lugsy/payments-adapter';
import type { MediaStore } from '@lugsy/jobs';
import type { Distributors } from '@lugsy/supply';
import type { Tenancy } from '@lugsy/core';
import type { RateLimiter } from './rate-limit';

/** Everything the API needs from the outside world. server.ts wires real ones; tests wire fakes. */
export interface ApiDeps {
  identity: IdentityVerifier;
  tenancy: Tenancy;
  /** The card processor (Stripe in production, the test provider elsewhere). */
  payments: PaymentsProvider;
  /** The payment provider's publishable key, for its card form on the booking site. Not secret. */
  paymentsPublicKey?: string | null;
  /** Staging only: finishes the test provider's pretend card form. Null with a real provider. */
  completeTestCard?: ((clientSecret: string, nowMs: number) => boolean) | null;
  /** Address to map point for the booking site. Null when switched off. */
  geocoder?: Geocoder | null;
  /** Tire distributor connections by key ('manual' everywhere; 'test' outside production). */
  distributors: Distributors;
  /** Private storage for job photos and signatures (S3-compatible in deployments, memory locally). */
  storage: MediaStore;
  rateLimiter: RateLimiter;
  /** Requests per minute: per address (anonymous), per user, online bookings started and address lookups per address. */
  limits: { ipPerMinute: number; userPerMinute: number; bookingsPerMinute?: number; geocodesPerMinute?: number };
  /** Read the client address from X-Forwarded-For. Only behind a proxy that sets it. */
  trustProxy: boolean;
  /** Browser apps on other origins allowed to call the API (exact origins). */
  corsOrigins?: readonly string[];
  now: () => number;
  /** Checks behind /health/ready (database, storage): each answers true when it works. */
  readiness?: Record<string, () => Promise<boolean>>;
  /** The build being run, reported by /health. */
  release?: string | undefined;
}
