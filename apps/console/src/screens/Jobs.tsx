import { Fragment, useState } from 'react';
import type { JobStatus } from '@lugsy/contracts';
import { JOB_STATUSES } from '@lugsy/contracts/light';
import { IconPlus } from '../components/icons';
import { dayHeading, hoursText, Loading, money, statusLabel, StatusBadge, todayIn, useConsole, useItem, useLoad } from '../components/ui';
import { JobPanel, zonedToUtc } from './JobPanel';
import { NewJob } from './NewJob';

/** Jobs by day and status, newest windows first; a row opens the job. */
export function Jobs() {
  const { client, org, can } = useConsole();
  const [from, setFrom] = useState(todayIn(org.timeZone));
  const [days, setDays] = useState(7);
  const [status, setStatus] = useState<string>('');
  const [who, setWho] = useState<'' | 'none'>('');
  // #jobs/<id> opens a job and #jobs/new starts a booking, so links, the command bar and Back all work.
  const [item, setItem] = useItem('jobs');
  const open = item && item !== 'new' ? item : null;
  const booking = item === 'new' && can('jobs.book');
  const setOpen = (id: string | null) => setItem(id);
  const [cursor, setCursor] = useState<string | undefined>(undefined);

  const start = zonedToUtc(`${from}T00:00`, org.timeZone);
  const end = new Date(Date.parse(start) + days * 86_400_000).toISOString();
  const jobs = useLoad(
    () => client.call('listJobs', { query: { from: start, to: end, limit: 50, ...(status ? { status: status as JobStatus } : {}), ...(who ? { assignedTo: who } : {}), ...(cursor ? { cursor } : {}) } }),
    [start, end, status, who, cursor],
  );

  return (
    <div className="page">
      <div className="head">
        <h1>Jobs</h1>
        <div className="row">
          {can('jobs.book') && <button className="btn primary" onClick={() => setItem('new')}><IconPlus />New job</button>}
          <label className="field" style={{ fontWeight: 400 }}><span className="sr">From</span><input className="input" type="date" value={from} onChange={(e) => { setFrom(e.target.value); setCursor(undefined); }} /></label>
          <select className="input" style={{ width: 130 }} value={days} onChange={(e) => { setDays(Number(e.target.value)); setCursor(undefined); }} aria-label="How many days">
            {[1, 7, 14, 31].map((d) => <option key={d} value={d}>{d === 1 ? 'That day' : `${d} days`}</option>)}
          </select>
          <select className="input" style={{ width: 170 }} value={status} onChange={(e) => { setStatus(e.target.value); setCursor(undefined); }} aria-label="Status">
            <option value="">Every status</option>
            {JOB_STATUSES.filter((s) => s !== 'draft').map((s) => <option key={s} value={s}>{statusLabel(s)}</option>)}
          </select>
          <label className="check"><input type="checkbox" checked={who === 'none'} onChange={(e) => { setWho(e.target.checked ? 'none' : ''); setCursor(undefined); }} />Unassigned only</label>
        </div>
      </div>
      <Loading state={jobs}>
        {() => (
          <>
            <div className="table-wrap stack" tabIndex={0} role="region" aria-label="Jobs">
              <table className="jobs-table">
                <thead><tr><th>Time</th><th>Customer</th><th>Tires</th><th>Technician</th><th>Status</th><th className="r">Total</th></tr></thead>
                <tbody>
                  {jobs.data!.items.map((j, i, all) => {
                    const day = dayHeading(j.window.start, org.timeZone);
                    const newDay = i === 0 || dayHeading(all[i - 1]!.window.start, org.timeZone) !== day;
                    const count = newDay ? all.filter((x) => dayHeading(x.window.start, org.timeZone) === day).length : 0;
                    const tire = j.lines.find((l) => l.kind === 'tire');
                    return (
                      <Fragment key={j.id}>
                        {newDay && <tr className="day-row"><th colSpan={6} scope="colgroup">{day}<span>{count} {count === 1 ? 'job' : 'jobs'}</span></th></tr>}
                        <tr className="click" onClick={() => setOpen(j.id)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && setOpen(j.id)} aria-label={`${day}, ${hoursText(j.window, org.timeZone)}, ${j.customerName ?? 'Erased customer'}, ${statusLabel(j.status)}`}>
                          <td className="c-time tnum">{hoursText(j.window, org.timeZone)}</td>
                          <td className="c-who"><b>{j.customerName ?? <span className="muted">Erased customer</span>}</b>{j.city && <small>{j.city}</small>}</td>
                          <td className="c-work">{tire ? `${tire.quantity} × ${tire.description}` : (j.lines[0]?.description ?? '—')}</td>
                          <td className="c-tech">{j.assigneeName ?? <span className="unassigned">Unassigned</span>}</td>
                          <td className="c-status"><StatusBadge status={j.status} /></td>
                          <td className="c-total r tnum">{money(j.totalCents, j.currency)}</td>
                        </tr>
                      </Fragment>
                    );
                  })}
                  {jobs.data!.items.length === 0 && <tr><td colSpan={6} className="empty">No jobs match. Try more days, another status, or book one with New job.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="row">
              {cursor && <button className="btn" onClick={() => setCursor(undefined)}>Back to first page</button>}
              {jobs.data!.nextCursor && <button className="btn" onClick={() => setCursor(jobs.data!.nextCursor ?? undefined)}>More</button>}
            </div>
          </>
        )}
      </Loading>
      {open && <JobPanel jobId={open} onClose={() => setOpen(null)} onChanged={(updated) => {
        // The row behind the panel changes with it, before the list refreshes.
        if (updated) jobs.set((page) => ({ ...page, items: page.items.map((x) => (x.id === updated.id ? { ...x, ...updated, assigneeName: updated.assignedUserId === x.assignedUserId ? x.assigneeName : null } : x)) }));
        jobs.reload();
      }} />}
      {booking && <NewJob onClose={() => setItem(null)} onBooked={(jobId) => { jobs.reload(); setOpen(jobId); }} />}
    </div>
  );
}
