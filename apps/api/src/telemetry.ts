/**
 * Traces and metrics through the OpenTelemetry API. Without an SDK registered these are no-ops;
 * the hosting setup registers an exporter (open decision: hosting) and nothing here changes.
 */
import { metrics, trace } from '@opentelemetry/api';

export const tracer = trace.getTracer('@lugsy/api');
const meter = metrics.getMeter('@lugsy/api');

export const requestCount = meter.createCounter('lugsy.api.requests', { description: 'API requests by operation and status' });
export const requestDuration = meter.createHistogram('lugsy.api.request.duration', { description: 'API request duration', unit: 'ms' });
/** Payment webhooks by event kind and result; alert on needs-attention results and on retry_later that does not clear. */
export const webhookCount = meter.createCounter('lugsy.payments.webhooks', { description: 'Payment provider webhooks by kind and result' });
/** Online bookings by outcome (requested, confirmed, failed:<reason>): the booking funnel at a glance. */
export const bookingCount = meter.createCounter('lugsy.bookings', { description: 'Online bookings by outcome' });
