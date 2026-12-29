-- #1036 M2 E2E seed (test-issue-1036-dagi-cuts-e2e.js), applied after
-- seed-1036-dagi-links.sql (the M1 seed) to the suite's own migrated copy of
-- the fixture, never to the shared CI fixture. Zero-hop ADVERTs, each heard
-- six times, give the neighbour graph a chain from Korsør over Vordingborg
-- to Stubbekøbing S, which alone hears three more Guldborgsund repeaters,
-- and a third repeater on Bornholm. Every time is relative to now.
--
-- Key prefixes e1036d…/e1036e… appear in no other key of the fixture.
--   e1036d01…  "DK1036 Vordingborg"    repeater, Vordingborg; observer
--   e1036d02…  "DK1036 Stubbekoebing"  repeater, Guldborgsund; observer
--   e1036d03…  "DK1036 Nykoebing"      repeater, Guldborgsund
--   e1036d04…  "DK1036 Sakskoebing"    repeater, Guldborgsund
--   e1036d05…  "DK1036 Gedser"         repeater, Guldborgsund
--   e1036e01…  "DK1036 Aakirkeby"      repeater, Bornholm
-- Links (each heard 6 times), with the M1 seed's Odense → Nyborg → Korsør:
--   Vordingborg   → heard by Korsør        ~61 km
--   Stubbekøbing  → heard by Vordingborg   ~16 km
--   Nykøbing      → heard by Stubbekøbing  ~17 km
--   Sakskøbing    → heard by Stubbekøbing  ~27 km
--   Gedser        → heard by Stubbekøbing  ~35 km
--   Aakirkeby     → heard by Rønne         ~14 km
-- So the main network is Odense, Nyborg, Korsør, Vordingborg and the four
-- Guldborgsund repeaters (8); removing Stubbekøbing S cuts off Nykøbing,
-- Sakskøbing and Gedser (3 of Guldborgsund's 4). Bornholm (Rønne, Nexø,
-- Aakirkeby) is a separate network of 3. No other cut reaches 3 in one area.
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES
  ('e1036d0100000000000000000000000000000000000000000000000000000001', 'DK1036 Vordingborg', 'repeater', 55.0080, 11.9105,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('e1036d0200000000000000000000000000000000000000000000000000000002', 'DK1036 Stubbekoebing', 'repeater', 54.8886, 12.0414,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('e1036d0300000000000000000000000000000000000000000000000000000003', 'DK1036 Nykoebing', 'repeater', 54.7691, 11.8746,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('e1036d0400000000000000000000000000000000000000000000000000000004', 'DK1036 Sakskoebing', 'repeater', 54.7997, 11.6454,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('e1036d0500000000000000000000000000000000000000000000000000000005', 'DK1036 Gedser', 'repeater', 54.5800, 11.9270,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('e1036e0100000000000000000000000000000000000000000000000000000001', 'DK1036 Aakirkeby', 'repeater', 55.0700, 14.9200,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6);

INSERT OR REPLACE INTO observers (id, name, iata, last_seen, first_seen) VALUES
  ('E1036D0100000000000000000000000000000000000000000000000000000001', 'DK1036 Vordingborg', 'CPH',
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days')),
  ('E1036D0200000000000000000000000000000000000000000000000000000002', 'DK1036 Stubbekoebing', 'CPH',
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'));

-- (origin, observer, link number): six adverts per link, one observation
-- each. Link numbers 11-16 keep the hashes apart from the M1 seed's 1-4.
CREATE TEMP TABLE seed1036m2 (origin TEXT, observer TEXT, link INTEGER);
INSERT INTO seed1036m2 VALUES
  ('e1036d0100000000000000000000000000000000000000000000000000000001', 'E1036A0200000000000000000000000000000000000000000000000000000002', 11),
  ('e1036d0200000000000000000000000000000000000000000000000000000002', 'E1036D0100000000000000000000000000000000000000000000000000000001', 12),
  ('e1036d0300000000000000000000000000000000000000000000000000000003', 'E1036D0200000000000000000000000000000000000000000000000000000002', 13),
  ('e1036d0400000000000000000000000000000000000000000000000000000004', 'E1036D0200000000000000000000000000000000000000000000000000000002', 14),
  ('e1036d0500000000000000000000000000000000000000000000000000000005', 'E1036D0200000000000000000000000000000000000000000000000000000002', 15),
  ('e1036e0100000000000000000000000000000000000000000000000000000001', 'E1036B0100000000000000000000000000000000000000000000000000000001', 16);

-- Each packet has its own raw_hex (the last two payload bytes are the link and the
-- advert number): the server merges packets with the same content at start (#1935).
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6)
INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, from_pubkey)
SELECT printf('1100e103%02x%02x', s.link, n.i), printf('e1036%02d%09d', s.link, n.i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', printf('-%d minutes', s.link * 10 + n.i)), 1, 4,
       printf('{"type":"ADVERT","pubKey":"%s","name":"seed"}', s.origin), s.origin
  FROM seed1036m2 s, n;

WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6)
INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
SELECT t.id, o.rowid, 6.0, -95.0, '[]', CAST(strftime('%s', 'now', printf('-%d minutes', s.link * 10 + n.i)) AS INTEGER)
  FROM seed1036m2 s, n
  JOIN transmissions t ON t.hash = printf('e1036%02d%09d', s.link, n.i)
  JOIN observers o ON o.id = s.observer;

DROP TABLE seed1036m2;
