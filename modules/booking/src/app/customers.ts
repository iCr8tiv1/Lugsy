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
  Vehicle,
} from '@lugsy/contracts';
import { emit, type Tx } from '@lugsy/core';
import { cellsFor, likeContains } from '../domain/geo';

/*
 * Customers, their vehicles and service locations. Every function runs inside the caller's
 * tenant transaction: row-level security limits it to the selected organization, and each
 * change emits its event in the same transaction.
 */

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : new Date(String(d)).toISOString());

const CUSTOMER_COLUMNS = 'id, name, email, phone, marketing_ok, version, created_at, updated_at';
type CustomerRow = { id: string; name: string; email: string | null; phone: string | null; marketing_ok: boolean; version: number; created_at: Date; updated_at: Date };
const toCustomer = (r: CustomerRow): Customer => ({
  id: r.id,
  name: r.name,
  email: r.email,
  phone: r.phone,
  marketingOk: r.marketing_ok,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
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

export async function createCustomer(tx: Tx, input: z.output<typeof CreateCustomerRequest>): Promise<Customer> {
  const { rows } = await tx.query<CustomerRow>(
    `insert into booking.customers (org_id, name, email, phone, marketing_ok)
     values ((select core.current_org_id()), $1, $2, $3, $4)
     returning ${CUSTOMER_COLUMNS}`,
    [input.name, input.email?.toLowerCase() ?? null, input.phone ?? null, input.marketingOk],
  );
  const customer = toCustomer(first(rows));
  await emit(tx, 'customer.created', { type: 'customer', id: customer.id }, {
    customerId: customer.id,
    hasEmail: customer.email !== null,
    hasPhone: customer.phone !== null,
    marketingOk: customer.marketingOk,
  });
  return customer;
}

export async function listCustomers(
  tx: Tx,
  query: z.output<typeof ListCustomersQuery>,
): Promise<{ items: Customer[]; nextCursor: string | null }> {
  const term = query.search?.toLowerCase();
  const digits = query.search?.replace(/\D/g, '') ?? '';
  const { rows } = await tx.query<CustomerRow>(
    `select ${CUSTOMER_COLUMNS} from booking.customers
      where ($1::uuid is null or id < $1::uuid)
        and ($2::text is null
             or lower(name) like $2 escape '\\'
             or lower(email) like $2 escape '\\'
             or ($3::text is not null and phone like $3 escape '\\'))
      order by id desc
      limit $4`,
    [query.cursor ?? null, term ? likeContains(term) : null, digits.length >= 3 ? likeContains(digits) : null, query.limit + 1],
  );
  const page = rows.slice(0, query.limit).map(toCustomer);
  return { items: page, nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null };
}

export async function getCustomer(tx: Tx, customerId: string): Promise<z.output<typeof CustomerDetail> | null> {
  const c = await tx.query<CustomerRow>(`select ${CUSTOMER_COLUMNS} from booking.customers where id = $1`, [customerId]);
  const row = c.rows[0];
  if (!row) return null;
  const [vehicles, locations] = [
    await tx.query<VehicleRow>(`select ${VEHICLE_COLUMNS} from booking.vehicles where customer_id = $1 order by id`, [customerId]),
    await tx.query<LocationRow>(`select ${LOCATION_COLUMNS} from booking.locations where customer_id = $1 order by id`, [customerId]),
  ];
  return { ...toCustomer(row), vehicles: vehicles.rows.map(toVehicle), locations: locations.rows.map(toLocation) };
}

export type UpdateResult =
  | { ok: true; customer: Customer }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

const UPDATABLE = { name: 'name', email: 'email', phone: 'phone', marketingOk: 'marketing_ok' } as const;

export async function updateCustomer(tx: Tx, customerId: string, patch: z.output<typeof UpdateCustomerRequest>): Promise<UpdateResult> {
  const changed = (Object.keys(UPDATABLE) as Array<keyof typeof UPDATABLE>).filter((k) => k in patch);
  const values: unknown[] = [customerId, patch.version];
  const sets = changed.map((k) => {
    const v = k === 'email' ? (patch.email?.toLowerCase() ?? null) : patch[k];
    values.push(v ?? null);
    return `${UPDATABLE[k]} = $${values.length}`;
  });
  const { rows } = await tx.query<CustomerRow>(
    `update booking.customers set ${sets.join(', ')} where id = $1 and version = $2 returning ${CUSTOMER_COLUMNS}`,
    values,
  );
  const row = rows[0];
  if (!row) {
    const current = await tx.query<{ version: number }>('select version from booking.customers where id = $1', [customerId]);
    const v = current.rows[0]?.version;
    return v === undefined ? { ok: false, reason: 'not_found' } : { ok: false, reason: 'version_conflict', currentVersion: v };
  }
  const customer = toCustomer(row);
  await emit(tx, 'customer.updated', { type: 'customer', id: customer.id }, { customerId: customer.id, version: customer.version, changed });
  return { ok: true, customer };
}

async function customerExists(tx: Tx, customerId: string): Promise<boolean> {
  const { rows } = await tx.query('select 1 from booking.customers where id = $1', [customerId]);
  return rows.length === 1;
}

export async function addVehicle(tx: Tx, customerId: string, input: z.output<typeof AddVehicleRequest>): Promise<Vehicle | null> {
  if (!(await customerExists(tx, customerId))) return null;
  const { rows } = await tx.query<VehicleRow>(
    `insert into booking.vehicles (org_id, customer_id, year, make, model, trim, vin, plate, plate_region, front_tire_size, rear_tire_size)
     values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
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

export async function addLocation(tx: Tx, customerId: string, input: z.output<typeof AddLocationRequest>): Promise<Location | null> {
  if (!(await customerExists(tx, customerId))) return null;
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
