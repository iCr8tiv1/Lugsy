-- Quote lines keep the order the engine produced them in (tire, services, fees, tax).
-- Expand-only: a new column with a default.
alter table quote.quote_lines add column position smallint not null default 0;
