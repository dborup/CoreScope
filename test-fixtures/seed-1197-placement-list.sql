-- #1197 M2: the neighbours behind an estimated observer position. Apply to a
-- migrated copy of the e2e fixture (test-issue-1197-placement-list-e2e.js).
-- Synthetic keys and names only.
--   1197c1...: no node row, three positioned Aarhus C neighbours (edge
--              counts 40 / 15 / 5, so weights 67 / 25 / 8 %) -> "≈ 8000
--              Aarhus C", estimated from 3 neighbours.
--   1197b1...: the strongest neighbour; its name carries markup that must
--              stay text.
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('1197b10000000000000000000000000000000000000000000000000000000001', 'E2E 1197 Strong <img src=x onerror="window.__xss1197=1">', 'repeater', 56.1572, 10.2107, datetime('now', '-1 day'), datetime('now'), 1),
 ('1197b20000000000000000000000000000000000000000000000000000000002', 'E2E 1197 Middle', 'repeater', 56.1550, 10.2050, datetime('now', '-1 day'), datetime('now'), 1),
 ('1197b30000000000000000000000000000000000000000000000000000000003', 'E2E 1197 Weak', 'repeater', 56.1500, 10.1900, datetime('now', '-1 day'), datetime('now'), 1);

INSERT INTO observers (id, name, iata, first_seen, last_seen, packet_count) VALUES
 ('1197c10000000000000000000000000000000000000000000000000000000001', 'E2E 1197 Approx', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5);

INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES
 ('1197c10000000000000000000000000000000000000000000000000000000001', '1197b10000000000000000000000000000000000000000000000000000000001', 40, datetime('now')),
 ('1197c10000000000000000000000000000000000000000000000000000000001', '1197b20000000000000000000000000000000000000000000000000000000002', 15, datetime('now')),
 ('1197c10000000000000000000000000000000000000000000000000000000001', '1197b30000000000000000000000000000000000000000000000000000000003', 5, datetime('now'));
