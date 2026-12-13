/*
 * The contracts without their schemas, for browsers (ADR 0032). The SDK needs each operation's method,
 * path and whether it changes anything; apps need a few constants. Importing the full contracts would
 * ship every Zod schema to every phone, about 40% of each app, to read those few facts. Nothing here
 * imports anything (test/light.test.ts checks), and the schemas use these same values, so
 * there is one definition of each.
 */

export { routes, type RouteOperation } from './routes.gen';

/** Header that says which organization an org-scoped request acts for. */
export const ORG_HEADER = 'Lugsy-Org-Id';

/** Largest photo or signature the API accepts. */
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

export const CHECKLIST_PHOTO_KINDS = ['before', 'after', 'torque', 'damage', 'tire_label', 'other'] as const;
export const MEASURE_UNITS = ['ft_lb', 'nm', 'psi', 'kpa', 'mm', 'in32'] as const;

export const JOB_STATUSES = [
  'draft', 'booked', 'tires_ordered', 'tires_received', 'assigned', 'en_route', 'on_site',
  'installed', 'paid', 'closed', 'on_hold', 'rescheduled', 'cancelled', 'failed',
] as const;

/** P215/60R16, 225/65R17, LT265/70R17, 245/40ZR18, or flotation sizes like 33x12.50R15. */
export const TIRE_SIZE_PATTERN = /^((P|LT)?\d{3}\/\d{2}Z?R\d{2}|\d{2}x\d{1,2}\.\d{2}R\d{2}(LT)?)$/;

/** What a new price list gets unless it says otherwise. Organizations change it in Service Studio. */
export const STANDARD_CHECKLIST = {
  steps: [
    { key: 'photo_before', label: 'Photo of the wheels before work', kind: 'photo', photoKind: 'before', required: true },
    { key: 'inspect_wheels', label: 'Wheels and lug nuts inspected, no damage found or damage photographed', kind: 'confirm', required: true },
    { key: 'photo_tire_label', label: 'Photo of the new tire sidewall label', kind: 'photo', photoKind: 'tire_label', required: false },
    { key: 'torque_lugs', label: 'Lug nuts torqued to spec', kind: 'measure', unit: 'ft_lb', min: 50, max: 200, required: true },
    { key: 'pressure_set', label: 'Tire pressure set', kind: 'measure', unit: 'psi', min: 20, max: 80, required: true },
    { key: 'tpms_reset', label: 'TPMS relearned or reset', kind: 'confirm', required: false },
    { key: 'photo_after', label: 'Photo of the finished wheels', kind: 'photo', photoKind: 'after', required: true },
    { key: 'customer_signature', label: 'Customer signature', kind: 'signature', required: true },
  ],
} as const;

/** The parts of an API error the SDK reads; the full shape is ProblemDetails in the schemas. */
export interface ProblemShape {
  type?: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  instance?: string;
  correlationId?: string;
  [extra: string]: unknown;
}

/** Whether an error body has the problem-details shape every API error uses (code, title, status). */
export function asProblem(body: unknown): ProblemShape | null {
  if (typeof body !== 'object' || body === null) return null;
  const p = body as Record<string, unknown>;
  return typeof p.code === 'string' && typeof p.title === 'string' && typeof p.status === 'number' && p.status >= 400 && p.status <= 599 ? (p as ProblemShape) : null;
}
