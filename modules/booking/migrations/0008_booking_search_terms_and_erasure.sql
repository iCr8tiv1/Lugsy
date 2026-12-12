-- 1. Customer search that stays fast for very large companies.
--    Row-level security lets Postgres use an index only with comparisons that cannot leak data
--    (equality and prefix ranges), not LIKE '%…%'. So the words of each customer's name, email and
--    phone are kept in a per-company terms table with a btree index, and searches are prefix ranges
--    on it. The database keeps the terms in step with the customer row; application code never
--    writes them.
create table booking.customer_search_terms (
  org_id      uuid not null,
  customer_id uuid not null,
  term        text not null,
  primary key (org_id, customer_id, term),
  foreign key (org_id, customer_id) references booking.customers(org_id, id) on delete cascade
);
create index customer_search_terms_lookup_idx on booking.customer_search_terms (org_id, term text_pattern_ops);
alter table booking.customer_search_terms enable row level security;
alter table booking.customer_search_terms force row level security;
create policy tenant_isolation on booking.customer_search_terms
  using (org_id = (select core.current_org_id())) with check (org_id = (select core.current_org_id()));
grant select, insert, delete on booking.customer_search_terms to lugsy_app;

-- Name words split at spaces and punctuation, plus each space-separated word with its punctuation
-- removed (so "obrien" and "obri" find O'Brien-Keller); the email and its local part; and the
-- phone digits: full, last 10 (national) and last 4.
create function booking.customer_terms(p_name text, p_email text, p_phone text) returns setof text
language sql immutable set search_path = '' as $$
  select distinct t from (
    select unnest(regexp_split_to_array(lower(p_name), '[^[:alnum:]]+')) as t
    union all select regexp_replace(w, '[^[:alnum:]]+', '', 'g') from unnest(regexp_split_to_array(lower(p_name), '\s+')) w
    union all select lower(p_email)
    union all select split_part(lower(p_email), '@', 1)
    union all select regexp_replace(p_phone, '\D', '', 'g')
    union all select right(regexp_replace(p_phone, '\D', '', 'g'), 10)
    union all select right(regexp_replace(p_phone, '\D', '', 'g'), 4)
  ) s
  where t is not null and length(t) >= 2
$$;

alter table booking.customers add column erased_at timestamptz;

create function booking.sync_customer_terms() returns trigger
language plpgsql set search_path = '' as $$
begin
  delete from booking.customer_search_terms where org_id = new.org_id and customer_id = new.id;
  if new.erased_at is null then
    insert into booking.customer_search_terms (org_id, customer_id, term)
    select new.org_id, new.id, t from booking.customer_terms(new.name, new.email, new.phone) t;
  end if;
  return null;
end $$;
create trigger sync_customer_terms
  after insert or update of name, email, phone, erased_at on booking.customers
  for each row execute function booking.sync_customer_terms();

insert into booking.customer_search_terms (org_id, customer_id, term)
select c.org_id, c.id, t from booking.customers c, booking.customer_terms(c.name, c.email, c.phone) t
where c.erased_at is null
on conflict do nothing;

-- Replaced by the terms table. The (org_id, email) and (org_id, phone) indexes stay: they serve
-- exact lookups and the duplicate check.
drop index booking.customers_name_trgm_idx;

-- 2. Corrections and erasure. Removed vehicles and locations stay as rows so past jobs keep their
--    links; erasure scrubs the personal fields in place (modules/booking eraseCustomer). The
--    customers.erase permission comes from migration 0007.
alter table booking.vehicles add column removed_at timestamptz;
alter table booking.locations add column removed_at timestamptz;
