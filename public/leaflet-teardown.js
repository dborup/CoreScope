/* leaflet-teardown.js — #1969: nothing Leaflet queued for a map runs on it
 * after the map was removed.
 *
 * Live removes its map on every page change and every in-place remount.
 * Two Leaflet 1.9.4 faults let a queued frame or timer run on the removed
 * map afterwards and throw (both reproduced on Live with Playwright's clock):
 *
 * 1. The canvas renderer loses the id of a queued redraw frame.
 *    _updatePaths() (every moveend and viewreset: the map's resize refit,
 *    the end of a pan) calls _redraw() synchronously, and _redraw() starts
 *    with `_redrawRequest = null` while the frame is still queued. The next
 *    _requestRedraw() queues a second frame, and on map.remove()
 *    _destroyContainer() cancels only that one. The first then runs on the
 *    removed renderer: `this._ctx.clearRect` on the deleted context.
 *    keepCanvasFrame() makes a _redraw() outside the frame cancel the frame,
 *    so a renderer has at most one queued and the removal cancels it. That
 *    redraw is a full one (_updatePaths() clears the bounds first), so the
 *    cancelled frame would only have drawn the same pixels again.
 * 2. map.remove() leaves a running zoom animation running: its 250 ms
 *    _onZoomTransitionEnd timer then moves the removed map ('_leaflet_pos'
 *    of the deleted map pane). removeMap() ends the animation first, while
 *    the map is whole, so that timer finds nothing to do.
 */
(function (root) {
  'use strict';

  function keepCanvasFrame(L) {
    var C = L && L.Canvas && L.Canvas.prototype;
    if (!C || C._redraw.keepsFrame) return;
    var redraw = C._redraw;
    function redrawKeepingFrame() {
      // Run by the frame itself, the id is that of the running frame, and
      // cancelling it does nothing.
      if (this._redrawRequest) L.Util.cancelAnimFrame(this._redrawRequest);
      return redraw.call(this);
    }
    redrawKeepingFrame.keepsFrame = true;
    C._redraw = redrawKeepingFrame;
  }

  // Use instead of map.remove().
  function removeMap(map) {
    if (!map) return;
    if (map._animatingZoom) map._onZoomTransitionEnd();
    map.remove();
  }

  root.LeafletTeardown = { keepCanvasFrame: keepCanvasFrame, removeMap: removeMap };
  // Before any map exists: a frame queued earlier keeps the old _redraw.
  keepCanvasFrame(root.L);
})(window);
