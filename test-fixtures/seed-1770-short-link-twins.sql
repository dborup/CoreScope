-- #1770: short node links with a card. Apply to a migrated copy of the e2e
-- fixture (test-issue-1770-short-link-card-e2e.js). Synthetic keys and
-- names only: two repeaters whose keys share the first 8 characters, so
-- /p?node=17700a00 matches two nodes (no fixture key starts with 1770).
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('17700a0000000000000000000000000000000000000000000000000000000001', 'E2E 1770 Twin A', 'repeater', 56.1, 9.2,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hours'), 10),
 ('17700a0000000000000000000000000000000000000000000000000000000002', 'E2E 1770 Twin B', 'repeater', 56.2, 9.3,
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hours'), 10);
