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

  it('documents sign-in and organization selection by scope', () => {
    const preview = doc.paths['/v1/service-studio/rule-sets/preview']?.post as { security: unknown; parameters: Array<{ name: string }>; responses: Record<string, unknown> };
    expect(preview.security).toEqual([{ bearer: [] }]);
    expect(preview.parameters.map((p) => p.name)).toContain('Lugsy-Org-Id');
    expect(Object.keys(preview.responses)).toEqual(expect.arrayContaining(['401', '403', '429']));

    const me = doc.paths['/v1/me']?.get as { security: unknown; parameters: Array<{ name: string }>; responses: Record<string, unknown> };
    expect(me.security).toEqual([{ bearer: [] }]);
    expect(me.parameters.map((p) => p.name)).not.toContain('Lugsy-Org-Id');
    expect(me.responses['403']).toBeUndefined();

    const meta = doc.paths['/v1/meta']?.get as { security: unknown; responses: Record<string, unknown> };
    expect(meta.security).toEqual([]);
    expect(meta.responses['401']).toBeUndefined();
  });

  it('is deterministic', () => {
    expect(JSON.stringify(buildOpenApi(endpoints, '1.0.0'))).toBe(JSON.stringify(doc));
  });

  it('matches the committed openapi.json', () => {
    const committed = readFileSync(resolve(import.meta.dirname, '../openapi.json'), 'utf8');
    expect(JSON.parse(committed)).toEqual(doc);
  });
});
