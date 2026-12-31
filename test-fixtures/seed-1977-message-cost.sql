-- #1977 part 2: What does a message cost? (test-1977-message-cost-e2e.js).
-- Applied after seed-1966-airtime-groups.sql and seed-1977-airtime-route.sql
-- to a migrated copy of e2e-fixture.db (it needs transmissions.scope_name).
-- Every time is relative to 'now', within the last 7 days. Ids 1978000+ sit
-- above the other seeds'; each packet has its own payload bytes.
--
-- Readable channel messages (GRP_TXT the server decrypted, #e2e-1977) sent
-- by flood, by scope. The suite's server lists #land, #land-east,
-- #land-town and #land-north (hashRegions); nothing here names a country.
--
--   scope          route              messages  repeaters
--   #land          transport flood       200    30 + i % 25
--   no scope       flood (route 1)       150    15 + i % 21
--   no scope       transport, code 0      10     3
--   #land-east     transport flood       120    10 + i % 9
--   #land-town     transport flood       100     2 + i % 5
--   #faraway       transport flood        60     4 + i % 5   (not listed: other)
--   #land-north    transport flood        30    20          (under 50: left out)
--
--   P   60 TXT_MSG sent by flood, 12 + i % 7 repeaters: private messages
--       without a known route.
--   S   4 ACKs with old times, one repeater each: 20 and 21 days ago (one
--       stretch of days), 27 days ago, and on 1 March 2026, before the
--       fixture's own day (17 May 2026). The days chart and the period
--       leave these stray days out (#1977 review,
--       AnalyticsAirtimeGroups.daysShown); the answer lists them.
--   H   40 ACKs on the day 13 days ago, from 12:00 UTC, 30 repeaters each:
--       a day apart from the rest (no packets 8 to 12 and 14 to 19 days
--       ago) that holds real airtime, so the days chart and the period keep
--       it, whatever days the fixture's own packets fall on (#1992 review
--       F2: CI's preparation moves them to today).
--
-- One observation each, at fixture observer rowid 1, whose resolved path
-- holds that many made-up repeater keys (e2e19770…, 64 hex digits each).

-- Channel messages that other suites' seeds add to the shared fixture leave
-- this suite's copy: the pictures of seed-1986-channel-pictures.sql are
-- readable, without scope, and moved the median of "no scope" from 19 to 18.
-- What stays: the fixture's own packets (ids 1 to 500) and the airtime seeds.
DELETE FROM observations WHERE transmission_id IN (
  SELECT id FROM transmissions WHERE payload_type = 5 AND id NOT BETWEEN 1 AND 500
    AND hash NOT LIKE 'e2e1966%' AND hash NOT LIKE 'e2e1977%');
DELETE FROM transmissions WHERE payload_type = 5 AND id NOT BETWEEN 1 AND 500
  AND hash NOT LIKE 'e2e1966%' AND hash NOT LIKE 'e2e1977%';

CREATE TEMP TABLE e2e1977_keys AS
WITH RECURSIVE k(i, s) AS (
  SELECT 1, '"e2e19770' || printf('%056x', 1) || '"'
  UNION ALL SELECT i + 1, s || ',"e2e19770' || printf('%056x', i + 1) || '"' FROM k WHERE i < 60
)
SELECT s FROM k WHERE i = 60;

-- g: id base, count, header + transport code, scope name, minutes apart,
-- repeaters = r0 + i % rm.
CREATE TEMP TABLE e2e1977_groups (base INTEGER, n INTEGER, head TEXT, scope TEXT, every INTEGER, r0 INTEGER, rm INTEGER);
INSERT INTO e2e1977_groups VALUES
  (1978000, 200, '14a1b2c3d4', '#land',       50, 30, 25),
  (1978300, 150, '15',         '',            65, 15, 21),
  (1978460,  10, '140000ffff', '',           900,  3,  1),
  (1978500, 120, '1455667788', '#land-east',  80, 10,  9),
  (1978700, 100, '1499aabbcc', '#land-town',  95,  2,  5),
  (1978850,  60, '14d1d2d3d4', '#faraway',   160,  4,  5),
  (1978950,  30, '14e1e2e3e4', '#land-north', 300, 20, 1);

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 199)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash, scope_name, last_seen)
SELECT g.base + n.i,
       g.head || '01a1f0' || printf('%08x', g.base + n.i) || substr('5e1977e2e1977e2e1977e2e1977e2e1977e2e1977e2e1977e2e1977e2e1977e2e1977e2e1977', 1, 20 + 2 * (n.i % 20)),
       'e2e1977c' || printf('%08x', g.base + n.i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (n.i * g.every + 7) || ' minutes'),
       CASE WHEN g.head = '15' THEN 1 ELSE 0 END, 5, 0,
       '{"type":"CHAN","channel":"#e2e-1977","channelHashHex":"f0","decryptionStatus":"decrypted","sender":"E2E","text":"e2e 1977 cost ' || (g.base + n.i) || '"}',
       '#e2e-1977', g.scope,
       CAST(strftime('%s', 'now') AS INTEGER) - (n.i * g.every + 7) * 60
FROM e2e1977_groups g JOIN n ON n.i < g.n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 59)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1979000 + i, '0901a1' || printf('%08x', i) || '7e1977e2e1977e2e1977e2e1977e2e1977e2e1977e2e1977e2e1977', 'e2e1977d' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 150 + 11) || ' minutes'), 1, 2, 0, '{"type":"TXT_MSG"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 150 + 11) * 60
FROM n;

INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path)
SELECT t.id, 1, 'rx', 4.5, -105, NULL, '["a1"]', t.last_seen,
       '[' || substr((SELECT s FROM e2e1977_keys), 1, (g.r0 + (t.id - g.base) % g.rm) * 67 - 1) || ']'
FROM transmissions t JOIN e2e1977_groups g ON t.id >= g.base AND t.id < g.base + g.n;

INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path)
SELECT id, 1, 'rx', 4.5, -105, NULL, '["a1"]', last_seen,
       '[' || substr((SELECT s FROM e2e1977_keys), 1, (12 + (id - 1979000) % 7) * 67 - 1) || ']'
FROM transmissions WHERE id BETWEEN 1979000 AND 1979059;

INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1979100 + i, '0d01a1' || printf('%08x', 1979100 + i), 'e2e1977s' || printf('%08x', i),
       CASE WHEN d IS NULL THEN '2026-03-01T12:00:00Z' ELSE strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || d || ' days') END, 1, 3, 0, '{"type":"ACK"}',
       CASE WHEN d IS NULL THEN CAST(strftime('%s', '2026-03-01 12:00:00') AS INTEGER) ELSE CAST(strftime('%s', 'now') AS INTEGER) - d * 86400 END
FROM (SELECT 0 AS i, 20 AS d UNION ALL SELECT 1, 21 UNION ALL SELECT 2, 27 UNION ALL SELECT 3, NULL);

INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path)
SELECT id, 1, 'rx', 4.5, -105, NULL, '["a1"]', last_seen, '[' || substr((SELECT s FROM e2e1977_keys), 1, 66) || ']'
FROM transmissions WHERE id BETWEEN 1979100 AND 1979103;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 39)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1979200 + i, '0d01a1' || printf('%08x', 1979200 + i), 'e2e1977h' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', 'start of day', '-13 days', '+' || (720 + i * 5) || ' minutes'), 1, 3, 0, '{"type":"ACK"}',
       CAST(strftime('%s', 'now', 'start of day', '-13 days', '+' || (720 + i * 5) || ' minutes') AS INTEGER)
FROM n;

INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path)
SELECT id, 1, 'rx', 4.5, -105, NULL, '["a1"]', last_seen, '[' || substr((SELECT s FROM e2e1977_keys), 1, 30 * 67 - 1) || ']'
FROM transmissions WHERE id BETWEEN 1979200 AND 1979239;

DROP TABLE e2e1977_groups;
DROP TABLE e2e1977_keys;
