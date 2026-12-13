/**
 * Public interface of the intel module: suggestions for the office and the decisions on them (ADR 0029).
 * v0 is rule-based; a model behind an adapter can add kinds later without changing this surface.
 */
export { refreshSuggestions, listSuggestions, decideSuggestion, findings, DEFAULT_SETTINGS, type IntelSettings, type DecideResult } from './app/suggestions';
export { lateRisks, reorderNeeds, RULES_MODEL, RULES_VERSION, type RouteStop, type LateRisk, type ReorderNeed } from './domain/rules';
