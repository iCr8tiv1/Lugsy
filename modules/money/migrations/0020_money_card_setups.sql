-- Cards customers save when booking online, to be charged after the install. LUGSY keeps only the
-- provider's references: no card number, expiry, name or address (the provider's form collects them).

create table money.card_setups (
  id                  uuid primary key default core.uuid_v7(),
  org_id              uuid not null references core.organizations(id),
  provider            text not null,
  account_ref         text not null,
  setup_ref           text not null,
  customer_ref        text,
  payment_method_ref  text,
  status              text not null default 'pending' check (status in ('pending','saved','failed','removed')),
  failure_code        text,
  booking_id          uuid not null,
  job_id              uuid,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  version             integer not null default 1,
  unique (org_id, id),
  check (status <> 'saved' or payment_method_ref is not null),
  check (status <> 'removed' or (payment_method_ref is null and customer_ref is null))
);
create unique index card_setups_provider_ref_idx on money.card_setups (provider, setup_ref);
create index card_setups_booking_idx on money.card_setups (org_id, booking_id);
create unique index card_setups_one_per_job on money.card_setups (org_id, job_id) where job_id is not null and status = 'saved';
select core.apply_tenant_rules('money.card_setups');
grant select, insert, update on money.card_setups to lugsy_app;

-- A payment made by charging a saved card records which one, so a retry charges it the same way.
alter table money.payments
  add column card_setup_id uuid,
  add constraint payments_card_setup_fk foreign key (org_id, card_setup_id) references money.card_setups(org_id, id);
create index payments_card_setup_idx on money.payments (org_id, card_setup_id) where card_setup_id is not null;
