-- #1038 M6 timelapse E2E (test-1038-timelapse-e2e.js): positioned nodes
-- for the timelapse GIF, applied to the suite's own migrated copy of the
-- fixture. The fixture's own nodes are all in California, outside the
-- GIF's map frame (PR #1442 owner decision: neither drawn nor counted).
-- Two Danish nodes, the first heard Monday 4 May 2026, and a foreign one in
-- Flensburg (near the border, inside the frame), all heard until now.
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen) VALUES
  ('e1038a0000000000000000000000000000000000000000000000000000000001', 'M6 Aarhus', 'repeater', 56.157, 10.211, '2026-05-04T10:00:00Z', strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('e1038a0000000000000000000000000000000000000000000000000000000002', 'M6 Copenhagen', 'companion', 55.676, 12.568, '2026-07-06T10:00:00Z', strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('e1038a0000000000000000000000000000000000000000000000000000000003', 'M6 Flensburg', 'repeater', 54.7937, 9.4470, '2026-06-01T10:00:00Z', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'));
