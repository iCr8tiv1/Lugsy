## Ticket

Closes #

## What changed and why

<!-- One or two sentences. Link the ADR if a decision changed. -->

## Definition of done

- [ ] Acceptance criteria met, with a test for each
- [ ] Every state change emits an event with a schema in `packages/contracts`
- [ ] Every endpoint declares its permission and plan feature
- [ ] Every new table has `org_id`, tenant-safe foreign keys and an RLS policy, plus a tenancy test
- [ ] Migrations follow expand → migrate → contract (nothing dropped or renamed in the same release)
- [ ] Unfinished user-facing work is behind a feature flag
- [ ] New code paths have a trace span and the key metric
- [ ] Docs or an ADR updated if a decision changed
