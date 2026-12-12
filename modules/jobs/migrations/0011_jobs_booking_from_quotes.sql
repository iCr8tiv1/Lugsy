-- Jobs booked from accepted quotes.

-- 1. One job per quote: booking the same quote twice is refused by the database.
create unique index jobs_one_per_quote on jobs.jobs (org_id, quote_id) where quote_id is not null;

-- 2. The dispatch board lists jobs by time window.
create index jobs_window_idx on jobs.jobs (org_id, window_start, id);

-- 3. Job lines carry the customer-facing description and keep the quote's order. Expand-only.
alter table jobs.job_lines
  add column description text not null default '',
  add column position smallint not null default 0;

-- 4. Status events record where the job came from as well as where it went, so consumers
--    (notifications, analytics) need no lookup. Same signature; still the only way to change status.
create or replace function jobs.transition(p_job_id uuid, p_to text, p_expected_version int, p_reason jsonb default '{}'::jsonb)
returns jobs.jobs
language plpgsql set search_path = '' as $$
declare
  j jobs.jobs;
  v_from text;
begin
  select * into j from jobs.jobs where id = p_job_id for update;
  if not found then raise exception 'job % not found', p_job_id; end if;
  if j.version <> p_expected_version then
    raise exception 'version conflict: job % is at %, not %', p_job_id, j.version, p_expected_version
      using errcode = '40001';
  end if;
  if not exists (select 1 from jobs.transitions t where t.from_status = j.status and t.to_status = p_to) then
    raise exception 'transition % -> % is not allowed', j.status, p_to;
  end if;
  v_from := j.status;
  perform set_config('jobs.in_transition', 'on', true);
  update jobs.jobs set status = p_to where id = p_job_id returning * into j;
  perform set_config('jobs.in_transition', 'off', true);
  perform core.emit('job', p_job_id, 'job.status_changed',
    jsonb_build_object('from', v_from, 'to', p_to, 'version', j.version, 'reason', p_reason));
  return j;
end $$;
