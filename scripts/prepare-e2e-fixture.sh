#!/usr/bin/env bash
# prepare-e2e-fixture.sh — prepare the E2E fixture DB the way CI does (#1614).
#
#   bash scripts/prepare-e2e-fixture.sh <db> [age-minutes]
#
# Steps, in CI's order: freshen every timestamp to now
# (tools/freshen-fixture.sh), seed the #1486 / #1791, #1986, #2057 and #2067 packets, migrate the
# schema (corescope-migrate; CORESCOPE_MIGRATE_BIN, default
# ./corescope-migrate), then the seeds that need the migrated schema.
#
# age-minutes (default 0) then moves every stored time back by that many
# minutes (tools/age-fixture.sh), so the DB looks as it would that long
# after CI prepared it, and a suite run against it sees the fixture at that
# age without waiting for it (scripts/e2e-fixture-age-audit.js). CI itself
# never passes an age.
set -euo pipefail

DB="${1:?Usage: prepare-e2e-fixture.sh <db> [age-minutes]}"
AGE="${2:-0}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATE="${CORESCOPE_MIGRATE_BIN:-./corescope-migrate}"

case "$AGE" in
  ''|*[!0-9]*) echo "ERROR: age-minutes must be a whole number, got '$AGE'" >&2; exit 2 ;;
esac
if [ ! -f "$DB" ]; then
  echo "ERROR: DB file not found: $DB" >&2
  exit 1
fi

bash "$ROOT/tools/freshen-fixture.sh" "$DB"
sqlite3 "$DB" < "$ROOT/test-fixtures/seed-1486-1791-packets.sql"
sqlite3 "$DB" < "$ROOT/test-fixtures/seed-1986-channel-data.sql"
sqlite3 "$DB" < "$ROOT/test-fixtures/seed-1986-channel-pictures.sql"
sqlite3 "$DB" < "$ROOT/test-fixtures/seed-2057-picture-details.sql"
sqlite3 "$DB" < "$ROOT/test-fixtures/seed-2067-message-airtime.sql"
# Server ASSERTs the schema is migrated and refuses to start otherwise
# (#1287); in prod the ingestor migrates, CI starts only the server.
"$MIGRATE" -db "$DB"
# After the migration: these need route_mask (#89) or inactive_nodes.
for seed in seed-2073-route-adverts seed-199-inactive-observer seed-245-advert-intervals seed-122-observer-comparison; do
  sqlite3 "$DB" < "$ROOT/test-fixtures/$seed.sql"
done

[ "$AGE" -eq 0 ] || bash "$ROOT/tools/age-fixture.sh" "$DB" "$AGE"
