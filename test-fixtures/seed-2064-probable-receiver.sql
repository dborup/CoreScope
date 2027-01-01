-- #2064: the probable receiver in Analytics › Requests (test-2064-probable-receiver-e2e.js).
-- Applied to a migrated copy of e2e-fixture.db. Times are relative to 'now',
-- so the requests are always in the last 7 days. Ids 2064000+ sit above the
-- fixture's. The server's own config blocks E2E Probable Echo (88…0e).
--
-- Neighbours come from the server's own graph build: each 88/8a/8b node is
-- an observer that hears a flood whose last hop is one hop repeater.
--
--   hop c3d4 is next to Alpha              and to Papa (8a) and Quebec (8b)
--   hop e5f6 is next to Alpha, Bravo, Charlie
--   hop a7b8 is next to Alpha and the blocked Echo
--
-- Requests to 88 (160): 60 via e5f6 → the group of three, 30 via c3d4 →
-- Alpha alone, 70 via a7b8 → nothing (a blocked node is next to that hop).
-- Shown: "probably Alpha, Bravo or Charlie · 60 of 160 (38%)". Were the
-- blocked node dropped from the set, Alpha alone would hold 100; were it
-- kept, Alpha and Echo would hold 70 and the blocked node would be named.
-- Requests to 8a (15), all via c3d4 → Papa alone, below the 20-request floor.
-- Requests to 8b (305): 25 via c3d4 → Quebec alone, 280 heard without a
-- hop; 25 is below 10% of the row.

INSERT OR REPLACE INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES
  ('88e2064a00000000000000000000000000000000000000000000000000000001', 'E2E Probable Alpha', 'repeater', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
  ('88e2064b00000000000000000000000000000000000000000000000000000002', 'E2E Probable Bravo', 'repeater', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
  ('88e2064c00000000000000000000000000000000000000000000000000000003', 'E2E Probable Charlie on the Old Hill Farm Road Mast Site', 'room', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
  ('88e2064e0000000000000000000000000000000000000000000000000000000e', 'E2E Probable Echo', 'repeater', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
  ('8ae2064f00000000000000000000000000000000000000000000000000000010', 'E2E Probable Papa', 'repeater', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
  ('8be2064100000000000000000000000000000000000000000000000000000011', 'E2E Probable Quebec', 'repeater', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
  ('c3d4e20640000000000000000000000000000000000000000000000000000021', 'E2E Hop One', 'repeater', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
  ('e5f6e20640000000000000000000000000000000000000000000000000000022', 'E2E Hop Two', 'repeater', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
  ('a7b8e20640000000000000000000000000000000000000000000000000000023', 'E2E Hop Three', 'repeater', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4);

INSERT OR REPLACE INTO observers (rowid, id, name, last_seen, first_seen) VALUES
  (2064001, '88e2064a00000000000000000000000000000000000000000000000000000001', 'E2E Probable Alpha', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z'),
  (2064002, '88e2064b00000000000000000000000000000000000000000000000000000002', 'E2E Probable Bravo', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z'),
  (2064003, '88e2064c00000000000000000000000000000000000000000000000000000003', 'E2E Probable Charlie on the Old Hill Farm Road Mast Site', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z'),
  (2064004, '88e2064e0000000000000000000000000000000000000000000000000000000e', 'E2E Probable Echo', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z'),
  (2064005, '8ae2064f00000000000000000000000000000000000000000000000000000010', 'E2E Probable Papa', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z'),
  (2064006, '8be2064100000000000000000000000000000000000000000000000000000011', 'E2E Probable Quebec', strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z');

-- Floods through each hop (TXT_MSG, route 1, one 2-byte hop): 3 per hop,
-- each heard by the hop's neighbours with that hop as the last one.
WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 8)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 2064000 + i, '0941' || substr('c3d4e5f6a7b8', 1 + (i % 3) * 4, 4) || '1122' || printf('%08x', i) || 'e2e2064e2e2064e2e2064e20', 'e2e2064f' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 7 + 3) || ' minutes'), 1, 2, 0, '{"type":"TXT_MSG","destHash":"11","srcHash":"22"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 7 + 3) * 60
FROM n;

INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp)
SELECT t.id, o.idx, 'rx', 5.0, -100, NULL, '["' || upper(substr(t.raw_hex, 5, 4)) || '"]', t.last_seen
FROM transmissions t JOIN (
  SELECT 'c3d4' AS hop, 2064001 AS idx UNION ALL SELECT 'c3d4', 2064005 UNION ALL SELECT 'c3d4', 2064006
  UNION ALL SELECT 'e5f6', 2064001 UNION ALL SELECT 'e5f6', 2064002 UNION ALL SELECT 'e5f6', 2064003
  UNION ALL SELECT 'a7b8', 2064001 UNION ALL SELECT 'a7b8', 2064004
) o ON o.hop = substr(t.raw_hex, 5, 4)
WHERE t.id BETWEEN 2064000 AND 2064008;

-- Requests (REQ, route 2) to 88, 8a and 8b, one every 9 minutes, each
-- heard once by fixture observer 1 with its last hop. 'hop' is '' for a
-- request heard without a hop.
WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 479),
plan(i, dest, hop) AS (
  SELECT i,
    CASE WHEN i < 160 THEN '88' WHEN i < 175 THEN '8a' ELSE '8b' END,
    CASE WHEN i < 60 THEN 'e5f6' WHEN i < 90 THEN 'c3d4' WHEN i < 160 THEN 'a7b8'
         WHEN i < 175 THEN 'c3d4' WHEN i < 200 THEN 'c3d4' ELSE '' END
  FROM n)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 2064100 + i,
       '02' || CASE WHEN hop = '' THEN '00' ELSE '41' || hop END || dest || 'a2' || printf('%08x', i) || 'e2e2064e2e2064e2e2064e2e2064',
       'e2e2064r' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 9 + 11) || ' minutes'), 2, 0, 0,
       '{"type":"REQ","destHash":"' || dest || '","srcHash":"a2"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 9 + 11) * 60
FROM plan;

INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp)
SELECT id, 1, 'rx', 4.0, -104, NULL,
       CASE WHEN substr(raw_hex, 3, 2) = '00' THEN '[]' ELSE '["' || upper(substr(raw_hex, 5, 4)) || '"]' END, last_seen
FROM transmissions WHERE id BETWEEN 2064100 AND 2064579;

-- One packet that is no request, older than the 7-day window: the server
-- proves a period counted only back to its oldest loaded packet, and the
-- suite deletes the fixture's own packets, so without this the period would
-- start 72 hours ago and every name would be left out.
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
VALUES (2064900, '0941c3d4' || '1122' || 'ffff0900' || 'e2e2064e2e2064e2e2064e20', 'e2e2064f0000ffff',
        strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-171 hours'), 1, 2, 0, '{"type":"TXT_MSG","destHash":"11","srcHash":"22"}',
        CAST(strftime('%s', 'now') AS INTEGER) - 171 * 3600);
INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp)
VALUES (2064900, 1, 'rx', 4.0, -104, NULL, '[]', CAST(strftime('%s', 'now') AS INTEGER) - 171 * 3600);
