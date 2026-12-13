import { describe, expect, it } from 'vitest';
import { startTelemetry, telemetryPlan } from '../src/index';

describe('telemetry', () => {
  it('does nothing without a collector', async () => {
    expect(telemetryPlan({}, { production: true })).toMatchObject({ traces: false, metrics: false });
    const t = startTelemetry({ service: 'test', environment: 'staging', env: {} });
    expect(t.enabled).toBe(false);
    await t.shutdown();
  });

  it('sends traces and metrics to the configured collector, keeping fewer traces in production', () => {
    expect(telemetryPlan({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com' }, { production: false })).toEqual({ traces: true, metrics: true, sampleRatio: 1, metricIntervalMs: 60_000 });
    expect(telemetryPlan({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com' }, { production: true }).sampleRatio).toBe(0.2);
    expect(telemetryPlan({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://t.example.com/v1/traces', OTEL_TRACES_SAMPLER_ARG: '5', OTEL_METRIC_EXPORT_INTERVAL: '10' }, { production: true }))
      .toEqual({ traces: true, metrics: false, sampleRatio: 1, metricIntervalMs: 60_000 });
  });
});
