-- #1460 timelapse settings E2E (test-1460-timelapse-settings-e2e.js):
-- positioned Danish nodes of every node type, first heard relative to now,
-- so the 30-day, 90-day and 104-day GIFs all have nodes to count; one
-- repeater first heard today and two gone silent; a foreign repeater in
-- Flensburg. Applied to the suite's own migrated copy of the fixture, whose
-- own nodes are in California (foreign, outside the GIF's map).
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen) VALUES
  ('e1460a0000000000000000000000000000000000000000000000000000000001', 'T Aarhus', 'repeater', 56.157, 10.211, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-200 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('e1460a0000000000000000000000000000000000000000000000000000000002', 'T Odense', 'repeater', 55.403, 10.402, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-60 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('e1460a0000000000000000000000000000000000000000000000000000000003', 'T Aalborg', 'repeater', 57.048, 9.919, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-20 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days')),
  ('e1460a0000000000000000000000000000000000000000000000000000000004', 'T Esbjerg', 'repeater', 55.471, 8.452, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('e1460a0000000000000000000000000000000000000000000000000000000005', 'T Copenhagen', 'companion', 55.676, 12.568, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-40 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('e1460a0000000000000000000000000000000000000000000000000000000006', 'T Vejle', 'companion', 55.709, 9.536, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('e1460a0000000000000000000000000000000000000000000000000000000007', 'T Roskilde', 'room', 55.641, 12.080, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-10 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('e1460a0000000000000000000000000000000000000000000000000000000008', 'T Herning', 'room', 56.139, 8.974, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-100 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')),
  ('e1460a0000000000000000000000000000000000000000000000000000000009', 'T Kolding', 'sensor', 55.490, 9.472, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-80 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'));
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, foreign_advert) VALUES
  ('e1460a000000000000000000000000000000000000000000000000000000000a', 'T Flensburg', 'repeater', 54.7937, 9.4470, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-50 days'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 1);
