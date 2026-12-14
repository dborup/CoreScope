/* === CoreScope — live-seasonal.js === */
/* Live's seasonal overlay: Santa (now and then a small sleigh follows a
 * packet with a long hop along that packet's route on the map) and snow.
 *
 * Activation: config.json live.seasonal { enabled, santa: { enabled,
 * minGapMinutes, minHopKm }, snow: { enabled, mode, flakesPerPacket,
 * baseRate, maxFlakes } } (validated and clamped by the server, served as
 * /api/config/client `seasonal`, window.MC_SEASONAL_CFG; resolveConfig
 * fills a missing or unusable value with the default). The top-level
 * enabled is the master switch, off unless the operator sets it to true.
 * Master off: live.js creates nothing at all (no toggle, pane, canvas, rAF
 * or listener). Under it, each effect has its own switch (santa on, snow off
 * by default), and an effect that is on gets its own viewer toggle in
 * Live's options ("Santa", localStorage live-seasonal-off; "Snow",
 * live-seasonal-snow-off). Under reduced motion both toggles show off and
 * disabled, with the reason, and nothing moves; live.js follows changes of
 * the media query.
 *
 * Santa's trigger: only a packet group with a long hop, a resolved link
 * between two consecutive known positions on its route (longestHop: both
 * ends known, neither a ghost nor an uncertain 1-byte hop, adjacent on the
 * route by the `seq` live.js resolveHopPositions puts on each entry) of at
 * least santa.minHopKm. One sleigh at a time, at least santa.minGapMinutes
 * between starts. On staging (72 h, Denmark) long links come in bursts:
 * >= 100 km is a median 14 packets an hour but 80 at p90, so the gap is
 * what sets the rate: 5 min about 8-10 flights an hour, 10 min about 4,
 * 15 min about 3, 30 min about 2.
 *
 * Santa's flight: the sleigh follows the packet. onPacket returns { path,
 * onHop } and live.js passes onHop to animatePath for that path (the one
 * with the long hop), so the sleigh starts each leg when the packet does
 * and takes the packet's own leg time (deps.legMs(), read as the leg
 * starts: live.js answers the Matrix leg in Matrix mode; SANTA.legMs
 * without it; scaled by the VCR speed, held while paused), straight in
 * projected space as the packet's dot is. On each leg the sprite is mirrored and rotated to face its way.
 * After the last hop it fades out. It only takes a packet whose path will
 * be drawn (deps.canAnimate: animatePath skips a path past its concurrency
 * cap); a watchdog lands it if the animation never starts (the gap is then
 * given back) or stalls. A Leaflet marker in its own pane (640) under the
 * tooltip (650) and popup (700) panes, never interactive; our own small
 * inline SVG (santaSvg), coloured by the --seasonal-* CSS variables only.
 *
 * Snow (createSnow): one canvas in its own Leaflet pane (620: above the
 * markers, under the sleigh, the tooltips and the popups; pointer-events
 * none), kept on the map's container each frame, so it never paints over a
 * popup. "activity": snow.flakesPerPacket flakes per packet group and
 * nothing else; with no flake left the loop stops (no rAF, no timer).
 * "constant": a steady snow.baseRate flakes a second plus the packet
 * flakes. Hard cap snow.maxFlakes (a new flake past it is dropped, O(1)).
 * The canvas, the cap, the idle loop, the resize and visibilitychange
 * listeners (paused while the tab is hidden) are LiveCanvasOverlay's
 * (live-overlay.js). Colours from --seasonal-snow and --seasonal-snow-edge,
 * read at most once a second; no colour in this file.
 *
 * Frames: createFrameBus gives Santa and snow one requestAnimationFrame per
 * frame between them, and none while neither has a frame due.
 *
 * Cost: master off, nothing. Per packet group Santa's onPacket is one pass
 * over that group's resolved positions (already built for the packet
 * animation) and a few comparisons, and only when Santa is ready() (no
 * sleigh in the air, the gap over); otherwise O(1). Snow's is at most
 * flakesPerPacket pushes. A flight moves one marker, at most once per gap.
 * Snow draws all flakes as one path, one fill and one stroke, at most
 * ~30 fps.
 *
 * Every dependency is injected so the logic runs in a vm sandbox
 * (test-live-seasonal.js). Customizer settings for these values come later
 * (AGENTS.md rule 8).
 */
'use strict';

(function () {
  var SANTA = { longHopKm: 100, minGapMs: 600000, legMs: 660, landMs: 400, stallMs: 4000 };

  var SNOW = { mode: 'activity', flakesPerPacket: 2, baseRate: 2, maxFlakes: 150, minFrameMs: 33, colorMs: 1000 };
  var STORAGE_KEYS = { santa: 'live-seasonal-off', snow: 'live-seasonal-snow-off' };

  // ── Activation ───────────────────────────────────────────────────────────
  // resolveConfig: the served block with every value usable. Only a boolean
  // true switches the master or snow on; Santa is on unless santa.enabled is
  // false. A missing or unusable value is the default (the server has
  // already clamped and warned).
  function positive(v) { return typeof v === 'number' && isFinite(v) && v > 0; }
  function inRange(v, lo, hi) { return typeof v === 'number' && isFinite(v) && v >= lo && v <= hi; }
  function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
  function resolveConfig(raw) {
    var o = obj(raw), sa = obj(o.santa), sn = obj(o.snow);
    return {
      enabled: o.enabled === true,
      santa: {
        enabled: sa.enabled !== false,
        longHopKm: positive(sa.minHopKm) ? sa.minHopKm : SANTA.longHopKm,
        minGapMs: positive(sa.minGapMinutes) ? sa.minGapMinutes * 60000 : SANTA.minGapMs,
      },
      snow: {
        enabled: sn.enabled === true,
        mode: sn.mode === 'constant' ? 'constant' : 'activity',
        flakesPerPacket: inRange(sn.flakesPerPacket, 0, 10) ? Math.round(sn.flakesPerPacket) : SNOW.flakesPerPacket,
        baseRate: inRange(sn.baseRate, 0, 10) ? sn.baseRate : SNOW.baseRate,
        maxFlakes: inRange(sn.maxFlakes, 20, 400) ? Math.round(sn.maxFlakes) : SNOW.maxFlakes,
      },
    };
  }

  // decide for one effect ('santa' or 'snow'): visible = its toggle shows
  // (the master and the effect are on); animate = it may run; reduced = the
  // toggle shows off and disabled.
  function decide(o) {
    var cfg = o.cfg || resolveConfig(null);
    var fx = cfg[o.effect === 'snow' ? 'snow' : 'santa'];
    var visible = !!(cfg.enabled && fx && fx.enabled);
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
  // km; true = fly now. ready(now): no sleigh in the air and the gap is
  // over, i.e. a long hop now could fly. opts { longHopKm, minGapMs }
  // override SANTA's.
  function createSantaGate(opts) {
    var o = Object.assign({}, SANTA, opts || {});
    var flying = false, lastStart = -Infinity, prevStart = -Infinity;
    function ready(now) { return !flying && now - lastStart >= o.minGapMs; }
    return {
      ready: ready,
      offer: function (now, km, canFly) {
        if (!ready(now) || !canFly || !(km >= o.longHopKm)) return false;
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
  // in legMs() (x speed(), held while paused()), or fades out after the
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
    var legMs = deps.legMs || function () { return SANTA.legMs; };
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
        if (leg) leg.f = Math.min(1, leg.f + dt * speed() / leg.ms);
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
          leg = { a: points[i], b: points[i + 1], f: 0, ms: legMs() };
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

  // createSanta: Santa for one Live mount. Nothing flies before start() or
  // after stop(); stop() lands a sleigh that is in the air. deps.cfg is
  // resolveConfig(...).santa: its longHopKm and minGapMs (SANTA's without).
  function createSanta(deps) {
    var cfg = deps.cfg || resolveConfig(null).santa;
    var longHopKm = positive(cfg.longHopKm) ? cfg.longHopKm : SANTA.longHopKm;
    var minGapMs = positive(cfg.minGapMs) ? cfg.minGapMs : SANTA.minGapMs;
    var now = deps.now || function () { return performance.now(); };
    // canAnimate(k): the group's path k will be drawn (animatePath skips a
    // path past its concurrency cap, and the sleigh only moves with the
    // packet); live.js animates paths 0..k-1 first (#1305 N5).
    var canAnimate = deps.canAnimate || function () { return true; };
    var gate = createSantaGate({ longHopKm: longHopKm, minGapMs: minGapMs });
    var flight = null, on = false;
    function ready() { return on && gate.ready(now()); }
    return {
      start: function () { on = true; },
      stop: function () {
        on = false;
        if (flight) flight.cancel();
        flight = null;
      },
      // ready: started, no sleigh in the air and the gap over, so a long hop
      // now could fly. O(1).
      ready: ready,
      // onPacket: once per packet group, with its paths. Returns { path,
      // onHop } when the sleigh is to follow paths[path]: live.js passes
      // onHop to that path's animatePath. The routes are only searched for
      // a long hop when ready(): while a sleigh flies or the gap runs a
      // packet costs no pass over them (#1305 N2).
      onPacket: function (paths) {
        if (!ready()) return null;
        var hop = longestHop(paths);
        if (!hop || !(hop.km >= longHopKm)) return null;
        var hp = paths[hop.path].hopPositions;
        var points = [];
        for (var i = 0; i < hp.length; i++) points.push([Number(hp[i].pos[0]), Number(hp[i].pos[1])]);
        var canFly = points.length >= 2 && !!(deps.map && deps.L) && !deps.doc.hidden && canAnimate(hop.path);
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


  // ── Frames ───────────────────────────────────────────────────────────────
  // createFrameBus: raf/caf for several loops that share one real
  // requestAnimationFrame per frame. No callback waiting, no frame asked.
  // A callback that throws is reported and the rest of the frame still runs:
  // the queue is swapped out first, so a throw would lose the others' frame
  // and stop their loops for good.
  function createFrameBus(raf, caf) {
    var queue = new Map(), seq = 0, id = null;
    function run(t) {
      id = null;
      var q = queue;
      queue = new Map();
      q.forEach(function (fn) {
        try { fn(t); } catch (e) { console.error('[seasonal] frame callback failed', e); }
      });
    }
    return {
      raf: function (fn) {
        var k = ++seq;
        queue.set(k, fn);
        if (id == null) id = raf(run);
        return k;
      },
      caf: function (k) {
        queue.delete(k);
        if (!queue.size && id != null) { caf(id); id = null; }
      },
      pending: function () { return queue.size; },
    };
  }

  // ── Snow ─────────────────────────────────────────────────────────────────
  // createSnow: snow for one Live mount. deps: { map, L, doc, win, raf, caf,
  // cfg (resolveConfig(...).snow), readVar(name), overlay }. The canvas sits
  // in the map's seasonalSnow pane and is moved onto the map container's
  // top-left each frame (the pane pans with the map).
  function createSnow(deps) {
    var O = deps.overlay || window.LiveCanvasOverlay;
    var cfg = deps.cfg || resolveConfig(null).snow;
    var map = deps.map, L = deps.L;
    var constant = cfg.mode === 'constant' && cfg.baseRate > 0;
    var color = '', edge = '', colorAt = -Infinity, acc = 0;
    var ov = null, container = map.getContainer();

    function pane() {
      var p = map.getPane('seasonalSnow') || map.createPane('seasonalSnow');
      p.style.zIndex = '620'; // above markers (600), under the sleigh (640), tooltips (650) and popups (700)
      p.style.pointerEvents = 'none';
      return p;
    }
    function place(canvas) {
      if (canvas.width !== container.clientWidth || canvas.height !== container.clientHeight) {
        canvas.width = container.clientWidth;
        canvas.height = container.clientHeight;
      }
      L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]));
    }
    function flake(W, fromPacket) {
      var r = 1.4 + Math.random() * 2.4;
      return {
        x: Math.random() * W,
        y: -r - Math.random() * (fromPacket ? 40 : 10),
        r: r,
        vy: 20 + Math.random() * 28 + r * 4, // px/s
        drift: 6 + Math.random() * 14,       // px/s of sideways sway
        phase: Math.random() * 6.283,
        wave: 30 + Math.random() * 40,
      };
    }
    // The colours are read at most once a second, not per frame, so a theme
    // switch shows within a second without a getComputedStyle per frame.
    function readColors(t) {
      if (t - colorAt < SNOW.colorMs) return;
      colorAt = t;
      color = String(deps.readVar('--seasonal-snow') || '').trim();
      edge = String(deps.readVar('--seasonal-snow-edge') || '').trim();
    }
    function draw(ctx, W, H, t, list, dt) {
      place(ov.canvas());
      if (constant) {
        acc += cfg.baseRate * dt / 1000;
        while (acc >= 1) { acc -= 1; ov.add(flake(W, false)); }
      }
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
      if (!color) return; // no --seasonal-snow: nothing to paint with
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = color;
      ctx.fill();
      if (edge) { ctx.lineWidth = 0.75; ctx.strokeStyle = edge; ctx.stroke(); }
      ctx.globalAlpha = 1;
    }

    return {
      start: function () {
        if (ov) return;
        acc = 0; colorAt = -Infinity;
        ov = O.create({
          container: container, parent: pane(), doc: deps.doc, win: deps.win, raf: deps.raf, caf: deps.caf,
          id: 'liveSeasonalCanvas', zIndex: 0, minFrameMs: SNOW.minFrameMs,
          maxParticles: cfg.maxFlakes,
          // activity: nothing is ever due, so the loop stops with the last flake.
          isDue: function () { return constant; },
          draw: draw,
        });
        ov.start();
        if (ov.canvas()) place(ov.canvas());
      },
      stop: function () {
        if (ov) ov.stop();
        ov = null; acc = 0;
      },
      // onPacket: once per packet group. Stops at the cap: O(flakesPerPacket).
      onPacket: function () {
        var c = ov && ov.canvas();
        if (!c) return;
        for (var i = 0; i < cfg.flakesPerPacket; i++) if (!ov.add(flake(c.width, true))) break;
      },
      count: function () { return ov ? ov.count() : 0; },
      running: function () { return !!ov && ov.running(); },
      canvas: function () { return ov ? ov.canvas() : null; },
      mode: function () { return constant ? 'constant' : 'activity'; },
    };
  }

  window.LiveSeasonal = {
    SANTA: SANTA, SNOW: SNOW, STORAGE_KEY: STORAGE_KEYS.santa, STORAGE_KEYS: STORAGE_KEYS,
    resolveConfig: resolveConfig, decide: decide,
    prefersReducedMotion: prefersReducedMotion, reducedMotionQuery: reducedMotionQuery,
    createSantaGate: createSantaGate, hopKm: hopKm, longestHop: longestHop,
    spriteTransform: spriteTransform, santaSvg: santaSvg, flySanta: flySanta,
    createSanta: createSanta,
    createFrameBus: createFrameBus, createSnow: createSnow,
  };
})();
