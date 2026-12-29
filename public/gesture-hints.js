/* gesture-hints.js — Issue #1065
 * First-visit gesture discoverability hints.
 *
 * - localStorage namespace: meshcore-gesture-hints-<hint>
 *   keys: row-swipe, tab-swipe, edge-drawer, pull-refresh
 *   value: "seen"
 * - Show hint 800ms after page settle; auto-fade 8s; "Got it" dismisses.
 * - aria-live=polite, role=status, no focus stealing, pointer-events:none.
 * - #911: only "Got it" takes taps, and it never lies on the middle of a
 *   page control (placeAll()). A tap on a hint's pill, outside "Got it",
 *   dismisses that hint alone and still reaches the control underneath; a
 *   tap elsewhere, a scroll or a drag dismisses nothing. A hint shows only
 *   where its gesture works: row swipe on the Packets list only, and only
 *   where touch-gestures.js says it works (#1889; never on a detail page such
 *   as #/packets/<hash>), tab swipe on the bottom-nav tabs' routes, the
 *   pull swipe on any page but Live, the edge swipe as below.
 * - prefers-reduced-motion: animation-name: none (style.css handles via media query).
 * - Singleton + cleanup: module-scoped guard; SPA re-mount must not re-show dismissed.
 * - Pull-to-refresh hint only when .pull-to-reconnect element exists in DOM.
 * - #1865: the edge-drawer hint only where the edge swipe opens the drawer
 *   (nav-drawer.js's own rule, window.__navDrawer.edgeSwipeOpens()): a touch
 *   screen wider than 768px (Option A), on a page whose left edge does not
 *   lie in a sideways scroller (the lists' tables, Wire's feed). At 768px
 *   and below the drawer is off and the bottom nav's More opens the same
 *   pages, so no hint there. A hint up when that stops holding (a tablet
 *   turned narrow) goes, not seen (recheck, placeAll()).
 * - #1889: Row-swipe hint only on #/packets (list, with or without a query):
 *   the quick actions are packet actions and no other page's rows open them;
 *   and only where TouchGestures.canSwipeRows() (768px and below: wider, the
 *   swipe does nothing). A tip up when a tablet goes wide goes, not seen.
 * - #1491: no hint on Home's first screen with Find your area above the
 *   chooser (onHomeFirstScreen()).
 * - #1499: no hint while the customizer is open (customizerOpen()).
 * - #1865: the edge swipe tip has its own slot at the bottom of the window
 *   (position 'dock'), not over the top of the page, and the page leaves
 *   room for it (reserveDock()); it hides while a heading or control is
 *   under it (placeDock()), and the bottom slot's pills keep above it. No hint shows on a wall display (onKiosk()), and a
 *   hint that faded on its own is not shown again in this visit (_faded).
 */
(function () {
  'use strict';
  if (window.__gestureHints1065Init) {
    window.__gestureHints1065Init++;
    return;
  }
  window.__gestureHints1065Init = 1;

  var NS = 'meshcore-gesture-hints-';
  // #1244: gesture hints are bottom-anchored pills. On /live they get
  // buried below the absolute-positioned VCR bar (+ safe-area inset),
  // appearing as orphan "Got it" litter visible only after scrolling.
  // Option (a) from #1244 — disable hints on /live entirely. Swipe-nav
  // discoverability doesn't apply on Live anyway (map drag, VCR
  // controls, and feed all own touch).
  function onLiveRoute() {
    var h = location.hash || '';
    return /^#\/live(\/|$|\?)/.test(h);
  }
  // #911, #1889: a hint shows only where its gesture works. A row swipe opens
  // quick actions (Trace, Filter, Copy hash) only on the Packets list: those
  // are packet actions, and only packets.js builds the rows touch-gestures.js
  // findRow() accepts (tr[data-hash] / tr[data-id]). Nodes, Observers and
  // Channels rows do not match, so no tip there; nor on a detail page
  // (#/packets/<hash>).
  function onPacketsListRoute() {
    return /^#\/packets\/?(\?|$)/.test(location.hash || '');
  }
  // #1491: Home's first screen with Find your area above the chooser has
  // no free spot for a pill: the top one lies over the field and Find, the
  // bottom one over the chooser buttons on a small phone. No hint shows
  // there; they come on the next page.
  function onHomeFirstScreen() {
    var slot = document.getElementById('homeAreaSlot');
    var next = slot && slot.nextElementSibling;
    return !!(slot && slot.querySelector('.home-area') && next && next.classList.contains('home-chooser'));
  }
  // #1499: on a phone the customizer panel fills the screen, and a pill lay
  // over its import answer. No hint shows while it is open, and one already
  // up goes, not marked seen, at the next placement (placeAll()).
  function customizerOpen() {
    var panel = document.querySelector('.cust-overlay');
    return !!(panel && !panel.classList.contains('hidden'));
  }
  // #1865: a wall display (Live's kiosk=1, or any route a kiosk link opens)
  // has nobody to swipe and no space to spare.
  function onKiosk() {
    if (document.body && document.body.classList.contains('kiosk')) return true;
    return /[?&]kiosk=1(&|$)/.test(location.hash || '');
  }
  // #1889: a row swipe opens the quick actions only where touch-gestures.js
  // says so (its own rule, not a copy of its width).
  function canSwipeRows() {
    var tg = window.TouchGestures;
    return !tg || !tg.canSwipeRows || tg.canSwipeRows();
  }
  // A tab swipe switches tabs only on a bottom-nav tab's route
  // (touch-gestures.js); #/nodes is reached through More and is not one.
  function canSwipeTabs() {
    var tg = window.TouchGestures;
    return !tg || !tg.canSwipeTabs || tg.canSwipeTabs();
  }
  // #1065 follow-up: hints must only appear on touch-capable viewports.
  // Mouse-only desktops (e.g. analyzer.00id.net opened in Chrome on a
  // workstation) were getting "swipe a row left" tips that make no sense.
  // Three independent probes — any positive answer counts.
  function hasTouchCapability() {
    try {
      if ('ontouchstart' in window) return true;
      if (navigator.maxTouchPoints && navigator.maxTouchPoints > 0) return true;
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
    } catch (_e) {}
    return false;
  }
  var HINTS = {
    'row-swipe': {
      key: NS + 'row-swipe',
      text: 'Tip: swipe a row left for quick actions.',
      relevant: function () {
        if (!hasTouchCapability()) return false;
        if (onLiveRoute()) return false; // #1244
        if (!canSwipeRows()) return false; // #1889
        return onPacketsListRoute();
      },
      // #1889: the width changes when a tablet turns: a tip up when the row
      // swipe stops working goes, not seen (placeAll()).
      recheck: true,
      position: 'bottom',
    },
    'tab-swipe': {
      key: NS + 'tab-swipe',
      text: 'Tip: swipe left or right to switch tabs.',
      relevant: function () {
        if (!hasTouchCapability()) return false;
        if (onLiveRoute()) return false; // #1244
        if (!canSwipeTabs()) return false; // #911
        return !!document.querySelector('[data-bottom-nav]');
      },
      position: 'bottom',
    },
    'edge-drawer': {
      key: NS + 'edge-drawer',
      text: 'Tip: swipe in from the left edge to open navigation.',
      relevant: function () {
        if (!hasTouchCapability()) return false;
        if (onLiveRoute()) return false; // #1244
        // #1865: only where nav-drawer.js says the swipe opens the drawer,
        // at the top, middle and bottom of the window: wider than its
        // NARROW_MAX (768px), outside a sideways scroller. At 768px and below
        // the bottom nav's More opens the same pages, and a tip there
        // described a dead gesture.
        var nd = window.__navDrawer;
        if (!nd || !nd.edgeSwipeOpens) return false;
        return [0.25, 0.5, 0.75].every(function (f) { return nd.edgeSwipeOpens(innerHeight * f); });
      },
      // The width changes when a tablet turns, the page under the edge as it
      // renders: placeAll() asks again.
      recheck: true,
      // #1865: at the top-left it lay over the heading and first controls
      // of every page a shared link opens (Wire, the digest, Account).
      position: 'dock',
    },
    'pull-refresh': {
      key: NS + 'pull-refresh',
      text: 'Tip: pull down to refresh the connection.',
      relevant: function () {
        if (!hasTouchCapability()) return false;
        if (onLiveRoute()) return false; // #1244
        return !!document.querySelector('.pull-to-reconnect');
      },
      position: 'top',
    },
  };

  var SHOW_DELAY_MS = 800;
  var AUTO_FADE_MS = 8000;

  var _shown = Object.create(null); // hint id → element (currently rendered)
  var _faded = Object.create(null); // #1865: hint id → true once it faded on its own
  var _scheduledTimer = null;
  var _routeChangeBound = false;

  function isSeen(id) {
    try { return localStorage.getItem(HINTS[id].key) === 'seen'; }
    catch (_e) { return false; }
  }
  function markSeen(id) {
    try { localStorage.setItem(HINTS[id].key, 'seen'); } catch (_e) {}
  }
  function clearAll() {
    try {
      Object.keys(HINTS).forEach(function (id) { localStorage.removeItem(HINTS[id].key); });
    } catch (_e) {}
  }

  function buildHintEl(id) {
    var def = HINTS[id];
    var wrap = document.createElement('div');
    wrap.className = 'gesture-hint gesture-hint-' + def.position;
    // Belt-and-suspenders: inline style guarantees pointer-events:none
    // regardless of CSS load order or cascade collisions. The hint must
    // never capture clicks; only the "Got it" button does (#911: the pill
    // body and text are pointer-events:none too, see style.css).
    wrap.style.pointerEvents = 'none';
    wrap.setAttribute('data-gesture-hint', id);
    wrap.setAttribute('role', 'status');
    wrap.setAttribute('aria-live', 'polite');
    wrap.setAttribute('aria-atomic', 'true');

    var inner = document.createElement('div');
    inner.className = 'gesture-hint-inner';

    var msg = document.createElement('span');
    msg.className = 'gesture-hint-text';
    msg.textContent = def.text;
    inner.appendChild(msg);

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gesture-hint-dismiss';
    btn.setAttribute('data-gesture-hint-dismiss', '');
    // The accessible name starts with the visible text (WCAG 2.5.3).
    btn.setAttribute('aria-label', 'Got it, dismiss hint');
    btn.textContent = 'Got it';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      dismiss(id);
    });
    inner.appendChild(btn);

    wrap.appendChild(inner);
    return wrap;
  }

  // #911: one hint per screen slot. Two pills in the same slot sat on top of
  // each other and the upper one took the tap meant for the other's "Got it".
  function slotTaken(position) {
    return Object.keys(_shown).some(function (k) { return HINTS[k].position === position; });
  }

  function show(id) {
    if (_shown[id]) return;
    if (isSeen(id)) return;
    var def = HINTS[id];
    if (!def || !def.relevant()) return;
    if (_faded[id]) return; // #1865: shown once per visit
    if (onKiosk()) return; // #1865
    if (onHomeFirstScreen()) return;
    if (customizerOpen()) return;
    if (slotTaken(def.position)) return;

    var el = buildHintEl(id);
    document.body.appendChild(el);
    _shown[id] = el;
    if (def.position === 'dock') reserveDock(el.getBoundingClientRect().height);
    placeAll();
    // The slide-in moves the pill by a few px: place it again once it ends.
    el.addEventListener('animationend', placeAll);
    startPlacing();

    // Auto-fade after AUTO_FADE_MS — does NOT mark seen; user must explicitly dismiss
    // (per AC: "Got it" button clears the flag).
    var fadeTimer = setTimeout(function () {
      if (_shown[id] === el) {
        // Seen only if it was on screen: a docked tip can spend its time hidden.
        if (el.style.visibility !== 'hidden') _faded[id] = true;
        el.classList.add('gesture-hint-fading');
        setTimeout(function () {
          if (el.parentNode) el.parentNode.removeChild(el);
          if (_shown[id] === el) delete _shown[id];
        }, 350);
      }
    }, AUTO_FADE_MS);
    el._gestureHintFadeTimer = fadeTimer;
  }

  // #911: "Got it" is the one part of a hint that takes a tap, so it must
  // not lie on the middle of a page control, where a tap meant for the
  // control would only dismiss the hint. Where it lands depends on fonts,
  // data and scroll, so placeAll() measures: each hint stays where it is
  // while its button covers no control's middle, else moves (CSS
  // `translate`, which the slide-in's `transform` leaves alone) to the
  // nearest spot where it covers none, else hides until the page moves.
  // It runs when a hint shows, SCROLL_SETTLE_MS after a scroll or resize,
  // and every PLACE_POLL_MS while a hint is up, as lists render after it
  // shows. One run reads each control's box once for all hints.
  var CONTROLS = 'a[href], button, input, select, textarea, summary, [role="button"], ' +
    '[role="tab"], [role="link"], [role="checkbox"], [role="switch"], [role="menuitem"], tr[data-action]';
  var PLACE_POLL_MS = 250;
  var SCROLL_SETTLE_MS = 80;
  var NUDGE_STEP_PX = 8;
  var NUDGE_MAX_PX = 120;
  var EDGE_GAP_PX = 16;
  var CLEAR_PX = 4; // "Got it" keeps this far from a control's middle
  // Without the `translate` property a hint cannot move, only hide.
  var CAN_MOVE = !!(window.CSS && CSS.supports && CSS.supports('translate', '1px 1px'));

  // The middles of the controls in the viewport.
  function controlMiddles(vw, vh) {
    var out = [];
    var list = document.querySelectorAll(CONTROLS);
    for (var i = 0; i < list.length; i++) {
      var r = list[i].getBoundingClientRect();
      if (!r.width || !r.height) continue;
      var x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x > vw || y > vh) continue;
      out.push({ el: list[i], x: x, y: y });
    }
    return out;
  }

  function place(el, mids, vw, floor) {
    var btn = el.querySelector('[data-gesture-hint-dismiss]');
    var cur = el._gestureHintNudge || { x: 0, y: 0 };
    var b = btn.getBoundingClientRect(), p = el.getBoundingClientRect();
    if (!b.width || !p.width) return;
    // The hint's own spot: its box without the current nudge.
    var bl = b.left - cur.x, bt = b.top - cur.y;
    var pl = p.left - cur.x, pt = p.top - cur.y, pr = p.right - cur.x, pb = p.bottom - cur.y;
    function fits(n) {
      return pl + n.x >= 0 && pr + n.x <= vw && pt + n.y >= 0 && pb + n.y <= floor;
    }
    function free(n) {
      var l = bl + n.x - CLEAR_PX, t = bt + n.y - CLEAR_PX;
      var r = l + b.width + 2 * CLEAR_PX, btm = t + b.height + 2 * CLEAR_PX;
      for (var i = 0; i < mids.length; i++) {
        var m = mids[i];
        if (m.el !== btn && m.x >= l && m.x <= r && m.y >= t && m.y <= btm) return false;
      }
      return true;
    }
    var spot = null;
    if (fits(cur) && free(cur)) spot = cur;
    else if (CAN_MOVE) {
      var cands = [];
      var dxs = [0, EDGE_GAP_PX - pl, vw - EDGE_GAP_PX - pr];
      for (var dy = -NUDGE_MAX_PX; dy <= NUDGE_MAX_PX; dy += NUDGE_STEP_PX) {
        for (var k = 0; k < dxs.length; k++) cands.push({ x: dxs[k], y: dy });
      }
      cands.sort(function (a, c) { return (Math.abs(a.x) + Math.abs(a.y)) - (Math.abs(c.x) + Math.abs(c.y)); });
      for (var j = 0; j < cands.length && !spot; j++) {
        if (fits(cands[j]) && free(cands[j])) spot = cands[j];
      }
    }
    // Style is written only on a change: a write would make the next
    // measurement lay out the page again.
    var vis = spot ? '' : 'hidden';
    if (el.style.visibility !== vis) el.style.visibility = vis;
    if (!spot || spot === cur) return;
    el._gestureHintNudge = spot;
    el.style.translate = (spot.x || spot.y) ? spot.x + 'px ' + spot.y + 'px' : '';
    // The other hints keep clear of this button where it is now.
    mids.forEach(function (m) {
      if (m.el === btn) { m.x += spot.x - cur.x; m.y += spot.y - cur.y; }
    });
  }

  // #1865: the docked tip's own space. bottom-nav.css makes --gesture-tip-h
  // the --bottom-nav-reserve above 768px (where the bottom nav is hidden and
  // the tip can show), so pages leave room for it as phones do for the nav: a
  // fixed page (the map) ends above it, and a page that pads its end by the
  // reserve (Account, Analytics) clears it there. The room stays when the tip
  // goes (Got it, the fade), so nothing on the page moves then; the next
  // route gives it back. A resize event lets the map, which sizes
  // itself on resize, follow.
  var DOCK_GAP_PX = 8;
  var _reservePx = 0;
  function reserveDock(pillPx) {
    var px = pillPx > 0 ? Math.ceil(pillPx) + 2 * DOCK_GAP_PX : 0;
    if (px === _reservePx) return;
    _reservePx = px;
    try {
      var st = document.documentElement.style;
      if (px) st.setProperty('--gesture-tip-h', px + 'px');
      else st.removeProperty('--gesture-tip-h');
      window.dispatchEvent(new Event('resize'));
    } catch (_e) {}
  }

  // #1865: the docked tip stays in its slot at the bottom of the window. It
  // hides while a heading or control lies under it, and shows once a scroll
  // moves it away. Only the headings and controls whose box meets the pill
  // are hit-tested, at up to three points of the overlap (the pill takes no
  // hits; its button is excluded for the test), so content a scroller clips
  // or something else covers does not count.
  var COVERED = CONTROLS + ', h1, h2, h3, h4, h5, h6, [role="heading"], .leaflet-control';
  function dockCovers(el) {
    var r = el.querySelector('.gesture-hint-inner').getBoundingClientRect();
    if (!r.width) return false;
    var list = document.querySelectorAll(COVERED);
    var btn = el.querySelector('[data-gesture-hint-dismiss]');
    var covered = false;
    btn.style.pointerEvents = 'none';
    try {
      for (var i = 0; i < list.length && !covered; i++) {
        var c = list[i];
        if (el.contains(c)) continue;
        var b = c.getBoundingClientRect();
        var l = Math.max(b.left, r.left), t = Math.max(b.top, r.top);
        var rt = Math.min(b.right, r.right), bt = Math.min(b.bottom, r.bottom);
        if (rt <= l || bt <= t) continue;
        var y = (t + bt) / 2, xs = [(l + rt) / 2, l + 1, rt - 1];
        for (var k = 0; k < xs.length && !covered; k++) {
          var hit = document.elementFromPoint(xs[k], y);
          if (hit && (hit === c || (c.contains && c.contains(hit)))) covered = true;
        }
      }
    } finally { btn.style.pointerEvents = ''; }
    return covered;
  }
  function placeDock(el) {
    var vis = dockCovers(el) ? 'hidden' : '';
    if (el.style.visibility === vis) return;
    el.style.visibility = vis;
    // Text put in again so the polite status is read out when it shows.
    var msg = el.querySelector('.gesture-hint-text');
    if (!vis && msg) msg.textContent = HINTS[el.getAttribute('data-gesture-hint')].text;
  }

  var _placeTimer = null;
  var _settleTimer = null;
  function placeAll() {
    var ids = Object.keys(_shown);
    if (!ids.length) return;
    if (customizerOpen()) { ids.forEach(remove); return; }
    // #1865: a hint whose gate can change while it is up (the edge tip when
    // a tablet turns narrow) goes, not seen, once its gesture stops working.
    ids = ids.filter(function (id) {
      if (!HINTS[id].recheck || HINTS[id].relevant()) return true;
      remove(id);
      // The page changed under it (it turned, a list rendered): its room
      // goes too, or the page would keep an empty strip until the next route.
      if (HINTS[id].position === 'dock') reserveDock(0);
      return false;
    });
    var vw = innerWidth, floor = innerHeight;
    var nav = document.querySelector('[data-bottom-nav]');
    var nr = nav && nav.getBoundingClientRect();
    if (nr && nr.height && nr.top < floor) floor = nr.top;
    // The bottom slot's pills keep above the docked tip.
    var dock = ids.filter(function (id) { return HINTS[id].position === 'dock'; })[0];
    var dr = dock && _shown[dock].querySelector('.gesture-hint-inner').getBoundingClientRect();
    if (dr && dr.height && dr.top - DOCK_GAP_PX < floor) floor = dr.top - DOCK_GAP_PX;
    var mids = null; // only the other hints need the controls' middles
    ids.forEach(function (id) {
      if (HINTS[id].position === 'dock') { placeDock(_shown[id]); return; }
      mids = mids || controlMiddles(vw, innerHeight);
      place(_shown[id], mids, vw, floor);
    });
  }
  function startPlacing() {
    if (_placeTimer) return;
    _placeTimer = setInterval(function () {
      if (!Object.keys(_shown).length) { clearInterval(_placeTimer); _placeTimer = null; return; }
      placeAll();
    }, PLACE_POLL_MS);
  }
  function onScrollOrResize() {
    if (!Object.keys(_shown).length) return;
    clearTimeout(_settleTimer);
    _settleTimer = setTimeout(placeAll, SCROLL_SETTLE_MS);
  }

  // #911: which hint's pill (outside "Got it") is on top at (x, y). The pill
  // takes no taps (pointer-events:none), so it is made hit-testable for the
  // one hit test: a sheet or dialog above it wins there, as for a real tap.
  function pillAt(x, y) {
    var ids = Object.keys(_shown);
    for (var i = 0; i < ids.length; i++) {
      var el = _shown[ids[i]];
      if (el.classList.contains('gesture-hint-fading')) continue;
      var inner = el.querySelector('.gesture-hint-inner');
      var r = inner.getBoundingClientRect();
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      inner.style.pointerEvents = 'auto';
      var hit = document.elementFromPoint(x, y);
      inner.style.pointerEvents = '';
      if (hit && el.contains(hit) && !hit.closest('[data-gesture-hint-dismiss]')) return ids[i];
    }
    return null;
  }

  // #911: a tap on a hint's pill, outside "Got it", dismisses that hint
  // alone, as the user has seen it and tapped through it; a tap elsewhere
  // dismisses nothing. Only a tap counts: a touch that moves more than
  // TAP_SLOP_PX, or that the browser cancels for a scroll, is not one. The
  // tap still reaches the control underneath: nothing here prevents or stops
  // the event, and the pill is not its target.
  var TAP_SLOP_PX = 10; // touch-gestures.js AXIS_LOCK_DISTANCE
  var _tap = null;
  function onPointerDown(e) {
    _tap = null;
    if (!e.isPrimary || !Object.keys(_shown).length) return;
    var id = pillAt(e.clientX, e.clientY);
    if (id) _tap = { id: id, pointerId: e.pointerId, x: e.clientX, y: e.clientY };
  }
  function onPointerUp(e) {
    var t = _tap;
    _tap = null;
    if (!t || e.pointerId !== t.pointerId) return;
    if (Math.abs(e.clientX - t.x) > TAP_SLOP_PX || Math.abs(e.clientY - t.y) > TAP_SLOP_PX) return;
    if (_shown[t.id]) dismiss(t.id);
  }
  function onPointerCancel() { _tap = null; }

  // Take a shown hint off the page without marking it seen.
  function remove(id) {
    var el = _shown[id];
    if (!el) return;
    if (el._gestureHintFadeTimer) clearTimeout(el._gestureHintFadeTimer);
    if (el.parentNode) el.parentNode.removeChild(el);
    delete _shown[id];
  }

  function dismiss(id) {
    markSeen(id);
    remove(id);
  }

  function scheduleHints() {
    if (_scheduledTimer) clearTimeout(_scheduledTimer);
    _scheduledTimer = setTimeout(function () {
      _scheduledTimer = null;
      Object.keys(HINTS).forEach(function (id) {
        if (!isSeen(id)) show(id);
      });
    }, SHOW_DELAY_MS);
  }

  function onRouteChange() {
    // Remove hints that are no longer relevant for the new route.
    Object.keys(_shown).forEach(function (id) {
      var def = HINTS[id];
      if (!def || !def.relevant() || onKiosk()) remove(id);
    });
    // #1865: the room a docked tip that has gone kept (no jump) comes back.
    var docked = Object.keys(_shown).some(function (id) { return HINTS[id].position === 'dock'; });
    if (!docked) reserveDock(0);
    // Re-evaluate: show any not-yet-seen relevant hints.
    scheduleHints();
  }

  function init() {
    if (!_routeChangeBound) {
      _routeChangeBound = true;
      window.addEventListener('hashchange', onRouteChange);
      document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
      document.addEventListener('pointerup', onPointerUp, { capture: true, passive: true });
      document.addEventListener('pointercancel', onPointerCancel, { capture: true, passive: true });
      document.addEventListener('scroll', onScrollOrResize, { capture: true, passive: true });
      window.addEventListener('resize', onScrollOrResize);
    }
    scheduleHints();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }

  // #1402 test hook: expose hint definitions for E2E predicate probes.
  // Read-only by convention; tests call .relevant() to verify routing/viewport gates.
  window.__gestureHintsDefs = HINTS;
  // M3: freeze the hint defs to prevent tests / page scripts from mutating
  // production state via the test hook. Shallow-freeze HINTS + each def.
  try {
    Object.keys(HINTS).forEach(function (id) { Object.freeze(HINTS[id]); });
    Object.freeze(HINTS);
  } catch (_e) {}

  window.GestureHints = {
    show: show,
    dismiss: dismiss,
    reset: function () {
      clearAll();
      // Remove any visible.
      Object.keys(_shown).forEach(remove);
    },
    _keys: function () {
      return Object.keys(HINTS).map(function (id) { return HINTS[id].key; });
    },
  };
})();
