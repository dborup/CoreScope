/* #1183 M1 — the observer score: 100 minus the deductions of five
 * components, with an Offline observer capped (offlineCap, default 30).
 *
 *   Reporting  30  Stale −half, Offline or Unknown −all
 *                  (window.observerHealthStatus, the operator's
 *                  healthThresholds; no classifier of its own, #1563)
 *   Position   20  estimated postnummer −half, none −all
 *                  (ObserverPosition.positionState, #1182)
 *   Packets    20  last packet more than packetGapMinutes (60) older than
 *                  the last status −half, never a packet −all;
 *                  n/a when Offline or Unknown (Reporting covers it)
 *   Clock      20  naive timestamps −half, offset warning −half, critical
 *                  −all (window.observerSkewSeverity, the clock badge's
 *                  thresholds), capped at the weight; n/a with no
 *                  calibration samples and not naive
 *   Neighbours 10  a /neighbors report sent before but not in
 *                  neighborsStaleHours (48) −all; n/a when never sent (the
 *                  feature is opt-in and hardware-gated, #1867)
 *
 * The weights and thresholds come from /api/config/client observerScore
 * (window.OBSERVER_SCORE_CONFIG, validated by the server), else DEFAULTS.
 * Pure: every dependency can be injected; labels and details are plain
 * strings that never carry an observer's own text (render them with
 * textContent).
 */
(function () {
  'use strict';

  var DEFAULTS = {
    weights: { reporting: 30, position: 20, packets: 20, clock: 20, neighbors: 10 },
    packetGapMinutes: 60,
    neighborsStaleHours: 48,
    offlineCap: 30,
  };
  var WEIGHT_KEYS = ['reporting', 'position', 'packets', 'clock', 'neighbors'];
  var MIN = 60000, HOUR = 3600000;

  function root() { return typeof window !== 'undefined' ? window : {}; }

  function pick(v, def) {
    var n = Number(v);
    return v != null && v !== '' && isFinite(n) && n >= 0 ? n : def;
  }

  // resolveConfig(cfg) -> a full config; a missing or unusable member takes
  // its default (the server already validated the section as a whole).
  function resolveConfig(cfg) {
    cfg = cfg && typeof cfg === 'object' ? cfg : {};
    var w = cfg.weights && typeof cfg.weights === 'object' ? cfg.weights : {};
    var weights = {};
    for (var i = 0; i < WEIGHT_KEYS.length; i++) {
      var k = WEIGHT_KEYS[i];
      weights[k] = pick(w[k], DEFAULTS.weights[k]);
    }
    return {
      weights: weights,
      packetGapMinutes: pick(cfg.packetGapMinutes, DEFAULTS.packetGapMinutes),
      neighborsStaleHours: pick(cfg.neighborsStaleHours, DEFAULTS.neighborsStaleHours),
      offlineCap: Math.min(100, pick(cfg.offlineCap, DEFAULTS.offlineCap)),
    };
  }

  // toMs: an ISO string, epoch ms (number or digits) -> ms, else null.
  function toMs(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return isFinite(v) ? v : null;
    var s = String(v);
    var ms = /^\d+$/.test(s) ? Number(s) : new Date(s).getTime();
    return isFinite(ms) ? ms : null;
  }

  function half(max) { return Math.round(max / 2); }

  function part(key, max, lost, label, detail, help) {
    return { key: key, max: max, lost: lost, state: lost <= 0 ? 'ok' : lost >= max ? 'bad' : 'partial', label: label, detail: detail, help: help };
  }
  function na(key, max, label, detail, help) {
    return { key: key, max: max, lost: 0, state: 'na', label: label, detail: detail, help: help };
  }

  function fmtDuration(ms) {
    var m = Math.round(ms / MIN);
    if (m < 120) return m + ' min';
    var h = Math.round(ms / HOUR);
    return h < 48 ? h + ' h' : Math.round(h / 24) + ' d';
  }

  // statusLabel: 'Online' | 'Stale' | 'Offline' | 'Unknown' from the
  // shared classifier.
  function statusLabel(o, classify, now) {
    var st = classify ? classify(o.last_seen, now) : null;
    var label = st && typeof st === 'object' ? st.label : st;
    return label === 'Online' || label === 'Stale' || label === 'Offline' ? label : 'Unknown';
  }

  function reporting(label, max) {
    if (label === 'Online') return part('reporting', max, 0, 'Reporting', 'Status: Online', 'reporting');
    if (label === 'Stale') return part('reporting', max, half(max), 'Stale status', 'Status: Stale', 'reporting');
    if (label === 'Offline') return part('reporting', max, max, 'Offline', 'Status: Offline', 'reporting');
    return part('reporting', max, max, 'No status received', 'Status: Unknown', 'reporting');
  }

  function position(o, max, positionState) {
    var s = positionState ? positionState(o) : (o.hasPosition === true ? 'gps' : 'none');
    if (s === 'gps') return part('position', max, 0, 'Own position', 'Position: GPS', 'position');
    if (s === 'approx') return part('position', max, half(max), 'Estimated position', 'Position: estimated from its neighbours (postnummer)', 'position');
    return part('position', max, max, 'Position missing', 'Position: none', 'position');
  }

  function packets(o, max, offline, gapMinutes) {
    if (offline) return na('packets', max, 'Packets: not scored while offline', 'Reporting already counts it', 'packets');
    var pkt = toMs(o.last_packet_at);
    if (pkt == null) return part('packets', max, max, 'No packet ever', 'Status reports arrive, but no packet has been seen', 'packets');
    var seen = toMs(o.last_seen);
    var gap = seen == null ? 0 : seen - pkt;
    if (gap > gapMinutes * MIN) {
      return part('packets', max, half(max), 'Packets lag the status', 'Last packet ' + Math.ceil(gap / MIN) + ' min before the last status', 'packets');
    }
    return part('packets', max, 0, 'Packets arriving', 'Last packet with the last status', 'packets');
  }

  function clock(o, max, calibration, severity) {
    var naive = o.clock_naive === true;
    var off = null;
    if (calibration && Number(calibration.samples) > 0 && calibration.offsetSec != null && calibration.offsetSec !== '') {
      var n = Number(calibration.offsetSec);
      if (isFinite(n)) off = n;
    }
    var sev = off != null && severity ? severity(off) : null;
    if (!naive && sev == null) return na('clock', max, 'Clock: not measured', 'No clock data for this observer', 'clock-offset');
    var lost = (naive ? half(max) : 0) + (sev === 'critical' ? max : sev === 'warning' ? half(max) : 0);
    lost = Math.min(max, lost);
    var bits = [];
    if (naive) bits.push('Naive timestamps');
    if (sev === 'critical' || sev === 'warning') bits.push('Clock off by ' + fmtDuration(Math.abs(off) * 1000));
    var detail = off != null ? 'Offset vs. the mesh: ' + Math.round(off) + ' s' : 'Offset vs. the mesh: not measured';
    return part('clock', max, lost, bits.length ? bits.join(', ') : 'Clock OK', detail, naive ? 'clock' : 'clock-offset');
  }

  function neighbors(o, max, now, staleHours) {
    var t = toMs(o.last_neighbors_report_at);
    if (t == null) return na('neighbors', max, 'Neighbour reports: not used', 'Opt-in, and not on every device', 'neighbors');
    var age = now - t;
    if (age > staleHours * HOUR) return part('neighbors', max, max, 'Neighbour reports stopped', 'Last report ' + fmtDuration(age) + ' ago', 'neighbors');
    return part('neighbors', max, 0, 'Neighbour reports arriving', 'Last report ' + fmtDuration(Math.max(0, age)) + ' ago', 'neighbors');
  }

  function depsOf(deps) {
    deps = deps || {};
    var w = root();
    var P = w.ObserverPosition;
    return {
      now: deps.now != null && isFinite(Number(deps.now)) ? Number(deps.now) : Date.now(),
      classify: typeof deps.classify === 'function' ? deps.classify : (typeof w.observerHealthStatus === 'function' ? w.observerHealthStatus : null),
      positionState: typeof deps.positionState === 'function' ? deps.positionState : (P && typeof P.positionState === 'function' ? P.positionState : null),
      severity: typeof deps.skewSeverity === 'function' ? deps.skewSeverity : (typeof w.observerSkewSeverity === 'function' ? w.observerSkewSeverity : null),
      config: resolveConfig(deps.config || w.OBSERVER_SCORE_CONFIG),
    };
  }

  function score(o, calibration, d) {
    o = o && typeof o === 'object' ? o : {};
    var cfg = d.config, w = cfg.weights;
    var label = statusLabel(o, d.classify, d.now);
    var offline = label === 'Offline' || label === 'Unknown';
    var components = [
      reporting(label, w.reporting),
      position(o, w.position, d.positionState),
      packets(o, w.packets, offline, cfg.packetGapMinutes),
      clock(o, w.clock, calibration, d.severity),
      neighbors(o, w.neighbors, d.now, cfg.neighborsStaleHours),
    ];
    var lost = 0;
    for (var i = 0; i < components.length; i++) lost += components[i].lost;
    var s = Math.max(0, Math.min(100, 100 - lost));
    var capped = false;
    if (offline && s > cfg.offlineCap) { s = cfg.offlineCap; capped = true; }
    return { score: s, capped: capped, components: components };
  }

  // compute(o, {now, calibration, classify, positionState, skewSeverity,
  // config}) -> {score, capped, components[]}.
  function compute(o, deps) {
    return score(o, deps && deps.calibration, depsOf(deps));
  }

  function idKey(id) { return id == null || id === '' ? null : String(id).toUpperCase(); }

  // indexCalibrations(list) -> Map(upper-case observerID -> calibration).
  function indexCalibrations(list) {
    var m = new Map();
    if (!Array.isArray(list)) return m;
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      var k = c && idKey(c.observerID);
      if (k) m.set(k, c);
    }
    return m;
  }

  // computeAll(observers, {calibrations, now, ...}) -> Map(o.id -> result),
  // one pass, one `now` and one resolved config for every row.
  function computeAll(observers, deps) {
    var out = new Map();
    if (!Array.isArray(observers)) return out;
    var d = depsOf(deps);
    var cals = indexCalibrations(deps && deps.calibrations);
    for (var i = 0; i < observers.length; i++) {
      var o = observers[i];
      var k = o && idKey(o.id);
      if (!k) continue;
      out.set(o.id, score(o, cals.get(k) || null, d));
    }
    return out;
  }

  // deductions(result) -> the components that lost points, largest first.
  function deductions(result) {
    var list = (result && result.components) || [];
    return list.filter(function (c) { return c.lost > 0; })
      .map(function (c, i) { return { c: c, i: i }; })
      .sort(function (a, b) { return b.c.lost - a.c.lost || a.i - b.i; })
      .map(function (x) { return x.c; });
  }

  // #1183 M3: the ONE clock-skew call the score uses, on the Observers
  // list, the detail page and My Mesh alike. The same path and TTL make the
  // three one cached request (app.js api()). A failed or odd answer is [],
  // so Clock is n/a, never a deduction.
  var CLOCK_SKEW_PATH = '/observers/clock-skew';
  var CLOCK_SKEW_TTL = 30000;
  function loadCalibrations(apiFn) {
    if (typeof apiFn !== 'function') return Promise.resolve([]);
    var req;
    try { req = apiFn(CLOCK_SKEW_PATH, { ttl: CLOCK_SKEW_TTL }); } catch (e) { return Promise.resolve([]); }
    return Promise.resolve(req).then(function (arr) { return Array.isArray(arr) ? arr : []; }, function () { return []; });
  }

  var api = {
    DEFAULTS: DEFAULTS, compute: compute, computeAll: computeAll, deductions: deductions,
    indexCalibrations: indexCalibrations, resolveConfig: resolveConfig,
    CLOCK_SKEW_PATH: CLOCK_SKEW_PATH, loadCalibrations: loadCalibrations,
  };
  if (typeof window !== 'undefined') window.ObserverScore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
