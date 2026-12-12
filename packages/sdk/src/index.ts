import {
  endpoints,
  ORG_HEADER,
  ProblemDetails,
  type EndpointInput,
  type EndpointOutput,
  type Endpoints,
  type OperationId,
} from '@lugsy/contracts';

/** Thrown for any non-2xx response. Carries the API's problem details. */
export class LugsyApiError extends Error {
  constructor(readonly status: number, readonly problem: ProblemDetails | null) {
    super(problem ? `${problem.code}: ${problem.title}` : `HTTP ${status}`);
    this.name = 'LugsyApiError';
  }
  get code(): string | undefined {
    return this.problem?.code;
  }
}

export interface ClientOptions {
  baseUrl: string;
  /** Defaults to global fetch. Pass app.fetch in tests, or a custom fetch for React Native. */
  fetch?: (req: Request) => Promise<Response>;
  /** Returns the signed-in user's access token, if any. */
  getToken?: () => Promise<string | undefined> | string | undefined;
  /** The organization to act for on org-scoped calls. Use withOrg() to switch. */
  orgId?: string;
}

const fillPath = (path: string, params: Record<string, unknown> | undefined) =>
  path.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = params?.[k];
    if (v === undefined) throw new Error(`Missing path parameter "${k}"`);
    return encodeURIComponent(String(v));
  });

export function createClient(options: ClientOptions): LugsyClient {
  const doFetch = options.fetch ?? ((req: Request) => fetch(req));

  async function call<K extends OperationId>(operation: K, input: EndpointInput<Endpoints[K]>): Promise<EndpointOutput<Endpoints[K]>> {
    const e = endpoints[operation];
    const i = input as { params?: Record<string, unknown>; query?: Record<string, unknown>; body?: unknown; idempotencyKey?: string };
    const url = new URL(fillPath(e.path, i.params), options.baseUrl);
    for (const [k, v] of Object.entries(i.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    const headers = new Headers({ accept: 'application/json' });
    const token = await options.getToken?.();
    if (token) headers.set('authorization', `Bearer ${token}`);
    if (options.orgId) headers.set(ORG_HEADER, options.orgId);
    if (e.sideEffects) headers.set('idempotency-key', i.idempotencyKey ?? crypto.randomUUID());
    let body: string | undefined;
    if (i.body !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(i.body);
    }

    const res = await doFetch(new Request(url, { method: e.method, headers, ...(body === undefined ? {} : { body }) }));
    const payload: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const p = ProblemDetails.safeParse(payload);
      throw new LugsyApiError(res.status, p.success ? p.data : null);
    }
    return payload as EndpointOutput<Endpoints[K]>;
  }

  return { call, withOrg: (orgId: string) => createClient({ ...options, orgId }) };
}

export interface LugsyClient {
  call<K extends OperationId>(operation: K, input: EndpointInput<Endpoints[K]>): Promise<EndpointOutput<Endpoints[K]>>;
  /** The same client acting for another organization. */
  withOrg(orgId: string): LugsyClient;
}
