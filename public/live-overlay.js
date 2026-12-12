/* === CoreScope — live-overlay.js === */
/* A full-container canvas for Live's particle effects (Matrix Rain in
 * live.js, the seasonal snow in live-seasonal.js). The canvas takes the
 * size of `container` and goes into `parent` (default: the container; the
 * snow puts it into a Leaflet pane so it stays under the popups).
 *
 * What it owns, so no effect has to get it right on its own:
 *   - a hard particle cap (maxParticles, a number or a function read on
 *     every add): at the cap the NEW particle is refused (add returns
 *     false) and the ones already falling finish their run. That is on
 *     purpose: dropping the newest is O(1), never cuts a falling drop off
 *     mid-screen, and the next free slot takes the next packet;
 *   - one rAF loop that runs only while there is something to draw: it
 *     stops when no particle is left and isDue() says nothing is due, and
 *     pauses while document.hidden (adds are dropped, not queued);
 *   - an optional frame floor (minFrameMs) for effects that look fine at
 *     30 fps;
 *   - the resize and visibilitychange listeners, removed on stop(), which
 *     also cancels the frame and removes the canvas.
 *
 * The effect's draw(ctx, W, H, now, particles, dt) updates and paints the
 * particles; it marks a finished one `dead = true` and the overlay drops it
 * after the frame (one pass, no splice). Every dependency is injectable
 * (doc, win, raf, caf) for the vm tests in test-live-overlay.js.
 */
'use strict';

(function () {
  function create(opts) {
    var doc = opts.doc || window.document;
    var win = opts.win || window;
    var raf = opts.raf || function (fn) { return win.requestAnimationFrame(fn); };
    var caf = opts.caf || function (id) { win.cancelAnimationFrame(id); };
    var container = opts.container;
    var parent = opts.parent || container;
    var minFrameMs = opts.minFrameMs || 0;
    var canvas = null, ctx = null, rafId = null, lastDraw = 0, drawing = false;
    var particles = [];

    function cap() {
      var m = typeof opts.maxParticles === 'function' ? opts.maxParticles() : opts.maxParticles;
      return m > 0 ? m : 0;
    }
    function due(now) { return !!(opts.isDue && opts.isDue(now)); }
    function fit() {
      canvas.width = container.clientWidth;
      canvas.height = container.clientHeight;
    }
    function onResize() { if (canvas) fit(); }
    function onVisibility() {
      if (doc.hidden) halt();
      else wake();
    }
    function halt() {
      if (rafId != null) { caf(rafId); rafId = null; }
    }
    function wake() {
      // An add from inside draw() (an isDue effect) does not schedule: the
      // frame decides that itself when it ends.
      if (!canvas || rafId != null || drawing || doc.hidden) return;
      if (!particles.length && !due()) return;
      rafId = raf(frame);
    }
    function frame(now) {
      rafId = null;
      if (!canvas || doc.hidden) return;
      if (minFrameMs && lastDraw && now - lastDraw < minFrameMs) { rafId = raf(frame); return; }
      var dt = lastDraw ? Math.min(100, now - lastDraw) : 16;
      lastDraw = now;
      var W = canvas.width, H = canvas.height;
      ctx.clearRect(0, 0, W, H);
      drawing = true;
      try { opts.draw(ctx, W, H, now, particles, dt); } finally { drawing = false; }
      var j = 0;
      for (var i = 0; i < particles.length; i++) if (!particles[i].dead) particles[j++] = particles[i];
      particles.length = j;
      if (particles.length || due(now)) rafId = raf(frame);
      else { lastDraw = 0; ctx.clearRect(0, 0, W, H); }
    }

    return {
      start: function () {
        if (canvas || !container) return;
        canvas = doc.createElement('canvas');
        canvas.id = opts.id || '';
        canvas.style.cssText = 'position:absolute;inset:0;z-index:' + (opts.zIndex == null ? 1 : opts.zIndex) + ';pointer-events:none;';
        if (canvas.setAttribute) canvas.setAttribute('aria-hidden', 'true');
        fit();
        parent.appendChild(canvas);
        ctx = canvas.getContext('2d');
        particles = [];
        lastDraw = 0;
        win.addEventListener('resize', onResize);
        doc.addEventListener('visibilitychange', onVisibility);
        wake();
      },
      stop: function () {
        halt();
        if (canvas) {
          win.removeEventListener('resize', onResize);
          doc.removeEventListener('visibilitychange', onVisibility);
          canvas.remove();
        }
        canvas = null; ctx = null; particles = []; lastDraw = 0;
      },
      // add returns false when the particle was dropped: stopped, hidden or full.
      add: function (p) {
        if (!canvas || doc.hidden || particles.length >= cap()) return false;
        particles.push(p);
        wake();
        return true;
      },
      wake: wake,
      count: function () { return particles.length; },
      running: function () { return rafId != null; },
      canvas: function () { return canvas; },
    };
  }

  window.LiveCanvasOverlay = { create: create };
})();
