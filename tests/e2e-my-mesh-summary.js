'use strict';
/* #1303 M2: stubs for POST /api/my-mesh/summary in the My Mesh E2E suites.
 *
 * The cards used to read one GET /api/nodes/{pk}/health each; they now read
 * one summary for all. Suites whose fixtures are written as health payloads
 * turn them into summary entries with summaryEntry, the same mapping the
 * server makes (cmd/server/my_mesh_summary.go): the node's name, role and
 * position (lat/lon only with hasPosition),
 * the stats, the 24 h window, the Heard By counts, the direct reception
 * total and top five direct observers, and the advert intervals.
 *
 * summaryEntry is self-contained, so a suite that stubs api() inside the
 * page can ship it there as source: new Function('return ' + SOURCE)().
 */

function summaryEntry(key, h) {
  if (!h) return { key: key, found: false };
  var node = h.node || {};
  var direct = Array.isArray(h.directObservers) ? h.directObservers : [];
  var relay = Array.isArray(h.relayObservers) ? h.relayObservers : [];
  var hasPosition = node.lat != null && node.lon != null && !(node.lat === 0 && node.lon === 0);
  return {
    key: key,
    found: true,
    name: node.name == null ? null : node.name,
    role: node.role == null ? null : node.role,
    hasPosition: hasPosition,
    // #1303 M4: the node's position, only with hasPosition (as the server).
    lat: hasPosition ? node.lat : undefined,
    lon: hasPosition ? node.lon : undefined,
    stats: h.stats || null,
    activity24h: h.activity24h || null,
    days7: null,
    heard: {
      directCount: direct.length,
      relayCount: relay.length,
      // PR #1332 review F5: every direct observer's receptions, not the top 5's.
      directReceptions: direct.reduce(function (n, o) { return n + (o.packetCount == null ? 0 : o.packetCount); }, 0),
      top: direct.slice(0, 5).map(function (o) {
        return { id: o.observer_id, name: o.observer_name, snr: o.avgSnr == null ? null : o.avgSnr,
          count: o.packetCount == null ? 0 : o.packetCount, lastHeard: o.lastHeard || null };
      })
    },
    advertIntervals: h.advertIntervals || null,
    advertRouteBackfill: h.advertRouteBackfill,
    clockSkew: h.clockSkew || null,
    station: null,
    battery: null
  };
}

/** The response for keys, from entries by key (missing keys: not found). */
function summaryFor(keys, byKey) {
  return {
    nodes: (keys || []).map(function (k) { return byKey[k] || { key: k, found: false }; }),
    generatedAt: new Date().toISOString()
  };
}

/** The posted keys of a Playwright request to the summary. */
function postedKeys(request) {
  try { return JSON.parse(request.postData() || '{}').keys || []; } catch (_) { return []; }
}

module.exports = { summaryEntry, summaryFor, postedKeys, SOURCE: summaryEntry.toString() };
