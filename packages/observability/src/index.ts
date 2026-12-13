import { metrics } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

/*
 * Turns the OpenTelemetry API calls already in the code (spans, counters, histograms) into data sent
 * to a collector (ADR 0029). It reads the standard OTEL_* settings, so any OTLP collector works:
 * Railway's tracing, Grafana Cloud, Honeycomb, a self-hosted collector. With no endpoint set it does
 * nothing and the API calls stay no-ops, as before.
 */

export interface TelemetrySettings {
  OTEL_EXPORTER_OTLP_ENDPOINT?: string | undefined;
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?: string | undefined;
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?: string | undefined;
  /** Share of new traces to keep, 0–1. Default 1 in staging, 0.2 in production. */
  OTEL_TRACES_SAMPLER_ARG?: string | undefined;
  /** How often metrics are sent, ms. Default 60000. */
  OTEL_METRIC_EXPORT_INTERVAL?: string | undefined;
}

export interface TelemetryHandle {
  enabled: boolean;
  /** Sends what is buffered; call on shutdown. */
  shutdown(): Promise<void>;
}

/** What would be set up from these settings, without starting anything. Pure, for tests and the start-up log. */
export function telemetryPlan(env: TelemetrySettings, o: { production: boolean }) {
  const traces = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const metricsEndpoint = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ?? env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const ratio = Number(env.OTEL_TRACES_SAMPLER_ARG ?? (o.production ? '0.2' : '1'));
  const interval = Number(env.OTEL_METRIC_EXPORT_INTERVAL ?? '60000');
  return {
    traces: Boolean(traces),
    metrics: Boolean(metricsEndpoint),
    sampleRatio: Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 1,
    metricIntervalMs: Number.isFinite(interval) && interval >= 5_000 ? interval : 60_000,
  };
}

/** Starts sending traces and metrics when an OTLP endpoint is configured. Call once, first thing at start-up. */
export function startTelemetry(o: { service: string; release?: string | undefined; environment: string; env: TelemetrySettings }): TelemetryHandle {
  const plan = telemetryPlan(o.env, { production: o.environment === 'production' });
  if (!plan.traces && !plan.metrics) return { enabled: false, shutdown: async () => undefined };

  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: o.service,
    [ATTR_SERVICE_VERSION]: o.release ?? 'unknown',
    'deployment.environment.name': o.environment,
  });
  const stops: Array<() => Promise<void>> = [];

  if (plan.traces) {
    // The exporters read OTEL_EXPORTER_OTLP_* (endpoint, headers, compression) themselves.
    const tracer = new NodeTracerProvider({
      resource,
      sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(plan.sampleRatio) }),
      spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())],
    });
    tracer.register();
    stops.push(() => tracer.shutdown());
  }
  if (plan.metrics) {
    const meter = new MeterProvider({
      resource,
      readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(), exportIntervalMillis: plan.metricIntervalMs })],
    });
    metrics.setGlobalMeterProvider(meter);
    stops.push(() => meter.shutdown());
  }
  return {
    enabled: true,
    shutdown: async () => {
      await Promise.allSettled(stops.map((s) => s()));
    },
  };
}

/**
 * Informational lines (startup, configuration) as one JSON object per line on standard output, which
 * Railway reads as level "info". console.warn and console.error write to standard error, which it
 * marks as errors: using them for "storage reachable" made every deploy look like a failure and would
 * bury real errors under an error alert (ADR 0032).
 */
export const log = {
  info(message: string, fields: Record<string, string | number | boolean | null> = {}): void {
    process.stdout.write(`${JSON.stringify({ level: 'info', message, ...fields })}\n`);
  },
};
