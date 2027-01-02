# CoreScope — API Contract Specification

> **Authoritative contract.** Both the Node.js and Go backends MUST conform to this spec.
> The frontend relies on these exact shapes. Breaking changes require a spec update first.

**Version:** 1.1.0
**Last updated:** 2026-04-22

---

## Table of Contents

- [Conventions](#conventions)
- [Estimated-position policy](#estimated-position-policy)
- [GET /api/stats](#get-apistats)
- [GET /api/wire](#get-apiwire)
- [GET /api/health](#get-apihealth)
- [GET /api/perf](#get-apiperf)
- [POST /api/perf/reset](#post-apiperfreset)
- [GET /api/nodes](#get-apinodes)
- [GET /api/nodes/search](#get-apinodessearch)
- [GET /api/nodes/bulk-health](#get-apinodesbulk-health)
- [GET /api/nodes/network-status](#get-apinodesnetwork-status)
- [GET /api/nodes/timeline](#get-apinodestimeline)
- [GET /api/nodes/:pubkey](#get-apinodespubkey)
- [GET /api/nodes/:pubkey/requests](#get-apinodespubkeyrequests)
- [GET /api/nodes/:pubkey/health](#get-apinodespubkeyhealth)
- [POST /api/my-mesh/summary](#post-apimy-meshsummary)
- [GET /api/nodes/:pubkey/paths](#get-apinodespubkeypaths)
- [GET /api/nodes/:pubkey/analytics](#get-apinodespubkeyanalytics)
- [GET /api/nodes/:pubkey/reach](#get-apinodespubkeyreach)
- [GET /api/reach-rank](#get-apireach-rank)
- [GET /api/prefix/suggest and GET /api/prefix/check](#get-apiprefixsuggest-and-get-apiprefixcheck)
- [GET /api/packets](#get-apipackets)
- [GET /api/packets/timestamps](#get-apipacketstimestamps)
- [GET /api/packets/:id](#get-apipacketsid)
- [POST /api/packets/observations](#post-apipacketsobservations)
- [POST /api/decode](#post-apidecode)
- [GET /api/observers](#get-apiobservers)
- [GET /api/observers/:id](#get-apiobserversid)
- [GET /api/observers/:id/analytics](#get-apiobserversidanalytics)
- [GET /api/observers/:id/daily](#get-apiobserversiddaily)
- [GET /api/observers/daily](#get-apiobserversdaily)
- [GET /api/observers/:id/relays](#get-apiobserversidrelays)
- [GET /api/nodes/:pubkey/relays](#get-apinodespubkeyrelays)
- [GET /api/channels](#get-apichannels)
- [GET /api/channels/:hash/messages](#get-apichannelshashmessages)
- [GET /api/channel-proposals/config](#get-apichannel-proposalsconfig)
- [POST /api/channel-proposals](#post-apichannel-proposals)
- [GET /api/channel-proposals/requests/:requestId](#get-apichannel-proposalsrequestsrequestid)
- [GET /api/admin/channel-proposals](#get-apiadminchannel-proposals)
- [POST /api/admin/channel-proposals/:id/approve and /reject](#post-apiadminchannel-proposalsidapprove-and-reject)
- [POST /api/admin/channel-proposals/:id/revoke](#post-apiadminchannel-proposalsidrevoke)
- [GET /api/analytics/rf](#get-apianalyticsrf)
- [GET /api/analytics/observer-comparison](#get-apianalyticsobserver-comparison)
- [GET /api/analytics/topology](#get-apianalyticstopology)
- [GET /api/analytics/channels](#get-apianalyticschannels)
- [GET /api/analytics/distance](#get-apianalyticsdistance)
- [GET /api/analytics/requests](#get-apianalyticsrequests)
- [GET /api/analytics/propagation](#get-apianalyticspropagation)
- [GET /api/analytics/propagation/now](#get-apianalyticspropagationnow)
- [GET /api/analytics/hash-sizes](#get-apianalyticshash-sizes)
- [GET /api/analytics/dagi-links](#get-apianalyticsdagi-links)
- [GET /api/analytics/dagi-links/cuts](#get-apianalyticsdagi-linkscuts)
- [Repeaters by packets passed on (dagi-area, network-digest)](#repeaters-by-packets-passed-on-dagi-area-network-digest)
- [GET /api/analytics/node-badges](#get-apianalyticsnode-badges)
- [GET /api/analytics/automatic-senders](#get-apianalyticsautomatic-senders)
- [GET /api/analytics/growth](#get-apianalyticsgrowth)
- [GET /api/analytics/growth/timelapse.gif](#get-apianalyticsgrowthtimelapsegif)
- [GET /api/analytics/subpaths](#get-apianalyticssubpaths)
- [GET /api/analytics/subpath-detail](#get-apianalyticssubpath-detail)
- [GET /api/scope-stats](#get-apiscope-stats)
- [GET /api/analytics/message-hash-scope](#get-apianalyticsmessage-hash-scope)
- [GET /api/scope-audit](#get-apiscope-audit)
- [GET /api/scope-audit/transport](#get-apiscope-audittransport)
- [GET /api/regions/observed](#get-apiregionsobserved)
- [GET /api/resolve-hops](#get-apiresolve-hops)
- [GET /api/traces/:hash](#get-apitraceshash)
- [GET /api/config/theme](#get-apiconfigtheme)
- [GET /api/config/regions](#get-apiconfigregions)
- [GET /api/config/regions/groups](#get-apiconfigregionsgroups)
- [GET /api/config/areas](#get-apiconfigareas)
- [GET /api/config/areas/polygons](#get-apiconfigareaspolygons)
- [GET /api/config/client](#get-apiconfigclient)
- [GET /api/config/cache](#get-apiconfigcache)
- [GET /api/config/map](#get-apiconfigmap)
- [GET /api/iata-coords](#get-apiiata-coords)
- [GET /api/nodes/clock-skew](#get-apinodesclock-skew)
- [GET /api/analytics/hash-collisions](#get-apianalyticshash-collisions)
- [GET /api/audio-lab/buckets](#get-apiaudio-labbuckets)
- [Owner account and gateway endpoints](#owner-account-and-gateway-endpoints)
- [WebSocket Messages](#websocket-messages)
- [Area Filter](#area-filter)

---

## Estimated-position policy

`config.json` accepts `estimatedPositions: { "enabled": false }`. Missing
section or field defaults to `true`. This is a server-startup policy, not a
request parameter or a browser preference. Restart the server to change it.
`GET /api/config/client` always publishes the effective values as
`estimatedPositions: { "enabled": <boolean>, "observers": <boolean> }`.

`estimatedPositions.observers` switches only the #1122 postnummer placement
of observers without a position (`/api/observers` `positionSource:
"postnummer"`, `approxPostnummer`, `approxNeighborCount`, `approxLat`,
`approxLon`, and the same placement in the wardriving observer coverage).
Missing, it follows `enabled`; set, it decides that placement alone, so
`{ "enabled": false, "observers": true }` places observers and leaves every
estimate below disabled, and `{ "enabled": true, "observers": false }` turns
only the observer placement off.

When disabled:

- Node detail omits `estimated_lat`, `estimated_lon`,
  `estimated_contributor_count`, and `estimated_distance_km`. Reported
  `lat`/`lon` are unchanged.
- Packet paths and saved Ping Scores path responses retain route identities
  and reported coordinates but omit neighbor-derived coordinates and their
  approximation metadata. Endpoint distances depending on removed estimates
  are omitted; distances between reported endpoints remain valid. Saved
  source archives are not modified -- neither by a request nor by the
  background Ping Scores history refresh -- so re-enabling the policy serves
  the original archived geometry again.
- `/api/analytics/areas` returns `estimatedPositionsEnabled: false` alongside
  `density`, `bridgeNodes`, and `unpositionedTotal`. It omits uncomputed
  `positionGaps`, `estimatedNodes`, and `unpositionedNoNeighborFix` rather than
  claiming zero gaps or no neighbor evidence.
- `/api/analytics/gps-sanity` returns only
  `{ "estimatedPositionsEnabled": false }`, without running the estimator.

Enabled analytics retain their existing response shapes. API clients must
distinguish disabled computation from an enabled, empty result. The policy
does not disable ordinary neighbor graphs or independent IATA/name-based
position fallbacks. No query parameter can override the server setting.

## GET /api/ping-scores/:hash/path

Returns path evidence for a currently displayed Ping Scores record. Requires
`record=allTime.<kind>` or `record=thisWeek.<kind>`, where `<kind>` is one of
`farthestPing`, `mostHopsPing`, `widestSpreadPing`, `fastestSpreadPing`, or
`mostEfficientPing`. The hash must match that slot's current record.

```json
{
  "status": "archived",
  "capturedAt": "2026-01-15T10:05:00Z",
  "path": {
    "hash": "example",
    "branches": [{ "hops": 0, "points": [], "observer": { "name": "Example", "lat": 56.0, "lon": 10.0 } }]
  }
}
```

`status` is `archived` (saved route geometry), `live` (currently available
observations), `initializing` (board not published yet), or `unavailable`.
`capturedAt` is the archive capture time, not a radio transmission timestamp.
Unavailable responses omit `path` and include a `reason`: expired raw data
before capture, no coordinates, privacy filtering, or archive size limits
(`raw_data_expired_before_capture`, `no_coordinates`, `privacy_filtered`,
`archive_too_large`). `record_evidence_unavailable` means current observations
no longer reproduce the saved record and no matching archive exists; a
smaller live map is not substituted. Invalid slots return 400; superseded slot/hash pairs
return 404. A visibility lookup failure returns 500 rather than exposing data.

The existing ping history sidecar stores at most ten record-slot paths, each
limited to 256 KiB, 128 branches and 4,096 points (including `first`). Paths
are saved atomically with record changes and restored after restart. Old
records whose observations were already pruned cannot be reconstructed.
Superseded records are not a permanent path archive. Packet retention and the
main database schema are unchanged.

The sidecar's additive v3 migration also adds a nullable distance-origin
pubkey, without scanning existing rows. This keeps historical distance
evidence separate from current first-hearer leaderboard credit. Missing
GPS, including fallback to an IATA airport, cannot lower an established
distance; genuine corrections with both historical endpoints positioned are
still allowed.

Archived and live paths both apply the current node/observer blacklists and
hidden-name prefixes, including saved names and current/inactive names.
Hidden branches are omitted entirely; hidden first observations and their
relative measurements are removed. Approximate neighbor-centroid positions
are omitted when a visibility policy is active because the path format does
not identify their contributors. Touched areas are recomputed from visible
positions and current area configuration. Existing general packet-path
endpoints are unchanged.

## Conventions

### Types

| Notation        | Meaning                                              |
|-----------------|------------------------------------------------------|
| `string`        | JSON string                                          |
| `number`        | JSON number (integer or float)                       |
| `boolean`       | `true` / `false`                                     |
| `string (ISO)`  | ISO 8601 timestamp, e.g. `"2025-07-17T04:23:01.000Z"` |
| `string (hex)`  | Hex-encoded bytes, uppercase, e.g. `"4F01A3..."`     |
| `number \| null`| May be `null` when data is unavailable               |
| `[T]`           | JSON array of type `T`; always `[]` when empty, never `null` |
| `object`        | Nested JSON object (shape defined inline)            |

### Null Rules

- Fields marked `| null` may be absent or `null`.
- Array fields MUST be `[]` when empty, NEVER `null`.
- String fields that are "unknown" SHOULD be `null`, not `""`.

### Pagination

Paginated endpoints accept `limit` (default 50) and `offset` (default 0) as query params.
They return `total` (the unfiltered/filtered count before pagination).

### Error Responses

```json
{ "error": "string" }
```

- `400` — Bad request (missing/invalid params)
- `404` — Resource not found, or an unrecognized `/api` or `/api/*` path
- `405` — A known `/api/*` path called with an unsupported method; the response carries an `Allow` header listing the methods that path does support
- `413` — Request body over the byte cap on `POST /api/decode` or `POST /api/packets/observations` (other capped endpoints report an over-cap body as `400`; see below)

`HEAD` is accepted on every path that accepts `GET` and returns the same status and headers without a body.

#### Request-body byte caps

Every endpoint that takes a request body bounds it — with one exception, noted
below — and every bound is enforced by the application itself, not by a reverse
proxy in front of it. **Neither the enforcement nor the status code is
uniform**, so the table gives both per endpoint:

| Endpoint | Cap | Enforced on | Over the cap |
|---|---|---|---|
| `POST /api/decode` | 4096 bytes | bytes received, before parsing | `413` `{"error":"request body too large (max 4096 bytes)"}`, `application/json` |
| `POST /api/packets/observations` | 65536 bytes | bytes received, before parsing | `413` `{"error":"request body too large (max 65536 bytes)"}`, `application/json` |
| `POST /api/paths/inspect` | 4096 bytes | the streaming decoder | `400` `{"error":"invalid JSON"}`, served as `text/plain` |
| `POST /api/channel-proposals` | 1024 bytes | the streaming decoder | `400` `{"error":"invalid request body"}`, `application/json` |
| `PUT /api/config/geo-filter` (API key) | 1048576 bytes (1 MiB) | the streaming decoder | `400` `{"error":"invalid JSON"}`, `application/json` |

**Enforced on bytes received, before parsing** (the two rows issue #334
covers) is the strict reading: the verdict depends only on how many bytes
arrived. It does not depend on the body's shape — bulk sitting in an unknown
field, or in a string the endpoint never reads, is rejected the same way — and
it does not depend on `Content-Length`, so a chunked request that declares no
length, or one that understates it, is cut off at the same byte count. A body
of exactly the cap is accepted; one byte more is `413`, and the server stops
reading there instead of buffering the rest.

**Enforced on the streaming decoder** is weaker: the limit wraps the body and
the JSON decoder reads through it, so the limit only bites when the JSON
*value* runs past it. A body that is over the limit only because of data that
follows the value is still accepted — for example a 6019-byte
`POST /api/paths/inspect` body whose JSON object ends at byte 19 answers `200`
despite the 4096-byte limit. When the limit does bite, the decoder reports a
parse failure, which is why these rows answer `400` rather than `413`.

Three gaps are known and deliberately not changed by #334, because each is an
API-visible change with its own clients to check:

- the three streaming rows are not enforced on bytes received;
- they are not aligned on `413` + the shared error shape;
- `POST /api/admin/prune-geo-filter?confirm=true` (API key) decodes a JSON body
  with **no limit at all**.

Caps are deliberately well above anything a legitimate client sends (see each
endpoint below), so a per-endpoint semantic limit — such as the 200-hash limit
on `POST /api/packets/observations` — is what a real client meets first.

---

## GET /api/stats

Server-wide statistics. Lightweight, cached 10s.

### Response `200`

```jsonc
{
  "totalPackets":        number,       // observation count (legacy name)
  "totalTransmissions":  number | null, // unique transmission count
  "totalObservations":   number,       // total observation records
  "totalNodes":          number,       // active nodes (last 7 days)
  "totalNodesAllTime":   number,       // all nodes ever seen
  "totalObservers":      number,       // observer device count
  "packetsLastHour":     number,       // observations in last hour
  "engine":              "node",       // backend engine identifier
  "version":             string,       // package.json version, e.g. "2.6.0"
  "commit":              string,       // git short SHA or "unknown"
  "counts": {
    "repeaters":         number,       // active repeaters (last 7 days)
    "rooms":             number,
    "companions":        number,
    "sensors":           number
  }
}
```

---

## GET /api/wire

Read-only MeshView Wire snapshot. The operator sets `wire.enabled` in
`config.json` (default `false`). The client configuration includes `wireEnabled: true` when enabled.
Responses set `Cache-Control: no-store`. Replace the previous result on each
successful read and clear displayed content if a read fails. The server may
reuse evidence for one minute and checks visibility again on each read.

### Query parameters

All filters are optional and each may appear once.

| Parameter | Values | Default |
|---|---|---|
| `window` | `24h` or `7d` | `24h` |
| `kinds` | Comma-separated selection of `new`, `back`, `role`, `lifted` | All four |
| `kommune` | Four-digit municipality code known to DAGI. Requires DAGI when Wire is on. | All areas |
| `big` | `1` for returns after at least 30 full days away and LIFTED, `0` for all | `0` |

### Response `200`

The object contains `enabled` and `dagi` (booleans), `window` (string),
`asOf` (UTC query time), `truncated` (boolean) and `events` (array, oldest
first). With Wire off, a valid request returns `enabled: false`, `dagi: false`
and an empty array. Only the latest 500 visible lines are returned.
`truncated` indicates that earlier lines were omitted.

Each event has a stable opaque `id`, `kind`, UTC timestamp `at` (RFC 3339),
boolean `big` and optional `kommune`. A single node has `publicKey` (64 hex
digits), `role` (`repeater`, `room` or `sensor`) and optional `name`.
A return may include `awayDays` (whole days) when the previous last-seen time
is known. Role changes must remain current for 30 minutes. Consecutive
returns less than 24 hours apart form one episode.

A `lifted` event is an opening of the Propagation tab (`openings` of
`/api/analytics/propagation`, with its hidden and persistent rules) in which
two full UTC hours in a row are lifted. `at` is the end of the second such
hour, `since` the opening's first hour, `links` its distinct long links, and
`big` is always true.
It has no node or `kommune` fields and is left out when `kommune` is set.
One opening gives one line (a stable `id` from its first hour), and at most
one line is given in 24 hours. While the server's Propagation history is
still loading, no `lifted` event is sent and the answer carries
`liftedPending: true` (only when `kinds` includes `lifted` and no `kommune`
is set); a client keeps the LIFTED lines it already shows until the flag is
gone.
LIFTED follows the Propagation tab's present judgement, so an opening can
later leave the list when its links turn out to be heard every day
(persistent).

After filtering, six or more events of one kind in the same area and UTC
quarter-hour form one line with `count` and no node fields. Unknown areas
group together. The group is big if any member is big. Its time is the start
of the quarter, or the first visible event if the window cuts that quarter.

### Errors

`400` for unknown, repeated, empty or invalid filters. `500` if history or
visibility cannot be checked, including when the evidence limit is exceeded.

---

## GET /api/health

Server health and telemetry. Used by monitoring.

### Response `200`

```jsonc
{
  "status":    "ok",
  "engine":    "node",
  "version":   string,
  "commit":    string,
  "uptime":    number,          // seconds
  "uptimeHuman": string,       // e.g. "4h 32m"
  "memory": {
    "rss":       number,       // MB
    "heapUsed":  number,       // MB
    "heapTotal": number,       // MB
    "external":  number        // MB
  },
  "eventLoop": {
    "currentLagMs": number,
    "maxLagMs":     number,
    "p50Ms":        number,
    "p95Ms":        number,
    "p99Ms":        number
  },
  "cache": {
    "entries":    number,
    "hits":       number,
    "misses":     number,
    "staleHits":  number,
    "recomputes": number,
    "hitRate":    number        // percentage (0–100)
  },
  "websocket": {
    "clients":   number,       // connected WS clients
    // Upgrade refusals since boot, omitted when zero. deny/rate/connCap are
    // the per-IP rules; globalCap is the server-wide concurrent ceiling
    // (webSocket.maxClients, default 512 — a nonzero value here means the
    // server was full, not that one client misbehaved) (#369).
    "rejectedDeny":      number,
    "rejectedRate":      number,
    "rejectedConnCap":   number,
    "rejectedGlobalCap": number
  },
  "packetStore": {
    "packets":      number,    // loaded transmissions
    "estimatedMB":  number
  },
  "perf": {
    "totalRequests": number,
    "avgMs":         number,
    "slowQueries":   number,    // all instrumented API requests >100ms since perf reset, not the retained sample
    "recentSlow": [            // last 5
      {
        // Same SlowQuery shape as GET /api/perf → slowQueries[]: normalized
        // route key + a sanitised, control-char-stripped copy of the raw
        // request path (each half ≤128 content runes plus an "…" truncation
        // marker), joined by a space (e.g. "/api/nodes/:id
        // /api/nodes/abcd1234"); unmatched routes emit the capped raw path
        // once. Not HTML-escaped — clients MUST escape before DOM insertion
        // (#392, #394 F3/F4/F6).
        "path":   string,
        "ms":     number,
        "time":   string,      // ISO timestamp
        "status": number       // HTTP status
      }
    ]
  }
}
```

---

## GET /api/perf

Detailed performance metrics per endpoint.

### Query Parameters

| Param | Type | Description |
|-------|------|-------------|
| `mem` | string | `1` adds `memoryBreakdown` and `memoryBreakdownNote`: a walk of every stored transmission and observation under the packet-store read lock. Ignored when the server has no packet store. |

`mem=1` is admission-controlled per server process (#371): one scan at a
time, and none for 5 s after a scan completes. A refused request gets
`429` with `Retry-After` (whole seconds, rounded up) and
`{"error": string, "retryAfter": number}`, before the store is touched.
Requests without `mem=1` are never limited.

### Response `200`

```jsonc
{
  "uptime":        number,          // seconds since perf stats reset
  "totalRequests": number,
  "avgMs":         number,
  "endpoints": {
    "/api/packets": {               // keyed by route path
      "count":  number,
      "avgMs":  number,
      "p50Ms":  number,
      "p95Ms":  number,
      "maxMs":  number
    }
    // ... more endpoints
  },
  "slowQueryCount": number,          // all instrumented API requests >100ms since perf reset
  "slowQueries": [                  // last 20 such requests, actual final HTTP status
    {
      // Normalized route key + a sanitised copy of the raw request path,
      // joined by a single space, e.g. "/api/nodes/:id /api/nodes/abcd1234".
      // BOTH halves are independently control-char-stripped (incl. CR/LF/TAB)
      // and capped to ≤128 content runes each (an "…" marks truncation), so
      // the whole value is bounded at ≤259 runes (2×128 content runes + two
      // "…" markers + the join space) regardless of input (#392, #394 F3/F4).
      // Unmatched routes (key == raw) emit the capped raw path once. Not
      // HTML-escaped — clients MUST escape before inserting into the DOM.
      "path":   string,
      "ms":     number,
      "time":   string,             // ISO timestamp
      "status": number
    }
  ],
  "cache": {
    "size":       number,
    "hits":       number,
    "misses":     number,
    "staleHits":  number,
    "recomputes": number,
    "hitRate":    number             // percentage (0–100)
  },
  "packetStore": {                  // from PacketStore.getStats()
    "totalLoaded":       number,
    "totalObservations": number,
    "evicted":           number,
    "inserts":           number,     // transmissions newly admitted by live ingestion since store startup; no startup loads, duplicates or observation-only updates
    "queries":           number,
    "inMemory":          number,
    "sqliteOnly":        boolean,
    "maxPackets":        number,
    "estimatedMB":       number,
    "maxMB":             number,
    "indexes": {
      "byHash":            number,
      "byObserver":        number,
      "byNode":            number,
      "advertByObserver":  number
    }
  },
  "sqlite": {
    "dbSizeMB":    number,
    "walSizeMB":   number,
    "freelistMB":  number,
    "walPages":    { "total": number, "checkpointed": number, "busy": number } | null, // always null on the read-only Go server; diagnostic reads never checkpoint the WAL
    "rows": {
      "transmissions": number,
      "observations":  number,
      "nodes":         number,
      "observers":     number
    }
  },
  "goRuntime": {
    "goroutines":   number,         // active goroutines
    "numGC":        number,         // completed GC cycles
    "pauseTotalMs": number,         // all GC pauses so far, in ms
    "lastPauseMs":  number,         // last GC pause in ms
    "heapAllocMB":  number,         // heap in use by live objects, in MB
    "heapSysMB":    number,         // heap memory taken from the system, in MB
    "heapInuseMB":  number,
    "heapIdleMB":   number,
    "numCPU":       number
  },
  "accessLog": {                    // only when accessLog.enabled is true (#1283)
    "written":     number,          // lines that reached the file (counted at flush, so up to 1 s behind)
    "dropped":     number,          // lines dropped because the queue was full (or after shutdown)
    "lost":        number,          // lines that reached the writer but were lost to a write error (e.g. a full disk)
    "writeErrors": number,          // failed file operations (write, flush, roll, gzip, prune), not lines
    "rotations":   number,          // times the file rolled at accessLog.maxSizeMB
    "queued":      number,          // lines waiting for the writer right now
    "queueCap":    number           // the queue's size (8192)
  },
  "exitNodeHint": {                 // #1282 counter; absent when exitNodeHint.enabled is false
    "windowHours":    number,       // windowDays × 24, the ring's length
    "buckets":        number,       // hours in the window the counter was fed
    "reqPairs":       number,       // (src byte, dest byte) REQ counters
    "anonSenders":    number,       // ANON_REQ sender cells
    "anonTimes":      number,       // ANON_REQ timestamps kept for the median gap
    "present":        number,       // (observer, hour) presence entries
    "entries":        number,       // the four above together
    "dropped":        number,       // new keys refused at a per-hour cap
    "outOfWindow":    number,       // feeds outside a window (older, or in the future), ignored; see below
    "evaluations":    number,       // snapshot builds (at most one per 60 s)
    "lastEvaluateMs": number
  }
}
```

`exitNodeHint.outOfWindow` is a diagnostic sum, not a count of distinct
transmissions. It adds one for each observation whose time is outside the
hint's window, each transmission the hint refuses as outside its window,
and each REQ, ANON_REQ or RESPONSE whose first observation the request
stats drop as outside theirs. That last part includes retained history
older than the request window when the store loads at startup. A
transmission refused by both at its first observation counts once. An
ANON_REQ that the request stats drop at its first observation can count
again when the hint refuses it at a later one.

---

## POST /api/perf/reset

Resets instrumented API request performance counters (including the full slow-request count and retained sample). Packet-store live inserts are lifetime-of-store counters and are not reset here. Requires API key.

### Headers

- `X-API-Key: <key>` (required if `config.apiKey` is set)

### Response `200`

```json
{ "ok": true }
```

---

## GET /api/nodes

Paginated node list with filtering.

The node list, search and detail endpoints return three related fields (#1342).

- `foreign` retains the historical `foreign_advert` ingest flag.
- `foreign_geo` classifies the current stored position before rounding or
  estimation. It is true outside the selected boundary.
- `foreign_source` identifies that boundary in priority order. `dagi` uses
  Danish municipalities with a 0.5 km margin. If disabled or unavailable,
  the rule tries the named `homeArea` geometry, then `geofilter` (the
  configured `geo_filter`). With no usable boundary or no valid position
  (NULL, zero coordinate or out of range), `flag` copies `foreign`.

The geographic classification does not change packet admission, node-list
filters, historical database flags, the map timeline or Growth totals in M1.

### Query Parameters

| Param      | Type   | Default      | Description                                        |
|------------|--------|--------------|----------------------------------------------------|
| `limit`    | number | `50`         | Page size                                          |
| `offset`   | number | `0`          | Pagination offset                                  |
| `role`     | string | —            | Filter by role: `repeater`, `room`, `companion`, `sensor` |
| `region`   | string | —            | Comma-separated IATA codes for regional filtering  |
| `area`     | string | —            | Area key from `config.json` — filters to nodes whose GPS falls inside the area polygon (see [Area Filter](#area-filter)) |
| `lastHeard`| string | —            | Recency filter: `1h`, `6h`, `24h`, `7d`, `30d`    |
| `sortBy`   | string | `lastSeen`   | Sort key: `name`, `lastSeen`, `packetCount`        |
| `search`   | string | —            | Substring match on `name`                          |
| `before`   | string | —            | ISO timestamp; only nodes with `first_seen <= before` |

### Response `200`

```jsonc
{
  "nodes": [
    {
      "public_key":    string,           // 64-char hex public key
      "name":          string | null,
      "role":          string,           // "repeater" | "room" | "companion" | "sensor"
      "lat":           number | null,
      "lon":           number | null,
      "last_seen":     string (ISO),
      "first_seen":    string (ISO),
      "advert_count":  number,
      "hash_size":     number | null,    // latest hash size (1–3 bytes); falls back to the newest size-declaring advert in the DB when none is in the window (#807)
      "hash_size_inconsistent": boolean, // true if flip-flopping
      "hash_sizes_seen": [number] | undefined, // present only if >1 unique size seen
      "last_heard":    string (ISO) | undefined, // from in-memory packets or path relay
      "default_scope": string | null | undefined // Most recently observed transport scope for this node. null = never observed transport-scoped, "" = observed scoped but no configured region matched, "#name" = matched region. Only present when ingestor has applied the nodes_default_scope_v1 migration.
    }
  ],
  "total":  number,                      // total matching count (before pagination)
  "counts": {
    "repeaters":  number,                // global counts (not filtered by current query)
    "rooms":      number,
    "companions": number,
    "sensors":    number
  },
  "limit":  number                       // effective page size: the requested `limit` after the server's cap
}
```

**Notes:**
- `limit` can be lower than the requested one: the server caps it at `listLimits.nodesMax` in `config.json`. A client that pages must compare the page length with this value, not with the size it asked for.
- `hash_sizes_seen` is only present when more than one hash size has been observed.
- `last_heard` is only present when in-memory data provides a more recent timestamp than `last_seen`.

---

## GET /api/nodes/search

Quick node search for autocomplete/typeahead.

### Query Parameters

| Param | Type   | Required | Description                          |
|-------|--------|----------|--------------------------------------|
| `q`   | string | yes      | Search term (name substring or pubkey prefix) |

### Response `200`

```jsonc
{
  "nodes": [
    {
      "public_key":   string,
      "name":         string | null,
      "role":         string,
      "lat":          number | null,
      "lon":          number | null,
      "last_seen":    string (ISO),
      "first_seen":   string (ISO),
      "advert_count": number
    }
  ]
}
```

Returns `{ "nodes": [] }` when `q` is empty.

---

## GET /api/nodes/bulk-health

Bulk health summary for all nodes. Used by analytics dashboard.

### Query Parameters

| Param    | Type   | Default | Description                                     |
|----------|--------|---------|-------------------------------------------------|
| `limit`  | number | `50`    | Max nodes (capped at 200)                       |
| `region` | string | —       | Comma-separated IATA codes for regional filtering |

### Response `200`

Returns a JSON array (not wrapped in an object):

```jsonc
[
  {
    "public_key": string,
    "name":       string | null,
    "role":       string,
    "lat":        number | null,
    "lon":        number | null,
    "stats": {
      "totalTransmissions": number,
      "totalObservations":  number,
      "totalPackets":       number,   // same as totalTransmissions (backward compat)
      "packetsToday":       number,
      "avgSnr":             number | null, // direct receptions only (see Heard By)
      "lastHeard":          string (ISO) | null,
      "lastAdvert":         string (ISO) | null
    },
    "directObservers": [ HeardDirectObserver ],  // see Heard By below
    "relayObservers":  [ HeardRelayObserver ]
  }
]
```

**Note:** This is a bare array, not `{ nodes: [...] }`. The rows carry no
`can_relay`; the single-node endpoint does.

**Caching (#2043):** one answer walks every observation of every
transmission of its nodes, and the most recently seen nodes are the busy
repeaters, so the server keeps the answer of each query (`limit`, `region`,
area) for `cacheTTL.analyticsRF` (60 s by default), like the other analytics
answers. An area answer holds the area's whole filtered set and ignores
`limit`, so it is kept once for every `limit`; an unknown area is the
unfiltered query and shares its answer.

- **How old an answer can be:** younger than the TTL it is served as is.
  Between one and two TTLs old it is still served at once while one
  background walk refreshes it. Two TTLs old or older it counts as a miss:
  the request waits for a walk (or for the refresh already running). So no
  answer is served more than two TTLs plus one walk after it was computed
  (with the default, 120 s plus one walk). Only a request that finds no
  usable answer waits, and concurrent requests of one query share its walk.
- **Who is shown is decided on every request, after the cache:** each row's
  node is looked up in `nodes` again (one query per 499 rows), so a node
  that renamed itself to a hidden name prefix (or whose own observer row
  did), was blacklisted, or left `nodes` is gone from the very next answer,
  and a node that shows itself again is back under its current name; `name`,
  `role`, `lat` and `lon` are the current ones. The rule is the one the
  other aggregate answers use (both blacklists, `hiddenNamePrefixes`, hidden
  identities). Hidden observers leave the Heard By lists on every request
  too.
- **Bounds:** at most 32 queries and at most 16 MiB in all are kept, as
  estimated per row: 320 B for the node, plus 128 B per observer in its
  direct Heard By list and 48 B per observer in its relay list. So a row is
  between 320 B and 320 B + 176 B × observers (about 10.9 KB with 60
  observers). An answer larger than the budget is served but not kept. At
  most 2 walks run at once; the others wait for a turn.

---

## GET /api/nodes/network-status

Aggregate network health status counts.

### Query Parameters

| Param    | Type   | Default | Description                         |
|----------|--------|---------|-------------------------------------|
| `region` | string | —       | Comma-separated IATA codes          |

### Response `200`

```jsonc
{
  "total":      number,
  "active":     number,    // within degradedMs threshold
  "degraded":   number,    // between degradedMs and silentMs
  "silent":     number,    // beyond silentMs
  "roleCounts": {
    "repeater":  number,
    "room":      number,
    "companion": number,
    "sensor":    number
    // may include "unknown" if role is missing
  }
}
```

---

## GET /api/nodes/timeline

\#1038 M5: the map time machine's one bulk read. Each node with a position,
over `nodes` and `inactive_nodes`, with the UTC day it was first and last
heard. The client scrubs through time on this response; it requests nothing
per step.

### Response `200`

Columnar: one array per field, and entry `i` of every array is node `i`.
Nodes are sorted by `f`, then full key. An empty network gives empty arrays,
never `null`.

```jsonc
{
  "today":       number,    // current UTC day number (days since 1970-01-01)
  "generatedAt": string,    // RFC 3339
  "k":  [string],           // key: see below
  "n":  [string],           // name ("" when unknown)
  "r":  [string],           // role, lower case (repeater, companion, room, sensor, ...)
  "la": [number],           // latitude, 4 decimals (about 11 m)
  "lo": [number],           // longitude, 4 decimals
  "f":  [number],           // UTC day number of first_seen
  "l":  [number],           // UTC day number of last_seen; l >= f
  "x":  [0 | 1]             // 1 when the node is outside Denmark
}
```

The key `k`:

- It is the shortest prefix of at least 8 hex characters that no other row
  of `nodes` or `inactive_nodes` shares. Hidden and unpositioned rows count
  too, so `GET /api/nodes/{k}` (the #772 short URL) always resolves to this
  node and never answers `409`.
- A node only in `inactive_nodes` resolves through that lookup's
  `inactive_nodes` fallback, to its inactive node page (`404` with
  `inactive_node`, #199).

What the days mean:

- `f` is when MeshView **first heard** the node, not when it was installed.
  More observers and MQTT sources also make nodes appear.
- `l` is `last_seen`, the same value `/api/nodes` serves as `last_heard`. The
  ingestor updates it on adverts and direct upserts, so a node that only
  relays can look silent earlier than it was.
- A key in both tables (a node that went silent and came back) is one entry:
  the earlier `f`, the later `l`, and the current row's name, role and
  position (the inactive row's position when the current row has none). A
  missing date falls back to the other one; `l` is never before `f`.

Foreign `x` is by position:

- `x` is `1` when the node's stored position (not the rounded `la`/`lo`) is
  in no Danish kommune of the embedded DAGI boundaries and more than 0.5 km
  from one. This is the same rule (`dagi.IsForeign`) that the growth series
  (`GET /api/analytics/growth`) and the ingestor's daily snapshot use to split
  domestic from foreign. The 0.5 km keeps a Danish
  node on a pier, a small islet or just off the simplified coast Danish. It
  also means a German node less than 0.5 km south of the land border counts
  as Danish. The nearest Swedish shore is about 4 km away.
- With DAGI off (`dagi.enabled: false`, or the asset does not load) the ingest
  flag `foreign_advert` is used instead. It is set only when an advert fell
  outside the geofilter at ingest, so it misses older and in-filter foreign
  nodes.

Left out: nodes without a position or without any date. A row has no
position when its lat or lon is NULL or 0 (as the map treats it), or out of
range (|lat| > 90 or |lon| > 180). The growth series fold the rows by the same
rule. Also left out: hidden identities (both blacklists, hidden-name
prefixes, hidden adverts).

Cached for 5 minutes per visibility generation (a blacklist or hidden-prefix
change is never served from an older entry). For a realistic 5,100-node
network (random keys) it is about 370 KB raw and 92 KB gzipped, whether 10%
or 70% of the nodes are only in `inactive_nodes`. The earlier row format
with full keys was about 290 KB gzipped on the same set.

---

## GET /api/nodes/:pubkey

Node detail page data.

A visible repeater can include `node.area_relay_24h` when DAGI is enabled and both passes are available, also with node badges off (#1852). `relayed` counts resolved relays including adverts. `passedOn` counts eligible flood transmissions with a following hop, excluding one-byte paths. These are the Areas counts before the top-five cutoff, including zero. Both numbers come from the same 24-hour traffic walk, so `passedOn` cannot exceed `relayed`. The existing `relay_count_24h` excludes adverts.

### Path Parameters

| Param    | Type   | Description          |
|----------|--------|----------------------|
| `pubkey` | string | Node public key (hex), or a prefix of at least 8 hex characters (the #772 short URL) |

A prefix resolves to the one `nodes` row whose key starts with it. When no
`nodes` row matches, it resolves to the one `inactive_nodes` row that does,
and the answer is that key's `404` with `inactive_node` (#199, #1038 M5).
Two matching rows in the table searched answer `409`.

### Query Parameters

| Param     | Type   | Description |
|-----------|--------|-------------|
| `include` | string | Opt-in extras, comma-separated (may also repeat). `advertRoutes` adds `recentAdvertsByRoute`, `advertCounts`, `advertIntervals` and `route_class` on the `recentAdverts` ADVERT rows (see [Advert route classes](#advert-route-classes) and [Estimated advert intervals](#estimated-advert-intervals)). Unknown values are ignored. |

Without `include=advertRoutes` the response is exactly the pre-#2073 one:
no `recentAdvertsByRoute`, no `advertCounts`, no `advertIntervals`, no `route_class`. The breakdown
scans all of the node's ADVERT rows, so only the node page (full view and
side panel) asks for it; the packets, live, channels and route views and the
claimed-nodes lookups do not.

### Response `200`

```jsonc
{
  "node": {
    "public_key":    string,
    "name":          string | null,
    "role":          string,
    "lat":           number | null,
    "lon":           number | null,
    "last_seen":     string (ISO),
    "first_seen":    string (ISO),
    "advert_count":  number,
    "hash_size":     number | null,
    "hash_size_inconsistent": boolean,
    "hash_sizes_seen": [number] | undefined,
    "flood_advert_count_7d": number,  // route_type 1 only (see below)
    "place": {                        // #740 M1; absent unless set (see "Node place" below)
      "postnummer": { "code": string, "name": string } | undefined,
      "kommune":    { "code": string, "name": string }
    } | undefined,
    "prefix_partners": [              // #1787; repeaters only, absent when there is none
      { "bytes": 1 | 2, "prefix": string,           // upper-case hex
        "public_key": string, "name": string,       // the partner named
        "dist_km": number | null, "common_neighbors": number | null, "are_neighbors": boolean | null,
        "others": number }                          // further partners at this size
    ] | undefined
  },
  "recentAdverts": [Packet],  // last 20 packets for this node, newest ingest first;
                              // with include=advertRoutes ADVERT rows also carry route_class
  "recentAdvertsByRoute": {   // include=advertRoutes only; absent when the identity is hidden
    "limit":    20,           // max rows per class
    "flood":    [Packet],     // newest adverts per route class, newest ingest first;
                              // rows without the observations array
    "zero_hop": [Packet],
    "mixed":    [Packet],
    "unknown":  [Packet]      // only present when the node has such adverts
  },
  "advertCounts": {           // include=advertRoutes only; absent when the identity is hidden
    "24h": { "flood": number, "zero_hop": number, "mixed": number, "unknown": number },
    "7d":  { "flood": number, "zero_hop": number, "mixed": number, "unknown": number },
    "truncated": boolean,     // more adverts than the 50,000-row cap in the 7d floor
    "route_mask_backfill": { "status": "pending" | "backfilling" | "complete", "remaining": number | null }
  },
  "advertIntervals": {        // include=advertRoutes only; absent when the identity is hidden
    "window": 20,             // most adverts per class considered
    "flood":    AdvertIntervalEstimate,
    "zero_hop": AdvertIntervalEstimate
  },
  "replacement": {            // optional (#1340 M3); absent when there is no hint
    "replacedBy": ReplacementLink,  // on the old key
    "replaces":   ReplacementLink   // on the new key
  }
}
```

**Prefix partners (#1787).** On a repeater, `prefix_partners`
lists, per prefix size (the first byte, the first two bytes), another
repeater with the same first bytes that has a first-hop
neighbour in common with it or is its neighbour: a #1786 pair (see
[hash-collisions](#get-apianalyticshash-collisions)), from the neighbour
graph's unambiguous edges that it did not have to guess (`resolved` edges
left out): the stored neighbour edges, as for hash-collisions (#1807). Of several, it names the one with the most
neighbours in common, then the nearest, then by key; `others` counts the
rest. It is read by key from the index the hash-collisions recompute builds
(every 5 minutes by default), never computed per request, and is absent
before the first recompute. Hidden and blacklisted nodes are neither named
nor counted, and hidden neighbours are not counted. Both nodes are members of
the [hash-collisions](#get-apianalyticshash-collisions) list for that size
(#1807): repeaters whose hash size is known and at least the prefix size. A
room server has forwarding off by default in the firmware, so it is in
neither, and a node of unknown size is in neither.

#### Node place

`node.place` (#740 M1) is the Danish postnummer and kommune the node's own
position (`lat`/`lon`) is in, from the DAGI layers (the same
ones as `GET /api/config/dagi` and the `?postnr=`/`?kommune=` filters), for example
`{"postnummer": {"code": "8600", "name": "Silkeborg"}, "kommune": {"code": "0740", "name": "Silkeborg"}}`.
The node page shows it as "8600 Silkeborg · Silkeborg Kommune".

- `postnummer.code` is the DAGI filter key, so it is the value
  `#/nodes?postnr=` and `?postnr=` take: a block-sized street postcode is
  its group (1050 København K, 1550 København V, 1800 Frederiksberg C).
  `postnummer` is absent for a position in a kommune but in no postnummer.
- It is read from the per-node DAGI membership cache, which is refreshed
  when the node list is (30 s). No polygon test runs on the request. The
  node list (`GET /api/nodes`) does not carry it.
- It follows the filter's membership: a node with a place is listed by
  `?kommune=<kommune.code>` and, when `postnummer` is given, by
  `?postnr=<postnummer.code>`, and is counted in those areas on the Areas
  tab.

`place` is absent when:

- the node has no position, or 0/0, or an invalid one;
- the position is in no kommune: abroad (also just across the land
  border), or at sea more than 250 m off the coast. A harbour or pier up to
  250 m off the coast is in the nearest kommune and in the nearest
  postnummer within 250 m that has land in that kommune (none if there is
  none), and the filters list the node there;
- both `lat` and `lon` have at most one decimal (about ±5 km), so a
  postnummer would claim more than the position holds;
- the node has only a position estimated from its neighbours
  (`estimated_lat`/`estimated_lon` never get a place);
- DAGI is off (`dagi.enabled: false`, or the asset does not load);
- the cache is not built yet (right after a start) or was built before the
  node's position changed. The answer does not wait for it.

Where `AdvertIntervalEstimate` is:

```jsonc
{
  "interval_s":     number | null,  // estimate in seconds, snapped when "snapped"; null when confidence is none
  "raw_interval_s": number | null,  // the median before snapping
  "snapped":        boolean,
  "samples":        number,         // adverts used (after a raised interval: those since the change)
  "gaps_used":      number,         // gaps between them that fit 1-4x the interval
  "confidence":     "high" | "medium" | "low" | "none",
  "status":         "estimated" | "none_observed" | "too_few" | "irregular",
  "last_advert":    string (ISO) | null  // first_seen of the newest advert in the class
}
```

Where `Packet` is a transmission object (see [Packet Object](#packet-object)).

#### Replaced hardware hint

`replacement` (#1340 M3) is a **likely** hardware swap, never a confirmed
one: the UI words it as "Probably replaced by …". It is on the `200` answer
and, next to `inactive_node`, on the `404` of a retired key. A
`ReplacementLink` is:

```jsonc
{
  "publicKey":    string,       // the other key, lower case
  "name":         string,       // its name (trimmed; the same as this node's)
  "oldLastSeen":  string (ISO), // the old key's last heard (last_seen), UTC
  "newFirstSeen": string (ISO)  // the new key's first heard (first_seen): the swap date
}
```

The rule, computed read-only on the server over `nodes` ∪ `inactive_nodes`
(merged per key like `GET /api/nodes/timeline`: earliest `first_seen`,
latest `last_seen`, the current row's name, role and position):

- the same name (exact, after trimming spaces) and role; an unknown role and
  an empty name never match; both keys need a position;
- positions within **100 m**;
- the new key was first heard **after** the old key was last heard, and
  within **24 h** of it (overlap means both sent at once: two stations);
- the old key has been silent for at least **72 h**: repeaters and room
  servers send a flood advert every 47 h by default, so a shorter silence
  (or a node that is only off for a day) is not a replacement;
- the old key sends on a timer: a repeater or room server, or a key that
  uploads as an observer (its last upload then counts as last heard too). A
  companion adverts only when its user asks, so a quiet companion that is
  not an observer is never an old key;
- no timestamp of either key later than now + 10 min (a wrong clock is not
  evidence);
- unique both ways: two possible new keys for the old key, or two possible
  old keys for the new key, give no hint. A same-name key without a
  position, without a readable time or with a time in the future counts as
  possible unless what is known rules it out (more than 100 m away, or known
  times outside the window). A name shared by more than 32 keys of one role
  is skipped.

Three keys in a row give two direct links (a → b on a and b, b → c on b and
c). Hidden and blacklisted identities never appear on either side; they
still count in the uniqueness test, so hiding one candidate never makes the
other a hint. The hints are built in one pass, cached for 15 minutes per
visibility generation; a node view looks its key up in that map. The
thresholds are constants for now and belong in the customizer later.

#### Advert route classes

`recentAdvertsByRoute`, `advertCounts` and `route_class` (port/extension of
upstream `Kpa-clawbot/CoreScope#2073`) classify ADVERTs exactly like the
ADVERT rows of Relay Airtime Share (#89), from `transmissions.route_mask`
(every raw route type observed for the content hash):

| `route_class` | Meaning |
|---------------|---------|
| `flood`       | only route 0/1 (transport flood / flood) seen |
| `zero_hop`    | only route 2/3 — a zero-hop advert is sent DIRECT with an empty path |
| `mixed`       | both flood and zero-hop routes seen for the same advert |
| `unknown`     | no usable route — the same bucket Relay Airtime Share's `route_class` calls `legacy` (its historical plain ADVERT row); one classifier, two names kept for API compatibility |

Rows whose mask is not backfilled yet (and databases without the column)
fall back to the first-inserted `route_type`; `route_mask_backfill` says
whether that fallback is still in use (anything but `complete`: provisional).

- The class is filtered before the per-class limit, so frequent
  zero-hop adverts cannot push rare flood adverts out of `flood`. A mixed
  advert appears only under `mixed`.
- `advertCounts` counts distinct adverts (by hash) whose `first_seen` — when
  the advert was first heard, the axis `flood_advert_count_7d` uses too —
  lies in the window. Rows whose `first_seen` cannot be parsed are skipped,
  as for `flood_advert_count_7d`.
- `flood_advert_count_7d` is unchanged (an external contract): it counts
  `route_type` 1 only. `advertCounts["7d"].flood` differs from it: it also
  counts transport flood (route 0) and never counts a mixed advert, while
  `flood_advert_count_7d` counts a mixed advert whose first-inserted route
  was 1.
- Both new fields follow the node-detail visibility rules (blacklisted and
  hidden-name nodes are 404) and are omitted when the identity is hidden by
  the observer blacklist or an observer name (#68); `route_class` is then
  left off the `recentAdverts` rows as well.
- The per-class rows omit the `observations` array (they repeat rows of
  `recentAdverts`); `observation_count` and the best observation's fields
  stay. Their `route_class` is the class they were listed under.
- The breakdown is cached per node for up to 30 s, and refreshed once the
  node has a newer transmission (at most every 5 s). `flood_advert_count_7d`
  is never cached: it is counted on every request (a request that scanned
  the node for the breakdown itself takes the identical number from that
  scan).

#### Estimated advert intervals

`advertIntervals` (#245) estimates how often the node sends flood and
zero-hop adverts, from the gaps between the adverts listed in
`recentAdvertsByRoute.flood` and `.zero_hop` (so at most 20 per class, and no
extra query). Mixed and unknown adverts are not used.

The firmware settings it maps to (MeshCore `src/helpers/CommonCLI.cpp`):

| Class | Setting | Allowed values | Default |
|-------|---------|----------------|---------|
| `flood` | `flood.advert.interval` (hours) | 0 = off, 3–168 | 47 h on repeaters and room servers, off on sensors |
| `zero_hop` | `advert.interval` (minutes, stored / 2) | 0 = off, 60–240, even minutes | 2 min on an untouched new install, off after the first saved setting |

- **Gaps.** A gap is taken from the adverts' own (sender) timestamps
  when both are plausible: not ahead of `first_seen` by more than 10 min,
  positive, and within max(10 min, 10 %) of the `first_seen` gap. Otherwise
  it is taken from `first_seen`. A sender clock that is wrong by a steady
  offset is still used; a jump or reset is not.
- **The interval.** It must be seen directly, within 10 %, in at least two
  gaps and a quarter of them. It must be an interval the class's timer can
  run at, within 10 %: flood 3 h or more; zero-hop the 2 min new-install
  default or 60 min or more (so manual `advert.zerohop` every 10–30 min is
  irregular). Of those candidates, the one that explains the most gaps as
  1–4× itself wins.
  - A gap of k× the interval counts as k−1 missed adverts.
  - Shorter gaps are dropped and count neither way: manual adverts and
    reboots.
  - Longer gaps that are no multiple are *irregular* and lower the
    confidence. One is the zero-hop gap across a flood advert: the flood
    advert re-arms the zero-hop timer, so that gap is between one and two
    zero-hop intervals.
- **A raised interval.** A new interval of 2–4× the old one fits every new
  gap as missed adverts of the old one. When the newest 3 gaps that fit the
  interval are all the same multiple k > 1, that is read as a raised
  setting: the estimate is redone on the adverts since the newest gap at the
  old interval, and `samples` counts those. Two in a row, or different
  multiples, stay missed adverts. A lowered interval needs no special case:
  the new one explains the old gaps as multiples once it is seen in a
  quarter of the gaps.
- **The value.** It is the median of gap/k over the fitting gaps (`raw_interval_s`).
  It is snapped to the nearest settable value when it lies within 10 % of
  the settable range (`snapped`).
- **Confidence.**
  - `high`: ≥ 6 fitting gaps, and ≥ 75 % of the gaps that are not short fit.
  - `medium`: ≥ 3 fitting gaps and ≥ 50 %.
  - `low`: anything less.
  - `none`: fewer than 3 adverts, or no interval seen twice. `interval_s`
    is then `null`.
- **Status.** `estimated` when `interval_s` is set, `none_observed` with no
  adverts of the class, `too_few` under 3 adverts, `irregular` otherwise.
  The UI words the row from it.
- **Known limitation: sparse coverage.** When the interval itself is never
  heard twice in a row (a distant node heard every second or third time),
  it is no candidate, and a multiple of it is reported: a 47 h flood heard
  94 h and 141 h apart reads as 94 h or 141 h at medium confidence.
- **Known trade-off: false change.** The raised-interval rule can read an
  unchanged interval as raised. When the newest 3 heard gaps are all the
  same multiple k (every 2nd or 3rd advert lost), the result is k× at
  medium confidence on 4 adverts: 60 min reads as 120 min, 47 h as 94 h,
  and 120 min with 3× gaps as 360 min. Gaps that fit no multiple (an
  outage over 4×, a reboot advert between the 2× gaps) do not break the
  run. The next gap heard at the interval itself does, and the estimate
  returns to the interval. The opposite choice kept a raised interval at the
  old value, at high confidence, for weeks (review F1 on #247).
- **No zero-hop adverts.** A zero-hop advert is only recorded when an
  observer hears the node directly. "None observed" can therefore mean that
  the interval is 0 (off), or that no observer is in direct range.
- **Visibility and caching.** The field is cached and hidden together with
  `recentAdvertsByRoute`.

### Response `404`

```json
{ "error": "Not found" }
```

---

## GET /api/nodes/:pubkey/requests

Public request statistics for a repeater, room server or sensor (#1335).
A full public key selects a node. REQ and ANON_REQ carry only the first
byte of the receiver's key. RESPONSE carries the first byte of the sender.
Every node with the same byte therefore gets the same totals. `ambiguous`
is true even when a hidden node cannot be included in `sharedPrefix`.
Valid keys known only from blacklists, pending hidden adverts, inactive
nodes, observers or nodes with unreadable metadata also mark a byte as
ambiguous. They never add a name or key to the list.

### Response `200`

```jsonc
{
  "prefix": "11", "windowDays": 1, "coverageHours": 24,
  "requests": 120, "requestsPerDay": 120,
  "logins": 2, "loginsPerDay": 2,
  "responses": 110, "responsesPerDay": 110,
  "flood": 30, "direct": 90, "floodShare": 0.25,
  "relays": 60, "airtimeMsPerDay": 42000,
  "percentile": 80,
  "ambiguous": false,
  "sharedPrefix": [],     // other visible current nodes with the byte: [{ "pubkey", "name", "role" }]
  "distinctRequesters": 2, "incomplete": false,
  "requesters": [
    { "prefix": "ab", "requests": 100, "requestsPerDay": 100,
      "floodShare": 0.3, "airtimeMsPerDay": 36000,
      "pubkey": "<full key>", "name": "Example", "knownExit": false,
      "matchedBy": "login-prefix" },
    { "prefix": "cd", "requests": 20 }
  ],
  "receiver": { "couldBeThisNode": 40, "probablyOtherNode": 60,
                "unknown": 20, "incomplete": false }
}
```

- The rolling window includes the current UTC hour and the preceding
  `24 × windowDays − 1` hours. Each transmission counts once by first
  observation time. Later observations can refine route evidence only for
  transmissions already counted. The ingestor's clock writes `first_seen`
  and the server's clock sets the current hour. A transmission stamped in
  the next hour, and at most one minute ahead of the server's clock,
  counts in the server's current hour and leaves the window with it. One
  stamped further ahead is dropped and counted in `outOfWindow` of
  `/api/perf` (the `exitNodeHint` block, so shown only while the hint is
  enabled). Its destination is then `incomplete` while the server's next
  hour is in the window. If the server's clock goes back, stamps from
  before and after the step can be out of order: a transmission counted
  while the server's clock is behind the latest time it has seen makes its
  destination `incomplete` while that transmission's hour is in the
  window. All daily rates divide by the full window, so partial
  history after startup can give lower rates. Logins count ANON_REQ
  transmissions, including self-uploads. The request kind is encrypted, so
  this also counts failed logins and anonymous regions, owner and clock
  requests; the UI says "Logins and similar". An ANON_REQ names its
  destination by one byte, so with a shared prefix the intended receiver is
  not certain. Responses need no matching REQ.
  `coverageHours` counts included UTC hourly buckets whose starts are at
  or after a proven edge (including the current in-progress hour). There
  are two edges, and the earlier one counts: the store's verified
  startup-history edge, and the time the startup load read the poller's
  starting cursors. Every transmission after those cursors reaches the
  counters through live ingest. So after a start that proves no history
  (an empty database, a load cut by `maxMemoryMB`, a count that does not
  match or a failed background load), coverage grows by one hour each
  hour. It covers the full window once the window's oldest hour is the
  first whole hour after the startup. The second edge starts one minute
  after the cursors were read: a transmission written just before them
  can carry a `first_seen` up to that much later. It assumes the
  ingestor's clock is at most one minute ahead of the server's.
  A partially covered oldest hour is excluded, even if it
  contains traffic; quiet hours with proven coverage are included. Zero means
  no bucket start is proven, not that no traffic was seen. The counters
  outlive packet-store evictions. This is coverage of the server's loaded
  history, not proof that all radio traffic was heard or a different rate
  divisor.
  Like the exit hint, these counts use the first two hex digits of stored
  hashes and accept the legacy login field `ephemeralPubKey` in place of
  `srcPubKey`.
- Flood, direct, relay and airtime figures cover REQs. Flood includes
  transport flood and any mixed transmission with flood evidence. Direct
  includes transport direct. Unknown routes count in requests only.
  `floodShare` divides by all requests, or returns zero with no requests.
  Observed relays are the longest flood path plus the difference between
  the longest and shortest direct paths for each transmission. Flood
  appends hops, direct removes them. Multiple observers can hear the same
  relay. This estimate cannot count unseen paths or every branch of a flood.
  Estimated airtime uses LoRa TimeOnAir with `analytics.loraPreset` and
  the stored frame length, once for the sender and once per observed relay.
  Missing frame lengths contribute no airtime.
- `percentile` is the percentage of visible repeaters with strictly fewer
  requests, zero if there are none. `sharedPrefix` lists other visible
  nodes with the same byte as objects with `pubkey`, `name` and `role`.
- `distinctRequesters` counts REQ sender bytes. The top ten sort by request
  count descending, then byte ascending. A row is just the prefix and count
  unless it reaches `listRequestersFromPerDay` and a visible named node
  logged in from that byte to the same destination byte in this window.
  The start of the entire window must be covered, and no REQ from that
  sender byte in the window may precede the candidate key's earliest
  matching login. Otherwise the row is anonymous. A previously established
  session could be responsible for those requests. Every returned identity
  has `matchedBy: "login-prefix"`, a probable association, not proof of
  who sent an individual REQ: an observer cannot authenticate the login's
  sender key.
- For multiple logged-in keys the row has `sharedPrefix: true` and a
  `candidates` array of visible identities with `pubkey`, `name` and
  `knownExit` and `matchedBy` in place of a single identity. Candidates whose
  login timing does not fit are omitted; remaining candidates still share
  the prefix, even when only one can be shown. If no candidate fits, return
  only the prefix and count. The rate belongs to the whole prefix.
  `knownExit` uses the observer's reported role, firmware rule or
  exit hint in that order. Both blacklists and hidden names apply on every
  request, including when the aggregate comes from the 30-second cache.
- Each hour stores at most 256 destination totals, 2,048 requester and
  destination byte pairs, 256 such pairs stamped in the next hour, and 512
  login key and destination pairs. At most ten login candidates are
  retained per listed prefix. If a limit or the clock drops evidence,
  `incomplete` is true for that destination, the ranking can be partial
  and all requester names are withheld. Totals and distinct
  sender counts still include every valid REQ.
- `receiver` (#1769) splits `requests` by what the routes say about which
  node with the byte was asked; the three counts always add up to
  `requests`. A direct packet carries the hops still ahead of it and each
  repeater removes itself, so the last hop of a non-empty direct path is
  the repeater next to the receiver. Each REQ keeps its first such hop of
  2 or 3 bytes, once, from any of its observations; flood paths, empty
  direct paths and 1-byte hops are never used. A hop counts only if it
  names exactly one known repeater or room server (the prefix resolver's
  unique match) that is not blacklisted or hidden. It is
  `couldBeThisNode` when this node is a resolved neighbour of that hop in
  the neighbour graph, `probablyOtherNode` when another node in
  `sharedPrefix` is and this one is not, and `unknown` otherwise. A node
  is ruled out only when it is well known: at least 3 visible resolved
  neighbours with at least 20 sightings together, and a `first_seen` at
  least 7 days old. Only a REQ with a usable last hop of its own can be
  `couldBeThisNode` or `probablyOtherNode`; every other REQ is `unknown`.
  Each hour keeps at most 512 sender byte, receiver byte and hop
  entries; past that, `receiver.incomplete` is true and the REQs whose
  hop did not fit are `unknown`. Evidence, never proof: the neighbour
  graph holds the links heard lately, and a route can be old or wrong.

The `repeaterRequestStats` configuration defaults to `enabled: true`,
`windowDays: 7` (whole days from 1 to 14),
`listRequestersFromPerDay: 100` (non-negative) and
`nameMinSharePercent: 50` (a whole number from 0 to 100, used only by
`GET /api/analytics/requests`). It works independently
of `exitNodeHint`. Changes require a server restart. A disabled endpoint,
hidden or unknown node, invalid key or unsupported role returns `404`.
Unavailable node or visibility data returns `503`.

---

## GET /api/nodes/:pubkey/health

Detailed health information for a single node.

### Response `200`

```jsonc
{
  "node": {                          // full node row
    "public_key":   string,
    "name":         string | null,
    "role":         string,
    "lat":          number | null,
    "lon":          number | null,
    "last_seen":    string (ISO),
    "first_seen":   string (ISO),
    "advert_count": number
  },
  "directObservers": [               // HeardDirectObserver, see Heard By below
    {
      "observer_id":   string,
      "observer_name": string,
      "packetCount":   number,          // direct receptions
      "avgSnr":        number | null,   // over those receptions: the node's signal
      "avgRssi":       number | null,
      "can_relay":     boolean          // omitted when the observer never reported repeat
    }
  ],
  "relayObservers": [                // HeardRelayObserver
    {
      "observer_id":   string,
      "observer_name": string,
      "packetCount":   number,          // the node's transmissions this observer saw
      "can_relay":     boolean          // omitted when unknown
    }
  ],
  "stats": {
    "totalTransmissions": number,
    "totalObservations":  number,
    "totalPackets":       number,    // same as totalTransmissions (backward compat)
    "packetsToday":       number,
    "avgSnr":             number | null, // direct receptions only; null without one
    "avgHops":            number,    // rounded integer
    "lastHeard":          string (ISO) | null,
    "lastAdvert":         string (ISO) | null
  },
  "recentPackets": [                 // last 20 packets, observations stripped
    {
      // Packet fields (see Packet Object) minus `observations`
      "observation_count": number    // added for display
    }
  ],
  "activity24h": {
    "windowStart": string (ISO UTC), // inclusive: request time minus 24 hours
    "windowEnd": string (ISO UTC),   // exclusive: request time
    "buckets": [                    // always 24 rolling one-hour buckets, oldest first
      { "start": string (ISO UTC), "end": string (ISO UTC), "count": number }
    ],
    "coverageStart": string (ISO UTC) | null,
    "complete": boolean
  }
}
```

### Heard By (#76)

`directObservers` and `relayObservers` replace the former `observers` list,
on this endpoint and on `/api/nodes/bulk-health`. Together they hold every
observer that recorded any observation of the node's transmissions (as
originator, destination or resolved relay hop), each in exactly one list.
They describe **observed routing evidence, not radio range**.

An observer is in `directObservers` when at least one of its observations
shows that it received the node's own transmission. Only an ADVERT whose
signature is not known to be invalid can show that, read with the
observation's own route type (its stored frame header; without one the
transmission's route type, or unknown when the transmission was heard on
both flood and direct routes) and its own path:

| Observation route | Path | Credits |
|---|---|---|
| FLOOD / TRANSPORT_FLOOD | empty | the advertiser |
| FLOOD / TRANSPORT_FLOOD | non-empty | the last hop, when it is the node's full key or a wire prefix unique among relay-capable nodes, and the node is not a listener (the evidence `lastHeard` uses) |
| DIRECT / TRANSPORT_DIRECT | empty (zero hop) | the advertiser |
| DIRECT / TRANSPORT_DIRECT | non-empty | nobody: it is the remaining route |

This follows the firmware: a flood forwarder appends its own hash before it
retransmits, `sendZeroHop` sends with an empty direct path, and a direct
forwarder removes itself from the path. An observer never counts as hearing
its own upload of the node's transmission.

Every other observer is in `relayObservers`. For those the evidence names
another transmitter or none (relayed copies, non-ADVERT traffic, direct
routes, an ambiguous last hop), so their signal values would describe some
other node and are not reported. An empty `directObservers` is missing
evidence, not proof that no observer is in radio range.

Observers whose identity is hidden (node or observer blacklist, or a recorded
or current name with a hidden-name prefix) are left out of both lists.

`activity24h.count` counts unique transmissions associated with this node in
the in-memory node index, using each transmission's `first_seen` time. Multiple
observations of one transmission count once. Association can come from node
identity or a resolved path; it does not prove that a repeater forwarded the
packet. Bucket boundaries are half-open `[start, end)` and move with request
time rather than aligning to clock hours. A malformed `first_seen` is ignored.
`complete` is true only when successful loading has proven that every retained
transmission since the coverage start is in memory and the retention/index
bounds cover the whole 24-hour window. Rows that retention or eviction removed
while loading lie before the coverage start and do not count as missing. The
server's general background-load “done” threshold of 90% is not enough for
this field. If `complete` is false, zero-count
buckets before `coverageStart` represent unknown history rather than confirmed
silence. A null `coverageStart` means coverage cannot be established (for
example during startup or after a failed load).

With `?include=advertIntervals`, repeater and room-server health may also return
`advertIntervals` in the same shape as the node-detail `include=advertRoutes`
response: `{ "window": 20, "flood": AdvertIntervalEstimate,
"zero_hop": AdvertIntervalEstimate }`, plus `advertRouteBackfill` as a
`RouteMaskBackfillStatus` (`status`: `pending`, `backfilling`, or `complete`;
`remaining`: number or null). Both fields are absent by default, for
roles other than `repeater` and `room` (#1076: room servers run the same
advert timers), and for hidden identities. If the backfill status is anything
other than `complete`, including absent in an older response, route classes
and their estimated intervals are provisional. The server reuses the bounded,
per-node cached advert-route scan; this is an opt-in because a cold scan of a
node with many adverts is comparatively expensive. `interval_s` is an
**estimate** from at most the newest 20 distinct adverts in each route class,
not the repeater's configured interval. Missed receptions and limited history
can skew it. `null` plus `status` (`none_observed`, `too_few`, or `irregular`)
means no defensible estimate, not proof the device's timer is disabled.

### Response `404`

```json
{ "error": "Not found" }
```

---

## POST /api/my-mesh/summary

Everything the My Mesh page needs for the viewer's My nodes in one request
(#1303 M1), instead of one `/health` call per card. Read-only: the server
answers it from memory and a few SELECTs.

### Request

`Content-Type: application/json`, same-origin only (a missing or foreign
`Origin`, or another content type, answers `403`). The body is one object,
at most 256 KiB:

```json
{ "keys": ["<64-hex public key>", "..."] }
```

Keys are matched in any case and answered in lower case. Duplicates are
collapsed, first occurrence wins, and the answer keeps request order. An
empty list is a valid, empty answer.

### Response `200`

```jsonc
{
  "nodes": [
    { "key": "<pubkey>", "found": false },       // unknown or hidden
    {
      "key": "<pubkey>", "found": true,
      "name": "string|null", "role": "string|null", "hasPosition": true,
      "stats": { ... },          // the stats of /health (lastHeard, lastAdvert, lastAdvertSource, avgSnr, avgHops, counts)
      "activity24h": { ... },    // the activity24h of /health, built by the same code
      "days7": {
        "days": [ { "start": "ISO", "end": "ISO", "count": 0,
                    "snrMean": 0.0, "snrN": 0, "complete": true } ],   // 7 entries, oldest first
        "coverageStart": "ISO|null"
      },
      "heard": {
        "directCount": 0, "relayCount": 0,
        "top": [ { "id": "string", "name": "string", "snr": 0.0, "count": 0,
                   "lastHeard": "ISO|null", "canRelay": true } ]       // at most 5
      },
      "advertIntervals": { ... },        // repeaters and rooms; null otherwise or while pending
      "advertRouteBackfill": { ... },    // with advertIntervals
      "pending": true,                   // present only when true
      "clockSkew": { "severity": "ok", "skewSec": 0.0, "sampleCount": 0 },   // or null
      "station": { "stale": false, "height": true, "hardware": true, "antenna": true, "power": true,
                   "powerSolar": false, "powerBattery": true, "batteryWh": false, "solarW": false,
                   "photo": true, "publicContact": true },  // or null
      "battery": { "mv": 3700, "status": "ok", "at": "ISO" }                   // or null
    }
  ],
  "generatedAt": "ISO"
}
```

- **Not found.** An unknown key and a hidden one (node or observer
  blacklist, or a recorded or current name with a hidden-name prefix) are
  both exactly `{"key", "found": false}`, byte for byte. A node seen only in
  packets, with no node row, is found, with `/health`'s `"Unknown"` name and
  `"unknown"` role.
- **`stats`, `activity24h`, Heard By.** The same values `/health` returns at
  the same instant, from the same code. `heard` holds the counts of both
  Heard By lists (#76) and the top five direct observers, most packets first;
  `lastHeard` of a row is the `first_seen` of the newest transmission that
  observer received directly. Hidden observers are left out of `heard`, and
  `stats.avgSnr` and the daily SNR are computed without them.
- **`days7`.** Seven rolling 24-hour days ending at `generatedAt`; the
  newest one is `activity24h`'s window. `snrMean` is the mean SNR of the
  day's direct receptions by visible observers (the Heard By rule), `null`
  without any. `days7` and `activity24h` share one coverage: a day before
  `coverageStart`, or every day when it is `null`, is incomplete, its count a
  lower bound and never a quiet day (#304).
- **`advertIntervals`.** As `/health?include=advertIntervals`, for repeaters
  and rooms. One request runs at most 24 cold advert-route scans; a node past
  that budget, or whose scan failed, answers `pending: true` and no
  intervals, and is filled by a later request.
- **`clockSkew`.** The node's entry of the fleet clock-skew snapshot
  (`/api/nodes/clock-skew`); `skewSec` is the recent median, which sets
  `severity`.
- **`station`.** Presence flags of the approved owner station as `/station`
  shows it, never values or contacts. `stale`: the node moved away from where
  the details were proven, so none is shown and every other flag is false.
  `null` with station details off or without a position. `antenna`: an
  antenna type is given; `powerSolar` / `powerBattery`: the named power
  sources include solar / battery, so the completeness meter asks for the
  panel's watts and the battery's watt-hours only where they apply
  (#1303 M5). A claim held for review or still pending is not shown, so
  its flags stay false.
- **`battery`.** For a node that is also an observer: its newest battery
  sample in `observer_metrics` from the last 7 days (the window of
  `/api/nodes/:pubkey/battery`), with its timestamp `at` and the `/battery`
  status (`critical` below `batteryThresholds.criticalMv`, `low` below
  `lowMv`, else `ok`). Without a sample in the window it is `null`, where
  `/battery` says `unknown`.

### Errors

| Status | When |
|---|---|
| `400` | the body is not one JSON object with a `keys` array, has other fields, or a key is not 64 hex digits |
| `403` | not a same-origin JSON request |
| `405` | any method but `POST` |
| `413` | more distinct keys than `accounts.maxMyNodes` (default 200), or a body over 256 KiB |
| `500` | a visibility lookup failed: the server never answers unfiltered |

### Performance

The work is bounded by `accounts.maxMyNodes`. Each node is read under its own
short read lock, and its in-memory result is cached per node (at most 800
nodes and about a million timeline records, least recently used first). The
cache key is a fingerprint of every input of the node: its transmissions and
their observations, its relay evidence, the prefix map and its last-known
advert. A new packet of one node rebuilds that node only. The rolling windows
are rebuilt on every request, so a cached answer equals an uncached one.

---

## GET /api/nodes/:pubkey/paths

Path analysis for a node — all paths containing this node's prefix.

### Response `200`

```jsonc
{
  "node": {
    "public_key": string,
    "name":       string | null,
    "lat":        number | null,
    "lon":        number | null
  },
  "paths": [
    {
      "hops": [
        {
          "prefix": string,        // raw hex hop prefix
          "name":   string,        // resolved node name
          "pubkey": string | null,
          "lat":    number | null,
          "lon":    number | null
        }
      ],
      "count":      number,        // times this path was seen
      "lastSeen":   string (ISO) | null,
      "sampleHash": string         // hash of a sample packet using this path
    }
  ],
  "totalPaths":         number,    // unique path signatures
  "totalTransmissions": number     // total transmissions with this node in path
}
```

### Response `404`

```json
{ "error": "Not found" }
```

---

## GET /api/nodes/:pubkey/analytics

Per-node analytics over a time range.

### Query Parameters

| Param  | Type   | Default | Description              |
|--------|--------|---------|--------------------------|
| `days` | number | `7`     | Lookback window (1–365)  |

### Response `200`

```jsonc
{
  "node": {                          // full node row (same shape as nodes table)
    "public_key": string, "name": string | null, "role": string,
    "lat": number | null, "lon": number | null,
    "last_seen": string (ISO), "first_seen": string (ISO), "advert_count": number
  },
  "timeRange": {
    "from": string (ISO),
    "to":   string (ISO),
    "days": number
  },
  "activityTimeline": [
    { "bucket": string (ISO),  "count": number }   // hourly buckets
  ],
  "snrTrend": [
    {
      "timestamp":     string (ISO),
      "snr":           number,
      "rssi":          number | null,
      "observer_id":   string | null,
      "observer_name": string | null
    }
  ],
  "packetTypeBreakdown": [
    { "payload_type": number, "count": number }
  ],
  "observerCoverage": [
    {
      "observer_id":   string,
      "observer_name": string | null,
      "packetCount":   number,
      "avgSnr":        number | null,
      "avgRssi":       number | null,
      "firstSeen":     string (ISO),
      "lastSeen":      string (ISO)
    }
  ],
  "hopDistribution": [
    { "hops": string, "count": number }    // "0", "1", "2", "3", "4+"
  ],
  "peerInteractions": [
    {
      "peer_key":    string,
      "peer_name":   string,
      "messageCount": number,
      "lastContact": string (ISO)
    }
  ],
  "uptimeHeatmap": [
    { "dayOfWeek": number, "hour": number, "count": number }  // 0=Sun, 0–23
  ],
  "computedStats": {
    "availabilityPct":    number,     // 0–100
    "longestSilenceMs":   number,
    "longestSilenceStart": string (ISO) | null,
    "signalGrade":        string,     // "A", "A-", "B+", "B", "C", "D"
    "snrMean":            number,
    "snrStdDev":          number,
    "relayPct":           number,     // % of packets with >1 hop
    "totalPackets":       number,
    "uniqueObservers":    number,
    "uniquePeers":        number,
    "avgPacketsPerDay":   number
  }
}
```

### Response `404`

```json
{ "error": "Not found" }
```

---

### Node analytics history coverage (`/analytics` and `/analytics/summary`)

Both endpoints preserve the requested `timeRange` and return an additional
`coverage` object: `{ from, to, seconds, partial, reason, loading, late_evicted_observations }`. The full
and lightweight endpoints use exactly the same coverage and computed statistics
when evaluated at the same instant. All boundaries are UTC and inclusive;
invalid timestamps and future transmissions are excluded. There is no implicit
retention-edge tolerance.

`coverage.from` is the later of the requested start, configured retention cutoff,
successfully loaded contiguous window, and earliest persisted **observation**
evidence available in that window. An old transmission's `first_seen`, including
an old hash heard again recently, does not prove earlier coverage. Loader state
and the evidence edge are captured at startup; requests do not scan SQLite.
While startup/background loading continues, `partial` and `loading` are true.
Capped/failed loads conservatively certify only history after their completion;
memory eviction advances the edge to the evicted transmissions' `first_seen`
(the eviction boundary; packet membership is by `first_seen`). Late observations
of evicted, re-heard transmissions never move `from`; they are counted (when heard more than 1 h after `first_seen`) in
`late_evicted_observations` as a known, bounded gap. A later background completion cannot restore
an evicted interval. Reasons include `complete`, `available_history`, `loading`,
`unknown_history`, `load_capped`, `load_failed`, and `memory_eviction`.

The packet set (including all display arrays and the summary numerator) is
filtered to this effective interval, without changing sender/recipient/relay
membership rules. Packets/day uses `totalPackets * 86400 / coverage.seconds`.
Availability is the fraction of supported UTC-hour time bins containing at least
one packet: a partially covered first or last hour contributes only its actual
intersection duration, to both numerator and denominator. The first timeline bin
is clipped to `coverage.from`. Zero supported duration yields zero rates and no
packets; an empty/unknown store does not claim that missing history was silent.
A node with no packets in an otherwise known supported interval has zero rates.

This measures **available retained store history**, not uninterrupted recorder
operation, radio uptime, successful reception, or an exact physical availability
measurement. No new schema/config, historical SQL fallback, or acquisition-start
guarantee is introduced. The UI explicitly warns when the requested range is
only partially supported. It distinguishes unknown/loading history from an
inactive node in a known interval.

## GET /api/nodes/:pubkey/reach

Per-node RF reach report (two-way link quality). Computes **directional** link counts from raw
path adjacency (a flood path is recorded origin→observer, so in `[A,B]` B received
A directly). A link is **bidirectional** when both directions have observations;
the **bottleneck** (weaker direction) rates two-way stability. Read-only; bounded
to a recent window. Identifies nodes only by **unique 1–3 byte** path prefixes
(ambiguous prefixes, including colliding 1-byte prefixes, are excluded).

### Query Parameters

| Param  | Type   | Default | Description                          |
|--------|--------|---------|--------------------------------------|
| `days` | number | `7`     | Lookback window, clamped 1–30        |

### Response `200`

```jsonc
{
  "node": { "pubkey": string, "name": string, "role": string,
            "lat": number | null, "lon": number | null, "first_seen": string (ISO) },
  "window": { "days": number, "since": string (ISO), "truncated": boolean,
              "newest_first"?: true }, // present only for a truncated V3 newest-first selection
  "reliable_tokens": [string],          // uppercase hex prefixes unique to this node ([] if unidentifiable)
  "importance": {
    "neighbor_degree":    number,        // all-time distinct neighbours over valid neighbor_edges rows (see /api/reach-rank)
    "degree_rank":        number,        // placement on /api/reach-rank; 0 unless rank_status is "ranked"
    "nodes_with_edges":   number,        // ranked (visible) population = /api/reach-rank total
    "rank_status":        string,        // "ranked" | "unranked" | "unavailable" (snapshot unreadable)
    "rank_snapshot_at":   string (ISO),  // snapshot behind the three fields above; "" when unavailable
    "relay_observations": number,        // windowed obs with this node anywhere in path
    "bidirectional_links":number,
    "direct_observers":   number
  },
  "direct_observers": [
    { "pubkey": string, "name": string, "count": number,
      "avg_snr": number | null, "lat": number | null, "lon": number | null,
      "distance_km": number | null }
  ],
  "links": [
    { "pubkey": string, "name": string, "role": string,
      "lat": number | null, "lon": number | null,
      "we_hear": number, "they_hear": number,
      "bottleneck": number, "bidir": boolean,
      "distance_km": number | null }
  ]
}
```

`reliable_tokens: []` means the node has no unique 1–3 byte prefix and cannot be
reliably identified in paths; `links`/`direct_observers` will be empty.

### Visibility

An identity is **hidden** when its pubkey is in `nodeBlacklist` or
`observerBlacklist`, or when any of its names — node, observer, or its
`inactive_nodes` name while it has no named `nodes` row — starts with a
`hiddenNamePrefixes` entry. A hidden target returns
`404` (same body as an unknown node). Hidden identities are omitted from
`links` and `direct_observers`, and `bidirectional_links` / `direct_observers`
count only what is listed. Names are read live on every request — including
cached reports — so **hiding** (a blacklist or prefix change, or a rename into
a hidden prefix) applies on the next request. Un-hiding by renaming — of a
neighbour or of the target itself — can take up to the 5-minute cache TTL
(plus the server's 30 s node cache for the target), because the name recorded
when the report was computed still counts. This errs on the side of hiding.

`neighbor_degree` counts every valid edge, including ones to a hidden
neighbour — it is a number, not an identity, so it does not leak who the
neighbour is (see `/api/reach-rank`). `degree_rank` and `nodes_with_edges`,
by contrast, are computed over the **visible** (ranked) population: a hidden
or blacklisted node never occupies a placement or is counted in the total,
so no rank gap or total reveals it.

### Caching & limits

- **Response cache:** computed responses are cached for **5 minutes** per
  `pubkey|days`. Polling faster than that returns the same report — clients
  should not expect sub-5-minute freshness. Both **visibility** (above) and
  the **rank fields** (`neighbor_degree`, `degree_rank`, `nodes_with_edges`,
  `rank_status`, `rank_snapshot_at`) are applied on every request, cached or
  not: visibility from a live name lookup, rank from the shared degree
  snapshot — so a cached body always reflects the current blacklist/prefix
  state and always matches `/api/reach-rank` for the same
  `rank_snapshot_at`.
- **Scan cap.** The final selection contains at most **200,000** matching observations.
  `window.truncated` is true only when an additional matching SQL row exists
  (including malformed rows that consume the cap but cannot be attributed).
  `days` and `since` describe the requested window, not the actual coverage.
  In V3 (integer timestamps), an over-cap scan is repeated with the newest
  matching observations first, ordered by observation timestamp descending
  and then observation ID descending. Only the retry's rows and truncation
  flag are used, from its own read snapshot with the same requested cutoff;
  intervening retention or new traffic can change the selection, including
  making it uncapped. `window.newest_first: true` identifies a truncated V3
  result with this guarantee. It is omitted for uncapped reports and V2
  (mixed legacy timestamp formats), where the original unordered scan is
  unchanged. Clients must not infer the order of a truncated result without
  this marker. No exact coverage start or end is reported. An initial scan
  below or at the cap needs only one query; the V3 fallback can cost a second
  scan and temporarily more allocations, but only one selection is attributed. A failed retry
  returns `500` and is not cached, not a misleading partial first result.
  Reported directions are supported by the processed evidence. Additional
  observations could reveal more links, observers or reverse directions,
  increase counts, and change link ordering or average SNR. Request fewer
  days for a smaller window. The all-time degree and rank come independently
  from the shared edge snapshot and still match `/api/reach-rank` at the
  same snapshot time.

### Response `400`

Returned when `:pubkey` is not a 64-char hex string.

```json
{ "error": "invalid pubkey: expected 64 hex chars" }
```

### Response `404`

Returned when the node is unknown or hidden (see Visibility).

```json
{ "error": "Not found" }
```

### Response `429`

Returned when the report is **cold** (not cached) and its build cannot be
admitted. At most two cold reports compute at once; up to eight distinct cold
build leaders may wait for a slot for up to three seconds without holding a
database connection while waiting for that slot. Visibility and ranking checks
can still query the database outside this limiter. A further distinct leader
gets 429 immediately when the queue is full, before allocating a wait timer.
An admitted leader gets 429 if
its wait expires before a slot becomes available. These are fixed internal
defaults, not operator/customizer settings.

Warm (cached) responses bypass this limiter. Concurrent requests for the
*same* node and window still share one computation and one queue admission;
the eight-leader cap does **not** bound all existing singleflight followers.
Nothing is cached for a shed request — retry after `Retry-After` seconds and
it recomputes normally. Existing request-cancellation/error and visibility
behavior is unchanged.

```
Retry-After: 2
```

```json
{ "error": "reach is busy computing other reports", "retryAfter": 2 }
```

### Response `500`

Returned when the scan fails, or when the live name lookup for visibility
fails — the endpoint fails closed rather than serving unfiltered data.

```json
{ "error": "reach computation failed" }
```

---

## GET /api/reach-rank

Reach leaderboard: nodes ranked by **all-time neighbour count** — the same Rank
shown on each node's Reach page. A historical count, **not** a measure of radio
quality, range or traffic.

- **Valid edge** = a `neighbor_edges` row whose endpoints are both MeshCore
  pubkeys (exactly 64 hex characters, case-insensitive) and differ from each
  other. Legacy rows that fail this (e.g. an empty endpoint) are ignored at
  computation time; nothing is deleted.
- **Neighbours** = distinct neighbours over valid edges (within the ingestor's
  edge retention). The same value is `neighbor_degree` on `/api/nodes/:pubkey/reach`.
- **Ranked population** = nodes with at least one valid edge that have a Reach
  page (a node row, or an observer row with a name) and are not
  node-blacklisted, observer-blacklisted or hidden by a hidden-name prefix on
  any current name: node name, observer name, or its `inactive_nodes` name
  while it has no named `nodes` row (a node that aged out). Hidden nodes never
  occupy a placement.
- **Rank** = 1 + the number of ranked nodes with strictly more neighbours
  (competition ranking: 1, 1, 3); ties are listed in pubkey order.
- A search or page returns the global placements — nothing is renumbered.

### Query Parameters

| Param    | Type   | Default | Description                                                     |
|----------|--------|---------|-----------------------------------------------------------------|
| `q`      | string | —       | Case-insensitive substring of name or pubkey; max 64 characters |
| `offset` | number | `0`     | Rows to skip within the (filtered) list; must be ≥ 0            |
| `limit`  | number | `50`    | Rows per page; above 100 → 100; zero, negative or non-numeric → 50 |

### Response `200`

```jsonc
{
  "snapshot_at": string (ISO),  // when the neighbour graph was read
  "total":   number,            // ranked nodes in the whole leaderboard
  "matched": number,            // rows matching q (== total without q)
  "offset":  number,
  "limit":   number,
  "q":       string,            // trimmed query
  "rows": [
    { "rank": number, "pubkey": string, "name": string, "neighbors": number }
  ]
}
```

`name` may be empty (clients fall back to the pubkey).

### Caching

Served from a shared snapshot with a **60 s** TTL (also behind the Reach page's
Rank). Once it expires, the previous snapshot keeps being served — with its own
`snapshot_at` — while one background rebuild refreshes it. Only a request that
finds no snapshot at all (at start-up, or after a failed start-up read) waits
for the read. A failed rebuild is retried at most every 15 s. Blacklist and hidden-prefix changes re-rank immediately without a
new DB read.

### Response `400`

`q` longer than 64 characters (or not UTF-8), or `offset` not a non-negative integer.

### Response `500`

No snapshot could be read (never an empty leaderboard).

```json
{ "error": "reach rank unavailable" }
```

---

## GET /api/prefix/suggest and GET /api/prefix/check

The Prefix API (#1808): which repeater key prefix is free where a new
repeater will stand. Other sites that help a user set up a repeater, and
from a later release the Prefix Tool, ask it before a key is made, so the
new repeater does not share a prefix with one next to it. Read-only:
nothing is stored or reserved.

**There is no field for a private key.** Send a place and, to check, a
prefix or a **public** key. A `near`, `key`, `prefix` or `keep` value
longer than 64 characters (a MeshCore private key is 128 hex digits) is
refused with `private_key_refused`, and the access log writes only the
route of an `/api/prefix/*` request (`/api/prefix/suggest`,
`/api/prefix/check`, or `/api/prefix/REDACTED` for any other path under
it), without the query string, so no point and nothing pasted is stored
next to the caller's address.

### The rule

The Prefix Tool's place rule (`public/prefix-place.js`, #1789, #1807,
#1959), in one place on the server:

- A repeater is **in reach** when it is within `reach` km of the place
  (great-circle distance), or, for `near=`, within two hops of that
  repeater in the published neighbour graph (ambiguous edges never count),
  or is that repeater itself.
- A repeater with no known distance (it or the place has no position) that
  is not heard is **not judged**: never near, never far, and its prefixes
  are never called free.
- A prefix is `taken` when a repeater in reach holds it, `not_judged` when
  only one that is not judged does, else `free`.
- First bytes `00` and `FF` are never suggested and never `free` (the
  firmware keygen re-rolls them, #1473).
- A suggestion is a free prefix. For 2 and 3 bytes its first byte is one
  the fewest repeaters in reach or not judged hold: free when there is one
  (`first_byte_free: true`). Packets with 1-byte hashes carry only the
  first byte.
- The size that counts is the sender's path hash size, not the holder's
  setting (the firmware matches a hop with `isHashMatch(path,
  pkt->getPathHashSize())`), so every repeater counts whatever hash size it
  uses itself.

Which repeaters count:

- Every repeater (`role` `repeater`) of the node list, whatever the region
  filter or the area scope: the radio does not care about either.
- Archived repeaters (`inactive_nodes`) last seen within
  `prefixApi.inactiveDays` (default 30) days. One silent for a week may be
  switched off and come back. Without a usable read of the archive both
  endpoints answer `503 not_ready` rather than leave those repeaters out:
  before the first read succeeds after a start, and once the last good
  read is `retention.nodeDays` (default 7) days old or older because every
  read since failed or nothing was read. Nothing is cached meanwhile; the
  next good read answers at once. The archive is read when packets are
  ingested (at most every 30 s) and, while there is no usable read, by a
  prefix request itself, at most once per retry delay (1 s, doubling up to
  30 s): so a failed read at startup, or a site that ingested nothing for
  `nodeDays`, answers again as soon as the archive can be read, without
  waiting for a packet. A request with a usable read never reads the
  archive, and none waits for a read already running (it answers `503`).
  A database without `inactive_nodes` has an empty archive and answers
  as usual. With `inactiveDays` 0 no archive is read.
- The archive read is one statement over both tables, so it also keeps
  each node-list row as it was then. A key that read saw in the node list
  that is in neither list now moved to the archive after it, and the
  ingestor moves a row as it is: until the next good read the key counts
  as that row archived (within `inactiveDays`), named, placed and hidden
  or not exactly as it was. An archive row of that key in that read is
  older than the move (a node that came back keeps its old row) and is not
  used. The same holds for a key the node list has not caught up with yet
  (the node list is a 30 s snapshot of its own). A key that read has no
  row for (one added while every read since failed) is handled like a
  hidden repeater until the next good read: nothing is known of it.
- A row that cannot be read as typed (a coordinate stored as text, for
  example) is read again as stored and keeps its key, name and role. A
  repeater then counts without a position: `not_judged`, listed with
  `why` `no_position`, as a repeater with no position does; another role
  does not count. When such a row's role is not text either (a number in
  a column without a type), it blocks its prefixes like a repeater
  without a position (`not_judged`) and is counted, but is never listed,
  named or placed. A row that reads as typed has a role that is text, so
  a number there (the schema's `TEXT` column stores one as text) is a
  role other than `repeater` and does not count. When such a row's name
  cannot be read (not text, or nothing of the row can be read again), it
  is handled like a hidden repeater: whether it is hidden is not known.
  A NULL coordinate is no position, as before.
- **Hidden and blacklisted repeaters** (`nodeBlacklist`,
  `observerBlacklist`, `hiddenNamePrefixes`) block their prefixes **at every
  place alike**, answered `not_judged`. They are never counted, listed,
  named or placed, their position is never used, and a hidden node never
  joins two repeaters in the two-hop rule. So the answer for their prefix
  is the same at every point: asking many points maps nothing. It does
  show that a hidden repeater may hold the prefix: `not_judged` with empty
  holder lists comes only from a hidden holder, a row whose role cannot be
  read or whose name cannot be read, a key the last archive read has no
  row for (above), or a reserved first byte (`00`/`FF`, with
  `reserved: true`). `near=` a hidden or blacklisted key answers exactly
  like an unknown key.
- A repeater the node list leaves out by `geo_filter` (outside the site's
  area) counts and blocks by distance like any other, but is never listed,
  named, placed or used for `nearest_same_km`, and is not a `near=` place.

### Query Parameters

Both endpoints take exactly one place and an optional reach:

| Param     | Type   | Default | Description |
|-----------|--------|---------|-------------|
| `at`      | string | —       | `<lat>,<lon>` in decimal degrees, rounded to 3 decimals (about 100 m) before any use, cache key or answer. `0,0` and out-of-range points are refused. |
| `postnr`  | string | —       | A postnummer (4 digits): its DAGI label point, a point inside it. A street postcode uses its group's (the answer's `place.code` is the group key). |
| `kommune` | string | —       | A kommunekode (4 digits, e.g. `0751`): its DAGI label point. |
| `near`    | string | —       | A repeater's 64-hex public key: distance from its position as the node list has it (not rounded, as in the Prefix Tool), plus its heard neighbours within two hops. Only the echoed `place.lat`/`lon` is rounded to 3 decimals. |
| `reach`   | number | 50      | Whole km, 1 to the site limit (`maxHopDist` × 111.32 km, rounded; `rule.reach_max_km`). Absent: `prefixApi.defaultReachKm`, never above the site limit. |

`/api/prefix/suggest` also takes:

| Param   | Type   | Default | Description |
|---------|--------|---------|-------------|
| `bytes` | number | 2       | Prefix size: 1, 2 or 3 bytes. |
| `count` | number | 5       | Suggestions, 0 to `prefixApi.maxCount` (10). 0 gives the summary only. |
| `keep`  | string | —       | A shown prefix (hex), returned first while it may stay: free, and for 2 and 3 bytes a first byte no more shared than the best there is. |

`/api/prefix/check` takes exactly one of:

| Param    | Type   | Description |
|----------|--------|-------------|
| `prefix` | string | 2, 4 or 6 hex digits. |
| `key`    | string | A 64-hex public key: one result each for its 1-, 2- and 3-byte prefix, with the key itself left out of its own holders. A hidden or blacklisted key is not left out: its prefixes are `not_judged` with empty holder lists, as for any prefix only a hidden repeater holds. So the answer, like `prefix=` with the key's first 6 hex digits, does show that a hidden repeater holds that 3-byte prefix, which for a full key nearly always means the key itself is hidden. |

Unknown parameters are ignored.

### Response `200` — suggest

```jsonc
{
  "v": 1,
  "place": { "kind": "point", "lat": 55.719, "lon": 12.518 },
    // kind: point | postnr | kommune | node; code (postnr, kommune) and name
    // (postnr, kommune, node) when there is one; lat/lon rounded to 3
    // decimals (near= measures from the unrounded position), null for a
    // picked repeater without a position
  "rule": { "reach_km": 50, "reach_max_km": 200, "neighbours": false, "inactive_days": 30 },
    // neighbours: heard neighbours counted (near= with a published graph)
  "counts": { "in_reach": 503, "outside": 1346, "not_judged": 151 },
  "first_bytes": { "free_here": 35, "held_only_not_judged": 18, "free_network": 2, "usable": 254 },
    // free_here: first bytes no repeater in reach or not judged holds;
    // free_here + held_only_not_judged: free by distance and neighbours alone
  "free": { "bytes": 2, "free": 64514, "usable": 65024 },
  "suggestions": [
    { "prefix": "C47F", "first_byte_free": true, "nearest_same_km": null },
    { "prefix": "57CC", "first_byte_free": true, "nearest_same_km": 133.0,
      "outside": [ { "public_key": "57cc…", "name": "…", "km": 133.0, "why": "outside" } ] }
  ]   // random order, keep first; [] when none is free or count=0
}
```

`Cache-Control: no-store` (the picks are random).

### Response `200` — check

```jsonc
{
  "v": 1, "place": { … }, "rule": { … }, "counts": { … },
  "results": [
    {
      "bytes": 2, "prefix": "5A2E",
      "status": "taken",          // free | taken | not_judged
      "reserved": false,          // first byte 00/FF: never free (not_judged unless taken)
      "first_byte_free": false,   // 1 byte: status is free
      "nearest_same_km": 8.4,     // nearest listed holder at any distance; null for none
      "in_reach":   [ { "public_key": "5a2e…", "name": "…", "km": 8.4, "why": "distance" } ],
      "outside":    [ { "public_key": "5a2e…", "name": "…", "km": 68.3, "why": "outside" } ],  // ≤ 20, nearest first
      "outside_total": 1,
      "not_judged": []            // listed holders with no known distance; km null
    }
  ]
}
```

A holder's `why` is `distance`, `neighbours`, `distance+neighbours`,
`picked`, `outside` or `no_position`; `hops` (1 or 2) is present when it
was heard. Lists are `[]`, never null. `Cache-Control: private, max-age=60`:
the caller may keep an answer for a minute, a shared cache may not, so no
proxy keeps naming a repeater after it is hidden.

### Errors

The body is `{ "error": string, "code": string }`; the message never echoes
what was sent.

| Status | `code` |
|--------|--------|
| 400 | `place_missing`, `place_ambiguous`, `bad_point`, `bad_place`, `bad_node`, `bad_reach`, `bad_bytes`, `bad_count`, `bad_prefix`, `private_key_refused`, `place_kind_unsupported` (postnr or kommune with DAGI off), `bad_path` (see below) |
| 404 | `place_unknown` (no such postnr or kommune), `node_unknown` (no such repeater; hidden and blacklisted keys answer exactly the same), `disabled` (`prefixApi.enabled: false`) |
| 429 | `rate_limited`, with `Retry-After` |
| 503 | `not_ready`: the node list is not loaded yet, or, with `prefixApi.inactiveDays` above 0, there is no usable read of the archive of inactive nodes (see "Which repeaters count" above) |

An unclean path that the router would clean to one under `/api/prefix`
(`//api/prefix/check`, `/api/./prefix/…`, `/api/prefix/../prefix/…`) is
answered `400 bad_path`, not redirected: the router's usual `301` repeats
the query in `Location`, and the query may hold something that must not
travel again. Send the clean path.

### Limits, caching and cost

- `prefixApi.perMinute` (60) per client address, IPv6 per /64, counted like
  the other per-IP limits: behind a local proxy that is not in
  `webSocket.trustedProxies` it is not enforced (one warning is logged).
  `prefixApi.globalPerMinute` (1200) is one budget for all callers
  together, so the CPU stays bounded even then.
- Served from memory: an index over the node snapshot (rebuilt when the
  30 s node snapshot, the archived repeaters, the hidden set, the
  blacklists or the neighbour graph change) and one distance pass per new
  place. No packet scan and no database query per request, except one
  read of the archive while there is no usable read of it (above). The
  classification of a place is kept in an LRU of 1,024 places.
- Another site's **browser** can read the answers only when the operator
  lists its origin in `corsAllowedOrigins` (empty by default). A server can
  call it directly.

### Stable contract

Every answer carries `"v": 1`. Within v1 fields are only ever added:
ignore fields you do not know. A breaking change gets new paths
(`/api/prefix/v2/…`), with v1 kept for one release.

---

## GET /api/packets

Paginated packet (transmission) list with filtering.

### Query Parameters

| Param        | Type   | Default | Description                                        |
|--------------|--------|---------|----------------------------------------------------|
| `limit`      | number | `50`    | Page size                                          |
| `offset`     | number | `0`     | Pagination offset                                  |
| `type`       | string | —       | Filter by numeric payload type                    |
| `excludeTypes` | string | —     | Comma-separated numeric payload types (0–15), excluded before pagination |
| `route`      | string | —       | Filter by route type                               |
| `region`     | string | —       | Filter by region (IATA code substring)             |
| `observer`   | string | —       | Filter by observer ID                              |
| `hash`       | string | —       | Filter by packet hash                              |
| `since`      | string | —       | Only packets first heard after this time (RFC 3339); see below |
| `until`      | string | —       | Only packets first heard before this time (RFC 3339); see below |
| `node`       | string | —       | Filter by node pubkey                              |
| `nodes`      | string | —       | Comma-separated pubkeys or node names (multi-node filter); see below |
| `order`      | string | `DESC`  | Sort direction: `asc` or `desc`                    |
| `groupByHash`| string | —       | Set to `"true"` for grouped response               |
| `expand`     | string | —       | Set to `"observations"` to include observation arrays |
| `maxObservations` | integer | — | With `expand=observations`: the most observations in one answer (#1502) |
| `afterId`    | integer | —       | Keyset cursor: only transmissions with an id above it (#1502) |

`since` and `until` go by when a packet was **first heard** by any observer
(`first_seen`), and the bounds themselves are not included (they are with
`nodes`). A packet first heard before `since` and heard again inside the window
is left out, whether the answer comes from memory or from the database (#1692).
`first_seen` is the time the ingestor stored the first copy, by its own clock
(#1370). A later copy never moves it, even when the ingestor's clock has
stepped back, so memory and the database agree without a restart (#1725). Only
the one-time merge of old rows with the same content (#215) can lower it.
A time with an offset (`+02:00`, sent as `%2B02:00`) is read as that moment; a
time without a zone is not converted, so send UTC with a `Z`.

`excludeTypes=11` excludes CONTROL transmissions before `limit`, `offset`, and
`total` are calculated, for both raw and `groupByHash=true` responses. It uses
the same filtering in memory and in the SQLite fallback. It does not delete
packets or affect WebSocket delivery or packet-detail endpoints.

The list accepts at most 16 entries and 64 characters. Whitespace around entries
is trimmed; duplicates collapse. Empty/omitted means no exclusion. Codes 0–15
include reserved wire types; unknown/NULL stored types remain in the result.
An overlapping `type` inclusion and exclusion returns no packets for that type.
Malformed values, repeated `excludeTypes` parameters, and a nonempty exclusion
combined with `nodes` return HTTP 400. Use `node` for a supported single-node
combination. All other existing filters continue to compose normally.

`nodes` matches each entry exactly (case-sensitive) against a node's public
key or name. Whitespace around entries is trimmed, empty entries are dropped
and duplicates collapse, before any node lookup. The list accepts at most 50
distinct entries, 100 comma-separated entries (empty and duplicate ones
included) and 4096 characters; a list over any of these bounds returns HTTP
400 before any lookup, query or packet-store lock (#335). 50 full 64-character
public keys separated by `, ` fit in 3,298 characters. A list of only empty
entries returns an empty page, as before. Results, ordering (`order`) and
pagination (`limit`, `offset`) are unchanged for lists within the bounds. No
UI page sends `nodes`; the Packets page uses the single `node` filter.

`maxObservations=N` (#1502) caps an expanded answer by observations as well as
by `limit`. The page ends before the packet that would take it over `N`, but
always holds at least one packet, so a client paging through moves on. A cut
answer adds `"truncated": true` and `"nextOffset"` (the `offset` of the next
page); an answer under the cap is byte-for-byte the answer without the
parameter. `N` is clamped to `listLimits.expandedObservationsMax` (default
20000); a value that is not a positive integer returns HTTP 400, on every
branch, `nodes` included. Without `expand=observations`, on the `nodes` list
(which never expands observations) and on the SQLite fallback (a
`since`/`until` older than the in-memory window, which returns no observation
arrays), a valid value changes nothing. Live's replay pages with it; no other
page sends it.

`afterId=N` (#1502) keeps only transmissions with an id above `N`. It is a
filter applied before `offset`, `limit` and `total`, on the in-memory store
and on the SQLite fallback alike. A client that pages forward with
`order=asc&afterId=<last id of the previous page>` cannot skip packets when
the store evicts its oldest packets between two pages, which moves every
`offset`. A value that is not a non-negative integer returns 400, and so does
a value above 0 together with `nodes` or `groupByHash=true` (those lists do not
apply it; ignoring it would make a paging client loop). Live's replay pages
with it.

**Database fallback limits (#1697).** A `since`/`until` window that reaches
packets no longer in memory is read from SQLite (raw list and
`groupByHash=true`). That read stops after
`packetsSqlFallback.timeoutSeconds` (default 8); the answer then comes from
memory with `"partial": true`, as when the read fails. At most
`packetsSqlFallback.maxConcurrent` (default 2) such reads run at once; a
further one waits up to 1 s for a turn and is then refused:

```json
HTTP 429, Retry-After: 2
{ "error": "too many packet history queries at once", "retryAfter": 2 }
```

A window inside memory never reaches either limit.

The Packets page refetches when its type selection or Hide CONTROL checkbox
changes, so excluded traffic cannot fill the fetched page. Live updates are
still filtered locally. Pinned-hash views omit these exclusions so a direct
packet link remains visible.

### Response `200` (default)

```jsonc
{
  "packets": [Packet],    // see Packet Object below (observations stripped unless expand=observations)
  "total":   number,
  "limit":   number,
  "offset":  number,
  "truncated":  true,     // only when maxObservations cut the page (#1502)
  "nextOffset": number    // only with truncated
}
```

### Response `200` (groupByHash=true)

Rows are sorted by `latest` (newest first); rows with the same `latest` go by
`id`, the newest transmission first (#1578).

```jsonc
{
  "packets": [
    {
      "id":                number,       // the transmission's id (as in WebSocket frames)
      "hash":              string,
      "first_seen":        string (ISO),
      "count":             number,       // observation count
      "observer_count":    number,       // unique observers
      "latest":            string (ISO),  // newest reception, else first_seen; as "YYYY-MM-DDTHH:MM:SS.sssZ" (#1578)
      "observer_id":       string | null,
      "observer_name":     string | null,
      "path_json":         string | null,
      "payload_type":      number,
      "route_type":        number,
      "raw_hex":           string (hex),
      "decoded_json":      string | null,
      "observation_count": number,
      "snr":               number | null,
      "rssi":              number | null
    }
  ],
  "total": number
}
```

### Response `200` (nodes=... multi-node)

```jsonc
{
  "packets": [Packet],
  "total":   number,
  "limit":   number,
  "offset":  number
}
```

### Response `400` (nodes=... over its bounds)

Shared error shape; the message names the bound that was exceeded:

```json
{ "error": "nodes accepts at most 50 distinct entries" }
```

The other two messages are `nodes accepts at most 100 comma-separated entries`
and `nodes must be at most 4096 characters`.

### Hidden identities (#1023)

The ADVERT and ANON_REQ packets of a hidden identity (its key in
`nodeBlacklist` or `observerBlacklist`, or its current node, inactive-node or
observer name starting with a `hiddenNamePrefixes` entry) are not served —
they carry its full public key, and an advert also its name and position.
They are left out of this list (also grouped, with `node=`/`nodes=` and in
the SQL history fallback) and of `total`, and `GET /api/packets/:id`,
`/api/packets/:hash/path` answer `404` and `/api/traces/:hash` an empty
list, as for an unknown packet; batch observations, node health
`recentPackets`, observer analytics `recentPackets`, the audio lab and the
WebSocket leave them out too. The newest advert's own name counts as the
current name, so a first 🚫 advert is hidden before the nodes row is
updated. Hiding follows the current state: renamed back, all of the node's
adverts are served again, within about 30 s. Counts (`/api/stats`, per-type
analytics) still include them.

Packets a hidden identity relayed or sent stay served (#1023 M2), but its
full key is never in them: a `resolved_path` entry (top level, per
observation, grouped, SQL fallback, batch observations, node health,
observer analytics and the WebSocket frame with its nested `packet`) is
`null`, exactly like a hop that did not resolve. `/api/packets/:hash/path`
leaves the hop out of `points` (the branch's `hops` count is unchanged) and
never estimates another hop's position from it; an observation the hidden
identity heard as an observer is left out of it whole. `/api/resolve-hops`
lists it neither as a candidate nor as `bestCandidate`. The ping-bot reply
of `/api/channels/:hash/messages` (`botReply.text`) shows the hidden relay
by its raw path prefix, never by its name or key. `/api/packets?node=` and
`?nodes=` with a hidden identity's key or name answer an empty list (a
`nodes` list keeps its visible entries).

Aggregate and analytics endpoints and node-page sections never name, key or
position a hidden identity in its node role either (#1023 M3). A hop through it is shown as
its raw prefix, like a hop that resolves to no node: `/api/nodes/:pubkey/paths`
(where it is grouped with the same route through an unresolved hop) and the
`topHops` of `/api/analytics/hash-sizes`; `POST /api/paths/inspect` never
picks it, as a hop or as an alternative. It is left out of the node lists of
`/api/nodes/:pubkey/neighbors` (also as an ambiguous neighbour's candidate),
`/api/analytics/neighbor-graph`, `/api/analytics/topology`,
`/api/analytics/distance` (`topHops`, `topPaths`), `/api/analytics/hash-sizes`
(`multiByteNodes`, `oneByteNodes`, `multiByteCapability`), `/api/analytics/hash-collisions`
(a collision left with one node is no longer listed), `/api/analytics/hop-depth`
(`unscopedByRepeater`), `/api/scope-stats` (repeaters and originating nodes
per region, bridges, scope adoption per area), `/api/nodes/clock-skew`,
`/api/observers/:id/neighbors` and `/api/observers/neighbors` (as a reported
neighbour) and `/api/ping-scores` (`relayLeaderboard`; cut to ten when the
board is built, so it may show fewer rows). The stations of the
ping-score records (`deepestNode*`/`farthestNode*` of `farthestPing`,
`mostHopsPing`, … and `thisWeek`) are the observers that heard the ping, so
they follow the observer rule below. `senderLeaderboard` keys channel display names,
which are not treated as identities (channel messages stay served).
`/api/analytics/gps-sanity` runs its check without the hidden node: it is
not flagged and is no neighbour in a visible node's cluster, and
`totalRealGps`/`evaluated` do not count it. The link history
`/api/observers/:id/neighbors/:pubkey/metrics` of a hidden neighbour answers
like a link never reported. Its own `/api/nodes/:pubkey/clock-skew` and
`/battery` answer `404` like its detail, and `POST /api/my-mesh/summary`
answers it as `{"key", "found": false}`, exactly like an unknown key; there
an `observerBlacklist` key is hidden too. Counts, histograms and summaries
keep their meaning over all traffic. Cached results are filtered when
served, so hiding follows the identity's current state there as well; two
exceptions follow within their 30 s cache: `/api/scope-stats` (filtered
where it is built) and, in `/api/analytics/gps-sanity`, the cluster centre
of a visible node whose neighbour was hidden after the cached pass (the
hidden node itself is left out at once). A key
that is only in `observerBlacklist` still has its node detail, node-page
sections and node lists (`/api/nodes`, `/api/nodes/bulk-health`) served; the
aggregates leave it out.

**Observers are public.** Hiding by `hiddenNamePrefixes` or `nodeBlacklist`
applies to the node role only. A hidden node that is also an observer (it
reports over MQTT) stays served in its observer role, with its observer
name, key and position: `/api/observers` (the Map's observer marker),
`/api/observers/:id` with its `/analytics`, `/metrics`, `/neighbors` and
`/daily`, `/api/observers/daily`, the reporting observer (`observerId`,
`observerName`) of `/api/observers/neighbors`,
`/api/observers/clock-skew`, `/api/observers/metrics/summary`, the
observers of `/api/analytics/topology` (`observers`, the `perObserverReach`
keys, `multiObsNodes[].observers`, `bestPathList[].observer_id`/`observer_name`),
`observerLeaderboard` and the record stations (`deepestNodePubkey`/`Name`,
`farthestNodePubkey`/`Name`) of `/api/ping-scores`, the observers named in
node-page sections (`observer_id`/`observer_name` of `recentAdverts` with
their `observations` and of the opt-in `recentAdvertsByRoute` rows in
`/api/nodes/:pubkey`, of `recentPackets` in `/health`, and of
`observerCoverage` in `/analytics`; `clockSkew.recentHashEvidence[].observers`
of `/analytics` and `recentHashEvidence[].observers` of `/clock-skew`;
`neighbors[].observers` of `/neighbors`), and `observer_id`/`observer_name` of the
packets it heard (the packet list, `/api/traces/:hash`, batch observations,
the audio lab). In its node role it stays hidden in those same responses: it
is in no node list, node detail, neighbour list or node entry
(`topRepeaters`, `topPairs`, `multiObsNodes[].pubkey`, `bestPathList[].pubkey`,
`perObserverReach` ring nodes), and it is not listed as a reported neighbour.
The observer position is the position of the node with the observer's key,
so a hidden node that is an observer has its position served this way: to
keep it private, turn the location off on the device. Two packet rules of M1/M2 still apply to it: its own
adverts and ANON_REQ packets are not served (they carry its node identity),
and `/api/packets/:hash/path` leaves out the observation it heard. One
older rule also applies to it: the Heard By lists (`directObservers`,
`relayObservers`) of `/api/nodes/:pubkey/health` and
`/api/nodes/bulk-health`, and `heard` of `POST /api/my-mesh/summary`, leave
out every hidden identity (#76), its observer role included. Apart from that, only
`observerBlacklist` hides an observer in its observer role
(owner decision on #1023, 2026-12-03). In `/api/analytics/topology` an
observer-blacklisted observer's `observers` entry and `perObserverReach` key
are left out, it is removed from `multiObsNodes[].observers` (a node left
with one observer leaves `multiObsNodes`), and a `bestPathList` entry whose
best observer it is goes; in `/api/ping-scores` it leaves
`observerLeaderboard`, and a record it is the station of keeps its numbers
with the station fields left out. It also leaves `/api/observers`,
`/api/observers/daily` and `/api/observers/neighbors` (as the reporting
observer), and `/api/observers/:id`, `/:id/daily`, `/:id/neighbors` and
`/:id/neighbors/:pubkey/metrics` answer `404`. It is **not** filtered from
the other responses listed above: `/api/observers/:id/analytics` and
`/metrics`, `/api/observers/clock-skew`, `/api/observers/metrics/summary`,
the observers named in node-page sections (`recentAdverts` and
`recentAdvertsByRoute` of `/api/nodes/:pubkey`, `recentPackets` of
`/health`, `observerCoverage` and `clockSkew.recentHashEvidence[].observers`
of `/analytics`, `recentHashEvidence[].observers` of `/clock-skew`,
`neighbors[].observers` of `/neighbors`) and `observer_id`/`observer_name` of the packets it heard
(`/api/packets`, `/api/packets/:hash` and its observations) can still name
it. The Heard By lists (`directObservers`, `relayObservers`) of `/health`
and `/api/nodes/bulk-health`, and `heard` of `POST /api/my-mesh/summary`,
leave it out. The ingestor drops every message of a blacklisted observer (packets,
status and metrics), so all of this concerns data from before it was
listed.

---

## GET /api/packets/timestamps

Lightweight endpoint returning only timestamps for timeline sparklines.

### Query Parameters

| Param   | Type   | Required | Description                       |
|---------|--------|----------|-----------------------------------|
| `since` | string | yes      | ISO timestamp lower bound         |

### Response `200`

Returns a JSON array of timestamps (strings or numbers):

```jsonc
["2025-07-17T00:00:01.000Z", "2025-07-17T00:00:02.000Z", ...]
```

### Response `400`

```json
{ "error": "since required" }
```

---

## GET /api/packets/:id

Single packet detail with byte breakdown and observations.

### Path Parameters

| Param | Type   | Description                                              |
|-------|--------|----------------------------------------------------------|
| `id`  | string | Packet ID (numeric) or 16-char hex hash                  |

### Response `200`

```jsonc
{
  "packet": Packet,                  // full packet/transmission object
  "path":   [string],                // parsed path hops (from packet.paths or [])
  "breakdown": {                     // byte-level packet structure
    "ranges": [
      {
        "start":  number,            // byte offset
        "end":    number,
        "label":  string,
        "hex":    string,
        "value":  string | number | null
      }
    ]
  } | null,
  "observation_count": number,
  "observations": [
    {
      "id":              number,
      "transmission_id": number,
      "hash":            string,
      "observer_id":     string | null,
      "observer_name":   string | null,
      "direction":       string | null,
      "snr":             number | null,
      "rssi":            number | null,
      "score":           number | null,
      "path_json":       string | null,
      "timestamp":       string (ISO),
      "raw_hex":         string (hex),
      "payload_type":    number,
      "decoded_json":    string | null,
      "route_type":      number
    }
  ]
}
```

### Response `404`

```json
{ "error": "Not found" }
```

---

## POST /api/decode

Decode a raw packet without storing it.

### Request Body

```jsonc
{
  "hex": string              // required — raw hex-encoded packet
}
```

Capped at **4096 bytes** before parsing (see
[Request-body byte caps](#request-body-byte-caps)). The largest frame the decoder
can accept is 1 header + 4 transport codes + 1 path-length byte +
`MAX_PATH_SIZE` (64) path bytes + `MAX_PACKET_PAYLOAD` (184) payload bytes =
254 bytes, i.e. 508 hex characters, i.e. a ~520-byte body — roughly 7x headroom.

### Response `200`

```jsonc
{
  "decoded": {
    "header":  DecodedHeader,
    "path":    DecodedPath,
    "payload": object
  }
}
```

### Response `400`

```json
{ "error": "hex is required" }
```

### Response `413`

```json
{ "error": "request body too large (max 4096 bytes)" }
```

---

## POST /api/packets/observations

Return the stored observations for several packets in one call. Used by the
packets table when a non-observer sort needs the child observations of the
groups it is about to render.

### Request Body

```jsonc
{
  "hashes": string[]         // required — content hashes, at most 200
}
```

Capped at **65536 bytes** before parsing (see
[Request-body byte caps](#request-body-byte-caps)). A full 200-hash request
serializes to ~3.8 KB, so the byte cap leaves roughly 17x headroom and the
200-hash limit below is what a client actually meets first.

### Response `200`

```jsonc
{
  "results": {
    "<hash>": [ Observation, ... ]   // one entry per requested hash
  }
}
```

An empty `hashes` array returns `{"results": {}}`. A hash with no stored
observations gets an empty array.

### Response `400`

```json
{ "error": "too many hashes (max 200)" }
```

```json
{ "error": "invalid JSON body" }
```

### Response `413`

```json
{ "error": "request body too large (max 65536 bytes)" }
```

---

## GET /api/observers

List all observers with packet counts.

### Response `200`

```jsonc
{
  "observers": [
    {
      "id":              string,
      "name":            string | null,
      "iata":            string | null,      // region code
      "last_seen":       string (ISO),
      "first_seen":      string (ISO),
      "packet_count":    number,
      "model":           string | null,      // hardware model
      "firmware":        string | null,
      "client_version":  string | null,
      "radio":           string | null,
      "battery_mv":      number | null,      // millivolts
      "uptime_secs":     number | null,
      "noise_floor":     number | null,      // dBm
      "packetsLastHour": number,             // computed, not from DB
      "lat":             number | null,      // from matched node
      "lon":             number | null,      // from matched node
      "nodeRole":        string | null,      // from matched node
      "role":            "exitnode" | null,  // #1247, see below
      "role_source":     "device" | "rule" | null,
      "role_hint":       "exitnode" | null,  // #1282, see the detail
      "role_hint_basis": object              // #1282; only for a candidate, see the detail
    }
  ],
  "server_time": string (ISO)                // server's current time
}
```

---

## GET /api/observers/:id

Single observer detail.

### Response `200`

```jsonc
{
  "id":              string,
  "name":            string | null,
  "iata":            string | null,
  "last_seen":       string (ISO),
  "first_seen":      string (ISO),
  "packet_count":    number,
  "model":           string | null,
  "firmware":        string | null,
  "client_version":  string | null,
  "radio":           string | null,
  "battery_mv":      number | null,
  "uptime_secs":     number | null,
  "noise_floor":     number | null,
  "packetsLastHour": number,
  "nodeRole":        string | null,          // the observer's own node role; null: no node row (unknown)
  "role":            "exitnode" | null,
  "role_source":     "device" | "rule" | null,
  "role_hint":       "exitnode" | null,
  "role_hint_basis": {                       // omitted unless the observer is a candidate
    "nodeRole":            string,           // the observer's own node role, one of exitNodeHint.roles
    "sessionReqPerDay":    number,           // one decimal
    "activeHours":         number,           // distinct UTC hours of the day (0-24) with session REQs
    "anonReqPerDay":       number,           // one decimal
    "loginsHeardByOthers": number,
    "sessionDestinations": number,           // distinct dest bytes logged into
    "medianAnonGapSec":    number | null,    // null with fewer than two logins
    "daysPresent":         number,           // hours the observer uploaded ÷ 24, two decimals
    "coverageHours":       number,           // hours of the window the server has counted
    "checks": {                              // each: true / false, null when the condition is off
      "loginsHeardByOthers": boolean | null,
      "sessionReqPerDay":    boolean | null,
      "activeHours":         boolean | null,
      "anonReqPerDay":       boolean | null,
      "medianAnonGapSec":    boolean | null
    },
    "flagged":      boolean,                 // every enabled check passed
    "suppressedBy": "device" | "rule" | null // role_source, when it hides the hint
  }
}
```

`role` / `role_source` (#1247, list and detail): an Exit node is an observer
that bridges the mesh to the internet. `"device"`: the observer sent `role`
in its MQTT `/status` JSON. It wins over every rule, also when it sent
`"role": ""` to withdraw it (then `role` is null), and a value other than
`exitnode` is served as null. `"rule"`: the device never sent the key and its
`firmware` or `client_version` starts with a `firmwarePrefix` of the server's
`observerRoleRules` (default `meshmaster-agent`; case-insensitive; as sent or
after one leading `meshcore/`; #1293). Both keys are always present. A label only: it
grants no access and does not change how packets are trusted.

`role_hint` / `role_hint_basis` (#1282, list and detail): a weaker third source, "behaves like an exit node", from the
observer's own traffic over the last `exitNodeHint.windowDays` days. A
candidate is an observer whose own node role (the nodes table) is in
`exitNodeHint.roles`; an observer with no known node role is not one. Its
logins are ANON_REQs carrying its full key (`srcPubKey`, or the legacy
`ephemeralPubKey`) that another observer heard; their dest bytes are its
session destinations; a login only the observer itself uploaded does not
count. Session REQs are REQs whose src byte is the observer's first byte,
sent to a session destination, counted once per transmission whoever heard
them (the observer's own uploads included). Rates are per day present. `role_hint` is `"exitnode"` only when
`flagged` is true and `role_source` is null; a device that sent `role`
(any value) or a matching rule hides it, and `suppressedBy` says which.
`role_hint` is always present; `role_hint_basis` is sent for every
candidate while `exitNodeHint.enabled` is true, flagged or not. The
measurements are counted in memory at ingest and evaluated at most once
every 60 s. The list and the detail serve the same evaluation, but the list
response is cached for 30 s, so after a re-evaluation the list can lag the
detail by up to about 30 s. The detail also serves `nodeRole`, as the list
does, so a client can tell an unknown node role (`null`, not a candidate
for lack of a basis) from a known role outside `exitNodeHint.roles`.

### Response `404`

```json
{ "error": "Observer not found" }
```

---

## GET /api/observers/:id/analytics

Per-observer analytics.

### Query Parameters

| Param  | Type   | Default | Description              |
|--------|--------|---------|--------------------------|
| `days` | number | `7`     | Lookback window          |

### Response `200`

```jsonc
{
  "timeline": [
    { "label": string, "count": number }    // bucketed by hours/days
  ],
  "packetTypes": {
    "4": number,                             // keyed by payload_type number
    "5": number
  },
  "nodesTimeline": [
    { "label": string, "count": number }    // unique nodes per time bucket
  ],
  "snrDistribution": [
    { "range": string, "count": number }    // e.g. "6 to 8"
  ],
  "recentPackets": [Packet]                 // last 20 enriched observations
}
```

---

## GET /api/observers/:id/daily

One observer's daily score summary (#1397 M5). After each UTC day closes the
ingestor writes one row per observer that reported that day to
`observer_daily`; the rows outlive packet retention. Read-only.

- **A day without a row is left out**: the observer reported nothing that day,
  or the day is not summarised.
- **Constant scores.** `lowSnrCount` counts the observations with a score and
  an SNR below 0 dB (0 dB itself is not low), `lowSnrScore1000` those of them
  scored exactly 1000. Some observer software fills in 1000 on every packet;
  there the two are equal. A radio scoring at SF8 cannot reach 1000 below
  0 dB. One that scores as if at SF10 can, on a short frame just below 0 dB,
  so judge the share over many packets.
- **`backfilled: true`** marks a day computed later from the retained packets
  rather than right after it closed.
- **The day** is the UTC day the server received the observation. A buffer that
  an offline observer delivers late counts on the day it arrives.
- **SNR limits.** An SNR outside ±100 dB counts as missing.
- **Visibility.** A blacklisted observer (`observerBlacklist`) answers `404`.
- **Missing table.** Until the ingestor has created the tables the answer is
  `available: false` with no `days`.

### Query Parameters

| Param  | Type   | Default            | Description |
|--------|--------|--------------------|-------------|
| `from` | string | `to` minus 89 days | First UTC day, `YYYY-MM-DD` |
| `to`   | string | yesterday (UTC)    | Last UTC day, `YYYY-MM-DD`, inclusive; at most 731 days from `from` |

### Response `200`

```jsonc
{
  "observerId": string,            // lower case; the path id is matched in any case
  "from": "YYYY-MM-DD",
  "to": "YYYY-MM-DD",
  "available": boolean,            // false until the ingestor created the tables
  "days": [                        // oldest first; empty for an unknown observer
    {
      "day": "YYYY-MM-DD",
      "backfilled": boolean,
      "observations": number,      // reported that day
      "scored": number,            // with the firmware's packet score
      "snrCount": number,          // with an SNR
      "snrMedian": number | null,  // dB
      "lowSnrCount": number,       // with a score and SNR < 0 dB
      "lowSnrScore1000": number,   // of those, score 1000
      "sf": number,                // network SF the row was computed with
      "marginMedian": number | null,    // dB, SNR minus the firmware's threshold at sf
      "thresholdCount": number,         // observations the threshold was inferred from
      "thresholdMedian": number | null, // dB; about -10 for SF8, -15 for a radio scoring as if at SF10
      "thresholdSpread": number | null  // dB, interquartile range
    }
  ]
}
```

A median is `null` without a sample.

### Errors

| Status | When |
|--------|------|
| `400`  | Malformed date, `from` after `to`, a range over 731 days, or an id over 128 characters |
| `404`  | The observer is blacklisted |
| `500`  | The database could not be read |

---

## GET /api/observers/daily

`GET /api/observers/:id/daily` for every observer with a row in the range, in
observer id order (#1397 M5). Blacklisted observers are left out. Inactive
observers are kept, unlike on `GET /api/observers`. The answer is cached until
the ingestor writes a day.

### Query Parameters

| Param  | Type   | Default            | Description |
|--------|--------|--------------------|-------------|
| `from` | string | `to` minus 29 days | First UTC day, `YYYY-MM-DD` |
| `to`   | string | yesterday (UTC)    | Last UTC day, `YYYY-MM-DD`, inclusive; at most 92 days from `from` |

### Response `200`

```jsonc
{
  "from": "YYYY-MM-DD",
  "to": "YYYY-MM-DD",
  "available": boolean,            // false until the ingestor created the tables
  "observers": [
    { "observerId": string, "days": [ /* as GET /api/observers/:id/daily */ ] }
  ]
}
```

### Errors

| Status | When |
|--------|------|
| `400`  | Malformed date, `from` after `to`, or a range over 92 days |
| `500`  | The database could not be read |

---

## GET /api/observers/:id/relays

The repeaters an observer's traffic depends on, over its flood paths in the
window. Per repeater: `share` (unique flood packets with at least one copy
through it) and `sole_share` (every copy the observer heard went through it).
A repeater is a `dependency` when it is named, its sole share is at least
`rules.dependency_min_sole_share`, at least `rules.dependency_min_packets`
packets came in only through it, and they came from at least
`rules.dependency_min_sender_areas` first relays. A hop is named only when its
2- or 3-byte hash fits exactly one repeater or room; other hops are rows keyed
`"?"` + the token. Hidden repeaters are left out with their edges and counted
in `totals.withheld_hops`. A blacklisted observer is `404`. Cached for 5
minutes per observer and window.

### Query Parameters

| Param   | Type    | Default | Description |
|---------|---------|---------|-------------|
| `hours` | integer | `24`    | Window in hours, 1-168, clamped to the store's retention |

### Response `200`

```jsonc
{
  "anchor": { "kind": "observer", "id": string, "name": string }, // kind "node" on /api/nodes/:pubkey/relays
  "window": { "hours": 24, "since": string, "max_hours": 168,
              "max_packets": 2000 },  // max_packets: node view only
  "totals": {
    "packets": 120, "observations": 300,
    "flood_observations": 250, "direct_observations": 50, // direct ones are not drawn
    "direct_packets": 20,           // packets heard only direct
    "zero_hop_packets": 10,
    "hops": 600, "unresolved_hops": 40,
    "one_byte_packets": 5,
    "skipped_copies": 0,            // omitted when 0
    "withheld_hops": 0,
    "withheld_dependency": false,
    "truncated": false
  },
  "rules": { "dependency_min_sole_share": 0.2, "dependency_min_packets": 50,
             "dependency_min_sender_areas": 2, "min_edge_count": 3 }, // edges seen fewer times are dropped
  "nodes": [
    { "key": string, "prefix": "a1b2",
      "name": string, "role": "repeater",  // omitted for an unnamed hop
      "lat": number | null, "lon": number | null,
      "resolved": true,
      "layer": 1,                   // median hop distance from the anchor; 1 = its neighbour
      "packets": 80, "share": 0.66,
      "sole_packets": 30, "sole_share": 0.25,
      "sender_areas": 3,            // distinct first relays of its sole packets
      "dependency": false,
      "kommune": { "code": string, "name": string } } // omitted without DAGI or a position
  ],
  "edges": [ { "from": string, "to": string, "count": 12 } ]
}
```

---

## GET /api/nodes/:pubkey/relays

The same view with a node as anchor (`anchor.kind` `"node"`): where the node's
traffic goes. It reads the newest `window.max_packets` transmissions the node
sent or relayed in the window, cut at a whole transmission (`totals.truncated`
when a cap applied). Sent packets are only the node's own adverts with a valid
signature, since no other packet carries its full key. On each flood copy only
the hops after the node count, so `share` is the fraction of its packets with a
copy through a repeater after it and `sole_share` the fraction whose every copy
went on through it. `layer` 1 is the first repeater after the node. Edges run
from the node to its first hop and on; there is no edge to an observer. Same
query parameter and response as `GET /api/observers/:id/relays`.

| Status | When |
|--------|------|
| `400`  | The key is not exactly 64 hex characters |
| `404`  | Unknown or hidden node |
| `429`  | Too many uncached builds at once (shared with Reach) |

---

## GET /api/channels

List decoded channels with message counts.

The database-backed list uses all retained SQL history, not the server's
in-memory packet window. `messageCount` counts distinct transmissions, not
observations. With `region`, a transmission is included when at least one
observer in any selected region heard it; repeated observations and overlapping
selected regions do not multiply the count. `lastActivity`, `lastMessage` and
`lastSender` are selected from that same regional transmission population.
Without a region filter, transmissions without observations remain eligible.
`includeEncrypted=true` uses the same unique-transmission regional counting for
encrypted channels (their message/sender fields remain null).

### Query Parameters

| Param    | Type   | Default | Description                         |
|----------|--------|---------|-------------------------------------|
| `region` | string | —       | Comma-separated IATA codes          |

### Response `200`

```jsonc
{
  "channels": [
    {
      "hash":         string,        // channel name (used as key)
      "name":         string,        // decoded channel name
      "lastMessage":  string | null, // text of most recent message
      "lastSender":   string | null, // sender of most recent message
      "messageCount": number,
      "lastActivity": string (ISO)
    }
  ],
  // Shared hashtag channels approved by the administrator, listed even
  // before they carry traffic. Omitted when there are none. hash == name.
  "approvedChannels"?: [
    { "name": string, "hash": string }
  ],
  // Channels with stored messages left out of `channels` because their
  // proposal is not approved (see below). Omitted when none.
  "hiddenChannels"?: string[]
}
```

**Revoked channels are left out of `channels`.** A channel with stored messages
whose shared-channel proposal is **not approved** — revoked (see
[revoke](#post-apiadminchannel-proposalsidrevoke)), suggested again and
pending, or that re-suggestion rejected — does not appear in the list. Only
approving the proposal lists it again, with its history. Such a name has stored
messages only because it was decrypted earlier (approved, or through the
config), so a pending or rejected proposal never hides a channel that was never
decrypted. The exception is a name the ingestor also decrypts through its
built-in/config list (built-in keys, rainbow table, `hashChannels`,
`channelKeys`): that traffic keeps being decrypted, so such a channel is never
hidden. When the ingestor's `builtin-channels.json` is missing or unreadable,
nothing is hidden. Nothing is deleted: `GET /api/channels/:hash/messages` still
returns the history of a hidden channel.

`hiddenChannels` (`string[]`, omitted when empty) names the channels that were
left out this way. The Channels page uses it so a live WebSocket packet for a
stored message does not create the list row again. It only names channels that
have stored messages, so an unreviewed suggestion is never published here.

`hiddenChannels` is global and not filtered by `region`: a region request
returns the same set, and another open tab keeps the set it last loaded —
including after a re-approval, where live messages do not re-create the row in
that tab until its list reloads.

The decision is read once per 10 s snapshot (the one behind `approvedChannels`,
dropped early when an approve or revoke result is read), per channel that has
stored messages, so there is no per-request query of the proposals table and no
row cap. Proposals that are not approved are removed by retention
(`channelProposals.retentionDays` after the review); a hidden channel whose
messages are still stored then appears again.

`GET /api/analytics/channels` is not filtered: it still lists revoked channels
with their message and sender counts (no message text). Hiding is a list-level
measure, not a confidentiality control: the history stays readable by name.

**Known limit: a suggestion can hide a name no administrator acted on.** The
rule is "not approved", not "was approved before", so a channel whose stored
messages were decrypted through the config, and whose name the ingestor no
longer decrypts (removed from `hashChannels`/`channelKeys`, or past the
4096-name cap of `builtin-channels.json`), is left out of the list while a
suggestion for that name is pending. Distinguishing the two would need a
history marker that survives a re-suggestion — `reviewed_at` is reset when a
revoked proposal is suggested again, which is what makes a resubmission
idempotent — so the trade-off is kept: it is list-level only, the history stays
readable, a name the ingestor still decrypts is never hidden, the suggestion is
in the administrator's pending queue, and approving it lists the channel again.

---

## GET /api/channels/:hash/messages

Messages for a specific channel.

### Path Parameters

| Param  | Type   | Description                 |
|--------|--------|-----------------------------|
| `hash` | string | Channel name (from /api/channels) |

### Query Parameters

| Param    | Type   | Default | Description     |
|----------|--------|---------|-----------------|
| `limit`  | number | `100`   | Page size       |
| `offset` | number | `0`     | Pagination offset (from end) |

### Response `200`

```jsonc
{
  "messages": [
    {
      "sender":           string,
      "text":             string,
      "timestamp":        string (ISO),
      "sender_timestamp": number | null,    // device timestamp (unreliable)
      "packetId":         number,
      "packetHash":       string,
      "repeats":          number,           // dedup count
      "observerCount":    number,           // #2057: distinct observers among those observations; omitted when one has no observer
      "observers":        [string],         // observer names
      "hops":             number,
      "snr":              number | null,
      "observedPathHashSizes": [number],    // sorted unique relayed path widths (1–3)
      "senderPathHashSize": number,         // 0 if unknown, otherwise header width (1–3)
      "airBytes":         number,           // #2057: picture messages only, the stored frame's length in bytes
      "relayHashCount":   number,           // #2067: different hop hashes in the paths of all its observations; flood only, with minFrameBytes
      "minFrameBytes":    number            // #2067: the stored frame without any path hash, the shortest any of its sendings has
    }
  ],
  "total": number                           // total deduplicated messages
}
```

`observedPathHashSizes` aggregates evidence from the message's observations.
It contains only hash widths encoded by non-empty relayed wire paths. Direct
zero-hop copies provide no hash-size evidence and do not add a value. More than
one value means different widths were observed for the same deduplicated
message; the field describes those observations, not the sender's permanent
configuration.

`observerCount` (#2057) counts the distinct observers (by key, else by name)
among the observations `repeats` counts, read in the same pass; like
`repeats` it counts a hidden or blacklisted observer's observations too. It
is left out when an observation has no observer, and the in-memory fallback
(no database) does not send it. Channels shows "N× heard by M observers"
on a picture message; other messages keep "N× heard" (the longer phrase
would add a line to their meta line on a 360 px phone).

`airBytes` (#2057) is sent only on a picture message (a channel-data
picture, or channel text with the shape of a picture text) while
`channelPictures.enabled` is on: the length of the transmission's stored
frame, the frame of its first stored observation, so its path is in it.
Channels shows it on the size line ("· N bytes on the air"); a picture
without `relayHashCount` keeps the older line "On the air: N bytes, about S s
each time it is sent on", with S from `/api/config/client`
`frameAirtimeMs`. Pictures sent once and
heard again much later as the very same packet keep `first_seen` (the first
reception) apart from `timestamp` (the latest); Channels says "Sent more
than once" when the two are more than an hour apart.

`relayHashCount` and `minFrameBytes` (#2067) come together, on channel
messages (GRP_TXT, GRP_DATA) sent by flood or transport flood, read in the
same query (no query per message). `relayHashCount` is the number of
different hop hashes in the `path_json` of every observation the message's
row aggregates, resolved or not, of the hash width in the frame's path byte
(hops of another width are skipped): a flood forwarder appends its own hash,
and two different hashes of one width are two different repeaters, so it is
a true minimum. A hash that only one observer saw (observers keyed by id,
else name) and that matches no repeater or room of the node list a visitor
may see (hidden identities count as no node, so the count never tells
whether a hidden node has that prefix) is left out, as it may be a corrupted
byte; a hash two observers saw counts whatever it matches. Without the
store's node list only hashes two observers saw count. At most 1,024 hashes
are kept per message. `minFrameBytes` is the stored frame's length without
any path hash, the frame the sender sends and shorter than any repeater's.
Channels shows "airtime at least S": (`relayHashCount` + 1, the sender) ×
`frameAirtimeMs[minFrameBytes]`, each entry taken at the lower edge of its
whole millisecond and rounded down. This is not the count of the Relay
Airtime Share and `/api/analytics/airtime-costs`, which use the repeaters
the ingestor resolved, the stored frame and no sender. Both are left out for
a direct route (its path is the route still ahead, not who sent it on), a
malformed frame and other types; the in-memory fallback (no database) does
not send them.

`senderPathHashSize` is read from the transmission's raw frame header, not
inferred from its observations. A flood can encode this width even when no
relay has forwarded it. A direct zero-hop marker, unsupported payload header,
or malformed frame yields 0 (unknown). This value describes that particular
frame, not the sender's permanent configuration.

---

## Shared channel proposals

Visitors suggest public hashtag channels; the administrator approves or rejects them with the existing `apiKey`. The server is read-only: it validates each request and writes it to a bounded file queue next to the database, and the ingestor applies it. An accepted request answers `202 { "requestId": string }` right away; poll the request status for the outcome. Validation errors answer `4xx` before anything is queued, and revoke also checks the stored status first and answers `409` when the proposal is not approved (see below). Timestamps are Unix epoch **milliseconds**.

A proposal:

```jsonc
{
  "id":         string,        // 16 hex characters
  "name":       string,        // "#Channel", case preserved, <= 31 UTF-8 bytes
  "status":     "pending" | "approved" | "rejected" | "revoked",
  "createdAt":  number,        // ms
  "reviewedAt"?: number        // ms, once reviewed (also set when revoked)
}
```

In `GET /api/admin/channel-proposals` each proposal may also carry `"builtIn": true` (see [Built-in names](#built-in-names)).

State machine: a new name becomes `pending` by default, or `approved` immediately if `channelProposals.autoApprove` is enabled. An administrator can move `pending` → `approved` or `rejected`; `approved` → `revoked` (see below); `revoked` → `pending` by suggesting the same name again (never auto-approved). An existing `pending` or `rejected` name is never auto-approved by another suggestion. `rejected` is terminal: suggesting a rejected name again reports the earlier rejection and does not reopen it, until retention deletes the rejected row `channelProposals.retentionDays` (default 30) days after the review; from then on the name can be suggested afresh. This keeps a rejected name from being pushed back into the review queue over and over while its row is retained.

### Built-in names

The ingestor already decrypts every name in its config-derived key list: the built-in keys, the rainbow table `channel-rainbow.json` (about 320 common names such as `#test`, `#chat` and `#general`), `hashChannels` and `channelKeys`. That list wins over approved suggestions, so approving such a name adds nothing (its traffic was already decrypted and listed once it has traffic) and revoking it does not stop decryption. The ingestor publishes those hashtag names to `builtin-channels.json` in the request queue directory at startup and after each `SIGHUP` reload; the server marks matching proposals with `"builtIn": true` in the admin list and in the request status, and the UI says so. An ingestor that predates this file simply leaves nothing marked.

## GET /api/channel-proposals/config

```json
{ "enabled": true }
```

`enabled` is true only when `channelProposals.enabled` is set and `apiKey` is strong.

## POST /api/channel-proposals

Body `{ "name": "#Channel" }` (the `#` is optional; surrounding spaces are trimmed). Only public hashtag channel names are accepted, never keys.

| Status | Meaning |
|--------|---------|
| `202` | `{ "requestId": string }` |
| `400` | Invalid body or name. The body must be exactly one JSON object with only `name` (unknown fields and trailing data are refused). The name must not be empty or over 31 bytes, and must not contain control characters, the line/paragraph separators U+2028/U+2029, direction overrides, or other invisible formatting characters (Unicode category Cf, such as U+200B, U+FEFF, U+00AD and the tag characters U+E0000–U+E007F; the zero-width joiner U+200D is allowed, and variation selectors are not Cf, so emoji sequences work). The firmware only limits the length; the character rule is CoreScope's own, so two different channels cannot look identical. |
| `403` | Suggestions disabled |
| `429` | `submissionsPerHour` reached; `Retry-After` in seconds |
| `503` | Request queue full; `Retry-After` in seconds |

## GET /api/channel-proposals/requests/:requestId

```jsonc
{
  "status":    "queued" | "pending" | "approved" | "rejected" | "revoked" | "error",
  "proposal"?: Proposal,   // once the ingestor has processed the request
  "error"?:    string,     // with status "error"
  "builtIn"?:  true        // the proposal's name is a built-in name (see above)
}
```

A duplicate suggestion reports the existing proposal and its status (for a rejected name: `rejected`, until retention). `revoked` is the outcome of a revoke request. `404` when the id is unknown or older than 24 hours.

## GET /api/admin/channel-proposals

Requires `X-API-Key`. Optional `?status=pending|approved|rejected|revoked`. Newest first, bounded.

```jsonc
{ "proposals": [Proposal & { "builtIn"?: true, "nearDuplicateOf"?: string[] }], "enabled": boolean }
```

**Letter case in names.** A hashtag channel's key is the first 16 bytes of
`sha256("#name")` of the exact name (MeshCore `docs/companion_protocol.md`, "Hashtag
Channels"; the meshcore-open app's `derivePskFromHashtag` does not change case),
so `#HelloWorld` and `#helloworld` are different channels with different keys.
They are therefore separate proposals and are never merged. `nearDuplicateOf`
lists the other proposal names (any status, also outside the `status` filter)
and built-in names that differ from this one only by letter case, sorted; it is
omitted when there are none. It is a hint for the administrator.

## POST /api/admin/channel-proposals/:id/approve and /reject

Requires `X-API-Key`. `202 { "requestId": string }`, `404` for an unknown proposal. Only pending proposals change; repeating the stored decision is harmless, and a contradicting one (reject after approve) ends with status `error`.

Missing or wrong key: `401`. No key configured, or a weak one: `403`.

## POST /api/admin/channel-proposals/:id/revoke

Requires `X-API-Key`. Undoes a previous approval: the ingestor stops decrypting the channel (unless the name is also in its config-derived list — the rainbow table, `channelKeys` or `hashChannels`, see [Built-in names](#built-in-names) — in which case that key keeps it decrypting) and it drops out of `GET /api/channels`' `approvedChannels`.

Unlike approve/reject, this endpoint checks synchronously, before queuing anything:

| Status | Meaning |
|--------|---------|
| `202` | `{ "requestId": string }` — the proposal was approved; the revoke is queued |
| `400` | Invalid suggestion id |
| `404` | Unknown proposal |
| `409` | The proposal is not currently approved (pending, rejected, or already revoked) — **nothing is queued** |

Missing or wrong key: `401`. No key configured, or a weak one: `403`.

There is a real race between the `409` check and the ingestor actually applying the command: another admin could approve, reject or revoke the same proposal in between. The ingestor re-validates the status from scratch when it applies the command and is the true source of truth; the synchronous `409` here is only a best-effort fast-fail for the common case, not a guarantee. When the race is lost, the request ends with status `error` and an error such as `suggestion is not approved (it is pending)`.

**Historical messages are kept, the channel leaves the list.** Revoking a channel removes its decryption key going forward and takes the channel out of `GET /api/channels` (unless the name is a [built-in name](#built-in-names), which keeps decrypting and is never hidden). Messages the ingestor already decoded and stored while the channel was approved are **not deleted**: `GET /api/channels/:hash/messages` still returns them, and the channel returns to the list with its history if the suggestion is approved again (suggest the name again, then approve). The server stays read-only: it only filters the list. The channel stays hidden while the name is re-suggested and pending, and after the administrator rejects that re-suggestion; to hide it again after an approval, revoke it again. A rejected re-suggestion therefore does not bring the channel back.

**Retention.** A revoked proposal's row is not deleted at revoke time — only its status changes, keeping `reviewedAt` as the audit timestamp of when it was revoked. It is removed later by the same retention sweep that prunes rejected proposals, once `reviewedAt` is older than `channelProposals.retentionDays` (see [Configuration](user-guide/configuration.md#shared-channel-suggestions)). Approved rows are still never pruned.

---

## GET /api/analytics/rf

RF signal analytics.

### Query Parameters

| Param    | Type   | Default | Description                         |
|----------|--------|---------|-------------------------------------|
| `region` | string | —       | Comma-separated IATA codes          |
| `area`   | string | —       | Area key — restricts to packets whose transmitter GPS falls in the area (ADVERT packets only; see [Area Filter](#area-filter)) |

### Response `200`

```jsonc
{
  "totalPackets":       number,      // observations with SNR data
  "totalAllPackets":    number,      // all regional observations
  "totalTransmissions": number,      // unique transmission hashes
  "snr": {
    "min":    number,
    "max":    number,
    "avg":    number,
    "median": number,
    "stddev": number
  },
  "rssi": {
    "min":    number,
    "max":    number,
    "avg":    number,
    "median": number,
    "stddev": number
  },
  "snrValues":  Histogram,           // pre-computed histogram (20 bins)
  "rssiValues": Histogram,           // pre-computed histogram (20 bins)
  "packetSizes": Histogram,          // pre-computed histogram (25 bins)
  "minPacketSize": number,           // bytes
  "maxPacketSize": number,
  "avgPacketSize": number,
  "packetsPerHour": [
    { "hour": string, "count": number }   // "2025-07-17T04"
  ],
  "payloadTypes": [
    { "type": number, "name": string, "count": number }
  ],
  "snrByType": [
    { "name": string, "count": number, "avg": number, "min": number, "max": number }
  ],
  "signalOverTime": [
    { "hour": string, "count": number, "avgSnr": number }
  ],
  "scatterData": [
    { "snr": number, "rssi": number }    // max 500 points
  ],
  "timeSpanHours": number
}
```

### Histogram Shape

```jsonc
{
  "bins": [
    { "x": number, "w": number, "count": number }
  ],
  "min": number,
  "max": number
}
```

---

## GET /api/analytics/observer-comparison

Reference-to-many observer comparison (#122). Descriptive only: no SNR/RSSI comparison and no health score or classification. Overlap is computed server-side over every retained RX observation in the window, not a packet-list sample.

### Query Parameters

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `ref` | string | yes | Reference observer id (max 128 chars). Unknown, inactive or blacklisted → `404`. |
| `hours` | int | yes | Window length: `1`, `6` or `24`. |
| `observers` | string | yes | Comma-separated ids to compare against `ref` (1–40 ids, each max 128 chars, list max 4096 chars, must not contain `ref`). Unknown, inactive or blacklisted ids are silently excluded. |

All limits are checked before any cache or database work (`400`).

### Semantics

- The window is the UTC interval `[start, end)` over `observations.timestamp` (not `transmissions.first_seen`), returned in `window`.
- Only observations with `direction = 'RX'` (case-insensitive) count; TX and NULL/unknown direction are excluded.
- Each `transmission_id` counts once per observer.
- `referenceCoveragePct = 100·shared/|R|` and `otherCoveragePct = 100·shared/|O|`, one decimal. A percentage is `null` (unavailable) when its denominator is zero.
- If a window holds more than 1,000,000 distinct (observer, transmission) pairs the request fails with `500` and an explicit message; counts are never truncated.
- Responses are cached for 30 s per `(ref, hours, observer set)` (max 64 entries) and concurrent misses share one computation.
- The scan uses the `(observer_idx, timestamp)` index built by the ingestor's async migration `obs_observer_ts_idx_v1`; until that migration has finished the query falls back to the timestamp index and is slower but still correct.

### Response `200`

```json
{
  "reference": { "id": "…", "name": "…", "total": 1000 },
  "window": { "hours": 24, "start": "2026-10-13T12:00:00Z", "end": "2026-10-14T12:00:00Z" },
  "rows": [
    {
      "observerId": "…", "observerName": "…",
      "total": 800, "shared": 600, "referenceOnly": 400, "otherOnly": 200,
      "referenceCoveragePct": 60.0, "otherCoveragePct": 75.0
    }
  ]
}
```

---

## GET /api/analytics/topology

Network topology analytics.

### Query Parameters

| Param    | Type   | Default | Description                         |
|----------|--------|---------|-------------------------------------|
| `region` | string | —       | Comma-separated IATA codes          |
| `area`   | string | —       | Area key — only hops that resolve to nodes inside the area are counted in repeater/pair frequency tables |
| `reach`  | string | —       | `shown`: each `perObserverReach` ring's first 8 nodes only, the ones the Analytics page draws. Omitted: every node (#2043) |

### Response `200`

```jsonc
{
  "uniqueNodes": number,
  "avgHops":     number,
  "medianHops":  number,
  "maxHops":     number,
  "hopDistribution": [
    { "hops": number, "count": number }      // capped at 25
  ],
  "topRepeaters": [
    {
      "hop":    string,         // raw hex prefix
      "count":  number,
      "name":   string | null,  // resolved name
      "pubkey": string | null
    }
  ],
  "topPairs": [
    {
      "hopA":    string,
      "hopB":    string,
      "count":   number,
      "nameA":   string | null,
      "nameB":   string | null,
      "pubkeyA": string | null,
      "pubkeyB": string | null
    }
  ],
  "hopsVsSnr": [
    { "hops": number, "count": number, "avgSnr": number }
  ],
  "observers": [
    { "id": string, "name": string }
  ],
  "perObserverReach": {
    "<observer_id>": {
      "observer_name": string,
      "rings": [
        {
          "hops": number,
          "nodeCount": number,   // the ring's size (#2043)
          "nodes": [             // every node; the 8 most heard with reach=shown (#2043)
            {
              "hop":       string,
              "name":      string | null,
              "pubkey":    string | null,
              "count":     number,
              "distRange": string | null   // e.g. "1-3" or null if constant
            }
          ]
        }
      ]
    }
  },
  "multiObsNodes": [
    {
      "hop":    string,
      "name":   string | null,
      "pubkey": string | null,
      "observers": [
        {
          "observer_id":   string,
          "observer_name": string,
          "minDist":       number,
          "count":         number
        }
      ]
    }
  ],
  "bestPathList": [
    {
      "hop":           string,
      "name":          string | null,
      "pubkey":        string | null,
      "minDist":       number,
      "observer_id":   string,
      "observer_name": string
    }
  ]
}
```

**Reach rings (#2043):** `perObserverReach` names, for every observer, every
hop prefix it heard at each distance, so on a mesh of thousands of nodes it
was most of a multi-megabyte answer. Every ring has `nodeCount`, its size,
and by default every node. The Analytics page draws only a ring's first 8
nodes (its most heard: nodes are sorted by `count`, then `hop`) and its
size, so it asks for `?reach=shown`, where each ring's `nodes` holds those 8
and `nodeCount` stays the ring's full size. Hidden nodes leave a ring before
it is cut, and `nodeCount` counts visible nodes only.

---

## GET /api/analytics/channels

Channel analytics. Counts represent distinct transmissions, not observations.
A one-byte on-wire channel hash is not a unique channel ID. Successfully
decoded identities are counted separately by hash and decoded name; unknown
traffic is counted in an opaque encrypted bucket by hash, even when the
same byte is shared with a known channel. A matching local key hash is only
a hint, not evidence that the encrypted messages belong to that key.
The wire-derived `channelHashHex` takes priority over legacy decimal hash
fields, including `00`. When no valid byte is available the hash is `?`.
The companion bridge's local channel index is not a wire hash; its messages
stay in the opaque missing-hash bucket, but genuine bridge plaintext still
contributes sender and message-length statistics.

### Query Parameters

| Param    | Type   | Default | Description                         |
|----------|--------|---------|-------------------------------------|
| `region` | string | —       | Comma-separated IATA codes          |
| `area`   | string | —       | Area key — area filtering is supported but not exposed in the dashboard (channel stats are observer-based) |

### Response `200`

```jsonc
{
  "activeChannels": number,       // includes opaque hash buckets
  "decryptable":    number,       // successfully decoded identities
  "channels": [
    {
      "hash":       string,        // observed hash byte, decimal string (or unknown)
      "name":       string,
      "messages":   number,
      "senders":    number,        // unique sender count
      "lastActivity": string (ISO),
      "encrypted":  boolean       // opaque identity, including bridge messages without a wire hash
    }
  ],
  "topSenders": [
    { "name": string, "count": number }
  ],
  "channelTimeline": [
    { "hour": string, "channel": string, "count": number,
      "hash": string, "encrypted": boolean }
  ],
  "msgLengths": [number]            // raw array of message character lengths
}
```

---

## GET /api/analytics/distance

Hop distance analytics.

### Query Parameters

| Param    | Type   | Default | Description                         |
|----------|--------|---------|-------------------------------------|
| `region` | string | —       | Comma-separated IATA codes          |
| `area`   | string | —       | Area key — restricts distance calculations to paths where the transmitter GPS falls in the area |

### Response `200`

```jsonc
{
  "summary": {
    "totalHops":  number,
    "totalPaths": number,
    "avgDist":    number,      // km, 2 decimal places
    "maxDist":    number       // km
  },
  "topHops": [
    {
      "fromName": string,
      "fromPk":   string,
      "toName":   string,
      "toPk":     string,
      "dist":     number,      // km
      "type":     string,      // "R↔R" | "C↔R" | "C↔C"
      "snr":      number | null,
      "hash":     string,
      "timestamp": string (ISO)
    }
  ],
  "topPaths": [
    {
      "hash":      string,
      "totalDist": number,     // km
      "hopCount":  number,
      "timestamp": string (ISO),
      "hops": [
        {
          "fromName": string,
          "fromPk":   string,
          "toName":   string,
          "toPk":     string,
          "dist":     number
        }
      ]
    }
  ],
  "catStats": {
    "R↔R": { "count": number, "avg": number, "median": number, "min": number, "max": number },
    "C↔R": { "count": number, "avg": number, "median": number, "min": number, "max": number },
    "C↔C": { "count": number, "avg": number, "median": number, "min": number, "max": number }
  },
  "distHistogram": Histogram | [],   // empty array if no data
  "distOverTime": [
    { "hour": string, "avg": number, "count": number }
  ]
}
```

---

## GET /api/analytics/hash-sizes

Hash size analysis across the network. The time window limits `total`,
`distribution`, `hourly` and `topHops`. Repeater and adopter statistics
cover the retained history within the applicable geographic filters.

A node's hash size in `distributionByRepeaters`, `multiByteNodes` and
`oneByteNodes` is the one its node badge shows, the node API's `hash_size`
(#1788): the size declared by its newest advert in the last 7 days, else the
size the database remembers (#807). A zero-hop direct advert whose path byte
is `0x00` declares no size (the firmware's `sendZeroHop` writes
`path_len = 0`); a zero-hop flood advert does (`sendFlood` writes the size
with a zero hop count). A node whose size is unknown is counted under `"0"`
in `distributionByRepeaters` and is in neither list.

### Query Parameters

| Param    | Type   | Default | Description                         |
|----------|--------|---------|-------------------------------------|
| `region` | string | —       | Comma-separated IATA codes          |
| `area`   | string | —       | Area key — restricts to packets from nodes in the area |
| `window` | string | all data | `1h`, `24h`, `3d`, `7d` or `30d`. Filters by when each packet was first seen |
| `from`, `to` | RFC3339 | — | Absolute window bounds, which take precedence over `window`. Each bound is optional |

### Response `200`

```jsonc
{
  "total": number,              // packets analyzed
  "distribution": {
    "1": number,                // 1-byte hash count
    "2": number,                // 2-byte hash count
    "3": number                 // 3-byte hash count
  },
  "hourly": [
    { "hour": string, "1": number, "2": number, "3": number }
  ],
  "topHops": [
    {
      "hex":    string,         // raw hop hex
      "size":   number,         // bytes (ceil(hex.length/2))
      "count":  number,
      "name":   string | null,
      "pubkey": string | null
    }
  ],
  "distributionByRepeaters": {   // unique repeaters by hash size
    "1": number, "2": number, "3": number,
    "0": number                 // only when some repeater's size is unknown
  },
  "multiByteNodes": [
    {
      "name":     string,
      "hashSize": number,
      "packets":  number,
      "lastSeen": string (ISO),
      "pubkey":   string | null,
      "role":     string
    }
  ],
  "oneByteNodes": [             // #1788: nodes whose hash size is 1
    {
      "pubkey":         string,
      "name":           string,
      "role":           string,  // "" when the node list does not know it
      "oneBytePackets": number,  // own adverts declaring 1 byte, in the window
      "lastAdvert":     string (ISO)  // newest advert, retained history
    }
  ]
}
```

`oneByteNodes` is sorted by `oneBytePackets`, most first, then by `pubkey`.
It spans the retained history like `distributionByRepeaters`, so a node with
no 1-byte advert in the window is listed with `oneBytePackets: 0`. The
repeaters in it (role containing `repeater`) are as many as
`distributionByRepeaters["1"]` for the same window and filters. Hidden and
blacklisted identities are left out of `multiByteNodes` and `oneByteNodes`
but are still counted in `distributionByRepeaters`.

---

## GET /api/analytics/advert-intervals

Mesh-wide estimated advert intervals (#245 M2, Analytics → Advert
Intervals): which flood and zero-hop advert intervals the nodes run with,
by role and by region, how many show no adverts of a class, and which
advertise more often than the firmware's timers allow.

Each node is estimated exactly as node detail's `advertIntervals` (see
[Estimated advert intervals](#estimated-advert-intervals)): the newest 20
flood and 20 zero-hop adverts, the same route classifier, the same
estimator, snapped to the firmware's settable values (`flood.advert.interval`
whole hours 3–168, `advert.interval` even minutes 60–240 or the 2-minute
new-install default; MeshCore `src/helpers/CommonCLI.cpp:486-505`,
`examples/simple_repeater/MyMesh.cpp:903`).

- **Who is counted.** Nodes in the node list with at least one ADVERT.
  Hidden identities (node or observer blacklist, hidden-name prefix) are
  left out.
- **Distributions.** `buckets` hold medium and high confidence estimates.
  Every counted node is in exactly one of `estimated`, `low_confidence`,
  `irregular`, `too_few` and `not_observed` per class.
- **Not observed.** A zero-hop advert is only recorded when an observer
  hears it directly, so no zero-hop adverts means the zero-hop interval is
  0 (off) *or* no observer is in direct range.
- **Regions.** A node's regions are the regions (IATA) of the observers
  that heard its sampled adverts. A node heard in two regions counts in both
  `by_region` groups; one heard by no observer with a region is `unknown`.
  `?region=` keeps nodes heard in one of the codes.
- **Outliers** (`outliers`, most frequent first, at most 50): the median gap
  between the class's sampled adverts is under the class's shortest setting
  less 10 % (flood 3 h, zero-hop 60 min) — manual or scripted adverts, a
  reboot loop, other firmware — or the zero-hop estimate is the 2-minute
  new-install default.
  Outliers name nodes, so they are checked against the identity visibility
  rules on every request (#896), including observer and inactive-node names
  the snapshot's pass does not see. A hidden identity's rows are left out
  of `outliers` and counted in `outliers_withheld`; `outliers_total` and the
  distributions keep counting them. If that check cannot read the identity
  metadata the request fails with `500` (fail closed).
- **Flood re-arm** (`flood_re_arm`). A flood advert re-arms the zero-hop
  timer (`examples/simple_repeater/MyMesh.cpp:1294-1306`).
  `zero_hop_paced_by_flood` counts zero-hop estimates equal to the flood
  interval (zero-hop Z < flood F ≤ 2Z gives every zero-hop gap F, so the
  setting is between F/2 and F). `zero_hop_maybe_suppressed` counts nodes
  with no zero-hop adverts and a flood interval of at most 240 min, where
  `advert.interval` ≥ flood never fires.
- **Cost.** One background pass per analytics cycle
  (`analytics.recomputeIntervalSeconds.advertIntervals`, default the
  analytics default; `analytics.pauseWhenIdle` applies). It reads the
  database only, never the packet store lock: every ADVERT row's classifier
  columns newest first (at most 1,000,000 rows, `scan.truncated`), then
  `decoded_json` and the observers of the kept adverts only. Every request,
  filtered or not, is answered from that snapshot; a filter re-aggregates
  the cached per-node rows, O(nodes).
- **Thresholds.** The minimum confidence, the outlier rule and limit and
  the estimator's own thresholds are hardcoded; they are candidates for the
  customizer.

### Query Parameters

| Param    | Type   | Default | Description |
|----------|--------|---------|-------------|
| `region` | string | —       | Comma-separated IATA codes: nodes whose sampled adverts an observer in one of them heard |
| `area`   | string | —       | Area key: nodes positioned in the area (unknown key: `400`) |

### Response `200`

```jsonc
{
  "window": 20,                    // adverts per class and node estimated from
  "min_confidence": "medium",      // least confidence in buckets
  "nodes": number,
  "flood":    ClassSummary,
  "zero_hop": ClassSummary,
  "by_role":   [ { "key": string, "nodes": number, "flood": ClassSummary, "zero_hop": ClassSummary } ],
  "by_region": [ { "key": string, "nodes": number, "flood": ClassSummary, "zero_hop": ClassSummary } ],
  "regions_truncated": boolean,    // by_region holds the 50 largest only
  "outliers": [
    {
      "public_key": string, "name": string, "role": string, "regions": [string],
      "class": "flood" | "zero_hop",
      "reason": "flood_faster_than_settable" | "zero_hop_faster_than_settable" | "zero_hop_new_install_default",
      "median_gap_s": number, "samples": number, "interval_s": number | null
    }
  ],
  "outliers_total": number,
  "outliers_withheld": number,     // outlier rows hidden at serve time (#896), still in outliers_total
  "flood_re_arm": { "zero_hop_paced_by_flood": number, "zero_hop_maybe_suppressed": number },
  "scan": { "generated_at": string (ISO), "rows": number, "truncated": boolean }
}

// ClassSummary
{
  "estimated": number,             // medium/high, in buckets
  "low_confidence": number,
  "irregular": number,
  "too_few": number,               // under 3 adverts
  "not_observed": number,          // no adverts of the class
  "buckets": [ { "interval_s": number, "snapped": boolean, "nodes": number } ]  // interval_s ascending
}
```

---

## GET /api/analytics/advert-intervals/bucket

The nodes one Flood or Zero-hop distribution bucket of
[`GET /api/analytics/advert-intervals`](#get-apianalyticsadvert-intervals)
counts (#896, the list under a bar of Analytics → Advert Intervals). These
are observed interval estimates, not confirmed firmware settings.

- **Same rule as the bar.** A node is a member when its class estimate
  counts in the distributions (medium or high confidence) and falls in the
  bucket: `interval_s` and `snapped` together, so a snapped 3 h bucket and
  an unsnapped estimate rounded to 3 h are two lists. Membership runs over
  the same snapshot rows and `region`/`area` filter as the histogram, so
  `nodes` is the bar's count.
- **Snapshot only.** Answered from the published analytics snapshot; before
  the first one it is `503` with `Retry-After`. It never scans the
  database. `generated_at` is that snapshot's `scan.generated_at`.
- **Paging.** Members are sorted by name case-insensitively, then name, then
  public key. Pass the first page's `generated_at` as `snapshot=` when asking
  for further pages: once another snapshot is published the answer is `409`
  with the current `generated_at`, and the client starts again from
  `offset=0`, so a list never mixes two snapshots.
- **Visibility.** Every member's identity is checked on every request with
  the canonical rules (node blacklist, observer blacklist, hidden-name
  prefix on the node, inactive-node or observer name, in one bulk lookup
  over all members). Hidden identities are never listed: they count in
  `withheld` (`nodes` = `visible` + `withheld`). If the lookup fails the
  answer is `500` with no list.
- **Cost.** One pass over the snapshot rows, a sort of the bucket's
  members, and with hidden-name prefixes configured one bulk primary-key
  lookup. No packet store lock. Page size is hardcoded (default 50, at most
  200).

### Query Parameters

| Param        | Type    | Default | Description |
|--------------|---------|---------|-------------|
| `class`      | string  | —       | Required: `flood` or `zero_hop` |
| `interval_s` | integer | —       | Required: the bucket's `interval_s` (positive; an unsnapped bucket can lie above 168 h) |
| `snapped`    | boolean | —       | Required: the bucket's `snapped` (`true` or `false`) |
| `region`     | string  | —       | As for `GET /api/analytics/advert-intervals` |
| `area`       | string  | —       | As for `GET /api/analytics/advert-intervals` (unknown key: `400`) |
| `offset`     | integer | `0`     | Visible members to skip |
| `limit`      | integer | `50`    | Page size, at most `200` (larger values are capped) |
| `snapshot`   | string  | —       | `generated_at` the client paged from; `409` when it is no longer current |

### Response `200`

```jsonc
{
  "class": "flood" | "zero_hop",
  "interval_s": number,            // as requested
  "snapped": boolean,
  "generated_at": string (ISO),    // snapshot served
  "nodes": number,                 // the bucket's count (the histogram's)
  "visible": number,               // listable members, all pages
  "withheld": number,              // nodes - visible: hidden identities, never listed
  "offset": number,
  "limit": number,                 // page size served
  "members": [                     // [] past the end
    {
      "public_key": string, "name": string, "role": string, "regions": [string],
      "interval_s": number,        // the node's own estimate (unsnapped: not rounded)
      "snapped": boolean,
      "confidence": "high" | "medium",
      "samples": number, "gaps_used": number
    }
  ]
}
```

### Errors

| Status | When |
|--------|------|
| `400`  | Missing or invalid `class`, `interval_s`, `snapped`, `offset`, `limit`, or an invalid `region`/`area` |
| `409`  | `snapshot=` is not the published snapshot: `{ "error": string, "generated_at": string }` |
| `500`  | Identity metadata could not be read (fail closed) |
| `503`  | No snapshot published yet (warming up) |

---

## GET /api/analytics/requests

Who asks the most, and which receivers are asked the most, over the whole
mesh (#1548). It reads the same counters as
[`/api/nodes/:pubkey/requests`](#get-apinodespubkeyrequests), over the same
window, and needs no packet scan. A REQ carries one byte of the sender's key
and one of the receiver's, so every row is a **prefix**, never a proven
node: several nodes can share one, and their requests are counted
together. No query parameters. The region, area and time filters do not
apply.

### Response `200`

```jsonc
{
  "windowDays": 7, "coverageHours": 168, "incomplete": false, "rowLimit": 50,
  "senders": {
    "total": 60,
    "rows": [
      { "prefix": "ef", "requests": 1050, "requestsPerDay": 150,
        "floodShare": 1, "airtimeMsPerDay": 9000,
        "receivers": 3, "ambiguous": false,
        "topReceivers": [
          { "prefix": "11", "requests": 840,
            "nodes": [{ "pubkey": "<full key>", "name": "Hill", "role": "repeater" }],
            "nodeCount": 1, "ambiguous": false,
            "sender": { "pubkey": "<full key>", "name": "Example",
                        "knownExit": false, "matchedBy": "login-prefix" } },
          { "prefix": "14", "requests": 150, "nodes": [], "nodeCount": 0,
            "ambiguous": true,
            "senderCandidates": [ { "pubkey": "…", "name": "…", "knownExit": true, "matchedBy": "login-prefix" } ] }
        ],
        "name": { "pubkey": "<full key>", "name": "Example", "knownExit": false,
                  "matchedBy": "login-prefix", "receivers": 1, "requests": 840 } }
    ]
  },
  "receivers": {
    "total": 41,
    "rows": [
      { "prefix": "11", "requests": 1540, "requestsPerDay": 220,
        "floodShare": 0.5, "airtimeMsPerDay": 90000, "senders": 2,
        "topSender": { "prefix": "ef", "requests": 840,
                       "sender": { "pubkey": "…", "name": "Example", "knownExit": false, "matchedBy": "login-prefix" } },
        "nodes": [{ "pubkey": "<full key>", "name": "Hill", "role": "repeater" },
                  { "pubkey": "<full key>", "name": "🚫 Valley", "role": "repeater",
                    "nameHidden": true }],
        "nodeCount": 2, "ambiguous": true,
        "probableReceiver": { "requests": 600,
          "nodes": [{ "pubkey": "<full key>", "name": "Hill", "role": "repeater" }] } }
    ]
  }
}
```

- **Rows.** Each table lists at most `rowLimit` (50) prefixes, most
  requests first, then the lowest prefix. `total` is the number of
  prefixes with at least one request. Rates divide by the full window, as
  on the node page.
- **Senders.** A sender's totals are summed over every (sender, receiver)
  pair in the window, not over the ten senders each receiver keeps.
  `receivers` is the number of receiver prefixes it asked. `topReceivers`
  are its five busiest receivers. `ambiguous` is true when more than one
  key is known on the sender's prefix, counted as for receivers below: the
  row can then be the requests of several nodes, even where it has a
  `name`.
- **Receivers.** `senders` is the number of distinct sender prefixes.
  `topSender` is the busiest one: the first entry of the node page's
  `requesters`.
- **Nodes behind a prefix.** `nodes` lists at most five current nodes
  with the receiver's prefix that are not blacklisted (see Visibility),
  repeaters, room servers and sensors first; `nodeCount` counts all of
  them. `ambiguous` is true when more than one key is known behind the
  prefix, counting blacklisted, hidden, inactive and observer-only keys and
  keys with unreadable metadata; blacklisted, inactive and observer-only
  keys are never listed. A prefix known only from inactive or observer rows, or
  from no row at all, keeps its receiver row with no `nodes` and is not
  `ambiguous`.
- **Names.** A pair's `sender` (or `senderCandidates`, when several
  logged-in keys share the sender's prefix) follows exactly the rule of the
  node page's `requesters`: the whole window counted, nothing missing at
  the receiver, at least `listRequestersFromPerDay` for that pair, and a
  login before the pair's first request by a named node that this answer
  may show (see Visibility). A row's
  `name` is given only when every pair that the rule names, at all of the
  sender's receivers, names this one key, and those pairs' requests are
  at least `repeaterRequestStats.nameMinSharePercent` (default 50) percent
  of the row's worst-case total, exactly at the limit included; `0` drops
  this condition. The worst-case total adds to the row's `requests` all
  requests without a retained pair at each receiver that heard its sender
  prefix. The reported counts do not change, and an `incomplete` answer
  does not by itself suppress the row's `name`. Below the limit the row
  has no `name`; each pair in `topReceivers` keeps its own `sender` when
  known. A pair beyond the five busiest
  is not listed here. Beyond its five busiest
  receivers a sender keeps at most 32 pairs that have a login and reach
  the naming rate; a sender with more gets no row `name` (its
  `topReceivers` keep theirs). The node page lists only a receiver's ten
  busiest senders, so this answer can name a pair that no node page
  shows. Its `receivers` and `requests`
  say for how many receivers and how many requests the name holds, never
  the whole row's count. A pair whose names do not agree, or that has
  `senderCandidates`, leaves the row without a `name`.
- **Visibility.** A row stays whoever holds the prefix: a receiver prefix
  keeps its row, count and rank even when only hidden or blacklisted nodes
  have it, and every sender keeps all its receivers.
  - A key on `nodeBlacklist` or `observerBlacklist` is never a name, a
    candidate or an entry of `nodes`, but it still counts for `ambiguous`.
  - **Exception, in this endpoint only:** a node hidden by
    `hiddenNamePrefixes` (its node, inactive or observer name, or its
    newest advert) is shown here as if it were visible. It can be a
    `name`, a `sender`, one of `senderCandidates` or an entry of `nodes`,
    by the same rule as any other node, and its entry carries
    `"nameHidden": true`. The table shows who spends airtime asking other
    people's nodes, and renaming a node must not hide that. A node that is
    also blacklisted stays withheld. Everywhere else, the node page
    included, the node stays hidden: its node page answers `404`, so the
    page shows its name as text without a link. `nameHidden` is left out
    when false, and no other endpoint sends it.

  Visibility is checked on every request, so a change takes effect on the
  next one; the counters are cached for 30 s with the node page's.
- **`probableReceiver`** (#2064, receiver rows only) is a guess from the
  routes, apart from the counts. The last hop of a direct REQ names the
  repeater next to its receiver (2- and 3-byte hops that name exactly one
  repeater or room server, as kept for the node page's `receiver`). When
  one, two or three keys with the receiver's byte are resolved neighbours
  of that repeater, its requests point to them. `nodes` is the set (one to
  three entries shaped like those in the row's `nodes`, by name, not limited
  to the five listed there) that the most requests point to,
  and `requests` how many of the row's requests that is: never the node's
  own count, as every other request says nothing about its receiver. It is
  left out below 20 requests or below 10% of the row's `requests`, and
  when no hop points anywhere. A hop that names a blacklisted node says
  nothing; so does a set with a
  key that is not a listed, visible node (blacklisted, hidden here,
  inactive, observer-only or without a node row): its requests point
  nowhere, and the answer does not say why. `incomplete: true` means some
  last hops did not fit the hourly cap, so `requests` may be too low.
  Never in `/api/nodes/:pubkey/requests`. Ties: most requests, then the
  lowest keys.
- **`incomplete`** is true when a counter cap or a dropped transmission
  left a pair or login uncounted somewhere in the window: sender totals may
  then be too low, and names are withheld where it happened.
- **`coverageHours`** is the node page's: while it is below
  `24 × windowDays` no name is given anywhere.

| Status | When |
|--------|------|
| `404`  | `repeaterRequestStats.enabled` is false |
| `503`  | Node metadata could not be read |

---

## GET /api/analytics/propagation

Long adjacent hops heard by the propagation index and its network-wide UTC
hour buckets and opening periods. The complete response is documented in
OpenAPI (`PropagationResponse`). `hours` selects a window ending now (default
168, clamped to `rules.maxHours`), or `from` and `to` select an inclusive range
of whole UTC hours. The three edge lists (`topEdges`, `persistentEdges`,
`suspectEdges`) each contain at most 50 rows. `sort=packets` (default) ranks by
packet count then distance; `sort=km` ranks by distance then packet count.
Ties fall back to the ordered endpoint keys. `nodes` optionally supplies the
first 20 distinct valid full public keys (comma-separated, case-insensitive);
an edge qualifies if either endpoint is selected. With no valid keys, all
visible edges qualify. Relay endpoints can be repeaters or room servers
(`role: "room"` or the legacy `role: "room_server"` on `/api/nodes`).

Propagation checks hop-prefix uniqueness against every inactive key too.
An inactive repeater or room with a valid position and a last sighting within
60 days may appear as an endpoint with `"inactive": true`. An active row for
the same key takes precedence. A missing inactive table gives active-only
resolution. Hidden and blacklisted endpoints are withheld from the response.

The additive `longestLink` field is the longest visible qualifying link in
the entire requested window or range, **before** the three list caps and
regardless of sort, including suspect and persistent links. It is an object
with `from` and `to` (`PropagationEndpoint` objects) and `km` (the distance
between the two positions shown, rounded to 0.1 km), or `null` when no visible
link qualifies. Ties use the unrounded distance, packet count, then endpoint
keys (as for `sort=km`).

A link whose ends are now more than `rules.maxKm` (700 km) apart, because an
end moved after the link was heard to a position ingest would call
implausible, stays in the lists and in every count at its current distance.
It does not decide `longestLink`, an hour's `maxKm` or an opening's `maxKm`
(#1456), so the first `sort=km` row can be farther than `longestLink`. When
every link of an hour or an opening is over the limit, its `maxKm` is 0, as for
one without links; when every visible link of the window is, `longestLink` is
`null`. Hidden or
blacklisted endpoints never appear in this field. The `nodes` filter affects
`longestLink` and the lists, not the network-wide buckets or openings. It does
not affect judgement; `history.loading` still marks a provisional response.
Everything is served from the existing in-memory propagation snapshot.

---

## GET /api/analytics/propagation/now

"Lifted conditions now" (#1111 M3): whether the last hour looks like a
tropospheric opening. The Map and Live pages poll it every 10 minutes while
visible and show a badge only for `state: "lifted"`. Documented in OpenAPI
(`PropagationNowResponse`).

```json
{
  "lifted": true,
  "state": "lifted",
  "windowMinutes": 60,
  "packets": 42,
  "hubEdges": 12,
  "thresholds": { "minPackets": 10, "minHubEdges": 5, "hubDrop": 2, "slotMinutes": 10, "staleMinutes": 15 },
  "evaluatedAt": "2026-12-22T12:00:00Z"
}
```

- `packets` (X): transmissions first seen in the window that were counted
  over at least one long edge that is neither persistent nor hidden (the
  rules of `GET /api/analytics/propagation`).
- `hubEdges` (Yh): those edges, distinct, after dropping every edge that
  touches one of the window's `hubDrop` highest-degree nodes.
- The window is the current 10-minute slot and the five before it, so it
  covers the last 50 to 60 minutes.
- `state` is `lifted` when `packets >= minPackets` and
  `hubEdges >= minHubEdges`, otherwise `normal`. It is `unknown` (and
  `lifted` false) until 60 minutes of live ingest are held: after a start,
  after a live poll that could not be classified, and after a pause of
  `staleMinutes`; while nothing was ingested for `staleMinutes`; and while
  the history that persistent edges are judged on is still loading. Only
  observations ingested live count, never the startup load or the history
  walk. The counts are given in every state.
- No node is named. Served from memory and cached for 60 seconds.

---

## GET /api/analytics/dagi-links

Radio links between the Danish administrative areas (DAGI) of one layer: which
areas have a relay in one that hears a relay in the other. Built from the
neighbour graph each time the graph is rebuilt; read-only. `404` while DAGI is
off.

A relay is a repeater or a room server (`room` includes `room_server`) seen
as an unambiguous flood hop in the current store window. Only rooms need
this extra proof. The 15-minute traffic walk names the hop using the same
resolver as the relay lists. A single-hop path qualifies, an advert alone
does not. Unproven rooms fall in `totals.nonRepeater`. The optional
`room: true` on a named relay identifies a room. Pairs and isolated areas
report `rooms` separately from `repeaters` (zero omitted). The existing
`traffic.repeaters` field counts all crossing relays, including hidden ones.

A link counts only between two relays in the node list, both resolved to one
key (an ambiguous hop prefix is never guessed), both with their own position in
a kommune (estimated positions are not used), heard at least `rules.minHeard`
times and at most `rules.maxKm` apart. `heard` is how often the two relays
were heard hearing each other (mostly from adverts), not the packets carried
across the link. Hidden identities are left out and counted in
`totals.withheld`.

### Query Parameters

| Param   | Type   | Default    | Description |
|---------|--------|------------|-------------|
| `layer` | string | `landsdel` | `region`, `landsdel` or `kommune` (`postnummer` is refused) |
| `area`  | string | —          | A code of that layer: only the pairs, the island entry and the doubtful links that touch it |

### Response `200`

```jsonc
{
  "layer": "landsdel",
  "area": { "code": string, "name": string },   // only with area=
  "builtAt": "2026-12-25T05:00:03Z",            // when the graph was built
  "hours": 0,                                   // the store window; 0 = unlimited
  "rules": { "minHeard": 5, "maxKm": 120, "roles": ["repeater", "room"] },
  "totals": {                // every graph edge in exactly one bucket, whole network also with area=
    "links": 158, "placed": 12, "ambiguous": 28, "withheld": 0,
    "nonRepeater": 41, "belowMinHeard": 71, "unpositioned": 0,
    "abroad": 6, "doubtful": 0
  },
  "within": 7,               // placed links inside one area (with area=: inside it)
  "crossing": 5,             // placed links between two areas (with area=: out of it)
  "pairs": [                 // by links, then heard, then codes
    {
      "a": { "code": string, "name": string },  // a.code < b.code
      "b": { "code": string, "name": string },
      "links": 3, "heard": 140,
      "repeaters": 4,        // distinct repeaters on the pair's links
      "busiest": { "pubkey": string, "name": string, "area": { "code": string, "name": string } },
      "topShare": 0.6,       // the busiest relay's share of heard, 0..1
      "top": [               // at most 5, by heard; from is in a
        { "from": { "pubkey": string, "name": string, "area": {…} },
          "to":   { "pubkey": string, "name": string, "area": {…} },
          "heard": 80, "km": 23.4 }
      ]
    }
  ],
  "isolated": [ { "area": { "code": string, "name": string }, "repeaters": 2 } ], // placed links, none out of the area
  "doubtful": [ /* links over maxKm between two areas, shaped as top[]; never counted; at most 50 */ ],
  "doubtfulCrossing": 0      // how many doubtful links there are
}
```

### Errors

| Status | When |
|--------|------|
| `400`  | Another layer (`postnummer` too), or an unknown area code |
| `404`  | DAGI is off |

---

## GET /api/analytics/dagi-links/cuts

The optional fields `rooms` and `mainRooms` count placed room servers in
the graph and its largest network. Area entries include `rooms` and
`separateRooms`. Separate networks and their area entries include `rooms`.
All omit zero. The existing `cuts[].repeater` field identifies the relay
and includes `room: true` for a room. Rooms can connect components and
be cuts. Only placed repeaters determine component and piece sizes, the
cut threshold and the affected counts.

Single points of failure per area: the relays whose removal cuts at least
`rules.minCutOff` of the area's repeaters off the largest radio network, and
the separate networks. It uses the placed links of
[`/api/analytics/dagi-links`](#get-apianalyticsdagi-links) with the same rules
and the same parameters (`layer`, `area`), and the routes in the packets
(#1813): two relays next to each other in the path of at least
`rules.minHeard` flood packets, both placed and at most `rules.maxKm` apart. The
15-minute traffic walk counts them. Relays abroad with a position are in the
network too, as a way around; no count includes them, and a critical one has an
empty `area`. After a restart the answer is `pending`, with
nothing listed, until the graph and that walk cover every packet in memory. A link that is heard less often,
longer, unplaced, hidden or not seen may still be a second path.

### Response `200`

```jsonc
{
  "layer": "landsdel",
  "area": { "code": string, "name": string },   // only with area=
  "builtAt": "2026-12-25T05:00:03Z",
  "hours": 0,
  "rules": { "minHeard": 5, "maxKm": 120, "roles": ["repeater", "room"], "minCutOff": 3 },
  "totals": { /* as dagi-links */ },
  "repeaters": 120,          // repeaters with a placed link
  "mainRepeaters": 110,      // of them in the largest network
  "routeLinks": 2100,        // links only the packets' routes showed; not in totals
  "pending": true,           // only while not every packet is read (#1813)
  "areas": [                 // areas with a cut, by their largest cutOffHere, then code; with area=: that area
    {
      "area": { "code": string, "name": string },
      "repeaters": 30,       // the area's repeaters with a placed link
      "separate": 2,         // of them outside the largest network
      "cuts": [              // by cutOffHere, cutOff, pubkey; at most 20
        { "repeater": { "pubkey": string, "name": string, "area": {…} }, // may be in another area
          "cutOff": 5,       // repeaters it cuts off in all
          "cutOffHere": 4,   // of them in this area
          "areas": [ { "area": {…}, "count": 4 } ] }  // what it cuts off per area
      ],
      "cutsTotal": 3         // all cuts, listed or not
    }
  ],
  "networks": [              // the networks other than the largest, by repeaters
    { "repeaters": 4, "areas": [ { "area": {…}, "count": 4 } ] }
  ]
}
```

Errors as `/api/analytics/dagi-links`.

---

<a id="busiest-repeaters-dagi-area-network-digest"></a>

## Repeaters by packets passed on (dagi-area, network-digest)

`GET /api/analytics/dagi-area` returns an area's `busiestRepeaters`, and
`GET /api/analytics/network-digest` returns `busiestRepeaters.repeaters` for
its scope or the whole network. Both rank repeaters by the number of packets
other repeaters passed on in the last 24 hours. Both use the same Areas
(DAGI) pass, so the order and numbers match for the same scope.

```jsonc
// dagi-area
"busiestRepeaters": [        // at most 5
  { "publicKey": string, "name": string,
    "relayed": 1531,         // distinct transmissions it relayed in the same 24 h as passedOn
    "passedOn": 1222 }       // #1782: of the last 24 h, packets another repeater passed on after it
],
"busiestPending": true,      // #1782: only until the first traffic walk; the list is then []
// network-digest
"busiestRepeaters": { "windowFrom": string, "windowTo": string, "partialWindow": false,
  "repeaters": [ /* as above */ ], "pending": true /* as busiestPending */ }
```

- **Order:** `passedOn`, then `relayed` (highest first), then name, then key.
  A repeater with `passedOn` 0 is not listed (#1782).
- **`relayed`** counts each transmission once per repeater if the resolved
  index names it or the traffic walk identifies it on a flood copy. This
  includes adverts, final hops and one-byte hops resolved by the index.
  The area-wide `row.relayed` still counts transmissions once per area
  from the index at the area pass cutoff.
- **`passedOn`** counts a packet when, on one of its flood copies, the
  repeater is named (a 2- or 3-byte hash that fits exactly one relay) and
  another hop comes after it. That hop counts when it cannot be named too.
  A node no longer in the node list blocks a hash it shares only while it can
  have sent the packets (#1811): a repeater or room server last seen within 30
  days, or up to 7 days before the oldest packet in memory when that is longer
  ago. One with an unknown role or last-seen time, and a hidden or blacklisted
  one, always blocks it; an archived node that was also an observer follows the
  rule of its role and age. The area traffic and the relay graphs
  name hops by the same rule; the propagation page lets every known node block.
  A packet counts once however many copies there are. An echo of the same
  repeater is not a hop, and a repeater twice in one path counts once.
  Direct copies, bridge copies and 1-byte paths never count. The repeater
  that last relayed a copy before the observer heard it does not count for
  that copy.
- **A lower bound:** only routes that reached an observer are seen. A
  repeater whose copies are heard by an observer at once can still be passed
  on by repeaters nobody heard.
- **When:** the 15-minute traffic walk counts both `relayed` and `passedOn` for each repeater (the same walk as the
  traffic in [`/api/analytics/dagi-links`](#get-apianalyticsdagi-links)).
  Its 24 h can end up to 15 minutes before `windowTo`. The first walk runs
  as soon as the startup load (including the hot-startup background fill)
  has ended; until then the list is pending. The pass ranks only
  repeaters visible at its own time: a blacklist or hidden-prefix change is
  answered by a new pass. Network Digest also removes newly hidden or
  blacklisted repeaters at read time; it does not fill the vacated places
  until the next pass.
- The network-wide **Busiest Repeaters** table in Analytics › Repeater
  Metrics uses `relay_count_24h` on `/api/nodes`. That count covers
  non-advert packets relayed, including those with no following hop.

## Network Digest share links

Off unless `share.digest.enabled` is `true` in `config.json` (default
`false`), as the other share cards. With it off, `/p?digest=…` serves the
site's own preview with HTTP 200 (a browser still moves on to the Digest)
and the image route answers 404; `/api/config/client` then has no
`share.digest`.

`GET /p?digest=kommune:0751`, `GET /p?digest=landsdel:<code>` and
`GET /p?digest=region:<code>` describe the selected DAGI area.
`GET /p?digest=dk` is the unscoped **Whole network** digest, not a geographical
Denmark-only filter: the page's ordinary rules for foreign and unpositioned
nodes still apply. A browser opening any of them moves on to
`#/tools/network-digest?areaMode=link[&<param>=<code>]`: the page shows the
link's area (none for `dk`), on reload too, and neither applies nor
overwrites the recipient's saved DAGI area, which applies again once they
leave the Digest. An area the recipient picks on the page is saved as
usual. The card and the destination use the latest rolling
seven days and all origins; no other Digest filters travel with the link.
The quiet section is omitted when the server does not have a node snapshot
or when more than 4,096 quiet candidates would require visibility checks;
omission does not mean that no repeaters went quiet.
The leader line uses the page's words: "Most passed on: <name>" (or
"Repeaters by packets passed on" while `map.dhm.profile.card.names` is
false), ranked by packets passed on in the last 24 hours.
The preview displays its creation date in UTC. Unknown or invalid scopes use
the general site preview (HTTP 200).

`GET /api/analytics/network-digest/card.png?digest=<scope>&v=<version>`
returns a 1200×630 PNG. `v` changes when the card changes but cannot retrieve
historical data. Both preview HTML and PNG are HTTP no-store; third-party
chat previews may keep an older copy. The PNG sends `X-CoreScope-Card: hit`,
`miss` or `refused`. Malformed or unknown scopes yield 404 on the image
route. The card follows the other share cards' theme and
`map.dhm.profile.card.names` setting.

Cost and freshness. The server keeps one entry per scope (at most 128): the
scope's digest and its newest image (images at most 96 KiB each, 6 MiB
together, ten minutes). A digest under 60 seconds old is reused, after
removing every counted or shown identity that has been hidden since it was
built (blacklist, or a hidden name prefix on its current name in the node
list or `inactive_nodes`); a node that became visible waits for the next
build. Any preview or image request that has to build a digest, and any
image request that has to draw a card, is charged once to the per-client
budget `map.dhm.profile.rateLimitPerMin`; a spent budget is 429 with
`Retry-After` (the preview then carries the site's own page). Building and
drawing use at most half of the render slots the share cards share (at
least one), so on a server with two or more slots the other cards always
keep one; when the digest's slots are taken the answer is 503 with
`Retry-After` and the charge is refunded.

---

## GET /api/analytics/node-badges

Every repeater's badges (#1780), in one answer the node page and My Mesh
fetch once. Built from the answers the Areas (DAGI) tab serves, so the
numbers are theirs: the traffic of
[`/api/analytics/dagi-links`](#get-apianalyticsdagi-links) (`links`), the
cuts of [`/api/analytics/dagi-links/cuts`](#get-apianalyticsdagi-linkscuts)
(`depends`, the layer-free `cutOff`), the `passedOn` ranking from
`/api/analytics/dagi-area` (`busiest`, shown as **Key relay**) and the bridge score of
`/api/nodes` (`hub`). `firewall` (#1817, shown as **Firewall**, also the filter) comes from an hourly pass over the store's
last 7 days. Hidden and blacklisted repeaters never get a badge.
404 with DAGI off or `nodeBadges.enabled` false.

### Response `200`

```jsonc
{
  "linksBuiltAt": "2026-12-25T05:00:03Z",   // the graph behind depends; absent before it is built
  "trafficBuiltAt": "2026-12-25T05:00:00Z", // the traffic walk behind links; absent before it ran
  "areasAt": "2026-12-25T05:01:00Z",        // the DAGI pass behind busiest and hub
  "firewallAt": "2026-12-25T05:00:10Z",     // the pass behind firewall; absent before it, with it off, and once it started 75 min ago or more with no newer pass
  "rules": { "linkMinPackets": 100, "minCutOff": 3, "kommuneMinActive": 3, "kommuneMinPassedOn": 50,
             "leadPercent": 10, "leadPasses": 2, "hubMinScore": 0.05, "hubLead": 1.5,
             "hubKeepScore": 0.04, "hubKeepLead": 1.3,
             "firewall": { "maxHop": 4, "minOffered": 10, "minExpect": 10, "minExpectKeep": 8, "minNear": 30,
                           "minScopedFar": 5, "minScoped": 30, "days": 7 } },  // absent with nodeBadges.firewall.enabled false
  "nodes": [                                // repeaters with a badge, by pubkey
    { "pubkey": string,                     // lower case
      "badges": [                           // links, hub, busiest, depends, firewall; each at most once
        { "kind": "links",
          "area": { "layer": "region", "param": "dkregion", "code": "1081", "name": "Region Nordjylland" }, // its own side
          "other": { "code": "1082", "name": "Region Midtjylland" },
          "share": 0.95,                    // of the packets that crossed (busiestShare)
          "packets": 1234,
          "hours": 168,                     // the traffic walk's window; absent when unlimited
          "also": [ { "area": {…}, "other": {…}, "share": 0.6, "packets": 300 } ] }, // other pairs, same order
        { "kind": "hub", "area": { "layer": "kommune", "param": "kommune", "code": "0851", "name": "Aalborg" }, "score": 0.123 },
        { "kind": "busiest", "area": {…}, "passedOn": 812 },  // last 24 h (#1782)
        { "kind": "depends", "area": {…}, "cutOff": 41 },    // area: the finest one whose cut list names it
        { "kind": "firewall", "area": {…},                   // area: its kommune
          "variant": "upToHop", "hop": 3,                    // or "noUnscoped" (no hop, no near)
          "offered": 4906, "near": 1760, "scoped": 667, "hours": 168 } // hours: the window's hours the store holds
      ] }
  ]
}
```

- `links`: the busiest carrier of a region or landsdel pair with at least
  `linkMinPackets` crossing packets; none when that carrier is hidden
  (never the second). Region before landsdel, then most packets.
- `hub`: highest bridge score of every repeater in the kommune (hidden ones
  included: a hidden leader means none), at least `hubMinScore` and
  `hubLead` times the next; the holder keeps it down to `hubKeepScore` and
  `hubKeepLead` times the next. Needs `kommuneMinActive` active repeaters.
- `busiest` is the **Key relay** badge. It goes to the kommune's leader by
  `passedOn` over the last 24 hours. The badge requires `kommuneMinPassedOn`
  packets passed on by other repeaters and `kommuneMinActive` active repeaters.
  While the holder stays in the top five, a challenger needs a lead of
  `leadPercent` percent over `leadPasses` consecutive scheduled DAGI passes.
  A pass forced by a blacklist change does not count.
- After a restart `busiest` and `hub` are absent until the first DAGI pass
  and the first bridge-score pass that began after the startup load: never
  from part of the data. `busiest` also needs the first traffic walk, which
  counts `passedOn`. `/api/config/client` carries `nodeBadges`, so a
  client asks nothing when the badges are off.
- `depends`: cuts at least `minCutOff` repeaters off the main network. None
  while the cuts are `pending`.
- `firewall`: a repeater seen keeping far unscoped floods out, over the
  last `rules.firewall.days` days of the store, counted once an hour from
  flood paths with 2- or 3-byte hashes. `hours` is how many hours of that
  window the store really holds (its coverage: retention, eviction, the
  history loaded), counted in whole hours and never more than the window;
  with fewer than 23 no repeater gets the badge (23, so a store with
  24 hours of retention still gives badges right after a restart). A
  server whose history load failed or is unknown counts from the load or
  its first live packet, so it shows no Firewall badges until it has
  heard for 23 hours. A hop names a repeater only when no other key
  holds its prefix (any node, an observer, a hidden key, or an archived
  node seen in the last 30 days). `offered` counts offers: unscoped floods
  a neighbour passed on (hidden and blacklisted neighbours left out) in
  packets the repeater was not seen with in any copy, scoped or not, when
  the path still had room for it after that neighbour (64 bytes of
  hashes, as the firmware allows), in hours it was seen passing anything
  on. "Seen passing anything on" means in that clock hour or the one
  before or after it, so the repeater was heard within about an hour
  either side of the offer: one that was off for a shorter while, or a
  link that fell out, is not told apart.
  `upToHop`: seen passing on unscoped floods only up to hop `hop` (at most
  `maxHop`), none of the `offered` (at least `minOffered`) from hop `hop`
  on, `near` unscoped floods passed on (at least `minNear`, or fewer when
  it passed on at least `minScoped` scoped floods at any position) and `scoped` (at least
  `minScopedFar`) scoped floods passed on from that far.
  `noUnscoped`: no unscoped flood seen passing on, though `offered` (at
  least `minOffered`), and `scoped` (at least `minScoped`) scoped floods
  passed on. Both: expect is at least `minExpect`. expect sums, over the
  neighbours that supplied the unscoped offers (an offer several passed on
  is split evenly) and over the depths they gave them at, each one's part
  at a depth times the share of its own scoped floods at that depth or
  deeper that the repeater was seen taking from it, named right after it,
  out of all of them. A general hop limit that stops both kinds alike so
  never earns the badge. One the repeater was seen with after that
  neighbour, from another one, counts as not taken; one where it stood
  before the neighbour counts as neither; one that also has unscoped
  copies is never counted as taken. Fewer than `minScopedFar` such floods
  from that deep: that part adds nothing (expect is not in the answer).
  A holder of the last pass with the same variant and hop keeps the badge
  while expect is at least `minExpectKeep`; any other limit missed, a new
  far flood, an ambiguous hop or hiding ends it at once, and after a
  restart, or after the last pass expired (below), the first pass asks
  `minExpect`. A limit counts as reached
  within 1e-9 (the rounding of split offers). The answer comes from the
  last pass, so a neighbour hidden since then can still count until the
  next pass ends, about an hour. A pass is used for less than 75 minutes
  from its start: the hour between passes plus 15 minutes for the run
  time of the pass before and the pass after (a pass takes seconds). When
  no newer pass has succeeded by then (a failed or not-ready pass is
  tried again an hour later), the answer has no `firewall` badge and no
  `firewallAt`, as before the first pass, until one succeeds; the share
  card follows the same answer. The pass that succeeds after that asks
  `minExpect` again, as after a restart: the older pass's holders no
  longer have the badge, so the keep limit does not apply to them. On the
  normal schedule the last pass is always fresh when the next one starts,
  so the keep limit works as above.
  Placed repeaters only (its kommune is the area). Observed
  behaviour, not settings.
- `area.param` and `area.code` make the Areas (DAGI) tab's deep link
  `#/analytics?tab=dagi-areas&<param>=<code>`.

## GET /api/analytics/automatic-senders

Channel message streams that arrive at a steady rhythm, such as bots and
beacons. Off by default (`automaticSenders.enabled`); while off it answers
`404` like an unknown path. A message decrypted here with a sender name
belongs to the stream of that sender name on its channel (#1794), whichever
repeater relayed it first; any other message belongs to the stream of its
channel hash byte, route class and first repeater prefix as heard, and one
heard directly (no path) to its own. Each message belongs to one stream. A
message decrypted only later (a channel key added since) keeps its stream
until a restart rebuilds the list, so a rebuilt list can differ there. A
steady rhythm is not proof of anything: weather and ping bots are listed too. No query parameters; the region, area and time filters do not
apply. `503` on a metadata error.

**Senders that answer commands (#1804).** `replyRule`, `totals` and
`senders` are added fields (on with the section; `automaticSenders.replyBots.enabled`
turns only this part off). A sender answers commands when, within the last
`windowDays` UTC days (today included), it sent at least `minMessages`
readable messages, at least `minCommandShare` of them within `maxDelaySec`
after a command from another sender in the same channel, and those commands
came from at least `minAskers` different senders. A command is a message
whose body (after a leading `@[name]`) starts with a command prefix and more
(`/ping`), or whose first word is a command word and which has at most 4
words (`test 1`), or, for one answering sender only, whose first word is the
start of that sender's name in letters and digits (`harbourbot weather` and the
sender `HARBOUR BOT`; `addressedByName`). A command is never an answer. An answer
is timed from the newest command before it, never from the previous message,
so two senders answering one command do not disturb each other. A message's
time is its first stored observation; messages wait `limits.reorderDelay`
(60 s) and are counted in time order, so an answer stored before its command
still finds it.

- **One row per exact sender name.** Group messages carry no sender key: a
  renamed sender is a new row, and two nodes with one name are one (a person
  who shares a name with an answering sender lowers its share). An entry
  keyed by a sender name joins that name's row (`steadyEntryIds`).
- **Unreadable channels** are only counted (`totals.unreadableMessages`):
  without the key there is no sender and no text, so nothing can be found
  there. Excluded channels (`rule.excludedHashes`) are not counted at all.
- **Visibility.** Hidden and blacklisted names (as for `senders` above) are
  dropped on every request; `listedMessages`, `listedAirtimeMs`,
  `listedRelayAirtimeMs`, `perDay[].listed`, `perDay[].listedRelayAirtimeMs`
  and `perHour` count the rows shown only, summed per request. The answer
  with a hidden sender is the answer in which that sender was never listed:
  its messages count among all readable messages like everyone else's.
  Asker names are never sent, only their number.
- **Airtime with repeats (#1804 M3).** `relayAirtimeMs` is, for each of the
  sender's messages, the LoRa time on air of its frame (`analytics.loraPreset`)
  multiplied by the number of different repeaters named in the resolved
  paths of the copies the observers heard: the score of Relay Airtime Share
  and the Airtime tab, by the same function. The sender's own transmission
  is not counted (`airtimeMs` is that one). Like the Airtime tab's shares it
  can be too high or too low: a copy no observer heard is missing, a hop
  prefix that fits several repeaters counts only when the neighbour graph
  leaves one candidate next to a neighbouring node in the path or to the
  observer, a hop no repeater can be named for is not counted, and for a
  packet sent along a known route the repeaters still ahead in its path
  count, seen or not. The count is read when the message is counted
  (`limits.reorderDelay` after its first copy); a copy heard later adds its
  repeaters at the next restart, which reads the final count.
- **Share over time.** `totals.perDay` gives, per UTC day, the messages
  (`listed`, `all`) and the airtime with repeats (`listedRelayAirtimeMs`,
  `allRelayAirtimeMs`) of the rows shown and of every readable message. It
  is kept in the worker per day (`windowDays` values), never scanned per
  request.
- **Wording.** A row says what was measured ("answers commands from 6
  senders, median 10 s"), never what a sender is.
- **Cost.** One tracker in the automatic-senders worker, rebuilt with it after
  a restart. Per sender at most about 1.5 KB (`limits.maxSenders`, default
  5,000, least recently heard evicted first; evicting one with
  `minMessages` sets `coverageReduced`), per channel a ring of
  the last `limits.maxCommandsPerChannel` possible commands
  (`limits.maxChannels`; overwriting one still within `maxDelay` sets
  `coverageReduced`).

```jsonc
{
  // ...the fields above, unchanged
  "replyRule": { "enabled": true, "windowDays": 7, "maxDelaySec": 60, "minMessages": 10,
                 "minCommandShare": 0.5, "minAskers": 4, "commandPrefixes": ["/", "!"],
                 "commandWords": ["ping", "test", ...], "addressedByName": true },
  "totals": {
    "readableMessages": 8000, "unreadableMessages": 7500,
    "listedMessages": 1400,      // rows shown only
    "readableAirtimeMs": 4100000, "listedAirtimeMs": 900000, // one transmission each
    "readableRelayAirtimeMs": 20000000, "listedRelayAirtimeMs": 5000000, // with repeats (#1804 M3)
    "perDay": [ { "date": "2030-06-01", "listed": 210, "all": 1203,
                  "listedRelayAirtimeMs": 610000, "allRelayAirtimeMs": 2400000 } ], // windowDays UTC days, oldest first
    "perHour": [24 integers]     // messages of the rows shown, by UTC hour
  },
  "senders": [                   // most messages first
    {
      "name": string,
      "answers": {               // only when the reply rule lists it
        "askers": 16, "askersCapped": true,   // capped at limits.maxAskers: "16+"
        "commandShare": 0.97, "medianSec": 10.2, "p90Sec": 24.5,
        "histogram": [12 integers],           // answers per 5 s bucket up to maxDelaySec
        "starts": [ { "command": "/ping", "count": 480 } ] // at most 5; "@name" = addressed by name
      },
      "steadyEntryIds": [string], // entries keyed by this sender name; omitted when none
      "messages": 504, "airtimeMs": 289000,
      "relayAirtimeMs": 1734000,  // with repeats, its own transmission not counted (#1804 M3)
      "channels": [ { "hash": "7F", "name": "#ping", "messages": 504, "shareOfChannel": 0.24 } ], // at most 8
      "perDay": [ { "date": "2030-06-01", "listed": 70, "all": 1203 } ], // listed: its own messages
      "perHour": [24 integers],
      "lastSeen": string,
      "samplePackets": [string]   // newest hashes still stored, at most 20
    }
  ]
}
```

### Response `200`

```jsonc
{
  "warmingUp": false,          // true until the store has been read after start-up
  "coverageFrom": "2026-12-18T05:00:00Z", // oldest data the rule has seen
  "generatedAt": "2026-12-25T05:00:00Z",
  "truncated": false,          // the entry cap is reached and new entries are refused
  "coverageReduced": false,    // a capacity limit cut evidence
  "rule": { "minPeriodSec": 60, "maxPeriodSec": 3600, "minPulses": 8,
            "maxChance": 0.01, "excludedHashes": ["81"] },  // the defaults; the values in force
  "entries": [                 // running first, then by lastSeen, newest first
    {
      "id": string,
      "groupId": string,         // id of the oldest entry of the same stream key: its runs share it (one row)
      "channelHash": "7F",
      "channelName": "#weather", // only when a message was decrypted here
      "heardDirectly": false,
      "routeClass": "flood",     // flood, tflood, direct, tdirect, mixed or unknown; tflood and tdirect are scoped
      "firstHop": "68CE",        // the prefix as heard; absent when heard directly. On a sender's
                                 // stream: the first repeater (and its routeClass, heardDirectly)
                                 // of most of its messages since the detection
      "firstHopNode": { "publicKey": string, "name": string }, // only one visible repeater with that prefix
      "periodSec": 1800, "jitterSec": 4.2,
      "messages": 40,            // the chain that got it listed and every message after
      "typicalBytes": 52,
      "since": string, "lastSeen": string,
      "running": true,
      "stoppedAt": string,       // absent while running
      "breaks": 0,               // restarts joined into this entry
      "senders": [ { "name": string, "messages": 12 } ], // decrypted names only, at most 3
      "samplePackets": [string]  // newest packet hashes still stored, at most 20
    }
  ]
}
```

---

## GET /api/analytics/growth

How the network grows over time (#1038 M1). Two series, both read-only from
SQLite:

- **`days`: the daily network snapshot.** After each UTC day closes the
  ingestor counts, per role, the identities heard that day and writes them to
  `network_daily` (it runs hourly and writes every closed day that has no
  snapshot yet). A node is *active* on a day when it was heard at all: its own
  advert, or a relay hop that resolves to it alone (flood routes with hop
  bytes only; an ambiguous prefix counts for nobody). An observer is active
  when it reported a packet. *New* is an identity whose earliest `first_seen`
  over `nodes` and `inactive_nodes` falls on that day (a node pruned and heard
  again is not new). Every count is split domestic and foreign (see
  **Foreign**). A day without a snapshot is left out (no data, not zero); a
  role with no row on a snapshot day is zero. A closed day without any
  observation gets no snapshot; the ingestor remembers it while it runs and
  does not scan it again until it restarts.
- **Backfill.** `backfilled: true` marks a day the ingestor computed later
  than the run right after it closed: on its first run every closed day fully
  inside `retention.packetDays` that has observations (at most 400 days), and
  later any day it missed while it was down. Those days are counted from the
  retained packets with the node directory of the day the run took place
  (role, position and hidden names as they are then), so read them as
  approximate.
- **Foreign.** An identity is foreign when its position lies in no DAGI
  kommune and more than 0.5 km from one (the map time machine's rule; the
  margin keeps piers, islets and the simplified coast Danish, and the nearest
  Swedish shore is about 4 km out). A node in both node tables takes its
  `nodes` row's position, else its `inactive_nodes` row's (a position is
  non-NULL with neither coordinate 0, the map's rule, and in range:
  |lat| <= 90, |lon| <= 180), as the map time machine does. An observer takes its node's position.
  Daily snapshots use embedded DAGI when available. First-heard totals use
  it when enabled and available on the server. Without a usable position
  or applicable DAGI data, both use the ingest flag `foreign_advert`.
  The separate `foreign_geo` result on node endpoints does not change
  these totals in M1.
- **`firstHeardByMonth`: the whole history.** Every node of `nodes` and
  `inactive_nodes` by the UTC month of its earliest `first_seen` ("first heard
  by MeshView", not when it was installed), per node role, domestic and
  foreign apart. Every month from the first to the current one
  is listed, zeros included, at most 120 months back. Observers are not in it.
  The series is rebuilt with each new snapshot (or a visibility change), not
  with the node tables, so a node first heard this month appears once the
  next snapshot is written.
- **Scope.** `all` is every identity; `region:<regionskode>` and
  `area:<kommunekode>` the identities whose position lies in that DAGI region
  or kommune (the DAGI lookup of the region/kommune filters; an observer is
  placed by its node's position). Nodes without a usable position count in
  `all` only.
- **Visibility.** Hidden identities (`nodeBlacklist`, `observerBlacklist`,
  `hiddenNamePrefixes` on the node, its inactive name or its observer name)
  are in no count. The ingestor applies the rule when it takes the snapshot,
  so a later config change does not rewrite old days.
- **Missing table.** Until the ingestor has created the tables the answer is
  `available: false` with no `days`; `firstHeardByMonth` is still served.
- **Cost.** Cached until the next snapshot or a visibility change (at most
  256 cached answers). Each request probes the snapshot generation with one
  aggregate over `network_daily_days`. A miss reads the scope's rows of the
  range over the `(scope_kind, scope_id, day)` index and aggregates the
  first-heard table, built once per generation from both node tables
  (concurrent cold requests share one build).
- **Customizer later:** the default range (90 days) and the longest range
  (731 days) are hardcoded.

### Query Parameters

| Param   | Type   | Default            | Description |
|---------|--------|--------------------|-------------|
| `scope` | string | `all`              | `all`, `region:<regionskode>` (e.g. `region:1081`) or `area:<kommunekode>` (e.g. `area:0851`); region and area need DAGI on |
| `role`  | string | —                  | Only this role: `repeater`, `companion`, `room`, `sensor` or `observer` |
| `from`  | string | `to` minus 89 days | First UTC day, `YYYY-MM-DD` |
| `to`    | string | yesterday (UTC)    | Last UTC day, `YYYY-MM-DD`, inclusive; at most 731 days from `from` |

### Response `200`

```jsonc
{
  "scope": "all" | "region:1081" | "area:0851",
  "role": string,                  // only with role=
  "from": "YYYY-MM-DD",
  "to": "YYYY-MM-DD",
  "available": boolean,            // false until the ingestor created the tables
  "lastSnapshot": "YYYY-MM-DD",    // newest snapshotted day; absent with none
  "days": [                        // snapshotted days of [from, to], oldest first
    {
      "day": "YYYY-MM-DD",
      "backfilled": boolean,
      "roles": [                   // every role (or only role=), in this order:
                                   // repeater, companion, room, sensor, observer
        { "role": string, "active": number, "activeForeign": number,
          "newHeard": number, "newHeardForeign": number }
      ]
    }
  ],
  "firstHeardByMonth": [           // every month from the first to now's
    {
      "month": "YYYY-MM",
      "roles": [                   // repeater, companion, room, sensor (or only role=)
        { "role": string, "domestic": number, "foreign": number }
      ]
    }
  ]
}
```

### Errors

| Status | When |
|--------|------|
| `400`  | Unknown `scope`, region or kommune code (or DAGI off with a region/area scope), unknown `role`, malformed date, `from` after `to`, or a range over 731 days |
| `500`  | The database could not be read |

---

## GET /api/analytics/growth/timelapse.gif

The map time machine as an animated GIF, for posts and newsletters (#1038 M6).
Read-only. Offered while `share.growth.enabled` is on; otherwise `404`.

- **Frames:** 1080×1080, one per UTC day (`step=day`), ISO week
  (`step=week`, the default) or calendar month (`step=month`), from the step
  that holds the first first-heard node (with `range`, the step that holds
  the range's first day, when that is later) to the step that holds today
  (UTC), at most the newest 104. A node first heard before the first frame is
  active in it, never new. 150 ms per frame, the last held for 3 s, looping
  forever.
- **Each frame:** the outline of Denmark (every DAGI region), or of the
  scope's region or kommune, a dot per node active in the step in its role
  colour, the nodes first heard in the step larger and brighter, a header with
  the step ("17 Dec 2026", "Week 47 · Nov 2026" or "Nov 2026") and "N active ·
  M new", and a footer with the site name and "first heard by MeshView". The
  header's first line names the choice after the scope, short and in English:
  the node types and the period, for example "Network growth · Denmark ·
  Repeaters · 90 days"; "Last 104 days" (or weeks, months) when only the newest
  104 steps are shown. Every node type and the whole history add nothing, so
  the default GIF's header is unchanged.
- **Milestones:** the article milestones of the `growth.events` config, as
  validated at startup (an invalid entry is skipped with a warning), label
  only, never the link. A milestone's label shows in the header's right-hand
  column from the frame that holds its date for 5 frames, two at most (the
  newest two, oldest first); one in the last frame shows there, which is held
  for 3 s. A milestone before the range or the first frame, or after today, is
  not shown.
- **Frame comments:** each frame carries its numbers as a GIF comment in 7-bit
  ASCII, `frame=<k> lo=<YYYY-MM-DD> hi=<YYYY-MM-DD> active=<N> new=<M>`, the
  numbers its header draws, so a tool can read them without reading pixels. *Active* is the time
  machine's: first heard by the step's end and last heard in or after it (new
  ones included). Only the nodes inside the map frame are drawn and counted,
  and the first frame is the step of the earliest of them: a node outside the
  frame (with `foreign=1`, a foreign node far from Denmark) is in neither the
  picture nor the counter. With `foreign=1` the numbers can therefore be lower
  than the time machine's; without it every node is inside the frame and they
  are the same. Foreign nodes near the border, such as in Malmö or Flensburg,
  are inside the frame and count.
- **Nodes:** those of `GET /api/nodes/timeline` (`nodes` ∪ `inactive_nodes`):
  hidden identities and nodes without a position are left out; foreign nodes
  (`dagi.IsForeign`) only with `foreign=1`. A scope keeps the nodes the growth
  series place in it.
- **Node types:** with `role`, only those types are drawn and counted (a node
  of no known role is then left out); without it, every node.
- **Unlike the time machine:** a node disappears in the first step it is
  silent in, where the time machine first fades it for 30 days.
- **Unlike the Growth tab's charts:** the charts count from the ingestor's
  daily snapshots (a node is active on the days it was heard, nodes without a
  position too) and end yesterday; the GIF counts from first and last heard (a
  node is active from its first to its last heard day, silent days in between
  included), draws only positioned nodes inside its map, and its last frame is
  today so far. The numbers are close, not equal.

### Query parameters

| Param | Values | Default |
|-------|--------|---------|
| `scope` | `all`, `region:<regionskode>`, `area:<kommunekode>` | the whole network |
| `step` | `day`, `week`, `month` | `week` |
| `foreign` | `1` | foreign nodes left out |
| `role` | a comma-separated list of `repeater`, `companion`, `room`, `sensor` (the Growth tab's `role`) | every node type |
| `range` | `30d`, `90d`, `1y` (365 days), `all` (the Growth tab's) | `all` |

Each is read only when given once. An unknown or crafted value falls back to
the default, and unknown keys are ignored. `role` keeps the node types it
names in a fixed order and drops repeats and anything else (`observer` is no
node type); none or all four is no filter. So one picture has one cache entry
and one file name, however the request spells it. `foreign` applies to the whole
network only: a scope keeps the nodes inside its Danish area, which are never
foreign, so with a scope `foreign=1` is read as off (the same GIF and file
name).

### Response

`200 image/gif`. The size grows with the nodes drawn: about 0.9 MB at 3,000
nodes over 104 weeks, 0.8 MB over 104 days with foreign nodes and milestones,
3.7 MB at 30,000 over 104 weeks (measured on synthetic nodes). The 4 MiB budget
is enforced at run time: a GIF that would pass it is `500` in plain text
("timelapse over its size budget"), never a cut-off file, and is not cached.
`Content-Disposition: inline;
filename="network-growth[-<kind>-<code>][-<role>…][-<range>]-<step>[-foreign].gif"`
(built from the parsed values, for example
`network-growth-repeater-90d-day.gif`). `Cache-Control: public, max-age=600` (the share cards'). `X-CoreScope-Card`
is `hit`, `miss` or `refused`.

The server renders a GIF once per scope, step, foreign, node types, range,
milestones (their dates and labels), UTC day and visibility (16 GIFs or 32 MiB,
LRU). A GIF not in the cache is charged to the share cards' per-client
budget (`429` past it) and drawn in a render slot of its own, one GIF at a
time, apart from the share cards' slots, so GIF downloads never hold up a share
card (`503` with `Retry-After`, and the charge given back, while another GIF is
rendering or when a render runs past 60 s).

---

## GET /api/analytics/hash-collisions

Repeaters that share a hash prefix, per path hash size (1, 2 and 3 bytes).
Each size counts the repeaters set to that size or a larger one, by their
first bytes. The default (unscoped) answer comes from the analytics
recomputer; scoped answers are cached per scope.

### Query Parameters

| Param    | Type   | Default | Description                         |
|----------|--------|---------|-------------------------------------|
| `region` | string | —       | Comma-separated IATA codes          |
| `area`   | string | —       | Area key — restricts to nodes in the area (the DAGI params `kommune`, `landsdel`, `dkregion`, `postnr` too) |

### Response `200`

```jsonc
{
  "inconsistent_nodes": [ /* collision node, see below */ ],
  "by_size": {
    "1": {
      "stats": {
        "total_nodes": number, "nodes_for_byte": number, "using_this_size": number,
        "unique_prefixes": number, "collision_count": number,
        "space_size": number, "pct_used": number
      },
      "collisions": [
        {
          "prefix":         string,   // upper-case hex, 2 × byte_size characters
          "byte_size":      number,
          "appearances":    number,   // members (= nodes.length)
          "nodes": [ { "public_key": string, "name": string, "role": string,
                       "lat": number, "lon": number, "hash_size": number,
                       "hash_size_inconsistent": boolean, "hash_sizes_seen"?: [number] } ],
          "max_dist_km":    number,   // the two farthest positioned members; 0 with fewer than 2
          "classification": string,   // "local" | "regional" | "distant" | "incomplete", by min_dist_km
          "with_coords":    number,   // members with a position (0,0 is none)
          // #1786:
          "min_dist_km":    number | null,     // closest pair with a known distance
          "closest_pair":   [string, string] | null, // its two keys
          "max_common_neighbors": number | null,  // most first-hop neighbours a pair shares; null: no pair has neighbour data
          "pairs": [                            // at most 5, best first
            { "a": string, "b": string,         // keys, a < b
              "dist_km": number | null,         // null: a member has no position
              "common_neighbors": number | null,// null: a member has no neighbour data
              "are_neighbors": boolean | null }
          ],
          "pair_count":     number    // all pairs: m × (m − 1) / 2
        }
      ],
      "one_byte_cells": { "00": [ /* nodes */ ], … }   // 1-byte only
      // "two_byte_cells": { "AB": { "group_nodes", "two_byte_map", "max_collision", "collision_count" } }  // 2-byte only
    },
    "2": { … }, "3": { … }
  }
}
```

**Pairs (#1786).** The neighbours are the stored neighbour edges (#1807):
the `neighbor_edges` rows the ingestor writes, which the server loads every
60 s. A row joins an advert's sender and the first repeater of its path (or
the observer, for a zero-hop advert), an observer and the last repeater of a
flood path, or two repeaters next to each other in a path with 2- or 3-byte
hashes; a hop is stored only when its prefix names one known node. Two
repeaters next to each other in a path are real radio neighbours, so they
count. The node page's neighbours and `/api/analytics/neighbor-graph` are
built live by other rules, so their numbers can differ. A member has
neighbour data when it has such an edge that is unambiguous, passes
`min_count` 5 and `min_score` 0.1 (the defaults of
`/api/analytics/neighbor-graph`, applied to the stored edges; the score is
count/100 for a fresh edge and halves with age) and that was not resolved by
a guess (an edge marked `resolved` was ambiguous and given to the nearest or
best-fitting candidate, which for two same-prefix repeaters can be one of the
very pair compared); a pair of two such members gets `common_neighbors` (the
keys both have as first-hop neighbours) and `are_neighbors`. `classification` follows
`min_dist_km`: under 50 km `local`, under 200 km `regional`, else `distant`
(every pair with a known distance is far apart); `incomplete` without a known
distance. Pairs are ranked by `common_neighbors` (unknown as 0, most first),
then `dist_km` (unknown last), then by keys; `pairs` holds the first 5 and
the pairs left out rank lower. `min_dist_km`, `closest_pair`,
`max_common_neighbors` and `pair_count` cover every pair. `collisions` is
ordered by `max_common_neighbors` (null as 0, most first), then
`min_dist_km` (null last), then `appearances` (most first), then `prefix`.

**Hidden identities.** Hidden and blacklisted nodes are left out of every
node list; a collision left with fewer than two nodes is not listed. A
collision with a hidden member or a hidden first-hop neighbour has its pairs,
`min_dist_km`, `max_dist_km`, `with_coords`, `classification` and neighbour
counts redone without it, and the list is ordered again. The `stats` counts
other than `unique_prefixes` keep counting every node.

---

## GET /api/nodes/clock-skew

Fleet-wide clock skew data. Returns all nodes for which clock skew has been calculated from ADVERT timestamp pairs.

### Query Parameters

| Param  | Type   | Default | Description                                         |
|--------|--------|---------|-----------------------------------------------------|
| `area` | string | —       | Area key — restricts to nodes whose GPS falls in the area |

### Response `200`

Returns a JSON array (not wrapped in an object):

```jsonc
[
  {
    "pubkey":         string,
    "nodeName":       string | null,
    "nodeRole":       string | null,
    "skewMs":         number | null,          // current estimated clock offset (ms)
    "driftPerDaySec": number | null,          // drift rate (seconds/day)
    "severity":       string,                 // "good" | "warning" | "critical"
    "samples":        null                    // always null in fleet response (too large)
  }
]
```

**Note:** This is a bare array, not `{ nodes: [...] }`.

---

## GET /api/analytics/subpaths

Subpath frequency analysis.

### Query Parameters

| Param    | Type   | Default | Description                            |
|----------|--------|---------|----------------------------------------|
| `minLen` | number | `2`     | Minimum subpath length (≥2)            |
| `maxLen` | number | `8`     | Maximum subpath length                 |
| `limit`  | number | `100`   | Max results                            |
| `region` | string | —       | Comma-separated IATA codes             |

### Response `200`

```jsonc
{
  "subpaths": [
    {
      "path":    string,        // "Node A → Node B → Node C"
      "rawHops": [string],      // ["aa", "bb", "cc"]
      "count":   number,
      "hops":    number,        // length of subpath
      "pct":     number         // percentage of totalPaths (0–100)
    }
  ],
  "totalPaths": number
}
```

#### Hidden identities

Hidden identities (node blacklist, observer blacklist, hidden-name prefixes)
are shown as their raw hop, exactly like a hop that matches no node. Rows are
masked **after** the store has merged raw keys that resolve to the same display
name, so the two cases differ:

- A hidden node seen under several raw keys of one hop pair (for example `bb`
  and `bb22`) is already one row in the store; it stays one masked row, with
  the counts summed and the smallest raw key as `rawHops`.
- An unknown hop with the same traffic (`f0` and `f0f1`) has no name to merge
  by, so it is one row per raw key.

Rows that show the same path once masked are merged (counts summed, `pct`
recomputed, smallest raw key), so a list can hold fewer rows than `limit`.
`count`, `pct` and `totalPaths` always cover all traffic, hidden or not.

---

## GET /api/analytics/subpath-detail

Detailed stats for a specific subpath.

### Query Parameters

| Param  | Type   | Required | Description                         |
|--------|--------|----------|-------------------------------------|
| `hops` | string | yes      | Comma-separated raw hex hop prefixes |

### Response `200`

```jsonc
{
  "hops":  [string],                     // input hops echoed back
  "nodes": [
    {
      "hop":    string,
      "name":   string,
      "lat":    number | null,
      "lon":    number | null,
      "pubkey": string | null
    }
  ],
  "totalMatches": number,
  "firstSeen":    string (ISO) | null,
  "lastSeen":     string (ISO) | null,
  "signal": {
    "avgSnr":  number | null,
    "avgRssi": number | null,
    "samples": number
  },
  "hourDistribution": [number],         // 24-element array (index = UTC hour)
  "parentPaths": [
    { "path": string, "count": number }
  ],
  "observers": [
    { "name": string, "count": number }
  ]
}
```

---

## GET /api/regions/observed

Bulk observed scoped relay activity for the Regions map. `window` accepts
`1h`, `24h` (default), or `7d`; other values return HTTP 400. Returns HTTP 503
until the background relay snapshot is available, and HTTP 500 if current
node metadata cannot be read.

```json
{
  "window": "24h",
  "generatedAt": "2026-10-16T12:00:00Z",
  "windowStart": "2026-10-15T12:00:00Z",
  "windowEnd": "2026-10-16T12:00:00Z",
  "coverage": {"start": "2026-10-12T12:00:00Z", "complete": true, "loading": false},
  "nodes": [{
    "publicKey": "<public key>", "name": "Example relay", "role": "repeater",
    "lat": 55.2, "lon": 10.3, "positionSource": "reported",
    "scopes": [{"name": "#example", "lastRelayed": "2026-10-16T11:55:00Z"}]
  }],
  "truncated": false,
  "scopesTruncated": false
}
```

`windowEnd` equals `generatedAt`, the time of the shared relay snapshot
(normally refreshed every five minutes). A scope is included when its latest
confirmed non-advert relay timestamp is within the inclusive requested bounds;
future timestamps are excluded. Scope spelling and case are preserved. Raw
prefix and heuristic-only paths do not broaden scoped relay attribution.

`coverage.start` is the conservative lower bound of known retained in-memory
history and may precede `windowStart`. It is `null` when startup loading,
failed loading, incomplete row coverage, or missing history prevents that bound
from being established. `complete` is true only when the known interval covers
the requested window; it does not establish uninterrupted observer operation.
Memory eviction and configured retention can shorten this interval. `loading`
describes startup loading when the relay snapshot was generated.

Nodes with active scope evidence but no usable reported coordinates remain in
the response with `lat: null`, `lon: null`, and `positionSource: "none"`.
Reported coordinates are self-reported node metadata, not a verified GPS fix.
Neighbor position estimates are not used. The endpoint applies current node
and observer blacklists, hidden-name prefixes (including observer aliases), and the node-list geographic filter (including
its foreign-node exception) on every request and returns `Cache-Control:
no-store`.

At most 5,000 eligible visible nodes are returned in public-key order;
`truncated` signals additional eligible nodes. Each node retains its 32 newest
valid scope timestamps; `scopesTruncated` signals omission from that retained
scope evidence. Clients must describe incomplete views when either flag is
true. Empty lists serialize as arrays.

## GET /api/scope-stats

Scope-based packet statistics over a time window. Requires ingestor `scope_name_v1` migration to have run.

### Query Parameters

| Param    | Type   | Default | Description                                    |
|----------|--------|---------|------------------------------------------------|
| `window` | string | `24h`   | Time window: `1h`, `24h`, `7d`                |

### Response `200`

```jsonc
{
  "window":    string,               // echoed window ("1h", "24h", or "7d")
  "summary": {
    "transportTotal": number,        // scoped + unscoped transport-route packets
    "scoped":         number,        // Code1 ≠ 0000 (named + unknown regions)
    "unscoped":       number,        // transport-route with Code1 = 0000
    "unknownScope":   number         // scoped but no supported name is known (subset of scoped)
  },
  "byRegion": [
    { "name": string, "count": number }  // region name and packet count
  ],
  "timeSeries": [
    { "t": string (ISO), "scoped": number, "unscoped": number }  // bucket timestamps and counts
  ]
}
```

**Notes:**
- `transportTotal` = `scoped` + `unscoped` (only route_type 0 or 3 packets)
- `scoped` = packets with Code1 ≠ 0000
- `unscoped` = transport-route packets with Code1 = 0000
- `unknownScope` = scoped packets with no stored name or whose stored name lacks support. A name has support after three retained transmissions across the site (not three observations), or if it is in a node's reported `configured_scope`. Inferred `default_scope` is not evidence; a firmware-confirmed Own scope is still shown for that node. The same label rule applies to node/packet cards, transported scopes, Scope Audit, and packet and channel views. The support snapshot refreshes in the background. Until it is available, or if it fails, only inferred labels are withheld; confirmed declarations and packet totals are unchanged. Existing relay/analytics snapshots may take another refresh to show newly supported names.
- Time-series bucket size depends on window:
  - `1h` window → 5-minute buckets
  - `24h` window → 1-hour buckets
  - `7d` window → 6-hour buckets
- Cached 30 seconds

> **Note:** On deployments with pre-existing data, `unscoped` will be inflated until the async startup backfill completes, because transport-route rows inserted before the `scope_name_v1` migration ran have `scope_name = NULL` and are indistinguishable from Code1=0000 rows. The backfill goroutine populates them at startup but may take several minutes on large databases.

### Response `400`

```json
{ "error": "window must be 1h, 24h, or 7d" }
```

### Response `500` Internal Server Error

`scope_name` column does not exist (ingestor has not run migrations yet):

```json
{ "error": "scope_name column not present — run ingestor to apply migrations" }
```

## GET /api/analytics/message-hash-scope

How many channel messages (GRP_TXT) and direct messages (TXT_MSG) were sent
with a 1-, 2- or 3-byte path hash and/or without a scope, over 24 h, 7 days and
30 days, in one answer (#1045, #1522). Read-only. No query parameters; not filtered by region.

What counts:

- Messages sent as flood (FLOOD or TRANSPORT_FLOOD), once per transmission,
  never per observation.
- Direct-routed messages (DIRECT, TRANSPORT_DIRECT) carry no scope by design
  and are left out; `directRouted` counts them.
- `oneByte`: the path hash width in the stored frame's path byte is 1 byte,
  the Channels page's "Sent with: 1-byte" (same helper, same bytes). A flood
  encodes the width even with zero hops, so a zero-hop flood counts.
- `twoByte`, `threeByte` (#1522): the same for the 2-byte and 3-byte widths.
  `oneByte + twoByte + threeByte + unknownHashSize = total` in every window
  and kind.
- `noScope`: sent as plain FLOOD, the Channels page's "no scope". A
  TRANSPORT_FLOOD is scoped even when its region name was not resolved.
- `both`: `oneByte` and `noScope`. `twoByteNoScope`, `threeByteNoScope`
  (#1522): the same for the 2-byte and 3-byte widths. Each is a subset of its
  width's count; the page shows it as a share of that count, not of `total`.
- `unknownHashSize`: the width cannot be read (no path byte, the reserved
  4-byte width). `unknownScope`: the route type was not decoded. Neither is
  ever counted as a width or as `noScope`; both are inside `total`, the share
  denominator of every count except the three "of these, no scope" ones.
- The fields from #1045 keep their order and meaning; the four #1522 fields
  follow them. A server older than #1522 answers without them.

### Response `200`

```jsonc
{
  "generatedAt":  string,   // when this result was built (RFC3339)
  "ageSeconds":   number,   // seconds since generatedAt
  "refreshing":   boolean,  // a rebuild is running in the background
  "building":     boolean,  // no result yet: the first build is running, windows is []
  "lastError":    string,   // optional: why the last rebuild failed (an older result is served)
  "oldestPacket": string,   // first_seen of the oldest kept transmission
  "windows": [              // 24h, 7d, 30d in that order
    {
      "window":       "24h" | "7d" | "30d",
      "days":         number,  // 1, 7 or 30
      "since":        string,  // window start (RFC3339)
      "coveredDays":  number,  // days of the window the database holds of every kind of traffic
      "complete":     boolean, // coveredDays is the whole window
      "channelCoveredDays": number, // the same for channel messages alone
      "channel":      Counts,  // GRP_TXT
      "direct":       Counts,  // TXT_MSG
      "all":          Counts,  // both
      "directRouted": number   // direct-routed messages, left out of every count
    }
  ]
}
// Counts: { "total", "oneByte", "noScope", "both", "unknownHashSize", "unknownScope",
//           "twoByte", "threeByte", "twoByteNoScope", "threeByteNoScope" } (numbers)
```

`retention.channelDays` can keep channel messages longer than everything else.
`coveredDays` and `complete` then follow the shorter period, which is the one
for `direct`; `all` holds the channel messages of the longer one. A pause in
the reception inside the covered part is not detected.

**Cost and caching:** one read-only query over the `first_seen` index covers
all three windows. The result is cached 5 minutes; after that the cached
result is answered at once with its `ageSeconds` while one rebuild runs in the
background (`refreshing: true`), with its own 5-minute limit, so a slow
server still finishes it. A failed rebuild keeps the previous result and sets
`lastError`; no new build starts for 5 minutes after a failure. A request with no finished result waits up to 8 seconds for the
first build, then answers `building: true`.

### Response `503`

The first build failed and there is no earlier result (retried after 5 minutes):

```json
{ "error": "message hash/scope stats: …" }
```

## GET /api/scope-audit

Observer-confirmed scope declarations of repeaters compared with the flood
forwarding observers heard in a window. Everything in the response is
observed behaviour, never a confirmed configuration: quiet regions, observer
coverage and configuration changes explain absence. Read-only; identity
visibility is applied to every serve.

Each window is built in the background, one build at a time, at most once every
30 seconds after the last build finished (#1455). The answer is the last
finished report with its age. A request waits up to 5 seconds for the first
report of a window, and up to half a second for a newer one.

| Status | When |
|--------|------|
| `200`  | a finished report exists, also while a newer one is built or after a refresh failed |
| `202`  | the first report of the window is being built: `{ "window", "status": "building", "startedAt", "elapsedSeconds", "retryAfterSeconds" }` and a `Retry-After` header. There are no `rows` |
| `400`  | unknown `window` |
| `500`  | the first build failed; it is not retried for 30 seconds |

| Parameter | Type   | Default | Description |
|-----------|--------|---------|-------------|
| `window`  | string | `24h`   | `1h`, `24h` or `7d`; not affected by the global region or time filters |

### Evidence policy (#1370)

A negative verdict needs at least `minEvidenceTransmissions` (currently 2)
distinct eligible transmissions. Eligible: a FLOOD or TRANSPORT_FLOOD packet
heard inside the window, not an observer's own TX report, with at least one
path hop. Distinct: different packets; several observers hearing one packet,
or one packet looping through a path, count once. One packet can rest on a hop
prefix that belongs to another repeater; a second, different packet is
independent evidence.

| Verdict | Needs |
|---------|-------|
| `notObserved` (scope) | the repeater was not seen carrying the declared scope, **and** at least the minimum transmissions carried that scope (attributed to anyone, ambiguous hops included), **and** at least the minimum were credited to the repeater (`forwarded`) |
| `insufficientEvidence` (scope) | the repeater was not seen carrying the declared scope, and one of the two counts above is short. Neutral: neither a finding nor a confirmation |
| `wildcardContradiction` | no `*` declared and at least the minimum distinct unscoped transmissions credited to the repeater |
| `undeclaredObserved` | a scope seen on a transmission credited to the repeater that the declaration does not name |
| `status: no-evidence` | nothing credited to the repeater (`forwarded` 0) |
| `status: insufficient-evidence` | fewer than the minimum credited (`forwarded` 1) |

A hop prefix that matches more than one node credits nobody; it is counted in
`ambiguousHops` and makes the evidence incomplete for each candidate.

### Response `200`

```jsonc
{
  "window": "24h",
  "generatedAt": string,          // RFC 3339
  "since": string,                // window start, RFC 3339
  "ageSeconds": number,           // since generatedAt, when this was sent
  "refreshing": boolean,          // a newer report is being built
  "refreshError": string,         // why the last refresh failed; absent when it did not
  "minEvidenceTransmissions": 2,
  "ambiguousHops": number,        // hop observations credited to nobody
  "summary": {
    "total": number,
    "notObserved": number,          // rows with a notObserved scope
    "insufficientEvidence": number, // rows with an insufficientEvidence scope
    "undeclaredObserved": number,
    "wildcardContradiction": number,
    "incomplete": number,
    "staleDeclarations": number
  },
  "rows": [{
    "publicKey": string, "name": string, "role": string,
    "configuredScope": string,      // as reported; "" is an empty declaration
    "configuredScopeAt": string,
    "declaredScopes": [string],     // named scopes, without "#"
    "allowsUnscoped": boolean,      // "*" declared
    "declarationAgeSeconds": number | null,
    "staleDeclaration": boolean,    // older than 7 days, unknown or future time
    "observedScopes": [{ "name": string, "count": number }],
    "unscopedObserved": number,     // distinct unscoped transmissions
    "unknownScopeObserved": number,
    "ambiguousHops": number,
    "forwarded": number,            // distinct transmissions credited
    "notObserved": [string],
    "insufficientEvidence": [string],
    "undeclaredObserved": [string],
    "wildcardContradiction": boolean,
    "incompleteEvidence": boolean,  // stale, unknown scopes, ambiguous hops or forwarded < minimum
    "status": "no-evidence" | "insufficient-evidence" | "incomplete" | "findings" | "consistent"
  }]
}
```

### Response `400`

```json
{ "error": "window must be 1h, 24h, or 7d" }
```

---

## GET /api/scope-audit/transport

Every repeater seen forwarding flood traffic in a window, including repeaters
never asked for a declaration (`declaration: null`, not the same as an empty
declaration), with carrier evidence for one selected scope (#414). Observed
behaviour only, never a configuration verdict. One read-only scan per window
and region serves every scope; identity visibility is applied to every serve.

Scans are built in the background like `/api/scope-audit` (#1469): one build
per window and region at a time, at most once every 30 seconds after the last
build finished. At most 8 scans are kept (the least recently used finished one
goes first) and at most 2 are built at once. A request waits up to 5 seconds
for the first scan of its window and region, and up to half a second for a
newer one. The answer is the last finished scan with its age.

| Status | When |
|--------|------|
| `200`  | a finished scan exists, also while a newer one is built or after a refresh failed |
| `202`  | no finished scan yet; no `rows`, a `Retry-After` header (5 seconds). `"status": "building"`: the scan is being built, `{ "window", "status", "startedAt", "elapsedSeconds", "retryAfterSeconds" }`. `"status": "queued"`: 2 other scans are being built, so none was started; `startedAt` is absent and `elapsedSeconds` is 0. Ask again after `Retry-After` |
| `400`  | unknown `window`, more than 32 region codes, a region code that `/api/config/regions` does not list (#1521; refused before a build is started), or `scope` is `*` or longer than 64 bytes |
| `500`  | the first build failed (not retried for 30 seconds), or the region codes could not be checked |

| Parameter | Type   | Default | Description |
|-----------|--------|---------|-------------|
| `window`  | string | `24h`   | `1h`, `24h` or `7d` |
| `scope`   | string | —       | region scope name, exact case, optional leading `#`; without it rows have no carrier evidence |
| `region`  | string | —       | comma-separated observer IATA codes, case-insensitive; `All` or empty means every observer. Every code must be listed by `/api/config/regions`; a listed code without observers matches nothing |

### Response `202`

```json
{ "window": "24h", "status": "building", "startedAt": "2026-01-01T12:00:00Z", "elapsedSeconds": 3, "retryAfterSeconds": 5 }
```

```json
{ "window": "24h", "status": "queued", "elapsedSeconds": 0, "retryAfterSeconds": 5 }
```

### Response `200`

```jsonc
{
  "window": "24h",
  "generatedAt": string,          // RFC 3339, the scan's window end
  "since": string,                // window start, RFC 3339
  "ageSeconds": number,           // since generatedAt, when this was sent
  "refreshing": boolean,          // a newer scan is being built
  "refreshError": string,         // why the last refresh failed; absent when it did not
  "scope": string,                // the selected scope, "" for none
  "region": [string],             // normalised codes, [] for every observer
  "minForwarded": number,         // below this, "low-evidence"
  "coverage": { "oldestObservation": string | null, "complete": boolean },
  "population": {
    "transmissions": number, "observations": number,
    "scopeTransmissions": number | null, // null without scope
    "ambiguousHops": number, "legacyObservations": number,
    "regionObservers": number | null     // null without region
  },
  "summary": { "total", "carrier", "ambiguous", "incomplete", "lowEvidence",
               "noScopeTraffic", "notSeenCarrying", "neverQueried", "declared" }, // numbers
  "scopes": [{ "name": string, "count": number }],
  "scopesTruncated": boolean,
  "rows": [{
    "publicKey": string, "name": string, "role": string,
    "declaration": null | { "configuredScope", "configuredScopeAt", "declaredScopes", "allowsUnscoped",
                            "staleDeclaration", "declaresScope" }, // declaresScope null without scope
    "forwarded": number,
    "carrier": number | null, "nonCarrier": number | null, "ambiguousScopeHops": number | null, // null without scope
    "unscoped": number, "unknownScope": number,
    "observedScopes": [{ "name": string, "count": number }], "observedScopesTruncated": boolean,
    "ambiguousHops": number, "legacyObservations": number,
    "evidence": "forwarding" | "carrier" | "not-seen-carrying" | "ambiguous" | "incomplete" | "low-evidence" | "no-scope-traffic"
  }],
  "truncated": boolean            // more than 5000 rows
}
```

### Response `400`

```json
{ "error": "unknown region code: XYZ" }
```

---

## GET /api/resolve-hops

Resolve path hop hex prefixes to node names with regional disambiguation.

### Query Parameters

| Param       | Type   | Required | Description                              |
|-------------|--------|----------|------------------------------------------|
| `hops`      | string | yes      | Comma-separated hex hop prefixes         |
| `observer`  | string | no       | Observer ID for regional context         |
| `originLat` | number | no       | Origin latitude for distance-based disambiguation |
| `originLon` | number | no       | Origin longitude                         |

### Response `200`

```jsonc
{
  "resolved": {
    "<hop>": {
      "name":         string | null,
      "pubkey":       string | null,
      "ambiguous":    boolean | undefined,   // true if multiple candidates
      "unreliable":   boolean | undefined,   // true if failed sanity check
      "candidates":   [Candidate],
      "conflicts":    [Candidate],
      "globalFallback": boolean | undefined,
      "filterMethod": string | undefined,    // "geo" | "observer"
      "hopBytes":     number | undefined,    // for ambiguous entries
      "totalGlobal":  number | undefined,
      "totalRegional": number | undefined,
      "filterMethods": [string] | undefined
    }
  },
  "region": string | null
}
```

**Candidate shape:**

```jsonc
{
  "name":         string,
  "pubkey":       string,
  "lat":          number | null,
  "lon":          number | null,
  "regional":     boolean,
  "filterMethod": string,
  "distKm":       number | null
}
```

---

## GET /api/traces/:hash

All observations of a specific packet hash, first heard first: in the order the site received them, not by each observer's own clock (`time`), which can be wrong.

### Path Parameters

| Param  | Type   | Description    |
|--------|--------|----------------|
| `hash` | string | Packet hash    |

### Response `200`

```jsonc
{
  "traces": [
    {
      "observer":      string | null,   // observer_id
      "observer_name": string | null,
      "time":          string (ISO),
      "snr":           number | null,
      "rssi":          number | null,
      "path_json":     string | null
    }
  ]
}
```

---

## GET /api/config/theme

Theme and branding configuration (merged from config.json + theme.json).

### Response `200`

```jsonc
{
  "branding": {
    "siteName": string,          // default: "CoreScope"
    "tagline":  string           // default: "Real-time MeshCore LoRa mesh network analyzer"
    // ... additional branding keys from config/theme files
  },
  "theme": {
    "accent":      string,       // hex color, default "#4a9eff"
    "accentHover": string,
    "navBg":       string,
    "navBg2":      string
    // ... additional theme CSS values
  },
  "themeDark": {
    // dark mode overrides (may be empty object)
  },
  "nodeColors": {
    "repeater":  string,         // hex color
    "companion": string,
    "room":      string,
    "sensor":    string,
    "observer":  string
  },
  "typeColors": {
    // payload type → hex color overrides
  },
  "home": object | null          // home page customization
}
```

---

## GET /api/config/regions

Available regions (IATA codes) merged from config + DB.

### Response `200`

```jsonc
{
  "<iata_code>": string          // code → display name
  // e.g. "SFO": "San Francisco", "LAX": "Los Angeles"
}
```

Returns a flat key-value object.

**Note:** this object is a flat `code → label` map and stays one. Named
quick-pick groups over these codes are served separately by
[GET /api/config/regions/groups](#get-apiconfigregionsgroups).

---

## GET /api/config/regions/groups

Optional named quick-pick groups over the region codes from
[GET /api/config/regions](#get-apiconfigregions), defined in `config.json`
under `regionGroups` (issue #416). The frontend renders each group as one
button next to the region filter that selects that group's codes in one
action.

### Response `200`

```jsonc
[
  {
    "name":  string,    // operator label, e.g. "Bay Area"
    "codes": [string]   // region codes, e.g. ["SFO", "SJC", "OAK"]
  }
]
```

Returns `[]` when no groups are configured — the region filter then behaves
exactly as it did before the option existed.

Group names are convenience labels over region codes, **not** verified
geographic boundaries.

**Normalization and limits.** Config entries are normalized once at startup
and filtered per request:

| Case | Behaviour |
| --- | --- |
| `regionGroups` absent or `[]` | Response is `[]`. |
| Name blank, or longer than 40 characters | Group dropped, one startup log line. |
| No codes listed | Group dropped, one startup log line. |
| More than 24 distinct codes in one group | Group dropped, one startup log line. |
| More than 12 groups | Groups past the 12th dropped, one startup log line. |
| Repeated group name (case-insensitive) | First one stands, later ones dropped. |
| Repeated code within a group | De-duplicated, case-insensitively, first spelling kept. |
| Code no observer reports | Dropped from the group; a group with no code left is omitted from the response. |

A structural violation drops the whole entry rather than serving a
truncated code list or a shortened name, because either would mislabel the
filter the operator asked for. Codes are matched case-insensitively and
returned in the spelling `GET /api/config/regions` uses.

---

## GET /api/config/areas

Available area filters defined in `config.json` under `areas`. Used by the frontend to populate the area pill bar. Entries with an empty `label` (e.g. comment keys) are excluded.

### Response `200`

```jsonc
[
  {
    "key":   string,   // area key as defined in config (e.g. "bayarea")
    "label": string    // display name (e.g. "Bay Area")
  }
]
```

Returns `[]` when no areas are configured.

**Note:** Polygon coordinates are **not** included. Use `/api/config/areas/polygons` for the full geometry.

---

## GET /api/config/areas/polygons

Full area definitions including polygon/bounding-box coordinates. Intended for map rendering tools (e.g. the area-map debug tool).

### Response `200`

```jsonc
[
  {
    "key":   string,
    "label": string,
    "polygon": [[number, number]] | undefined,   // [lat, lon] pairs (if polygon-style)
    "latMin":  number | undefined,               // bounding-box style
    "latMax":  number | undefined,
    "lonMin":  number | undefined,
    "lonMax":  number | undefined
  }
]
```

Returns `[]` when no areas are configured.

---

## GET /api/config/client

Client-side configuration values.

When the site configures media milestones, the optional `growth.events` field contains up to 128 entries in date order. Each has a calendar `date` (YYYY-MM-DD), a plain-text `label` and an optional `url` (absolute HTTPS link). When no valid entries exist, the server omits `growth`.

When Predicted reach is enabled, `coverage.radio.sensitivityDbm` is the
receiver sensitivity used for the link budget: the operator's
`radio.sensitivityDbm` (−150 to −80 dBm), or **−125 dBm** by default. The
browser uses the same fallback and still honours a map link with `rsens`.
`GET /api/terrain/coverage` does not accept a sensitivity parameter; its
raster contains path loss. `GET /api/terrain/profile` uses the resolved
operator value for `link.sensitivityDbm` and its margins in both directions.
The default environment loss (`coverage.environmentLossDb`) remains 25 dB.

### Response `200`

```jsonc
{
  "roles":              object | null,
  "healthThresholds":   object | null,
  "tiles":              object | null,
  "snrThresholds":      object | null,
  "distThresholds":     object | null,
  "maxHopDist":         number | null,
  "limits":             object | null,
  "perfSlowMs":         number | null,
  "wsReconnectMs":      number | null,
  "cacheInvalidateMs":  number | null,
  "externalUrls":       object | null,
  "propagationBufferMs": number,         // default: 5000
  "estimatedPositions": { "enabled": boolean, "observers": boolean }, // default: true; operator policy (observers follows enabled unless set, #1122)
  "hiddenNamePrefixes": string[],        // #1023 M4; the hidden-name prefixes the server enforces, [] when off
  "dagi":               boolean,         // #1039; whether the DAGI endpoints answer (dagi.enabled and the embedded asset)
  "nodeBadges":         boolean,         // #1780; whether /api/analytics/node-badges answers (dagi and nodeBadges.enabled)
  "dagiGapLinks": {                      // #1034 M3; omitted unless dagi is true and dagi.gapLinks sets a link
    "observerGuideUrl": string,          // optional; the same links as GET /api/config/dagi's gapLinks
    "hardwareUrl":      string           // optional
  },
  "exitNodeHint": {                      // #1282; config.json exitNodeHint resolved, or the defaults shown
    "enabled":                true,
    "windowDays":             7,         // 1-14
    "roles":                  ["companion"],
    "minLoginsHeardByOthers": 1,         // null = condition off (all five thresholds)
    "minSessionReqPerDay":    160,
    "minActiveHours":         20,        // 0-24
    "minAnonReqPerDay":       null,
    "maxMedianAnonGapSec":    null
  },
  "exitNodeHintSet":    boolean,         // whether config.json has a usable exitNodeHint section
  "frameAirtimeMs":     [number],      // #2057, always present since #2067: 256 whole milliseconds, entry n the time on air of one transmission of an n-byte frame (lora.TimeOnAir under analytics.loraPreset)
  "linkMargin": {                        // always present
    "sf":             8,                 // the spreading factor the link margin assumes (analytics.loraPreset.sf)
    "snrThresholdDb": -10                // the firmware's SNR threshold at sf, in dB; null for SF6
  },
  "growth": { "events": [ { "date": "YYYY-MM-DD", "label": string, "url": string } ] }, // omitted without valid milestones; url optional
  "channelSuggestions": true,            // omitted unless meshguideChatsPath is set
  "gatewayTelemetry":   true,            // omitted unless the gateway's background telemetry is on
  "gatewayUpdates":     true,            // omitted unless gateway.enabled and gateway.updates.enabled: a site admin's node page reads a Scout's update state only then
  "automaticSenders":   true,            // omitted unless automaticSenders.enabled
  "customizer": {
    "disabledTabs":       string[],      // default: []
    "oneByteHopsDefault": "show" | "mark" | "hide" // optional; only when configured, #912 M2
  },
  "nodes": {                     // #1076; omitted unless nodes.recommendedAdverts.enabled is true
    "recommendedAdverts": {
      "enabled":                true,
      "zeroHopIntervalMinutes": number,  // recommended advert.interval: 0 (off) or 60-240, even (odd is rounded down, as the firmware stores minutes/2); default 240
      "floodIntervalHours":     number,  // recommended flood.advert.interval: 0 (off) or 3-168; default 47. With a range (#1130) the lower bound
      "floodIntervalMinHours":  number,  // #1130: recommended flood.advert.interval range, lower bound; = floodIntervalHours in the single-value form, 0 when off
      "floodIntervalMaxHours":  number,  // #1130: upper bound; = floodIntervalMinHours in the single-value form, 0 when off
      "minObservations":        number,  // fewest adverts of a class the check uses, 3-20; default 3
      "tolerancePercent":       number,  // 0-50; default 10
      "sourceName":             string,  // who the recommendation is credited to; default "this server's admin"
      "sourceUrl":              string,  // absolute http(s) URL, or "" for no link; default ""
      "zeroHopAllowOff":        true,    // #1773, optional: omitted unless true; never with zeroHopIntervalMinutes 0
      "zeroHopSourceName":      string,  // #1773, optional: who the zero-hop line credits; omitted = sourceName and sourceUrl
      "zeroHopSourceUrl":       string   // #1773, optional: absolute http(s) URL; omitted = no link (only sent with zeroHopSourceName)
    }
  }
}
```

`nodes.recommendedAdverts` (#1076) feeds the recommended advert settings
check on the My Mesh card and the health panel (`public/recommended-adverts.js`)
for repeaters and room servers. It compares the recommendation with the
`advertIntervals` estimate the health request already carries, so it costs
no request. An observed interval clearly shorter than recommended, or a
regular interval for a class recommended off, is a deviation; anything
longer is only "not in conflict", since missed receptions make an interval
look longer. Lone adverts with no regular interval are "unknown": a boot or
a manual `advert` / `advert.zerohop` sends one without a timer. While
`advertRouteBackfill.status` is not `complete` the flood / zero-hop split
may still change, so a deviation is shown only as possible ("may differ
(provisional)"). The check is one summary line (a closed `<details>`); the
per-class lines, the CLI command and the source link open on tap.

The recommended flood interval may be a range (#1130,
`floodIntervalMinHours`-`floodIntervalMaxHours`, whole hours in 3-168,
min <= max; config.json `floodIntervalHours` alone means min = max). An
observed interval clearly shorter than the minimum is a deviation, and the
CLI command sets the minimum (the smallest change into the range); inside
the range and above the maximum it is only "not in conflict". With
min = max the text is the single-value one ("every 47 h").

The defaults (240 min zero-hop, 47 h flood) are this deployment's
recommendation (#1076 M2), not meshguide.dk's. Only the admin sets the
recommendation, in `config.json`; there is no customizer setting for it.
A zero-hop advert is never relayed (`path_len` 0), so only observers in
direct radio range hear one: with zero-hop recommended on, "no zero-hop
adverts heard" is "not enough data", never a deviation.

`zeroHopAllowOff` (#1773) lets zero-hop adverts be off or on at the
interval: the line recommends "off or every 240 min", no zero-hop advert
heard is "not in conflict" (so a node with zero-hop off and flood in order
is "no deviation observed"), and the interval rule is unchanged: clearly
shorter is a deviation with `set advert.interval 240`, irregular or too few
adverts are "unknown". The zero-hop line credits `zeroHopSourceName`
(linked to `zeroHopSourceUrl`, or no link) when it is sent, the shared
source otherwise; the flood line always credits `sourceName`. A block
without the three keys (an older server) is today's behaviour, and the
server sends none of them while they are at their defaults, so such a
block is byte for byte what it was.


`hiddenNamePrefixes` (#1023 M4) is exactly the list `hiddenNamePrefixes`
enforces (empty entries dropped). The Nodes page uses it for one thing: a
WebSocket advert whose name starts with one of them drops that node from the
cached list at once, without a request, and its name and position are never
shown. The marker is the public convention operators rename to, not a secret.

`dagiGapLinks` (#1034 M3) lets the Home recruiting card decide whether to
show without fetching the 29 KB `GET /api/config/dagi`, which Home leaves
alone until the Find your area field is touched (#1039).
---

## GET /api/config/cache

Cache TTL configuration (raw values in seconds).

### Response `200`

Returns the raw `cacheTTL` object from `config.json`, or `{}` if not set:

```jsonc
{
  "stats":                number | undefined,    // seconds
  "nodeDetail":           number | undefined,
  "nodeHealth":           number | undefined,
  "nodeList":             number | undefined,
  "observers":            number | undefined,
  "channels":             number | undefined,
  "channelMessages":      number | undefined,
  "analyticsRF":          number | undefined,
  "analyticsHashSizes":   number | undefined,
  "nodeAnalytics":        number | undefined,
  "nodeSearch":           number | undefined,
  "invalidationDebounce": number | undefined
}
```

---

## GET /api/config/map

Map default center and zoom.

### Response `200`

```jsonc
{
  "center": [number, number],      // [lat, lon], default [37.45, -122.0]
  "zoom":   number                 // default 9
}
```

---

## GET /api/iata-coords

IATA airport/region coordinates for client-side regional filtering.

### Response `200`

```jsonc
{
  "coords": {
    "<iata_code>": {
      "lat": number,
      "lon": number,
      "radiusKm": number
    }
  }
}
```

---

## GET /api/audio-lab/buckets

Representative packets bucketed by payload type for audio lab.

### Response `200`

```jsonc
{
  "buckets": {
    "<type_name>": [
      {
        "hash":              string,
        "raw_hex":           string (hex),
        "decoded_json":      string | null,
        "observation_count": number,
        "payload_type":      number,
        "path_json":         string | null,
        "observer_id":       string | null,
        "timestamp":         string (ISO)
      }
    ]
  }
}
```

---

## GET /api/perf/ws-clients

Returns aggregate open WebSocket connection counts, oldest first. This does
not identify visitors or count unique people.

Query parameter `range` accepts `24h` (default), `7d` or `30d`. Any other value
returns HTTP 400. The response has this shape:

```json
{
  "range": "7d",
  "intervalSec": 300,
  "persistence": { "enabled": true, "healthy": true },
  "samples": [
    { "t": "2026-10-01T12:04:00Z", "clients": 12, "peak": 18 },
    { "t": "2026-10-01T12:34:00Z", "clients": 9, "peak": 11, "gapBefore": true }
  ]
}
```

- `24h` retains minute resolution. `7d` and `30d` return five- and
  fifteen-minute buckets respectively. `clients` is the last observed count
  in the bucket; `peak` is the highest count in that bucket, not an average.
- `gapBefore` indicates interrupted sampling (including a process restart).
  Missing periods are not zero-filled. A selected range can contain less data
  than requested, especially after first installation.
- History is capped at 30 days and uses a separate bounded disk journal, not
  the packet database. Persistence survives deploys only when the journal's
  data directory is retained and writable.
- `persistence.enabled: false` means disk persistence was explicitly disabled.
  `enabled: true, healthy: false` means loading or saving failed and current
  samples are memory-only; the server logs the cause without exposing file
  paths through this API.

---

## Owner account and gateway endpoints

These endpoints need owner accounts to be on and, except where said, a signed-in
session (`401` without one). Writes are same-origin JSON only (`403`
otherwise), are queued for the ingestor and answer `202` with an id to poll.
The OpenAPI description (`GET /api/spec`) has every rule and refusal reason;
this section gives the shapes.

### POST /api/account/favorites

Change the favorites kept on the account. Refused (as an `error` status) while
the account's "Keep my favorites on my account" switch is off.

```jsonc
// Request
{ "op": "add" | "remove" | "add-all",
  "pubkey": string,       // add, remove
  "pubkeys": [string] }   // add-all: this browser's stars, at most accounts.maxFavorites; removes nothing
// Response 202
{ "requestId": string }   // poll GET /api/account/requests/:requestId
```

Counted against the account write windows (`429`).

### POST /api/account/sync

Turn the "Keep my favorites on my account" switch on or off. Off deletes the
account's favorites on the server; the browser keeps its own copy.

```jsonc
// Request
{ "favorites": boolean }
// Response 202
{ "requestId": string }
```

When a turn-off is done, `GET /api/account/requests/:requestId` answers
`{ "status": "done", "favoritesDeleted": [pubkey] }` to a session of that
account: the favorites it deleted, hidden nodes left out, so the browser can
keep them.

### POST /api/account/successions

Record that a new node of the account replaces an old one (#1340). Only when
the account holds an active verified link to both keys and neither is
blacklisted; every other case (unknown, another account's, linked only
self-reported, blacklisted) answers the same `404`. Private to the account:
nothing is shown publicly and no numbers are merged.

```jsonc
// Request
{ "oldPubkey": string, "newPubkey": string }   // two different keys, else 400
// Response 202
{ "requestId": string }   // poll GET /api/account/requests/:requestId
```

The ingestor checks the links and both blacklists again, in the add's
transaction, and refuses (as an `error` status) a link that no longer holds,
a key blacklisted since, a key that already has a replacement recorded, a
loop, and anything past `accounts.maxSuccessions` (50). Counted against the
account write windows (`429`).

### DELETE /api/account/successions/:id

Remove one of the account's own records (`404` for any other id). Answers
`202 { "requestId": string }`. Never counted against the write windows.

`GET /api/account` lists them:

```jsonc
"successions": [                 // oldest first; [] when none
  { "id": string,
    "old": node, "new": node,     // "old" was replaced by "new"
    "createdAt": number }         // Unix ms
],
"successionCandidates": [node],  // the account's verified links: what may be chosen as "old"
// node: { "pubkey", "name", "role", "lastSeen", "hidden", "gone" }
//   hidden: the node hides itself by its name; named here only while the
//           account holds a verified link to it
//   gone:   no longer stored
//   {} (no key, no name): a side that may not be named (blacklisted, or
//           hidden and no longer linked; a key no longer stored counts as
//           hidden when the account's own My nodes entry for it has a
//           hidden name)
```

### GET /api/account/nodes/:pubkey/admin-keys

The account's own admin keys and the last access list it read from a node it
owns (a verified link). `404` unless the admin console is configured and the
account owns the node; `400` for a bad key. Never cached.

```jsonc
{
  "keys": [                     // first reported first; [] when none
    { "key": string,            // 64 lower-case hex
      "status": "pending" | "enrolled" | "removal_requested" | "removed",
      "firstAt": number,        // Unix ms
      "reportedAt": number }    // Unix ms, when this status was reported
  ],
  "accessList": {               // null until one is reported
    "readAt": number,           // Unix ms
    "entries": [                // in the node's order
      { "prefix": string,       // first 6 bytes, 12 lower-case hex
        "perms": number,        // the permissions byte
        "admin": boolean,
        "known": "telemetry" | "companion" | "reported" | "",
        "key": string,          // omitted when no known key explains it
        "status": string,       // omitted unless known is "reported"
        "backAfterRemoval": boolean }
    ]
  },
  "coOwners": boolean,          // another account also owns the node
  "max": number                 // keys kept per account and node
}
```

### POST /api/account/console-handover

Hands the session over to the admin console. It is a plain HTML form
navigation from the node page, not a script call: form body
`node=<64 hex digits>` (`application/x-www-form-urlencoded`, at most 256
bytes). It answers `303 See Other` with no body: to the console with a
one-time token in the URL fragment, or back to the node page with
`console-error=unavailable|signed_out|too_many|busy|failed`. A request that is
not a top-level navigation from this site gets `403` with a short HTML page.
Nothing is written.

### POST /api/gateway/tx

Send a ready-made, browser-encrypted packet to a node the account owns,
through an observer on a node the account also owns. A site admin
(`gateway.siteAdminAccounts`) may send Ping and Guest status to any repeater
through any observer, on the main site only. `404` while the gateway is off.

```jsonc
// Request
{ "observer": string,   // 64-hex public key
  "target": string,     // 64-hex public key of the repeater
  "tx": string,         // the packet in hex
  "own": boolean }      // optional: send along the owner's own route
// Response 202
{ "id": string }        // the result arrives as a downlink_result WebSocket message {id, status, reason}
// Refusal (403, 409, 422, 429)
{ "error": string, "reason": string,    // e.g. not_verified_owner, observer_unavailable, seen_before, rate_limited
  "window": string }                    // rate_limited only: account, cli, flood or instance
```

### GET /api/gateway/observers

The account's own observers that reported downlink within
`observerFreshMinutes`, usable or not, newest first. A site admin gets every
such observer. A blacklisted observer is left out.

```jsonc
{
  "observers": [
    { "id": string, "name": string, "iata": string,
      "v": 1, "state": string,
      "budget_ms": number, "left_ms": number,
      "at": number,             // Unix seconds of the status that carried it
      "cli": boolean,           // the observer passes CLI replies
      "usable": boolean,        // on, fresh, a known version and a configured source
      "siteAdmin": true }       // only for a site admin, on an observer it does not own
  ],
  "spacing_ms": number,         // least time between two commands to one observer
  "own_scouts": number          // observers on owned nodes that ever reported downlink
}
```

### GET /api/gateway/routes/:pubkey

The ways the server can reach an owned node now, at most 40, direct routes
first. `403` for a node the account does not own.

```jsonc
{
  "target": string,
  "routes": [
    { "observer": string, "observerName": string, "iata": string,
      "leftMs": number, "cli": boolean,
      "snr": number | null,     // mean SNR the observer heard (the node's, or the hop's)
      "hops": [                 // [] for a direct route; at most one here
        { "prefix": "a1b2",     // first 2 bytes of its key
          "pubkey": string, "name": string,
          "evidence": "neighbour_list" | "neighbour_graph",
          "snr": number | null,
          "evidenceAt": number | null } ] }  // Unix seconds
  ]
}
```

### GET /api/gateway/hops/:pubkey

Everything a picker of the owner's own route to an owned node needs, in one
call. Every list is never null.

```jsonc
{
  "target": string,
  "maxHops": number,            // most repeaters an own route may use; 0 = none
  "needsEvidence": boolean,     // an own route needs evidence for each link
  "observers": [
    { "observer": string, "observerName": string, "iata": string,
      "leftMs": number, "cli": boolean,
      "heardTarget": boolean, "snr": number | null,
      "hears": [ { "prefix": "a1b2", "snr": number | null } ] }  // strongest first
  ],
  "repeaters": [
    { "prefix": "a1b2", "pubkey": string, "name": string,
      "lat": number | null, "lon": number | null,
      "hearsTarget": { "evidence": string, "snr": number | null, "evidenceAt": number | null } | null }
  ],
  "links": [ { "a": "a1b2", "b": "c3d4", "evidence": string,
               "snr": number | null, "evidenceAt": number | null } ]
}
```

### POST /api/gateway/telemetry

Turn background telemetry on or off for an owned repeater. `404` while
telemetry is off.

```jsonc
// Request
{ "target": string,       // 64-hex repeater key
  "observer": string,     // required with on: true
  "on": boolean,          // may be left out to change only autoSwitch
  "hop": string,          // optional: 1-4 repeater prefixes, 4 hex each, run together
  "own": boolean,         // optional: the owner's own route
  "autoSwitch": boolean } // optional: let the server move to another route
// Response 202
{ "id": string }          // poll GET /api/gateway/telemetry/:pubkey?request=<id>
```

### GET /api/gateway/telemetry/:pubkey

A repeater's background telemetry. Public: anyone gets the readings unless the
admin or the node list hides the repeater, which then reads as never
collected. `404` while telemetry is off; `400` for a bad key or request id.

```jsonc
{
  "enabled": boolean,
  "intervalMinutes": number,    // how often it is asked now
  "backedOff": boolean,         // the back-off interval is in force
  "schedule": {
    "turnMinutes": number, "sensorsHours": number, "dailyHours": number,
    "backoffAfter": number, "backoffHours": number,
    "observerPerHour": number, "spacingSeconds": number, "tickSeconds": number,
    "nextAt": number | null     // Unix seconds, an estimate
  },
  "lastOkAt": number | null,
  "series": [ { "name": string, "channel": number,
                "points": [[1798173715, 4.12]] } ],  // [unixSeconds, value], oldest first, last 7 days
  "firmware":   { "version": string, "at": number } | null,
  "neighbours": { "at": number, "total": number,
                  "list": [ { "prefix": string, "pubkey": string | null, "name": string | null,
                              "heardAt": number, "snr": number } ] } | null,
  "clock":      { "offsetSeconds": number, "forwardingOff": boolean, "at": number } | null,
  "via":        { "id": string, "key": string, "name": string,
                  "hops": [ { "prefix": string, "pubkey": string, "name": string } ] } | null
}
```

An owner of the repeater gets more: `key`, `grant`, `public`, `observer`,
`enabledAt`, `lastTryAt`, `lastFloodAt`, `pathAt`, `lastError`, `paused`,
`autoSwitch`, `switchedAt` and `switchedFrom`, and a schedule with
`unanswered` and `followUps`. With `?request=<id>` (owner only) it adds
`request: { id, status, reason }`.

### GET /api/gateway/telemetry/:pubkey/series

A repeater's readings over a period, with the same visibility rule. A
repeater the caller may not see, or one with no readings, is `404`.

| Param   | Type    | Default | Description |
|---------|---------|---------|-------------|
| `range` | string  | —       | Required: `24h`, `7d`, `30d`, `90d`, `180d`, `365d` or `all` |
| `end`   | integer | now     | Unix seconds, the last second of the period; ignored for `all` |

```jsonc
{
  "name": string, "range": "30d",
  "from": number, "to": number,   // Unix seconds, from inclusive, to exclusive
  "bucketSecs": 21600,            // 0 for 24h and 7d (every reading); 21600 for 30d; 86400 for longer
  "firstAt": number | null,       // oldest reading kept
  "retentionDays": number,
  "truncated": false,             // 24h and 7d only: older readings were left out
  "restarts": [number],           // times the repeater started a run
  "series": [
    { "name": string, "channel": number,
      "latest": [number, number] | null,  // newest [unixSeconds, value] before to
      "points":  [[number, number]],      // bucketSecs 0
      "buckets": [[start, mean, min, max, count]] }  // bucketSecs > 0
  ]
}
```

### GET /api/gateway/telemetry/observer/:key

The repeaters an observer is asked through for background telemetry, for the
observer page. Public. An unknown key answers an empty list.

```jsonc
{
  "repeaters": [
    { "pubkey": string, "name": string,
      "lastOkAt": number | null,
      "hops": [ { "prefix": string, "pubkey": string, "name": string } ],
      "intervalMinutes": number, "backedOff": boolean,
      "lastTryAt": number | null, "nextAt": number | null }
  ],
  "schedule": { /* as GET /api/gateway/telemetry/:pubkey, without nextAt */ },
  "lastHour": number              // telemetry requests sent through this observer in the last hour
}
```

### GET /api/admin/gateway/telemetry

Admin (`X-API-Key`). The repeaters with background telemetry, and those hidden
earlier, by name, at most 1000.

```jsonc
{
  "canHide": boolean,
  "nodes": [ { "pubkey": string, "name": string, "enabled": boolean,
               "lastOkAt": number | null, "hidden": boolean } ],
  "request": { "id": string, "status": string, "reason": string }  // only with ?request=<id>
}
```

### POST /api/admin/gateway/telemetry/:pubkey/visibility

Admin (`X-API-Key`). Hide a repeater's telemetry graphs from the public, or show
them again. Body `{ "hidden": boolean }`; hiding needs it to be allowed in the
config (`403` otherwise). Returns `202 { "id": string }`; poll
`GET /api/admin/gateway/telemetry?request=<id>`.

---

## WebSocket Messages

### Connection

Connect to `ws://<host>` (or `wss://<host>` for HTTPS). No authentication.
The server broadcasts messages to all connected clients.

### Message Wrapper

All WebSocket messages use this envelope:

```jsonc
{
  "type": string,     // "packet" or "message"
  "data": object      // payload (shape depends on type)
}
```

### Message Type: `"packet"`

Broadcast on every new packet ingestion.

```jsonc
{
  "type": "packet",
  "data": {
    "id":                number,           // observation or transmission ID
    "raw":               string (hex) | null,
    "decoded": {
      "header": {
        "routeType":       number,
        "payloadType":     number,
        "payloadVersion":  number,
        "payloadTypeName": string          // "ADVERT", "GRP_TXT", "TXT_MSG", etc.
      },
      "path": {
        "hops":            [string]        // hex hop prefixes
      },
      "payload":           object          // decoded payload (varies by type)
    },
    "snr":               number | null,
    "rssi":              number | null,
    "hash":              string | null,
    "observer":          string | null,    // observer_id
    "observer_name":     string | null,
    "path_json":         string | null,    // JSON-stringified hops array
    "packet":            Packet | undefined, // full packet object (when available)
    "observation_count": number | undefined
  }
}
```

**Notes:**
- `data.decoded` is always present with at least `header.payloadTypeName`.
- `data.packet` is included for raw packet ingestion (Format 1 / MQTT), may be absent for companion bridge messages.
- `data.path_json` is the JSON-stringified version of `data.decoded.path.hops`.
- `data.timestamp` and `data.first_seen` (and the same fields in `data.packet`)
  are the transmission's first reception, not the time of the reception the
  frame reports. `data.id` is the transmission's id.
- `data.packet.observation_id` (number) and `data.packet.observation_timestamp`
  (string, ISO) are the id and the time of the reception (observation) the
  frame reports. They are in `data.packet` only, not repeated at the top level
  of `data`. A server older than #1552 sends neither.

#### Fields consumed by frontend pages:

| Field                     | live.js | packets.js | app.js | channels.js |
|---------------------------|---------|------------|--------|-------------|
| `data.id`                 | ✓       | ✓          |        |             |
| `data.hash`               | ✓       | ✓          |        |             |
| `data.raw`                | ✓       |            |        |             |
| `data.decoded.header.payloadTypeName` | ✓ | ✓   |        |             |
| `data.decoded.payload`    | ✓       | ✓          |        |             |
| `data.decoded.path.hops`  | ✓       |            |        |             |
| `data.snr`                | ✓       |            |        |             |
| `data.rssi`               | ✓       |            |        |             |
| `data.observer`           | ✓       |            |        |             |
| `data.observer_name`      | ✓       |            |        |             |
| `data.packet`             |         | ✓          |        |             |
| `data.packet.observation_id` |      | ✓          |        |             |
| `data.packet.observation_timestamp` | | ✓        |        |             |
| `data.observation_count`  |         | ✓          |        |             |
| `data.path_json`          | ✓       |            |        |             |
| `data.observed_path_hash_sizes` |       |            |        | ✓           |
| `data.relay_hash_count`, `data.min_frame_bytes` (also in `data.packet`) | | |   | ✓           |
| (any)                     |         |            | ✓ (*)  |             |

(*) `app.js` passes all messages to registered `wsListeners` and uses them only for cache invalidation.

### Message Type: `"message"`

Broadcast for GRP_TXT (channel message) packets only. Same `data` shape as `"packet"` type.
`channels.js` listens for this type to update the channel message feed in real time.

`relay_hash_count` and `min_frame_bytes` (#2067) are on `data` and
`data.packet` of every broadcast of a GRP_TXT or GRP_DATA reception sent by
flood, under the rules of the channel messages' `relayHashCount` and
`minFrameBytes`. The server keeps the hop hashes of the last 1,024 messages
heard live: a message's tally is built from its copies at its first live
reception, then each reception adds its own path, so the count grows with
each copy without a walk over all observations. Channels keeps the highest
count it has seen; a copy without the fields hides the figure until the
next fetch. The server does not know which channels a reader added with
their own key (it cannot decrypt them, but it sends the fields for the
encrypted GRP_TXT all the same): Channels ignores the fields on a message its
own browser decrypted, so such a message shows no figure, live or after a
reload.

```jsonc
{
  "type": "message",
  "data": {
    // identical shape to "packet" data
  }
}
```

---

## Shared Object Shapes

### Packet Object

A transmission/packet as stored in memory and returned by most endpoints:

```jsonc
{
  "id":                number,              // transmission ID
  "raw_hex":           string (hex) | null,
  "hash":              string,              // content hash (dedup key)
  "first_seen":        string (ISO),        // when first observed
  "timestamp":         string (ISO),        // display timestamp (= first_seen)
  "route_type":        number,              // 0=DIRECT, 1=FLOOD, 2=reserved, 3=TRANSPORT
  "payload_type":      number,              // 0=REQ, 1=RESPONSE, 2=TXT_MSG, 3=ACK, 4=ADVERT, 5=GRP_TXT, 7=ANON_REQ, 8=PATH, 9=TRACE, 11=CONTROL
  "payload_version":   number | null,
  "decoded_json":      string | null,       // JSON-stringified decoded payload
  "observation_count": number,
  "observer_id":       string | null,       // from "best" observation
  "observer_name":     string | null,
  "snr":               number | null,
  "rssi":              number | null,
  "path_json":         string | null,       // JSON-stringified hop array
  "observed_path_hash_sizes": [number] | undefined, // sorted unique relayed path widths (1–3)
  "direction":         string | null,
  "score":             number | null,
  "observations":      [Observation] | undefined  // stripped by default on list endpoints
}
```

### Observation Object

A single observation of a transmission by an observer:

```jsonc
{
  "id":              number,
  "transmission_id": number,
  "hash":            string,
  "observer_id":     string | null,
  "observer_name":   string | null,
  "direction":       string | null,
  "snr":             number | null,
  "rssi":            number | null,
  "score":           number | null,
  "path_json":       string | null,
  "timestamp":       string (ISO) | number,  // ISO string or unix epoch
  // Enriched fields (from parent transmission):
  "raw_hex":         string (hex) | null,
  "payload_type":    number,
  "decoded_json":    string | null,
  "route_type":      number
}
```

### DecodedHeader

```jsonc
{
  "routeType":       number,
  "payloadType":     number,
  "payloadVersion":  number,
  "payloadTypeName": string    // human-readable name
}
```

### DecodedPath

```jsonc
{
  "hops":      [string],       // hex hop prefixes, e.g. ["a1b2", "c3d4"]
  "hashSize":  number,         // bytes per hop hash (1–3)
  "hashCount": number          // number of hops in path field
}
```

---

## Payload Type Reference

| Value | Name       | Description                      |
|-------|------------|----------------------------------|
| 0     | `REQ`      | Request                          |
| 1     | `RESPONSE` | Response                         |
| 2     | `TXT_MSG`  | Direct text message              |
| 3     | `ACK`      | Acknowledgement                  |
| 4     | `ADVERT`   | Node advertisement               |
| 5     | `GRP_TXT`  | Group/channel text message       |
| 7     | `ANON_REQ` | Anonymous request                |
| 8     | `PATH`     | Path / traceroute                |
| 9     | `TRACE`    | Trace response                   |
| 11    | `CONTROL`  | Control message                  |

## Route Type Reference

| Value | Name        | Description                          |
|-------|-------------|--------------------------------------|
| 0     | `DIRECT`    | Direct (with transport codes)        |
| 1     | `FLOOD`     | Flood/broadcast                      |
| 2     | (reserved)  |                                      |
| 3     | `TRANSPORT` | Transport (with transport codes)     |

---

## Area Filter

The `?area=<key>` query parameter is a **display-side geographic filter** that attributes data to a region based on the **transmitting node's own GPS coordinates**, as broadcast in its ADVERT packets. It is distinct from the observer-based `?region=` filter.

### Configuration

Areas are defined in `config.json` under the `areas` key:

```jsonc
{
  "areas": {
    "bayarea": {
      "label": "Bay Area",
      "polygon": [[37.9, -122.5], [37.9, -121.9], [37.3, -121.9], [37.3, -122.5]]
    },
    "sanjose": {
      "label": "San Jose",
      "latMin": 37.25, "latMax": 37.45,
      "lonMin": -122.05, "lonMax": -121.75
    }
  }
}
```

Each entry may use either a `polygon` (array of `[lat, lon]` pairs, minimum 3 points) or a bounding box (`latMin`/`latMax`/`lonMin`/`lonMax`). The polygon check uses standard ray-casting point-in-polygon.

### Attribution rules

| Packet type | Area-attributable? | Reason |
|-------------|-------------------|--------|
| ADVERT (4)  | Yes | Carries `public_key` + transmitter GPS in payload |
| GRP_TXT (5), TXT_MSG (2), REQ (0), others | No | Sender is encrypted; origin cannot be determined |

When `?area=` is active, **only ADVERT packets** (and nodes derived from them) are included in filtered results. All other packet types are excluded. This is by design — non-ADVERT packets have encrypted senders and cannot be attributed to a geographic origin.

### GPS staleness

Node GPS coordinates are read from the `nodes` table, which is updated on ADVERT ingest. A node that moves between areas will not be re-attributed until its next ADVERT (typically 12–24 hours for repeaters). The area node set is cached for 30 seconds server-side.

### Endpoints supporting `?area=`

| Endpoint | Area support |
|----------|-------------|
| `GET /api/nodes` | Filters node list by GPS in area |
| `GET /api/analytics/rf` | Restricts RF stats to ADVERT packets from area nodes |
| `GET /api/analytics/topology` | Counts only hops that resolve to nodes in the area |
| `GET /api/analytics/channels` | Supported (not used by dashboard UI) |
| `GET /api/analytics/distance` | Restricts distance paths to area-node transmitters |
| `GET /api/analytics/hash-sizes` | Restricts hash analysis to area-node packets |
| `GET /api/analytics/hash-collisions` | Restricts collision analysis to area-node packets |
| `GET /api/nodes/clock-skew` | Restricts fleet clock skew list to nodes in area |

### Cross-antimeridian polygons

Polygons that span the 180° meridian (antimeridian) are **not supported** — ray-casting point-in-polygon breaks at the date line. Split such areas into two separate entries.
