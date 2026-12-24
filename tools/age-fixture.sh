#!/usr/bin/env bash
# age-fixture.sh — move every stored time in a fixture DB back by N minutes (#1614).
#
#   bash tools/age-fixture.sh <db> <minutes>
#
# After tools/freshen-fixture.sh (or scripts/prepare-e2e-fixture.sh) the DB
# looks as it does right after CI prepared it; this makes it look as it
# would <minutes> later, so an E2E suite can be run against an old fixture
# without waiting for it to age.
#
# Moved: ISO 8601 text times (…T…Z with or without fractional seconds, and
# "YYYY-MM-DD HH:MM:SS") in any column, and integer Unix times in seconds or
# milliseconds in columns named timestamp, first_seen, last_seen, at or *_at.
# Day keys (YYYY-MM-DD), counts and durations stay.
set -euo pipefail

DB="${1:?Usage: age-fixture.sh <db> <minutes>}"
AGE="${2:?Usage: age-fixture.sh <db> <minutes>}"
case "$AGE" in
  ''|*[!0-9]*) echo "ERROR: minutes must be a whole number, got '$AGE'" >&2; exit 2 ;;
esac
if [ ! -f "$DB" ]; then
  echo "ERROR: DB file not found: $DB" >&2
  exit 1
fi

D="[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]"
T="[0-9][0-9]:[0-9][0-9]:[0-9][0-9]"
{
  echo "BEGIN;"
  for t in $(sqlite3 "$DB" "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"); do
    [ "$(sqlite3 "$DB" "SELECT EXISTS(SELECT 1 FROM \"$t\")")" = 1 ] || continue
    sqlite3 -separator ' ' "$DB" "SELECT name, upper(type) FROM pragma_table_info('$t')" | while read -r c type; do
      case "$type" in
        TEXT|'')
          echo "UPDATE \"$t\" SET \"$c\" = strftime('%Y-%m-%dT%H:%M:%SZ', \"$c\", '-$AGE minutes') WHERE \"$c\" GLOB '${D}T${T}Z';"
          echo "UPDATE \"$t\" SET \"$c\" = strftime('%Y-%m-%dT%H:%M:%fZ', \"$c\", '-$AGE minutes') WHERE \"$c\" GLOB '${D}T${T}.*Z';"
          echo "UPDATE \"$t\" SET \"$c\" = strftime('%Y-%m-%d %H:%M:%S', \"$c\", '-$AGE minutes') WHERE \"$c\" GLOB '${D} ${T}';"
          ;;
        INTEGER)
          case "$c" in
            timestamp|first_seen|last_seen|at|*_at)
              echo "UPDATE \"$t\" SET \"$c\" = \"$c\" - $AGE * 60 WHERE typeof(\"$c\") = 'integer' AND \"$c\" BETWEEN 1000000000 AND 9999999999;"
              echo "UPDATE \"$t\" SET \"$c\" = \"$c\" - $AGE * 60000 WHERE typeof(\"$c\") = 'integer' AND \"$c\" BETWEEN 1000000000000 AND 9999999999999;"
              ;;
          esac
          ;;
      esac
    done
  done
  echo "COMMIT;"
} | sqlite3 "$DB"
echo "Fixture times moved back $AGE minutes in $DB"
