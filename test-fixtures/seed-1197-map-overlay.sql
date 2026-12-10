-- #1197 M3: two observers without GPS, placed by their neighbours, for the
-- Map's lines and spread circle. Apply to a migrated copy of the e2e fixture
-- (which has no Danish nodes). Synthetic keys and names only.
--   1197c1...: three Aarhus neighbours -> "≈ 8000 Aarhus C", 3 neighbours:
--              1197d1 (count 40, a name with markup that must stay text),
--              1197d2 (count 15), and 1197d3 (count 5, last heard 60 days
--              ago, so outside the Map's 30-day window: not on the map, it
--              gets a dot). Lines to all three and the spread circle.
--   1197c2...: one Odense neighbour 1197d4 -> "≈ 5000 Odense C", 1
--              neighbour: one line, no circle.
--   Two more Aarhus neighbours, the strongest of all, that must never be
--   served or drawn (PR#1240 review F6): 1197d5 named with the suite's
--   hidden-name prefix "ZZHID" (count 50) and 1197d6, in the suite's
--   nodeBlacklist (count 45). The placement leaves both out, so it stays
--   "3 neighbours", spread 5.2 km.
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('1197d10000000000000000000000000000000000000000000000000000000001', 'E2E 1197 R1 <img src=x onerror="window.__xss1197m3=1">', 'repeater', 56.1572, 10.2107, datetime('now', '-70 days'), datetime('now'), 1),
 ('1197d20000000000000000000000000000000000000000000000000000000002', 'E2E 1197 R2', 'repeater', 56.1680, 10.1700, datetime('now', '-70 days'), datetime('now'), 1),
 ('1197d30000000000000000000000000000000000000000000000000000000003', 'E2E 1197 R3 old', 'repeater', 56.1350, 10.2300, datetime('now', '-70 days'), datetime('now', '-60 days'), 1),
 ('1197d40000000000000000000000000000000000000000000000000000000004', 'E2E 1197 Odense', 'repeater', 55.3959, 10.3883, datetime('now', '-70 days'), datetime('now'), 1),
 ('1197d50000000000000000000000000000000000000000000000000000000005', 'ZZHID 1197 secret', 'repeater', 56.1500, 10.1900, datetime('now', '-70 days'), datetime('now'), 1),
 ('1197d60000000000000000000000000000000000000000000000000000000006', 'E2E 1197 Banned', 'repeater', 56.1620, 10.2250, datetime('now', '-70 days'), datetime('now'), 1);

INSERT INTO observers (id, name, iata, first_seen, last_seen, packet_count) VALUES
 ('1197c10000000000000000000000000000000000000000000000000000000001', 'E2E 1197 Approx three', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 12),
 ('1197c20000000000000000000000000000000000000000000000000000000002', 'E2E 1197 Approx one', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 3);

INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES
 ('1197c10000000000000000000000000000000000000000000000000000000001', '1197d10000000000000000000000000000000000000000000000000000000001', 40, datetime('now')),
 ('1197c10000000000000000000000000000000000000000000000000000000001', '1197d20000000000000000000000000000000000000000000000000000000002', 15, datetime('now')),
 ('1197c10000000000000000000000000000000000000000000000000000000001', '1197d30000000000000000000000000000000000000000000000000000000003', 5, datetime('now')),
 ('1197c20000000000000000000000000000000000000000000000000000000002', '1197d40000000000000000000000000000000000000000000000000000000004', 8, datetime('now')),
 ('1197c10000000000000000000000000000000000000000000000000000000001', '1197d50000000000000000000000000000000000000000000000000000000005', 50, datetime('now')),
 ('1197c10000000000000000000000000000000000000000000000000000000001', '1197d60000000000000000000000000000000000000000000000000000000006', 45, datetime('now'));
