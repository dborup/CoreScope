-- #1217: observers on the Map follow the Area and DAGI filters. Apply to a
-- migrated copy of the e2e fixture (whose own observers are in California).
-- Synthetic keys and names only.
--
-- Observers whose own node row has a position. Their nodes were last heard
-- 60 days ago, outside the Map's 30-day node window, so each is drawn as an
-- observer-only marker (alt "<name> (observer)"):
--   1217a1...: Holstebro (56.36, 8.62)    Vestjylland 218544, inside T1217
--   1217a2...: Viborg east (56.45, 9.40)  Vestjylland, near its east edge
--   1217a3...: Randers (56.46, 10.04)     Østjylland 218546
--   1217a4...: Aarhus (56.1567, 10.2108)  Østjylland, 8000
--   1217A5...: Struer (56.49, 8.59)       Vestjylland; the observer id is
--              stored upper-case, its node row lower-case
-- Observers without a position of their own:
--   1217a6...: no node row at all          (never drawn)
--   1217a7...: #1122 approximate, two Aarhus C neighbours -> "≈ 8000"
-- The two neighbours (1217b1, 1217b2) are recent repeaters in Aarhus C.
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('1217a10000000000000000000000000000000000000000000000000000000001', 'E2E 1217 Holstebro', 'companion', 56.36, 8.62, datetime('now', '-90 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-60 days'), 1),
 ('1217a20000000000000000000000000000000000000000000000000000000002', 'E2E 1217 Viborg east', 'companion', 56.45, 9.40, datetime('now', '-90 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-60 days'), 1),
 ('1217a30000000000000000000000000000000000000000000000000000000003', 'E2E 1217 Randers', 'companion', 56.46, 10.04, datetime('now', '-90 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-60 days'), 1),
 ('1217a40000000000000000000000000000000000000000000000000000000004', 'E2E 1217 Aarhus', 'companion', 56.1567, 10.2108, datetime('now', '-90 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-60 days'), 1),
 ('1217a50000000000000000000000000000000000000000000000000000000005', 'E2E 1217 Struer', 'companion', 56.49, 8.59, datetime('now', '-90 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-60 days'), 1),
 ('1217b10000000000000000000000000000000000000000000000000000000001', 'E2E 1217 Aarhus repeater', 'repeater', 56.1572, 10.2107, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 1),
 ('1217b20000000000000000000000000000000000000000000000000000000002', 'E2E 1217 Aarhus repeater 2', 'repeater', 56.1550, 10.2050, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 1);

INSERT INTO observers (id, name, iata, first_seen, last_seen, packet_count) VALUES
 ('1217a10000000000000000000000000000000000000000000000000000000001', 'E2E 1217 Obs Holstebro', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
 ('1217a20000000000000000000000000000000000000000000000000000000002', 'E2E 1217 Obs Viborg east', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
 ('1217a30000000000000000000000000000000000000000000000000000000003', 'E2E 1217 Obs Randers', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
 ('1217a40000000000000000000000000000000000000000000000000000000004', 'E2E 1217 Obs Aarhus', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
 ('1217A50000000000000000000000000000000000000000000000000000000005', 'E2E 1217 Obs Struer', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
 ('1217a60000000000000000000000000000000000000000000000000000000006', 'E2E 1217 Obs No row', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
 ('1217a70000000000000000000000000000000000000000000000000000000007', 'E2E 1217 Obs Approx', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5);

INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES
 ('1217a70000000000000000000000000000000000000000000000000000000007', '1217b10000000000000000000000000000000000000000000000000000000001', 20, datetime('now')),
 ('1217a70000000000000000000000000000000000000000000000000000000007', '1217b20000000000000000000000000000000000000000000000000000000002', 10, datetime('now'));
