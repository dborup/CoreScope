-- #1986 E2E seed: pictures sent as channel text on #test, as MeshCore One
-- sends them ("Sender: im4:" + Base91):
--   11  an im4 picture (the same 16x16 picture as seed-1986-channel-data.sql's
--       row 1)   12  im4 text the decoder refuses (a damaged picture)
--   13  the older im: format, which has no decoder
--   14  a picture text shaped like markup (every character is in the
--       picture-text alphabet): it must reach the page as text only
-- The sender name is invented. raw_hex is synthetic: header 0x15 (FLOOD,
-- GRP_TXT), path_len 0, channel hash 0x11, filler; each hash is
-- ComputeContentHash(raw_hex). Like seed-1986-channel-data.sql these sit
-- before every other observation, so they are the oldest #test messages
-- and no other suite's newest rows change.
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (1986011,'150011198611b1','ed048058ec56c790','2026-05-15T00:05:00Z',1,5,0,'{"type":"CHAN","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","sender":"Text Tester","text":"Text Tester: im4:OaI@wX{q5#LG)bE8p|ngxF;j[RUOH0CA","sender_timestamp":1778803200}','#test',NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (1986011,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-15T00:05:00Z') AS INTEGER),'[]');
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (1986012,'150011198612b2','6d2680b0b35a2682','2026-05-15T00:06:00Z',1,5,0,'{"type":"CHAN","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","sender":"Text Tester","text":"Text Tester: im4:zzzzzzzzzzzzzzzzzzzzzzzz","sender_timestamp":1778803200}','#test',NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (1986012,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-15T00:06:00Z') AS INTEGER),'[]');
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (1986013,'150011198613b3','7a7002f06322923e','2026-05-15T00:07:00Z',1,5,0,'{"type":"CHAN","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","sender":"Text Tester","text":"Text Tester: im:ABCDEFGHIJKLmnop","sender_timestamp":1778803200}','#test',NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (1986013,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-15T00:07:00Z') AS INTEGER),'[]');
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (1986014,'150011198614b4','1161baec6a5193c9','2026-05-15T00:08:00Z',1,5,0,'{"type":"CHAN","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","sender":"Text Tester","text":"Text Tester: im4:<img/src=x/onerror=alert(document.domain)>","sender_timestamp":1778803200}','#test',NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (1986014,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-15T00:08:00Z') AS INTEGER),'[]');
