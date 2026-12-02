/* theme-watch.js — one subscription to "the theme may have changed", shared
 * by every layer that resolves CSS variables into fixed colours (Leaflet
 * styles, canvas gradients): the node heat map (#914, heat-gradient.js) and
 * the Areas (DAGI) choropleth (#1002 M3).
 *
 * Three things change the theme:
 *   - a customizer edit or the server theme ('theme-changed'),
 *   - a colour-blind preset ('cb-preset-changed'),
 *   - the dark-mode toggle, which only flips <html data-theme> and sends no
 *     event, so one module-level MutationObserver watches that attribute.
 *
 * watch(signature, cb): after any of them, and at most once per burst (a
 * 30 ms timer), signature() is read again; cb() runs only when it differs
 * from the last one, so an unrelated change costs one string compare.
 * Returns the unsubscribe.
 */
(function () {
  'use strict';

  // The observer lives for the page's life (a subscriber-less call is a
  // no-op), so a page that mounts and unmounts leaves no observer behind.
  var subscribers = [];
  function pokeAll() { subscribers.slice().forEach(function (f) { f(); }); }
  if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement && document.documentElement.nodeType) {
    new MutationObserver(pokeAll).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  function watch(signature, cb) {
    var last = signature(), timer = null;
    function check() {
      timer = null;
      var now = signature();
      if (now === last) return;
      last = now;
      cb();
    }
    function schedule() {
      if (timer != null) return;
      timer = -1; // set first: a synchronous timer (a test's) clears it in check()
      var t = setTimeout(check, 30);
      if (timer === -1) timer = t;
    }
    window.addEventListener('theme-changed', schedule);
    window.addEventListener('cb-preset-changed', schedule);
    subscribers.push(schedule);
    return function unwatch() {
      window.removeEventListener('theme-changed', schedule);
      window.removeEventListener('cb-preset-changed', schedule);
      var k = subscribers.indexOf(schedule);
      if (k >= 0) subscribers.splice(k, 1);
      if (timer != null) { clearTimeout(timer); timer = null; }
    };
  }

  window.ThemeWatch = { watch: watch };
})();
