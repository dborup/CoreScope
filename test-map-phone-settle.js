'use strict';

const assert = require('node:assert/strict');
const { waitForMapReady } = require('./tests/e2e-map-phone-settle');

// Run the actual predicate with deterministic map, DOM and timing state. A
// model page advances its clock at Playwright's polling cadence; no sleeping.
function fixture() {
  let time = 0;
  const at = [];
  const bounds = { getSouth: () => 55, getNorth: () => 56, getWest: () => 9, getEast: () => 10 };
  const root = { isConnected: true, getAttribute: name => name === 'data-loaded' ? 'true' : null };
  const box = { left: 10, top: 20, right: 320, bottom: 500 };
  const rect = () => ({ ...box });
  const popup = { getBoundingClientRect: rect };
  const site = { lat: 55.7572, lon: 9.4188 };
  const marker = { getLatLng: () => ({ lat: site.lat, lng: site.lon }) };
  const sites = { eachLayer: fn => fn(marker) }, interference = {};
  const cells = new Set(['a', 'b']);
  let wanted = 2, pending = 0, attached = 2, markerAttached = true;
  let active = true, zoom = 15, lookup = false;
  const map = {
    _loaded: true, _animatingZoom: false, _panAnim: { _inProgress: false },
    getContainer: () => root, getBounds: () => bounds, getZoom: () => zoom,
    getCenter: () => ({ lat: 55.5, lng: 9.5 }),
    hasLayer: layer => layer === sites ? active : layer === marker && markerAttached,
    _mcMasts: {
      groups: { sites, interference },
      stats: () => ({ wanted, pending, loaded: wanted - pending, attached, inFlight: pending }),
      data: key => cells.has(key) ? {} : null,
    },
  };
  root.getBoundingClientRect = rect;
  const doc = {
    getElementById: id => id === 'leaflet-map' ? root : null,
    querySelector: sel => {
      if (sel === '#mapProfileToggle') return root;
      if (sel === '.mc-heritage-popup .mc-heritage-credit') return lookup ? null : root;
      if (sel === '.mc-heritage-popup' || sel === '.mc-heritage-popup .leaflet-popup-content-wrapper') return popup;
      return null;
    },
    querySelectorAll: () => [popup],
    fonts: { status: 'loaded' },
  };
  const win = {
    __mc_map: map, MC_getMastsConfig: () => ({}),
    MastsLayer: { settings: () => ({ minZoom: 13 }), cellsForView: () => [{ key: 'a' }, { key: 'b' }] },
  };
  const page = {
    async waitForFunction(fn, arg, opts) {
      assert.equal(opts.polling, 50);
      assert.ok(opts.timeout > 0);
      const saved = [global.window, global.document, global.performance];
      global.window = win; global.document = doc; global.performance = { now: () => time };
      try {
        const deadline = time + opts.timeout;
        while (time < deadline) {
          while (at.length && at[0].when <= time) at.shift().fn();
          if (fn(arg)) return;
          time += opts.polling;
        }
        throw new Error('test page timeout');
      } finally { [global.window, global.document, global.performance] = saved; }
    },
  };
  return {
    page, map, root, doc, win, box, site, cells,
    schedule: (when, fn) => { at.push({ when, fn }); at.sort((a, b) => a.when - b.when); },
    now: () => time,
    setMasts: state => { if ('wanted' in state) wanted = state.wanted; if ('pending' in state) pending = state.pending; if ('attached' in state) attached = state.attached; },
    setMarkerAttached: value => { markerAttached = value; },
    setInactive: () => { active = false; wanted = 0; attached = 0; },
    setZoom: value => { zoom = value; },
    setLookup: value => { lookup = value; },
  };
}

(async () => {
  // An idle controller *before* its debounced first view is not readiness.
  {
    const f = fixture();
    f.cells.clear(); f.setMasts({ wanted: 0, pending: 0, attached: 0 });
    f.schedule(250, () => f.setMasts({ wanted: 2, pending: 2 }));
    f.schedule(800, () => { f.cells.add('a'); f.cells.add('b'); f.setMasts({ pending: 0, attached: 2 }); });
    await waitForMapReady(f.page);
    assert.equal(f.now(), 1150, 'wait for current cells, including their delayed bodies');
    console.log('PASS cold masts debounce and delayed data');
  }
  {
    const f = fixture(); f.cells.delete('b');
    await assert.rejects(waitForMapReady(f.page, { timeout: 1000 }), /timeout/);
    console.log('PASS stale equal-sized view cannot pass');
  }
  {
    const f = fixture(); f.map._panAnim._inProgress = true;
    f.schedule(500, () => { f.map._panAnim._inProgress = false; });
    f.schedule(700, () => { f.box.top += 100; });
    await waitForMapReady(f.page);
    assert.equal(f.now(), 1050, 'wait for pan and later refit, not just first stable frame');
    console.log('PASS pan completion and geometry stability');
  }
  {
    const f = fixture(); f.map._animatingZoom = true;
    await assert.rejects(waitForMapReady(f.page, { timeout: 800 }), /timeout/);
    console.log('PASS stuck animation fails closed');
  }
  {
    const f = fixture(); f.setMarkerAttached(false);
    f.schedule(400, () => f.setMarkerAttached(true));
    await waitForMapReady(f.page, { site: f.site });
    assert.equal(f.now(), 750, 'a loaded cell alone does not prove a tappable marker is attached');
    console.log('PASS mast marker attachment precedes tapping');
  }
  for (const belowZoom of [false, true]) {
    const f = fixture(); f.cells.clear();
    if (belowZoom) { f.setZoom(12); f.setMasts({ wanted: 0, pending: 0, attached: 0 }); }
    else f.setInactive();
    await waitForMapReady(f.page);
    assert.equal(f.now(), 350);
    console.log('PASS ' + (belowZoom ? 'below-zoom' : 'disabled') + ' masts need no cells');
  }
  {
    const f = fixture(); f.setLookup(true);
    f.schedule(900, () => f.setLookup(false));
    // Deliberately bad geometry: readiness must not wait for an in-bounds
    // popup (that is exactly what the original assertions test afterwards).
    f.box.bottom = 900;
    await waitForMapReady(f.page, { popup: '.mc-heritage-popup' });
    assert.equal(f.now(), 1250);
    console.log('PASS final monument content, independent of geometry verdict');
  }
  {
    const f = fixture(); f.map.getContainer = () => ({ isConnected: false });
    await assert.rejects(waitForMapReady(f.page, { timeout: 800 }), /timeout/);
    console.log('PASS stale map fails closed');
  }
  {
    const f = fixture();
    f.schedule(250, () => { f.win.__mc_map = { ...f.map }; });
    await waitForMapReady(f.page);
    assert.equal(f.now(), 600, 'an identical-geometry remount needs a fresh observation');
    console.log('PASS remount resets the quiet window');
  }
  {
    const f = fixture();
    await waitForMapReady(f.page); await waitForMapReady(f.page);
    assert.equal(f.now(), 700, 'two waits each need their own observation, even on the same map');
    console.log('PASS readiness does not reuse an old quiet interval');
  }
  console.log('11 passed, 0 failed');
})().catch(err => { console.error(err); process.exitCode = 1; });
