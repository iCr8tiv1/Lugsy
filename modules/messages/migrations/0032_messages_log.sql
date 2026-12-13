-- Step 17: the messages module (ADR 0028). One row per message LUGSY sent, tried to send or chose not
-- to send, so a redelivered event never sends twice and the office can see what a customer was told.
--
-- No personal data: no address, phone number or text. The recipient is found through the customer or
-- invitation when sending; the words come from the template named by `kind`. Rows are never changed.

create schema if not exists messages;
grant usage on schema messages to lugsy_app;

create table messages.messages (
  id               uuid primary key default core.uuid_v7(),
  org_id           uuid not null references core.organizations(id),
  -- The event that caused it. One message per event, kind and channel.
  source_event_id  uuid not null,
  kind             text not null check (kind in ('booking_confirmed', 'booking_moved', 'on_the_way', 'job_done', 'booking_cancelled', 'staff_invitation')),
  channel          text not null check (channel in ('email', 'sms')),
  customer_id      uuid,
  job_id           uuid,
  invitation_id    uuid,
  status           text not null check (status in ('sent', 'failed', 'skipped')),
  -- Why it was not sent: no_address, no_consent, customer_erased, not_configured, not_applicable, outdated.
  skip_reason      text check (skip_reason ~ '^[a-z_]{3,40}$'),
  provider         text,
  provider_ref     text check (length(provider_ref) <= 200),
  error_code       text check (length(error_code) <= 80),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  version          integer not null default 1,
  unique (org_id, id),
  unique (org_id, source_event_id, kind, channel),
  check ((status = 'skipped') = (skip_reason is not null)),
  foreign key (org_id, customer_id) references booking.customers(org_id, id),
  foreign key (org_id, job_id) references jobs.jobs(org_id, id),
  foreign key (org_id, invitation_id) references core.invitations(org_id, id)
);
create index messages_job_idx on messages.messages (org_id, job_id, created_at) where job_id is not null;
create index messages_customer_idx on messages.messages (org_id, customer_id) where customer_id is not null;
create index messages_invitation_idx on messages.messages (org_id, invitation_id) where invitation_id is not null;
select core.apply_tenant_rules('messages.messages');
grant select, insert on messages.messages to lugsy_app;
