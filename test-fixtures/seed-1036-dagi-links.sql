-- #1036 M1 E2E seed (test-issue-1036-dagi-links-e2e.js): positioned
-- repeaters that are also observers, and zero-hop ADVERTs each of them heard
-- six times, so the server's neighbour graph (advert origin ↔ observer) has
-- links between DAGI areas (the fixture has no node in Denmark). Every time
-- is relative to now. Applied by that suite to its own migrated copy of the
-- fixture, never to the shared CI fixture.
--
-- Key prefixes e1036… appear in no other key of the fixture.
--   e1036a01…  "DK1036 Nyborg"   repeater, Nyborg (Fyn); observer
--   e1036a02…  "DK1036 Korsoer"  repeater, Slagelse kommune (Vest- og Sydsjælland); observer
--   e1036a03…  "DK1036 Odense"   repeater, Odense (Fyn)
--   e1036b01…  "DK1036 Roenne"   repeater, Bornholm; observer
--   e1036b02…  "DK1036 Nexoe"    repeater, Bornholm
--   e1036c01…  "DK1036 Skagen"   repeater, Frederikshavn (Nordjylland)
-- Links (each heard 6 times):
--   Nyborg  → heard by Korsør   Fyn ↔ Vest- og Sydsjælland, ~22 km: counted
--   Odense  → heard by Nyborg   inside Fyn (Odense ↔ Nyborg kommune)
--   Nexø    → heard by Rønne    inside Bornholm: Bornholm has no link out
--   Skagen  → heard by Korsør   ~268 km: unlikely, never counted
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES
  ('e1036a0100000000000000000000000000000000000000000000000000000001', 'DK1036 Nyborg', 'repeater', 55.3127, 10.7896,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('e1036a0200000000000000000000000000000000000000000000000000000002', 'DK1036 Korsoer', 'repeater', 55.3300, 11.1400,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('e1036a0300000000000000000000000000000000000000000000000000000003', 'DK1036 Odense', 'repeater', 55.3959, 10.3883,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('e1036b0100000000000000000000000000000000000000000000000000000001', 'DK1036 Roenne', 'repeater', 55.1009, 14.7066,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('e1036b0200000000000000000000000000000000000000000000000000000002', 'DK1036 Nexoe', 'repeater', 55.0600, 15.1300,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6),
  ('e1036c0100000000000000000000000000000000000000000000000000000001', 'DK1036 Skagen', 'repeater', 57.7209, 10.5839,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 6);

INSERT OR REPLACE INTO observers (id, name, iata, last_seen, first_seen) VALUES
  ('E1036A0100000000000000000000000000000000000000000000000000000001', 'DK1036 Nyborg', 'ODE',
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days')),
  ('E1036A0200000000000000000000000000000000000000000000000000000002', 'DK1036 Korsoer', 'CPH',
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days')),
  ('E1036B0100000000000000000000000000000000000000000000000000000001', 'DK1036 Roenne', 'RNN',
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'));

-- (origin, observer, link number): six adverts per link, one observation each.
CREATE TEMP TABLE seed1036 (origin TEXT, observer TEXT, link INTEGER);
INSERT INTO seed1036 VALUES
  ('e1036a0100000000000000000000000000000000000000000000000000000001', 'E1036A0200000000000000000000000000000000000000000000000000000002', 1),
  ('e1036a0300000000000000000000000000000000000000000000000000000003', 'E1036A0100000000000000000000000000000000000000000000000000000001', 2),
  ('e1036b0200000000000000000000000000000000000000000000000000000002', 'E1036B0100000000000000000000000000000000000000000000000000000001', 3),
  ('e1036c0100000000000000000000000000000000000000000000000000000001', 'E1036A0200000000000000000000000000000000000000000000000000000002', 4);

-- Each packet has its own raw_hex (the last two payload bytes are the link and the
-- advert number): the server merges packets with the same content at start (#1935).
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6)
INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, from_pubkey)
SELECT printf('1100e103%02x%02x', s.link, n.i), printf('e1036%02d%09d', s.link, n.i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', printf('-%d minutes', s.link * 10 + n.i)), 1, 4,
       printf('{"type":"ADVERT","pubKey":"%s","name":"seed"}', s.origin), s.origin
  FROM seed1036 s, n;

WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6)
INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
SELECT t.id, o.rowid, 6.0, -95.0, '[]', CAST(strftime('%s', 'now', printf('-%d minutes', s.link * 10 + n.i)) AS INTEGER)
  FROM seed1036 s, n
  JOIN transmissions t ON t.hash = printf('e1036%02d%09d', s.link, n.i)
  JOIN observers o ON o.id = s.observer;

DROP TABLE seed1036;
