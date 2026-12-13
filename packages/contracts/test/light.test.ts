import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { endpoints, JobStatus, ProblemDetails, TireSize } from '../src/index';
import { asProblem, JOB_STATUSES, routes, TIRE_SIZE_PATTERN } from '../src/light';
import { routesSource } from '../scripts/routes';

/* The schema-free contracts browsers use (ADR 0032): complete, current, and free of schemas. */

describe('the light contracts', () => {
  it('has every operation’s method, path and side effects, and the committed file is current', () => {
    for (const [op, e] of Object.entries(endpoints)) expect(routes[op as keyof typeof routes]).toEqual({ method: e.method, path: e.path, sideEffects: e.sideEffects });
    expect(Object.keys(routes).sort()).toEqual(Object.keys(endpoints).sort());
    expect(readFileSync(resolve(import.meta.dirname, '../src/routes.gen.ts'), 'utf8')).toBe(routesSource(endpoints));
  });

  it('imports nothing but its own route table, so a browser never loads Zod through it', () => {
    for (const file of ['../src/light.ts', '../src/routes.gen.ts']) {
      const runtimeImports = readFileSync(resolve(import.meta.dirname, file), 'utf8')
        .split('\n')
        .filter((l) => /^\s*(import|export)\b.*\bfrom\s+'/.test(l) && !/^\s*export (type )?\{[^}]*\} from '\.\/routes\.gen'/.test(l));
      expect(runtimeImports).toEqual([]);
    }
  });

  it('shares its values with the schemas', () => {
    expect(JobStatus.options).toEqual([...JOB_STATUSES]);
    for (const size of ['225/65R17', 'LT265/70R17', '245/40ZR18', '33x12.50R15', '225-65-17']) expect(TIRE_SIZE_PATTERN.test(size)).toBe(TireSize.safeParse(size).success);
  });

  it('recognises a problem-details body the way the schema does for what the SDK reads', () => {
    const good = { type: 'about:blank', title: 'Job not found', status: 404, code: 'job.not_found' };
    expect(asProblem(good)).toEqual(good);
    expect(ProblemDetails.safeParse({ ...good, type: 'https://lugsy.app/problems/x' }).success).toBe(true);
    for (const bad of [null, 'oops', { title: 'x', status: 404 }, { code: 'a.b', title: 'x', status: 200 }]) expect(asProblem(bad)).toBeNull();
  });
});
