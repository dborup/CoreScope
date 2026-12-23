#!/usr/bin/env node
/* Unit tests for the admin console's view kit (admin-console/data.js).
 *
 * The console reads MeshView's public data through its own listener (the
 * data door) and shows it as text only: its CSP requires Trusted
 * Types and allows no HTML sink. The kit is the reader (a page cache, one
 * request per path at a time, a 401 handed to the sign-out), the
 * formatters (time ago, SNR, battery, role) and DOM builders that set text
 * only. Pure checks first, then the reader with a fake API, then the
 * builders on a fake document.
 */
'use strict';

const assert = require('assert');
const DA = require('./admin-console/data.js');
const { fakeWin, fakeApi, deferred, settle } = require('./tests/admin-console-fakes.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const EVIL = '<img src=x onerror=alert(1)>';
const PK = 'ab'.repeat(32);
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);

// --- the formatters ---

test('timeMs: an ISO time, seconds or milliseconds, as ms; anything else null', () => {
  assert.strictEqual(DA.timeMs('2026-12-10T11:02:25Z'), Date.UTC(2026, 11, 10, 11, 2, 25));
  assert.strictEqual(DA.timeMs('2026-12-10T11:02:25.500Z'), Date.UTC(2026, 11, 10, 11, 2, 25, 500));
  assert.strictEqual(DA.timeMs(1796900000), 1796900000 * 1000, 'seconds');
  assert.strictEqual(DA.timeMs('1796900000'), 1796900000 * 1000, 'seconds as a string');
  assert.strictEqual(DA.timeMs(1796900000123), 1796900000123, 'ms');
  for (const v of [null, undefined, '', ' ', 'soon', NaN, Infinity, -5, 0, true, {}, [], '2026-13-45']) {
    assert.strictEqual(DA.timeMs(v), null, JSON.stringify(v));
  }
});

test('agoText: seconds, minutes, hours, days; a little ahead is just now; unknown otherwise', () => {
  const at = (s) => DA.agoText(NOW - s * 1000, NOW);
  assert.strictEqual(at(0), 'just now');
  assert.strictEqual(at(4), 'just now');
  assert.strictEqual(at(5), '5 s ago');
  assert.strictEqual(at(59), '59 s ago');
  assert.strictEqual(at(60), '1 min ago');
  assert.strictEqual(at(59 * 60 + 59), '59 min ago');
  assert.strictEqual(at(3600), '1 h ago');
  assert.strictEqual(at(47 * 3600 + 3599), '47 h ago');
  assert.strictEqual(at(48 * 3600), '2 days ago');
  assert.strictEqual(at(400 * 86400), '400 days ago');
  assert.strictEqual(at(-60), 'just now', 'the browser\'s clock a minute behind');
  assert.strictEqual(at(-61), 'time unknown', 'further ahead is not believed');
  for (const v of [null, undefined, NaN, 'x']) assert.strictEqual(DA.agoText(v, NOW), 'time unknown', String(v));
  assert.strictEqual(DA.agoText(NOW - 5000, null), 'time unknown');
});

test('clockText: a time as hours, minutes and seconds on this device\'s clock; empty for no time', () => {
  const at = new Date(NOW);
  const p2 = (n) => String(n).padStart(2, '0');
  assert.strictEqual(DA.clockText(NOW), p2(at.getHours()) + ':' + p2(at.getMinutes()) + ':' + p2(at.getSeconds()));
  assert.strictEqual(DA.clockText(new Date(2026, 0, 2, 3, 4, 5).getTime()), '03:04:05');
  assert.strictEqual(DA.clockText(new Date(2026, 0, 2, 23, 59, 50).getTime()), '23:59:50');
  assert.strictEqual(DA.clockText(new Date(2026, 0, 2, 10, 10, 10).getTime()), '10:10:10');
  assert.strictEqual(DA.clockText(new Date(2026, 0, 2, 9, 9, 9).getTime()), '09:09:09');
  for (const v of [null, undefined, 'x', NaN, Infinity]) assert.strictEqual(DA.clockText(v), '', String(v));
});

test('snrText: one decimal and dB, from a number or a numeric string; a dash otherwise', () => {
  assert.strictEqual(DA.snrText(11.8), '11.8 dB');
  assert.strictEqual(DA.snrText(13.75), '13.8 dB');
  assert.strictEqual(DA.snrText('-7.5'), '-7.5 dB');
  assert.strictEqual(DA.snrText(0), '0.0 dB');
  for (const v of [null, undefined, '', 'x', NaN, Infinity, {}]) assert.strictEqual(DA.snrText(v), '—', JSON.stringify(v));
});

test('batteryText: millivolts as volts with two decimals; a dash for none', () => {
  assert.strictEqual(DA.batteryText(3950), '3.95 V');
  assert.strictEqual(DA.batteryText('4200'), '4.20 V');
  for (const v of [null, undefined, '', 0, -1, 'x', NaN, 70000]) assert.strictEqual(DA.batteryText(v), '—', JSON.stringify(v));
});

test('roleText: the roles MeshView knows, in words; anything else is unknown', () => {
  const cases = [['repeater', 'Repeater'], [' Repeater ', 'Repeater'], ['companion', 'Companion'], ['room', 'Room server'],
    ['room_server', 'Room server'], ['sensor', 'Sensor'], ['', 'Unknown role'], [null, 'Unknown role'], [EVIL, 'Unknown role']];
  for (const [r, want] of cases) assert.strictEqual(DA.roleText(r), want, String(r));
});

test('pubKeyOk: 64 hex digits, either case', () => {
  assert.ok(DA.pubKeyOk(PK) && DA.pubKeyOk(PK.toUpperCase()));
  for (const v of [PK.slice(1), PK + 'a', 'g'.repeat(64), '', null, 7, PK + '\n']) assert.ok(!DA.pubKeyOk(v), String(v));
});

// --- the reader ---

function reader(routes, opts) {
  const api = fakeApi(routes);
  let now = NOW;
  const out = { signedOut: 0 };
  out.r = DA.createReader(Object.assign({ api, now: () => now, onSignedOut: () => { out.signedOut++; } }, opts || {}));
  out.api = api;
  out.tick = (ms) => { now += ms; };
  return out;
}

test('read: a GET through the console\'s API; the answer\'s status and data', async () => {
  const t = reader({ ['GET /api/nodes/' + PK]: { status: 200, data: { public_key: PK } } });
  assert.deepStrictEqual(await t.r.read('/api/nodes/' + PK), { status: 200, data: { public_key: PK } });
  assert.deepStrictEqual(t.api.calls, [{ method: 'GET', path: '/api/nodes/' + PK, body: undefined }]);
});

test('read: only a path under /api/ on the console\'s own origin; nothing is sent for another', async () => {
  const t = reader({});
  for (const p of ['/nodes', 'api/nodes', '/x/api/nodes', 'evil/api/nodes', '//evil.example/api/nodes', 'https://evil.example/api/nodes', '/api/../x', '/api/nodes/./x',
    '/api//x', '/api/a\\b', '/api/a b', '', null, 7]) {
    await assert.rejects(t.r.read(p), /not a path the console reads/, String(p));
  }
  assert.strictEqual(t.api.calls.length, 0);
  assert.strictEqual((await t.r.read('/api/nodes?limit=5&role=repeater')).status, 404, 'a query is fine');
});

test('read: a 200 is kept for the page for cacheMs; later it is read again', async () => {
  const t = reader({ 'GET /api/stats': { status: 200, data: { n: 1 } } }, { cacheMs: 30000 });
  await t.r.read('/api/stats');
  t.tick(29999);
  await t.r.read('/api/stats');
  assert.strictEqual(t.api.calls.length, 1, 'kept');
  t.tick(1);
  await t.r.read('/api/stats');
  assert.strictEqual(t.api.calls.length, 2, 'read again after 30 s');
});

test('read: the same path asked for twice at once is one request', async () => {
  const d = deferred();
  const t = reader({ 'GET /api/stats': () => d.p });
  const a = t.r.read('/api/stats'), b = t.r.read('/api/stats');
  d.resolve({ status: 200, data: { n: 1 } });
  assert.deepStrictEqual(await Promise.all([a, b]), [{ status: 200, data: { n: 1 } }, { status: 200, data: { n: 1 } }]);
  assert.strictEqual(t.api.calls.length, 1);
});

test('read: an error is not kept, so the next read asks again', async () => {
  let code = 502;
  const t = reader({ 'GET /api/stats': () => ({ status: code, data: { error: 'x' } }) });
  assert.strictEqual((await t.r.read('/api/stats')).status, 502);
  code = 200;
  assert.strictEqual((await t.r.read('/api/stats')).status, 200);
  assert.strictEqual(t.api.calls.length, 2);
});

test('read: a 401 hands over to the sign-out, once per answer, and is not kept', async () => {
  const t = reader({ 'GET /api/stats': { status: 401, data: { error: 'not signed in to the admin console' } } });
  assert.strictEqual((await t.r.read('/api/stats')).status, 401);
  assert.strictEqual(t.signedOut, 1);
  await t.r.read('/api/stats');
  assert.deepStrictEqual([t.signedOut, t.api.calls.length], [2, 2]);
});

test('read: CoreScope unreachable is status 0, not kept, and no sign-out', async () => {
  let fail = true;
  const t = reader({ 'GET /api/stats': () => { if (fail) throw new TypeError('Failed to fetch'); return { status: 200, data: {} }; } });
  assert.deepStrictEqual(await t.r.read('/api/stats'), { status: 0, data: null });
  fail = false;
  assert.strictEqual((await t.r.read('/api/stats')).status, 200);
  assert.strictEqual(t.signedOut, 0);
});

test('read: the cache holds at most maxEntries paths, dropping the oldest', async () => {
  const routes = {};
  for (let i = 0; i < 5; i++) routes['GET /api/n/' + i] = { status: 200, data: { i } };
  const t = reader(routes, { maxEntries: 3 });
  for (let i = 0; i < 5; i++) await t.r.read('/api/n/' + i);
  assert.strictEqual(t.r.size(), 3);
  await t.r.read('/api/n/4');
  await t.r.read('/api/n/0');
  assert.strictEqual(t.api.calls.length, 6, 'the newest kept, the oldest read again');
});

test('clear: every kept answer is dropped, so Refresh reads anew', async () => {
  const t = reader({ 'GET /api/stats': { status: 200, data: {} } });
  await t.r.read('/api/stats');
  t.r.clear();
  assert.strictEqual(t.r.size(), 0);
  await t.r.read('/api/stats');
  assert.strictEqual(t.api.calls.length, 2);
});

test('createReader: the defaults are 30 s and 64 paths', () => {
  assert.deepStrictEqual([DA.CACHE_MS, DA.MAX_ENTRIES], [30000, 64]);
});

// --- the builders ---

const noHtml = (el) => {
  assert.ok(!('innerHTML' in el) && !('outerHTML' in el), 'no HTML sink used');
  (el.children || []).forEach(noHtml);
};

test('text: the value as text, a dash for none; node text stays text', () => {
  const doc = fakeWin().document;
  const a = DA.text(doc, 'span', EVIL, 'console-data-name');
  assert.deepStrictEqual([a.tag, a.textContent, a.className], ['span', EVIL, 'console-data-name']);
  assert.strictEqual(DA.text(doc, 'p', null).textContent, '—');
  assert.strictEqual(DA.text(doc, 'p', '').textContent, '—');
  assert.strictEqual(DA.text(doc, 'p', 0).textContent, '0');
  noHtml(a);
});

test('details: a dl of dt and dd; a value may be an element; empty values a dash', () => {
  const doc = fakeWin().document;
  const link = DA.text(doc, 'span', 'kept');
  const dl = DA.details(doc, [['Name', EVIL], ['Role', null], ['Link', link]]);
  assert.strictEqual(dl.tag, 'dl');
  assert.deepStrictEqual(dl.children.map((c) => [c.tag, c.textContent]), [['dt', 'Name'], ['dd', EVIL], ['dt', 'Role'], ['dd', '—'], ['dt', 'Link'], ['dd', '']]);
  assert.strictEqual(dl.children[5].children[0], link, 'the element itself, not its text');
  noHtml(dl);
});

test('table: a header row and a row per item; cells as text or elements', () => {
  const doc = fakeWin().document;
  const el = DA.text(doc, 'span', 'x');
  const t = DA.table(doc, ['Name', 'SNR'], [[EVIL, '11.8 dB'], [el, null]], 'console-data-neighbours');
  assert.deepStrictEqual([t.tag, t.className], ['table', 'console-data-neighbours']);
  const [thead, tbody] = t.children;
  assert.deepStrictEqual(thead.children[0].children.map((c) => [c.tag, c.textContent, c.getAttribute('scope')]), [['th', 'Name', 'col'], ['th', 'SNR', 'col']]);
  assert.deepStrictEqual(tbody.children.map((r) => r.children.map((c) => c.tag)), [['td', 'td'], ['td', 'td']]);
  assert.deepStrictEqual(tbody.children[0].children.map((c) => c.textContent), [EVIL, '11.8 dB']);
  assert.strictEqual(tbody.children[1].children[0].children[0], el);
  assert.strictEqual(tbody.children[1].children[1].textContent, '—');
  noHtml(t);
});

test('table: no rows is a header and an empty body', () => {
  const t = DA.table(fakeWin().document, ['Name'], []);
  assert.strictEqual(t.children[1].children.length, 0);
});

test('meshViewLink: a link to the node in MeshView, a new tab with no opener or referrer', () => {
  const doc = fakeWin().document;
  const a = DA.meshViewLink(doc, 'https://meshview.dk', PK.toUpperCase(), 'Open in MeshView');
  assert.strictEqual(a.tag, 'a');
  assert.deepStrictEqual(a.attrs, { href: 'https://meshview.dk/#/nodes/' + PK, target: '_blank', rel: 'noopener noreferrer' });
  assert.strictEqual(a.textContent, 'Open in MeshView');
  assert.strictEqual(DA.meshViewLink(doc, 'http://main.localhost:14121', PK, 'x').attrs.href, 'http://main.localhost:14121/#/nodes/' + PK);
});

test('meshViewLink: only a plain http(s) origin and a checked key; else no link', () => {
  const doc = fakeWin().document;
  for (const base of ['javascript:alert(1)', 'https://meshview.dk/', 'https://meshview.dk/x', 'https://u@meshview.dk', 'https://meshview.dk?x',
    'https://meshview.dk#x', 'ftp://meshview.dk', '//meshview.dk', 'https://MESHVIEW.dk', 'https://Meshview.dk', 'https://meshview.dk:99999', 'https://mesh view.dk', '', null]) {
    assert.strictEqual(DA.meshViewLink(doc, base, PK, 'x'), null, String(base));
  }
  for (const pk of [PK.slice(2), EVIL, null, PK + '/../x']) assert.strictEqual(DA.meshViewLink(doc, 'https://meshview.dk', pk, 'x'), null, String(pk));
});

test('packetLink: a packet\'s page in MeshView by its hash, a new tab with no opener or referrer; else no link', () => {
  const doc = fakeWin().document;
  const a = DA.packetLink(doc, 'https://meshview.dk', 'A1B2C3D4E5F60718', 'ADVERT');
  assert.strictEqual(a.tag, 'a');
  assert.deepStrictEqual(a.attrs, { href: 'https://meshview.dk/#/packets/a1b2c3d4e5f60718', target: '_blank', rel: 'noopener noreferrer' });
  assert.strictEqual(a.textContent, 'ADVERT');
  for (const h of ['a1b2c3d4e5f6071', 'a1b2c3d4e5f607189', 'a1b2c3d4e5f6071g', 'a1b2c3d4/../x', EVIL, '', null, 7]) {
    assert.strictEqual(DA.packetLink(doc, 'https://meshview.dk', h, 'x'), null, String(h));
  }
  for (const base of ['javascript:alert(1)', 'https://meshview.dk/', '', null]) {
    assert.strictEqual(DA.packetLink(doc, base, 'a1b2c3d4e5f60718', 'x'), null, String(base));
  }
});

test('meshViewHref: the node\'s page, MeshView\'s front page for \'\', else nothing', () => {
  assert.strictEqual(DA.meshViewHref('https://meshview.dk', PK.toUpperCase()), 'https://meshview.dk/#/nodes/' + PK);
  assert.strictEqual(DA.meshViewHref('https://meshview.dk', ''), 'https://meshview.dk/');
  assert.strictEqual(DA.meshViewHref('http://main.localhost:18091', ''), 'http://main.localhost:18091/');
  for (const base of ['javascript:alert(1)', 'https://meshview.dk/', 'https://meshview.dk/x', '', null, undefined]) {
    assert.strictEqual(DA.meshViewHref(base, ''), '', String(base));
    assert.strictEqual(DA.meshViewHref(base, PK), '', String(base));
  }
  for (const pk of [PK.slice(2), EVIL, null, undefined, PK + '/../x']) assert.strictEqual(DA.meshViewHref('https://meshview.dk', pk), '', String(pk));
  // A link to a node still needs a key: '' is not one.
  assert.strictEqual(DA.meshViewLink(fakeWin().document, 'https://meshview.dk', '', 'x'), null);
});

test('data.js has no HTML sink and no storage of its own', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/data.js'), 'utf8');
  for (const re of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new\s+Function\b/,
    /localStorage|sessionStorage|indexedDB/]) {
    assert.ok(!re.test(src), String(re));
  }
});

// A test whose promise never settles would let Node exit 0 without a summary.
process.on('beforeExit', () => { console.error('\nThe tests did not finish: a promise never settled.'); process.exit(1); });

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      await settle();
      passed++;
      console.log('  ✓ ' + name);
    } catch (e) {
      failed++;
      console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e));
    }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
