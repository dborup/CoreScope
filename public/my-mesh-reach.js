/* === CoreScope — my-mesh-reach.js (#1303 M4) ===
 *
 * "Who hears me" on a My Mesh card and the data of the opt-in map panel,
 * as pure functions (no DOM, no request; test-issue-1303-reach.js runs them
 * in Node). Both come from what the page already has:
 *
 *   - the summary's heard.top: at most 5 direct observers per node, hidden
 *     observers already removed by the server (#1303 M1);
 *   - the summary's lat/lon (only with hasPosition);
 *   - the /observers index (MyMeshObservers.index), for each observer's own
 *     position.
 *
 * Distances use the GPS position only (the observer's hasPosition, the
 * #1182 rule). A ≈ postnummer estimate is the centre of an area, so a
 * distance to it would be invented: such an observer is listed without a
 * distance and drawn without a line. An observer that is not in the index
 * (hidden, or gone since) is listed by the summary's name and never drawn.
 *
 * deps: { observers: MyMeshObservers, geo: GeoDistance }.
 */
'use strict';

(function (root) {
  var MAX_PER_NODE = 5;

  function num(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return NaN;
    return Number(v);
  }

  // [lat, lon] when both are finite, in range and not the 0,0 placeholder.
  function point(lat, lon) {
    var a = num(lat), o = num(lon);
    if (!isFinite(a) || !isFinite(o)) return null;
    if (a < -90 || a > 90 || o < -180 || o > 180) return null;
    if (a === 0 && o === 0) return null;
    return [a, o];
  }

  /** observerPoint(row) -> [lat, lon] | null: GPS only (#1182). */
  function observerPoint(o) {
    return o && o.hasPosition === true ? point(o.lat, o.lon) : null;
  }

  /** nodePoint(summaryEntry) -> [lat, lon] | null. */
  function nodePoint(s) {
    return s && s.found !== false && s.hasPosition === true ? point(s.lat, s.lon) : null;
  }

  function topOf(s) {
    var h = s && s.found !== false && s.heard;
    return h && Array.isArray(h.top) ? h.top.slice(0, MAX_PER_NODE) : [];
  }

  /**
   * hearers(summaryEntry, observerIndex, deps) -> rows, in the server's
   * order (most receptions first):
   *   { id, name, snr (number|null), count (number|null), lastHeard,
   *     point ([lat, lon]|null), km (number|null) }
   */
  function hearers(s, idx, deps) {
    var mine = nodePoint(s);
    return topOf(s).map(function (o) {
      var id = String(o && o.id || '');
      var row = deps.observers.match(idx, id);
      var at = observerPoint(row);
      var snr = num(o.snr), count = num(o.count);
      return {
        id: id,
        name: String(o && o.name || '') || id,
        snr: isFinite(snr) ? snr : null,
        count: isFinite(count) ? count : null,
        lastHeard: o && o.lastHeard || null,
        point: at,
        km: mine && at ? deps.geo.haversineKm(mine[0], mine[1], at[0], at[1]) : null
      };
    });
  }

  /** hearerMeta(row, geo) -> "SNR 7.3 dB · 11 km · 12 receptions". */
  function hearerMeta(h, geo) {
    var parts = [h.snr == null ? 'no SNR' : 'SNR ' + h.snr.toFixed(1) + ' dB'];
    parts.push(h.km == null ? 'position unknown' : geo.formatKm(h.km));
    if (h.count != null) parts.push(h.count + (h.count === 1 ? ' reception' : ' receptions'));
    return parts.join(' · ');
  }

  /**
   * mapData(list, observerIndex, deps) -> what the map panel draws:
   *   list: [{ key, name, s }] (s the summary entry), My nodes order;
   *   nodes:     [{ key, name, point }] (my nodes with a position);
   *   observers: [{ id, name, point }] (each positioned hearer once);
   *   lines:     [{ key, id, from, to, snr, km }] (at most 5 per node);
   *   unplaced:  my nodes not drawn (no position, or not found);
   *   bounds:    every drawn point, for the first fit.
   * O(N x 5) with one Map lookup per hearer.
   */
  function mapData(list, idx, deps) {
    var out = { nodes: [], observers: [], lines: [], unplaced: 0, bounds: [] };
    var seen = new Map();
    (Array.isArray(list) ? list : []).forEach(function (n) {
      var at = nodePoint(n && n.s);
      if (!at) { out.unplaced++; return; }
      out.nodes.push({ key: n.key, name: n.name, point: at });
      out.bounds.push(at);
      hearers(n.s, idx, deps).forEach(function (h) {
        if (!h.point) return;
        var id = h.id.toLowerCase();
        if (!seen.has(id)) {
          seen.set(id, true);
          out.observers.push({ id: h.id, name: h.name, point: h.point });
          out.bounds.push(h.point);
        }
        out.lines.push({ key: n.key, id: h.id, name: h.name, from: at, to: h.point, snr: h.snr, km: h.km });
      });
    });
    return out;
  }

  root.MyMeshReach = {
    MAX_PER_NODE: MAX_PER_NODE,
    observerPoint: observerPoint,
    nodePoint: nodePoint,
    hearers: hearers,
    hearerMeta: hearerMeta,
    mapData: mapData
  };
})(typeof window !== 'undefined' ? window : this);
