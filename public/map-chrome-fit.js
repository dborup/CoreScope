/* #839 — keep map UI clear of the chrome drawn over the map.
 *
 * On a phone the map shares its few hundred pixels with the controls
 * Leaflet floats over it (zoom, layers, the attribution) and with the
 * page's own buttons. Leaflet sizes two things without looking at them:
 *
 *   - the layer control's list gets `map height - (offsetTop + 50)`; at
 *     375x560 the attribution alone is 44 px and wraps to more with a few
 *     credits, so the last rows end up under it and a tap lands on the
 *     credit instead (#839 finding 1);
 *   - a popup is as tall as its content and auto-pans with 5 px of padding,
 *     so the antenna-site popup outgrew the map and its close button sat
 *     under the zoom/settings buttons (#839 finding 2).
 *
 * The geometry is pure (listRoom, popupRoom) so it is unit-tested in Node;
 * the two small Leaflet glue functions measure the page and apply it.
 * Every rectangle is relative to the map container: {left, top, right,
 * bottom} in CSS px.
 */
(function (global) {
  'use strict';

  var GAP = 8;          // clearance kept from any chrome, px
  var MIN_LIST = 48;    // the layer list never shrinks below one row and a bit
  var MIN_POPUP = 96;   // nor a popup's scroll area below a few lines
  // Leaflet 1.9.4's popup box around .leaflet-popup-content (leaflet.css):
  // content margins 13+13 / 20+24, wrapper padding 1+1, the 20 px bottom
  // margin that holds the tip, and the +1 _updateLayout adds to the width.
  var POPUP_EXTRA_H = 48;
  var POPUP_EXTRA_W = 47;

  function overlapsX(r, x0, x1) { return r.left < x1 && x0 < r.right; }

  /* `chrome` with every column of narrow controls stacked on top of each
   * other (at least half the narrower one's width shared, at most 2 * GAP
   * between them) joined into one rectangle. Leaflet stacks its controls
   * as separate boxes 10 px apart; Live's right column (zoom, layers,
   * fullscreen, controls) reaches past the middle of a phone's map, and
   * taken one by one its upper boxes padded a popup from above and its
   * lowest box from below, leaving the 96 px minimum (#1269). Joined, the
   * column is the wall it looks like. A handful of rectangles, so the
   * pairwise passes cost nothing. */
  function stackColumns(size, chrome) {
    var out = [], narrow = [], i, j, a, b;
    for (i = 0; i < chrome.length; i++) {
      a = chrome[i];
      if (a.right - a.left > size.x / 4) out.push(a);
      else narrow.push({ left: a.left, top: a.top, right: a.right, bottom: a.bottom });
    }
    var joined = true;
    while (joined) {
      joined = false;
      for (i = 0; i < narrow.length && !joined; i++) {
        for (j = i + 1; j < narrow.length && !joined; j++) {
          a = narrow[i]; b = narrow[j];
          var shared = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          var gap = Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom);
          if (shared * 2 < Math.min(a.right - a.left, b.right - b.left) || gap > 2 * GAP) continue;
          narrow[i] = {
            left: Math.min(a.left, b.left), top: Math.min(a.top, b.top),
            right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom)
          };
          narrow.splice(j, 1);
          joined = true;
        }
      }
    }
    return out.concat(narrow);
  }

  /* The height a list that starts at `box.top` and spans box.left..right
   * may take before it reaches chrome below it or the map's bottom edge.
   * `padBottom` is what the list's own container adds under the list. */
  function listRoom(size, chrome, box, padBottom) {
    var limit = size.y;
    for (var i = 0; i < chrome.length; i++) {
      var r = chrome[i];
      if (r.top >= box.top && overlapsX(r, box.left, box.right) && r.top < limit) limit = r.top;
    }
    return Math.max(MIN_LIST, Math.floor(limit - GAP - box.top - (padBottom || 0)));
  }

  /* Auto-pan padding and a maximum content height for a popup of at most
   * `boxW` px wide (the whole popup box) whose tip is at x `anchorX`.
   *
   * Chrome in the top half of the map pushes the popup down, chrome in the
   * bottom half pushes it up; a column taller than half the map (the
   * desktop Map Controls panel, the zoom/layers column in landscape) is a
   * wall instead and narrows the popup's horizontal room, so it never
   * squeezes the popup to nothing. A narrow button the popup would overlap
   * (the gear and the ruler on the right) becomes a wall too whenever the
   * popup still fits beside it: in landscape the popup then sits beside the
   * buttons instead of under them, where the close button of a popup for a
   * site on the right used to land on the ruler (#841 F1). Only the chrome the
   * popup will overlap after Leaflet's horizontal auto-pan counts, so a
   * button on the far side of a wide map costs nothing. Controls stacked
   * in a column count as that column (stackColumns, #1269). */
  function popupRoom(size, chrome, anchorX, boxW) {
    var mid = size.y / 2, walls = [], flat = [], i, r;
    chrome = stackColumns(size, chrome);
    for (i = 0; i < chrome.length; i++) {
      r = chrome[i];
      if (r.top < mid && r.bottom > mid) walls.push(r); else flat.push(r);
    }
    function place(ws) {
      var padL = GAP, padR = GAP;
      for (var k = 0; k < ws.length; k++) {
        var w = ws[k];
        if ((w.left + w.right) / 2 < size.x / 2) padL = Math.max(padL, w.right + GAP);
        else padR = Math.max(padR, size.x - w.left + GAP);
      }
      var x0 = Math.min(Math.max(anchorX - boxW / 2, padL), size.x - padR - boxW);
      if (x0 < padL) x0 = padL;
      return { padL: padL, padR: padR, x0: x0, x1: x0 + boxW };
    }
    var p = place(walls);
    for (i = 0; i < flat.length; i++) {
      r = flat[i];
      if (r.right - r.left > size.x / 4 || !overlapsX(r, p.x0, p.x1)) continue;
      var q = place(walls.concat([r]));
      if (size.x - q.padL - q.padR < boxW) continue;
      walls.push(r);
      flat.splice(i, 1);
      p = q;
      i = -1; // the popup moved: look at what it overlaps now
    }
    var padT = GAP, padB = GAP;
    for (i = 0; i < flat.length; i++) {
      r = flat[i];
      if (!overlapsX(r, p.x0, p.x1)) continue;
      if (r.bottom <= mid) padT = Math.max(padT, r.bottom + GAP);
      else padB = Math.max(padB, size.y - r.top + GAP);
    }
    return {
      autoPanPaddingTopLeft: [p.padL, padT],
      autoPanPaddingBottomRight: [p.padR, padB],
      maxHeight: Math.max(MIN_POPUP, Math.floor(size.y - padT - padB - POPUP_EXTRA_H))
    };
  }

  // ── Leaflet glue (browser only) ─────────────────────────────────────────

  // The page's own buttons and panels that float over the map (the gear,
  // its panel, the path-profile ruler under the gear, the top and bottom
  // nav, and any page overlay marked data-map-chrome, such as Live's
  // header, #1269, and its VCR bar, which a desktop popup in the middle of
  // the map would otherwise reach under, #1273). Live's desktop map starts
  // at the top of the window, under the top nav, so a popup there put its
  // close button under the nav (#1273); on Map the map starts below the nav
  // and its clipped box is empty. Leaflet's controls are found by class.
  var PAGE_CHROME = '#mapControlsToggle, .map-controls, .map-profile-toggle, .top-nav, .bottom-nav, [data-map-chrome]';

  /* Map-relative rectangles of every visible piece of chrome over `map`,
   * except `skip` (the element being fitted) and anything inside it, and,
   * with `skipHidden`, chrome hidden with visibility: hidden (it still has
   * a box), and, with `skipYield`, chrome that gives way to a popup instead
   * (data-map-yield, see yieldToPopups); a control in a bottom corner that
   * rests on such chrome is then measured where it lands once that gives
   * way, at the map's bottom edge (dropOf). */
  function chromeRects(map, skip, skipHidden, skipYield) {
    var c = map.getContainer(), doc = c.ownerDocument;
    var mr = c.getBoundingClientRect();
    var els = Array.prototype.slice.call(c.querySelectorAll('.leaflet-control'))
      .concat(Array.prototype.slice.call(doc.querySelectorAll(PAGE_CHROME)));
    var out = [], under = skipYield ? yieldOverlays(doc).rects : null;
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (skip && (el === skip || skip.contains(el) || el.contains(skip))) continue;
      if (skipYield && yields(el)) continue;
      var b = el.getBoundingClientRect();
      if (!b.width || !b.height) continue;
      if (skipHidden && doc.defaultView.getComputedStyle(el).visibility === 'hidden') continue;
      var dy = under ? dropOf(el, under, mr.bottom) : 0;
      if (dy) b = { left: b.left, top: b.top + dy, right: b.right, bottom: b.bottom + dy };
      var r = {
        left: Math.max(0, b.left - mr.left), top: Math.max(0, b.top - mr.top),
        right: Math.min(mr.width, b.right - mr.left), bottom: Math.min(mr.height, b.bottom - mr.top)
      };
      if (r.right > r.left && r.bottom > r.top) out.push(r);
    }
    return out;
  }

  function fitList(map, control) {
    var c = control.getContainer && control.getContainer();
    if (!c || !control._map || c.className.indexOf('leaflet-control-layers-expanded') < 0) return;
    var s = c.querySelector('.leaflet-control-layers-list');
    if (!s) return;
    // Measuring at full height clamps scrollTop to 0; a refit (a row
    // tapped, markers re-added, a packet animation) must not throw the
    // viewer back to the top of the list (#841 F8).
    var keep = s.scrollTop;
    s.style.height = '';
    var mr = map.getContainer().getBoundingClientRect();
    var sr = s.getBoundingClientRect(), cr = c.getBoundingClientRect();
    var size = { x: mr.width, y: mr.height };
    var box = { left: cr.left - mr.left, right: cr.right - mr.left, top: sr.top - mr.top };
    var room = listRoom(size, chromeRects(map, c), box, cr.bottom - sr.bottom);
    if (s.scrollHeight > room) {
      s.classList.add('leaflet-control-layers-scrollbar');
      s.style.height = room + 'px';
    } else {
      s.classList.remove('leaflet-control-layers-scrollbar');
    }
    s.scrollTop = keep;
  }

  /* Makes a layer control's list end above the chrome under it, every time
   * it opens and whenever the credits (an overlay switched on), the view
   * (the masts status line) or the map's size change while it is open. */
  function fitLayerControl(map, control) {
    if (!control || control._mcFitted) return control;
    control._mcFitted = true;
    var expand = control.expand;
    control.expand = function () {
      var r = expand.apply(this, arguments);
      fitList(map, control);
      return r;
    };
    var t = null;
    function refit() {
      if (!control._map) { map.off('layeradd layerremove moveend', refit); return; }
      // A closed control has nothing to fit; expand() fits it on opening.
      var c = control.getContainer && control.getContainer();
      if (t || !c || c.className.indexOf('leaflet-control-layers-expanded') < 0) return;
      // After the attribution control has redrawn its credits.
      t = setTimeout(function () { t = null; fitList(map, control); }, 0);
    }
    map.on('layeradd layerremove moveend', refit);
    return control;
  }

  /* popupRoom for `popup` on `map` with its tip at `latlng`, measured from
   * the page. With `skipHidden`, chrome hidden while the popup is open
   * takes no room from it (map.js node popups, #1256); neither does chrome
   * that will give way to it (yieldsNow). */
  function popupRoomAt(map, popup, latlng, skipHidden) {
    var c = map.getContainer(), mr = c.getBoundingClientRect();
    var size = { x: mr.width, y: mr.height };
    var x = map.latLngToContainerPoint(latlng).x;
    var boxW = Math.min(size.x, (popup.options.maxWidth || 300) + POPUP_EXTRA_W);
    return popupRoom(size, chromeRects(map, null, skipHidden, yieldsNow(map)), x, boxW);
  }

  /* Sets `popup`'s auto-pan padding and maxHeight from the chrome over
   * `map`, for a popup whose tip is at `latlng`. Call it before the popup
   * lays itself out (e.g. from its content function). */
  function fitPopup(map, popup, latlng) {
    if (!map || !popup || !latlng) return;
    var room = popupRoomAt(map, popup, latlng, false);
    popup.options.autoPanPaddingTopLeft = room.autoPanPaddingTopLeft;
    popup.options.autoPanPaddingBottomRight = room.autoPanPaddingBottomRight;
    popup.options.maxHeight = room.maxHeight;
  }

  // ── Overlays that give way to a popup on a short screen (#1273) ────────
  //
  // On a landscape phone the map is about 300 px tall. Counted as chrome,
  // Live's VCR bar left a popup at 568x320 a 115 px scroll box, less than
  // one monument zone, so no zone could ever be seen whole. There a page
  // overlay marked data-map-yield takes no room from a popup; instead,
  // while an open popup overlaps it, it gets data-map-yielded (the page
  // hides it) until the popup closes. On a taller screen it does nothing,
  // and an overlay that is also data-map-chrome pads the popup as before.
  // The layer list never makes anything give way, so it keeps its padding.
  //
  // The base map's credit never gives way, even when marked: the tile
  // providers' terms require it to show at all times (map-tile-providers.js,
  // "Powered by Esri"; OSM and CARTO). It stays chrome, so a fitted popup
  // ends above it (#1273 review F1).

  var YIELD_ATTR = 'data-map-yield', YIELDED = 'data-map-yielded';
  var CREDIT_CLASS = 'leaflet-control-attribution';

  /* True when `el` is marked data-map-yield and may give way: never the
   * map credit. */
  function yields(el) {
    return el.hasAttribute(YIELD_ATTR) && !(el.classList && el.classList.contains(CREDIT_CLASS));
  }

  /* The data-map-yield overlays in `doc` that may give way, and their
   * viewport rectangles. */
  function yieldOverlays(doc) {
    var all = doc.querySelectorAll('[' + YIELD_ATTR + ']'), els = [], rects = [];
    for (var i = 0; i < all.length; i++) {
      if (!yields(all[i])) continue;
      els.push(all[i]);
      rects.push(all[i].getBoundingClientRect());
    }
    return { els: els, rects: rects };
  }

  // Leaflet's bottom corners (Live's credit) sit on the page's bottom
  // overlays (the VCR bar). The page drops a corner to the map's bottom
  // edge while the overlay under it gives way (live.css), so the credit
  // stays on screen, and it is counted as chrome there.

  /* Indexes of the rectangles in `rects` that a bottom corner whose bottom
   * edge is at viewport y `y` rests on: their top edge within 1 px of it.
   * An empty box (display: none) holds nothing up. */
  function restsOn(y, rects) {
    var out = [];
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (r.right > r.left && r.bottom > r.top && Math.abs(r.top - y) <= 1) out.push(i);
    }
    return out;
  }

  /* The bottom edge (viewport y) of the Leaflet bottom corner `el` sits
   * in, or null when it is not in one. */
  function cornerBottom(el) {
    var p = el.parentNode;
    if (!p || !p.classList || !p.classList.contains('leaflet-bottom')) return null;
    return p.getBoundingClientRect().bottom;
  }

  /* How far control `el` drops once the overlays (`rects`) it rests on give
   * way: to the map's bottom edge (`mapBottom`), or 0. */
  function dropOf(el, rects, mapBottom) {
    var y = cornerBottom(el);
    return y != null && y < mapBottom && restsOn(y, rects).length ? mapBottom - y : 0;
  }
  // live.css's landscape-phone layout (also short desktop windows).
  var SHORT_SCREEN = '(orientation: landscape) and (max-height: 500px)';

  /* True when data-map-yield overlays give way to popups on `map` now:
   * yieldToPopups is installed and the screen is short. */
  function yieldsNow(map) {
    if (!map || !map._mcYield) return false;
    var w = map.getContainer().ownerDocument.defaultView;
    return !!(w && w.matchMedia && w.matchMedia(SHORT_SCREEN).matches);
  }

  /* Indexes of the rectangles in `rects` that overlap `box` (viewport
   * rectangles, {left, top, right, bottom}); an empty rectangle overlaps
   * nothing. */
  function covering(box, rects) {
    var out = [];
    if (box.right <= box.left || box.bottom <= box.top) return out;
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (r.right > r.left && r.bottom > r.top &&
          r.left < box.right && box.left < r.right && r.top < box.bottom && box.top < r.bottom) out.push(i);
    }
    return out;
  }

  /* On a short screen, makes every data-map-yield overlay give way to an
   * open popup on `map` that it overlaps. Checked when the popup opens,
   * when its content changes (once Leaflet has laid it out and placed it:
   * 'contentupdate' fires before that, so the check runs in a microtask
   * after it, #1273 review F4) and after the map moves (Leaflet's auto-pan);
   * an overlay that gave way stays hidden until the popup closes, so it
   * cannot flicker as the popup moves (one it overlapped only before the
   * auto-pan stays hidden too). Closing restores only the overlays this
   * map hid, and so does the screen turning tall (a phone rotated to
   * portrait). Overlays are found page-wide: one map per page opts in. */
  function yieldToPopups(map) {
    if (!map || map._mcYield) return map;
    var doc = map.getContainer().ownerDocument, open = null, marked = [], queued = false;
    function popupEl() { return open && open.isOpen() && open.getElement(); }
    function check() {
      var el = popupEl();
      if (!el) return;
      if (!yieldsNow(map)) { restore(); return; }
      var ov = yieldOverlays(doc), box = el.getBoundingClientRect();
      var hit = covering(box, ov.rects);
      // A popup over a control in a bottom corner (the credit on the bar):
      // what that corner rests on gives way too, so the corner drops to
      // the map's bottom edge, clear of a fitted popup (the credit never
      // gives way itself).
      var ctrls = map.getContainer().querySelectorAll('.leaflet-bottom .leaflet-control');
      for (var i = 0; i < ctrls.length; i++) {
        var y = cornerBottom(ctrls[i]);
        if (y == null || !covering(box, [ctrls[i].getBoundingClientRect()]).length) continue;
        hit = hit.concat(restsOn(y, ov.rects));
      }
      for (var j = 0; j < hit.length; j++) {
        var o = ov.els[hit[j]];
        if (marked.indexOf(o) >= 0) continue;
        o.setAttribute(YIELDED, '');
        marked.push(o);
      }
    }
    function restore() {
      for (var i = 0; i < marked.length; i++) marked[i].removeAttribute(YIELDED);
      marked = [];
    }
    // Leaflet's update() fires 'contentupdate' and then lays the popup out
    // and places it, all in one task: a microtask runs after that, before
    // the next paint. One check however many updates come in that task.
    function checkLater() {
      if (queued) return;
      queued = true;
      Promise.resolve().then(function () { queued = false; check(); });
    }
    map.on('popupopen', function (e) {
      if (open) open.off('contentupdate', checkLater);
      open = e.popup;
      open.on('contentupdate', checkLater);
      check();
    });
    map.on('popupclose', function (e) {
      if (e.popup !== open) return;
      open.off('contentupdate', checkLater);
      open = null;
      restore();
    });
    map.on('moveend zoomend resize', check);
    map._mcYield = { check: check, open: function () { return !!popupEl(); } };
    return map;
  }

  /* True when a popup is open on `map` and data-map-yield overlays give
   * way to it now (yieldToPopups installed, a short screen). */
  function popupYields(map) {
    return yieldsNow(map) && map._mcYield.open();
  }

  /* Re-runs `map`'s give-way check now, for an overlay the page has just
   * shown while a popup is open (Live's "Show feed", #1280 review N1).
   * A no-op without yieldToPopups or an open popup. */
  function recheckYield(map) {
    if (map && map._mcYield) map._mcYield.check();
  }

  global.MapChromeFit = {
    GAP: GAP,
    MIN_LIST: MIN_LIST,
    MIN_POPUP: MIN_POPUP,
    POPUP_EXTRA_H: POPUP_EXTRA_H,
    POPUP_EXTRA_W: POPUP_EXTRA_W,
    listRoom: listRoom,
    popupRoom: popupRoom,
    fitLayerControl: fitLayerControl,
    fitList: fitList,
    fitPopup: fitPopup,
    popupRoomAt: popupRoomAt,
    SHORT_SCREEN: SHORT_SCREEN,
    covering: covering,
    restsOn: restsOn,
    yieldsNow: yieldsNow,
    yieldToPopups: yieldToPopups,
    popupYields: popupYields,
    recheckYield: recheckYield
  };
})(typeof window !== 'undefined' ? window : this);
