import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildOpenApi, endpoints } from '../src/index';

describe('openapi', () => {
  const doc = buildOpenApi(endpoints, '1.0.0') as { paths: Record<string, Record<string, Record<string, unknown>>> };

  it('documents every endpoint with its permission and feature', () => {
    const op = doc.paths['/v1/service-studio/rule-sets/preview']?.post;
    expect(op?.operationId).toBe('previewRuleSet');
    expect(op?.['x-lugsy-permission']).toBe('pricing.preview');
    expect(op?.['x-lugsy-feature']).toBe('service_studio');
    expect(doc.paths['/v1/meta']?.get?.operationId).toBe('getMeta');
  });

  it('is deterministic', () => {
    expect(JSON.stringify(buildOpenApi(endpoints, '1.0.0'))).toBe(JSON.stringify(doc));
  });

  it('matches the committed openapi.json', () => {
    const committed = readFileSync(resolve(import.meta.dirname, '../openapi.json'), 'utf8');
    expect(JSON.parse(committed)).toEqual(doc);
  });
});
