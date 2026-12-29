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
 * create(deps) returns { schedule(key, scroll), rerender(), rendered(),
 * reset() }:
 *   schedule  runs scroll() after deps.delayMs, then (with deps.holdMs)
 *             every deps.checkMs until holdMs after that first run, unless
 *             key is the deep link already handled (a re-render of the same
 *             one); the reader touching, clicking, scrolling with a wheel
 *             or typing ends it, before or during the hold;
 *   rerender  the page is about to render the same link again: during a
 *             pending scroll or a hold it calls scroll(true), which only
 *             looks at the page before it is replaced and must not scroll;
 *   rendered  the re-render is over and has put scrollTop back: calls
 *             scroll.rendered(), if the scroll has one;
 *   reset     forgets the handled link and drops a pending scroll or hold
 *             (the page was left).
 * deps: { win, setTimeout, clearTimeout, delayMs, holdMs = 0,
 * checkMs = 250 }.
 *
 * A scroll() that returns false ends the hold. A scroll() with a dispose()
 * method has it called when the hold ends, however it ends.
 *
 * aligner(find) returns a scroll() for schedule: find() gives { box, el },
 * the scroll box and the section, looked up on every run (a re-render
 * replaces them). Each run scrolls el to the top of box, unless it is there
 * already, box is at its end (el is the last section), box is still moving
 * (its own smooth scroll), or el is hidden or not laid out. It returns
 * false, so the hold ends, once box was scrolled by something else while
 * el kept its place in the page (a script, a scrollbar drag), but not
 * when the browser pulled box up to its end because the page got shorter.
 * Its own scroll is over at box's next scrollend, or once a scroll event
 * finds box at the scrollTop it went to (within 1 px), not
 * only at the next run that sees box stand still: a script's scroll right
 * after it was taken for its own, and the next runs put el back under a
 * tap that was already aimed (#1453). The aligner's first scroll is
 * smooth, as the arrival scroll always was; the corrections after it are instant, so none is still on its way when the
 * reader takes over (a running smooth scroll outlives the input that ends
 * the hold).
 *
 * A re-render moves box too: it puts back scrollTop, or the new page, still
 * shorter, clamps it. So scroll(true), just before the re-render, does that
 * check on the page as it still is, never scrolls, and the next run starts
 * over from the new page (#1184 review F1, F3). Unless scroll.rendered(),
 * called once the re-render has put scrollTop back, measured the new page:
 * then the next run tells a script's scroll after the re-render from late
 * content above, as it does without one; before, it put the section back
 * over that scroll (#1877). rendered() measures only when the hold knew
 * where the box was before the re-render, with no scroll of its own on its
 * way: before the first run the reader has been nowhere, and a moving box
 * is no place to compare with.
 *
 * The aligner turns scroll anchoring off on box (overflow-anchor: none) from
 * its first run until the hold ends, however it ends, and then gives box its
 * own inline value back. Chromium's anchoring puts back the px a clamp took
 * once the page grows again below: box moved with el in place, which the
 * aligner took for someone else's scroll, and let go with el 85 to 443 px
 * off the top (#1512). While the hold runs, the aligner keeps el in place
 * itself; once the reader takes over, anchoring keeps their place when late
 * content arrives above.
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
      var scroll = current;
      current = null;
      if (timer !== null) { deps.clearTimeout(timer); timer = null; }
      if (onInput) {
        for (var i = 0; i < INPUT_EVENTS.length; i++) win.removeEventListener(INPUT_EVENTS[i], onInput, LISTEN);
        onInput = null;
      }
      if (scroll && typeof scroll.dispose === 'function') scroll.dispose();
    }

    function schedule(key, scroll) {
      if (key === handled) return false;
      stop();
      handled = key;
      current = scroll;
      onInput = function () { stop(); };
      for (var i = 0; i < INPUT_EVENTS.length; i++) win.addEventListener(INPUT_EVENTS[i], onInput, LISTEN);
      var holdMs = deps.holdMs || 0, checkMs = deps.checkMs || 250, held = 0;
      // The last run scrolls before stop(), so stop() disposes what that
      // scroll left behind.
      function run() {
        timer = null;
        var more = held < holdMs;
        if (more) { held += checkMs; timer = deps.setTimeout(run, checkMs); }
        if (scroll() === false || !more) stop();
      }
      timer = deps.setTimeout(run, deps.delayMs);
      return true;
    }

    function rerender() {
      if (current && current(true) === false) stop();
    }

    function rendered() {
      if (current && typeof current.rendered === 'function') current.rendered();
    }

    function reset() {
      stop();
      handled = null;
    }

    return { schedule: schedule, rerender: rerender, rendered: rendered, reset: reset };
  }

  // How far (px) the section may sit from the top of the box and still be
  // there: sub-pixel layout, and the borders of the cards.
  var TOLERANCE_PX = 3;
  // How far (px) the box may stop from the scrollTop its own scroll went to
  // and have arrived: scrollTop snaps to device pixels. Tighter than
  // TOLERANCE_PX: a smooth scroll's easing frames a few px short of the
  // target come before its last one (Firefox: 2.9 px short, then 3.2 px on).
  var ARRIVED_PX = 1;
  var SCROLL_LISTEN = { passive: true };

  // The box's scrollTop and the section's place in the scrolled content.
  function place(box, el) {
    var top = box.scrollTop;
    return { top: top, at: top + el.getBoundingClientRect().top - box.getBoundingClientRect().top };
  }

  function aligner(find) {
    // last: the box's scrollTop and the section's place in the scrolled
    // content at the previous run; mine: this aligner's own scroll
    // may still be moving the box (smooth, or an instant one since the last
    // run), with the box and the listener that sees it end.
    var last = null, mine = null, scrolled = false;
    // rebase: scroll(true) saw the box where the last run left it (or
    // where its moves since were taken in), so rendered() measures the new
    // page (#1877).
    var rebase = false;
    // anchored: the box whose scroll anchoring this aligner turned off, and
    // the inline overflow-anchor it had before.
    var anchored = null;
    function anchor() {
      if (!anchored) return;
      anchored.box.style.overflowAnchor = anchored.was;
      anchored = null;
    }
    function unanchor(box) {
      if (anchored && anchored.box === box) return;
      anchor();
      anchored = { box: box, was: box.style.overflowAnchor };
      box.style.overflowAnchor = 'none';
    }
    function settle() {
      if (!mine) return;
      mine.box.removeEventListener('scroll', mine.onScroll, SCROLL_LISTEN);
      mine.box.removeEventListener('scrollend', mine.onScroll, SCROLL_LISTEN);
      mine = null;
    }
    // follow: box's scroll events until this aligner's own scroll is over:
    // its scrollend (another script's instant scroll in the middle of a
    // smooth one ends both, past the top), or a scroll event with the box
    // at the scrollTop the scroll went to (within ARRIVED_PX), whichever
    // comes first; a browser without scrollend has only the latter. Not at
    // the first frame with the section at the top: a smooth scroll keeps the target it had at the call, so content above
    // that shrinks in the meantime makes it pass the section and run on
    // (#1498 review F2). From there on, a move of the box is someone
    // else's (#1453). A scroll event costs one scrollTop read; the section
    // is measured once, when the scroll is over.
    function follow(box, to) {
      var onScroll = function (e) {
        var top = box.scrollTop;
        if (e.type !== 'scrollend' && Math.abs(top - to) > ARRIVED_PX) return;
        settle();
        var t = find();
        last = t && t.box === box && t.el ? place(box, t.el) : null;
      };
      mine = { box: box, onScroll: onScroll };
      box.addEventListener('scroll', onScroll, SCROLL_LISTEN);
      box.addEventListener('scrollend', onScroll, SCROLL_LISTEN);
    }
    var scroll = function (beforeRender) {
      rebase = false;
      var t = find();
      var box = t && t.box, el = t && t.el;
      if (box && !beforeRender) unanchor(box);
      if (!box || !el || el.hidden || !el.getClientRects().length) { last = null; return true; }
      var top = box.scrollTop, end = box.scrollHeight - box.clientHeight;
      var off = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
      var at = top + off;
      if (last && top !== last.top) {
        // The box scrolled while the section kept its place in the page,
        // and not by this aligner: the reader or a page script did it (a
        // scrollbar drag sends no input event). Let go. Not for a move
        // within the tolerance: the end of its own smooth scroll, which
        // eases out after a scroll event found it at its target. Not for
        // the box pulled up onto its end: only the end moving up (the page
        // got shorter) does that, the browser clamping scrollTop (#1498
        // review F1).
        var clamped = top < last.top && top >= end - 1;
        if (!mine && !clamped && Math.abs(top - last.top) > TOLERANCE_PX && Math.abs(at - last.at) <= TOLERANCE_PX) return false;
        // Its own scroll on its way, or a clamp (scroll anchoring is off
        // while the hold runs).
        if (!beforeRender) { last = { top: top, at: at }; return true; }
      }
      // The page renders again next (theme-refresh and the like), and
      // restores or clamps scrollTop: that moves the box, not the reader.
      // The next run starts over from the new page.
      if (beforeRender) { rebase = !!last && !mine; last = null; settle(); return true; }
      settle();
      last = { top: top, at: at };
      if (Math.abs(off) <= TOLERANCE_PX) return true;
      if (off > 0 && top >= end - 1) return true;
      follow(box, Math.max(0, Math.min(at, end)));
      el.scrollIntoView({ behavior: scrolled ? 'auto' : 'smooth', block: 'start' });
      scrolled = true;
      return true;
    };
    // rendered: the re-render is over. The new page, as it put scrollTop
    // back (or clamped it), is where the next run compares from (#1877).
    scroll.rendered = function () {
      if (!rebase) return;
      rebase = false;
      var t = find();
      var box = t && t.box, el = t && t.el;
      if (box && el && !el.hidden && el.getClientRects().length) last = place(box, el);
    };
    // dispose: the hold is over (create()'s stop), also in the middle of
    // its own scroll (#1498 review F3).
    scroll.dispose = function () { settle(); anchor(); };
    return scroll;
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
