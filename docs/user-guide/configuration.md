# Configuration

CoreScope is configured via `config.json` in the server's working directory. Copy `config.example.json` to get started.

At start, the server and the ingestor each log one line naming the top-level keys in `config.json` that neither of them reads, for example `https`, `defaultRegion` or `logLevel` from an older configuration (no line when there are none). Such a key does nothing and never stops the start; you can remove it. The line names keys only, never their values, each in quotes and cut to 64 characters, and at most 20 of them before it gives the count of the rest. A key nested inside a section (such as an old `cacheTTL.bulkHealth`) is not named.

## Core settings

| Field | Default | Description |
|-------|---------|-------------|
| `port` | `3000` | HTTP server port |
| `apiKey` | — | Secret key for admin API endpoints (POST/PUT routes) |
| `dbPath` | — | Path to SQLite database file (optional, defaults to `meshcore.db`) |

## MeshView Wire

`wire.enabled` is off by default. To show [MeshView Wire](getting-started.md#meshview-wire)
under **Tools**, add `"wire": { "enabled": true }` at the top level of
`config.json` and restart the server. Use this exact spelling. Wire reads
existing node history. The municipality filter appears only with DAGI data.

## MQTT

```json
"mqtt": {
  "broker": "mqtt://localhost:1883",
  "topic": "meshcore/+/+/packets"
}
```

The ingestor connects to this MQTT broker and subscribes to the topic pattern.

### Multiple MQTT sources

Use `mqttSources` for multiple brokers:

```json
"mqttSources": [
  {
    "name": "local",
    "broker": "mqtt://localhost:1883",
    "topics": ["meshcore/#"]
  },
  {
    "name": "remote",
    "broker": "mqtts://mqtt.example.com:8883",
    "username": "user",
    "password": "pass",
    "topics": ["meshcore/SJC/#"]
  }
]
```

## Branding

| Field | Description |
|-------|-------------|
| `branding.siteName` | Site title shown in the nav bar |
| `branding.tagline` | Subtitle on the home page |
| `branding.logoUrl` | URL to a custom logo image |
| `branding.faviconUrl` | URL to a custom favicon |

## Theme

Colors used throughout the UI. All values are hex color codes.

| Field | Description |
|-------|-------------|
| `theme.accent` | Primary accent color (links, buttons) |
| `theme.navBg` | Navigation bar background |
| `theme.navBg2` | Secondary nav background |
| `theme.statusGreen` | Healthy status color |
| `theme.statusYellow` | Degraded status color |
| `theme.statusRed` | Silent/error status color |

See [Customization](customization.md) for the full list — the theme customizer exposes every color.

## Node colors

Default marker colors by role:

```json
"nodeColors": {
  "repeater": "#dc2626",
  "companion": "#2563eb",
  "room": "#16a34a",
  "sensor": "#d97706",
  "observer": "#8b5cf6"
}
```

## Health thresholds

How long (in hours) before a node is marked degraded or silent:

| Field | Default | Description |
|-------|---------|-------------|
| `healthThresholds.infraDegradedHours` | `24` | Repeaters/rooms → degraded after this many hours |
| `healthThresholds.infraSilentHours` | `72` | Repeaters/rooms → silent after this many hours |
| `healthThresholds.nodeDegradedHours` | `1` | Companions/others → degraded |
| `healthThresholds.nodeSilentHours` | `24` | Companions/others → silent |

## Retention

| Field | Default | Description |
|-------|---------|-------------|
| `retention.nodeDays` | `7` | Nodes not seen in N days move to inactive |
| `retention.packetDays` | `30` | Packets older than N days are deleted daily |
| `retention.channelDays` | `0` | Channel messages (GRP_TXT) and their observations are kept until they are N days old instead of `packetDays`. Takes effect only when `packetDays` is set and `channelDays` is larger; `0` = channel messages follow `packetDays` |
| `retention.inactiveNodeDays` | `0` | Rows in `inactive_nodes` whose last advert is older than N days are deleted, unless the node has come back or is an observer still uploading. `0` = keep forever |
| `retention.nodeChangeDays` | `0` | Node Changes history (`node_changes`) older than N days is deleted. `0` = keep forever |
| `retention.observerPurgeDays` | `0` | Observers already marked inactive by `observerDays` and not seen in N days are deleted, once no packet, metric or dropped-packet row references them. `0` = keep forever |

`retention.channelDays` lets an instance keep a short `packetDays` to bound the
database while keeping chat history longer. Channel messages are a small share
of all traffic, so the extra rows are cheap. The ingestor prunes at startup and
then daily, and logs both prunes separately, for example
`[prune] startup pruned 120 channel messages older than 90 days`. A value that
is not larger than `packetDays` has no effect, and the ingestor logs that at
startup.

The server's in-memory packet store window (`packetStore.retentionHours`) is
independent of both settings. The Channels page reads the full history from the
database (`/api/channels`, `/api/channels/{hash}/messages`), so messages kept by
`channelDays` stay visible there even when they are older than the in-memory
window.

The three opt-in settings (`inactiveNodeDays`, `nodeChangeDays`,
`observerPurgeDays`) cover the tables nothing else prunes, so an instance can
honour a fixed retention period for node and observer data. The ingestor
applies them at startup and then daily, in small batches, and logs each count,
for example `[prune] deleted 12 node_changes older than 30 days`. Leaving them
unset keeps today's behaviour.

- A node deleted by `inactiveNodeDays` that adverts again later counts as a new
  node: it shows in New Nodes, and Node Changes records no return. Set it above
  `nodeDays`.
- `observerPurgeDays` deletes an observer only after its packets, metrics and
  dropped packets have aged out, so set it above `observerDays`, `packetDays`
  (and `channelDays`) and `metricsDays`; below those, an observer waits until
  that data is gone. The observer's current neighbour list is deleted with it.
- Ping Scores triggers (`ping_triggers`, which hold sender names) have no
  setting and are never deleted. The all-time Ping Scores records need them:
  a ping stays in those records after `packetDays` has removed its packet, but
  only while its trigger exists.

> **Note:** Lowering retention does **not** immediately shrink the database file.
> SQLite marks deleted pages as free but does not return them to the filesystem
> unless [incremental auto-vacuum](database.md) is enabled. New databases created
> after v0.x.x have auto-vacuum enabled automatically. Existing databases require
> a one-time migration — see the [Database](database.md) guide.

## Database

| Field | Default | Description |
|-------|---------|-------------|
| `db.vacuumOnStartup` | `false` | Run a one-time full `VACUUM` on startup to enable incremental auto-vacuum (blocks for minutes on large DBs) |
| `db.incrementalVacuumPages` | `1024` | Free pages returned to the OS after each retention reaper cycle. The ingestor frees them in batches of 256 pages with a short pause between batches, so ingest keeps running. 0 or less uses the default (1024) |

See [Database](database.md) for details on SQLite auto-vacuum, WAL, and manual maintenance.
See [#919](https://github.com/Kpa-clawbot/CoreScope/issues/919) for background.

### Resolved-path backfill (ingestor)

Once per ingestor start, observations stored with `resolved_path = NULL` are resolved again in small batches. The pass waits until the neighbour-edge build has caught up with the stored observations. The server sees the new values after its next restart.

| Field | Default | Description |
|-------|---------|-------------|
| `resolvedPathBackfill.disabled` | `false` | Skip the pass |
| `resolvedPathBackfill.batchSize` | `500` | Rows per batch; `0` means the default |
| `resolvedPathBackfill.pauseMs` | `250` | Milliseconds between batches; `0` means the default, so the pause cannot be turned off (minimum `1`) |

## Channel decryption

| Field | Description |
|-------|-------------|
| `channelKeys` | Object of `"label": "hex-key"` pairs for decrypting channel messages |
| `hashChannels` | Array of channel names (e.g., `"#LongFast"`) to match by hash |

See [Channels](channels.md) for details.

### Shared channel suggestions

`channelProposals` lets visitors suggest public hashtag channels for everyone. By default an administrator approves them; operators can opt into automatic approval of new names. The server and the ingestor read the same block.

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `false` | Opens public suggestions. Only takes effect with a strong `apiKey` (16+ characters, not a placeholder). |
| `autoApprove` | `false` | When `enabled` is true, the ingestor immediately approves *brand-new* valid names. Existing pending, rejected and revoked names are never auto-approved. Changing this policy requires an ingestor restart. |
| `maxPending` | `100` | Suggestions waiting for review. Further suggestions are refused until some are reviewed. |
| `maxApproved` | `128` | Shared channels that can be approved. |
| `maxQueuedRequests` | `256` | Requests waiting for the ingestor in the queue directory next to the database. |
| `retentionDays` | `30` | Rejected and never-reviewed suggestions are deleted after this many days. Approved channels are kept. Until its rejection is deleted, a rejected name cannot be suggested again. |
| `submissionsPerHour` | `20` | Global limit on new suggestions per hour. It is global rather than per visitor, because behind a reverse proxy every visitor can share one address. |

Approved channels stay decrypted and listed when `enabled` is later set to `false`, and survive restarts and `SIGHUP` reloads. A key configured in `channelKeys` for the same name takes priority, and so does the rainbow table (`channel-rainbow.json`): approving or revoking one of those built-in names changes nothing, and the review dialog marks them (see [Channels](channels.md#built-in-names)).

Auto-approval uses the same name validation, global submission rate limit, queue and `maxApproved` cap as manual approval. At capacity, a new suggestion fails rather than becoming an unapproved row. Be careful on a public instance: visitors can fill the approved-channel allowance. Rejected and revoked names remain protected from automatic re-approval while their rows exist. Retention eventually removes these rows, so an old name can be proposed as new again; a permanent blocklist is not provided. Turning off `autoApprove` affects new submissions only and does not revoke already approved channels.

An administrator can also revoke a previously approved channel (see [Channels](channels.md#revoking-an-approved-channel)) — this undoes the decryption going forward and takes the channel out of the channel list, but never deletes messages already decoded while it was approved (they return with the channel if it is approved again; a name the ingestor decrypts through its built-in/config list is never hidden). The channel also stays out of the list while the name is re-suggested (pending) or that re-suggestion is rejected; only an approval lists it again. Once the row is pruned by `retentionDays`, a channel whose messages are still stored shows in the list again. A revoked row is retained and pruned by the same `retentionDays` rule as a rejected one (counted from when it was revoked, not when it was first submitted); an approved row is still never pruned. Revoking introduces no new configuration of its own — it reuses the `maxPending`/`maxApproved`/`retentionDays`/`submissionsPerHour` limits above.

### Channel suggestions from meshguide.dk

`meshguideChatsPath` (default `""`, off) lets the site suggest the public chats that meshguide.dk lists: in the **Channels here** part of the Home area answer, and on the Channels page as **Suggested for <area>** when a link names an area (**All channels for …**). A plain visit to Channels shows no suggestions. Set it to the path of a copy of `https://meshguide.dk/api/chats.json` that your own nightly job keeps up to date; the server never downloads it. A relative path is joined to the directory where the server found `config.json`: the `-config-dir` directory (by default the directory the server was started in), or its `data/` subdirectory when the config is there. A symlink to the config is not followed. In the Docker image the server reads `/app/config.json`, a link to `/app/data/config.json`, so a relative path is read under `/app`, not in your data volume; there, write an absolute path such as `/app/data/meshguide-chats.json`.

- Have the job download to a temporary file in the same directory and rename it over the old one, so the server never reads a half-written file.
- The server checks the file every 10 minutes. A file that is too large, in the wrong shape, or much smaller than the last good copy is refused, and the last good list stays. `GET /api/known-channels` reports the state under `meshguide`.
- Only meshguide's own hand-made chats are suggested, not its generated postal-code rooms. Each row needs a valid `#name` and a position in Denmark; at most 200 rows are kept.
- A channel hidden because its shared-channel approval was revoked is never suggested.

Leave it empty and nothing is read and nothing runs. Restart the server after changing it.

### Channel pictures

`channelPictures` shows small pictures in Channels: the im3 and im4 formats (MCOimg) that MeshCore Open sends.

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `true` | Lists pictures sent as channel data (GRP_DATA, data type 0x0120) as messages of their channel, with their sender and time, older pictures in the database included, and shows a picture sent as channel text (`im3:` / `im4:`) the same way. |

Only channels the server can read are listed. Nothing is drawn until a reader presses **Show picture**; the decoder loads on that first press, from this server, and makes no request anywhere. An older picture format (`im:`) or a newer revision shows **Unsupported picture format**, with the original text one press away. Hidden and blacklisted senders follow the rules for text messages. With `enabled` false, Channels behaves as before: no channel-data picture is listed, a picture text is plain text and the decoder is never loaded. Packets and Live still name the packet **Picture**. Restart the server after changing it.

## Owner antenna heights

`antennaClaims` lets a node's owner set its antenna height for path profiles. The owner gets a 6-character code on the node page, puts it into the node's advert name and sends an advert; the advert's signature proves control of the node. Owners follow [Setting your node's antenna height](antenna-height-claims.md). The server and the ingestor read the same block; changing it requires a restart of both.

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `false` | Opens public claims. Only takes effect with a strong `apiKey` (16+ characters, not a placeholder). |
| `detailsEnabled` | `false` | Also lets owners set station details: antenna type, gain, power, installation and two optional contacts (see [Station details](#station-details) below). Needs `enabled` and a strong `apiKey` too. Off, a request that sets details is refused with 403, but one that only removes details is still accepted by the API (the page offers no *Remove* while the switch is off). Details already stored are kept but not served, and an administrator can still revoke them. |
| `autoApproveProven` | `false` | Approves a proven height without an administrator, unless it is flagged (see `reviewDeltaM`). Only repeater and room claims with a cached surface estimate can be flagged. Covers claims that set no station details; see `autoApproveDetails` for those. |
| `autoApproveDetails` | `false` | Approves a proven claim that sets station details without an administrator: all of it, the height, the details and both contacts. A flagged claim still waits. Needs `detailsEnabled` (otherwise it has no effect and the ingestor logs a warning). **The public contact is free text and goes public without review; revoke is the only remedy.** See [Station details](#station-details). |
| `submissionsPerHour` | `20` | Global limit on new claims per hour. |
| `maxPending` | `256` | Claims waiting for an advert, over all nodes. A claim over the limit is refused; it never evicts another. |
| `maxPendingPerNode` | `3` | Claims waiting for an advert, per node. An administrator can reject unproven claims under "Waiting for advert". |
| `maxQueuedRequests` | `256` | Requests waiting for the ingestor in the queue directory next to the database. |
| `retentionDays` | `30` | Finished claims are deleted after this many days. The approved one is kept. |
| `staleMoveM` | `50` | Metres a node may move from where its height was proven. Further away, the height is not used (nothing is deleted) and the admin queue marks it stale. Range above 0 to 5000. |
| `reviewDeltaM` | `60` | Metres above the cached surface estimate + 2 m at which a height is flagged for review. A height more than 2 m below the surface is always flagged. Range above 0 to 1000. |
| `pollInitialMs` | `2000` | The owner page's first wait before it checks a claim's status. Range 500–60000. |
| `pollBackoff` | `1.5` | Each later wait is this many times the one before. Range 1–4. |
| `pollMaxMs` | `30000` | The longest single wait. Never below `pollInitialMs`; at most 600000. |
| `pollMaxAttempts` | `60` | Status checks before the page stops and offers **Check again**. At most 1000. |
| `adminDefaultFilter` | `proven` | The admin queue's first view (`#/tools/antenna-claims`): `proven`, `pending`, `approved`, `rejected`, `revoked`, `expired` or `superseded`. |
| `photos` | see below | Station photos (#1017): an object with the keys below. See [Station photos](#station-photos). |

A value outside its range falls back to its default. The page reads the last five from `GET /api/antenna-claims/config`, so they need only a server restart.

The switches `enabled`, `detailsEnabled`, `autoApproveProven` and `autoApproveDetails` are read by their exact spelling, like the other opt-in gates: `DetailsEnabled`, `AutoApproveDetails`, or a top-level `AntennaClaims`, is ignored and logged, even after a canonical `false`. The page learns from the same route whether to show the station form (`detailsEnabled`); the route and the admin list also report `autoApproveDetails`.

### Station details

With `detailsEnabled`, a claim can carry station details next to the height, under one code. Owners follow [Station details](antenna-height-claims.md#station-details). What an operator needs to know:

- **Review.** An administrator approves or rejects the whole claim in the admin queue. A claim that sets details is never approved by `autoApproveProven`, because the public contact is free text. A claim that only removes the height or the details takes effect at once after its advert.
- **Auto-approval of details (opt-in).** With `autoApproveDetails` (and `detailsEnabled`), a proven claim that sets details is approved at its advert, without an administrator, all fields included. A flagged claim (a height far from the surface estimate, or a gain outside 0–15 dBi) still waits, whole. A free-text hardware model under `other` is not a flag (#1018, 2026-12-03): it is approved with the other fields. The admin queue lists these claims as approved by `auto`, and an administrator can revoke them as usual. Claims proven before the switch was turned on stay in the queue. Changing the switch needs an ingestor restart.

  > **Only photos reviewed.** An operator who wants only station photos to wait for an administrator on the advert-claim path too, as on the owner-link path (#1018), sets both `autoApproveProven` and `autoApproveDetails` to `true` (with `detailsEnabled`). Both are off by default.

  > **Warning:** with `autoApproveDetails` on, the public contact (`contactPublic`) is free text that anyone who controls a node can publish on that node's page without review. Revoking the claim is the only remedy.

  The two switches are independent: `autoApproveProven` covers claims without details, `autoApproveDetails` claims with them. For every unflagged claim to go through without an administrator, set both to `true`. `autoApproveDetails` alone still leaves height-only claims in the queue.
- **Public.** Antenna type, gain, power, installation and the optional public contact are served to everyone by `GET /api/nodes/{pubkey}/station` and shown on the node page. They are not in node cards, link previews, share images, `/api/nodes` or exports, and path profiles do not use them yet.
- **Admin only.** The administrator contact is stored in its own table and read only by the admin queue (`GET /api/admin/antenna-claims`), for proven and approved claims. It is in no public response and is never logged.
- **Deletion.** Both contacts are deleted when the details are removed, replaced, rejected, revoked or expired, and when retention deletes the claim. See the [owner guide](antenna-height-claims.md#when-the-details-are-deleted).
- **Stale.** Details are not served once the node has moved more than `staleMoveM` from where they were proven. Portable stations too.
- **Fixed limits.** The gain range (−5 to 20 dBi in 0.1 steps, with review outside 0–15 dBi) and the contact length (32 characters) are fixed in code and enforced by the database. They are not configurable.
- **Backups and logical deletion.** `GET /api/backup` and `scripts/backup-sqlite.sh` copy the whole database, contacts included, while they exist. See [Deployment → Owner contacts in backups](../deployment.md#owner-contacts-in-backups).

An approved height ranks below a per-node height in `radio.antennaHeightsM` and above the surface estimate and the role heights in `radio.antennaHeightsM`. In full, a profile takes the first of: the request (a typed height or a link), the operator's height for the node, the owner's approved height, the surface estimate (only where it is above the role height), the operator's height for the role, the built-in role default. A height a viewer types or opens from a link still wins for that viewer, and each viewer can turn **Prefer owner heights** off in the customizer (see [Customization](customization.md#terrain-profile-display-tab)).

### Station photos

With `detailsEnabled`, an owner can add a photo of the installation (the mast, the antenna, the view) to a claim that sets station details. Owners follow [Station photos](antenna-height-claims.md#station-photos). The keys live in `antennaClaims.photos`; the server and the ingestor read them, and a change needs a restart of both. They are operator settings, not customizer settings.

| Field | Default | Description |
|-------|---------|-------------|
| `photos.enabled` | `true` | On once `detailsEnabled` is (and `enabled` with a strong `apiKey`). Only a canonical `false` turns it off; `Enabled` is ignored and logged like the other gates. Off, uploads and approvals are refused, no photo is shown, and an administrator can still reject (delete) photos. |
| `photos.maxApprovedPerNode` | `8` | Approved photos shown per node. Approving one more deletes the oldest approved photo that is not the node's primary photo; with `1`, the new photo replaces the primary. At most 10. |
| `photos.maxPendingPerNode` | `5` | Photos waiting for review per node. Each is reviewed on its own; a new upload adds one and never replaces one. An upload over it is refused with "this node already has N photos waiting for review". At most 10. |
| `photos.maxPending` | `32` | Photos waiting for review, over all nodes, each node's own included. At most 1024. |
| `photos.maxStoreMiB` | `512` | Stored photo bytes in all (both files of every photo). An upload over it is refused with "photo storage is full". |
| `photos.maxUploadMiB` | `8` | The largest upload accepted. At most 16. |
| `photos.maxMegapixels` | `16` | The most pixels an upload may have; each side is also at most 8192 px. Checked from the header before any decoding, together with the memory the decode needs (4 bytes per allowed pixel), so a large progressive or RGB-coded JPEG can be refused below the cap with "save it as a baseline JPEG or smaller". At most 16. |
| `photos.uploadsPerHourPerIP` | `10` | Uploads per client and hour; an upload refused before it is decoded (wrong type, too large, too many pixels) is refunded, one refused after decoding is not. Behind a reverse proxy it needs `webSocket.trustedProxies`. |
| `photos.uploadWindowDays` | `7` | How long after the claim's proof the owner may add photos, and how long a photo may wait for review: one still waiting after this long is deleted. At most 90. |
| `photos.autoApproveVerified` | `false` | Shows an upload by a signed-in owner with a **verified** link at once, without review (#1304). Only a canonical `true` turns it on; `AutoApproveVerified` is ignored and logged like the other gates. See **Auto-approve** below. |

A value outside its range falls back to its default.

- **Never automatic by default.** Every photo waits for an administrator, whatever `autoApproveProven` and `autoApproveDetails` say, unless `photos.autoApproveVerified` is on (see **Auto-approve**). The admin queue lists photos (`GET /api/admin/antenna-claims/photos`) and serves each one for review with the API key. A photo can be approved only once its claim is approved. Photos of hidden nodes are left out of the list and cannot be approved, but an administrator can still open one and reject it by its id. Reject anything that shows people or faces, house numbers, number plates, screens, or text other than the equipment.
- **Auto-approve (`photos.autoApproveVerified`, off by default).** With it on, the ingestor approves an upload at once, marked as auto-approved, only when all of these hold: it came from a signed-in owner with an active **verified** link to the node (`POST /api/account/nodes/{pubkey}/photo`; uploads with a claim's request id and self-reported owners still wait); the node's station details are in force; neither the node nor any companion of the owner's account is in `nodeBlacklist`; the link is not on probation (`accounts.probationHours`) and has no open objection; and fewer than `maxApprovedPerNode` photos of the node were auto-approved in the last 24 hours (a removed or replaced photo still counts). Otherwise the photo waits for review as usual. Every cap above applies first, and the photo is placed (and at the cap another evicted) exactly as an administrator's approval would. The ingestor logs a warning at startup while the switch is on. Administrators find these photos with `GET /api/admin/antenna-claims/photos?auto=1` (newest approval first) and take one down with the normal reject. An auto-approved photo is served with `Cache-Control: public, max-age=86400` instead of the one-year immutable cache, so a removed one leaves caches within a day. Only `nodeBlacklist` is checked: a node hidden only by a `hiddenNamePrefixes` prefix is not excluded. Its auto-approved photo is not served while the node is hidden and is left out of `?auto=1`, but it is shown without review once the node is no longer hidden; an administrator can still reject it by its id. **The operator publishes images nobody reviewed:** turn it on only if that is acceptable for your site.
- **No metadata.** The server decodes the upload and encodes a new JPEG (at most 1600 px on the long edge and a 480 px thumbnail, together at most 1 MiB), turned upright from the EXIF orientation. EXIF, XMP, GPS, ICC profiles and comments are not copied. The raw upload is never written to disk. At most two uploads are decoded at once; a third gets 503 with `Retry-After`.
- **Where the files are.** In `station-photos/` next to the database. The server writes only to `station-photos/inbox/`; the ingestor checks each photo again, moves it into `station-photos/<id>/`, and owns every deletion. Directories are `0700` and files `0600`.
- **Primary photo.** The approved photos of a node have an order, and the first is the node's primary photo: the one `coverPhotoId` names, which the Map popup and the share card show. A newly approved photo goes last. On the upgrade to several photos per node (#1304), the newest approved photo of each node becomes its primary, so the shown photo does not change.
- **Deletion.** A photo is deleted, row and files, when an administrator rejects it, when a newer approved photo replaces it (at `maxApprovedPerNode` the oldest approved photo goes, never the primary unless the cap is 1), and when its claim is rejected, revoked, has its details removed or replaced (unless the new claim keeps the photos, `"photo": "keep"`), or is deleted by retention. At every retention run the ingestor also removes photos that waited for review longer than `uploadWindowDays`, files without a row, rows without files, and uploads that waited in the inbox more than 24 hours.
- **Public.** An approved photo is served at `GET /api/nodes/{pubkey}/photo/{id}.jpg` with a one-year immutable cache (an auto-approved photo with a one-day cache, see **Auto-approve**), only while the claim's details are shown. It is not in node cards, link previews, `/api/nodes` or exports. Because browsers and CDNs may keep a served photo, a rejection removes it from this site, not from caches that already hold it.
- **Backups.** `GET /api/backup` and `scripts/backup-sqlite.sh` copy only the database. Back up `station-photos/` together with it (a volume backup of the data directory has both). After restoring only the database, the ingestor removes the rows whose files are missing and the owners upload again. See [Deployment → Station photos in backups](../deployment.md#station-photos-in-backups).

## Owner accounts

`accounts` lets an owner sign in with their companion radio and keep **My Mesh** on every device (#1018 M1). There is no password and no e-mail: the owner gets a 6-character code on `#/account`, puts it in the companion's name and sends a **flood** advert; a new advert with a valid signature from that companion proves the sign-in. Only a companion (an `ADV_TYPE_CHAT` advert) can sign in; a repeater, room or sensor cannot. A blacklisted key is refused like an unknown node; a node hidden only by a `hiddenNamePrefixes` prefix may sign in. A companion is never added to an account while its key is in `nodeBlacklist` (#1129): the ingestor reads `nodeBlacklist` too and refuses the add when its proof arrives, so a key blacklisted after its add code was issued is not added. Restart both after changing `nodeBlacklist`. Owners follow [Your owner account](owner-account.md). The server and the ingestor read the same block; changing it requires a restart of both.

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `false` | Opens sign-in. Only takes effect with a strong `apiKey` (16+ characters, not a placeholder). Read by its exact spelling. With it on, the ingestor creates the session key file at its start. |
| `sessionDays` | `30` | How long a session lasts. It is renewed on use once it is a day old. Never more than `sessionMaxDays`; a larger value is clamped to it. |
| `sessionMaxDays` | `90` | The cap: no session lasts longer than this after the sign-in, renewed or not. It can be lowered but never raised: a value above 90 is clamped to 90 (owner decision 3, a 90-day hard cap). |
| `loginCodeMinutes` | `15` | A sign-in code's lifetime. At most 60. |
| `maxMyNodes` | `200` | Nodes on one account's list. At most 1000. |
| `maxFavorites` | `200` | Favorites one account can keep (#342), counted only for an account that turned on **Keep my favorites on my account**. At most 1000. |
| `maxSuccessions` | `50` | Records "this new node replaces my old one" one account can keep (#1340). Only the account sees them. At most 200. |
| `loginsPerHour` | `120` | Global sliding window on new sign-ins. This is the limit that holds in the shipped Docker setup, where per-client limits cannot tell clients apart. |
| `loginsPerMinutePerIP` | `2` | Per-client limit on new sign-ins. Only enforced when `webSocket.trustedProxies` names your reverse proxy. |
| `writesPerHour` | `600` | Global sliding window on account changes (the list and the display name). Sign out everywhere and delete account are never counted, so an owner can always end a stolen session. |
| `writesPerHourPerAccount` | `120` | The same window for one account, so one session cannot spend the global window for everyone. Sign out everywhere and delete account are not counted here either. |
| `maxPendingLogins` | `512` | Unproven sign-ins over all companions. A sign-in over the limit is refused; it never evicts another. |
| `maxPendingPerKey` | `8` | Unproven sign-ins per companion. |
| `maxQueuedRequests` | `256` | Requests waiting for the ingestor in `account-requests/` next to the database. |
| `inactiveMonths` | `24` | Accounts without a sign-in for this long are deleted with their list (owner decision 9). At most 120. A passkey sign-in and a companion signature sign-in count: the server queues a `signin-touch` to the ingestor at most once per account per day (for a companion signature, once per companion per day). |
| `maxOwnersPerNode` | `5` | Owners one repeater or room server can have (#1018 M2a), verified and self-reported together. A new owner never removes a verified one: at the cap a verified proof replaces the newest self-reported owner, or is refused when there is none. At most 20. |
| `objectionDays` | `30` | How long after a new owner joins a node its earlier verified owners can object to the administrator. At most 365. |
| `maxNodesPerCode` | `20` | Nodes one link code covers. It is also how many link codes one account can have waiting for adverts. At most 50. |
| `maxLinkedNodes` | `200` | Nodes one account owns, with its waiting link codes. At most 1000. |
| `linkCodesPerHourPerAccount` | `30` | Link codes one account can ask for per hour. Leaving a node is never counted. |
| `newOwnersPerNodePerDay` | `3` | Owners one node can gain in 24 hours; a proof over it is refused, so nobody fills the cap with fresh companions in one go. At most 20. |
| `probationHours` | `0` (off) | Station data through links (#1018 M2d): when set above `0` (e.g. `72`), a new co-owner's station edits wait for the administrator instead of applying at once for this many hours after joining a node that already had an owner. It protects the owners who were there first. Off by default, to keep it easy for owners. At most 720. Without probation or an objection, an owner's edit applies at once, the public contact and a hardware model typed in by hand included; only station photos wait for the administrator. |
| `maxIdentities` | `5` | Companions one account can have (#1129): home, work, pocket. Any of them signs in to the same account. A companion is added only with a fresh proof from it while signed in, and one that already has its own account is refused (no merging). At most 20. |
| `companionSignIn` | `{ "enabled": false }` | Companion signature sign-in over Bluetooth or USB (#1170 M2). `companionSignIn.enabled` turns it on; off by default. It also needs a valid `branding.publicBaseUrl`: without one it stays off. Only a companion already on an account (proven once by the code in its name) and not blacklisted can sign in this way; it never creates an account. Read by the server only. A candidate for the customizer later. |
| `oneClickVerified` | `{ "enabled": false, "waitSeconds": 180 }` | Verified one-click link over Bluetooth or USB (#1154). `oneClickVerified.enabled` (read by its exact spelling) turns it on; off by default. After the owner's admin login to a repeater or room server through their companion, the page puts the link code in the node's name with the admin CLI, sends one advert and waits up to `waitSeconds` for an observer to hear it, then restores the node's name. The proof is the same signed advert as the manual method, so the link is verified; the admin password never leaves the browser. `waitSeconds` is 60 to 900; a value out of that range, or none, is 180. A value of the wrong JSON type (for example `"enabled": "true"` or `"waitSeconds": "300"`) stops the server and the ingestor at start, naming the field. Only the server uses it; the ingestor decodes the same section, so a wrong type stops both. A candidate for the customizer later. |
| `passkeys` | `{"enabled": false}` | Passkeys (#1170 M1). `passkeys.enabled` (read by its exact spelling) lets a signed-in owner add up to 10 passkeys to the account (**Login methods** on `#/account`) and then sign in with Face ID, a fingerprint or the device PIN, with no rename and no advert. Creating an account and adding a companion still need the on-air proof, and repeating it is the recovery for a lost passkey. It needs `branding.publicBaseUrl`: its host is the WebAuthn relying party id and its `scheme://host[:port]` the only accepted origin. Without it passkeys stay off and the log says so. Changing the host makes every stored passkey unusable. |

A value outside its range falls back to its default, except `sessionDays` and `sessionMaxDays`, which are clamped to the 90-day cap, and `probationHours`, where `0` (the default) means off.

**The session.** The cookie is `__Host-mv_session`: `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`. Browsers drop a `Secure` cookie on plain `http://` (except `localhost`), so serve the site over HTTPS. Every change (`POST`, `DELETE`) must come from the site itself: a missing or foreign `Origin` is refused with 403. Behind a proxy that rewrites `Host`, pass `X-Forwarded-Host`.

**The key file.** The ingestor creates `account-session.key` (32 random bytes, mode 0600) next to the database. The server only reads it and refuses one that other users can read. It is never logged or served, and `GET /api/backup` does not include it (the backup is the database alone). Replacing it and restarting both processes signs every account out. Until it exists, `GET /api/account/config` reports `available: false` and sign-in answers 503.

**What is stored.** `accounts` (a random account id, an optional display name, whether the owner chose to show that name on the public owner list (#1186, off by default), the session generation, the first and last sign-in times, and whether the owner turned on **Keep my favorites on my account** (#342, off by default)), `account_identities` (#1129: the account's companions, each with a random id, its public key, an optional label and when it was added and last signed in), `account_proofs` (one row per sign-in or link code, deleted a day after it ran out) `account_my_nodes` (the list) and `account_favorites` (#342: the public key of each node the owner starred and when, kept only while that switch is on; turning it off, deleting the account and the 24-month inactivity rule delete them). No IP address or user agent. The companion key is never served publicly; the account itself sees its first 8 characters.

**Node links (#1018 M2a).** An owner links a repeater or room server from `#/account?tab=links`: one code covers up to `maxNodesPerCode` nodes, and each node is proven by its own advert carrying the code, exactly as a sign-in is (a new, signature-valid advert that is newer than the last one applied for the node, so a late copy of an old advert never proves anything). A code lives 24 hours; each node can have at most 4 waiting codes, all accounts together. `account_node_links` holds the links (who, which node, when, the proof advert's hash, and when and why a link ended), `account_notices` the notices to the other owners (at most 200 per account, deleted after 180 days) and `link_objections` the objections (the note is shown to the administrator only). Ended links and decided objections are kept 180 days for the administrator. The public node page shows "N verified owners" only after one of them opted in, and never who they are. The administrator's view is **Tools → Node Owners** (`GET /api/admin/account-links`, `X-API-Key`): each link with the account id, the display name and the full keys of the account's companions, and the open objections, with **Remove** and **Uphold** / **Dismiss**.

**Sign-in with Bluetooth or USB (#1170 M2, replacing #1018 M1b).** With `companionSignIn.enabled` on, in Chrome, Edge and Brave an owner whose companion is **already on an account** can sign in without renaming: the browser asks for a challenge (`POST /api/account/login/challenge`), reads the companion's key over Web Bluetooth or Web Serial, has the companion sign the challenge with its own key (`CMD_SIGN_START` / `CMD_SIGN_DATA` / `CMD_SIGN_FINISH`, companion firmware v1.4.0 or newer) and sends the key and the signature back (`POST /api/account/login/signed`). The server checks the ed25519 signature and that the companion is on an account and not blacklisted, then sets the same session cookie as a code sign-in. The server writes nothing itself (#1283): the only thing it queues is the `signin-touch` described at the end of this paragraph, at most one per companion per day, and a refused sign-in queues nothing. An unknown companion, a blacklisted one and a bad signature all get the same answer; a companion that is on no account yet proves itself once with the code in its name. The challenge is ASCII text: the fixed prefix `CoreScope-login-v1`, the host of `branding.publicBaseUrl` (never taken from a request header), a 128-bit random nonce and the expiry, one per line. It is kept in the server's memory only, works once and for 2 minutes (fixed), and is forgotten on a restart. A challenge is charged to `loginsPerHour` and `loginsPerMinutePerIP` like a code; at most `maxPendingLogins` challenges are live at once. With the setting off, both routes answer 404. **`branding.publicBaseUrl` is required.** Without a valid one, signing in and adding a companion by signature are off (their routes answer 404, and the server logs a warning at startup), because `Host` and `Origin` are chosen by the client and cannot bind a challenge to this site. **The site must also be opened at the `publicBaseUrl` host** (the same name and port as in the address bar; a default `:443` or `:80` may be left out of either): the challenge names that host and the browser refuses to sign a challenge for another one. Opening the site by IP address or under another name makes the sign-in fail with the host-mismatch message; passkeys have the same rule. The code in the name keeps working. Adding another companion by signature (#1129) works the same way while signed in, with the prefix `CoreScope-addid-v1` and the companion's key in the challenge; that companion must have been heard on air (a known companion) and must not be blacklisted. If your reverse proxy sends a `Permissions-Policy` header, it must allow `bluetooth` and `serial` for the site itself, or the buttons do nothing. One limit to know before you switch it on: the host binding stops a signature made for one site from being replayed on another, but not a live relay. A companion signs whatever it is given, so a hostile page that gets an owner to connect their companion to it through the browser's own device picker could fetch a challenge from this site and have it signed. A signature sign-in keeps the account's last sign-in fresh like a passkey sign-in does (a `signin-touch` queued to the ingestor at most once per companion per day), so it counts for `inactiveMonths`, and the same touch moves that companion's own "Last sign-in" on `#/account`.

**Passkeys (#1170 M1).** With `passkeys.enabled`, the account page gets **Login methods**: each companion's on-air proof, and the account's passkeys with their names and when they were created and last used. An owner adds a passkey only while signed in, and removing one ends every session of the account, like removing a companion. **Sign in with passkey** on `#/account` mints the same session as any other sign-in. It names the account's oldest companion that is not blacklisted, and an account whose companions are all blacklisted cannot sign in with a passkey either. The server runs both WebAuthn ceremonies itself with `github.com/go-webauthn/webauthn`: user verification is required, attestation is `none`, the authenticator's relying party id must be the host of `branding.publicBaseUrl` (checked byte for byte), and the browser's origin must be its scheme and host (the library compares them case-insensitively, treats a default port `:443` or `:80` as absent and ignores any path), and each challenge lives in the server's memory for 2 minutes and works once. Like the other writes, a new passkey is stored by the ingestor in `account_passkeys`: the credential id, the COSE public key, the sign counter, the backup flags, a random user handle (never the account id or a key), its name and when it was created and last used. A sign-in writes nothing, except that the server queues one update per passkey per day (last used and the counter) and, at most once per account per day, the account's last sign-in (so an account that only uses passkeys is not deleted as inactive). A refused sign-in queues neither. Passkey sign-in options are charged to `loginsPerMinutePerIP` and to their own hourly window of `loginsPerHour` size, not to the window the code and companion sign-ins share: they only hold a challenge in memory (at most `maxPendingLogins`), so a script that spends them blocks passkey sign-ins for up to an hour but never the companion. Adding one is charged to `writesPerHour` and `writesPerHourPerAccount`. The passkey's provider (for example the platform's password manager) learns that an account on this site exists, and stores the passkey under the name "`siteName` account, added `<date>`" (never the account's display name or a companion's name); a password manager of the owner's own choice or a hardware security key avoids that. The page says so next to the button.

**Customizer.** None of these are visitor preferences; they stay operator settings in `config.json` (rule 8: a later milestone may expose display-only values).

## Gateway downlink

`gateway` lets a signed-in owner send a ready-made packet to a node they own, through an observer that offers downlink on a node they also own (`siteAdminAccounts` below is the exception): **Ping** and **Guest status** on the node page, and optional background telemetry. It is off unless `gateway.enabled` is `true` **and** owner accounts are on. The server and the ingestor read the same block; restart both after a change. The full design is in [the gateway downlink spec](../specs/gateway-downlink.md), and [Deployment](../deployment.md) covers the broker.

> **Warning:** the broker of each source in `gateway.sources` must let no one but CoreScope publish to `meshcore/downlink/+`. An observer sends what arrives there. Never name a source on the bundled Mosquitto, which lets any client publish.

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `false` | Turns the gateway on. Read by its exact spelling. |
| `sources` | `[]` | The `mqttSources` (by name) whose broker carries downlink. |
| `allowCompanions` | `[]` | When it lists companion public keys, the gateway is open only to the accounts of those companions; to every other account it looks off. A list of only invalid keys closes it to everyone. Meant for a test instance. |
| `siteAdminAccounts` | `[]` | Account ids of the site's admins. They may send Ping and Guest status to any repeater, through any observer that offers downlink, within the same limits. Never CLI, never through the admin console; the log marks each such send. |
| `allowCli` | `false` | Lets CLI commands through, only from the admin console and through the account's own observer. No effect without `adminConsole.listen`. Leave it off unless your owners need the console's commands. |
| `adminConsole.listen` | `""` | The admin console (`adminConsole`) gets its own address, for example `127.0.0.1:18092`. Never the site's own port. Empty: no console. |
| `adminConsole.origin` | `""` | The console's exact public address, a host name of its own under the host of `branding.publicBaseUrl` (which must be set), with the same scheme. Never change it once admin keys exist. |
| `adminConsole.sessionHours` | `8` | How long a console sign-in lasts. At most 24. |
| `adminIdleMinutes` | `10` | How long an unlocked admin key stays unlocked without a command. 1 to 60. |
| `removeWaitSeconds` | `6` | How long the console waits after its last permission change before it reads the access list again. 5 to 60. |
| `adminKeysMax` | `20` | Console keys kept per account and node. At most 100. |
| `accountPerHour` | `60` | Commands per account per hour. At most 600. |
| `accountBurst` | `10` | Commands one account may send in a burst. At most 100. |
| `cliPerHour` | `30` | CLI commands per account per hour, on top of `accountPerHour`. At most 600. |
| `floodLoginMinutes` | `10` | One flood login per account and node in this many minutes. 1 to 1440. |
| `instancePerHour` | `600` | Commands for the whole site per hour. At most 10000. |
| `observerSpacingSeconds` | `3` | Least time between two commands through one observer. 1 to 600. |
| `observerFreshMinutes` | `15` | An observer is offered only while its last downlink status is this recent. 1 to 1440. |
| `logDays` | `30` | Days the command log is kept. It holds who sent what kind of command to which node through which observer and how it went, never the payload. 1 to 3650. |
| `maxHops` | `1` | Most repeaters between the observer and the node, 0 to 4. `0` sends direct only. |
| `ownRouteNeedsEvidence` | `false` | When `true`, an owner's own route is taken only when each of its links has evidence, as an offered route's links do. |

**Background telemetry** (`gateway.telemetry`) is off unless `gateway.telemetry.enabled` is `true` and the gateway is on. A verified owner turns it on for a repeater on its node page and grants the site's telemetry key read access on the repeater. Only routes through the owner's own observers are offered; if they stop owning that observer, collecting pauses until they link it again. The ingestor asks the repeater for its status and sensors on a timer, and the readings are shown in the node page's **Telemetry** section for everyone. The ingestor makes the key `gateway-telemetry.key` next to the database on its first start; keep it with the database's backups.

| Field | Default | Description |
|-------|---------|-------------|
| `telemetry.enabled` | `false` | Turns background telemetry on. Read by its exact spelling. |
| `telemetry.intervalMinutes` | `60` | Time between two requests to one repeater. At least 15 (a smaller value counts as 15), at most 10080. |
| `telemetry.status` | `true` | Each turn asks for the status (battery, airtime, noise floor, packets). With `false` every turn asks the sensors. |
| `telemetry.sensorsHours` | `3` | With the status on, the sensors are asked every this many hours. 1 to 168. |
| `telemetry.dailyHours` | `24` | How often the firmware version, the neighbours and the clock are asked. 1 to 168. |
| `telemetry.retentionDays` | `3650` | Days readings are kept. A larger value is cut to 3650. About 3.7 MB a year per repeater at the defaults. |
| `telemetry.instancePerHour` | `200` | Telemetry requests for the whole site per hour, apart from the owners' limits. At most 10000. |
| `telemetry.observerPerHour` | `20` | Telemetry requests per observer per hour. At most 600. |
| `telemetry.backoffAfter` | `3` | Unanswered requests in a row before a repeater is asked less often. At most 100. |
| `telemetry.backoffHours` | `6` | Then, hours between two requests. At most 168, and never shorter than `intervalMinutes`. |
| `telemetry.switchHours` | `24` | With the owner's automatic switch on, the least time between two moves to another route. 1 to 168. |
| `telemetry.adminCanHide` | `false` | Lets the admin hide a repeater's graphs from its public node page (**Tools › Node Owners › Telemetry**). Its verified owners still see them. |
| `telemetry.sharedScouts` | `true` | Lets a repeater's owner ask for telemetry through a Scout another account owns. The repeater is asked through it only once a verified owner of that Scout approves it, and any of them can stop it again. `false` closes every Scout to all but its own owners. |
| `telemetry.sharedPerHour` | `10` | How many of a Scout's `observerPerHour` requests an hour other owners' approved repeaters may use together, answers by flood, PATHs and the daily asks included. The Scout's own owners' repeaters go first. Each Scout's owners can set their own value (0 up to `observerPerHour`, or back to this default); the smaller of that value, or this default, and `observerPerHour` is used. 0 to 600. |

**Scout updates** (`gateway.updates`) are off unless `gateway.updates.enabled` is `true` and the gateway is on. The site's operator (**Tools › Node Owners › Scout updates**, with the API key) or a site admin (on the Scout's node page) can then ask one Scout at a time to update its firmware. The Scout installs what its own `ota update` would: CoreScope names no build, channel or address. CoreScope logs each request and shows what became of it.

| Field | Default | Description |
|-------|---------|-------------|
| `updates.enabled` | `false` | Turns Scout updates on. Read by its exact spelling. It also needs the gateway on. |
| `updates.perScoutHours` | `6` | At most one update a Scout answered `started` in this many hours; an answer that started nothing does not count. 1 to 168. |
| `updates.confirmMinutes` | `12` | How long a new build counts as updated, not confirmed, from its first status. 1 to 60. A window shorter than the time in which a new build may still go back to the old one can count an update as updated too early, so use less than the default only on a test bench. |
| `updates.noNewVersionMinutes` | `30` | An update with no outcome this long after `started` is "no new version seen". 15 to 60. |

In all three tables a value out of range is the default, except `retentionDays` and `intervalMinutes`, as their rows say.

## Recommended advert settings

`nodes.recommendedAdverts` adds a check to the **My Mesh** card and the **Full health** page of a repeater or room server: does its observed advert interval follow the recommended settings (#1076)? Only the admin sets the recommendation, here; there is no customizer setting.

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `false` | Turns the check on. Read by its exact spelling. |
| `zeroHopIntervalMinutes` | `240` | Recommended `advert.interval`: `0` (off) or 60–240, even (an odd value is rounded down, as the firmware stores minutes / 2). |
| `floodIntervalHours` | `47` | Recommended `flood.advert.interval` as one value: `0` (off) or 3–168 whole hours. |
| `floodIntervalMinHours`, `floodIntervalMaxHours` | — | Recommended `flood.advert.interval` as a range (#1130), e.g. `47` and `84`. Both are needed, both whole hours in 3–168, min ≤ max. `0` (off) exists only as `floodIntervalHours`. |
| `minObservations` | `3` | Fewest adverts of a class the check uses, 3–20. |
| `tolerancePercent` | `10` | How much shorter than recommended an observed interval may be and still not count as a deviation, 0–50. |
| `sourceName`, `sourceUrl` | this server's admin, no link | Who the recommendation is credited to, and an absolute http(s) link or `""`. |
| `zeroHopAllowOff` | `false` | With `true`, zero-hop adverts off are fine too: the card says "off or every 240 min" (#1773). No effect while `zeroHopIntervalMinutes` is `0`; the server logs a note. |
| `zeroHopSourceName`, `zeroHopSourceUrl` | `""` (the shared source) | Who the zero-hop recommendation is credited to, and its absolute http(s) link or `""` (no link). A name without a link is shown as text, never with the shared link. A link without a name is ignored with a warning. |

```json
"nodes": {
  "recommendedAdverts": {
    "enabled": true,
    "zeroHopIntervalMinutes": 240,
    "floodIntervalMinHours": 47,
    "floodIntervalMaxHours": 84
  }
}
```

- **Single value or range.** `floodIntervalHours` alone means min = max, so existing configs are unchanged. With both forms set, the range wins and the server logs a warning. An unusable range (one bound missing, out of 3–168, `0`, or min above max) is ignored with a warning, and `floodIntervalHours` (or its default) applies.
- **What the check can claim.** Missed receptions make an observed interval look longer, never shorter. A flood interval clearly shorter than the minimum (more than `tolerancePercent` shorter, with at least `minObservations` adverts) is a deviation, e.g. "Flood advert about every 23 h (observed) — more often than recommended", with the fix `set flood.advert.interval 47`: the minimum, the smallest change that brings the node into the range. Inside the range, and longer than the maximum, it says only "not in conflict with the recommendation": a longer interval cannot be proven. With min = max the text is the single-value one, e.g. "every 47 h".
- **Zero-hop** is one value, `0` (off) or an interval. With `zeroHopAllowOff`, both off and that interval are fine. No zero-hop advert heard is then "not in conflict", so a node with zero-hop off and flood in order says "no deviation observed". A zero-hop interval clearly shorter than recommended is still a deviation, with the fix `set advert.interval 240`. A few adverts with no regular interval stay unknown: a boot or a manual `advert.zerohop` also sends one.
- A bad value logs a warning and takes its default. Changing the block needs a server restart.

## Map defaults

```json
"mapDefaults": {
  "center": [37.45, -122.0],
  "zoom": 9
}
```

Initial map center and zoom level.

### Predicted reach and path profile

`radio.sensitivityDbm` defaults to **−125 dBm** (accepted range: −150 to
−80 dBm). It assumes about −115 dBm of noise at the receiver plus the
−10 dB SNR threshold at SF8. This is a starting point for the model,
not a measurement of a particular receiver. An explicit setting keeps
its value. The setting is shared by Predicted reach and the path profile's
link margin; `map.coverage.environmentLossDb` still defaults to 25 dB.

## Regions

```json
"regions": {
  "SJC": "San Jose, US",
  "SFO": "San Francisco, US"
}
```

Named regions for the region filter dropdown. The `defaultRegion` field in older configurations does nothing; the start-up log names it.

## Cache TTL

All values in seconds. Controls how long the server caches API responses:

```json
"cacheTTL": {
  "stats": 10,
  "nodeList": 90,
  "nodeDetail": 300,
  "analyticsRF": 1800
}
```

Lower values = fresher data but more server load.

## List limits

`listLimits` caps how many rows one API answer may return, for the site's own pages and for any other client. Lower them on a small machine; raise them for a large mesh. A value of `0` or below is the default.

| Field | Default | Description |
|-------|---------|-------------|
| `listLimits.packetsMax` | `10000` | Most packets one packet list answer returns. |
| `listLimits.nodesMax` | `2000` | Most nodes one node list answer returns. |
| `listLimits.analyticsMax` | `200` | Most rows one analytics list returns. |
| `listLimits.channelMessagesMax` | `500` | Most messages one channel answer returns. |
| `listLimits.bulkHealthMax` | `200` | Most nodes one bulk health answer returns. Kept apart from `nodesMax`, since each row costs much more. |
| `listLimits.expandedObservationsMax` | `20000` | Most observations a client may ask for with `maxObservations` on a packet list with `expand=observations`. It applies only to requests that send `maxObservations`. |

Restart the server after changing them.

## Packet store

| Field | Default | Description |
|-------|---------|-------------|
| `packetStore.maxMemoryMB` | `1024` | Maximum RAM for in-memory packet store |
| `packetStore.retentionHours` | `0` | Only load packets younger than N hours on startup and keep them in memory. **Set this on any instance with a large DB.** `0` = unlimited (loads full DB history — causes OOM on cold start when the DB has hundreds of thousands of paths). Recommended: same as `retention.packetDays × 24` (e.g. `168` for 7 days). |

> **Warning:** Leaving `retentionHours` at `0` on a large database will cause the server to OOM-kill itself on every cold start. The full packet history is loaded into memory at startup, with its per-packet indexes.

### Packet history from the database

A packet list whose `since`/`until` reaches further back than memory is read from the database. These reads can take seconds on a large database, so two limits apply:

| Field | Default | Description |
|-------|---------|-------------|
| `packetsSqlFallback.timeoutSeconds` | `8` | The database read is stopped after this many seconds (above 0, at most 60), and the answer comes from memory, marked `partial`. |
| `packetsSqlFallback.maxConcurrent` | `2` | At most this many such reads at once (1 or 2), so these reads never take more than two of the server's four database connections. Cold Reach reports have a limit of their own (two). A further request waits up to 1 second for a turn, then gets `429` with `Retry-After`. |

The Packets page asks for at most 24 hours (3 hours on a phone). While memory holds that, it never reaches either limit; with less in memory (a low `retentionHours`, the first hours after a hot start, or a low `maxMemoryMB`) it can. Invalid values use the defaults. Restart the server after changing them.

## Timestamps

| Field | Default | Description |
|-------|---------|-------------|
| `timestamps.defaultMode` | `"ago"` | Display mode: `"ago"` (relative) or `"absolute"` |
| `timestamps.timezone` | `"local"` | `"local"` or `"utc"` |
| `timestamps.formatPreset` | `"iso"` | Date format preset |

## Live map

| Field | Default | Description |
|-------|---------|-------------|
| `liveMap.propagationBufferMs` | `5000` | How long to buffer observations before animating |

### Seasonal overlay

Santa and snow on the Live map. **Off by default**: with `live.seasonal.enabled`
not `true`, Live creates nothing at all for any viewer (no toggle, canvas or
animation). With it on, each effect has its own switch, and an effect that is
on gets a toggle in Live's options (**Santa**, **Snow**) that each viewer can
turn off; under reduced motion both show off and disabled. Their colours are in
Customize → Theme → *Live seasonal: Santa and snow*.

| Field | Default | Description |
|-------|---------|-------------|
| `live.seasonal.enabled` | `false` | Master switch for the whole overlay |
| `live.seasonal.santa.enabled` | `true` | Santa, under the master switch: when a packet takes a long hop (a resolved link between two consecutive known positions), a small sleigh follows that packet along its route, leg by leg in step with it. One at a time |
| `live.seasonal.santa.minGapMinutes` | `10` | Least time between two flights, 0.5 to 120 (fractions allowed). This sets how often Santa comes: on busy Danish traffic with `minHopKm` 100, 5 min is about 8-10 flights an hour, 10 about 4, 15 about 3, 30 about 2 |
| `live.seasonal.santa.minHopKm` | `100` | What counts as a long hop, 20 to 1000 km. Lower makes more packets qualify; the gap still caps the rate |
| `live.seasonal.snow.enabled` | `false` | Snow, under the master switch: snowfall over the map, under popups and tooltips |
| `live.seasonal.snow.mode` | `"activity"` | `"activity"` snows only from packets and stops completely when they stop; `"constant"` keeps a steady snowfall of `baseRate` plus the packet flakes. Any other value falls back to `"activity"` and logs one warning |
| `live.seasonal.snow.flakesPerPacket` | `2` | Flakes per packet, 0 to 10 (a whole number) |
| `live.seasonal.snow.baseRate` | `2` | Flakes a second in `"constant"` mode, 0 to 10 (not used in `"activity"`) |
| `live.seasonal.snow.maxFlakes` | `150` | Most flakes on screen, 20 to 400 (a whole number); a new flake past it is dropped |

A value outside its bounds is clamped to the nearest bound with one warning; a
value of the wrong type logs one warning and keeps the default; a fraction for
`flakesPerPacket` or `maxFlakes` is rounded with one warning. The keys are
case-sensitive. `minGapMinutes` and `minHopKm` directly under `live.seasonal`
(an earlier draft) are still read as `santa.*` with one warning, and the old
`from`/`to` keys are ignored with one warning.

## Moments

Off by default. The detection thresholds, the rate limit and the history size
are the operator's; a viewer only chooses how the cards look (Customize →
Display). Full reference, including every range, in [Live Moments](moments.md).

| Field | Default | Description |
|-------|---------|-------------|
| `moments.enabled` | `false` | Turn the detector, the `moment` WebSocket frames and `/api/moments` on |
| `moments.backOnlineHours` | `96` | Silence before a repeater counts as back online |
| `moments.recordWindowHours` | `24` | Rolling window for a record link |
| `moments.recordMinKm` | `5` | Shortest link that can be a record |
| `moments.busyWindowMinutes` | `10` | Window for the busiest repeater |
| `moments.busyMinRelays` | `20` | Least relays the busiest repeater needs |
| `moments.maxPerMinute` | `6` | Global rate limit (burst 3) |
| `moments.historySize` | `50` | Moments kept for `/api/moments` (in memory) |

## Growth milestones

`growth.events` puts dated markers, such as a news article about the mesh, on the **Growth** tab of Analytics, in the map's time machine and on monthly share cards. Each entry has a `date` (YYYY-MM-DD), a short `label` and an optional HTTPS `url`. Empty (the default): no markers. See [Growth milestones](../growth-events.md) for the rules and an example. Restart the server after changing it.

## Access log

An optional HTTP access log written by the server itself (#1283). Use it when no reverse proxy in front of CoreScope keeps one, for example a CDN that talks straight to the server port. It is **off by default**: with it off there is no file and no extra goroutine.

```json
"accessLog": {
  "enabled": true,
  "path": "",
  "maskIPv4Bits": 24,
  "maskIPv6Bits": 48,
  "maxSizeMB": 50,
  "keepDays": 14,
  "clientIPHeader": ""
}
```

| Key | Default | Meaning |
|-----|---------|---------|
| `enabled` | `false` | Turns the log on. Read by its exact spelling only. |
| `path` | `access.log` next to the database | The log file. |
| `maskIPv4Bits` | `24` | Leading bits of an IPv4 client address that are kept, 0-24. A v4-mapped IPv6 address counts as IPv4. |
| `maskIPv6Bits` | `48` | Leading bits of an IPv6 client address that are kept, 0-64. |
| `maxSizeMB` | `50` | The file rolls at this size, 1-1024, and in any case once a day. Rolled files are named `access.log.<UTC time>` and gzipped in the background. |
| `keepDays` | `14` | Rolled files are deleted this many days after they rolled, 1-366. Checked at startup, after every roll and hourly. Because the file also rolls daily, no line is kept much longer than `keepDays` plus one day. |
| `clientIPHeader` | empty | A header with the client address set by a CDN, such as `CF-Connecting-IP`. |

A value outside its range warns at startup and uses the default.

Each request is one JSON line:

```json
{"ts":"2026-12-11T09:15:02.123Z","ip":"203.0.113.0/24","method":"GET","host":"mesh.example","uri":"/api/nodes?limit=50","status":200,"bytes":5120,"dur_ms":3.412,"ua":"Mozilla/5.0 ...","referer":"https://mesh.example/","proto":"HTTP/1.1"}
```

A WebSocket upgrade has `"ws":true` and two lines. The first is written when the upgrade is answered, with status 101 or the refusal. The second has `"ws_event":"close"` and is written when the socket closes: `ts` is then the close time, `dur_ms` the connection's lifetime and `bytes` what the server sent over it.

**Client address.** The client is resolved exactly as for the per-IP limits: `X-Forwarded-For` is believed only from an address in `webSocket.trustedProxies`, and is walked from the right. `clientIPHeader` follows the same rule. It is believed only from a trusted proxy and ignored from anyone else, and it wins over `X-Forwarded-For` when it holds one valid address. When the header arrives as several lines, only the last one is read: a proxy that appends its line keeps the client's own lines before it. Behind a proxy that is not listed, every line shows the proxy's masked address.

**Privacy.**

- The address is masked before the line is encoded, so the full address never reaches the disk. The defaults keep a /24 for IPv4 and a /48 for IPv6. A 6to4 address (`2002::/16`) carries an IPv4 address in bits 16-47, so it keeps at most `16 + maskIPv4Bits` bits.
- Of the request headers only `Host`, `User-Agent` and `Referer` are written. `X-Forwarded-For` and `clientIPHeader` are read only to find the address, which is then masked. `Upgrade` is read only to set `ws`. `Cookie`, `Authorization` and `Sec-WebSocket-Key` are never read. Response headers and request and response bodies are never logged.
- The values of secret query keys are written as `REDACTED`, in `uri` and `referer` alike. These keys are `token`, `key`, `apikey`, `secret`, `password`, `sig` and `code`, plus any key ending in `token`, `apikey`, `secret` or `password`, such as `access_token`. Case, `-` and `_` are ignored. The userinfo of an absolute URL (`user:pass@`) is dropped from `uri` and `referer`. Request paths are kept as sent.
- The log is still personal data: a masked address, the user agent, and what was viewed when. Mention it in your privacy notice and keep `keepDays` as short as you need.

**Performance.** A request never waits for the disk. It hands a fixed-size entry to a queue of 8,192 entries. One writer goroutine masks, encodes and writes the lines through a buffer that is flushed every second. When the queue is full, the line is dropped rather than delay the request. After a write error, such as a full disk, the file is reopened for the next line, so the log recovers by itself. When the file cannot be renamed for a roll, lines keep going to the live file and the roll is retried later. WebSocket close lines of sockets still open at shutdown usually arrive after the log has closed and are counted as dropped. `/api/perf` shows `accessLog.written`, `dropped`, `lost`, `writeErrors`, `rotations` and `queued` while the log is on. Every line is counted once: `written` when it reached the file (so it trails by up to the one-second flush), `dropped` when the queue was full, `lost` when a write error such as a full disk discarded it. `writeErrors` counts failed file operations, not lines. Shutdown does not wait for a rolled file being gzipped; the gzip is abandoned and redone on the next start.

The log is a plain file. The server still never writes to SQLite.

## HTTPS

CoreScope itself serves plain HTTP. For HTTPS, put a reverse proxy in front of it; the Docker image has Caddy for that, which gets and renews the certificate by itself. See [TLS / HTTPS](../deployment.md#tls--https) in the deployment guide.

The `https` block (`https.cert` and `https.key`) in older configurations does nothing, and the start-up log names it. You can remove it.

## Geographic filtering

```json
"geo_filter": {
  "polygon": [[51.55, 3.80], [51.55, 5.90], [50.65, 5.90], [50.65, 3.80]],
  "bufferKm": 20
}
```

Restricts ingestion and API responses to nodes within the polygon plus a buffer margin. Remove the block to disable filtering. Nodes with no GPS fix always pass through.

Can also be configured live via the **🗺️ GeoFilter** tab in the Customizer (requires `apiKey`).

See [Geographic Filtering](geofilter.md) for the full guide.

## Peer node sources

```json
"propagation": {
  "peerNodeSources": [
    { "name": "peer", "url": "https://peer.example" }
  ]
}
```

Hops our own nodes cannot resolve may be resolved later against the node lists of other CoreScope instances (#1226). This setting is off by default: with no sources, the ingestor makes no request.

For each source, the ingestor fetches `<url>/api/nodes` once every 24 hours, plus up to 2 hours of jitter.
- It follows the endpoint's `limit`/`offset`/`nextOffset` paging with 500 nodes per page and a short pause between pages, about `nodes / 500 + 1` requests per source per day.
- It asks for the full public list with `geoFilter=0`, so a peer's own geo filter does not hide the cross-border nodes the fallback needs.
- It stores the result in the `peer_nodes` table and replaces each source's rows in one transaction.
- The request's `User-Agent` names CoreScope and this repository.

Limits:
- **Caps per run:** 20 MB of responses, 20,000 nodes, 200 pages, 30 s per page and 5 minutes in all. A run that hits a cap, fails, or returns no valid node writes nothing; the last good copy stays, and the failure is logged once until the next success.
  - A `/api/nodes` row is about 0.9–1 KB, so a peer with more than 20,000 nodes hits the node cap first. Such a peer is refused outright every day rather than stored in part.
- **Redirects:** at most 3 per request, and only to the same scheme, host and port as `url`, so https never drops to http. A redirect whose host resolves to a loopback, link-local or private address is refused, unless `url` itself names such an address (or `localhost`).
- **Restarts:** a restarted ingestor does not fetch the same source again inside 24 hours, whether the last run succeeded or not. It reads `fetched_at` from `peer_nodes`, and the start of a run that has not succeeded from `peer_node_fetches`.
- **Removed sources:** when you remove a source, its rows are deleted at the next start.
- **Row checks:** rows must have a 64-hex public key, a role of repeater, companion, room or sensor, and either a valid latitude/longitude or none. Other rows are dropped and counted in the log.

| Field | Description |
|-------|-------------|
| `name` | A unique label, 1–64 bytes, stored on each row |
| `url` | The base URL of the peer instance (`http` or `https`, no credentials, query or fragment) |

Only add an instance whose operator has agreed. Real peer URLs belong in your own `config.json`, never in the repository. This setting will move to the customizer later.

## Hidden nodes

```json
"hiddenNamePrefixes": ["🚫"],
"nodeBlacklist": [],
"observerBlacklist": []
```

A node is hidden from this dashboard when its key is in `nodeBlacklist` or `observerBlacklist`, or when its current name starts with one of the `hiddenNamePrefixes` (default `🚫`). An owner hides their own node by renaming it to start with the prefix and sending an advert.

A hidden node is left out of the node list, search and node page. Its adverts and ANON_REQ packets are left out of every packet view (#1023): the Packets page (list, grouped, `?node=` and `?nodes=`), the packet detail with its path and traces (they answer like an unknown packet), the batch observations, node health, observer analytics, the audio lab and the Live feed and map (WebSocket). This includes the adverts it sent before the rename. These packets carry the node's public key, and an advert also its name and position. The first advert with the hidden name is hidden at once, before the node list catches up.

Hiding follows the node's current name. When the owner renames it back, all its adverts are shown again, also the ones from the hidden period. A rename back can take up to about 30 seconds to show.

Hiding is not deleting. Packet counts still include these packets, and the database keeps them until retention removes them. The node's adverts are still sent on the radio, so other maps and apps can show them; to stop publishing a position, turn the location off on the device as well. Packets the hidden node relayed or sent are still shown, but the node is not named in them: on the Packets page, in the packet detail and path, in the Channels ping-bot reply, on Live and in replays it shows as an unknown hop (its raw hop prefix), and the path map does not place a neighbouring hop from its position. Filtering the Packets page by its key or name (`?node=`, `?nodes=`) lists nothing. When the hidden node is also an observer, the packet path leaves out what it heard. The node and analytics views do not name it either: on the node page of another node (paths, neighbours) a hop through it is an unknown hop, Analytics (topology, neighbour graph, distances, hash sizes and collisions, hop depth, scopes, clock skew, path inspector) and the Tools pages (Suspicious GPS Positions, Observer Neighbors, Ping Scores) leave it out of their lists; counts and charts still include its traffic.

Hiding applies to the node role only: **observers are public**. A hidden node that is also an observer (it reports packets over MQTT) is still shown as an observer, with its observer name, key and position. The position is the node's own, so to keep it private, turn the location off on the device. It appears in the observer list and on the Map as an observer marker, on its observer pages, in Tools → Observer Neighbors as the reporting observer, among the observers in Analytics → Topology (including "via" in Best Path), on the Ping Scores observer board and as the station of a Ping Scores record ("via …", "heard by …"), on node pages as an observer of the recent adverts, the recent packets and node analytics (observer coverage, clock-skew evidence), and as the observer of the packets it heard. As a node it stays hidden in all of these views: it is not in node lists, not listed as anyone's neighbour, and not a node entry in Topology. One older rule still applies to it: the Heard By lists of node health leave out every hidden identity, so they leave it out as an observer too. Apart from that, only `observerBlacklist` hides an observer in its observer role. A listed observer is left out of the observer list and the Map's observer markers, its observer pages answer as not found, and it is left out of Tools → Observer Neighbors, Analytics → Topology (its observer tab, "via" in Best Path, the observers of a node), Ping Scores (the observer board and the record stations) and Analytics → Wardriving (**Coverage by Observer** and the observers that heard a sender's messages; the totals still count its traffic). It is not removed from views that show what was recorded from it: the packets it heard (the Packets page, the packet detail and its observations), node pages (as an observer of the recent adverts, the recent packets, and node analytics' observer coverage and clock-skew evidence) and Analytics → RF Health can still name it. The Heard By lists of node health leave it out. The ingestor drops every message from a listed observer (packets, status and metrics), so those views name it only for what it reported before it was listed, until retention removes that data.

**One exception: Analytics → Requests** (`GET /api/analytics/requests`, #1548). A node hidden only by its name is still named there, by the same rule as any other node, and listed behind its key prefix, marked `nameHidden`. That tab shows who spends airtime asking other people's nodes for status and telemetry, and renaming a node should not hide that. Its name is plain text without a link, because its node page stays hidden; nothing else changes, and every other view keeps hiding it. Only `nodeBlacklist` and `observerBlacklist` keep a node out of that tab: it is never named or listed there, but its prefix keeps its row and count.

## Exit nodes

```json
"observerRoleRules": [{ "firmwarePrefix": "meshmaster-agent", "role": "exitnode" }],
"exitNodeHint": {
  "enabled": true,
  "windowDays": 7,
  "roles": ["companion"],
  "minLoginsHeardByOthers": 1,
  "minSessionReqPerDay": 160,
  "minActiveHours": 20,
  "minAnonReqPerDay": null,
  "maxMedianAnonGapSec": null
}
```

Server settings for the **Exit node** label on observers; the values shown are the defaults. What users see, and what an observer's owner can do, is in the owner guide under [Exit node](owner-guide.md#exit-node). Restart the server after a change.

`observerRoleRules` labels an observer as an exit node when its firmware or client version starts with `firmwarePrefix` (case-insensitive; as sent or after one leading `meshcore/`). The only role is `exitnode`; a rule with another role or an empty prefix is skipped with a log line. Omitted: the rule shown. `[]`: no rules. A rule never applies to an observer that has sent `role` in its own status message: the device wins, also when it sends `"role": ""`.

`exitNodeHint` is the weaker "behaves like an exit node" hint, from the observer's traffic. It applies only when neither the device nor a rule gave a role. An observer gets it when every condition that is on holds:

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `true` | `false`: no hint |
| `windowDays` | `7` | Days of traffic counted, 1–14 |
| `roles` | `["companion"]` | The observer's own node role must be one of these (`companion`, `repeater`, `room`, `sensor`). Adding `repeater` or `room` is not recommended: their observer builds send neighbour queries that would count as logins |
| `minLoginsHeardByOthers` | `1` | Logins (ANON_REQs with the observer's key) heard by another observer |
| `minSessionReqPerDay` | `160` | Session requests (to a node it logged in to) per day present |
| `minActiveHours` | `20` | Hours of the day (UTC, 0–24) with session requests |
| `minAnonReqPerDay` | `null` | Logins per day present |
| `maxMedianAnonGapSec` | `null` | Largest median gap between logins, in seconds |

`null` turns a condition off. An unusable value logs one warning and keeps its default. The hint is counted in memory; nothing is written to the database. The browser reads these values from the server, so the observer page's **Exit-node hint** table shows this site's thresholds. Neither setting is in the customizer yet.

## Repeater request statistics

`repeaterRequestStats` feeds the **Requests** tab of Analytics, and turns **Requests from the mesh** on the node page of a repeater, room server or sensor on or off. It counts the requests nodes send each other over the mesh. A request carries only the first byte of the sender's and the receiver's key, so each row is a prefix, not a proven node. For that reason the node page shows no counts: it says how many known nodes share the node's prefix and links to the tab.

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `true` | Counts requests and serves them. With `false` the Requests tab and the node page section are not shown. |
| `windowDays` | `7` | Days counted, 1 to 14. |
| `listRequestersFromPerDay` | `100` | A sender prefix shows a node name only when it sends at least this many requests a day and has logged in to the receiver; otherwise only the prefix and count show. `0` or more. |
| `nameMinSharePercent` | `50` | Analytics › Requests puts a name on a sender row only when the receivers that give it account for at least this share, even if every request without a retained pair at a receiver that heard the sender prefix came from that prefix. Exactly at the limit is included. A whole number from 0 to 100; `0` drops this condition. Below the limit each of the five receivers in **Asks most** shows its own name. Node pages are not affected. |

Invalid values use the defaults. Restart the server after changing them.

## Automatic senders

`automaticSenders` adds the **Bots** tab to Analytics: automatic senders, that is channel messages that arrive at a steady rhythm, such as weather or ping bots. Off by default; while off nothing runs and the tab is not shown. It works on live traffic in memory and is rebuilt from the packet store after a restart. A steady rhythm is not proof of anything.

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `false` | Turns the detector and the tab on. |
| `excludeChannels` | `["#wardriving"]` | Channels never listed: a `"#name"` or two hex digits (the channel's 1-byte hash). One entry also leaves out the other channels that share its hash, about 1 in 256. |
| `windowDays` | `7` | How long a stopped entry stays listed, 1 to 14 (and no longer than the packet store holds). |
| `maxEntries` | `500` | Most entries listed, 1 to 5000. |
| `mergeGapHours` | `6` | A sender that starts again within this many hours keeps its entry. 0 to 48. |
| `eventTime` | `"median"` | The time of a message: `median` or `earliest` of its observations. |

`rule` holds the detector's values (`rule.minPeriod`, `rule.maxPeriod`, `rule.burstGap`, `rule.jitterAbs`, `rule.jitterRel`, `rule.maxMissing`, `rule.minPulses`, `rule.historyLen`, `rule.minCoverage`, `rule.maxJitterFraction`, `rule.maxChance`, `rule.endAfterMissedPulses`, `rule.endAfterQuiet`) and `limits` the memory bounds (`limits.maxKeys`, `limits.stateTtl`, `limits.dedupHorizon`, `limits.maxDedupIds`, `limits.reorderDelay`, `limits.maxReorderBuffer`, `limits.settle`, `limits.maxPendingTx`, `limits.maxObsPerTx`, `limits.finalizedHorizon`, `limits.maxFinalizedIds`, `limits.queue`). The values in `config.example.json` are the defaults and were tested on real traffic; leave them unless you test again. Times are written like `"1m"`, `"15s"` or `"48h"`. When a limit cuts evidence, the answer says `coverageReduced`. An unusable value logs one warning and keeps its default. Restart the server after changing them.

`automaticSenders.replyBots` (#1804) also finds senders that **answer commands**, in the same answer. It is on with the section; `replyBots.enabled: false` turns only this part off. A sender is listed when, within the last `windowDays` UTC days, today included, it sent at least `minMessages` readable messages, at least `minCommandShare` of them within `maxDelay` after a command from another sender in the same channel, and those commands came from at least `minAskers` different senders. A row says what was measured, never what a sender is. Channels this site cannot read are only counted: nothing can be found there.

| Field | Default | Description |
|-------|---------|-------------|
| `replyBots.enabled` | `true` | Turns the reply part off when `false` (the section must be on). |
| `replyBots.maxDelay` | `"60s"` | Longest time from a command to its answer, `"5s"` to `"10m"`. |
| `replyBots.minMessages` | `10` | Messages a sender needs in the window. |
| `replyBots.minCommandShare` | `0.5` | Share of its messages that must answer a command, 0 to 1. |
| `replyBots.minAskers` | `4` | Different senders whose commands it must answer; at most `replyBots.limits.maxAskers`. |
| `replyBots.commandPrefixes` | `["/", "!"]` | A first word that starts with one of these and has more after it is a command. At most 16, 1 to 4 bytes each. |
| `replyBots.commandWords` | `["ping", "test", …]` | A first word from this list makes a message of at most 4 words a command. Compared lower-case; at most 256 words of up to 16 bytes. |
| `replyBots.addressedByName` | `true` | A first word that is the start of the answering sender's name (`harbourbot weather` and `HARBOUR BOT`) is a command for that sender. |

`replyBots.limits` bound the memory: `replyBots.limits.maxSenders` (`5000`, senders tracked, the least recently heard dropped first), `replyBots.limits.maxCommandsPerChannel` (`32`, recent possible commands kept per channel; overwriting one that an answer could still match sets `coverageReduced`), `replyBots.limits.maxChannels` (`512`) and `replyBots.limits.maxAskers` (`16`, askers counted per sender, shown as 16+). A command is never an answer, and an answer is timed from the command, never from the previous message. These are server settings for analysis, not customizer settings. An unusable value logs one warning and keeps its default. Restart the server after changing them.

## Areas

```json
"areas": {
  "BAY": {
    "label": "Bay Area",
    "polygon": [[37.90, -122.55], [37.90, -121.75], [37.25, -121.75], [37.25, -122.55]]
  },
  "SJC": {
    "label": "San Jose",
    "latMin": 37.20, "latMax": 37.45, "lonMin": -122.05, "lonMax": -121.75
  }
}
```

GPS-based display filter. When configured, a pill bar appears in the dashboard letting users scope packets, nodes, and analytics to nodes physically located within a named area. Attribution is based on the transmitting node's own GPS coordinates — not the observer's location.

Each entry supports a `polygon` (array of `[lat, lon]` pairs) or a bounding box (`latMin`/`latMax`/`lonMin`/`lonMax`). Remove the block to disable the area filter UI.

See [Area Filter](area-filter.md) for the full guide including the visual builder tool.

### Optional: sync areas from meshguide.dk

`ops/meshguide-sync/sync_areas.py` is an optional ops tool for deployments that use [meshguide.dk](https://meshguide.dk)'s region data (meshview.dk does). CoreScope works the same without it; it is never part of the binary and nothing calls it. Run it by hand or from cron:

```sh
python3 ops/meshguide-sync/sync_areas.py --config /path/to/config.json --dry-run   # report only
python3 ops/meshguide-sync/sync_areas.py --config /path/to/config.json             # write
```

It fetches meshguide's `regions.json` and `cities.json` (User-Agent names CoreScope), links the hand-verified `CROSSWALK` areas to their meshguide scope (`regionScopes`) with meshguide's polygon, and adds meshguide regions you do not have as new areas. It only adds: no area or scope is removed or renamed, and scope names are compared exactly (case-sensitive, since a scope key is the SHA-256 of the exact name).

meshguide has two concepts, and a new area gets both. A `regions.json` polygon is a region a repeater should *know*: meshguide's configurator hit-tests the polygons, so a repeater in Virum gets `dk-virum-sorgenfri` in its region list. A `cities.json` entry gives the scope a city chat *sends* with (Virum-Sorgenfri sends with `dk-nordsjaelland`). CoreScope can only observe the scope packets are sent with, so the new area `DK_VIRUM_SORGENFRI` gets `regionScopes: ["dk-virum-sorgenfri", "dk-nordsjaelland"]`: the polygon's own scope, plus the city's scope when `cities.json` has a city for that region (same key, or the region key without its `dk-` prefix) and the scope differs. Regions that `cities.json` lists with an empty scope only are not added yet.

Areas in `KNOWN_GAPS` (`DK_VJ`, `DK_SJ`, `CPH`, `SE_SKA`) are left alone and reported each run. Their meshguide counterpart (`dk-sdk`, `dk-kbh`, `se12`) is still added as its own new area, since it is a real meshguide region that is just not confirmed to be the same place; the two may overlap on the map. A new area whose key (the upper-cased scope, e.g. `DK_VJ` for `dk-vj`) is already taken is skipped with a warning, never merged. meshguide polygons with fewer than 3 distinct points or lat/lon out of range are rejected with a warning; an existing area then keeps its own geometry.

Each write run locks `config.json` (a second, overlapping run exits non-zero), writes a `.bak-<UTC timestamp with microseconds>` backup with the config's own permissions (a 0600 config gives a 0600 backup), and rewrites the config in place (same inode, so a bind-mounted file keeps working) from a fully serialised copy, putting the original back if the write fails. A failed fetch or wrong-shaped JSON exits non-zero without touching the config. Backups are not pruned. The server must be restarted afterwards. `--self-test` runs built-in checks without network.

## Repeater badges

`nodeBadges` shows the repeater badges: **Links**, **Main hub**, **Key relay**, **Depend on it** and **Keeps far floods out**. It also shows the [Tools › Badges](nodes.md#all-badges-tools--badges) page. The badges are on by default. They need `dagi.enabled`. `"nodeBadges": { "enabled": false }` turns them all off. Restart the server after a change.

`nodeBadges.firewall` is the **Keeps far floods out** badge. It is on by default. It is counted once an hour over the last `days` days. A value that is missing or out of range keeps its default.

| Field | Default | Range | Description |
|-------|---------|-------|-------------|
| `enabled` | `true` | | `false` turns the count and this badge off. |
| `days` | `7` | 1 to 30 | Days counted. |
| `maxHop` | `4` | 1 to 63 | The badge says "Only up to hop N" for an N of at most this. |
| `minOffered` | `10` | at least 1 | Unscoped floods that its neighbours passed on from hop N on. |
| `minExpect` | `10` | at least 1 | How many of those it should have passed on, to get the badge. |
| `minExpectKeep` | `8` | at least 1, at most `minExpect` | A repeater that has the badge keeps it down to this. |
| `minNear` | `30` | at least 1 | Unscoped floods it passed on from nearby. |
| `minScopedFar` | `5` | at least 1 | Scoped floods from hop N on, needed to count a neighbour. |
| `minScoped` | `30` | at least 1 | Scoped floods it passed on, for the text "No unscoped flood seen". |
| `minEdge` | `3` | at least 1 | Packets in which a repeater was heard right before it, to count as its neighbour. |

The count needs 23 whole hours of packets in the server's memory. A new database gets no badge for about a day. With `packetStore.retentionHours` under 23, nobody gets it.

## Share previews

`share.digest.enabled` is `false` by default. Turn it on to share a Network Digest as a link with a preview card (`/p?digest=…`). Set `branding.publicBaseUrl` as well, so that the card carries the site's address. A link for an area needs `dagi.enabled`. Restart the server after a change. See [Share previews](../share-previews.md#network-digest-links).

## Airtime groups

`analytics.airtimeGroups` sets the groups on [Analytics › Airtime](analytics.md#airtime), under **Where the airtime goes**.

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `true` | `false` turns the groups off. |
| `askOftenPerDay` | `48` | A pair of nodes that asks at least this many times a day asks often. 1 to 1440. |
| `advertsPerDay` | `2` | Adverts beyond this many a day count as adverts that spread. 1 to 1440. |

## Home page

The `home` section customizes the onboarding experience. See `config.example.json` for the full structure including `steps`, `checklist`, and `footerLinks`.
