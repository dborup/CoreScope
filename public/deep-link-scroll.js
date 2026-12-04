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

  var api = { create: create };
  if (root) root.DeepLinkScroll = api;
})(typeof window !== 'undefined' ? window : null);
