-- Feature flags for the vehicle catalog (ADR 0035). Both start off for everyone.
insert into core.feature_flags (key, description) values
  ('catalog_vehicle_search', 'The booking site asks for year, make, model and trim and shows the tires that fit, priced by the catalog rules.'),
  ('catalog_wheels', 'Wheels and wheel-and-tire packages in the vehicle catalog (shown once wheel orders run through jobs and supply).');
