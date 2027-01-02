/* === CoreScope — app.js === */
'use strict';

// --- Route/Payload name maps ---
const ROUTE_TYPES = { 0: 'TRANSPORT_FLOOD', 1: 'FLOOD', 2: 'DIRECT', 3: 'TRANSPORT_DIRECT' };
const PAYLOAD_TYPES = { 0: 'Request', 1: 'Response', 2: 'Direct Msg', 3: 'ACK', 4: 'Advert', 5: 'Channel Msg', 6: 'Channel Data', 7: 'Anon Req', 8: 'Path', 9: 'Trace', 10: 'Multipart', 11: 'Control', 15: 'Raw Custom' };
const PAYLOAD_COLORS = { 0: 'req', 1: 'response', 2: 'txt-msg', 3: 'ack', 4: 'advert', 5: 'grp-txt', 6: 'grp-data', 7: 'anon-req', 8: 'path', 9: 'trace', 10: 'multipart', 11: 'control', 15: 'raw-custom' };

function routeTypeName(n) { return ROUTE_TYPES[n] || 'UNKNOWN'; }
function payloadTypeName(n) { return PAYLOAD_TYPES[n] || 'UNKNOWN'; }
function payloadTypeColor(n) { return PAYLOAD_COLORS[n] || 'unknown'; }
function isTransportRoute(rt) { return rt === 0 || rt === 3; }
/** Byte offset of path_len in raw_hex: 5 for transport routes (4 bytes of next/last hop codes precede it), 1 otherwise. */
function getPathLenOffset(routeType) { return isTransportRoute(routeType) ? 5 : 1; }
/**
 * #608: the ONE place that reads the route bits (low 2 bits of the header
 * byte) out of a raw frame. rawPathLenByte/rawPayloadOffset/senderPathHashSize
 * all derive their offset from THIS frame's own header, never from an
 * externally-supplied route_type, so a per-observation raw_hex is always
 * read with its own route. null when the header byte is missing or not hex.
 */
function routeTypeFromRawHex(rawHex) {
  if (typeof rawHex !== 'string' || !/^[0-9a-f]{2}/i.test(rawHex)) return null;
  return parseInt(rawHex.slice(0, 2), 16) & 0x03;
}
/** firmware src/MeshCore.h MAX_PACKET_PAYLOAD: Packet::readFrom rejects a payload longer than this. */
const MAX_PACKET_PAYLOAD = 184;
/**
 * #322 (1): the ONE implementation of the path-hash width rules. Given a
 * path-length byte, the route it belongs to, and the frame's header byte,
 * return the sender-selected hash width (1-3 bytes) or null when the byte
 * encodes no width. Both senderPathHashSize() below and the packet-detail Path
 * Length row (public/packets.js buildFieldTable) call this, so the rules live
 * in one place (AGENTS.md: one implementation) and cannot drift. Each caller
 * still reads its own path byte at its own offset -- senderPathHashSize derives
 * route+offset from the header byte, and so does the Path Length row (its
 * frame's own header, routeTypeFromRawHex, #1876); only the width semantics
 * are here.
 * The rules are the firmware's (firmware/src/Packet.h getPathHashSize()/
 * isRouteDirect(), firmware/docs/packet_format.md "path_length"):
 *   - null for TRACE (headerByte path-type 9): those path bytes are per-hop SNR,
 *     not a hash width (internal/packetpath/route.go PathBytesAreHops);
 *   - null for a 0b11 width field: a 4-byte width is reserved/invalid, the
 *     backend evidence model only knows 1/2/3 (cmd/server/observed_path_hash_sizes.go);
 *   - null for the 0x00 zero-hop marker on a direct route (2 or 3, Packet.h
 *     isRouteDirect(), sendZeroHop());
 *   - otherwise (pathByte >> 6) + 1.
 */
function pathHashSizeFromByte(pathByte, routeType, headerByte) {
  if (typeof pathByte !== 'number' || isNaN(pathByte)) return null;
  if (typeof headerByte === 'number' && !isNaN(headerByte) && ((headerByte >> 2) & 0x0F) === 9) return null; // TRACE path bytes are SNR
  if (pathByte === 0 && (routeType === 2 || routeType === 3)) return null; // direct zero-hop marker
  const size = (pathByte >> 6) + 1;
  return size <= 3 ? size : null;
}
/**
 * #594: a raw frame's path_length byte, read at the offset its own header
 * byte's route implies (getPathLenOffset; firmware src/Packet.cpp
 * Packet::readFrom), or null when the header or path byte is missing or not hex.
 */
function rawPathLenByte(rawHex) {
  const routeType = routeTypeFromRawHex(rawHex);
  if (routeType == null) return null;
  const offset = getPathLenOffset(routeType) * 2;
  const pathHex = rawHex.slice(offset, offset + 2);
  return /^[0-9a-f]{2}$/i.test(pathHex) ? parseInt(pathHex, 16) : null;
}
/**
 * #594: byte offset of a raw frame's payload: header, the 4 transport-code
 * bytes on routes 0/3, path_length, then hash_count x hash_size path bytes
 * (firmware docs/packet_format.md). null when the frame does not decode the way
 * Packet::readFrom accepts it: no path byte, the reserved 4-byte hash size, a
 * path over MAX_PATH_SIZE (64) bytes (Packet::isValidPathLen), no payload, or
 * a payload over MAX_PACKET_PAYLOAD (#608; Packet::readFrom).
 */
function rawPayloadOffset(rawHex) {
  const pathByte = rawPathLenByte(rawHex);
  if (pathByte == null) return null;
  const hashSize = (pathByte >> 6) + 1;
  const pathBytes = (pathByte & 0x3F) * hashSize;
  if (hashSize === 4 || pathBytes > 64) return null;
  const offset = getPathLenOffset(routeTypeFromRawHex(rawHex)) + 1 + pathBytes;
  const totalBytes = Math.floor(rawHex.length / 2);
  if (offset >= totalBytes) return null;
  if (totalBytes - offset > MAX_PACKET_PAYLOAD) return null;
  return offset;
}
/** Sender-selected path-hash width in this frame, or null when not encoded. */
function senderPathHashSize(rawHex) {
  const pathByte = rawPathLenByte(rawHex);
  if (pathByte == null) return null;
  const header = parseInt(rawHex.slice(0, 2), 16);
  return pathHashSizeFromByte(pathByte, routeTypeFromRawHex(rawHex), header);
}
/**
 * #353: the ONE decision for "this path-hash width reads as a warning". A
 * 1-byte hash collides often across nodes; the operator recommends 2/3-byte.
 * The threshold is hardcoded for now (AGENTS.md rule 8: customizer later).
 */
function isPathHashSizeWarn(size) {
  return pathHashSizeValue(size) === 1;
}
/** A 1/2/3 path-hash width from a number or numeric string, else null. */
function pathHashSizeValue(size) {
  if (typeof size !== 'number' && typeof size !== 'string') return null;
  const n = Number(size);
  return n === 1 || n === 2 || n === 3 ? n : null;
}
/**
 * #353: the ONE markup for a path-hash width, shared by the channel "Sent
 * with" badge, the packet-detail Hash Size row and the node-detail badge.
 * Returns '' unless size is 1/2/3. opts.block is the caller's BEM class (the
 * warn variant adds `${block}--warn` plus the shared `path-hash-warn`),
 * opts.cls extra leading classes, opts.title the neutral tooltip.
 *
 * Round 3 (operator decision on #353): a 1-byte hash is a *recommendation*,
 * not an error. The variant uses the amber warning palette (--path-hash-warn
 * -> --warning), a warning (not error) icon, and recommendation wording. So it
 * never relies on the amber colour alone, the recommendation is also spelled
 * out in text: a visible label when opts.recInLabel is set (the standalone
 * node badge), otherwise an sr-only clause appended after the factual label
 * (the inline channel badge and the packet-detail value row).
 *
 * The setting names come from firmware/docs/faq.md 3.9.3 (companion app) and
 * 3.9.4 / cli_commands.md (repeater `path.hash.mode`); faq.md 3.9.6 is why the
 * tooltip says to switch only once most repeaters run 1.14+.
 */
function renderPathHashSize(size, text, opts) {
  const n = pathHashSizeValue(size);
  if (n == null) return '';
  const o = opts || {};
  const cls = (o.cls ? o.cls + ' ' : '') + o.block;
  const label = escapeHtml(text);
  if (!isPathHashSizeWarn(n)) {
    return '<span class="' + cls + '"' + (o.title ? ' title="' + escapeHtml(o.title) + '"' : '') + '>' + label + '</span>';
  }
  const tip = 'Recommended: use a 2- or 3-byte path hash. A 1-byte hash is the firmware default, but its ' +
    'prefixes collide more often across nodes, so hops can be ambiguous. ' +
    'Companion: MeshCore app Settings → Experimental Settings (message path hash size). ' +
    'Repeater adverts: set path.hash.mode 1 (2-byte) or 2 (3-byte). ' +
    'Repeaters older than firmware 1.14 drop 2/3-byte packets, so switch once most of your mesh runs 1.14+.';
  const rec = o.recInLabel ? '' : '<span class="sr-only"> — recommended: 2- or 3-byte path hash</span>';
  return '<span class="' + cls + ' ' + o.block + '--warn path-hash-warn" title="' + tip + '">' +
    '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg>' +
    label + rec + '</span>';
}
/**
 * #480: the ONE decision for "this flood carries no region scope". Decided
 * from the transmission's route type only: FLOOD (1) is unscoped,
 * TRANSPORT_FLOOD (0) is scoped whether or not its name is known (an unknown
 * name has scope_name = '' and is NOT "no scope"). DIRECT (2) and
 * TRANSPORT_DIRECT (3) are not flood scope, so they get no marker.
 */
function isUnscopedFlood(routeType) {
  return routeType === 1 || routeType === '1';
}
/**
 * #480: the ONE markup for the "no scope" recommendation, shared by the
 * Channels message meta line and the packet-detail Scope row. Same amber
 * --path-hash-warn recommendation style as #353, a warning (not error) icon.
 * The explanation states only the firmware behaviour (companion default flood
 * scope; repeater flood.max.unscoped / region denyf, firmware
 * docs/cli_commands.md) and never attributes a low heard-count to it. Returns
 * '' unless the route type is an unscoped FLOOD.
 */
function renderNoScope(routeType) {
  if (!isUnscopedFlood(routeType)) return '';
  const tip = 'Sent without a scope. The message floods outside your region, and repeaters that limit ' +
    'unscoped traffic (flood.max.unscoped / region denyf) may stop it. ' +
    'Recommended: set a default scope (region) in the companion app.';
  return '<span class="no-scope path-hash-warn" title="' + escapeHtml(tip) + '">' +
    '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg>' +
    'no scope<span class="sr-only"> — sent without a scope. Recommended: set a default scope (region) in the companion app</span></span>';
}
/**
 * scopeName is optional (callers that don't pass it get the original
 * unscoped "T" badge). Pass a packet's scope_name to also surface the
 * region-scope state directly in the badge label (not just on hover): a
 * non-empty string is appended to the label as "T·#region", an empty
 * string (transport-eligible but no region matched, or an HMAC collision
 * made the match ambiguous) renders as "T?" with a distinct muted badge
 * style so it's visually distinguishable from a resolved scope without
 * relying on the tooltip or on color alone. The full name always stays
 * in the title too, for the (rare) case a long region name gets
 * ellipsis-truncated by the badge's CSS max-width.
 */
function transportBadge(rt, scopeName) {
  if (!isTransportRoute(rt)) return '';
  var title = routeTypeName(rt);
  var cls = 'badge-transport';
  var label = 'T';
  if (scopeName !== undefined) {
    if (scopeName) {
      title += ' · Scope: ' + scopeName;
      label = 'T·' + scopeName;
    } else {
      title += ' · Scope: unknown';
      cls += ' badge-transport-unknown';
      label = 'T?';
    }
  }
  return ' <span class="badge ' + cls + '" title="' + escapeHtml(title) + '">' + escapeHtml(label) + '</span>';
}

/**
 * Dedicated Scope column cell (as opposed to transportBadge's inline pill
 * on the Type column) — same three-state semantics: non-transport routes
 * show a dash, transport routes with no resolved region show a muted
 * "unknown", and a resolved match shows the region name.
 */
function scopeCellHtml(rt, scopeName) {
  if (!isTransportRoute(rt)) return '—';
  if (scopeName) return '<span class="badge-scope" title="Scope: ' + escapeHtml(scopeName) + '">' + escapeHtml(scopeName) + '</span>';
  return '<span class="badge-scope badge-scope-unknown" title="Transport packet, matching region unknown">unknown</span>';
}

/**
 * Compute breakdown byte ranges from raw_hex on the client.
 * Mirrors cmd/server/decoder.go BuildBreakdown(). Used so per-observation raw_hex
 * (which can differ in path length from the top-level packet) gets accurate
 * highlighted byte ranges, instead of using the server-supplied breakdown
 * computed once from the top-level raw_hex.
 */
function computeBreakdownRanges(hexString, routeType, payloadType) {
  if (!hexString) return [];
  const clean = hexString.replace(/\s+/g, '');
  const bytes = clean.length / 2;
  if (bytes < 2) return [];
  const ranges = [];
  // Header
  ranges.push({ start: 0, end: 0, label: 'Header' });
  let offset = 1;
  if (isTransportRoute(routeType)) {
    if (bytes < offset + 4) return ranges;
    ranges.push({ start: offset, end: offset + 3, label: 'Transport Codes' });
    offset += 4;
  }
  if (offset >= bytes) return ranges;
  // Path Length byte
  ranges.push({ start: offset, end: offset, label: 'Path Length' });
  const pathByte = parseInt(clean.slice(offset * 2, offset * 2 + 2), 16);
  offset += 1;
  if (isNaN(pathByte)) return ranges;
  const hashSize = (pathByte >> 6) + 1;
  const hashCount = pathByte & 0x3F;
  const pathBytes = hashSize * hashCount;
  if (hashCount > 0 && offset + pathBytes <= bytes) {
    ranges.push({ start: offset, end: offset + pathBytes - 1, label: 'Path' });
  }
  offset += pathBytes;
  if (offset >= bytes) return ranges;
  const payloadStart = offset;
  // ADVERT (payload_type 4) gets sub-fields when full record present
  if (payloadType === 4 && bytes - payloadStart >= 100) {
    ranges.push({ start: payloadStart,      end: payloadStart + 31, label: 'PubKey' });
    ranges.push({ start: payloadStart + 32, end: payloadStart + 35, label: 'Timestamp' });
    ranges.push({ start: payloadStart + 36, end: payloadStart + 99, label: 'Signature' });
    const appStart = payloadStart + 100;
    if (appStart < bytes) {
      ranges.push({ start: appStart, end: appStart, label: 'Flags' });
      const appFlags = parseInt(clean.slice(appStart * 2, appStart * 2 + 2), 16);
      let fOff = appStart + 1;
      if (!isNaN(appFlags)) {
        if ((appFlags & 0x10) && fOff + 8 <= bytes) {
          ranges.push({ start: fOff,     end: fOff + 3, label: 'Latitude' });
          ranges.push({ start: fOff + 4, end: fOff + 7, label: 'Longitude' });
          fOff += 8;
        }
        if ((appFlags & 0x20) && fOff + 2 <= bytes) fOff += 2;
        if ((appFlags & 0x40) && fOff + 2 <= bytes) fOff += 2;
        if ((appFlags & 0x80) && fOff < bytes) {
          ranges.push({ start: fOff, end: bytes - 1, label: 'Name' });
        }
      }
    }
  } else {
    ranges.push({ start: payloadStart, end: bytes - 1, label: 'Payload' });
  }
  return ranges;
}

// --- Utilities ---
const _apiPerf = { calls: 0, totalMs: 0, log: [], cacheHits: 0 };
const _apiCache = new Map();
const _inflight = new Map();
// Client-side TTLs (ms) — loaded from server config, with defaults
const CLIENT_TTL = {
  stats: 10000, nodeDetail: 240000, nodeHealth: 240000, nodeList: 90000,
  observers: 120000, channels: 15000, channelMessages: 10000, analyticsRF: 300000,
  nodeAnalytics: 60000, nodeSearch: 10000, observerComparison: 20000,
  // #1034 M3: the Home card's DAGI comparison (one analytics pass is minutes).
  analyticsDagiAreas: 300000
};
// Fetch server cache config and use as client TTLs (server values are in seconds)
fetch('/api/config/cache').then(r => r.json()).then(cfg => {
  for (const [k, v] of Object.entries(cfg)) {
    if (k in CLIENT_TTL && typeof v === 'number') CLIENT_TTL[k] = v * 1000;
  }
}).catch(() => {});
// #1303 M2: `post` sends that value as a JSON POST body (the My Mesh
// summary). The cache and in-flight key is then the path plus the body, so
// invalidateApiCache(path prefix) still drops it.
async function api(path, { ttl = 0, bust = false, retry503 = true, post } = {}) {
  const t0 = performance.now();
  const body = post === undefined ? null : JSON.stringify(post);
  const cacheKey = body === null ? path : path + '\n' + body;
  if (!bust && ttl > 0) {
    const cached = _apiCache.get(cacheKey);
    if (cached && Date.now() < cached.expires) {
      _apiPerf.calls++;
      _apiPerf.cacheHits++;
      _apiPerf.log.push({ path, ms: 0, time: Date.now(), cached: true });
      if (_apiPerf.log.length > 200) _apiPerf.log.shift();
      return cached.data;
    }
  }
  // Deduplicate in-flight requests. #172: per retry503 too, so a caller
  // that retries 503s itself never waits on the retry loop below, and a
  // default caller never gets a 503 that loop would have ridden out.
  const inflightKey = retry503 ? cacheKey : cacheKey + '\n#no-retry503';
  // #243: an explicit refresh (bust) never joins an in-flight request, which
  // may have been answered before the change the caller wants to see. It
  // takes the in-flight slot instead, so later callers join the newer one.
  if (!bust && _inflight.has(inflightKey)) return _inflight.get(inflightKey);
  const promise = (async () => {
    // Issue #1659: 503 with Retry-After indicates server-side warm-up
    // (analytics recomputer first-pass, index build, etc.). Retry with
    // exponential backoff capped at 30s, up to 6 attempts (~63s total),
    // so the analytics cards never display the stale post-restart slice.
    //
    // PR #1688 r1 (adv #1 + munger #4): use a single `notified` flag
    // per outer call + `try / finally` so the in-flight banner counter
    // is decremented exactly once regardless of retry count or
    // exception path (success, retry-exhausted throw, network throw).
    // Previously, multi-attempt retries leaked the counter (incremented
    // per attempt, decremented at most once) and exhausted-retries
    // threw without decrementing at all — banner stuck across three
    // analytics endpoints, multiplied.
    //
    // #172: retry503:false skips this loop for a caller that retries on
    // its own (analytics.js outlasts the server's 60s warm-up and cancels
    // its retries on navigation). Every error carries the HTTP status, and
    // a 503's valid Retry-After as retryAfterSeconds.
    let attempt = 0;
    let delay = 1000;
    const maxAttempts = 6;
    let notified = false;
    try {
      while (true) {
        const res = await fetch('/api' + path, body === null ? undefined
          : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        if (res.status === 503 && retry503 && attempt < maxAttempts) {
          const ra = parseInt(res.headers.get('Retry-After'), 10);
          const wait = isFinite(ra) && ra > 0 ? ra * 1000 : delay;
          if (!notified) { _warmupNotify_1659(true); notified = true; }
          await new Promise(r => setTimeout(r, Math.min(wait, 30000)));
          delay = Math.min(delay * 2, 30000);
          attempt++;
          continue;
        }
        if (!res.ok) {
          const err = new Error(`API ${res.status}: ${path}`);
          err.status = res.status;
          const ra = parseInt(res.headers.get('Retry-After'), 10);
          if (res.status === 503 && isFinite(ra) && ra > 0) err.retryAfterSeconds = ra;
          // #530: a 429 carries its raw Retry-After for the one caller that
          // retries it (the Reach view). api() itself never retries a 429.
          if (res.status === 429) err.retryAfter = res.headers.get('Retry-After');
          // #199: a JSON error body travels as err.body (e.g. the node-detail
          // 404's inactive_node / observer); a non-JSON body leaves it unset.
          try { err.body = await res.json(); } catch (_) { /* not JSON */ }
          throw err;
        }
        const data = await res.json();
        const ms = performance.now() - t0;
        _apiPerf.calls++;
        _apiPerf.totalMs += ms;
        _apiPerf.log.push({ path, ms: Math.round(ms), time: Date.now() });
        if (_apiPerf.log.length > 200) _apiPerf.log.shift();
        if (ms > 500) console.warn(`[SLOW API] ${path} took ${Math.round(ms)}ms`);
        if (res.status === 202) {
          // #120: 202 Accepted is "not ready yet" (the lazy distance index
          // answers {status:"building"} until it is built), never data to
          // keep: caching it would serve the placeholder back for the whole
          // TTL. A valid Retry-After travels to the caller as a
          // non-enumerable property, so the JSON body itself is unchanged.
          const ra = parseInt(res.headers.get('Retry-After'), 10);
          if (data && typeof data === 'object' && isFinite(ra) && ra > 0) {
            Object.defineProperty(data, 'retryAfterSeconds', { value: ra, enumerable: false });
          }
        } else if (ttl > 0 && _inflight.get(inflightKey) === promise) {
          // #243: a request a bust has superseded keeps its late answer out
          // of the cache, where it would replace the newer data.
          _apiCache.set(cacheKey, { data, expires: Date.now() + ttl });
        }
        return data;
      }
    } finally {
      // Decrement exactly once iff we incremented. Runs on return,
      // throw, or retry-exhausted throw — counter is balanced.
      if (notified) _warmupNotify_1659(false);
    }
  })();
  _inflight.set(inflightKey, promise);
  // `.finally()` returns its own derived promise that mirrors `promise`'s
  // outcome; discarding it uncaught leaves the real caller's rejection
  // (delivered via the returned `promise` below, unaffected by this)
  // duplicated as a second, unobserved rejection on this derived one.
  // The `.catch()` here only silences that duplicate -- it does not
  // touch `promise` itself or its resolution to callers.
  // #243: remove the entry only while it is still this request's; a bust
  // may have taken the slot over.
  promise.finally(() => {
    if (_inflight.get(inflightKey) === promise) _inflight.delete(inflightKey);
  }).catch(() => {});
  return promise;
}

// Issue #1659: minimal "Computing…" indicator while an analytics
// endpoint is serving 503-warmup. We expose a small fixed banner; if a
// page later wants to wire its own indicator it can override
// window.onWarmup_1659 to receive the boolean state.
let _warmupBannerEl_1659 = null;
let _warmupInflight_1659 = 0;
function _warmupNotify_1659(active) {
  if (active) _warmupInflight_1659++;
  else _warmupInflight_1659 = Math.max(0, _warmupInflight_1659 - 1);
  const visible = _warmupInflight_1659 > 0;
  if (typeof window !== 'undefined' && typeof window.onWarmup_1659 === 'function') {
    try { window.onWarmup_1659(visible); } catch (_) { /* ignore */ }
  }
  if (typeof document === 'undefined') return;
  if (!_warmupBannerEl_1659) {
    const el = document.createElement('div');
    el.id = 'cs-warmup-banner-1659';
    el.style.cssText = 'position:fixed;top:8px;right:8px;z-index:9999;padding:6px 10px;background:var(--bg-elev,#222);color:var(--fg,#eee);border:1px solid var(--border,#444);border-radius:4px;font-size:12px;font-family:sans-serif;display:none;';
    el.textContent = 'Computing analytics…';
    if (document.body) document.body.appendChild(el);
    _warmupBannerEl_1659 = el;
  }
  _warmupBannerEl_1659.style.display = visible ? 'block' : 'none';
}

// #1057: where the next /api/nodes page starts. Offsets count DB rows, and
// under a post-filter (area, DAGI, geo, blacklist) the server scans past
// rows it drops, so it answers with `nextOffset`; adding the page length
// would restart inside rows already returned. A server without it (or one
// that does not advance) falls back to offset + pageSize.
function nextNodesOffset(data, offset, pageSize) {
  const next = data && data.nextOffset;
  return (typeof next === 'number' && next > offset) ? next : offset + pageSize;
}

// Fetch the COMPLETE /api/nodes set, transparently paging around the server's
// per-request row cap. /api/nodes clamps ?limit to `listLimits.nodesMax`
// (default 2000, operator-configurable; originally a hard 500 in PR #1540,
// raised/made configurable in PR #1589). A single ?limit=N fetch therefore
// silently truncates to the top nodesMax rows by last_seen DESC, so on a mesh
// with more nodes than that cap every node-list consumer (map, live,
// analytics, packets, area-map) loses the older-advert tail — a node that
// relays constantly but last self-advertised hours ago drops off the map even
// though it is plainly alive. #1606 fixed this for the Nodes page; this helper
// generalizes the same loop for all callers, using the effective page size
// returned by the server.
//
// extraQuery: query fragment appended after the paged limit/offset, each piece
//   already '&'-prefixed exactly as callers build it today
//   (e.g. '&lastHeard=30d&area=x', '&sortBy=lastSeen&region=y'); pass '' for none.
// safetyCap: hard ceiling on BOTH pages fetched and nodes returned — the result
//   is sliced to it (callers like live.js pass their render ceiling here).
// Returns { nodes, counts, total, truncated }: counts is from the first page;
//   total is the real deduped/capped node count (NOT the server's per-query
//   `total`). truncated is true when `nodes` may not be the complete
//   population for the query — either the page loop never saw a short page
//   before hitting safetyCap (so more rows may exist beyond it), or dedup
//   left more unique rows than safetyCap and the final slice below dropped
//   some. A caller that presents `nodes` as a complete population (e.g.
//   analytics.js's Role Breakdown, #560) must check this rather than
//   silently showing a partial count as whole.
async function fetchAllNodes(extraQuery = '', { ttl = 0, pageSize = 500, safetyCap = 10000 } = {}) {
  const accumulated = [];
  let counts = {};
  let stoppedShort = false;
  for (let offset = 0; accumulated.length < safetyCap;) {
    const data = await api(`/nodes?limit=${pageSize}&offset=${offset}${extraQuery}`, { ttl });
    const page = data && Array.isArray(data.nodes) ? data.nodes
      : (Array.isArray(data) ? data : []);
    accumulated.push.apply(accumulated, page);
    if (offset === 0) counts = (data && data.counts) || {};
    // Canonical stop: a short page is the end. The server's `total` is a real
    // COUNT(*) for the query, but the handler overwrites it with the filtered
    // length under area/geo/blacklist filtering — so we never loop on it, nor
    // surface it; a short page is the reliable end-of-data signal. See #1606.
    const limit = data && data.limit;
    const effectiveSize = Number.isInteger(limit) && limit > 0 ? Math.min(limit, pageSize) : pageSize;
    if (page.length < effectiveSize) { stoppedShort = true; break; }
    offset = nextNodesOffset(data, offset, effectiveSize);
  }
  // Dedup by public_key: the sort window (last_seen DESC by default) can shift
  // under concurrent ingest, repeating a row across a page boundary. Rows
  // missing a public_key get a unique synthetic key so they are NOT collapsed.
  const seen = new Map();
  for (let i = 0; i < accumulated.length; i++) {
    const n = accumulated[i];
    seen.set((n && n.public_key) || ('__nokey' + i), n);
  }
  // Enforce safetyCap as a real node-count ceiling (the page loop only bounds
  // it to the next pageSize multiple), so e.g. live.js's LIVE_MAP_MAX_NODES is
  // honored exactly rather than overshooting by up to pageSize-1.
  const nodes = Array.from(seen.values()).slice(0, safetyCap);
  const truncated = !stoppedShort || seen.size > nodes.length;
  return { nodes, counts, total: nodes.length, truncated };
}

function invalidateApiCache(prefix) {
  for (const key of _apiCache.keys()) {
    if (key.startsWith(prefix || '')) _apiCache.delete(key);
  }
}
// Expose for console debugging: apiPerf()
window.apiPerf = function() {
  const byPath = {};
  _apiPerf.log.forEach(e => {
    if (!byPath[e.path]) byPath[e.path] = { count: 0, totalMs: 0, maxMs: 0 };
    byPath[e.path].count++;
    byPath[e.path].totalMs += e.ms;
    if (e.ms > byPath[e.path].maxMs) byPath[e.path].maxMs = e.ms;
  });
  const rows = Object.entries(byPath).map(([p, s]) => ({
    path: p, count: s.count, avgMs: Math.round(s.totalMs / s.count), maxMs: s.maxMs,
    totalMs: Math.round(s.totalMs)
  })).sort((a, b) => b.totalMs - a.totalMs);
  console.table(rows);
  const hitRate = _apiPerf.calls ? Math.round(_apiPerf.cacheHits / _apiPerf.calls * 100) : 0;
  const misses = _apiPerf.calls - _apiPerf.cacheHits;
  console.log(`Cache: ${_apiPerf.cacheHits} hits / ${misses} misses (${hitRate}% hit rate)`);
  return { calls: _apiPerf.calls, avgMs: Math.round(_apiPerf.totalMs / (misses || 1)), cacheHits: _apiPerf.cacheHits, cacheMisses: misses, cacheHitRate: hitRate, endpoints: rows };
};

function timeAgo(iso) {
  if (!iso) return '—';
  const ms = new Date(iso).getTime();
  if (!isFinite(ms)) return '—';
  const s = Math.floor((Date.now() - ms) / 1000);
  const abs = Math.abs(s);
  let value;
  let suffix;
  if (abs < 60) { value = abs; suffix = 's'; }
  else if (abs < 3600) { value = Math.floor(abs / 60); suffix = 'm'; }
  else if (abs < 86400) { value = Math.floor(abs / 3600); suffix = 'h'; }
  else { value = Math.floor(abs / 86400); suffix = 'd'; }
  if (s < 0) return 'in ' + value + suffix;
  return value + suffix + ' ago';
}

function getHashParams() {
  return new URLSearchParams(location.hash.split('?')[1] || '');
}

// parseViewportHash — issue #1709. Parses lat/lon/zoom viewport params from a
// hash query string and returns {lat, lon, zoom} if BOTH lat and lon are valid
// (and zoom, if present, is numeric), otherwise null. Partial lat-only or
// lon-only inputs are intentionally rejected (the issue explicitly forbids
// partial application of a center). When zoom is missing, defaults to 12. When
// zoom is out of the [minZoom, maxZoom] range it is clamped to that range.
//
// `hashOrSearch` may be either a full `location.hash` (e.g. `#/live?lat=...`)
// or a bare query string (e.g. `lat=...&lon=...`). Either is accepted.
//
// Bounds: lat ∈ [-90, 90], lon ∈ [-180, 180]; zoom defaults clamp to [1, 20]
// when bounds not supplied (sensible Leaflet fallback when tile-provider
// minZoom/maxZoom is unknown).
function parseViewportHash(hashOrSearch, opts) {
  if (hashOrSearch == null) return null;
  var s = String(hashOrSearch);
  if (s === '') return null;
  // Strip leading '#...?' if present so callers can pass raw location.hash.
  var qIdx = s.indexOf('?');
  if (qIdx >= 0) s = s.slice(qIdx + 1);
  // Also tolerate a leading '?' on a bare search string.
  if (s.charAt(0) === '?') s = s.slice(1);
  var params;
  try { params = new URLSearchParams(s); } catch (_) { return null; }
  var latStr = params.get('lat');
  var lonStr = params.get('lon');
  if (latStr == null || lonStr == null || latStr === '' || lonStr === '') return null;
  var lat = parseFloat(latStr);
  var lon = parseFloat(lonStr);
  if (!isFinite(lat) || !isFinite(lon)) return null;
  if (lat < -90 || lat > 90) return null;
  if (lon < -180 || lon > 180) return null;
  var minZ = (opts && typeof opts.minZoom === 'number') ? opts.minZoom : 1;
  var maxZ = (opts && typeof opts.maxZoom === 'number') ? opts.maxZoom : 20;
  var zoomStr = params.get('zoom');
  var zoom;
  if (zoomStr == null || zoomStr === '') {
    zoom = (opts && typeof opts.defaultZoom === 'number') ? opts.defaultZoom : 12;
  } else {
    zoom = parseFloat(zoomStr);
    if (!isFinite(zoom)) return null;
  }
  if (zoom < minZ) zoom = minZ;
  if (zoom > maxZ) zoom = maxZ;
  return { lat: lat, lon: lon, zoom: zoom };
}
if (typeof window !== 'undefined') { window.parseViewportHash = parseViewportHash; }

// trackViewMoves — #2023. Leaflet's invalidateSize (a window resize, a phone
// turned on its side, a container refit) keeps the centre and the zoom but
// still fires moveend. Nobody moved the map then, so that view is neither
// saved nor the visitor's. Returns viewMoved(), to be called once at the top
// of every moveend: true when the zoom changed or the centre moved two pixels
// or more since the last moveend. A resize alone shifts it by at most one
// pixel on each axis: half where setView put the map on whole pixels, half
// in the resize. A drag starts at three pixels, a key pans eighty.
// Leaflet's remove() leaves the resize's moveend timer armed: once the map
// is removed (unload), that moveend is not a move and the map is not read.
function trackViewMoves(map) {
  var last = { c: map.getCenter(), z: map.getZoom() };
  var removed = false;
  map.once('unload', function () { removed = true; });
  return function viewMoved() {
    if (removed) return false;
    var was = last;
    last = { c: map.getCenter(), z: map.getZoom() };
    return last.z !== was.z || map.project(last.c, last.z).distanceTo(map.project(was.c, last.z)) >= 2;
  };
}
if (typeof window !== 'undefined') { window.trackViewMoves = trackViewMoves; }

// shouldEmbedRoute — issue #1369. Returns true when the SPA should render in
// "embed" mode (chrome suppressed: no top-nav, no bottom-nav, no side drawer,
// content full-bleed). Triggered by ?embed=1 in the hash query string.
//
// Allowlisted to /#/map and /#/channels — the two surfaces operators asked
// for in the cross-domain embed scenario. Other pages have chrome assumptions
// we are not committing to in embed mode (Tufte: ship narrow, expand later
// only when there is a real ask).
function shouldEmbedRoute(basePage, hashSearch) {
  if (basePage !== 'map' && basePage !== 'channels') return false;
  if (!hashSearch) return false;
  var params = new URLSearchParams(hashSearch);
  return params.get('embed') === '1';
}

// Distance unit (#1033): km unless the viewer picked miles. 'auto' (the
// customizer's default value) and no value both mean km, for every locale.
var KM_PER_MI = 1.60934;
function getDistanceUnit() {
  return localStorage.getItem('meshcore-distance-unit') === 'mi' ? 'mi' : 'km';
}
window.getDistanceUnit = getDistanceUnit;

// km → a number in the selected unit (null for a missing or non-numeric value).
function distanceInUnit(km) {
  if (km == null || isNaN(+km)) return null;
  return getDistanceUnit() === 'mi' ? +km / KM_PER_MI : +km;
}
window.distanceInUnit = distanceInUnit;

function formatDistance(km) {
  var d = distanceInUnit(km);
  if (d == null) return '—';
  if (getDistanceUnit() === 'mi') {
    if (d < 0.1) return Math.round(d * 5280) + ' ft';
    return d.toFixed(1) + ' mi';
  }
  if (d < 1) return Math.round(d * 1000) + ' m';
  return d.toFixed(1) + ' km';
}
window.formatDistance = formatDistance;

function formatDistanceRound(km) {
  var d = distanceInUnit(km);
  if (d == null) return '—';
  return Math.round(d) + ' ' + getDistanceUnit();
}
window.formatDistanceRound = formatDistanceRound;

function getTimestampMode() {
  const saved = localStorage.getItem('meshcore-timestamp-mode');
  if (saved === 'ago' || saved === 'absolute') return saved;
  const serverDefault = window.SITE_CONFIG?.timestamps?.defaultMode;
  return serverDefault === 'absolute' ? 'absolute' : 'ago';
}

function getTimestampTimezone() {
  const saved = localStorage.getItem('meshcore-timestamp-timezone');
  if (saved === 'utc' || saved === 'local') return saved;
  const serverDefault = window.SITE_CONFIG?.timestamps?.timezone;
  return serverDefault === 'utc' ? 'utc' : 'local';
}

function getTimestampFormatPreset() {
  const saved = localStorage.getItem('meshcore-timestamp-format');
  if (saved === 'iso' || saved === 'iso-seconds' || saved === 'locale') return saved;
  const serverDefault = window.SITE_CONFIG?.timestamps?.formatPreset;
  return (serverDefault === 'iso' || serverDefault === 'iso-seconds' || serverDefault === 'locale') ? serverDefault : 'iso';
}

function getTimestampCustomFormat() {
  if (window.SITE_CONFIG?.timestamps?.allowCustomFormat !== true) return '';
  const saved = localStorage.getItem('meshcore-timestamp-custom-format');
  if (saved != null) return String(saved);
  const serverDefault = window.SITE_CONFIG?.timestamps?.customFormat;
  return serverDefault == null ? '' : String(serverDefault);
}

function pad2(v) { return String(v).padStart(2, '0'); }
function pad3(v) { return String(v).padStart(3, '0'); }

function formatIsoLike(d, timezone, includeMs) {
  const useUtc = timezone === 'utc';
  const year = useUtc ? d.getUTCFullYear() : d.getFullYear();
  const month = useUtc ? d.getUTCMonth() + 1 : d.getMonth() + 1;
  const day = useUtc ? d.getUTCDate() : d.getDate();
  const hour = useUtc ? d.getUTCHours() : d.getHours();
  const minute = useUtc ? d.getUTCMinutes() : d.getMinutes();
  const second = useUtc ? d.getUTCSeconds() : d.getSeconds();
  const ms = useUtc ? d.getUTCMilliseconds() : d.getMilliseconds();
  let out = year + '-' + pad2(month) + '-' + pad2(day) + ' ' + pad2(hour) + ':' + pad2(minute) + ':' + pad2(second);
  if (includeMs) out += '.' + pad3(ms);
  return out;
}

function formatTimestampCustom(d, formatString, timezone) {
  if (!/YYYY|MM|DD|HH|mm|ss|SSS|Z/.test(String(formatString))) return '';
  const useUtc = timezone === 'utc';
  const replacements = {
    YYYY: String(useUtc ? d.getUTCFullYear() : d.getFullYear()),
    MM: pad2((useUtc ? d.getUTCMonth() : d.getMonth()) + 1),
    DD: pad2(useUtc ? d.getUTCDate() : d.getDate()),
    HH: pad2(useUtc ? d.getUTCHours() : d.getHours()),
    mm: pad2(useUtc ? d.getUTCMinutes() : d.getMinutes()),
    ss: pad2(useUtc ? d.getUTCSeconds() : d.getSeconds()),
    SSS: pad3(useUtc ? d.getUTCMilliseconds() : d.getMilliseconds()),
    Z: (timezone === 'utc' ? 'UTC' : 'local')
  };
  return String(formatString).replace(/YYYY|MM|DD|HH|mm|ss|SSS|Z/g, token => replacements[token] || token);
}

function formatAbsoluteTimestamp(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (!isFinite(d.getTime())) return '—';
  const timezone = getTimestampTimezone();
  const preset = getTimestampFormatPreset();
  const customFormat = getTimestampCustomFormat().trim();
  if (customFormat) {
    const customOut = formatTimestampCustom(d, customFormat, timezone);
    if (customOut && !/Invalid Date|NaN|undefined|null/.test(customOut)) return customOut;
  }
  if (preset === 'iso-seconds') return formatIsoLike(d, timezone, true);
  if (preset === 'locale') {
    if (timezone === 'utc') return d.toLocaleString([], { timeZone: 'UTC' });
    return d.toLocaleString();
  }
  return formatIsoLike(d, timezone, false);
}

function formatTimestamp(isoString, mode) {
  return formatTimestampWithTooltip(isoString, mode).text;
}

function formatTimestampWithTooltip(isoString, mode) {
  if (!isoString) return { text: '—', tooltip: '—', isFuture: false };
  const d = new Date(isoString);
  if (!isFinite(d.getTime())) return { text: '—', tooltip: '—', isFuture: false };
  const activeMode = mode === 'absolute' || mode === 'ago' ? mode : getTimestampMode();
  const isFuture = d.getTime() > Date.now();
  const absolute = formatAbsoluteTimestamp(isoString);
  const relative = timeAgo(isoString);
  const text = isFuture ? absolute : (activeMode === 'absolute' ? absolute : relative);
  const tooltip = isFuture ? relative : (activeMode === 'absolute' ? relative : absolute);
  return { text, tooltip, isFuture };
}

// Format a Date for chart axis labels, respecting customizer timestamp settings.
// shortForm: true = time only (for intra-day), false = date+time (multi-day).
function formatChartAxisLabel(d, shortForm) {
  if (!(d instanceof Date) || !isFinite(d.getTime())) return '—';
  var timezone = (typeof getTimestampTimezone === 'function') ? getTimestampTimezone() : 'local';
  var preset = (typeof getTimestampFormatPreset === 'function') ? getTimestampFormatPreset() : 'iso';
  var useUtc = timezone === 'utc';

  if (preset === 'locale') {
    if (shortForm) {
      var opts = { hour: '2-digit', minute: '2-digit' };
      if (useUtc) opts.timeZone = 'UTC';
      return d.toLocaleTimeString([], opts);
    }
    var opts2 = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
    if (useUtc) opts2.timeZone = 'UTC';
    return d.toLocaleString([], opts2);
  }

  // ISO-style (iso or iso-seconds)
  var hour = useUtc ? d.getUTCHours() : d.getHours();
  var minute = useUtc ? d.getUTCMinutes() : d.getMinutes();
  var timeStr = pad2(hour) + ':' + pad2(minute);
  if (preset === 'iso-seconds') {
    var sec = useUtc ? d.getUTCSeconds() : d.getSeconds();
    timeStr += ':' + pad2(sec);
  }
  if (shortForm) return timeStr;
  var month = useUtc ? d.getUTCMonth() + 1 : d.getMonth() + 1;
  var day = useUtc ? d.getUTCDate() : d.getDate();
  return pad2(month) + '-' + pad2(day) + ' ' + timeStr;
}

function truncate(str, len) {
  if (!str) return '';
  return str.length > len ? str.slice(0, len) + '…' : str;
}

// --- Favorites ---
// #1033: where the fixed Favorites dropdown opens (px from the viewport's top
// and right edge). Under the star button when it is drawn; on phones it is hidden
// (empty rect) and the bottom-nav More sheet opens it, so under the nav bar.
function favDropdownPosition(toggleRect, navRect, viewportWidth) {
  const GAP = 6, EDGE = 8;
  if (toggleRect && toggleRect.width > 0 && toggleRect.height > 0) {
    return { top: toggleRect.bottom + GAP, right: Math.max(EDGE, viewportWidth - toggleRect.right) };
  }
  return { top: (navRect ? navRect.bottom : 0) + GAP, right: EDGE };
}
// #1480: the stored favorites hold only stars set by hand. While signed
// in, the account's My Mesh nodes count as favorites when favorites are
// read (MyNodes.accountRecord), and are never stored, so signing out on a
// shared computer leaves none of them behind. Stored stars are never
// deleted for the user: older versions copied account nodes in, and those
// cannot be told from stars set by hand.
// #342 M2: the stored favorites live in Favorites (favorites.js): this
// browser's own list, or the account's while it keeps its favorites on the
// account. Without favorites.js nothing is stored and no star shows.
const NO_FAV_RECORD = Object.freeze({ keys: Object.freeze([]) });
// favRecord: hint is MyNodes' account record when the caller has it.
function favRecord(hint) {
  return typeof Favorites !== 'undefined' && Favorites.record ? Favorites.record(hint) : NO_FAV_RECORD;
}
function myNodesRecord() {
  return typeof MyNodes !== 'undefined' && MyNodes.accountRecord ? MyNodes.accountRecord() : null;
}
// Account nodes whose star was clicked off, each with whether that click
// also removed a stored star: turning the star on again puts that one back.
// Never in localStorage (that would leave the account's keys behind again):
// in sessionStorage for this tab, so a reload keeps them (#1495), and only
// for the account they belong to. Signing out forgets them.
const FAV_HIDDEN_KEY = 'meshcore-favorites-account-hidden';
let favHidden = emptyFavHidden(); // { id, ids, keys: Map(pubkey -> removed a stored star) }
let favHiddenLoaded = false; // read from sessionStorage once per page load
let favHiddenRecord = null;
let favHiddenRev = 0;
let favCache = { rec: null, acct: null, rev: -1, list: [], set: new Set() };
function emptyFavHidden(id, ids) { return { id: id || '', ids: ids || [], keys: new Map() }; }
function loadFavHidden() {
  let v = null;
  try { v = JSON.parse(sessionStorage.getItem(FAV_HIDDEN_KEY)); } catch { v = null; }
  if (!v || typeof v.id !== 'string' || !Array.isArray(v.keys)) return emptyFavHidden();
  const h = emptyFavHidden(v.id, Array.isArray(v.ids) ? v.ids.filter(i => typeof i === 'string') : []);
  v.keys.forEach(e => { if (Array.isArray(e) && typeof e[0] === 'string') h.keys.set(e[0], e[1] === true); });
  return h;
}
function saveFavHidden() {
  try {
    if (!favHidden.keys.size) sessionStorage.removeItem(FAV_HIDDEN_KEY);
    else sessionStorage.setItem(FAV_HIDDEN_KEY, JSON.stringify({ id: favHidden.id, ids: favHidden.ids, keys: [...favHidden.keys] }));
  } catch { /* private mode: kept for this page load only */ }
}
// The same account (#1495): when both sides know the account's companion
// ids, any id in common (an account signed in through another of its
// companions); a companion moved to another account gets a fresh id, so its
// prefix alone does not count. The prefix counts only when one side has no
// ids (a record from before they were kept).
function sameFavAccount(h, rec) {
  if (!rec.id) return false;
  if (h.ids.length && rec.ids.length) return rec.ids.some(id => h.ids.includes(id));
  return h.id === rec.id;
}
// forgetAccountFavorites: account.js calls it at sign-out.
function forgetAccountFavorites() {
  favHidden = emptyFavHidden();
  favHiddenLoaded = true;
  favHiddenRecord = null;
  favHiddenRev++;
  saveFavHidden();
}
window.forgetAccountFavorites = forgetAccountFavorites;
// A sign-out in another tab removes the account cache there: forget this
// tab's clicked-off stars too, before the same account can sign in again.
// One listener for the page; nothing runs per row.
window.addEventListener('storage', function (ev) {
  const acctKey = typeof MyNodes !== 'undefined' && MyNodes.ACCOUNT_KEY;
  if (!ev || ev.newValue !== null || (ev.key !== null && ev.key !== acctKey)) return;
  forgetAccountFavorites();
});
const NO_ACCOUNT_KEYS = Object.freeze([]);
// accountFavoriteKeys: the account's node keys, in one storage read per call
// (#1495). The clicked-off set is checked against the account only when the
// stored account changes.
function accountFavoriteKeys(mrec) {
  const rec = mrec === undefined ? myNodesRecord() : mrec;
  if (!rec) return NO_ACCOUNT_KEYS;
  if (rec !== favHiddenRecord) {
    if (!favHiddenLoaded) { favHidden = loadFavHidden(); favHiddenLoaded = true; }
    favHiddenRecord = rec;
    if (sameFavAccount(favHidden, rec)) {
      favHidden.id = rec.id;
      if (rec.ids.length) favHidden.ids = rec.ids;
    } else {
      favHidden = emptyFavHidden(rec.id, rec.ids);
      favHiddenRev++;
    }
    saveFavHidden();
  }
  return rec.keys;
}
// favState is cached on the stored record (Favorites.record: the same
// object while the stored strings are unchanged) and the account's key
// array, so the nodes table (one isFavorite per row) parses nothing per
// row, while a write by another tab is still seen at once.
function favState() {
  // Two storage reads per star: MyNodes' account record, then the store
  // it names (#342 M2).
  const mrec = myNodesRecord();
  const acct = accountFavoriteKeys(mrec);
  const rec = favRecord(mrec);
  if (favCache.rec === rec && favCache.acct === acct && favCache.rev === favHiddenRev) return favCache;
  const set = new Set(rec.keys);
  acct.forEach(k => { if (!favHidden.keys.has(k)) set.add(k); });
  favCache = { rec, acct, rev: favHiddenRev, list: [...set], set };
  return favCache;
}
function getFavorites() { return favState().list.slice(); }
function isFavorite(pubkey) { return favState().set.has(pubkey); }
function toggleFavorite(pubkey) {
  const wasOn = isFavorite(pubkey);
  const isAccountNode = accountFavoriteKeys().includes(pubkey);
  const has = favRecord().keys.indexOf(pubkey) >= 0;
  const F = typeof Favorites !== 'undefined' ? Favorites : null;
  if (wasOn) {
    if (has && F) F.remove(pubkey);
    if (isAccountNode) { favHidden.keys.set(pubkey, has); favHiddenRev++; saveFavHidden(); }
    // #342 M2 review F2: a clear the account cannot take now stays on.
    return isFavorite(pubkey);
  }
  const store = !isAccountNode || favHidden.keys.get(pubkey) === true;
  if (favHidden.keys.delete(pubkey)) { favHiddenRev++; saveFavHidden(); }
  // #342 M2: a full account list refuses the star (Favorites says so).
  if (store && !has && F) F.add(pubkey);
  return isFavorite(pubkey);
}
function favStarIconHtml(on) {
  var id = on ? 'ph-star-fill' : 'ph-star';
  return '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#' + id + '"/></svg>';
}
function favStar(pubkey, cls) {
  const on = isFavorite(pubkey);
  return '<button class="fav-star ' + (cls || '') + (on ? ' on' : '') + '" data-fav="' + escapeHtml(pubkey) + '" aria-label="Toggle favorite" aria-pressed="' + (on ? 'true' : 'false') + '" title="' + (on ? 'Remove from favorites' : 'Add to favorites') + '">' + favStarIconHtml(on) + '</button>';
}
function setFavStarButton(btn, on) {
  btn.innerHTML = favStarIconHtml(on);
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.title = on ? 'Remove from favorites' : 'Add to favorites';
}
function bindFavStars(container, onToggle) {
  container.querySelectorAll('.fav-star').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pk = btn.dataset.fav;
      const nowOn = toggleFavorite(pk);
      setFavStarButton(btn, nowOn);
      if (onToggle) onToggle(pk, nowOn);
    });
  });
}
// refreshFavStars draws the stars on the page from the favorites again:
// account.js calls it once the account was read again after a star that
// did not reach the account (#342 M2). One pass over the stars on the
// page, and only then; each one already right is left alone.
function refreshFavStars() {
  document.querySelectorAll('.fav-star[data-fav]').forEach(btn => {
    const on = isFavorite(btn.dataset.fav);
    if (btn.getAttribute('aria-pressed') !== (on ? 'true' : 'false')) setFavStarButton(btn, on);
  });
}
window.refreshFavStars = refreshFavStars;

function formatHex(hex) {
  if (!hex) return '';
  return hex.match(/.{1,2}/g).join(' ');
}

function createColoredHexDump(hex, ranges) {
  if (!hex || !ranges || !ranges.length) return `<span class="hex-byte">${formatHex(hex)}</span>`;
  const bytes = hex.match(/.{1,2}/g) || [];
  // Build per-byte class map; later ranges override earlier
  const classMap = new Array(bytes.length).fill('');
  const LABEL_CLASS = {
    'Header': 'hex-header', 'Path Length': 'hex-pathlen', 'Transport Codes': 'hex-transport',
    'Path': 'hex-path', 'Payload': 'hex-payload', 'PubKey': 'hex-pubkey',
    'Timestamp': 'hex-timestamp', 'Signature': 'hex-signature', 'Flags': 'hex-flags',
    'Latitude': 'hex-location', 'Longitude': 'hex-location', 'Name': 'hex-name',
  };
  for (const r of ranges) {
    const cls = LABEL_CLASS[r.label] || 'hex-payload';
    for (let i = r.start; i <= Math.min(r.end, bytes.length - 1); i++) classMap[i] = cls;
  }
  let html = '', prevCls = null;
  for (let i = 0; i < bytes.length; i++) {
    const cls = classMap[i];
    if (cls !== prevCls) {
      if (prevCls !== null) html += '</span>';
      html += `<span class="hex-byte ${cls}">`;
      prevCls = cls;
    } else {
      html += ' ';
    }
    html += bytes[i];
  }
  if (prevCls !== null) html += '</span>';
  return html;
}

function buildHexLegend(ranges) {
  if (!ranges || !ranges.length) return '';
  const LABEL_CLASS = {
    'Header': 'hex-header', 'Path Length': 'hex-pathlen', 'Transport Codes': 'hex-transport',
    'Path': 'hex-path', 'Payload': 'hex-payload', 'PubKey': 'hex-pubkey',
    'Timestamp': 'hex-timestamp', 'Signature': 'hex-signature', 'Flags': 'hex-flags',
    'Latitude': 'hex-location', 'Longitude': 'hex-location', 'Name': 'hex-name',
  };
  const BG_COLORS = {
    'hex-header': '#f38ba8', 'hex-pathlen': '#fab387', 'hex-transport': '#89b4fa',
    'hex-path': '#a6e3a1', 'hex-payload': '#f9e2af', 'hex-pubkey': '#f9e2af',
    'hex-timestamp': '#fab387', 'hex-signature': '#f38ba8', 'hex-flags': '#94e2d5',
    'hex-location': '#89b4fa', 'hex-name': '#cba6f7',
  };
  const seen = new Set();
  let html = '';
  for (const r of ranges) {
    if (seen.has(r.label)) continue;
    seen.add(r.label);
    const cls = LABEL_CLASS[r.label] || 'hex-payload';
    const bg = BG_COLORS[cls] || '#f9e2af';
    html += `<span><span class="swatch" style="background:${bg}"></span>${r.label}</span>`;
  }
  return html;
}

// --- WebSocket ---
let ws = null;
let wsListeners = [];

// #117: a half-open connection (a proxy or NAT dropping state, a laptop that
// slept, a handshake that never completes) can leave the shared socket
// looking OPEN but silent, with no onclose, so every view stops updating.
// The server writes WS_HEARTBEAT on each 30 s ping tick
// (cmd/server/websocket.go wsHeartbeat), and any received frame counts as
// life. A socket silent for WS_STALE_MS, measured from its creation, is
// replaced once. 75 s = two heartbeat intervals plus slack, so one late or
// lost heartbeat is tolerated.
const WS_STALE_MS = 75000;
const WS_HEARTBEAT = '{"type":"heartbeat"}';
let wsLastFrameAt = 0;
let wsWatchdogTimer = null;
let wsReconnectTimer = null; // the one pending reconnect, if any

// #937: after a server restart every open page (kiosk screens stay open for
// days) would reconnect in lock-step. The delay after each close starts at
// WS_RECONNECT_MS (roles.js, operator setting `wsReconnectMs`), doubles per
// attempt that never opened, is capped at WS_RECONNECT_MAX_MS (a larger
// configured base is kept as is) and gets ±WS_RECONNECT_JITTER, never above
// the cap: near the cap the range is only cut, not clamped, so the delays
// stay spread instead of piling up on the cap. onopen resets it. Watchdog,
// resume and pull reconnect at once.
const WS_RECONNECT_MAX_MS = 30000;
const WS_RECONNECT_JITTER = 0.2;
let wsReconnectAttempts = 0;

function wsReconnectDelay(attempt) {
  const base = Number(window.WS_RECONNECT_MS) || 3000;
  const cap = Math.max(base, WS_RECONNECT_MAX_MS);
  const nominal = Math.min(base * Math.pow(2, attempt), cap);
  const lo = nominal * (1 - WS_RECONNECT_JITTER);
  const hi = Math.min(nominal * (1 + WS_RECONNECT_JITTER), cap);
  return Math.round(lo + Math.random() * (hi - lo));
}

// --- Brand-logo packet-driven pulse (#1173) ---
// Replaces the legacy live-dot indicator. Class-toggle only (CSS animations); colors come from
// --logo-accent / --logo-accent-hi tokens. Test seam at window.__corescopeLogo.
//
// Cache the prefers-reduced-motion MediaQueryList ONCE at module load (#1177
// Carmack must-fix #2). Calling window.matchMedia on every pulse() allocates
// a new MQL + parses the query string — wasteful at 15Hz. The CSS @media rule
// already handles render-time switching, so we just cache and read .matches.
var _reducedMotionMQL = null;
try {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    _reducedMotionMQL = window.matchMedia('(prefers-reduced-motion: reduce)');
  }
} catch (_) { _reducedMotionMQL = null; }

const Logo = (function () {
  const RATE_GAP_MS = 66;       // 15/sec (≤16 toggles per second).
  const HALF_MS = 80;           // each half of a ping ≤80ms.
  const stats = { triggered: 0, dropped: 0 };
  let lastPingTs = 0;
  let flip = 0;                 // 0 → A→B, 1 → B→A.
  let lastDirection = null;     // 'a' or 'b' (source circle).
  let connected = true;         // WS state — gates in-flight chained pulses.
  let generation = 0;           // bumped on setConnected(false) / visibilitychange to cancel scheduled halves.

  function reducedMotion() {
    return _reducedMotionMQL ? !!_reducedMotionMQL.matches : false;
  }
  function $all(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function clearAll() {
    $all('.brand-logo circle.logo-node-a, .brand-mark-only circle.logo-node-a,' +
         '.brand-logo circle.logo-node-b, .brand-mark-only circle.logo-node-b').forEach((el) => {
      el.classList.remove('logo-pulse-active', 'logo-pulse-blip');
    });
  }
  function pulseChained(srcSel, dstSel) {
    const gen = generation;
    // Source half: ~80ms.
    $all(srcSel).forEach((el) => el.classList.add('logo-pulse-active'));
    setTimeout(() => {
      $all(srcSel).forEach((el) => el.classList.remove('logo-pulse-active'));
      // Destination half: scheduled via rAF then ~80ms.
      // Bail if WS dropped (or another disconnect cycle ran) since this ping started —
      // otherwise a zombie pulse fires on a logo that's already showing the
      // .logo-disconnected sustained state.
      if (gen !== generation || !connected) return;
      requestAnimationFrame(() => {
        if (gen !== generation || !connected) return;
        $all(dstSel).forEach((el) => el.classList.add('logo-pulse-active'));
        setTimeout(() => {
          $all(dstSel).forEach((el) => el.classList.remove('logo-pulse-active'));
        }, HALF_MS);
      });
    }, HALF_MS);
  }
  function pulseBlip(dstSel) {
    // Reduced-motion: single-step opacity blip on destination only.
    $all(dstSel).forEach((el) => el.classList.add('logo-pulse-blip'));
    setTimeout(() => {
      $all(dstSel).forEach((el) => el.classList.remove('logo-pulse-blip'));
    }, 140);
  }
  function pulse(_msg) {
    // Hidden-tab gate (#1177 Carmack must-fix #1): drop the pulse BEFORE
    // mutating lastPingTs and BEFORE scheduling any rAF/setTimeout chain.
    // Background tabs throttle timers but still ran the source-class toggle
    // and queued a chain that fired in a clump on tab focus — wasted work
    // and a visible storm. Returning early here makes the gate cost ~1
    // property read per WS message.
    if (typeof document !== 'undefined' && document.hidden) {
      stats.dropped++;
      return false;
    }
    if (!connected) { stats.dropped++; return false; }
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (now - lastPingTs < RATE_GAP_MS) { stats.dropped++; return false; }
    lastPingTs = now;
    stats.triggered++;
    const aToB = (flip === 0);
    flip ^= 1;
    lastDirection = aToB ? 'a' : 'b';
    const srcSel = aToB ? '.brand-logo circle.logo-node-a, .brand-mark-only circle.logo-node-a'
                        : '.brand-logo circle.logo-node-b, .brand-mark-only circle.logo-node-b';
    const dstSel = aToB ? '.brand-logo circle.logo-node-b, .brand-mark-only circle.logo-node-b'
                        : '.brand-logo circle.logo-node-a, .brand-mark-only circle.logo-node-a';
    if (reducedMotion()) {
      pulseBlip(dstSel);
    } else {
      pulseChained(srcSel, dstSel);
    }
    return true;
  }
  function setConnected(isConnected) {
    connected = !!isConnected;
    // Bump generation so any in-flight chained-pulse callbacks bail before
    // toggling classes on the destination circle (otherwise a zombie pulse
    // briefly fights the .logo-disconnected sustained desaturate state).
    generation++;
    $all('.brand-logo, .brand-mark-only').forEach((el) => {
      if (connected) el.classList.remove('logo-disconnected');
      else el.classList.add('logo-disconnected');
    });
    // #1174 mesh-op review: mirror connected state onto the bottom-nav so
    // the 2px top-border indicator (see bottom-nav.css) goes red on
    // disconnect. Mesh-alive is otherwise invisible at ≤768 because
    // .nav-stats is hidden at that breakpoint.
    var bn = document.querySelector('[data-bottom-nav]');
    if (bn) {
      if (connected) bn.classList.remove('disconnected');
      else bn.classList.add('disconnected');
    }
    if (!connected) clearAll();
  }
  // Expose hook for E2E + customizer/devtools introspection.
  // Frozen so consumers can't replace .pulse / .setConnected from outside
  // (the seam is read-only — invocation only).
  const api = Object.freeze({
    pulse: pulse,
    setConnected: setConnected,
    get lastDirection() { return lastDirection; },
    get stats() { return { triggered: stats.triggered, dropped: stats.dropped }; },
  });
  try { window.__corescopeLogo = api; } catch (_) {}

  // Visibility gate (#1177 Carmack must-fix #1): when the tab becomes
  // hidden, bump generation so any in-flight chained pulse halves bail
  // out before they paint, and clear any active pulse classes. The
  // pulse() entry already early-returns on document.hidden — this handles
  // pulses already mid-flight at the moment the tab is backgrounded.
  try {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
          generation++;
          clearAll();
        }
      });
    }
  } catch (_) {}

  return api;
})();

// Detach the current socket's handlers, then close it. A replaced socket's
// close event can arrive much later (a half-open connection waits out the
// closing handshake) and must not schedule another connection.
function dropWS() {
  clearTimeout(wsWatchdogTimer);
  wsWatchdogTimer = null;
  if (!ws) return;
  const old = ws;
  ws = null;
  old.onopen = old.onclose = old.onerror = old.onmessage = null;
  try { old.close(); } catch (_) {}
}

// Watchdog and resume check. Inert while a reconnect is already scheduled
// (ordinary close keeps its backoff delay) or with no socket.
function checkWSLiveness() {
  clearTimeout(wsWatchdogTimer);
  wsWatchdogTimer = null;
  if (!ws || wsReconnectTimer) return;
  const silentMs = Date.now() - wsLastFrameAt;
  // Date.now(), not performance.now(): a tab resumed from sleep must be
  // measured against real elapsed time. A negative reading means the wall
  // clock stepped back, so the silence cannot be measured; treat it as stale
  // instead of re-arming for the size of the step. Either step direction
  // costs at most one extra reconnect.
  if (silentMs >= 0 && silentMs < WS_STALE_MS) {
    wsWatchdogTimer = setTimeout(checkWSLiveness, WS_STALE_MS - silentMs);
    return;
  }
  Logo.setConnected(false);
  connectWS();
}

// Opens the shared socket, replacing (detaching + closing) any previous one
// and cancelling a pending reconnect, so onclose, the watchdog, resume
// checks and pull-to-reconnect can never leave two live sockets.
function connectWS() {
  clearTimeout(wsReconnectTimer);
  wsReconnectTimer = null;
  dropWS();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sock = new WebSocket(`${proto}//${location.host}`);
  ws = sock;
  wsLastFrameAt = Date.now(); // from creation: a stuck handshake is caught too
  wsWatchdogTimer = setTimeout(checkWSLiveness, WS_STALE_MS);
  sock.onopen = () => {
    wsReconnectAttempts = 0;
    Logo.setConnected(true);
    // A deploy restarts the server, so a reconnect is a cheap moment to
    // check for a new version (#614, see version-notice.js).
    window.dispatchEvent(new Event('corescope:ws-open'));
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    clearTimeout(wsWatchdogTimer);
    wsWatchdogTimer = null;
    Logo.setConnected(false);
    // What comes before the next open is lost: a page waiting for a result
    // (mesh-session.js) says it does not know how its command went.
    window.dispatchEvent(new Event('corescope:ws-close'));
    // WS_RECONNECT_MS comes from roles.js (operator setting `wsReconnectMs`).
    // It used to be honoured only by the live map's private socket; now that
    // every view shares this one, the setting applies here or nowhere.
    clearTimeout(wsReconnectTimer);
    const delay = wsReconnectDelay(wsReconnectAttempts);
    wsReconnectAttempts++;
    wsReconnectTimer = setTimeout(connectWS, delay);
  };
  sock.onerror = () => sock.close();
  sock.onmessage = (e) => {
    wsLastFrameAt = Date.now();
    // Consumed here, before the logo pulse, cache invalidation and every
    // onWS listener (and so every pause buffer).
    if (e.data === WS_HEARTBEAT) return;
    Logo.pulse(e);
    try {
      const msg = JSON.parse(e.data);
      // Debounce cache invalidation — don't nuke on every packet
      if (!api._invalidateTimer) {
        api._invalidateTimer = setTimeout(() => {
          api._invalidateTimer = null;
          invalidateApiCache('/stats');
          invalidateApiCache('/nodes');
          invalidateApiCache('/my-mesh');
        }, 5000);
      }
      // Each listener in its own try: one that throws must not starve the
      // listeners after it.
      wsListeners.forEach(fn => {
        try { fn(msg); } catch (err) { console.error('[ws] listener error', err); }
      });
    } catch {}
  };
}

// Timers in a hidden or sleeping tab can run late (or not at all), so check
// as soon as the page is visible or back online instead of waiting out a
// watchdog that may be minutes behind. A pending backoff reconnect (up to
// WS_RECONNECT_MAX_MS) is not waited out either (#937): these events are per
// client, so reconnecting at once brings back no stampede. connectWS()
// cancels the pending timer; the attempt count is kept, so a server that is
// still down continues the backoff.
function resumeWS() {
  if (wsReconnectTimer) connectWS();
  else checkWSLiveness();
}

function setupWSResumeCheck() {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resumeWS();
  });
  window.addEventListener('online', resumeWS);
}

function onWS(fn) { wsListeners.push(fn); }
function offWS(fn) { wsListeners = wsListeners.filter(f => f !== fn); }
// isWSOpen: whether the shared socket is open now. A page about to wait for
// a result (node-remote.js listenFeed) treats a socket that is not as a gap
// from the start: what comes before the next open is lost.
function isWSOpen() { return !!ws && ws.readyState === 1; }

// --- Pull-to-reconnect (#1063) ---
// Touch-device pull-down at scrollTop=0 reconnects the WebSocket
// (instead of triggering native pull-to-refresh full-page reload).
// Visual indicator pulses during pull; toast confirms result.
const PULL_THRESHOLD_PX = 140;
let _pullToast = null;
let _pullToastTimer = null;
let _pullIndicator = null;

function _ensurePullIndicator() {
  if (_pullIndicator && document.body && typeof document.body.contains === 'function' && document.body.contains(_pullIndicator)) return _pullIndicator;
  if (_pullIndicator) return _pullIndicator;
  const el = document.createElement('div');
  el.id = 'pullReconnectIndicator';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = '<span class="prr-icon">⟳</span>';
  el.style.cssText = [
    'position:fixed', 'top:0', 'left:50%', 'transform:translate(-50%,-100%)',
    'z-index:99999', 'padding:8px 14px', 'border-radius:0 0 12px 12px',
    'background:var(--accent,#2563eb)', 'color:#fff', 'font:14px/1 var(--font,system-ui)',
    'box-shadow:0 2px 8px rgba(0,0,0,.2)', 'pointer-events:none',
    'transition:transform .15s ease, opacity .15s ease', 'opacity:0',
  ].join(';');
  document.body.appendChild(el);
  _pullIndicator = el;
  return el;
}

function _showPullToast(msg, ok) {
  try {
    if (_pullToast && _pullToast.remove) _pullToast.remove();
  } catch (e) {}
  if (_pullToastTimer) { try { clearTimeout(_pullToastTimer); } catch (e) {} _pullToastTimer = null; }
  const el = document.createElement('div');
  el.className = 'pull-reconnect-toast';
  el.textContent = msg;
  el.style.cssText = [
    'position:fixed', 'top:12px', 'left:50%', 'transform:translateX(-50%)',
    'z-index:99999', 'padding:8px 16px', 'border-radius:8px',
    'background:' + (ok ? 'var(--status-green,#16a34a)' : 'var(--status-red,#dc2626)'),
    'color:#fff', 'font:14px/1.2 var(--font,system-ui)',
    'box-shadow:0 2px 8px rgba(0,0,0,.2)', 'pointer-events:none',
  ].join(';');
  document.body.appendChild(el);
  _pullToast = el;
  _pullToastTimer = setTimeout(function () {
    _pullToastTimer = null;
    try { el.remove(); } catch (e) {}
  }, 1800);
}

function pullReconnect() {
  // If WS is connected (readyState OPEN), give a brief "Connected"
  // confirmation but still cycle so the user sees fresh data.
  const wasOpen = ws && ws.readyState === 1;
  _showPullToast(wasOpen ? 'Connected' : 'Reconnecting…', true);
  // #117: replace the socket now in both cases. An OPEN socket may be
  // half-open, and its close event can take about a minute after close();
  // connectWS() detaches and closes the old socket and cancels a pending
  // reconnect itself, so this cannot stack sockets.
  try { connectWS(); } catch (e) {}
}

function _isTouchDevice() {
  try {
    return ('ontouchstart' in window) ||
      (navigator && (navigator.maxTouchPoints > 0 || navigator.msMaxTouchPoints > 0));
  } catch (e) { return false; }
}

function setupPullToReconnect() {
  // Always attach listeners (tests + future-proof). Inside the handler we
  // gate on _isTouchDevice() AND scrollTop=0 so desktop/scrolled pages are
  // unaffected.
  let startY = null;
  let pulling = false;
  let dist = 0;

  function getScrollTop() {
    return (document.documentElement && document.documentElement.scrollTop) ||
      (document.body && document.body.scrollTop) || 0;
  }

  function onStart(e) {
    if (!_isTouchDevice()) return;
    // Strict scrollTop === 0: ignore any negative overscroll, ignore any scrolled state
    if (getScrollTop() !== 0) { startY = null; pulling = false; return; }
    const t = e.touches && e.touches[0];
    startY = t ? t.clientY : null;
    pulling = false;
    dist = 0;
  }

  function onMove(e) {
    if (startY == null) return;
    // Cancel gesture if scrollTop leaves 0 (page scrolled mid-pull)
    if (getScrollTop() !== 0) { startY = null; pulling = false; dist = 0; return; }
    const t = e.touches && e.touches[0];
    if (!t) return;
    const dy = t.clientY - startY;
    if (dy <= 0) {
      // Upward swipe / retract. If we were past the commit threshold and the
      // user retracts back, cancel the gesture so a subsequent touchend does
      // NOT fire reconnect.
      if (pulling) {
        pulling = false;
        dist = 0;
        if (_pullIndicator) {
          _pullIndicator.style.opacity = '0';
          _pullIndicator.style.transform = 'translate(-50%, -100%)';
        }
      }
      return;
    }
    dist = dy;
    if (dy > 8) {
      pulling = true;
      const ind = _ensurePullIndicator();
      const pct = Math.min(1, dy / PULL_THRESHOLD_PX);
      ind.style.opacity = String(pct);
      ind.style.transform = 'translate(-50%, ' + (-100 + pct * 100) + '%)';
      const icon = ind.querySelector && ind.querySelector('.prr-icon');
      if (icon) icon.style.transform = 'rotate(' + Math.round(pct * 360) + 'deg)';
      // Only block native pull-to-refresh once we've crossed the commit
      // threshold — below that, let the browser handle natural scroll/bounce.
      if (dy >= PULL_THRESHOLD_PX && typeof e.preventDefault === 'function' && e.cancelable !== false) {
        try { e.preventDefault(); } catch (_) {}
      }
    }
  }

  function onEnd() {
    const wasPulling = pulling;
    const finalDist = dist;
    const stillAtTop = getScrollTop() === 0;
    startY = null; pulling = false; dist = 0;
    if (_pullIndicator) {
      _pullIndicator.style.opacity = '0';
      _pullIndicator.style.transform = 'translate(-50%, -100%)';
    }
    // Trigger only if: gesture was active, crossed threshold, and page is still at scrollTop=0.
    if (wasPulling && finalDist >= PULL_THRESHOLD_PX && stillAtTop) {
      try { (window.pullReconnect || pullReconnect)(); } catch (e) {}
    }
  }

  document.addEventListener('touchstart', onStart, { passive: true });
  document.addEventListener('touchmove', onMove, { passive: false });
  document.addEventListener('touchend', onEnd, { passive: true });
  document.addEventListener('touchcancel', onEnd, { passive: true });
}

window.pullReconnect = pullReconnect;
window.setupPullToReconnect = setupPullToReconnect;
window.connectWS = connectWS;

/* Global escapeHtml — used by multiple pages.
   5-char OWASP set: escapes ' too so this helper is safe in both
   double-quoted AND single-quoted attribute contexts (e.g. the
   data-conflict='${escapeHtml(JSON.stringify(...))}' attr in
   hop-display.js, where JSON containing a single quote would
   otherwise break out of the attribute). Fixes #1536.

   CANONICAL ESCAPE for HTML sinks that interpolate node-controlled or
   MQTT-controlled fields (name, adv_name, observer, sender, channel,
   pubkey, body, …). Enforced at PR-creation time by:
     - scripts/check-xss-sinks.sh                            (local mirror)
     - ~/.openclaw/skills/pr-preflight/scripts/check-xss-sinks.sh  (canonical)
     - test-preflight-xss-gate.js                            (CI gate)
   See also: escapeAttr (public/home.js, public/path-inspector.js) for
   attribute-only contexts.

   #1740: it also removes a name's invisible direction marks (embeddings and
   overrides U+202A-U+202E, isolates U+2066-U+2069) for display. An override
   turns the text after the name, and a stray U+2069 closes the isolate around
   it early, <bdi> included. Emoji, joiners (U+200D), LRM/RLM and right-to-left
   names are untouched. The stored name, search, the API and exports keep the
   marks. Pass true as a second argument (escapeHtml(s, true)) for an
   attribute whose value is read back and compared with the stored name
   (e.g. the Packets filter cells).
   The signature stays escapeHtml(s) and the regexes stay inside the body:
   several tests cut this exact function out of app.js and run it alone. */
function escapeHtml(s) {
  if (s == null) return '';
  var t = String(s);
  // Most names hold none of these, so one test returns them as they are.
  if (!/[&<>"'\u202A-\u202E\u2066-\u2069]/.test(t)) return t;
  if (arguments[1] !== true) t = t.replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
  return t.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

/* #1751: the same marks out of a name that is written with textContent, a
   title or document.title, where escapeHtml does not apply. Display only:
   pass the exact name wherever it is read back or compared. escapeHtml keeps
   its own copy of the pattern because tests run it alone. */
function stripDirectionMarks(s) {
  if (s == null) return '';
  var t = String(s);
  return /[\u202a-\u202e\u2066-\u2069]/.test(t) ? t.replace(/[\u202a-\u202e\u2066-\u2069]/g, '') : t;
}

/* Global debounce */
function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

/* Ray-casting point-in-polygon — mirrors internal/geofilter.PointInPolygon
   (Go) exactly, including its edge/vertex tie-break behavior, so client and
   server never disagree on which side of the line a node falls on. */
function geoPointInPolygon(lat, lon, polygon) {
  let inside = false;
  const n = polygon.length;
  let j = n - 1;
  for (let i = 0; i < n; i++) {
    const yi = polygon[i][0], xi = polygon[i][1];
    const yj = polygon[j][0], xj = polygon[j][1];
    if ((yi > lat) !== (yj > lat)) {
      if (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
    }
    j = i;
  }
  return inside;
}

/* Flat-earth point-to-segment distance in km — mirrors
   internal/geofilter.DistToSegmentKm (Go) exactly. */
function geoDistToSegmentKm(lat, lon, a, b) {
  const [lat1, lon1] = a, [lat2, lon2] = b;
  const cosLat = Math.cos((lat1 + lat2) / 2.0 * Math.PI / 180.0);
  const ax = (lon1 - lon) * 111.0 * cosLat;
  const ay = (lat1 - lat) * 111.0;
  const bx = (lon2 - lon) * 111.0 * cosLat;
  const by = (lat2 - lat) * 111.0;
  const abx = bx - ax, aby = by - ay;
  const abSq = abx * abx + aby * aby;
  if (abSq === 0) return Math.sqrt(ax * ax + ay * ay);
  const t = Math.max(0, Math.min(1, -(ax * abx + ay * aby) / abSq));
  const px = ax + t * abx, py = ay + t * aby;
  return Math.sqrt(px * px + py * py);
}

/* Mirrors internal/geofilter.PassesFilter (Go) exactly — same (0,0)-always-
   passes rule, same polygon-with-buffer-then-bbox-fallback precedence — so
   a node's client-side domestic/foreign classification always agrees with
   what the server would compute. `gf` is window.MC_GEO_FILTER (set from
   /api/config/client's geoFilter field): {polygon, bufferKm, latMin,
   latMax, lonMin, lonMax}, or null/undefined when no geo_filter is
   configured. */
function nodePassesGeoFilter(lat, lon, gf) {
  if (!gf) return true;
  if (typeof lat !== 'number' || typeof lon !== 'number' || isNaN(lat) || isNaN(lon)) return true;
  if (lat === 0 && lon === 0) return true;
  if (Array.isArray(gf.polygon) && gf.polygon.length >= 3) {
    if (geoPointInPolygon(lat, lon, gf.polygon)) return true;
    if (gf.bufferKm > 0) {
      const n = gf.polygon.length;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        if (geoDistToSegmentKm(lat, lon, gf.polygon[i], gf.polygon[j]) <= gf.bufferKm) return true;
      }
    }
    return false;
  }
  if (gf.latMin != null && gf.latMax != null && gf.lonMin != null && gf.lonMax != null) {
    return lat >= gf.latMin && lat <= gf.latMax && lon >= gf.lonMin && lon <= gf.lonMax;
  }
  return true;
}

/* Debounced WS helper — batches rapid messages, calls fn with array of msgs.
 * onArrive(msg), when given, runs as each message comes, before it waits
 * (packets.js notes when a live packet arrived, #1920). */
function debouncedOnWS(fn, ms, onArrive) {
  if (typeof ms === 'undefined') ms = 250;
  let pending = [];
  let timer = null;
  function handler(msg) {
    if (onArrive) onArrive(msg);
    pending.push(msg);
    if (!timer) {
      timer = setTimeout(function () {
        const batch = pending;
        pending = [];
        timer = null;
        fn(batch);
      }, ms);
    }
  }
  onWS(handler);
  return handler; // caller stores this to pass to offWS() in destroy
}

// --- Router ---
const pages = {};

function registerPage(name, mod) { pages[name] = mod; }

// Tools landing page — shows sub-menu with Trace and Path Inspector (spec §2.8, M1 fix).
registerPage('tools-landing', {
  init: function (container) {
    container.innerHTML =
      '<div class="tools-landing" style="max-width:1100px">' +
        '<div class="tools-header"><h2>Tools</h2></div>' +
        '<div class="tools-section">' +
          '<h3 class="tools-section-title">Network Activity</h3>' +
          '<div class="tools-menu">' +
            '<a href="#/tools/new-nodes" class="tools-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-rocket"/></svg> New Nodes</h3><p>Nodes seen on the mesh for the very first time, newest first, with their area.</p></a>' +
            '<a href="#/tools/node-changes" class="tools-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-pulse"/></svg> Node Changes</h3><p>Audit log of role/name/position changes and nodes returning after being pruned for inactivity.</p></a>' +
            '<a href="#/tools/message-cost" class="tools-card" data-testid="tools-message-cost-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chat-circle"/></svg> What does a message cost?</h3><p>The airtime one message uses, with no scope, a wide scope and a local one side by side, and the other things you send.</p></a>' +
            '<a href="#/tools/network-digest" class="tools-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg> Network Digest</h3><p>Rolling-window summary of New Nodes and Node Changes activity -- what happened lately, at a glance.</p></a>' +
            '<a href="#/wire" class="tools-card" data-wire-card hidden><h3>MeshView Wire</h3><p>Live news about infrastructure nodes.</p></a>' +
          '</div>' +
        '</div>' +
        '<div class="tools-section">' +
          '<h3 class="tools-section-title">Position &amp; GPS</h3>' +
          '<div class="tools-menu">' +
            '<a href="#/tools/position-gaps" class="tools-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-pin"/></svg> Position-Fix Coverage Gaps</h3><p>Which areas rely on estimated node positions instead of real GPS fixes, and the actual estimated nodes behind those numbers.</p></a>' +
            '<a href="#/tools/gps-sanity" class="tools-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-crosshair"/></svg> Suspicious GPS Positions</h3><p>Nodes whose self-reported GPS disagrees with a tight, trusted cluster of their own RF neighbors.</p></a>' +
          '</div>' +
        '</div>' +
        '<div class="tools-section">' +
          '<h3 class="tools-section-title">Lookup Tools</h3>' +
          '<div class="tools-menu">' +
            '<a href="#/tools/path-inspector" class="tools-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"/></svg> Path Inspector</h3><p>Resolve prefix paths to candidate full-pubkey routes with confidence scoring.</p></a>' +
            '<a href="#/tools/trace/" class="tools-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> Trace Viewer</h3><p>View detailed packet traces by hash.</p></a>' +
            '<a href="#/tools/observer-neighbors" class="tools-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-share-network"/></svg> Observer Neighbors</h3><p>Every observer\'s firmware-reported direct neighbors, network-wide in one searchable list.</p></a>' +
            '<a href="#/tools/antenna-claims" class="tools-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-ruler"/></svg> Antenna Height Claims</h3><p>Admin: review antenna heights that node owners proved by putting a code in the node\'s name.</p></a>' +
            '<a href="#/tools/node-owners" class="tools-card" data-testid="tools-node-owners-card" hidden><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-key"/></svg> Node Owners</h3><p>Admin: the accounts linked to each repeater and room server, and the objections their co-owners raised.</p></a>' +
          '</div>' +
        '</div>' +
        '<div class="tools-section">' +
          '<h3 class="tools-section-title">Fun</h3>' +
          '<div class="tools-menu">' +
            '<a href="#/ping-scores" class="tools-card"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-trophy"/></svg> Ping Scores</h3><p>Global highscore board and leaderboards from every "ping" ever sent in a channel.</p></a>' +
            '<a href="#/tools/badges" class="tools-card" data-testid="tools-badges-card" hidden><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-seal-check"/></svg> Badges</h3><p>Which repeaters hold a badge: links between regions, main hubs, key relays, the ones others depend on and the Firewall ones.</p></a>' +
          '</div>' +
        '</div>' +
      '</div>';
    // Node Owners is an owner-accounts feature: it shows once the site's
    // account config says accounts are on (#1170).
    var ownersCard = container.querySelector('[data-testid="tools-node-owners-card"]');
    if (ownersCard && window.Account && window.Account.isOn) {
      window.Account.isOn().then(function (on) { if (on && ownersCard.isConnected) ownersCard.hidden = false; });
    }
    // #1844: Badges shows once the client config has answered, unless it
    // says the badges are off (MC_NODE_BADGES false, roles.js). A config
    // that could not be read leaves MC_NODE_BADGES unset: the card shows.
    // No badge request here, so an empty or failed badge answer never
    // hides it; a direct link still says "Badges are switched off".
    var badgesCard = container.querySelector('[data-testid="tools-badges-card"]');
    Promise.resolve(window.MeshConfigReady).catch(function () {}).then(function () {
      if (badgesCard && badgesCard.isConnected && window.MC_NODE_BADGES !== false) badgesCard.hidden = false;
    });
    var wireCard = container.querySelector('[data-wire-card]');
    Promise.resolve(window.MeshConfigReady).then(function () {
      if (!wireCard || !wireCard.isConnected) return;
      if (window.MC_WIRE_ENABLED === true) wireCard.hidden = false;
      else wireCard.remove();
    });
  },
  destroy: function () {}
});

let currentPage = null;
let routeFocusFrame = null;
// #2118: was the keyboard used last? The route focus below shows its frame
// only then; Chromium also showed it on a page just opened from a link.
let routeFocusByKeyboard = false;
window.addEventListener('keydown', function (e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  routeFocusByKeyboard = true;
  // A key press while the heading is focused: the keyboard user gets the frame.
  if (document.activeElement && document.activeElement.removeAttribute) document.activeElement.removeAttribute('data-route-focus-quiet');
}, true);
// One listener for every route focus, not one per navigation.
// An attribute, not a class: pages compare a heading's className (#2004).
window.addEventListener('focusout', function (e) { if (e.target.removeAttribute) e.target.removeAttribute('data-route-focus-quiet'); }, true);
window.addEventListener('pointerdown', function () { routeFocusByKeyboard = false; }, true);

function closeNav() {
  document.querySelector('.nav-links')?.classList.remove('open');
  document.body.classList.remove('nav-open');
  var btn = document.getElementById('hamburger');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  closeMoreMenu();
}

function closeMoreMenu() {
  var menu = document.getElementById('navMoreMenu');
  var btn = document.getElementById('navMoreBtn');
  if (menu) menu.classList.remove('open');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function navigate() {
  if (routeFocusFrame !== null) {
    cancelAnimationFrame(routeFocusFrame);
    routeFocusFrame = null;
  }
  closeNav();

  // Backward-compat redirect: #/traces/<hash> → #/tools/trace/<hash> (issue #944).
  // Uses replaceState (not location.hash =) so this redirect doesn't add its
  // own history entry, otherwise the back button gets stuck bouncing off it.
  if (location.hash.startsWith('#/traces/')) {
    history.replaceState(null, '', location.hash.replace('#/traces/', '#/tools/trace/'));
    navigate();
    return;
  }

  // Backward-compat redirect: #/roles → #/analytics?tab=roles (issue #1085).
  // The Roles page was folded into the Analytics tab strip; old links and
  // bookmarks must keep working. Uses replaceState for the same reason as above.
  if (location.hash === '#/roles' || location.hash.startsWith('#/roles?') || location.hash.startsWith('#/roles/')) {
    history.replaceState(null, '', '#/analytics?tab=roles');
    navigate();
    return;
  }

  const hash = location.hash.replace('#/', '') || 'packets';
  const route = hash.split('?')[0];

  // Handle parameterized routes: nodes/<pubkey> → nodes page + select
  let basePage = route;
  let routeParam = null;
  const slashIdx = route.indexOf('/');
  if (slashIdx > 0) {
    basePage = route.substring(0, slashIdx);
    routeParam = decodeURIComponent(route.substring(slashIdx + 1));
  }

  // Special route: nodes/PUBKEY/analytics → node-analytics page
  if (basePage === 'nodes' && routeParam && routeParam.endsWith('/analytics')) {
    basePage = 'node-analytics';
  }

  // Special route: nodes/PUBKEY/reach → node-reach page
  if (basePage === 'nodes' && routeParam && routeParam.endsWith('/reach')) {
    basePage = 'node-reach';
  }

  // Special route: nodes/PUBKEY/telemetry → the Telemetry view
  if (basePage === 'nodes' && routeParam && routeParam.endsWith('/telemetry')) {
    basePage = 'node-telemetry';
  }

  // Special route: packet/123 → standalone packet detail page
  if (basePage === 'packet' && routeParam) {
    basePage = 'packet-detail';
  }

  // Special route: observers/ID → observer detail page
  if (basePage === 'observers' && routeParam) {
    basePage = 'observer-detail';
  }

  // Tools sub-routing (issue #944): tools/trace/<hash>, tools/path-inspector
  if (basePage === 'tools') {
    if (routeParam && routeParam.startsWith('trace/')) {
      basePage = 'traces';
      routeParam = routeParam.substring(6); // strip "trace/"
    } else if (routeParam === 'path-inspector' || (routeParam && routeParam.startsWith('path-inspector'))) {
      basePage = 'path-inspector';
      routeParam = null;
    } else if (routeParam === 'observer-neighbors') {
      basePage = 'observer-neighbors-tool';
      routeParam = null;
    } else if (routeParam === 'new-nodes') {
      basePage = 'new-nodes-tool';
      routeParam = null;
    } else if (routeParam === 'node-changes') {
      basePage = 'node-changes-tool';
      routeParam = null;
    } else if (routeParam === 'network-digest') {
      basePage = 'network-digest-tool';
      routeParam = null;
    } else if (routeParam === 'position-gaps') {
      basePage = 'position-gaps-tool';
      routeParam = null;
    } else if (routeParam === 'gps-sanity') {
      basePage = 'gps-sanity-tool';
      routeParam = null;
    } else if (routeParam === 'antenna-claims') {
      basePage = 'antenna-claims-tool';
      routeParam = null;
    } else if (routeParam === 'node-owners') {
      basePage = 'node-owners-tool';
      routeParam = null;
    } else if (routeParam === 'badges') {
      basePage = 'badges-tool';
      routeParam = null;
    } else if (routeParam === 'message-cost') {
      basePage = 'message-cost-tool';
      routeParam = null;
    } else if (!routeParam) {
      // Default tools landing shows menu with both entries.
      basePage = 'tools-landing';
    }
  }
  // Also support old #/traces (no sub-path) → traces page.
  if (basePage === 'traces' && !routeParam) {
    basePage = 'traces';
  }

  // Update nav active state
  document.querySelectorAll('.nav-link[data-route]').forEach(el => {
    el.classList.toggle('active', el.dataset.route === basePage || (el.dataset.route === 'tools' && (basePage === 'traces' || basePage === 'path-inspector' || basePage === 'observer-neighbors-tool' || basePage === 'new-nodes-tool' || basePage === 'node-changes-tool' || basePage === 'network-digest-tool' || basePage === 'wire' || basePage === 'position-gaps-tool' || basePage === 'gps-sanity-tool' || basePage === 'antenna-claims-tool' || basePage === 'node-owners-tool' || basePage === 'badges-tool' || basePage === 'message-cost-tool' || basePage === 'tools-landing')));
  });
  // Update "More" button to show active state if a low-priority page is selected
  var moreBtn = document.getElementById('navMoreBtn');
  if (moreBtn) {
    var moreMenu = document.getElementById('navMoreMenu');
    var hasActiveMore = moreMenu && moreMenu.querySelector('.nav-link.active');
    moreBtn.classList.toggle('active', !!hasActiveMore);
  }

  // A page already shown may follow a change of its own address in place:
  // its update(routeParam) returns true, and it is neither destroyed nor
  // mounted again (the Telemetry view's Back after a closer look:
  // one period request, not a second mount). Pages without
  // update() are mounted again, as always.
  if (currentPage === basePage && typeof pages[basePage]?.update === 'function' && pages[basePage].update(routeParam) === true) {
    return;
  }

  if (currentPage && pages[currentPage]?.destroy) {
    pages[currentPage].destroy();
  }
  currentPage = basePage;
  // #563: one title owner; also clears any previous page's entity label.
  if (window.PageTitle) window.PageTitle.setRoute(basePage);
  // #531: a link's ?region= is the selection before the new page fetches
  // anything. After destroy(), so the old page's listeners are gone.
  if (window.RegionFilter) RegionFilter.syncFromUrl(location.hash);
  // #740 M3a: the same for a link's DAGI param (?kommune=, ?postnr=, …).
  // #1039 M1: not for Home's ?postnr=, which is its own "Find your area"
  // lookup: it never sets (or saves) the site-wide filter. Home's other
  // DAGI params (?kommune=, …) still do.
  // Wire owns its kommune filter and must not change the site-wide choice.
  if (window.DagiFilter && basePage !== 'wire') {
    // #1781: a Digest share link (areaMode=link) owns its area, or none for
    // the whole network, across reloads. It neither reads nor writes the
    // saved choice; the visitor's own pick on the page ends it (DagiFilter).
    const linkOnly = basePage === 'network-digest-tool' && new URLSearchParams(hash.slice(route.length + 1)).get('areaMode') === 'link';
    DagiFilter.syncFromUrl(location.hash, basePage === 'home' ? 'postnr' : undefined, { linkOnly });
  }

  // #1572 — defensive: ensure body.live-fullscreen is cleared whenever
  // we navigate to a non-live route. Live page's destroy() also clears
  // it, but this guards against any boot path (deep-link, restore) that
  // somehow puts the body into fullscreen state outside /live.
  // #883: the same for body.kiosk (Live's kiosk mode, never persisted).
  if (basePage !== 'live' && document.body) {
    document.body.classList.remove('live-fullscreen');
    document.body.classList.remove('kiosk', 'kiosk-idle');
  }

  const app = document.getElementById('app');
  // Pages with fixed-height containers (maps, virtual-scroll, split-panels)
  const fixedPages = { packets: 1, nodes: 1, map: 1, regions: 1, live: 1, wire: 1, channels: 1, 'audio-lab': 1 };
  app.classList.toggle('app-fixed', basePage in fixedPages);

  // Issue #1369: ?embed=1 chrome suppression for cross-domain iframe embeds.
  // Toggles body.embed; CSS in style.css hides top-nav / bottom-nav / nav-drawer
  // and zeroes body padding so /#/map and /#/channels render full-bleed.
  try {
    var hashSearch = (location.hash.split('?')[1] || '');
    document.body.classList.toggle('embed', shouldEmbedRoute(basePage, hashSearch));
  } catch (_) { /* DOM may be missing in some test contexts */ }
  if (pages[basePage]?.init) {
    const previousFocus = document.activeElement;
    const t0 = performance.now();
    pages[basePage].init(app, routeParam);
    const ms = performance.now() - t0;
    if (ms > 100) console.warn(`[SLOW PAGE] ${basePage} init took ${Math.round(ms)}ms`);
    app.classList.remove('page-enter'); void app.offsetWidth; app.classList.add('page-enter');
    // #1206 followup: sweep TableResponsive ResizeObservers whose tables were
    // detached when the prior page's destroy ran (its <table> was wired in
    // TableResponsive.register; on SPA nav app.innerHTML is rebuilt by the
    // next init, so the previous table is now detached). Without this, the
    // last-rendered table on each remountable page leaks 1 RO per remount.
    if (window.TableResponsive && typeof window.TableResponsive.sweep === 'function') {
      try { window.TableResponsive.sweep(); } catch (_) {}
    }
    // #630-7: SPA focus management — move focus to first heading or main content
    routeFocusFrame = requestAnimationFrame(function() {
      routeFocusFrame = null;
      // A warm page can receive keyboard focus before this frame runs.
      // Keep that choice; an unchanged navigation link still yields to the heading.
      const active = document.activeElement;
      if (active && active !== document.body && active !== previousFocus) return;
      // A page can name its landing heading (Home's chooser, #1491).
      var heading = app.querySelector('[data-route-focus]') || app.querySelector('h1, h2, h3, [role="heading"]');
      var target = heading || app;
      target.setAttribute('tabindex', '-1');
      target.toggleAttribute('data-route-focus-quiet', !routeFocusByKeyboard);
      target.focus({ preventScroll: true });
    });
  } else {
    app.innerHTML = `<div style="padding:40px;text-align:center;color:var(--text-muted)"><h2>${escapeHtml(route)}</h2><p>Page not yet implemented.</p></div>`;
  }
}

window.addEventListener('hashchange', navigate);
let _themeRefreshTimer = null;
window.addEventListener('theme-changed', () => {
  // When the theme changed, for a page that was drawn after it: this
  // refresh brings it nothing new (nodes.js, #1390).
  const changedAt = performance.now();
  if (_themeRefreshTimer) clearTimeout(_themeRefreshTimer);
  _themeRefreshTimer = setTimeout(() => {
    _themeRefreshTimer = null;
    window.dispatchEvent(new CustomEvent('theme-refresh', { detail: { changedAt } }));
  }, 300);
});
window.addEventListener('timestamp-mode-changed', () => {
  window.dispatchEvent(new CustomEvent('theme-refresh'));
});
window.addEventListener('DOMContentLoaded', () => {
  connectWS();
  setupWSResumeCheck();
  setupPullToReconnect();

  // --- Dark Mode ---
  const darkToggle = document.getElementById('darkModeToggle');
  const darkCheckbox = document.getElementById('darkModeCheckbox');
  const savedTheme = localStorage.getItem('meshcore-theme');
  function applyTheme(theme) {
    applyThemeTransient(theme);
    localStorage.setItem('meshcore-theme', theme);
  }
  // #883 M2: the same without saving the viewer's choice. Live's kiosk mode
  // shows its own theme (&theme=, dark by default) and puts the viewer's
  // back on exit (LiveKiosk.applyKioskTheme).
  function applyThemeTransient(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    if (darkCheckbox) darkCheckbox.checked = theme === 'dark';
    // Re-apply user theme CSS vars for the correct mode (light/dark)
    reapplyUserThemeVars(theme === 'dark');
  }
  window.applyThemeTransient = applyThemeTransient;
  function reapplyUserThemeVars(dark) {
    try {
      var userTheme = JSON.parse(localStorage.getItem('meshcore-user-theme') || '{}');
      if (!userTheme.theme && !userTheme.themeDark) {
        // Fall back to server config
        var cfg = window.SITE_CONFIG || {};
        if (!cfg.theme && !cfg.themeDark) return;
        userTheme = cfg;
      }
      var themeData = dark ? Object.assign({}, userTheme.theme || {}, userTheme.themeDark || {}) : (userTheme.theme || {});
      if (!Object.keys(themeData).length) return;
      var varMap = {
        accent: '--accent', accentHover: '--accent-hover',
        navBg: '--nav-bg', navBg2: '--nav-bg2', navText: '--nav-text', navTextMuted: '--nav-text-muted',
        background: '--surface-0', text: '--text', textMuted: '--text-muted', border: '--border',
        statusGreen: '--status-green', statusYellow: '--status-yellow', statusRed: '--status-red',
        surface1: '--surface-1', surface2: '--surface-2', surface3: '--surface-3',
        cardBg: '--card-bg', contentBg: '--content-bg', inputBg: '--input-bg',
        rowStripe: '--row-stripe', rowHover: '--row-hover', detailBg: '--detail-bg',
        selectedBg: '--selected-bg', sectionBg: '--section-bg',
        font: '--font', mono: '--mono'
      };
      var root = document.documentElement.style;
      for (var key in varMap) {
        if (themeData[key]) root.setProperty(varMap[key], themeData[key]);
      }
      if (themeData.background) root.setProperty('--content-bg', themeData.contentBg || themeData.background);
      if (themeData.surface1) root.setProperty('--card-bg', themeData.cardBg || themeData.surface2 || themeData.surface1);
      // Nav gradient
      if (themeData.navBg) {
        var nav = document.querySelector('.top-nav');
        if (nav) { nav.style.background = ''; void nav.offsetHeight; }
      }
    } catch (e) { console.error('[theme] reapply error:', e); }
  }
  // On load: respect saved pref, else OS pref, else light
  if (savedTheme) {
    applyTheme(savedTheme);
  } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
    applyTheme('dark');
  } else {
    applyTheme('light');
  }
  if (darkCheckbox) {
    darkCheckbox.addEventListener('change', () => {
      applyTheme(darkCheckbox.checked ? 'dark' : 'light');
    });
  } else {
    // Fallback for button-style toggle (upstream compatibility)
    darkToggle.addEventListener('click', () => {
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      applyTheme(isDark ? 'light' : 'dark');
    });
  }
  // PR #893 follow-up: cross-tab sync — when another tab toggles theme,
  // mirror it here without re-persisting (avoid loop). Matches the pattern
  // used by the cb-presets storage listener below.
  window.addEventListener('storage', function (ev) {
    if (!ev || ev.key !== 'meshcore-theme' || !ev.newValue) return;
    if (ev.newValue !== 'dark' && ev.newValue !== 'light') return;
    document.documentElement.setAttribute('data-theme', ev.newValue);
    if (darkCheckbox) darkCheckbox.checked = ev.newValue === 'dark';
    try { reapplyUserThemeVars(ev.newValue === 'dark'); } catch (_) {}
  });

  // --- #1361 Colorblind preset bootstrap & cross-tab sync ---
  // cb-presets.js auto-inits on module load, but body may not have existed
  // yet (script loads in <head>); re-apply now that DOMContentLoaded fired
  // so body[data-cb-preset] is set before first paint of map/cluster bubbles.
  try {
    if (window.MeshCorePresets && typeof window.MeshCorePresets.initFromStorage === 'function') {
      window.MeshCorePresets.initFromStorage();
    }
  } catch (e) { console.error('[cb-preset] init failed:', e); }
  // Cross-tab sync: storage event listener is also registered inside
  // cb-presets.js, but we wire a redundant one here so any future refactor
  // of the module still leaves the cross-tab guarantee intact.
  window.addEventListener('storage', function (ev) {
    if (!ev || ev.key !== 'meshcore-cb-preset') return;
    if (window.MeshCorePresets && ev.newValue) {
      window.MeshCorePresets.applyPreset(ev.newValue, { skipPersist: true });
    }
  });

  // --- Hamburger Menu ---
  const hamburger = document.getElementById('hamburger');
  const navLinks = document.querySelector('.nav-links');
  hamburger.addEventListener('click', () => {
    const opening = !navLinks.classList.contains('open');
    navLinks.classList.toggle('open');
    document.body.classList.toggle('nav-open');
    hamburger.setAttribute('aria-expanded', String(opening));
  });
  // Delegated, not per-link: roles.js injects the opt-in routes (privacy,
  // rx-coverage) once /api/config/client resolves, which is long after this
  // runs. A forEach over the links present right now would silently miss
  // them, leaving a late link that never closes the hamburger on mobile.
  // One listener on the container covers every current and future
  // .nav-link, and cannot double-register on the ones already here.
  // #navMoreMenu is a sibling of .nav-links, so the menu clones (which get
  // their own closeNav in rebuildMoreMenu) never reach this handler.
  navLinks.addEventListener('click', function (e) {
    var link = e.target && e.target.closest ? e.target.closest('.nav-link') : null;
    if (link && navLinks.contains(link)) closeNav();
  });

  // --- "More" dropdown — JS-driven Priority+ (Issue #1102) ---
  const navMoreBtn = document.getElementById('navMoreBtn');
  const navMoreMenu = document.getElementById('navMoreMenu');
  const navMoreWrap = document.querySelector('.nav-more-wrap');
  const navTop  = document.querySelector('.top-nav');
  const navLeft = document.querySelector('.nav-left');
  const navRightEl = document.querySelector('.nav-right');
  const navBrand = document.querySelector('.nav-brand');
  const navStatsEl = document.getElementById('navStats');
  const linksContainer = document.querySelector('.nav-links');
  // Belt-and-braces null guards (#1105 MINOR 4): the outer block measures
  // and mutates all of these; if any are missing the layout math throws
  // before we can fall back gracefully.
  let navPriorityFn = null;
  if (navMoreBtn && navMoreMenu && navMoreWrap && navLeft && navRightEl && linksContainer && navTop) {
    // Measure available room and decide which links overflow.
    // Algorithm: try to fit all links inline. If the link strip doesn't
    // fit alongside .nav-right + .nav-brand, hide non-priority links one
    // at a time (right-to-left, lowest priority first) until it does.
    // Then mirror the hidden links into the "More ▾" menu so nothing
    // disappears from the user's reach.
    // The link set is LIVE, not a snapshot. roles.js injects the opt-in
    // routes (privacy, rx-coverage) when /api/config/client resolves, which
    // races this block: when app.js wins (typically a warm cache, where the
    // 99KB bundle is instant but the config still needs a round trip), an
    // init-time snapshot would exclude those links permanently. They would
    // never gain .is-overflow, their width would never enter fits(), and the
    // More button would render on top of them. Re-querying per run makes a
    // dynamically added link exactly as overflow-capable as a static one.
    //
    // Scoped to DIRECT children so the clones rebuildMoreMenu() puts into
    // #navMoreMenu can never re-enter the list and duplicate themselves.
    // (.nav-more-wrap is a sibling of .nav-links today; the containment
    // check keeps that from becoming a latent trap if it ever nests.)
    function currentLinks() {
      return Array.from(linksContainer.children).filter(function (el) {
        return el.classList && el.classList.contains('nav-link') &&
               !(navMoreMenu && navMoreMenu.contains(el));
      });
    }
    // overflowQueue (#1105 MINOR 6): the order links are removed from the
    // inline strip when space runs out. Built right-to-left from
    // non-priority links (lowest priority dropped first) and then high-
    // priority links as a last-resort tail. `data-priority="high"` is the
    // only signal — if you ever need finer ordering, switch to a numeric
    // attribute (e.g. data-overflow-order="3") rather than re-shuffling
    // index in HTML.
    // #1391: ALSO exclude the currently-active link from the queue.
    // The active pill has wider rendered width (background + padding),
    // and acceptance for #1391 requires "Active-route pill MUST always
    // be visible inline (never overflowed to More) at any viewport
    // ≥768px." The queue is rebuilt on hashchange (applyNavPriority
    // is wired to hashchange below), so the exclusion tracks the
    // current route automatically.
    function buildOverflowQueue(links) {
      var isPinned = function(a) {
        return a.dataset.priority === 'high' || a.classList.contains('active');
      };
      return links.filter(a => !isPinned(a))
                  .reverse() // right-to-left
                  .concat(links.filter(a => a.dataset.priority === 'high' && !a.classList.contains('active')).reverse());
    }

    // Always rebuilt from the CURRENT originals, so a link removed since the
    // last run cannot survive as a stale clone in the menu.
    function rebuildMoreMenu(links) {
      // #634 (upstream 2333): clearing the menu drops a focused clone onto
      // <body>. Remember its destination and restore focus afterwards, whether
      // it is still in More or has moved to the inline strip.
      const focused = navMoreMenu.contains(document.activeElement) ? document.activeElement : null;
      let focusTarget = focused && links.find(l => l.getAttribute('href') === focused.getAttribute('href'));
      navMoreMenu.innerHTML = '';
      const hidden = links.filter(a => a.classList.contains('is-overflow'));
      hidden.forEach(function(link) {
        var clone = link.cloneNode(true);
        // The clone is in the overflow menu, not the inline strip.
        clone.classList.remove('is-overflow');
        clone.setAttribute('role', 'menuitem');
        // cloneNode(true) preserves DOM but NOT event listeners. The
        // originals get `closeNav` attached up above (#1105 MINOR 5);
        // mirror that here so a click on the More-menu clone behaves
        // identically to a click on the inline link (closes the
        // hamburger panel + dismisses the More menu).
        clone.addEventListener('click', closeNav);
        clone.addEventListener('click', closeMoreMenu);
        navMoreMenu.appendChild(clone);
        if (link === focusTarget) focusTarget = clone;
      });
      if (hidden.length === 0) closeMoreMenu();
      if (focusTarget) focusTarget.focus();
      // If nothing overflows, hide the More button entirely so wide
      // viewports don't show a useless dropdown trigger.
      navMoreWrap.classList.toggle('is-hidden', hidden.length === 0);
      // Refresh active state on the More button (a hidden active link
      // means the More menu currently "is" the active section).
      var hasActiveMore = navMoreMenu.querySelector('.nav-link.active');
      navMoreBtn.classList.toggle('active', !!hasActiveMore);
    }

    // #1105 MINOR 1: cached intrinsic width of the More button. Captured
    // the first time `fits()` sees navMoreWrap rendered (display:flex).
    // Falls back to MORE_BTN_RESERVE_PX (a conservative initial guess
    // sized for "More ▾" at default font/padding) until that happens.
    var cachedMoreW = 0;
    var MORE_BTN_RESERVE_PX = 70;

    function applyNavPriority() {
      // One fresh read per run, shared by the reset, the queue, the fit
      // measurement, the overflow count and the menu rebuild — so every
      // stage of a single run agrees on the same set of links.
      const allLinks = currentLinks();
      // #1982: the counter is shown again at the start of every run and
      // hidden below only if the bar does not fit without it (see the floor
      // after the fit loop). Shown, hidden and measured in the same task, so
      // the browser never paints the try (a test fit, not a flicker).
      if (navStatsEl) navStatsEl.classList.remove('sr-only');
      // Skip on mobile (<768px) — hamburger CSS owns that layout.
      if (window.innerWidth < 768) {
        allLinks.forEach(a => a.classList.remove('is-overflow'));
        navMoreWrap.classList.add('is-hidden');
        return;
      }
      // Reset: show everything, then hide as needed. Reading the live list
      // means a link added since the last run starts clean, and one that was
      // removed simply isn't here to carry stale state.
      allLinks.forEach(a => a.classList.remove('is-overflow'));
      navMoreWrap.classList.remove('is-hidden');
      // #1106: in the 768-1100px narrow-desktop band the CSS already
      // hides .nav-stats and tightens .nav-link padding (see the
      // "Nav narrow-desktop tightening" media query in style.css).
      // The design intent of that band is "show exactly the 5 high-
      // priority links + More". Pure measurement says everything fits
      // (~981px needed in a 1080px viewport once nav-stats is gone),
      // but the design contract — locked by test-nav-priority-1102-
      // e2e.js #1105 MINOR 7 — is exact identity, not "fits". Force-
      // collapse all non-high-priority links inside this band so the
      // overflow menu is non-empty and the high-priority set is the
      // only thing inline. Above 1100px the measurement loop below
      // owns the decision (and at 2560px nothing overflows).
      if (window.innerWidth <= 1100) {
        allLinks.forEach(a => {
          // #1391: never overflow the active-route pill, even in the
          // narrow-desktop CSS branch — acceptance requires it stay
          // inline at any viewport ≥768px. Without this guard, a
          // non-high-priority active route (e.g. /#/perf) would be
          // shoved into More alongside the rest.
          if (a.dataset.priority !== 'high' && !a.classList.contains('active')) {
            a.classList.add('is-overflow');
          }
        });
        rebuildMoreMenu(allLinks);
        return;
      }
      // Iteratively hide low-priority links until the link strip fits.
      // .top-nav has overflow:hidden and .nav-left has flex-shrink:1, so
      // an overflowing strip silently clips rather than pushing
      // nav-right out — bounding-rect math on .nav-left lies. Instead
      // measure the *intrinsic* widths of the parts (independent of
      // current clipping) and compare to .top-nav's own content box — see
      // fits() below for why the viewport width and a SAFETY constant were
      // the wrong yardstick (the historic #1055 bug was a 6–20px overlap).
      //
      // #1105 MINOR 3: at the 1101px media-query flip `.nav-stats`
      // toggles from display:none → flex (and vice-versa). The resize
      // handler is rAF-debounced and runs *after* the layout flip, so
      // navRightEl.scrollWidth measured here reflects the post-flip
      // intrinsic width — not stale pre-flip width.
      // Sub-pixel tolerance for both the budget test and the containment
      // test. Widths here are fractional (e.g. 82.79px links, 22.8px gaps)
      // while clientWidth/scrollWidth are integers, so an exact comparison
      // would flip on rounding alone.
      const FIT_EPS    = 1;
      // #1105 MINOR 1+2: read both gap values from CSS rather than a
      // shared `GUTTER = 24` constant. Today `.nav-left` (gap between
      // brand/links/more/right cells) and `.nav-links` (gap between
      // individual link items) both resolve to --space-lg = 24px, but
      // they're conceptually distinct gaps. If --space-lg or .nav-left's
      // gap diverges in the future, the fit math must follow.
      const navLeftGap = parseFloat(getComputedStyle(navLeft).columnGap ||
                                    getComputedStyle(navLeft).gap || '0') || 0;
      // #1105 MINOR 1: compute the More-button reserve from its actual
      // rendered width on first measure, instead of a hard-coded 70px
      // fallback. Cached so we don't re-measure (offsetWidth is 0 when
      // display:none; we capture the value the first time it's visible).
      function fits() {
        const visibleLinks = allLinks.filter(a => !a.classList.contains('is-overflow'));
        let linkW = 0;
        // Intrinsic width per link, not whatever the flex line currently
        // grants it. Today .nav-link is white-space:nowrap and never actually
        // shrinks, so rect and scrollWidth agree (measured at 1200px: home
        // 58.35/58, observers 85.46/85, and the SVG-bearing live 63.16/63) —
        // scrollWidth is verified to include padding (11.2px a side) and the
        // inline SVG. Taking the max is therefore a no-op today and a guard
        // if .nav-link ever becomes shrinkable: a compressed rect would then
        // under-report and hide links under "More ▾". Read-only, no cloning
        // and no style mutation per iteration.
        visibleLinks.forEach(a => {
          linkW += Math.max(a.getBoundingClientRect().width, a.scrollWidth);
        });
        const linkGapPx = parseFloat(getComputedStyle(linksContainer).columnGap ||
                                     getComputedStyle(linksContainer).gap || '0') || 0;
        const linksGap = Math.max(0, visibleLinks.length - 1) * linkGapPx;
        const brandW = navBrand ? navBrand.getBoundingClientRect().width : 0;
        // Always reserve space for the More button if anything could
        // overflow. Measure the live width when visible and cache it
        // for use when the button is currently hidden (display:none →
        // getBoundingClientRect() returns 0). MORE_BTN_RESERVE_PX is
        // the conservative initial fallback used until we get a real
        // measurement.
        const moreVis = !navMoreWrap.classList.contains('is-hidden');
        const liveMoreW = moreVis ? navMoreWrap.getBoundingClientRect().width : 0;
        if (liveMoreW > 0) cachedMoreW = liveMoreW;
        const moreW = liveMoreW > 0 ? liveMoreW
                    : (cachedMoreW > 0 ? cachedMoreW : MORE_BTN_RESERVE_PX);
        const rightW  = navRightEl.scrollWidth; // intrinsic, ignores clipping
        // Budget from the REAL container, not window.innerWidth minus a guess.
        // Measured at 1440px on staging, the old formula reported 5.23px of
        // headroom while the strip actually overran its box by 18px, because:
        //   .top-nav padding 28.8px a side (57.6px) was never counted at all;
        //   window.innerWidth 1440 includes a 6px scrollbar the layout lacks
        //     (.top-nav clientWidth is 1434);
        //   the .nav-left/.nav-right seam is governed by .top-nav's own gap
        //     (16px), but navLeftGap (22.8px) was used, over-counting 6.8px.
        // SAFETY=32 was an ad-hoc compensation that covered part of that
        // 57.6 + 6 - 6.8 = 56.8px error and left ~24.8px unreserved.
        // Reading the padding box and the real seam gap removes the guess.
        const tnCS   = getComputedStyle(navTop);
        const avail  = navTop.clientWidth -
                       (parseFloat(tnCS.paddingLeft) || 0) -
                       (parseFloat(tnCS.paddingRight) || 0);
        const topGap = parseFloat(tnCS.columnGap || tnCS.gap || '0') || 0;
        const needed = brandW + navLeftGap + linkW + linksGap + navLeftGap + moreW + topGap + rightW;
        // EPS covers sub-pixel rounding only (contract: at most 1px).
        return needed <= avail - FIT_EPS;
      }
      // Direct containment: whatever the arithmetic says, the strip must not
      // render wider than the box flex actually granted it. This is the
      // acceptance contract, checked against the live layout, so a future
      // CSS change that the formula does not model still cannot leave links
      // sticking out from under "More ▾".
      function contained() {
        return linksContainer.scrollWidth <= linksContainer.clientWidth + FIT_EPS;
      }
      let i = 0;
      // #1391: rebuild queue here so it reflects the CURRENT active
      // link: hashchange wakes applyNavPriority, and which link carries
      // .active changes between runs. Cheap — just filters allLinks twice.
      // Local to the run: the queue must never outlive the link list it was
      // built from, or a later run could enqueue a detached element.
      var overflowQueue = buildOverflowQueue(allLinks);
      // #1311 floor: protect data-priority="high" links from being
      // dropped by the greedy fit loop. The bug was that on a non-high
      // active route (e.g. /#/perf, /#/audio-lab) at ~1101-1200px, the
      // active-route pill renders wider than other links, fits() keeps
      // returning false even after every non-high link is in overflow,
      // and the loop happily walked into the high-priority tail of
      // overflowQueue and dropped Home/Packets/Map/Live/Nodes too —
      // leaving the user with just brand + "More ▾" + the active pill.
      // High-priority links are inline-pinned by contract; if the strip
      // still doesn't fit at that point, the counter gives way instead
      // (#1982, below the loop) — never primary navigation.
      //
      // #1391: also break on .active — buildOverflowQueue already
      // excludes the active link from the queue, but the break is a
      // defensive belt for any future code that re-enqueues it.
      // Keep dropping while EITHER the budget says no or the strip still
      // renders wider than its box. Both shrink monotonically as links leave
      // the line (scrollWidth falls, clientWidth grows), and the queue is
      // finite, so this converges; the high-priority and active guards below
      // remain the only stopping conditions that can leave a strip over-full.
      while ((!fits() || !contained()) && i < overflowQueue.length) {
        if (overflowQueue[i].dataset.priority === 'high') break;
        if (overflowQueue[i].classList.contains('active')) break;
        overflowQueue[i].classList.add('is-overflow');
        i++;
      }
      // #1982: only the links that must stay are left (the primary links and
      // the active page) and the bar still does not fit: hide the counter.
      // Measured at 1101-1250px with a six-digit counter and a 200px operator
      // logo, the strip otherwise ran up to 57px under "More ▾" and the
      // counter; the width at which that stops depends on the counter, the
      // logo and the font, so the same fit decides, not a breakpoint.
      // .sr-only rather than display:none: it leaves the box (the fit then
      // reads .nav-right without it) but stays in the accessibility tree with
      // the same text, so a screen reader has nothing new to announce when
      // it returns. No loop: the width .nav-right gets here is what
      // watchNavParts() records after the run, and every run decides afresh
      // from the same widths, so the same bar gives the same answer.
      if (navStatsEl && (!fits() || !contained())) navStatsEl.classList.add('sr-only');
      // #1139 Bug B: floor the More menu at >=2 items. The greedy
      // fits() loop above is happy to stop after pushing exactly ONE
      // link into overflow (commonly "🎵 Lab" at ~1600px viewports), // EMOJI-OK: comment referencing prior nav label
      // producing a degenerate single-item dropdown. If exactly one
      // link overflowed, promote one more from the queue so the user
      // sees a useful menu instead of a one-item fragment. Skip when
      // nothing overflowed (everything fits inline → More is hidden,
      // which is the correct UX) and skip when the queue is exhausted.
      var overflowedCount = allLinks.filter(a => a.classList.contains('is-overflow')).length;
      if (overflowedCount === 1) {
        // #1311: respect the high-priority floor here too — if the only
        // remaining queue item is a high-priority link, do NOT promote
        // it just to satisfy the >=2 More-menu floor. A degenerate
        // 1-item dropdown is a smaller UX paper-cut than nuking a
        // primary nav link.
        if (i < overflowQueue.length && overflowQueue[i].dataset.priority !== 'high' && !overflowQueue[i].classList.contains('active')) {
          overflowQueue[i].classList.add('is-overflow');
          i++;
        } else {
          // Defensive: queue exhausted with exactly 1 overflowed link
          // means we cannot satisfy the >=2 floor (only one promotable
          // link existed). Surface it loudly instead of silently
          // shipping the degenerate single-item dropdown the floor
          // was added to prevent.
          console.warn('[nav] More menu floor: overflowQueue exhausted with 1 item; cannot enforce >=2 floor');
        }
      }
      rebuildMoreMenu(allLinks);
    }

    // ONE coalescing scheduler owns the nav rAF slot. Every async trigger goes
    // through it, so at most one applyNavPriority can ever be pending.
    //
    // Before this, resize and the ResizeObserver shared a cancel/recreate id
    // while hashchange and updateNavStats each queued their own unguarded
    // rAF. rAF callbacks do not run while a tab is hidden, so those two
    // accumulated without bound: updateNavStats fires on a 15s interval AND
    // on every debounced WebSocket event, and a backgrounded tab therefore
    // built up one queued layout pass per tick. Measured on staging: 74
    // Priority+ runs released in a single frame when the pane became visible.
    // Not an infinite loop — an unbounded hidden-tab backlog — but the work
    // is redundant (only the last run can matter) and it all lands in one
    // frame.
    //
    // The flag is cleared BEFORE applyNavPriority runs, so an event fired
    // from inside the layout pass schedules exactly one follow-up frame
    // rather than being swallowed. No cancelAnimationFrame is needed: a
    // pending callback is always still the work we want, so the cheapest
    // correct behaviour is to keep it and drop the duplicate request.
    //
    // A boolean rather than the rAF id, deliberately. Since nothing is ever
    // cancelled the id has no use, and claiming the slot BEFORE calling
    // requestAnimationFrame keeps this correct even where rAF runs its
    // callback synchronously (some test harnesses, and any polyfill that
    // falls back to a 0ms timer): storing the returned id afterwards would
    // overwrite the 0 the callback just wrote and wedge the scheduler shut.
    let navPriorityPending = false;
    function scheduleNavPriority() {
      if (navPriorityPending) return;
      navPriorityPending = true;
      requestAnimationFrame(function () {
        navPriorityPending = false;
        applyNavPriority();
        watchNavParts();
      });
    }

    // #1982: every part whose width enters fits() is watched, not just
    // .nav-right. The fit was right whenever it ran, but a part that changed
    // width after the last run left the strip as it was until a resize.
    // Measured at 1280px with an operator logo (branding.logoUrl): the last
    // run came at 358ms with .nav-brand 0px wide (the <img> swapped in, its
    // image not loaded), the image grew it to 144px at 2843ms, and Tools and
    // Analytics stayed under "More ▾" and the counter. Other such widths: the
    // links (a theme font), a late link, the bar itself (a scrollbar appearing
    // fires no resize event), .nav-right (the counter, see below).
    //
    // No loop, although the fit changes widths itself (links leave the strip,
    // More shows or hides): after each run watchNavParts() records every
    // part's width as the run left it, and the observer schedules a run only
    // for a width that differs from that record. The notifications the run
    // caused therefore compare equal and schedule nothing; a run can follow
    // only a width the run did not make. The scheduler keeps it to at most one
    // run a frame however many parts change together.
    //
    // Cost: the observer only calls back when a box changes size, so the
    // counter's text changing at the same width (the usual stats update) costs
    // nothing here, and nothing at all runs per WebSocket packet. The record
    // is one read per part (about 16) right after a run; it forces at most
    // the one layout the browser makes before the next paint anyway (measured
    // at 1280px: a run took 0.70-0.76ms before, 0.83-1.18ms with the record,
    // inside the same frame). The parts are re-read each run, so a link roles.js adds
    // later is watched and a removed one is unobserved; the set stays bounded
    // by the links in the bar.
    let navPartWidths = new Map();
    let watchedNavParts = [];
    // The width fits() reads for a part: the bar's box, else the intrinsic
    // width (0 while display:none, as for a link in More or a hidden More).
    function navPartWidth(el) {
      if (el === navTop) return navTop.clientWidth;
      return Math.max(el.getBoundingClientRect().width, el.scrollWidth);
    }
    const navPartsRO = typeof ResizeObserver === 'function'
      ? new ResizeObserver(function (entries) {
        for (let k = 0; k < entries.length; k++) {
          const el = entries[k].target;
          if (navPartWidths.has(el) && navPartWidth(el) !== navPartWidths.get(el)) {
            scheduleNavPriority();
            return;
          }
        }
      })
      : null;
    function watchNavParts() {
      const parts = [navTop, navBrand, navMoreWrap, navRightEl].concat(currentLinks()).filter(Boolean);
      if (navPartsRO) {
        watchedNavParts.forEach(function (el) {
          if (parts.indexOf(el) < 0 && navPartsRO.unobserve) navPartsRO.unobserve(el);
        });
        parts.forEach(function (el) {
          if (watchedNavParts.indexOf(el) < 0) navPartsRO.observe(el);
        });
      }
      watchedNavParts = parts;
      navPartWidths = new Map(parts.map(function (el) { return [el, navPartWidth(el)]; }));
    }

    // Run once on load, again after fonts settle (label widths shift),
    // and on resize (coalesced via the scheduler).
    // navPriorityFn is the SCHEDULER, not the raw layout pass, so external
    // callsites (updateNavStats) are coalesced automatically.
    navPriorityFn = scheduleNavPriority;
    applyNavPriority();
    watchNavParts();
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(scheduleNavPriority);
    }
    window.addEventListener('resize', scheduleNavPriority);
    // Re-apply on route change too: the active link gets bigger padding
    // (background pill), so which links fit can shift between pages.
    // Deferred by the scheduler, so the route handler's class toggles run first.
    window.addEventListener('hashchange', scheduleNavPriority);
    // ...and when the RIGHT side finishes growing. #navStats is filled from
    // /api/stats, which lands after DOMContentLoaded — measured on staging at
    // 1200px: stats responseEnd 2106ms vs domContentLoadedEventEnd 2046ms.
    // The load-time run therefore measured .nav-right at 212px instead of its
    // final 467px, under-reserving 255px, so fits() returned true with the
    // strip already too wide and the greedy loop stopped early. Nothing
    // re-measured afterwards, so links stayed inline underneath "More ▾"
    // until the next resize. Observing .nav-right closes that window for any
    // late-filling right-hand content, not just the stats.
    // .nav-right is one of the parts navPartsRO watches (#1982, above): its
    // scrollWidth is what fits() reads, and a counter tick that keeps the
    // width schedules nothing.

    // #1406: position the fixed dropdown relative to the More button on each open.
    // Required because .nav-more-menu is position:fixed (so it escapes
    // .nav-more-wrap's layout box and doesn't inflate the parent flex line).
    function positionMoreMenu() {
      var wr = navMoreWrap.getBoundingClientRect();
      navMoreMenu.style.top = (wr.bottom + 4) + 'px';
      navMoreMenu.style.right = (window.innerWidth - wr.right) + 'px';
      navMoreMenu.style.left = 'auto';
    }
    navMoreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const opening = !navMoreMenu.classList.contains('open');
      if (opening) positionMoreMenu();
      navMoreMenu.classList.toggle('open');
      navMoreBtn.setAttribute('aria-expanded', String(opening));
      if (opening) {
        var firstLink = navMoreMenu.querySelector('.nav-link');
        if (firstLink) firstLink.focus();
      }
    });
    // Re-position on window resize while open.
    window.addEventListener('resize', () => {
      if (navMoreMenu.classList.contains('open')) positionMoreMenu();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (navMoreMenu && navMoreMenu.classList.contains('open')) closeMoreMenu();
      if (navLinks.classList.contains('open')) closeNav();
    }
  });
  document.addEventListener('click', (e) => {
    if (navLinks.classList.contains('open') &&
        !navLinks.contains(e.target) &&
        !hamburger.contains(e.target)) {
      closeNav();
    }
    if (navMoreMenu && navMoreMenu.classList.contains('open') &&
        !navMoreMenu.contains(e.target) &&
        !navMoreBtn.contains(e.target)) {
      closeMoreMenu();
    }
  });

  // --- Favorites dropdown ---
  const favToggle = document.getElementById('favToggle');
  const favDropdown = document.getElementById('favDropdown');
  let favOpen = false;
  let favRenderGen = 0; // #1971, see renderFavDropdown
  // #1033: .top-nav has overflow:hidden (Priority+ relies on it) and hides
  // .nav-right on phones, so a dropdown inside it is clipped or never drawn.
  // It lives on <body> instead, position:fixed, placed on each open.
  document.body.appendChild(favDropdown);
  function positionFavDropdown() {
    const pos = favDropdownPosition(favToggle.getBoundingClientRect(),
      document.querySelector('.top-nav').getBoundingClientRect(), window.innerWidth);
    favDropdown.style.top = pos.top + 'px';
    favDropdown.style.right = pos.right + 'px';
  }

  // #1971: every way the menu closes also drops the answers still on their
  // way (favRenderGen), so an old answer never writes into a later menu.
  function closeFavDropdown() {
    favOpen = false;
    favRenderGen++;
    favDropdown.classList.remove('open');
  }
  function toggleFavDropdown() {
    if (favOpen) { closeFavDropdown(); return; }
    favOpen = true;
    renderFavDropdown();
    positionFavDropdown();
    favDropdown.classList.add('open');
  }
  favToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFavDropdown();
  });
  // #1971: a click on the star before this point was kept by the inline
  // script in index.html (same idea as Customize, #1815): open once now.
  if (window.__favEarly) {
    window.__favEarly.stop();
    if (window.__favEarly.clicked) toggleFavDropdown();
  }
  window.addEventListener('resize', () => { if (favOpen) positionFavDropdown(); });

  document.addEventListener('click', (e) => {
    // The bottom-nav More sheet's Favorites item (mobile-page-actions.js)
    // forwards to favToggle; its own click must not close what it opened.
    if (favOpen && !favDropdown.contains(e.target) &&
        !e.target.closest('.nav-fav-wrap, [data-mpa-mirror="favToggle"]')) {
      closeFavDropdown();
    }
  });

  // #1971: the menu draws every favourite at once, from what the page
  // already knows, and fills each row in place when its own answer arrives.
  // favRenderGen is bumped by every render and every close: an answer from an
  // older one is dropped.
  // Rewrites the three cells of a row; the link and its star stay, so focus
  // and the order of the rows are untouched.
  function setFavRow(row, name, meta, statusCls, label, iconId) {
    const st = row.querySelector('.fav-dd-status');
    st.className = 'fav-dd-status ' + statusCls;
    st.title = label;
    st.setAttribute('aria-label', label);
    st.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#' + iconId + '"/></svg>';
    row.querySelector('.fav-dd-name').textContent = name;
    row.querySelector('.fav-dd-meta').textContent = meta;
    row.dataset.state = label;
  }
  function favRowEl(pk, name) {
    const a = document.createElement('a');
    a.href = '#/nodes/' + pk;
    a.className = 'fav-dd-item';
    a.dataset.key = pk;
    for (const c of ['fav-dd-status', 'fav-dd-name', 'fav-dd-meta']) {
      const el = document.createElement('span');
      el.className = c;
      a.appendChild(el);
    }
    a.insertAdjacentHTML('beforeend', favStar(pk, 'fav-dd-star'));
    setFavRow(a, name, 'checking…', 'status-muted', 'checking', 'ph-circle-fill');
    return a;
  }
  function favKnownName(pk) {
    // Last health answer in the client cache, even an expired one.
    const c = _apiCache.get('/nodes/' + pk + '/health');
    return (c && c.data && c.data.node && c.data.node.name) || '';
  }
  // The row of a favourite in the menu that is on screen now.
  function favRowOf(pk) {
    for (const el of favDropdown.children) if (el.dataset && el.dataset.key === pk) return el;
    return null;
  }
  function renderFavDropdown() {
    const gen = ++favRenderGen;
    const favs = getFavorites();
    if (!favs.length) {
      favDropdown.innerHTML = '<div class="fav-dd-empty">No favorites yet.<br><small>Click the star on any node to add it.</small></div>';
      return;
    }
    favDropdown.textContent = '';
    for (const pk of favs) favDropdown.appendChild(favRowEl(pk, favKnownName(pk) || truncate(pk, 16)));
    // Footer action, separated from the favorites list by a top border. It is
    // deliberately not a favorite row (no star), so it carries no data-key the
    // star handler would act on.
    favDropdown.insertAdjacentHTML('beforeend',
      '<a href="#/analytics?tab=my-repeaters" class="fav-dd-item" style="border-top:1px solid var(--border)">'
      + '<span class="fav-dd-status"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-line"/></svg></span>'
      + '<span class="fav-dd-name">Monitor my repeaters</span>'
      + '<span class="fav-dd-meta"></span>'
      + '</a>');
    bindFavStars(favDropdown, () => renderFavDropdown());
    favDropdown.querySelectorAll('.fav-dd-item').forEach(a => {
      a.addEventListener('click', (e) => {
        if (e.target.closest('.fav-star')) { e.preventDefault(); return; }
        closeFavDropdown();
      });
    });
    const live = () => gen === favRenderGen && favOpen;
    // #902: one cached bulk roster, so a favorite that is also a reporting
    // observer is credited. It never holds a row: rows fill from the health
    // answer alone and are filled again if the roster arrives later.
    let observerIdx = null;
    const healths = new Map();
    const fill = (pk) => {
      const row = favRowOf(pk), h = healths.get(pk);
      if (!row || !h) return;
      const heardAt = getHealthLastHeard(h.node, h.stats);
      const status = getNodeHealth(h.node.role, heardAt, MyMeshObservers.reportedAt(observerIdx, pk)).status;
      const statusCls = getHealthStatusClass(h.node.role, status);
      const statusLabel = getHealthLabel(h.node.role, status) || 'unknown';
      setFavRow(row, h.node.name || truncate(pk, 12), heardAt ? timeAgo(heardAt) : 'never', statusCls, statusLabel, 'ph-circle-fill');
    };
    api('/observers', { ttl: CLIENT_TTL.observers }).catch(() => null).then(MyMeshObservers.index).then(idx => {
      if (!live() || !idx) return;
      observerIdx = idx;
      healths.forEach((_, pk) => fill(pk));
    }).catch(() => {});
    favs.forEach(pk => {
      api('/nodes/' + pk + '/health', { ttl: CLIENT_TTL.nodeHealth }).then(h => {
        if (!live()) return;
        healths.set(pk, h);
        fill(pk);
      }).catch(err => {
        if (!live()) return;
        const row = favRowOf(pk);
        if (!row) return;
        if (err && err.status === 404) setFavRow(row, truncate(pk, 16), 'not found', 'status-muted', 'not found', 'ph-question');
        else setFavRow(row, favKnownName(pk) || truncate(pk, 16), 'unavailable', 'status-muted', 'unavailable', 'ph-question');
      });
    });
  }

  // --- Search ---
  const searchToggle = document.getElementById('searchToggle');
  const searchOverlay = document.getElementById('searchOverlay');
  const searchInput = document.getElementById('searchInput');
  const searchResults = document.getElementById('searchResults');
  let searchTimeout = null;

  searchToggle.addEventListener('click', () => {
    searchOverlay.classList.toggle('hidden');
    if (!searchOverlay.classList.contains('hidden')) {
      searchInput.value = '';
      searchResults.innerHTML = '';
      searchInput.focus();
    }
  });
  searchOverlay.addEventListener('click', (e) => {
    if (e.target === searchOverlay) searchOverlay.classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
      e.preventDefault();
      searchOverlay.classList.remove('hidden');
      searchInput.value = '';
      searchResults.innerHTML = '';
      searchInput.focus();
    }
    if (e.key === 'Escape') searchOverlay.classList.add('hidden');
  });

  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimeout);
    const q = searchInput.value.trim();
    if (!q) { searchResults.innerHTML = ''; return; }
    searchTimeout = setTimeout(async () => {
      try {
        const [packets, nodes, channels] = await Promise.all([
          fetch('/api/packets?limit=5&hash=' + encodeURIComponent(q)).then(r => r.json()).catch(() => ({ packets: [] })),
          fetch('/api/nodes?search=' + encodeURIComponent(q)).then(r => r.json()).catch(() => []),
          fetch('/api/channels').then(r => r.json()).catch(() => [])
        ]);
        let html = '';
        const pktList = packets.packets || packets;
        if (Array.isArray(pktList)) {
          for (const p of pktList.slice(0, 5)) {
            html += `<div class="search-result-item" tabindex="0" role="option" data-href="#/packets/${p.packet_hash || p.hash || p.id}">
              <span class="search-result-type">Packet</span>${truncate(p.packet_hash || '', 16)} — ${payloadTypeName(p.payload_type)}</div>`;
          }
        }
        const nodeList = Array.isArray(nodes) ? nodes : (nodes.nodes || []);
        for (const n of nodeList.slice(0, 5)) {
          if (n.name && n.name.toLowerCase().includes(q.toLowerCase())) {
            html += `<div class="search-result-item" tabindex="0" role="option" data-href="#/nodes/${n.public_key}">
              <span class="search-result-type">Node</span>${escapeHtml(n.name)} — ${truncate(n.public_key || '', 16)}</div>`;
          }
        }
        const chList = Array.isArray(channels) ? channels : [];
        for (const c of chList) {
          if (c.name && c.name.toLowerCase().includes(q.toLowerCase())) {
            html += `<div class="search-result-item" tabindex="0" role="option" data-href="#/channels/${escapeHtml(c.channel_hash)}">
              <span class="search-result-type">Channel</span>${escapeHtml(c.name)}</div>`;
          }
        }
        if (!html) html = '<div class="search-no-results">No results found</div>';
        searchResults.innerHTML = html;
      } catch { searchResults.innerHTML = '<div class="search-no-results">Search error</div>'; }
    }, 300);
  });

  // #208 — Search results keyboard: click, Enter/Space, arrow-key navigation
  function activateSearchItem(item) {
    if (!item || !item.dataset.href) return;
    location.hash = item.dataset.href;
    searchOverlay.classList.add('hidden');
  }
  searchResults.addEventListener('click', (e) => {
    activateSearchItem(e.target.closest('.search-result-item'));
  });
  searchResults.addEventListener('keydown', (e) => {
    const item = e.target.closest('.search-result-item');
    if (!item) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activateSearchItem(item);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = item.nextElementSibling;
      if (next && next.classList.contains('search-result-item')) next.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = item.previousElementSibling;
      if (prev && prev.classList.contains('search-result-item')) prev.focus();
      else searchInput.focus();
    }
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const first = searchResults.querySelector('.search-result-item');
      if (first) first.focus();
    }
  });

  // --- Login ---
  // (removed — no auth yet)

  // --- Nav Stats ---
  // #491: all nav-only triggers share one foreground cadence. Shared api()
  // caching/invalidation and other /stats consumers remain independent.
  // Hardcoded for now; a later customizer setting can expose this interval.
  const NAV_STATS_INTERVAL_MS = 15000;
  let navStatsTimer = null;
  let navStatsFlashTimer = null;
  let navStatsLastStart = -Infinity;
  let navStatsInFlight = false;
  let navStatsActive = true;
  let navStatsWasHidden = document.hidden;

  function clearNavStatsTimers() {
    clearTimeout(navStatsTimer);
    clearTimeout(navStatsFlashTimer);
    navStatsTimer = navStatsFlashTimer = null;
    const el = document.getElementById('navStats');
    if (el) el.querySelectorAll('.stat-val').forEach(s => s.classList.remove('updated'));
  }

  async function updateNavStats() {
    try {
      // The scheduler owns retries too: api()'s automatic 503 retry loop
      // could otherwise fetch while hidden. Other consumers keep its default.
      const stats = await api('/stats', { ttl: CLIENT_TTL.stats, retry503: false });
      if (!navStatsActive || document.hidden) return;
      const el = document.getElementById('navStats');
      if (el) {
        el.innerHTML = `<span class="stat-val">${stats.totalPackets}</span> pkts · <span class="stat-val">${stats.totalNodes}</span> nodes · <span class="stat-val">${stats.totalObservers}</span> obs`;
        el.querySelectorAll('.stat-val').forEach(s => s.classList.add('updated'));
        clearTimeout(navStatsFlashTimer);
        navStatsFlashTimer = setTimeout(() => {
          navStatsFlashTimer = null;
          el.querySelectorAll('.stat-val').forEach(s => s.classList.remove('updated'));
        }, 600);
        // navPriorityFn IS the coalescing scheduler, so this cannot stack up
        // or rebuild the navigation for every WebSocket event.
        if (navPriorityFn) navPriorityFn();
      }
    } catch {}
  }

  function requestNavStats() {
    if (!navStatsActive || document.hidden || navStatsInFlight) return;
    const remaining = NAV_STATS_INTERVAL_MS - (performance.now() - navStatsLastStart);
    if (remaining > 0) {
      if (navStatsTimer === null) navStatsTimer = setTimeout(() => {
        navStatsTimer = null;
        requestNavStats();
      }, remaining);
      return;
    }
    clearTimeout(navStatsTimer);
    navStatsTimer = null;
    navStatsLastStart = performance.now();
    navStatsInFlight = true;
    updateNavStats().finally(() => {
      navStatsInFlight = false;
      if (!navStatsActive || document.hidden) return;
      navStatsTimer = setTimeout(() => {
        navStatsTimer = null;
        requestNavStats();
      }, Math.max(0, NAV_STATS_INTERVAL_MS - (performance.now() - navStatsLastStart)));
    });
  }

  function navStatsVisibilityChanged() {
    const wasHidden = navStatsWasHidden;
    navStatsWasHidden = document.hidden;
    if (document.hidden) clearNavStatsTimers();
    else if (wasHidden) {
      navStatsLastStart = -Infinity;
      requestNavStats();
    }
  }

  function suspendNavStats(event) {
    navStatsActive = false;
    clearNavStatsTimers();
    offWS(requestNavStats);
    document.removeEventListener('visibilitychange', navStatsVisibilityChanged);
    if (!event.persisted) {
      window.removeEventListener('pagehide', suspendNavStats);
      window.removeEventListener('pageshow', resumeNavStats);
    }
  }
  function resumeNavStats(event) {
    if (!event.persisted || navStatsActive) return;
    navStatsActive = true;
    navStatsWasHidden = document.hidden;
    navStatsLastStart = -Infinity;
    onWS(requestNavStats);
    document.addEventListener('visibilitychange', navStatsVisibilityChanged);
    requestNavStats();
  }

  onWS(requestNavStats);
  document.addEventListener('visibilitychange', navStatsVisibilityChanged);
  window.addEventListener('pagehide', suspendNavStats);
  window.addEventListener('pageshow', resumeNavStats);
  requestNavStats();

  // --- Theme Customization ---
  // Theme config plus the operator's display defaults (#969), then the
  // customizer v2 pipeline.
  bootSiteConfig(fetch('/api/config/theme', { cache: 'no-store' }), window.MeshConfigReady);

  // Navigate immediately — don't gate data-fetching pages on cosmetic theme fetch
  if (!location.hash || location.hash === '#/') location.hash = '#/home';
  else navigate();
});

/**
 * #969 — starts the customizer once both config fetches have settled: the
 * theme (/api/config/theme) and the client config (/api/config/client,
 * window.MeshConfigReady), which carries the operator's `timestamps` and
 * `moments.display` (roles.js keeps them as MC_OPERATOR_DISPLAY). One
 * init with every server default, so the customizer's phantom-override
 * cleanup never compares a viewer's value against a default that is about
 * to change. Either fetch may fail: a missing theme is {}, missing
 * operator values are the built-ins.
 * @param {Promise<Response>} themeRequest - the /api/config/theme fetch
 * @param {Promise} clientReady - window.MeshConfigReady
 * @returns {Promise<Object>} the config handed to the customizer
 */
function bootSiteConfig(themeRequest, clientReady) {
  return Promise.all([
    Promise.resolve(themeRequest).then(r => r.json()).catch(() => null),
    Promise.resolve(clientReady).catch(() => {}),
  ]).then(([theme]) => {
    // Customizer v2: set server defaults and run full pipeline
    // (reads localStorage overrides → merges → sets SITE_CONFIG → applies CSS → dispatches theme-changed)
    const cfg = window.withOperatorDisplayDefaults(theme, window.MC_OPERATOR_DISPLAY);
    if (window._customizerV2) window._customizerV2.init(cfg);
    else window.SITE_CONFIG = cfg; // fallback if customize-v2.js didn't load
    return cfg;
  });
}
window.bootSiteConfig = bootSiteConfig;

/**
 * Reusable ARIA tab-bar initialiser.
 * Adds role="tablist" to container, role="tab" + aria-selected to each button,
 * and arrow-key navigation between tabs.
 * @param {HTMLElement} container - the tab bar element
 * @param {Function} [onChange] - optional callback(activeBtn) on tab change
 */
function initTabBar(container, onChange) {
  if (!container || container.getAttribute('role') === 'tablist') return;
  container.setAttribute('role', 'tablist');
  const tabs = Array.from(container.querySelectorAll('button, [data-tab], [data-obs]'));
  tabs.forEach(btn => {
    btn.setAttribute('role', 'tab');
    const isActive = btn.classList.contains('active');
    btn.setAttribute('aria-selected', String(isActive));
    btn.setAttribute('tabindex', isActive ? '0' : '-1');
    // Link to panel if aria-controls target exists
    const panelId = btn.dataset.tab || btn.dataset.obs;
    if (panelId && document.getElementById(panelId)) {
      btn.setAttribute('aria-controls', panelId);
    }
  });
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('[role="tab"]');
    if (!btn || !container.contains(btn)) return;
    tabs.forEach(b => { b.setAttribute('aria-selected', 'false'); b.setAttribute('tabindex', '-1'); });
    btn.setAttribute('aria-selected', 'true');
    btn.setAttribute('tabindex', '0');
    if (onChange) onChange(btn);
  });
  container.addEventListener('keydown', (e) => {
    const btn = e.target.closest('[role="tab"]');
    if (!btn) return;
    let idx = tabs.indexOf(btn), next = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    tabs.forEach(b => { b.setAttribute('aria-selected', 'false'); b.setAttribute('tabindex', '-1'); });
    tabs[next].setAttribute('aria-selected', 'true');
    tabs[next].setAttribute('tabindex', '0');
    tabs[next].focus();
    tabs[next].click();
  });
}

// #258: columns are measured from at most COL_MEASURE_MAX_ROWS body rows. A body
// with fewer than COL_MEASURE_MIN_ROWS usable rows only gives provisional widths.
const COL_MEASURE_MAX_ROWS = 30;
const COL_MEASURE_MIN_ROWS = 5;

/**
 * #258: the body rows a column measurement can use, i.e. rows with exactly one
 * cell per header cell. A row that spans columns (a virtual-scroll spacer, "No
 * packets found", a group-detail row) belongs to no single column; measured by
 * index, it used to inflate column 0.
 */
function columnMeasureRows(tbody, colCount, limit) {
  const out = [];
  if (!tbody) return out;
  for (const row of tbody.rows) {
    const cells = row.children;
    if (cells.length !== colCount) continue;
    let spans = false;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i].colSpan > 1) { spans = true; break; }
    }
    if (spans) continue;
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

/** Saved column widths (percentages) for storageKey, or null if none are valid. */
function readSavedColumnWidths(storageKey, colCount) {
  const saved = localStorage.getItem(storageKey);
  if (!saved) return null;
  let widths;
  try { widths = JSON.parse(saved); } catch { return null; }
  if (!Array.isArray(widths) || widths.length !== colCount) return null;
  const sum = widths.reduce((s, w) => s + w, 0);
  return sum > 90 && sum < 110 ? widths : null;
}

// Max content width per column (header + rows), measured in auto layout without
// wrapping. TableResponsive's column hiding is lifted while measuring: the first
// measure runs before TableResponsive.register(), and a re-measure (#258) runs
// before it has marked the newly rendered cells, so without that the header and
// the rows would disagree on which columns exist.
function measureColumnWidths(table, ths, rows) {
  const tr = window.TableResponsive;
  const measure = () => {
    table.style.tableLayout = 'auto';
    table.style.width = 'auto';
    // The resize handles stick out of their th (right: -4px), which would add
    // to its scrollWidth; the first measure runs before they exist.
    const handles = table.querySelectorAll('.col-resize-handle');
    handles.forEach(h => { h.style.display = 'none'; });
    // Remove wrapping temporarily so we get true content width
    const cells = table.querySelectorAll('td, th');
    cells.forEach(c => { c.dataset.origWs = c.style.whiteSpace || ''; c.style.whiteSpace = 'nowrap'; });
    const widths = ths.map((th, i) => {
      let maxW = th.scrollWidth;
      rows.forEach(row => {
        const td = row.children[i];
        if (td) maxW = Math.max(maxW, td.scrollWidth);
      });
      return maxW + 4; // small padding buffer
    });
    cells.forEach(c => { c.style.whiteSpace = c.dataset.origWs || ''; delete c.dataset.origWs; });
    handles.forEach(h => { h.style.display = ''; });
    return widths;
  };
  return tr && typeof tr.unhidden === 'function' ? tr.unhidden(table, measure) : measure();
}

// Fit measured widths to the container: if the total is too wide, squish the
// widest columns first; if there is room left, give it to the 2 widest.
// `mins` (optional, px per column, from a <th data-min-width>) is a floor a
// squished column keeps; the other columns pay for it (#1329 review N2: the
// Observers Name cell keeps room for its badges at 1280 px).
function fitColumnWidths(widths, containerW, mins) {
  const fitted = squishColumnWidths(widths, containerW);
  if (!mins) return fitted;
  const floored = new Set();
  // Each round floors at least one more column, so at most n rounds.
  for (let round = 0; round < fitted.length; round++) {
    let deficit = 0;
    fitted.forEach((w, i) => {
      const m = mins[i] || 0;
      if (w < m) { deficit += m - w; fitted[i] = m; floored.add(i); }
    });
    if (deficit === 0) break;
    const free = fitted.map((w, i) => i).filter(i => !floored.has(i));
    if (!free.length) break;
    const freeTotal = free.reduce((s, i) => s + fitted[i], 0);
    const shaved = squishColumnWidths(free.map(i => fitted[i]), Math.max(0, freeTotal - deficit));
    free.forEach((i, k) => { fitted[i] = shaved[k]; });
  }
  return fitted;
}

function squishColumnWidths(widths, containerW) {
  const totalNeeded = widths.reduce((s, w) => s + w, 0);
  const finalWidths = [...widths];

  if (totalNeeded > containerW) {
    let excess = totalNeeded - containerW;
    const MIN_COL = 28;
    // Iteratively shave from widest columns
    while (excess > 0) {
      // Find current max width
      const maxW = Math.max(...finalWidths);
      if (maxW <= MIN_COL) break;
      // Find second-max to know our target
      const sorted = [...new Set(finalWidths)].sort((a, b) => b - a);
      const target = sorted.length > 1 ? Math.max(sorted[1], MIN_COL) : MIN_COL;
      // How many columns are at maxW?
      const atMax = finalWidths.filter(w => w >= maxW).length;
      const canShavePerCol = maxW - target;
      const neededPerCol = Math.ceil(excess / atMax);
      const shavePerCol = Math.min(canShavePerCol, neededPerCol);

      for (let i = 0; i < finalWidths.length; i++) {
        if (finalWidths[i] >= maxW) {
          const shave = Math.min(shavePerCol, excess);
          finalWidths[i] -= shave;
          excess -= shave;
          if (excess <= 0) break;
        }
      }
    }
  } else if (totalNeeded < containerW) {
    // Give surplus to the 2 widest columns (content-heavy ones)
    const surplus = containerW - totalNeeded;
    const indexed = finalWidths.map((w, i) => ({ w, i })).sort((a, b) => b.w - a.w);
    const topN = indexed.slice(0, Math.min(2, indexed.length));
    const topTotal = topN.reduce((s, x) => s + x.w, 0);
    topN.forEach(x => { finalWidths[x.i] += Math.round(surplus * (x.w / topTotal)); });
  }
  return finalWidths;
}

// Measure the columns from `rows` and set them as percentages of the table.
// #1878: fixed layout before the widths are set, and the nowrap measure,
// make a wrapping table shorter for a moment, and the browser pulls a page
// scrolled past it up for good (a redraw on a phone: 90 px at 375x560 on
// Analytics > Areas, theme-refresh). Runs fn with the table's box held at
// the height it had, then gives the box its own min-height back.
function withBoxHeightHeld(table, fn) {
  const box = table.parentElement;
  if (!box || !box.style) return fn();
  const min = box.style.minHeight;
  box.style.minHeight = box.offsetHeight + 'px';
  try { return fn(); } finally { box.style.minHeight = min; }
}

function applyMeasuredColumnWidths(table, ths, rows) {
  const containerW = table.parentElement.clientWidth;
  const mins = ths.map(th => Number(th.dataset && th.dataset.minWidth) || 0);
  const finalWidths = fitColumnWidths(measureColumnWidths(table, ths, rows), containerW,
    mins.some(m => m > 0) ? mins : null);
  table.style.width = '100%';
  const totalFinal = finalWidths.reduce((s, w) => s + w, 0);
  ths.forEach((th, i) => { th.style.width = (finalWidths[i] / totalFinal * 100) + '%'; });
}

/**
 * Make table columns resizable with drag handles. Widths saved to localStorage.
 * Call after table is in DOM. Re-call safe (idempotent per table).
 * Without saved widths the columns are measured from the header and the first
 * body rows; if the body has too few rows for that, once more when it fills (#258).
 * @param {string} tableSelector - CSS selector for the table
 * @param {string} storageKey - localStorage key for persisted widths
 */
function makeColumnsResizable(tableSelector, storageKey) {
  const table = document.querySelector(tableSelector);
  if (!table) return;
  const thead = table.querySelector('thead');
  if (!thead) return;
  const ths = Array.from(thead.querySelectorAll('tr:first-child th'));
  if (ths.length < 2) return;

  if (table.dataset.resizable) return;
  table.dataset.resizable = '1';

  const saved = readSavedColumnWidths(storageKey, ths.length);
  if (saved) {
    // Saved percentages — apply directly, no measurement
    table.style.tableLayout = 'fixed';
    table.style.width = '100%';
    ths.forEach((th, i) => { th.style.width = saved[i] + '%'; });
    addResizeHandles();
    return;
  }

  const tbody = table.querySelector('tbody');
  const authoredWidths = ths.map(th => th.style.width);
  const rows = columnMeasureRows(tbody, ths.length, COL_MEASURE_MAX_ROWS);
  withBoxHeightHeld(table, () => {
    table.style.tableLayout = 'fixed';
    applyMeasuredColumnWidths(table, ths, rows);
  });
  addResizeHandles();

  // #258: an (almost) empty first render, e.g. a quiet packets time window,
  // only gives provisional widths. Measure once more when real rows arrive,
  // unless the user has saved widths by then. Until then each body render costs
  // a cheap guard; after the re-measure the observer is gone.
  if (tbody && rows.length < COL_MEASURE_MIN_ROWS && typeof MutationObserver === 'function') {
    const filled = new MutationObserver(() => {
      if (!table.isConnected || readSavedColumnWidths(storageKey, ths.length)) { filled.disconnect(); return; }
      if (tbody.rows.length < COL_MEASURE_MIN_ROWS) return;
      const rowsNow = columnMeasureRows(tbody, ths.length, COL_MEASURE_MAX_ROWS);
      if (rowsNow.length < COL_MEASURE_MIN_ROWS) return;
      filled.disconnect();
      // Measure as the first time: the widths the page itself gave the header
      // cells, not the provisional ones.
      ths.forEach((th, i) => { th.style.width = authoredWidths[i]; });
      withBoxHeightHeld(table, () => applyMeasuredColumnWidths(table, ths, rowsNow));
    });
    filled.observe(tbody, { childList: true });
  }

  function addResizeHandles() {
  // Add resize handles
  ths.forEach((th, i) => {
    if (i === ths.length - 1) return;
    const handle = document.createElement('div');
    handle.className = 'col-resize-handle';
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = th.offsetWidth;
      const startTableW = table.offsetWidth;
      handle.classList.add('active');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      function onMove(e2) {
        const dx = e2.clientX - startX;
        const newW = Math.max(50, startW + dx);
        const delta = newW - th.offsetWidth;
        if (delta === 0) return;
        // Steal/give space from columns to the right, proportionally
        const rightThs = ths.slice(i + 1);
        const rightWidths = rightThs.map(t => t.offsetWidth);
        const rightTotal = rightWidths.reduce((s, w) => s + w, 0);
        if (rightTotal - delta < rightThs.length * 50) return; // can't squeeze below 50px each
        th.style.width = newW + 'px';
        const scale = (rightTotal - delta) / rightTotal;
        rightThs.forEach(t => { t.style.width = Math.max(50, t.offsetWidth * scale) + 'px'; });
      }
      function onUp() {
        handle.classList.remove('active');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        // Save as percentages
        const tableW = table.offsetWidth;
        const ws = ths.map(t => (t.offsetWidth / tableW * 100));
        localStorage.setItem(storageKey, JSON.stringify(ws));
        // Re-apply as percentages
        ths.forEach((t, j) => { t.style.width = ws[j] + '%'; });
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      }
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
    // Anchor the handle to static headers without overriding sticky headers.
    if (getComputedStyle(th).position === 'static') th.style.position = 'relative';
    th.appendChild(handle);
  });
  } // end addResizeHandles
}
