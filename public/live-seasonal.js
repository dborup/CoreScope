/* === CoreScope — live-seasonal.js === */
/* Live's seasonal overlay: snow driven by packet activity and a small
 * sleigh that flies a real packet's hop route.
 *
 * Activation (decide): config.json live.seasonal { enabled, from, to }
 * (served as /api/config/client `seasonal`, window.MC_SEASONAL_CFG) by the
 * viewer's local date; enabled:false is the operator's kill switch. Inside
 * the window the snowflake toggle shows and the viewer may turn it off
 * (localStorage live-seasonal-off). Reduced motion: no falling snow, no
 * flight. Outside the window live.js creates nothing at all.
 *
 * Snow: a gentle base snowfall plus a burst per packet group. The burst
 * shrinks as the rate rises (burstSize) so busy traffic gives heavier snow
 * without slamming into the cap at once. Caps: 300 flakes, 120 on narrow or
 * touch-only screens. Drawn at most ~30 fps with one fill (and one stroke)
 * per frame. The canvas, the loop and its listeners are LiveCanvasOverlay's
 * (live-overlay.js).
 *
 * Santa: every SANTA.everyN-th packet, or one whose path has at least
 * SANTA.minHops hops (staging, 5000 packets: 16% have >= 8, 20% >= 4), flies
 * the packet's longest resolved route. One at a time, at least
 * SANTA.minGapMs between starts. A Leaflet marker in its own pane under the
 * tooltip and popup panes, never interactive. The sleigh is our own small
 * inline SVG (santaSvg), coloured by the --seasonal-* CSS variables.
 *
 * Every dependency is injected so the logic runs in a vm sandbox
 * (test-live-seasonal.js). Customizer settings for these values come later
 * (AGENTS.md rule 8).
 */
'use strict';

(function () {
  var DEFAULTS = { enabled: true, from: '12-01', to: '01-06' };
  var SNOW = { cap: 300, phoneCap: 120, phoneMaxWidth: 640, baseRate: 3, maxBurst: 4, rateTauMs: 5000, minFrameMs: 33 };
  var SANTA = { everyN: 50, minHops: 8, minGapMs: 30000, segmentMs: 1200, minFlightMs: 4000, maxFlightMs: 10000 };
  var DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  // ── Date window ──────────────────────────────────────────────────────────
  // parseMonthDay("12-01") -> 1201, or null when it is not a real MM-DD.
  function parseMonthDay(s) {
    var m = typeof s === 'string' && /^(\d{2})-(\d{2})$/.exec(s);
    if (!m) return null;
    var mo = Number(m[1]), d = Number(m[2]);
    if (mo < 1 || mo > 12 || d < 1 || d > DAYS[mo - 1]) return null;
    return mo * 100 + d;
  }

  function resolveConfig(raw) {
    raw = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: raw.enabled !== false,
      from: parseMonthDay(raw.from) != null ? raw.from : DEFAULTS.from,
      to: parseMonthDay(raw.to) != null ? raw.to : DEFAULTS.to,
    };
  }

  // inWindow: the local calendar date of `date` lies in [from, to], both
  // inclusive; a window whose end is before its start wraps the new year.
  function inWindow(date, from, to) {
    var f = parseMonthDay(from), t = parseMonthDay(to);
    if (f == null || t == null) return false;
    var k = (date.getMonth() + 1) * 100 + date.getDate();
    return f <= t ? (k >= f && k <= t) : (k >= f || k <= t);
  }

  // decide: visible = the snowflake toggle shows; animate = snow and Santa run.
  function decide(o) {
    var cfg = o.cfg || resolveConfig(null);
    var visible = !!cfg.enabled && inWindow(o.date, cfg.from, cfg.to);
    return { visible: visible, animate: visible && !o.userOff && !o.reducedMotion };
  }

  function prefersReducedMotion(win) {
    return !!(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }
  function touchOnly(win) {
    return !!(win && typeof win.matchMedia === 'function' && win.matchMedia('(hover: none) and (pointer: coarse)').matches);
  }

  // ── Snow sizing ──────────────────────────────────────────────────────────
  function flakeCap(width, coarse) {
    return (coarse || width <= SNOW.phoneMaxWidth) ? SNOW.phoneCap : SNOW.cap;
  }

  // createRateMeter: an exponentially decaying packet rate (per second).
  function createRateMeter(tauMs) {
    var r = 0, last = null;
    function decayed(now) { return last == null ? 0 : r * Math.exp(-Math.max(0, now - last) / tauMs); }
    return {
      hit: function (now) { r = decayed(now) + 1000 / tauMs; last = now; return r; },
      rate: decayed,
    };
  }

  // burstSize: flakes per packet group. 4 up to 1 pkt/s, then 4/sqrt(rate),
  // at least 1: flakes per second (rate x burst) still rises with traffic.
  function burstSize(rate) {
    var r = rate > 1 ? rate : 1;
    return Math.max(1, Math.min(SNOW.maxBurst, Math.round(SNOW.maxBurst / Math.sqrt(r))));
  }

  function createSnow(deps) {
    var O = deps.overlay || window.LiveCanvasOverlay;
    var now = deps.now || function () { return performance.now(); };
    var baseRate = deps.baseRate == null ? SNOW.baseRate : deps.baseRate;
    var meter = createRateMeter(SNOW.rateTauMs);
    var color = '', edge = '', colorAt = -Infinity, acc = 0;
    var ov = O.create({
      container: deps.container, doc: deps.doc, win: deps.win, raf: deps.raf, caf: deps.caf,
      id: 'liveSeasonalCanvas', zIndex: 450, minFrameMs: SNOW.minFrameMs,
      maxParticles: function () { return flakeCap(deps.container.clientWidth, deps.coarse); },
      isDue: function () { return baseRate > 0; },
      draw: draw,
    });

    function flake(W, burst) {
      var r = 1.4 + Math.random() * 2.4;
      return {
        x: Math.random() * W,
        y: -r - Math.random() * (burst ? 40 : 10),
        r: r,
        vy: 20 + Math.random() * 28 + r * 4,  // px/s
        drift: 6 + Math.random() * 14,        // px/s of sideways sway
        phase: Math.random() * 6.283,
        wave: 30 + Math.random() * 40,
      };
    }
    // The colours are read at most once a second, not per frame, so a theme
    // switch shows within a second without a getComputedStyle per frame.
    function readColors(t) {
      if (t - colorAt < 1000) return;
      colorAt = t;
      color = (deps.readVar('--seasonal-snow') || '').trim() || '#ffffff';
      edge = (deps.readVar('--seasonal-snow-edge') || '').trim();
    }
    function draw(ctx, W, H, t, list, dt) {
      acc += baseRate * dt / 1000;
      while (acc >= 1) { acc -= 1; ov.add(flake(W, false)); }
      readColors(t);
      var s = dt / 1000;
      ctx.beginPath();
      for (var i = 0; i < list.length; i++) {
        var p = list[i];
        p.y += p.vy * s;
        p.x += Math.sin(p.phase + p.y / p.wave) * p.drift * s;
        if (p.y - p.r > H) { p.dead = true; continue; }
        ctx.moveTo(p.x + p.r, p.y);
        ctx.arc(p.x, p.y, p.r, 0, 6.283);
      }
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = color;
      ctx.fill();
      if (edge) { ctx.lineWidth = 0.75; ctx.strokeStyle = edge; ctx.stroke(); }
      ctx.globalAlpha = 1;
    }

    return {
      start: function () { ov.start(); },
      stop: function () { ov.stop(); acc = 0; },
      onPacket: function () {
        var c = ov.canvas();
        if (!c) return;
        var n = burstSize(meter.hit(now()));
        for (var i = 0; i < n; i++) if (!ov.add(flake(c.width, true))) break;
      },
      count: ov.count,
      running: ov.running,
      canvas: ov.canvas,
    };
  }

  // ── Santa ────────────────────────────────────────────────────────────────
  // createSantaGate: offer() once per packet group; true = fly now.
  function createSantaGate(opts) {
    var o = Object.assign({}, SANTA, opts || {});
    var count = 0, flying = false, lastStart = -Infinity;
    return {
      offer: function (now, hops, canFly) {
        count++;
        if (flying || !canFly || now - lastStart < o.minGapMs) return false;
        if (count < o.everyN && !(hops >= o.minHops)) return false;
        flying = true; lastStart = now; count = 0;
        return true;
      },
      land: function () { flying = false; },
      flying: function () { return flying; },
    };
  }

  function longestRoute(paths) {
    var best = null;
    for (var i = 0; i < (paths || []).length; i++) {
      var hp = paths[i].hopPositions;
      if (hp && hp.length >= 2 && (!best || hp.length > best.length)) best = hp;
    }
    return best;
  }

  // santaRoute: constant speed along the points ([lat, lng]), one
  // SANTA.segmentMs per hop within [minFlightMs, maxFlightMs].
  function santaRoute(points) {
    var cum = [0];
    for (var i = 1; i < points.length; i++) {
      var dy = points[i][0] - points[i - 1][0], dx = points[i][1] - points[i - 1][1];
      cum.push(cum[i - 1] + Math.sqrt(dx * dx + dy * dy));
    }
    var total = cum[cum.length - 1];
    function seg(f) {
      var dist = Math.max(0, Math.min(1, f)) * total;
      var k = 1;
      while (k < cum.length - 1 && cum[k] < dist) k++;
      return { k: k, dist: dist };
    }
    return {
      duration: Math.max(SANTA.minFlightMs, Math.min(SANTA.maxFlightMs, (points.length - 1) * SANTA.segmentMs)),
      at: function (f) {
        if (!(total > 0)) return points[0].slice();
        var s = seg(f), a = points[s.k - 1], b = points[s.k];
        var len = cum[s.k] - cum[s.k - 1];
        var u = len > 0 ? (s.dist - cum[s.k - 1]) / len : 1;
        return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
      },
      headingEast: function (f) {
        if (!(total > 0)) return false;
        var s = seg(f);
        return points[s.k][1] > points[s.k - 1][1];
      },
    };
  }

  // santaSvg: two reindeer, reins, a sleigh and Santa, facing west (the
  // sprite is mirrored for an eastward leg). Built with createElementNS:
  // no HTML string. Colours are the --seasonal-* variables (live.css).
  var SANTA_SHAPES = [
    ['path', 'live-santa-rein', 'M8 17 Q40 11 76 21'],
    ['path', 'live-santa-runner', 'M66 34 L103 34 Q109 34 110 29 M76 28 L76 34 M97 28 L97 34'],
    ['path', 'live-santa-sleigh', 'M70 20 L101 20 Q106 20 106 14 L111 14 Q111 28 99 28 L75 28 Q70 28 70 24 Z'],
    ['circle', 'live-santa-suit', 91, 15, 6],
    ['path', 'live-santa-fur', 'M84.5 10.5 Q88 17 91 10.5 Z'],
    ['circle', 'live-santa-face', 88, 9, 3],
    ['path', 'live-santa-suit', 'M84.6 7.4 Q88 3.6 91.8 6 L96 3 Q93.4 7.6 91.4 8 Z'],
    ['circle', 'live-santa-fur', 96.4, 3, 1.5],
    ['path', 'live-santa-fur', 'M84.2 7 L91.6 7 L91.6 8.8 L84.2 8.8 Z'],
  ];
  function deerShapes(ox, nose) {
    return [
      ['path', 'live-santa-deer-line', 'M' + (ox + 6) + ' 24 l-3 6 M' + (ox + 9) + ' 25 l-1 6 M' + (ox + 15) + ' 25 l2 6 M' + (ox + 18) + ' 24 l4 5'],
      ['ellipse', 'live-santa-deer', ox + 12, 21.5, 9, 4.6],
      ['path', 'live-santa-deer', 'M' + (ox + 4) + ' 20 L' + (ox + 2) + ' 15 L' + (ox + 6) + ' 14 L' + (ox + 8) + ' 19 Z'],
      ['ellipse', 'live-santa-deer', ox + 2.4, 14.6, 3.4, 2.5],
      ['path', 'live-santa-antler', 'M' + (ox + 3) + ' 12.4 l-1.4 -5 M' + (ox + 2.2) + ' 9.6 l-2 -1.4 M' + (ox + 4) + ' 12.4 l2.4 -4.6 M' + (ox + 5.4) + ' 9.6 l2 -0.6'],
      ['circle', nose ? 'live-santa-nose' : 'live-santa-deer', ox - 0.8, 15, 1.2],
    ];
  }
  function santaSvg(doc) {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = doc.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '-2 0 116 38');
    svg.setAttribute('width', '120');
    svg.setAttribute('height', '40');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'live-santa-sprite');
    var shapes = deerShapes(4, true).concat(deerShapes(30, false), SANTA_SHAPES);
    for (var i = 0; i < shapes.length; i++) {
      var s = shapes[i];
      var n = doc.createElementNS(NS, s[0]);
      n.setAttribute('class', s[1]);
      if (s[0] === 'path') n.setAttribute('d', s[2]);
      else if (s[0] === 'circle') { n.setAttribute('cx', s[2]); n.setAttribute('cy', s[3]); n.setAttribute('r', s[4]); }
      else { n.setAttribute('cx', s[2]); n.setAttribute('cy', s[3]); n.setAttribute('rx', s[4]); n.setAttribute('ry', s[5]); }
      svg.appendChild(n);
    }
    return svg;
  }

  // flySanta: one flight on the Leaflet map; onDone() when it has landed or
  // was cancelled.
  function flySanta(deps, points, onDone) {
    var L = deps.L, map = deps.map, doc = deps.doc;
    var raf = deps.raf || function (fn) { return requestAnimationFrame(fn); };
    var caf = deps.caf || function (id) { cancelAnimationFrame(id); };
    var now = deps.now || function () { return performance.now(); };
    var pane = map.getPane('seasonalSanta') || map.createPane('seasonalSanta');
    pane.style.zIndex = '640'; // above markers (600), under tooltips (650) and popups (700)
    pane.style.pointerEvents = 'none';
    var route = santaRoute(points);
    var el = doc.createElement('div');
    el.className = 'live-santa-body';
    el.appendChild(santaSvg(doc));
    var marker = L.marker(route.at(0), {
      icon: L.divIcon({ className: 'live-santa', html: el, iconSize: [120, 40], iconAnchor: [60, 20] }),
      pane: 'seasonalSanta', interactive: false, keyboard: false,
    }).addTo(map);
    var t0 = now(), rafId = null, east = null, done = false;
    function finish() {
      if (done) return;
      done = true;
      if (rafId != null) caf(rafId);
      rafId = null;
      map.removeLayer(marker);
      if (onDone) onDone();
    }
    function frame() {
      rafId = null;
      var f = (now() - t0) / route.duration;
      if (f >= 1) { finish(); return; }
      marker.setLatLng(route.at(f));
      var e = route.headingEast(f);
      if (e !== east) { east = e; el.classList.toggle('is-east', e); }
      el.style.opacity = String(Math.min(1, f / 0.08, (1 - f) / 0.08));
      rafId = raf(frame);
    }
    el.style.opacity = '0';
    rafId = raf(frame);
    return { cancel: finish, element: function () { return el; } };
  }

  // create: the whole effect for one Live mount.
  function create(deps) {
    var now = deps.now || function () { return performance.now(); };
    var snow = createSnow(deps);
    var gate = createSantaGate();
    var flight = null;
    return {
      start: function () { snow.start(); },
      stop: function () {
        snow.stop();
        if (flight) flight.cancel();
        flight = null;
      },
      // onPacket: once per packet group. hops = its longest path's hop
      // count; route = the longest resolved hop positions ({pos}) or null.
      onPacket: function (hops, route) {
        snow.onPacket();
        if (!snow.canvas()) return;
        var canFly = !!(route && route.length >= 2 && deps.map && deps.L && !deps.doc.hidden);
        if (!gate.offer(now(), hops, canFly)) return;
        var pts = route.map(function (h) { return [Number(h.pos[0]), Number(h.pos[1])]; });
        flight = flySanta(deps, pts, function () { flight = null; gate.land(); });
      },
      snowCount: snow.count,
      snowRunning: snow.running,
      santaFlying: function () { return !!flight; },
    };
  }

  window.LiveSeasonal = {
    DEFAULTS: DEFAULTS, SNOW: SNOW, SANTA: SANTA, STORAGE_KEY: 'live-seasonal-off',
    resolveConfig: resolveConfig, inWindow: inWindow, decide: decide,
    prefersReducedMotion: prefersReducedMotion, touchOnly: touchOnly,
    flakeCap: flakeCap, createRateMeter: createRateMeter, burstSize: burstSize,
    createSnow: createSnow, createSantaGate: createSantaGate, longestRoute: longestRoute,
    santaRoute: santaRoute, flySanta: flySanta, create: create,
  };
})();
