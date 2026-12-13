import type { z } from 'zod';
import type { EndpointPermission, Feature, Flag } from '../access';

/**
 * One API operation, defined once. The API validates against it, OpenAPI is generated from it,
 * and the SDK is typed from it. Nothing else describes an endpoint.
 */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface EndpointDef<
  P extends z.ZodType | undefined = z.ZodType | undefined,
  Q extends z.ZodType | undefined = z.ZodType | undefined,
  B extends z.ZodType | undefined = z.ZodType | undefined,
  R extends z.ZodType = z.ZodType,
> {
  operationId: string;
  method: HttpMethod;
  /** OpenAPI-style path, e.g. /v1/jobs/{jobId} */
  path: `/${string}`;
  summary: string;
  tags: readonly string[];
  /** 'public', 'authenticated', 'member' (any member of the selected organization), or the permission a member needs. */
  permission: EndpointPermission;
  /** Plan feature the selected organization must have switched on, or null when every plan has it. */
  feature: Feature | null;
  /** Feature flag the selected organization must have on (ADR 0029). Off answers 403 flag.off. */
  flag?: Flag | undefined;
  /** True when the call changes state; such calls require an Idempotency-Key header. */
  sideEffects: boolean;
  request: { params?: P; query?: Q; body?: B };
  /** The success response body. Errors always use ProblemDetails. */
  response: { status: 200 | 201 | 202; body: R };
}

export const defineEndpoint = <
  P extends z.ZodType | undefined = undefined,
  Q extends z.ZodType | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
  R extends z.ZodType = z.ZodType,
>(def: EndpointDef<P, Q, B, R>): EndpointDef<P, Q, B, R> => def;

type Infer<T> = NonNullable<T> extends z.ZodType ? z.output<NonNullable<T>> : undefined;
type InferIn<T> = NonNullable<T> extends z.ZodType ? z.input<NonNullable<T>> : never;
type Has<T> = [NonNullable<T>] extends [never] ? false : NonNullable<T> extends z.ZodType ? true : false;

/** What a caller sends. Keys appear only when the endpoint defines them. */
export type EndpointInput<E extends EndpointDef> = (Has<E['request']['params']> extends true
  ? { params: InferIn<E['request']['params']> }
  : { params?: never }) &
  (Has<E['request']['query']> extends true ? { query?: InferIn<E['request']['query']> } : { query?: never }) &
  (Has<E['request']['body']> extends true ? { body: InferIn<E['request']['body']> } : { body?: never }) & {
    idempotencyKey?: string;
  };

/** What the server handler receives after validation. */
export type EndpointParsedInput<E extends EndpointDef> = {
  params: Infer<E['request']['params']>;
  query: Infer<E['request']['query']>;
  body: Infer<E['request']['body']>;
};

export type EndpointOutput<E extends EndpointDef> = z.output<E['response']['body']>;
