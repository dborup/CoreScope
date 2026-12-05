-- #1122 M2: two observers without GPS and without an IATA code, placed by
-- their neighbours. Apply to a migrated copy of the e2e fixture (which has no
-- Danish nodes). Synthetic keys and names only.
--   1122a1...: two Aarhus C neighbours  -> "≈ 8000 Aarhus C", 2 neighbours;
--              its name carries markup that must stay text.
--   1122a2...: one Odense neighbour     -> "≈ 5000 Odense C", 1 neighbour.
--   1122a3...: (#1122 M3) IATA code BLL, which has known coordinates, and
--              one Vejle neighbour -> still "≈ 7100 Vejle", 1 neighbour:
--              a region code does not keep an observer off the placement.
--   1122a4...: IATA code CPH and no neighbour: nothing to place it by, so
--              /api/observers gives it no position, and the Wardriving tab
--              falls back to the CPH centroid (the very last resort).
-- One #wardriving message heard by 1122a3 and 1122a4: the Wardriving tab
-- shows the chip for 1122a3 and the IATA centroid (with its IATA badge)
-- only for 1122a4.
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('1122b10000000000000000000000000000000000000000000000000000000001', 'E2E 1122 Aarhus repeater', 'repeater', 56.1572, 10.2107, datetime('now', '-1 day'), datetime('now'), 1),
 ('1122b20000000000000000000000000000000000000000000000000000000002', 'E2E 1122 Aarhus repeater 2', 'repeater', 56.1550, 10.2050, datetime('now', '-1 day'), datetime('now'), 1),
 ('1122b30000000000000000000000000000000000000000000000000000000003', 'E2E 1122 Odense repeater', 'repeater', 55.3959, 10.3883, datetime('now', '-1 day'), datetime('now'), 1),
 ('1122b40000000000000000000000000000000000000000000000000000000004', 'E2E 1122 Vejle repeater', 'repeater', 55.7113, 9.5364, datetime('now', '-1 day'), datetime('now'), 1);

INSERT INTO observers (id, name, iata, first_seen, last_seen, packet_count) VALUES
 ('1122a10000000000000000000000000000000000000000000000000000000001', 'E2E 1122 Approx <img src=x onerror="window.__xss1122=1">', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 12),
 ('1122a20000000000000000000000000000000000000000000000000000000002', 'E2E 1122 Single', NULL, datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 3),
 ('1122a30000000000000000000000000000000000000000000000000000000003', 'E2E 1122 Airport', 'BLL', datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 4),
 ('1122a40000000000000000000000000000000000000000000000000000000004', 'E2E 1122 Airport only', 'CPH', datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 2);

INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES
 ('1122a10000000000000000000000000000000000000000000000000000000001', '1122b10000000000000000000000000000000000000000000000000000000001', 20, datetime('now')),
 ('1122a10000000000000000000000000000000000000000000000000000000001', '1122b20000000000000000000000000000000000000000000000000000000002', 10, datetime('now')),
 ('1122a20000000000000000000000000000000000000000000000000000000002', '1122b30000000000000000000000000000000000000000000000000000000003', 5, datetime('now')),
 ('1122a30000000000000000000000000000000000000000000000000000000003', '1122b40000000000000000000000000000000000000000000000000000000004', 6, datetime('now'));

INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, channel_hash, decoded_json) VALUES
 ('aa', 'e2e1122wardriving0001', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 minutes'), 1, 5, '#wardriving', '{"sender":"E2E 1122 Driver","text":"E2E 1122 Driver: MM:x"}');

INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
 SELECT t.id, o.rowid, 5.0, -90.0, '[]', CAST(strftime('%s', 'now', '-5 minutes') AS INTEGER)
 FROM transmissions t, observers o
 WHERE t.hash = 'e2e1122wardriving0001'
   AND o.id IN ('1122a30000000000000000000000000000000000000000000000000000000003',
                '1122a40000000000000000000000000000000000000000000000000000000004');
