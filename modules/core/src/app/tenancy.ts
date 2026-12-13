import type { Principal } from '../domain/principal';

/** One SQL statement runner inside the request's transaction. Row-level security always applies. */
export interface Tx {
  query<R extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: R[] }>;
}

export interface UserProfile {
  id: string;
  email: string | null;
  displayName: string;
}

export interface MembershipSummary {
  orgId: string;
  name: string;
  kind: string;
  roleKeys: string[];
  planKey: string;
  timeZone: string;
  currency: string;
  /** Feature flags on for the organization (ADR 0029). */
  flags: string[];
}

/** A user-only context: no organization selected. Sees the user's own profile and memberships, nothing else. */
export interface UserScope {
  tx: Tx;
  profile(): Promise<UserProfile | null>;
  organizations(): Promise<MembershipSummary[]>;
}

export type AccessResult =
  | { ok: true; principal: Principal }
  | { ok: false; reason: 'not_member' | 'org_inactive' };

/** The stored outcome of a mutating request, replayed when the same Idempotency-Key comes back. */
export interface StoredResponse {
  status: number;
  body: unknown;
}

export type IdempotencyClaim =
  | { kind: 'new' }
  | { kind: 'replay'; response: StoredResponse }
  | { kind: 'mismatch' };

/**
 * Idempotency keys live in the same transaction as the work they protect. A claim that is not
 * followed by a successful commit disappears, so a failed attempt can be retried with the same key.
 * A concurrent request with the same key waits for the first one and then replays its response.
 */
export interface IdempotencyStore {
  claim(key: string, requestHash: string): Promise<IdempotencyClaim>;
  record(key: string, response: StoredResponse): Promise<void>;
}

/** An organization context: the caller's access is loaded before any work runs. */
export interface OrgScope {
  tx: Tx;
  access: AccessResult;
  idempotency: IdempotencyStore;
}

/**
 * Opens one transaction per request with the tenant context set. The work runs inside it and
 * commits only if the callback returns; any throw rolls everything back, idempotency claim included.
 */
export interface Tenancy {
  /** Checks the database login and connection. Servers call it once before accepting traffic. */
  ready(): Promise<void>;
  forUser<T>(ctx: { userId: string; correlationId: string }, fn: (scope: UserScope) => Promise<T>): Promise<T>;
  forOrg<T>(ctx: { userId: string; orgId: string; correlationId: string }, fn: (scope: OrgScope) => Promise<T>): Promise<T>;
  /**
   * Work done for an organization with no signed-in user: verified provider webhooks, scheduled work.
   * Row-level security still limits it to that one organization; events record actor 'system'.
   * Callers must have established the organization from a verified source, never from user input.
   */
  forSystem<T>(ctx: { orgId: string; correlationId: string }, fn: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * A transaction with no user and no organization: row-level security shows nothing, so only
   * functions built to answer anonymous questions (which organization owns this booking page) work.
   */
  forPublic<T>(ctx: { correlationId: string }, fn: (tx: Tx) => Promise<T>): Promise<T>;
}
