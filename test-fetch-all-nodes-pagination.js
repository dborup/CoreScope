/* Regression test for the /api/nodes per-request row cap (#1606 class).
 *
 * Bug: /api/nodes clamps ?limit to listLimits.nodesMax (default 2000;
 * originally a hard 500 in PR #1540, raised/made configurable in #1589) and
 * orders by last_seen DESC. Every node-list consumer (map.js, live.js,
 * analytics.js, packets.js, area-map.html) issued a single ?limit=N fetch and
 * trusted the response as the full set, so a mesh with more nodes than the cap
 * silently saw only the top rows. A repeater that relays constantly but last
 * self-advertised hours ago fell outside that window and vanished from the
 * map/live view even though it was plainly alive.
 *
 * Fix: a shared app.js `fetchAllNodes()` helper pages through /api/nodes (fixed
 * client page size, well under the server cap) until a short page, deduping by
 * public_key, and caps the result at safetyCap. This test drives the REAL
 * api()+fetchAllNodes against a mocked fetch using a 500-per-page fixture (the
 * client page size) past which a node is hidden, plus the server's unreliable
 * per-page `total`. Pre-fix consumers saw one page; the helper surfaces all.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      pending.push(out.then(() => { passed++; console.log('  ✅ ' + name); })
        .catch(e => { failed++; console.log('  ❌ ' + name + ': ' + e.message); }));
      return;
    }
    passed++; console.log('  ✅ ' + name);
  } catch (e) {
    failed++; console.log('  ❌ ' + name + ': ' + e.message);
  }
}

function makeSandbox() {
  const ctx = {
    window: {},
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
      head: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    console, Date, Infinity, Math, Array, Object, String, Number, JSON, RegExp, Error, TypeError,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: () => {}, clearTimeout: () => {}, setInterval: () => {}, clearInterval: () => {},
    performance: { now: () => Date.now() },
    localStorage: (() => { const s = {}; return { getItem: k => s[k] || null, setItem: (k, v) => { s[k] = String(v); }, removeItem: k => { delete s[k]; } }; })(),
    location: { hash: '' },
    CustomEvent: class CustomEvent {},
    Map, Set, Promise, URLSearchParams,
    addEventListener: () => {}, dispatchEvent: () => {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
  };
  ctx.window.addEventListener = () => {};
  ctx.window.dispatchEvent = () => {};
  vm.createContext(ctx);
  return ctx;
}

function loadInCtx(ctx, file) {
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
}

// A fetch mock that mirrors the real /api/nodes: clamps ?limit to `cap`,
// honors ?offset, and returns the same kind of unreliable `total` the server
// emits (clamped to the page size). `extraDup` injects one duplicate
// public_key straddling a page boundary to exercise dedup.
function makeNodesFetch(total, cap, opts = {}) {
  const calls = [];
  const fixture = [];
  for (let i = 0; i < total; i++) fixture.push({ public_key: 'pk' + i, name: 'N' + i });
  // Optionally repeat the last row of page 1 as the first row of page 2.
  if (opts.dupAtBoundary) fixture[cap] = fixture[cap - 1];
  return {
    calls,
    fetch: (url) => {
      calls.push(url);
      const qs = url.split('?')[1] || '';
      const p = new URLSearchParams(qs);
      const limit = Math.min(parseInt(p.get('limit') || '50', 10), cap);
      const offset = parseInt(p.get('offset') || '0', 10);
      const page = fixture.slice(offset, offset + limit);
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ nodes: page, counts: { repeaters: total }, total: page.length }),
      });
    },
  };
}

console.log('\n=== fetchAllNodes: pagination past the 500-row cap ===');

test('surfaces ALL nodes past the 500 server cap (1200 > 500)', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  const m = makeNodesFetch(1200, 500);
  ctx.fetch = m.fetch;
  const out = await ctx.fetchAllNodes('');
  assert.strictEqual(out.nodes.length, 1200, 'expected all 1200 nodes, got ' + out.nodes.length);
  assert.strictEqual(out.total, 1200, 'total must be the real deduped count, not the clamped per-page total');
  assert.strictEqual(m.calls.length, 3, 'expected 3 pages (500+500+200), got ' + m.calls.length);
  assert.strictEqual(out.truncated, false, 'a short final page means the population is complete, not truncated');
});

test('stops on a short page rather than the unreliable server total', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  // Exactly 1000 → pages 500, 500, then a 0-length page stops the loop.
  const m = makeNodesFetch(1000, 500);
  ctx.fetch = m.fetch;
  const out = await ctx.fetchAllNodes('');
  assert.strictEqual(out.nodes.length, 1000);
  assert.strictEqual(m.calls.length, 3, 'expected one extra empty page after two full pages');
  assert.strictEqual(out.truncated, false, 'a trailing empty page means the population is complete, not truncated');
});

test('dedups a public_key repeated across a page boundary', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  const m = makeNodesFetch(1200, 500, { dupAtBoundary: true });
  ctx.fetch = m.fetch;
  const out = await ctx.fetchAllNodes('');
  const keys = out.nodes.map(n => n.public_key);
  assert.strictEqual(new Set(keys).size, keys.length, 'result must contain no duplicate public_key');
});

test('passes counts from the first page through', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  const m = makeNodesFetch(600, 500);
  ctx.fetch = m.fetch;
  const out = await ctx.fetchAllNodes('');
  assert.strictEqual(out.counts.repeaters, 600);
});

test('appends extraQuery verbatim and caps at a 500-aligned safetyCap', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  const m = makeNodesFetch(5000, 500);
  ctx.fetch = m.fetch;
  const out = await ctx.fetchAllNodes('&lastHeard=30d&area=BE', { safetyCap: 1000 });
  // safetyCap=1000 → offsets 0 and 500 → exactly 1000 nodes (tightened so an
  // off-by-pageSize regression is caught here, not in production).
  assert.strictEqual(out.nodes.length, 1000, 'expected exactly 1000 nodes, got ' + out.nodes.length);
  assert.ok(m.calls[0].indexOf('&lastHeard=30d&area=BE') !== -1, 'extraQuery must be appended to the request');
  assert.ok(m.calls[0].indexOf('limit=500') !== -1 && m.calls[0].indexOf('offset=0') !== -1, 'first page must request limit/offset');
});

test('safetyCap is a hard node-count ceiling (no pageSize overshoot)', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  const m = makeNodesFetch(5000, 500);
  ctx.fetch = m.fetch;
  // safetyCap=800 is NOT a multiple of pageSize: the loop fetches offsets 0 and
  // 500 (1000 rows) but the result must be sliced back to exactly 800 — this is
  // the live.js LIVE_MAP_MAX_NODES ceiling that previously overshot.
  const out = await ctx.fetchAllNodes('', { safetyCap: 800 });
  assert.strictEqual(out.nodes.length, 800, 'safetyCap must cap returned nodes exactly, got ' + out.nodes.length);
  assert.strictEqual(out.total, 800, 'total must equal the capped count');
  assert.strictEqual(out.truncated, true, 'the real 5000-node population exceeds the 800 safetyCap, so the result must say so');
});

// #560 follow-up: a caller presenting `nodes` as the complete filtered
// population (analytics.js's Role Breakdown) must be able to tell when it
// is not — see the two `truncated` assertions above for the "complete"
// cases. This covers the two ways `truncated` must come back true.
test('truncated is true when the page loop hits safetyCap without ever seeing a short page', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  // 10000 nodes, safetyCap=1000, pageSize=500: every fetched page (0, 500)
  // is a full 500-row page, so the loop never learns the real population is
  // far larger than what it returned.
  const m = makeNodesFetch(10000, 500);
  ctx.fetch = m.fetch;
  const out = await ctx.fetchAllNodes('', { safetyCap: 1000 });
  assert.strictEqual(out.nodes.length, 1000);
  assert.strictEqual(out.truncated, true, 'every page fetched was full, so more rows may exist beyond safetyCap');
});

test('truncated is false when the real population exactly fits under safetyCap', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  // 1000 nodes, safetyCap well above it: the loop sees a short (0-length)
  // page before ever approaching the cap, so the population is complete.
  const m = makeNodesFetch(1000, 500);
  ctx.fetch = m.fetch;
  const out = await ctx.fetchAllNodes('', { safetyCap: 10000 });
  assert.strictEqual(out.nodes.length, 1000);
  assert.strictEqual(out.truncated, false, 'a short page was seen well under safetyCap, so the population is complete');
});

test('rows missing public_key are NOT collapsed into one', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  // Two distinct rows both lacking public_key must survive as two entries.
  ctx.fetch = () => Promise.resolve({
    ok: true,
    json: () => Promise.resolve({ nodes: [{ name: 'A' }, { name: 'B' }, { public_key: 'pk1', name: 'C' }] }),
  });
  const out = await ctx.fetchAllNodes('');
  assert.strictEqual(out.nodes.length, 3, 'falsy-key rows must not collapse, got ' + out.nodes.length);
});

test('empty result → exactly one request, zero nodes', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  let calls = 0;
  ctx.fetch = () => { calls++; return Promise.resolve({ ok: true, json: () => Promise.resolve({ nodes: [], counts: {}, total: 0 }) }); };
  const out = await ctx.fetchAllNodes('');
  assert.strictEqual(out.nodes.length, 0);
  assert.strictEqual(calls, 1, 'a 0-length first page must stop after one request, got ' + calls);
});

test('handles a bare-array /api/nodes response shape', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  ctx.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve([{ public_key: 'a' }, { public_key: 'b' }]) });
  const out = await ctx.fetchAllNodes('');
  assert.strictEqual(out.nodes.length, 2, 'bare-array body must be accepted');
});

// ===== #1057: a filtered response's nextOffset is a DB-row cursor =====
// A mock of the real filtered /api/nodes: `fixture` is the DB in order,
// `keep` the post-filter. Like handleNodes, it scans DB rows from ?offset
// until it has `limit` members (or the DB ends) and answers with nextOffset
// = the DB row after the last one it looked at. `withCursor:false` models
// a pre-#1057 server (no nextOffset).
function makeFilteredFetch(dbRows, keep, { withCursor = true, cap = Infinity } = {}) {
  const fixture = [];
  for (let i = 0; i < dbRows; i++) fixture.push({ public_key: 'pk' + i, name: 'N' + i });
  const calls = [];
  let bytes = 0;
  return {
    calls,
    get bytes() { return bytes; },
    fetch: (url) => {
      calls.push(url);
      const p = new URLSearchParams(url.split('?')[1] || '');
      const limit = Math.min(cap, parseInt(p.get('limit'), 10));
      let i = parseInt(p.get('offset') || '0', 10);
      const nodes = [];
      while (i < fixture.length && nodes.length < limit) {
        if (keep(i)) nodes.push(fixture[i]);
        i++;
      }
      const body = withCursor ? { nodes, total: nodes.length, counts: {}, nextOffset: i } : { nodes, total: nodes.length, counts: {} };
      if (Number.isFinite(cap)) body.limit = limit;
      bytes += JSON.stringify(body).length;
      return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
    },
  };
}

// 1,892 members spread over 10,200 DB rows (the #1055 M0 Midtjylland case).
const MEMBERS_1057 = 1892, ROWS_1057 = 10200;
const keep1057 = i => (i * MEMBERS_1057) % ROWS_1057 < MEMBERS_1057;

test('#1057 filtered set > one page: each member once, in ceil(n/pageSize) requests', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  let want = 0;
  for (let i = 0; i < ROWS_1057; i++) if (keep1057(i)) want++;
  const m = makeFilteredFetch(ROWS_1057, keep1057);
  const rows = [];
  ctx.fetch = (u) => m.fetch(u).then(r => ({ ok: r.ok, json: () => r.json().then(b => { rows.push.apply(rows, b.nodes); return b; }) }));
  const out = await ctx.fetchAllNodes('&area=MID');
  assert.strictEqual(out.nodes.length, want, 'every member, got ' + out.nodes.length + ' of ' + want);
  assert.strictEqual(rows.length, want, 'no member downloaded twice: ' + rows.length + ' rows for ' + want + ' members');
  assert.strictEqual(m.calls.length, Math.ceil(want / 500), 'requests: ' + m.calls.length);
  assert.strictEqual(out.truncated, false);
  // Second request starts where the server said, not at 500.
  assert.ok(!/offset=500\b/.test(m.calls[1]), 'second request followed nextOffset: ' + m.calls[1]);
});

test('#1229 follows a server-clamped full page to the older repeater', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  const m = makeFilteredFetch(12, i => i % 2 === 0, { cap: 4 });
  ctx.fetch = m.fetch;
  const out = await ctx.fetchAllNodes('&role=repeater&geoFilter=0');
  assert.deepStrictEqual(Array.from(out.nodes, n => n.public_key), ['pk0', 'pk2', 'pk4', 'pk6', 'pk8', 'pk10']);
  assert.deepStrictEqual(m.calls.map(u => new URLSearchParams(u.split('?')[1]).get('offset')), ['0', '7']);
  assert.strictEqual(out.truncated, false);
});

test('#1057 a server without nextOffset still pages by pageSize (old contract)', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  const m = makeFilteredFetch(1200, () => true, { withCursor: false });
  ctx.fetch = m.fetch;
  const out = await ctx.fetchAllNodes('');
  assert.strictEqual(out.nodes.length, 1200);
  assert.deepStrictEqual(m.calls.map(u => new URLSearchParams(u.split('?')[1]).get('offset')), ['0', '500', '1000']);
});

test('#1057 a nextOffset that does not advance falls back to offset+pageSize (no loop)', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  const calls = [];
  ctx.fetch = (u) => {
    calls.push(u);
    const off = parseInt(new URLSearchParams(u.split('?')[1]).get('offset'), 10);
    const nodes = off < 1000 ? Array.from({ length: 500 }, (_, i) => ({ public_key: 'k' + (off + i) })) : [];
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ nodes, nextOffset: 0 }) });
  };
  const out = await ctx.fetchAllNodes('');
  assert.strictEqual(out.nodes.length, 1000);
  assert.strictEqual(calls.length, 3);
});

test('#1057 safetyCap bounds members, not DB rows: a sparse filter still fills it', async () => {
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  // Members are every 10th row, so the cursor passes 1000 DB rows after
  // one page; the cap of 1000 must still allow the second page.
  const m = makeFilteredFetch(30000, i => i % 10 === 0);
  ctx.fetch = m.fetch;
  const out = await ctx.fetchAllNodes('&area=X', { safetyCap: 1000 });
  assert.strictEqual(out.nodes.length, 1000);
  assert.strictEqual(m.calls.length, 2);
});

test('#1057 perf: 1,892 members / 10,200 rows — requests and bytes vs the old client loop', async () => {
  // Old loop, reproduced against the same mock: offset += pageSize.
  const old = makeFilteredFetch(ROWS_1057, keep1057, { withCursor: false });
  let oldRows = 0;
  for (let off = 0; off < 10000; off += 500) {
    const b = await old.fetch(`/api/nodes?limit=500&offset=${off}`).then(r => r.json());
    oldRows += b.nodes.length;
    if (b.nodes.length < 500) break;
  }
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/app.js');
  const m = makeFilteredFetch(ROWS_1057, keep1057);
  ctx.fetch = m.fetch;
  const t0 = Date.now();
  const out = await ctx.fetchAllNodes('&area=MID');
  console.log(`     old: ${old.calls.length} requests, ${oldRows} rows, ${old.bytes} B; new: ${m.calls.length} requests, ${out.nodes.length} rows, ${m.bytes} B, ${Date.now() - t0} ms`);
  assert.ok(m.calls.length < old.calls.length && m.bytes < old.bytes);
});

// ===== area-map.html inline fetchAllNodesPaged (separate impl, can't import app.js) =====
// area-map.html is embeddable cross-origin, so it carries its own copy of the
// loop. Extract that function from the HTML and exercise the SAME behaviors plus
// its distinct error contract (throws on a non-OK page rather than returning a
// silent partial). Keeping this test next to the helper's prevents the two
// copies from drifting unnoticed.
function loadAreaMapHelper(fetchImpl) {
  const html = fs.readFileSync('public/area-map.html', 'utf8');
  const start = html.indexOf('async function fetchAllNodesPaged');
  assert(start !== -1, 'fetchAllNodesPaged not found in area-map.html');
  let depth = 0, end = -1;
  for (let i = html.indexOf('{', start); i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  const src = html.slice(start, end);
  // Provide fetch + baseUrl as closure params (the function references both).
  return new Function('fetch', 'baseUrl', src + '\nreturn fetchAllNodesPaged;')(fetchImpl, 'http://host');
}

test('area-map inline helper paginates past the cap and dedups', async () => {
  const m = makeNodesFetch(1200, 500, { dupAtBoundary: true });
  const fetchAllNodesPaged = loadAreaMapHelper(m.fetch);
  const list = await fetchAllNodesPaged('');
  const keys = list.map(n => n.public_key);
  assert.strictEqual(new Set(keys).size, keys.length, 'no duplicate public_key');
  assert.ok(list.length >= 1199, 'expected ~1200 nodes past the cap, got ' + list.length);
});

test('area-map inline helper throws on a non-OK page (no silent partial)', async () => {
  const fixture500 = [];
  for (let i = 0; i < 500; i++) fixture500.push({ public_key: 'q' + i });
  const fetchImpl = (url) => {
    const off = parseInt(new URLSearchParams(url.split('?')[1] || '').get('offset') || '0', 10);
    if (off === 0) return Promise.resolve({ ok: true, json: () => Promise.resolve({ nodes: fixture500 }) });
    return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
  };
  const fetchAllNodesPaged = loadAreaMapHelper(fetchImpl);
  let threw = false;
  try { await fetchAllNodesPaged(''); } catch (_) { threw = true; }
  assert.ok(threw, 'a non-OK page must reject, not return a truncated complete-looking list');
});

test('#1057 area-map inline helper follows nextOffset: each member once', async () => {
  const m = makeFilteredFetch(ROWS_1057, keep1057);
  const rows = [];
  const fetchAllNodesPaged = loadAreaMapHelper(u => m.fetch(u).then(r => ({ ok: true, json: () => r.json().then(b => { rows.push.apply(rows, b.nodes); return b; }) })));
  const list = await fetchAllNodesPaged('&area=MID');
  assert.strictEqual(rows.length, list.length, rows.length + ' rows downloaded for ' + list.length + ' members');
  assert.strictEqual(m.calls.length, Math.ceil(list.length / 500));
});

(async () => {
  await Promise.all(pending);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
