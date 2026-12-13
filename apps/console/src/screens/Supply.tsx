import { useMemo, useState } from 'react';
import type { DistributorAccount, StockLocation, SupplierOrder } from '@lugsy/contracts';
import { Loading, Panel, money, toast, useConsole, useLoad, useSave } from '../components/ui';
import { JobPanel, zonedToUtc } from './JobPanel';

/*
 * Tires: the orders placed for booked jobs, what needs doing to each (confirm with the distributor,
 * receive at the hub), what is in stock where, and loading a van for the day. With the 'manual'
 * distributor connection, staff order on the distributor's own site and record it here.
 */

const STATUS: Record<SupplierOrder['status'], string> = {
  draft: 'To order', placed: 'Ordered', confirmed: 'Confirmed', shipped: 'Shipped', received: 'Received', cancelled: 'Cancelled', returned: 'Returned',
};
const OPEN: ReadonlyArray<SupplierOrder['status']> = ['draft', 'placed', 'confirmed', 'shipped'];

/** With a manual distributor an order is only really placed once staff record the distributor's order number. */
const statusOf = (o: SupplierOrder): { label: string; tone: string } => {
  if (o.lateAt && OPEN.includes(o.status)) return { label: 'Late', tone: 'bad' };
  if ((o.status === 'draft' || o.status === 'placed') && !o.externalRef) return { label: 'To order', tone: 'warn' };
  return { label: STATUS[o.status], tone: o.status === 'received' ? 'ok' : o.status === 'cancelled' || o.status === 'returned' ? '' : 'warn' };
};

export function Supply() {
  const { client, org, can } = useConsole();
  // Open orders by status, so the tiles count every one however long the history (ADR 0032); the
  // full history pages back on demand.
  const orders = useLoad(
    () =>
      Promise.all(OPEN.map((status) => client.call('listSupplierOrders', { query: { status: status as SupplierOrder['status'], limit: 200 } }))).then((pages) => ({
        items: pages.flatMap((p) => p.items).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)),
        more: pages.some((p) => p.nextCursor !== null),
      })),
    [],
  );
  const [history, setHistory] = useState<{ items: SupplierOrder[]; next: string | null; loading: boolean } | null>(null);
  const loadHistory = async (cursor?: string) => {
    setHistory((h) => ({ items: h?.items ?? [], next: h?.next ?? null, loading: true }));
    try {
      const page = await client.call('listSupplierOrders', { query: { limit: 100, ...(cursor ? { cursor } : {}) } });
      setHistory((h) => ({ items: cursor ? [...(h?.items ?? []), ...page.items] : page.items, next: page.nextCursor, loading: false }));
    } catch {
      setHistory((h) => ({ items: h?.items ?? [], next: h?.next ?? null, loading: false }));
      toast('Could not load older orders. Try again.');
    }
  };
  const locations = useLoad(() => client.call('listStockLocations', {}).then((r) => r.items), []);
  const accounts = useLoad(() => client.call('listDistributorAccounts', {}).then((r) => r.items), []);
  const onHand = useLoad(() => client.call('getOnHand', { query: {} }).then((r) => r.items), []);
  const [open, setOpen] = useState<string | null>(null);
  const [job, setJob] = useState<string | null>(null);
  const [show, setShow] = useState<'open' | 'all'>('open');
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState<null | 'account' | 'location'>(null);

  const when = (iso: string | null) => (iso ? new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: org.timeZone }).format(new Date(iso)) : '—');
  const reloadAll = () => {
    orders.reload();
    onHand.reload();
    if (history) void loadHistory();
  };
  const openOrders = orders.data?.items ?? [];
  const plus = orders.data?.more ? '+' : '';
  const toConfirm = openOrders.filter((o) => o.status === 'draft' || o.status === 'placed');
  const toReceive = openOrders.filter((o) => o.status === 'confirmed' || o.status === 'shipped');
  const late = openOrders.filter((o) => o.lateAt);
  const list = show === 'open' ? openOrders : (history?.items ?? []);
  const locationName = (id: string) => locations.data?.find((l) => l.id === id)?.name ?? 'A location';
  const setupMissing = accounts.data && locations.data && (accounts.data.length === 0 || !locations.data.some((l) => l.isDefaultHub));

  return (
    <div className="page">
      <div className="head">
        <h1>Tires</h1>
        <div className="row">
          {can('supply.receive') && <button className="btn primary" onClick={() => setLoading(true)}>Load a van</button>}
        </div>
      </div>

      {setupMissing && (
        <div className="banner warn">
          Tires are ordered automatically once you add {accounts.data!.length === 0 ? 'a distributor account' : ''}
          {accounts.data!.length === 0 && !locations.data!.some((l) => l.isDefaultHub) ? ' and ' : ''}
          {!locations.data!.some((l) => l.isDefaultHub) ? 'a hub to deliver to' : ''}. Set them up on the right.
        </div>
      )}

      <div className="grid">
        <div className="card tile"><span className="muted">To confirm</span><span className="num">{toConfirm.length}{plus}</span><span className="muted small">record the distributor’s order</span></div>
        <div className="card tile"><span className="muted">To receive</span><span className="num">{toReceive.length}{plus}</span><span className="muted small">scan in at the hub</span></div>
        <div className={`card tile ${late.length ? 'bad' : ''}`}><span className="muted">Late</span><span className="num">{late.length}</span><span className="muted small">a deadline passed</span></div>
        <div className="card tile"><span className="muted">Tires in stock</span><span className="num">{(onHand.data ?? []).reduce((n, i) => n + Math.max(0, i.quantity), 0)}</span></div>
      </div>

      <div className="cols">
        <section className="main">
          <div className="head">
            <h2>Orders</h2>
            <div className="seg" role="tablist" aria-label="Which orders">
              <button role="tab" aria-selected={show === 'open'} className={show === 'open' ? 'on' : ''} onClick={() => setShow('open')}>Open</button>
              <button role="tab" aria-selected={show === 'all'} className={show === 'all' ? 'on' : ''} onClick={() => { setShow('all'); if (!history) void loadHistory(); }}>All</button>
            </div>
          </div>
          <Loading state={orders}>
            {() => (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Tire orders">
                <table>
                  <thead><tr><th>Tires</th><th>Status</th><th>Confirm by</th><th>In the hub by</th><th className="num">Cost</th></tr></thead>
                  <tbody>
                    {list.map((o) => (
                      <tr key={o.id} className="click" onClick={() => setOpen(o.id)}>
                        <td>
                          <b>{o.lines.map((l) => `${l.quantity} × ${l.description}`).join(', ')}</b>
                          <div className="muted small">{o.externalRef ? `Distributor order ${o.externalRef}` : 'Place it on the distributor’s site, then record it'}{o.jobId ? ' · for a job' : ' · for stock'}</div>
                        </td>
                        <td>
                          <span className={`badge ${statusOf(o).tone}`}>{statusOf(o).label}</span>
                        </td>
                        <td>{o.status === 'draft' || o.status === 'placed' ? when(o.confirmBy) : <span className="muted">—</span>}</td>
                        <td>{OPEN.includes(o.status) ? when(o.receiveBy) : <span className="muted">—</span>}</td>
                        <td className="num">{o.totalCents ? money(o.totalCents, o.currency) : <span className="muted">—</span>}</td>
                      </tr>
                    ))}
                    {list.length === 0 && !(show === 'all' && history?.loading) && <tr><td colSpan={5} className="empty">{show === 'open' ? 'No open orders. Booked jobs order their tires here.' : 'No orders yet.'}</td></tr>}
                  </tbody>
                </table>
                {show === 'all' && history?.loading && <p className="muted small" style={{ padding: 12 }}>Loading orders…</p>}
                {show === 'all' && history?.next && !history.loading && (
                  <div style={{ padding: 12 }}><button className="btn" onClick={() => void loadHistory(history.next!)}>Show older orders</button></div>
                )}
              </div>
            )}
          </Loading>

          <h2 style={{ marginTop: 24 }}>In stock</h2>
          <Loading state={onHand}>
            {() => <StockTable items={onHand.data!} locationName={locationName} />}
          </Loading>
        </section>

        <section className="side">
          <div className="head"><h2>Distributors</h2>{can('org.manage') && <button className="btn link small" onClick={() => setAdding('account')}>Add</button>}</div>
          {adding === 'account' && <NewAccount onDone={() => { setAdding(null); accounts.reload(); }} onCancel={() => setAdding(null)} />}
          <Loading state={accounts}>{() => <Accounts items={accounts.data!} />}</Loading>
          <div className="head" style={{ marginTop: 16 }}><h2>Stock locations</h2>{can('supply.order') && <button className="btn link small" onClick={() => setAdding('location')}>Add</button>}</div>
          {adding === 'location' && <NewLocation hasHub={Boolean(locations.data?.some((l) => l.isDefaultHub))} onDone={() => { setAdding(null); locations.reload(); }} onCancel={() => setAdding(null)} />}
          <Loading state={locations}>{() => <Locations items={locations.data!} />}</Loading>
        </section>
      </div>

      {open && (openOrders.find((o) => o.id === open) ?? history?.items.find((o) => o.id === open)) && (
        <OrderPanel
          order={(openOrders.find((o) => o.id === open) ?? history?.items.find((o) => o.id === open))!}
          locationName={locationName}
          when={when}
          onClose={() => setOpen(null)}
          onOpenJob={(id) => { setOpen(null); setJob(id); }}
          onChanged={reloadAll}
        />
      )}
      {job && <JobPanel jobId={job} onClose={() => setJob(null)} />}
      {loading && locations.data && <LoadVan locations={locations.data} onHand={onHand.data ?? []} onClose={() => setLoading(false)} onDone={() => { setLoading(false); onHand.reload(); }} />}
    </div>
  );
}

function StockTable({ items, locationName }: { items: Array<{ locationId: string; productId: string; description: string; quantity: number }>; locationName: (id: string) => string }) {
  const byLocation = useMemo(() => {
    const m = new Map<string, typeof items>();
    for (const i of items.filter((x) => x.quantity !== 0)) m.set(i.locationId, [...(m.get(i.locationId) ?? []), i]);
    return [...m.entries()];
  }, [items]);
  if (byLocation.length === 0) return <p className="muted">Nothing in stock. Tires show here once they are received at the hub.</p>;
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Tires in stock">
      <table>
        <thead><tr><th>Where</th><th>Tire</th><th className="num">Qty</th></tr></thead>
        <tbody>
          {byLocation.flatMap(([loc, rows]) =>
            rows.map((r, i) => (
              <tr key={`${loc}-${r.productId}`}>
                <td>{i === 0 ? <b>{locationName(loc)}</b> : null}</td>
                <td>{r.description}</td>
                <td className={`num${r.quantity < 0 ? ' bad-text' : ''}`}>{r.quantity}</td>
              </tr>
            )),
          )}
        </tbody>
      </table>
    </div>
  );
}

function Accounts({ items }: { items: DistributorAccount[] }) {
  if (items.length === 0) return <p className="muted small">No distributor yet. Add the account you buy tires on.</p>;
  return (
    <div className="card">
      {items.map((a) => (
        <div key={a.id} style={{ padding: '6px 0' }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <b>{a.name}</b>
            {a.isDefault && <span className="badge ok">Default</span>}
          </div>
          <div className="muted small">
            Account {a.accountRef} · {a.settings.autoOrder ? 'orders automatically' : 'orders by hand'} · confirm {a.settings.confirmLeadHours} h ahead · in the hub {a.settings.receiveLeadHours} h ahead
          </div>
        </div>
      ))}
    </div>
  );
}

function Locations({ items }: { items: StockLocation[] }) {
  const own = items.filter((l) => l.kind === 'hub' || l.kind === 'van');
  if (own.length === 0) return <p className="muted small">No hub yet. Add the place tires are delivered to.</p>;
  return (
    <div className="card">
      {own.map((l) => (
        <div key={l.id} className="row" style={{ justifyContent: 'space-between', padding: '6px 0' }}>
          <span><b>{l.name}</b> <span className="muted small">{l.kind === 'hub' ? 'Hub' : 'Van stock'}</span></span>
          {l.isDefaultHub && <span className="badge ok">Deliveries</span>}
        </div>
      ))}
    </div>
  );
}

function NewAccount({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [ref, setRef] = useState('');
  const [auto, setAuto] = useState(true);
  const [confirmLead, setConfirmLead] = useState('24');
  const [receiveLead, setReceiveLead] = useState('3');
  const save = useSave('createDistributorAccount');
  return (
    <form className="form card" onSubmit={async (e) => {
      e.preventDefault();
      const body = { distributorKey: 'manual', name: name.trim(), accountRef: ref.trim(), isDefault: true, settings: { autoOrder: auto, confirmLeadHours: Number(confirmLead), receiveLeadHours: Number(receiveLead) } };
      if (await save.run({ body })) {
        toast('Distributor added.');
        onDone();
      }
    }}>
      <h3>New distributor account</h3>
      <label className="field">Distributor<input className="input" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="ATD, Tire Hub, US AutoForce…" /></label>
      <label className="field">Your account number<input className="input" required maxLength={60} value={ref} onChange={(e) => setRef(e.target.value)} /></label>
      <div className="two">
        <label className="field">Confirmed by (hours before)<input className="input" type="number" min={1} max={168} value={confirmLead} onChange={(e) => setConfirmLead(e.target.value)} /></label>
        <label className="field">In the hub by (hours before)<input className="input" type="number" min={0} max={72} value={receiveLead} onChange={(e) => setReceiveLead(e.target.value)} /></label>
      </div>
      <label className="check"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Order a job’s tires as soon as it is booked</label>
      <p className="muted small">You place each order on the distributor’s own site, then record its order number here.</p>
      {save.error && <p className="error">{save.error}</p>}
      <div className="row"><button className="btn primary" disabled={save.busy}>Add</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function NewLocation({ hasHub, onDone, onCancel }: { hasHub: boolean; onDone: () => void; onCancel: () => void }) {
  const { client } = useConsole();
  const vans = useLoad(() => client.call('listVans', {}).then((r) => r.items.filter((v) => v.status === 'active')), []);
  const [kind, setKind] = useState<'hub' | 'van'>(hasHub ? 'van' : 'hub');
  const [name, setName] = useState('');
  const [vanId, setVanId] = useState('');
  const save = useSave('createStockLocation');
  return (
    <form className="form card" onSubmit={async (e) => {
      e.preventDefault();
      const van = vans.data?.find((v) => v.id === vanId);
      const body = kind === 'hub' ? { kind, name: name.trim() || 'Hub', isDefaultHub: !hasHub } : { kind, name: van?.name ?? 'Van', vanId, isDefaultHub: false };
      if (await save.run({ body })) {
        toast('Stock location added.');
        onDone();
      }
    }}>
      <h3>New stock location</h3>
      <label className="field">Kind<select className="input" value={kind} onChange={(e) => setKind(e.target.value as 'hub' | 'van')}><option value="hub">A hub (warehouse, shop)</option><option value="van">A van’s own stock</option></select></label>
      {kind === 'hub' ? (
        <label className="field">Name<input className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Main hub" /></label>
      ) : (
        <label className="field">Van<select className="input" required value={vanId} onChange={(e) => setVanId(e.target.value)}><option value="">Choose a van</option>{(vans.data ?? []).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
      )}
      {kind === 'hub' && !hasHub && <p className="muted small">Ordered tires are delivered here.</p>}
      {save.error && <p className="error">{save.error}</p>}
      <div className="row"><button className="btn primary" disabled={save.busy || (kind === 'van' && !vanId)}>Add</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function OrderPanel({ order, locationName, when, onClose, onOpenJob, onChanged }: {
  order: SupplierOrder;
  locationName: (id: string) => string;
  when: (iso: string | null) => string;
  onClose: () => void;
  onOpenJob: (jobId: string) => void;
  onChanged: () => void;
}) {
  const { can } = useConsole();
  const [mode, setMode] = useState<null | 'confirm' | 'receive' | 'cancel'>(null);
  const isOpen = OPEN.includes(order.status);
  return (
    <Panel title="Tire order" onClose={onClose}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className={`badge ${statusOf(order).tone}`}>{statusOf(order).label}</span>
        {order.jobId && <button className="btn link small" onClick={() => onOpenJob(order.jobId!)}>Open the job</button>}
      </div>
      <table style={{ marginTop: 12 }}>
        <thead><tr><th>Tire</th><th className="num">Ordered</th><th className="num">Received</th><th className="num">Each</th></tr></thead>
        <tbody>
          {order.lines.map((l) => (
            <tr key={l.id}><td>{l.description}</td><td className="num">{l.quantity}</td><td className="num">{l.receivedQuantity}</td><td className="num">{l.unitCostCents ? money(l.unitCostCents, order.currency) : '—'}</td></tr>
          ))}
        </tbody>
      </table>
      <dl className="facts">
        <dt>Distributor order</dt><dd>{order.externalRef ?? 'Not recorded yet'}</dd>
        <dt>Deliver to</dt><dd>{locationName(order.deliverToLocationId)}</dd>
        {order.promisedAt && <><dt>Promised</dt><dd>{when(order.promisedAt)}</dd></>}
        {isOpen && <><dt>Confirm by</dt><dd>{when(order.confirmBy)}</dd><dt>In the hub by</dt><dd>{when(order.receiveBy)}</dd></>}
      </dl>
      {order.lateAt && isOpen && <p className="banner bad">A deadline passed. The job has a “tires late” exception until the tires arrive or the job moves.</p>}

      {mode === 'confirm' && <Confirm order={order} onDone={() => { setMode(null); onChanged(); }} onCancel={() => setMode(null)} />}
      {mode === 'receive' && <Receive order={order} onDone={() => { setMode(null); onChanged(); }} onCancel={() => setMode(null)} />}
      {mode === 'cancel' && <CancelOrder order={order} onDone={() => { setMode(null); onChanged(); onClose(); }} onCancel={() => setMode(null)} />}
      {mode === null && isOpen && (
        <div className="row" style={{ marginTop: 12 }}>
          {(order.status === 'draft' || order.status === 'placed') && can('supply.order') && <button className="btn primary" onClick={() => setMode('confirm')}>{order.externalRef ? 'Confirm the order' : 'Record the distributor’s order'}</button>}
          {(order.status === 'confirmed' || order.status === 'shipped' || order.status === 'placed') && can('supply.receive') && <button className={`btn${order.status === 'placed' ? '' : ' primary'}`} onClick={() => setMode('receive')}>Receive tires</button>}
          {can('supply.order') && <button className="btn link danger" onClick={() => setMode('cancel')}>Cancel order</button>}
        </div>
      )}
    </Panel>
  );
}

function Confirm({ order, onDone, onCancel }: { order: SupplierOrder; onDone: () => void; onCancel: () => void }) {
  const { org } = useConsole();
  const [ref, setRef] = useState('');
  const [promised, setPromised] = useState('');
  const [costs, setCosts] = useState<Record<string, string>>(() => Object.fromEntries(order.lines.map((l) => [l.productId, l.unitCostCents ? (l.unitCostCents / 100).toFixed(2) : ''])));
  const save = useSave('confirmSupplierOrder');
  return (
    <form className="form card" style={{ marginTop: 12 }} onSubmit={async (e) => {
      e.preventDefault();
      const unitCosts = Object.entries(costs).filter(([, v]) => v.trim() !== '').map(([productId, v]) => ({ productId, unitCostCents: Math.round(Number(v) * 100) }));
      const body = { version: order.version, externalRef: ref.trim(), unitCosts, ...(promised ? { promisedAt: zonedToUtc(promised, org.timeZone) } : {}) };
      if (await save.run({ params: { orderId: order.id }, body })) {
        toast('Order recorded.');
        onDone();
      }
    }}>
      <h3>The distributor’s order</h3>
      <label className="field">Their order number<input className="input" required maxLength={80} value={ref} onChange={(e) => setRef(e.target.value)} autoFocus /></label>
      <label className="field">Promised delivery (optional)<input className="input" type="datetime-local" value={promised} onChange={(e) => setPromised(e.target.value)} /></label>
      {order.lines.map((l) => (
        <label key={l.productId} className="field">Cost each: {l.description}<input className="input" inputMode="decimal" pattern="\d+(\.\d{1,2})?" value={costs[l.productId] ?? ''} onChange={(e) => setCosts({ ...costs, [l.productId]: e.target.value })} placeholder="0.00" /></label>
      ))}
      {save.error && <p className="error">{save.error}</p>}
      <div className="row"><button className="btn primary" disabled={save.busy}>Save</button><button type="button" className="btn" onClick={onCancel}>Back</button></div>
    </form>
  );
}

function Receive({ order, onDone, onCancel }: { order: SupplierOrder; onDone: () => void; onCancel: () => void }) {
  const [qty, setQty] = useState<Record<string, number>>(() => Object.fromEntries(order.lines.map((l) => [l.productId, Math.max(0, l.quantity - l.receivedQuantity)])));
  const [scan, setScan] = useState('');
  const [scanned, setScanned] = useState<Record<string, number>>({});
  const save = useSave('receiveSupplierOrder');
  const items = [
    ...Object.entries(qty).filter(([, n]) => n > 0).map(([productId, quantity]) => ({ productId, quantity })),
    ...Object.entries(scanned).map(([upc, quantity]) => ({ upc, quantity })),
  ];
  return (
    <form className="form card" style={{ marginTop: 12 }} onSubmit={async (e) => {
      e.preventDefault();
      if (await save.run({ params: { orderId: order.id }, body: { items } })) {
        toast('Tires received at the hub.');
        onDone();
      }
    }}>
      <h3>What arrived</h3>
      {order.lines.map((l) => (
        <label key={l.productId} className="field">{l.description} <span className="muted small">({l.receivedQuantity} of {l.quantity} received so far)</span>
          <input className="input" type="number" min={0} max={50} value={qty[l.productId] ?? 0} onChange={(e) => setQty({ ...qty, [l.productId]: Math.max(0, Number(e.target.value)) })} />
        </label>
      ))}
      <label className="field">Or scan barcodes
        <input className="input" inputMode="numeric" value={scan} placeholder="Scan or type a UPC, then Enter" onChange={(e) => setScan(e.target.value.replace(/\D/g, ''))} onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          if (/^\d{8,14}$/.test(scan)) {
            setScanned({ ...scanned, [scan]: (scanned[scan] ?? 0) + 1 });
            setScan('');
          }
        }} />
      </label>
      {Object.keys(scanned).length > 0 && <p className="muted small">Scanned: {Object.entries(scanned).map(([u, n]) => `${u} × ${n}`).join(', ')}</p>}
      {save.code === 'supply.unknown_upc' && <p className="muted small">That barcode is not in the catalog: count the tire above instead.</p>}
      {save.error && <p className="error">{save.error}</p>}
      <div className="row"><button className="btn primary" disabled={save.busy || items.length === 0}>Receive</button><button type="button" className="btn" onClick={onCancel}>Back</button></div>
    </form>
  );
}

function CancelOrder({ order, onDone, onCancel }: { order: SupplierOrder; onDone: () => void; onCancel: () => void }) {
  const save = useSave('cancelSupplierOrder');
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <p style={{ marginTop: 0 }}>Cancel this order here{order.externalRef ? ` and with the distributor (order ${order.externalRef})` : ''}? {order.jobId ? 'The job will need its tires ordered again.' : ''}</p>
      {save.error && <p className="error">{save.error}</p>}
      <div className="row">
        <button className="btn danger" disabled={save.busy} onClick={async () => { if (await save.run({ params: { orderId: order.id }, body: { version: order.version } })) { toast('Order cancelled.'); onDone(); } }}>Cancel order</button>
        <button className="btn" onClick={onCancel}>Keep it</button>
      </div>
    </div>
  );
}

function LoadVan({ locations, onHand, onClose, onDone }: { locations: StockLocation[]; onHand: Array<{ locationId: string; productId: string; description: string; quantity: number }>; onClose: () => void; onDone: () => void }) {
  const hubs = locations.filter((l) => l.kind === 'hub');
  const vans = locations.filter((l) => l.kind === 'van');
  const [from, setFrom] = useState(hubs.find((h) => h.isDefaultHub)?.id ?? hubs[0]?.id ?? '');
  const [to, setTo] = useState(vans[0]?.id ?? '');
  const [qty, setQty] = useState<Record<string, number>>({});
  const save = useSave('loadStock');
  const available = onHand.filter((i) => i.locationId === from && i.quantity > 0);
  const items = Object.entries(qty).filter(([, n]) => n > 0).map(([productId, quantity]) => ({ productId, quantity }));
  return (
    <Panel title="Load a van" onClose={onClose}>
      {hubs.length === 0 || vans.length === 0 ? (
        <p className="muted">Add a hub and a van’s stock location first (Stock locations, on the right).</p>
      ) : (
        <form className="form" onSubmit={async (e) => {
          e.preventDefault();
          const out = await save.run({ body: { fromLocationId: from, toLocationId: to, items } });
          if (out) {
            toast(`Loaded ${out.units} tire${out.units === 1 ? '' : 's'}.`);
            onDone();
          }
        }}>
          <div className="two">
            <label className="field">From<select className="input" value={from} onChange={(e) => { setFrom(e.target.value); setQty({}); }}>{hubs.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}</select></label>
            <label className="field">Onto<select className="input" value={to} onChange={(e) => setTo(e.target.value)}>{vans.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
          </div>
          {available.length === 0 && <p className="muted">Nothing in stock there.</p>}
          {available.map((i) => (
            <label key={i.productId} className="field">{i.description} <span className="muted small">({i.quantity} there)</span>
              <input className="input" type="number" min={0} max={Math.min(50, i.quantity)} value={qty[i.productId] ?? 0} onChange={(e) => setQty({ ...qty, [i.productId]: Math.min(i.quantity, Math.max(0, Number(e.target.value))) })} />
            </label>
          ))}
          {save.error && <p className="error">{save.error}</p>}
          <div className="row"><button className="btn primary" disabled={save.busy || items.length === 0}>Load</button><button type="button" className="btn" onClick={onClose}>Cancel</button></div>
        </form>
      )}
    </Panel>
  );
}
