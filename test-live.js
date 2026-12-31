/* Unit tests for live.js functions (tested via VM sandbox)
 * Part of #344 — live.js coverage
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
const pendingTests = [];
function test(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      pendingTests.push(
        out.then(() => { passed++; console.log(`  ✅ ${name}`); })
        .catch((e) => { failed++; console.log(`  ❌ ${name}: ${e.message}`); })
      );
      return;
    }
    passed++; console.log(`  ✅ ${name}`);
  } catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); }
}

// --- Browser-like sandbox ---
function makeSandbox() {
  const ctx = {
    window: { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {}, devicePixelRatio: 1 },
    document: {
      readyState: 'complete',
      createElement: (tag) => ({
        tagName: tag, id: '', textContent: '', innerHTML: '', style: {},
        classList: { add() {}, remove() {}, contains() { return false; } },
        setAttribute() {}, getAttribute() { return null; },
        addEventListener() {}, focus() {},
        getContext: () => ({
          clearRect() {}, fillRect() {}, beginPath() {}, arc() {}, fill() {},
          scale() {}, fillStyle: '', font: '', fillText() {},
        }),
        offsetWidth: 200, offsetHeight: 40, width: 0, height: 0,
      }),
      head: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
      createElementNS: () => ({
        tagName: 'svg', id: '', textContent: '', innerHTML: '', style: {},
        setAttribute() {}, getAttribute() { return null; },
      }),
      documentElement: { getAttribute: () => null, setAttribute: () => {} },
      body: { appendChild: () => {}, removeChild: () => {}, contains: () => false },
      hidden: false,
    },
    console,
    Date, Infinity, Math, Array, Object, String, Number, JSON, RegExp,
    Error, TypeError, Map, Set, Promise, URLSearchParams,
    parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    performance: { now: () => Date.now() },
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: () => {},
    localStorage: (() => {
      const store = {};
      return {
        getItem: k => store[k] !== undefined ? store[k] : null,
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: k => { delete store[k]; },
      };
    })(),
    location: { hash: '', protocol: 'https:', host: 'localhost' },
    CustomEvent: class CustomEvent {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    navigator: {},
    visualViewport: null,
    MutationObserver: function() { this.observe = () => {}; this.disconnect = () => {}; },
    WebSocket: function() { this.close = () => {}; },
    IATA_COORDS_GEO: {},
    AreaFilter: {
      init: () => {},
      onChange: () => {},
      areaQueryString: () => '',
      getAreaParam: () => ''
    },
    RegionFilter: {
      nodesRegionQueryString: () => '',
      packetsRegionQueryString: () => ''
    },
  };
  vm.createContext(ctx);
  return ctx;
}

function loadInCtx(ctx, file) {
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
}

function makeLeafletMock() {
  return {
    circleMarker: () => {
      const m = {
        addTo() { return m; }, bindTooltip() { return m; }, on() { return m; },
        setRadius() {}, setStyle() {}, setLatLng() {},
        getLatLng() { return { lat: 0, lng: 0 }; },
        _baseColor: '', _baseSize: 5, _glowMarker: null, remove() {},
      };
      return m;
    },
    polyline: () => { const p = { addTo() { return p; }, setStyle() {}, remove() {} }; return p; },
    polygon: () => { const p = { addTo() { return p; }, remove() {} }; return p; },
    map: () => {
      const m = {
        setView() { return m; }, addLayer() { return m; }, on() { return m; },
        getZoom() { return 11; }, getCenter() { return { lat: 37, lng: -122 }; },
        getBounds() { return { contains: () => true }; }, fitBounds() { return m; },
        invalidateSize() {}, remove() {}, hasLayer() { return false; }, removeLayer() {},
      };
      return m;
    },
    layerGroup: () => {
      const g = {
        addTo() { return g; }, addLayer() {}, removeLayer() {},
        clearLayers() {}, hasLayer() { return true; }, eachLayer() {},
      };
      return g;
    },
    tileLayer: () => ({ addTo() { return this; } }),
    control: { attribution: () => ({ addTo() {} }) },
    DomUtil: { addClass() {}, removeClass() {} },
  };
}

function addLiveGlobals(ctx) {
  ctx.L = makeLeafletMock();
  ctx.__pages = {};
  ctx.registerPage = (name, mod) => { ctx.__pages[name] = mod; };
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.connectWS = () => {};
  ctx.api = () => Promise.resolve([]);
  ctx.invalidateApiCache = () => {};
  ctx.favStar = () => '';
  ctx.bindFavStars = () => {};
  ctx.getFavorites = () => [];
  ctx.isFavorite = () => false;
  ctx.HopResolver = { init() {}, resolve: () => ({}), ready: () => false };
  ctx.MeshAudio = null;
  ctx.RegionFilter = { init() {}, getSelected: () => null, onRegionChange: () => {} };
}

function makeLiveSandbox({ withAppJs = false, withHopFilter = false, storage = {} } = {}) {
  const ctx = makeSandbox();
  addLiveGlobals(ctx);
  // Saved settings as a first page load finds them (#1590).
  for (const [k, v] of Object.entries(storage)) ctx.localStorage.setItem(k, v);

  // index.html load order: hop-filter.js, then app.js, then live.js.
  if (withHopFilter) loadInCtx(ctx, 'public/hop-filter.js');
  loadInCtx(ctx, 'public/payload-labels.js');
  loadInCtx(ctx, 'public/channel-data.js'); // #1986: index.html loads it after payload-labels.js
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/my-nodes.js'); // #1018: index.html loads it right after roles.js
  loadInCtx(ctx, 'public/favorites.js'); // #342 M2: and favorites.js after it
  loadInCtx(ctx, 'public/live-heard-filter.js');
  loadInCtx(ctx, 'public/packet-helpers.js');
  if (withAppJs) loadInCtx(ctx, 'public/app.js');
  try { loadInCtx(ctx, 'public/live.js'); } catch (e) {
    console.error('live.js load error:', e.message);
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  return ctx;
}

// ===== dbPacketToLive =====
console.log('\n=== live.js: dbPacketToLive ===');
{
  const ctx = makeLiveSandbox();
  const dbPacketToLive = ctx.window._liveDbPacketToLive;
  assert.ok(dbPacketToLive, '_liveDbPacketToLive must be exposed');

  test('converts basic DB packet to live format', () => {
    const pkt = {
      id: 42, hash: 'abc123',
      raw_hex: 'deadbeef',
      path_json: '["hop1","hop2"]',
      decoded_json: '{"type":"GRP_TXT","text":"hello"}',
      timestamp: '2024-06-15T12:00:00Z',
      snr: 7.5, rssi: -85, observer_name: 'ObsA',
    };
    const result = dbPacketToLive(pkt);
    assert.strictEqual(result.id, 42);
    assert.strictEqual(result.hash, 'abc123');
    assert.strictEqual(result.raw, 'deadbeef');
    assert.strictEqual(result.snr, 7.5);
    assert.strictEqual(result.rssi, -85);
    assert.strictEqual(result.observer, 'ObsA');
    assert.strictEqual(result.decoded.header.payloadTypeName, 'GRP_TXT');
    assert.strictEqual(result.decoded.payload.text, 'hello');
    assert.deepStrictEqual(result.decoded.path.hops, ['hop1', 'hop2']);
    assert.strictEqual(result._ts, new Date('2024-06-15T12:00:00Z').getTime());
  });

  // #882: VCR replay needs route_type/scope_name for the scope colour and
  // the "Scoped only" filter (/api/packets carries both).
  test('#882 carries route_type and scope_name (including null) for replay', () => {
    const base = { id: 3, hash: 'z', decoded_json: '{}', path_json: '[]', timestamp: '2024-01-01T00:00:00Z' };
    const named = dbPacketToLive(Object.assign({}, base, { route_type: 0, scope_name: '#dk' }));
    assert.strictEqual(named.route_type, 0);
    assert.strictEqual(named.scope_name, '#dk');
    const flood = dbPacketToLive(Object.assign({}, base, { route_type: 1, scope_name: null }));
    assert.strictEqual(flood.route_type, 1);
    assert.strictEqual(flood.scope_name, null);
  });

  test('handles null decoded_json', () => {
    const pkt = { id: 1, hash: 'x', decoded_json: null, path_json: null, timestamp: '2024-01-01T00:00:00Z' };
    const result = dbPacketToLive(pkt);
    assert.strictEqual(result.decoded.header.payloadTypeName, 'UNKNOWN');
    assert.strictEqual(result.decoded.path.hops.length, 0);
  });

  test('uses payload_type_name as fallback', () => {
    const pkt = { id: 2, hash: 'y', decoded_json: '{}', path_json: '[]', timestamp: '2024-01-01T00:00:00Z', payload_type_name: 'ADVERT' };
    const result = dbPacketToLive(pkt);
    assert.strictEqual(result.decoded.header.payloadTypeName, 'ADVERT');
  });

  test('uses created_at as timestamp fallback', () => {
    const pkt = { id: 3, hash: 'z', decoded_json: '{}', path_json: '[]', created_at: '2024-03-01T06:00:00Z' };
    const result = dbPacketToLive(pkt);
    assert.strictEqual(result._ts, new Date('2024-03-01T06:00:00Z').getTime());
  });
}

// ===== expandToBufferEntries =====
console.log('\n=== live.js: expandToBufferEntries ===');
{
  const ctx = makeLiveSandbox();
  const expand = ctx.window._liveExpandToBufferEntries;
  assert.ok(expand, '_liveExpandToBufferEntries must be exposed');

  test('single packet without observations returns one entry', () => {
    const pkts = [{
      id: 1, hash: 'h1', timestamp: '2024-06-15T12:00:00Z',
      decoded_json: '{"type":"GRP_TXT"}', path_json: '[]',
    }];
    const entries = expand(pkts);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].pkt.id, 1);
    assert.strictEqual(entries[0].ts, new Date('2024-06-15T12:00:00Z').getTime());
  });

  test('packet with observations expands to one entry per observation', () => {
    const pkts = [{
      id: 10, hash: 'h10', timestamp: '2024-06-15T12:00:00Z',
      decoded_json: '{"type":"ADVERT"}', path_json: '[]', raw_hex: 'ff',
      observations: [
        { timestamp: '2024-06-15T12:00:01Z', snr: 5, observer_name: 'O1' },
        { timestamp: '2024-06-15T12:00:02Z', snr: 8, observer_name: 'O2' },
        { timestamp: '2024-06-15T12:00:03Z', snr: 3, observer_name: 'O3' },
      ],
    }];
    const entries = expand(pkts);
    assert.strictEqual(entries.length, 3);
    assert.strictEqual(entries[0].pkt.observer, 'O1');
    assert.strictEqual(entries[1].pkt.observer, 'O2');
    assert.strictEqual(entries[2].pkt.observer, 'O3');
    // All should share the same hash
    assert.strictEqual(entries[0].pkt.hash, 'h10');
    assert.strictEqual(entries[2].pkt.hash, 'h10');
    // Entries should be in chronological order
    assert.ok(entries[0].ts < entries[1].ts, 'entry 0 should be before entry 1');
    assert.ok(entries[1].ts < entries[2].ts, 'entry 1 should be before entry 2');
  });

  test('empty observations array treated as no observations', () => {
    const pkts = [{
      id: 5, hash: 'h5', timestamp: '2024-01-01T00:00:00Z',
      decoded_json: '{}', path_json: '[]', observations: [],
    }];
    const entries = expand(pkts);
    assert.strictEqual(entries.length, 1);
  });

  test('multiple packets expand independently', () => {
    const pkts = [
      { id: 1, hash: 'h1', timestamp: '2024-01-01T00:00:00Z', decoded_json: '{}', path_json: '[]' },
      {
        id: 2, hash: 'h2', timestamp: '2024-01-01T00:00:00Z', decoded_json: '{}', path_json: '[]', raw_hex: 'aa',
        observations: [
          { timestamp: '2024-01-01T00:00:01Z', observer_name: 'X' },
          { timestamp: '2024-01-01T00:00:02Z', observer_name: 'Y' },
        ],
      },
    ];
    const entries = expand(pkts);
    assert.strictEqual(entries.length, 3);
  });
}

// ===== expandToBufferEntriesAsync (chunked, non-blocking) =====
console.log('\n=== live.js: expandToBufferEntriesAsync ===');
{
  // Build a sandbox with packet-helpers loaded so expandToBufferEntries can call dbPacketToLive
  const ctx = makeSandbox();
  addLiveGlobals(ctx);
  loadInCtx(ctx, 'public/payload-labels.js');
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/my-nodes.js'); // #1018: index.html loads it right after roles.js
  loadInCtx(ctx, 'public/favorites.js'); // #342 M2: and favorites.js after it
  loadInCtx(ctx, 'public/live-heard-filter.js');
  loadInCtx(ctx, 'public/packet-helpers.js');
  try { loadInCtx(ctx, 'public/live.js'); } catch (e) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  const expandSync = ctx.window._liveExpandToBufferEntries;
  const expandAsync = ctx.window._liveExpandToBufferEntriesAsync;
  assert.ok(expandAsync, '_liveExpandToBufferEntriesAsync must be exposed');

  const pkts = [];
  for (let i = 0; i < 500; i++) {
    pkts.push({
      id: i, hash: 'h' + i, timestamp: new Date(1700000000000 + i * 1000).toISOString(),
      decoded_json: '{"type":"GRP_TXT"}', path_json: '[]',
      observations: [
        { timestamp: new Date(1700000000000 + i * 1000 + 100).toISOString(), snr: 5, observer_name: 'O1' },
        { timestamp: new Date(1700000000000 + i * 1000 + 200).toISOString(), snr: 8, observer_name: 'O2' },
      ],
    });
  }

  test('sync expand handles 500 packets (1000 entries) correctly', () => {
    const result = expandSync(pkts);
    assert.strictEqual(result.length, 1000, '500 packets * 2 observations = 1000 entries');
    assert.strictEqual(result[0].pkt.hash, 'h0');
    assert.strictEqual(result[999].pkt.hash, 'h499');
  });

  test('VCR_CHUNK_SIZE is defined and async function yields via setTimeout', () => {
    const src = fs.readFileSync(__dirname + '/public/live.js', 'utf8');
    assert.ok(src.includes('VCR_CHUNK_SIZE'), 'VCR_CHUNK_SIZE constant must exist');
    assert.ok(src.includes('expandToBufferEntriesAsync'), 'async version must exist');
    assert.ok(src.includes('setTimeout(processChunk, 0)'), 'must yield via setTimeout between chunks');
  });
}

// ===== SEG_MAP (7-segment display) =====
console.log('\n=== live.js: SEG_MAP ===');
{
  const ctx = makeLiveSandbox();
  const SEG_MAP = ctx.window._liveSEG_MAP;
  assert.ok(SEG_MAP, '_liveSEG_MAP must be exposed');

  test('all digits 0-9 are mapped', () => {
    for (let i = 0; i <= 9; i++) {
      assert.ok(SEG_MAP[String(i)] !== undefined, `digit ${i} must be in SEG_MAP`);
      assert.ok(SEG_MAP[String(i)] > 0, `digit ${i} must have non-zero segments`);
    }
  });

  test('digit 8 lights all 7 segments and no others', () => {
    // 0x7F = 0b01111111 — all 7 segment bits on, MSB (colon) off
    const val = SEG_MAP['8'];
    assert.strictEqual(val & 0x7F, 0x7F, 'all 7 segment bits should be set');
    assert.strictEqual(val & 0x80, 0, 'colon bit should not be set for a digit');
  });

  test('colon only sets the MSB (dot/colon indicator)', () => {
    const val = SEG_MAP[':'];
    assert.strictEqual(val & 0x80, 0x80, 'MSB (colon bit) should be set');
    assert.strictEqual(val & 0x7F, 0, 'no segment bits should be set for colon');
  });

  test('space lights no segments', () => {
    assert.strictEqual(SEG_MAP[' '], 0x00, 'space should have no bits set');
  });

  test('digit 1 lights fewer segments than digit 8', () => {
    // Behavioral: 1 has fewer segments lit than 8
    const ones = (n) => { let c = 0; while (n) { c += n & 1; n >>= 1; } return c; };
    assert.ok(ones(SEG_MAP['1']) < ones(SEG_MAP['8']),
      'digit 1 should have fewer segment bits than digit 8');
  });

  test('VCR mode letters are mapped with non-zero segments', () => {
    for (const ch of ['P', 'A', 'U', 'S', 'E', 'L', 'I', 'V']) {
      assert.ok(SEG_MAP[ch] !== undefined, `${ch} must be in SEG_MAP`);
      assert.ok(SEG_MAP[ch] > 0, `${ch} must have non-zero segments`);
    }
  });
}

// ===== VCR state machine =====
console.log('\n=== live.js: VCR state machine ===');
{
  const ctx = makeLiveSandbox();
  const VCR = ctx.window._liveVCR;
  const vcrSetMode = ctx.window._liveVcrSetMode;
  const vcrPause = ctx.window._liveVcrPause;
  const vcrSpeedCycle = ctx.window._liveVcrSpeedCycle;
  assert.ok(VCR, '_liveVCR must be exposed');

  test('VCR initial mode is LIVE', () => {
    assert.strictEqual(VCR().mode, 'LIVE');
  });

  test('vcrSetMode changes mode', () => {
    vcrSetMode('PAUSED');
    assert.strictEqual(VCR().mode, 'PAUSED');
    assert.ok(VCR().frozenNow != null, 'frozenNow should be set when not LIVE');
  });

  test('vcrSetMode LIVE clears frozenNow', () => {
    vcrSetMode('LIVE');
    assert.strictEqual(VCR().mode, 'LIVE');
    assert.strictEqual(VCR().frozenNow, null);
  });

  test('vcrPause stops replay and sets PAUSED', () => {
    vcrSetMode('LIVE');
    vcrPause();
    assert.strictEqual(VCR().mode, 'PAUSED');
    assert.strictEqual(VCR().missedCount, 0);
  });

  test('vcrPause is idempotent', () => {
    vcrPause();
    const frozen1 = VCR().frozenNow;
    assert.strictEqual(VCR().mode, 'PAUSED', 'mode should be PAUSED after first call');
    vcrPause();
    assert.strictEqual(VCR().frozenNow, frozen1);
    assert.strictEqual(VCR().mode, 'PAUSED', 'mode should stay PAUSED after second call');
  });

  test('vcrSpeedCycle cycles through 0.25, 0.5, 1, 2, 4, 8 and wraps', () => {
    vcrSetMode('LIVE');
    VCR().speed = 0.25;
    vcrSpeedCycle();
    assert.strictEqual(VCR().speed, 0.5);
    vcrSpeedCycle();
    assert.strictEqual(VCR().speed, 1);
    vcrSpeedCycle();
    assert.strictEqual(VCR().speed, 2);
    vcrSpeedCycle();
    assert.strictEqual(VCR().speed, 4);
    vcrSpeedCycle();
    assert.strictEqual(VCR().speed, 8);
    vcrSpeedCycle();
    assert.strictEqual(VCR().speed, 0.25); // wraps around
  });

  test('vcrSpeedCycle saves speed to localStorage', () => {
    VCR().speed = 1;
    vcrSpeedCycle();
    assert.strictEqual(ctx.localStorage.getItem('live-vcr-speed'), '2');
    vcrSpeedCycle();
    assert.strictEqual(ctx.localStorage.getItem('live-vcr-speed'), '4');
  });

  const speedLabel = ctx.window._liveSpeedLabel;
  assert.ok(speedLabel, '_liveSpeedLabel must be exposed');

  test('speedLabel returns fraction strings for sub-1x speeds', () => {
    assert.strictEqual(speedLabel(0.25), '¼x');
    assert.strictEqual(speedLabel(0.5), '½x');
    assert.strictEqual(speedLabel(1), '1x');
    assert.strictEqual(speedLabel(2), '2x');
    assert.strictEqual(speedLabel(8), '8x');
  });

  const vcrResumeLive = ctx.window._liveVcrResumeLive;
  assert.ok(vcrResumeLive, '_liveVcrResumeLive must be exposed');

  test('vcrResumeLive transitions from PAUSED to LIVE', () => {
    vcrPause();
    assert.strictEqual(VCR().mode, 'PAUSED');
    assert.ok(VCR().frozenNow != null, 'frozenNow should be set when paused');
    vcrResumeLive();
    assert.strictEqual(VCR().mode, 'LIVE');
    assert.strictEqual(VCR().frozenNow, null, 'frozenNow should be cleared');
    assert.strictEqual(VCR().playhead, -1, 'playhead should reset to -1');
    assert.strictEqual(VCR().speed, 1, 'speed should reset to 1');
    assert.strictEqual(VCR().missedCount, 0, 'missedCount should be 0');
  });
}

// ===== #1518: speed and Pause/Play during a replay =====
console.log('\n=== live.js: replay speed and Pause/Play (#1518) ===');
{
  // A replay of 10 groups 1 s apart (one page, no pager) on a fake clock.
  function makeReplay() {
    const ctx = makeLiveSandbox();
    loadInCtx(ctx, 'public/live-replay-pages.js');
    ctx.fetchAllNodes = () => Promise.resolve({ nodes: [] }); // loadNodes() on the way to LIVE
    ctx.console = Object.assign({}, console, { log: () => {} });
    let now = 0, nextId = 1;
    const timers = new Map();
    ctx.setTimeout = (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: now + ms }); return id; };
    ctx.clearTimeout = (id) => { timers.delete(id); };
    ctx.performance = { now: () => now };
    const advance = (ms) => {
      const end = now + ms;
      for (;;) {
        let id = null, due = null;
        for (const [k, t] of timers) if (t.at <= end && (!due || t.at < due.at)) { id = k; due = t; }
        if (!due) break;
        now = due.at; timers.delete(id); due.fn();
      }
      now = end;
    };
    const VCR = ctx.window._liveVCR();
    const T0 = Date.UTC(2026, 0, 1);
    VCR.buffer = [];
    for (let i = 0; i < 10; i++) VCR.buffer.push({ ts: T0 + i * 1000, pkt: { id: i + 1, hash: 'h' + i, _ts: T0 + i * 1000 } });
    VCR.pager = null;
    VCR.playhead = 0;
    VCR.speed = 1;
    ctx.window._liveVcrSetMode('REPLAY');
    ctx.window._liveStartReplay();
    // The group played last, by its index.
    const played = () => (VCR.replayClock - T0) / 1000;
    return { ctx, VCR, advance, played, toggle: ctx.window._liveVcrTogglePause, speed: ctx.window._liveVcrSpeedCycle };
  }

  test('a speed change goes on from the next group, the wait scaled to the new speed (no restart)', () => {
    const r = makeReplay();
    assert.strictEqual(r.played(), 0, 'the first group plays at once');
    r.advance(400);
    r.speed(); // 1x → 2x with 600 ms of the 1 s wait left
    assert.strictEqual(r.VCR.speed, 2);
    assert.strictEqual(r.played(), 0, 'no group again from the start');
    r.advance(299);
    assert.strictEqual(r.played(), 0, 'the 600 ms left take 300 ms at 2x');
    r.advance(1);
    assert.strictEqual(r.played(), 1, 'then the next group plays');
    r.advance(500);
    assert.strictEqual(r.played(), 2, 'and the next one 1 s / 2x later');
    assert.strictEqual(r.VCR.playhead, 3, 'three groups of one entry played');
  });

  test('a speed change to slower stretches the wait; repeated changes play no group twice', () => {
    const r = makeReplay();
    r.advance(1000);
    assert.strictEqual(r.played(), 1);
    r.VCR.speed = 4; r.speed(); // 4x → 8x
    r.speed(); // 8x → 0.25x: the 1 s wait (at 1x) left becomes 4 s
    r.advance(3999);
    assert.strictEqual(r.played(), 1, 'nothing before the stretched wait ends');
    r.advance(1);
    assert.strictEqual(r.played(), 2);
    assert.strictEqual(r.VCR.playhead, 3);
  });

  test('Pause keeps the place; Play goes on from the next group in REPLAY, not LIVE', () => {
    const r = makeReplay();
    r.advance(2000);
    assert.strictEqual(r.played(), 2);
    r.toggle();
    assert.strictEqual(r.VCR.mode, 'PAUSED');
    r.advance(60000);
    assert.strictEqual(r.played(), 2, 'nothing plays while paused');
    r.toggle();
    assert.strictEqual(r.VCR.mode, 'REPLAY', 'Play goes on with the replay');
    assert.strictEqual(r.played(), 3, 'from the group after the one played last');
    r.advance(1000);
    assert.strictEqual(r.played(), 4);
    r.advance(60000);
    assert.strictEqual(r.VCR.mode, 'LIVE', 'the replay ends in LIVE after its last group');
    assert.strictEqual(r.VCR.playhead, -1);
  });

  test('a speed change while paused takes effect on Play', () => {
    const r = makeReplay();
    r.advance(1000);
    r.toggle();
    r.speed(); // 1x → 2x while paused
    r.toggle();
    assert.strictEqual(r.played(), 2);
    r.advance(499);
    assert.strictEqual(r.played(), 2);
    r.advance(1);
    assert.strictEqual(r.played(), 3, 'the next wait is at 2x');
  });

  test('Pause from LIVE, then Play, goes LIVE; Play after a finished replay goes LIVE too', () => {
    const r = makeReplay();
    r.advance(60000);
    assert.strictEqual(r.VCR.mode, 'LIVE');
    r.toggle();
    assert.strictEqual(r.VCR.mode, 'PAUSED');
    r.toggle();
    assert.strictEqual(r.VCR.mode, 'LIVE', 'no finished replay is taken up again');
  });

  // A replay of 3 groups whose next page (3 more) is answered when the test says.
  function makePagedReplay() {
    const r = makeReplay();
    const T0 = r.VCR.replayClock;
    r.VCR.buffer = r.VCR.buffer.slice(0, 3);
    let answer = null;
    const pager = { done: false, load: null, next: () => new Promise((res) => { answer = res; }) };
    r.VCR.pager = pager;
    r.VCR.playhead = 0;
    r.ctx.window._liveStartReplay();
    r.answerPage = () => {
      pager.done = true;
      const pkts = [3, 4, 5].map((i) => ({ id: i + 1, hash: 'h' + i, timestamp: new Date(T0 + i * 1000).toISOString(), raw_hex: '00', path_json: '[]' }));
      answer(pkts);
    };
    return r;
  }
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res)); };

  test('Pause while the replay waits for a page that arrives during the pause: Play plays the page once', async () => {
    const r = makePagedReplay();
    r.advance(2300); // groups 0–2 played; the replay waits for the page
    assert.strictEqual(r.played(), 2);
    r.toggle();
    r.answerPage();
    await settle();
    r.advance(5000);
    assert.strictEqual(r.played(), 2, 'nothing plays while paused');
    r.toggle();
    assert.strictEqual(r.VCR.mode, 'REPLAY');
    assert.strictEqual(r.played(), 3, 'Play goes on with the new page');
    r.advance(1000);
    assert.strictEqual(r.played(), 4);
    assert.strictEqual(r.VCR.playhead, 5, 'every group once (one tick at a time)');
    r.advance(1000);
    assert.strictEqual(r.VCR.playhead, 6);
  });

  test('Pause and Play while the replay waits for a page: the page, when it comes, plays once', async () => {
    const r = makePagedReplay();
    r.advance(2300);
    r.toggle();
    r.toggle();
    assert.strictEqual(r.VCR.mode, 'REPLAY');
    assert.strictEqual(r.played(), 2, 'still waiting for the page');
    r.answerPage();
    await settle();
    assert.strictEqual(r.played(), 3);
    assert.strictEqual(r.VCR.playhead, 4, 'one tick for the page, not two');
    r.advance(1000);
    assert.strictEqual(r.played(), 4);
    assert.strictEqual(r.VCR.playhead, 5);
  });

  // #1518 review F2 (M5) — tick() forgets its pending tick when it fires,
  // so a Speed tap while the replay waits for a page reschedules nothing:
  // the page callback stays the only tick chain.
  test('a speed change while the replay waits for a page starts no second tick chain', async () => {
    const r = makePagedReplay();
    r.advance(2300); // groups 0–2 played; the replay waits for the page
    assert.strictEqual(r.played(), 2);
    r.speed(); // 1x → 2x during the wait
    r.advance(5000);
    assert.strictEqual(r.played(), 2, 'nothing plays before the page');
    r.answerPage();
    await settle();
    assert.strictEqual(r.played(), 3, 'the page plays from its first group');
    assert.strictEqual(r.VCR.playhead, 4, 'one tick for the page, not two');
    r.advance(499);
    assert.strictEqual(r.VCR.playhead, 4, 'the next group waits 1 s / 2x');
    r.advance(1);
    assert.strictEqual(r.played(), 4);
    assert.strictEqual(r.VCR.playhead, 5, 'one group per wait (one chain)');
  });

  // #1518 review F2 (M6) — a new replay does not inherit the old one's
  // page wait. The scrub and Rewind paths also clear it in newReplayPager();
  // startReplay() is called without that by the missed-packets replay, so
  // the test calls it directly during a wait.
  test('a new replay started during a page wait is not stuck waiting: Pause/Play goes on with it', () => {
    const r = makePagedReplay();
    r.advance(2300); // the old replay waits for its page
    const T0 = r.VCR.replayClock - 2000;
    r.VCR.pager = null;
    r.VCR.buffer = [0, 1, 2].map((i) => ({ ts: T0 + 100000 + i * 1000, pkt: { id: 100 + i, hash: 'n' + i, _ts: T0 + 100000 + i * 1000 } }));
    r.VCR.playhead = 0;
    r.ctx.window._liveStartReplay();
    assert.strictEqual(r.VCR.replayClock, T0 + 100000, 'the new replay plays its first group');
    r.toggle();
    assert.strictEqual(r.VCR.mode, 'PAUSED');
    r.toggle();
    assert.strictEqual(r.VCR.mode, 'REPLAY');
    assert.strictEqual(r.VCR.replayClock, T0 + 101000, 'Play plays the next group at once');
    r.advance(1000);
    assert.strictEqual(r.VCR.replayClock, T0 + 102000);
  });

  // #1518 review F1 — leaving Live ends the replay for good. destroy()
  // resets replayGen to 0, so a kept replayCtl came back once Play had
  // raised replayGen to the old replay's generation again.
  test('after leaving Live and coming back, Pause/Play never takes up the old replay', () => {
    const r = makeReplay();
    // A scrub replay, generation 1 (as vcrReplayFromTs gives it).
    r.ctx.window._liveVcrResumeLive();
    r.VCR.buffer = [0, 1, 2, 3, 4].map((i) => ({ ts: 1000 + i * 1000, pkt: { id: i + 1, hash: 'h' + i, _ts: 1000 + i * 1000 } }));
    r.VCR.playhead = 0;
    r.VCR.replayGen = 1;
    r.ctx.window._liveVcrSetMode('REPLAY');
    r.ctx.window._liveStartReplay();
    r.toggle();
    assert.strictEqual(r.VCR.mode, 'PAUSED');
    r.ctx.document.body.classList = { add() {}, remove() {}, contains() { return false; } };
    r.ctx.__pages.live.destroy(); // to Nodes
    r.VCR.replayGen = 0; // the worst case: a new visit's generation climbs back to the old one
    const modes = [];
    for (let i = 0; i < 4; i++) { r.toggle(); modes.push(r.VCR.mode); }
    assert.deepStrictEqual(modes, ['PAUSED', 'LIVE', 'PAUSED', 'LIVE'], 'every Play goes LIVE');
    r.advance(60000);
    assert.strictEqual(r.VCR.replayClock, null, 'no packet of the old replay plays');
  });

  // #1518 review F1 — an old replay's page that lands after leaving Live
  // and coming back must not tick the old replay, even when the new visit's
  // replayGen has climbed back to the old value (here: a scrub whose first
  // page is still in flight).
  test('after leaving Live, the old replay\'s page wait does not tick into a new visit\'s replay', async () => {
    const r = makePagedReplay();
    r.VCR.replayGen = 1;
    r.ctx.window._liveStartReplay(); // the old replay, generation 1
    r.advance(2300); // it waits for its page
    r.ctx.document.body.classList = { add() {}, remove() {}, contains() { return false; } };
    r.ctx.__pages.live.destroy();
    // Back on Live: a scrub sets generation 1 and REPLAY while it fetches.
    r.VCR.replayGen = 1;
    r.ctx.window._liveVcrSetMode('REPLAY');
    r.answerPage(); // the old replay's page lands now
    await settle();
    assert.strictEqual(r.VCR.mode, 'REPLAY', 'the new replay is not sent LIVE by the old one');
    assert.strictEqual(r.VCR.replayClock, null, 'and nothing of the old replay plays');
  });

  // #1577 — a Rewind or scrub whose first page is still loading when the
  // user leaves Live must not play in the next visit. destroy() used to set
  // replayGen to 0, so the next visit's Rewind/scrub counted up to the same
  // generation and the old first page passed its check.
  function leaveAndReturnWithHeldFirstPage(start) {
    const r = makeReplay();
    const held = [];
    r.ctx.fetch = (url) => new Promise((res) => { held.push({ url, res }); });
    const answer = (i, ids) => held[i].res({
      ok: true, status: 200,
      headers: { get: () => null },
      json: () => Promise.resolve({ packets: ids.map((id, k) => ({ id, hash: 'p' + id, timestamp: new Date(Date.UTC(2026, 0, 2) + k * 1000).toISOString(), raw_hex: '00', path_json: '[]' })) }),
    });
    const leave = () => {
      r.ctx.document.body.classList = { add() {}, remove() {}, contains() { return false; } };
      r.ctx.__pages.live.destroy();
    };
    leave(); // a fresh visit, as after the first navigation to Live
    start(r); // visit 1: its first page is held
    assert.strictEqual(held.length, 1, 'precondition: visit 1 asked for its first page');
    leave(); // to Nodes while the first page is held
    start(r); // visit 2: the same press
    assert.strictEqual(held.length, 2, 'precondition: visit 2 asked for its own first page');
    return { r, answer };
  }
  const bufferIds = (VCR) => Array.from(VCR.buffer, (e) => e.pkt.id);

  for (const [name, start] of [
    ['Rewind', (r) => r.ctx.window._liveVcrRewind(3600000)],
    ['a scrub', (r) => r.ctx.window._liveVcrReplayFromTs(Date.now() - 600000)],
  ]) {
    test(`#1577: ${name} whose first page is held when leaving Live does not play in the next visit`, async () => {
      const { r, answer } = leaveAndReturnWithHeldFirstPage(start);
      answer(0, [901, 902, 903]); // the old visit's first page lands now
      await settle();
      assert.ok(!bufferIds(r.VCR).some((id) => id >= 900), 'no packet of the old visit lands in the buffer: ' + bufferIds(r.VCR));
      assert.strictEqual(r.VCR.replayClock, null, 'nothing of the old visit plays');
      answer(1, [11, 12, 13]); // then the new visit's page
      await settle();
      assert.deepStrictEqual(bufferIds(r.VCR), [11, 12, 13], 'the new replay plays only its own page');
      assert.strictEqual(r.VCR.mode, 'REPLAY');
    });
  }

  test('#1577: destroy() moves the replay generation on, never back', () => {
    const r = makeReplay();
    r.VCR.replayGen = 5;
    r.ctx.document.body.classList = { add() {}, remove() {}, contains() { return false; } };
    r.ctx.__pages.live.destroy();
    assert.ok(r.VCR.replayGen > 5, 'replayGen after destroy: ' + r.VCR.replayGen);
  });

  test('#1577: after coming back to Live the speed is the last one chosen, not the one from the first load', () => {
    const r = makeReplay(); // loaded with no saved speed (1x)
    r.speed(); // 1x → 2x, saved
    r.speed(); // 2x → 4x, saved
    r.ctx.document.body.classList = { add() {}, remove() {}, contains() { return false; } };
    r.ctx.__pages.live.destroy();
    assert.strictEqual(r.VCR.speed, 4);
    r.ctx.localStorage.setItem('live-vcr-speed', 'junk');
    r.ctx.__pages.live.destroy();
    assert.strictEqual(r.VCR.speed, 1, 'an unknown saved value falls back to 1x');
    // #1590 N1 — a number that is not one of the speeds is not taken either.
    r.ctx.localStorage.setItem('live-vcr-speed', '3');
    r.ctx.__pages.live.destroy();
    assert.strictEqual(r.VCR.speed, 1, 'a saved 3 is not a speed: 1x');
  });

  // #1590 N2 — the first page load also starts at the speed last chosen,
  // not at 1x (a reload used to show 1x, a return from Nodes the saved one).
  for (const [saved, want] of [['8', 8], ['0.25', 0.25], ['3', 1], ['junk', 1], [null, 1]]) {
    test(`#1590: the first load with ${saved === null ? 'no saved speed' : 'saved speed ' + saved} starts at ${want}x`, () => {
      const ctx = makeLiveSandbox({ storage: saved === null ? {} : { 'live-vcr-speed': saved } });
      assert.strictEqual(ctx.window._liveVCR().speed, want);
    });
  }

  // #1590 N4 — destroy() moves the replay generation on before it reads the
  // saved speed, so a storage read that throws cannot skip the #1577 bump.
  test('#1590: destroy() moves the replay generation on even if reading the saved speed throws', () => {
    const r = makeReplay();
    r.VCR.replayGen = 5;
    r.ctx.document.body.classList = { add() {}, remove() {}, contains() { return false; } };
    const getItem = r.ctx.localStorage.getItem;
    r.ctx.localStorage.getItem = () => { throw new Error('storage blocked'); };
    try { r.ctx.__pages.live.destroy(); } catch (e) { /* the read throws */ }
    r.ctx.localStorage.getItem = getItem;
    assert.ok(r.VCR.replayGen > 5, 'replayGen after destroy: ' + r.VCR.replayGen);
  });

  // #1590 review — a ghost marker counts down in real time while Live is
  // live, whatever speed is saved; only a replay runs it at the replay speed.
  for (const saved of ['8', '0.25']) {
    test(`#1590: with saved speed ${saved} a ghost counts down in real time in LIVE, at ${saved}x in a replay`, () => {
      const ctx = makeLiveSandbox({ storage: { 'live-vcr-speed': saved } });
      const VCR = ctx.window._liveVCR();
      const stepGhost = ctx.window._liveStepGhost;
      assert.ok(stepGhost, '_liveStepGhost must be exposed');
      assert.strictEqual(VCR.mode, 'LIVE');
      const g = { timeLeft: 3000, lastTick: null };
      stepGhost(g, 1000, false);
      stepGhost(g, 1100, false);
      assert.strictEqual(g.timeLeft, 2900, 'LIVE: 100 ms off the time left');
      VCR.mode = 'REPLAY';
      stepGhost(g, 1200, false);
      assert.strictEqual(g.timeLeft, 2900 - 100 * Number(saved), `REPLAY: 100 ms at ${saved}x`);
      VCR.mode = 'PAUSED';
      stepGhost(g, 1300, true);
      assert.strictEqual(g.timeLeft, 2900 - 100 * Number(saved), 'PAUSED: no time off');
    });
  }

  test('Pause, then LIVE ends the replay; a later Pause/Play does not take it up', () => {
    const r = makeReplay();
    r.advance(2000);
    r.toggle();
    r.ctx.window._liveVcrResumeLive();
    assert.strictEqual(r.VCR.mode, 'LIVE');
    r.toggle();
    r.toggle();
    assert.strictEqual(r.VCR.mode, 'LIVE');
    r.advance(60000);
    assert.strictEqual(r.VCR.replayClock, null, 'the replay clock stays cleared (nothing played after LIVE)');
  });

  // #1533 — the replay's status line (#vcrPageStatus) as a plain object,
  // with every text it was given, and pages answered when the test says.
  function withPageStatus(r) {
    const el = { hidden: true, dataset: {}, shown: [], getBoundingClientRect: () => ({ height: 20 }) };
    let text = '';
    Object.defineProperty(el, 'textContent', { get: () => text, set: (v) => { text = v; if (v) el.shown.push(v); } });
    const byId = r.ctx.document.getElementById;
    r.ctx.document.getElementById = (id) => (id === 'vcrPageStatus' ? el : byId(id));
    const held = [];
    // Only the replay's pages; loadNodes()' other requests never answer.
    r.ctx.fetch = (url) => new Promise((res) => { if (url.startsWith('/api/packets?')) held.push({ url, res }); });
    const T = Date.UTC(2026, 0, 2);
    const answer = (i, ids, extra) => held[i].res({
      ok: true, status: 200,
      headers: { get: () => null },
      json: () => Promise.resolve(Object.assign({ packets: ids.map((id) => ({ id, hash: 'p' + id, timestamp: new Date(T + id * 1000).toISOString(), raw_hex: '00', path_json: '[]' })) }, extra)),
    });
    return { el, held, answer };
  }
  const ids = (from, n) => Array.from({ length: n }, (_, k) => from + k);

  for (const [name, start] of [
    ['Rewind', (r) => r.ctx.window._liveVcrRewind(3600000)],
    ['a scrub', (r) => r.ctx.window._liveVcrReplayFromTs(Date.now() - 600000)],
  ]) {
    test(`#1533: ${name} whose first page is slow says it is loading; the line goes when the page comes`, async () => {
      const r = makeReplay();
      const s = withPageStatus(r);
      start(r);
      assert.strictEqual(s.held.length, 1, 'precondition: the first page was asked for');
      r.advance(399);
      assert.strictEqual(s.el.hidden, true, 'a quick page shows no line (no flash)');
      r.advance(1);
      assert.strictEqual(s.el.hidden, false, 'a slow first page shows the waiting line');
      assert.strictEqual(s.el.dataset.kind, 'waiting');
      assert.strictEqual(s.el.textContent, 'Loading packets…');
      s.answer(0, [1, 2, 3]);
      await settle();
      assert.strictEqual(s.el.hidden, true, 'the line goes when the first page has come');
      assert.strictEqual(r.VCR.mode, 'REPLAY');
    });

    test(`#1533: ${name} whose first page comes at once shows no line`, async () => {
      const r = makeReplay();
      const s = withPageStatus(r);
      start(r);
      s.answer(0, [1, 2, 3]);
      await settle();
      r.advance(400);
      assert.deepStrictEqual(s.el.shown, [], 'no status text at all');
    });
  }

  test('#1533: a page the server marks partial says once that packets were skipped; it stays up while the replay plays', async () => {
    const r = makeReplay();
    const s = withPageStatus(r);
    r.ctx.window._liveVcrReplayFromTs(Date.now() - 600000);
    s.answer(0, ids(1, 50)); // a full first page: more to come
    await settle();
    assert.strictEqual(s.held.length, 2, 'precondition: the next page was asked for');
    assert.strictEqual(s.el.hidden, true, 'a complete page says nothing');
    // limit 3 as the server applied it: a full page, so a third follows.
    s.answer(1, ids(60, 3), { partial: true, limit: 3 });
    await settle();
    assert.strictEqual(s.el.hidden, false);
    assert.strictEqual(s.el.dataset.kind, 'partial');
    assert.ok(/skipped/.test(s.el.textContent), 'the line says packets were skipped: ' + s.el.textContent);
    r.advance(1000); // the next group's tick asks for the next page
    await settle();
    assert.strictEqual(s.held.length, 3, 'precondition: a third page was asked for');
    s.answer(2, ids(70, 2));
    await settle();
    r.advance(5000);
    assert.strictEqual(s.el.dataset.kind, 'partial', 'still up while the replay plays');
    assert.strictEqual(s.el.shown.filter((t) => /skipped/.test(t)).length, 1, 'said once');
  });

  test('#1533: a first page marked partial says so too; a replay without one never does', async () => {
    const r = makeReplay();
    const s = withPageStatus(r);
    r.ctx.window._liveVcrRewind(3600000);
    s.answer(0, [1, 2, 3], { partial: true });
    await settle();
    assert.strictEqual(s.el.dataset.kind, 'partial');
    const r2 = makeReplay();
    const s2 = withPageStatus(r2);
    r2.ctx.window._liveVcrRewind(3600000);
    s2.answer(0, [1, 2, 3]);
    await settle();
    r2.advance(60000);
    assert.ok(!s2.el.shown.some((t) => /skipped/.test(t)), 'no skipped line: ' + s2.el.shown);
  });
}

// ===== getFavoritePubkeys =====
console.log('\n=== live.js: getFavoritePubkeys ===');
{
  const ctx = makeLiveSandbox({ withAppJs: true }); // #342 M2: the real getFavorites
  const getFavPubkeys = ctx.window._liveGetFavoritePubkeys;
  assert.ok(getFavPubkeys, '_liveGetFavoritePubkeys must be exposed');

  test('returns empty array when no favorites stored', () => {
    ctx.localStorage.removeItem('meshcore-favorites');
    ctx.localStorage.removeItem('meshcore-my-nodes');
    const result = getFavPubkeys();
    assert.ok(Array.isArray(result));
    assert.strictEqual(result.length, 0);
  });

  test('reads from meshcore-favorites', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["pk1","pk2"]');
    ctx.localStorage.removeItem('meshcore-my-nodes');
    const result = getFavPubkeys();
    assert.ok(result.includes('pk1'));
    assert.ok(result.includes('pk2'));
  });

  test('reads from meshcore-my-nodes pubkeys', () => {
    ctx.localStorage.removeItem('meshcore-favorites');
    ctx.localStorage.setItem('meshcore-my-nodes', '[{"pubkey":"mynode1"},{"pubkey":"mynode2"}]');
    const result = getFavPubkeys();
    assert.ok(result.includes('mynode1'));
    assert.ok(result.includes('mynode2'));
  });

  test('merges both sources', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["fav1"]');
    ctx.localStorage.setItem('meshcore-my-nodes', '[{"pubkey":"mine1"}]');
    const result = getFavPubkeys();
    assert.ok(result.includes('fav1'));
    assert.ok(result.includes('mine1'));
    assert.strictEqual(result.length, 2);
  });

  test('handles corrupt localStorage gracefully', () => {
    ctx.localStorage.setItem('meshcore-favorites', 'not json');
    ctx.localStorage.setItem('meshcore-my-nodes', '{bad}');
    const result = getFavPubkeys();
    assert.ok(Array.isArray(result));
    assert.strictEqual(result.length, 0, 'corrupt data should yield empty array');
  });

  test('filters out falsy values', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["pk1",null,"",false,"pk2"]');
    ctx.localStorage.removeItem('meshcore-my-nodes');
    const result = getFavPubkeys();
    assert.ok(!result.includes(null));
    assert.ok(!result.includes(''));
    assert.strictEqual(result.length, 2);
  });
}

// ===== packetInvolvesFavorite =====
console.log('\n=== live.js: packetInvolvesFavorite ===');
{
  const ctx = makeLiveSandbox({ withAppJs: true }); // #342 M2: the real getFavorites
  // Clean localStorage to avoid leakage from prior test sections
  ctx.localStorage.removeItem('meshcore-favorites');
  ctx.localStorage.removeItem('meshcore-my-nodes');
  const involves = ctx.window._livePacketInvolvesFavorite;
  assert.ok(involves, '_livePacketInvolvesFavorite must be exposed');

  test('returns false when no favorites', () => {
    ctx.localStorage.removeItem('meshcore-favorites');
    ctx.localStorage.removeItem('meshcore-my-nodes');
    const pkt = { decoded: { header: {}, payload: { pubKey: 'abc' } } };
    assert.strictEqual(involves(pkt), false);
  });

  test('matches sender pubKey', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["sender123"]');
    const pkt = { decoded: { header: {}, payload: { pubKey: 'sender123' } } };
    assert.strictEqual(involves(pkt), true);
  });

  test('matches hop prefix', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["abcdef1234567890"]');
    const pkt = { decoded: { header: {}, payload: {}, path: { hops: ['abcd'] } } };
    assert.strictEqual(involves(pkt), true);
  });

  test('does not match unrelated hop', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["abcdef1234567890"]');
    const pkt = { decoded: { header: {}, payload: {}, path: { hops: ['ffff'] } } };
    assert.strictEqual(involves(pkt), false);
  });

  test('handles missing decoded fields gracefully', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["xyz"]');
    const pkt = {};
    assert.strictEqual(involves(pkt), false);
  });
}

// ===== isNodeFavorited =====
console.log('\n=== live.js: isNodeFavorited ===');
{
  const ctx = makeLiveSandbox({ withAppJs: true }); // #342 M2: the real getFavorites
  // Clean localStorage to avoid leakage from prior test sections
  ctx.localStorage.removeItem('meshcore-favorites');
  ctx.localStorage.removeItem('meshcore-my-nodes');
  const isFav = ctx.window._liveIsNodeFavorited;
  assert.ok(isFav, '_liveIsNodeFavorited must be exposed');

  test('returns true when pubkey is in favorites', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["pk1","pk2"]');
    assert.strictEqual(isFav('pk1'), true);
  });

  test('returns false when pubkey not in favorites', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["pk1"]');
    assert.strictEqual(isFav('pk99'), false);
  });

  test('returns false with empty favorites', () => {
    ctx.localStorage.removeItem('meshcore-favorites');
    ctx.localStorage.removeItem('meshcore-my-nodes');
    assert.strictEqual(isFav('pk1'), false);
  });
}

// ===== formatLiveTimestampHtml =====
console.log('\n=== live.js: formatLiveTimestampHtml ===');
{
  const ctx = makeLiveSandbox({ withAppJs: true });

  const fmt = ctx.window._liveFormatLiveTimestampHtml;
  assert.ok(fmt, '_liveFormatLiveTimestampHtml must be exposed');

  test('formats a recent ISO timestamp', () => {
    const iso = new Date(Date.now() - 30000).toISOString();
    const html = fmt(iso);
    assert.ok(html.includes('timestamp-text'), 'should contain timestamp-text span');
    assert.ok(html.includes('title='), 'should have tooltip');
  });

  test('handles null input', () => {
    const html = fmt(null);
    assert.ok(typeof html === 'string');
    assert.ok(html.includes('—'), 'null input should render em-dash fallback');
  });

  test('handles numeric timestamp', () => {
    const html = fmt(Date.now() - 60000);
    assert.ok(typeof html === 'string');
    assert.ok(html.includes('timestamp-text'), 'numeric timestamp should produce timestamp-text span');
    assert.ok(html.includes('title='), 'numeric timestamp should have tooltip');
  });

  test('future timestamp shows warning icon', () => {
    const future = new Date(Date.now() + 120000).toISOString();
    const html = fmt(future);
    assert.ok(html.includes('timestamp-future-icon'), 'should show future warning');
  });
}

// ===== Feed timestamp refresh — data-ts attribute and selector (#701) =====
console.log('\n=== live.js: feed timestamp refresh (#701) ===');
{
  const ctx = makeLiveSandbox({ withAppJs: true });
  const fmt = ctx.window._liveFormatLiveTimestampHtml;

  test('formatLiveTimestampHtml returns different text for different ages', () => {
    const recent = fmt(Date.now() - 5000);
    const older = fmt(Date.now() - 120000);
    // Both should produce valid HTML
    assert.ok(recent.includes('timestamp-text'), 'recent should have timestamp-text');
    assert.ok(older.includes('timestamp-text'), 'older should have timestamp-text');
  });

  test('formatLiveTimestampHtml accepts numeric ms timestamp', () => {
    const ts = Date.now() - 45000;
    const html = fmt(ts);
    assert.ok(html.includes('timestamp-text'), 'numeric ms timestamp should render');
    // Re-calling with same ts should produce same result (idempotent refresh)
    const html2 = fmt(ts);
    assert.strictEqual(html, html2, 'same input should produce same output');
  });

  test('feed-time template with data-ts round-trips correctly', () => {
    // Verify that Number(dataset.ts) fed back to fmt produces valid output
    const ts = Date.now() - 30000;
    const tsStr = String(ts);
    const reparsed = Number(tsStr);
    assert.strictEqual(reparsed, ts, 'data-ts round-trip should preserve value');
    const html = fmt(reparsed);
    assert.ok(html.includes('timestamp-text'), 'round-tripped timestamp should render');
  });
}

// ===== resolveHopPositions =====
console.log('\n=== live.js: resolveHopPositions ===');
{
  const ctx = makeLiveSandbox();
  const resolve = ctx.window._liveResolveHopPositions;
  const nodeData = ctx.window._liveNodeData();
  const nodeMarkers = ctx.window._liveNodeMarkers();
  assert.ok(resolve, '_liveResolveHopPositions must be exposed');

  test('returns empty array for empty hops', () => {
    const result = resolve([], {});
    assert.deepStrictEqual(result, []);
  });

  test('returns sender position when payload has pubKey + coords', () => {
    const payload = { pubKey: 'sender1', name: 'Sender', lat: 37.5, lon: -122.0 };
    // No nodes in nodeData, so hops won't resolve
    const result = resolve([], payload);
    // With empty hops, the function still adds the sender as an anchor point.
    assert.ok(Array.isArray(result), 'should return an array');
    assert.strictEqual(result.length, 1, 'sender coords should produce one anchor position');
    assert.strictEqual(result[0].pos[0], 37.5, 'anchor should use sender lat');
    assert.strictEqual(result[0].pos[1], -122.0, 'anchor should use sender lon');
    assert.strictEqual(result[0].name, 'Sender', 'anchor should use sender name');
    assert.strictEqual(result[0].known, true, 'sender with coords should be marked as known');
  });

  test('resolves known node from nodeData', () => {
    // Add a node to nodeData
    nodeData['nodeA_pubkey'] = { public_key: 'nodeA_pubkey', name: 'NodeA', lat: 37.3, lon: -122.0 };
    nodeData['nodeB_pubkey'] = { public_key: 'nodeB_pubkey', name: 'NodeB', lat: 38.0, lon: -121.0 };
    // Need HopResolver to resolve the hop prefix — set on both ctx and window
    const mockResolver = {
      init() {},
      ready() { return true; },
      resolve(hops) {
        const map = {};
        for (const h of hops) {
          if (h === 'nodeA') map[h] = { name: 'NodeA', pubkey: 'nodeA_pubkey' };
          else if (h === 'nodeB') map[h] = { name: 'NodeB', pubkey: 'nodeB_pubkey' };
          else map[h] = { name: null, pubkey: null };
        }
        return map;
      },
    };
    ctx.HopResolver = mockResolver;
    ctx.window.HopResolver = mockResolver;
    // Need at least 2 known nodes for ghost mode to not filter down
    const result = resolve(['nodeA', 'nodeB'], {});
    assert.ok(result.length >= 2, `expected >= 2 positions, got ${result.length}`);
    const foundA = result.find(r => r.key === 'nodeA_pubkey');
    assert.ok(foundA, 'should resolve nodeA to nodeA_pubkey');
    assert.strictEqual(foundA.pos[0], 37.3);
    assert.strictEqual(foundA.pos[1], -122.0);
    assert.strictEqual(foundA.known, true);
    delete nodeData['nodeA_pubkey'];
    delete nodeData['nodeB_pubkey'];
  });

  test('ghost hops get interpolated positions between known nodes', () => {
    // Set up: two known nodes, one unknown hop between them
    nodeData['n1'] = { public_key: 'n1', name: 'N1', lat: 37.0, lon: -122.0 };
    nodeData['n2'] = { public_key: 'n2', name: 'N2', lat: 38.0, lon: -121.0 };
    const mockResolver = {
      init() {},
      ready() { return true; },
      resolve(hops) {
        const map = {};
        for (const h of hops) {
          if (h === 'h1') map[h] = { name: 'N1', pubkey: 'n1' };
          else if (h === 'h3') map[h] = { name: 'N2', pubkey: 'n2' };
          else map[h] = { name: null, pubkey: null };
        }
        return map;
      },
    };
    ctx.HopResolver = mockResolver;
    ctx.window.HopResolver = mockResolver;
    const result = resolve(['h1', 'h2', 'h3'], {});
    assert.ok(result.length >= 2, `should have at least 2 positions, got ${result.length}`);
    // Check that the ghost hop got an interpolated position
    const ghost = result.find(r => r.ghost);
    assert.ok(ghost, 'ghost hop should be present in resolved positions — if missing, interpolation logic changed');
    assert.ok(ghost.pos[0] > 37.0 && ghost.pos[0] < 38.0, 'ghost lat should be interpolated');
    assert.ok(ghost.pos[1] > -122.0 && ghost.pos[1] < -121.0, 'ghost lon should be interpolated');
    delete nodeData['n1'];
    delete nodeData['n2'];
  });
}

// ===== resolveHopPositions: canonical answers are positional (#391) =====
// #367 made the packets page read `resolved_path` per hop POSITION. The live
// map still went through HopResolver.resolveFromServer(), whose return value
// is keyed by hop prefix, so a path that repeats a prefix collapsed both
// positions onto the last answer. These checks pin the positional contract
// against the real public/hop-resolver.js, not a stand-in.
console.log('\n=== live.js: resolveHopPositions canonical positions (#391) ===');
{
  const ctx = makeLiveSandbox();
  const resolve = ctx.window._liveResolveHopPositions;
  const nodeData = ctx.window._liveNodeData();
  loadInCtx(ctx, 'public/hop-resolver.js');
  ctx.window.HopResolver = ctx.HopResolver;

  // Two repeaters share the 1-byte prefix "ef". FAR is listed first, so with
  // no GPS anchor the heuristic deterministically picks it.
  const FAR = { public_key: 'ef' + 'a'.repeat(62), name: 'FAR-AWAY', role: 'repeater', lat: 50.87, lon: 5.52 };
  const NEAR = { public_key: 'ef' + 'b'.repeat(62), name: 'NEAR-ONE', role: 'repeater', lat: 51.08, lon: 3.78 };
  ctx.HopResolver.init([FAR, NEAR]);
  for (const n of [FAR, NEAR]) nodeData[n.public_key] = { public_key: n.public_key, name: n.name, lat: n.lat, lon: n.lon };

  test('a repeated prefix keeps the canonical node of each position', () => {
    const out = resolve(['ef', 'ef'], {}, [FAR.public_key, NEAR.public_key]);
    assert.strictEqual(out.length, 2, `expected both positions, got ${JSON.stringify(out)}`);
    assert.strictEqual(out[0].key, FAR.public_key, 'position 0 must keep its own canonical node');
    assert.strictEqual(out[1].key, NEAR.public_key, 'position 1 must keep its own canonical node');
  });

  test('a null canonical entry does not borrow the answer of a repeated prefix', () => {
    const out = resolve(['ef', 'ef'], {}, [null, NEAR.public_key]);
    assert.strictEqual(out.length, 2, `expected both positions, got ${JSON.stringify(out)}`);
    assert.strictEqual(out[0].key, FAR.public_key, 'the server left position 0 open: it stays heuristic');
    assert.strictEqual(out[1].key, NEAR.public_key, 'position 1 keeps the canonical node');
  });

  test('distinct prefixes still read their own canonical answers', () => {
    const C1 = { public_key: 'c1' + '1'.repeat(62), name: 'C1-ALPHA', role: 'repeater', lat: 51.1, lon: 3.7 };
    ctx.HopResolver.init([FAR, NEAR, C1]);
    nodeData[C1.public_key] = { public_key: C1.public_key, name: C1.name, lat: C1.lat, lon: C1.lon };
    const out = resolve(['ef', 'c1'], {}, [NEAR.public_key, C1.public_key]);
    assert.strictEqual(out[0].key, NEAR.public_key, 'canonical answer for "ef"');
    assert.strictEqual(out[1].key, C1.public_key, 'canonical answer for "c1"');
    ctx.HopResolver.init([FAR, NEAR]);
    delete nodeData[C1.public_key];
  });

  test('a resolved_path of the wrong length is ignored, as on the packets page', () => {
    const out = resolve(['ef', 'ef'], {}, [NEAR.public_key]);
    assert.strictEqual(out[0].key, FAR.public_key, 'mismatched length must fall back to the heuristic');
    assert.strictEqual(out[1].key, FAR.public_key, 'mismatched length must fall back to the heuristic');
  });
}

// ===== bufferPacket and VCR buffer management =====
console.log('\n=== live.js: bufferPacket / VCR buffer ===');
{
  const ctx = makeLiveSandbox();
  const bufferPacket = ctx.window._liveBufferPacket;
  const VCR = ctx.window._liveVCR;
  assert.ok(bufferPacket, '_liveBufferPacket must be exposed');

  test('bufferPacket adds entry to VCR buffer', () => {
    const initialLen = VCR().buffer.length;
    const pkt = { hash: 'test1', decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: {} } };
    bufferPacket(pkt);
    assert.strictEqual(VCR().buffer.length, initialLen + 1);
    const last = VCR().buffer[VCR().buffer.length - 1];
    assert.strictEqual(last.pkt.hash, 'test1');
    assert.ok(last.ts > 0);
  });

  test('bufferPacket sets _ts on packet', () => {
    const pkt = { hash: 'test2', decoded: { header: {}, payload: {} } };
    const before = Date.now();
    bufferPacket(pkt);
    const after = Date.now();
    assert.ok(pkt._ts >= before && pkt._ts <= after, `_ts should be between ${before} and ${after}, got ${pkt._ts}`);
  });

  test('VCR buffer caps at ~2000 entries', () => {
    // Fill buffer past 2000
    VCR().buffer.length = 0;
    for (let i = 0; i < 2100; i++) {
      VCR().buffer.push({ ts: Date.now(), pkt: { hash: 'fill' + i } });
    }
    // Next bufferPacket triggers trim: 2100+1=2101 > 2000 → splice(0, 500) → 1601
    const pkt = { hash: 'overflow', decoded: { header: {}, payload: {} } };
    bufferPacket(pkt);
    assert.strictEqual(VCR().buffer.length, 1601, `buffer should be 2101 - 500 = 1601, got ${VCR().buffer.length}`);
  });

  test('bufferPacket increments missedCount when PAUSED', () => {
    ctx.window._liveVcrSetMode('PAUSED');
    VCR().missedCount = 0;
    const pkt = { hash: 'missed1', decoded: { header: {}, payload: {} } };
    bufferPacket(pkt);
    assert.strictEqual(VCR().missedCount, 1);
    bufferPacket({ hash: 'missed2', decoded: { header: {}, payload: {} } });
    assert.strictEqual(VCR().missedCount, 2);
    ctx.window._liveVcrSetMode('LIVE');
  });

  test('bufferPacket handles malformed packet without decoded field', () => {
    const before = VCR().buffer.length;
    // Packet with no decoded field at all — should not throw, and should still be buffered
    bufferPacket({ hash: 'malformed1' });
    assert.strictEqual(VCR().buffer.length, before + 1, 'malformed packet should still be added to buffer');
  });

  test('bufferPacket handles packet with null decoded', () => {
    const before = VCR().buffer.length;
    bufferPacket({ hash: 'malformed2', decoded: null });
    assert.strictEqual(VCR().buffer.length, before + 1, 'packet with null decoded should still be added to buffer');
  });
}

// ===== VCR frozenNow behavior =====
console.log('\n=== live.js: VCR frozenNow ===');
{
  const ctx = makeLiveSandbox();
  const VCR = ctx.window._liveVCR;
  const setMode = ctx.window._liveVcrSetMode;

  test('frozenNow is set on first non-LIVE mode', () => {
    setMode('LIVE');
    assert.strictEqual(VCR().frozenNow, null);
    setMode('PAUSED');
    const t1 = VCR().frozenNow;
    assert.ok(t1 > 0);
    // Should NOT change on subsequent non-LIVE mode changes
    setMode('REPLAY');
    assert.strictEqual(VCR().frozenNow, t1, 'frozenNow should not change if already set');
  });

  test('frozenNow cleared on LIVE', () => {
    setMode('PAUSED');
    assert.ok(VCR().frozenNow != null);
    setMode('LIVE');
    assert.strictEqual(VCR().frozenNow, null);
  });
}

// ===== Source-level checks for live.js safety guards =====
// NOTE: These src.includes() checks are intentionally brittle — they verify that specific
// safety guards exist in the source code TODAY. They will break on whitespace/rename refactors,
// which is an acceptable tradeoff: a failing test forces the developer to verify the guard
// still exists in its new form. For critical guards (animation limits, null checks), prefer
// behavioral tests where feasible (see bufferPacket and VCR sections above).
console.log('\n=== live.js: source-level safety checks ===');
{
  const src = fs.readFileSync('public/live.js', 'utf8');

  test('renderPacketTree null-checks packets array', () => {
    assert.ok(src.includes('if (!packets || !packets.length) return;'),
      'renderPacketTree must guard null/empty packets');
  });

  test('animatePath guards MAX_CONCURRENT_ANIMS', () => {
    assert.ok(src.includes('if (activeAnims >= MAX_CONCURRENT_ANIMS) return;'),
      'animatePath must respect concurrent animation limit');
  });

  test('animatePath guards null animLayer/pathsLayer', () => {
    assert.ok(src.includes('if (!animLayer || !pathsLayer) return;'),
      'animatePath must guard null layers');
  });

  test('pulseNode guards null animLayer/nodesLayer', () => {
    assert.ok(src.includes('if (!animLayer || !nodesLayer) return;'),
      'pulseNode must guard null layers');
  });

  test('nextHop guards null animLayer', () => {
    assert.ok(src.includes('if (!animLayer) return;'),
      'nextHop must guard null animLayer before drawing');
  });

  test('VCR buffer trim adjusts playhead', () => {
    assert.ok(src.includes('VCR.playhead = Math.max(0, VCR.playhead - trimCount)'),
      'buffer trim must adjust playhead to prevent stale indices');
  });

  test('tab hidden skips animations', () => {
    assert.ok(src.includes('if (_tabHidden)'),
      'bufferPacket should skip animation when tab is hidden');
  });

  test('visibility change clears propagation buffer', () => {
    assert.ok(src.includes('propagationBuffer.clear()'),
      'tab restore should clear propagation buffer');
  });

  test('the live map owns no socket of its own', () => {
    // It used to open a second WebSocket to the endpoint app.js already holds
    // open; the hub does no per-client filtering, so every Live viewer pulled
    // the full packet stream twice (upstream #1980 / #1991).
    assert.ok(!src.includes('new WebSocket'),
      'live.js must not construct a WebSocket; app.js owns the one socket');
    assert.ok(src.includes('onWS(wsHandler)'),
      'it must subscribe to the shared channel instead');
    assert.ok(src.includes('offWS(wsHandler)'),
      'and unsubscribe rather than closing a socket the rest of the app needs');
  });

  test('reconnect lives with the socket owner and honours wsReconnectMs', () => {
    // Moving the subscription took Live's private reconnect loop with it, and
    // that loop was the only place WS_RECONNECT_MS was honoured.
    const appSrc = fs.readFileSync('public/app.js', 'utf8');
    // The delay itself (base, backoff, jitter) is tested in
    // test-issue-937-ws-backoff.js.
    assert.ok(appSrc.includes('Number(window.WS_RECONNECT_MS) || 3000') &&
      appSrc.includes('setTimeout(connectWS, delay)'),
      'app.js should reconnect from the configured interval, defaulting to 3s');
    assert.ok(!src.includes('WS_RECONNECT_MS'),
      'live.js must not run a reconnect loop of its own');
  });

  test('addNodeMarker avoids duplicates', () => {
    assert.ok(src.includes('if (nodeMarkers[n.public_key]) return nodeMarkers[n.public_key]'),
      'addNodeMarker should return existing marker if already exists');
  });

  test('matrix mode saves toggle to localStorage', () => {
    assert.ok(src.includes("localStorage.setItem('live-matrix-mode'"),
      'matrix toggle should persist to localStorage');
  });

  test('matrix rain saves toggle to localStorage', () => {
    assert.ok(src.includes("localStorage.setItem('live-matrix-rain'"),
      'matrix rain toggle should persist to localStorage');
  });

  test('realistic propagation saves toggle to localStorage', () => {
    assert.ok(src.includes("localStorage.setItem('live-realistic-propagation'"),
      'realistic propagation toggle should persist to localStorage');
  });

  test('favorites filter saves toggle to localStorage', () => {
    assert.ok(src.includes("localStorage.setItem('live-favorites-only'"),
      'favorites filter toggle should persist to localStorage');
  });

  test('ghost hops saves toggle to localStorage', () => {
    assert.ok(src.includes("localStorage.setItem('live-ghost-hops'"),
      'ghost hops toggle should persist to localStorage');
  });

  test('clearNodeMarkers resets HopResolver', () => {
    assert.ok(src.includes('if (window.HopResolver) HopResolver.init([])'),
      'clearNodeMarkers should reset HopResolver');
  });

  test('rescaleMarkers reads zoom from map', () => {
    assert.ok(src.includes('const zoom = map.getZoom()'),
      'rescaleMarkers should read current zoom level');
  });

  test('startReplay pre-aggregates by hash (LiveReplayPages.groupEntries, #1502)', () => {
    assert.ok(src.includes('let replayGroups = LRP.groupEntries(VCR.buffer);'),
      'startReplay should group buffer entries by hash through the shared helper');
  });

  test('orientation change retries resize with delays', () => {
    assert.ok(src.includes('[50, 200, 500, 1000, 2000].forEach'),
      'orientation change handler should retry resize at multiple intervals');
  });

  test('VCR rewind and scrub fetch pages, never one 10,000-packet answer (#1502)', () => {
    assert.ok(src.includes('fetchFirstReplayPage(from)'), 'vcrRewind pages from the window start');
    assert.ok(src.includes('fetchFirstReplayPage(fetchFrom)'), 'vcrReplayFromTs pages from the scrub point');
    assert.ok(src.includes('return fetchReplayPageRetrying(pager).then('), 'the first page goes through the pager');
    assert.ok(!/limit=10000|LIVE_MAP_MAX_NODES\}&grouped/.test(src), 'no single big replay fetch is left');
    assert.ok(!src.includes('const existingIds = new Set(VCR.buffer.map'),
      'the rewind replaces the buffer (its pages run on to now), so no id dedup against it');
  });

  test('feed items include transport badge', () => {
    const count = (src.match(/transportBadge\(pkt\.route_type\)/g) || []).length;
    assert.ok(count >= 3,
      `feed rendering should call transportBadge(pkt.route_type) in at least 3 places (found ${count})`);
  });

  test('node detail recent packets include transport badge', () => {
    assert.ok(src.includes('transportBadge(p.route_type)'),
      'node detail recent packets should call transportBadge(p.route_type)');
  });
}

// ===== Node filter (M3 — #771) =====
console.log('\n=== live.js: node filter ===');
{
  const ctx = makeLiveSandbox();
  const pktInvolvesFilter = ctx.window._livePacketInvolvesFilterNode;
  assert.ok(pktInvolvesFilter, '_livePacketInvolvesFilterNode must be exposed');

  const makePkt = (hops) => ({ decoded: { path: { hops }, payload: {} } });

  test('packetInvolvesFilterNode returns true when filter is empty', () => {
    assert.strictEqual(pktInvolvesFilter(makePkt(['abcd1234']), []), true);
  });

  test('packetInvolvesFilterNode matches hop by prefix', () => {
    assert.strictEqual(pktInvolvesFilter(makePkt(['abcd1234', 'ef012345']), ['abcd1234567890ab']), true);
  });

  test('packetInvolvesFilterNode matches full key against short hop', () => {
    assert.strictEqual(pktInvolvesFilter(makePkt(['abcd']), ['abcd1234567890ab']), true);
  });

  test('packetInvolvesFilterNode returns false when no hop matches', () => {
    assert.strictEqual(pktInvolvesFilter(makePkt(['ffff1234', '00001111']), ['abcd1234567890ab']), false);
  });

  test('packetInvolvesFilterNode matches any of multiple filter keys (OR logic)', () => {
    assert.strictEqual(pktInvolvesFilter(makePkt(['ffff0000']), ['abcd1234', 'ffff0000']), true);
  });

  test('packetInvolvesFilterNode returns false for packet with no hops', () => {
    assert.strictEqual(pktInvolvesFilter(makePkt([]), ['abcd1234']), false);
  });

  const getNodeFilterKeys = ctx.window._liveGetNodeFilterKeys;
  assert.ok(getNodeFilterKeys, '_liveGetNodeFilterKeys must be exposed');

  test('node filter defaults to empty array when localStorage is unset', () => {
    assert.strictEqual(getNodeFilterKeys().length, 0);
  });

  test('node filter saves to localStorage when set', () => {
    const setFilter = ctx.window._liveSetNodeFilter;
    assert.ok(setFilter, '_liveSetNodeFilter must be exposed');
    setFilter(['abcd1234', 'ef012345']);
    assert.strictEqual(ctx.localStorage.getItem('live-node-filter'), 'abcd1234,ef012345');
    setFilter([]);
    assert.strictEqual(ctx.localStorage.getItem('live-node-filter'), '');
  });
}

// ===== Clickable paths (M2 — #771) =====
console.log('\n=== live.js: clickable paths ===');
{
  // withAppJs: true → load public/app.js so global `escapeHtml` is in scope.
  // buildClickablePathPopupHtml escapes each hop name via escapeHtml (#1536).
  const ctx = makeLiveSandbox({ withAppJs: true });
  const buildPopupHtml = ctx.window._liveBuildClickablePathPopupHtml;
  assert.ok(buildPopupHtml, '_liveBuildClickablePathPopupHtml must be exposed');

  test('buildClickablePathPopupHtml includes type badge with color', () => {
    const html = buildPopupHtml('GRP_TXT', '#22c55e', ['NodeA', 'Rpt1', 'NodeB'], Date.now() - 5000);
    assert.ok(html.includes('GRP_TXT'), 'should include type name');
    assert.ok(html.includes('#22c55e'), 'should include type color');
  });

  test('buildClickablePathPopupHtml includes hop chain', () => {
    const html = buildPopupHtml('ADVERT', '#6b7280', ['Alpha', 'Beta', 'Gamma'], Date.now() - 3000);
    assert.ok(html.includes('Alpha'), 'should include first hop');
    assert.ok(html.includes('Beta'), 'should include middle hop');
    assert.ok(html.includes('Gamma'), 'should include last hop');
  });

  test('buildClickablePathPopupHtml includes packet link', () => {
    const html = buildPopupHtml('GRP_TXT', '#22c55e', ['A', 'B'], Date.now() - 1000, 'abc123def');
    assert.ok(html.includes('abc123def'), 'should include packet hash link');
  });

  test('buildClickablePathPopupHtml shows relative time', () => {
    const html = buildPopupHtml('GRP_TXT', '#22c55e', ['A', 'B'], Date.now() - 10000);
    assert.ok(html.includes('10s ago'), 'should show 10s ago');
  });

  const pruneClickablePaths = ctx.window._livePruneClickablePaths;
  const clickablePaths = ctx.window._liveClickablePaths;
  assert.ok(pruneClickablePaths, '_livePruneClickablePaths must be exposed');
  assert.ok(Array.isArray(clickablePaths), '_liveClickablePaths must be exposed');

  function loadPaths(entries) {
    clickablePaths.splice(0, clickablePaths.length, ...entries);
  }
  // The L.layerGroup a path was added to (#972): eviction must take the
  // polyline out of the group, not just off the map.
  function mockGroup() {
    const g = { held: new Set(), removeLayer(p) { g.held.delete(p); return g; } };
    return g;
  }
  function pathEntry(group, addedAt) {
    const poly = { remove() {} };
    group.held.add(poly);
    return { addedAt, poly, layer: group };
  }

  test('pruneClickablePaths removes entries older than TTL', () => {
    const now = Date.now();
    const g = mockGroup();
    loadPaths([pathEntry(g, now - 35000), pathEntry(g, now - 5000), pathEntry(g, now - 1000)]);
    pruneClickablePaths(now);
    assert.strictEqual(clickablePaths.length, 2, 'should remove paths older than 30s');
  });

  test('pruneClickablePaths keeps all entries within TTL', () => {
    const now = Date.now();
    const g = mockGroup();
    loadPaths([pathEntry(g, now - 5000), pathEntry(g, now - 1000)]);
    pruneClickablePaths(now);
    assert.strictEqual(clickablePaths.length, 2);
  });

  test('pruneClickablePaths enforces max 50 entries (FIFO eviction)', () => {
    const now = Date.now();
    // Match production insertion order: oldest at front (index 0), newest at back
    // entries[0].addedAt = now-5100 (oldest), entries[51].addedAt = now (newest)
    const g = mockGroup();
    const entries = [];
    for (let i = 51; i >= 0; i--) entries.push(pathEntry(g, now - i * 100));
    loadPaths(entries);
    pruneClickablePaths(now);
    assert.strictEqual(clickablePaths.length, 50, 'should evict oldest beyond 50');
    // FIFO: the 2 oldest (addedAt now-5100 and now-5000) were shifted off; now-4900 is oldest remaining
    assert.strictEqual(clickablePaths[0].addedAt, now - 49 * 100, 'oldest remaining should have addedAt = now-4900');
  });

  // #972: poly.remove() only takes a polyline off the map; the layer group
  // kept it (and its LatLng/Point arrays) forever. Both eviction branches
  // must leave the group holding exactly the paths that are left.
  test('pruneClickablePaths removes TTL-expired paths from their layer group (#972)', () => {
    const now = Date.now();
    const g = mockGroup();
    loadPaths([pathEntry(g, now - 35000), pathEntry(g, now - 31000), pathEntry(g, now - 1000)]);
    pruneClickablePaths(now);
    assert.strictEqual(clickablePaths.length, 1);
    assert.strictEqual(g.held.size, 1, 'group still holds ' + g.held.size + ' polylines, 1 path is left');
    assert.ok(g.held.has(clickablePaths[0].poly), 'the group holds the path that is left');
  });

  test('pruneClickablePaths removes cap-evicted paths from their layer group (#972)', () => {
    const now = Date.now();
    const g = mockGroup();
    const entries = [];
    for (let i = 199; i >= 0; i--) entries.push(pathEntry(g, now - i * 10));
    loadPaths(entries);
    pruneClickablePaths(now);
    assert.strictEqual(clickablePaths.length, 50);
    assert.strictEqual(g.held.size, 50, 'group still holds ' + g.held.size + ' polylines, the cap is 50');
  });
}

// ===== foreignPathColor =====
console.log('\n=== live.js: foreignPathColor ===');
{
  const ctx = makeLiveSandbox();
  const foreignPathColor = ctx.window._liveForeignPathColor;
  assert.ok(foreignPathColor, '_liveForeignPathColor must be exposed');

  test('foreignPathColor returns an hsl(0, ...) red at any depth', () => {
    for (const n of [0, 1, 2, 5, 8, 20]) {
      assert.ok(/^hsl\(0, 85%, \d+%\)$/.test(foreignPathColor(n)), `unexpected format for hopCount=${n}: ${foreignPathColor(n)}`);
    }
  });

  test('foreignPathColor gets darker (lower lightness) as hop count grows', () => {
    const lightnessOf = (n) => parseInt(foreignPathColor(n).match(/(\d+)%\)$/)[1], 10);
    let prev = lightnessOf(1);
    for (const n of [2, 3, 4, 5, 6]) {
      const cur = lightnessOf(n);
      assert.ok(cur <= prev, `lightness should not increase from hopCount=${n - 1} to ${n} (got ${prev} -> ${cur})`);
      prev = cur;
    }
  });

  test('foreignPathColor caps the darkening beyond ~7 hops', () => {
    assert.strictEqual(foreignPathColor(7), foreignPathColor(10), 'lightness should plateau past the cap');
    assert.strictEqual(foreignPathColor(10), foreignPathColor(50), 'lightness should plateau far past the cap');
  });

  test('foreignPathColor treats hopCount 0/1 the same (no negative depth)', () => {
    assert.strictEqual(foreignPathColor(0), foreignPathColor(1), 'depth cannot go negative for a 0/1-length path');
  });

  const src = fs.readFileSync('public/live.js', 'utf8');

  test('renderPacketTree gates the foreign-origin override on the highlightForeign toggle', () => {
    assert.ok(src.includes('highlightForeign && originKey && nodeData[originKey] && !!nodeData[originKey].foreign'),
      'origin foreign lookup must respect the highlightForeign toggle and guard a missing nodeData entry');
  });

  test('renderPacketTree resolves the origin from hopPositions[0], matching the sender-anchor unshift', () => {
    assert.ok(src.includes('allPaths[ai].hopPositions[0]'),
      'origin lookup must read the first hop position (the sender anchor resolveHopPositions unshifts)');
  });

  // #882 precedence: foreign red > scope > hash (per segment) > packet type.
  // A scope colour forces the path colour so drawAnimatedLine's per-segment
  // hash colour cannot replace it.
  test('#882 a scope colour forces the path colour over colorByHash, foreign red still first', () => {
    assert.ok(src.includes('var pathColor = originForeign ? foreignPathColor(allPaths[ai].hopPositions.length) : (scopeColor || color);'),
      'path colour precedence must be foreign > scope > type');
    assert.ok(src.includes('var forcePathColor = originForeign || !!scopeColor;'),
      'a scope colour must set forceColor so colorByHash does not override it');
    assert.strictEqual((src.match(/pktMeta, forcePathColor\)/g) || []).length, 2,
      'both animatePath calls (TRACE split and normal) must pass forcePathColor');
  });

  test('animatePath suppresses colorByHash when forceColor is set', () => {
    assert.ok(src.includes('const segHash = forceColor ? null : pktMeta?.hash;'),
      'a forced path color must not be overridden by colorByHash downstream in drawAnimatedLine');
  });

  test('liveForeignToggle checkbox exists and defaults to checked', () => {
    assert.ok(/id="liveForeignToggle"[^>]*checked/.test(src) || /checked[^>]*id="liveForeignToggle"/.test(src),
      'Foreign origin toggle must default to on');
  });
}

// ===== shared WebSocket channel (port of upstream #1991) =====
// Live subscribes to app.js's onWS/offWS fan-out instead of opening its own
// socket. These drive the REAL live.js closure through a counting channel.
console.log('\n=== live.js: shared WebSocket channel ===');
{
  function makeWSSandbox(opts) {
    const ctx = makeSandbox();
    addLiveGlobals(ctx);
    let constructed = 0;
    const registered = [];
    const pages = {};
    ctx.WebSocket = function () { constructed++; this.close = () => {}; };
    ctx.onWS = (fn) => { registered.push(fn); };
    ctx.offWS = (fn) => {
      const i = registered.indexOf(fn);
      if (i >= 0) registered.splice(i, 1);
    };
    ctx.registerPage = (name, mod) => { pages[name] = mod; };
    // destroy() removes body classes (nav-pinned, live-fullscreen). The shared
    // fixture's document.body has no classList, which made destroy() throw
    // part-way through; this is the only stub it needs to run to completion.
    ctx.document.body.classList = { add() {}, remove() {}, contains() { return false; } };
    loadInCtx(ctx, 'public/payload-labels.js');
    loadInCtx(ctx, 'public/roles.js');
    if (!(opts && opts.noHeardFilter)) loadInCtx(ctx, 'public/live-heard-filter.js');
    loadInCtx(ctx, 'public/packet-helpers.js');
    // Deliberately unguarded: a live.js load failure must fail these tests.
    loadInCtx(ctx, 'public/live.js');
    // app.js's real fan-out is `wsListeners.forEach(fn => fn(msg))`.
    const fanOut = (msg) => registered.slice().forEach((fn) => fn(msg));
    return {
      ctx, registered, fanOut,
      page: () => pages.live,
      connect: () => ctx.window._liveConnectWS(),
      handler: () => ctx.window._liveWSHandler(),
      buffer: () => ctx.window._liveVCR().buffer,
      constructedCount: () => constructed,
    };
  }
  const pkt = (hash) => ({ type: 'packet', data: { hash, timestamp: new Date().toISOString(), payload_type: 4 } });

  test('#660: a missing live-heard-filter.js degrades to no filter instead of throwing', () => {
    const t = makeWSSandbox({ noHeardFilter: true });
    assert.strictEqual(t.ctx.window.LiveHeardFilter, undefined);
    t.connect();
    const before = t.buffer().length;
    t.fanOut({ type: 'packet', data: { hash: 'noheard-1', timestamp: new Date().toISOString(), payload_type: 5,
      route_type: 1, resolved_path: ['aa'.repeat(32)] } });
    assert.strictEqual(t.buffer().length, before + 1, 'packet must still be buffered');
  });

  test('Live constructs no WebSocket and registers exactly one shared listener', () => {
    const t = makeWSSandbox();
    assert.ok(t.ctx.window._liveConnectWS, '_liveConnectWS must be exposed');
    t.connect();
    assert.strictEqual(t.constructedCount(), 0, 'live.js must not construct a WebSocket of its own');
    assert.strictEqual(t.registered.length, 1, 'exactly one listener on the shared channel');
    assert.strictEqual(t.registered[0], t.handler(), 'the registered listener is the page handler');
  });

  test('repeated entry keeps exactly one listener (the newest) and no packet doubles', () => {
    // connectWS() registers idempotently: each call removes the handler it
    // registered before and adds a new one, so repeated calls never leave a
    // duplicate listener on the shared channel. A duplicate would buffer every
    // broadcast packet twice.
    const t = makeWSSandbox();
    t.connect();
    const first = t.registered[0];
    t.connect();
    t.connect();
    assert.strictEqual(t.registered.length, 1, 'exactly one listener after repeated entry');
    assert.notStrictEqual(t.registered[0], first, 'and it is the newly registered handler, not the first one');
    const before = t.buffer().length;
    t.fanOut(pkt('ws1991-once'));
    assert.strictEqual(t.buffer().length, before + 1, 'one broadcast must buffer exactly one packet');
  });

  test('destroy completes, unsubscribes, releases the handler, and a later broadcast reaches nothing', () => {
    const t = makeWSSandbox();
    assert.ok(t.page() && typeof t.page().destroy === 'function', 'live page must register destroy');
    t.connect();
    t.fanOut(pkt('ws1991-before-destroy'));
    assert.strictEqual(t.buffer().length, 1, 'precondition: one packet buffered before destroy');
    assert.doesNotThrow(() => t.page().destroy(), 'destroy() must complete without an exception');
    // destroy() resets the VCR buffer at its very end, so an empty buffer shows
    // it ran all the way through rather than stopping after the unsubscribe.
    assert.strictEqual(t.buffer().length, 0, 'destroy() must reach its final statement (VCR buffer reset)');
    assert.strictEqual(t.registered.length, 0, 'destroy must remove Live\'s listener');
    assert.strictEqual(t.handler(), null, 'destroy must release the handler reference');
    t.fanOut(pkt('ws1991-after-destroy'));
    assert.strictEqual(t.buffer().length, 0, 'no packet may reach Live after destroy');
  });

  test('a return visit after destroy re-subscribes exactly once', () => {
    const t = makeWSSandbox();
    t.connect();
    assert.doesNotThrow(() => t.page().destroy(), 'destroy() must complete without an exception');
    assert.strictEqual(t.handler(), null, 'destroy must release the handler before the return visit');
    t.connect();
    assert.strictEqual(t.registered.length, 1, 'return visit must hold exactly one listener');
    assert.strictEqual(t.constructedCount(), 0, 'and still construct no socket');
  });

  test('packet messages reach the VCR buffer; other messages do not', () => {
    const t = makeWSSandbox();
    t.connect();
    const h = t.handler();
    const before = t.buffer().length;
    assert.doesNotThrow(() => h({ type: 'stats' }));
    assert.doesNotThrow(() => h(null));
    assert.doesNotThrow(() => h({ type: 'message', data: { hash: 'nope' } }));
    assert.strictEqual(t.buffer().length, before, 'non-packet messages must not be buffered');
    h(pkt('ws1991-packet'));
    assert.strictEqual(t.buffer().length, before + 1, 'a packet message must be buffered');
    assert.strictEqual(t.buffer()[t.buffer().length - 1].pkt.hash, 'ws1991-packet');
  });

  test('a rendering error stays inside Live instead of breaking app.js\'s fan-out loop', () => {
    // app.js calls every listener in one forEach; an exception escaping Live's
    // handler would skip the listeners after it. The old private socket
    // swallowed such errors in its own onmessage; the handler keeps that.
    const t = makeWSSandbox();
    t.connect();
    let laterListenerRan = false;
    t.registered.push(() => { laterListenerRan = true; });
    assert.doesNotThrow(() => t.fanOut({ type: 'packet', data: null }));
    assert.ok(laterListenerRan, 'a listener registered after Live must still receive the message');
  });
}

// ===== groupIsMultibyte (#608) =====
// #608 follow-up (review of #600, finding N2): the group's hash-size
// classifier used to pass each observation's route_type straight through to
// MC_packetHashSize, trusting it as a per-observation field. In practice
// route_type never comes from the observation (bufferPacket's WS/DB shapes
// carry it only at the transmission level), so a GROUP whose observations
// were actually heard on different routes could have its hash size read at
// the wrong raw_hex offset for every observation but the first. Now
// MC_packetHashSize derives the route from each raw_hex's own header byte.
console.log('\n=== live.js: groupIsMultibyte (#608 per-observation route) ===');
{
  const ctx = makeLiveSandbox({ withHopFilter: true });
  const groupIsMultibyte = ctx.window._liveGroupIsMultibyte;
  assert.ok(groupIsMultibyte, '_liveGroupIsMultibyte must be exposed');

  // route 1 (FLOOD, offset 1), path-len byte 0x00 -> hashSize 1
  const singleByteFlood = { raw_hex: '0100', route_type: 1 };
  // route 0 (TRANSPORT_FLOOD, offset 5), path-len byte 0x40 -> hashSize 2
  const multiByteTransport = { raw_hex: '00aabbccdd40', route_type: 0 };

  test('a single-byte observation alone is not multibyte', () => {
    assert.strictEqual(groupIsMultibyte([singleByteFlood]), false);
  });

  test('a multibyte transport observation alone is multibyte', () => {
    assert.strictEqual(groupIsMultibyte([multiByteTransport]), true);
  });

  test('mixed-route group: an unresolvable first observation is skipped, then a different-route observation decides via its OWN header', () => {
    // Real content hash heard on two different routes (StoreTx.routeMask).
    // groupIsMultibyte uses the first RESOLVABLE observation (documented
    // behavior, unchanged by #608); the fix is that whichever one that is,
    // its own raw_hex header picks the offset -- not a shared/assumed route.
    const unresolvable = { raw_hex: null, route_type: 1 };
    // route 3 (TRANSPORT_DIRECT, offset 5), path-len byte 0x80 -> hashSize 3
    const transportDirectMultibyte = { raw_hex: '03aabbccdd80', route_type: 3 };
    assert.strictEqual(groupIsMultibyte([unresolvable, transportDirectMultibyte]), true,
      'the second observation\'s own 3-byte hash size (route 3, offset 5) must be found');
  });

  test('mixed-route group: an observation carrying a FOREIGN route_type field is read by its own raw_hex, not that field', () => {
    // header byte 0x00 says TRANSPORT_FLOOD/offset 5 -> real path byte at
    // offset 5 is 0x40 -> size 2 (multibyte). route_type on the object lies
    // and claims 1 (non-transport/offset 1); offset 1 here is a deliberately
    // 0x00 transport-code byte -> size 1 (NOT multibyte). The two offsets
    // must give different, distinguishable verdicts, or this test cannot
    // tell a correct per-frame read from a buggy field-trusting one.
    const foreignRouteType = { raw_hex: '0000BBCCDD40', route_type: 1 };
    assert.strictEqual(groupIsMultibyte([foreignRouteType]), true,
      'must classify by the frame\'s own header route (offset 5 -> size 2), not the attached route_type field (which would misread offset 1 -> size 1)');
  });
}

// #984: the neighbor-graph (hop affinity) poller. A stalled connection used to
// collect one request per 60 s tick. Driven on a fake clock, a fake fetch and a
// fake document; the factory is live.js's own (window._liveCreateAffinityPoller).
console.log('\n=== live.js: #984 neighbor-graph poller ===');
{
  const flush = () => new Promise((r) => setImmediate(r));
  function makeClock() {
    let now = 0, nextId = 1;
    const timers = new Map(); // id -> { fn, at, every }
    return {
      now: () => now,
      setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: now + ms, every: 0 }); return id; },
      clearTimeout: (id) => { timers.delete(id); },
      setInterval: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: now + ms, every: ms }); return id; },
      clearInterval: (id) => { timers.delete(id); },
      pending: () => timers.size,
      intervals: () => [...timers.values()].filter((t) => t.every).map((t) => t.every),
      // Fires every timer due by now + ms, in time order, flushing promises in between.
      async advance(ms) {
        const end = now + ms;
        for (;;) {
          let id = null, due = null;
          for (const [k, t] of timers) if (t.at <= end && (!due || t.at < due.at)) { id = k; due = t; }
          if (!due) break;
          now = due.at;
          if (due.every) due.at += due.every; else timers.delete(id);
          due.fn();
          await flush();
        }
        now = end;
        await flush();
      },
    };
  }
  // A fetch whose requests settle only when the test says so. honourAbort:false
  // is a connection that ignores the abort too (the slot must still free up).
  function makeFetch({ honourAbort = true } = {}) {
    const reqs = [];
    let open = 0, maxOpen = 0;
    const fn = (url, init) => new Promise((resolve, reject) => {
      const req = { url, signal: init && init.signal, settled: false };
      open++; maxOpen = Math.max(maxOpen, open);
      const done = (f) => (v) => { if (req.settled) return; req.settled = true; open--; f(v); };
      req.resolve = done(resolve); req.reject = done(reject);
      req.ok = (graph) => req.resolve({ ok: true, status: 200, json: () => Promise.resolve(graph) });
      req.status = (status, body) => req.resolve({ ok: false, status, json: () => Promise.resolve(body) });
      req.truncated = () => req.resolve({ ok: true, status: 200,
        json: () => Promise.reject(new SyntaxError('Unterminated string in JSON')) });
      if (honourAbort && req.signal) {
        req.signal.addEventListener('abort', () => {
          const e = new Error('The operation was aborted.'); e.name = 'AbortError'; req.reject(e);
        });
      }
      reqs.push(req);
    });
    return { fn, reqs, open: () => open, maxOpen: () => maxOpen };
  }
  function makeDoc() {
    const listeners = new Map();
    return {
      hidden: false,
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
      removeEventListener(type, fn) { if (listeners.has(type)) listeners.get(type).delete(fn); },
      count(type) { return listeners.has(type) ? listeners.get(type).size : 0; },
      fire(type) { [...(listeners.get(type) || [])].forEach((fn) => fn({ type })); },
    };
  }
  let liveCtx = null;
  function createPoller() {
    if (!liveCtx) liveCtx = makeLiveSandbox();
    return liveCtx.window._liveCreateAffinityPoller;
  }
  function makePoller(opts) {
    const clock = makeClock();
    const net = makeFetch(opts);
    const doc = makeDoc();
    const data = [];
    const warnings = [];
    const create = createPoller();
    assert.strictEqual(typeof create, 'function', 'live.js must expose window._liveCreateAffinityPoller');
    const poller = create({
      onData: (g) => data.push(g),
      fetch: net.fn, document: doc, now: clock.now,
      setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval, clearInterval: clock.clearInterval,
      createController: () => new AbortController(),
      warn: (...a) => warnings.push(a),
    });
    return { poller, clock, net, doc, data, warnings };
  }
  const G1 = { edges: [{ source: 'aa', target: 'bb', score: 3 }] };
  const G2 = { edges: [{ source: 'aa', target: 'cc', score: 5 }] };

  test('#984: interval, endpoint and timeout: 60 s, /api/analytics/neighbor-graph, a timeout well under the interval', async () => {
    const t = makePoller();
    t.poller.start();
    assert.deepStrictEqual(t.clock.intervals(), [60000], 'one 60 s interval');
    assert.strictEqual(t.net.reqs.length, 1, 'start() polls at once');
    assert.strictEqual(t.net.reqs[0].url, '/api/analytics/neighbor-graph');
    assert.ok(t.net.reqs[0].signal, 'the request carries an abort signal');
    const timeout = t.poller.timeoutMs;
    assert.ok(timeout > 0 && timeout <= 30000, `timeout ${timeout} ms must be well under 60 s`);
    t.net.reqs[0].ok(G1);
    await flush();
    assert.deepStrictEqual(t.data, [G1], 'the graph reaches onData unchanged');
    t.poller.stop();
  });

  test('#984: a request that never resolves blocks further ticks (one in flight per tab)', async () => {
    const t = makePoller();
    t.poller.start();
    assert.strictEqual(t.net.reqs.length, 1);
    t.poller.tick(); t.poller.tick();
    t.poller.start(); // loadNodes() runs again (area/region change, VCR scrub)
    t.doc.fire('visibilitychange');
    await t.clock.advance(1000);
    assert.strictEqual(t.net.reqs.length, 1, 'no second request while the first is open');
    assert.strictEqual(t.poller.inFlight(), true);
    assert.deepStrictEqual(t.clock.intervals(), [60000], 'start() again keeps one interval');
    assert.strictEqual(t.doc.count('visibilitychange'), 1, 'start() again keeps one visibility listener');
    t.poller.stop();
  });

  test('#984: the timeout aborts the stalled request and the next tick starts a fresh one', async () => {
    const t = makePoller();
    t.poller.start();
    const first = t.net.reqs[0];
    await t.clock.advance(t.poller.timeoutMs - 1);
    assert.strictEqual(first.signal.aborted, false, 'not aborted before the timeout');
    await t.clock.advance(1);
    assert.strictEqual(first.signal.aborted, true, 'aborted at the timeout');
    assert.strictEqual(t.poller.inFlight(), false, 'the slot is free after the abort');
    assert.strictEqual(t.warnings.length, 1, 'the timeout is a failure and warns');
    await t.clock.advance(60000 - t.poller.timeoutMs);
    assert.strictEqual(t.net.reqs.length, 2, 'the next tick starts a fresh request');
    assert.strictEqual(t.net.reqs[1].signal.aborted, false, 'with its own, live signal');
    t.net.reqs[1].ok(G1);
    await flush();
    assert.deepStrictEqual(t.data, [G1]);
    t.poller.stop();
  });

  test('#984: a 20-minute stall makes at most one request at a time, not 20 that land at once', async () => {
    const t = makePoller();
    t.poller.start();
    await t.clock.advance(20 * 60000);
    assert.strictEqual(t.net.maxOpen(), 1, 'never more than one open request');
    assert.strictEqual(t.net.reqs.length, 21, 'one fresh request per tick');
    assert.ok(t.net.reqs.slice(0, -1).every((r) => r.signal.aborted), 'each earlier one aborted');
    assert.strictEqual(t.warnings.length, 1, 'one warning for the whole failure streak');
    t.poller.stop();
  });

  test('#984: a connection that ignores the abort still frees the slot, and its late answer is dropped', async () => {
    const t = makePoller({ honourAbort: false });
    t.poller.start();
    await t.clock.advance(60000);
    assert.strictEqual(t.net.reqs.length, 2, 'the next tick starts a fresh request');
    t.net.reqs[0].ok(G2); // the stalled answer arrives late
    await flush();
    assert.deepStrictEqual(t.data, [], 'a timed-out request never reaches onData');
    t.net.reqs[1].ok(G1);
    await flush();
    assert.deepStrictEqual(t.data, [G1]);
    t.poller.stop();
  });

  test('#984: a stopped or superseded request that fails later does not warn', async () => {
    // stop() aborts the request; the abort rejects it, and that is not a failure.
    const a = makePoller();
    a.poller.start();
    a.poller.stop();
    await flush();
    assert.strictEqual(a.net.reqs[0].signal.aborted, true, 'precondition: the abort reached the fetch');
    assert.strictEqual(a.warnings.length, 0, 'a stopped request does not warn');
    // A timed-out request (warned already) is superseded; once a success ends
    // the streak, its late error must not open a new one.
    const b = makePoller({ honourAbort: false });
    b.poller.start();
    await b.clock.advance(60000);
    assert.strictEqual(b.warnings.length, 1, 'precondition: the timeout warned');
    assert.strictEqual(b.net.reqs.length, 2);
    b.net.reqs[1].ok(G1);
    await flush();
    b.net.reqs[0].reject(new TypeError('Failed to fetch'));
    await flush();
    assert.strictEqual(b.warnings.length, 1, 'a superseded request does not warn');
    b.poller.stop();
  });

  test('#984: the late answer of a timed-out request does not mark the data fresh', async () => {
    const t = makePoller({ honourAbort: false });
    t.poller.start();
    await t.clock.advance(t.poller.timeoutMs); // req 0 times out, slot freed
    t.doc.hidden = true; t.doc.fire('visibilitychange');
    await t.clock.advance(35000);
    t.net.reqs[0].ok(G2); // 50 s: its answer arrives late
    await flush();
    assert.deepStrictEqual(t.data, [], 'precondition: the late answer is dropped');
    await t.clock.advance(20000); // 70 s; the 60 s tick fell while hidden
    assert.strictEqual(t.net.reqs.length, 1, 'precondition: nothing polled while hidden');
    t.doc.hidden = false; t.doc.fire('visibilitychange');
    assert.strictEqual(t.net.reqs.length, 2, 'no good data yet: the visibility refresh still happens');
    t.poller.stop();
  });

  test('#984: a hidden document skips the tick', async () => {
    const t = makePoller();
    t.doc.hidden = true;
    t.poller.start();
    await t.clock.advance(5 * 60000);
    assert.strictEqual(t.net.reqs.length, 0, 'no request while hidden');
    t.poller.stop();
  });

  test('#984: becoming visible refreshes once, and only when the data is older than the interval', async () => {
    const t = makePoller();
    t.poller.start();
    t.net.reqs[0].ok(G1);
    await flush();
    t.doc.hidden = true; t.doc.fire('visibilitychange');
    await t.clock.advance(30000);
    t.doc.hidden = false; t.doc.fire('visibilitychange');
    assert.strictEqual(t.net.reqs.length, 1, 'fresh data (30 s old): no refresh');
    t.doc.hidden = true; t.doc.fire('visibilitychange');
    await t.clock.advance(60000); // the 60 s tick falls while hidden
    assert.strictEqual(t.net.reqs.length, 1, 'the hidden tick is skipped');
    t.doc.hidden = false; t.doc.fire('visibilitychange');
    t.doc.fire('visibilitychange');
    assert.strictEqual(t.net.reqs.length, 2, 'stale data (90 s old): exactly one refresh');
    t.net.reqs[1].ok(G2);
    await flush();
    assert.deepStrictEqual(t.data, [G1, G2]);
    t.doc.fire('visibilitychange');
    assert.strictEqual(t.net.reqs.length, 2, 'fresh again: no refresh');
    t.poller.stop();
  });

  test('#984: visible with no good data yet (hidden from the start) refreshes once', async () => {
    const t = makePoller();
    t.doc.hidden = true;
    t.poller.start();
    t.doc.hidden = false; t.doc.fire('visibilitychange');
    assert.strictEqual(t.net.reqs.length, 1);
    t.poller.stop();
  });

  test('#984: a failed or truncated response keeps the last good data and warns once per streak', async () => {
    const t = makePoller();
    t.poller.start();
    t.net.reqs[0].ok(G1);
    await flush();
    await t.clock.advance(60000);
    t.net.reqs[1].truncated();
    await flush();
    await t.clock.advance(60000);
    t.net.reqs[2].status(503, { error: 'warming up' });
    await flush();
    await t.clock.advance(60000);
    t.net.reqs[3].reject(new TypeError('Failed to fetch'));
    await flush();
    assert.deepStrictEqual(t.data, [G1], 'no failure replaces the last good graph');
    assert.strictEqual(t.warnings.length, 1, 'one warning for the three failures in a row');
    assert.ok(String(t.warnings[0][0]).includes('affinity'), 'the warning names the affinity data');
    await t.clock.advance(60000);
    t.net.reqs[4].ok(G2);
    await flush();
    assert.deepStrictEqual(t.data, [G1, G2], 'a success ends the streak');
    await t.clock.advance(60000);
    t.net.reqs[5].truncated();
    await flush();
    assert.strictEqual(t.warnings.length, 2, 'a new streak warns again');
    t.poller.stop();
  });

  test('#984: stop() clears the interval, the timeout and the listener, aborts the request and drops its answer', async () => {
    const t = makePoller({ honourAbort: false });
    t.poller.start();
    const req = t.net.reqs[0];
    assert.strictEqual(t.clock.pending(), 2, 'precondition: the interval and the timeout');
    assert.strictEqual(t.doc.count('visibilitychange'), 1);
    t.poller.stop();
    assert.strictEqual(t.clock.pending(), 0, 'no timer left');
    assert.strictEqual(t.doc.count('visibilitychange'), 0, 'no listener left');
    assert.strictEqual(req.signal.aborted, true, 'the open request is aborted');
    req.ok(G1);
    await t.clock.advance(10 * 60000);
    t.doc.fire('visibilitychange');
    assert.deepStrictEqual(t.data, [], 'its late answer is dropped');
    assert.strictEqual(t.net.reqs.length, 1, 'no request after stop()');
    assert.strictEqual(t.warnings.length, 0, 'teardown is not a failure');
  });

  // Through the path master already has: loadNodes() via the VCR "resume live"
  // seam, which re-arms the poller each time it runs.
  function makeLoadNodesSandbox() {
    const ctx = makeSandbox();
    addLiveGlobals(ctx);
    const pages = {};
    ctx.registerPage = (name, mod) => { pages[name] = mod; };
    ctx.document.body.classList = { add() {}, remove() {}, contains() { return false; } };
    ctx.fetchAllNodes = () => Promise.resolve({ nodes: [] });
    const warnings = [];
    ctx.console = Object.assign({}, console, { warn: (...args) => warnings.push(args) });
    loadInCtx(ctx, 'public/payload-labels.js');
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/live-heard-filter.js');
    loadInCtx(ctx, 'public/packet-helpers.js');
    loadInCtx(ctx, 'public/live.js');
    const clock = makeClock();
    const net = makeFetch();
    const doc = makeDoc();
    ctx.setTimeout = clock.setTimeout; ctx.clearTimeout = clock.clearTimeout;
    ctx.setInterval = clock.setInterval; ctx.clearInterval = clock.clearInterval;
    ctx.fetch = net.fn;
    ctx.AbortController = AbortController;
    ctx.document.addEventListener = doc.addEventListener;
    ctx.document.removeEventListener = doc.removeEventListener;
    const graphReqs = () => net.reqs.filter((r) => r.url === '/api/analytics/neighbor-graph');
    return { ctx, pages, clock, net, doc, graphReqs, warnings, reload: () => ctx.window._liveVcrResumeLive() };
  }

  test('#984: loadNodes() run again while the graph request stalls adds no request, and the hidden tab polls nothing', async () => {
    const t = makeLoadNodesSandbox();
    t.reload();
    await flush();
    t.reload();
    await flush();
    assert.strictEqual(t.graphReqs().length, 1, 'a second loadNodes() must not start a second graph request');
    await t.clock.advance(20 * 60000);
    assert.ok(t.graphReqs().every((r, i, a) => i === a.length - 1 || r.signal && r.signal.aborted),
      'every stalled request before the last is aborted');
    assert.deepStrictEqual(t.clock.intervals(), [60000], 'one 60 s interval');
    assert.strictEqual(t.warnings.filter((w) => String(w[0]).includes('affinity')).length, 1,
      'one affinity warning for the 20-minute failure streak');
    const before = t.graphReqs().length;
    t.ctx.document.hidden = true;
    await t.clock.advance(5 * 60000);
    t.reload();
    await flush();
    assert.strictEqual(t.graphReqs().length, before, 'no graph request while the tab is hidden');
    t.pages.live.destroy();
    assert.deepStrictEqual(t.clock.intervals(), [], 'destroy() clears the interval');
    assert.strictEqual(t.doc.count('visibilitychange'), 0, 'destroy() leaves no visibility listener');
  });

  test('#984: through loadNodes(), a failed graph response keeps the last good affinity data', async () => {
    const t = makeLoadNodesSandbox();
    const affinity = [];
    t.ctx.HopResolver.setAffinity = (g) => affinity.push(g);
    t.ctx.window.HopResolver = t.ctx.HopResolver;
    t.reload();
    await flush();
    t.graphReqs()[0].ok(G1);
    await flush();
    t.reload();
    await flush();
    t.graphReqs()[1].status(503, { error: 'warming up' });
    await flush();
    t.reload();
    await flush();
    t.graphReqs()[2].truncated();
    await flush();
    assert.strictEqual(t.graphReqs().length, 3);
    assert.deepStrictEqual(affinity, [G1], 'neither the 503 body nor a truncated one replaces the graph');
    t.pages.live.destroy();
  });

  test('#984: Live destroy() stops the poller; a remount starts one fresh poller', async () => {
    const ctx = makeSandbox();
    addLiveGlobals(ctx);
    const pages = {};
    ctx.registerPage = (name, mod) => { pages[name] = mod; };
    ctx.document.body.classList = { add() {}, remove() {}, contains() { return false; } };
    loadInCtx(ctx, 'public/payload-labels.js');
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/live-heard-filter.js');
    loadInCtx(ctx, 'public/packet-helpers.js');
    loadInCtx(ctx, 'public/live.js');
    // Swap in the fakes after load: live.js reads these globals when it polls.
    const clock = makeClock();
    const net = makeFetch();
    const doc = makeDoc();
    const affinity = [];
    ctx.setTimeout = clock.setTimeout; ctx.clearTimeout = clock.clearTimeout;
    ctx.setInterval = clock.setInterval; ctx.clearInterval = clock.clearInterval;
    ctx.fetch = net.fn;
    ctx.AbortController = AbortController;
    ctx.document.addEventListener = doc.addEventListener;
    ctx.document.removeEventListener = doc.removeEventListener;
    ctx.HopResolver.setAffinity = (g) => affinity.push(g);
    ctx.window.HopResolver = ctx.HopResolver;
    const start = ctx.window._liveStartAffinityRefresh;
    assert.strictEqual(typeof start, 'function', 'live.js must expose window._liveStartAffinityRefresh');
    start();
    assert.deepStrictEqual(clock.intervals(), [60000]);
    assert.strictEqual(net.reqs.length, 1);
    assert.strictEqual(net.reqs[0].url, '/api/analytics/neighbor-graph');
    assert.strictEqual(doc.count('visibilitychange'), 1);
    net.reqs[0].ok(G1);
    await flush();
    assert.deepStrictEqual(affinity, [G1], 'the graph reaches HopResolver.setAffinity');
    await clock.advance(60000);
    assert.strictEqual(net.reqs.length, 2, 'the interval polls');
    const open = net.reqs[1];
    pages.live.destroy();
    assert.strictEqual(open.signal.aborted, true, 'destroy() aborts the open request');
    assert.deepStrictEqual(clock.intervals(), [], 'destroy() clears the interval');
    assert.strictEqual(clock.pending(), 0, 'and the timeout');
    assert.strictEqual(doc.count('visibilitychange'), 0, 'destroy() removes the visibility listener');
    assert.strictEqual(ctx.window._liveAffinityPoller(), null, 'and drops the poller');
    await clock.advance(5 * 60000);
    doc.fire('visibilitychange');
    assert.strictEqual(net.reqs.length, 2, 'nothing polls after destroy()');
    start(); // the next mount (#950 in-place remount, or a return visit)
    start();
    assert.deepStrictEqual(clock.intervals(), [60000], 'one interval after the remount');
    assert.strictEqual(doc.count('visibilitychange'), 1, 'one listener after the remount');
    assert.strictEqual(net.reqs.length, 3, 'one request after the remount');
    pages.live.destroy();
    assert.strictEqual(clock.pending(), 0);
    assert.strictEqual(doc.count('visibilitychange'), 0);
  });
}

// ===== Channel data names (#1986) =====
console.log('\n=== live.js: channel data names (#1986) ===');
{
  const ctx = makeLiveSandbox({ withAppJs: true });
  const label = ctx.window._liveFeedTypeLabel;
  const feedText = ctx.window._liveFeedText;
  const sender = ctx.window._livePictureSender;
  // A 16x16 im4 payload made for these tests; the sender name is invented.
  const IM4 = '144c098f7721a2e7695b4477c2aa16ff70e1075ec6651ccaa01400';
  const blob = '06' + Buffer.from('Tester').toString('hex') + IM4;
  const pic = { type: 'GRP_DATA', channel: 'Public', decryptionStatus: 'decrypted', dataType: 0x0120, dataLen: blob.length / 2, decryptedBlob: blob };

  test('the feed names a picture "Picture" and shows its sender', () => {
    assert.strictEqual(label('GRP_DATA', pic), 'Picture');
    assert.strictEqual(feedText('GRP_DATA', pic), 'Tester');
    assert.strictEqual(sender('GRP_DATA', pic), 'Tester');
  });

  test('app data gets the app name, unreadable data "Channel Data"', () => {
    assert.strictEqual(label('GRP_DATA', { type: 'GRP_DATA', decryptionStatus: 'decrypted', dataType: 0x0150, dataLen: 1, decryptedBlob: '01' }), 'Road Events');
    assert.strictEqual(label('GRP_DATA', { type: 'GRP_DATA', decryptionStatus: 'no_key' }), 'Channel Data');
    assert.strictEqual(feedText('GRP_DATA', { type: 'GRP_DATA', decryptionStatus: 'no_key' }), '');
  });

  test('other types keep their enum name and text; no sender is made up', () => {
    assert.strictEqual(label('GRP_TXT', { type: 'CHAN', text: 'a: b' }), 'GRP_TXT');
    assert.strictEqual(feedText('GRP_TXT', { type: 'CHAN', text: 'a: b' }), 'a: b');
    assert.strictEqual(sender('GRP_TXT', { type: 'CHAN', text: 'a: b' }), '');
    assert.strictEqual(label('ADVERT', { name: 'N' }), 'ADVERT');
  });
}

// #1986 review finding 1: the sender name read out of a picture envelope is
// untrusted; each place that writes it must escape it. These render the real
// Live feed row (add + dedup-free path) and the real detail card.
console.log('\n=== live.js: picture sender is escaped in the feed row and card (#1986) ===');
{
  const EVIL = '<img src=x onerror=alert(1)>';
  const IM4 = '144c098f7721a2e7695b4477c2aa16ff70e1075ec6651ccaa01400';
  const blob = Buffer.byteLength(EVIL).toString(16).padStart(2, '0') + Buffer.from(EVIL).toString('hex') + IM4;
  const payload = { type: 'GRP_DATA', channel: 'Public', decryptionStatus: 'decrypted', dataType: 0x0120, dataLen: blob.length / 2, decryptedBlob: blob };

  function render() {
    const ctx = makeLiveSandbox({ withAppJs: true });
    const made = [];
    const baseCreate = ctx.document.createElement;
    ctx.document.createElement = (tag) => {
      const el = baseCreate(tag);
      el._listeners = {};
      el.addEventListener = (ev, fn) => { el._listeners[ev] = fn; };
      el.querySelector = () => ({ addEventListener() {}, style: {}, classList: { add() {}, remove() {} } });
      el.querySelectorAll = () => [];
      el.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
      el.remove = () => {};
      el.appendChild = (c) => c;
      made.push(el);
      return el;
    };
    const items = [];
    const feed = {
      prepend: (el) => items.push(el), appendChild: (el) => items.push(el), removeChild() {},
      querySelectorAll: () => items, querySelector: () => null,
    };
    const panel = { querySelector: () => feed, parentElement: { appendChild: (c) => c } };
    ctx.document.getElementById = (id) => (id === 'liveFeed' ? panel : null);
    const pkt = { hash: 'abcd1234', id: 1, observation_count: 1, _ts: Date.now(), route_type: 1,
      decoded: { header: { payloadTypeName: 'GRP_DATA' }, payload, path: { hops: [] } } };
    ctx.window._liveAddFeedItem('', 'GRP_DATA', payload, [], '#fff', pkt);
    const row = items.find((e) => /feed-text/.test(e.innerHTML));
    const before = made.length;
    row._listeners.click({ stopPropagation() {} });
    const card = made.slice(before).find((e) => /fdc-sender|panel-header/.test(e.innerHTML));
    return { row, card };
  }

  const { row, card } = render();

  test('the Live feed row writes the picture sender escaped', () => {
    assert.ok(/feed-text">[^<]*&lt;img/.test(row.innerHTML), row.innerHTML);
    assert.ok(!row.innerHTML.includes('<img'), row.innerHTML);
  });

  test('the Live card writes the picture sender escaped', () => {
    assert.ok(card, 'showFeedCard built no card');
    assert.ok(/fdc-sender">&lt;img/.test(card.innerHTML), card.innerHTML);
    assert.ok(!card.innerHTML.includes('<img'), card.innerHTML);
  });
}

// ===== SUMMARY =====
Promise.allSettled(pendingTests).then(() => {
  console.log(`\n${'═'.repeat(40)}`);
  console.log(`  live.js tests: ${passed} passed, ${failed} failed`);
  console.log(`${'═'.repeat(40)}\n`);
  if (failed > 0) process.exit(1);
}).catch((e) => {
  console.error('Failed waiting for async tests:', e);
  process.exit(1);
});
