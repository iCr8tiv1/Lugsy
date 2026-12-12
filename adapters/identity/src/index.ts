/**
 * Identity adapter: turns a bearer token into a verified user id. Works with any OpenID Connect
 * style issuer that signs JWT access tokens (Supabase Auth at stage 0). Business code never sees
 * the provider; swapping it means a new verifier here and nothing else.
 */
import { createLocalJWKSet, createRemoteJWKSet, errors, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';

export interface VerifiedIdentity {
  userId: string;
  email: string | null;
  /**
   * True only when the issuer says it has confirmed the person controls `email` (OIDC email_verified,
   * or Supabase's user_metadata.email_verified). Anything that trusts an address checks this.
   */
  emailVerified: boolean;
}

export interface IdentityVerifier {
  /** Resolves null for any token that is not valid. Throws only if the issuer's keys cannot be fetched. */
  verify(token: string): Promise<VerifiedIdentity | null>;
}

export type JwtVerifierOptions = {
  issuer: string;
  audience: string;
  clockToleranceSeconds?: number;
} & (
  | { jwksUrl: string; jwks?: never; secret?: never }
  | { jwks: JSONWebKeySet; jwksUrl?: never; secret?: never }
  | { secret: string; jwksUrl?: never; jwks?: never }
);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASYMMETRIC = ['ES256', 'RS256', 'EdDSA'];

/** The issuer could not be reached; the caller should answer 503, not 401. */
export class IdentityUnavailableError extends Error {
  constructor(cause: unknown) {
    super('The identity provider’s signing keys could not be fetched', { cause });
    this.name = 'IdentityUnavailableError';
  }
}

export function createJwtVerifier(options: JwtVerifierOptions): IdentityVerifier {
  let key: JWTVerifyGetKey | Uint8Array;
  let algorithms: string[];
  if ('secret' in options && options.secret !== undefined) {
    if (options.secret.length < 32) throw new Error('A shared JWT secret must be at least 32 characters');
    key = new TextEncoder().encode(options.secret);
    algorithms = ['HS256'];
  } else if ('jwks' in options && options.jwks !== undefined) {
    key = createLocalJWKSet(options.jwks);
    algorithms = ASYMMETRIC;
  } else if ('jwksUrl' in options && options.jwksUrl !== undefined) {
    key = createRemoteJWKSet(new URL(options.jwksUrl), { cooldownDuration: 30_000, cacheMaxAge: 600_000 });
    algorithms = ASYMMETRIC;
  } else {
    throw new Error('Configure one of jwksUrl, jwks or secret');
  }

  return {
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, key as JWTVerifyGetKey, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms,
          clockTolerance: options.clockToleranceSeconds ?? 30,
          requiredClaims: ['sub', 'exp'],
        });
        if (typeof payload.sub !== 'string' || !UUID.test(payload.sub)) return null;
        const email = typeof payload.email === 'string' && payload.email.length > 0 ? payload.email.toLowerCase() : null;
        const meta = (payload.user_metadata ?? {}) as { email_verified?: unknown };
        const emailVerified = email !== null && (payload.email_verified === true || meta.email_verified === true);
        return { userId: payload.sub.toLowerCase(), email, emailVerified };
      } catch (e) {
        if (e instanceof errors.JWKSTimeout || (e instanceof Error && !(e instanceof errors.JOSEError))) {
          throw new IdentityUnavailableError(e);
        }
        return null;
      }
    },
  };
}
