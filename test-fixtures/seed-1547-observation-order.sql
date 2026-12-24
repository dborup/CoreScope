-- #1547: a packet's observations are listed first heard first
-- (test-issue-1547-observation-order-e2e.js). Applied to a migrated copy of
-- e2e-fixture.db.
--
-- One flood GRP_TXT (transmission id 1547000, out of the fixture's id range),
-- heard first by observers.rowid 1 (one hop). The suite adds the two later
-- observations while the server runs, as the ingestor would:
--   rowid 2  two hops, the longest path: the grouped row's header
--   rowid 3  one hop, heard last but with the earliest clock
-- so the order a running server holds (arrival), the order a load reads
-- (newest first) and the order of the observer clocks all differ.
-- The server rehashes the transmission on load; the suite finds it by id.

INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash)
  VALUES (1547000, '150171aabb15470000aabbccddeeff001122', '1547000000000001',
          strftime('%Y-%m-%dT%H:%M:%SZ','now','-5 minutes'), 1, 5, 0,
          '{"type":"CHAN","channel":"#test","text":"e2e 1547 observation order"}', '#test');

INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path) VALUES
  (1547000, 1, 'rx', 4, -100, NULL, '["71"]', CAST(strftime('%s','now') AS INTEGER) - 290, NULL);
