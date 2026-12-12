-- Payments taken through a provider, refunds, and the provider events that confirm them.

-- 1. Payments: a 'pending' state while the customer completes payment, refund tracking, the
--    connected account it settles to, and why it failed. One live payment per job at a time.
alter table money.payments drop constraint payments_status_check;
alter table money.payments add constraint payments_status_check
  check (status in ('pending','authorized','captured','partially_refunded','refunded','failed','voided'));
alter table money.payments
  add column refunded_cents bigint not null default 0 check (refunded_cents >= 0),
  add column account_ref text,
  add column failure_code text,
  add constraint refunds_within_amount check (refunded_cents <= amount_cents),
  add constraint payments_org_id_id_key unique (org_id, id);
create unique index one_live_payment_per_job on money.payments (org_id, job_id)
  where status in ('pending','authorized','captured','partially_refunded');

-- 2. Each organization's connected account at the provider: money settles with the organization.
create table money.provider_accounts (
  org_id          uuid primary key references core.organizations(id),
  provider        text not null,
  account_ref     text not null,
  charges_enabled boolean not null default false,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  version         integer not null default 1
);
select core.apply_tenant_rules('money.provider_accounts');
grant select, insert, update on money.provider_accounts to lugsy_app;

-- 3. Refunds: recorded first, sent to the provider by a worker (idempotent on the refund id),
--    final when the provider confirms.
create table money.refunds (
  id            uuid primary key default core.uuid_v7(),
  org_id        uuid not null,
  payment_id    uuid not null,
  amount_cents  bigint not null check (amount_cents > 0),
  currency      char(3) not null,
  reason        text not null check (reason in ('customer_request','duplicate','service_issue','wrong_tire','other')),
  status        text not null default 'requested' check (status in ('requested','pending','succeeded','failed')),
  provider_ref  text,
  failure_code  text,
  requested_by  uuid references core.users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (org_id, id),
  foreign key (org_id, payment_id) references money.payments(org_id, id)
);
create index on money.refunds (org_id, payment_id);
create unique index refunds_provider_ref_idx on money.refunds (provider_ref) where provider_ref is not null;
select core.apply_tenant_rules('money.refunds');
grant select, insert, update on money.refunds to lugsy_app;

-- 4. Provider events already handled: a webhook delivered twice is acted on once.
create table money.provider_events (
  org_id      uuid not null,
  provider    text not null,
  event_id    text not null,
  kind        text not null,
  received_at timestamptz not null default now(),
  primary key (provider, event_id)
);
create index on money.provider_events (org_id, received_at);
alter table money.provider_events enable row level security;
alter table money.provider_events force row level security;
create policy tenant_isolation on money.provider_events
  using (org_id = (select core.current_org_id())) with check (org_id = (select core.current_org_id()));
grant select, insert on money.provider_events to lugsy_app;
