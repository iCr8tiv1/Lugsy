#!/usr/bin/env bash
# Builds a fresh database from zero with the migration runner, proves a second run is a no-op,
# then runs every SQL test. Needs psql, pnpm, and DATABASE_URL pointing at a server with PostGIS.
set -euo pipefail
: "${DATABASE_URL:?Set DATABASE_URL, e.g. postgres://postgres:postgres@localhost:5432/postgres}"
DB_NAME="lugsy_test_$(date +%s)"
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
ADMIN_URL="$DATABASE_URL"
TEST_URL="${DATABASE_URL%/*}/${DB_NAME}"

psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -c "create database ${DB_NAME}"
trap 'psql "$ADMIN_URL" -q -c "drop database if exists ${DB_NAME} with (force)" >/dev/null' EXIT

echo "-- first run"
DATABASE_URL="$TEST_URL" pnpm --dir "$ROOT" --filter @lugsy/db -s migrate
echo "-- second run (must change nothing)"
second="$(DATABASE_URL="$TEST_URL" pnpm --dir "$ROOT" --filter @lugsy/db -s migrate 2>&1)"
echo "$second"
echo "$second" | grep -q "database is up to date" || { echo "second migrate run was not a no-op"; exit 1; }

status=0
for f in "$ROOT"/packages/db/tests/*.sql; do
  echo "test     $(basename "$f")"
  out="$(psql "$TEST_URL" -q -f "$f" 2>&1)" || true
  echo "$out" | grep -E "PASS|FAIL" | sed -E 's/^psql:[^ ]+ //; s/^NOTICE:  //' || true
  if ! echo "$out" | grep -q "ALL TESTS PASSED" || echo "$out" | grep -q "FAIL"; then status=1; fi
done
echo "test     module and API suites against Postgres (every package's test:db script)"
LUGSY_TEST_DATABASE_URL="$TEST_URL" pnpm --dir "$ROOT" -r --if-present --workspace-concurrency=1 -s test:db || status=1

[ "$status" -eq 0 ] && echo "database tests passed" || { echo "database tests FAILED"; exit 1; }
