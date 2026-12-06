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
 * create(deps) returns { schedule(key, scroll), reset() }:
 *   schedule  runs scroll() after deps.delayMs, unless key is the deep
 *             link already handled (a re-render of the same one), or the
 *             reader touches, clicks, scrolls with a wheel or types first;
 *   reset     forgets the handled link and drops a pending scroll (the
 *             page was left).
 * deps: { win, setTimeout, clearTimeout, delayMs }. Guarded by
 * test-deep-link-scroll.js.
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

    function stop() {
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
      onInput = function () { stop(); };
      for (var i = 0; i < INPUT_EVENTS.length; i++) win.addEventListener(INPUT_EVENTS[i], onInput, LISTEN);
      timer = deps.setTimeout(function () {
        timer = null;
        stop();
        scroll();
      }, deps.delayMs);
      return true;
    }

    function reset() {
      stop();
      handled = null;
    }

    return { schedule: schedule, reset: reset };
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

  var api = { create: create, retap: retap };
  if (root) root.DeepLinkScroll = api;
})(typeof window !== 'undefined' ? window : null);
