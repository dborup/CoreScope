# Gateway downlink: remote admin and telemetry through observers

Status: **v5 draft, in progress (2026-12-15): the contract brought to what is built.** v4
(2026-12-07) decided phase 2. Built and tested:
- CoreScope's server and ingestor (§9);
- crypto in the browser, and remote access on the node page (phase 1);
- phase 2 admin (§10, §11). The admin console runs on its own host name. Each node key is
  worked out from an admin passkey every time the console is unlocked, and nothing secret is
  stored. The owner enrolls the key with `setperm <key> 3` from their own admin client;
- background telemetry with MeshView's own key, which never logs in;
- the telemetry view: long-term storage, a period API, a Telemetry view and a list on the Scout's
  page (§16).

Scout is MeshView's observer build. In the telemetry text, a repeater's Scout is the observer its
owner picked to ask it. Not running anywhere yet: Scout the build, with its default, its role and an
update message (§0, U1 to U5). Its firmware side is built and host-tested, not yet tried on a
device. CoreScope reads the role. Its side of the update is built in a small form, off by default:
the operator, or a site admin, asks one Scout at a time (§9). Each Scout part says how far it is.

This revision goes section by section, so until it is done a section may still carry v4 text next
to an "As built" note, and where the two differ the note is right. §0 lists what v5
changes.

This is the contract between the four parts that take a packet from a signed-in user's browser to
the radio of an observer whose owner allows it (§8):

- the browser, which holds the key and builds the packet. There are two browser parts, each served
  by a listener of its own. The main app serves phase 1 and the telemetry opt-in. The admin console,
  on its own origin, serves phase 2 (§10). Both hand their packets to the same queue, and a request
  from the console is marked `via: "console"`;
- CoreScope (server and ingestor);
- the device-auth MQTT broker;
- the observer firmware.

Each part checks the same rules, so a packet that one part would refuse never reaches the radio.
§12 says what the design protects and what it does not.

## 0. Changes from v1

v1 was reviewed against repeater firmware v1.19.0 (`a292187`), the observer fork, CoreScope and the
deployed broker (`4c0496b`). Every finding below was checked in that source.

| # | Finding | Change in v2 |
|---|---|---|
| R1 | An admin login leaves a saved admin entry. If the session ends early, nothing removes it. Admin entries are never evicted (`ClientACL::putClient`), and the list has 32 slots. | Admin moves to phase 2 behind its own gate (§11). Cleanup is best effort. The key model is reopened (D2). |
| R2 | `exp` protects delivery, not the packet. The repeater's replay check lives in RAM: `last_timestamp` is not saved, so it is lost when the repeater reboots or the client is removed. PATH has no replay check at all. | §12 states this honestly. CoreScope refuses packets it has already seen (§9). |
| R3 | A `self_reported` link is the browser's own claim. | Only an active `verified` link counts, and the request names the full target key (§9). |
| R4 | The checks ran when a command arrived, not when it was sent. The Dispatcher queue can hold a packet for a while. | §5 defines one lifecycle: budget reservation, dedupe of pending packets, a re-check before transmit (moved in v3, S1), cancel on disable, and no automatic retry. |
| R5 | T7 promised too much: packet bytes do get stored, and dropping the client key gives no forward secrecy. | T7 is rewritten (§13). |
| R6 | The broker refuses a publish without an `origin_id` that matches the device key. | The result carries `origin_id` (§6). |
| R7 | (found in revision) On today's broker, a device may subscribe only to its own `serial/commands`, and is disconnected for anything else. | The firmware detects the refusal and stops subscribing (§8). |
| R8 | (found in revision) With a new key per admin session, a replayed old login brings back a removed key as a saved admin. | This is a reason for a stable key in phase 2 (§11). |

**Changes from v2** (each point was checked in source):

| # | Finding | Change in v3 |
|---|---|---|
| S1 | A check "just before `Dispatcher::sendPacket`" is still before the queue. The Dispatcher can hold the packet for channel and airtime, and its fork has no hook between `getNextOutbound` and `startSendRaw`. | The last check moves into a new pre-transmit hook that the downlink build adds to the Dispatcher. A queued downlink packet can be cancelled there (§5). |
| S2 | Phase 1 does not technically exclude admin: an `ANON_REQ` with an admin password looks like a guest login. | §1 says so plainly. In phase 1 CoreScope refuses `TXT_MSG`, so no CLI crosses the gateway. An admin login by a verified owner to its own node cannot be refused (§9). |
| S3 | A guest fallback would keep collecting telemetry after the owner removed MeshView's key. | No automatic guest fallback. Public guest collection would need its own explicit decision (§16). |
| S4 | `setperm <key> 1` gives no return route. The repeater answers a direct request from a key with no saved route by flood, every time. | Background telemetry must bootstrap and repair the route with PATH, and the budget counts the answers (§16). |
| S5 | Companion-observer is only on the unreleased branch `feat/companion-observer`. | The first version covers the released repeater and room-server observer builds (§8). |
| S6 | The test plan must cover answer upload on the slot, the budget after a reboot and a slot change, and crypto in real browsers. Refusing known packets supplements the replay protection; it does not fix it. | §7, §8 and §12, and the test plan. |

Also corrected in v2:
- the token bucket is now a sliding window, described as an abuse budget (§7);
- a blank-login confirmation fails when the guest password is set, so v2 confirms with the guest password (§11);
- the KISS modem calls the radio directly, not `Dispatcher::sendPacket`;
- answers are checked for MAC, format and match to a pending request (§10).

**Changes from v3** (phase 2, 2026-12-07). The firmware facts in §11 were checked again against
upstream `main` (`a292187`, v1.19.0) and `dev` (`e712c9d`). The only change there is that `setperm`
with an empty key prefix no longer deletes the first entry.

| # | Change in v4 |
|---|---|
| P1 | D2 is decided: one stable key per browser, account and node. It is kept locked with a passkey and a reserve passphrase (D2b), and the owner enrolls it with `setperm <key> 3` from their own admin client. So no password ever passes through the browser (§10, §11). |
| P2 | The observer says whether its slot also uploads `TXT_MSG` (`cli` in §6). |
| P3 | CLI goes only through an observer whose node the account has an active verified link to (§9). Otherwise the one-byte target binding gives remote CLI reach (§16). Every command since v5 (Q10). |
| P4 | Every admin session reads the node's own access list. A removal counts only when that list shows it, and unknown admin entries are flagged (§11). |
| P5 | Answers to a stable key are checked against state kept with the key, not per page (§10). |
| P6 | Phase 2 stays limited to repeaters, like phase 1 (§9). |

**Changes from v4** (2026-12-15: phase 2 and telemetry as built). Each row is built and tested. The
sections named carry the detail.

| # | Change in v5 |
|---|---|
| Q1 | **Keys from an admin passkey (D2b).** This replaces P1's lock. The console works out each node key from the PRF result of an admin passkey, through HKDF and the node's public key, every time it is unlocked. There is no passphrase and no account key, and nothing secret is stored. The same passkey gives the same node key on every device it syncs to and for every MeshView account: the passkey is the admin (§10, §11). |
| Q2 | **The console on its own host name.** Its host must be a name under the main app's host. The admin passkey's RP ID is the console's host, so the main app cannot ask for it (§10). |
| Q3 | **The hand-over shares no cookie.** The node page's form gets a 303 to the console with a single-use token in the fragment. Every cookie stays host-only, and a link alone can plant another account's token (§10, §16). |
| Q4 | **The screens, a new passkey and a lost one.** The owner moves their nodes to a new admin passkey with `setperm`, node by node, and a lost passkey is replaced the same way from the MeshCore app (§11). |
| Q5 | **Commands with no check for an enrolled key.** P4 changed on 2026-12-10: the list is read when the owner checks and after each removal, no longer before every session's commands (§11). |
| Q6 | **The console's view of MeshView's data, its tabs and its command line.** A read-only door to MeshView's public read endpoints, then the node's overview, its neighbours and its recent packets, Access and Settings tabs, and a fixed command line (§10, §11). |
| Q7 | **2-byte path hashes on every packet with no hops.** Repeaters before firmware 1.14.0 cannot answer (§14, §15). |
| Q8 | **More from the repeaters.** The status every hour, the sensors every 3 hours, and the firmware version, the neighbours and the clock once a day. The background round never logs in (§1, §7, §16). |
| Q9 | **The telemetry view.** Readings are kept for years, in a series table, a readings table and a daily summary. A period API serves them, a Telemetry view and five tiles on the node page show them, the node page names the Scout, and the Scout's own page lists its repeaters (§16). |
| Q10 | **A Scout is closed to other accounts.** An account's commands go only through an observer whose node that account has an active verified link to: pings, guest status, logins and CLI, and the background telemetry it turns on too, unless the Scout's owners approved the repeater (Q11). Telemetry turned on through an observer the account no longer owns is paused, not dropped: nothing is sent for it, the owner's page says so, and it goes on once the account links that node again. Turning it off still works. The automatic switch moves it only to an observer the account owns, or to a Scout whose owners approved the repeater (Q11; §9, §16). The pages offer only those observers: the observer list, the routes and the hops call carry only the account's own, except the routes call's telemetry mode, which the telemetry block alone uses: it also carries the Scouts whose owners approved the repeater or may be asked, marked `access`, and no site admin's routes (Q11; §9, §16). **One exception, the site admin** (`gateway.siteAdminAccounts`): its Ping and Guest status (`REQ`, `ANON_REQ`, `PATH`) may go to any repeater, through any observer that offers downlink, on the main listener only, never CLI and never through the console. The same limits hold, the audit log marks each such send, and the pages offer it every observer for Ping and Guest status, those not its own marked `siteAdmin`; its background telemetry still goes only through its own, or a Scout whose owners approved the repeater (Q11; §9). |
| Q11 | **Telemetry through another owner's Scout** (decisions of 2027-01-01). A repeater's verified owner may pick a Scout another account owns for the repeater's background telemetry. The pick waits as a request until a verified owner of the Scout approves it, and any of the Scout's owners may decline it or stop it again. Only telemetry's own read requests go through: pings, guest status, logins and CLI through another owner's Scout stay refused, approved or not. Others' repeaters share no more of the Scout's hourly budget than the operator's default or the Scout owners' own value, which may be anything up to all of it, and the Scout owners' own repeaters go first. The site admin's exception gives no telemetry through another's Scout (§9, §13 T25 and T26, §16). |

**Changes from v4: Scout** (2026-12-15). Scout is MeshView's own build of the observer firmware.
These rows are not built, tested and running as the rows above are. The status column says how far
each one is:
- *built in the Scout firmware*: in its code and host tests, not yet tried on a device or against
  a broker;
- *built in CoreScope*: in this code base;
- *decided*: it is decided, and it may not be built;
- *proposed*: nobody has decided it, even where the Scout firmware builds it;
- *built only*: how the Scout firmware works in a detail that nobody has decided or put forward as
  a rule.

| # | Change in v5 | Status |
|---|---|---|
| U1 | Scout has downlink on by default, on MeshView's slot. Installing Scout is the owner's consent, and the switches on the device withdraw it (§8). | Decided; built in the Scout firmware. The flash page with the terms is not built. |
| U2 | A Scout's status says its role, on MeshView's connection only (§6). | Decided; built in the Scout firmware. CoreScope reads the role (built). |
| U3 | A second kind of command: MeshView asks a Scout to update its firmware. The message names no address, file, version or channel (§3, §5, §6). | Decided: MeshView may ask, through MeshView's connection only. The message and its answers are proposed and built in the Scout firmware. CoreScope sends it in a small form, off by default (§9). |
| U4 | A second switch on the device, for updates through MeshView. The two switches are independent, so a Scout can stay subscribed while downlink is off (§8). | Decided: the second switch, on by default, and that the two are independent. Proposed: that a Scout stays subscribed while downlink is off, and the switch's name. All built in the Scout firmware. |
| U5 | Who may ask for an update and who sees what (§9), its threats (§13, T17 to T21) and how older parts meet it (§15). | Decided: the operator may ask, for one Scout or all, and an owner for their own; who sees what. Proposed: the link rule, the owner's door and the rest. Not built in CoreScope. |

## 1. Model and scope

```
browser ─HTTPS─▶ server ─queue file─▶ ingestor ─MQTT─▶ broker ─MQTT─▶ observer ─LoRa─▶ repeater
   ▲                                                                                    │
   └──────── WebSocket ◀── server ◀── SQLite ◀── ingestor ◀── observer's normal upload ◀┘
```

- **The observer is a dumb radio.** It transmits ready-made packets. It never holds a key or a
  password, and it never logs in to anything itself. A Scout also acts on the update message, which
  carries no packet (§3, §5).
- **The browser is the client.** It makes the identity, builds and encrypts every packet, and
  decrypts the answers.
- **Answers come back the normal way.** A repeater's answer is an ordinary packet. The observer
  hears it and uploads it like any other packet, and CoreScope sends it to every browser on the
  WebSocket. Only the browser holding the key can read it.

**Phase 1** sends no password, so nothing is saved in the repeater's list:

- the anonymous clock request (a reachability ping);
- a guest login, then status and telemetry, when the guest password is blank;
- background telemetry with MeshView's own key. It never logs in. The owner grants the key
  read access once, with `setperm <key> 1` from their own admin client, and the repeater keeps it in
  its saved list. After that MeshView's key sends the repeater plain requests (`REQ`), plus the daily
  clock request (`ANON_REQ`) and a `PATH` after an answer came by flood, with no password and no
  session (§16).

**Phase 2 is admin.** It has its own security gate, set out in §11. The admin console is its only
client (§10), and its CLI commands are accepted only through the console's listener.

**What phase 1 does not enforce.** Phase 1 is a scope, not a technical lock. The packets are
encrypted, and a login with an admin password has the same type, route and size as a guest login.
So CoreScope cannot refuse an admin login. What it can and does refuse is `TXT_MSG` (§9). While
`gateway.allowCli` is off, the default, every listener refuses it (`cli_disabled`). With it on, the
main app's listener still refuses it (`cli_console_only`), and only the admin console's listener
takes it when the checks of §9 pass. So no CLI command crosses the gateway from the main app.

A verified owner who builds an admin login by hand can still log in to its own node. That is no
escalation: proving ownership already required control of the node. It does leave that owner's key
as a saved admin entry (§11).

**What the bench proved (2026-12-04, stock repeater firmware v1.19.0):**
- a guest login, then status and telemetry;
- an admin login, then a CLI command;
- an admin key removing itself with `setperm <key> 0`, confirmed in RAM by a login that then got
  guest;
- the password-free clock request.

**What was decided since (2026-12-11, read in the firmware source):**
- Every packet CoreScope builds carries 2-byte path hashes: path length `0x40`. A repeater floods its
  answer at the request's width, so with 1-byte hashes a flooded answer, and the path learned from
  it, are ambiguous wherever two repeaters share a first key byte. Rule 4 still allows 1-byte forms
  (§14).
- Repeaters before firmware 1.14.0 read `0x40` as 64 path bytes. They drop a shorter packet and
  misread a longer one, so they cannot answer anything the gateway sends (§15).

## 2. Topics

| Direction | Topic | Publisher | Subscriber | QoS | Retained |
|---|---|---|---|---|---|
| command | `meshcore/downlink/<KEY>` | CoreScope's gateway user | only the observer `<KEY>` | 1 | never |
| result | `meshcore/<IATA>/<KEY>/txresult` | the observer `<KEY>` | CoreScope ingest users | 1 | never |

- **`<KEY>`** is the observer's public key as 64 uppercase hex. It is the same key that appears in
  the observer's other topics and in its JWT username `v1_<KEY>`.
- **The command topic leaves out the IATA code**, so CoreScope can reach an observer whatever region
  it reports.
- **The result topic uses the observer's normal prefix**, where today's broker already accepts a
  device's JSON, provided it carries a matching `origin_id`.
- **Names to avoid, and why.** CoreScope's ingestor stores **any** JSON message that has a string
  field `raw` as a heard packet, on any topic. Neither message may have a `raw` field, so the packet
  goes in `tx`. The topic prefixes `meshcore/message/` and `meshcore/client/` are taken by other
  formats.
- **Why not reuse `serial/commands`.** The broker has a remote-serial channel
  (`meshcore/<IATA>/<KEY>/serial/commands`, for admin subscribers only). It gives the observer's
  full console, which is far more than sending one checked packet. This contract keeps the two apart.

## 3. Command message

Request to CoreScope (`POST /api/gateway/tx`, browser to server):

```json
{"observer":"<64 hex>","target":"<64 hex>","tx":"<packet hex>"}
```

Both of CoreScope's listeners serve this route. The main app's takes the main session. The admin
console's takes the console's own session, and its write check wants the console's exact origin
(§10). A request through the console is marked `via: "console"` in the queue file and the audit log,
and only such a request may carry CLI (§9).

Message from CoreScope to the observer:

```json
{"v":1,"id":"5d1f0c2b9a8e47f3b6c4d2e1f0a9b8c7","tx":"1e004f79b5…510f6","exp":1796385630}
```

| Field | Meaning |
|---|---|
| `v` | Contract version. The observer drops any version it does not support (`version`). |
| `id` | 16 random bytes as 32 lowercase hex, made by CoreScope. Echoed in the result. |
| `tx` | The whole packet as lowercase hex: header, optional transport codes, path length, path, payload. |
| `exp` | Unix seconds (UTC). The latest time the packet may be handed to the radio. CoreScope sets now + 30 s. |

- Unknown fields are ignored, so new fields can be added inside v1. A field that changes what a
  message asks for is added only as §15 says.
- The message holds nothing about who sent it. Only CoreScope knows that (§9).
- A message over 1024 bytes is dropped (`bad_json`).

### The update message (Scout only)

*Status:* proposed, and built in the Scout firmware. That MeshView can ask a Scout to update is
decided; this form of asking is not. CoreScope sends it only while the operator has switched
updates on, and only when the operator or a site admin asks for one Scout (§9).

It comes on the same topic as a packet command:

```json
{"v":1,"id":"7a3e9c1d5b2f4086a1c3e5f7092b4d6e","do":"update","exp":1796385630}
```

| Field | Meaning |
|---|---|
| `v`, `id`, `exp` | As for a packet command. Proposed: CoreScope sets `exp` to now + 30 s. |
| `do` | What the Scout is asked to do. The only value is `update`. |

- It carries no address, no file, no version and no channel. The Scout does what its own
  `ota update` command does, on the channel stored on it and with the same checks (§5): it reads its
  release file only from meshview.dk and downloads the build from the HTTPS address that file
  names, both over TLS, after a first look over plain HTTP (§5). So it can only start an update the
  Scout would also accept from its owner.
- **Telling the two apart.** A message with `tx` is a packet command, whatever else it carries:
  `do` is then an unknown field. A `tx` that is there but null counts as there, so the message is a
  packet command and is dropped (`bad_json`), also with `"do":"update"`. With no `tx` at all and
  `"do":"update"` it is an update message. With neither, or with any other `do`, it is dropped
  (`bad_json`). `tx` wins because every older observer build already reads a message that way: it
  transmits a message with a `tx` and drops one without as `bad_json`, so a message means the same
  on every build.
- The size limit and the `version` rule are the packet command's. The update message stays inside
  v1 (§15).
- Built in CoreScope: it never sends a message with both, and sends the update
  message only to an observer whose status says `update: true` (§6, §9).

## 4. Packet rules

The firmware constants are from `src/MeshCore.h` and `src/Packet.h`. The rules apply in this order,
and the first one that fails gives the reason.

1. **Header.** The version bits (6–7) are 0. The total length is at most 255 bytes (`MAX_TRANS_UNIT`).
   Otherwise: `bad_packet`.
2. **Payload type.** It must be `REQ` (0x00), `TXT_MSG` (0x02), `ANON_REQ` (0x07) or `PATH` (0x08).
   Otherwise: `type`.
3. **Route.** `DIRECT` (2) is allowed for every allowed type. `FLOOD` (1) and `TRANSPORT_FLOOD` (0)
   are allowed for `ANON_REQ` only, which is the first login before a route is known.
   `TRANSPORT_DIRECT` (3) is refused. Otherwise: `route`.
4. **Path.** The hash-size code (bits 6–7 of the path length byte) is not 3. The path bytes
   (hops × hash size) are present and at most 64 (`MAX_PATH_SIZE`). A flood has no hops yet.
   Otherwise: `bad_packet`.
5. **Payload length.** It is at most 184 bytes (`MAX_PACKET_PAYLOAD`) and has whole AES blocks after
   the 2-byte MAC. Otherwise: `bad_packet`.
   - `REQ`, `TXT_MSG` and `PATH`: dest(1) + src(1) + MAC(2) + 16·n, so at least 20 bytes.
   - `ANON_REQ`: dest(1) + key(32) + MAC(2) + 16·n, so at least 51 bytes.

These rules check form only. The contents are encrypted, so neither CoreScope nor the observer can
tell a CLI command from a chat message.

## 5. Observer: command lifecycle

```
arrived ─checks─▶ pending (budget reserved) ──▶ queued in Dispatcher ─pre-transmit check─▶ sent | failed | unknown
   │                 │                              │
   └─▶ dropped       └─▶ dropped                    └─▶ dropped (expired, disabled, budget)
```

**Arrived.** The packet rules (§4) apply first, then these checks, in this order:

| Order | Check | Reason |
|---|---|---|
| 1 | Downlink, the switch for sending packets (§8), is on for this slot | `disabled` |
| 2 | Clock set (NTP) | `no_time` |
| 3 | `now ≤ exp` | `expired` |
| 4 | `exp − now ≤ 120 s` | `exp_too_far` |
| 5 | Not a duplicate: neither the `id` nor the `tx` bytes are pending, or seen in the last 60 s | `duplicate` |
| 6 | Budget left after this packet's reservation (§7) | `budget` |
| 7 | Room among the pending packets (4 at most), and in the duplicate memory: 16 commands, each kept its full 60 s, so a 17th within 60 s is refused rather than one forgotten early | `queue_full` |

**Pending.** The command waits in the downlink module, on the mesh loop's core, with its airtime
reserved. The MQTT task (core 0) hands it over through a queue. Turning downlink off drops every
pending command with `disabled`. A pending command whose `exp` passes is dropped with `expired`.

**Queued.** The module hands a pending command to `Dispatcher::sendPacket` only when the Dispatcher's
outbound queue is empty, so the wait is short. It hands over at most one at a time, at least 1 s
after the last downlink packet. From then on the device's normal sending rules apply:
listen-before-talk, and its own airtime factor (`af`), as for all its traffic. The packet can still
wait in the Dispatcher for the channel or for airtime, so being queued is not the decision point.

The bridge's `queueInbound` must not be used, because it treats a packet as received. The KISS modem
is no model either: it calls the radio directly (`startSendRaw`).

**Pre-transmit check (the decision point).** The downlink build adds one hook to the Dispatcher. It
is called after `getNextOutbound` and immediately before `startSendRaw`, with the packet about to
go out. For a downlink packet the module checks three things there, against the settings and the
broker's refusal (§8) as they are at that moment (the Dispatcher sends before the module's next
loop, so a switch-off, a smaller budget or a refusal made in between counts):
- downlink is still on, and the broker has not refused it;
- `exp` has not passed;
- the budget still covers the packet.

If any fails, the hook refuses. The Dispatcher then releases the packet without sending it, and the
outcome is `dropped` with the reason, while the reservation is returned. This is also how turning
downlink off cancels a packet that is already queued. Other packets pass the hook untouched.

**Outcome.** The outcome comes from the Dispatcher's hooks for the queued packet:

| Outcome | Hook | Meaning |
|---|---|---|
| `sent` | `logTx` | The radio reported TX done. |
| `failed` | `logTxFail`, start failed | The radio refused to start. Nothing went on air. |
| `unknown` | `logTxFail` after its time limit, or no hook within 3× the estimated airtime plus the CAD limit | The packet may have gone out. |

**No automatic retry**, at any layer. A command is sent at most once, and a new attempt is a new
packet built by the browser. Retained MQTT messages are ignored, so a stale command cannot come back
on reconnect.

### The update message (Scout only)

*Status:* all of this part is built in the Scout firmware, and the rule for CoreScope in the last
bullet is built in CoreScope (§9). Decided: only MeshView's connection starts an update, the Scout
sets no limit of its own, it waits for the broker (10 s at most), and it sends no alert on the
radio. Everything else is proposed: that it is no packet, the order of the checks and their reasons,
the id memory, how the look and the update run, the second result and the rest of the timing.

It is no packet. It never meets the packet rules (§4), the budget (§7), the pending packets or the
Dispatcher, and it is not counted in the packet statistics. It sends nothing on the radio: no alert
line at its start or if it fails, also on a Scout whose owner has alerts on. The owner's own
`ota update` alerts as before.

It passes these checks in this order, or is dropped with the first reason that fails:

| Order | Check | Reason |
|---|---|---|
| 1 | It came on MeshView's connection (§6), and updates through MeshView are on there (§8). It is dropped on any other slot, also on a slot the owner turned downlink on for | `disabled` |
| 2 | Clock set (NTP) | `no_time` |
| 3 | `now ≤ exp` | `expired` |
| 4 | `exp − now ≤ 120 s` | `exp_too_far` |
| 5 | The `id` is not one of the last four update ids, each kept 60 s | `duplicate` |
| 6 | No update waits or runs, however it was started (the owner's own `ota update` too) | `busy` |
| 7 | The Scout looks, as `ota update` does first, for a build it does not count as up to date. There is none: `up_to_date`. It needs another partition layout: `needs_cable`. It could not find out: `check_failed` | see left |

- **The id memory for updates is its own.** An update has no packet bytes to compare, so it cannot
  share the packet memory. An id is kept once check 5 passes, so an id refused for its time can be
  sent again with a right `exp`. With four ids inside their 60 s, the oldest is forgotten rather
  than the message refused, since the Scout sets no limit of its own (next bullet).
- **No limit on the device.** The Scout does not limit how often it looks for a build on MeshView's
  word. Only CoreScope limits how often it asks (§9). T17 says what that leaves open.
- **The look** (check 7) holds the Scout's mesh loop for as long as the look takes; each network
  step can wait up to 20 s (connecting up to 5 s, the answer and the body up to 20 s each).
  Meanwhile no packet is relayed. Commands that arrive meanwhile wait in an inbox of four places;
  any more are lost with no result, and stay `published` (§9). The look reads the release file over plain HTTP, as `ota update`'s own first look does;
  before the flash the release file is read again over TLS (below; §13, T19). If meshview.dk
  answers that path only with a redirect to HTTPS, every look answers `check_failed`.
- **Accepted.** The Scout publishes `started` (§6) and waits until the broker has acknowledged it,
  10 s at most, counted from after the look. If the 10 s pass with no acknowledgement, it goes on
  anyway. Then it takes its connections down, reads its release file again, only from
  meshview.dk, downloads the build from the HTTPS address that file names, both over TLS, flashes
  and restarts. It flashes from the channel the look read: an `ota branch` in between makes the
  update fail (`failed`, `update_failed`). It is offline for about 30 s.
- **Switched off.** Switching updates off drops an update that has not begun to flash, also in the
  seconds between `started` and the flash; so does a move of MeshView's connection to another slot.
  The Scout then sends one more result for that `id`: `dropped`, reason `disabled`. Once the flash
  has begun, the switch no longer stops it. The switch is the owner's way to withdraw consent (§8),
  so it stops anything that is not yet flashing.
- **No automatic retry.** The Scout does not try a failed download again by itself. A retained
  message is ignored.
- *Built in CoreScope:* as for every command, CoreScope does not send the message again by itself.

## 6. Result and status

One result is published per command (an update message can get one more, below):

```json
{"v":1,"origin_id":"<observer KEY>","id":"5d1f0c2b9a8e47f3b6c4d2e1f0a9b8c7","status":"sent","airtime_ms":574,"left_ms":35426,"at":1796385601}
```

| Field | Meaning |
|---|---|
| `origin_id` | The observer's key. The broker refuses the publish unless it matches the authenticated device. |
| `status` | `sent`, `dropped`, `failed` or `unknown` (§5). An update message is answered `started` or `dropped` (below). |
| `reason` | Present unless `sent` or `started`: one of the reasons in §4 and §5, or `version`, `bad_json`, `tx_failed`, `tx_unconfirmed` or `update_failed`. |
| `airtime_ms` | Estimated time on air (`getEstAirtimeFor`). 0 when it never passed the pre-transmit check, and in every answer to an update message. |
| `left_ms` | Budget left in the current window (§7). |
| `at` | The observer's clock, unix seconds. |

**The answer to an update message (Scout only).** *Status:* built in the Scout firmware; the
words are proposed. CoreScope reads it (§9).
- One result with the message's `id`, published before the flash: `started`, or `dropped` with
  `bad_json`, `version` or a reason of §5. `left_ms` is as for any result.
- `started` means the checks passed and the Scout now downloads and flashes. It is not the outcome.
  The outcome shows in the Scout's next status messages: a new `firmware_version` means it updated,
  the same one that it did not. CoreScope also reads `uptime_secs`: the same build after a restart
  is back on the old build, without one the update did not succeed (§9, the outcome).
- One more result for the same `id` may follow, and only one:
  - `failed`, reason `update_failed`, from a Scout that is still running after an update that could
    not start or did not finish, and still knows the `id`. It is sent once its connection is back;
  - `dropped`, reason `disabled`, when updates were switched off, or MeshView's connection moved,
    before the flash (§5).

  These are the only second results for an `id` (§9).

The observer adds a `downlink` object to its existing status message, on the slot that has downlink
(§8). *Scout (built in its firmware; proposed):* it also sends the object on MeshView's connection
(below) while downlink is not on there and updates through MeshView are on, with `state: "off"`,
so that `update` can be read. With both switches off, no slot carries it: an object would only
list the Scout as offering something it does not, and no object already means "nothing to send" to
every CoreScope (§9).

```json
"downlink": {"v":1,"state":"on","budget_ms":36000,"left_ms":35426,"cli":true}
```

On MeshView's connection a Scout's object also carries `update`:

```json
"downlink": {"v":1,"state":"on","budget_ms":36000,"left_ms":35426,"cli":true,"update":true}
```

`cli` (phase 2, v4) is `true` when the slot's packet filter also lets `TXT_MSG` through, so a CLI
reply can come up (§8). It reports the filter alone and does not change `state`. MeshView's downlink
builds (the first one and Scout) write it in every downlink object, `true` or `false`. An observer that leaves it out counts as `false`, so a
status from an older build never keeps an earlier `true`. Only a JSON `true` counts as yes. A
`null` reads as `false`, as a missing `cli` does. A string or a number makes the object malformed,
and CoreScope then treats the status as one without an object (§9). CoreScope stores `cli` with
the rest of the object and clears it with it.

`update` (Scout) is `true` when the observer would act on an update message now: its build has
updates, the owner's switch is on (§8), MeshView's connection uses device auth over TLS and is a
slot this board runs, and the broker has not refused the subscription there. It says nothing about
whether there is a build to install. A Scout writes it on MeshView's connection only, `true` or `false`;
its object on another broker's slot has none. An observer that leaves it out counts as `false`,
and only a JSON `true` counts as yes. *Status:* built in the Scout firmware; the field is proposed.
CoreScope ignores it today, as it ignores any unknown key in the object. Proposed: it stores
`update` and clears it with the object, as `cli`.

`state` is one of:
- `on`;
- `off`: the slot is still set for downlink but can no longer use it (it no longer uses JWT over
  TLS); or, on a Scout, downlink is not on that slot and the object is sent only for `update`;
- `refused` (the broker refused the subscription, §8);
- `no_uploads` (answers could not come up, §8).

An observer whose status has no `downlink` object does not support it, or is a Scout with both
switches off. That includes an observer whose owner turned downlink off: then no slot carries the
object, and CoreScope clears the stored state at the next live status (§9). A Scout with updates on
is the exception: it sends `state: "off"` instead (above).

**Sizes (Scout, measured in its host tests).** The `downlink` object is at most 91 bytes, in a
96-byte buffer. The status message on MeshView's connection, with `role` and `update`, is at most
1281 bytes, in a 1344-byte buffer.

### The role (Scout)

*Status:* decided, and built in the Scout firmware, except where a bullet says otherwise. CoreScope
reads it (built).

On MeshView's connection only, a Scout's status message also carries `role`, right after `repeat`.
`exitnode` is the key of CoreScope's "Exit node" observer category.

| `role` | When |
|---|---|
| `"exitnode"` | The downlink state is `on`, on that slot. |
| `""` | Every other state: `off`, `refused`, `no_uploads`, or downlink on for a slot that is not MeshView's. MeshView cannot send through such a Scout, so it is not shown as an exit node there. |
| no field | Every other connection. It says nothing either way. |

- The empty value is sent on purpose: it withdraws the role. CoreScope's ingestor stores a device's
  own `role` from its status: `""` clears it, a status without the key keeps the stored one, and a
  value that is not a string counts as missing. The server serves `exitnode` or nothing, and a
  device that sent the key wins over the operator's rules for other observer firmware. The role is
  a label only: it grants no access and changes no trust.
- MeshView's connection is one slot (built only): the slot that has downlink when it points at
  MeshView, and otherwise the lowest slot that points at MeshView (§8). So with two such slots the
  role comes from the one MeshView can send through, never from both. Update messages are taken on
  the same slot (§5; proposed).
- The role follows downlink alone: with downlink off and updates on it is empty.

## 7. Airtime budget

- **It is an abuse budget, not a duty-cycle guarantee.** Legal duty cycle is the device's own
  airtime factor, which covers all its traffic, downlink included.
- **The window:** the airtime of packets that passed the pre-transmit check in the last 60 minutes, plus pending and queued
  reservations, may not exceed `budget`. It is counted in 60 one-minute buckets, so no 60-minute
  span can exceed it.
- **A reboot empties the window.** It is not saved, to spare the flash. CoreScope's limits (§9) still
  apply across reboots.
- **The window belongs to the device, not to a slot.** Only one slot can have downlink, so moving it
  to another slot keeps the window. The firmware's tests cover both cases: a reboot, and a move to
  another slot.
- **Cost:** the estimated time on air. A flood costs 4×, because the answer and the neighbours'
  relays come back as a flood.
- **Default 36 s per hour, maximum 180 s.**

Rough costs at SF8 / 62.5 kHz / CR 4/8, from the examples in §14:

| Packet | Bytes | Airtime |
|---|---|---|
| PATH, REQ or short CLI | 22–23 | 0.31–0.35 s |
| login (`ANON_REQ`) | 53 | 0.57 s |
| CLI with `setperm <key> 0` | 102 | 0.97 s |

**What each use costs the observer**, at the estimates above. Each price is one observer's own
transmissions. Answers are sent by the repeater, and a flooded answer also by its relays, so the
observer never counts them. Telemetry's own budget counts the answers that came by flood (§16).

| Use | What is sent | Airtime |
|---|---|---|
| The clock ping (phase 1) | one `ANON_REQ` | 0.57 s |
| Phase 1's status-plus-telemetry poll from the node page | a guest login, then a PATH, a status REQ and a telemetry REQ, all with no hops; a second PATH when the status answer came by flood; the status or telemetry REQ once more when it went on air and no answer came | about 1.5 s, 1.8 s with the second PATH, at most about 2.4 s (seven packets) |
| Background telemetry, per repeater, at the defaults | each hour a status REQ; every 3 hours a sensors REQ; once a day an owner-info REQ, a neighbours REQ and the clock `ANON_REQ` | about 0.46 s an hour |
| An admin check (phase 2, §11) | a PATH, a blank login and the access-list REQ; when no list came, a PATH and the REQ once more | about 1.2 s, up to 1.8 s |
| The same check for a key enrolled in this browser, unless a full check is asked for | a PATH and the access-list REQ, with the same once more | about 0.62 s, up to 1.2 s |
| An admin command (phase 2) | one CLI `TXT_MSG`: one cipher block up to 8 characters of command, more for longer ones | 0.31 s, up to 0.97 s for `setperm <key> 0` |
| An enrolled key's first command in a session | a PATH and the command | about 0.62 s, more for a longer command |

- **Background telemetry never logs in.** MeshView's key sends the repeater plain REQs, after the
  owner granted that key read access once (§1, §16). Each REQ is one cipher block, 22 bytes with no
  hops, and the clock `ANON_REQ` is 53 bytes. A PATH (0.31 s) goes out only when the repeater needs
  a way back: after an answer came by flood, on a new route with hops or a change of its hops, when
  an answer's own copy shows another way back, and, with hops, after a turn with no answer since the
  last PATH (§16). In steady running none goes out, so 0.46 s an hour is the steady price of one
  repeater, and each repeater an observer asks adds that to the observer.
- **The 1.5 s poll is the browser's.** It is the guest poll a user starts from the node page
  (phase 1), not the background round.
- **What the observer reported on air** (on a test instance): 467 ms for a login and 304 ms
  for a PATH or a REQ, against the estimates of 574 and 312 ms. So a check took about 1.1 s on air.
  The tables keep the estimates.

## 8. Device settings

| Command | Effect |
|---|---|
| `set mqttN.downlink on\|off` | The switch for sending packets. `on` is refused unless slot N uses device auth (a JWT audience) over TLS (`wss://` or `mqtts://`), and unless no other slot has downlink set. A packet must never be sent twice. Before the owner has set it, the build's default holds: off, except on Scout (below). |
| `set mqttN.downlink.budget <s>` | Seconds of airtime per hour, 1–180, default 36. |
| `get mqttN.downlink` | For example `on, budget 36 s/h, left 35.4 s, sent 12, dropped 1, unknown 0`. |
| `set ota.remote on\|off` | Scout only. The switch for updates through MeshView (§3, §5). On by default. It is for the device, not for a slot. While it is off, an update message is dropped with `disabled`. `get ota.remote` reads it. Decided: the switch, and that it is on by default. Proposed: its name, that it is for the device, and the `disabled` reason. All built in the Scout firmware. |

- An observer acts on packet commands on one slot at most, and only while that slot uses device
  auth over TLS and its answers can come up (below). What the owner has set is saved in the
  preferences.
- The owner can always switch downlink off on the device. Off drops pending commands at once, and
  the observer unsubscribes, unless a Scout still takes update messages on that slot (below). On a
  build with no default, the owner's `on` is their consent, as in v4; the switch lives on the
  device.
- **Defaults** (proposed). This contract sets no default of its own. A build may have downlink on
  before its owner has set it only under three rules: for the one broker the build is made for;
  where a hand-made `on` would be accepted; and never again once the owner has set it on or off. No
  firmware undoes an owner's off that its saved settings still hold. Scout is the one build with such a default (below).
- **Broker refusal.** Today's broker disconnects a device that subscribes to anything but its own
  `serial/commands`. So the firmware subscribes only after a connection is up. If the connection then
  drops within 10 s of the SUBSCRIBE twice in a row, it stops subscribing on that slot and reports
  `state: "refused"`. It tries again only after a reboot or a change of the setting. The observer's
  normal uploads must never be lost to downlink.
- **Answers must be able to come up.** Answers return only as the observer's normal uploads, so
  `on` is also refused unless:
  - `mqtt.packets` and `mqtt.rx` are on;
  - slot N's packet filter lets `RESPONSE` and `PATH` through.

  If one of these is switched off later, `state` becomes `no_uploads` and commands are dropped with
  `disabled`. The firmware's tests cover each case.

  A CLI reply is a `TXT_MSG`. The observer cannot know whether CoreScope allows CLI, so the filter
  is not part of `on`. Instead the status carries `cli: true` when the filter also lets `TXT_MSG`
  through (§6). CoreScope sends CLI only through such an observer.
- **Builds.** The first version covers the released observer builds made from the repeater and
  room-server code (`*_repeater_observer_mqtt`, `*_room_server_observer_mqtt`). Scout is MeshView's
  own build of those targets (below; D1, §16). The companion-observer build exists only on the
  unreleased branch `feat/companion-observer` (`Heltec_v3_companion_observer_wifi`). It follows once
  that branch is released and has been tested with downlink.

### Scout, MeshView's build

*Status:* built in the Scout firmware. Decided, except where a bullet or a part of one says it is
proposed or built only. None of it has been tried on a device or against a broker yet.

- **On by default.** On a device where downlink was never set, it is on, on MeshView's slot: the
  lowest slot with the `meshview` preset, or with a hand-made server whose host is
  `mqtt.meshview.dk`. It passes the same checks as a hand-made `on`, so nothing that `on` refuses is
  allowed by it (the same checks: proposed).
- It is worked out from the settings each time, and nothing is saved for it. A slot that stops
  pointing at MeshView loses it at once, no other broker ever gets it, and it follows MeshView's
  slot when that moves.
- **What ends it.** An owner's accepted `on`, or any `off`, on any slot, ends the default for good,
  for the whole device. A refused `on` and a change of the budget do not. The default on another
  slot does not refuse an owner's `on`: the `on` is accepted, the default ends, and the reply says
  so. So an owner who turned downlink on for another broker and off again never sees Scout turn it
  on for MeshView by itself.
- While the default holds and its checks stop passing (uploads are switched off, say),
  `get mqttN.downlink` and the device's page read `off`, not `no_uploads`. The status message then
  carries no `downlink` object, unless updates are on (then MeshView's connection carries one with
  `state: "off"`, §6), and MeshView's connection still sends `"role":""`. An owner's own `on` still
  reads `no_uploads`.
- **Saved settings.** They hold only what the owner set: a slot's `downlink` (0 or 1), one line that
  says whether downlink was ever set by hand, and one line for `ota.remote`.
  - Settings from the observer firmware Scout is built from have none of these lines. They count as
    never set, so an observer that switches to Scout with its settings kept gets the default, with
    updates through MeshView on.
  - Settings from the first downlink build have only the `downlink` lines, and count as set by
    the owner.
  - Settings that are held back at start (newer, damaged or unreadable) give no default in that run,
    and updates through MeshView are off for that run, since the file may hold the owner's off
    (built only).
  - An `ota.remote` line that cannot be read counts as off (built only).
- **An off through other firmware** (built only). An owner's off stays off through every later
  Scout update. Firmware that saves the settings drops the lines it does not know, so a round trip
  through it can lose an off:
  - firmware that writes the slots' `downlink` lines but has no `ota.remote` line (the first
    downlink build and Scout builds from before the update message) loses only an updates off.
    When Scout comes back, updates through MeshView are on again, and downlink stays off;
  - firmware that knows none of the three lines loses both: when Scout comes back, both switches
    count as never set and are on again.

  Not tried against such firmware. Each line stands apart from the slot's `downlink`, so older
  firmware has nothing to repair or misread; no firmware can keep a line it does not know.
- **Consent.** Installing Scout after reading the terms on its flash page is the owner's consent.
  There is no tick box. The two switches live on the device, and they are how the owner withdraws
  it. The flash page is not built.
- **The two switches are independent.** With downlink off and updates on, every packet command is
  dropped with `disabled`, the state is `off`, the role is empty, and the Scout still updates on
  MeshView's word. Decided: the independence and the empty role. Proposed: `disabled` and
  `state: "off"`.
- **Subscribed while either is on** (proposed; built in the Scout firmware). The Scout is
  subscribed on MeshView's connection while either switch is on there, and unsubscribes when both
  are off; one subscription serves both. Updating needs device auth over TLS on that slot, as
  downlink does, but not the uploads that downlink needs: an update sends nothing on the radio.
- **A refused subscription** (proposed; built in the Scout firmware) stops what it served on that
  slot: downlink reports `state: "refused"`, and on MeshView's connection `update` reads `false`.
  Each switch keeps its own count of refusals. So on one slot a refusal stops both, and a refusal on
  another broker's slot leaves updates on MeshView's connection alone. Both are forgotten after a
  restart or a change of either switch.
- **Builds.** Scout is built from the observer firmware's repeater and room-server targets, with its
  own name and update address: 68 targets, all of which build and fit their update slots.

### The observer's own web page

*Status:* built. The first downlink build has the page, and Scout adds the default's choice and
both switches on the "MeshView remote admin" card (decided; built in the Scout firmware).
Each was tried in a browser against a mock of the device, not on a device.

- The portal (`webui/index.html`) shows "MeshView remote admin" on/off on each server card that has
  a preset; the setup wizard does not. When it is on, a checklist read from the form shows each rule
  of `on` above: device auth over TLS, `mqtt.packets`, `mqtt.rx`, `RESPONSE` and `PATH` in the
  filter, no other slot on, and `TXT_MSG` as optional. Device auth comes from the node, for the saved
  connection only; while the connection is being edited, the list says it is checked on save.
- One budget field for the device, saved as `set mqtt1.downlink.budget`.
- Moving downlink to another slot, or a filter change that `on` needs, goes through in one save. A
  refused `on` shows the firmware's reason beside the field and stays unsaved. The first downlink
  build sends the downlink keys last, `off` before `on`. Scout sends a downlink `off` first of all,
  so the default cannot act on a server chosen in the same save; then the presets; a downlink `on`
  last, so it is checked against the rest.
- `GET /api/config` gives `mqtt.downlink_budget` (seconds) and, per slot, `downlink` (`on`/`off`) and
  `downlink_auth` (true when the saved connection is JWT over TLS). While a slot has downlink,
  `/api/stats` ends with `downlink`: the §6 status object without `update`, plus `n`, the slot
  counted from 1. It is left out when it does not fit the stats buffer.
- The portal's key allowlist (`WebConfigKeys.h`) takes the two slot keys `downlink` and
  `downlink.budget`, and on Scout the device key `ota.remote`, nothing else.
- **On Scout:**
  - each server card shows what is in force, not what is saved, and so do `get mqttN.downlink` and a
    slot's `downlink` in `GET /api/config`. That also gives `mqtt.downlink_set` (false while
    downlink was never set by hand), `meshview_slot` and `update_slot` (each a slot counted from 0,
    or -1), `ota_remote_built` and `ota_remote`;
  - while downlink was never set by hand, the choice has a third value beside Off and On, "Default
    (on for MeshView)", with a line under it that says what is in force. Off and On are then both
    changes, and are sent. Once it is set by hand, the third value is gone;
  - the "MeshView remote admin" card has both switches. Its sending switch is the same setting as
    the choice on MeshView's server card, so the two always agree; its updates switch is
    `ota.remote`. Each says what is in force as saved. With no MeshView server set up, the sending
    choice is hidden and a line says so, and a build without updates hides the updates row. The
    card does not show a refused subscription. The status panel shows downlink's state from
    `/api/stats`, `refused` included, and nothing for updates.

## 9. Broker and CoreScope rules

### Broker

- **Subscribe** to `meshcore/downlink/<KEY>`: also allowed for the device whose JWT identity is
  `<KEY>`, next to its own `serial/commands`. The key must be uppercase, because commands are
  published on the uppercase topic and MQTT matching is case-sensitive. Every other device
  subscription is refused, as today, which closes the device's connection.
- **Publish** to `meshcore/downlink/+`: only subscriber users named in `DOWNLINK_PUBLISHERS`. A
  retained publish, QoS 2, or a payload over 1024 bytes is refused. A lowercase key is normalized.
  A refused publish closes the publishing connection, since MQTT 3.1.1 has no negative PUBACK. So
  CoreScope publishes commands over a connection of its own, apart from ingest.
- **Off by default** (`DOWNLINK_ENABLED`). While off, the broker answers publishes and
  subscriptions exactly as before.
- **Forward:** a message on `meshcore/downlink/…` goes only to the device `<KEY>`. It never goes to
  any subscriber user, whatever its role, so no CoreScope instance sees commands.
- **Results:** no change. They go through today's `origin_id` check, and the broker's tests publish
  a real result through it.
- **The update message (§3)** needs no rule of its own (proposed; nothing to build). It is a message
  on `meshcore/downlink/<KEY>` like any other: the same publishers, the same size limit, the same
  one receiver. The broker never looks inside a message, so every user in `DOWNLINK_PUBLISHERS` can
  also start updates (§13, T17).
- **Before the first Scout** (proposed). A Scout has downlink on by default, and takes update
  messages, on MeshView's slot (§8). So the broker that slot points at has these rules before the
  first Scout connects to it. Otherwise the Scout is disconnected twice and stays `refused` until a
  restart or a change of the setting (§8).

### CoreScope

**On only when** `gateway.enabled` and accounts are on, with a database. Both switches are off by
default. While the gateway is off, every main-listener route in the table below answers 404, except
the two admin routes, which check the API key first (403 or 401 before the 404), and the hand-over,
which sends the tab back with `unavailable` (§10). The console's listener does not start while
`gateway.enabled` is off; with it on but accounts off, the listener starts and its API answers 404. Telemetry's routes also need `gateway.telemetry.enabled`, and the console's
routes, and the main listener's admin-keys route, need a configured console (§10).

**Only some accounts** (`gateway.allowCompanions`). With the list set, only an account that has
one of its companions may use the gateway. To every other signed-in account it answers as if it
were off:
- `GET /api/gateway/observers`, `POST /api/gateway/tx` and the main listener's admin-keys route
  answer 404;
- on the admin console's listener, every route that reads the console's session answers 404, so a
  console session made before the list is of no use; a hand-over is not exchanged for a session;
  signing out still works;
- `POST /api/gateway/telemetry` answers 404 to turn telemetry on; turning it off still works for a
  verified owner. The node page shows such an owner's telemetry that is still on as paused, with
  only Turn off, and no Remote access section otherwise;
- the hand-over sends the tab back with `unavailable`;
- `GET /api/account` carries `gatewayClosed: true`, so the account page offers no admin console.
  `GET /api/account/config` reads no session and is the same for everyone.

The ingestor checks the list again before it publishes a command, and before it turns telemetry on,
so work the server accepted before the account lost access is refused too (`gateway_closed`). That
work is short-lived anyway: a command expires after 10 s, an opt-in after a minute. The ingestor no
longer asks the repeaters such an account turned telemetry on for. Their rows stay, so they are
asked again if the list later allows the account. The check comes after the session
(401 first) and before every other check. For `POST /api/gateway/telemetry` it comes once the body
says `on: true`; turning telemetry off is not checked. Any entry closes the
gateway: an entry that is not a 64-hex key is left out with a start-up warning, so a list of only
bad entries closes it to everyone. Unset or empty, nothing changes. It is meant for a test instance
that keeps the gateway to its owner. The public telemetry reads stay public.

A membership lookup that fails denies access, though not in the same words as a closed account:

| Part | Not on the list | The lookup fails |
|---|---|---|
| The gateway's routes, on both listeners | 404 | 500 |
| The hand-over | back with `unavailable` | back with `failed` |
| `GET /api/account` | `gatewayClosed: true` | `gatewayClosed: true` |
| The ingestor, before it sends or turns telemetry on | `gateway_closed` | `gateway_closed` |
| The ingestor's telemetry round | the account's repeaters skipped | the whole round skipped |

**The site admin** (`gateway.siteAdminAccounts`, Q10). An account the list names may send Ping and
Guest status, `REQ`, `ANON_REQ` and `PATH`, to any repeater, its own or not, through any observer
that offers downlink, its own, another account's or one nobody owns. Only on the main listener: on
the console's it is an account like any other. Never CLI, so it cannot send a command that changes
a repeater's settings. The node page sends no password; the server cannot see whether an encrypted
login carries one, so a login with a password is the one thing the page, not the server, keeps out.
Such a login matters: one with a repeater's admin password, the firmware's default included, gets
admin reads such as the repeater's access list, and the repeater keeps that key as an admin until
its owner removes it. The server cannot stop that; only the page does.
Every other rule holds as for anyone: the target must be a repeater the site does not hide, the
observer must offer downlink now, a route with hops must pass its checks, and the same limits
charge it. While the gateway is on and open to it, `GET /api/account` carries
`gatewaySiteAdmin: true`; for anyone else it is absent. The node page then shows Remote access on
every repeater; on one the account does not own, with a line saying so and that each send is logged
as a site admin's, and with no background telemetry and no admin console button, which stay the
owners'. On a repeater it owns, the background telemetry block offers its own observers and routes, and other owners' Scouts as Q11 allows, leaving out those marked `siteAdmin`: the site admin's list gives no telemetry through another's Scout. An empty or missing list means no site admin. The list holds account ids, not keys, since
the exception belongs to an account.

**Where the checks run.** The server stays read-only. It checks a request, then writes a queue file
(`gateway-requests/` next to the database; telemetry opt-ins go to `gateway-telemetry-requests/`).
The ingestor checks a command again, logs it, publishes it, and replaces the file with a result
file; an opt-in, or the admin's hide or show, it applies. Its pruning, at start and then hourly,
removes a result file once it is 10 minutes old, and any beyond the newest 1000; after that a poll
for the request reads `unknown`. A command goes out through the source the observer last reported
downlink on, and the ingestor refuses it if that source has changed. It publishes over a connection
of its own per source: the source's credentials, the client id with `-gw` added, a clean session, and a
message store that keeps nothing. (paho resends stored QoS 1 publishes after a reconnect even on a
clean session, so a command whose PUBACK was lost could go out twice.) A source name that two
`mqttSources` entries share gets no publisher, since it is unclear which broker carries the
observer. The server and the ingestor must run on one clock (one host, or both synced): the
ingestor refuses a request more than 10 s away from its own time.

**`POST /api/gateway/tx`** takes `{observer, target, tx}`: two 64-character keys and the packet,
and `own: true` for a packet along the owner's own route (§16). It answers `202 {id}`, or a
refusal `{error, reason}`. The server checks in the order of the rows, so a refusal says nothing
about a later check: a non-owner of the target learns nothing about the observer.

| HTTP | `reason` | Refused unless |
|---|---|---|
| 422 | `bad_hex`, `bad_packet`, `type`, `route` | the packet passes §4, tested against the same vectors as the firmware |
| 403 | `cli_disabled` | for `TXT_MSG` (CLI): `allowCli` is on and an admin console is configured |
| 403 | `cli_console_only` | for CLI: it came through the admin console's listener (§10) |
| 422 | `target_mismatch` | the destination hash equals the first byte of `target` |
| 403 | `not_verified_owner` | the account has an **active, verified** link to `target`: the node's own signed advert carried the link code, which proves control of the node. `self_reported` links do not count. A site admin's `REQ`, `ANON_REQ` or `PATH` on the main listener is not refused here (Q10) |
| 422 | `target_not_repeater` | the target's adverts call it a repeater (`role` in `nodes`, ignoring case and surrounding spaces). A room server keeps a guest login in flash and answers it in another layout, and companions and sensors are not built for remote access. A node missing from `nodes` is refused too, and so is one the site hides (the node and observer blacklists, `hiddenNamePrefixes`), the same way, before any limit is charged |
| 403 | `observer_not_owned` | the account has an active verified link to the observer's node, whose key is the observer's. This holds for every kind of command, except a site admin's, as above. The telemetry an account turns on follows the same rule, or goes through another owner's Scout whose owners approved the repeater (Q11, §16); the site admin's exception gives no telemetry |
| 409 | `observer_unavailable` | the observer reported `downlink.state: "on"` with `v` 1 within `observerFreshMinutes`, through a source in `sources`, and is not in `observerBlacklist` |
| 409 | `observer_no_cli` | for CLI: the observer's status says `cli: true` (§6); unknown reads as false |
| 422 | `hop_invalid` | a packet with hops has 2-byte path hashes and, without `own`, exactly one hop, whose bytes are `hops[0].prefix` of a route `GET /api/gateway/routes/{pubkey}` offers for the target through the observer now. With `own: true` the offered routes are not looked at: the path must pass the checks of the owner's own route instead (§16), up to `gateway.maxHops` hops. Any other shape with hops is refused too. A packet without hops is not checked for a route, `own` or not |
| 409 | `seen_before` | the packet hash, under any of the four types below, is neither in `transmissions` nor in a log row that was not refused |
| 429 | `rate_limited` | the limits below allow it; with `Retry-After`, and `window` naming the limit |

The server also answers 400 for a body that is not `{observer, target, tx}` or does not name two
64-character keys, 401 without a session, 403 for a write that fails the listener's write check, and
503 with `Retry-After` while 64 requests wait in the queue.

Every 500 and 503 that the send route writes itself comes before the command is queued, and carries
`queued: false` next to `error`. A page takes a 5xx as a refusal only with that marker. A 5xx without
it can come from a proxy after the command was queued, so the command may have gone out. The session
checks' 500 and 503 (accounts being upgraded) do not carry the marker and read that way too.

- **Sessions.** The main listener takes the main session and a same-origin JSON write
  (`sameOriginWrite`). The console's listener takes the console's session and its strict write
  check (§10); the main session does not work there, nor the console's on the main listener. A
  request through the console is marked `via: "console"` in the queue file and in `gateway_log.via`
  (NULL for the main listener and for telemetry). A request through the console that is not CLI
  meets phase 1's rules only. A site admin's request that needs the exception (a target or an
  observer the account has no link to) is marked `siteAdmin: true` in the queue file and
  `gateway_log.site_admin` 1 (NULL otherwise). The ingestor skips its two link checks only when its
  own `siteAdminAccounts` names the account and the packet is not CLI; a file so marked from the
  console is malformed (`bad_request`), and the mark on a refused row stays.
- **The one-byte target binding.** The destination hash is one byte, so the target check binds the
  packet to a prefix, not to a node. Every node's public key is public, so the verified owner of a
  `4f…` node can build packets for **any** node whose key starts with `4f` (about 1 in 256), and
  CoreScope cannot tell them apart. That other node gets what any radio in range could send it: a
  guest or anonymous request, guest reads after a guest login, and password guesses by `ANON_REQ`
  login, each within the account and flood limits and the observer's budget. MeshCore's one-byte
  hashes cannot carry more, so it is accepted for logins and `REQ`s (§16; T12).
- **CLI only through an observer the account owns.** Anyone can make a node whose key starts with a
  chosen byte (about 256 tries) and verify it with its own advert. Through someone else's observer,
  that account could then send CLI over the internet to any repeater with that first byte whose
  admin password is known or guessable: the firmware's default admin password is `password`, and
  blank admin passwords exist. Through its own observer, the sender needs a radio of its own in
  range of the target, which is the reach any radio has.
- **Seen before.** The hash is checked under each of the four payload types that share one layout
  and one decrypt path in the firmware (`REQ`, `RESPONSE`, `TXT_MSG`, `PATH`): the MAC covers only
  the ciphertext, so a packet heard as one of them can be sent again as another, under a new packet
  hash. The browser always builds fresh packets, so only replays are refused.
- **Limits** (in memory): per account `accountPerHour` with bursts of `accountBurst`; for CLI also
  `cliPerHour` per account; one flood login (§4: only `ANON_REQ` floods) per account and target
  every `floodLoginMinutes`; and `instancePerHour` for everyone together. A request is charged to
  the account window, then CLI, then flood, then instance, and a later refusal gives every charge
  back. `window` is `account`, `cli` or `flood` (the account's own sending), or `instance`
  (everyone's together, also when a limiter's table is full of other accounts).

**`GET /api/gateway/observers`** answers `{observers, spacing_ms, own_scouts}`: the observers on
nodes the account owns (Q10), or every observer for a site admin on the main listener (each not on a node it owns marked `siteAdmin: true`, left out otherwise), that reported downlink in the last `observerFreshMinutes`, newest
first, each with `id`, `name`, `iata`, `v`, `state`, `budget_ms`, `left_ms`, `at`, `cli` and `usable`, and `spacing_ms`
(`observerSpacingSeconds`) once for the list. The source is not shown. At most 500 are read, and
blacklisted observers are dropped after that, so fewer may come back. `cli` comes from `observers.downlink_cli`, read
behind a self-healing flag of its own, since a database migrated before that column existed got it
after the log table. Without the column, every observer reads as `cli: false`. `own_scouts` is how
many observers on nodes the account owns have ever reported downlink, fresh or not, blacklisted
ones left out. With an empty list, the node page and the console say that MeshView sends only
through the account's own observers, and then, by `own_scouts`, how to link one (0) or to check
that its own is on and online (more than 0).

**The ingestor checks again** what must not depend on the server, because the server's limits live
in memory and restart with it, and a link or a status can change between the two checks. It
refuses, in this order:
- `bad_request`: the file does not parse or validate (an unreadable file is discarded);
- `expired`: more than 10 s old, or from the future; then §4's reasons;
- `cli_disabled` (`allowCli` off) and `cli_console_only` (not marked as the console's), for CLI;
- `bad_request`: the destination hash is not `target`'s; `no_source`: no publisher for the source;
- `gateway_closed`: `gateway.allowCompanions` no longer allows the account, or that cannot be read
  (§9);
- `not_verified_owner`; `observer_not_owned`; `observer_unavailable` (the state, version,
  source and freshness, and `observerBlacklist`); for CLI `observer_no_cli`; `seen_before`;
- the counts, read from the log: `account_limit` (the account's browser commands handed to a broker
  in the last hour), `cli_limit` (its `TXT_MSG` rows among them), `flood_limit` (one flood login per
  account and target per `floodLoginMinutes`) and `instance_limit` (everyone's browser commands).
  Telemetry counts against its own budget instead (`telemetry_limit`, §16);
- `observer_busy`: one command per observer every `observerSpacingSeconds`.

A refused request is logged as `refused` with its reason, except a file that does not parse, and a
failed publish as `publish_failed`. When its log row cannot be written, the command is refused with
`log_failed` and not published.
No PUBACK within the publisher's 5 s is not a failed publish: the broker may have the command, and
the observer may still send it. It is logged as `publish_failed` with reason `publish_timeout`, a
result from the observer still counts (below), and a browser shows its delivery as unknown, never
as not sent. Background telemetry treats it as sent: it waits for the answer and counts the try.
Each command has one log row. A logged request reaches the browser like any result.

**Results.** Browsers get a WebSocket message `downlink_result` with `id`, `status` and, when
CoreScope refused or failed the command, `reason`. Nothing names the account, observer or target.
Every browser gets every result of a packet command. An update message's results are not on this
stream: they are read through the operator's and the site admin's own routes (Updates through
MeshView, below). The id is random and cannot be guessed, but it is not secret: the observer and
its broker see it too. A browser shows a result only for an id it sent itself. The
server polls the log about once a second, so the WebSocket carries the **latest** status: a quick
`sent` can replace `published` before it is seen. A browser must not wait for `published`, and a
silent observer leaves the command at `published`.

Results from the observer (`sent`, `dropped`, `failed`, `unknown`) count only when they come from
the observer the command went to, through the source it was published through. Only the first one
counts, and a late `publish_failed` never replaces it (for an update message, see "Updates through
MeshView" below). A `reason` that is not a short lowercase token
(`[a-z0-9_]`, at most 32) is dropped, and `airtime_ms` and `left_ms` are clamped to 0–3 600 000.
The ingestor ignores `meshcore/downlink/#` even if a broker delivers it, and handles `txresult` as
results, never as packets.

**Observer state** is the last live status message that carried a valid `downlink` object, came
through a source in `sources`, and whose `origin_id` is the observer of its topic. It is stored on
the observer row (`downlink_*` columns) with the time and the source it came through. A result's
`left_ms` replaces the stored `left_ms` only when the result came through that source and its
command was published no earlier than that status arrived. A Scout keeps results while its slot is
offline and stamps `at` when it sends them, so `at` does not date `left_ms`. A live status
from the same observer, through the same source, without a valid `downlink` object clears the state
at once (§6: no object means no support). That is what an observer sends when its owner turns
downlink off, so commands stop at the next status instead of after `observerFreshMinutes`. A Scout
with updates on sends `state: "off"` instead, which is stored and stops them just as soon. The
firmware puts the object only on the status of the slot that has downlink, and a Scout also on
MeshView's connection while updates are on (§6), so a status through another source never clears
it, nor does a retained status or one whose `origin_id` is not the topic's observer. Both spellings
of the observer's id are cleared. Two slots of one observer on the same source would clear each
other's state; that is not a supported setup. Nor is a Scout with downlink on for another broker
and updates on, with both brokers in `sources`: each broker carries an object, and the one that
came last would win.

**The audit log** (`gateway_log`, written by the ingestor): time, account, observer, target, source,
route, type, length, packet hash, status and reason, the listener (`via`), `kind = 'telemetry'` for
telemetry's rows, `kind = 'update'` for update messages' rows, with the build the Scout ran before
and after and the outcome (below), and for `ANON_REQ` the sender key, which travels in clear. It is
pruned hourly to `logDays`, also while the gateway is off, except the row changed last: each change
takes the next `seq`, and the browser's results follow `seq`, so that row keeps a number from coming
again. It outlives `logDays` only while nothing new is logged. An update a Scout answered `started`
is kept at least 168 hours, whatever `logDays`, so a short log cannot shorten
`updates.perScoutHours`. It is not a privacy promise: the packet itself becomes public anyway (§13,
T7).

**Config** (`gateway`, read by both binaries at start, so a change needs both restarted). A number
outside its range is the default, except where the range says otherwise:

| Key | Default | Range | What it sets |
|---|---|---|---|
| `enabled` | off | — | The gateway's switch, read from this exact key only. It also needs accounts on |
| `allowCli` | off | — | Lets CLI (`TXT_MSG`) through, only on the console's listener; no effect without a console (§1) |
| `adminConsole.listen` | — | — | The console's own listener address; empty means no console (§10) |
| `adminConsole.origin` | — | — | The console's public origin, as the browser writes it, on a host name of its own under the main app's (§10) |
| `adminConsole.sessionHours` | 8 | 1–24 | How long a console session lasts; it is not renewed |
| `sources` | — | — | The `mqttSources` names whose broker carries downlink |
| `allowCompanions` | — | — | Companion public keys. When set, only their accounts may use the gateway; to every other account it is off (above) |
| `siteAdminAccounts` | — | — | Account ids of the site's admins: Ping and Guest status to any repeater through any observer, on the main listener, never CLI (Q10, above). Unset or empty: none |
| `accountPerHour` | 60 | 1–600 | Browser packets per account an hour |
| `accountBurst` | 10 | 1–100 | How many of those the server takes at once |
| `cliPerHour` | 30 | 1–600 | CLI packets per account an hour, on top of `accountPerHour` (§11) |
| `floodLoginMinutes` | 10 | 1–1440 | One flood login per account and target in this time |
| `instancePerHour` | 600 | 1–10000 | Browser packets an hour for the whole instance |
| `observerSpacingSeconds` | 3 | 1–600 | The least time between two commands through one observer |
| `observerFreshMinutes` | 15 | 1–1440 | How recent an observer's `on` must be |
| `logDays` | 30 | 1–3650 | How long the audit log is kept |
| `updates.enabled` | off | — | Updates through MeshView (Scout), read from this exact key only. It also needs the gateway on |
| `updates.perScoutHours` | 6 | 1–168 | At most one update a Scout answered `started` in this many hours; an answer that started nothing does not count |
| `updates.confirmMinutes` | 12 | 1–60 | How long a new build counts as updated, not confirmed, from its first status. A window shorter than the time in which a new build may still go back (§16, proposed, not built) can count an update as updated too early, so less than the default is for a test bench |
| `updates.noNewVersionMinutes` | 30 | 15–60 | An update with no outcome this long after `started` is "no new version seen" |
| `adminKeysMax` | 20 | 1–100 | Reported admin keys kept per account and node (§11) |
| `adminIdleMinutes` | 10 | 1–60 | Minutes without a command before the console locks its keys (§10) |
| `removeWaitSeconds` | 6 | 5–60 | The wait after a removal before the access list is read again (§11) |
| `telemetry.enabled` | off | — | Background telemetry's switch, read from this exact key only. It also needs the gateway on |
| `telemetry.intervalMinutes` | 60 | 15–10080; 1–14 is 15 | The time between two turns for one repeater |
| `telemetry.status` | on | — | Each turn asks the repeater's status; off, each turn asks its sensors |
| `telemetry.sensorsHours` | 3 | 1–168 | How often the sensors follow an answered turn, with the status on |
| `telemetry.dailyHours` | 24 | 1–168 | How often the firmware version, the neighbours and the clock are asked |
| `telemetry.retentionDays` | 3650 | 1–3650; more is 3650 | How long readings are kept; more is cut to 3650, with a warning in the ingestor's log |
| `telemetry.adminCanHide` | off | — | Lets the instance admin hide a repeater's readings from the public |
| `telemetry.instancePerHour` | 200 | 1–10000 | Telemetry's own budget an hour for the instance, answers by flood included |
| `telemetry.observerPerHour` | 20 | 1–600 | The same budget per observer |
| `telemetry.sharedScouts` | on | — | Lets a repeater's owner ask for telemetry through another owner's Scout, and runs what that Scout's owners approved (Q11). Off, nothing is asked through another's Scout, those repeaters stand still (`sharing_off`), and the approvals stay |
| `telemetry.sharedPerHour` | 10 | 0–600 | How many of a Scout's `observerPerHour` requests an hour others' approved repeaters may use together, unless the Scout's owners set their own value. Never more than `observerPerHour` |
| `telemetry.backoffAfter` | 3 | 1–100 | Unanswered requests in a row before a repeater is asked less often |
| `telemetry.backoffHours` | 6 | 1–168 | Then the time between two turns, never shorter than the interval |
| `telemetry.switchHours` | 24 | 1–168 | The least time between two automatic switches of one repeater's route, and between the owner's pick of its route and a switch away from it (the owner's choice, off by default) |

The phase 2 values are §11's, and telemetry's are §16's. They are the operator's, not in the
customizer (§11).

**Routes.** Every gateway route, the listener that serves it, and who may call it. Each route also
has the rules of its section; every write needs the listener's write check (above, and §10).

| Route | Listener | Who may call it | What it does |
|---|---|---|---|
| `POST /api/gateway/tx` | main, console | a signed-in account, or the console session, with a verified link to the target; on main, a site admin for any repeater too (Q10) | Queues a packet (above) |
| `GET /api/gateway/observers` | main, console | a signed-in account, or the console session | The observers that offer downlink (above) |
| `GET /api/gateway/routes/{pubkey}` | main, console | a signed-in account, or the console session, with a verified link to the node; on main, a site admin too (Q10) | The routes to the node through observers that offer downlink, direct or through one repeater in between; `?for=telemetry` adds other owners' Scouts for the telemetry block (§16) |
| `GET /api/gateway/hops/{pubkey}` | main, console | a signed-in account, or the console session, with a verified link to the node; on main, a site admin too (Q10) | What a picker of the owner's own route needs: the observers, the repeaters and the evidence between them (§16) |
| `POST /api/account/console-handover` | main | a signed-in account, by a top-level navigation from the main app | The hand-over to the console (§10) |
| `GET /api/account/nodes/{pubkey}/admin-keys` | main | a signed-in account with a verified link to the node | The account's reported admin keys and last access list (§11) |
| `POST /api/gateway/telemetry` | main | a signed-in account with a verified link to the repeater | Turns telemetry on or off (§16) |
| `GET /api/gateway/telemetry/{pubkey}` | main | anyone; a verified owner gets the full state, and only it may ask `?request=` | A repeater's telemetry (§16) |
| `GET /api/gateway/telemetry/{pubkey}/series` | main | anyone, by the same rule; a verified owner always | Readings over a period (§16) |
| `GET /api/gateway/telemetry/observer/{key}` | main | anyone | The repeaters an observer is asked through (§16) |
| `GET /api/gateway/scout-grants` | main | a signed-in account; only its own Scouts | The requests and approvals for telemetry through the account's Scouts (§16) |
| `POST /api/gateway/scout-grants` | main | a signed-in account with a verified link to the Scout | Approves, declines or stops a repeater's telemetry through the Scout (§16) |
| `GET /api/gateway/scout-settings` | main | a signed-in account; only its own Scouts | Each Scout's share for others and the default (§16) |
| `POST /api/gateway/scout-settings` | main | a signed-in account with a verified link to the Scout | Sets the Scout's share for others, or goes back to the default (§16) |
| `GET /api/admin/gateway/telemetry` | main | the instance's API key | The repeaters with telemetry, and the hidden ones (§16) |
| `POST /api/admin/gateway/telemetry/{pubkey}/visibility` | main | the instance's API key | Hides a repeater's readings, or shows them again (§16) |
| `POST /api/console/session` | console | a hand-over token | The hand-over's exchange (§10) |
| `GET /api/console/me` | console | the console session | Who is signed in, and the console's times (§10) |
| `POST /api/console/sign-out` | console | anyone, from the console's origin | Clears the console's cookie (§10) |
| `GET /ws` | console | the console session, with the console's `Origin` | The live feed (§10) |
| `GET /api/console/nodes` | console | the console session | The account's verified repeaters (§11) |
| `GET, POST /api/console/nodes/{pubkey}/admin-keys` | console | the console session, with a verified link to the node | Reads, or reports, the key's status (§11) |
| `POST /api/console/nodes/{pubkey}/access-list` | console | the console session, with a verified link to the node | Reports an access list read from the node (§11) |
| `POST /api/console/nodes/{pubkey}/explain-access-list` | console | the console session, with a verified link to the node | Matches a list to the keys the server knows (§11) |
| `GET /api/console/nodes/{pubkey}/direct-observers` | console | the console session, with a verified link to the node | The observers that hear the node directly (§11) |
| `GET /api/console/requests/{id}` | console | the console session | A report's outcome (§11) |
| `GET /api/*` | console | the console session | Any other `GET` under `/api/`: the data door (§10) |

Two flags tell a page what is on: `GET /api/account/config` has `adminConsole`, and
`GET /api/config/client` has `gatewayTelemetry`. The main WebSocket carries `downlink_result`.

### Updates through MeshView (Scout)

*Status:* built in a small form, off by default: the operator and site admins ask one Scout at a
time, and CoreScope logs each update and reads its outcome. Not built: the owner's door, asking
all at once, and how "behind" is judged. Its config keys are in the table above.

| Rule | Status |
|---|---|
| **On only when** the gateway is on and the operator has switched updates on in the config. Off by default. | Built: `updates.enabled`, off by default. |
| **Who may ask.** The instance's operator, with the API key, for one Scout or for all of them. And an account with an active, verified link to the Scout's own node, for that Scout; the observer's key is its node's key. And a site admin (`siteAdminAccounts`), for any Scout, one at a time, on the main app's listener; the ingestor checks the account against its own list again. Nobody else, and a `self_reported` link does not count. | Decided: the operator, for one or all; site admins, for any Scout (2026-12-24); the owner, for their own. Built: the operator, for one; site admins. Not built: all at once, and the owner. |
| **The owner's door.** The main app's listener, with the account's session and its write check, as for the telemetry opt-in. Every account with an active verified link to the Scout's node may ask, as every owner check in this section works. Not the admin console's listener: an update uses no admin key. | Proposed |
| **The operator's door.** `POST /api/admin/gateway/update/{observer}`, with the instance's API key, asks one Scout to update; no body. CoreScope answers the first check that fails, in this order: the gateway is on (403 `gateway_disabled`); `updates.enabled` (403 `updates_disabled`); the database has the update migration (503 `not_ready`); the observer reported a downlink object at `v` 1 within `observerFreshMinutes`, through a source in `sources`, and is not in `observerBlacklist`, its state need not be `on` (409 `observer_unavailable`); that status says `update: true` (409 `observer_no_update`); no update of it is under way (409 `update_in_progress`); it answered no update `started` within `updates.perScoutHours` (429 `update_limit`, with `Retry-After`). It then queues the request through the source that status came through and answers 202 `{id}`; the ingestor checks it all again, logs it with no account and publishes it. A full queue is 503 with `Retry-After`. `GET /api/admin/gateway/update`, with the same key, lists the Scouts with a fresh downlink status (state `off` included) and whether each can be asked now, the newest 200 update rows, and with `?request={id}` that request's state. | Built. |
| **The site admin's door.** An account that `siteAdminAccounts` names may ask any Scout to update, through `POST /api/gateway/update/{observer}` on the main app's listener only, with its session and the write check every account write has (same-origin JSON). The admin console's listener has no such route: there a site admin is an account like any other. The server answers 404 while the gateway is off or `allowCompanions` leaves the account out, 401 without a session and 403 `not_site_admin` for any other account. Past that it runs the operator's checks in the same order with the same reasons, and queues the request with the account, marked as a site admin's. The ingestor checks the site admin list and `allowCompanions` again before it publishes, and logs the account with `site_admin` set. `GET /api/gateway/update/{observer}` gives a site admin the Scout as the operator's list has it, without its source, whether it can be asked now, and what came of the account's own newest request for it. A request id reads back only for the account's own requests. A site admin never sees the operator's or another account's requests. | Decided 2026-12-24. Built. |
| **Which Scout.** One whose last live status said `update: true`, as recently as a packet command needs (`observerFreshMinutes`), through a source in `sources`. Its `state` need not be `on`. The message goes out through that same source, one request per Scout at a time. | Built. The request names the source, and it must be the one the status came through. |
| **Limits.** Only CoreScope limits how often a Scout is asked: the Scout sets no limit of its own (§5, T17). At most one update the Scout answered `started` every `updates.perScoutHours` hours (default 6), whoever asked. An answer that started nothing, `dropped` with any reason, does not count, so the next request may go at once. One request per Scout at a time: an update holds its Scout from its log row until its first answer, two minutes at most, and after `started` until it has an outcome. | Decided 2026-12-24: one every 6 hours. Built. |
| **All at once** is one request from the operator. The messages go out spread, one Scout every 10 s, and the operator can stop the rest. | Decided: spread. Proposed: 10 s and the stop. |
| **Nothing to choose.** CoreScope names no build and no channel (§3). It reads no release file either: a Scout is behind when its build number is lower than the highest one reported on the same channel. | How "behind" is judged: decided. The message's form: proposed. |
| **Version unknown.** A Scout that reports no build number, or no channel, is shown as "version unknown": never as up to date and never as behind, and it does not count toward any channel's highest build number. The operator, or its owner, can still ask it to update one at a time; the Scout itself decides whether there is a build for it (§5, check 7). | Decided 2026-12-16. Not built. |
| **Who sees `update`.** The operator, and a site admin (`gateway.siteAdminAccounts`), for every Scout. No other user and no public answer carries it. A Scout's owner is to see it for their own Scout as well. | Decided. Built for the operator and site admins (their update routes). Not built for the owner. Every signed-in user's observer list leaves out a row whose state is `off`, the owner's included. |
| **The audit log.** Each update message has a log row of its own: the time, who asked (the operator or the account), the Scout and the result. The log is the operator's alone: a Scout's owner is not shown the updates others asked of their Scout, only the result of a request they made themselves. | Decided: who sees it. Built: the row, with the account, `site_admin`, the build before and after and the outcome. |
| **Results.** A result is read from the result topic and shown to whoever asked. `started` is a result. One more result for the same `id` counts after it: `failed` or `dropped`, with any reason (§6). It takes the row's status and reason and wins over what a status suggested, before or after it. `started_at` stays, so the per-Scout limit still counts the update. A second `started` and a third result are ignored. For every other command, and for an update message answered otherwise, only the first counts. | Built. |
| **The outcome.** After `started`, CoreScope reads the outcome from the Scout's live statuses through the source the update went out through. It compares `firmware_version` with the build the Scout reported when the update was published, and treats `uptime_secs` lower than the time since `started` as a restart. Another build: *updated, not confirmed* for `updates.confirmMinutes` from its first status, then *updated*. The old build after a restart: *back on the old build*. The old build without a restart, a minute or more after `started`: *the update did not succeed; the Scout runs the old build*. None of these within `updates.noNewVersionMinutes` after `started`: *no new version seen*. One more result wins (Results). | Built. |
| **An unknown `started`.** A `started` for an id that has no log row is no result of any request. It gets a log row of its own, for the operator only: the time, the Scout, the id, and that nobody asked. It holds no Scout and counts against no limit. Only a Scout's counts: a key whose last status through that source said it takes an update, so a `started` on any other key writes nothing. There is at most one such row per Scout, and 20 of all Scouts together, in two minutes: a broker lets any new key publish. A second `started` for an id whose result already came is ignored. | Decided 2026-12-16 and 2026-12-24. Built. |
| **Packet commands are unchanged.** They still need `state: "on"`. A status with `state: "off"` and `update: true` keeps the Scout stored and gives it no packets. | Built. |

## 10. Browser rules

- **Phase 1 keys** live in memory only, never in localStorage or IndexedDB. A page uses one key for
  its life and drops it when the page closes. A guest login writes nothing to the repeater's flash,
  but it takes one of the repeater's 32 client slots in RAM until a newer client reuses it.
- **A blank admin password.** A blank login to a repeater whose admin password is blank logs in as
  admin, and `handleLoginReq` saves that key in its ACL in flash. Admins are never evicted, so every
  new page would take one more of the 32 slots, and with all 32 taken by admins no key can log in.
  The browser stops at such an answer and shows `setperm <key> 0` for the key. It remembers the
  repeater with the public keys it saved, for the browser tab only (sessionStorage), and offers no
  more guest logins to it until the owner says the admin password is set. No private key or secret
  is ever stored.
- **Which packets it tries.** A packet from the WebSocket is opened only if its destination hash is
  the browser key's first byte and its source hash is the target's. All others are skipped without
  work.
- **Not into a flood's copies.** An answer that comes by flood (a guest login's always does: the
  repeater has no way back to a new key) is passed on by the repeaters around the target for
  seconds, and a packet sent meanwhile is often lost: a repeater does not hear while it sends. On
  2026-12-17 two Guest status PATHs sent 1–2 s after the login answer never took, so every later
  answer flooded too. So on the node page the next packet after a flooded answer waits until no
  copy of it (the same hash on the WebSocket) came for 2 s, at most 6 s after the answer. And when
  the status answer still comes by flood, the PATH was lost: it goes once more (new random bytes),
  before the sensors request, once per Guest status. The same page also waits after a DIRECT
  answer heard from the target itself while a repeater in between still has to pass it on (the
  copy's own path, `path_json`, is not empty; a later copy's `raw_hex` on the WebSocket is the
  transmission's first): until a copy with no hop left is heard, at most 6 s. Quiet is no measure
  there: on 2026-12-17 the repeater in between passed the answer on 4 s after the target sent it,
  and the next request, sent before that, was lost. The admin console waits the same way, within
  one action (a check, a command, a removal), and sends no second PATH.
- **A read with no answer is asked for once more.** On the node page, a status or telemetry
  request that the observer reported `sent` and that got no answer within its wait (20 s) goes
  once more, before the next step: one packet lost on a busy channel must not make a good route
  look bad. It is a new packet (a later tag, new random bytes): a repeater drops a packet whose hash
  it has seen (`Mesh.cpp` `wasSeen`; the hash covers the payload type and payload), so the same
  bytes again would be dropped by every repeater that heard the first. Not when the observer could
  not tell whether it went out (`unknown`) or never said it was sent, when CoreScope or the
  observer refused it (a 429 from the account's limit included), after the page was left, and
  never for a login or a ping. It counts against the account's limit and the observer's airtime
  like any packet, and the waits above come first. The admin console's access-list read already
  goes once more, after a PATH (§11); its commands and removals are never sent twice.
- **The key's hash is never the target's.** Both sides seal with the same secret, so the hashes are
  all that tells the browser's own `PATH` or `TXT_MSG`, heard back through an observer, from the
  target's reply. A random key shares the target's first byte once in 256, so the browser draws keys
  until it differs (`MeshRemote.newIdentityFor`), and `readReply` refuses a key that does not.
- **Its own packets, relabelled, are refused.** The MAC covers only the ciphertext, not the header
  or the hashes. Anyone with a radio could take a packet the browser sent, swap its hashes or its
  type, and send it back, and it would pass the MAC as an "answer". So the browser remembers the
  16-byte cipher blocks of every packet it sealed (per key, up to 4096 blocks, for up to 16 keys) and
  skips a packet that carries any of them, before it decrypts.
- **An answer counts only if all of these hold:**
  1. The MAC checks.
  2. The plaintext has the expected format.
  3. It matches a pending request:
     - a `REQ` answer echoes the request's tag;
     - a CLI reply starts with the pending `NN|` prefix;
     - a login answer counts only while that login is pending. Nothing in it ties it to the
       request, so all of these must hold: every fixed byte of `handleLoginReq`'s layout
       (`clock | 0 | 0 | isAdmin | permissions | 4 random | firmware level`, then zero padding,
       less than one block of it; `isAdmin` 1 exactly when the role is admin; level at most 32);
       the clock (the repeater's, which only rises) is newer than the last login answer this key
       took; and the clock is not the tag of any request this key sent, answered or not, up to the
       last 256. An answer to one of the browser's own requests starts with that request's tag, and a
       radio can make the repeater send a fresh one at will (it answers the replayed clock request
       again), so its bytes could otherwise pass for a login answer.

  The MAC is 2 bytes, so a stray packet passes it about once in 65 536 tries. The format and match
  checks are what make an accepted answer trustworthy: with the login answer's fixed bytes, a forged
  one passes about once in 2^66.
- **Phase 2 keys (admin, §11)** are worked out from an admin passkey, never stored (D2b).
  There is one per admin passkey and node. It never changes, so after a removal the same key is
  enrolled again, and a replayed old enrolment can only bring back that one key (§11).
  - **The admin passkey** is a discoverable passkey (`residentKey: 'required'`, user verification
    required) whose relying party is the console's own host name. Each is made with a fresh user
    handle, so a password manager never replaces another, and is named "MeshView admin console ·
    made <date>". The console stores neither its credential id nor a salt: it unlocks with a
    discoverable `get` without a credential list, and asks the PRF at one fixed salt,
    SHA-256("MeshView admin console PRF v1"). Only an actual PRF result counts, never
    `prf.enabled`. A passkey that gives none unlocks nothing (`no_prf`); one just made without it is
    also reported unknown to the browser (the WebAuthn Signal API), so its password manager can
    drop it. There is no reserve: without the passkey there are no admin keys. The main app's pages
    cannot ask for the passkey, because its RP ID is neither their host name nor a parent of it. A
    page on a name under the console's host name could, so nothing may be served there.
  - **The keys.** The 32 PRF bytes are imported as a non-extractable HKDF key and wiped. Per node,
    seed = HKDF-SHA256(ikm = the PRF, salt = "mv-admin-console", info = "mv-admin-node-v1" ‖ the
    node's 32-byte key ‖ a counter byte), for the first counter in 0..15 whose Ed25519 key's first
    byte differs from the node's (else `no_identity`). The X25519 key is imported non-extractable
    for `deriveKey` only, and two non-extractable keys are derived from it: AES-128 (the secret's
    first 16 bytes) and HMAC-SHA256 (all 32 bytes), the split the firmware uses. The seed, the
    private key and the X25519 key are dropped at once, so no script ever sees the raw shared
    secret. The account is not an input: the same passkey gives the same key for a node on every
    device it syncs to and for every MeshView account. The passkey is the admin.
  - **Only operations leave the key store.** The rest of the console gets, per node, operations:
    seal a packet, open an answer, take a timestamp. They stop working the moment the store locks,
    and a call still running then fails as locked and keeps nothing.
  - **Locking.** Everything is dropped:
    - when the user taps "Lock keys" or signs out of the console;
    - on `pagehide`, so a page kept in the back-forward cache holds none. An unlock still running
      then fails too;
    - after `adminIdleMinutes` (10) without a command. That time is checked against the clock at
      every use as well as by a timer, because timers stall in hidden or sleeping tabs. Only commands
      restart it: sealing a packet for a node, taking a timestamp, and each step of a move, which
      counts for both passkeys (§11). Reading the key list, a status or the answer checks does not.

    The screen checks every 5 s and on `pageshow` from the back-forward cache, and shows the unlock
    card once locked. While the keys are held, any script in the console can use them through those
    operations (§13, T14).
  - **Wiping is best effort.** The PRF bytes, the seed, the private key, the scalar and the PKCS #8
    bytes are zeroed once used. Copies the console cannot reach stay until garbage collection: the
    SHA-512 output inside the packet crypto; the Ed25519 PKCS #8 buffer and the JWK whose `d` holds
    the seed as text, used to compute the public key; WebCrypto's own copies.
  - **IndexedDB keeps, in the clear,** one record per node and key: the node's key, the public key,
    the last timestamp, the status (`pending`, `enrolled` or `removal_requested`) and the answer
    checks. It also keeps the console's mark. None of it is secret. At most 256 node records are kept,
    over all passkeys, and the console lists only the unlocked passkey's. A malformed record counts
    as a fresh one, and records from before keys came from an admin passkey (§0 Q1) are ignored. A
    script on the console's origin can write any values, even while the keys are locked. That can
    set three things:
    - the last timestamp, so the repeater ignores commands as replays until `max(now, last + 1)`
      passes the newer value again;
    - the answer checks, so an answer the newer checks had already used can pass once more (the
      relabel and echo cases above);
    - the status, so a removed key can show as enrolled.

    The access-list check shows the node's real list (§11), whatever the status says.
  - **Per device.** `last` and the answer checks are kept per device. A second device with the same
    passkey sends `max(now, last + 1)` from its own record, so a command within the same second as
    the other device's, or from a clock behind it, is ignored by the node as a replay. When `last`
    is more than 60 s ahead of the device's clock, the key card says so: the node takes this
    device's commands, but may ignore the other devices' until their clocks pass that time.
  - **A new device starts the answer checks over.** Its record has `loginClock` 0, no tags and no
    sealed blocks. Until it takes its first answer, a login answer passes the clock check with any
    clock, and it knows nothing of the packets the other devices sealed. The cost is low: an old
    login answer of the key, sent again, can stand in once for that device's first login answer,
    admin or not, and an old CLI reply sent again passes only if it starts with the pending
    two-character prefix, about once in 3 844. The first answer it takes sets its `loginClock`. An
    access-list answer stays bound to its tag and to this key's admin prefix, so enrolment and
    removals are not affected. A browser that deleted the console's data starts over the same way.
  - **Persistent storage.** The console asks for it (`navigator.storage.persist()`). If the browser
    deletes the console's data anyway, no key is lost: the keys come from the passkey.
  - **The reports** to the account are a key's status and the access lists read: public keys and
    prefixes only (§11, step 5).
- **The admin console (D2c)** is the only place a phase 2 key is worked out, unlocked or used. It
  has its own origin, so CoreScope's other pages, which render node-controlled text, cannot reach its
  IndexedDB, its Web Locks or its memory.
  - **Its own listener.** The same server binary listens on a second address
    (`adminConsole.listen`, off when empty) and knows its public origin exactly
    (`adminConsole.origin`). It serves only:
    - the console's own files;
    - five shared modules from `public/`, none with an HTML sink: `mesh-crypto.js`, `mesh-remote.js`
      and `mesh-session.js`, which touch no DOM, and the owner's own route, `own-route.js` and
      `own-route-picker.js`, whose picker builds its controls in the DOM the console hands it, with
      `createElement` and `textContent`; and the tab icon;
    - the console's own routes and WebSocket, below. The main WebSocket refuses an `Origin` on
      another host, unless the operator lists that origin in the CORS allowlist;
    - MeshView's public read endpoints, through the data door (below).

    The main listener does not serve the console's files. The listener refuses any `Host` that is
    not the console's (421; a proxy must pass `Host` through), and the server does not start the
    console on the site's own port.
  - **Its routes** (the main listener answers 404 for them):
    - `POST /api/console/session` `{token}`, at most 1 KiB: the hand-over's exchange (below).
    - `GET /api/console/me`: `{companion, account, expiresAt, adminIdleMinutes, removeWaitSeconds,
      accountPerHour, meshViewOrigin}`, or 401; the exchange answers the same. `companion` is the
      first 8 hex digits of the companion's key. `account` names the account in the check's Web
      Lock (§11, step 2): hex of the first 16 bytes of SHA-256(`corescope admin console account v1`
      ‖ 0x00 ‖ account id), never the id itself. `meshViewOrigin` is the origin of
      `branding.publicBaseUrl` (empty when that has a path), for links back to MeshView.
    - `POST /api/console/sign-out`: 204, the console cookie cleared.
    - `GET /ws`: the exact console `Origin` (else 403) and a console session (else 401), then the
      same live feed as the main app's.
    - `POST /api/gateway/tx` and `GET /api/gateway/observers`, as on the main listener (§9). CLI is
      accepted only here.
    - `GET /api/console/nodes`, the `admin-keys`, `access-list`, `explain-access-list` and
      `direct-observers` routes under `/api/console/nodes/{pubkey}/`, and
      `GET /api/console/requests/{id}` (§11).
    - any other `GET` under `/api/`: the data door. Anything else: 404.
  - **The data door.** The console gets all of MeshView's data, through its own listener. A `GET`
    under `/api/` that no console route takes goes to the main router, so the console reads what
    MeshView's pages read, from the same handlers and caches. The data is public; the rules guard
    the console's origin, where the admin keys are unlocked (§13, T15):
    - **Only with the console's session** (401 otherwise). MeshView's own session does not count. A
      401 from a MeshView handler leaves as 403, so a 401 on the console's listener always means the
      console's own session.
    - **Never these routes**, each with everything under it (404): `/api/account`, `/api/console`,
      `/api/admin`, `/api/debug`, `/api/backup`, `/api/dropped-packets`, `/api/perf`, `/api/docs`,
      `/api/spec`, `/api/gateway/tx`. Nor a path that is not as written (dot segments, doubled or
      encoded slashes). Any other method is 405.
    - **No credentials in.** The request passed on carries only `Accept`, `If-None-Match`,
      `If-Modified-Since` and `X-Forwarded-For`. No cookie, `Authorization` or `X-API-Key` reaches a
      MeshView handler. `X-Forwarded-For` is kept so that the per-client budgets of the terrain and
      DHM routes count each console user apart; the main router trusts it only from a configured
      proxy.
    - **Only JSON and raster images out** (`application/json`, `image/png`, `image/jpeg`,
      `image/gif`, `image/webp`). Any other body is replaced by the console's own JSON error before a
      byte is written: 502 for an answer that was not an error, the same status for one that was.
      204 and 304 pass with no body.
    - **The console's headers win.** Its CSP, `no-store`, `nosniff`, `X-Frame-Options` and CORP
      stay on every answer. Only `Content-Type`, `Content-Length`, `ETag`, `Last-Modified`,
      `Retry-After`, `X-Cache-Age-Seconds` and the handlers' own `X-CoreScope-*` are taken back
      (`X-CoreScope-Load-Status` never comes through: it is set outside the router). MeshView's CORS,
      cookies and redirects do not come through.
    - **Compressed as on the main listener,** when `compression.gzip` is on and the browser asks for
      gzip. A compressed answer carries `Content-Encoding` and `Vary` and no `Content-Length`. The
      request passed on never carries `Accept-Encoding`.
    - **Shown as text only** (below).
  - **Its own host name, under the main app's.** The console's host is a name of its own
    under the host of `branding.publicBaseUrl`: for example `admin.<main host>` on a public instance, and
    `admin.main.localhost` under `main.localhost` on a test one (browsers resolve every name under
    `localhost` to loopback and treat it as secure). Both use https, or both plain http on such
    loopback names. Otherwise the console stays off, with a warning at start-up. That gives:
    - the admin passkeys their own relying party, which a page of the main app cannot ask for. The
      console's listener serves no `/.well-known/webauthn`, whose list of related origins could let
      it;
    - no cookie in common: each side's cookies are host-only (`__Host-`), and the hand-over sets
      none. The first design bound the hand-over with a cookie on the main app's host name, which
      every host under that name receives and can set; a main app on a domain with other services
      under it cannot rule those out.

    Nothing else may live under the console's host name, since a page there could ask for the admin
    passkeys too.
  - **The origin is written as the browser writes it,** so it compares equal to `Origin` and `Host`.
    That means lower-case ASCII (an internationalised name in its `xn--` form), no default port (`:443`
    is dropped for https and `:80` for http), no trailing dot, an IPv4 address as four plain decimal
    numbers and an IPv6 address in its short form. Anything else is refused at start-up.
  - **The origin is pinned.** The admin passkeys belong to the console's host name, so moving it
    means new admin passkeys and every node enrolled again from the owner's own client. On a public
    instance the host name is final before the first passkey is made. The main app's host name
    carries the console's, and the main app's own sign-in passkeys belong to it, so moving it also
    means every account signs in again with its companion.
  - **Its headers:**
    - `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
      connect-src 'self' <the console's ws/wss origin>; img-src 'self'; worker-src 'none';
      base-uri 'none'; form-action 'none'; frame-ancestors 'none';
      require-trusted-types-for 'script'; trusted-types 'none'`. The WebSocket origin is named
      because some browsers do not match it to `'self'`.
    - `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`,
      `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` (for
      browsers without `frame-ancestors`), `Cache-Control: no-store`, and HSTS on a public instance.
  - **Nothing is rendered as HTML.** Node names, MeshView's data, CLI replies and access lists are
    set as text (`textContent`, `createElement`), and elements are emptied with `replaceChildren()`.
    In browsers that enforce Trusted Types, any HTML sink throws. A test asserts the console's files
    contain none.
  - **Nothing actionable comes from the URL:** only the hand-over token and the node key, which is
    shown prominently. Never a command or another key to fill in.
  - **A mark only the console knows.** At first use the console picks two random words and a colour,
    keeps them in its IndexedDB, and shows them in its top bar on every screen and in the checks
    before `setperm`. A page on another origin cannot read the mark, so a copy of the console drawn by
    the main app shows the wrong one. The main app shows `setperm` only for keys of its own:
    `setperm <key> 0` for a page key a blank admin password saved (above), and `setperm <key> 1` for
    MeshView's telemetry key (§16). It never shows `setperm <key> 3`, and it cannot ask for the admin
    passkey.
  - **Starting.** The console takes any fragment out of the address before its first `await`. It
    refuses to start on any origin but its configured one, in a browser without IndexedDB, Web Locks
    or WebCrypto, or when the packet crypto's self-test fails. Then it signs in, opens the key store
    with the server's idle time, shows the mark and asks for persistent storage.
  - **Its own sign-in, by hand-over.**
    - The node page's "Open the admin console" button submits a form to the main app's own server
      (`POST /api/account/console-handover`, `application/x-www-form-urlencoded`, at most 256 bytes,
      exactly one `node` of 64 hex digits, else 400) as a top-level navigation of its tab. The
      server answers only that: `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Mode: navigate`,
      `Sec-Fetch-Dest: document`, no `Sec-Purpose`, and the main app's own `Origin`. A script's
      `fetch`, a frame, a prefetch or prerender, another site, the console (same-site, never
      same-origin) and a client without those headers get 403 and no redirect, with a short fixed
      page that says why: no script, nothing from the request in it. A refusal does not charge the
      account's budget.
    - **The operator must not serve the main app's pages with `Referrer-Policy: no-referrer`**, as a
      header or as `<meta name="referrer">`. Under that policy the browser sends the form's POST with
      `Origin: null`, which fails the origin check, and the button gets a 403 instead of the console.
      When `Origin: null` is the only thing wrong, the 403 page names that policy and asks the reader
      to tell the site's operator. CoreScope sets no referrer policy on the main app; only the
      console's listener does.
    - It answers 303 with no body and no cookie, `Cache-Control: no-store`, to
      `<console origin>/#handover=<token>&node=<node in lower case>`. The browser follows a redirect
      to another origin without showing its address to any script on the page: a `fetch` cannot make
      a navigation, a service worker sees an opaque redirect, and the tab lands on the console's
      origin. A fragment is never sent in a request or a `Referer`. No `window.open`: no window handle
      is left behind.
    - The token is bound to the account, the session's generation, its `AuthAt` and identity, and
      the server's boot id. It works once, for 60 s. Each account gets 20 hand-overs at once, then
      one more every 3 minutes: 20 an hour on average, and up to 39 within one hour. Used tokens are
      marked in one step under a lock, in memory only, until they expire; when 256 marks fill the
      set, new hand-overs are refused rather than a mark evicted. A token from before a restart fails
      on the boot id. Tokens and marks live only in memory: the server writes neither anywhere. The
      main listener's access log (`accessLog.enabled`, off by default) has a line for the POST like
      any request, never the token: the token is only in the 303's `Location`, a response header the
      log does not read. The console's own listener has no access log.
    - A hand-over that cannot be made sends the tab back to
      `/#/nodes/<node>?section=node-remote&console-error=` with `unavailable` (no console),
      `signed_out` (no session; a stale cookie is cleared), `too_many`, `busy` (the marks full, or the
      accounts upgrading) or `failed`. The node page takes it out of the address and shows its own
      text for these five once, and nothing for any other value.
    - The button shows for a signed-in account with a verified link to the repeater, with the
      gateway on, when `GET /api/account/config` says `adminConsole: true`: whenever the console is
      on, under any host name the main app answers to.
    - The console takes the fragment out of the address at once (`history.replaceState`), exchanges
      the token for its own session, and chooses the node when the account has it (§11, step 1).
      Every refusal of the token (bad, from another start of the server, used, or its session gone)
      is one 401 text and sets no cookie. A wrong `Origin` answers 403, a bad body 400, and a full set
      of marks or a sign-in not available right now 503.
    - **What it costs.** No secret of the browser's own binds the token to it, so a link with
      another account's token, opened within its minute, signs the console in to that account (§13,
      T16; accepted, §16). The console shows that account's companion fingerprint. A proxy that logs
      response headers logs the `Location`, with a token that works once, for a minute.
  - **Its own session.**
    - Its own cookie, `__Host-mv_console`, `HttpOnly`, `Secure`, `SameSite=Strict`, host-only on
      the console's host name. The main session's cookie is host-only on the main app's, so it
      never reaches the console. The cookie and session helpers take the cookie name as a
      parameter anyway, so the console never renews or clears the main cookie.
    - The console session and the hand-over token are each signed with their own key,
      HMAC-SHA256(session key, label ‖ 0x01), with the labels `corescope admin console session v1`
      and `corescope admin console hand-over v2`; the main session keeps its key. Each check expects
      exactly one of them, so a main session never signs in to the console, a console session never
      to the main app, and a hand-over token never works as either.
    - The exchange checks the account row first: the session generation, the companion still on
      the account, and not hidden. The session keeps the main session's `AuthAt` and identity, so
      the hard cap and the companion checks apply. It lasts `adminConsole.sessionHours` (8), never
      past `AuthAt` + 90 days, and is not renewed.
    - Signing out of the main app does not end it; "sign out everywhere" ends both, through the same
      session generation. The console's own "Sign out of the console" also locks every unlocked key.
    - The console shows the signed-in account as its companion's fingerprint, not its display name,
      which anyone can choose: "Signed in as the account of companion <8 hex>. Check that this is
      your companion."
  - **Requests.** Every console write needs a same-origin JSON write checked strictly: `Origin` must
    equal the configured console origin exactly, `Sec-Fetch-Site` must be present and
    `same-origin`, and no `X-Forwarded-Host` is consulted. A request from the main app is same-site
    but never same-origin, and fails that check.
  - **What the server's records are worth.** The account's key reports and stored access lists are
    for display. Which entry is this passkey's own key is decided from the key the console works
    out. An admin entry matched only by the account's reports is shown as "reported by another admin
    passkey of this account, not checked here", never as known. So a forged report cannot make a
    planted admin key look like this passkey's.
  - **The audit log** records which listener each request came through.
  - **What a script in the main app can still do:**
    - start a hand-over in the user's own tab, which gives it nothing new;
    - open the console with a token of an account it controls (T16). The fingerprint shows the
      wrong account;
    - draw a copy of the console on the main origin and show its own key in a fake enrolment box.
      It cannot ask for the admin passkey, the mark is missing and the address differs. If the owner
      runs that `setperm` anyway, the real console flags the unknown admin at its next access-list
      check (§11, step 1).
- **The console's screens**:
  - **The header** stands on every screen. Its top row has the console's name, its mark, and the way
    back: a link "← <node> in MeshView" to the chosen node's page, or to MeshView's front page with
    none. That address is the server's `meshViewOrigin` and the node's checked key, never the URL's;
    it opens in the same tab, with no referrer. The row under it names the signed-in companion, has
    "Sign out of the console", and, while the keys are unlocked, says "Admin keys unlocked." with
    "Lock keys" and that they lock after `adminIdleMinutes` without a command and when the page is
    left (on a phone, "Unlocked." and "Sign out"). The look is CoreScope's standard colours and
    fonts, copied into the console's own stylesheet; it does not follow an instance's theme.
  - **The unlock card,** "Unlock your admin keys", says that the keys come from the admin passkey
    for this console, which is not the passkey one signs in to CoreScope with, and has "Unlock with
    admin passkey". Its fold "How does this work?" says that each node's key is worked out from the
    admin passkey and the node's key, that no private key and nothing about the passkey is stored or
    sent to MeshView, what the browser keeps and reports, and that losing the passkey loses its keys.
    Under it:
    - "No admin passkey yet?" holds "Make an admin passkey". It is folded when the browser has node
      records or the hint below shows, and open otherwise. It shows only once the account's reports
      for the node were read (at most 8 s; a failed read says nothing), so it does not jump under a
      tap.
    - The hint: when the account has reported an admin key for the node that is not removed, the
      card says to unlock with the passkey that made it, because a new admin passkey gives a
      different key, which the node does not know.
    - "Lost your admin passkey?" (§11).

    Without passkeys (no WebAuthn, not a secure context, or an IP address) the console says why,
    and that it cannot unlock admin keys here.
  - **The node.** The chosen node's header shows "Repeater" and two marks: the key's status on the
    node ("Enrolled", "Not enrolled yet" or "Removal requested", none while locked), and when
    MeshView last heard the node, e.g. "Heard 3 min ago". MeshView hears the node through its
    adverts and relays, not through the console's replies, so that time is read when the node is
    chosen, each time a tab is picked or the page is shown again, and every minute while the page
    is shown; its words follow the clock every 10 s. A read that fails keeps the last time; only
    MeshView's 404 takes the mark away.
  - **Five tabs** under the node picker: Overview, Terminal, Settings, Scopes and Access. One panel
    shows at a time; the row stays at the top while the page scrolls, and the arrow keys, Home and
    End move along it. A node starts on Access, and the key's first status on it decides once: an
    enrolled key lands on Terminal. A tab the user picks stays; nothing jumps after a check or an
    unlock. The tab is not remembered, in the URL or in storage. Until the command box shows, each
    command tab has one line, "Commands come after Unlock and Check access, on the Access tab.", and
    a button to Access.
  - **The command line.** The command field and Send sit in a bar fixed at the bottom of the page on
    the three command tabs, so Fill in on Settings and the scope buttons land where Send is. The
    airtime warning for the chosen observer stands right above the field. On Settings and Scopes the
    bar also shows the newest reply, up to about ten lines (five on a phone), then it scrolls;
    Terminal shows the history right above it. The observer is chosen on Terminal; a removal goes
    through that observer too.
  - **The overview,** "What MeshView knows of this node", reads only while its tab is shown, once
    per opening and on Refresh: the node (`/api/nodes/{pk}`), its clock (`…/clock-skew`), the
    gateway's telemetry (`/api/gateway/telemetry/{pk}`, for the firmware version), its neighbours
    (`…/neighbors`, the ten most certain), the observers that hear it directly (`direct-observers`)
    and its recent packets (`…/health`). A 200 is kept for the page for 30 s, and the section says
    when it was read.
    - "Relayed" says what MeshView saw: packets relayed in 24 h, or none seen in its window
      (`relay_window_hours`), which does not mean the node's forwarding is off.
    - "Clock" gives the offset with MeshView's severity word. `no_clock` reads "not set (… behind
      MeshView's clock)" more than 24 h off and "far off (…)" up to 24 h; `bimodal_clock` reads
      "unsteady: some recent adverts had times far off".
    - "Recent packets" lists at most 10 of the health answer's `recentPackets`, newest first: the
      type by the firmware's name, linked to the packet's page in MeshView (new tab, no opener or
      referrer, only for a 16-digit hex hash); when MeshView first heard it; the observer MeshView
      keeps on it, with "(heard N times)", since the answer carries no observer list and the console
      makes no request per packet; SNR; and the hops. The line above says how many packets MeshView
      has for the node in its window (`stats.totalPackets`). The health answer is not a light one,
      so it is never read on a timer.
    - "Open in MeshView" links to the node's page, with no opener or referrer.
  - **The Access tab.** Before enrolment three steps head it: 1 Unlocked, 2 Enrol your admin key
    (run one command, once), 3 Check access. "Use my admin key for this node" works the key out.
    Once enrolled, the key card shows only its status line, and the fingerprint and the command wait
    behind "Show the setperm command". The access list and the removals are §11, steps 2 and 4; the
    tab counts the marked entries of a matched list in its name ("Access, 1 to check"). "About this
    browser", shown when persistent storage was not granted, says what the console keeps here, and
    that if the browser deletes it, the keys are not lost.
- **Answer checks for a phase 2 key** are kept in the key's record on this device, as `checks`:
  `{tags, sealed, loginClock}`. `tags` holds the last 256 request tags, `sealed` the first 8 bytes of
  each of the last 4096 cipher blocks the key sealed (packed, base64), and `loginClock` the clock of
  the last login answer or CLI reply taken. A packet's blocks and a request's tag are saved before the
  packet is posted, so a packet that carries a saved block is never opened, even when an earlier page
  sealed it. 8 bytes is enough: with all 4096 saved, a block of a real answer matches one by chance
  about once in 2^52. A malformed `checks` field is refused. On top of the checks above:
  - The four random bytes of a login answer (bytes 8–11) must not all be zero. A relabelled blank
    login of the browser's own would give zeros there.
  - CLI commands go out as `TXT_TYPE_CLI_COMMAND` (3), and only `TXT_TYPE_CLI_DATA` (1) counts as a
    reply. So a command that is heard back can never pass as a reply.
  - Each command carries a random two-character prefix before `|`, which the firmware reflects
    (`MyMesh::handleCommand`).
  - **An access-list answer** (§11) must match its tag and also have the list's own shape. A login
    answer starts with the node's clock, not the tag, so a collected one whose clock happens to equal
    a pending tag would otherwise pass. All of these must hold:
    - the length is 4 + 7n bytes, with zero padding of less than one block;
    - no permission byte is 0;
    - it contains this key's own 6-byte prefix with the admin role, as every real list does, because
      only an admin can ask for it;
    - it does not also parse as a login answer.

  A login answer only tells the UI whether the key is admin. CLI replies are shown as text. The UI
  decides nothing else from either: a removal counts only from the node's access list (§11).
- **Timestamps** rise strictly within a key's life. The repeater ignores an equal one as a retry. A
  phase 2 key lives across pages, tabs and devices, so the console takes each timestamp as
  `max(now, last + 1)` inside the key's Web Lock, and saves it to IndexedDB before the packet goes
  out. Two tabs therefore never send the same one. A wrong browser clock cannot make the repeater drop
  this device's commands as replays; across devices, see "Per device" above.
- **The transmit result is only a hint.** `unknown` may mean the packet went out, so the browser
  never resends by itself. The user chooses to try again, and that builds a new packet.

## 11. Phase 2: admin, and its gate

**Decided (2026-12-07; the key model changed on 2026-12-09):**
- Phase 2 uses one key per admin passkey and node, worked out from the passkey each time the console
  is unlocked (D2; D2b as built, §10). Nothing secret is stored.
- The owner enrolls the key with `setperm` from their own admin client, so the console never handles
  a node password.
- The admin console runs on its own host name with a strict CSP (D2c, §10).
- Admin is built. `gateway.allowCli` is off by default, and while it is off no CLI command
  crosses the gateway (§9). An operator turns it on to allow the console's commands. MeshView keeps
  it off on its public instance until its operator decides otherwise.

What firmware v1.19.0 does (checked 2026-12-07 in upstream `main` and `dev`; the
eviction order again on 2026-12-15 in upstream `a292187` and the observer fork, whose `ClientACL` is
the same):
- **An admin login or `setperm` saves the key.** The key goes into the list in RAM at once. The list
  is written to flash 5 s after the **last** admin login or `setperm` (`LAZY_CONTACTS_WRITE_DELAY`),
  since each one restarts that timer.
- **`setperm <full key> 3` adds a key as admin without any login.** `applyPermissions` computes the
  shared secret from the public key alone.
- **Admin entries are never evicted.** The list holds 32 entries (`MAX_CLIENTS`). On a full list,
  `ClientACL::putClient` gives a new entry the place of:
  1. the least recently active unsaved entry: permissions 0, or a shared login (a guest or
     read-only password login);
  2. with none, for a saved entry (an admin login, or any `setperm`), the least recently active
     entry that is not an admin. That can be MeshView's telemetry key, a saved read-only entry
     (`setperm <key> 1`, §16).

  A shared login never evicts a saved entry: with no unsaved entry it gets none. With all 32 entries
  admins, a new entry fails, and `setperm` answers "Err - invalid params", until entries are
  removed.
- **MeshView's read grant can be lost that way.** The telemetry key's requests then get no answer.
  The node page's background telemetry block says so after two unanswered requests ("The requests
  since got no answer: check that the repeater still gives MeshView's key read access (`setperm
  <key> 1`)."), and after `backoffAfter` (3) in a row MeshView asks that repeater only every
  `backoffHours` (6) until it answers again, which the block says too (§16). The owner gives the
  grant again from their own client.
- **A blank login from a key in the list is accepted.** `handleLoginReq` looks the sender up first
  when the password is blank, and the key logs in with its saved role, admin included. It needs no
  password and gets no timestamp check, and it never updates `last_timestamp`. So a recorded blank
  login can be replayed at will. That only makes the node send a login answer again, and a flood
  one resets the key's saved return path.
- **Removal is not durable against replay.** `setperm <key> 0` removes the entry, and the entry's
  replay state (`last_timestamp`) goes with it. Anyone with a radio can then replay a recorded
  enrolment (`setperm <key> 3` from the owner's client) or a recorded password login, and it is
  accepted again. The key comes back as a saved admin, and the recorded CLI packets that followed are
  accepted too. A reboot has the same effect, because `last_timestamp` is not saved.
- **There is no expiry and no session-only admin.**
- **An admin can read the list.**
  - `REQ_TYPE_GET_ACCESS_LIST` (admins only) returns a 6-byte prefix and the permissions of every
    entry with permissions other than 0, read from RAM. That includes unsaved read-only shared
    logins.
  - At 24 entries or more the reply no longer fits one packet (`createDatagram` refuses more than
    167 bytes), and **no answer is sent**.
- **The reply to a removal can go astray.**
  - `onPeerDataRecv` holds a pointer into the client list while it runs the command, and
    `setperm <key> 0` deletes the entry by shifting the rest of the list down.
  - When the removed entry sits at or before the sender's own entry, the pointer then names the next
    entry. The exception is when the sender's entry was the last in the list: then the pointer still
    names a stale copy of the sender, and the reply arrives.
  - The CLI reply is still sealed with the sender's secret, a copy on the stack. But it carries the
    next entry's hash and goes by that entry's path, or as a flood when that entry has none, which no
    budget counts. The browser (§10) never opens it.
  - So a removal is never confirmed by its reply.

**D2: which key does an admin session use? Decided: one key per admin passkey and node, worked
out and enrolled.**

| | New key per session (v1) | One key per admin passkey and node (chosen) |
|---|---|---|
| Entries left on the repeater | One per session if cleanup fails, and one per recorded login, because replay brings each back | At most one per admin passkey and node. The key is reused, so replay can only bring back that one. |
| Password on air | Every session | Never from the browser. The owner enrolls the key once with `setperm` from their own admin client. |
| What the browser stores | Nothing | Public records only: each key's public half, status, last timestamp and answer checks (§10) |
| A lost or stolen browser | No access | Nothing without the admin passkey and its user verification |
| A lost admin passkey | — | Its keys are gone. The node's password still works, so the owner enrolls a new passkey's key from the MeshCore app (below). |

**How phase 2 works:**
1. **Enrolment, once per admin passkey and node:**
   - **The node.** `GET /api/console/nodes` answers `{nodes: [{pubkey, name}]}`: the account's
     active verified links to nodes whose adverts call them a repeater, oldest link first, at most
     `maxLinkedNodes`. The console chooses the hand-over's node if the list has it, and shows its
     key in full. Otherwise it says the node is not one of the account's verified repeaters and
     chooses none. With one node and none named, that one is chosen.
   - **The key.** Once unlocked, "Use my admin key for this node" works the key out (§10). Its
     record on this device starts as `pending`. The card shows `setperm <key> 3` with a copy button,
     the key's fingerprint (its first 12 hex digits in three groups), and under "Before you run it,
     check:" the console's mark, the page's address and the companion. The owner runs the command
     from their own admin client: the MeshCore app, or the repeater's console. The console never
     asks for the node's password. A record that fails its check shows no command.
   - **The report.** When the account has no report of this key for the node, the console reports
     it with its own status (step 5).
   - Then the owner checks access (step 2). The key counts as `enrolled` only when that list shows
     this key's prefix as admin, and no other admin entry that the last list did not have. Any
     other new admin entry is flagged at once: a page script could have shown another key in the
     `setperm` box (§13, T14).
   - **The account's first list of a node**: every admin entry no known key explains counts
     as new and blocks, so the owner sees them all once ("new: no earlier list"). The check says
     that this is the first list read, asks the owner to check the marked entries and remove any
     that is not one of their own admin clients, then to check again: that check compares with this
     list and counts the key. A key already enrolled keeps the usual words.
2. **A check** ("Check access", on the Access tab; `admin-console/session.js`, `check.js`):
   - **The observers.** `GET /api/console/nodes/{pubkey}/direct-observers` answers
     `{observers: [...]}`: the node's Heard By (direct) list after the hidden filter, most
     receptions first (400 for a bad key, 404 without an active verified link or for a hidden or
     blacklisted node). The console offers `MeshSession.candidates` of that and
     `GET /api/gateway/observers`: the account's own observers (Q10) that hear the node directly
     and offer downlink, best first, never the node itself (a radio does not hear its own transmissions). Each reads its
     name, mean SNR and airtime left in tenths of a second, cut down, so under 1.0 s is spent. After
     each check, command, removal or move the gateway list is read again, since each result brings
     the observer's `left_ms`; the observer chosen stays while it is offered. The console
     says so when none can reach the node, when sending is off (404 on the gateway list) or when a
     read fails; a 401 signs it out.
   - **One at a time.** A check runs under the Web Lock `mv-node-session:<node>:<key>`, named by
     the node and this browser's admin key for it, taken with `ifAvailable`, so a second tab gets
     `busy` at once. Nothing in a login answer ties it to its request, so two checks with one key
     must not overlap. One admin passkey gives the same key whatever account the console is signed
     in to, so the lock is not named by the account: two tabs of one browser on different accounts
     with the same passkey still take turns. It keeps apart the tabs of one browser, not two devices
     with the same passkey. On the page a check, a command, a removal and a move never run at once:
     each holds the others' buttons.
   - **What it sends.** It reads the account's admin keys for the node first (`signed_out` on 401,
     an error otherwise), then sends through the observer, `DIRECT` with no hops:
     - a `PATH` with an empty path, so the node answers this key directly, not along an old saved
       path. Someone with a radio can relabel one of the key's packets as a `PATH` and send the
       answers astray, so a missing answer is `unknown`, and the console sends the `PATH` again
       before it retries. A refused `PATH` ends the check;
     - a blank login, unless the key is `enrolled` on this device. Its answer must pass the
       phase 2 login checks (§10): one that is not admin ends the check as `not_admin`, and none as
       `no_login`;
     - `REQ_TYPE_GET_ACCESS_LIST`. The firmware answers it for any admin entry of its ACL
       (`MyMesh.cpp`, `handleRequest`), and only a list that shows this key as admin is taken
       (§10). When the request went on air and no answer came within `MeshSession.ANSWER_MS`
       (20 s), the console sends the `PATH` and the request once more, with the key's next
       timestamp as its tag. The repeater takes it, because that is later than the key's
       `last_req_timestamp`, also when only the first answer was lost. With no answer again the
       check ends `no_list`, and the outcome says why the list may be missing (24 entries or more).
       A request that never went on air is not asked again.

     So a full check is 3 packets, up to 5, and a check with an enrolled key 2, up to 4 (§7). The
     live feed (`/ws` on the console's origin) is open only while something runs: one socket for
     every holder, 10 s to open. A post to `/api/gateway/tx` is aborted 5 s after the engine's own
     wait.
   - **Matching.** The list goes to `POST /api/console/nodes/{pubkey}/explain-access-list`
     (`{entries}`, checked as the access-list report is; a read, nothing stored or charged), which
     answers `{entries, coOwners}`. This key is matched from its own prefix (the first admin entry
     with it); MeshView's telemetry key, the account's companions and the account's reported keys
     come from the server's answer, and reported keys are shown as "reported by another admin
     passkey of this account, not checked here" (§10). Admin entries are counted against the
     account's last stored list, so a second admin under a prefix the last list had once is new. An
     admin entry nobody explains, or a key reported removed that is back, is flagged. A new admin
     entry blocks `enrolled` unless it is this key, MeshView's telemetry key or one of the account's
     companions.
   - **The result.** With nothing blocking, a key not yet `enrolled` becomes `enrolled` on this
     device and is reported. The list is reported after every check that read and matched one. A
     report that fails is said and changes nothing else.
   - **A key the node no longer has as admin steps back.** A login answer without
     admin, for a key stored `enrolled`, sets it back to `pending` on this device and reports
     `pending`. The answer is opened with the key's shared secret and passes `phase2LoginMatch`, so
     it is the node's own word: radio loss never causes it. A key stored `pending` that the account
     still has as `enrolled` is reported `pending` again, so a failed report is made good at the next
     such check. A key whose removal was asked for stays as it is. The first visit after such a
     removal costs the check without a login and then a full check.
   - **The outcome, in words.** Not admin, or no login answer: "Not admin, or not heard", with what
     to check (that `setperm` ran, another observer). A check without a login that gets no list is
     marked short: the node did not hear, its answer was lost, or the key is no longer admin, and
     the next check on the page logs in. A list: enrolled now or still enrolled, or blocked before or
     after enrolling, with "Check the marked entries" when an entry is flagged; co-owners and a
     failed report as notes. Each entry shows its prefix, its role (the low two bits of its
     permissions) with a "new" chip when it is new, who explains it, and the flag's reason; a marked
     entry has a warning edge. When the server could not match the list, only this key is named.
     The section carries `data-outcome` and `data-verdict` (`ok`, `check`, `no`); only `ok` shows in
     green. A lost session signs the console out, and keys that lock bring back the unlock card.
   - **An answer refused only for its clock.** A node without a battery-backed clock that
     restarts comes back with an old clock, so its answers carry a clock older than the key's
     `loginClock`. They are still refused: the console cannot tell them from an old answer sent
     again (§10). `phase2LoginMatch` and `cliMatch` take an optional `onBehind(clock)` for an answer
     that passed every other check and whose clock is strictly older; it is not taken. `no_login`
     and `no_reply` then carry `clockBehind`, and the screens say that an answer came whose clock is
     behind, how to set the node's clock (`time <epoch>` over USB, a clock sync from the owner's
     client, or Sync clock), and that an old answer sent again reads the same. A check without a
     login still reads the list then: the list answer carries this key's tag, not a clock.
   - **Refused for too many packets.** When CoreScope refuses a packet of a check (HTTP 429
     or another refusal of `POST /api/gateway/tx`), nothing of it went on air: the check says "Not
     sent" or "Not finished", never the setperm advice or the replay hint. After a 429 for the
     account it waits the Retry-After plus one interval (an hour divided by `accountPerHour`) for
     each of the other four packets, and names that wait ("a few minutes" without
     `accountPerHour`). A 429 with `window: "instance"` is everyone's sending: the check says
     "MeshView is sending too many commands for now" and waits only the Retry-After. Until the wait
     is over, "Check access" sends nothing on any node of the page and shows the wait left;
     commands and removals are not held back.
3. **CLI** (the Terminal, Settings and Scopes tabs):
   - **Refused before anything is sent** (`MVSession.commandProblem`), with why and the advice to
     run it from the owner's own client:
     - an empty command, a control character (one line only), or fewer than 2 or more than 157
       UTF-8 bytes after trimming (`MAX_TEXT_LEN` 160 less the prefix);
     - a command that sets or shows a secret, because its text and its reply are sealed under the
       key, go on air, and land in CoreScope's packet archive: any command whose first two words
       contain `pass`, `pwd`, `prv`, `secret`, `token`, `psk` or `community`, case ignored. That
       covers `password …` (whose reply echoes the new password), `set`/`get guest.password` and
       `ro.password`, an observer's WiFi and MQTT passwords and tokens, `alert.psk` and
       `snmp.community`, and leaves other settings alone;
     - `region load`. It makes the node take every later command line, from any admin, as
       a scope line until an empty one, which the console cannot send, or a reboot.
   - **One command** runs under the check's Web Lock, through the command line's observer, `DIRECT`
     with no hops: `<prefix>|<text>`, typed `TXT_TYPE_CLI_COMMAND`, with the key's next timestamp.
     The prefix is two characters from `0-9A-Za-z`, from two random bytes, and `handleCommand`
     reflects it. Each command is a new packet; the user resends by hand.
   - **The reply** must be a `TXT_MSG` typed `TXT_TYPE_CLI_DATA` with attempt 0, valid UTF-8 then
     zero padding shorter than one block, whose clock is newer than `loginClock` and is not the tag
     of a request this key sent, and which starts with the prefix and `|` (`MeshSession.cliMatch`).
     A reply taken stores its clock as `loginClock`. Replies are shown as text.
   - **No reply.** A command that may have gone out but got no reply goes into the history as such,
     its text stays to send again by hand, and the next command sends a `PATH` first. It says that
     "Check access" shows whether the key is still admin, as a node ignores commands from a key that
     is not. One that never went out (refused by CoreScope or the ingestor, dropped or failed at the
     observer, the observer busy, or a failed `PATH`) is said on the error line and leaves the
     history alone. CoreScope's refusals have words of their own (`MeshSession.refusalText`):
     `cli_console_only`, `observer_not_owned`, `observer_no_cli`, `cli_limit` (§9).
   - **The command box opens** after a check that read the node's list, also when a new entry kept
     the key from counting as enrolled (it is admin either way), and for a key `enrolled` on this
     device as soon as the node's observers are known, with no check; its first command
     then sends the `PATH` first. After a check whose list came, no `PATH` goes first. After any
     other outcome but "not admin", an enrolled key keeps its box. It offers only the check's
     observers whose status says `cli: true`; with none there is no form.
   - **The history** holds at most 50 entries, oldest first, the newest right above the command
     line: the command, how it went, and the reply as the repeater wrote it. It lives in the page's
     memory for this node and key only. Another node or key, locking or losing the session clears it.
   - **A `neighbors` reply** shows as one row per neighbour: the name, the prefix, how long
     ago it was heard ("time unknown" for a negative time) and the SNR in dB, with the reply as sent
     in a fold. The firmware (`formatNeighborsReply`) answers newest first, one `PREFIX:secs_ago:snr`
     line each (the key's first 4 bytes, the SNR times 4), `-none-` with none, and keeps only
     repeaters. The names come from MeshView's `/api/resolve-hops` through the data door, one read
     per reply for the prefixes not known yet; names found are kept for the page (256 prefixes).
   - **Quick buttons**, on Terminal. The reads send at once and change nothing: Version
     (`ver`), Board (`board`), Clock (`clock`), Neighbours (`neighbors`), Radio (`get radio`), TX
     power (`get tx`), Airtime factor (`get af`). The actions only fill in the command line, so Send
     stays the one step that changes the node: Sync clock (`clock sync`, which moves the clock
     forward only), Flood advert (`advert`), Zero-hop advert (`advert.zerohop`), Discover neighbours
     (`discover.neighbors`) and Reboot (`reboot`, which sends no reply). The statistics and the log
     answer only over serial, so they are not offered.
   - **Settings**: 12 rows in four groups. Not offered: the radio settings
     (`radio`, `freq`, `tempradio`), where a mistake can cut the node off, the TX power (legal
     limits) and passwords.
     - Adverts: `advert.interval` (60–240 minutes, or 0 for off; the node keeps steps of 2),
       `flood.advert.interval` (3–168 hours, or 0), `path.hash.mode` (0, 1 or 2).
     - Forwarding: `repeat` (on or off), `flood.max` and `flood.max.unscoped` (0–64 hops; the
       firmware keeps a `uint8`), `loop.detect` (off, minimal, moderate or strict).
     - Timing: `txdelay` and `direct.txdelay` (0–2), `rxdelay` (0–20), with a point, not a comma.
     - Node: `name` (at most 31 bytes, none of `[ ] \ : , ? *`), `owner.info` (at most 119 bytes,
       `|` for a new line).

     Read sends the setting's `get`, and its reply, `> ` and the value, fills the field; a line
     under the name gives the value with its unit and when it was read. A decimal is rounded to the
     three places a set takes. A `get` typed on Terminal fills the row too. A field changed by hand
     since its last Read keeps what was typed. Another node, or none, clears every field. Fill in
     builds the `set` command into the command line, and Send changes the node. A set the node took
     (its reply starts with OK) shows the value sent and when, and asks for a Read, since the node
     may keep another value. The limits and what each setting does are in one closed group after the
     rows.
   - **Scopes**, the firmware's regions: the reads `region`, `region home` and
     `region default`; one scope name (and a parent, for put) with a button each for put, remove,
     allowf, denyf, home and default; Clear default (`region default <null>`) and Save scopes
     (`region save`). A name is 1 to 30 bytes of letters, digits, `-`, `$` or `#`; `*` (packets
     without a scope) only for allowf, denyf and home. Every change only fills in its command.
     Changes live in RAM until `region save` (default saves the whole map itself), so after a change
     that answered the tools say, per node, that it is not saved yet, until a save or a default
     answers.
4. **Removing a key** (another admin passkey's, a lost one, a stranger's, or this passkey's own):
   - **What is removed** (`MVSession.removeTarget`, over the rows of the last list read): the
     entry's full key when CoreScope knows it (a companion or a reported key), else its 6-byte
     prefix. `applyPermissions` takes a prefix for a removal: the guest role deletes the first entry
     whose key starts with those bytes. Any other role needs all 32 bytes.
   - **Refused,** before the lock and with nothing sent: this passkey's own key (requested instead,
     below); MeshView's telemetry key, which the owner withdraws on the telemetry block; a prefix
     two listed entries share, since a `setperm` by prefix takes the first in the node's memory and
     the list cannot say which went; a prefix not in the list. Only the own key has a button: its
     "Remove…" leads to "Request removal" (below).
   - **The confirmation** ("Remove…") names `setperm <key or prefix> 0`, the observer, the wait and
     the packets: "two packets on air, four when no list comes the first time", or three and five
     when a `PATH` goes first (below). Pressing Remove after the observer for commands changed
     sends nothing: the confirmation comes again, naming the new one. When CoreScope does
     not know the key, it adds that the node removes the first entry whose key starts with those 6
     bytes. Before the owner's companion it warns that only another admin client can give it back.
   - **A removal** takes one entry, through the command line's observer, with no new login: the key
     is still admin. A `PATH` goes first only when the way back through that observer (its
     repeater in between, or none) is not the one this key's last `PATH` gave the node, as for a
     command. The `setperm` goes out as a command; only that it went out counts, and its
     reply is not awaited (above). Then it waits `removeWaitSeconds` (6) after it, past
     `LAZY_CONTACTS_WRITE_DELAY` (5 s), and reads the access list again, asked again as in a check
     when no list comes.
   - **The outcome**, per entry: removed (seen in the node's memory), still listed, or not known when
     no list came; a `setperm` that did not go out says so. The list read afterwards replaces the
     check's list and is matched, enrolled and reported as a check's is, so removing a stranger that
     kept the key from counting as enrolled enrolls it. A gone key of the account's own
     (`reported`) is reported `removed`; companions and unknown entries are not. A list request
     CoreScope refused never went on air, and the note says so.
   - **This passkey's own key.** Removing it ends its admin, so the console could not read the list
     afterwards. "Request removal" sends nothing: the key's status becomes `removal_requested` on this
     device and is reported, and the key card shows `setperm <key> 0` for the owner's own client,
     whose access list confirms it. A later check that finds the key admin enrolls it again; one
     that finds it not admin says that is what a removal gives.
   - A key reported `removed` that shows up in a later list is flagged: a replayed enrolment after a
     reboot can bring it back (§12).
   - **Known limits:**
     - a guest's entry (permissions 0, so not listed) with the same 6 bytes, before the listed entry
       in the node's memory, is the one a removal by prefix deletes. The list still shows the listed
       one, and it reads as not removed;
     - a key added back between the removal and the read also reads as not removed;
     - "new since the last list" compares with the list the account holds, which the ingestor stores
       a moment after a check, so a removal started right after one can mark the same entries new
       again.
   - **The tests' repeater** (`tests/fake-repeater.js`) parses `setperm` as `simple_repeater` does,
     deletes as `applyPermissions` does, and addresses the reply as the shifted pointer does, so the
     tests show a reply going astray.
5. **The account page shows, per node** (`public/account-adminkeys.js`, a closed block "Admin keys
   and access list" on the owner card of a verified link to a repeater, while `adminConsole` is on;
   read when opened):
   - the account's phase 2 keys as the console reported them: `pending`, `enrolled`,
     `removal requested`, or `removed (seen in the node's memory)`, each as its first 6 bytes and
     since when;
   - the last access list an admin session of the account read from the node, with its time, its
     admin entries, and what explains each: MeshView's telemetry key, your companion, one of your
     admin keys, or no key you know; marked when no known key explains it or a key reported removed
     is back.

   So the owner who lost an admin passkey still sees its keys, and the console with another passkey
   can remove them (step 4). Removing stays in the console, and the block says so.
   - **Writes come only from the console's listener**, under its session and strict write check:
     - `POST /api/console/nodes/{pubkey}/admin-keys` takes `{key, status}`, one of `pending`,
       `enrolled`, `removal_requested` or `removed`;
     - `POST /api/console/nodes/{pubkey}/access-list` takes `{entries}`: the answer's entries as
       hex, 7 bytes each, 1 to 23 entries, none with permissions 0, and at least one admin.

     Both answer 404 unless the account has an active verified link to the node. They are queued as
     account writes (`admin-key-report`, `access-list-report`) and charged to the account's write
     windows; `GET /api/console/requests/{id}` gives the outcome.
   - **The ingestor** checks the link again and stores the reports per account, in
     `account_admin_keys` (one row per key, with when it was first reported) and
     `account_access_lists` (one row per node). The last write wins by the command's time, then its
     request id, so a late or replayed report changes nothing. At most `adminKeysMax` (20) keys are
     kept per node and account: a new key takes the place of the oldest reported `removed`, and with
     none removed it is refused. Both tables go with the account.
   - **Reading.** `GET …/admin-keys` is served on the console's listener and on the main one as
     `/api/account/nodes/{pubkey}/admin-keys` (404 unless a console is configured). It holds the
     account's keys; the last list, with each entry matched to the first key the server knows with
     that prefix that explains no earlier entry (MeshView's telemetry key, then the account's
     companions, then its reported keys), so a second key planted under the same 6-byte prefix stays
     unknown; `backAfterRemoval` on a key reported `removed` before the list was read; and
     `coOwners` when another account also owns the node. The console matches its own key from the
     key it works out, never from these reports.
   - A report is the account's own word. It is shown as such, and other accounts never see it. When
     a node has several owner accounts, each sees the others' keys as unknown admin entries, and the
     UI says that a co-owner may explain them.
   - Phase 1 page keys are not listed. They never become admin, except on a node with a blank admin
     password, where phase 1 stops and shows `setperm <key> 0` (§10). On such a node any key can make
     itself admin with a blank login, and phase 2 adds nothing to that.

**Moving to another admin passkey.** For a key enrolled on the node, "Move to another
admin passkey…" moves the node's admin to a new passkey (after a device was lost or shared) or to
another one, with both unlocked:
- **Choosing.** "Make a new admin passkey" makes one and asks for it again with that passkey alone:
  it must give the same PRF bytes, or it is forgotten (the Signal API) and refused (`prf_mismatch`),
  so a passkey that cannot be used again is never relied on. When that second prompt is cancelled,
  the console says the passkey is made and to tap "Use another admin passkey". That button unlocks
  any admin passkey; the one being moved from gets "That is the admin passkey you are moving from.
  Choose another one."
- **Three steps, up to 11 packets** (the account limits below), through the check's observer:
  1. the old key sends `setperm <new key> 3`, with a `PATH` first. A reply other than OK stops the
     move; no reply is decided by step 2;
  2. the new key runs a check, a full one (its own `PATH` and a login, also when this device has the
     new key as enrolled from before), which must find it `enrolled` and nothing blocking;
  3. the new key removes the old one (by its full key when CoreScope knows it), waits
     `removeWaitSeconds` and reads the list again. When the old key is already gone from the list,
     this step is skipped and its removal reported.

  The old key is removed only once the node's own list shows the new key as admin, so the node never
  ends without a key the owner can use. Between steps 1 and 3 the node holds both keys, so a move on
  a full list evicts as above. Each step counts as a command for both passkeys, so neither locks
  from idle time meanwhile. A step that stops says where and what may have changed; the old key
  stays unless step 3 confirmed it gone. The confirmation names the observer; pressing Move after
  it changed sends nothing, and the confirmation comes again, naming the new one.
- **After a move** the old key's record goes back to `pending`, and the new passkey is the one in
  use. The old one stays unlocked beside it until the keys lock, so the next node with the old key
  enrolled offers "Move from your previous admin passkey…". A further move locks any earlier one.
- **Known limit.** Step 2 counts the old key as a new admin entry when the account's stored list
  does not have it yet (its reports not stored, or failed). The move then stops at step 2 with both
  keys admin, and "Try again" works once the list is stored.

**A lost admin passkey.** Its keys are gone with it, but the node's password still works. The fold
"Lost your admin passkey?" gives four steps per node: make a new admin passkey; run the `setperm`
command the console shows from the MeshCore app, logged in to the node with its password; check
access with the new key; and "Remove…" the old key, which shows as reported by another admin passkey
of this account. With the old passkey still at hand, a move needs no password.

The UI says "removed (seen in the node's memory)" and never claims the flash is clean.

**Limits and settings:**
- `gateway.cliPerHour`: 30 CLI packets an hour per account, on top of the account limit;
- `gateway.removeWaitSeconds`: 6, from 5 to 60;
- `gateway.adminIdleMinutes`: 10, from 1 to 60;
- `gateway.adminKeysMax`: 20, at most 100.

`adminIdleMinutes` and `removeWaitSeconds` are read with the rest of the gateway block. A
value outside its bounds is the default, and `removeWaitSeconds` never goes below 5, the firmware's
`LAZY_CONTACTS_WRITE_DELAY`. The sign-in and `GET /api/console/me` give both, within their bounds,
with `accountPerHour`; without them (an older server, a value out of bounds, not signed in) the
console keeps its own 10 minutes and 6 s. Both binaries read the config at start, and a console page
reads the values when it opens. They are the operator's, not in the customizer: the customizer holds
each viewer's display, and the console loads none of the main app's files (§10).

**The account limits, as the console meets them:**
- Every packet a check, command, removal or move sends counts on its own (§7): a full check 3, up to
  5; a check with an enrolled key 2, up to 4; a command 1, or 2 with a `PATH` first; a removal 2, up
  to 4, or 3, up to 5, with a `PATH` first; a move up to 11.
- With the defaults the server lets an account send 10 packets at once (`accountBurst`), then one a
  minute (`accountPerHour` 60). The ingestor holds the account to 60 sent in any sliding hour, and
  refuses the rest with `account_limit`; CLI also counts against `cliPerHour` (§9). Two full checks
  in a row take 6 to 10 of the burst.
- The server refuses over its limit with 429 before anything is queued, so that refusal leaves no row
  in the audit log. The ingestor's refusals (`account_limit`, `cli_limit` and the others, §9) come
  back as results and are logged. A packet refused there gets no 429, so the console's 429 wait
  does not apply to it.
- What the console says and waits after a 429: step 2 above.

- **What it takes to make admin truly temporary**, outside this project: ACL entries that expire or
  are session-only, `last_timestamp` saved across reboots, and a replay check on PATH. These are
  upstream requests to MeshCore.

## 12. Replay: what is and is not protected

- **The gateway gives no new replay power to someone with a radio.** Any MeshCore packet can be
  recorded and sent again from any radio. CoreScope's packet pages already show raw packets.
- **The repeater's own protection** is a per-client timestamp kept in RAM. A reboot loses it, and so
  does a removed or evicted client. After that, an old login is accepted again, and so are the `REQ`
  and CLI packets that followed it. PATH has no replay check at all (`TODO` in `onPeerPathRecv`).
  - A replayed guest session repeats harmless reads.
  - A replayed PATH can point a client's answers the wrong way until its next PATH.
  - A replayed admin session repeats its commands (§11). With a stable key (phase 2) that is every
    command the key ever sent while it stays admin, so after a reboot an old `password` or `setperm`
    can be replayed to undo a later change. The key is worked out from the admin passkey, so it is
    the same on every device the passkey syncs to, and this covers what every one of those devices
    sent to the node.
- **What the gateway adds, as supplements:**
  1. CoreScope refuses a packet it has seen on air or sent before, also with another payload type in
     its header (§9). The repeater's own seen-table keys on the packet hash, which includes the
     type, so it would not catch that change.
  2. The observer refuses a duplicate `id` or `tx` that is pending or was seen in the last 60 s.
  3. `exp` limits delivery only: an old command cannot sit in a queue and go out late.

  None of these stops a replay from a separate radio, and none fixes the protocol's replay limit.
- **An update message is no packet** (Scout, §5; built in its firmware) and goes on no radio. Sent
  again, it gets `duplicate` while its id is among the last four update ids, each kept 60 s.
  Otherwise any answer of §5 can come back: `expired` once `exp` has passed, `busy`, `up_to_date`,
  `check_failed` or `disabled`. While `exp` holds (at most 120 s ahead, §5), it can even get
  `started` again and start another update, once its id has left that memory: 60 s after it was
  taken, after four newer update ids, or after a restart. An id resent after an update that failed
  can be such an id.

## 13. Threats and answers

T17 to T21 are the threats of Scout's default and its update message (§3, §5, §8). Their answers
rest on the Scout firmware as built, host-tested and not yet tried on a device, and on CoreScope
rules that are decided or proposed and not built (§9). Each row says which of its answers are not
built. T22 to T24 are background telemetry's, as built, and T25 and T26 its use of another
owner's Scout (§16).

| # | Threat | Answer |
|---|---|---|
| T1 | Someone other than MeshView sends commands to an observer | Broker publish rule (§9); device auth over TLS on the slot (§8). The update message is covered the same way (§9). |
| T2 | Someone reads commands from the broker | No subscriber user receives `meshcore/downlink/…` (§9). The contents go on air anyway. |
| T3 | Replay | §12. The gateway refuses known packets and duplicates. Replay from a separate radio is a firmware limitation that the gateway does not fix. |
| T4 | Airtime abuse: spam, floods, chat messages through someone else's observer | Allowed types and routes (§4), verified-owner targets only (§9), the budget on the device (§7), account and instance limits, the audit log, the owner's switch for downlink, and `gateway.enabled` as a kill switch. An instance can keep the gateway to some accounts with `gateway.allowCompanions` (§9) |
| T5 | CoreScope is compromised | It can send allowed packets within the devices' budgets, toward any target. It can also start updates on every Scout that takes them, within T17. It never has a node password or an admin key, and its one client key is MeshView's telemetry key (T24). It serves the pages that work with passwords and admin keys, though, the admin console's included, so those pages must be trusted, as for sign-in today. In phase 2 it can serve the console a script that takes the admin passkey's PRF result when the user unlocks, and with it every node key of that passkey (T14). |
| T6 | A malicious observer | It sees only what it would hear on air. The browser trusts checked answers (§10), not results. |
| T7 | A password leaks | A login carrying a password goes on air and becomes public: other observers upload it, the sending one does too with `mqtt.tx on`, and CoreScope stores and shows raw packets within retention. Its secrecy rests on static ECDH between the client key and the repeater's long-term key, so **either** private key plus a recorded packet reveals the password. Throwing the client key away gives no forward secrecy if the repeater's key leaks later. Answers: phase 1 sends no passwords; phase 2 sends none: the owner enrolls the browser's key with `setperm` from their own client, and the console refuses commands that set or show a password (§11); change the admin password if the repeater's private key is ever exposed. Firmware backups contain it. |
| T8 | Privacy: who administers what | The audit log (§9) is rows in the database. Its only route is the operator's list of update rows (§9); the rest the operator reads from the database. It is kept for `logDays` (default 30, 1 to 3650). Commands carry no identity. Whether an account is shown its own entries is open (§16). Updates asked of a Scout (§9): only the operator sees who asked; a site admin sees only its own requests; a Scout's owner is to see only the result of an update they asked for (not built). |
| T9 | Admin entries pile up on a repeater | §11: one key per admin passkey and node, reused, so a replay can bring back only that key; the access list read when the owner checks and after each removal (since 2026-12-10 no longer before every session's commands, §0 Q5), with unknown entries flagged; removal confirmed only by that list; a move removes the old passkey's key only once the new one shows as admin |
| T10 | Flood amplification | Floods only for `ANON_REQ`, at 4× budget cost, and once per 10 minutes per account and target |
| T11 | An observer with downlink on loses its uploads on an older broker | Refusal detection (§8). Proposed: a Scout has downlink on by default, so the broker MeshView's slot points at has the rules first (§9). |
| T12 | A verified owner reaches other nodes that share its node's first key byte | Not prevented (§9): the destination hash is one byte, and the prefix can be chosen. But the account's commands go only through an observer it owns (CLI since v4, the rest since v5, Q10), so it needs the sender's own radio in range: such a node gets only what that radio could send it anyway, within the account, flood and budget limits. Accepted with that rule (§16). `gateway.allowCompanions` keeps the whole gateway to some accounts (§9). |
| T13 | A radio sends the browser's own packet back with its hashes or type changed, to pass as an answer | The MAC does not cover the header, so the browser skips any packet that carries a cipher block it sealed itself (§10). A login answer must also carry a newer repeater clock than the last one, in the login layout, and not one of the browser's own tags. |
| T14 | An admin key is used without its owner | Nothing secret is stored: each node key is worked out from the admin passkey's PRF result when the console is unlocked (D2b, §10), so a copy of the browser profile gives nothing without the passkey and its user verification. The keys are usable only while unlocked in the admin console (§10), and during that time by any script in the console: an XSS hole, a compromised server (T5), or someone at the unlocked browser. Such a script can run CLI as admin, and can decrypt any archived packet of an unlocked key. It can also seal CLI packets with future timestamps and carry them off; sent later from any radio, they still work while the key stays admin (§12). It never sees a raw shared secret (§10). A script that runs while the user unlocks can do more: take the PRF result itself, by wrapping the console's own WebAuthn or WebCrypto calls or by asking the passkey (the user sees the usual passkey prompt). With those 32 bytes it can work out the key of every node for that passkey, anywhere and past any lock, for as long as the passkey is in use; each key works until it is removed from its node, and all of them go only by moving every node to a new admin passkey (§11). The main app cannot ask for the admin passkey: its RP ID is the console's host name, which is neither the main app's host nor a parent of it. Any script on the console's origin can also rewrite the console's records, which are kept in the clear (§10), and could show another key in the enrolment box (§11, step 1). No node password is sealed under a key: enrolment uses `setperm` from the owner's client, and the console refuses commands that set or show a password (§11). Answers: the passkey's user verification and the short unlock window; the console on its own host name with a strict CSP and Trusted Types, apart from pages that render node-controlled text, with its own sign-in and a mark only the console knows (D2c, §10); CLI accepted only through the console's listener; `allowCli`; CLI only through observers the account owns; `cliPerHour`; the audit log; the access-list check when the owner checks (in every session before 2026-12-10), which flags unknown admin entries; removal from the console or from the owner's own client; a move to a new admin passkey. |
| T15 | MeshView's data, read on the console's origin, brings a script or a credential there | The data door (§10): only with the console's session; never the account, console, operator, debug or backup routes, nor the gateway's send route; `GET` only; no cookie, `Authorization` or `X-API-Key` passed on; only JSON and raster images out, under the console's own headers (CSP, `nosniff`, no CORS, cookies or redirects from MeshView). The answers hold node-controlled text, so the console shows them as text only, and Trusted Types makes any HTML sink throw. What is left is a flaw in how the console draws that text, on the origin where the keys are unlocked (T14). |
| T16 | A planted hand-over token signs the console in to another account | A link with another account's token, opened within its 60 s, does that (§10). The cost is accepted (§16). The console shows the signed-in account's companion fingerprint, and lists only that account's repeaters. The admin keys never leave the console and do not depend on the account: the same passkey gives the same keys whatever account the console is signed in to. What the console does meanwhile is that account's: its reports go there, and its commands are charged and logged to it. A token works once. |
| T17 | Someone starts updates who should not: with a publisher's broker login, with CoreScope's operator key, or as CoreScope itself | **They can** start an update on every Scout that says `update: true`, to the build named by the release file meshview.dk serves for that Scout's board and channel, when that is a build the Scout does not count as up to date (§5, check 7). Each such Scout is off the air for about 30 s. With a broker login that can be all of them in the same minute, since CoreScope's spreading (§9) does not bind it. They can also hold a Scout's mesh loop for as long as each look takes (each network step can wait up to 20 s), and with a broker login as often as they send the message: as decided, the Scout has no limit of its own (§5), so its radio can be kept from relaying for as long as the login works, and packet commands that arrive beyond the inbox's four places are lost. **They cannot** name an address, a file, a version or a channel; make a Scout install anything but the build its release file on meshview.dk names, which is what its owner's own `ota update` would install; reach a Scout whose owner switched updates off, a Scout through any connection but MeshView's, or any other observer build; send a packet or read anything with it. Answers: the message has nothing to choose (§3); the Scout's own checks (§5); the owner's switch (§8); the publish rule (§9); on the honest path, CoreScope's limit of one update per Scout every `updates.perScoutHours` and its audit log, which also logs an update nobody asked for (§9); its spreading is not built. |
| T18 | A Scout is given a build that does not come from MeshView | A Scout reads its release file only from meshview.dk, and downloads the build from the HTTPS address that file names, both over TLS checked against the root certificates in its firmware. Among its checks, it installs only a build it does not count as up to date and that fits its partition layout (§5). The update message names no address (§3), so it cannot point a Scout anywhere else. On the honest path MeshView asks one Scout at a time, and each at most once in `updates.perScoutHours` hours (default 6) (§9). Asking all at once, spread out and with a stop, is not built. The owner's switch turns updates through MeshView off. |
| T19 | Someone on a Scout's network path answers its first look for a build | That look (§5, check 7) reads the release file over plain HTTP. A forged answer can make the Scout say `up_to_date` or `needs_cable`, and so hold an update back. It cannot make the Scout install anything: before the download the Scout reads its release file again, only from meshview.dk, and downloads the build from the HTTPS address that file names, both over TLS. A forged answer that says a build is there makes the Scout answer `started` and go offline for about 30 s, each time MeshView asks. A second result may follow once it is back: usually `failed`, or `dropped` if updates were switched off in between (§6). Read in the Scout firmware's code, not tried. |
| T20 | A new build starts but cannot reach MeshView, on many Scouts at once | Not solved in what is built. A build that dies at its start goes back by itself. One that starts and cannot connect stays. Proposed, not built: a new build proves itself within 10 minutes or the Scout goes back (§16). Until then: beta first, spreading, and the stop (§9, not built). |
| T21 | A Scout sends for others, or is updated, without its owner having chosen it | The terms on the flash page, read before installing (§8; the page is not built). The device's own page shows what is in force and says when it is the default (built in the Scout firmware). The default holds for MeshView's slot only, within the checks and the budget of a hand-made `on`. No Scout build undoes an owner's off that its saved settings still hold; §8 says the cases that lose it. |
| T22 | A repeater's Scout is named in public | The node page names the observer a repeater is asked through, by id, key and name, and that observer's list names the repeaters it asks, also when `observerBlacklist` or a hidden-name prefix would hide the observer elsewhere (§16). So an observer its owner hid by name, or the operator blacklisted, can be named in public. Its list shows each repeater whose owner chose to have it asked through that observer, also before the first reading through it (`lastOkAt` null). `lastOkAt` is the time of the last answer to a request sent through this observer, with no hops, so a repeater with a time on the list is in that observer's direct radio range. After the owner moves a repeater to another observer, or turns telemetry off and on again, the new observer's list shows no time until the first answer through it; an answer to a request sent through the observer before, even one that comes after the move, does not count for the new one. The node page still shows the repeater's last reading, whichever observer it came through. Accepted, in place of a branch for hidden observers whose timing could tell a hidden observer from an unknown one. Open: an instance that hides observers reads what this does there before it turns telemetry on (§16). |
| T23 | Someone asks the period GET again and again, to load the server | It has no rate limit (§16). The ranges are fixed and caps bound each answer: at most 64 series; for `24h` and `7d` at most 20000 readings; 6-hour or daily buckets beyond. What is left: anyone may ask as often as they like, so many requests for long ranges cost the server reads and bandwidth. One `all` answer over ten years of 17 series was estimated, before it was built, at about 2 MB of JSON and 53 ms of reads; not measured. |
| T24 | MeshView's telemetry key leaks | The ingestor keeps the key in `gateway-telemetry.key` next to the database, with mode 0600, and refuses a key file its group or others have any access to (§16). A copy of the file, or a compromised CoreScope (T5), gets the key's read-only reach on every repeater whose owner granted it with `setperm <key> 1`. That reach works from any radio in range, not only through the gateway, so outside the budgets and the audit log. The key also opens the recorded answers sent to it, in CoreScope's packet store or anywhere else, among them GET_OWNER_INFO's node name and owner text, of which MeshView itself keeps only the firmware version. Answers: each owner's `setperm <key> 0`. A new key means that every owner grants it again. |
| T25 | A repeater's owner learns whether a Scout has an owner | Who owns a node is public only where an owner chose it (the owners list and its count). A signed-in account that owns a repeater can pick any Scout the public pages show, and the answer tells a Scout with a verified owner (`awaiting_approval`, the request stored) from one without (`observer_not_owned`), whether or not its owners chose to show it. What is learned is only that some account has a verified link to that Scout, never which. The pages offer to ask every Scout they show, with an owner or without, so the list alone tells nothing, and a Scout the public pages hide answers the same whether it has an owner or not. A repeater can be moved from Scout to Scout, each pick dropping the request before, so the account's 20 waiting requests do not bound this: the opt-in's 30 an hour, bursts of 5, does, and a request the Scout's owners saw is gone from their list once the repeater moves on. Accepted, as the price of a request the Scout's owners can see and answer (Q11, §16). |
| T26 | Others' repeaters use a Scout's airtime | An approved repeater is asked through the Scout within its share for others: by default 10 of its 20 requests an hour, the Scout owners' own repeaters first. The Scout's owners see each repeater's use over the last 24 hours, can set the share from 0 up to the whole budget, and can stop each repeater; anyone sees MeshView's airtime through the Scout on its page. An approval a new owner inherits with the Scout runs from the first round after the link; the link answer says how many there are (Q11, §16). |

## 14. Examples

These are built with the firmware's `lib/ed25519` test keys and checked by the prototype
(`tools/gateway-proto`):

- seed A `0102…1f20` is the browser's key, public key `79b5562e…`;
- seed B `a0a1…bebf` is the repeater, public key `4fd099cc…`;
- the timestamp is 1796385600 (2026-12-04 12:00 UTC) and the random bytes `a1b2c3d4`.

**What CoreScope sends.** Every packet the console and the node page build, and the ingestor's
background telemetry, carries path length `0x40`: no hops, hash-size code 1, so 2-byte hashes
(the note below). With no hops the code adds no bytes. `test-mesh-remote.js` checks these.
The FLOOD login is the bench tools' only; no page sends one:

| Packet | Bytes | Airtime | `tx` |
|---|---|---|---|
| guest login, `ANON_REQ`, DIRECT, no hops | 53 | 574 ms | `1e404f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966474d8cacbf67aed91c35f851aab0c39e510f6` |
| first login, `ANON_REQ`, FLOOD (costs 4×) | 53 | 574 ms | `1d404f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966474d8cacbf67aed91c35f851aab0c39e510f6` |
| `PATH`, DIRECT, no hops | 22 | 312 ms | `22404f797883d4560811c3bb852bcf2365853d346dc7` |
| CLI `01\|ver`, `TXT_MSG`, DIRECT, no hops | 22 | 312 ms | `0a404f793c663d9b48f8e5034f79e8ec34b4019fa22e` |

The logins and the CLI command have the same bytes after the path length as their 1-byte forms
below. The `PATH` differs: its inner path byte, inside the encryption, is `0x40` too.

**Allowed by rule 4, with 1-byte hashes.** A route keeps the width it is given, so the 1-byte forms
are still allowed. The shared vector file `internal/gateway/testdata/downlink-vectors.json` holds
these and the refused ones. The Go tests read it (`internal/gateway/rules_test.go`), the firmware's
tests read a copy whose `packets` are identical (Scout's copy adds the update cases, below), and
`test-mesh-remote.js` checks the `PATH` and the CLI command:

| Packet | Bytes | Airtime | `tx` |
|---|---|---|---|
| guest login, `ANON_REQ`, DIRECT, no hops | 53 | 574 ms | `1e004f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966474d8cacbf67aed91c35f851aab0c39e510f6` |
| first login, `ANON_REQ`, FLOOD (costs 4×) | 53 | 574 ms | `1d004f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966474d8cacbf67aed91c35f851aab0c39e510f6` |
| `PATH`, DIRECT, no hops | 22 | 312 ms | `22004f797fe9b912b15e3027a8e46b4b2a1095ba1299` |
| status `REQ`, DIRECT via hop `d4` | 23 | 345 ms | `0201d44f792eaef9afa7d7005c99cd690a35792ce0619b` |
| CLI `01\|ver`, `TXT_MSG`, DIRECT, no hops | 22 | 312 ms | `0a004f793c663d9b48f8e5034f79e8ec34b4019fa22e` |

Refused (one change to an allowed packet):

| Packet | Reason | `tx` |
|---|---|---|
| `REQ` as FLOOD | `route` | `01004f792eaef9afa7d7005c99cd690a35792ce0619b` |
| header says `ADVERT` | `type` | `12004f792eaef9afa7d7005c99cd690a35792ce0619b` |
| header version 1 | `bad_packet` | `42004f792eaef9afa7d7005c99cd690a35792ce0619b` |
| path hash-size code 3 | `bad_packet` | `02c04f792eaef9afa7d7005c99cd690a35792ce0619b` |
| FLOOD login with a hop already in its path | `bad_packet` | `1d01d44f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966474d8cacbf67aed91c35f851aab0c39e510f6` |
| `REQ` with 15 cipher bytes | `bad_packet` | `02004f792eaef9afa7d7005c99cd690a35792ce061` |

**Why 2-byte hashes (decided on 2026-12-11).**
- **What it covers.** The logins (the bench tools' flood login too), the `PATH` (also the way back
  inside it), the requests, the clock request (also its reply path) and the CLI commands.
- **Why.** A repeater that floods its answer gives it the request's width
  (`simple_repeater/MyMesh.cpp`, `sendFloodReply(…, packet->getPathHashSize())`), so 1-byte hashes
  made every flooded answer, and the path learned from it, ambiguous where two repeaters share a
  first key byte. A DIRECT packet with no hops is taken by whoever hears it, whatever the code
  (`Mesh.cpp` `onRecvPacket` forwards a DIRECT packet only while `getPathHashCount() > 0`).
- **What is given up.** Repeaters before firmware 1.14.0 do not answer. Path modes came in 1.14.0
  (MeshCore commit `3e76161e`, 2026-02-19; 1.13.0 has no `path_mode`). Older firmware reads `0x40`
  as 64 path bytes, so it drops a packet shorter than 66 bytes as partial or corrupt, and reads a
  longer one wrongly. The owner chose this over a width per repeater.

**The update message (Scout).** *Status:* the messages, each answer's JSON and the status objects
are in the Scout firmware's own copy of the shared vector file, which its host tests read, and the
checks behind the answers are in its driver tests. They are not yet in CoreScope's copy of the file,
and no CoreScope test reads them. The message form is proposed (§3).

| Message | A Scout with updates on | A Scout with updates off | An observer build before the update message |
|---|---|---|---|
| `{"v":1,"id":"7a3e…4d6e","do":"update","exp":1796385630}` | `started`, or `dropped` with a reason of §5 | `dropped`, `disabled` | `dropped`, `bad_json` |
| the same with `"v":2` | `dropped`, `version` | `dropped`, `version` | `dropped`, `version` |
| the same with `"do":"reboot"` | `dropped`, `bad_json` | `dropped`, `bad_json` | `dropped`, `bad_json` |
| the same with `"tx":null` added | `dropped`, `bad_json` | `dropped`, `bad_json` | `dropped`, `bad_json` |
| the same with the `PATH` of the 1-byte table above as `tx` | a packet command; `do` is ignored | the same | the same |

The answer has the shape of §6, with `airtime_ms` 0. This is the vector's `started` row, with the
observer's key left out:

```json
{"v":1,"origin_id":"<observer KEY>","id":"7a3e9c1d5b2f4086a1c3e5f7092b4d6e","status":"started","airtime_ms":0,"left_ms":36000,"at":1796385600}
```

A Scout's status on MeshView's connection with downlink off and updates on carries `"role":""` and
`"downlink":{"v":1,"state":"off","budget_ms":36000,"left_ms":36000,"cli":true,"update":true}`.

## 15. Compatibility and versions

| Who | What happens |
|---|---|
| Older observers | They never subscribe and have no `downlink` in their status, so they are never offered. |
| Newer observers on an older broker | They detect the refusal and keep uploading (§8). |
| Other CoreScope instances on the same broker | They never receive commands (§9), update messages included. They ignore `txresult`, which has no `raw` field and an unknown suffix, and they ignore the unknown `downlink` key in status. A Scout's `role` shows on an instance that reads the observer role, as any device's, and is ignored by one that does not. |
| Repeaters before firmware 1.14.0 | They cannot answer anything the gateway sends: the admin console, Remote access on the node page and the server's telemetry. Every packet carries path length `0x40`, which they read as 64 path bytes, so they drop it (§14). The pages warn where the repeater's firmware version is known and older. Where no answer came they do not name the firmware: there it read as a guess, also for a repeater that had answered before (decided on 2026-12-18). |
| A CoreScope image from before the telemetry storage | Its first start after the upgrade drops the old readings table with everything in it, without a copy. An image from before that, run as a rollback, shows only what it collects itself on a new empty table, and the next upgrade drops that table again. So a rollback past the telemetry storage loses the readings taken while it ran. |
| An observer build from before the update message | Its status has no `update`, so it is never to be sent one. If one arrives anyway it has no `tx`, and is dropped with `bad_json`. Nothing is sent or flashed. *Built: this is how the older builds read a message (§14).* |
| This CoreScope, as built, with a Scout | It sends the update message only while `updates.enabled` is on and the operator or a site admin asks (§9). It reads `update` in the `downlink` object and `role` (§6). From a Scout whose owner switched downlink off and left updates on, it gets `state: "off"` where it got no object before: it stores that state, lists the observer as not usable, and sends it nothing. *Read in this code.* |
| A Scout on a broker without the rules of §9 | As "Newer observers on an older broker", but by default and without its owner's doing (§8). Its updates through MeshView are refused with it, and `update` reads `false`. *Built in the Scout firmware.* |

A breaking change raises `v`. The observer reports the version it speaks in `downlink.v`, and
CoreScope sends only versions the observer reports. A new kind of message stays inside a version
when two things hold: an observer that does not know it drops it and does nothing, and CoreScope
sends it only to an observer whose status names the ability. The update message is such a kind: `do`
inside v1, reported as `update` (built so in the Scout firmware and in CoreScope). `v: 2` would not
do: `downlink.v` is one number, so a Scout that reported 2 would get no packets from a CoreScope
that knows only v1. And the ability needs a flag of its own anyway, since the owner's switch turns
it off while the build still knows the message.

## 16. Open items

### Decided

- **D1, where the observer firmware change lives.** Open in v4: a PR to the observer fork, or a
  MeshView build. **Decided 2026-12-09:** MeshView's own build. It is Scout (§8), with its
  default, its role and the update message (§0, U1 to U5).
- **The hand-over without a shared cookie (found 2026-12-09).** **Decided 2026-12-09:** the
  redirect hand-over (§10), whose cookies are all host-only. Its cost, a planted token of another
  account, is accepted.
- **D2, the admin key model** (§11). **Decided 2026-12-07:** one stable key per browser,
  account and node, enrolled by the owner with `setperm <key> 3` from their own admin client.
  **Closed 2026-12-09:** the enrolment stays, and the key is one per admin passkey and node (§0 Q1,
  §11).
- **D2b, how the key is kept.** **Decided 2026-12-07:** a mandatory passphrase lock, since an
  unlocked key, or one stored in the clear, gives any script on the page the per-node secret.
  **Extended 2026-12-09:** a passkey first, the passphrase as a reserve.
  **Closed 2026-12-09, superseded:** each key is worked out from an admin passkey when the
  console is unlocked, and nothing secret is stored, so no stored key needs a passphrase lock
  (§0 Q1, §10).
- **D2c, the admin console on its own origin.** **Decided 2026-12-07: yes, from the start** (§10).
  CoreScope's pages render node-controlled text from the mesh, and that is where an XSS hole would
  come from, on a test instance too, because it ingests real mesh traffic. The origin
  also decides where the keys live, so moving the console later would mean enrolling every key
  again.
  The design is in §10. It was checked the same day: the isolation holds, and the fixes found (the
  hand-over bound to the browser, separate cookies and token keys, the console's own mark) are in.
  *Note (2026-12-10):* the console also shows MeshView's public data, read through its own
  listener and shown as text only (§10). The origin and its isolation stay as decided.
- **The one-byte target binding** (§9, T12). **Decided 2026-12-05: accepted for phase 1.** Every
  account may use every observer that offers downlink, toward the nodes it owns; an operator can keep
  the gateway to some accounts with `gateway.allowCompanions` (§9). A
  radio in range has the same reach; the account and flood limits and the observer's budget apply,
  and the audit log names the account. The options that were turned down:
  - offer the gateway only for targets whose first byte no other node in the packets table shares
    (few qualify in a busy mesh);
  - allow only requests that need no password (ping, guest status) to targets that share their first
    byte with another node (CoreScope cannot see inside the packet, so only its size could hint).

  **Revisited 2026-12-07 for phase 2 (v4):** it stands for logins and `REQ`s. For CLI it
  does not. A chosen-prefix node and someone else's observer would give remote CLI on repeaters with
  known or guessable admin passwords. So CLI goes only through an observer the account owns (§9).

  **Revisited 2026-12-24 (Q10):** an account's commands go only through an observer it owns, and
  so does the telemetry it turns on. Another account's Scout is no longer a way to reach a
  chosen-prefix node. Telemetry through another owner's Scout (Q11) needs that Scout's owners'
  approval per repeater, reaches only the repeater approved, and sends only MeshView's read
  requests. The site admin's exception (`siteAdminAccounts`) reaches every repeater
  through every observer, within the account and instance limits and each observer's budget. An
  admin account that is taken over can send no CLI, so it cannot change a repeater's settings; it
  reads what the logins it can make read. The server cannot see whether a login carries a
  password, and a blank login to a repeater whose admin password is blank is an admin login that
  the repeater saves in its ACL; the node page stops after one, the API does not.

### Still open

- **Who may set an own route through someone else's observer.** Decided so far (2026-12-17): it
  waits for the access model; until then the rule for offered routes holds, any observer that
  offers downlink, for an account `allowCompanions` lets in.
- **Links that carry one way.** Evidence of a link has no direction, while the way back is always
  the way out reversed, so a chain whose link carries only one way gets no answer. Noted from
  others' use over several hops; no decision asked.
- **An owner-only mode, where an observer serves only its owner's account.** The observer's JWT can
  carry its owner's companion key (`mqtt.owner`). The broker would have to pass that key on to
  CoreScope, and today it does not.
- **The Scout named on other instances.** Decided so far: the public sees which observer a repeater
  is asked through, and no identity rule is applied to that observer (below; §13, T22).
  Open: before another instance turns telemetry on, its hiding settings (`observerBlacklist`,
  `nodeBlacklist`, `hiddenNamePrefixes`) are read, to see whether the rule holds there.
- **The clock warning's threshold.** Decided so far: a repeater's clock more than 10 minutes off is a
  warning, a constant in the page (below). Open: whether it moves to Customize.
- **An account's own audit entries.** Nothing serves the audit log to an account today; the
  operator reads it from the database (§13, T8). Open: whether an account is shown its own entries.
- **CoreScope's side of the update** (§9). Built in a small form: the operator's and site
  admins' doors, the checks, the limit, the log and the outcome. Not built: the owner's door,
  asking all at once with its spreading and stop, and how "behind" is judged.
- **A way back from a build that does not work** (§13, T20). Proposed, not built, not tried on a
  device: a new build proves itself within 10 minutes of its first start, by joining WiFi and
  bringing MeshView's connection up, or the Scout restarts and its boot loader starts the old build
  again. Proposed with it: while a new build waits for that proof, an update message is answered
  `busy`, so a second update cannot replace the build the Scout would go back to.
- **Updates on a topic of their own.** Every publisher of packet commands can also start updates,
  because the broker cannot tell the two apart (§9, T17). A second topic with its own publishers
  would split them, and needs a broker change. Proposed as an open item only.
- **Upstream requests to MeshCore** (§11): ACL expiry or session-only admin, saving `last_timestamp`,
  and a replay check on PATH. Also (found 2026-12-07): the CLI reply to a `setperm <key> 0` that
  shifts the sender's entry is addressed to the next entry (§11). It is harmless, because the reply
  is sealed with the sender's secret, but the sender loses the reply.

### Background telemetry

MeshView's own key asks a repeater for its readings, through an observer that the repeater's
verified owner picked: its Scout.

**The key and the grant.**
- The ingestor makes the key once and keeps it in `gateway-telemetry.key` next to the database,
  written whole with mode 0600. It refuses a key file that its group or others have any access to.
  What a copy of it gives is in §13, T24.
- The owner grants the key read-only access with `setperm <key> 1`. That is one saved ACL entry
  with its shared secret, so requests need no login, and replay only brings back the same entry.
  Read in the firmware: GET_TELEMETRY_DATA with sensor mask 0 returns every sensor the key's
  permission allows, while a guest gets only the base voltage and MCU temperature.
- **It never logs in.** The round builds only `REQ`s, `PATH`s and the clock's `ANON_REQ`; its code
  has no login packet.
- **No guest fallback.** If an owner withdraws the grant, the requests get no answer and the
  back-off asks less often. MeshView never falls back to a blank guest login; collecting from public
  guest access would need its own decision.

**Opting in** (`POST /api/gateway/telemetry` with `{target, observer, on, hop, own, autoSwitch}`,
or `{target, autoSwitch}` alone, §9). `hop`, `own` and `autoSwitch` are below, under routes through
repeaters in between, the owner's own route and the automatic switch.
- Only a verified owner of a repeater may turn its telemetry on or off, 30 times an hour per
  account with bursts of 5. `on` needs an observer that offers downlink now. `off` needs only a
  verified owner: the repeater role, the observer and `same_hash` are checked only for `on`, so an
  owner can turn off a node that stopped being a repeater, or whose observer went away or is no
  longer theirs. `on` goes through an observer whose node the account owns, as every command (§9, Q10), or
  through another owner's Scout by the rule below (Q11). The server refuses with
  `not_verified_owner`, `target_not_repeater`, `observer_not_owned`, `observer_unavailable`,
  `hop_invalid` or 429 as for `POST /api/gateway/tx`, and through another owner's Scout also with
  `sharing_off`, `not_approved`, `scout_closed` or `request_limit`; or it answers
  `202 {id, entry, reason}`: `entry` is `runs` or `request`, and `reason` is `shared_limit` for an
  approved pick that stands still because the Scout's share for others is 0. The owner's page
  polls `GET /api/gateway/telemetry/{pubkey}?request=<id>` for the outcome: `applied`, with
  `reason` `awaiting_approval` for a request or `shared_limit` for one that stands still, or
  refused with a reason. As for commands (§9), a
  repeater the site hides (the node and observer blacklists, `hiddenNamePrefixes`) is refused with
  `target_not_repeater`, the same way as one that is not a repeater.
- The ingestor checks again and refuses with `expired` (more than a minute away from its clock),
  `gateway_closed` (only to turn it on; §9), `not_verified_owner`, `not_enabled` (an opt-out with nothing to turn off), `target_not_repeater`,
  `observer_not_owned` (only to turn it on or switch it), `sharing_off`, `not_approved`,
  `scout_closed` or `request_limit` (through another owner's Scout, below), `same_hash` (the repeater's key starts
  with the same byte as MeshView's, so its answers could not be told from packets to MeshView),
  `observer_unavailable` or `hop_invalid`.
- An opt-in clears the back-off but asks no sooner: the next request is due an interval after the
  last one MeshView sent that repeater, through any observer, for any owner.
- A repeater the site hides after its opt-in is not asked: the ingestor skips it while it is
  hidden, sends it nothing and notes nothing, keeps its row and readings, and asks it again once
  it is shown.
- **Paused without its Scout.** A repeater whose account no longer owns the node of the observer it
  is asked through (that link ended, or was only ever self-reported) is not asked either: the
  ingestor leaves its row out of the round, sends nothing and notes nothing, and asks it again
  once the account links that node again. The owner's state says `paused: "observer_not_owned"`
  and the page offers Turn off; nobody's answer gives it a next time (`nextAt` null). Every command
  is checked again before it goes out, so one built just before the link ended is refused too.
- **Paused by the Scout's owners.** A repeater asked through another owner's Scout stands still
  while the rule below does not let it run: the request waits, the Scout's owners declined or
  stopped it, sharing is off, the Scout has no verified owner, or the Scout's share for others is
  0. The ingestor leaves it out of the round, sends nothing and notes nothing, and every request
  is checked again before it goes out, so a stop between the round's load and the send is refused
  with the rule's reason and counts as no try. The owner's state says `paused` with that reason
  (`awaiting_approval`, `not_approved`, `scout_closed`, `sharing_off`, `observer_not_owned`,
  `shared_limit`), the page has one line for each, and `nextAt` is null.
- **Opting out takes effect at once:** an answer that arrives after the opt-out, or after the
  owner's link ended, is not stored. The readings already stored stay public for the retention. A
  repeater whose owner's link ended is dropped at its next due request, and the hourly prune drops
  the rest.

**The round.** The ingestor reads opt-ins every second and runs the round every 30 s, oldest
attempt first.
- Every packet goes DIRECT along the row's route: with no hops, so only a repeater that hears its
  observer directly takes it, or through one to `gateway.maxHops` repeaters in between at 2-byte
  path hashes, each sending it on to the next (routes through repeaters in between, below).
- Each turn, every `intervalMinutes`, is GET_STATUS with `status` on, else GET_TELEMETRY_DATA. The
  turn's request is the one the back-off counts.
- **PATH.** A key with no saved path is answered by flood. On a direct route a PATH is sent when the
  last answer came by flood after the last PATH, when the route comes back to direct from one with
  hops, and when the repeater's DIRECT answer to a request sent after the last PATH carries any
  path, since the repeater then keeps another way back (the rules below); at no other time. It names
  no hops, so later answers come DIRECT with no hops, and the repeater keeps that path with the ACL
  entry across a reboot. Because it names no hops, it holds for any observer that hears the repeater
  directly: moving the opt-in to another observer sends no PATH. A route through repeaters in
  between has its own PATH rules (below).
- **Follow-ups**, one a tick after an answered turn, in this order: the sensors (with `status` on,
  every `sensorsHours`), then every `dailyHours` GET_OWNER_INFO, GET_NEIGHBOURS and the clock. Each
  falls due half an interval early, for the ticks' drift. A refused one waits for its next time. A
  daily one that got no answer is asked once more at the next answered turn, and only once. A
  repeater that never answers its turn gets no follow-up, the clock included, though the clock needs
  no ACL entry.
- A due request whose observer sent something less than `observerSpacingSeconds` ago, or whose
  source has no open broker connection, waits for the next round: no audit row, and no try.
  One the ingestor refuses as `expired` (it reached the gateway's checks past their time limit)
  waits for the next round too and is no try, but it has its audit row.

**Routes through repeaters in between.** A repeater that no observer hears directly can be asked
through a repeater in between, M, that an observer hears directly and that is thought to hear the
repeater. The routes call offers such routes, through one
repeater at most. The owner may also set a route of their own through a chain of them (the owner's
own route, below).
- **The routes.** `GET /api/gateway/routes/{pubkey}` (§9) answers a verified owner of the node
  `{target, routes: [{observer, observerName, iata, leftMs, cli, snr, hops}]}`, at most 40, never
  null. A route is an observer on a node the account owns (Q10), or any observer for a site admin
  on the main listener (who may ask for any repeater; a route through an observer not on a node it
  owns is marked `siteAdmin: true`), that offers downlink now (the rules
  of `POST /api/gateway/tx`) and either heard the node's own transmissions (`hops` empty: direct)
  or heard M's. Routes through other observers are left out before the 40 are counted. With
  `?for=telemetry`, for the repeater's own verified owner and never with the site admin's list, it
  also offers other owners' Scouts that hear the node, each with `access` `granted` or `ask`; the
  account's own routes carry `access` `own`, count first toward the cap and are never pushed out by
  others'. Other owners' Scouts carry no `leftMs` and no `cli` (Q11). `hops` is the
  repeaters in between in order from the observer, a list for any number of them and never null;
  the routes call puts one in it at most, and none at `gateway.maxHops` 0. Each is
  `{prefix, pubkey, name, evidence, snr, evidenceAt}`: `prefix` the first 2 bytes of M's key as the
  packets carry them (4 lower-case hex); `evidence` why M is thought to hear the node,
  `neighbour_list` (a telemetry neighbour list, the node's naming M or M's naming the node) or
  `neighbour_graph` (an edge of the neighbour graph that is not ambiguous). Direct routes come first,
  strongest first; then routes through a hop, a neighbour list before the graph, then by SNR. At
  most 24 candidates for M are looked at. It answers 404 to an account `allowCompanions` leaves out,
  and is never cached.
- **M's checks** (`internal/gateway/hop.go`, the same for the server and the ingestor): M is the
  only repeater or room in `nodes` with its 2-byte prefix, and a repeater, with 2-byte paths
  confirmed (firmware that does not read 2-byte paths would drop the packet) and forwarding not
  known to be off (the clock answer, above); its prefix is neither the target's nor the observer's.
  Two alike would both forward the packet. M is read from the database, so a node added a moment ago
  counts. The routes call also leaves out an M the identity rule hides (the node and observer
  blacklists, a hidden-name prefix).
- **Picking a route** is the owner's own act, never the server's, except the automatic switch
  below. `hop` with `on` is the repeaters in between: each one's prefix (4 hex, any case) run
  together in order from the observer, one to four of them, or the server answers 400. Without
  `own`, the observer through `hop` must be a route the routes call offers now, or the server
  refuses with `hop_invalid`; only the routes through that one observer are counted, so the
  routes call's cap of 40 does not leave it out. Without `hop` the repeater is asked directly.
  The ingestor checks the route again when it applies the request, at a switch, and before every
  send (the checks of the owner's own route, below): a route that no longer passes sends
  nothing and stores `hop_invalid` as the row's last error. One route per repeater per instance;
  the telemetry key's saved path on the repeater is one path.
- **PATH on a route through repeaters in between.** The firmware sends a DIRECT packet on through
  the repeater whose hash comes first in its path, which takes itself off it
  (`Mesh.cpp`, `removeSelfFromPath`), so the requests carry the chain in order from the observer:
  `[M1, M2]`. The way back a PATH or the clock request carries is used as it is (`onPeerPathRecv`
  for the PATH, `handleAnonClockReq` for the clock request; the answer goes `sendDirect` along
  it), so it is the chain reversed: the PATH names `[M2, M1]`, and the repeater answers along it.
  One hop is its own reverse.
  - A new row with hops, and any change of them (back to direct too), makes a PATH due before the
    next request, by the owner or by the automatic switch; the change also clears the mark that an
    answer came along the way back, since that was the old way. A new row without hops sends no
    PATH first, as before.
  - Also due: an answer came by flood after the last PATH; or, with hops, the first request after
    the last PATH went unanswered for the answer window (10 minutes) and no answer has come along
    the way back since that PATH. The window is over at 10 minutes: from then on the request counts
    as unanswered, for this rule and for the back-off and the switch, and its answer is not taken.
  - The ingestor judges the first copy of each answer it reads, and only for a request that went
    after the last PATH; an answer to an earlier request changes nothing of the PATH. It does not
    judge the clock's answer: the clock request carries its own way back and the repeater answers
    along it, keeping nothing, so its copy shows nothing of the way the repeater keeps. Only the
    repeater's own DIRECT copy, with the whole way back as its path, shows the route works. A copy
    whose path is a tail of the way back (fewer hops, the last ones; no hops left on one hop) proves
    nothing and leaves the PATH as it is: it may be a repeater in the way sending on what is left
    (on a chain the second repeater's copy names the first), the repeater's own along a shorter way
    it kept, or an old way's. A DIRECT copy with any other path, 1-byte hashes included, makes a
    PATH due.
  - Each PATH, sent or refused, clears the due mark: one PATH per sign, inside the back-off.
  - Status, the sensors, owner info, neighbours and the clock all go along the route.
- **The pages.** The node page's Background telemetry block has its own route picker while
  telemetry is off, filled by one routes call (direct Scouts first, then "Scout · via M (prefix)"
  with the evidence and its SNR). The node page's Remote access picker (every action of its session:
  ping, guest status, login) and the admin console offer the same routes; the node page keeps the pick in its link as
  `?route=`, and a link whose route is not offered now says so and picks the best. The state and the
  observer page's list name each repeater in between (`via.hops` and each row's `hops`, a list of
  `{prefix, pubkey, name}` in order from the observer, empty for direct and never null), each a link
  with an arrow between; a hop the identity rule hides is named by its prefix alone.
- **Airtime.** Each repeater in between sends on each request and each answer: about 0.9 s an hour
  per repeater collected through it, at the default interval. Their owners are not asked.

**The owner's own route** (decisions of 2026-12-16 and 2026-12-17).
The owner may send along a route of their own, not only one the routes call offers: an observer
that offers downlink now, then up to `gateway.maxHops` repeaters in between by their 2-byte
prefixes, or none.
- **Where it is taken.** `own: true` with `on` on `POST /api/gateway/telemetry` (`hop` empty for
  direct), and `own: true` on `POST /api/gateway/tx` for a packet whose path has 2-byte hashes
  (§9). Without `own`, a route with hops must be offered, as before (T2). `own` is ignored with
  `off`.
- **The checks** (`gateway.RouteUsable`, one rule for the server when the route is set and the
  ingestor before each send): at most `gateway.maxHops` hops; each passes the checks of M; none is
  the target's or the observer's prefix, and none comes twice, since a repeater drops a packet it
  has already sent on; none is hidden by the identity rule (the node and observer blacklists, a
  hidden node or observer name), read for the one repeater under the prefix by its key, its node
  name, the name of every observer whose id is its key in any case (an observer's id is stored as
  its topic spells it) and, while its node name is empty, the name it had in `inactive_nodes` (as
  the rule reads a node that came back without a name). A prefix MeshView knows no repeater under is
  refused (decided on 2026-12-17): it may be two repeaters. Every refusal is
  `hop_invalid` with one message, so a hidden repeater reads as an unknown one.
- **Evidence** is not needed (decided on 2026-12-16), unless
  `gateway.ownRouteNeedsEvidence` (default false). Then every link must have evidence when the route
  is set by an opt-in, direct too, or by a packet with hops (a packet without hops is not checked):
  the observer heard the first repeater directly (its own receptions), or the target on a
  direct route (Heard By); each repeater and the next, and the last and the target, hear each other
  (an edge of the neighbour graph that is not ambiguous, or a neighbour list). Only the server
  checks it: the ingestor has no Heard By.
- **`gateway.maxHops`**: 0 (direct only) to 4, default 1; a value out of range is the default. At 0
  the routes call offers no route through a repeater, the hops call has no repeaters or links, and
  neither an opt-in nor a packet goes through one. A stored route longer than a lowered
  `gateway.maxHops` sends nothing and keeps `hop_invalid` until the limit is raised again or the
  owner picks another route.
- **Kept apart.** The ingestor keeps the owner's own route (`own_observer`, `own_hops`) beside the
  route in use, so an automatic switch does not lose it (the automatic switch, below). The owner's
  next own pick replaces it; a pick of an offered route clears it.
- **The hops call.** `GET /api/gateway/hops/{pubkey}` answers a verified owner of the node, on the
  main listener and the console's, with what a picker needs in one call, not one per step:
  `{target, maxHops, needsEvidence, observers, repeaters, links}`, each list never null.
  - `observers`: each on a node the account owns (Q10), or each for a site admin on the main listener (marked `siteAdmin: true` when not on a node it owns), that offers downlink now, as the routes call has them
    (`observer, observerName, iata, leftMs, cli`), with `heardTarget` and `snr` (it heard the node
    directly, Heard By) and `hears`, the repeaters it heard directly itself, `{prefix, snr}`,
    strongest first: the first link.
  - `repeaters`: each repeater that passes the checks of M and that the identity rule shows (by the
    same four as above), never one under the node's prefix: `{prefix, pubkey, name, lat, lon,
    hearsTarget}`, `hearsTarget` its evidence of hearing the node as the routes call takes it
    (`{evidence, snr, evidenceAt}`), or null.
  - `links`: `{a, b, evidence, snr, evidenceAt}`, the strongest evidence that two of them hear
    each other, an edge of the neighbour graph that is not ambiguous or a neighbour list.
  - It answers 404 to an account `allowCompanions` leaves out and `not_verified_owner` to anyone
    but a verified owner or, on the main listener, a site admin. The part that is the same for every node and every account is kept 10
    seconds; the account's observers are picked from it on each call. At a site's
    size (2000 repeaters, 6000 graph edges, 150K observations) it was measured at 13 to 19 ms
    built and under 2 ms from what is kept; its test fails over 1 s or 200 ms.
- **The pages.** The node page's Background telemetry block, its Remote access and the admin
  console's Observer picker each end their route menu in "Own route…". Picked, it loads the hops
  call once and opens a picker: the observer to start at, each step with what proves its link or a
  mark where nothing does, a search by name or prefix, and Remove for the last repeater; at
  `maxHops` the adder gives way to a line saying so. On the node page a map shows the steps, and a
  tap on a repeater picks it by the same rules; the console loads no map. With `needsEvidence` a
  step without evidence cannot be picked. Turn on, Ping, Guest status, the login and the console's
  check and command box then go along the route with `own: true`; the node page keeps it in its
  link (`?route=`, the observer and the chain).
- **Airtime and the hops' owners**: as for an offered route. A chain of n repeaters sends each
  packet n more times.

**Through another owner's Scout** (Q11, decisions of 2027-01-01). A repeater's verified owner may
pick a Scout another account owns. Only background telemetry's own requests are opened this way;
every other command through another's Scout stays refused with `observer_not_owned` (§9).
- **The rule.** One rule, in one place, decides whether a repeater is asked through a Scout. The
  first line that fits decides:

  | The state | Runs | The reason |
  |---|---|---|
  | The gateway is closed to the repeater's account (`allowCompanions`) | no | `gateway_closed` |
  | The repeater's account owns the Scout (active, verified) | yes | |
  | `telemetry.sharedScouts` is off | no | `sharing_off` |
  | The Scout has no verified owner | no | `observer_not_owned` |
  | The pair is approved, and the Scout's share for others is 0 | no | `shared_limit` |
  | The pair is approved | yes, within the share below | |
  | The pair is requested | no | `awaiting_approval` |
  | The pair is declined | no | `not_approved` |
  | The pair is stopped | no | `scout_closed` |
  | No pair | no | `observer_not_owned` |

  Access comes only from ownership and approval, never from the site admin's list. The rule is
  read where the round loads its repeaters, before every send, in the owner's state, for the
  automatic switch, in the server's opt-in and the ingestor's, and in the Scout's public list.
- **Asking.** A pick of another owner's Scout that is not approved stores the repeater and makes
  the pair (Scout, repeater) requested, asked now. One request per pair. An account may have at
  most 20 requests waiting, and may ask a Scout again at the earliest 30 days after its owners
  declined or stopped the pair (`request_limit`, `not_approved`, `scout_closed`). A new request to
  a Scout the public pages hide (`observerBlacklist`, the identity rule on its node) is refused
  (`observer_unavailable`), whether the Scout has an owner or not; a pair approved before the Scout
  was hidden still runs. An automatic switch never asks, and never takes another owner's Scout the
  public pages hide. A request lives only while the repeater's row points at that Scout: moving or
  turning off the repeater drops it, and so does the hourly prune for one no row waits on, or whose
  row's account has since come to own the Scout. A decided pair stays.
- **Deciding.** Any account with an active verified link to the Scout's node decides, through
  `POST /api/gateway/scout-grants` and the same queue as the opt-in; the server checks the owner
  before it writes the queue file and the ingestor checks the owner and the pair's state again.
  Only a pair that exists can be decided, so nobody approves a repeater that was never asked for:
  approve works on a pair in any state, decline only on one that is requested, stop only on one
  that is approved, and anything else is refused (`grant_changed`). 60 decisions and changes of the
  share an hour per account, bursts of 20. Neither `allowCompanions` nor `sharedScouts` stops a
  decision, so an owner can always stop.
- **What each side sees.** The Scout's owners see each repeater by name and key, its state, and
  when it was asked and decided, never the account that asked. The repeater's owner sees the Scout
  by name, key and state, never its owners' accounts. An approval given by an owner who is no
  longer one, or whose account was deleted, shows as given before. A deleted account's decisions
  keep no trace of it.
- **A Scout that changes hands.** The approvals belong to the Scout, not to an account. They stay
  when the Scout's last owner goes, stand still while it has none (the rule's line for no verified
  owner comes first), and hold again once a new owner links it. The new owner's link answer and
  account page say how many approvals came from before, and the share for others when it differs
  from the default, and the new owner can stop each one. A Scout or a repeater with a new key (a
  succession) has no approval: nothing moves to the new key, and its owner asks again.
- **The share for others.** Others' approved repeaters may use together at most the Scout's share
  for others of its `observerPerHour` requests in the last hour: the Scout's own value if its
  owners set one, else `telemetry.sharedPerHour` (default 10), never more than `observerPerHour`.
  Everything the runner sends for them counts, PATHs, the daily requests and answers by flood
  included; the audit row is marked `shared` when the repeater's account does not own the Scout at
  send time, and a flood answer's record when it does not own it when the answer is stored. When
  several repeaters are due in one round, the Scout owners' own go first, then others' by the
  longest wait. Any verified owner of the Scout may set its value, from 0 up to `observerPerHour`,
  above the default too, or back to the default, through `POST /api/gateway/scout-settings`, within
  the 60 an hour it shares with the decisions; with two owners the last write wins. The value
  belongs to the Scout and follows it to a new owner. At 0 others' approved repeaters stand still
  (`shared_limit`) and the approvals stay; new requests are still taken.
- **The pages.** The node page's Background telemetry block offers the account's own Scouts, the
  Scouts whose owners approved the repeater, and "Ask the Scout's owner" for another Scout that
  offers downlink now, hears the repeater, is shown by the public pages and has not declined or
  stopped it within 30 days; before asking while telemetry runs, it says that the repeater stands
  still until the Scout's owners answer. Ping and Guest status offer only the account's own
  observers, and the site admin its list as §9 says. The account page lists, at each Scout the
  account owns, the waiting requests with Approve and Decline, the approved, declined and stopped
  repeaters with Stop or Approve, the share for others with the default beside it, and each
  repeater's use of the Scout over the last 24 hours: requests and airtime by kind, and the last
  one. `#/account?scout=<key>` opens the Scout's row. While `telemetry.sharedScouts` is off, the
  account page lists only the Scouts with repeaters on them, without saying that others can ask, and
  has no section when none has any.
- **Airtime in public.** The Scout's own page shows MeshView's airtime through it over the last 24
  hours. Where the Scout reports its own transmit airtime, the page also shows MeshView's share of
  it over the same stretch, the part since the Scout last restarted, with the stretch's length; with
  under 30 minutes of it, or a newest sample older than 15 minutes, it says the share is unknown; it
  also says so when the Scout reports no transmit airtime of its own, or none in the stretch. The
  section shows when the Scout has a listed repeater or MeshView used airtime through it.

**The automatic switch.** Off by default; the owner turns it on per repeater.
- **The owner's choice.** `autoSwitch` goes with each `on` (missing reads as off) and is ignored with
  `off`. `{target, autoSwitch}` without `on` changes only the choice for a repeater collected now
  (`not_enabled` otherwise), keeping its route and counts, so it can change while the route is not
  offered or its observer is away. It needs a verified owner. Set to false it passes like turning
  off; set to true it makes the gateway act, so, like `on`, it needs the gateway open to the account
  (404 for one `allowCompanions` leaves out, and `gateway_closed` again in the ingestor).
- **The server's job.** Every 10 minutes, while telemetry is on, the server reads the rows with the
  switch on, at least `backoffAfter` requests unanswered (the one in flight counts once its answer
  window passed), and neither an automatic switch nor the owner's last pick of the route
  (`enabled_at`, set by each `on`) within `switchHours`, at most 200 a pass, by key from after
  the last key of the pass before when that one was full, so rows that stay due without another
  route never keep later ones out. It takes no pass before the store's start-up load (the hot window
  and the background fill) has ended and the background init is done: a route chosen from part of
  the evidence would be kept for `switchHours`. A load marked failed has ended too, since nothing
  more is loaded after it (the coverage gate also marks a store whose memory cap is below its
  database). For each row it reads, after the owner's own checks for `on` (the gateway open to the
  account, a verified owner, a repeater), it takes the first route the routes call offers that is not the row's
  and goes through an observer whose node the account owns (Q10), or through a Scout whose owners
  approved the repeater and whose share for others is not 0 (Q11), and queues it with the route
  switched from. A switch never asks a Scout's owners. No other route: nothing. The server only reads the database and writes the
  queue file, as for the owner's own change.
- **The ingestor checks again**: the switch is still on; the row's route is still the one switched
  from (else `route_changed`: the owner picked a route meanwhile); enough unanswered, and neither a
  switch nor the owner's last `on` within `switchHours` (else `switch_not_due`); and the owner, the
  observer (owned by the account too, or another owner's Scout that approved the repeater, whose
  share for others is not 0 and that the public pages show; else `observer_not_owned` or the
  rule's reason, Q11) and M pass as for `on`.
  Then it stores the new route, the route switched from and the time, and clears the counts, so the
  new route starts afresh; a change of hop makes a PATH due.
- **No switching back by itself.** It never switches only because the old route works again. A
  later switch, after `switchHours`, may go back to it when it is the first other route offered.
  The owner's own `on` (Go back included) clears the route switched from, keeps the switch's time
  for the page, and starts `switchHours` again: a route the owner picks, or turns collecting on
  with, is not switched away within `switchHours` of the pick, however long ago the last switch
  came. The owner's choice alone (`{target, autoSwitch}`) is no pick.
- **What the owner sees.** The owner's GET has `autoSwitch`, `switchedAt` (Unix seconds, null before
  the first switch) and `switchedFrom` (shaped as `via`, null once the owner picks a route); the
  public answer has none of them. The node page's block has the box ("Switch route by itself if
  this one stops answering") under the picker while off and under the state while on, and after a
  switch says from which route and when, with Go back, an ordinary pick of that route.
- **From the owner's own route.** A switch leaves the owner's own route (`own_observer`, `own_hops`)
  as it was. When the route switched from is that route (the same observer and chain),
  `switchedFrom.own` is true: the note says "from your own route (…)", and Go back sends an own
  `on` (`own: true`), checked as an own route and not against the routes offered. A later switch
  goes from the route in use then, and never to the own route as an own route. It can pick the same
  observer and chain again only when they are, at that time, one of the routes offered, on their own
  merits (`own` false); the stored own route is not what allows it.
- With the defaults (one request an hour, `backoffAfter` 3, `switchHours` 24) a switch comes about
  three hours after a route goes quiet, at most once a day per repeater, and not within a day of the
  owner's pick.

**Budget and back-off.**
- Telemetry's audit rows carry `kind = 'telemetry'`. The browser limits (§9) count only rows
  without a kind, so telemetry never uses up a user's commands, nor users telemetry's.
- Its own budget is `telemetry.instancePerHour` and `telemetry.observerPerHour` over the last hour:
  the requests and PATHs handed to a broker, plus every answer that came back by flood (kept
  2 hours), against the instance and against the observer that asked. A repeater over the budget
  waits, with no audit row and no try; the gateway checks again before it publishes
  (`telemetry_limit`). The observer state, the seen-before check and the observer spacing apply as
  to a browser command.
- Through another owner's Scout, the requests of others' repeaters also count against the Scout's
  share for others (Q11, above). A repeater over it waits, as over the budget, with no audit row
  and no try.
- Back-off: from `backoffAfter` unanswered requests in a row (the one in flight and the misses), a
  repeater is asked every `backoffHours`. An answer, or a fresh opt-in, starts the count again. Both
  answers of the GET below give the interval in effect and `backedOff`.
- A request the observer reports `dropped` or `failed` never went out, so it is no miss: the result
  clears the wait by its command id.

**Which answers are stored.** An answer counts only when its MAC passes, its tag is a request
MeshView sent that repeater less than 10 minutes ago, it is read as that request's kind, its readings
parse completely and end in the cipher's zero padding, and the owner still has the verified link,
read in the transaction that stores them.
- A tail that is not zero padding is a cipher block from another packet: AES-ECB lets blocks be
  swapped, and the 2-byte MAC can be found by trying every value. Such an answer does not use up the
  request. **Residual:** an attacker who withholds the real answer and splices in later blocks of an
  *older* answer from the same repeater (the same key, so they decrypt to valid readings) can have
  old values stored as new. That needs the attacker to be the only path for the answer and to send
  up to 65 536 copies.
- The clock's type byte is GET_TELEMETRY_DATA's (0x03), so it is awaited as a kind of its own, and
  its cipher block is kept with the others: our own request heard back and relabelled as a
  `RESPONSE` is not taken as its answer.

**What each answer gives.** Read in the firmware (`simple_repeater/MyMesh.cpp`): GET_STATUS,
GET_OWNER_INFO and GET_NEIGHBOURS answer any client in the ACL, so the read-only grant covers them.
- **Status**, a 56-byte RepeaterStats, every field kept. The battery is stored as the
  sensors' `voltage` on channel 1; 0 mV is a board without one, so it is not stored, and neither is
  a 0 V battery in the sensors' own answer. On channel 0:
  `uptime_secs`, `noise_floor_dbm`, `last_rssi_dbm`, `last_snr_db` (the field is ×4), `tx_queue` and
  `radio_error_flags`. From two answers, the rates `tx_air_pct`, `rx_air_pct` and per hour `recv`,
  `sent`, `recv_flood`, `recv_direct`, `sent_flood`, `sent_direct`, `flood_dups`, `direct_dups` and
  `recv_errors`. There are none across a restart (the uptime did not rise by the time that passed,
  give or take 120 s) or within 10 minutes, and none for a counter that fell or a duplicate count at
  0xFFFF. That is 18 rows an hour per repeater, plus the sensors.
- **GET_OWNER_INFO**: only the firmware version is kept (at most 32 printable ASCII
  characters); the node name and the owner text are never stored.
- **GET_NEIGHBOURS**: the strongest 11, by 6-byte key prefix, which fit the firmware's
  130-byte buffer, and how many it has in all. They replace the last list. The repeater keeps them
  in RAM only, so the list is empty after a restart.
- **The clock**: an `ANON_REQ` (`ANON_REQ_TYPE_BASIC`) that asks for the answer DIRECT with
  no hops, 53 bytes. The repeater answers it only DIRECT, from any sender, with no ACL entry, and
  stores nothing. It shares a limit of 4 in 3 minutes with the other anonymous requests, the
  browser's ping among them. Kept: its clock less ours (positive is ahead), forwarding off, and when.
- **Storage**: `gateway_telemetry_series`, `gateway_telemetry_readings` (the
  first reading of a second) and `gateway_telemetry_daily` (count, sum, least and most a UTC day),
  kept `retentionDays` (§9). The hourly prune deletes a day of readings at a time, with a pause
  between, also while telemetry is off. A day's row goes once its whole day is past the retention,
  and a series once it has neither. The table from before, `gateway_telemetry`, is dropped without a
  copy when the ingestor starts. The server reads telemetry only once the
  ingestor's migration is in: all its tables, of which it creates `gateway_telemetry_neighbours`
  last, and the nodes' `last_ok_observer` column, the last it adds. So a server newer than its
  ingestor shows no telemetry rather than failing.

**Who sees the readings.** **Decided 2026-12-05:** they are public. A repeater the instance admin
hid (`telemetry.adminCanHide`), or one the node page's identity rule hides (the node and observer
blacklists, a hidden-name prefix), reads to the public as never collected. Its owner still sees
everything, with a note that the public does not.
- **`GET /api/gateway/telemetry/{pubkey}`** gives everyone ten fields: `enabled`,
  `intervalMinutes`, `backedOff`, `schedule`, `lastOkAt`, `series` (the last 7 days, at most 5000
  readings), `firmware {version, at}`, `neighbours {at, total, list}`, `clock {offsetSeconds,
  forwardingOff, at}` and `via`. A verified owner also gets `key`, `grant`, `public`, the opt-in's
  state (`observer`, `enabledAt`, `lastTryAt`, `lastFloodAt`, `pathAt`, `lastError`; the Scout's
  list below shows everyone `lastTryAt` too) and, with `?request=`, an opt-in's outcome. A
  repeater asked through another owner's Scout that never allowed it (the request waits, or was
  declined with no approval before) gives the public `via` null, so its node page names no Scout;
  its owner still sees it (Q11).
- **How often.** `schedule` holds the instance's settings, the same for every repeater, so they say
  nothing of an owner's set-up: `turnMinutes`, `sensorsHours` (0 with the status off), `dailyHours`,
  `backoffAfter`, `backoffHours`, `observerPerHour`, `spacingSeconds` and `tickSeconds` (the runner's
  30 s). Next to them is this repeater's `nextAt`: the last turn plus the interval in force, null
  before the first turn, while it is not opted in, while the readings are not public and while the
  runner does not ask the repeater: its account left out by `gateway.allowCompanions` (§9), paused without its Scout or by the Scout's owners (Q11), or, on the owner's view, the repeater
  hidden by the identity rule, which the runner skips.
  The owner's state also has `paused`: the rule's reason while paused that way
  (`observer_not_owned`, `awaiting_approval`, `not_approved`, `scout_closed`, `sharing_off` or
  `shared_limit`), else null. The
  owner's `schedule` adds
  `unanswered` and `followUps [{kind, everyHours, lastAt, nextAt}]` (sensors, firmware, neighbours,
  clock, in the order they are asked; no `nextAt` either while the runner does not ask it). The times
  are estimates by the runner's own rules (`gateway.TelemetryNextTurnAt`,
  `gateway.TelemetryFollowUpNext`).
- A neighbour's prefix that names exactly one node shows that node's key and name. A neighbour the
  identity rule hides is left out, and so is a prefix two known nodes share when either is hidden.
- **The Scout is named.** `via {id, key, name}` is the opt-in row's observer:
  `id` as its `observers` row spells it (`""` without a row), `key` in upper-case hex, `name` `""`
  when it has none. It is null only while the repeater is not collected. A reading does not record
  its observer, so no earlier one is named. No identity rule applies to the Scout: it is named even
  when a blacklist or a hidden-name prefix would hide it elsewhere (§13, T22).
- **The Scout's list.** `GET /api/gateway/telemetry/observer/{key}` answers
  everyone `{repeaters: [{pubkey, name, lastOkAt, hops, intervalMinutes, backedOff, lastTryAt,
  nextAt}], schedule, lastHour}`: the repeaters opted in now through that observer whose readings
  the public sees, by name, at most 200. A repeater never allowed through that observer is left
  out: one waiting on its owner's request to the Scout's owners, or declined with no approval
  before (Q11). A stopped one stays, with no next time. The repeater's own
  `GET /api/gateway/telemetry/{pubkey}` gives the public no `via` for such a row either; its owner
  still sees it. `lastOkAt` is the last answer to a request sent through
  this observer (null before the first, also after a move to it; §13, T22). `intervalMinutes`,
  `backedOff` and `nextAt` are the node page's, `lastTryAt` the last turn, and `schedule` the
  settings above, on every answer. `lastHour` is the telemetry requests sent through the observer
  in the last hour, as the budget counts them against `observerPerHour`: a Scout's load is public,
  so it counts the requests to repeaters the list leaves out too.
  The key may be in any case. The list names none of the repeaters it leaves out and gives no
  number of them (only `lastHour` counts their requests), and the observer itself is not checked:
  an unknown key answers an empty list. A key that is not
  64 hex answers 400, and every answer is `no-store`.
- **The admin's hide.** With the API key, under Tools → Node Owners → Telemetry:
  `GET /api/admin/gateway/telemetry` and `POST /api/admin/gateway/telemetry/{pubkey}/visibility
  {hidden}`. The server queues the change and the ingestor writes it, and a hide survives the owner
  opting out and in again. Hiding needs `telemetry.adminCanHide` (else `hiding_off`); showing again
  is always allowed.

**The period GET.** `GET /api/gateway/telemetry/{pubkey}/series?range=&end=`
serves the readings over a period, by the same rule: a verified owner always, the public only while
the readings are shown.

| `range` | Points | Read from |
|---|---|---|
| `24h`, `7d` | every reading, at most 20000 (the newest, with `truncated`) | the readings |
| `30d` | 6-hour buckets | the readings, grouped |
| `90d`, `180d`, `365d`, `all` | daily buckets (`all`: the whole history kept) | the daily table |

- `end` defaults to now, is clamped to the oldest reading and now, and is ignored for `all`. Bucket
  edges are UTC. A bucket is `[start, mean, min, max, count]`, the mean to 4 significant digits.
- The answer: `{name, range, from, to, bucketSecs, firstAt, retentionDays, truncated, restarts,
  series: [{name, channel, latest, points | buckets}]}`, at most 64 series. `uptime_secs` becomes
  `restarts` (with 120 s of slack), and `radio_error_flags` gives only its latest value.
- 400 for a bad key, `range` or `end`; 404 while telemetry is off or when nothing is shown or kept.
  Every answer is `no-store`, so a hide shows on the next request. There is no rate limit: the
  ranges are fixed and the caps bound each answer (§13, T23).

**The pages** (only while `/api/config/client` says `gatewayTelemetry`).
- **The node page's Telemetry section**, for a repeater collected now, or with a reading
  in the last 7 days: when the
  last reading came, how often it is asked and its Scout, linked to the observer's page; five tiles,
  each linking to its topic in the view and shown only for a reading the repeater has (Battery,
  Temperature and Noise floor with the latest value, the 24-hour lowest and highest and a 7-day
  curve; Transmit airtime with a bar for its share of the 10 % limit; Uptime with the time
  since the last start); the firmware version, with a warning before 1.14 (§14, §15); the clock
  ("on time" within 5 s, a warning beyond 10 minutes, and when forwarding is off); and the
  neighbours it hears directly. The tiles come from the answer the page already has. The owner's
  block says the readings are public, and that they stay public after an opt-out.
- **The Telemetry button.** Node detail with `include=advertRoutes` carries
  `telemetry: true` when the public would see readings: a series is kept and neither the admin nor
  the identity rule hides it. It costs one statement, and only while telemetry is on. The full
  page, the side panel and the slide-over show the button from it, so opening a node asks nothing
  more.
- **The Telemetry view**, `#/nodes/{pubkey}/telemetry`. It asks today's GET
  and the period GET when it opens, then one period GET per range, arrow or Now. Five tiles; seven
  ranges, a longer one greyed out while the history is too short for it; five topics (Power, Load,
  Radio environment, Traffic, Errors) with 12 graphs and 18 lines, restart marks and the radio's
  error flags as text; "Received and sent an hour" draws received and sent by
  flood and direct, the sent lines dashed, with the receive errors in one graph; a readings table
  built only when its fold opens, a column per reading. The URL keeps `?range=&end=&topic=`. One
  marker moves through every graph at once, and Enter or a click looks closer: a week opens its
  day, a longer range the week around.
- **Customize.** The three Display settings are each viewer's own, with
  no site defaults; the colours follow the operator's theme unless the viewer picks others. In Display,
  graphs per row on a wide screen (1, 2 or 4; default 4), which graphs are shown, and the range the
  view opens with (default 7 days); in Theme, the colours of line 1, line 2, flood and direct
  (`telemetryLine1`, `telemetryLine2`, `telemetryFlood`, `telemetryDirect`). The node page's tiles do
  not follow "which graphs".
- **The observer's page** asks the Scout's list once and shows each repeater by
  name, linked to its view, with when its last reading came. There is no section when the list is
  empty.
