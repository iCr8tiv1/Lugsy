import type { z } from 'zod';
import type {
  AddLocationRequest,
  AddVehicleRequest,
  CreateCustomerRequest,
  Customer,
  CustomerDetail,
  ListCustomersQuery,
  Location,
  UpdateCustomerRequest,
  UpdateLocationRequest,
  UpdateVehicleRequest,
  Vehicle,
} from '@lugsy/contracts';
import { emit, redactStoredResponses, type Tx } from '@lugsy/core';
import { cellsFor } from '../domain/geo';
import { prefixRange, searchWords } from '../domain/search';

/*
 * Customers, their vehicles and service locations. Every function runs inside the caller's
 * tenant transaction: row-level security limits it to the selected organization, and each
 * change emits its event in the same transaction.
 */

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : new Date(String(d)).toISOString());

const CUSTOMER_COLUMNS = 'id, name, email, phone, marketing_ok, texts_ok, version, created_at, updated_at, erased_at';
type CustomerRow = { id: string; name: string; email: string | null; phone: string | null; marketing_ok: boolean; texts_ok: boolean; version: number; created_at: Date; updated_at: Date; erased_at: Date | null };
const toCustomer = (r: CustomerRow): Customer => ({
  id: r.id,
  name: r.name,
  email: r.email,
  phone: r.phone,
  marketingOk: r.marketing_ok,
  textsOk: r.texts_ok,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
  erasedAt: r.erased_at ? iso(r.erased_at) : null,
});

const VEHICLE_COLUMNS = 'id, customer_id, year, make, model, trim, vin, plate, plate_region, front_tire_size, rear_tire_size, version, created_at';
type VehicleRow = {
  id: string; customer_id: string; year: number | null; make: string | null; model: string | null; trim: string | null;
  vin: string | null; plate: string | null; plate_region: string | null; front_tire_size: string | null; rear_tire_size: string | null;
  version: number; created_at: Date;
};
const toVehicle = (r: VehicleRow): Vehicle => ({
  id: r.id,
  customerId: r.customer_id,
  year: r.year,
  make: r.make,
  model: r.model,
  trim: r.trim,
  vin: r.vin,
  plate: r.plate,
  plateRegion: r.plate_region,
  frontTireSize: r.front_tire_size,
  rearTireSize: r.rear_tire_size,
  version: r.version,
  createdAt: iso(r.created_at),
});

const LOCATION_COLUMNS = `id, customer_id, label, address, h3_r9, site_notes, version, created_at,
  extensions.st_y(point::extensions.geometry) as lat, extensions.st_x(point::extensions.geometry) as lng`;
type LocationRow = {
  id: string; customer_id: string | null; label: string | null; address: Location['address']; h3_r9: string;
  site_notes: string | null; version: number; created_at: Date; lat: number; lng: number;
};
const toLocation = (r: LocationRow): Location => ({
  id: r.id,
  customerId: r.customer_id,
  label: r.label,
  address: r.address,
  lat: r.lat,
  lng: r.lng,
  h3r9: r.h3_r9,
  siteNotes: r.site_notes,
  version: r.version,
  createdAt: iso(r.created_at),
});

const first = <T>(rows: T[]): T => {
  const r = rows[0];
  if (r === undefined) throw new Error('expected a row');
  return r;
};

export type CreateResult = { ok: true; customer: Customer } | { ok: false; reason: 'possible_duplicate'; existing: string[] };

/** Active customers, other than `exceptId`, with this email or phone. Uses the (org_id, email/phone) indexes. */
async function findDuplicates(tx: Tx, email: string | null, phone: string | null, exceptId: string | null): Promise<string[]> {
  if (!email && !phone) return [];
  const { rows } = await tx.query<{ id: string }>(
    `select id from booking.customers
      where erased_at is null and ($3::uuid is null or id <> $3::uuid)
        and ((email is not null and lower(email) = $1) or (phone is not null and phone = $2))
      order by id limit 5`,
    [email, phone, exceptId],
  );
  return rows.map((r) => r.id);
}

export async function createCustomer(tx: Tx, input: Omit<z.output<typeof CreateCustomerRequest>, 'textsOk'> & { textsOk?: boolean | undefined }): Promise<CreateResult> {
  const email = input.email?.toLowerCase() ?? null;
  const phone = input.phone ?? null;
  if (!input.allowDuplicate) {
    const existing = await findDuplicates(tx, email, phone, null);
    if (existing.length > 0) return { ok: false, reason: 'possible_duplicate', existing };
  }
  const { rows } = await tx.query<CustomerRow>(
    `insert into booking.customers (org_id, name, email, phone, marketing_ok, texts_ok)
     values ((select core.current_org_id()), $1, $2, $3, $4, $5)
     returning ${CUSTOMER_COLUMNS}`,
    // Texts need a phone to go to; consent without one is not recorded.
    [input.name, email, phone, input.marketingOk, (input.textsOk ?? false) && phone !== null],
  );
  const customer = toCustomer(first(rows));
  await emit(tx, 'customer.created', { type: 'customer', id: customer.id }, {
    customerId: customer.id,
    hasEmail: customer.email !== null,
    hasPhone: customer.phone !== null,
    marketingOk: customer.marketingOk,
    textsOk: customer.textsOk,
  });
  return { ok: true, customer };
}

export async function listCustomers(
  tx: Tx,
  query: z.output<typeof ListCustomersQuery>,
): Promise<{ items: Customer[]; nextCursor: string | null }> {
  const values: unknown[] = [query.cursor ?? null, query.limit + 1];
  const filters: string[] = [];
  if (query.search !== undefined) {
    const words = searchWords(query.search);
    if (words.length === 0) return { items: [], nextCursor: null };
    for (const w of words) {
      const [lo, hi] = prefixRange(w);
      values.push(lo, hi);
      // Equality and prefix ranges are the comparisons row-level security lets Postgres index.
      filters.push(`and c.id in (select t.customer_id from booking.customer_search_terms t
                      where t.org_id = (select core.current_org_id()) and t.term ~>=~ $${values.length - 1} and t.term ~<~ $${values.length})`);
    }
  }
  const { rows } = await tx.query<CustomerRow>(
    `select ${CUSTOMER_COLUMNS.split(', ').map((col) => `c.${col}`).join(', ')} from booking.customers c
      where c.erased_at is null and ($1::uuid is null or c.id < $1::uuid)
      ${filters.join('\n      ')}
      order by c.id desc
      limit $2`,
    values,
  );
  const page = rows.slice(0, query.limit).map(toCustomer);
  return { items: page, nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null };
}

export async function getCustomer(tx: Tx, customerId: string): Promise<z.output<typeof CustomerDetail> | null> {
  const c = await tx.query<CustomerRow>(`select ${CUSTOMER_COLUMNS} from booking.customers where id = $1`, [customerId]);
  const row = c.rows[0];
  if (!row) return null;
  const [vehicles, locations] = [
    await tx.query<VehicleRow>(`select ${VEHICLE_COLUMNS} from booking.vehicles where customer_id = $1 and removed_at is null order by id`, [customerId]),
    await tx.query<LocationRow>(`select ${LOCATION_COLUMNS} from booking.locations where customer_id = $1 and removed_at is null order by id`, [customerId]),
  ];
  return { ...toCustomer(row), vehicles: vehicles.rows.map(toVehicle), locations: locations.rows.map(toLocation) };
}

export type UpdateResult =
  | { ok: true; customer: Customer }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'erased' }
  | { ok: false; reason: 'possible_duplicate'; existing: string[] }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

const UPDATABLE = { name: 'name', email: 'email', phone: 'phone', marketingOk: 'marketing_ok', textsOk: 'texts_ok' } as const;

export async function updateCustomer(tx: Tx, customerId: string, patch: z.output<typeof UpdateCustomerRequest>): Promise<UpdateResult> {
  if (!patch.allowDuplicate) {
    const existing = await findDuplicates(tx, patch.email?.toLowerCase() ?? null, patch.phone ?? null, customerId);
    if (existing.length > 0) return { ok: false, reason: 'possible_duplicate', existing };
  }
  const changed = (Object.keys(UPDATABLE) as Array<keyof typeof UPDATABLE>).filter((k) => k in patch);
  const values: unknown[] = [customerId, patch.version];
  const sets = changed.map((k) => {
    const v = k === 'email' ? (patch.email?.toLowerCase() ?? null) : patch[k];
    values.push(v ?? null);
    return `${UPDATABLE[k]} = $${values.length}`;
  });
  // Removing the phone withdraws texts too: consent was for that number.
  if ('phone' in patch && patch.phone === null) sets.push('texts_ok = false');
  const { rows } = await tx.query<CustomerRow>(
    `update booking.customers set ${sets.join(', ')} where id = $1 and version = $2 and erased_at is null returning ${CUSTOMER_COLUMNS}`,
    values,
  );
  const row = rows[0];
  if (!row) {
    const current = await tx.query<{ version: number; erased_at: Date | null }>('select version, erased_at from booking.customers where id = $1', [customerId]);
    const c = current.rows[0];
    if (!c) return { ok: false, reason: 'not_found' };
    if (c.erased_at) return { ok: false, reason: 'erased' };
    return { ok: false, reason: 'version_conflict', currentVersion: c.version };
  }
  const customer = toCustomer(row);
  await emit(tx, 'customer.updated', { type: 'customer', id: customer.id }, { customerId: customer.id, version: customer.version, changed });
  return { ok: true, customer };
}

/** Vehicles and locations can be added to active customers only; an erased customer reads as missing. */
async function customerIsActive(tx: Tx, customerId: string): Promise<boolean> {
  const { rows } = await tx.query('select 1 from booking.customers where id = $1 and erased_at is null', [customerId]);
  return rows.length === 1;
}

/**
 * Adds a vehicle. `fitment` names the catalog vehicle it was picked from (source and the source's own id,
 * ADR 0035), so the same spec can be looked up later whatever the catalog's row ids become.
 */
export async function addVehicle(
  tx: Tx,
  customerId: string,
  input: z.output<typeof AddVehicleRequest>,
  opts: { fitment?: { source: string; ref: string } | undefined } = {},
): Promise<Vehicle | null> {
  if (!(await customerIsActive(tx, customerId))) return null;
  const { rows } = await tx.query<VehicleRow>(
    `insert into booking.vehicles (org_id, customer_id, year, make, model, trim, vin, plate, plate_region, front_tire_size, rear_tire_size, fitment_provider, fitment_id)
     values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     returning ${VEHICLE_COLUMNS}`,
    [
      customerId,
      input.year ?? null,
      input.make ?? null,
      input.model ?? null,
      input.trim ?? null,
      input.vin?.toUpperCase() ?? null,
      input.plate?.toUpperCase() ?? null,
      input.plateRegion?.toUpperCase() ?? null,
      input.frontTireSize ?? null,
      input.rearTireSize && input.rearTireSize !== input.frontTireSize ? input.rearTireSize : null,
      opts.fitment?.source ?? null,
      opts.fitment?.ref ?? null,
    ],
  );
  const vehicle = toVehicle(first(rows));
  await emit(tx, 'vehicle.added', { type: 'vehicle', id: vehicle.id }, {
    customerId,
    vehicleId: vehicle.id,
    year: vehicle.year,
    make: vehicle.make,
    model: vehicle.model,
    hasTireSize: vehicle.frontTireSize !== null,
  });
  return vehicle;
}

/** The map point is required here: the API looks an address up before calling when none was sent. */
export async function addLocation(tx: Tx, customerId: string, input: z.output<typeof AddLocationRequest> & { lat: number; lng: number }): Promise<Location | null> {
  if (!(await customerIsActive(tx, customerId))) return null;
  const { h3r9, h3r7 } = cellsFor(input.lat, input.lng);
  const { rows } = await tx.query<LocationRow>(
    `insert into booking.locations (org_id, customer_id, label, address, point, h3_r9, site_notes)
     values ((select core.current_org_id()), $1, $2, $3::jsonb,
             extensions.st_setsrid(extensions.st_makepoint($5, $4), 4326)::extensions.geography, $6, $7)
     returning ${LOCATION_COLUMNS}`,
    [customerId, input.label ?? null, JSON.stringify(input.address), input.lat, input.lng, h3r9, input.siteNotes ?? null],
  );
  const location = toLocation(first(rows));
  await emit(tx, 'location.added', { type: 'location', id: location.id }, { customerId, locationId: location.id, h3r7 });
  return location;
}

// Corrections ---------------------------------------------------------

export type ChildUpdateResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

const VEHICLE_UPDATABLE = {
  year: 'year',
  make: 'make',
  model: 'model',
  trim: 'trim',
  vin: 'vin',
  plate: 'plate',
  plateRegion: 'plate_region',
  frontTireSize: 'front_tire_size',
  rearTireSize: 'rear_tire_size',
} as const;
const UPPERCASED = new Set(['vin', 'plate', 'plateRegion']);

async function childConflict(tx: Tx, table: 'vehicles' | 'locations', id: string, customerId: string) {
  const { rows } = await tx.query<{ version: number }>(
    `select version from booking.${table} where id = $1 and customer_id = $2 and removed_at is null`,
    [id, customerId],
  );
  const v = rows[0]?.version;
  return v === undefined ? ({ ok: false, reason: 'not_found' } as const) : ({ ok: false, reason: 'version_conflict', currentVersion: v } as const);
}

export async function updateVehicle(
  tx: Tx,
  customerId: string,
  vehicleId: string,
  patch: z.output<typeof UpdateVehicleRequest>,
): Promise<ChildUpdateResult<Vehicle>> {
  const changed = (Object.keys(VEHICLE_UPDATABLE) as Array<keyof typeof VEHICLE_UPDATABLE>).filter((k) => k in patch);
  const values: unknown[] = [vehicleId, customerId, patch.version];
  const sets = changed.map((k) => {
    const raw = patch[k] ?? null;
    values.push(typeof raw === 'string' && UPPERCASED.has(k) ? raw.toUpperCase() : raw);
    return `${VEHICLE_UPDATABLE[k]} = $${values.length}`;
  });
  const { rows } = await tx.query<VehicleRow>(
    `update booking.vehicles set ${sets.join(', ')}
      where id = $1 and customer_id = $2 and version = $3 and removed_at is null
      returning ${VEHICLE_COLUMNS}`,
    values,
  );
  const row = rows[0];
  if (!row) return childConflict(tx, 'vehicles', vehicleId, customerId);
  const vehicle = toVehicle(row);
  await emit(tx, 'vehicle.updated', { type: 'vehicle', id: vehicle.id }, { customerId, vehicleId: vehicle.id, version: vehicle.version, changed });
  return { ok: true, value: vehicle };
}

export async function updateLocation(
  tx: Tx,
  customerId: string,
  locationId: string,
  patch: z.output<typeof UpdateLocationRequest>,
): Promise<ChildUpdateResult<Location>> {
  const values: unknown[] = [locationId, customerId, patch.version];
  const sets: string[] = [];
  const changed: Array<'label' | 'siteNotes' | 'place'> = [];
  if ('label' in patch) {
    values.push(patch.label ?? null);
    sets.push(`label = $${values.length}`);
    changed.push('label');
  }
  if ('siteNotes' in patch) {
    values.push(patch.siteNotes ?? null);
    sets.push(`site_notes = $${values.length}`);
    changed.push('siteNotes');
  }
  let h3r7: string | undefined;
  if (patch.place) {
    const cells = cellsFor(patch.place.lat, patch.place.lng);
    h3r7 = cells.h3r7;
    values.push(JSON.stringify(patch.place.address), patch.place.lat, patch.place.lng, cells.h3r9);
    const n = values.length;
    sets.push(
      `address = $${n - 3}::jsonb`,
      `point = extensions.st_setsrid(extensions.st_makepoint($${n - 1}, $${n - 2}), 4326)::extensions.geography`,
      `h3_r9 = $${n}`,
    );
    changed.push('place');
  }
  const { rows } = await tx.query<LocationRow>(
    `update booking.locations set ${sets.join(', ')}
      where id = $1 and customer_id = $2 and version = $3 and removed_at is null
      returning ${LOCATION_COLUMNS}`,
    values,
  );
  const row = rows[0];
  if (!row) return childConflict(tx, 'locations', locationId, customerId);
  const location = toLocation(row);
  await emit(tx, 'location.updated', { type: 'location', id: location.id }, {
    customerId,
    locationId: location.id,
    version: location.version,
    changed,
    ...(h3r7 === undefined ? {} : { h3r7 }),
  });
  return { ok: true, value: location };
}

/** Removes a vehicle or location from the customer's current list. The row stays so past jobs keep their link. */
export async function removeVehicle(tx: Tx, customerId: string, vehicleId: string): Promise<{ id: string; removedAt: string } | null> {
  const { rows } = await tx.query<{ id: string; removed_at: Date }>(
    'update booking.vehicles set removed_at = now() where id = $1 and customer_id = $2 and removed_at is null returning id, removed_at',
    [vehicleId, customerId],
  );
  const row = rows[0];
  if (!row) return null;
  await emit(tx, 'vehicle.removed', { type: 'vehicle', id: row.id }, { customerId, vehicleId: row.id });
  return { id: row.id, removedAt: iso(row.removed_at) };
}

export async function removeLocation(tx: Tx, customerId: string, locationId: string): Promise<{ id: string; removedAt: string } | null> {
  const { rows } = await tx.query<{ id: string; removed_at: Date }>(
    'update booking.locations set removed_at = now() where id = $1 and customer_id = $2 and removed_at is null returning id, removed_at',
    [locationId, customerId],
  );
  const row = rows[0];
  if (!row) return null;
  await emit(tx, 'location.removed', { type: 'location', id: row.id }, { customerId, locationId: row.id });
  return { id: row.id, removedAt: iso(row.removed_at) };
}

// Erasure -------------------------------------------------------------

/**
 * Erases a customer's personal details on request, in one transaction:
 * - customer: name becomes "Erased customer"; email, phone and app login are cleared
 * - vehicles: VIN, plate and plate region cleared; make, model and year kept for job history
 * - locations: address, label and notes cleared, the fine H3 cell dropped, and the map point
 *   snapped to a ~5 km grid so demand history stays roughly right without pointing at a home
 * - search terms: removed by the database trigger
 * - stored API responses about the customer: replaced with a short problem (core)
 * Ids stay, so jobs, payments and the event history remain intact and anonymous.
 * Erasing an already erased customer changes nothing and emits nothing.
 */
export async function eraseCustomer(tx: Tx, customerId: string): Promise<Customer | null> {
  const { rows } = await tx.query<CustomerRow>(
    `update booking.customers
        set name = 'Erased customer', email = null, phone = null, user_id = null, marketing_ok = false, texts_ok = false, erased_at = now()
      where id = $1 and erased_at is null
      returning ${CUSTOMER_COLUMNS}`,
    [customerId],
  );
  const row = rows[0];
  if (!row) {
    const existing = await tx.query<CustomerRow>(`select ${CUSTOMER_COLUMNS} from booking.customers where id = $1`, [customerId]);
    const already = existing.rows[0];
    return already ? toCustomer(already) : null;
  }
  const vehicles = await tx.query(
    `update booking.vehicles set vin = null, plate = null, plate_region = null, removed_at = coalesce(removed_at, now())
      where customer_id = $1 returning id`,
    [customerId],
  );
  const locations = await tx.query(
    `update booking.locations
        set address = '{}'::jsonb, label = null, site_notes = null, h3_r9 = null,
            point = extensions.st_snaptogrid(point::extensions.geometry, 0.05)::extensions.geography,
            removed_at = coalesce(removed_at, now())
      where customer_id = $1 returning id`,
    [customerId],
  );
  for (const id of [customerId, ...vehicles.rows.map((r) => String(r.id)), ...locations.rows.map((r) => String(r.id))]) {
    await redactStoredResponses(tx, id, { status: 410, code: 'customer.erased', title: 'This customer’s details were erased' });
  }
  await emit(tx, 'customer.erased', { type: 'customer', id: customerId }, {
    customerId,
    vehicles: vehicles.rows.length,
    locations: locations.rows.length,
  });
  return toCustomer(row);
}

// Job site --------------------------------------------------------------

/**
 * The customer, vehicle and location a job points at, for the person doing it. Removed vehicles and
 * locations still show (the job was booked with them); an erased customer shows as erased, with no
 * contact details, vehicle identifiers or address.
 */
export async function getJobSite(tx: Tx, refs: { customerId: string; vehicleId: string; locationId: string }) {
  const c = await tx.query<{ id: string; name: string; phone: string | null; erased_at: Date | null }>(
    'select id, name, phone, erased_at from booking.customers where id = $1',
    [refs.customerId],
  );
  const customer = c.rows[0];
  if (!customer) return null;
  const erased = customer.erased_at !== null;
  const v = await tx.query<VehicleRow>(`select ${VEHICLE_COLUMNS} from booking.vehicles where id = $1 and customer_id = $2`, [refs.vehicleId, refs.customerId]);
  const l = erased ? { rows: [] as LocationRow[] } : await tx.query<LocationRow>(`select ${LOCATION_COLUMNS} from booking.locations where id = $1 and customer_id = $2`, [refs.locationId, refs.customerId]);
  const vehicle = v.rows[0] ? toVehicle(v.rows[0]) : null;
  const location = l.rows[0] ? toLocation(l.rows[0]) : null;
  return {
    customer: { id: customer.id, name: customer.name, phone: customer.phone, erased },
    vehicle: vehicle && {
      id: vehicle.id,
      year: vehicle.year,
      make: vehicle.make,
      model: vehicle.model,
      trim: vehicle.trim,
      plate: erased ? null : vehicle.plate,
      frontTireSize: vehicle.frontTireSize,
      rearTireSize: vehicle.rearTireSize,
    },
    location: location && { id: location.id, label: location.label, address: location.address, lat: location.lat, lng: location.lng, siteNotes: location.siteNotes },
  };
}

/**
 * Where jobs are and what wheels they need, for route planning: each location's point and city, and
 * each vehicle's tire sizes. A location of an erased customer has no point (its address is gone).
 */
export async function planningFacts(
  tx: Tx,
  refs: { locationIds: readonly string[]; vehicleIds: readonly string[] },
): Promise<{ locations: Map<string, { lat: number; lng: number; city: string }>; vehicles: Map<string, { frontTireSize: string | null; rearTireSize: string | null }> }> {
  const locations = new Map<string, { lat: number; lng: number; city: string }>();
  const vehicles = new Map<string, { frontTireSize: string | null; rearTireSize: string | null }>();
  if (refs.locationIds.length > 0) {
    const l = await tx.query<{ id: string; lat: number; lng: number; city: string }>(
      `select l.id, extensions.st_y(l.point::extensions.geometry) as lat, extensions.st_x(l.point::extensions.geometry) as lng, l.address->>'city' as city
         from booking.locations l join booking.customers c on c.id = l.customer_id
        where l.id = any($1::uuid[]) and c.erased_at is null`,
      [refs.locationIds],
    );
    for (const r of l.rows) locations.set(r.id, { lat: r.lat, lng: r.lng, city: r.city ?? '' });
  }
  if (refs.vehicleIds.length > 0) {
    const v = await tx.query<{ id: string; front_tire_size: string | null; rear_tire_size: string | null }>('select id, front_tire_size, rear_tire_size from booking.vehicles where id = any($1::uuid[])', [refs.vehicleIds]);
    for (const r of v.rows) vehicles.set(r.id, { frontTireSize: r.front_tire_size, rearTireSize: r.rear_tire_size });
  }
  return { locations, vehicles };
}

/**
 * Labels for a list of jobs: each customer's name (null once erased) and each place's city. Never the street
 * address or contact details: the list shows who and roughly where, the job panel shows the rest.
 */
export async function jobListLabels(
  tx: Tx,
  refs: { customerIds: readonly string[]; locationIds: readonly string[] },
): Promise<{ customers: Map<string, string | null>; cities: Map<string, string> }> {
  const customers = new Map<string, string | null>();
  const cities = new Map<string, string>();
  if (refs.customerIds.length > 0) {
    const c = await tx.query<{ id: string; name: string; erased_at: Date | null }>(
      'select id, name, erased_at from booking.customers where id = any($1::uuid[])',
      [refs.customerIds],
    );
    for (const r of c.rows) customers.set(r.id, r.erased_at ? null : r.name);
  }
  if (refs.locationIds.length > 0) {
    const l = await tx.query<{ id: string; city: string | null }>(
      `select l.id, l.address->>'city' as city from booking.locations l join booking.customers c on c.id = l.customer_id
        where l.id = any($1::uuid[]) and c.erased_at is null`,
      [refs.locationIds],
    );
    for (const r of l.rows) if (r.city) cities.set(r.id, r.city);
  }
  return { customers, cities };
}
