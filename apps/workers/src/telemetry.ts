import { metrics, trace } from '@opentelemetry/api';

export const tracer = trace.getTracer('@lugsy/workers');
export const meter = metrics.getMeter('@lugsy/workers');

export const delivered = meter.createCounter('lugsy.relay.delivered', { description: 'Events handled by a consumer' });
export const failed = meter.createCounter('lugsy.relay.failed', { description: 'Consumer attempts that threw' });
export const deadLettered = meter.createCounter('lugsy.relay.dead_lettered', { description: 'Events moved to core.outbox_dead' });
export const deliveryLag = meter.createHistogram('lugsy.relay.lag', { description: 'Time from event to full delivery', unit: 'ms' });
export const purged = meter.createCounter('lugsy.retention.purged', { description: 'Rows removed by retention' });
export const lateOrders = meter.createCounter('lugsy.supply.late_orders', { description: 'Tire orders flagged late (a tires_late exception opened)' });
export const plansBuilt = meter.createCounter('lugsy.dispatch.plans_built', { description: 'Route plans built on schedule' });
export const messagesCount = meter.createCounter('lugsy.messages', { description: 'Customer and invitation messages by kind, channel and status' });
export const suggestionsCount = meter.createCounter('lugsy.intel.suggestions', { description: 'Suggestions opened, refreshed and expired by the rules, by outcome' });
export const catalogSynced = meter.createCounter('lugsy.catalog.synced', { description: 'Catalog rows brought in or switched off by the catalog sync, by kind' });
