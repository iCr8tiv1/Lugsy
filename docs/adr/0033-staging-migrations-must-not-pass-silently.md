# 0033. Staging migrations must not pass silently

- Status: accepted
- Date: 2026-12-13

## Context
**Migrate staging database** applies pending migrations after a merge to `main`, and Railway deploys
only once CI passes (ADR 0025). Without the `STAGING_MIGRATION_DATABASE_URL` secret, the job printed a
notice and passed.

That secret was never set. Migrations 0033–0040 all merged with a green job but were never applied,
and staging ran new code on an old schema until they were applied by hand. That time nothing broke:
the code read stock through a view whose columns did not change. A change that needs a new column would
have broken staging with every check green.

## Decision
- **With the secret, nothing changes:** the job applies pending migrations.
- **Without it, a push that adds migration files fails the job.** The job compares the push with the
  one before. The error and the job summary list the files, and say to set the secret and re-run the
  job. Railway then does not deploy that push, so code never runs on a schema it needs and lacks.
- **Without it, a push that adds no migrations passes, with a warning on the run.** Deploys that need no
  schema change are not held up by a missing secret.
- **If the comparison itself fails** (a first push or a rewritten history), the job fails, as if
  migrations had been added.

## Consequences
- Once the secret is set (`docs/deploy.md`, Migrations), staging migrates and deploys on its own.
- Until then, a push with migrations does not deploy until someone sets the secret and re-runs the job.
  This is deliberate: a silent pass was the failure.
