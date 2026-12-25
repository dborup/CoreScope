-- #1042 M3: the regional Network Digest page (test-issue-1042-m3-digest-page-e2e.js).
-- Applied to a migrated copy of e2e-fixture.db, which has no node inside
-- Denmark. Every timestamp is relative to the run, so the digest's windows
-- always hold the same story. Keys use 1-byte prefixes the fixture does not
-- (71, 72, 74, 75, 76, 7c, 7e, 82, 83, 85).
--
-- Østjylland (landsdel 218546, around Aarhus):
--   71.. E2E Aarhus Busy One    repeater, new 1 day ago, relays 4 packets, all passed on
--   72.. E2E Aarhus Busy Two    repeater, relays 4 packets, 3 passed on
--   74.. E2E Aarhus Quiet Rptr  repeater, last heard 4 days ago (silent 1 day ago)
--   75.. E2E Aarhus Quiet Room  room, last heard 3.5 days ago (silent 12 h ago)
--   76.. E2E Aarhus Phone       companion, last heard 2 days ago (counted only)
--   7c.. 🚫E2E Hidden Quiet     hidden repeater (hiddenNamePrefixes), gone quiet
--   7e.. E2E Aarhus Moved Away  inactive_nodes row, last heard 8 days ago
--   82.. E2E <b>Aarhus</b> Obs  a repeater whose observer last reported 2 days ago
-- Fyn (landsdel 218540, around Odense):
--   83.. E2E Odense New Phone   companion, new 2 days ago
--   85.. E2E Odense Quiet Rptr  repeater, last heard 5 days ago (silent 2 days ago)

INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES
  ('7110420300000000000000000000000000000000000000000000000000000001', 'E2E Aarhus Busy One', 'repeater', 56.1560, 10.2030,
   strftime('%Y-%m-%dT%H:%M:%SZ','now'), strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 days'), 3),
  ('7210420300000000000000000000000000000000000000000000000000000002', 'E2E Aarhus Busy Two', 'repeater', 56.1620, 10.1900,
   strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 9),
  ('7410420300000000000000000000000000000000000000000000000000000004', 'E2E Aarhus Quiet Rptr', 'repeater', 56.1500, 10.2100,
   strftime('%Y-%m-%dT%H:%M:%SZ','now','-4 days'), '2026-01-01T00:00:00Z', 9),
  ('7510420300000000000000000000000000000000000000000000000000000005', 'E2E Aarhus Quiet Room', 'room', 56.1450, 10.1950,
   strftime('%Y-%m-%dT%H:%M:%SZ','now','-84 hours'), '2026-01-01T00:00:00Z', 9),
  ('7610420300000000000000000000000000000000000000000000000000000006', 'E2E Aarhus Phone', 'companion', 56.1400, 10.2000,
   strftime('%Y-%m-%dT%H:%M:%SZ','now','-2 days'), '2026-01-01T00:00:00Z', 9),
  ('7c1042030000000000000000000000000000000000000000000000000000000c', '🚫E2E Hidden Quiet', 'repeater', 56.1580, 10.2150,
   strftime('%Y-%m-%dT%H:%M:%SZ','now','-4 days'), '2026-01-01T00:00:00Z', 9),
  ('8210420300000000000000000000000000000000000000000000000000000012', 'E2E <b>Aarhus</b> Obs', 'repeater', 56.1700, 10.2200,
   strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 9),
  ('8310420300000000000000000000000000000000000000000000000000000013', 'E2E Odense New Phone', 'companion', 55.3960, 10.3880,
   strftime('%Y-%m-%dT%H:%M:%SZ','now'), strftime('%Y-%m-%dT%H:%M:%SZ','now','-2 days'), 2),
  ('8510420300000000000000000000000000000000000000000000000000000015', 'E2E Odense Quiet Rptr', 'repeater', 55.4000, 10.3800,
   strftime('%Y-%m-%dT%H:%M:%SZ','now','-5 days'), '2026-01-01T00:00:00Z', 9);

INSERT OR REPLACE INTO inactive_nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES
  ('7e1042030000000000000000000000000000000000000000000000000000000e', 'E2E Aarhus Moved Away', 'repeater', 56.1300, 10.1800,
   strftime('%Y-%m-%dT%H:%M:%SZ','now','-8 days'), '2026-01-01T00:00:00Z', 9);

-- The observer is stored upper-case, as the MQTT topic gives it.
INSERT OR REPLACE INTO observers (id, name, iata, last_seen, first_seen, packet_count) VALUES
  ('8210420300000000000000000000000000000000000000000000000000000012', 'E2E <b>Aarhus</b> Obs', 'AAR',
   strftime('%Y-%m-%dT%H:%M:%SZ','now','-2 days'), '2026-01-01T00:00:00Z', 40);

INSERT INTO node_changes (public_key, change_type, old_value, new_value, detected_at) VALUES
  ('7210420300000000000000000000000000000000000000000000000000000002', 'name', 'E2E Aarhus Old Name', 'E2E Aarhus Busy Two',
   strftime('%Y-%m-%dT%H:%M:%SZ','now','-3 days')),
  ('8510420300000000000000000000000000000000000000000000000000000015', 'role', 'companion', 'repeater',
   strftime('%Y-%m-%dT%H:%M:%SZ','now','-6 days'));

-- Three channel packets relayed 71 -> 72 -> an unknown repeater and one more
-- relayed 71 -> 72, in the last hour (the DAGI pass's busiest list covers
-- 24 h). Header 0x15: flood GRP_TXT; path byte 0x43 / 0x42 is 3 / 2 hops of
-- 2-byte hashes (#1782: the busiest list counts a packet for a repeater only
-- when another hop follows it on a 2- or 3-byte path, so 71 has 4 passed
-- on and 72 has 3; e2e0 fits no node, so it is a hop nobody is named for).
INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash)
  SELECT '154371107210e2e0aabb' || printf('%02x', n) || '00112233445566778899', lower(hex(randomblob(8))),
         strftime('%Y-%m-%dT%H:%M:%SZ','now','-' || n || ' minutes'), 1, 5, 0,
         '{"type":"CHAN","channel":"#test","text":"e2e 1042 m3 ' || n || '"}', '#test'
  FROM (SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3);
INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path)
  SELECT id, 1, 'rx', 6.5, -93, 0, '["7110","7210","e2e0"]', CAST(strftime('%s','now') AS INTEGER) - 60,
         '["7110420300000000000000000000000000000000000000000000000000000001","7210420300000000000000000000000000000000000000000000000000000002",null]'
  FROM transmissions WHERE raw_hex LIKE '154371107210e2e0aabb%';
INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash)
  VALUES ('154271107210aabbff00112233445566778899', lower(hex(randomblob(8))), strftime('%Y-%m-%dT%H:%M:%SZ','now','-5 minutes'), 1, 5, 0,
          '{"type":"CHAN","channel":"#test","text":"e2e 1042 m3 solo"}', '#test');
INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path)
  VALUES (last_insert_rowid(), 1, 'rx', 6.0, -95, 0, '["7110","7210"]', CAST(strftime('%s','now') AS INTEGER) - 300,
          '["7110420300000000000000000000000000000000000000000000000000000001","7210420300000000000000000000000000000000000000000000000000000002"]');
