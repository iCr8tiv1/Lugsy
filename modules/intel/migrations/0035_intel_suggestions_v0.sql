-- Step 18, Intelligence v0 (ADR 0029). intel.suggestions has existed since the first schema, unused.
-- v0 fills it with rule-based suggestions (model 'rules'): jobs at risk of running late and tires to
-- reorder. A person accepts or rejects each one; nothing is applied automatically.
--
-- No personal data: input and output hold ids, times, counts and tire descriptions, never a customer's
-- name, address or phone number. Rows are kept as the record of what was suggested and decided.

alter table intel.suggestions
  add column reason text check (reason is null or length(reason) between 1 and 300),
  add constraint suggestions_org_id_key unique (org_id, id),
  add constraint suggestions_kind_format check (kind ~ '^[a-z][a-z_]{2,39}$'),
  add constraint suggestions_subject_type_format check (subject_type ~ '^[a-z][a-z_]{2,39}$'),
  add constraint suggestions_decision_shape check ((status in ('accepted', 'edited', 'rejected')) = (decided_at is not null));

-- At most one open suggestion per subject and kind: the rules refresh it rather than piling up copies.
create unique index suggestions_open_subject on intel.suggestions (org_id, kind, subject_id) where status = 'proposed';
create index suggestions_status_idx on intel.suggestions (org_id, status, created_at desc);

-- A record, not a scratchpad: the app may add and decide suggestions, never delete them.
revoke delete on intel.suggestions from lugsy_app;
