-- #1182: the observer Position states. Apply to a migrated copy of the e2e
-- fixture (test-issue-1182-observer-position-e2e.js). Synthetic keys and
-- names only.
--   1182c1...: its own node row at a real position (Copenhagen) -> GPS.
--   1182c2...: its own node row at 0,0, the firmware default of `set lat` /
--              `set lon` (never set), and no neighbour -> None, not GPS.
--              Its name carries markup that must stay text.
--   1182c3...: no node row, two Aarhus C neighbours -> "≈ 8000 Aarhus C".
--   1182c4...: no node row, IATA code CPH, no neighbour -> None (an IATA
--              code is a region, not a position).
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('1182c10000000000000000000000000000000000000000000000000000000001', 'E2E 1182 GPS observer', 'repeater', 55.6761, 12.5683, datetime('now', '-1 day'), datetime('now'), 1),
 ('1182c20000000000000000000000000000000000000000000000000000000002', 'E2E 1182 Zero observer', 'repeater', 0, 0, datetime('now', '-1 day'), datetime('now'), 1),
 ('1182b10000000000000000000000000000000000000000000000000000000001', 'E2E 1182 Aarhus repeater', 'repeater', 56.1572, 10.2107, datetime('now', '-1 day'), datetime('now'), 1),
 ('1182b20000000000000000000000000000000000000000000000000000000002', 'E2E 1182 Aarhus repeater 2', 'repeater', 56.1550, 10.2050, datetime('now', '-1 day'), datetime('now'), 1);

INSERT INTO observers (id, name, iata, first_seen, last_seen, packet_count) VALUES
 ('1182c10000000000000000000000000000000000000000000000000000000001', 'E2E 1182 GPS', 'CPH', datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 9),
 ('1182c20000000000000000000000000000000000000000000000000000000002', 'E2E 1182 Zero <img src=x onerror="window.__xss1182=1">', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 7),
 ('1182c30000000000000000000000000000000000000000000000000000000003', 'E2E 1182 Approx', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
 ('1182c40000000000000000000000000000000000000000000000000000000004', 'E2E 1182 Region only', 'CPH', datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 3);

INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES
 ('1182c30000000000000000000000000000000000000000000000000000000003', '1182b10000000000000000000000000000000000000000000000000000000001', 20, datetime('now')),
 ('1182c30000000000000000000000000000000000000000000000000000000003', '1182b20000000000000000000000000000000000000000000000000000000002', 10, datetime('now'));
