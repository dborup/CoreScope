-- #1035 M3 E2E seed (test-issue-1035-m3-location-view-e2e.js): Danish
-- repeaters and rooms with scope columns for the Scope Audit "Location"
-- view (the fixture has no node in Denmark). Applied by that suite to its
-- own migrated copy of the fixture, never to the shared CI fixture, after
-- corescope-migrate (the scope columns come from it). The shapes are the
-- ones the #1035 M0 report found on the live network.
--
-- Key prefix e10353… appears in no other key or path of the fixture.
--   …01  repeater, Odense C, default dk, observer list with *, dk-fyn and dk-kb
--   …02  repeater, Frederiksberg, default dk2100 (not a meshguide.dk scope)
--   …03  repeater, Aarhus, default dk-sjl (a meshguide.dk scope for elsewhere)
--   …04  room, Aarhus, default dk, observer list without dk and with europa
--   …05  repeater, Roskilde, newest flood advert scoped with a code this
--        instance cannot name (cannot be decoded)
--   …06  repeater, Vejle, a name with markup (XSS gate)
--   …07  companion, Odense: never listed
--   …08  repeater in Malmö: counted as outside Denmark
--   …09  repeater without a position: counted as without a position
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count,
    default_scope, configured_scope, configured_scope_at) VALUES
  ('e103530100000000000000000000000000000000000000000000000000000001', 'M3 Odense', 'repeater', 55.3959, 10.3883,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 3,
   'dk', '*,#dk,#dk-fyn,#dk-kb', '2026-12-01T10:00:00Z'),
  ('e103530200000000000000000000000000000000000000000000000000000002', 'M3 Frederiksberg', 'repeater', 55.6786, 12.5320,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 2,
   'dk2100', NULL, NULL),
  ('e103530300000000000000000000000000000000000000000000000000000003', 'M3 Aarhus sjl', 'repeater', 56.1500, 10.2000,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 2,
   'dk-sjl', NULL, NULL),
  ('e103530400000000000000000000000000000000000000000000000000000004', 'M3 Aarhus list', 'room', 56.1600, 10.2050,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 2,
   'dk', '#dk-aarhus,#dk-mj,#europa', '2026-12-02T10:00:00Z'),
  ('e103530500000000000000000000000000000000000000000000000000000005', 'M3 Roskilde', 'repeater', 55.6415, 12.0803,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 2,
   NULL, NULL, NULL),
  ('e103530600000000000000000000000000000000000000000000000000000006', 'M3 <img src=x onerror=window.__xss1035=1>', 'repeater', 55.7093, 9.5357,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 1,
   'dk', NULL, NULL),
  ('e103530700000000000000000000000000000000000000000000000000000007', 'M3 Companion', 'companion', 55.3959, 10.3883,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 1,
   'dk', NULL, NULL),
  ('e103530800000000000000000000000000000000000000000000000000000008', 'M3 Malmo', 'repeater', 55.6050, 13.0038,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 1,
   'se', NULL, NULL),
  ('e103530900000000000000000000000000000000000000000000000000000009', 'M3 NoPos', 'repeater', NULL, NULL,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'), 1,
   'dk', NULL, NULL);

-- Roskilde's default scope comes from its newest flood advert (review F1 on
-- #1106): the row shape the ingestor writes for a transport-flood ADVERT
-- whose code matches no region (route_type 0, payload_type 4, from_pubkey,
-- scope_name ''; nodes.default_scope stays NULL), pinned by cmd/ingestor's
-- TestHandleMessageAdvert_UndecodableScopeRowShape.
INSERT OR REPLACE INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, from_pubkey, scope_name) VALUES
  ('10aabb0000e1035305', 'e103530505advert', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hours'), 0, 4, 0,
   '{"type":"ADVERT","name":"M3 Roskilde","pubKey":"e103530500000000000000000000000000000000000000000000000000000005"}',
   'e103530500000000000000000000000000000000000000000000000000000005', '');

-- Independent declaration for the out-of-area scope examples. This node is
-- not a repeater/room, so it does not change the Location view population.
INSERT OR REPLACE INTO nodes (public_key, name, role, last_seen, first_seen, configured_scope, configured_scope_at)
VALUES ('e103530a0000000000000000000000000000000000000000000000000000000a',
        'M3 corroborating declaration', 'companion', strftime('%Y-%m-%dT%H:%M:%SZ','now'),
        strftime('%Y-%m-%dT%H:%M:%SZ','now'), '#dk2100,#dk-sjl', strftime('%Y-%m-%dT%H:%M:%SZ','now'));
