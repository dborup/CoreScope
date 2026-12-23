-- #1340 M3: replaced hardware. Apply to a migrated copy of the e2e fixture
-- (test-1340-node-replacement-e2e.js). Synthetic keys and names only.
--   13400a...01 -> 13400b...02: a swap; both in nodes, 33 m apart, the new key
--     first heard 5 minutes after the old key went silent 10 days ago. The
--     name carries markup, which must show as text.
--   13400c...03 (inactive_nodes only) -> 13400d...04: a retired key's swap.
--   13400e...05 -> 13400f...06: a swap whose old key the suite's config
--     blacklists: neither page may show a hint.
--   13400a...07: same name as the first swap, 40 km away: not a candidate.
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('13400a0000000000000000000000000000000000000000000000000000000001', 'E2E 1340 <i>Swap</i>', 'repeater', 56.1, 9.2,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-100 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-10 days'), 40),
 ('13400b0000000000000000000000000000000000000000000000000000000002', 'E2E 1340 <i>Swap</i>', 'repeater', 56.1003, 9.2,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-10 days', '+5 minutes'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hours'), 12),
 ('13400d0000000000000000000000000000000000000000000000000000000004', 'E2E 1340 Retired', 'repeater', 55.4, 10.4,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-20 days', '+10 minutes'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 hours'), 20),
 ('13400e0000000000000000000000000000000000000000000000000000000005', 'E2E 1340 Hidden', 'repeater', 57.0, 9.9,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-90 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-8 days'), 30),
 ('13400f0000000000000000000000000000000000000000000000000000000006', 'E2E 1340 Hidden', 'repeater', 57.0, 9.9,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-8 days', '+3 minutes'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hours'), 9),
 ('13400a0000000000000000000000000000000000000000000000000000000007', 'E2E 1340 <i>Swap</i>', 'repeater', 56.46, 9.2,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hours'), 15);
INSERT INTO inactive_nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('13400c0000000000000000000000000000000000000000000000000000000003', 'E2E 1340 Retired', 'repeater', 55.4, 10.4,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-200 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-20 days'), 80);
