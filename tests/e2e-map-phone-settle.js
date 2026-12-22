'use strict';

let sequence = 0;

// Executed in the page by Playwright. A quiet DOM alone is not sufficient:
// the map must be the current mount, its node load must have settled, and
// its current-view masts must have arrived (including their response bodies).
// No geometry is judged here: stable but wrong placement is for the suite's
// existing assertions to reject. No scrolling, pans, clicks or layer changes.
function readyFrame({ token, site, popup }) {
  const map = window.__mc_map;
  let state = window.__mapPhoneSettle;
  if (!state || state.token !== token || state.map !== map) state = window.__mapPhoneSettle = { token, map, signature: null, since: 0 };
  function busy() { state.signature = null; return false; }
  const root = document.getElementById('leaflet-map');
  if (!root || !root.isConnected || !map || !map._loaded || map.getContainer() !== root ||
      root.getAttribute('data-loaded') !== 'true' || !document.querySelector('#mapProfileToggle') ||
      map._animatingZoom || (map._panAnim && map._panAnim._inProgress) ||
      (document.fonts && document.fonts.status !== 'loaded')) return busy();

  const masts = map._mcMasts, cfg = window.MC_getMastsConfig();
  if (!masts || !cfg) return busy();
  const groups = masts.groups;
  const active = map.hasLayer(groups.sites) || map.hasLayer(groups.interference);
  const b = map.getBounds();
  const cells = active && map.getZoom() >= window.MastsLayer.settings(cfg).minZoom
    ? window.MastsLayer.cellsForView({ south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() }, cfg) || []
    : [];
  const s = masts.stats();
  // schedule() debounces the loader by 250ms. pending=0 alone would accept
  // its initial empty view, or a stale equally-sized view after a pan.
  // This suite never arms the profile or pins out-of-view mast cells.
  if (s.pending || s.inFlight || s.wanted !== cells.length || s.loaded !== cells.length ||
      s.attached !== cells.length || !cells.every(c => masts.data(c.key))) return busy();

  if (site) {
    // The test clicks the canvas, not an injected marker or a DOM surrogate.
    // Confirm the real site has been attached before taking its coordinates.
    let found = false;
    function visit(layer) {
      if (layer.getLatLng) {
        const ll = layer.getLatLng();
        if (map.hasLayer(layer) && ll.lat === site.lat && ll.lng === site.lon) found = true;
      } else if (layer.eachLayer) layer.eachLayer(visit);
    }
    if (map.hasLayer(groups.sites)) groups.sites.eachLayer(visit);
    if (!found && map.hasLayer(groups.interference)) groups.interference.eachLayer(visit);
    if (!found) return busy();
  }
  if (popup) {
    if (!document.querySelector(popup + ' .leaflet-popup-content-wrapper')) return busy();
    // Heritage initially opens a lookup placeholder; the real response
    // replaces it and runs fitPopup/auto-pan again. Wait for the stub's
    // actual final content, not the smaller loading popup.
    if (popup === '.mc-heritage-popup' && !document.querySelector(popup + ' .mc-heritage-credit')) return busy();
  }

  const sel = '#leaflet-map, .leaflet-map-pane, .leaflet-control-layers, .leaflet-control-zoom, .leaflet-control-attribution, .bottom-nav, #mapControlsToggle, .map-controls, #mapProfileToggle, .mc-masts-status' +
    (popup ? ', ' + popup + ', ' + popup + ' .leaflet-popup-content-wrapper, ' + popup + ' .leaflet-popup-close-button' : '');
  const elements = Array.from(document.querySelectorAll(sel));
  const rects = elements.map(el => {
    const r = el.getBoundingClientRect();
    return [r.left, r.top, r.right, r.bottom];
  });
  const signature = JSON.stringify([map.getCenter(), map.getZoom(), active, cells.map(c => c.key), rects]);
  const now = performance.now();
  if (signature !== state.signature || !state.elements || elements.length !== state.elements.length ||
      elements.some((el, i) => el !== state.elements[i])) {
    state.signature = signature; state.elements = elements; state.since = now;
  }
  // Longer than the current 250ms masts update and the 300ms boot theme
  // debounce. The window restarts on activity/geometry changes. It is a
  // bounded observation of this lifecycle, not a guarantee about all future
  // timers. The test's longer negative/gesture windows remain separate.
  return now - state.since >= 350;
}

async function waitForMapReady(page, { site = null, popup = null, timeout = 10000 } = {}) {
  await page.waitForFunction(readyFrame, { token: ++sequence, site, popup }, { polling: 50, timeout });
}

module.exports = { waitForMapReady };
