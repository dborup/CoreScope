-- #1986 E2E seed: channel data (GRP_DATA) packets on #test, as the decoder
-- stores them (dataType, dataLen, decryptedBlob; no text, no sender).
--   1  an im4 picture   2  an im3 picture   3  a picture revision without a
--   decoder (im5)       4  app data of a type the firmware allocates (0x0150)
-- The pictures (16x16) were made for these tests with MeshMonitor's encoder;
-- the sender name is invented. raw_hex is synthetic: header 0x19 (FLOOD,
-- GRP_DATA), path_len 0, then channel hash 0x11 and filler bytes; each hash
-- is ComputeContentHash(raw_hex), so the hash migration keeps it.
-- Timestamps sit before every other fixture observation, as the #1486 row's
-- do, so no default time window shows them and no other suite's first rows
-- change; the E2E reaches them with ?timeWindow=0. The ids are positive:
-- the chunked store load starts its id cursor at -1, so a negative id never
-- reaches the in-memory store the Packets list reads.
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (1986001,'190011198601a1','e7385e4d48b50f6c','2026-05-15T00:01:00Z',1,6,0,'{"type":"GRP_DATA","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","dataType":288,"dataLen":40,"decryptedBlob":"0c506978656c20546573746572144c098f7721a2e7695b4477c2aa16ff70e1075ec6651ccaa01400"}',NULL,NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (1986001,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-15T00:01:00Z') AS INTEGER),'[]');
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (1986002,'190011198602a2','6afd539d2b27af9c','2026-05-15T00:02:00Z',1,6,0,'{"type":"GRP_DATA","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","dataType":288,"dataLen":35,"decryptedBlob":"0c506978656c205465737465721398123c6d8be84e58d5e21f2efcc0cbb88c43199402"}',NULL,NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (1986002,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-15T00:02:00Z') AS INTEGER),'[]');
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (1986003,'190011198603a3','f74d1f7accaf3423','2026-05-15T00:03:00Z',1,6,0,'{"type":"GRP_DATA","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","dataType":288,"dataLen":18,"decryptedBlob":"0c506978656c205465737465721501020304"}',NULL,NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (1986003,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-15T00:03:00Z') AS INTEGER),'[]');
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (1986004,'190011198604a4','f2019f54ea5164dc','2026-05-15T00:04:00Z',1,6,0,'{"type":"GRP_DATA","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","dataType":336,"dataLen":2,"decryptedBlob":"0102"}',NULL,NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (1986004,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-15T00:04:00Z') AS INTEGER),'[]');
