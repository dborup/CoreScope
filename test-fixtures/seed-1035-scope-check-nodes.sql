-- #1035 M2 E2E seed (test-issue-1035-m2-node-scope-check-e2e.js): Danish
-- repeaters with scope columns, for the "Recommended scopes here" section
-- of the node page (the fixture has no node in Denmark). Applied by that
-- suite to its own migrated copy of the fixture, never to the shared CI
-- fixture, after corescope-migrate (the scope columns come from it):
--   sqlite3 <copy> < test-fixtures/seed-1035-scope-check-nodes.sql
--
-- Key prefixes e1035… appear in no other key or path of the fixture.
--   e1035f01…  repeater, Odense C (Fyn, postal scopes), default dk, observer list with * and dk-kb
--   e1035a02…  repeater, Aarhus C (Jylland, no postal scopes), newest flood advert
--              scoped with a code this instance cannot name, no list
--   e1035c03…  companion, Odense C: no section
--   e1035d04…  repeater without a position: no section
--   e1035e05…  repeater in Malmö (outside Denmark): no section
--
-- The node's default scope comes from its newest flood advert (review F1 on
-- #1106). The transmissions rows have the shape the ingestor writes
-- (BuildPacketData + scopeNameForDB, pinned by cmd/ingestor's
-- TestHandleMessageAdvert_UndecodableScopeRowShape): route_type 0
-- TRANSPORT_FLOOD / 1 FLOOD / 2 DIRECT, payload_type 4, from_pubkey the
-- advertiser, scope_name NULL (not transport-scoped), '' (a transport code
-- with no region name here) or '#name'. After an undecodable advert the
-- ingestor leaves nodes.default_scope NULL (#1534), as the Aarhus row has.
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count,
    default_scope, configured_scope, configured_scope_at) VALUES
  ('e1035f0100000000000000000000000000000000000000000000000000000001', 'DK1035 Odense', 'repeater', 55.3959, 10.3883,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 3,
   'dk', '*,#dk,#dk-fyn,#dk-kb', '2026-12-01T10:00:00Z'),
  ('e1035a0200000000000000000000000000000000000000000000000000000002', 'DK1035 Aarhus', 'repeater', 56.1572, 10.2107,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 2,
   NULL, NULL, NULL),
  ('e1035c0300000000000000000000000000000000000000000000000000000003', 'DK1035 Companion', 'companion', 55.3959, 10.3883,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 1,
   'dk', NULL, NULL),
  ('e1035d0400000000000000000000000000000000000000000000000000000004', 'DK1035 NoPos', 'repeater', NULL, NULL,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 1,
   'dk', NULL, NULL),
  ('e1035e0500000000000000000000000000000000000000000000000000000005', 'DK1035 Malmo', 'repeater', 55.6050, 13.0038,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 1,
   'se', NULL, NULL);

-- Ids come from AUTOINCREMENT, so insertion order is ingest order (#1345).
INSERT OR REPLACE INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, from_pubkey, scope_name) VALUES
  ('10a1b20000e1035f01', 'e1035f01advert01', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 hours'), 0, 4, 0,
   '{"type":"ADVERT","name":"DK1035 Odense","pubKey":"e1035f0100000000000000000000000000000000000000000000000000000001"}',
   'e1035f0100000000000000000000000000000000000000000000000000000001', '#dk'),
  ('10c3d40000e1035a02', 'e1035a02advert01', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 hours'), 0, 4, 0,
   '{"type":"ADVERT","name":"DK1035 Aarhus","pubKey":"e1035a0200000000000000000000000000000000000000000000000000000002"}',
   'e1035a0200000000000000000000000000000000000000000000000000000002', '#dk-aarhus'),
  ('10aabb0000e1035a02', 'e1035a02advert02', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hours'), 0, 4, 0,
   '{"type":"ADVERT","name":"DK1035 Aarhus","pubKey":"e1035a0200000000000000000000000000000000000000000000000000000002"}',
   'e1035a0200000000000000000000000000000000000000000000000000000002', ''),
  -- A newer direct advert is not a flood advert and does not count.
  ('1200e1035a02', 'e1035a02advert03', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 minutes'), 2, 4, 0,
   '{"type":"ADVERT","name":"DK1035 Aarhus","pubKey":"e1035a0200000000000000000000000000000000000000000000000000000002"}',
   'e1035a0200000000000000000000000000000000000000000000000000000002', NULL);
