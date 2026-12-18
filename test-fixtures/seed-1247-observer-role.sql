-- #1247: observer roles. Apply to a migrated copy of the e2e fixture
-- (test-issue-1247-observer-role-e2e.js). Synthetic keys and names only.
--   1247e1...: the device reported "role": "exitnode"            -> Exit node, device.
--   1247e2...: never reported; firmware matches the default rule -> Exit node, rule.
--   1247e3...: rule firmware, but the device withdrew the role
--              ("role": "", so role NULL with role_seen_at set)   -> no Type card.
--   1247e4...: never reported, other firmware                     -> no Type card.
-- 1247e1 and 1247e2 also report repeat:off: the Relay card stays beside Type.
-- last_seen: 1247e4 newest, then e3, e2, e1 (one minute apart), so the API
-- order (last_seen DESC) is PLAIN, WITHDRAWN, RULE, DEVICE. The #1282 role
-- sort must then move the defined exits above PLAIN (PR #1329 review F1).
INSERT INTO observers (id, name, iata, first_seen, last_seen, packet_count, firmware, can_relay, can_relay_seen, role, role_seen_at) VALUES
 ('1247e10000000000000000000000000000000000000000000000000000000001', 'E2E 1247 Device exit', 'CPH', datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 minutes'), 9, 'meshcoretomqtt/1.1.0.0', 0, 1, 'exitnode', strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
 ('1247e20000000000000000000000000000000000000000000000000000000002', 'E2E 1247 Rule exit', 'CPH', datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 minutes'), 7, 'meshmaster-agent 0.7.10+e2e on MeshCore companion-v1.18.0', 0, 1, NULL, NULL),
 ('1247e30000000000000000000000000000000000000000000000000000000003', 'E2E 1247 Withdrawn', 'CPH', datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 minutes'), 5, 'meshmaster-agent 0.7.10+e2e on MeshCore companion-v1.18.0', 1, 0, NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
 ('1247e40000000000000000000000000000000000000000000000000000000004', 'E2E 1247 Plain', 'CPH', datetime('now', '-1 day'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 3, 'meshcoretomqtt/1.1.0.0', 1, 0, NULL, NULL);
