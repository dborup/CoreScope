/* === CoreScope — live-seasonal.js === */
/* Live's seasonal overlay: now and then a small sleigh with Santa follows a
 * packet with a long hop along that packet's route on the map.
 *
 * Activation: config.json live.seasonal { enabled, minGapMinutes, minHopKm }
 * (served as /api/config/client `seasonal`, window.MC_SEASONAL_CFG), off
 * unless the operator sets enabled to true. minHopKm and minGapMinutes
 * (validated and clamped by the server) become this mount's long-hop
 * threshold and gap (resolveConfig); SANTA's values are only the fallback
 * when a value is missing. Off: live.js creates nothing at all (no toggle,
 * pane, rAF or listener). On: the sleigh toggle shows and the viewer may
 * turn Santa off (localStorage live-seasonal-off). Under reduced motion the
 * toggle shows off and disabled, with the reason, and nothing flies; live.js
 * follows changes of the media query.
 *
 * Trigger: only a packet group with a long hop, a resolved link between
 * two consecutive known positions on its route (longestHop: both ends known,
 * neither a ghost nor an uncertain 1-byte hop, adjacent on the route by the
 * `seq` live.js resolveHopPositions puts on each entry) of at least
 * the configured long-hop threshold (default SANTA.longHopKm). One sleigh at
 * a time, at least the configured gap (default SANTA.minGapMs) between
 * starts. On staging (72 h, Denmark) long links come in bursts: >= 100 km
 * is a median 14 packets an hour but 80 at p90, so the gap is what sets
 * the rate: 5 min about 8-10 flights an hour, 10 min about 4, 15 min about
 * 3, 30 min about 2.
 *
 * Flight: the sleigh follows the packet. onPacket returns { path, onHop }
 * and live.js passes onHop to animatePath for that path (the one with the
 * long hop), so the sleigh starts each leg when the packet does and takes
 * the packet's own leg time (SANTA.legMs, scaled by the VCR speed, held
 * while paused), straight in projected space as the packet's dot is. On
 * each leg the sprite is mirrored and rotated to face its way. After the
 * last hop it fades out. It only takes a packet whose path will be drawn
 * (deps.canAnimate: animatePath skips a path past its concurrency cap); a
 * watchdog lands it if the animation never starts (the gap is then given
 * back) or stalls. A Leaflet marker in its own pane under the tooltip and popup panes,
 * never interactive; our own small inline SVG (santaSvg), coloured by the
 * --seasonal-* CSS variables only.
 *
 * Cost: no canvas, and no loop while no sleigh flies. Per packet group
 * onPacket is one pass over that group's resolved positions (already built
 * for the packet animation) and a few comparisons. A flight moves one marker
 * with one rAF, at most once per gap: one DOM node at a time.
 *
 * Every dependency is injected so the logic runs in a vm sandbox
 * (test-live-seasonal.js). Customizer settings for these values come later
 * (AGENTS.md rule 8).
 */
'use strict';

(function () {
  var SANTA = { longHopKm: 100, minGapMs: 600000, legMs: 660, landMs: 400, stallMs: 4000 };

  // ── Activation ───────────────────────────────────────────────────────────
  // resolveConfig: only a boolean true switches it on. longHopKm and
  // minGapMs from the served minHopKm and minGapMinutes; a missing value
  // (or one that is not a positive number) falls back to SANTA's.
  function positive(v) { return typeof v === 'number' && isFinite(v) && v > 0; }
  function resolveConfig(raw) {
    var o = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: o.enabled === true,
      longHopKm: positive(o.minHopKm) ? o.minHopKm : SANTA.longHopKm,
      minGapMs: positive(o.minGapMinutes) ? o.minGapMinutes * 60000 : SANTA.minGapMs,
    };
  }

  // decide: visible = the toggle shows; animate = Santa may fly;
  // reduced = the toggle shows off and disabled.
  function decide(o) {
    var cfg = o.cfg || resolveConfig(null);
    var visible = cfg.enabled;
    return { visible: visible, animate: visible && !o.userOff && !o.reducedMotion, reduced: visible && !!o.reducedMotion };
  }

  function reducedMotionQuery(win) {
    return win && typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-reduced-motion: reduce)') : null;
  }
  function prefersReducedMotion(win) {
    var q = reducedMotionQuery(win);
    return !!(q && q.matches);
  }

  // ── Trigger ──────────────────────────────────────────────────────────────
  // createSantaGate: offer() once per packet group with its longest hop in
  // km; true = fly now. opts { longHopKm, minGapMs } override SANTA's.
  function createSantaGate(opts) {
    var o = Object.assign({}, SANTA, opts || {});
    var flying = false, lastStart = -Infinity, prevStart = -Infinity;
    return {
      offer: function (now, km, canFly) {
        if (flying || !canFly || !(km >= o.longHopKm) || now - lastStart < o.minGapMs) return false;
        flying = true; prevStart = lastStart; lastStart = now;
        return true;
      },
      land: function () { flying = false; },
      // refund: the flight never started; the gap is not used up.
      refund: function () { flying = false; lastStart = prevStart; },
      flying: function () { return flying; },
    };
  }

  // hopKm: great-circle distance between two [lat, lng] points.
  function hopKm(a, b) {
    var r = Math.PI / 180;
    var dLat = (b[0] - a[0]) * r, dLng = (b[1] - a[1]) * r;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // longestHop: the longest resolved link of a packet group's paths
  // ({ hopPositions } from live.js resolveHopPositions), or null. A link is
  // two entries next to each other on the route (seq differs by one, so a
  // dropped unknown hop between them breaks it), both known, neither a ghost
  // nor uncertain. Returns { km, from, to, path } with [lat, lng] ends in
  // the route's direction and the index of the path that holds it.
  function longestHop(paths) {
    var best = null;
    for (var i = 0; i < (paths || []).length; i++) {
      var hp = paths[i].hopPositions || [];
      for (var j = 1; j < hp.length; j++) {
        var a = hp[j - 1], b = hp[j];
        if (!a.known || !b.known || a.ghost || b.ghost || a.uncertain || b.uncertain) continue;
        if (a.seq == null || b.seq !== a.seq + 1 || !a.pos || !b.pos) continue;
        var from = [Number(a.pos[0]), Number(a.pos[1])], to = [Number(b.pos[0]), Number(b.pos[1])];
        var km = hopKm(from, to);
        if (isFinite(km) && (!best || km > best.km)) best = { km: km, from: from, to: to, path: i };
      }
    }
    return best;
  }

  // ── The sleigh ───────────────────────────────────────────────────────────
  // spriteTransform: the sprite faces west; mirror it for an eastward leg
  // and rotate it onto the leg (screen angle in degrees, y down).
  function spriteTransform(angle) {
    if (Math.abs(angle) < 90) return 'rotate(' + angle.toFixed(1) + 'deg) scaleX(-1)';
    var r = angle > 0 ? angle - 180 : angle + 180;
    return 'rotate(' + r.toFixed(1) + 'deg)';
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

  // flySanta: one flight along a packet's route (`points`, [lat, lng], the
  // same positions animatePath walks). hop(i, n) is animatePath's per-hop
  // call: the packet is at point i of n; the sleigh then flies leg i -> i+1
  // in SANTA.legMs (x speed(), held while paused()), or fades out after the
  // last point. No hop within SANTA.stallMs (not paused) lands it.
  // onDone(started) when it has landed or was cancelled; started is false
  // when the packet never reached its first hop.
  function flySanta(deps, points, onDone) {
    var L = deps.L, map = deps.map, doc = deps.doc;
    var raf = deps.raf || function (fn) { return requestAnimationFrame(fn); };
    var caf = deps.caf || function (id) { cancelAnimationFrame(id); };
    var later = deps.setTimeout || function (fn, ms) { return setTimeout(fn, ms); };
    var unlater = deps.clearTimeout || function (id) { clearTimeout(id); };
    var speed = deps.speed || function () { return 1; };
    var paused = deps.paused || function () { return false; };
    var el = null, marker = null, rafId = null, timer = null, done = false;
    var leg = null, landing = null, last = null;

    function project(ll, z) { var p = map.project(ll, z); return [p.x, p.y]; }
    function place(a, b, f) {
      var z = map.getZoom(), p = project(a, z), q = project(b, z);
      var ll = map.unproject([p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f], z);
      marker.setLatLng([ll.lat, ll.lng]);
    }
    function arm() {
      if (timer != null) unlater(timer);
      timer = later(function () {
        timer = null;
        if (paused()) arm(); else finish();
      }, SANTA.stallMs);
    }
    function wake() { if (rafId == null && !done) { last = null; rafId = raf(frame); } }
    function finish() {
      if (done) return;
      done = true;
      if (rafId != null) caf(rafId);
      if (timer != null) unlater(timer);
      rafId = null; timer = null;
      if (marker) map.removeLayer(marker);
      if (onDone) onDone(!!marker);
    }
    function show(at) {
      var pane = map.getPane('seasonalSanta') || map.createPane('seasonalSanta');
      pane.style.zIndex = '640'; // above markers (600), under tooltips (650) and popups (700)
      pane.style.pointerEvents = 'none';
      el = doc.createElement('div');
      el.className = 'live-santa-body';
      el.appendChild(santaSvg(doc));
      marker = L.marker(at, {
        icon: L.divIcon({ className: 'live-santa', html: el, iconSize: [120, 40], iconAnchor: [60, 20] }),
        pane: 'seasonalSanta', interactive: false, keyboard: false,
      }).addTo(map);
    }
    function frame(now) {
      rafId = null;
      var dt = last == null ? 0 : Math.min(32, now - last);
      last = now;
      if (!paused()) {
        if (leg) leg.f = Math.min(1, leg.f + dt * speed() / SANTA.legMs);
        if (landing) landing.f = Math.min(1, landing.f + dt / SANTA.landMs);
      }
      if (leg) place(leg.a, leg.b, leg.f);
      if (landing) {
        el.style.opacity = String(1 - landing.f);
        if (landing.f >= 1) { finish(); return; }
      }
      // Idle while it waits at a node for the packet's next hop.
      if ((leg && leg.f < 1) || landing) rafId = raf(frame);
    }

    arm();
    return {
      hop: function (i, n) {
        if (done || landing || !(i >= 0) || i >= points.length) return;
        if (!marker) show(points[i]);
        arm();
        if (i >= n - 1 || i >= points.length - 1) {
          leg = null;
          marker.setLatLng(points[i]);
          landing = { f: 0 };
        } else {
          leg = { a: points[i], b: points[i + 1], f: 0 };
          var pa = map.latLngToContainerPoint(leg.a), pb = map.latLngToContainerPoint(leg.b);
          el.style.transform = spriteTransform(Math.atan2(pb.y - pa.y, pb.x - pa.x) * 180 / Math.PI);
          marker.setLatLng(leg.a);
        }
        wake();
      },
      cancel: finish,
      element: function () { return el; },
    };
  }

  // create: the effect for one Live mount. Nothing flies before start() or
  // after stop(); stop() lands a sleigh that is in the air. deps.cfg is
  // resolveConfig's result: its longHopKm and minGapMs (SANTA's without).
  function create(deps) {
    var cfg = deps.cfg || resolveConfig(null);
    var longHopKm = positive(cfg.longHopKm) ? cfg.longHopKm : SANTA.longHopKm;
    var minGapMs = positive(cfg.minGapMs) ? cfg.minGapMs : SANTA.minGapMs;
    var now = deps.now || function () { return performance.now(); };
    // canAnimate: the packet's path will be drawn (animatePath skips a path
    // past its concurrency cap, and the sleigh only moves with the packet).
    var canAnimate = deps.canAnimate || function () { return true; };
    var gate = createSantaGate({ longHopKm: longHopKm, minGapMs: minGapMs });
    var flight = null, on = false;
    return {
      start: function () { on = true; },
      stop: function () {
        on = false;
        if (flight) flight.cancel();
        flight = null;
      },
      // onPacket: once per packet group, with longestHop(paths) and the
      // paths. Returns { path, onHop } when the sleigh is to follow
      // paths[path]: live.js passes onHop to that path's animatePath.
      onPacket: function (hop, paths) {
        if (!on || !hop || !(hop.km >= longHopKm) || gate.flying()) return null;
        var hp = paths && paths[hop.path] && paths[hop.path].hopPositions;
        var points = [];
        for (var i = 0; hp && i < hp.length; i++) points.push([Number(hp[i].pos[0]), Number(hp[i].pos[1])]);
        var canFly = points.length >= 2 && !!(deps.map && deps.L) && !deps.doc.hidden && canAnimate();
        if (!gate.offer(now(), hop.km, canFly)) return null;
        var f = flySanta(deps, points, function (started) {
          if (flight === f) flight = null;
          if (started) gate.land(); else gate.refund();
        });
        flight = f;
        return { path: hop.path, onHop: function (i, n) { f.hop(i, n); } };
      },
      santaFlying: function () { return !!flight; },
    };
  }

  window.LiveSeasonal = {
    SANTA: SANTA, STORAGE_KEY: 'live-seasonal-off',
    resolveConfig: resolveConfig, decide: decide,
    prefersReducedMotion: prefersReducedMotion, reducedMotionQuery: reducedMotionQuery,
    createSantaGate: createSantaGate, hopKm: hopKm, longestHop: longestHop,
    spriteTransform: spriteTransform, santaSvg: santaSvg, flySanta: flySanta, create: create,
  };
})();
