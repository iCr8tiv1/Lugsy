#!/usr/bin/env bash
# Builds a fresh database from zero, applies every migration in order, then runs every SQL test.
# Needs: psql, and DATABASE_URL pointing at a server with PostGIS (the database itself is recreated).
set -euo pipefail
: "${DATABASE_URL:?Set DATABASE_URL, e.g. postgres://postgres:postgres@localhost:5432/postgres}"
DB_NAME="lugsy_test_$(date +%s)"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ADMIN_URL="$DATABASE_URL"
TEST_URL="${DATABASE_URL%/*}/${DB_NAME}"

psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -c "create database ${DB_NAME}"
trap 'psql "$ADMIN_URL" -q -c "drop database if exists ${DB_NAME} with (force)" >/dev/null' EXIT

for f in "$ROOT"/migrations/*.sql; do
  echo "migrate  $(basename "$f")"
  psql "$TEST_URL" -v ON_ERROR_STOP=1 -q -f "$f" >/dev/null
done

status=0
for f in "$ROOT"/tests/*.sql; do
  echo "test     $(basename "$f")"
  out="$(psql "$TEST_URL" -q -f "$f" 2>&1)" || true
  echo "$out" | grep -E "PASS|FAIL" | sed -E 's/^psql:[^ ]+ //; s/^NOTICE:  //' || true
  if ! echo "$out" | grep -q "ALL TESTS PASSED" || echo "$out" | grep -q "FAIL"; then status=1; fi
done
[ "$status" -eq 0 ] && echo "database tests passed" || { echo "database tests FAILED"; exit 1; }
