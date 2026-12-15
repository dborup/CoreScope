-- #1197 M4: the ≈ help's top 3 and My Mesh's "Placed from" row. Apply AFTER
-- seed-1197-placement-list.sql to a migrated copy of the e2e fixture
-- (test-issue-1197-estimate-neighbours-e2e.js). Synthetic keys and names only.
--   1197e1...: a second observer with no node row, placed at 8000 Aarhus C
--              from five positioned neighbours: the placement list's
--              1197b1 / b2 / b3 (edge counts 40 / 15 / 5) and two of its own,
--              1197e2 / e3 (12 / 9). Its top 3 is Strong, Middle, E2E 1197
--              Fourth, and two more ("... and 2 more").
--              It also has the hidden-prefix and the blacklisted neighbour
--              (1197d1 / d2, 30 / 25), which must stay out as for 1197c1.
--   1197e4...: "E2E 1197 Faraway" in Odense, about 85 km from the
--              strongest neighbour (the anchor), with edge count 20. It
--              would be 1197e1's second strongest, but the estimator drops
--              a neighbour beyond 30 km of the anchor (#1197 plan §5), so it
--              is in neither the top 3 nor the count of five, and it is
--              never served as one of 1197e1's neighbours.
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('1197e20000000000000000000000000000000000000000000000000000000002', 'E2E 1197 Fourth', 'repeater', 56.1520, 10.1980, datetime('now', '-1 day'), datetime('now'), 1),
 ('1197e30000000000000000000000000000000000000000000000000000000003', 'E2E 1197 Fifth', 'repeater', 56.1490, 10.2150, datetime('now', '-1 day'), datetime('now'), 1),
 ('1197e40000000000000000000000000000000000000000000000000000000004', 'E2E 1197 Faraway', 'repeater', 55.3959, 10.3883, datetime('now', '-1 day'), datetime('now'), 1);

INSERT INTO observers (id, name, iata, first_seen, last_seen, packet_count) VALUES
 ('1197e10000000000000000000000000000000000000000000000000000000001', 'E2E 1197 Approx Five', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5);

INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES
 ('1197e10000000000000000000000000000000000000000000000000000000001', '1197b10000000000000000000000000000000000000000000000000000000001', 40, datetime('now')),
 ('1197e10000000000000000000000000000000000000000000000000000000001', '1197b20000000000000000000000000000000000000000000000000000000002', 15, datetime('now')),
 ('1197e10000000000000000000000000000000000000000000000000000000001', '1197b30000000000000000000000000000000000000000000000000000000003', 5, datetime('now')),
 ('1197e10000000000000000000000000000000000000000000000000000000001', '1197e20000000000000000000000000000000000000000000000000000000002', 12, datetime('now')),
 ('1197e10000000000000000000000000000000000000000000000000000000001', '1197e30000000000000000000000000000000000000000000000000000000003', 9, datetime('now')),
 ('1197e10000000000000000000000000000000000000000000000000000000001', '1197e40000000000000000000000000000000000000000000000000000000004', 20, datetime('now')),
 ('1197e10000000000000000000000000000000000000000000000000000000001', '1197d10000000000000000000000000000000000000000000000000000000001', 30, datetime('now')),
 ('1197e10000000000000000000000000000000000000000000000000000000001', '1197d20000000000000000000000000000000000000000000000000000000002', 25, datetime('now'));
