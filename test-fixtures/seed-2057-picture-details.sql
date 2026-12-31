-- #2057 E2E seed: real pictures from the public channel #test, sent as
-- channel text on #test by an invented sender ("Picture Sender"):
--   2057001  16x16, 3 colours, 41 bytes; an 89-byte frame. Heard by observers
--            1-3 on 10 May and again, as the very same packet, by observers
--            4, 5 and 1 (another path) on 13 May: one message, 6x heard by
--            5 observers, "Sent more than once, first ...".
--   2057002  16x16, 2 colours, 20 bytes; a 68-byte frame, heard twice four
--            minutes apart (the mesh repeating, not a second sending).
--   2057003  16x16, 8 colours, 106 bytes, and
--   2057004  the same picture again as a new packet an hour and a half
--            later: two messages, each shown on its own.
-- raw_hex is synthetic: header 0x15 (FLOOD, GRP_TXT), a path of 1-byte
-- hashes, channel hash 0x11, filler to the frame length; each hash is
-- ComputeContentHash(raw_hex). Like the #1986 seeds these sit before every
-- other observation, so no other suite's newest rows change.
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (2057001,'1504a1a2a3a4112057291f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d','346a11fcec70a053','2026-05-10T09:00:00Z',1,5,0,'{"type":"CHAN","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","sender":"Picture Sender","text":"Picture Sender: im4:HcI@wX=*z3iw62;#AeAPBAY41dsL8LlBFs]diZJAC\"~7AeVAA","sender_timestamp":1778400000}','#test',NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (2057001,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-10T09:00:00Z') AS INTEGER),'[]'),
  (2057001,2,'rx',6.5,-91,0,'["a1"]',CAST(strftime('%s','2026-05-10T09:00:20Z') AS INTEGER),'[null]'),
  (2057001,3,'rx',6.5,-91,0,'["a1","a2"]',CAST(strftime('%s','2026-05-10T09:01:05Z') AS INTEGER),'[null, null]'),
  (2057001,4,'rx',6.5,-91,0,'["b1"]',CAST(strftime('%s','2026-05-13T18:30:00Z') AS INTEGER),'[null]'),
  (2057001,5,'rx',6.5,-91,0,'["b1","b2"]',CAST(strftime('%s','2026-05-13T18:30:40Z') AS INTEGER),'[null, null]'),
  (2057001,1,'rx',6.5,-91,0,'["b1"]',CAST(strftime('%s','2026-05-13T18:31:10Z') AS INTEGER),'[null]');
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (2057002,'1502a1a21120572a262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f6061','47388238f493696b','2026-05-11T10:00:00Z',1,5,0,'{"type":"CHAN","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","sender":"Picture Sender","text":"Picture Sender: im4:TaI@wXXXhH}Qt[#A5F*`4FAA","sender_timestamp":1778400000}','#test',NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (2057002,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-11T10:00:00Z') AS INTEGER),'[]'),
  (2057002,2,'rx',6.5,-91,0,'["a1"]',CAST(strftime('%s','2026-05-11T10:04:00Z') AS INTEGER),'[null]');
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (2057003,'1502a1a21120572b2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9ba','2554317db26c2038','2026-05-12T08:00:00Z',1,5,0,'{"type":"CHAN","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","sender":"Picture Sender","text":"Picture Sender: im4:$PJ@wXX;2KT@\"fcZTJfRa3i4;GNr5JI$6}.Mx;eUy{`/H9%g&LYf.%nfpZv;W!H4SR@P8Fxv?w~[(?7wPa/<IWWU?CwW>8+D2}8!YSN&o<E5dITUo#ts$i!wEWi{y99AA","sender_timestamp":1778400000}','#test',NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (2057003,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-12T08:00:00Z') AS INTEGER),'[]');
INSERT INTO transmissions(id,raw_hex,hash,first_seen,route_type,payload_type,payload_version,decoded_json,channel_hash,from_pubkey)
  VALUES (2057004,'1502a1a21120572c3435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1','8070bd70d918a21e','2026-05-12T09:30:00Z',1,5,0,'{"type":"CHAN","channel":"#test","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","sender":"Picture Sender","text":"Picture Sender: im4:MOJ@wXX;2KT@\"fcZTJfRa3i4;GNr5JI$6}.Mx;eUy{`/H9%g&LYf.%nfpZv;W!H4SR@P8Fxv?w~[(?7wPa/<IWWU?CwW>8+D2}8!YSN&o<E5dITUo#ts$i!wEWi{y99AA","sender_timestamp":1778400000}','#test',NULL);
INSERT INTO observations(transmission_id,observer_idx,direction,snr,rssi,score,path_json,timestamp,resolved_path) VALUES
  (2057004,1,'rx',6.5,-91,0,'[]',CAST(strftime('%s','2026-05-12T09:30:00Z') AS INTEGER),'[]');
