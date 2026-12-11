-- #1221 review F1: applied after seed-1221-gps-postnummer.sql by
-- test-issue-1221-position-map-e2e.js. A repeater about 15 m from the
-- Aarhus N observer, so with clustering on the two would share a cluster at
-- the link's zoom: the linked observer must stay its own marker.
-- Synthetic key and name only.
INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, advert_count) VALUES
 ('1221b30000000000000000000000000000000000000000000000000000000003', 'E2E 1221 Skejby neighbour', 'repeater', 56.1931, 10.1722, datetime('now', '-1 day'), datetime('now'), 1);
