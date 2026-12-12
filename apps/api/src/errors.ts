/** Throw from a handler to answer with problem details. The request's transaction rolls back. */
export class ApiError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422 | 429 | 503,
    readonly code: string,
    readonly title: string,
    readonly detail?: string,
  ) {
    super(`${code}: ${title}`);
    this.name = 'ApiError';
  }
}
