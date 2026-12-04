-- #1122 M2: two observers without GPS and without an IATA code, placed by
-- their neighbours. Apply to a migrated copy of the e2e fixture (which has no
-- Danish nodes). Synthetic keys and names only.
--   1122a1...: two Aarhus C neighbours  -> "≈ 8000 Aarhus C", 2 neighbours;
--              its name carries markup that must stay text.
--   1122a2...: one Odense neighbour     -> "≈ 5000 Odense C", 1 neighbour.
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('1122b10000000000000000000000000000000000000000000000000000000001', 'E2E 1122 Aarhus repeater', 'repeater', 56.1572, 10.2107, datetime('now', '-1 day'), datetime('now'), 1),
 ('1122b20000000000000000000000000000000000000000000000000000000002', 'E2E 1122 Aarhus repeater 2', 'repeater', 56.1550, 10.2050, datetime('now', '-1 day'), datetime('now'), 1),
 ('1122b30000000000000000000000000000000000000000000000000000000003', 'E2E 1122 Odense repeater', 'repeater', 55.3959, 10.3883, datetime('now', '-1 day'), datetime('now'), 1);

INSERT INTO observers (id, name, iata, first_seen, last_seen, packet_count) VALUES
 ('1122a10000000000000000000000000000000000000000000000000000000001', 'E2E 1122 Approx <img src=x onerror="window.__xss1122=1">', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 12),
 ('1122a20000000000000000000000000000000000000000000000000000000002', 'E2E 1122 Single', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 3);

INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES
 ('1122a10000000000000000000000000000000000000000000000000000000001', '1122b10000000000000000000000000000000000000000000000000000000001', 20, datetime('now')),
 ('1122a10000000000000000000000000000000000000000000000000000000001', '1122b20000000000000000000000000000000000000000000000000000000002', 10, datetime('now')),
 ('1122a20000000000000000000000000000000000000000000000000000000002', '1122b30000000000000000000000000000000000000000000000000000000003', 5, datetime('now'));
