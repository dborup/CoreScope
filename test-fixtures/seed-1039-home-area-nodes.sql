-- #1039 M1 E2E seed (test-issue-1039-home-area-e2e.js): positioned nodes in
-- 8000 Aarhus C (the fixture has none in Denmark), two of them hidden, so
-- the Home "Find your area" card can be checked to leave those out. Applied
-- by that suite to its own migrated copy of the fixture, never to the shared
-- CI fixture.
--
-- Key prefixes e1039… appear in no other key or path of the fixture.
--   e1039a01…  "DK1039 Aarhus C rep"   repeater  in 8000
--   e1039a02…  "DK1039 Aarhus C comp"  companion in 8000
--   e1039d01…  "🚫 DK1039 Hidden"      repeater  in 8000, hidden by the suite's hiddenNamePrefixes ["🚫"]
--   e1039d02…  "DK1039 Blacklisted"    repeater  in 8000, hidden by the suite's nodeBlacklist
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES
  ('e1039a0100000000000000000000000000000000000000000000000000000001', 'DK1039 Aarhus C rep', 'repeater', 56.1572, 10.2107,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 3),
  ('e1039a0200000000000000000000000000000000000000000000000000000002', 'DK1039 Aarhus C comp', 'companion', 56.1540, 10.2030,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 2),
  ('e1039d0100000000000000000000000000000000000000000000000000000001', '🚫 DK1039 Hidden', 'repeater', 56.1550, 10.2080,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 3),
  ('e1039d0200000000000000000000000000000000000000000000000000000002', 'DK1039 Blacklisted', 'repeater', 56.1560, 10.2120,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 3);
