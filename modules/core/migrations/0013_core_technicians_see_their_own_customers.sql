-- Least privilege for field work: technicians no longer browse or search all customers. They see the
-- customer, vehicle and location of a job they are assigned to, while it is active (GET /v1/jobs/{id}/site).
alter table core.roles no force row level security;
update core.roles set permissions = array_remove(permissions, 'customers.read')
 where org_id is null and key = 'technician';
alter table core.roles force row level security;
