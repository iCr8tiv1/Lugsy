import { describe, expect, it } from 'vitest';
import { parseMigration, plan } from '../src/plan';

const m = (name: string, sql = `-- ${name}`) => parseMigration(name, `/x/${name}`, sql);

describe('migration plan', () => {
  it('orders by number across folders and skips applied ones', () => {
    const files = [m('0003_jobs_add_x.sql'), m('0001_core_schema_v1.sql'), m('0002_core_auth_link.sql')];
    const applied = [{ name: '0001_core_schema_v1.sql', checksum: m('0001_core_schema_v1.sql').checksum }];
    expect(plan(files, applied).pending.map((f) => f.name)).toEqual(['0002_core_auth_link.sql', '0003_jobs_add_x.sql']);
  });

  it('refuses an edited migration that was already applied', () => {
    const files = [m('0001_core_schema_v1.sql', 'create table a();')];
    expect(() => plan(files, [{ name: '0001_core_schema_v1.sql', checksum: 'old' }])).toThrow(/forward-only/);
  });

  it('refuses two migrations with the same number', () => {
    expect(() => plan([m('0002_core_a.sql'), m('0002_jobs_b.sql')], [])).toThrow(/share number/);
  });

  it('refuses a new migration numbered before applied ones', () => {
    const files = [m('0001_core_a.sql'), m('0002_core_b.sql'), m('0003_core_c.sql')];
    const applied = [files[0]!, files[2]!].map((f) => ({ name: f.name, checksum: f.checksum }));
    expect(() => plan(files, applied)).toThrow(/numbered before/);
  });

  it('refuses names that break the convention', () => {
    expect(() => m('schema.sql')).toThrow(/Bad migration name/);
  });
});
