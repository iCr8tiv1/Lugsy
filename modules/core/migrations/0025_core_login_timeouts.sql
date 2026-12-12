-- Bound every statement and every idle-in-transaction session for the two application logins. Role
-- settings apply at login, so they hold for any driver and through a connection pooler (a pooler may
-- refuse startup parameters it does not know, so the programs do not send these themselves).
-- The API answers people, so its limit is short; the workers run sweeps and plans, so theirs is longer.
alter role lugsy_api set statement_timeout = '15s';
alter role lugsy_api set idle_in_transaction_session_timeout = '60s';
alter role lugsy_workers set statement_timeout = '60s';
alter role lugsy_workers set idle_in_transaction_session_timeout = '120s';
