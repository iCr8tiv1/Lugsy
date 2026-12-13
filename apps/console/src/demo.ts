import { STANDARD_CHECKLIST } from '@lugsy/contracts/light';
import type { Board, Customer, Job, RuleSet, RuleSetVersion, Suggestion, DistributorAccount, StockLocation, SupplierOrder, JobException, Payment, TireOffer } from '@lugsy/contracts';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';

/*
 * Demo mode: a pretend LUGSY company in the page, so the console can be tried without an account.
 * Made-up people and customers; changes last until the page reloads. It follows the API's shapes and
 * the main rules (versions, who can be assigned, reasons for holds and cancellations).
 */

const ORG = '0190f3c4-0000-7000-8000-00000000c0e0';
const ME = '0190f3c4-0000-7000-8000-00000000c0e1';
const uid = (n: number) => `0190f3c4-0000-7000-8000-${String(n).padStart(12, '0')}`;
let seq = 5000;
const next = () => uid((seq += 1));
const fail = (status: number, code: string, title: string, detail?: string) => new LugsyApiError(status, { type: 'about:blank', status, code, title, ...(detail ? { detail } : {}) } as never);

export function createDemoClient(o: { today: string; timeZone: string }): LugsyClient {
  const at = (h: number, m = 0, dayOffset = 0) => {
    const d = new Date(`${o.today}T00:00:00`);
    d.setDate(d.getDate() + dayOffset);
    d.setHours(h, m, 0, 0);
    return d.toISOString();
  };
  const techs = [
    { userId: uid(11), name: 'Jordan Kim', van: { id: uid(21), name: 'Van 01' }, home: { lat: 27.96, lng: -82.46 } },
    { userId: uid(12), name: 'Priya Shah', van: { id: uid(22), name: 'Van 02' }, home: { lat: 27.9, lng: -82.35 } },
    { userId: uid(13), name: 'Dana Moore', van: { id: uid(23), name: 'Van 03' }, home: { lat: 27.86, lng: -82.52 } },
  ];
  const members = [
    { userId: ME, name: 'Sam Ortiz', email: 'sam@baytire.example', roleKeys: ['owner'], status: 'active' as const, version: 1, joinedAt: at(9, 0, -90) },
    ...techs.map((t, i) => ({ userId: t.userId, name: t.name, email: `${t.name.split(' ')[0]!.toLowerCase()}@baytire.example`, roleKeys: ['technician'], status: 'active' as const, version: 1, joinedAt: at(9, 0, -60 + i) })),
    { userId: uid(14), name: 'Riley Chen', email: 'riley@baytire.example', roleKeys: ['dispatcher'], status: 'active' as const, version: 1, joinedAt: at(9, 0, -30) },
  ];
  const names = ['Maria Lopez', 'James Carter', 'Aisha Patel', 'Daniel Kim', 'Rachel Nguyen', 'Omar Haddad', 'Grace Lee', 'Tom Becker', 'Lucia Romero', 'Ben Walsh', 'Nina Park', 'Chris Ford'];
  const cars = [['Toyota', 'RAV4', '225/65R17'], ['Ford', 'F-150', '275/55R20'], ['Honda', 'Civic', '235/40R18'], ['Tesla', 'Model 3', '235/45R18'], ['Chevrolet', 'Silverado', '265/70R17'], ['Subaru', 'Outback', '225/60R18']] as const;
  const cities = ['Tampa', 'Brandon', 'Riverview', 'Apollo Beach', 'Valrico', 'Temple Terrace'];
  const customers: Array<Customer & { vehicles: Array<{ id: string; year: number; make: string; model: string; size: string }>; city: string; point: { lat: number; lng: number }; street: string }> = names.map((name, i) => ({
    id: uid(100 + i), name, email: `${name.split(' ')[0]!.toLowerCase()}@mail.example`, phone: `+1813555${String(1000 + i * 37).slice(-4)}`,
    marketingOk: i % 3 === 0, textsOk: i % 2 === 0, version: 1, createdAt: at(10, 0, -40 + i), updatedAt: at(10, 0, -40 + i), erasedAt: null,
    vehicles: [{ id: uid(200 + i), year: 2016 + (i % 8), make: cars[i % cars.length]![0], model: cars[i % cars.length]![1], size: cars[i % cars.length]![2] }],
    city: cities[i % cities.length]!, point: { lat: 27.82 + ((i * 37) % 17) / 100, lng: -82.58 + ((i * 53) % 29) / 100 }, street: `${1200 + i * 41} ${['Bay', 'Oak', 'Palm', 'Lake', 'Pine'][i % 5]} St`,
  }));
  /** A demo customer as the API returns it: the customer's own fields only. */
  const plain = (c: (typeof customers)[number]): Customer => ({
    id: c.id, name: c.name, email: c.email, phone: c.phone, marketingOk: c.marketingOk, textsOk: c.textsOk,
    version: c.version, createdAt: c.createdAt, updatedAt: c.updatedAt, erasedAt: c.erasedAt,
  });
  const ruleSet: RuleSet = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14, checklist: { steps: STANDARD_CHECKLIST.steps.map((s) => ({ ...s })) } };
  const versions: RuleSetVersion[] = [{ id: uid(301), number: 3, status: 'published', rules: ruleSet, publishedAt: at(9, 0, -10), version: 2, createdAt: at(9, 0, -12) }];

  type DemoJob = Job & { customer: (typeof customers)[number]; van: string | null; exceptions: string[] };
  const lines = (c: (typeof customers)[number], count: number): Job['lines'] => [
    { kind: 'tire', code: 'tire', description: `Tire ${c.vehicles[0]!.size}`, quantity: count, unitCents: 15900, totalCents: 15900 * count, tireProductId: null },
    { kind: 'service', code: 'install', description: 'Mount and balance', quantity: count, unitCents: 3000, totalCents: 3000 * count, tireProductId: null },
    { kind: 'fee', code: 'mobile', description: 'Mobile service', quantity: 1, unitCents: 2900, totalCents: 2900, tireProductId: null },
  ];
  const plan: Array<[number, number, string, number, string[]]> = [
    // customer, tech, status, start hour, exceptions
    [0, 0, 'installed', 8, []], [1, 0, 'on_site', 10, ['running_late']], [2, 0, 'assigned', 12, []], [3, 0, 'assigned', 14, []],
    [4, 1, 'paid', 8, []], [5, 1, 'en_route', 10, []], [6, 1, 'tires_ordered', 13, ['tires_late']],
    [7, 2, 'en_route', 9, []], [8, 2, 'assigned', 11, []], [9, 2, 'assigned', 15, []],
  ];
  const jobs: DemoJob[] = plan.map(([ci, ti, status, h, exceptions], i) => {
    const c = customers[ci]!;
    const count = i % 4 === 2 ? 2 : 4;
    const l = lines(c, count);
    return {
      id: uid(400 + i), status: status as Job['status'], customerId: c.id, vehicleId: c.vehicles[0]!.id, locationId: uid(500 + ci), quoteId: uid(600 + i),
      window: { start: at(h), end: at(h + 2) }, assignedUserId: techs[ti]!.userId, currency: 'USD', totalCents: l.reduce((n, x) => n + x.totalCents, 0), lines: l,
      nextStatuses: [], version: 3, createdAt: at(9, 0, -3), updatedAt: at(9, 0, -1), customer: c, van: techs[ti]!.van.id, exceptions,
    };
  });
  for (const [ci, h] of [[10, 13], [11, 16]] as const) {
    const c = customers[ci]!;
    const l = lines(c, 4);
    jobs.push({ id: next(), status: 'booked', customerId: c.id, vehicleId: c.vehicles[0]!.id, locationId: uid(500 + ci), quoteId: next(), window: { start: at(h), end: at(h + 2) }, assignedUserId: null, currency: 'USD', totalCents: l.reduce((n, x) => n + x.totalCents, 0), lines: l, nextStatuses: [], version: 1, createdAt: at(8), updatedAt: at(8), customer: c, van: null, exceptions: [] });
  }
  const invitations = [{ id: uid(700), email: 'alex.new@mail.example', roleKeys: ['technician'], status: 'pending' as const, expired: false, expiresAt: at(9, 0, 6), createdAt: at(9, 0, -1) }];
  const messages = new Map<string, Array<{ id: string; kind: string; channel: 'email' | 'sms'; status: 'sent' | 'failed' | 'skipped'; skipReason: string | null; errorCode: string | null; createdAt: string }>>();
  const vans = techs.map((t, i) => ({ id: t.van.id, name: t.van.name, capabilities: { maxRimIn: 22 }, home: t.home, status: 'active' as const, version: 1, createdAt: at(9, 0, -100 + i) }));
  const shifts = techs.map((t) => ({ id: next(), userId: t.userId, vanId: t.van.id, start: at(7, 30), end: at(17, 30), clockInAt: at(7, 32), clockOutAt: null, cancelledAt: null, version: 2, createdAt: at(9, 0, -5) }));
  let planNumber = 0;

  const NEXT: Record<string, string[]> = {
    booked: ['on_hold', 'cancelled'], tires_ordered: ['on_hold', 'cancelled'], tires_received: ['on_hold', 'cancelled'], assigned: ['en_route', 'on_hold', 'cancelled'],
    en_route: ['on_site', 'on_hold'], on_site: ['installed', 'failed'], on_hold: ['cancelled'], installed: ['paid'], paid: ['closed'],
  };
  const out = (j: DemoJob): Job => ({ ...j, nextStatuses: (NEXT[j.status] ?? []) as Job['status'][], customer: undefined, van: undefined, exceptions: undefined } as unknown as Job);
  const job = (id: string) => {
    const j = jobs.find((x) => x.id === id);
    if (!j) throw fail(404, 'job.not_found', 'Job not found');
    return j;
  };
  const checkVersion = (current: number, sent: number, what = 'job') => {
    if (current !== sent) throw fail(409, `${what}.version_conflict`, `Someone else changed this ${what}`, `Current version is ${current}. Reload and try again.`);
  };
  const record = (jobId: string, kind: string, c: Customer) => {
    const list = messages.get(jobId) ?? [];
    const now = new Date().toISOString();
    list.push({ id: next(), kind, channel: 'email', status: c.email ? 'sent' : 'skipped', skipReason: c.email ? null : 'no_address', errorCode: null, createdAt: now });
    list.push({ id: next(), kind, channel: 'sms', status: c.textsOk ? 'sent' : 'skipped', skipReason: c.textsOk ? null : 'no_consent', errorCode: null, createdAt: now });
    messages.set(jobId, list);
  };
  for (const j of jobs) {
    record(j.id, 'booking_confirmed', j.customer);
    if (['en_route', 'on_site', 'installed'].includes(j.status)) record(j.id, 'on_the_way', j.customer);
    if (j.status === 'installed') record(j.id, 'job_done', j.customer);
  }

  const board = (date: string): Board => {
    const day = jobs.filter((j) => new Date(j.window.start).toDateString() === new Date(`${date}T12:00:00`).toDateString());
    const routed = day.filter((j) => j.assignedUserId);
    return {
      date,
      timeZone: o.timeZone,
      plan: planNumber || date === o.today ? { id: uid(800), number: Math.max(planNumber, 1), builtAt: at(18, 0, -1), engineVersion: 'dispatch-engine@1.0.0', trigger: planNumber ? 'manual' : 'scheduled', assignedCount: routed.length } : null,
      routes: techs.map((t, ti) => {
        const mine = routed.filter((j) => j.assignedUserId === t.userId).sort((a, b) => a.window.start.localeCompare(b.window.start));
        return {
          routeId: uid(900 + ti), shiftId: shifts[ti]!.id, technician: { userId: t.userId, name: t.name }, van: t.van, shift: { start: at(7, 30), end: at(17, 30) }, driveMinutes: 40 + mine.length * 18,
          stops: mine.map((j, i) => ({
            jobId: j.id, sequence: i + 1, eta: new Date(Date.parse(j.window.start) + (j.exceptions.includes('running_late') ? 140 : 20) * 60_000).toISOString(),
            departAt: new Date(Date.parse(j.window.start) + 80 * 60_000).toISOString(), late: j.exceptions.includes('running_late') && !['installed', 'on_site'].includes(j.status) ? true : false,
            window: j.window, status: j.status, assignedUserId: j.assignedUserId, city: j.customer.city, point: j.customer.point, waitingForTires: j.status === 'tires_ordered', exceptions: j.exceptions,
          })),
        };
      }).filter((r) => r.stops.length > 0),
      unplaced: day.filter((j) => !j.assignedUserId && j.status === 'booked').slice(0, 1).map((j) => ({ jobId: j.id, reason: 'no_room' as const, window: j.window, status: j.status })),
      notPlanned: day.filter((j) => !j.assignedUserId && j.status === 'booked').slice(1).map((j) => ({ jobId: j.id, window: j.window, status: j.status })),
    };
  };

  const preview = (r: RuleSet, samples: Array<{ label: string; tirePriceCents: number; tireCount: number }>) => ({
    engineVersion: 'quote-engine@demo',
    currency: r.currency,
    results: samples.map((s) => {
      const tires = s.tirePriceCents * s.tireCount;
      const services = (r.installCentsPerTire + r.valveCentsPerTire + r.disposalCentsPerTire) * s.tireCount + r.mobileFeeCents;
      const tax = Math.round(((tires + r.valveCentsPerTire * s.tireCount) * r.taxBasisPoints) / 10_000);
      return { label: s.label, lines: [], subtotalCents: tires + services, taxCents: tax, totalCents: tires + services + tax };
    }),
  });

  const addedLocations = new Map<string, Array<{ id: string; customerId: string; label: string | null; address: { line1: string; line2?: string; city: string; region: string; postalCode: string; country: string }; lat: number; lng: number; h3r9: string; siteNotes: string | null; version: number; createdAt: string }>>();
  const quotes = new Map<string, { id: string; customerId: string; vehicleId: string | null; status: 'open' | 'accepted'; currency: 'USD'; lines: Array<{ kind: 'tire' | 'service' | 'fee' | 'tax'; code: string; description: string; quantity: number; unitCents: number; totalCents: number; tireProductId: string | null }>; subtotalCents: number; taxCents: number; totalCents: number; expiresAt: string; pricedWith: { ruleSetId: string; ruleSetNumber: number; engineVersion: string }; version: number; createdAt: string }>();

  const handlers: Record<string, (i: { params?: Record<string, string>; query?: Record<string, unknown>; body?: Record<string, unknown> }) => unknown> = {
    getMe: () => ({ user: { id: ME, email: 'sam@baytire.example', displayName: 'Sam Ortiz' }, organizations: [{ id: ORG, name: 'Bay Tire Co (demo)', kind: 'fleet_operator', roles: ['owner'], planKey: 'fleet', timeZone: o.timeZone, currency: 'USD', flags: ['console', 'booking_site', 'intel_suggestions'] }] }),
    listRoles: () => ({ items: [
      { key: 'owner', name: 'Owner', standard: true, permissions: ['org.manage', 'members.manage', 'customers.read', 'customers.manage', 'customers.erase', 'quotes.create', 'pricing.preview', 'pricing.publish', 'jobs.read', 'jobs.book', 'jobs.assign', 'jobs.work', 'jobs.manage', 'jobs.close', 'dispatch.view', 'dispatch.manage', 'vans.manage', 'supply.read', 'supply.order', 'supply.receive', 'money.read', 'money.capture', 'money.refund', 'intel.read'] },
      { key: 'dispatcher', name: 'Dispatcher', standard: true, permissions: ['customers.read', 'customers.manage', 'quotes.create', 'jobs.read', 'jobs.book', 'jobs.assign', 'jobs.manage', 'dispatch.view', 'dispatch.manage', 'intel.read'] },
      { key: 'technician', name: 'Technician', standard: true, permissions: ['jobs.read', 'jobs.work', 'supply.read', 'supply.receive', 'money.capture'] },
      { key: 'bookkeeper', name: 'Bookkeeper', standard: true, permissions: ['customers.read', 'jobs.read', 'money.read', 'money.refund'] },
    ] }),
    getBoard: ({ query }) => board(String(query!.date)),
    buildPlan: ({ body }) => {
      planNumber = Math.max(planNumber, 1) + 1;
      for (const j of jobs.filter((x) => !x.assignedUserId && x.status === 'booked').slice(0, 1)) {
        j.assignedUserId = techs[2]!.userId;
        j.status = 'assigned';
        j.version += 1;
      }
      return board(String(body!.date));
    },
    listJobs: ({ query }) => {
      const from = query?.from ? Date.parse(String(query.from)) : 0;
      const to = query?.to ? Date.parse(String(query.to)) : Infinity;
      const items = jobs
        .filter((j) => Date.parse(j.window.start) >= from && Date.parse(j.window.start) < to)
        .filter((j) => !query?.status || j.status === query.status)
        .filter((j) => query?.assignedTo !== 'none' || !j.assignedUserId)
        .sort((a, b) => a.window.start.localeCompare(b.window.start))
        .map((j) => ({
          ...out(j),
          customerName: j.customer.name,
          city: addedLocations.get(j.customer.id)?.find((l) => l.id === j.locationId)?.address.city ?? j.customer.city,
          assigneeName: members.find((m) => m.userId === j.assignedUserId)?.name ?? null,
        }));
      return { items, nextCursor: null };
    },
    getJob: ({ params }) => out(job(params!.jobId!)),
    getJobSite: ({ params }) => {
      const j = job(params!.jobId!);
      const c = j.customer;
      // The vehicle and address actually booked: one added on a phone booking, or the customer's own.
      const v = c.vehicles.find((x) => x.id === j.vehicleId) ?? c.vehicles[0]!;
      const added = addedLocations.get(c.id)?.find((l) => l.id === j.locationId);
      return {
        customer: { id: c.id, name: c.name, phone: c.phone, erased: false },
        vehicle: { id: v.id, year: v.year || null, make: v.make || null, model: v.model || null, trim: null, plate: added ? null : `BAY ${String(1000 + jobs.indexOf(j) * 13).slice(-4)}`, frontTireSize: v.size || null, rearTireSize: v.size || null },
        location: added
          ? { id: added.id, label: added.label, address: added.address, lat: added.lat, lng: added.lng, siteNotes: added.siteNotes }
          : { id: j.locationId, label: null, address: { line1: c.street, city: c.city, region: 'FL', postalCode: '33611', country: 'US' }, lat: c.point.lat, lng: c.point.lng, siteNotes: null },
      };
    },
    listJobMessages: ({ params }) => ({ items: messages.get(params!.jobId!) ?? [] }),
    getJobCandidates: ({ params }) => {
      const j = job(params!.jobId!);
      return { items: techs.map((t, i) => ({ userId: t.userId, name: t.name, available: i !== 1 || j.assignedUserId === t.userId, reason: i === 1 && j.assignedUserId !== t.userId ? 'busy' : null, shiftId: shifts[i]!.id, vanId: t.van.id, busyWith: [], current: j.assignedUserId === t.userId })) };
    },
    assignJob: ({ params, body }) => {
      const j = job(params!.jobId!);
      checkVersion(j.version, Number(body!.version));
      j.assignedUserId = String(body!.userId);
      if (['booked', 'tires_received'].includes(j.status)) j.status = 'assigned';
      j.version += 1;
      return out(j);
    },
    rescheduleJob: ({ params, body }) => {
      const j = job(params!.jobId!);
      checkVersion(j.version, Number(body!.version));
      j.window = body!.window as Job['window'];
      j.version += 1;
      record(j.id, 'booking_moved', j.customer);
      return out(j);
    },
    transitionJob: ({ params, body }) => {
      const j = job(params!.jobId!);
      checkVersion(j.version, Number(body!.version));
      const to = String(body!.to);
      if (!(NEXT[j.status] ?? []).includes(to)) throw fail(409, 'job.transition_not_allowed', `A job that is ${j.status} cannot become ${to}`);
      if (['on_hold', 'cancelled', 'failed'].includes(to) && !body!.reason) throw fail(422, 'request.invalid', 'Holding, cancelling or failing a job needs a reason');
      j.status = to as Job['status'];
      j.version += 1;
      if (to === 'cancelled') record(j.id, 'booking_cancelled', j.customer);
      return out(j);
    },
    listCustomers: ({ query }) => {
      const words = String(query?.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const items = customers.filter((c) => words.every((w) => [c.name, c.email ?? '', (c.phone ?? '').replace(/\D/g, '')].some((f) => f.toLowerCase().split(/[\s@.]+/).some((p) => p.startsWith(w)) || f.includes(w))));
      return { items: items.map(plain), nextCursor: null };
    },
    getCustomer: ({ params }) => {
      const c = customers.find((x) => x.id === params!.customerId);
      if (!c) throw fail(404, 'customer.not_found', 'Customer not found');
      const { vehicles, city, point, street } = c;
      return {
        ...plain(c),
        vehicles: vehicles.map((v) => ({ id: v.id, customerId: c.id, year: v.year, make: v.make, model: v.model, trim: null, vin: null, plate: null, plateRegion: null, frontTireSize: v.size, rearTireSize: v.size, version: 1, createdAt: c.createdAt })),
        locations: [
          ...(street === '—' ? [] : [{ id: uid(500 + customers.indexOf(c)), customerId: c.id, label: 'Home', address: { line1: street, city, region: 'FL', postalCode: '33611', country: 'US' }, lat: point.lat, lng: point.lng, h3r9: '8944c1a8c03ffff', siteNotes: null, version: 1, createdAt: c.createdAt }]),
          ...(addedLocations.get(c.id) ?? []),
        ],
      };
    },
    createCustomer: ({ body }) => {
      const b = body as { name: string; email?: string | null; phone?: string | null; marketingOk: boolean; textsOk?: boolean; allowDuplicate?: boolean };
      if (!b.allowDuplicate && customers.some((c) => (b.email && c.email === b.email.toLowerCase()) || (b.phone && c.phone === b.phone))) {
        throw fail(409, 'customer.possible_duplicate', 'A customer with this phone or email is already on file');
      }
      const now = new Date().toISOString();
      const c = { id: next(), name: b.name, email: b.email?.toLowerCase() ?? null, phone: b.phone ?? null, marketingOk: b.marketingOk, textsOk: !!b.textsOk && !!b.phone, version: 1, createdAt: now, updatedAt: now, erasedAt: null, vehicles: [], city: 'Tampa', point: { lat: 27.95, lng: -82.46 }, street: '—' };
      customers.unshift(c);
      return plain(c);
    },
    addVehicle: ({ params, body }) => {
      const c = customers.find((x) => x.id === params!.customerId);
      if (!c) throw fail(404, 'customer.not_found', 'Customer not found');
      const b = body as { year?: number; make?: string; model?: string; frontTireSize?: string };
      const v = { id: next(), year: b.year ?? 0, make: b.make ?? '', model: b.model ?? '', size: b.frontTireSize ?? '' };
      c.vehicles.push(v);
      return { id: v.id, customerId: c.id, year: b.year ?? null, make: b.make ?? null, model: b.model ?? null, trim: null, vin: null, plate: null, plateRegion: null, frontTireSize: b.frontTireSize ?? null, rearTireSize: null, version: 1, createdAt: new Date().toISOString() };
    },
    addLocation: ({ params, body }) => {
      const c = customers.find((x) => x.id === params!.customerId);
      if (!c) throw fail(404, 'customer.not_found', 'Customer not found');
      const b = body as { label?: string; address: { line1: string; line2?: string; city: string; region: string; postalCode: string; country: string }; lat?: number; lng?: number; siteNotes?: string };
      // Like the API with address lookup on: a point is found for a Tampa Bay ZIP, anything else is not found.
      if (b.lat === undefined && !/^33[56]\d\d$/.test(b.address.postalCode)) throw fail(422, 'address.not_found', 'We could not find that address');
      const loc = { id: next(), customerId: c.id, label: b.label ?? null, address: b.address, lat: b.lat ?? 27.95, lng: b.lng ?? -82.46, h3r9: '8944c1a8c03ffff', siteNotes: b.siteNotes ?? null, version: 1, createdAt: new Date().toISOString() };
      addedLocations.set(c.id, [...(addedLocations.get(c.id) ?? []), loc]);
      return loc;
    },
    createQuote: ({ body }) => {
      const b = body as { customerId: string; vehicleId?: string; tire: { description: string; unitPriceCents: number; productId?: string }; tireCount: number };
      const rules = versions.find((v) => v.status === 'published')?.rules;
      if (!rules) throw fail(409, 'pricing.no_published_price_list', 'Publish a price list first');
      const n = b.tireCount;
      const quoteLines = [
        { kind: 'tire' as const, code: 'tire', description: b.tire.description, quantity: n, unitCents: b.tire.unitPriceCents, totalCents: b.tire.unitPriceCents * n, tireProductId: b.tire.productId ?? null },
        { kind: 'service' as const, code: 'install', description: 'Mount and balance', quantity: n, unitCents: rules.installCentsPerTire, totalCents: rules.installCentsPerTire * n, tireProductId: null },
        { kind: 'service' as const, code: 'valve', description: 'New valve stems', quantity: n, unitCents: rules.valveCentsPerTire, totalCents: rules.valveCentsPerTire * n, tireProductId: null },
        { kind: 'fee' as const, code: 'disposal', description: 'Old tire disposal', quantity: n, unitCents: rules.disposalCentsPerTire, totalCents: rules.disposalCentsPerTire * n, tireProductId: null },
        { kind: 'fee' as const, code: 'mobile', description: 'Mobile service', quantity: 1, unitCents: rules.mobileFeeCents, totalCents: rules.mobileFeeCents, tireProductId: null },
      ];
      const subtotal = quoteLines.reduce((t, l) => t + l.totalCents, 0);
      const tax = Math.round(((b.tire.unitPriceCents + rules.valveCentsPerTire) * n * rules.taxBasisPoints) / 10_000);
      const published = versions.find((v) => v.status === 'published')!;
      const q = {
        id: next(), customerId: b.customerId, vehicleId: b.vehicleId ?? null, status: 'open' as const, currency: 'USD' as const,
        lines: [...quoteLines, { kind: 'tax' as const, code: 'tax', description: 'Sales tax', quantity: 1, unitCents: tax, totalCents: tax, tireProductId: null }],
        subtotalCents: subtotal, taxCents: tax, totalCents: subtotal + tax, expiresAt: new Date(Date.now() + 14 * 86_400_000).toISOString(),
        pricedWith: { ruleSetId: published.id, ruleSetNumber: published.number, engineVersion: 'quote-engine@demo' }, version: 1, createdAt: new Date().toISOString(),
      };
      quotes.set(q.id, q);
      return q;
    },
    acceptQuote: ({ params, body }) => {
      const q = quotes.get(params!.quoteId!);
      if (!q) throw fail(404, 'quote.not_found', 'Quote not found');
      checkVersion(q.version, Number(body!.version), 'quote');
      Object.assign(q, { status: 'accepted', version: q.version + 1 });
      return q;
    },
    createJob: ({ body }) => {
      const b = body as { quoteId: string; locationId: string; window: { start: string; end: string } };
      const q = quotes.get(b.quoteId);
      if (!q) throw fail(404, 'quote.not_found', 'Quote not found');
      if (q.status !== 'accepted') throw fail(409, 'quote.not_accepted', 'Accept the quote first');
      if (jobs.some((j) => j.quoteId === q.id)) throw fail(409, 'job.quote_already_booked', 'That quote is already booked');
      if (Date.parse(b.window.end) <= Date.now()) throw fail(422, 'job.window_in_past', 'That window has already passed');
      const c = customers.find((x) => x.id === q.customerId)!;
      const now = new Date().toISOString();
      const j = { id: next(), status: 'booked' as Job['status'], customerId: c.id, vehicleId: q.vehicleId, locationId: b.locationId, quoteId: q.id, window: b.window, assignedUserId: null, currency: 'USD' as const, totalCents: q.totalCents, lines: q.lines.filter((l) => l.kind !== 'tax').concat(q.lines.filter((l) => l.kind === 'tax')), nextStatuses: [], version: 1, createdAt: now, updatedAt: now, customer: c, van: null, exceptions: [] as string[] };
      jobs.push(j as never);
      return out(j as never);
    },
    updateCustomer: ({ params, body }) => {
      const c = customers.find((x) => x.id === params!.customerId);
      if (!c) throw fail(404, 'customer.not_found', 'Customer not found');
      checkVersion(c.version, Number(body!.version), 'customer');
      Object.assign(c, Object.fromEntries(Object.entries(body!).filter(([k]) => ['name', 'email', 'phone', 'marketingOk', 'textsOk'].includes(k))));
      c.version += 1;
      return plain(c);
    },
    listMembers: () => ({ items: members }),
    listTechnicians: () => ({ items: [{ userId: ME, name: 'Sam Ortiz' }, ...techs.map((t) => ({ userId: t.userId, name: t.name }))] }),
    getMyAccess: () => {
      const owner = (handlers.listRoles!({}) as { items: Array<{ key: string; permissions: string[] }> }).items.find((r) => r.key === 'owner')!;
      return { orgId: ORG, roles: ['owner'], permissions: owner.permissions, features: ['dispatch_board', 'service_studio'], flags: ['console', 'booking_site', 'intel_suggestions'] };
    },
    listInvitations: () => ({ items: invitations }),
    createInvitation: ({ body }) => {
      const email = String(body!.email).toLowerCase();
      if (members.some((m) => m.email === email)) throw fail(409, 'invitation.already_member', 'That person is already on the team');
      if (invitations.some((i) => i.email === email && i.status === 'pending')) throw fail(409, 'invitation.already_invited', 'That person already has an invitation waiting');
      const inv = { id: next(), email, roleKeys: body!.roleKeys as string[], status: 'pending' as const, expired: false, expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), createdAt: new Date().toISOString() };
      invitations.unshift(inv);
      return inv;
    },
    revokeInvitation: ({ params }) => {
      const inv = invitations.find((i) => i.id === params!.invitationId);
      if (!inv) throw fail(404, 'invitation.not_found', 'Invitation not found');
      (inv as { status: string }).status = 'revoked';
      return inv;
    },
    listVans: () => ({ items: vans }),
    createVan: ({ body }) => {
      const v = { id: next(), name: String(body!.name), capabilities: body!.capabilities as { maxRimIn: number }, home: null as never, status: 'active' as const, version: 1, createdAt: new Date().toISOString() };
      vans.push(v);
      return v;
    },
    listShifts: ({ query }) => ({ items: shifts.filter((s) => Date.parse(s.start) >= Date.parse(String(query!.from)) && Date.parse(s.start) < Date.parse(String(query!.to))) }),
    createShift: ({ body }) => {
      const b = body as { userId: string; vanId?: string; start: string; end: string };
      if (shifts.some((s) => s.userId === b.userId && !s.cancelledAt && Date.parse(s.start) < Date.parse(b.end) && Date.parse(b.start) < Date.parse(s.end))) {
        throw fail(409, 'shift.overlaps', 'This technician already has a shift then');
      }
      const s = { id: next(), userId: b.userId, vanId: b.vanId ?? null, start: b.start, end: b.end, clockInAt: null, clockOutAt: null, cancelledAt: null, version: 1, createdAt: new Date().toISOString() };
      shifts.push(s as never);
      return s;
    },
    listRuleSets: () => ({ publishedId: versions.find((v) => v.status === 'published')?.id ?? null, items: versions }),
    previewRuleSet: ({ body }) => preview(body!.ruleSet as RuleSet, body!.samples as never),
    createDraftRuleSet: ({ body }) => {
      if (versions.some((v) => v.status === 'draft')) throw fail(409, 'pricing.draft_exists', 'There is already a draft');
      const v: RuleSetVersion = { id: next(), number: Math.max(...versions.map((x) => x.number)) + 1, status: 'draft', rules: body!.rules as RuleSet, publishedAt: null, version: 1, createdAt: new Date().toISOString() };
      versions.unshift(v);
      return v;
    },
    updateDraftRuleSet: ({ params, body }) => {
      const v = versions.find((x) => x.id === params!.ruleSetId && x.status === 'draft');
      if (!v) throw fail(404, 'pricing.not_found', 'Draft not found');
      checkVersion(v.version, Number(body!.version), 'draft');
      v.rules = body!.rules as RuleSet;
      v.version += 1;
      return v;
    },
    publishRuleSet: ({ params, body }) => {
      const v = versions.find((x) => x.id === params!.ruleSetId && x.status === 'draft');
      if (!v) throw fail(404, 'pricing.not_found', 'Draft not found');
      checkVersion(v.version, Number(body!.version), 'draft');
      for (const x of versions) if (x.status === 'published') x.status = 'retired';
      v.status = 'published';
      v.publishedAt = new Date().toISOString();
      v.version += 1;
      return v;
    },
  };
  for (const [name, fn] of Object.entries(extraHandlers)) handlers[name] = (i) => fn(i, { jobs, techs, vans, at, timeZone: o.timeZone });

  const client: LugsyClient = {
    withOrg: () => client,
    call: (async (operation: string, input: { params?: Record<string, string>; query?: Record<string, unknown>; body?: Record<string, unknown> }) => {
      await new Promise((r) => setTimeout(r, 120));
      const h = handlers[operation];
      if (!h) throw fail(501, 'demo.not_available', 'Not available in the demo');
      return structuredClone(h(input ?? {}));
    }) as LugsyClient['call'],
  };
  return client;
}

/** Handlers other parts of the demo add (Intelligence v0's suggestions). */
export const extraHandlers: Record<string, (i: { params?: Record<string, string>; query?: Record<string, unknown>; body?: Record<string, unknown> }, s: { jobs: Array<Job & { exceptions: string[] }>; techs: Array<{ userId: string; name: string }>; vans: Array<{ id: string; name: string }>; at: (h: number, m?: number, d?: number) => string; timeZone: string }) => unknown> = {};

// Intelligence v0 in the demo: two jobs likely late (one from the van's position, one knock-on) and two
// tires running low. Decisions remove them; "Check now" finds nothing new.
{
  type Input = Parameters<(typeof extraHandlers)[string]>[0];
  type State = Parameters<(typeof extraHandlers)[string]>[1];
  let items: Suggestion[] | null = null;
  const make = (s: State): Suggestion[] => {
    const active = s.jobs.filter((j) => j.status === 'en_route' || j.status === 'assigned').sort((a, b) => Date.parse(a.window.start) - Date.parse(b.window.start));
    const first = active.find((j) => j.status === 'en_route') ?? active[0];
    const second = first ? active.find((j) => j.assignedUserId === first.assignedUserId && Date.parse(j.window.start) > Date.parse(first.window.start)) : undefined;
    const base = { model: 'rules', modelVersion: 'intel-rules-1', createdAt: s.at(9, 40), updatedAt: s.at(9, 40), decidedAt: null, decidedBy: null, reason: null, version: 1, status: 'proposed' as const };
    const late = (j: Job, minutesLate: number, basis: 'live' | 'projected', n: number): Suggestion => ({
      ...base, id: `0190f3c4-0000-7000-8000-0000000009${String(n).padStart(2, '0')}`, kind: 'late_risk',
      detail: { kind: 'late_risk', jobId: j.id, technicianUserId: j.assignedUserId!, projectedArrival: new Date(Date.parse(j.window.end) + minutesLate * 60_000).toISOString(), windowEnd: j.window.end, minutesLate, basis },
    });
    const out: Suggestion[] = [];
    if (second) out.push(late(second, 35, 'projected', 1));
    if (first) out.push(late(first, 20, 'live', 2));
    out.push(
      { ...base, id: '0190f3c4-0000-7000-8000-000000000903', kind: 'reorder', detail: { kind: 'reorder', productId: '0190f3c4-0000-7000-8000-000000000a01', description: 'Michelin Defender2 225/65R17', freeOnHand: 3, onOrder: 0, usedFromStock: 16, perWeek: 4, daysOfCover: 5.2, quantity: 10 } },
      { ...base, id: '0190f3c4-0000-7000-8000-000000000904', kind: 'reorder', detail: { kind: 'reorder', productId: '0190f3c4-0000-7000-8000-000000000a02', description: 'Goodyear Wrangler 265/70R17', freeOnHand: 2, onOrder: 0, usedFromStock: 10, perWeek: 2.5, daysOfCover: 5.6, quantity: 6 } },
    );
    return out;
  };
  const all = (s: State) => (items ??= make(s));
  extraHandlers.listSuggestions = (i: Input, s: State) => ({ items: all(s).filter((x) => x.status === (i.query?.status ?? 'proposed')) });
  extraHandlers.refreshSuggestions = (_i: Input, s: State) => (all(s), { created: 0, updated: 0, expired: 0 });
  extraHandlers.decideSuggestion = (i: Input, s: State) => {
    const x = all(s).find((y) => y.id === i.params?.suggestionId);
    if (!x) throw fail(404, 'suggestion.not_found', 'Suggestion not found');
    if (x.status !== 'proposed') throw fail(409, 'suggestion.already_decided', 'Someone already decided this suggestion');
    if (x.version !== i.body?.version) throw fail(409, 'suggestion.version_conflict', 'This suggestion changed since you read it');
    Object.assign(x, { status: i.body?.decision === 'accept' ? 'accepted' : 'rejected', decidedAt: new Date().toISOString(), decidedBy: ME, reason: (i.body?.reason as string | undefined) ?? null, version: x.version + 1 });
    return x;
  };
}

// Tires in the demo: a distributor, a hub and each van's stock; orders for the jobs waiting on tires (one
// to record, one late, one to receive), stock in the hub, and the jobs' open exceptions. Each action
// follows the API's rules: only what was ordered can be received, and only from stock that is there.
{
  type Input = Parameters<(typeof extraHandlers)[string]>[0];
  type State = Parameters<(typeof extraHandlers)[string]>[1];
  type Order = SupplierOrder;
  const id = (n: number) => `0190f3c4-0000-7000-8000-00000000${String(n).padStart(4, '0')}`;
  let made: null | { accounts: DistributorAccount[]; locations: StockLocation[]; orders: Order[]; stock: Map<string, { locationId: string; productId: string; description: string; quantity: number }>; exceptions: JobException[] } = null;
  let n = 7000;
  const product = (description: string) => id(8000 + ([...description].reduce((a, c) => a + c.charCodeAt(0), 0) % 900));
  const world = (s: State) => {
    if (made) return made;
    const accounts: DistributorAccount[] = [{ id: id(6001), distributorKey: 'manual', name: 'ATD', accountRef: '40-118822', isDefault: true, active: true, settings: { autoOrder: true, confirmLeadHours: 24, receiveLeadHours: 3 }, version: 1 }];
    const hub: StockLocation = { id: id(6100), kind: 'hub', name: 'Main hub', vanId: null, isDefaultHub: true, version: 1 };
    const locations: StockLocation[] = [hub, ...s.vans.map((v, i) => ({ id: id(6101 + i), kind: 'van' as const, name: v.name, vanId: v.id, isDefaultHub: false, version: 1 }))];
    const waiting = s.jobs.filter((j) => j.status === 'tires_ordered' || j.status === 'booked');
    const orders: Order[] = waiting.slice(0, 3).map((j, i) => {
      const tire = j.lines.find((l) => l.kind === 'tire') ?? j.lines[0]!;
      const status = (['placed', 'placed', 'confirmed'] as const)[i]!;
      return {
        id: id(6200 + i), jobId: j.id, distributorAccountId: accounts[0]!.id, status, externalRef: status === 'confirmed' ? 'ATD-5521840' : i === 1 ? 'ATD-5521791' : null,
        deliverToLocationId: hub.id, promisedAt: status === 'confirmed' ? s.at(14, 0) : null,
        confirmBy: i === 1 ? s.at(8, 0) : s.at(17, 0, 1), receiveBy: s.at(9, 0, 1), lateAt: i === 1 ? s.at(8, 0) : null,
        totalCents: status === 'confirmed' ? tire.quantity * 11200 : 0, currency: 'USD',
        lines: [{ id: id(6300 + i), productId: product(tire.description), description: tire.description, quantity: tire.quantity, receivedQuantity: 0, unitCostCents: status === 'confirmed' ? 11200 : 0 }],
        version: 1, createdAt: s.at(9, 0, -1),
      };
    });
    const stock = new Map<string, { locationId: string; productId: string; description: string; quantity: number }>();
    for (const [description, quantity] of [['Michelin Defender2 225/65R17', 6], ['Goodyear Wrangler 265/70R17', 4]] as const) stock.set(`${hub.id}|${product(description)}`, { locationId: hub.id, productId: product(description), description, quantity });
    const exceptions: JobException[] = s.jobs.flatMap((j, ji) => j.exceptions.map((code, ci) => ({ id: id(6400 + ji * 10 + ci), jobId: j.id, code: code as JobException['code'], status: 'open' as const, details: {}, createdAt: s.at(9, 15), resolvedAt: null, version: 1 })));
    for (const o of orders.filter((x) => x.lateAt)) if (!exceptions.some((x) => x.jobId === o.jobId && x.code === 'tires_late')) exceptions.push({ id: id(6499), jobId: o.jobId!, code: 'tires_late', status: 'open', details: { orderId: o.id }, createdAt: o.lateAt!, resolvedAt: null, version: 1 });
    made = { accounts, locations, orders, stock, exceptions };
    return made;
  };
  const order = (s: State, i: Input) => {
    const o = world(s).orders.find((x) => x.id === i.params?.orderId);
    if (!o) throw fail(404, 'supply.order_not_found', 'Order not found');
    if (o.version !== (i.body?.version ?? o.version)) throw fail(409, 'supply.version_conflict', 'This order changed since you read it');
    return o;
  };
  const add = (w: NonNullable<typeof made>, locationId: string, productId: string, description: string, qty: number) => {
    const k = `${locationId}|${productId}`;
    const cur = w.stock.get(k) ?? { locationId, productId, description, quantity: 0 };
    w.stock.set(k, { ...cur, quantity: cur.quantity + qty });
  };
  extraHandlers.listDistributorAccounts = (_i: Input, s: State) => ({ items: world(s).accounts });
  extraHandlers.createDistributorAccount = (i: Input, s: State) => {
    const w = world(s);
    const a = { id: id((n += 1)), distributorKey: 'manual', name: String(i.body?.name), accountRef: String(i.body?.accountRef), isDefault: true, active: true, settings: i.body?.settings as DistributorAccount['settings'], version: 1 };
    w.accounts = [a, ...w.accounts.map((x) => ({ ...x, isDefault: false }))];
    return a;
  };
  extraHandlers.listStockLocations = (_i: Input, s: State) => ({ items: world(s).locations });
  extraHandlers.createStockLocation = (i: Input, s: State) => {
    const w = world(s);
    if (i.body?.kind === 'van' && w.locations.some((l) => l.vanId === i.body?.vanId)) throw fail(409, 'supply.duplicate_location', 'That van already has its stock location');
    const l: StockLocation = { id: id((n += 1)), kind: i.body?.kind as 'hub' | 'van', name: String(i.body?.name), vanId: (i.body?.vanId as string | undefined) ?? null, isDefaultHub: Boolean(i.body?.isDefaultHub), version: 1 };
    w.locations.push(l);
    return l;
  };
  extraHandlers.listSupplierOrders = (i: Input, s: State) => ({ items: world(s).orders.filter((o) => !i.query?.status || o.status === i.query.status), nextCursor: null });
  extraHandlers.getSupplierOrder = (i: Input, s: State) => order(s, i);
  extraHandlers.confirmSupplierOrder = (i: Input, s: State) => {
    const o = order(s, i);
    if (o.status !== 'draft' && o.status !== 'placed') throw fail(409, 'supply.not_confirmable', 'This order cannot be confirmed now');
    const costs = new Map(((i.body?.unitCosts as Array<{ productId: string; unitCostCents: number }>) ?? []).map((c) => [c.productId, c.unitCostCents]));
    o.lines = o.lines.map((l) => ({ ...l, unitCostCents: costs.get(l.productId) ?? l.unitCostCents }));
    Object.assign(o, { status: 'confirmed', externalRef: String(i.body?.externalRef), promisedAt: (i.body?.promisedAt as string | undefined) ?? null, totalCents: o.lines.reduce((t, l) => t + l.quantity * l.unitCostCents, 0), version: o.version + 1 });
    return o;
  };
  extraHandlers.receiveSupplierOrder = (i: Input, s: State) => {
    const w = world(s);
    const o = order(s, i);
    if (!['placed', 'confirmed', 'shipped'].includes(o.status)) throw fail(409, 'supply.not_receivable', 'This order cannot be received now');
    for (const item of (i.body?.items as Array<{ productId?: string; upc?: string; quantity: number }>) ?? []) {
      if (item.upc) throw fail(422, 'supply.unknown_barcode', 'That barcode is not in the catalog');
      const line = o.lines.find((l) => l.productId === item.productId);
      if (!line) throw fail(422, 'supply.not_on_order', 'That tire is not on this order');
      if (line.receivedQuantity + item.quantity > line.quantity) throw fail(422, 'supply.too_many', `Only ${line.quantity - line.receivedQuantity} more of that tire are on this order`);
      line.receivedQuantity += item.quantity;
      add(w, o.deliverToLocationId, line.productId, line.description, item.quantity);
    }
    const complete = o.lines.every((l) => l.receivedQuantity >= l.quantity);
    Object.assign(o, { status: complete ? 'received' : o.status, lateAt: complete ? null : o.lateAt, version: o.version + 1 });
    if (complete) {
      w.exceptions = w.exceptions.filter((x) => !(x.jobId === o.jobId && x.code === 'tires_late'));
      const j = s.jobs.find((x) => x.id === o.jobId);
      if (j) Object.assign(j, { status: 'tires_received', exceptions: j.exceptions.filter((c) => c !== 'tires_late') });
    }
    return o;
  };
  extraHandlers.cancelSupplierOrder = (i: Input, s: State) => {
    const o = order(s, i);
    if (!['draft', 'placed', 'confirmed'].includes(o.status)) throw fail(409, 'supply.not_cancellable', 'This order cannot be cancelled now');
    Object.assign(o, { status: 'cancelled', version: o.version + 1 });
    return o;
  };
  extraHandlers.getOnHand = (i: Input, s: State) => ({ items: [...world(s).stock.values()].filter((x) => !i.query?.locationId || x.locationId === i.query.locationId) });
  extraHandlers.loadStock = (i: Input, s: State) => {
    const w = world(s);
    const from = String(i.body?.fromLocationId);
    const to = String(i.body?.toLocationId);
    const lines = ((i.body?.items as Array<{ productId: string; quantity: number; jobId?: string }>) ?? []).map((item) => {
      const there = w.stock.get(`${from}|${item.productId}`);
      if (!there || there.quantity < item.quantity) throw fail(422, 'supply.not_enough_stock', 'Not that many in stock there');
      add(w, from, item.productId, there.description, -item.quantity);
      add(w, to, item.productId, there.description, item.quantity);
      return { productId: item.productId, description: there.description, quantity: item.quantity, jobId: item.jobId ?? null };
    });
    return { fromLocationId: from, toLocationId: to, lines, units: lines.reduce((t, l) => t + l.quantity, 0) };
  };
  extraHandlers.listExceptions = (i: Input, s: State) => ({ items: world(s).exceptions.filter((x) => x.status === (i.query?.status ?? 'open') && (!i.query?.jobId || x.jobId === i.query.jobId)), nextCursor: null });
  extraHandlers.resolveException = (i: Input, s: State) => {
    const w = world(s);
    const x = w.exceptions.find((e) => e.id === i.params?.exceptionId);
    if (!x) throw fail(404, 'exception.not_found', 'Not found');
    if (x.version !== i.body?.version) throw fail(409, 'exception.version_conflict', 'This changed since you read it');
    Object.assign(x, { status: (i.body?.outcome as string | undefined) ?? 'resolved', resolvedAt: new Date().toISOString(), version: x.version + 1 });
    const j = s.jobs.find((y) => y.id === x.jobId);
    if (j) j.exceptions = j.exceptions.filter((c) => c !== x.code);
    return x;
  };
}

// Settings and tires for sale in the demo: the company, its booking page (not created yet), planning
// settings, a connected payment account and four tires on offer. Versions are checked as the API does.
{
  type Input = Parameters<(typeof extraHandlers)[string]>[0];
  type State = Parameters<(typeof extraHandlers)[string]>[1];
  const now = () => new Date().toISOString();
  const id = (k: number) => `0190f3c4-0000-7000-8000-0000000${String(k).padStart(5, '0')}`;
  let k = 90000;
  let org: null | { id: string; name: string; kind: string; planKey: string; timeZone: string; currency: 'USD'; version: number } = null;
  let page: null | { slug: string; enabled: boolean; windowMinutes: number; leadMinutes: number; horizonDays: number; jobsPerWindow: number; holdMinutes: number; updatedAt: string; version: number } = null;
  let planning = { averageSpeedKmh: 40, roadFactor: 1.35, serviceMinutesBase: 25, serviceMinutesPerTire: 10, bufferMinutes: 5, autoPlan: true, planAt: '18:00', autoAssign: true, version: 1 };
  let account: null | { provider: string; accountRef: string; chargesEnabled: boolean; updatedAt: string } = { provider: 'stripe', accountRef: 'acct_1QDemoBayTire', chargesEnabled: true, updatedAt: now() };
  const offers: TireOffer[] = (
    [['Michelin', 'Defender2', '225/65R17', 'all_season', 18900], ['Continental', 'TrueContact Tour', '225/65R17', 'all_season', 16400], ['Goodyear', 'Wrangler Workhorse AT', '265/70R17', 'all_terrain', 21500], ['General', 'AltiMAX RT45', '205/55R16', 'all_season', 11900]] as const
  ).map(([brand, model, size, season, unitPriceCents], n) => ({ id: id(91000 + n), brand, model, size, season, unitPriceCents, currency: 'USD', active: true, productId: null, updatedAt: now(), version: 1 }));
  const theOrg = (s: State) => (org ??= { id: ORG, name: 'Bay Tire Co (demo)', kind: 'fleet_operator', planKey: 'fleet', timeZone: s.timeZone, currency: 'USD', version: 3 });
  const versionCheck = (cur: number, sent: unknown) => {
    if (sent !== undefined && sent !== cur) throw fail(409, 'version_conflict', 'This changed since you read it');
  };
  extraHandlers.getOrganization = (_i: Input, s: State) => theOrg(s);
  extraHandlers.updateOrganization = (i: Input, s: State) => {
    const o = theOrg(s);
    versionCheck(o.version, i.body?.version);
    Object.assign(o, { ...(i.body?.name ? { name: i.body.name } : {}), ...(i.body?.timeZone ? { timeZone: i.body.timeZone } : {}), version: o.version + 1 });
    return o;
  };
  extraHandlers.getBookingPage = () => {
    if (!page) throw fail(404, 'booking.page_missing', 'No booking page yet');
    return page;
  };
  extraHandlers.setBookingPage = (i: Input) => {
    if (page) versionCheck(page.version, i.body?.version);
    if (['lugsy', 'admin', 'book'].includes(String(i.body?.slug))) throw fail(422, 'validation_failed', 'That address is reserved');
    const b = (i.body ?? {}) as NonNullable<typeof page>;
    page = { slug: b.slug, enabled: b.enabled, windowMinutes: b.windowMinutes, leadMinutes: b.leadMinutes, horizonDays: b.horizonDays, jobsPerWindow: b.jobsPerWindow, holdMinutes: b.holdMinutes, updatedAt: now(), version: (page?.version ?? 0) + 1 };
    return page;
  };
  extraHandlers.getDispatchSettings = () => planning;
  extraHandlers.setDispatchSettings = (i: Input) => {
    versionCheck(planning.version, i.body?.version);
    planning = { ...planning, ...(i.body as object), version: planning.version + 1 };
    return planning;
  };
  extraHandlers.getPaymentAccount = () => {
    if (!account) throw fail(404, 'payment.no_account', 'No payment account connected yet');
    return account;
  };
  extraHandlers.setPaymentAccount = (i: Input) => {
    if (!String(i.body?.accountRef).startsWith('acct_')) throw fail(422, 'payment.account_not_found', 'The payment provider does not know that account');
    account = { provider: 'stripe', accountRef: String(i.body?.accountRef), chargesEnabled: true, updatedAt: now() };
    return account;
  };
  extraHandlers.listTireOffers = (i: Input) => ({ items: offers.filter((o) => (!i.query?.size || o.size === i.query.size) && (i.query?.active === undefined || String(o.active) === String(i.query.active))) });
  extraHandlers.createTireOffer = (i: Input) => {
    const raw = i.body as { brand: string; model: string; size: string; season: TireOffer['season']; unitPriceCents: number };
    // As the catalog does: P-metric is the default and ZR is a speed rating, so both are dropped.
    const b = { ...raw, size: raw.size.toUpperCase().replace(/^P(?=\d)/, '').replace(/ZR/, 'R') };
    if (offers.some((o) => o.brand === b.brand && o.model === b.model && o.size === b.size)) throw fail(409, 'catalog.offer_exists', 'You already sell that tire in that size');
    const o: TireOffer = { id: id((k += 1)), ...b, currency: 'USD', active: true, productId: null, updatedAt: now(), version: 1 };
    offers.unshift(o);
    return o;
  };
  extraHandlers.updateTireOffer = (i: Input) => {
    const o = offers.find((x) => x.id === i.params?.offerId);
    if (!o) throw fail(404, 'catalog.offer_not_found', 'Not found');
    versionCheck(o.version, i.body?.version);
    const changes = Object.fromEntries(Object.entries(i.body ?? {}).filter(([key]) => key !== 'version'));
    Object.assign(o, changes, { updatedAt: now(), version: o.version + 1 });
    return o;
  };
}

// Payments in the demo, on the test provider as on staging: the first installed job's saved card was
// declined (the technician takes another card, or the office finishes it with the test card), and an
// earlier job was paid with the card saved at booking, so refunds and the ledger can be tried.
{
  type Input = Parameters<(typeof extraHandlers)[string]>[0];
  type State = Parameters<(typeof extraHandlers)[string]>[1];
  type Line = { txnId: string; account: string; debitCents: number; creditCents: number; currency: 'USD'; memo: string | null; postedAt: string };
  const now = () => new Date().toISOString();
  const id = (k: number) => `0190f3c4-0000-7000-8000-0000000${String(k).padStart(5, '0')}`;
  let k = 95000;
  let payments: Payment[] | null = null;
  const ledger = new Map<string, Line[]>();
  const REVENUE: Record<string, string> = { tire: 'revenue.tires', service: 'revenue.service', fee: 'revenue.fees', discount: 'revenue.discounts', tax: 'liability.sales_tax' };
  const book = (j: Job, p: Payment) => {
    const txnId = id((k += 1));
    const lines: Line[] = [{ txnId, account: 'asset.provider_clearing', debitCents: p.amountCents, creditCents: 0, currency: 'USD', memo: 'Card payment', postedAt: now() }];
    for (const l of j.lines) lines.push({ txnId, account: REVENUE[l.kind] ?? 'revenue.service', debitCents: 0, creditCents: l.totalCents, currency: 'USD', memo: l.description, postedAt: now() });
    ledger.set(j.id, [...(ledger.get(j.id) ?? []), ...lines]);
  };
  const all = (s: State): Payment[] => {
    if (payments) return payments;
    payments = [];
    const installed = s.jobs.find((j) => j.status === 'installed');
    const paid = s.jobs.find((j) => j.status === 'paid');
    const base = { refundedCents: 0, currency: 'USD', provider: 'test', savedCard: true, refunds: [], version: 1 };
    if (installed) payments.push({ ...base, id: id(94001), jobId: installed.id, status: 'pending', amountCents: installed.totalCents, failureCode: 'insufficient_funds', createdAt: s.at(10, 5) });
    if (paid) {
      const p: Payment = { ...base, id: id(94002), jobId: paid.id, status: 'captured', amountCents: paid.totalCents, failureCode: null, version: 2, createdAt: s.at(9, 52) };
      payments.push(p);
      book(paid, p);
    }
    return payments;
  };
  const jobOf = (i: Input, s: State) => {
    const j = s.jobs.find((x) => x.id === i.params?.jobId);
    if (!j) throw fail(404, 'job.not_found', 'Job not found');
    return j;
  };
  const LIVE = ['pending', 'authorized', 'captured', 'partially_refunded'];

  extraHandlers.listJobPayments = (i: Input, s: State) => ({ items: all(s).filter((p) => p.jobId === jobOf(i, s).id) });
  extraHandlers.createJobPayment = (i: Input, s: State) => {
    const j = jobOf(i, s);
    if (j.status === 'paid' || j.status === 'closed') throw fail(409, 'payment.already_paid', 'This job is already paid');
    if (j.status !== 'installed') throw fail(409, 'payment.job_not_payable', `A ${j.status} job cannot be paid yet`, 'Take payment once the job is installed.');
    let p = all(s).find((x) => x.jobId === j.id && LIVE.includes(x.status));
    if (p && p.status !== 'pending') throw fail(409, 'payment.already_paid', 'This job is already paid');
    if (!p) {
      p = { id: id((k += 1)), jobId: j.id, status: 'pending', amountCents: j.totalCents, refundedCents: 0, currency: 'USD', provider: 'test', failureCode: null, savedCard: false, refunds: [], version: 1, createdAt: now() };
      all(s).push(p);
    }
    return { payment: p, clientSecret: `test_pi_${p.id.replace(/-/g, '')}_secret_test`, publicKey: null, account: null };
  };
  extraHandlers.completeTestPayment = (i: Input, s: State) => {
    const j = jobOf(i, s);
    const p = all(s).find((x) => x.jobId === j.id && x.status === 'pending');
    if (!p) throw fail(409, 'payment.not_pending', 'This job has no payment waiting for a card', 'Start the payment first.');
    if ((i.body?.outcome ?? 'succeeded') === 'declined') Object.assign(p, { failureCode: 'card_declined', version: p.version + 1 });
    else {
      Object.assign(p, { status: 'captured', failureCode: null, version: p.version + 1 });
      book(j, p);
      Object.assign(j, { status: 'paid', version: j.version + 1, updatedAt: now() });
    }
    return p;
  };
  extraHandlers.requestRefund = (i: Input, s: State) => {
    const p = all(s).find((x) => x.id === i.params?.paymentId);
    if (!p) throw fail(404, 'payment.not_found', 'Payment not found');
    if (p.status !== 'captured' && p.status !== 'partially_refunded') throw fail(409, 'payment.not_refundable', `A ${p.status} payment cannot be refunded`);
    const amount = Number(i.body?.amountCents);
    const available = p.amountCents - p.refundedCents;
    if (amount > available) throw fail(422, 'refund.exceeds_refundable', 'That is more than is left to refund', `At most ${available} cents can be refunded now.`);
    // The demo's pretend provider refunds at once.
    p.refunds = [...p.refunds, { id: id((k += 1)), amountCents: amount, status: 'succeeded', reason: i.body?.reason as Payment['refunds'][number]['reason'], failureCode: null, createdAt: now() }];
    p.refundedCents += amount;
    p.status = p.refundedCents === p.amountCents ? 'refunded' : 'partially_refunded';
    p.version += 1;
    const txnId = id((k += 1));
    ledger.set(p.jobId, [
      ...(ledger.get(p.jobId) ?? []),
      { txnId, account: 'revenue.refunds', debitCents: amount, creditCents: 0, currency: 'USD', memo: 'Refund', postedAt: now() },
      { txnId, account: 'asset.provider_clearing', debitCents: 0, creditCents: amount, currency: 'USD', memo: 'Refund', postedAt: now() },
    ]);
    return p;
  };
  extraHandlers.getJobLedger = (i: Input, s: State) => {
    all(s);
    const entries = ledger.get(jobOf(i, s).id) ?? [];
    return { entries, totals: { debitCents: entries.reduce((n, e) => n + e.debitCents, 0), creditCents: entries.reduce((n, e) => n + e.creditCents, 0) } };
  };
}
