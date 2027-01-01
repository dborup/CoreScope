-- #1977 part 1: fetching along a known route (test-1977-airtime-e2e.js).
-- Applied after seed-1966-airtime-groups.sql to a migrated copy of
-- e2e-fixture.db. Every time is relative to 'now', so the week is always the
-- last 7 days. Ids 1977000+ sit above the fixture's and the #1966 seed's, so
-- the server's cold load holds them; each packet has its own payload bytes.
--
-- One observation each, at fixture observer rowid 1, with a resolved path of
-- one made-up repeater key: a packet along a known route passes few
-- repeaters, and the observers hear few of them.
--
--   K  700 REQ from 0x2b to 0x77 along a known route (route 2), one every
--      14 minutes: 100 a day, more than the #1966 seed's 0x19 (60 a day by
--      flood), but far less airtime. By requests 0x2b comes first, by
--      airtime 0x19 does.
--   L   70 RESPONSE from 0x77 to 0x2b along a known route: the answers.

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 699)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1977000 + i, '0201a1772b' || printf('%08x', i) || '0e1977e2e1977e2e1977e2e1977e2e10', 'e2e1977a' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 14 + 5) || ' minutes'), 2, 0, 0, '{"type":"REQ"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 14 + 5) * 60
FROM n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 69)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1977800 + i, '0601a12b77' || printf('%08x', i) || '1e1977e2e1977e2e1977e2e1977e2e1977e2e19770', 'e2e1977b' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 140 + 9) || ' minutes'), 2, 1, 0, '{"type":"RESPONSE"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 140 + 9) * 60
FROM n;

INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path)
SELECT id, 1, 'rx', 4.5, -105, NULL, '["a1"]', last_seen,
       '["a1e2e19660000000000000000000000000000000000000000000000000000001"]'
FROM transmissions WHERE id BETWEEN 1977000 AND 1977999;
