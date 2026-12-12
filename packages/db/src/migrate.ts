import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { parseMigration, plan, type AppliedMigration, type MigrationFile } from './plan';

/** Finds every migration in the repo: packages/db/migrations plus modules/<module>/migrations. */
export function collectMigrations(repoRoot: string): MigrationFile[] {
  const dirs = [join(repoRoot, 'packages/db/migrations')];
  const modulesDir = join(repoRoot, 'modules');
  if (existsSync(modulesDir)) {
    for (const m of readdirSync(modulesDir)) dirs.push(join(modulesDir, m, 'migrations'));
  }
  const files: MigrationFile[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.sql'))) {
      const path = join(dir, name);
      files.push(parseMigration(name, path, readFileSync(path, 'utf8')));
    }
  }
  return files;
}

const LEDGER = `
create table if not exists public.lugsy_migrations (
  name        text primary key,
  checksum    text not null,
  applied_at  timestamptz not null default now()
);
alter table public.lugsy_migrations enable row level security;`;

/**
 * Connection options for the runner. With a CA (a PEM; literal \n escapes are fine) the server's
 * certificate is checked and the URL's own TLS settings are dropped, because pg lets the URL win.
 * The runner holds a session advisory lock, so it needs a direct or session-mode connection.
 */
export function runnerConnection(databaseUrl: string, sslCa?: string): pg.ClientConfig {
  const ca = sslCa?.trim().replace(/\\n/g, '\n');
  if (!ca) return { connectionString: databaseUrl, application_name: 'lugsy-migrate' };
  const url = new URL(databaseUrl);
  for (const p of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslcrl', 'ssl', 'uselibpqcompat']) url.searchParams.delete(p);
  return { connectionString: url.toString(), application_name: 'lugsy-migrate', ssl: { ca, rejectUnauthorized: true } };
}

/** Applies pending migrations in order, each in its own transaction, under an advisory lock. */
export async function migrate(databaseUrl: string, repoRoot: string, log: (line: string) => void, options: { sslCa?: string | undefined } = {}): Promise<string[]> {
  const client = new pg.Client(runnerConnection(databaseUrl, options.sslCa));
  await client.connect();
  try {
    await client.query('select pg_advisory_lock(728374615)'); // one runner at a time
    await client.query(LEDGER);
    const { rows } = await client.query<AppliedMigration>('select name, checksum from public.lugsy_migrations');
    const { pending } = plan(collectMigrations(repoRoot), rows);
    if (pending.length === 0) log('database is up to date');
    for (const m of pending) {
      log(`applying ${m.name}`);
      await client.query('begin');
      try {
        await client.query(m.sql);
        await client.query('insert into public.lugsy_migrations (name, checksum) values ($1, $2)', [m.name, m.checksum]);
        await client.query('commit');
      } catch (e) {
        await client.query('rollback');
        throw new Error(`Migration ${m.name} failed and was rolled back: ${(e as Error).message}`);
      }
    }
    return pending.map((m) => m.name);
  } finally {
    await client.query('select pg_advisory_unlock(728374615)').catch(() => undefined);
    await client.end();
  }
}
