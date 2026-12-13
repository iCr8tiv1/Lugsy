-- 0025 repeated limits that 0005 (lugsy_api) and 0009 (lugsy_workers) already set, and loosened the
-- idle-in-transaction limits while doing so. Restore the original, tighter ones. Statement and lock
-- limits are unchanged: lugsy_api 15s / 5s, lugsy_workers 60s / 5s.
alter role lugsy_api set idle_in_transaction_session_timeout = '30s';
alter role lugsy_workers set idle_in_transaction_session_timeout = '60s';
