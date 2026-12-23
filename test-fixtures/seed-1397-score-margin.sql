-- #1397 M1: score and margin in the packet view
-- (test-issue-1397-score-margin-e2e.js). Applied to a migrated copy of
-- e2e-fixture.db, whose observations carry no SNR and no score.
--
-- One flood GRP_TXT (transmission id 1397000, out of the fixture's id range)
-- heard by five fixture observers (observers.rowid 1-4 and 16), one hop each. The
-- scored one is the newest, so the detail shows it first. It is also inserted
-- first, so it has the lowest observation id and the grouped row's
-- longest-path pick (a tie, the first received, #1520) carries its SNR. With
-- the default SF8 threshold of -10 dB (margin = SNR + 10):
--   rowid 1  snr  5.25  rssi  -101  score 571   margin +15.3 dB
--   rowid 2  snr -8.5   rssi  -118  no score    margin  +1.5 dB  (older observer software)
--   rowid 3  snr -12    rssi  -121  score 0     margin  -2.0 dB  (below the SF8 limit)
--   rowid 4  no snr     no rssi     no score    margin  —
--   rowid 16 snr -3     rssi  -110  score 1000  margin  +7.0 dB  (meshcore-ha: its
--            constant score is served as null, PR #1398 review F1)
-- The server rehashes the transmission on load; the suite finds it by id.

-- rowid 4 gets a name without a break point, as real observers have: the
-- observations table must still fit a phone (PR #1398 review N1).
UPDATE observers SET name = 'DK_7000_OZ3Z_Observer' WHERE rowid = 4;

INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash)
  VALUES (1397000, '150171aabb13970000112233445566778899', '1397000000000001',
          strftime('%Y-%m-%dT%H:%M:%SZ','now','-5 minutes'), 1, 5, 0,
          '{"type":"CHAN","channel":"#test","text":"e2e 1397 score and margin"}', '#test');

INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path) VALUES
  (1397000, 1, 'rx', 5.25, -101, 571,  '["71"]', CAST(strftime('%s','now') AS INTEGER) - 297, NULL),
  (1397000, 2, 'rx', -8.5, -118, NULL, '["71"]', CAST(strftime('%s','now') AS INTEGER) - 298, NULL),
  (1397000, 3, 'rx', -12,  -121, 0,    '["71"]', CAST(strftime('%s','now') AS INTEGER) - 299, NULL),
  (1397000, 4, 'rx', NULL, NULL, NULL, '["71"]', CAST(strftime('%s','now') AS INTEGER) - 300, NULL),
  (1397000, 16, 'rx', -3,  -110, 1000, '["71"]', CAST(strftime('%s','now') AS INTEGER) - 301, NULL);
