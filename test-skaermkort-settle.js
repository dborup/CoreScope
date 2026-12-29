'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { trackMapTraffic, waitForTileMapReady, keepFixedWaits } = require('./tests/e2e-skaermkort-settle');

// Model the Playwright page and its monotonic clock. The real helper and its
// real browser predicate run unchanged; scheduled events simulate delayed
// response bodies, render completion, and Leaflet replacing map elements.
function fixture() {
  let time = 0;
  const events = [];
  const rect = () => ({ left: 0, top: 0, right: 1100, bottom: 720 });
  const el = (extra = {}) => ({ isConnected: true, getBoundingClientRect: rect,
    getAttribute: name => name === 'data-loaded' ? 'true' : null, ...extra });
  const tile = el({ src: 'https://stub.test/tile', complete: true, naturalWidth: 512, naturalHeight: 512, className: 'leaflet-tile' });
  let tiles = [tile], loaded = true, live = false, pin = false, theme = 'light';
  let root = el({ id: 'leaflet-map', getAttribute: name => name === 'data-loaded' && loaded ? 'true' : null });
  const control = el(), pane = el(), attr = el();
  const layer = {};
  const map = { _loaded: true, _panAnim: { _inProgress: false }, getCenter: () => ({ lat: 56, lng: 10 }),
    getZoom: () => 12, getContainer: () => root, eachLayer: fn => fn(layer) };
  layer.isLoading = () => false;
  root.querySelector = s => ({ '.leaflet-control-layers': control, '.leaflet-map-pane': pane, '.leaflet-control-attribution': attr })[s] || null;
  root.querySelectorAll = () => tiles;
  const win = { __mc_map: map, _customizerV2: { initDone: true }, _liveGetMap: () => map };
  const doc = { fonts: { status: 'loaded' }, documentElement: { getAttribute: () => theme },
    getElementById: id => id === (live ? 'liveMap' : 'leaflet-map') ? root : id === 'navPinBtn' && pin ? control : null };
  const page = new EventEmitter();
  function advance(ms) {
    const until = time + ms;
    while (events.length && events[0].at <= until) {
      const event = events.shift(); time = event.at; event.fn();
    }
    time = until;
  }
  page.waitForTimeout = async ms => advance(ms);
  page.waitForFunction = async (fn, arg, opts) => {
    const originals = [global.window, global.document, global.performance];
    global.window = win; global.document = doc; global.performance = { now: () => time };
    try {
      const deadline = time + opts.timeout;
      while (time < deadline) {
        advance(0);
        if (fn(arg)) return { dispose: async () => {} };
        advance(Math.min(opts.polling, deadline - time));
      }
      throw new Error('test page timeout');
    } finally { [global.window, global.document, global.performance] = originals; }
  };
  trackMapTraffic(page, () => time);
  const at = (ms, fn) => { events.push({ at: ms, fn }); events.sort((a, b) => a.at - b.at); };
  const request = (type = 'image') => ({ resourceType: () => type });
  return { page, win, doc, map, tile, at, now: () => time, request,
    loaded: v => { loaded = v; }, live: () => { live = true; root.id = 'liveMap'; }, pin: v => { pin = v; },
    empty: () => { tiles = []; }, theme: v => { theme = v; }, remount: () => { root = { ...root }; win.__mc_map = { ...map }; },
    removed: () => { root.isConnected = false; }, wait: opts => waitForTileMapReady(page, opts) };
}

(async () => {
  {
    const f = fixture();
    f.win._customizerV2.initDone = false; f.loaded(false);
    const r = f.request('fetch'); f.page.emit('request', r);
    f.at(100, () => f.page.emit('response', r)); // headers, not body
    f.at(450, () => { f.win._customizerV2.initDone = true; });
    f.at(700, () => f.loaded(true));
    f.at(900, () => f.page.emit('requestfinished', r));
    f.tile.complete = false;
    f.at(1200, () => { f.tile.complete = true; });
    await f.wait(); assert.equal(f.now(), 1550);
    console.log('PASS cold config, node load, response body and tile completion');
  }
  {
    const f = fixture(); f.live();
    f.at(450, () => f.pin(true));
    await f.wait(); assert.equal(f.now(), 800);
    console.log('PASS Live waits for its late initialization');
  }
  {
    const f = fixture(); f.win._customizerV2.initDone = false;
    f.at(450, () => { f.win._customizerV2.initDone = true; });
    await f.wait(); assert.equal(f.now(), 800);
    console.log('PASS cold config is required even if every image already finished');
  }
  {
    const f = fixture(); f.loaded(false);
    f.at(450, () => f.loaded(true));
    await f.wait(); assert.equal(f.now(), 800);
    console.log('PASS Map node loading must finish even with no image work');
  }
  {
    const f = fixture();
    const a = f.request(), b = f.request('xhr');
    f.page.emit('request', a);
    f.at(200, () => f.page.emit('requestfinished', a));
    f.at(400, () => f.page.emit('request', b));
    f.at(800, () => f.page.emit('requestfinished', b));
    await f.wait(); assert.equal(f.now(), 1150);
    console.log('PASS chained network activity restarts quiet interval');
  }
  {
    const f = fixture(); f.empty();
    await f.wait(); assert.equal(f.now(), 350);
    console.log('PASS a valid empty tile view does not require requested tiles');
  }
  {
    const f = fixture();
    f.at(300, () => { f.theme('dark'); });
    f.at(500, () => { f.tile.src = 'https://stub.test/after-rebuild'; });
    await f.wait(); assert.equal(f.now(), 850);
    console.log('PASS theme debounce and changed tile identity restart observation');
  }
  {
    const f = fixture(); f.tile.naturalWidth = 0; f.tile.naturalHeight = 0;
    await f.wait(); assert.equal(f.now(), 350);
    console.log('PASS terminal failed image stays visible to original assertions');
  }
  {
    const f = fixture(); f.at(200, () => f.remount());
    await f.wait(); assert.equal(f.now(), 550);
    console.log('PASS same-geometry remount restarts observation');
  }
  {
    const f = fixture(); f.map._panAnim._inProgress = true;
    f.at(550, () => { f.map._panAnim._inProgress = false; });
    f.at(700, () => { f.tile.src = 'https://stub.test/new'; });
    await f.wait(); assert.equal(f.now(), 1050);
    console.log('PASS pan and changed tile set must settle');
  }
  {
    const f = fixture(); const r = f.request(); f.page.emit('request', r);
    f.at(100, () => f.page.emit('response', r));
    await assert.rejects(f.wait({ timeoutMs: 1200 }), /timed out/);
    assert.equal(f.now(), 1200);
    console.log('PASS uncompleted response body times out rather than passing');
  }
  {
    const f = fixture(); f.removed();
    await assert.rejects(f.wait({ timeoutMs: 800 }), /timed out/);
    console.log('PASS stale/disconnected map fails closed');
  }
  {
    const f = fixture();
    await f.wait(); await f.wait(); assert.equal(f.now(), 700);
    console.log('PASS every invocation requires a new observation');
  }
  {
    const f = fixture(); const r = f.request(); f.page.emit('request', r);
    f.at(200, () => f.page.emit('requestfailed', r));
    await f.wait(); assert.equal(f.now(), 550);
    console.log('PASS cancelled request is terminal activity, not an eternal wait');
  }
  // PR #1870 review: a step that checks that something was NOT requested
  // keeps the fixed wait it had as a floor, counted from the call.
  {
    const f = fixture(); keepFixedWaits(f.page);
    await f.wait({ floorMs: 900 }); assert.equal(f.now(), 900);
    console.log('PASS a kept fixed wait lasts its floor after the map is ready');
  }
  {
    const f = fixture(); keepFixedWaits(f.page);
    f.at(300, () => { f.tile.src = 'https://stub.test/late'; });
    await f.wait({ floorMs: 200 }); assert.equal(f.now(), 650);
    console.log('PASS a floor shorter than the readiness adds nothing');
  }
  {
    const f = fixture();
    await f.wait({ floorMs: 900 }); assert.equal(f.now(), 350);
    console.log('PASS the floor applies only to a page that keeps its fixed waits');
  }
  {
    const f = fixture(); keepFixedWaits(f.page);
    await f.wait({ floorMs: 100 }); await f.wait({ floorMs: 900 }); assert.equal(f.now(), 1250);
    console.log('PASS the floor counts from its own call');
  }
  console.log('18 passed, 0 failed');
})().catch(err => { console.error(err); process.exitCode = 1; });
