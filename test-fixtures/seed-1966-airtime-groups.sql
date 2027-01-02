-- #1966 M1: Where the airtime goes (test-1966-airtime-groups-e2e.js).
-- Applied to a migrated copy of e2e-fixture.db. Every time is relative to
-- 'now', so the week is always the last 7 days. Ids 1966000+ sit above the
-- fixture's ids, so the server's cold load holds them; each packet has its
-- own payload bytes, so no two share a content hash.
--
-- One observation each, at fixture observer rowid 1, with a resolved path
-- of made-up repeater keys (two or three), so every packet has airtime.
--
--   A  420 REQ from 0x19 to 0x66, one every 24 minutes: 60 a day, a pair
--      that asks often (48 a day or more).
--   B   70 RESPONSE from 0x66 to 0x19: the same pair, the answers.
--   C  100 REQ from 0x19 to 0xd2, one every 100 minutes (14.4 a day): 0xd2
--      is the first byte of the hidden node below; the pair counts like
--      any other (#1977, PR#1990 review F1) and asks under 48 a day.
--   D   28 flood ADVERT from node c71966e2e…01, one every 6 hours: four a
--      UTC day, so two a day beyond two.
--   E   35 flood ADVERT from node d21966e2e…02, one every 288 minutes (five
--      a day). The suite hides it with nodeBlacklist: its adverts stay
--      under adverts, never beyond, and it is in no node count.
--   F   12 GRP_TXT the server decrypted (#e2e-1966): readable channels.
--   G   12 GRP_TXT it could not decrypt, 10 TXT_MSG: cannot be told.
--   H   10 PATH: paths and the rest.
--   W    6 GRP_TXT the server decrypted in #wardriving: wardriving, a group
--      of its own (in the chart's last part, "Paths, wardriving and the
--      rest").

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 419)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1966000 + i, '0102a1b26619' || printf('%08x', i) || '0e1966e2e1966e2e1966e2e1966e2e10', 'e2e1966a' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 24 + 7) || ' minutes'), 1, 0, 0, '{"type":"REQ"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 24 + 7) * 60
FROM n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 69)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1966500 + i, '0502b2a11966' || printf('%08x', i) || '1e1966e2e1966e2e1966e2e1966e2e1966e2e19660', 'e2e1966b' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 144 + 19) || ' minutes'), 1, 1, 0, '{"type":"RESPONSE"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 144 + 19) * 60
FROM n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 99)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1966600 + i, '0102a1b2d219' || printf('%08x', i) || '2e1966e2e1966e2e1966e2e1966e2e10', 'e2e1966c' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 100 + 11) || ' minutes'), 1, 0, 0, '{"type":"REQ"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 100 + 11) * 60
FROM n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 27)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, from_pubkey, last_seen)
SELECT 1966800 + i, '1101a1' || 'c71966e2e0000000000000000000000000000000000000000000000000000001' || printf('%08x', 1798000000 + i) || hex(zeroblob(64)) || '81',
       'e2e1966d' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 360 + 31) || ' minutes'), 1, 4, 0,
       '{"type":"ADVERT","name":"E2E 1966 Busy Advert","pubKey":"c71966e2e0000000000000000000000000000000000000000000000000000001"}',
       'c71966e2e0000000000000000000000000000000000000000000000000000001',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 360 + 31) * 60
FROM n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 34)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, from_pubkey, last_seen)
SELECT 1966850 + i, '1101a1' || 'd21966e2e0000000000000000000000000000000000000000000000000000002' || printf('%08x', 1798100000 + i) || hex(zeroblob(64)) || '81',
       'e2e1966e' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 288 + 43) || ' minutes'), 1, 4, 0,
       '{"type":"ADVERT","name":"E2E 1966 Hidden Node","pubKey":"d21966e2e0000000000000000000000000000000000000000000000000000002"}',
       'd21966e2e0000000000000000000000000000000000000000000000000000002',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 288 + 43) * 60
FROM n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 11)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash, last_seen)
SELECT 1966900 + i, '1501a15a' || printf('%08x', i) || '3e1966e2e1966e2e1966e2e1966e2e1966e2e1966e2e1966', 'e2e1966f' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 840 + 53) || ' minutes'), 1, 5, 0,
       '{"type":"CHAN","channel":"#e2e-1966","channelHashHex":"5a","decryptionStatus":"decrypted","sender":"E2E","text":"e2e 1966 readable ' || i || '"}',
       '#e2e-1966', CAST(strftime('%s', 'now') AS INTEGER) - (i * 840 + 53) * 60
FROM n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 11)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1966920 + i, '1501a13c' || printf('%08x', i) || '4e1966e2e1966e2e1966e2e1966e2e1966e2e1966e2e1966', 'e2e19660' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 840 + 61) || ' minutes'), 1, 5, 0,
       '{"type":"GRP_TXT","channelHashHex":"3c","decryptionStatus":"no_key"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 840 + 61) * 60
FROM n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 9)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1966940 + i, '0901a17733' || printf('%08x', i) || '5e1966e2e1966e2e1966e2e1966e2e1966e2e1966e2e19', 'e2e19661' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 1000 + 67) || ' minutes'), 1, 2, 0, '{"type":"TXT_MSG"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 1000 + 67) * 60
FROM n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 9)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
SELECT 1966960 + i, '2101a17733' || printf('%08x', i) || '6e1966e2e1966e2e1966e2e1966e2e1966e2e1966e2e19', 'e2e19662' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 1000 + 71) || ' minutes'), 1, 8, 0, '{"type":"PATH"}',
       CAST(strftime('%s', 'now') AS INTEGER) - (i * 1000 + 71) * 60
FROM n;

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 5)
INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash, last_seen)
SELECT 1966980 + i, '1501a181' || printf('%08x', i) || '7e1966e2e1966e2e1966e2e1966e2e1966e2e1966e2e1966', 'e2e19663' || printf('%08x', i),
       strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-' || (i * 1600 + 79) || ' minutes'), 1, 5, 0,
       '{"type":"CHAN","channelHash":129,"channelHashHex":"81","decryptionStatus":"decrypted","channel":"#wardriving","sender":"E2E","text":"e2e 1966 coverage ' || i || '"}',
       '#wardriving', CAST(strftime('%s', 'now') AS INTEGER) - (i * 1600 + 79) * 60
FROM n;

-- One observation per packet: adverts by three repeaters, the rest by two.
INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path)
SELECT id, 1, 'rx', 4.5, -105, NULL,
       CASE WHEN payload_type = 4 THEN '["a1","b2","c3"]' ELSE '["a1","b2"]' END,
       last_seen,
       CASE WHEN payload_type = 4
         THEN '["a1e2e19660000000000000000000000000000000000000000000000000000001","b2e2e19660000000000000000000000000000000000000000000000000000002","c3e2e19660000000000000000000000000000000000000000000000000000003"]'
         ELSE '["a1e2e19660000000000000000000000000000000000000000000000000000001","b2e2e19660000000000000000000000000000000000000000000000000000002"]' END
FROM transmissions WHERE id BETWEEN 1966000 AND 1966999;
