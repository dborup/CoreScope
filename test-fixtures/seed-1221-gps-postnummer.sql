-- #1221: GPS observers with the postnummer of their own position. Apply to a
-- migrated copy of the e2e fixture (test-issue-1221-gps-postnummer-e2e.js).
-- Synthetic keys and names only.
--   1221c1...: its own node row in 8200 Aarhus N (Skejby)  -> "GPS · 8200 Aarhus N".
--   1221c2...: its own node row in Berlin, outside Denmark -> "GPS".
--   1221c5...: its own node row in Flensburg (DE), within 10 km of
--              6340 Kruså but outside Denmark -> "GPS" (#1224 F1).
--   1221c4...: its own node row in 2665 Vallensbæk Strand, the longest
--              code and town in the asset (22 characters) -> must fit a phone.
--   1221c3...: no node row, two Aarhus C neighbours -> "≈ 8000 Aarhus C"
--              (the #1122 estimate, unchanged).
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('1221c10000000000000000000000000000000000000000000000000000000001', 'E2E 1221 Aarhus N observer', 'repeater', 56.1930, 10.1720, datetime('now', '-1 day'), datetime('now'), 1),
 ('1221c20000000000000000000000000000000000000000000000000000000002', 'E2E 1221 Berlin observer', 'repeater', 52.5200, 13.4050, datetime('now', '-1 day'), datetime('now'), 1),
 ('1221c40000000000000000000000000000000000000000000000000000000004', 'E2E 1221 Vallensbæk observer', 'repeater', 55.6224, 12.3834, datetime('now', '-1 day'), datetime('now'), 1),
 ('1221c50000000000000000000000000000000000000000000000000000000005', 'E2E 1221 Flensburg observer', 'repeater', 54.7833, 9.4333, datetime('now', '-1 day'), datetime('now'), 1),
 ('1221b10000000000000000000000000000000000000000000000000000000001', 'E2E 1221 Aarhus repeater', 'repeater', 56.1572, 10.2107, datetime('now', '-1 day'), datetime('now'), 1),
 ('1221b20000000000000000000000000000000000000000000000000000000002', 'E2E 1221 Aarhus repeater 2', 'repeater', 56.1550, 10.2050, datetime('now', '-1 day'), datetime('now'), 1);

INSERT INTO observers (id, name, iata, first_seen, last_seen, packet_count) VALUES
 ('1221c10000000000000000000000000000000000000000000000000000000001', 'E2E 1221 Aarhus N', 'AAR', datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 9),
 ('1221c20000000000000000000000000000000000000000000000000000000002', 'E2E 1221 Berlin', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 7),
 ('1221c30000000000000000000000000000000000000000000000000000000003', 'E2E 1221 Estimate', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
 ('1221c40000000000000000000000000000000000000000000000000000000004', 'E2E 1221 Vallensbæk', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 4),
 ('1221c50000000000000000000000000000000000000000000000000000000005', 'E2E 1221 Flensburg', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 3);

INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES
 ('1221c30000000000000000000000000000000000000000000000000000000003', '1221b10000000000000000000000000000000000000000000000000000000001', 20, datetime('now')),
 ('1221c30000000000000000000000000000000000000000000000000000000003', '1221b20000000000000000000000000000000000000000000000000000000002', 10, datetime('now'));
