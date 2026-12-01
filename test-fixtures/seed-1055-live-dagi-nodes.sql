-- #1055 M2 E2E seed (test-issue-1055-m2-live-dagi-e2e.js): positioned
-- Danish nodes, so DAGI areas have members (the fixture has none in
-- Denmark). Applied by that suite to its own migrated copy of the fixture,
-- never to the shared CI fixture:
--   sqlite3 <copy> < test-fixtures/seed-1055-live-dagi-nodes.sql
--
-- Key prefixes e1055… appear in no other key or path of the fixture.
--   e1055a01…  Aarhus C          kommune 0751 (Aarhus), in the suite's AARHUS area
--   e1055a02…  Aarhus, Trøjborg  kommune 0751 (Aarhus), in the suite's AARHUS area
--   e1055b01…  København K       kommune 0101 (København)
--   e1055c01…  Odense C          kommune 0461 (Odense)
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES
  ('e1055a0100000000000000000000000000000000000000000000000000000001', 'DK1055 Aarhus C', 'repeater', 56.1572, 10.2107,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 3),
  ('e1055a0200000000000000000000000000000000000000000000000000000002', 'DK1055 Aarhus Trojborg', 'companion', 56.1720, 10.2050,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 2),
  ('e1055b0100000000000000000000000000000000000000000000000000000003', 'DK1055 Kobenhavn K', 'repeater', 55.6761, 12.5683,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 4),
  ('e1055c0100000000000000000000000000000000000000000000000000000004', 'DK1055 Odense C', 'repeater', 55.3959, 10.3883,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 1);
