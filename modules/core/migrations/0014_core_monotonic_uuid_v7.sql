-- Time-ordered ids that keep their order inside a millisecond.
-- 0001's core.uuid_v7() put only milliseconds in the id and filled the rest at random, so ids made
-- in the same millisecond (several events in one transaction, two rows saved together) sorted in a
-- random order. This version follows RFC 9562 §6.2 method 3: the 12 bits after the version hold the
-- fraction of the millisecond, and a per-connection counter makes ids from one connection strictly
-- increasing even when the clock has not moved. Same function, same signature: every default keeps working.
create or replace function core.uuid_v7() returns uuid
language plpgsql volatile set search_path = '' as $$
declare
  us   bigint := floor(extract(epoch from clock_timestamp()) * 1000000);
  v    bigint := (us / 1000) * 4096 + ((us % 1000) * 4096) / 1000;   -- ms << 12 | sub-ms fraction
  last bigint := coalesce(nullif(current_setting('core.uuid_v7_last', true), '')::bigint, 0);
  ms   bigint;
  sub  int;
  b    bytea := extensions.gen_random_bytes(16);
begin
  if v <= last then
    v := last + 1;   -- same tick as the previous id on this connection: count up instead
  end if;
  perform set_config('core.uuid_v7_last', v::text, false);
  ms := v >> 12;
  sub := (v & 4095)::int;
  b := set_byte(b, 0, ((ms >> 40) & 255)::int);
  b := set_byte(b, 1, ((ms >> 32) & 255)::int);
  b := set_byte(b, 2, ((ms >> 24) & 255)::int);
  b := set_byte(b, 3, ((ms >> 16) & 255)::int);
  b := set_byte(b, 4, ((ms >> 8) & 255)::int);
  b := set_byte(b, 5, (ms & 255)::int);
  b := set_byte(b, 6, 112 | (sub >> 8));                    -- version 7 + high 4 bits of the fraction
  b := set_byte(b, 7, sub & 255);                           -- low 8 bits of the fraction
  b := set_byte(b, 8, (get_byte(b, 8) & 63) | 128);         -- variant 10
  return encode(b, 'hex')::uuid;
end $$;
