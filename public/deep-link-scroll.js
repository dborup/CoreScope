/* DeepLinkScroll: a page's ?section= deep-link scroll, once per arrival.
 *
 * The node page scrolls to the linked section a moment after it renders.
 * It also renders again on its own: once on every page load (the
 * load-time theme-refresh) and on every later theme or timestamp change.
 * Each render used to schedule its own smooth scroll, so the page jumped
 * back to the section ~0.6 s after load, after the reader had scrolled
 * away, and under a finger that had already aimed at a control (a phone
 * tap landed on the wrong button).
 *
 * The parts of the page that fill in after their own request (the paths
 * list, the neighbours, the scope card) can arrive after that scroll. It
 * was then clamped to the still short page, or the section was pushed down
 * once they came in, so the link did not land on its section (#1106). With
 * deps.holdMs the scroll runs again every deps.checkMs for holdMs after its
 * first run, and aligner() puts the section back where it belongs.
 *
 * create(deps) returns { schedule(key, scroll), rerender(), reset() }:
 *   schedule  runs scroll() after deps.delayMs, then (with deps.holdMs)
 *             every deps.checkMs until holdMs after that first run, unless
 *             key is the deep link already handled (a re-render of the same
 *             one); the reader touching, clicking, scrolling with a wheel
 *             or typing ends it, before or during the hold;
 *   rerender  the page is about to render the same link again: during a
 *             pending scroll or a hold it calls scroll(true), which only
 *             looks at the page before it is replaced and must not scroll;
 *   reset     forgets the handled link and drops a pending scroll or hold
 *             (the page was left).
 * deps: { win, setTimeout, clearTimeout, delayMs, holdMs = 0,
 * checkMs = 250 }.
 *
 * A scroll() that returns false ends the hold.
 *
 * aligner(find) returns a scroll() for schedule: find() gives { box, el },
 * the scroll box and the section, looked up on every run (a re-render
 * replaces them). Each run scrolls el to the top of box, unless it is there
 * already, box is at its end (el is the last section), box is still moving
 * (its own smooth scroll), or el is hidden or not laid out. It returns
 * false, so the hold ends, once box was scrolled by something else while
 * el kept its place in the page (a script, a scrollbar drag). Its own
 * scroll is over at box's next scrollend, or once a scroll event finds el
 * at the top (a browser without scrollend), not only at the next run that
 * sees box stand still: a script's scroll right after it was taken for its
 * own, and the next runs put el back under a tap that was already aimed
 * (#1453). The
 * aligner's first scroll is smooth, as the arrival scroll always was; the
 * corrections after it are instant, so none is still on its way when the
 * reader takes over (a running smooth scroll outlives the input that ends
 * the hold).
 *
 * A re-render moves box too: it puts back scrollTop, or the new page, still
 * shorter, clamps it. So scroll(true), just before the re-render, does that
 * check on the page as it still is, never scrolls, and the next run starts
 * over from the new page (#1184 review F1, F3).
 * Guarded by test-deep-link-scroll.js.
 */
(function (root) {
  'use strict';

  // Input that means the reader has taken over. Passive and capturing, so
  // the listeners never delay a scroll or a tap.
  var INPUT_EVENTS = ['pointerdown', 'touchstart', 'wheel', 'keydown'];
  var LISTEN = { capture: true, passive: true };

  function create(deps) {
    var win = deps.win;
    var handled = null;
    var timer = null;
    var onInput = null;
    var current = null;

    function stop() {
      current = null;
      if (timer !== null) { deps.clearTimeout(timer); timer = null; }
      if (onInput) {
        for (var i = 0; i < INPUT_EVENTS.length; i++) win.removeEventListener(INPUT_EVENTS[i], onInput, LISTEN);
        onInput = null;
      }
    }

    function schedule(key, scroll) {
      if (key === handled) return false;
      stop();
      handled = key;
      current = scroll;
      onInput = function () { stop(); };
      for (var i = 0; i < INPUT_EVENTS.length; i++) win.addEventListener(INPUT_EVENTS[i], onInput, LISTEN);
      var holdMs = deps.holdMs || 0, checkMs = deps.checkMs || 250, held = 0;
      function run() {
        timer = null;
        if (held >= holdMs) stop();
        else { held += checkMs; timer = deps.setTimeout(run, checkMs); }
        if (scroll() === false) stop();
      }
      timer = deps.setTimeout(run, deps.delayMs);
      return true;
    }

    function rerender() {
      if (current && current(true) === false) stop();
    }

    function reset() {
      stop();
      handled = null;
    }

    return { schedule: schedule, rerender: rerender, reset: reset };
  }

  // How far (px) the section may sit from the top of the box and still be
  // there: sub-pixel layout, and the borders of the cards.
  var TOLERANCE_PX = 3;
  var SCROLL_LISTEN = { passive: true };

  function aligner(find) {
    // last: the box's scrollTop and the section's place in the scrolled
    // content at the previous run; mine: the box may still be moving from
    // this aligner's own scroll (smooth, or an instant one since the last
    // run), with the box and the listener that sees that scroll end.
    var last = null, mine = null, scrolled = false;
    function settle() {
      if (!mine) return;
      mine.box.removeEventListener('scroll', mine.onScroll, SCROLL_LISTEN);
      mine.box.removeEventListener('scrollend', mine.onScroll, SCROLL_LISTEN);
      mine = null;
    }
    // follow: box's scroll events until this aligner's own scroll is over:
    // its scrollend (another script's instant scroll in the middle of a
    // smooth one ends both, past the top), or a scroll event with the
    // section at the top. From there on, a move of the box is someone
    // else's (#1453).
    function follow(box) {
      var onScroll = function (e) {
        var t = find();
        var off = t && t.box === box && t.el ? t.el.getBoundingClientRect().top - box.getBoundingClientRect().top : NaN;
        if (e.type !== 'scrollend' && !(Math.abs(off) <= TOLERANCE_PX)) return;
        last = isNaN(off) ? null : { top: box.scrollTop, at: box.scrollTop + off };
        settle();
      };
      mine = { box: box, onScroll: onScroll };
      box.addEventListener('scroll', onScroll, SCROLL_LISTEN);
      box.addEventListener('scrollend', onScroll, SCROLL_LISTEN);
    }
    return function (beforeRender) {
      var t = find();
      var box = t && t.box, el = t && t.el;
      if (!box || !el || el.hidden || !el.getClientRects().length) { last = null; return true; }
      var top = box.scrollTop;
      var off = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
      var at = top + off;
      if (last && top !== last.top) {
        // The box scrolled while the section kept its place in the page,
        // and not by this aligner: the reader or a page script did it (a
        // scrollbar drag sends no input event). Let go. A move within the
        // tolerance is the end of its own smooth scroll, which eases out
        // after a scroll event already found the section at the top.
        if (!mine && Math.abs(top - last.top) > TOLERANCE_PX && Math.abs(at - last.at) <= TOLERANCE_PX) return false;
        // Its own scroll on its way, or scroll anchoring.
        if (!beforeRender) { last = { top: top, at: at }; return true; }
      }
      // The page renders again next (theme-refresh and the like), and
      // restores or clamps scrollTop: that moves the box, not the reader.
      // The next run starts over from the new page.
      if (beforeRender) { last = null; settle(); return true; }
      settle();
      last = { top: top, at: at };
      if (Math.abs(off) <= TOLERANCE_PX) return true;
      if (off > 0 && top >= box.scrollHeight - box.clientHeight - 1) return true;
      follow(box);
      el.scrollIntoView({ behavior: scrolled ? 'auto' : 'smooth', block: 'start' });
      scrolled = true;
      return true;
    };
  }

  // retap: a link (a[data-section-link]) to the hash the page is already on
  // fires no hashchange, so a second tap did nothing while the section was
  // out of view. Scrolls to the section itself and cancels the no-op
  // navigation. A modified click (Ctrl/Cmd/Shift/Alt: new tab, new window,
  // download) or a non-primary button stays the browser's. deps: { hash,
  // doc }. Returns true when it scrolled.
  function parts(hash) {
    var s = String(hash || ''), i = s.indexOf('?');
    var q = i < 0 ? '' : s.slice(i + 1);
    return { path: i < 0 ? s : s.slice(0, i), section: new URLSearchParams(q).get('section') };
  }

  function retap(ev, deps) {
    if (!ev || ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return false;
    var link = ev.target && ev.target.closest ? ev.target.closest('a[data-section-link]') : null;
    if (!link) return false;
    var to = parts(link.getAttribute('href')), cur = parts(deps.hash);
    if (!to.section || to.path !== cur.path || to.section !== cur.section) return false;
    var el = deps.doc.getElementById(to.section);
    if (!el) return false;
    ev.preventDefault();
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return true;
  }

  var api = { create: create, aligner: aligner, retap: retap };
  if (root) root.DeepLinkScroll = api;
})(typeof window !== 'undefined' ? window : null);
