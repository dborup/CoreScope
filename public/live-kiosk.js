/* === CoreScope — live-kiosk.js === */
/* #883 M1 — Live TV/kiosk mode: #/live?kiosk=1&tour=<areaKey>,…&every=60.
 * #883 M2 — the TV layout: big-number tiles, large Moments and a kiosk
 * theme (&theme=dark|light|auto, dark by default, never saved).
 *
 * live.js owns the page, the map and body.kiosk (the CSS that hides the
 * chrome); this module owns the tour, the idle cursor, the start overlay
 * and the exit. Every dependency is injected (create(deps)), so the logic
 * runs in a vm sandbox with a fake DOM and a fake clock
 * (test-883-kiosk-params.js, test-883-kiosk-tour.js).
 *
 * A tour step is an `areas` entry (/api/config/areas/polygons), the only
 * config object with geometry. A step moves the camera only: the packet
 * stream, the nodes and the counters stay whole-mesh. Steps follow the URL
 * (the server's response order is random), at most MAX_STEPS.
 *
 * Hot path: none. Nothing here runs per packet. The tour is one chained
 * setTimeout per step (no setInterval), the areas are fetched once per
 * mount, and a step makes no request. Pointer moves only store a time.
 *
 * Big numbers (M2, plan §4.3): packets/min is Live's own 60 s count, handed
 * in on its 2 s tick (setRate); active nodes come from two bulk reads,
 * /api/nodes/network-status (whole mesh) and the cached /api/analytics/areas
 * (the current tour area), once per 60 s while the tab shows and never
 * while it is hidden; the records are the newest rolling Moments
 * (onMoment). A tile writes its text only when the text changes.
 *
 * Nothing is persisted: kiosk is on by URL only, the tour never writes the
 * hash or localStorage, and exiting strips the kiosk params from the hash.
 *
 * #1040 M1, one Danish area: a link with a DAGI param (kommune=, landsdel=,
 * dkregion=, postnr=) is one fixed view of that area. live.js hands in the
 * area's name and the bounds of the outline DagiOutline already fetched
 * (showArea); the controller fits them with fly() (the safe-area inset,
 * maxZoom 12, reduced motion) and again once per burst of the map's own
 * resize events (fullscreen, a rotated phone, a resized window): Leaflet
 * fires those once the container has its new size, which Live sets on a
 * debounce after the window's resize, so a window listener would fit to
 * the old size. The area wins over a tour in the same link: the tour
 * is skipped with the "Skipped" note and its areas are not fetched. The
 * area comes from the link only (DagiFilter saves nothing in kiosk), and
 * exiting strips the DAGI param too.
 *
 * #1040 M2, its numbers: packets/min counts only the packets that pass the
 * area's member filter (live.js keeps a second 60 s window for it, handed
 * in on the same 2 s tick with the time of the last one); the area part of
 * the active tile and the busiest record are the area's own 24 h numbers
 * from /api/analytics/dagi-area, which replaces the analytics/areas read,
 * so an area kiosk still makes 2 bulk reads per 60 s and none while
 * hidden. A quiet line says so when no packet has passed for QUIET_MS
 * ("Quiet in Aarhus · 37 packets heard here in 24 h"), or at once when the
 * area has no node. Moments (live.js) show only those of the area's nodes.
 *
 * #883 M3, running for days: every 6 h (owner decision 6) the controller
 * asks live.js to remount Live in place (destroy() + init() in the same
 * document, so browser fullscreen stays), at a step boundary with no Moments
 * card up; the step it was due to show carries over to the new mount through
 * module state (a hard reload starts at step 1). The deadline is wall clock,
 * checked by one heartbeat; a heartbeat that runs late means the machine
 * slept, and the tour re-anchors from now. While visible it holds a Screen
 * Wake Lock (re-taken when the browser drops it), re-seeds Moments and
 * reads the numbers on every socket (re)open, and turns on version-notice's
 * auto-reload. The remount hands the auto-reload and the kiosk theme to the
 * next mount (handingOver()): no off/on, no theme flip and back.
 *
 * XSS: area keys and labels come from the operator's config, node names
 * from the mesh; all of them reach the page through textContent only. No
 * innerHTML.
 */
'use strict';

(function () {
  var EVERY_MIN = 15;          // s; time for a fly plus reading
  var EVERY_MAX = 3600;
  var EVERY_DEFAULT = 60;
  var MAX_STEPS = 12;          // the regionGroups cap
  var IDLE_MS = 3000;          // cursor and exit button hide after this
  var IDLE_MIN_REARM_MS = 250; // the idle timeout re-arms at most this often
  var OVERLAY_MS = 15000;      // the start overlay leaves on its own
  var NOTE_MS = 10000;         // "Skipped: …" stays this long
  var RESUME_MIN_MS = 60000;
  var RESUME_MAX_MS = 300000;
  var NUMBERS_POLL_MS = 60000; // network-status + analytics/areas (or dagi-area), while visible
  // #1040 M2: an area kiosk with no packet in the area for this long says
  // it is quiet. Hardcoded for now (AGENTS.md rule 8: a customizer
  // setting later).
  var QUIET_MS = 5 * 60000;
  var RATE_WINDOW_MS = 60000; // packets/min
  // A read this recent is not repeated on a socket reopen: live.js reads
  // through api()'s 30 s client cache, so it would get the same answer.
  var NUMBERS_FRESH_MS = 30000;
  // The server's default Moments recordWindowHours: a record older than
  // this is no longer the rolling record, and the label says "24 h".
  var RECORD_WINDOW_MS = 24 * 3600 * 1000;
  var THEMES = ['dark', 'light', 'auto'];
  var THEME_DEFAULT = 'dark';
  var REMOUNT_MS_DEFAULT = 6 * 3600000;   // #883 M3, owner decision 6
  var REMOUNT_MS_MIN = 3600000;
  var REMOUNT_MS_MAX = 24 * 3600000;
  var BEAT_MS = 60000;         // the heartbeat: remount deadline, sleep/wake
  var WAKE_GAP_MS = 2 * BEAT_MS; // a heartbeat later than this: the machine slept
  var CARRY_MS = 60000;        // a remount's step carry-over is used within this
  var REFIT_MS = 250;          // #1040 M1: an area refits this long after a resize burst
  var MAX_ZOOM = 12;           // a fit never zooms in further
  // #1040 M1: DagiFilter's params, most specific first (dagi-filter.js
  // PARAMS; test-1040-kiosk-area.js holds the two lists equal).
  var AREA_PARAMS = ['postnr', 'kommune', 'landsdel', 'dkregion'];
  var TILES = ['rate', 'active', 'records'];   // the HUD order
  // #968 M2 — the screen's text and tile size and its edge margin. 'auto'
  // is live.css's own steps by viewport; the inset is % of the short side.
  var SCALES = ['auto', 1, 1.25, 1.5, 2];
  var INSET_MIN = 0, INSET_MAX = 10, INSET_DEFAULT = 3; // live.css --kiosk-safe-inset
  // #968 M1 — the operator preset (config.json "kiosk", served on
  // /api/config/client, window.MC_KIOSK_CFG): one rule for the link parser,
  // the tests and the server's bounds (cmd/server/kiosk_config.go). It fills
  // what a kiosk=1 link does not say; it never turns kiosk on. The idle,
  // resume, poll, Moments refresh and card cap stay fixed (owner decision
  // on #968).
  // #968 M2: scale and safeInsetVmin are also the viewer's (VIEWER_KEYS,
  // Customize → Display → Live kiosk, SITE_CONFIG.kiosk); display() puts the
  // viewer over the preset.
  var SETTINGS = {
    KEYS: ['tour', 'everySeconds', 'theme', 'tiles', 'remountHours', 'scale', 'safeInsetVmin'],
    VIEWER_KEYS: ['scale', 'safeInsetVmin'],
    DEFAULTS: { tour: [], everySeconds: EVERY_DEFAULT, theme: THEME_DEFAULT, tiles: TILES.slice(), remountHours: REMOUNT_MS_DEFAULT / 3600000,
      scale: 'auto', safeInsetVmin: INSET_DEFAULT },
    LIMITS: { everySeconds: [EVERY_MIN, EVERY_MAX], remountHours: [REMOUNT_MS_MIN / 3600000, REMOUNT_MS_MAX / 3600000], tour: [0, MAX_STEPS],
      safeInsetVmin: [INSET_MIN, INSET_MAX] },
    TILES: TILES,
    THEMES: THEMES,
    SCALES: SCALES,
    valid: function (key, val) {
      var lim = SETTINGS.LIMITS[key];
      switch (key) {
        case 'everySeconds':
          return typeof val === 'number' && isFinite(val) && Math.floor(val) === val && val >= lim[0] && val <= lim[1];
        case 'remountHours':
          return typeof val === 'number' && isFinite(val) && val >= lim[0] && val <= lim[1];
        case 'theme':
          return THEMES.indexOf(val) !== -1;
        case 'tiles':
          return Array.isArray(val) && val.length > 0 && val.every(function (t) { return TILES.indexOf(t) !== -1; });
        case 'tour':
          return Array.isArray(val) && val.length <= lim[1] && val.every(function (k) { return typeof k === 'string'; });
        case 'scale':
          return SCALES.indexOf(val) !== -1;
        case 'safeInsetVmin':
          return typeof val === 'number' && isFinite(val) && val >= lim[0] && val <= lim[1];
        default:
          return false;
      }
    },
    // A section over the defaults. The lists are cleaned first (keys
    // trimmed and capped, tiles deduped in HUD order); any other bad or
    // missing value is the default, so a hand-edited config never breaks
    // the page.
    resolve: function (sec) {
      var src = sec && typeof sec === 'object' && !Array.isArray(sec) ? sec : {};
      var own = function (k) { return Object.prototype.hasOwnProperty.call(src, k); };
      var tour = own('tour') && Array.isArray(src.tour) ? src.tour.filter(function (k) { return typeof k === 'string'; })
        .map(function (k) { return k.trim(); }).filter(Boolean).slice(0, MAX_STEPS) : [];
      var tiles = own('tiles') && Array.isArray(src.tiles) ? TILES.filter(function (t) { return src.tiles.indexOf(t) !== -1; }) : [];
      return {
        tour: tour,
        everySeconds: own('everySeconds') && SETTINGS.valid('everySeconds', src.everySeconds) ? src.everySeconds : EVERY_DEFAULT,
        theme: own('theme') && SETTINGS.valid('theme', src.theme) ? src.theme : THEME_DEFAULT,
        tiles: tiles.length ? tiles : TILES.slice(),
        remountHours: own('remountHours') && SETTINGS.valid('remountHours', src.remountHours) ? src.remountHours : REMOUNT_MS_DEFAULT / 3600000,
        scale: own('scale') && SETTINGS.valid('scale', src.scale) ? src.scale : 'auto',
        safeInsetVmin: own('safeInsetVmin') && SETTINGS.valid('safeInsetVmin', src.safeInsetVmin) ? src.safeInsetVmin : INSET_DEFAULT
      };
    },
    // #968 M2 — the screen's scale and inset: per key the viewer's value
    // (SITE_CONFIG.kiosk), then the operator preset, then auto / 3. No link
    // parameter sets them.
    display: function (viewer, preset) {
      var p = SETTINGS.resolve(preset);
      var v = viewer && typeof viewer === 'object' && !Array.isArray(viewer) ? viewer : {};
      var pick = function (k) {
        return Object.prototype.hasOwnProperty.call(v, k) && SETTINGS.valid(k, v[k]) ? v[k] : p[k];
      };
      return { scale: pick('scale'), safeInsetVmin: pick('safeInsetVmin') };
    }
  };

  // Module state, so it survives an in-place remount (not a reload).
  var carry = null;            // { hash, step, at, quiet } from the mount that remounted
  var remountOverrideMs = null; // test-only: the soak test's short interval
  var remounts = 0;

  // ── URL ─────────────────────────────────────────────────────────────────
  // params: URLSearchParams (or anything with get()). Only kiosk=1 turns
  // kiosk on; tour/every are parsed regardless and the caller decides.
  // #968 M1 — preset: the operator's (window.MC_KIOSK_CFG), or none. Per
  // key the link wins, then the preset, then the built-in default. A link's
  // tour= (even empty: a static view) replaces the preset tour; an every= or
  // theme= the link cannot use falls back to the preset. The tiles and the
  // remount interval come from the preset only.
  function parseKioskParams(params, preset) {
    var get = function (k) { return params && typeof params.get === 'function' ? params.get(k) : null; };
    var p = SETTINGS.resolve(preset);
    var rawTour = get('tour');
    var tour = rawTour == null ? p.tour : String(rawTour).split(',')
      .map(function (s) { return s.trim(); })
      .filter(Boolean)
      .slice(0, MAX_STEPS);
    var every = parseInt(get('every'), 10);
    if (isNaN(every)) every = p.everySeconds;
    every = Math.min(EVERY_MAX, Math.max(EVERY_MIN, every));
    var theme = get('theme');
    if (THEMES.indexOf(theme) === -1) theme = p.theme;
    // #1040 M1: the link's DAGI area, the most specific param with a value.
    var area = null;
    AREA_PARAMS.some(function (k) {
      var v = get(k);
      v = v == null ? '' : String(v).trim();
      if (v) area = { param: k, code: v };
      return !!v;
    });
    return { kiosk: get('kiosk') === '1', tour: tour, every: every, theme: theme,
      tiles: p.tiles, remountMs: p.remountHours * 3600000, area: area };
  }

  // ── #968 M2: scale and inset on body.kiosk ──────────────────────────────
  // d: display()'s result. Only a value that differs from live.css's own
  // (auto, 3vmin) is set inline, so a screen with none set is unchanged;
  // clearDisplay() takes both off when kiosk ends.
  function applyDisplay(style, d) {
    if (!style || !d) return;
    if (d.scale === 'auto') style.removeProperty('--kiosk-scale');
    else style.setProperty('--kiosk-scale', String(d.scale));
    if (d.safeInsetVmin === INSET_DEFAULT) style.removeProperty('--kiosk-safe-inset');
    else style.setProperty('--kiosk-safe-inset', d.safeInsetVmin + 'vmin');
  }

  function clearDisplay(style) {
    if (!style) return;
    style.removeProperty('--kiosk-scale');
    style.removeProperty('--kiosk-safe-inset');
  }

  // The inset in px for a w x h viewport (the tour's map padding).
  function insetPx(vmin, w, h) {
    return Math.round(vmin / 100 * Math.min(w, h));
  }

  // The fit options of every kiosk fit (a tour step, an area): the inset
  // keeps the area clear of TV overscan, and maxZoom keeps a small area
  // from filling the screen with one street.
  function fitOptions(vmin, w, h) {
    var pad = insetPx(vmin, w, h);
    return { padding: [pad, pad], maxZoom: MAX_ZOOM };
  }

  // The hash to leave kiosk by: the same route without kiosk/tour/every/
  // theme and without the DAGI area (#1040: the viewer's own Live and saved
  // choice come back).
  function stripKioskParams(hash) {
    var h = String(hash || '');
    var q = h.indexOf('?');
    var route = (q === -1 ? h : h.slice(0, q)) || '#/live';
    if (q === -1) return route;
    var params = new URLSearchParams(h.slice(q + 1));
    ['kiosk', 'tour', 'every', 'theme'].concat(AREA_PARAMS).forEach(function (k) { params.delete(k); });
    var rest = params.toString();
    return rest ? route + '?' + rest : route;
  }

  // The remount interval: 6 h unless given, clamped to 1–24 h.
  function remountDelayMs(ms) {
    var v = Number(ms);
    if (!(v > 0)) return REMOUNT_MS_DEFAULT;
    return Math.min(REMOUNT_MS_MAX, Math.max(REMOUNT_MS_MIN, v));
  }

  function resumeAfterMs(everyS) {
    return Math.min(RESUME_MAX_MS, Math.max(RESUME_MIN_MS, 2 * everyS * 1000));
  }

  // ── Theme ───────────────────────────────────────────────────────────────
  /* o: { get() → 'dark'|'light', apply(theme) } — apply must not persist
   * (app.js applyThemeTransient). auto keeps the viewer's theme. Returns
   * the restore for destroy(), or null when nothing changed. restore puts
   * the viewer's theme back once, and only while kiosk's is still the one
   * showing (a toggle in another tab meanwhile wins). */
  function applyKioskTheme(theme, o) {
    if ((theme !== 'dark' && theme !== 'light') || !o || typeof o.apply !== 'function' || typeof o.get !== 'function') return null;
    var prev = o.get();
    if (prev === theme) return null;
    o.apply(theme);
    var done = false;
    return function restore() {
      if (done) return;
      done = true;
      if (prev && o.get() === theme) o.apply(prev);
    };
  }

  // ── Big numbers: formatting and the view model ──────────────────────────
  function count(v) {
    var n = typeof v === 'number' ? v : (typeof v === 'string' && v !== '' ? Number(v) : NaN);
    return isFinite(n) && n >= 0 ? n : null;
  }
  function fmtCount(v) {
    var n = count(v);
    return n === null ? '—' : String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function fmtKm(v) {
    var n = count(v);
    return n === null ? '—' : n.toFixed(1) + ' km';
  }
  function nodeName(n) {
    return (n && (n.name || (typeof n.publicKey === 'string' ? n.publicKey.slice(0, 8) : ''))) || '?';
  }
  // A record shown as "24 h" must be at most 24 h old, by its own time.
  function fresh(m, now) {
    return !!(m && typeof m.at === 'number' && isFinite(m.at) && now - m.at <= RECORD_WINDOW_MS);
  }
  // How old a moment is, for the busiest tile: it is a rolling record up to
  // 24 h old, so the tile must not read as "right now" when it is not.
  function ageText(at, now) {
    var s = Math.max(0, Math.round((now - at) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return s + ' s ago';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    return Math.round(s / 3600) + ' h ago';
  }
  var NO_RECORD = { value: '—', detail: 'since restart' };

  // #1040 M2: the row of a /api/analytics/dagi-area answer, or null.
  function overviewRow(o) {
    return o && typeof o === 'object' && o.row && typeof o.row === 'object' ? o.row : null;
  }
  // The area's name: the server's, else the step label.
  function areaName(row, label) {
    return (row && typeof row.name === 'string' && row.name) || (typeof label === 'string' ? label : '');
  }

  /* in: { rate, status ({active}), density ([{areaKey,label,active}]),
   *       area ({key,label} of the tour step, or null), momentsOn,
   *       link, busiest (LiveMoments.normalize() moments), now,
   *       dagi (#1040 M2: an area kiosk's /api/analytics/dagi-area answer) }
   * out: strings only — { rate, active, area, records: null | {link, busiest} }
   * With dagi, the area part is its row's name and active count and the
   * busiest record its busiestRepeaters[0] (24 h); density and the
   * busiest moment are not read. */
  function numbersModel(i) {
    var area = '';
    var row = overviewRow(i.dagi);
    if (i.dagi) {
      if (row && count(row.active) !== null) area = areaName(row, i.area && i.area.label) + ' ' + fmtCount(row.active);
    } else if (i.area && Array.isArray(i.density)) {
      for (var k = 0; k < i.density.length; k++) {
        var d = i.density[k];
        if (d && d.areaKey === i.area.key && count(d.active) !== null) {
          area = ((typeof d.label === 'string' && d.label) || i.area.label) + ' ' + fmtCount(d.active);
          break;
        }
      }
    }
    var out = { rate: fmtCount(i.rate), active: fmtCount(i.status && i.status.active), area: area, records: null };
    if (!i.momentsOn) return out;
    var l = fresh(i.link, i.now) && i.link.link ? i.link : null;
    var b = fresh(i.busiest, i.now) && i.busiest.node ? i.busiest : null;
    var win = b && count(b.windowMinutes);
    out.records = {
      link: l ? { label: 'Longest link (24 h)', value: fmtKm(l.link.distanceKm), detail: nodeName(l.link.a) + ' ↔ ' + nodeName(l.link.b) }
        : { label: 'Longest link (24 h)', value: NO_RECORD.value, detail: NO_RECORD.detail },
      busiest: i.dagi ? areaBusiest(i.dagi)
        : b ? { label: (win !== null ? 'Busiest (' + fmtCount(win) + ' min)' : 'Busiest repeater') + ' · ' + ageText(b.at, i.now), value: nodeName(b.node),
          detail: count(b.relays) !== null ? fmtCount(b.relays) + ' relays' : '' }
          : { label: 'Busiest repeater', value: NO_RECORD.value, detail: NO_RECORD.detail }
    };
    return out;
  }

  // #1040 M2 (owner decision 2): the area's top repeater by packets passed on;
  // "—" alone until the area's numbers are read. #1782: ranked by packets
  // another repeater passed on; "counting" until the first traffic count.
  function areaBusiest(o) {
    var list = o && Array.isArray(o.busiestRepeaters) ? o.busiestRepeaters : [];
    var r = list[0] && typeof list[0] === 'object' ? list[0] : null;
    var label = 'Most passed on (24 h)';
    if (!r) return { label: label, value: '—', detail: !overviewRow(o) ? '' : o.busiestPending === true ? 'counting' : 'none in 24 h' };
    return { label: label, value: nodeName(r),
      detail: count(r.passedOn) !== null ? fmtCount(r.passedOn) + ' passed on' : '' };
  }

  /* #1040 M2: the quiet line of an area kiosk, '' for none.
   * in: { name (the step label), overview (the dagi-area answer or null),
   *       lastAt (the last packet in the area, ms, or null), since (the
   *       mount), now }
   * An area with no node can pass no packet: it says so at once. Otherwise
   * the line shows after QUIET_MS without a packet in the area, counted
   * from the later of the mount and the last packet. */
  function quietLine(i) {
    var row = overviewRow(i.overview);
    var name = areaName(row, i.name);
    if (!name) return '';
    if (row && count(row.nodes) === 0) return 'No nodes in ' + name + ' yet';
    var from = Math.max(typeof i.lastAt === 'number' && isFinite(i.lastAt) ? i.lastAt : 0, i.since);
    if (i.now - from < QUIET_MS) return '';
    var heard = row ? count(row.heard) : null;
    if (heard === null) return 'Quiet in ' + name;
    var o = i.overview;
    var hours = o.partialWindow && count(o.coveredHours) ? Math.max(1, Math.round(o.coveredHours)) : 24;
    return 'Quiet in ' + name + ' · ' + fmtCount(heard) + (Math.round(heard) === 1 ? ' packet' : ' packets') +
      ' heard here in ' + hours + ' h';
  }

  /* #1040 M2: the times of the last windowMs, oldest first: add(t) one
   * packet, count(now) prunes and counts, last() the newest time ever
   * added (kept after it ages out), size() the times held. Pruned from the
   * front on every add and count: count() (Live's 2 s tick) compacts, so
   * it holds one window plus one tick of traffic; add() compacts once half
   * the array is pruned, so without a tick it holds two windows at most. */
  function createRateWindow(windowMs) {
    var times = [], head = 0, newest = null;
    function prune(now, compact) {
      while (head < times.length && now - times[head] >= windowMs) head++;
      if (head && (compact || head * 2 >= times.length)) { times = times.slice(head); head = 0; }
    }
    return {
      add: function (t) { times.push(t); newest = t; prune(t, false); },
      count: function (now) { prune(now, true); return times.length; },
      last: function () { return newest; },
      size: function () { return times.length; }
    };
  }

  // ── Geometry ────────────────────────────────────────────────────────────
  function num(v, lim) { return typeof v === 'number' && isFinite(v) && Math.abs(v) <= lim; }

  // [[south, west], [north, east]]. As on the server, a polygon of ≥3
  // points wins, otherwise the full box; null when that gives no
  // non-empty box (a bad point, zero area, a partial or inverted box).
  function areaBounds(a) {
    if (!a || typeof a !== 'object') return null;
    var s, w, n, e;
    if (Array.isArray(a.polygon) && a.polygon.length >= 3) {
      s = 90; w = 180; n = -90; e = -180;
      for (var i = 0; i < a.polygon.length; i++) {
        var p = a.polygon[i];
        if (!Array.isArray(p) || !num(p[0], 90) || !num(p[1], 180)) return null;
        s = Math.min(s, p[0]); n = Math.max(n, p[0]); w = Math.min(w, p[1]); e = Math.max(e, p[1]);
      }
    } else if (num(a.latMin, 90) && num(a.latMax, 90) && num(a.lonMin, 180) && num(a.lonMax, 180)) {
      s = a.latMin; n = a.latMax; w = a.lonMin; e = a.lonMax;
    } else {
      return null;
    }
    return n > s && e > w ? [[s, w], [n, e]] : null;
  }

  // keys (URL order) → steps. Exact key, then case-insensitive key (the
  // smallest key on a tie, so the random response order cannot matter),
  // never the label. Unknown keys and unusable geometry are skipped.
  function resolveSteps(keys, areas) {
    var out = { steps: [], skipped: [] };
    if (!Array.isArray(areas)) return out;
    var byKey = {}, byLower = {};
    areas.forEach(function (a) {
      if (!a || typeof a.key !== 'string' || !a.key) return;
      byKey[a.key] = a;
      var low = a.key.toLowerCase();
      if (!byLower[low] || a.key < byLower[low].key) byLower[low] = a;
    });
    (keys || []).forEach(function (k) {
      var a = Object.prototype.hasOwnProperty.call(byKey, k) ? byKey[k] : byLower[String(k).toLowerCase()];
      if (!a) { out.skipped.push({ key: k, reason: 'unknown' }); return; }
      var bounds = areaBounds(a);
      if (!bounds) { out.skipped.push({ key: k, reason: 'geometry' }); return; }
      out.steps.push({ key: a.key, label: (typeof a.label === 'string' && a.label) || a.key, bounds: bounds });
    });
    return out;
  }

  // ── Tour scheduler ──────────────────────────────────────────────────────
  /* o: { count, everyMs, resumeAfterMs, show(i), setTimeout, clearTimeout, now }
   * One chained setTimeout per step, its delay taken from now(). A fire that
   * missed the next boundary (sleep, a throttled tab; the plan's "late by
   * more than 2 × every" is one such case) re-anchors to now instead of
   * catching up, so no step is skipped or shown for 0 s. Paused while any
   * reason holds: interaction, hidden, mode (not LIVE). The end of a pause
   * resumes at the next step with a full step ahead. 0 or 1 steps arm no
   * timer at all.
   */
  function createTour(o) {
    var n = o.count, every = o.everyMs, resumeAfter = o.resumeAfterMs;
    var index = -1, stepTimer = null, resumeTimer = null, nextAt = 0, lastInteraction = 0;
    var reasons = { interaction: false, hidden: false, mode: false };
    var started = false, stopped = false, reanchors = 0;

    function paused() { return reasons.interaction || reasons.hidden || reasons.mode; }
    function clearStep() { if (stepTimer != null) { o.clearTimeout(stepTimer); stepTimer = null; } }
    function clearResume() { if (resumeTimer != null) { o.clearTimeout(resumeTimer); resumeTimer = null; } }
    function go(i) { index = i; o.show(i); }
    function arm(at) {
      clearStep();
      if (n < 2 || stopped || paused()) return;
      nextAt = at;
      stepTimer = o.setTimeout(fire, Math.max(0, at - o.now()));
    }
    function fire() {
      stepTimer = null;
      if (stopped || paused()) return;
      var now = o.now();
      var next = nextAt + every;
      if (next <= now) { next = now + every; reanchors++; }
      go((index + 1) % n);
      arm(next);
    }
    function resume() {
      if (!started || stopped || n < 2 || paused()) return;
      go((index + 1) % n);
      arm(o.now() + every);
    }
    function armResume(ms) {
      clearResume();
      resumeTimer = o.setTimeout(function () {
        resumeTimer = null;
        var quiet = o.now() - lastInteraction;
        if (quiet < resumeAfter) { armResume(resumeAfter - quiet); return; }
        reasons.interaction = false;
        resume();
      }, ms);
    }

    return {
      // first: the step to start at (an in-place remount carries it over).
      start: function (first) {
        if (started || stopped) return;
        started = true;
        if (n === 0) return;
        go(first > 0 && first < n ? first : 0);
        arm(o.now() + every);
      },
      // After a sleep: a step overdue by the wall clock moves on now and the
      // next one is a full step later. A step that already re-anchored itself
      // (it fired late) is left alone, so a wake is never two moves.
      reanchor: function () {
        if (!started || stopped || n < 2 || paused() || stepTimer == null || nextAt > o.now()) return;
        reanchors++;
        go((index + 1) % n);
        arm(o.now() + every);
      },
      // An interaction pauses; quiet for resumeAfter resumes. One timer,
      // whatever the event rate: a later event only moves the time.
      interact: function () {
        if (!started || stopped || n < 2 || reasons.hidden) return;
        lastInteraction = o.now();
        if (reasons.interaction) return;
        reasons.interaction = true;
        clearStep();
        armResume(resumeAfter);
      },
      setHidden: function (hidden) {
        if (stopped || !!hidden === reasons.hidden) return;
        reasons.hidden = !!hidden;
        if (hidden) { clearStep(); clearResume(); reasons.interaction = false; }
        else resume();
      },
      setBlocked: function (blocked) {
        if (stopped || !!blocked === reasons.mode) return;
        reasons.mode = !!blocked;
        if (blocked) clearStep();
        else resume();
      },
      destroy: function () { stopped = true; clearStep(); clearResume(); },
      stats: function () {
        return { step: index, steps: n, paused: paused(), reasons: Object.keys(reasons).filter(function (k) { return reasons[k]; }),
          reanchors: reanchors, timers: (stepTimer != null ? 1 : 0) + (resumeTimer != null ? 1 : 0) };
      }
    };
  }

  // ── Controller ──────────────────────────────────────────────────────────
  /* deps:
   *   doc, win            document / window (window only for ws-open)
   *   root                element the UI is appended to (.live-page)
   *   map                 { on(type, fn), off(type, fn) } (Leaflet), optional;
   *                       its resize refits an area (#1040 M1)
   *   params              parseKioskParams() result
   *   fetchAreas()        → Promise<[{key,label,polygon?,latMin?,…}]>
   *   fly(bounds, {animate})
   *   reducedMotion()     bool
   *   getMode()           'LIVE' | 'PAUSED' | 'REPLAY' | 'FOLLOW'
   *   requestFullscreen() → Promise (must run inside the gesture)
   *   exitFullscreen()    → Promise
   *   exit()              leave kiosk (live.js navigates)
   *   warn(msg)
   *   now(), setTimeout, clearTimeout
   * #883 M3, each optional (an M1 host passes none):
   *   hash()              the current location.hash (the step carry-over)
   *   remount()           remount Live in place (live.js: the router)
   *   momentsVisible()    bool: a Moments card is on screen
   *   reseed()            re-seed Moments (on every socket open)
   *   wakeLock            navigator.wakeLock, or null (plain http)
   *   setAutoReload(on)   version-notice's kiosk auto-reload (left on when
   *                       destroy() is the in-place remount: handingOver())
   *   remountMs           the interval, clamped to 1–24 h; default: the
   *                       params' (#968 M1 preset remountHours)
   *   fetchStatus()       → Promise<{active,…}> (/api/nodes/network-status), optional
   *   fetchAreaStats()    → Promise<{density:[…]}> (/api/analytics/areas), optional
   *   fetchDagiArea(area) → Promise<{row,busiestRepeaters,…}> (#1040 M2:
   *                       /api/analytics/dagi-area?<area.param>=<area.code>),
   *                       optional; read in place of fetchAreaStats when the
   *                       link names an area
   *   momentsOn()         bool: Live has a Moments controller (records tile)
   * Live calls setRate(n, lastAt) on its 2 s rate tick (#1040 M2: in an
   * area kiosk n is the area's count and lastAt the time of its last
   * packet, else null) and onMoment(m) for every moment its Moments
   * controller takes (LiveMoments.normalize() shape).
   */
  var liveCount = 0; // controllers not yet destroyed (leak check)

  function create(deps) {
    var doc = deps.doc;
    var params = deps.params || parseKioskParams(null);
    var destroyed = false;
    var timers = new Set();
    var listeners = [];        // [target, type, fn, opts]
    var ui = [];               // nodes this controller appended
    var tour = null;
    var steps = [];
    var skipped = [];
    var fetches = 0;
    var ownMove = false;       // true while the tour itself moves the map
    var idleTimer = null, lastMove = 0, idle = false;
    var overlay = null, overlayTimer = null;
    var stepEl = null, labelEl = null, countEl = null, progressEl = null;
    var exitBtn = null;
    var retryOff = null;
    var refitTimer = null, refits = 0; // #1040 M1
    // #883 M3
    var mountedAt = deps.now();
    var mountHash = deps.hash ? deps.hash() : null;
    // #968 M1: the preset's interval (params) unless the host gives one.
    var remountMs = remountDelayMs(deps.remountMs != null ? deps.remountMs : params.remountMs);
    var remounting = false;
    var beating = !!(deps.remount || deps.wakeLock);
    var beatTimer = null, lastBeat = mountedAt, wakes = 0;
    var lock = null, lockOff = null, lockPending = false;
    var reseeds = 0;
    var startStep = 0;
    // An in-place remount of this same kiosk link: carry the step over, and
    // do not offer the start overlay or the skipped note again (they were
    // shown at the start; an unattended screen would get them every 6 h).
    var fromRemount = !!(carry && mountHash != null && carry.hash === mountHash && mountedAt - carry.at < CARRY_MS);
    if (fromRemount) startStep = carry.step;
    var carried = fromRemount ? carry.quiet : null;
    carry = null;
    var hud = null;            // top-left on a phone: step label, then tiles
    var tiles = null;          // { el, records, slots: {name: el}, last: {name: text} }
    var rate = null, status = null, density = null, rec = { link: null, busiest: null };
    var pollTimer = null, lastPoll = 0, polls = 0, tileWrites = 0;
    // #1040 M2: an area kiosk's dagi-area answer, its last packet, its
    // quiet line and the timer that shows the line on time.
    var overview = null, lastAt = null, quietEl = null, quietTextEl = null, quietText = null, quietTimer = null, quietDue = 0;
    // #1327 review F4: the member-loading pill (setLoading) and its text.
    var loadingEl = null, loadingTextEl = null, loadingText = '';
    // The quiet line counts from the mount, unless an in-place remount of
    // this link hands over its area state (review F3): then from the old
    // mount's start, with its last packet and its overview, so a quiet
    // area's line does not go away for QUIET_MS every 6 h. Live's area
    // window starts empty again, and setRate keeps lastAt until a packet.
    var quietSince = mountedAt;
    if (carried) { quietSince = carried.since; lastAt = carried.lastAt; overview = carried.overview; }
    // #968 M1: the tiles the preset lists. network-status and the areas
    // analytics feed only the active tile (whole mesh and tour area), so
    // without it they are not read. #1040 M2: an area kiosk always reads
    // dagi-area (the area part, the busiest record and the quiet line).
    var shown = Array.isArray(params.tiles) && params.tiles.length ? TILES.filter(function (t) { return params.tiles.indexOf(t) !== -1; }) : TILES.slice();
    if (!shown.length) shown = TILES.slice();
    var readStatus = shown.indexOf('active') !== -1;
    var readDagi = !!(params.area && deps.fetchDagiArea);
    var polling = readStatus || readDagi;
    liveCount++;

    function later(fn, ms) {
      var id = deps.setTimeout(function () { timers.delete(id); if (!destroyed) fn(); }, ms);
      timers.add(id);
      return id;
    }
    function cancel(id) {
      if (id == null) return null;
      deps.clearTimeout(id);
      timers.delete(id);
      return null;
    }
    function listen(target, type, fn, opts) {
      if (!target) return function () {};
      var rec = [target, type, fn, opts];
      if (target.addEventListener) target.addEventListener(type, fn, opts);
      else target.on(type, fn);
      listeners.push(rec);
      return function () {
        var i = listeners.indexOf(rec);
        if (i === -1) return;
        listeners.splice(i, 1);
        unbind(rec);
      };
    }
    function unbind(rec) {
      if (rec[0].removeEventListener) rec[0].removeEventListener(rec[1], rec[2], rec[3]);
      else rec[0].off(rec[1], rec[2]);
    }
    function el(tag, cls, text) {
      var e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    }
    function add(node) { deps.root.appendChild(node); ui.push(node); return node; }
    function drop(node) {
      if (!node) return null;
      if (node.parentNode) node.parentNode.removeChild(node);
      var i = ui.indexOf(node);
      if (i !== -1) ui.splice(i, 1);
      return null;
    }
    function inUI(t) {
      if (!t) return false;
      for (var i = 0; i < ui.length; i++) if (ui[i] === t || (ui[i].contains && ui[i].contains(t))) return true;
      return false;
    }
    function isTyping(t) {
      var tag = t && t.tagName ? String(t.tagName).toUpperCase() : '';
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!(t && t.isContentEditable);
    }
    function settle(p) { if (p && typeof p.then === 'function') p.then(null, function () {}); }

    // ── Idle cursor and exit button ───────────────────────────────────────
    function setIdle(on) {
      idle = !!on;
      if (doc.body) doc.body.classList.toggle('kiosk-idle', idle);
    }
    function idleCheck() {
      idleTimer = null;
      var quiet = deps.now() - lastMove;
      if (quiet >= IDLE_MS) { setIdle(true); return; }
      idleTimer = later(idleCheck, Math.max(IDLE_MIN_REARM_MS, IDLE_MS - quiet));
    }
    // A move (or a key) shows the cursor and the exit button for IDLE_MS.
    function wake() {
      lastMove = deps.now();
      if (idle) setIdle(false);
      if (idleTimer == null && !doc.hidden) idleTimer = later(idleCheck, IDLE_MS);
    }

    // ── Start overlay (the Fullscreen API needs a user gesture) ───────────
    function goFullscreen() {
      closeOverlay();
      try { settle(deps.requestFullscreen()); } catch (_) { /* kiosk works without it */ }
    }
    function closeOverlay() {
      overlayTimer = cancel(overlayTimer);
      overlay = drop(overlay);
    }
    function openOverlay() {
      if (doc.fullscreenElement || !doc.fullscreenEnabled) return;
      overlay = add(el('div', 'live-kiosk-overlay'));
      var btn = el('button', 'live-kiosk-start');
      btn.type = 'button';
      btn.appendChild(el('span', 'live-kiosk-start-title', 'Start fullscreen'));
      btn.appendChild(el('span', 'live-kiosk-start-hint', 'Click or press Enter · Esc twice to exit kiosk'));
      listen(btn, 'click', goFullscreen);
      overlay.appendChild(btn);
      overlayTimer = later(closeOverlay, OVERLAY_MS);
      try { btn.focus(); } catch (_) {}
    }

    // ── Step label ────────────────────────────────────────────────────────
    function buildStepUI() {
      stepEl = hud.appendChild(el('div', 'live-kiosk-step'));
      stepEl.setAttribute('aria-live', 'polite');
      labelEl = stepEl.appendChild(el('div', 'live-kiosk-step-label'));
      countEl = stepEl.appendChild(el('div', 'live-kiosk-step-count'));
    }
    function showStep(i) {
      var s = steps[i];
      if (!s) return;
      // #883 M3: a due remount takes this boundary; the new mount shows i.
      if (remountNow(i)) return;
      labelEl.textContent = s.label;
      countEl.textContent = steps.length > 1 ? (i + 1) + ' / ' + steps.length : '';
      var reduced = !!(deps.reducedMotion && deps.reducedMotion());
      // The bar restarts its CSS animation by being replaced: once a step.
      if (progressEl && progressEl.parentNode) progressEl.parentNode.removeChild(progressEl);
      progressEl = null;
      if (!reduced && steps.length > 1) {
        progressEl = stepEl.appendChild(el('div', 'live-kiosk-progress'));
        progressEl.style.animationDuration = params.every + 's';
      }
      ownMove = true;
      try { deps.fly(s.bounds, { animate: !reduced }); } catch (_) { /* a map mid-teardown */ }
      finally { ownMove = false; }
      renderNumbers();
    }
    function syncPaused() {
      if (stepEl && tour) stepEl.classList.toggle('is-paused', tour.stats().paused);
    }

    // skips: [{key, reason}]; each key warned and noted once.
    function noteSkipped(skips) {
      var seen = {};
      skipped = [];
      skips.forEach(function (s) {
        if (seen[s.key]) return;
        seen[s.key] = true;
        skipped.push(s.key);
        if (deps.warn) deps.warn('[kiosk] tour step skipped (' + s.reason + '): ' + s.key);
      });
      if (skipped.length && !fromRemount) {
        var note = add(el('div', 'live-kiosk-note', 'Skipped: ' + skipped.join(', ')));
        note.setAttribute('role', 'status');
        later(function () { drop(note); }, NOTE_MS);
      }
    }

    function startTour(areas) {
      var r = resolveSteps(params.tour, areas);
      steps = r.steps;
      noteSkipped(r.skipped);
      startSteps();
    }

    function startSteps() {
      if (!steps.length) return;
      buildStepUI();
      tour = createTour({
        count: steps.length, everyMs: params.every * 1000, resumeAfterMs: resumeAfterMs(params.every),
        show: showStep, now: deps.now, setTimeout: later,
        clearTimeout: function (id) { cancel(id); }
      });
      tour.start(startStep);
      tour.setHidden(!!doc.hidden);
      onModeChange();
    }

    function loadAreas(retry) {
      fetches++;
      var p;
      try { p = deps.fetchAreas(); } catch (e) { p = Promise.reject(e); }
      Promise.resolve(p).then(function (areas) {
        if (destroyed) return;
        if (!Array.isArray(areas)) throw new Error('areas: not a list');
        startTour(areas);
      }).then(null, function () {
        // No steps: a static view. One retry, on the next socket open.
        if (destroyed || retry) return;
        retryOff = listen(deps.win, 'corescope:ws-open', function () {
          if (retryOff) { retryOff(); retryOff = null; }
          loadAreas(true);
        });
      });
    }

    // ── One Danish area (#1040 M1) ────────────────────────────────────────
    // a: {label, bounds} of the link's area (live.js, once its outline has
    // loaded). The first call starts the one-step "tour"; a later one (a
    // pick on a mounted kiosk) replaces the step. A kiosk without an area in
    // its link ignores it.
    function showArea(a) {
      if (destroyed || !params.area || !a || !a.bounds) return;
      steps = [{ key: params.area.param + '=' + params.area.code, label: String(a.label || params.area.code), bounds: a.bounds }];
      if (tour) showStep(0);
      else startSteps();
      renderNumbers(); // #1040 M2: the quiet line has a name now
    }
    // The map's container changed size (fullscreen, a rotated phone, a
    // resized window): fit the area again once the burst is over, without
    // animation (the view only re-frames).
    function onResize() {
      refitTimer = cancel(refitTimer);
      refitTimer = later(refit, REFIT_MS);
    }
    function refit() {
      refitTimer = null;
      if (!steps.length) return;
      refits++;
      ownMove = true;
      try { deps.fly(steps[0].bounds, { animate: false }); } catch (_) { /* a map mid-teardown */ }
      finally { ownMove = false; }
    }

    // ── In-place remount, heartbeat, wake lock (#883 M3) ──────────────────
    function remountEvery() { return remountOverrideMs > 0 ? remountOverrideMs : remountMs; }
    function remountDue() {
      return !!deps.remount && deps.now() - mountedAt >= remountEvery();
    }
    // Remount now if due and no Moments card is up (a card is somebody's
    // moment; the next boundary will do). step: what the new mount shows.
    function remountNow(step) {
      if (remounting) return true;
      if (!remountDue() || (deps.momentsVisible && deps.momentsVisible())) return false;
      remounting = true;
      remounts++;
      carry = { hash: mountHash, step: step, at: deps.now(), quiet: { since: quietSince, lastAt: lastAt, overview: overview } };
      // Out of the tour's own call stack: the router destroys this controller.
      later(function () { deps.remount(); }, 0);
      return true;
    }
    // True while this controller is being destroyed by its own in-place
    // remount: the router mounts the same kiosk link again at once, so the
    // kiosk theme and the auto-reload stay on for the next mount (no theme
    // flip and back, no banner, and a pending reload keeps its delay).
    function handingOver() {
      return remounting && !!deps.hash && deps.hash() === mountHash;
    }
    // A tour that is stepping remounts at its next boundary (showStep). A
    // static view, or a single step, remounts here. A paused tour (someone
    // is using the screen, the VCR is out of LIVE) waits for its resume.
    function remountIdle() {
      if (tour && tour.stats().steps >= 2) return;
      remountNow(tour ? Math.max(0, tour.stats().step) : 0);
    }
    function beat() {
      beatTimer = null;
      var t = deps.now();
      if (t - lastBeat > WAKE_GAP_MS) onWake();
      lastBeat = t;
      remountIdle();
      armBeat();
    }
    function armBeat() {
      if (!beating || destroyed || doc.hidden || beatTimer != null) return;
      lastBeat = deps.now();
      beatTimer = later(beat, BEAT_MS);
    }
    // The machine slept (its timers did not run): move the tour on from now
    // and take the lock again (an OS sleep drops it, maybe with no
    // visibilitychange). The numbers need nothing here: the overdue poll
    // timer fires on waking too, and the socket's reopen reads them.
    function onWake() {
      wakes++;
      if (tour) { tour.reanchor(); syncPaused(); }
      acquireLock();
    }
    function acquireLock() {
      var wl = deps.wakeLock;
      if (destroyed || lock || lockPending || doc.hidden || !wl || typeof wl.request !== 'function') return;
      lockPending = true;
      var p;
      try { p = wl.request('screen'); } catch (e) { p = Promise.reject(e); }
      Promise.resolve(p).then(function (s) {
        lockPending = false;
        if (!s) return;
        if (destroyed) { try { settle(s.release()); } catch (_) {} return; }
        lock = s;
        // The browser drops it when the page is hidden; re-taken on visible.
        if (s.addEventListener) {
          lockOff = listen(s, 'release', function () {
            if (lockOff) { lockOff(); lockOff = null; }
            if (lock === s) lock = null;
          });
        }
      }, function () { lockPending = false; /* denied, or no secure context: next visible */ });
    }
    function releaseLock() {
      var s = lock;
      lock = null;
      if (s) { try { settle(s.release()); } catch (_) {} }
    }
    // Each socket (re)open: re-seed Moments and read the numbers once (plan
    // §4.3), unless the last read is fresh; the 60 s poll then counts from
    // that read. A hidden screen reads on its next show (pollOnShow).
    function onWsOpen() {
      reseeds++;
      deps.reseed();
      if (destroyed || doc.hidden || !polling || (polls && deps.now() - lastPoll < NUMBERS_FRESH_MS)) return;
      pollTimer = cancel(pollTimer);
      poll();
    }

    // ── Big numbers ───────────────────────────────────────────────────────
    function buildTiles() {
      var box = hud.appendChild(el('div', 'live-kiosk-tiles'));
      box.setAttribute('role', 'group');
      box.setAttribute('aria-label', 'Mesh numbers');
      var slots = {};
      function tile(name) {
        var t = box.appendChild(el('div', 'live-kiosk-tile live-kiosk-tile--' + name));
        t.setAttribute('data-tile', name);
        return t;
      }
      function slot(parent, name, cls, text) { slots[name] = parent.appendChild(el('span', cls, text)); }
      var recs = null;
      if (shown.indexOf('rate') !== -1) {
        var r = tile('rate');
        slot(r, 'rate', 'live-kiosk-tile-value');
        r.appendChild(el('span', 'live-kiosk-tile-label', 'packets/min'));
      }
      if (shown.indexOf('active') !== -1) {
        var a = tile('active');
        var line = a.appendChild(el('span', 'live-kiosk-tile-line'));
        slot(line, 'active', 'live-kiosk-tile-value');
        slot(line, 'area', 'live-kiosk-tile-area');
        a.appendChild(el('span', 'live-kiosk-tile-label', 'active nodes'));
      }
      if (shown.indexOf('records') !== -1) {
        recs = tile('records');
        ['link', 'busiest'].forEach(function (k) {
          var row = recs.appendChild(el('div', 'live-kiosk-record'));
          row.setAttribute('data-record', k);
          slot(row, k + 'Label', 'live-kiosk-record-label');
          var v = row.appendChild(el('span', 'live-kiosk-record-line'));
          slot(v, k + 'Value', 'live-kiosk-record-value');
          slot(v, k + 'Detail', 'live-kiosk-record-detail');
        });
      }
      if (params.area) {
        // #1040 M2: its own row of the group (live.css), above the tiles on
        // a TV and below them on a phone; the text, in its pill, is written
        // with textContent only.
        quietEl = box.appendChild(el('p', 'live-kiosk-quiet'));
        quietEl.setAttribute('role', 'status');
        quietEl.hidden = true;
        quietTextEl = quietEl.appendChild(el('span', 'live-kiosk-quiet-text'));
      }
      // #1327 review F4: while Live loads an Area/DAGI member set, a row of
      // the group as the quiet line says so; kiosk hides the header chip.
      loadingEl = box.appendChild(el('p', 'live-kiosk-loading'));
      loadingEl.setAttribute('role', 'status');
      loadingEl.hidden = true;
      loadingTextEl = loadingEl.appendChild(el('span', 'live-kiosk-loading-text'));
      tiles = { el: box, records: recs, slots: slots, last: {}, recordsHidden: null };
    }
    // put writes a text only when it changed (the rate ticks every 2 s),
    // and only into a tile that was built (#968 M1).
    function put(name, text) {
      if (!tiles.slots[name] || tiles.last[name] === text) return;
      tiles.last[name] = text;
      tiles.slots[name].textContent = text;
      tileWrites++;
    }
    function renderNumbers() {
      if (!tiles || destroyed) return;
      var step = tour && steps[tour.stats().step];
      var m = numbersModel({ rate: rate, status: status, density: density, area: step ? { key: step.key, label: step.label } : null,
        momentsOn: !!(deps.momentsOn && deps.momentsOn()), link: rec.link, busiest: rec.busiest, now: deps.now(),
        dagi: params.area ? overview || {} : null });
      renderQuiet();
      put('rate', m.rate);
      put('active', m.active);
      put('area', m.area);
      if (!tiles.records) return;
      var hide = !m.records;
      if (tiles.recordsHidden !== hide) { tiles.recordsHidden = hide; tiles.records.hidden = hide; }
      if (hide) return;
      ['link', 'busiest'].forEach(function (k) {
        put(k + 'Label', m.records[k].label);
        put(k + 'Value', m.records[k].value);
        put(k + 'Detail', m.records[k].detail);
      });
    }
    // #1040 M2: the quiet line, written only when its text changes. A timer
    // shows it on time when no rate tick comes (Live's tab busy).
    function renderQuiet() {
      if (!quietEl) return;
      var now = deps.now();
      var name = steps.length ? steps[0].label : '';
      var text = quietLine({ name: name, overview: overview, lastAt: lastAt, since: quietSince, now: now });
      if (text !== quietText) {
        quietText = text;
        quietTextEl.textContent = text;
        quietEl.hidden = !text;
      }
      // One timer for the time the line is due; re-armed only when a packet
      // moves that time (not on every 2 s tick). No name yet (no outline, no
      // overview: an unknown code, DAGI off) is no line and no timer, or it
      // would re-arm at 0 ms once due; a later showArea or read renders.
      var due = text || !(name || overviewRow(overview)) ? 0 : Math.max(typeof lastAt === 'number' ? lastAt : 0, quietSince) + QUIET_MS;
      if (due === quietDue && (quietTimer != null || !due)) return;
      quietTimer = cancel(quietTimer);
      quietDue = due;
      if (due) quietTimer = later(function () { quietTimer = null; quietDue = 0; renderNumbers(); }, Math.max(0, due - now));
    }
    // live.js hands in its loading text, '' once the members are in; the
    // text is written (textContent) only when it changes.
    function setLoading(text) {
      text = text ? String(text) : '';
      if (destroyed || !loadingEl || text === loadingText) return;
      loadingText = text;
      loadingTextEl.textContent = text;
      loadingEl.hidden = !text;
    }
    function setRate(n, last) {
      if (destroyed) return;
      rate = n;
      if (typeof last === 'number' && isFinite(last)) lastAt = last;
      renderNumbers();
    }
    // Keeps the newest record of each kind, whatever order the socket and
    // the REST seed (newest first) deliver them in.
    function onMoment(m) {
      if (destroyed || !m || typeof m !== 'object') return;
      var k = m.kind === 'record_link' ? 'link' : m.kind === 'busiest_repeater' ? 'busiest' : null;
      if (!k || typeof m.at !== 'number') return;
      if (rec[k] && rec[k].at >= m.at) return;
      rec[k] = m;
      renderNumbers();
    }
    // One bulk read of each source per NUMBERS_POLL_MS while visible; the
    // areas analytics only with a tour, dagi-area in its place with an area
    // (#1040 M2). A failed or odd answer keeps the last number rather than
    // blank the screen.
    function read(fn, take) {
      if (!fn) return;
      var p;
      try { p = fn(); } catch (e) { p = Promise.reject(e); }
      Promise.resolve(p).then(function (body) {
        if (destroyed || !body || typeof body !== 'object') return;
        take(body);
        renderNumbers();
      }, function () { /* keep the last value */ });
    }
    function poll() {
      pollTimer = null;
      if (destroyed || doc.hidden || !polling) return;
      lastPoll = deps.now();
      polls++;
      if (readStatus) read(deps.fetchStatus, function (b) { status = b; });
      if (readDagi) read(function () { return deps.fetchDagiArea({ param: params.area.param, code: params.area.code }); },
        function (b) { if (overviewRow(b)) overview = b; });
      else if (readStatus && params.tour.length && !params.area) read(deps.fetchAreaStats, function (b) { if (Array.isArray(b.density)) density = b.density; });
      pollTimer = later(poll, NUMBERS_POLL_MS);
    }
    function pollOnShow() {
      if (pollTimer != null || destroyed || !polling) return;
      var since = deps.now() - lastPoll;
      if (!polls || since >= NUMBERS_POLL_MS) poll();
      else pollTimer = later(poll, NUMBERS_POLL_MS - since);
    }

    // ── Page events ───────────────────────────────────────────────────────
    function interact() {
      if (!tour) return;
      tour.interact();
      syncPaused();
    }
    function onPointerDown(e) {
      wake();
      if (!inUI(e && e.target)) interact();
    }
    function onKey(e) {
      if (!e || typeof e.key !== 'string') return;
      if (e.key === 'Escape') {
        // Two steps: browser fullscreen first (its own Esc is native and
        // never reaches the page), then kiosk. preventDefault keeps the
        // #1532 fullscreen toggle from also handling (and persisting) it.
        e.preventDefault();
        if (doc.fullscreenElement) settle(deps.exitFullscreen());
        else deps.exit();
        return;
      }
      if (isTyping(e.target)) return;
      wake();
      if ((e.key === 'f' || e.key === 'F') && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        if (!doc.fullscreenElement) goFullscreen();
        return;
      }
      if (!inUI(e.target)) interact();
    }
    function onVisibility() {
      if (doc.hidden) { idleTimer = cancel(idleTimer); beatTimer = cancel(beatTimer); pollTimer = cancel(pollTimer); }
      else { wake(); pollOnShow(); }
      if (tour) { tour.setHidden(!!doc.hidden); syncPaused(); }
      if (!doc.hidden) { acquireLock(); remountIdle(); armBeat(); }
    }
    function onMapMove() { if (!ownMove) interact(); }
    function onModeChange() {
      if (!tour || destroyed) return;
      tour.setBlocked(deps.getMode() !== 'LIVE');
      syncPaused();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      liveCount--;
      if (tour) tour.destroy();
      releaseLock();
      if (deps.setAutoReload && !handingOver()) deps.setAutoReload(false);
      listeners.splice(0).forEach(unbind);
      timers.forEach(function (id) { deps.clearTimeout(id); });
      timers.clear();
      idleTimer = overlayTimer = beatTimer = pollTimer = refitTimer = quietTimer = null;
      ui.splice(0).forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
      overlay = stepEl = labelEl = countEl = progressEl = exitBtn = hud = tiles = quietEl = quietTextEl = loadingEl = loadingTextEl = null;
      setIdle(false);
    }

    // ── Mount ─────────────────────────────────────────────────────────────
    hud = add(el('div', 'live-kiosk-hud'));
    buildTiles();
    exitBtn = add(el('button', 'live-kiosk-exit', 'Exit kiosk'));
    exitBtn.type = 'button';
    listen(exitBtn, 'click', function () { deps.exit(); });
    listen(doc, 'pointerdown', onPointerDown, { capture: true, passive: true });
    listen(doc, 'wheel', interact, { capture: true, passive: true });
    listen(doc, 'pointermove', wake, { passive: true });
    listen(doc, 'keydown', onKey);
    listen(doc, 'visibilitychange', onVisibility);
    if (deps.map) {
      listen(deps.map, 'dragstart', onMapMove);
      listen(deps.map, 'zoomstart', onMapMove);
    }
    if (deps.reseed) listen(deps.win, 'corescope:ws-open', onWsOpen);
    if (deps.setAutoReload) deps.setAutoReload(true);
    if (!fromRemount) openOverlay();
    wake();
    acquireLock();
    armBeat();
    if (params.area) {
      // #1040 M1 (owner decision 1): the area wins over a tour.
      noteSkipped(params.tour.map(function (k) { return { key: k, reason: 'area' }; }));
      if (deps.map) listen(deps.map, 'resize', onResize);
    } else if (params.tour.length) {
      loadAreas(false);
    }
    renderNumbers();
    if (!doc.hidden) poll();

    return {
      destroy: destroy,
      handingOver: handingOver,
      onModeChange: onModeChange,
      setRate: setRate,
      setLoading: setLoading,
      onMoment: onMoment,
      showArea: showArea,
      // Test seam: counts and state, never the elements.
      stats: function () {
        var t = tour ? tour.stats() : null;
        return { timers: timers.size, listeners: listeners.length, step: t ? t.step : -1, steps: steps.length,
          paused: !!(t && t.paused), reasons: t ? t.reasons : [], reanchors: t ? t.reanchors : 0,
          skipped: skipped.slice(), refits: refits, refitPending: refitTimer != null, idle: idle, overlay: !!overlay, fetches: fetches, every: params.every,
          polls: polls, pollTimer: pollTimer != null, tileWrites: tileWrites, destroyed: destroyed, tiles: shown.slice(),
          // #883 M3
          beat: beatTimer != null, wakes: wakes, wakeLock: !!lock, reseeds: reseeds,
          remountDue: remountDue(), remounting: remounting, remountInMs: Math.max(0, mountedAt + remountEvery() - deps.now()) };
      }
    };
  }

  window.LiveKiosk = {
    HASH_PARAM: 'kiosk',
    EVERY_MIN: EVERY_MIN,
    EVERY_MAX: EVERY_MAX,
    EVERY_DEFAULT: EVERY_DEFAULT,
    MAX_STEPS: MAX_STEPS,
    IDLE_MS: IDLE_MS,
    OVERLAY_MS: OVERLAY_MS,
    REMOUNT_MS_DEFAULT: REMOUNT_MS_DEFAULT,
    BEAT_MS: BEAT_MS,
    remountDelayMs: remountDelayMs,
    NUMBERS_POLL_MS: NUMBERS_POLL_MS,
    NUMBERS_FRESH_MS: NUMBERS_FRESH_MS,
    QUIET_MS: QUIET_MS,
    RATE_WINDOW_MS: RATE_WINDOW_MS,
    RECORD_WINDOW_MS: RECORD_WINDOW_MS,
    THEMES: THEMES,
    SETTINGS: SETTINGS,
    parseKioskParams: parseKioskParams,
    applyDisplay: applyDisplay,
    clearDisplay: clearDisplay,
    insetPx: insetPx,
    fitOptions: fitOptions,
    AREA_PARAMS: AREA_PARAMS.slice(),
    stripKioskParams: stripKioskParams,
    resumeAfterMs: resumeAfterMs,
    areaBounds: areaBounds,
    resolveSteps: resolveSteps,
    createTour: createTour,
    applyKioskTheme: applyKioskTheme,
    fmtCount: fmtCount,
    fmtKm: fmtKm,
    numbersModel: numbersModel,
    quietLine: quietLine,
    createRateWindow: createRateWindow,
    create: create,
    liveCount: function () { return liveCount; },
    // In-place remounts asked for since the page loaded (soak test).
    remounts: function () { return remounts; },
    // Test-only (test-883-kiosk-soak-e2e.js): a short remount interval,
    // unclamped, read on every check; null restores the normal one.
    _setRemountOverrideMs: function (ms) { remountOverrideMs = ms > 0 ? ms : null; }
  };
})();
