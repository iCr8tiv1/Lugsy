/**
 * Public interface of the core module. Other modules and apps import ONLY from here.
 * Everything under src/domain, src/app and src/infra is private to this module.
 */
export { entitled, type Plan, type Feature } from './domain/entitlements';
export { ORGANIZATION_KINDS, type OrganizationKind } from './domain/organization';
export { requestContextSql, type RequestContext } from './app/request-context';
