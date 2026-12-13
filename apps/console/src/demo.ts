import { STANDARD_CHECKLIST, type Board, type Customer, type Job, type RuleSet, type RuleSetVersion, type Suggestion } from '@lugsy/contracts';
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
  const ruleSet: RuleSet = { currency: 'USD', installCentsPerTire: 3000, valveCentsPerTire: 500, disposalCentsPerTire: 600, mobileFeeCents: 2900, taxBasisPoints: 700, quoteValidDays: 14, checklist: STANDARD_CHECKLIST };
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
    [4, 1, 'installed', 8, []], [5, 1, 'en_route', 10, []], [6, 1, 'tires_ordered', 13, ['tires_late']],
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
    en_route: ['on_site', 'on_hold'], on_site: ['installed', 'failed'], on_hold: ['cancelled'], installed: ['closed'],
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
        .map(out);
      return { items, nextCursor: null };
    },
    getJob: ({ params }) => out(job(params!.jobId!)),
    getJobSite: ({ params }) => {
      const j = job(params!.jobId!);
      const c = j.customer;
      const v = c.vehicles[0]!;
      return {
        customer: { id: c.id, name: c.name, phone: c.phone, erased: false },
        vehicle: { id: v.id, year: v.year, make: v.make, model: v.model, trim: null, plate: `BAY ${String(1000 + jobs.indexOf(j) * 13).slice(-4)}`, frontTireSize: v.size, rearTireSize: v.size },
        location: { id: j.locationId, label: null, address: { line1: c.street, city: c.city, region: 'FL', postalCode: '33611', country: 'US' }, lat: c.point.lat, lng: c.point.lng, siteNotes: null },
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
        locations: [{ id: uid(500 + customers.indexOf(c)), customerId: c.id, label: 'Home', address: { line1: street, city, region: 'FL', postalCode: '33611', country: 'US' }, lat: point.lat, lng: point.lng, h3r9: '8944c1a8c03ffff', siteNotes: null, version: 1, createdAt: c.createdAt }],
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
  for (const [name, fn] of Object.entries(extraHandlers)) handlers[name] = (i) => fn(i, { jobs, techs, at });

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
export const extraHandlers: Record<string, (i: { params?: Record<string, string>; query?: Record<string, unknown>; body?: Record<string, unknown> }, s: { jobs: Array<Job & { exceptions: string[] }>; techs: Array<{ userId: string; name: string }>; at: (h: number, m?: number, d?: number) => string }) => unknown> = {};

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
