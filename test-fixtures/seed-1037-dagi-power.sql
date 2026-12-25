-- #1037 E2E seed (test-issue-1037-dagi-power-e2e.js), applied after the
-- #1036 seeds (seed-1036-dagi-links.sql, seed-1036-dagi-cuts.sql) to the
-- suite's own migrated copy of the fixture, never to the shared CI
-- fixture. Approved station claims (details in force, proven where the
-- node stands), as the ingestor writes them:
--   DK1036 Stubbekoebing  mains + battery  (rides-through): the cut vertex
--   DK1036 Nykoebing      solar + battery  (independent)
-- So Guldborgsund (0376) has the power source of 2 of its 4 repeaters, and
-- the one repeater it depends on has a known power source.
INSERT OR REPLACE INTO node_antenna_claims
  (request_id, pubkey, details_op, height_in_force, details_in_force, power_mask,
   code, status, created_at, expires_at, proven_at, proof_hash, proof_lat, proof_lon, reviewed_at, approved_by)
VALUES
  ('e1037c0000000001', 'e1036d0200000000000000000000000000000000000000000000000000000002', 'set', 0, 1, 5,
   '7KX9QM', 'approved', CAST(strftime('%s', 'now', '-1 day') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000,
   CAST(strftime('%s', 'now', '-1 day') AS INTEGER) * 1000, 'abcd', 54.8886, 12.0414, CAST(strftime('%s', 'now', '-1 day') AS INTEGER) * 1000, 'admin'),
  ('e1037c0000000002', 'e1036d0300000000000000000000000000000000000000000000000000000003', 'set', 0, 1, 6,
   '7KX9QM', 'approved', CAST(strftime('%s', 'now', '-1 day') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000,
   CAST(strftime('%s', 'now', '-1 day') AS INTEGER) * 1000, 'abcd', 54.7691, 11.8746, CAST(strftime('%s', 'now', '-1 day') AS INTEGER) * 1000, 'admin');
