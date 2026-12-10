-- #1230 E2E seed (test-issue-1230-dagi-card-lists-e2e.js): positioned nodes
-- in Aarhus kommune (0751; the fixture has none in Denmark) so the Areas
-- (DAGI) card's Quiet, New and Observers counts are not zero, plus two
-- hidden nodes that must be in no count and no list. Every time is relative
-- to now, so nothing depends on the fixture's age (raw or freshened).
-- Applied by that suite to its own migrated copy of the fixture, never to
-- the shared CI fixture.
--
-- Key prefixes e1230… appear in no other key of the fixture.
--   e1230a01…  "DK1230 Aarhus observer rep"  repeater, active, observer with an observation 1 h ago
--   e1230a02…  "DK1230 Aarhus new comp"      companion, first seen 2 days ago: New
--   e1230a03…  "DK1230 Aarhus degraded rep"  repeater, last seen 30 h ago: Quiet (degraded)
--   e1230a04…  "DK1230 Aarhus silent comp"   companion, last seen 60 days ago: Quiet (silent)
--   e1230a05…  "DK1230 Aarhus room"          room, active
--   e1230d01…  "🚫 DK1230 Hidden observer"    repeater, hidden by the suite's hiddenNamePrefixes ["🚫"]; observes too
--   e1230d02…  "DK1230 Blacklisted"          companion, first seen 1 day ago, hidden by the suite's nodeBlacklist
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES
  ('e1230a0100000000000000000000000000000000000000000000000000000001', 'DK1230 Aarhus observer rep', 'repeater', 56.1572, 10.2107,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 3),
  ('e1230a0200000000000000000000000000000000000000000000000000000002', 'DK1230 Aarhus new comp', 'companion', 56.1540, 10.2030,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 days'), 2),
  ('e1230a0300000000000000000000000000000000000000000000000000000003', 'DK1230 Aarhus degraded rep', 'repeater', 56.1600, 10.2000,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 hours'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 2),
  ('e1230a0400000000000000000000000000000000000000000000000000000004', 'DK1230 Aarhus silent comp', 'companion', 56.1590, 10.2050,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-60 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 2),
  ('e1230a0500000000000000000000000000000000000000000000000000000005', 'DK1230 Aarhus room', 'room', 56.1555, 10.2090,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days'), 2),
  ('e1230d0100000000000000000000000000000000000000000000000000000001', '🚫 DK1230 Hidden observer', 'repeater', 56.1550, 10.2080,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 days'), 3),
  ('e1230d0200000000000000000000000000000000000000000000000000000002', 'DK1230 Blacklisted', 'companion', 56.1560, 10.2120,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 hours'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 days'), 3);

INSERT OR REPLACE INTO observers (id, name, iata, last_seen, first_seen) VALUES
  ('E1230A0100000000000000000000000000000000000000000000000000000001', 'DK1230 Aarhus observer', 'AAR',
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-400 days')),
  ('E1230D0100000000000000000000000000000000000000000000000000000001', '🚫 DK1230 Hidden observer', 'AAR',
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 days'));

INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type) VALUES
  ('1500e1230000', 'e123000000000001', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hours'), 1, 5);

INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
SELECT t.id, o.rowid, 5.0, -90.0, '[]', CAST(strftime('%s', 'now', '-1 hours') AS INTEGER)
  FROM transmissions t, observers o
 WHERE t.hash = 'e123000000000001'
   AND o.id IN ('E1230A0100000000000000000000000000000000000000000000000000000001', 'E1230D0100000000000000000000000000000000000000000000000000000001');
