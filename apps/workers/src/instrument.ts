import { log, startTelemetry } from '@lugsy/observability';

/*
 * Imported first by the entry point, so traces and metrics are wired before any code creates a tracer
 * or meter (ADR 0029). Reads the standard OTEL_* settings; without an endpoint it does nothing.
 */
export const telemetry = startTelemetry({
  service: 'lugsy-workers',
  release: process.env.LUGSY_RELEASE,
  environment: process.env.NODE_ENV ?? 'development',
  env: process.env,
});
if (telemetry.enabled) log.info('[telemetry] sending traces and metrics to the configured collector');
