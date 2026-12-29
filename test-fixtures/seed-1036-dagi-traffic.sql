-- #1036 M3 E2E seed (test-issue-1036-dagi-traffic-e2e.js), applied after
-- seed-1036-dagi-links.sql: two positioned repeaters with unique 3-byte key
-- prefixes, and flood packets whose paths run from one straight to the
-- other, so the server's traffic walk counts real traffic across a
-- landsdel border where the neighbour graph has no link. Every time is
-- relative to now. Applied by that suite to its own migrated copy of the
-- fixture, never to the shared CI fixture.
--
-- Key prefixes f1036… appear in no other key of the fixture; f1036a and
-- f1036b are unique at 3 bytes (a 2-byte hop f103 would fit both, so the
-- paths use 3-byte hops).
--   f1036a01…  "DK1036 Naestved"   repeater, Næstved (Vest- og Sydsjælland)
--   f1036b01…  "DK1036 Koebenhavn" repeater, København (Byen København), ~72 km away
-- Traffic:
--   4 GRP_TXT floods with path ["F1036A","F1036B"] (Næstved → København),
--     each heard by the Nyborg and the Korsør observer: 4 packets, 8 copies;
--   2 GRP_TXT floods with path ["AA","BB"] (1-byte hashes: never placed),
--     each heard once.
-- With seed-1036-dagi-links.sql the landsdel pairs are Vest- og Sydsjælland
-- ↔ Fyn (a link, no packets) and Byen København ↔ Vest- og Sydsjælland
-- (packets, no link).
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES
  ('f1036a0100000000000000000000000000000000000000000000000000000001', 'DK1036 Naestved', 'repeater', 55.2299, 11.7609,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('f1036b0100000000000000000000000000000000000000000000000000000001', 'DK1036 Koebenhavn', 'repeater', 55.6804, 12.5857,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6);

-- (packet, path, observer): one observation each.
CREATE TEMP TABLE seed1036t (pkt INTEGER, path TEXT, observer TEXT);
INSERT INTO seed1036t VALUES
  (1, '["F1036A","F1036B"]', 'E1036A0100000000000000000000000000000000000000000000000000000001'),
  (1, '["F1036A","F1036B"]', 'E1036A0200000000000000000000000000000000000000000000000000000002'),
  (2, '["F1036A","F1036B"]', 'E1036A0100000000000000000000000000000000000000000000000000000001'),
  (2, '["F1036A","F1036B"]', 'E1036A0200000000000000000000000000000000000000000000000000000002'),
  (3, '["F1036A","F1036B"]', 'E1036A0100000000000000000000000000000000000000000000000000000001'),
  (3, '["F1036A","F1036B"]', 'E1036A0200000000000000000000000000000000000000000000000000000002'),
  (4, '["F1036A","F1036B"]', 'E1036A0100000000000000000000000000000000000000000000000000000001'),
  (4, '["F1036A","F1036B"]', 'E1036A0200000000000000000000000000000000000000000000000000000002'),
  (5, '["AA","BB"]', 'E1036A0100000000000000000000000000000000000000000000000000000001'),
  (6, '["AA","BB"]', 'E1036A0200000000000000000000000000000000000000000000000000000002');

-- Each packet has its own raw_hex (the last payload bytes are the packet number): the
-- server merges packets with the same content at start (#1935).
INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
SELECT DISTINCT printf('1500f1036%03x', pkt), printf('f1036t%010d', pkt),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', printf('-%d minutes', pkt * 7)), 1, 5, '{"type":"GRP_TXT"}'
  FROM seed1036t;

INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
SELECT t.id, o.rowid, 4.0, -101.0, s.path, CAST(strftime('%s', 'now', printf('-%d minutes', s.pkt * 7)) AS INTEGER)
  FROM seed1036t s
  JOIN transmissions t ON t.hash = printf('f1036t%010d', s.pkt)
  JOIN observers o ON o.id = s.observer;

DROP TABLE seed1036t;
