-- #1183: observers with known scores. Apply to a migrated copy of the e2e
-- fixture (test-issue-1183-observer-score-e2e.js). Synthetic keys and names
-- only. The clock offsets come from the test's /api/observers/clock-skew
-- stub (the fixture has no multi-observer packets to calibrate from).
--   1183d1...: Online, own GPS, packets with the status, neighbour reports
--              1 h ago -> 100.
--   1183d2...: Stale (status 2 h ago), no position, packets with the
--              status -> 100 - 15 - 20 = 65.
--   1183d3...: Online, GPS, last packet 2 h before the status (-10), naive
--              timestamps 1 h ago + a 4000 s offset (critical; clock capped
--              at -20), neighbour reports stopped 60 h ago, past the 48 h default (-10) -> 60.
--   1183d4...: Online, no position (-20), never a packet (-20), a 400 s
--              offset (warning, -10) -> 50. Its name carries markup.
--   1183d5...: Offline (3 days), GPS -> 70, capped at 30.
--   1183d6...: as 1183d1, but its last neighbour report is 30 h old: inside
--              the 48 h default, so it costs nothing -> 100 (under the old
--              24 h default it would be 90).
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('1183d10000000000000000000000000000000000000000000000000000000001', 'E2E 1183 Perfect node', 'repeater', 55.6761, 12.5683, datetime('now', '-1 day'), datetime('now'), 1),
 ('1183d30000000000000000000000000000000000000000000000000000000003', 'E2E 1183 Lag node', 'repeater', 55.40, 10.38, datetime('now', '-1 day'), datetime('now'), 1),
 ('1183d50000000000000000000000000000000000000000000000000000000005', 'E2E 1183 Offline node', 'repeater', 57.05, 9.92, datetime('now', '-4 days'), datetime('now', '-3 days'), 1),
 ('1183d60000000000000000000000000000000000000000000000000000000006', 'E2E 1183 Quiet node', 'repeater', 56.15, 10.20, datetime('now', '-1 day'), datetime('now'), 1);

INSERT INTO observers (id, name, iata, first_seen, last_seen, packet_count, last_packet_at, clock_skew_seconds, clock_skew_count_24h, clock_last_naive_at, last_neighbors_report_at) VALUES
 ('1183d10000000000000000000000000000000000000000000000000000000001', 'E2E 1183 Perfect', 'CPH', datetime('now', '-1 day'),
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 9, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), NULL, 0, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hour')),
 ('1183d20000000000000000000000000000000000000000000000000000000002', 'E2E 1183 Stale', 'CPH', datetime('now', '-1 day'),
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 hours'), 7, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 hours'), NULL, 0, NULL, NULL),
 ('1183d30000000000000000000000000000000000000000000000000000000003', 'E2E 1183 Lag', 'CPH', datetime('now', '-1 day'),
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 hours'), 1800, 4, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hour'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-60 hours')),
 ('1183d40000000000000000000000000000000000000000000000000000000004', 'E2E 1183 Never <img src=x onerror="window.__xss1183=1">', NULL, datetime('now', '-1 day'),
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 0, NULL, NULL, 0, NULL, NULL),
 ('1183d50000000000000000000000000000000000000000000000000000000005', 'E2E 1183 Offline', 'CPH', datetime('now', '-4 days'),
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 days'), 3, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 days'), NULL, 0, NULL, NULL),
 ('1183d60000000000000000000000000000000000000000000000000000000006', 'E2E 1183 Quiet', 'CPH', datetime('now', '-1 day'),
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 6, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), NULL, 0, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 hours'));
