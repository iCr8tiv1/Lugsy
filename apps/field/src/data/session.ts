import type { ChecklistItem, JobChecklist, TechDay } from '@lugsy/contracts';
import { MAX_MEDIA_BYTES } from '@lugsy/contracts/light';
import {
  checklistView,
  dayView,
  nextFieldStatus,
  Outbox,
  pendingStatus,
  PingBuffer,
  type OutboxState,
  type SyncStop,
  type Uploader,
} from '@lugsy/field-client';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';
import type { PhoneStorage } from '../lib/idb';

/*
 * The app's state and everything a screen can do. Reads come from the server when there is signal
 * and from the phone's copy when there is not; writes always go to the outbox first (ADR 0026) and
 * the screens show them at once through the offline view. One session per signed-in user.
 */

export interface JobSite {
  customer: { id: string; name: string; phone: string | null; erased: boolean };
  vehicle: { id: string; year: number | null; make: string | null; model: string | null; trim: string | null; plate: string | null; frontTireSize: string | null; rearTireSize: string | null } | null;
  location: { id: string; label: string | null; address: { line1: string; line2?: string; city: string; region: string; postalCode: string; country: string }; lat: number; lng: number; siteNotes: string | null } | null;
}

export interface FieldState {
  mode: 'demo' | 'live';
  user: { id: string; name: string; email: string | null };
  org: { id: string; name: string };
  organizations: Array<{ id: string; name: string }>;
  day: TechDay | null;
  checklists: Record<string, JobChecklist>;
  sites: Record<string, JobSite>;
  /** Links to view stored photos, by media id. Short-lived: never kept on the phone. */
  photoUrls: Record<string, string>;
  outbox: OutboxState;
  loading: boolean;
  syncing: boolean;
  /** Why the last sync or refresh stopped, if it did. */
  stop: SyncStop | null;
  lastSyncedAt: string | null;
  /** A message for the technician that is not tied to one queued action. */
  notice: string | null;
  demoOffline: boolean;
}

interface Cache {
  day: TechDay | null;
  checklists: Record<string, JobChecklist>;
  sites: Record<string, JobSite>;
  lastSyncedAt: string | null;
}

export interface SessionDeps {
  mode: 'demo' | 'live';
  client: LugsyClient;
  storage: PhoneStorage;
  upload: Uploader;
  me: { user: { id: string; displayName: string; email: string | null }; organizations: Array<{ id: string; name: string }> };
  orgId: string;
  /** Today's date where the technician is, as yyyy-mm-dd. */
  today: () => string;
  onSignedOut: () => void;
  setDemoOffline?: (offline: boolean) => void;
  geolocation?: Geolocation;
}

const toItem = (i: ChecklistItem) => i;
const describeStop = (stop: SyncStop | null) =>
  stop === 'offline' ? 'No signal. Saved on this phone; it sends when you are back online.'
    : stop === 'server_busy' ? 'LUGSY is busy. Saved on this phone; it sends in a moment.'
      : stop === 'signed_out' ? 'Sign in again to send your saved work.'
        : null;

export class FieldSession {
  private state: FieldState;
  private readonly listeners = new Set<() => void>();
  private readonly outbox: Outbox;
  private readonly client: LugsyClient;
  private readonly pings: PingBuffer;
  private timer: ReturnType<typeof setInterval> | null = null;
  private watchId: number | null = null;
  private readonly blobUrls = new Map<string, string>();
  private readonly onOnline = () => void this.syncNow();
  private readonly onVisible = () => {
    if (document.visibilityState === 'visible') void this.syncNow();
  };

  constructor(private readonly d: SessionDeps) {
    const org = d.me.organizations.find((o) => o.id === d.orgId) ?? d.me.organizations[0]!;
    this.client = d.client.withOrg(org.id);
    this.outbox = new Outbox({
      client: this.client,
      persistence: d.storage.outbox,
      blobs: d.storage.blobs,
      upload: d.upload,
      onChange: (outbox) => this.set({ outbox }),
    });
    this.pings = new PingBuffer(this.outbox);
    this.state = {
      mode: d.mode,
      user: { id: d.me.user.id, name: d.me.user.displayName, email: d.me.user.email },
      org,
      organizations: d.me.organizations,
      day: null,
      checklists: {},
      sites: {},
      photoUrls: {},
      outbox: { queue: [], failed: [] },
      loading: true,
      syncing: false,
      stop: null,
      lastSyncedAt: null,
      notice: null,
      demoOffline: false,
    };
  }

  // React binding --------------------------------------------------------

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getState = () => this.state;
  private set(patch: Partial<FieldState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  // Lifecycle ------------------------------------------------------------

  async start(): Promise<void> {
    await this.outbox.open();
    const cache = await this.d.storage.cacheGet<Cache>(`day:${this.state.org.id}`);
    if (cache && cache.day?.date === this.d.today()) this.set({ day: cache.day, checklists: cache.checklists, sites: cache.sites, lastSyncedAt: cache.lastSyncedAt });
    this.set({ loading: !this.state.day });
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onVisible);
    this.timer = setInterval(() => void this.syncNow(), 20_000);
    await this.syncNow();
    this.set({ loading: false });
  }

  stopAll(): void {
    if (this.timer) clearInterval(this.timer);
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.stopTracking();
    for (const url of this.blobUrls.values()) URL.revokeObjectURL(url);
  }

  // Views ----------------------------------------------------------------

  /** The day as the technician should see it: server copy plus queued work. */
  day(): TechDay | null {
    const s = this.state;
    return s.day ? dayView(s.day, s.outbox.queue, new Map(Object.entries(s.checklists))) : null;
  }

  jobStatus(jobId: string): string {
    const stop = this.state.day?.stops.find((x) => x.jobId === jobId);
    return pendingStatus(jobId, stop?.status ?? 'assigned', this.state.outbox.queue);
  }

  checklist(jobId: string) {
    const list = this.state.checklists[jobId];
    return list ? checklistView(list, this.state.outbox.queue) : null;
  }

  /** A link to show a photo still waiting on the phone. */
  async blobUrl(blobId: string): Promise<string | null> {
    const known = this.blobUrls.get(blobId);
    if (known) return known;
    const blob = await this.d.storage.blobs.get(blobId);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    this.blobUrls.set(blobId, url);
    return url;
  }

  // Reading --------------------------------------------------------------

  /** Fetches the day, then each stop's checklist and site. Keeps the phone's copy when there is no signal. */
  async refresh(): Promise<void> {
    try {
      const day = await this.client.call('getTechDay', { query: { date: this.d.today() } });
      const ids = [...day.stops.map((s) => s.jobId), ...day.otherJobs.map((j) => j.jobId)];
      const checklists: Record<string, JobChecklist> = {};
      const sites: Record<string, JobSite> = {};
      await Promise.all(
        ids.map(async (jobId) => {
          const [list, site] = await Promise.all([
            this.client.call('getChecklist', { params: { jobId } }).catch(() => this.state.checklists[jobId] ?? null),
            // Sites are shown only for the technician's active jobs; a finished job's comes back refused.
            this.client.call('getJobSite', { params: { jobId } }).catch(() => null),
          ]);
          if (list) checklists[jobId] = { ...list, items: list.items.map(toItem) };
          if (site) sites[jobId] = site as JobSite;
        }),
      );
      const lastSyncedAt = new Date().toISOString();
      // Only jobs still on today's list keep their customer details on the phone (ADR 0027).
      this.set({ day, checklists, sites, lastSyncedAt, stop: this.state.outbox.queue.length ? this.state.stop : null });
      await this.d.storage.cacheSet(`day:${this.state.org.id}`, { day, checklists, sites, lastSyncedAt } satisfies Cache);
      this.updateTracking();
    } catch (e) {
      this.handleReadError(e);
    }
  }

  async loadPhotos(jobId: string): Promise<void> {
    try {
      const list = await this.client.call('listMedia', { params: { jobId } });
      const urls = { ...this.state.photoUrls };
      for (const m of list.items) if (m.downloadUrl) urls[m.id] = m.downloadUrl;
      this.set({ photoUrls: urls });
    } catch {
      // Thumbnails are a nicety; the checklist shows the step as done either way.
    }
  }

  private handleReadError(e: unknown) {
    if (e instanceof LugsyApiError && e.status === 401) this.set({ stop: 'signed_out' });
    else if (e instanceof LugsyApiError && e.status < 500) this.set({ notice: e.problem?.title ?? 'Something went wrong loading your day.' });
    else this.set({ stop: e instanceof LugsyApiError ? 'server_busy' : 'offline' });
  }

  // Sending --------------------------------------------------------------

  private syncing: Promise<void> | null = null;

  /** Sends what is queued, then refreshes. Safe to call often; runs one at a time. */
  syncNow(): Promise<void> {
    this.syncing ??= (async () => {
      this.set({ syncing: true });
      try {
        await this.pings.flush();
        const report = await this.outbox.sync();
        this.set({ stop: report.stoppedBy });
        if (report.stoppedBy === 'signed_out') return;
        if (report.stoppedBy === null) await this.refresh();
      } finally {
        this.set({ syncing: false });
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  private kick() {
    void this.syncNow();
  }

  notice(): string | null {
    return this.state.notice ?? describeStop(this.state.stop);
  }

  setNotice(message: string) {
    this.set({ notice: message });
  }

  clearNotice() {
    this.set({ notice: null });
  }

  // Actions --------------------------------------------------------------

  /** Clocked in on the server, or a clock-in is waiting to send; a clock-out waiting to send ends it. */
  clockedIn(): boolean {
    const shift = this.state.day?.shift;
    if (!shift || this.clockedOut()) return false;
    if (shift.clockInAt) return true;
    return this.queued('clockIn');
  }

  /** The shift is over: clocked out on the server, or a clock-out is waiting to send. */
  clockedOut(): boolean {
    const shift = this.state.day?.shift;
    return Boolean(shift?.clockOutAt) || this.queued('clockOut');
  }

  private queued(operation: string): boolean {
    return this.state.outbox.queue.some((a) => a.kind === 'call' && a.operation === operation);
  }

  async clockIn(): Promise<void> {
    const shift = this.state.day?.shift;
    if (!shift || this.clockedIn()) return;
    // Shown as clocked in straight away (clockedIn() reads the queue); the server records when it arrives.
    await this.outbox.call('clockIn', { params: { shiftId: shift.id }, body: { version: shift.version } }, { label: 'Clock in' });
    this.updateTracking();
    this.kick();
  }

  /**
   * Ends the shift. Works without signal like clocking in. Refused while the clock-in itself is still
   * waiting to send: the server has not started the shift yet, so there is nothing to end.
   */
  async clockOut(): Promise<{ ok: true } | { ok: false; message: string }> {
    const shift = this.state.day?.shift;
    if (!shift || !this.clockedIn()) return { ok: false, message: 'You are not clocked in.' };
    if (!shift.clockInAt) return { ok: false, message: 'Your clock-in has not sent yet. Clock out once you have signal.' };
    await this.outbox.call('clockOut', { params: { shiftId: shift.id }, body: { version: shift.version } }, { label: 'Clock out' });
    this.updateTracking();
    this.kick();
    return { ok: true };
  }

  // Payment (needs signal: straight to the server, never queued) ----------

  /** Whether everything this phone recorded for the job has reached the server. Payment needs that. */
  jobSynced(jobId: string): boolean {
    return !this.state.outbox.queue.some((a) => a.jobId === jobId);
  }

  async payments(jobId: string) {
    return (await this.client.call('listJobPayments', { params: { jobId } })).items;
  }

  /** Starts (or picks up) the job's payment. The same payment comes back if one is already open. */
  startPayment(jobId: string) {
    return this.client.call('createJobPayment', { params: { jobId } });
  }

  /** Staging only: the pretend card of the test payment provider. */
  finishTestPayment(jobId: string, outcome: 'succeeded' | 'declined') {
    return this.client.call('completeTestPayment', { params: { jobId }, body: { outcome } });
  }

  /** Moves a job to its next field status. Refuses "installed" here when the checklist is not done. */
  async advance(jobId: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const status = this.jobStatus(jobId);
    const to = nextFieldStatus(status);
    if (!to) return { ok: false, message: 'This job is already finished.' };
    if (to === 'installed') {
      const list = this.checklist(jobId);
      if (list && !list.complete) return { ok: false, message: `Finish the checklist first: ${list.missing.length} step${list.missing.length === 1 ? '' : 's'} left.` };
    }
    const label = to === 'en_route' ? 'On the way' : to === 'on_site' ? 'Arrived' : 'Job complete';
    await this.outbox.call('recordProgress', { params: { jobId }, body: { to, at: new Date().toISOString() } }, { label, jobId });
    this.updateTracking();
    this.kick();
    return { ok: true };
  }

  async confirmStep(jobId: string, item: ChecklistItem): Promise<void> {
    await this.outbox.call('recordStep', { params: { jobId, stepKey: item.key }, body: { at: new Date().toISOString(), done: true } }, { label: item.label, jobId });
    this.kick();
  }

  async measureStep(jobId: string, item: ChecklistItem, value: number): Promise<{ ok: true } | { ok: false; message: string }> {
    if (!Number.isFinite(value)) return { ok: false, message: 'Enter a number.' };
    if ((item.min !== null && value < item.min) || (item.max !== null && value > item.max)) {
      return { ok: false, message: `Enter a value between ${item.min} and ${item.max}.` };
    }
    await this.outbox.call('recordStep', { params: { jobId, stepKey: item.key }, body: { at: new Date().toISOString(), value } }, { label: `${item.label}: ${value}`, jobId });
    this.kick();
    return { ok: true };
  }

  async photoStep(jobId: string, item: ChecklistItem, file: Blob, contentType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic'): Promise<{ ok: true } | { ok: false; message: string }> {
    if (file.size > MAX_MEDIA_BYTES) return { ok: false, message: 'That photo is too large. Take it again.' };
    const at = new Date().toISOString();
    const mediaKind = item.kind === 'signature' ? 'signature' : (item.photoKind ?? 'other');
    await this.outbox.photo({ jobId, mediaKind, file, contentType, takenAt: at, step: { key: item.key, at }, label: item.label });
    this.kick();
    return { ok: true };
  }

  async dismissFailed(actionId: string): Promise<void> {
    await this.outbox.dismiss(actionId);
  }

  // GPS ------------------------------------------------------------------

  /** Shares location only while clocked in and on the way to a job, which is when customers can see it. */
  private updateTracking() {
    const geo = this.d.geolocation;
    const day = this.state.day;
    const enRoute = day?.stops.some((s) => this.jobStatus(s.jobId) === 'en_route') ?? false;
    const clockedIn = this.clockedIn();
    if (geo && enRoute && clockedIn) {
      this.watchId ??= geo.watchPosition(
        (p) => {
          this.pings.add({
            at: new Date(p.timestamp).toISOString(),
            lat: p.coords.latitude,
            lng: p.coords.longitude,
            accuracyM: p.coords.accuracy,
            ...(p.coords.speed !== null ? { speedMps: p.coords.speed } : {}),
            ...(p.coords.heading !== null && !Number.isNaN(p.coords.heading) ? { headingDeg: p.coords.heading } : {}),
          });
        },
        () => undefined,
        { enableHighAccuracy: true, maximumAge: 10_000 },
      );
    } else {
      this.stopTracking();
      void this.pings.flush();
    }
  }

  private stopTracking() {
    if (this.watchId !== null) this.d.geolocation?.clearWatch(this.watchId);
    this.watchId = null;
  }

  // Demo -----------------------------------------------------------------

  setDemoOffline(offline: boolean) {
    this.d.setDemoOffline?.(offline);
    this.set({ demoOffline: offline });
    if (!offline) this.kick();
  }

  /** Clears everything this user left on the phone. Refuses while work is still waiting to send. */
  async signOut(force = false): Promise<{ ok: true } | { ok: false; waiting: number }> {
    const waiting = this.state.outbox.queue.length;
    if (waiting > 0 && !force) return { ok: false, waiting };
    this.stopAll();
    await this.d.storage.destroy();
    this.d.onSignedOut();
    return { ok: true };
  }
}
