import { getMeta } from './meta';
import { previewRuleSet } from './service-studio';

/** Every public API operation. Add new endpoints here; the API, OpenAPI and SDK all read this map. */
export const endpoints = { getMeta, previewRuleSet } as const;
export type Endpoints = typeof endpoints;
export type OperationId = keyof Endpoints;

export * from './endpoint';
export * from './meta';
export * from './service-studio';
