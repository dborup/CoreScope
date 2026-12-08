-- #1106 E2E seed (test-issue-1106-section-deeplink-e2e.js): one busy
-- fixture repeater moved to Odense C, so its full node page has a long
-- "Paths Through This Node" list, neighbours and the "Recommended scopes
-- here" card (the fixture has no node in Denmark). Applied by that suite to
-- its own migrated copy of the fixture, never to the shared CI fixture:
--   sqlite3 <copy> < test-fixtures/seed-1106-section-deeplink-node.sql
--
-- eeb75b1f… (KDY1) has 50 paths in the fixture; its 8-char prefix is
-- unique there, so #/nodes/eeb75b1f resolves to it (the "Copy short URL"
-- form, #772).
UPDATE nodes SET lat = 55.3959, lon = 10.3883
  WHERE public_key = 'eeb75b1f886ef78a2986dd1948742819b74c3e3ab4f0911879aa484628bc20e4';
