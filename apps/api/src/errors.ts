/** Throw from a handler to answer with problem details. The request's transaction rolls back. */
export class ApiError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 410 | 422 | 429 | 502 | 503,
    readonly code: string,
    readonly title: string,
    readonly detail?: string,
    /** Records the error is about, e.g. the existing customer a new one may duplicate. */
    readonly related?: Array<{ type: string; id: string }>,
  ) {
    super(`${code}: ${title}`);
    this.name = 'ApiError';
  }
}
