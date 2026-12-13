-- System audit (ADR 0032): duplicates of the covering indexes core.apply_tenant_rules made for the same
-- tenant foreign keys. Each one only slowed every route write.
drop index dispatch.route_stops_job_idx;
drop index dispatch.route_stops_route_idx;
