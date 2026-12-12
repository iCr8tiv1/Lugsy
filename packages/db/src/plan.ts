import { createHash } from 'node:crypto';

/**
 * Migration files are named NNNN_module_description.sql. Numbers are global across the repo,
 * so the order is unambiguous. They live in packages/db/migrations (baseline) and
 * modules/<module>/migrations (everything after).
 */
export interface MigrationFile {
  name: string; // e.g. 0002_core_supabase_auth_link.sql
  number: number;
  path: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigration {
  name: string;
  checksum: string;
}

export interface Plan {
  pending: MigrationFile[];
  applied: string[];
}

const NAME = /^(\d{4})_[a-z0-9]+(_[a-z0-9]+)*\.sql$/;

export const checksumOf = (sql: string): string => createHash('sha256').update(sql).digest('hex');

export function parseMigration(name: string, path: string, sql: string): MigrationFile {
  const m = NAME.exec(name);
  if (!m) throw new Error(`Bad migration name "${name}": expected NNNN_module_description.sql`);
  return { name, number: Number(m[1]), path, sql, checksum: checksumOf(sql) };
}

/** Decides what to run. Refuses duplicates, edited history and gaps in what was applied. */
export function plan(files: MigrationFile[], applied: AppliedMigration[]): Plan {
  const sorted = [...files].sort((a, b) => a.number - b.number);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.number === sorted[i - 1]!.number) {
      throw new Error(`Two migrations share number ${sorted[i]!.number}: ${sorted[i - 1]!.name} and ${sorted[i]!.name}`);
    }
  }
  const byName = new Map(sorted.map((f) => [f.name, f]));
  for (const a of applied) {
    const f = byName.get(a.name);
    if (!f) throw new Error(`Database has migration "${a.name}" that is not in the repo`);
    if (f.checksum !== a.checksum) {
      throw new Error(`Migration "${a.name}" was edited after it was applied. Migrations are forward-only: add a new one.`);
    }
  }
  const appliedNames = new Set(applied.map((a) => a.name));
  const pending = sorted.filter((f) => !appliedNames.has(f.name));
  const lastApplied = Math.max(0, ...sorted.filter((f) => appliedNames.has(f.name)).map((f) => f.number));
  const outOfOrder = pending.find((f) => f.number < lastApplied);
  if (outOfOrder) {
    throw new Error(`Migration "${outOfOrder.name}" is numbered before migrations already applied. Renumber it after ${lastApplied}.`);
  }
  return { pending, applied: [...appliedNames] };
}
