# @lugsy/db

Forward-only migrations for every module, plus SQL tests.

## Rules

- Files are named `NNNN_module_description.sql`. Numbers are global across the repo; take the next free one.
- Baseline lives in `packages/db/migrations`; everything after lives in `modules/<module>/migrations`.
- Never edit a migration after it has been applied anywhere persistent. The runner compares checksums and refuses.
- Every new partition must call `core.secure_partition()`.

## Commands

```bash
DATABASE_URL=... pnpm db:migrate   # apply pending migrations
DATABASE_URL=... pnpm db:test      # fresh database, all migrations twice (second must be a no-op), all SQL tests
```

## Environments

| Environment | Supabase project | Applied |
| --- | --- | --- |
| Dev | `esgixragvzwthlykynbp` (Lugsy org, us-east-2) | 0001–0004 |

Applied migrations are recorded in `public.lugsy_migrations` with their SHA-256 checksum. When a migration is
applied through the Supabase connector instead of the runner, the SQL is staged and its checksum is verified
against the repo file inside the database before it runs, so both paths leave the same ledger.
