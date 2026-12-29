'use strict';

const QUIET_MS = 350; // covers the theme refresh debounce (300 ms) and Leaflet tile pruning
const POLL_MS = 50;
const traffic = new WeakMap();
let waitId = 0;

// Install before navigation. A response event (or route.fulfill returning)
// only proves that a response has started, not that its body has arrived.
function trackMapTraffic(page, now = () => performance.now()) {
  if (traffic.has(page)) return;
  const state = { pending: new Set(), lastActivity: now(), now };
  page.on('request', request => {
    if (!['image', 'fetch', 'xhr'].includes(request.resourceType())) return;
    state.pending.add(request);
    state.lastActivity = now();
  });
  const terminal = request => {
    if (state.pending.delete(request)) state.lastActivity = now();
  };
  page.on('requestfinished', terminal);
  page.on('requestfailed', terminal);
  traffic.set(page, state);
}

// This predicate runs in the browser, not in the test process. Observe the
// actual map, layers, and images (including terrain), not the expected WMS
// provider, request count, credit, filter, image size, or viewport coverage.
// An empty tile set and completed-but-failed images are valid *readiness*
// outcomes; the caller's existing assertions decide whether they are correct.
function readyFrame({ id, quietMs }) {
  let state = window.__e2e741Ready;
  if (!state || state.id !== id) state = window.__e2e741Ready = { id };
  const busy = () => { state.elements = null; return false; };
  const root = document.getElementById('leaflet-map') || document.getElementById('liveMap');
  if (!root || !root.isConnected || !window._customizerV2?.initDone) return busy();
  const isLive = root.id === 'liveMap';
  const map = isLive ? window._liveGetMap?.() : window.__mc_map;
  if (!map || !map._loaded || map._mcGone || map.getContainer() !== root) return busy();
  // Map sets data-loaded even on error. Live installs its nav pin at the
  // end of initialization (and removes it on destruction). Neither signal
  // depends on the number of nodes or on a successful tile/provider result.
  if (isLive ? !document.getElementById('navPinBtn') : root.getAttribute('data-loaded') !== 'true') return busy();
  if (map._animatingZoom || map._panAnim?._inProgress || document.fonts?.status === 'loading') return busy();
  const control = root.querySelector('.leaflet-control-layers');
  const pane = root.querySelector('.leaflet-map-pane');
  if (!control || !pane) return busy();
  const layers = [];
  map.eachLayer(layer => { if (typeof layer.isLoading === 'function') layers.push(layer); });
  // Include all actual tile elements rather than requiring a particular
  // visible layer or a nonempty tile set (e.g. Natur outside Denmark).
  const tiles = Array.from(root.querySelectorAll('img.leaflet-tile'));
  if (tiles.some(tile => !tile.complete)) return busy();
  const attr = root.querySelector('.leaflet-control-attribution');
  const rect = el => {
    const r = el.getBoundingClientRect();
    return [r.left, r.top, r.right, r.bottom];
  };
  const centre = map.getCenter();
  const elements = [root, map, control, pane, attr, ...layers, ...tiles];
  const signature = JSON.stringify([centre.lat, centre.lng, map.getZoom(),
    document.documentElement.getAttribute('data-theme'),
    rect(root), rect(control), rect(pane), attr && rect(attr),
    tiles.map(tile => [tile.src, tile.naturalWidth, tile.naturalHeight, rect(tile)])]);
  const same = state.elements && state.elements.length === elements.length &&
    elements.every((el, i) => el === state.elements[i]) && state.signature === signature;
  const now = performance.now();
  if (!same) Object.assign(state, { elements, signature, since: now });
  return now - state.since >= quietMs;
}

// A step that checks that something was NOT requested needs the time its
// fixed wait gave a late request (a timer) to show up; the drawn map does not
// say that nothing more will come. Such a step calls keepFixedWaits(page),
// and each wait on that page then lasts at least its floorMs, the fixed wait
// it replaced, counted from the call (PR #1870 review).
const fixedWaits = new WeakSet();
function keepFixedWaits(page) { fixedWaits.add(page); }

// Poll both the current browser view and the Page's request ledger under one
// deadline. A new wait (including a reload or SPA remount) needs fresh evidence.
// The suite retains its original fixed waits for no-request and count/churn
// checks (keepFixedWaits and floorMs); otherwise this helper is for positive
// rendering steps.
async function waitForTileMapReady(page, { timeoutMs = 20000, floorMs = 0 } = {}) {
  const state = traffic.get(page);
  if (!state) throw new Error('trackMapTraffic must run before navigation');
  const until = state.now() + (fixedWaits.has(page) ? floorMs : 0);
  await waitReady(page, state, timeoutMs);
  const rest = until - state.now();
  if (rest > 0) await page.waitForTimeout(rest);
}

async function waitReady(page, state, timeoutMs) {
  const start = state.now();
  const id = ++waitId;
  const timedOut = cause => new Error(`map readiness timed out after ${timeoutMs} ms (${state.pending.size} pending image/API requests)`, { cause });
  for (;;) {
    const remaining = timeoutMs - (state.now() - start);
    if (remaining <= 0) throw timedOut();
    let handle;
    try {
      handle = await page.waitForFunction(readyFrame, { id, quietMs: QUIET_MS }, { polling: POLL_MS, timeout: remaining });
    } catch (error) {
      if (error.name === 'TimeoutError' || /timeout/i.test(error.message)) throw timedOut(error);
      throw error;
    }
    await handle.dispose();
    const now = state.now();
    if (now - start >= timeoutMs) throw timedOut();
    if (!state.pending.size && now - Math.max(start, state.lastActivity) >= QUIET_MS) return;
    await page.waitForTimeout(Math.min(POLL_MS, timeoutMs - (now - start)));
  }
}

module.exports = { trackMapTraffic, waitForTileMapReady, keepFixedWaits };
