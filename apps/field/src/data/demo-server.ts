import type { ChecklistItem, JobChecklist, Payment, TechDay } from '@lugsy/contracts';
import { STANDARD_CHECKLIST } from '@lugsy/contracts/light';
import type { Uploader } from '@lugsy/field-client';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';

/*
 * Demo mode: a pretend LUGSY server that lives in the page, so the app can be tried without an
 * account. It follows the real API's field rules (ADR 0026): progress in order with catch-up, steps
 * only on site, measures inside their range, "installed" only with the checklist done, and one
 * answer per Idempotency-Key. A "No signal" switch makes every request fail like a dead zone.
 * Payment uses the test provider, as on staging: the first stop booked online with a saved card, which
 * is charged a few seconds after the job is installed; the others pay on site with the pretend card.
 */

const DEMO_ORG = '0190f3c4-0000-7000-8000-00000000d0e0';
const DEMO_USER = '0190f3c4-0000-7000-8000-00000000d0e1';

interface DemoJob {
  id: string;
  status: string;
  window: { start: string; end: string };
  city: string;
  street: string;
  postalCode: string;
  point: { lat: number; lng: number };
  customer: { name: string; phone: string };
  vehicle: { year: number; make: string; model: string; trim: string | null; plate: string };
  size: string;
  quantity: number;
  brand: string;
  notes: string | null;
  steps: Map<string, { done: boolean; value: number | null; mediaId: string | null; at: string; version: number }>;
}

const problem = (status: number, code: string, title: string, detail?: string) =>
  new LugsyApiError(status, { type: 'about:blank', status, code, title, ...(detail ? { detail } : {}) } as never);

const ORDER = ['assigned', 'en_route', 'on_site', 'installed', 'paid', 'closed'];

function seed(date: string): DemoJob[] {
  const at = (h: number, m = 0) => {
    const d = new Date(`${date}T00:00:00`);
    d.setHours(h, m, 0, 0);
    return d.toISOString();
  };
  const rows: Array<Omit<DemoJob, 'id' | 'status' | 'steps' | 'window'> & { start: number }> = [
    { start: 8, city: 'Tampa', street: '4120 W Bay Vista Ave', postalCode: '33611', point: { lat: 27.8936, lng: -82.5126 }, customer: { name: 'Maria Lopez', phone: '+18135550142' }, vehicle: { year: 2021, make: 'Toyota', model: 'RAV4', trim: 'XLE', plate: 'LPX 4821' }, size: '225/65R17', quantity: 4, brand: 'Michelin Defender2', notes: 'Gate code 2214. Car is in the driveway.' },
    { start: 10, city: 'Tampa', street: '918 S Dakota Ave', postalCode: '33606', point: { lat: 27.9351, lng: -82.4769 }, customer: { name: 'James Carter', phone: '+18135550178' }, vehicle: { year: 2019, make: 'Ford', model: 'F-150', trim: 'Lariat', plate: 'KTR 1190' }, size: '275/55R20', quantity: 4, brand: 'BFGoodrich Trail-Terrain', notes: null },
    { start: 12, city: 'Brandon', street: '2207 Lithia Pinecrest Rd', postalCode: '33511', point: { lat: 27.9089, lng: -82.2879 }, customer: { name: 'Aisha Patel', phone: '+18135550113' }, vehicle: { year: 2022, make: 'Honda', model: 'Civic', trim: 'Sport', plate: 'HNV 3307' }, size: '235/40R18', quantity: 2, brand: 'Continental ExtremeContact', notes: 'Office parking lot, level 2.' },
    { start: 14, city: 'Riverview', street: '11502 Boyette Rd', postalCode: '33569', point: { lat: 27.8567, lng: -82.3051 }, customer: { name: 'Daniel Kim', phone: '+18135550166' }, vehicle: { year: 2020, make: 'Tesla', model: 'Model 3', trim: 'Long Range', plate: 'EVK 9002' }, size: '235/45R18', quantity: 4, brand: 'Pirelli P Zero All Season', notes: 'Use the jack pads. No impact gun on the lugs.' },
    { start: 16, city: 'Apollo Beach', street: '6312 Surfside Blvd', postalCode: '33572', point: { lat: 27.7697, lng: -82.4065 }, customer: { name: 'Rachel Nguyen', phone: '+18135550190' }, vehicle: { year: 2018, make: 'Chevrolet', model: 'Silverado 1500', trim: 'LT', plate: 'SLV 5530' }, size: '265/70R17', quantity: 4, brand: 'Goodyear Wrangler Duratrac', notes: null },
  ];
  return rows.map((r, i) => ({ ...r, id: `0190f3c4-0000-7000-8000-0000000000a${i + 1}`, status: 'assigned', steps: new Map(), window: { start: at(r.start), end: at(r.start + 2) } }));
}

export interface DemoServer {
  client: LugsyClient;
  upload: Uploader;
  /** Every request fails like a dead zone while this is on. */
  setOffline(offline: boolean): void;
  isOffline(): boolean;
}

export function createDemoServer(o: { today: string; timeZone: string; latency?: number }): DemoServer {
  const jobs = seed(o.today);
  const keys = new Map<string, unknown>();
  const media = new Map<string, { jobId: string; kind: string; stored: boolean; uploaded: boolean; takenAt: string; contentType: string; bytes: number; url: string | null }>();
  const shift = { id: '0190f3c4-0000-7000-8000-0000000000b1', version: 1, clockInAt: null as string | null, clockOutAt: null as string | null };
  const payments = new Map<string, Payment & { startedAt: number }>();
  /** What each demo job costs: its tires, install, valves, disposal, the mobile fee and 7% tax. */
  const totalOf = (job: DemoJob, i: number) => {
    const sub = job.quantity * (16900 + i * 1500 + 3000 + 500 + 600) + 2900;
    return sub + Math.round(sub * 0.07);
  };
  const SAVED_CARD_JOB = 0;
  const pay = (job: DemoJob, savedCard: boolean): Payment & { startedAt: number } => {
    const i = jobs.indexOf(job);
    const p = {
      id: `0190f3c4-0000-7000-8000-0000000000e${i + 1}`, jobId: job.id, status: 'pending' as const, amountCents: totalOf(job, i), refundedCents: 0, currency: 'USD',
      provider: 'test', failureCode: null, savedCard, refunds: [], version: 1, createdAt: new Date().toISOString(), startedAt: Date.now(),
    };
    payments.set(job.id, p);
    return p;
  };
  const capture = (job: DemoJob) => {
    const p = payments.get(job.id);
    if (!p || p.status !== 'pending') return;
    p.status = 'captured';
    p.failureCode = null;
    p.version += 1;
    if (job.status === 'installed') job.status = 'paid';
  };
  const out = (p: Payment & { startedAt: number }): Payment => {
    const copy: Partial<typeof p> = { ...p };
    delete copy.startedAt;
    return copy as Payment;
  };
  let offline = false;
  let mediaSeq = 0;
  const wait = () => new Promise((r) => setTimeout(r, o.latency ?? 180));

  const find = (jobId: string) => {
    const job = jobs.find((j) => j.id === jobId);
    if (!job) throw problem(404, 'job.not_found', 'Job not found');
    return job;
  };

  const checklist = (job: DemoJob): JobChecklist => {
    const items: ChecklistItem[] = STANDARD_CHECKLIST.steps.map((s) => {
      const rec = job.steps.get(s.key);
      return {
        key: s.key,
        label: s.label,
        kind: s.kind,
        required: s.required,
        unit: s.kind === 'measure' ? s.unit : null,
        min: s.kind === 'measure' ? s.min : null,
        max: s.kind === 'measure' ? s.max : null,
        photoKind: s.kind === 'photo' ? s.photoKind : null,
        done: rec?.done ?? false,
        value: rec?.value ?? null,
        mediaId: rec?.mediaId ?? null,
        at: rec?.at ?? null,
        version: rec?.version ?? 0,
      };
    });
    const missing = items.filter((i) => i.required && !i.done).map((i) => i.key);
    return { jobId: job.id, items, missing, complete: missing.length === 0 };
  };

  const jobOut = (job: DemoJob) => ({
    id: job.id,
    status: job.status,
    window: job.window,
    nextStatuses: [],
    version: 1,
  });

  const handlers: Record<string, (input: { params?: Record<string, string>; query?: Record<string, string>; body?: Record<string, unknown> }) => unknown> = {
    getMe: () => ({ user: { id: DEMO_USER, email: 'demo.tech@lugsy.app', displayName: 'Alex Rivera' }, organizations: [{ id: DEMO_ORG, name: 'LUGSY Demo Fleet' }] }),

    getTechDay: (): TechDay => ({
      date: o.today,
      timeZone: o.timeZone,
      shift: { id: shift.id, start: jobs[0]!.window.start, end: jobs[4]!.window.end, clockInAt: shift.clockInAt, clockOutAt: shift.clockOutAt, version: shift.version },
      van: { id: '0190f3c4-0000-7000-8000-0000000000c1', name: 'Van 3' },
      stops: jobs.map((j, i) => {
        const list = checklist(j);
        return {
          jobId: j.id,
          sequence: i + 1,
          status: j.status,
          window: j.window,
          eta: j.window.start,
          departAt: new Date(Date.parse(j.window.start) + 60 * 60_000).toISOString(),
          late: false,
          city: j.city,
          point: j.point,
          tires: [{ description: `${j.brand} ${j.size}`, quantity: j.quantity }],
          checklist: { required: list.items.filter((x) => x.required).length, done: list.items.filter((x) => x.required && x.done).length },
        };
      }),
      otherJobs: [],
    }),

    clockIn: () => {
      shift.clockInAt ??= new Date().toISOString();
      shift.version += 1;
      return { id: shift.id, clockInAt: shift.clockInAt, version: shift.version };
    },

    clockOut: ({ body }) => {
      if (!shift.clockInAt) throw problem(409, 'shift.not_clocked_in', 'Clock in first');
      if (Number(body!.version) !== shift.version && !shift.clockOutAt) throw problem(409, 'version_conflict', 'Someone changed this shift');
      shift.clockOutAt ??= new Date().toISOString();
      shift.version += 1;
      return { id: shift.id, clockInAt: shift.clockInAt, clockOutAt: shift.clockOutAt, version: shift.version };
    },

    listJobPayments: ({ params }) => {
      const job = find(params!.jobId!);
      const p = payments.get(job.id);
      // The saved card's charge "comes back from the bank" a few seconds after it starts.
      if (p?.savedCard && !p.failureCode && Date.now() - p.startedAt > 3500) capture(job);
      return { items: p ? [out(p)] : [] };
    },

    createJobPayment: ({ params }) => {
      const job = find(params!.jobId!);
      if (job.status === 'paid' || job.status === 'closed') throw problem(409, 'payment.already_paid', 'This job is already paid');
      if (job.status !== 'installed') throw problem(409, 'payment.job_not_payable', `A ${job.status} job cannot be paid yet`);
      const p = payments.get(job.id) ?? pay(job, false);
      return { payment: out(p), clientSecret: `test_pi_demo_${jobs.indexOf(job)}_secret_test`, publicKey: null, account: null };
    },

    completeTestPayment: ({ params, body }) => {
      const job = find(params!.jobId!);
      const p = payments.get(job.id);
      if (!p || p.status !== 'pending') throw problem(409, 'payment.not_pending', 'This job has no payment waiting for a card');
      if (body!.outcome === 'declined') {
        p.failureCode = 'card_declined';
        p.version += 1;
      } else capture(job);
      return out(p);
    },

    getJobSite: ({ params }) => {
      const j = find(params!.jobId!);
      return {
        customer: { id: `${j.id}-c`, name: j.customer.name, phone: j.customer.phone, erased: false },
        vehicle: { id: `${j.id}-v`, ...j.vehicle, frontTireSize: j.size, rearTireSize: j.size },
        location: { id: `${j.id}-l`, label: null, address: { line1: j.street, city: j.city, region: 'FL', postalCode: j.postalCode, country: 'US' }, lat: j.point.lat, lng: j.point.lng, siteNotes: j.notes },
      };
    },

    getChecklist: ({ params }) => checklist(find(params!.jobId!)),

    recordProgress: ({ params, body }) => {
      const job = find(params!.jobId!);
      const to = String(body!.to);
      const from = ORDER.indexOf(job.status);
      const target = ORDER.indexOf(to);
      if (target <= from) return { job: jobOut(job), applied: false };
      if (to === 'installed' && !checklist(job).complete) throw problem(409, 'job.checklist_incomplete', 'Finish the checklist first', `Still to do: ${checklist(job).missing.join(', ')}`);
      job.status = to;
      // Like the server's worker: the card saved at booking is charged as soon as the job is installed.
      if (to === 'installed' && jobs.indexOf(job) === SAVED_CARD_JOB && !payments.has(job.id)) pay(job, true);
      return { job: jobOut(job), applied: true };
    },

    recordStep: ({ params, body }) => {
      const job = find(params!.jobId!);
      if (job.status !== 'on_site') throw problem(409, 'job.not_on_site', 'Checklist steps are recorded on site');
      const step = STANDARD_CHECKLIST.steps.find((s) => s.key === params!.stepKey);
      if (!step) throw problem(404, 'job.step_not_found', 'No such checklist step');
      const value = typeof body!.value === 'number' ? body!.value : null;
      if (step.kind === 'measure' && (value === null || value < step.min || value > step.max)) {
        throw problem(422, 'job.step_out_of_range', 'That value is outside the allowed range', `Expected ${step.min}–${step.max} ${step.unit.replace('_', '-')}.`);
      }
      const mediaId = typeof body!.mediaId === 'string' ? body!.mediaId : null;
      if ((step.kind === 'photo' || step.kind === 'signature') && (!mediaId || !media.get(mediaId)?.stored)) throw problem(409, 'job.media_not_stored', 'Upload the photo first');
      const at = String(body!.at);
      const prev = job.steps.get(step.key);
      if (prev && prev.at >= at) return { step: checklist(job).items.find((i) => i.key === step.key), applied: false };
      job.steps.set(step.key, { done: true, value, mediaId, at, version: (prev?.version ?? 0) + 1 });
      return { step: checklist(job).items.find((i) => i.key === step.key), applied: true };
    },

    createMedia: ({ params, body }) => {
      find(params!.jobId!);
      mediaSeq += 1;
      const id = `0190f3c4-0000-7000-8000-${String(mediaSeq).padStart(12, '0')}`;
      media.set(id, { jobId: params!.jobId!, kind: String(body!.kind), stored: false, uploaded: false, takenAt: String(body!.takenAt), contentType: String(body!.contentType), bytes: Number(body!.bytes), url: null });
      return { media: { id }, upload: { method: 'PUT', url: `demo://upload/${id}`, headers: { 'content-type': String(body!.contentType) }, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() } };
    },

    completeMedia: ({ params }) => {
      const m = media.get(params!.mediaId!);
      if (!m) throw problem(404, 'job.media_not_found', 'No such photo');
      if (!m.uploaded) throw problem(409, 'job.media_not_uploaded', 'The file has not arrived yet');
      m.stored = true;
      return { id: params!.mediaId, status: 'stored' };
    },

    listMedia: ({ params }) => ({
      items: [...media.entries()]
        .filter(([, m]) => m.jobId === params!.jobId && m.stored)
        .map(([id, m]) => ({ id, jobId: m.jobId, kind: m.kind, status: 'stored', contentType: m.contentType, bytes: m.bytes, takenAt: m.takenAt, downloadUrl: m.url, downloadExpiresAt: null })),
    }),

    sendPings: ({ body }) => ({ accepted: (body!.points as unknown[]).length, duplicates: 0, ignored: 0 }),
  };

  const client: LugsyClient = {
    withOrg: () => client,
    call: (async (operation: string, input: { idempotencyKey?: string; params?: Record<string, string>; query?: Record<string, string>; body?: Record<string, unknown> }) => {
      await wait();
      if (offline) throw new TypeError('Network request failed');
      const handler = handlers[operation];
      if (!handler) throw problem(501, 'demo.not_available', 'Not available in the demo');
      const key = input?.idempotencyKey;
      if (key && keys.has(key)) return structuredClone(keys.get(key));
      const result = handler(input ?? {});
      if (key) keys.set(key, structuredClone(result));
      return structuredClone(result);
    }) as LugsyClient['call'],
  };

  const upload: Uploader = async (url, _headers, body) => {
    await wait();
    if (offline) throw new TypeError('Network request failed');
    const id = url.replace('demo://upload/', '');
    const m = media.get(id);
    if (!m) return { status: 403 };
    m.uploaded = true;
    m.url = URL.createObjectURL(body);
    return { status: 200 };
  };

  return { client, upload, setOffline: (v) => void (offline = v), isOffline: () => offline };
}
