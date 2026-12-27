-- Applied only to a copy of the #1036 fixture. Give the bridge a
-- unique 3-byte prefix. Its neighbour links alone do not prove forwarding.
UPDATE nodes SET public_key = 'e1767a' || substr(public_key, 7), role = 'room'
 WHERE name = 'DK1036 Stubbekoebing';
UPDATE observers SET id = 'E1767A' || substr(id, 7) WHERE id LIKE 'E1036D02%';
UPDATE transmissions SET from_pubkey = 'e1767a' || substr(from_pubkey, 7),
 decoded_json = replace(decoded_json, 'e1036d02', 'e1767a02')
 WHERE from_pubkey LIKE 'e1036d02%';

INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
VALUES ('1500f1767000', 'f176700000000001', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 minutes'), 1, 5, '{"type":"GRP_TXT"}');

INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
SELECT t.id, o.rowid, 4.0, -101.0, '["E1767A"]', CAST(strftime('%s', 'now', '-5 minutes') AS INTEGER)
FROM transmissions t, observers o
WHERE t.hash = 'f176700000000001' AND o.id LIKE 'E1036D01%';
