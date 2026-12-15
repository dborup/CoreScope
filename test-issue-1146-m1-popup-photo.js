#!/usr/bin/env node
/* #1146 M1 — unit tests for the station photo in the Map popup: the real
 * public/station-photos.js (popupPhoto, renderPopupPhoto, insertPopupPhoto)
 * and public/antenna-claims.js (popupStation) in a vm context with a small
 * fake DOM and a fake fetch. No copies of the code under test.
 *
 * The browser flow (map → marker → popup thumbnail → Station block, phone
 * and desktop) is test-issue-1146-m1-popup-photo-e2e.js; which photo the
 * server names as the cover (the primary photo, #1304) and the hidden node's
 * 404 are pinned in cmd/server/station_photos_1146_test.go and
 * station_photos_1304_m1_test.go. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PUB = (f) => path.join(__dirname, 'public', f);
const FILES = ['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js'].map(PUB);

// ── A fake DOM: just enough for el(), insertBefore, querySelector('dl') ──
function fakeNode(tag) {
  const attrs = {}, listeners = {};
  const n = {
    tagName: tag.toUpperCase(), className: '', textContent: '', children: [], parentNode: null,
    get isConnected() { let p = this; while (p.parentNode) p = p.parentNode; return !!p.isRoot; },
    appendChild(c) { return this.insertBefore(c, null); },
    insertBefore(c, ref) {
      if (c.parentNode) c.remove();
      const i = ref ? this.children.indexOf(ref) : -1;
      if (ref && i < 0) throw new Error('insertBefore: ref is not a child');
      if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
      c.parentNode = this;
      return c;
    },
    remove() {
      if (!this.parentNode) return;
      const kids = this.parentNode.children;
      kids.splice(kids.indexOf(this), 1);
      this.parentNode = null;
    },
    querySelector(sel) {
      const want = sel.toUpperCase();
      for (const c of this.children) {
        if (c.tagName === want) return c;
        const d = c.querySelector(sel);
        if (d) return d;
      }
      return null;
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return k in attrs ? attrs[k] : null; },
    removeAttribute(k) { delete attrs[k]; },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    fire(t) { (listeners[t] || []).forEach(fn => fn({ type: t })); },
  };
  // innerHTML is the XSS gate's sink: any write fails the test.
  Object.defineProperty(n, 'innerHTML', { set() { throw new Error('innerHTML written'); }, get() { return ''; } });
  return n;
}
function fakeDocument() { return { createElement: fakeNode }; }

// popupBox is the popup's .map-popup as buildPopup draws it: h3, badges,
// dl, links (the badges are spans in the same box).
function popupBox() {
  const root = fakeNode('body');
  root.isRoot = true;
  const box = fakeNode('div');
  for (const t of ['h3', 'span', 'dl', 'div']) box.appendChild(fakeNode(t));
  root.appendChild(box);
  return box;
}
const shape = (box) => box.children.map(c => c.tagName + (c.className ? '.' + c.className : '')).join(',');

// load runs the real files with a fake fetch answering by path.
function load(answers) {
  const calls = [];
  const ctx = {
    console, Promise, Math, JSON, Object, Array, String, Number, Map, encodeURIComponent, URLSearchParams,
    setTimeout, clearTimeout, document: fakeDocument(),
    fetch(url) {
      calls.push(url);
      const a = typeof answers === 'function' ? answers(url) : answers[url];
      if (a instanceof Error) return Promise.reject(a);
      const [status, body] = a || [404, { error: 'Not found' }];
      return Promise.resolve({ ok: status >= 200 && status < 300, status, text: () => Promise.resolve(JSON.stringify(body)) });
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of FILES) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  return { AC: ctx.AntennaClaims, SP: ctx.MCStationPhotos, calls, ctx };
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function eq(a, b, m) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); }

const PK = 'ab'.repeat(32);
const OLD = '0000000000000001', NEW = '00000000000000aa';
const CONFIG_ON = { enabled: true, detailsEnabled: true, photosEnabled: true };
const ANSWER = {
  details: { antennaType: 'omni' }, approvedAt: 1,
  photos: [{ id: OLD, width: 480, height: 360, approvedAt: 100 }, { id: NEW, width: 360, height: 480, approvedAt: 200 }],
  coverPhotoId: NEW,
};
const REPEATER = { public_key: PK, role: 'repeater', lat: 55.6, lon: 12.5, name: 'Mast' };
const CFG_URL = '/api/antenna-claims/config';
const stationUrl = (pk) => '/api/nodes/' + pk + '/station';
const tick = () => new Promise(r => setImmediate(r));

// ── popupPhoto: the server's cover photo (the primary, #1304) ────────────
test('popupPhoto is the cover photo the server names (the newest), not the first listed', () => {
  const { SP } = load({});
  const p = SP.popupPhoto(ANSWER);
  assert.ok(p, 'no photo');
  assert.strictEqual(p.id, NEW);
  assert.strictEqual(p.width, 360);
  assert.strictEqual(p.height, 480);
});

test('popupPhoto is null without photos, details, a cover, or with stale details', () => {
  const { SP } = load({});
  for (const [name, r] of Object.entries({
    'no answer': null,
    'details null': Object.assign({}, ANSWER, { details: null }),
    stale: Object.assign({}, ANSWER, { stale: true }),
    'no photos': { details: { antennaType: 'omni' } },
    'no cover': Object.assign({}, ANSWER, { coverPhotoId: undefined }),
    'cover not listed': Object.assign({}, ANSWER, { coverPhotoId: 'ffffffffffffffff' }),
    'malformed cover': Object.assign({}, ANSWER, { coverPhotoId: '../x' }),
    'malformed listed photo': { details: {}, photos: [{ id: 'NOT-HEX', width: 1, height: 1, approvedAt: 1 }], coverPhotoId: 'NOT-HEX' },
  })) {
    assert.strictEqual(SP.popupPhoto(r), null, name);
  }
});

// ── renderPopupPhoto: one link, the URL only from hex ────────────────────
test('renderPopupPhoto links to the Station block with the thumbnail at its size', () => {
  const { SP, AC } = load({});
  const href = AC.claimHash(PK);
  const a = SP.renderPopupPhoto(PK, { id: NEW, width: 360, height: 480 }, href);
  assert.strictEqual(a.tagName, 'A');
  assert.strictEqual(a.className, 'map-popup-photo');
  assert.strictEqual(a.getAttribute('data-testid'), 'map-popup-photo');
  assert.strictEqual(a.href, '#/nodes/' + PK + '?section=node-antenna');
  assert.strictEqual(a.children.length, 1);
  const img = a.children[0];
  assert.strictEqual(img.tagName, 'IMG');
  assert.strictEqual(img.src, '/api/nodes/' + PK + '/photo/' + NEW + '.jpg?size=thumb');
  assert.strictEqual(img.width, 360);
  assert.strictEqual(img.height, 480);
  assert.strictEqual(img.alt, 'Station photo');
  assert.strictEqual(img.decoding, 'async');
});

test('renderPopupPhoto draws nothing for a malformed key or id', () => {
  const { SP } = load({});
  assert.strictEqual(SP.renderPopupPhoto('<img src=x onerror=alert(1)>', { id: NEW, width: 1, height: 1 }, '#/x'), null);
  assert.strictEqual(SP.renderPopupPhoto(PK, { id: '"><script>', width: 1, height: 1 }, '#/x'), null);
});

// ── insertPopupPhoto: between the badges and the <dl>; nothing without ──
test('insertPopupPhoto puts the link before the <dl> and refits once', () => {
  const { SP } = load({});
  const box = popupBox();
  let refits = 0;
  const link = SP.insertPopupPhoto(box, PK, ANSWER, '#/nodes/' + PK + '?section=node-antenna', () => refits++);
  assert.ok(link);
  assert.strictEqual(shape(box), 'H3,SPAN,A.map-popup-photo,DL,DIV');
  assert.strictEqual(refits, 1);
  // A thumbnail that fails (rejected during the session → 404) goes again.
  link.children[0].fire('error');
  assert.strictEqual(shape(box), 'H3,SPAN,DL,DIV');
  assert.strictEqual(refits, 2);
});

test('insertPopupPhoto leaves the popup exactly as it was without a photo', () => {
  const { SP } = load({});
  for (const r of [null, { details: { antennaType: 'omni' } }, Object.assign({}, ANSWER, { stale: true })]) {
    const box = popupBox();
    const before = shape(box);
    let refits = 0;
    assert.strictEqual(SP.insertPopupPhoto(box, PK, r, '#/x', () => refits++), null);
    assert.strictEqual(shape(box), before);
    assert.strictEqual(refits, 0, 'refit without a photo');
  }
});

// ── popupStation: one /station per node per session, gated ───────────────
test('popupStation asks /station once per node and answers from the cache after', async () => {
  const { AC, calls } = load({ [CFG_URL]: [200, CONFIG_ON], [stationUrl(PK)]: [200, ANSWER] });
  const r1 = await AC.popupStation(REPEATER);
  const r2 = await AC.popupStation(REPEATER);
  const r3 = await AC.popupStation(Object.assign({}, REPEATER, { public_key: PK.toUpperCase() }));
  eq(r1, ANSWER);
  assert.strictEqual(r1, r2);
  assert.strictEqual(r1, r3);
  eq(calls.filter(u => u === stationUrl(PK)).length, 1);
});

test('popupStation: two opens before the answer share one request', async () => {
  const { AC, calls } = load({ [CFG_URL]: [200, CONFIG_ON], [stationUrl(PK)]: [200, ANSWER] });
  await Promise.all([AC.popupStation(REPEATER), AC.popupStation(REPEATER)]);
  eq(calls.filter(u => u === stationUrl(PK)).length, 1);
});

test('popupStation asks nothing for a companion, a sensor, an unpositioned node or a bad key', async () => {
  const { AC, calls } = load({ [CFG_URL]: [200, CONFIG_ON], [stationUrl(PK)]: [200, ANSWER] });
  for (const n of [
    Object.assign({}, REPEATER, { role: 'companion' }),
    Object.assign({}, REPEATER, { role: 'sensor' }),
    Object.assign({}, REPEATER, { lat: null, lon: null }),
    Object.assign({}, REPEATER, { lat: 0, lon: 0 }),
    Object.assign({}, REPEATER, { public_key: 'abc' }),
    null,
  ]) {
    assert.strictEqual(await AC.popupStation(n), null, JSON.stringify(n));
  }
  eq(calls.filter(u => u.indexOf('/station') >= 0), []);
});

test('popupStation asks nothing while photos or station details are off', async () => {
  for (const cfg of [{ enabled: true, detailsEnabled: true, photosEnabled: false },
    { enabled: true, detailsEnabled: false, photosEnabled: true }, { enabled: false }]) {
    const { AC, calls } = load({ [CFG_URL]: [200, cfg], [stationUrl(PK)]: [200, ANSWER] });
    assert.strictEqual(await AC.popupStation(REPEATER), null);
    eq(calls.filter(u => u.indexOf('/station') >= 0), [], JSON.stringify(cfg));
  }
});

test('popupStation: a hidden node (404) is null, cached, and the popup stays as it was', async () => {
  const { AC, SP, calls } = load({ [CFG_URL]: [200, CONFIG_ON], [stationUrl(PK)]: [404, { error: 'Not found' }] });
  const r = await AC.popupStation(REPEATER);
  assert.strictEqual(r, null);
  assert.strictEqual(await AC.popupStation(REPEATER), null);
  eq(calls.filter(u => u === stationUrl(PK)).length, 1, 'a 404 is cached');
  const box = popupBox();
  assert.strictEqual(SP.insertPopupPhoto(box, PK, r, AC.claimHash(PK), () => {}), null);
  assert.strictEqual(shape(box), 'H3,SPAN,DL,DIV');
});

test('popupStation: a network error is not cached; the next open asks again', async () => {
  let fail = true;
  const { AC, calls } = load((u) => u === CFG_URL ? [200, CONFIG_ON] : (fail ? new Error('offline') : [200, ANSWER]));
  assert.strictEqual(await AC.popupStation(REPEATER), null);
  fail = false;
  eq(await AC.popupStation(REPEATER), ANSWER);
  eq(calls.filter(u => u === stationUrl(PK)).length, 2);
});

test('popupStation: a 5xx is not cached either', async () => {
  let status = 503;
  const { AC, calls } = load((u) => u === CFG_URL ? [200, CONFIG_ON] : [status, status === 200 ? ANSWER : { error: 'busy' }]);
  assert.strictEqual(await AC.popupStation(REPEATER), null);
  status = 200;
  eq(await AC.popupStation(REPEATER), ANSWER);
  eq(calls.filter(u => u === stationUrl(PK)).length, 2);
});

test('popupStation keeps at most 200 nodes: the 201st evicts the first', async () => {
  const keys = Array.from({ length: 201 }, (_, i) => i.toString(16).padStart(64, '0'));
  const { AC, calls } = load((u) => u === CFG_URL ? [200, CONFIG_ON] : [200, ANSWER]);
  assert.strictEqual(AC.POPUP_STATION_MAX, 200);
  for (const k of keys) await AC.popupStation(Object.assign({}, REPEATER, { public_key: k }));
  const n0 = calls.length;
  await AC.popupStation(Object.assign({}, REPEATER, { public_key: keys[200] }));
  await AC.popupStation(Object.assign({}, REPEATER, { public_key: keys[1] }));
  assert.strictEqual(calls.length, n0, 'the newest and the second are still cached');
  await AC.popupStation(Object.assign({}, REPEATER, { public_key: keys[0] }));
  assert.strictEqual(calls.length, n0 + 1, 'the first was evicted');
});

// ── The thumbnail's height: 120 px on a desktop, 72 px on a phone ────────
// Innermost style rules of a stylesheet, one pass: { sel, body, media },
// media being the nearest enclosing @media prelude ('' outside any).
function cssRules(file) {
  const css = fs.readFileSync(PUB(file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [], stack = [];
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === '{') {
      stack.push({ prelude: css.slice(start, i).split(';').pop().trim(), body: i + 1 });
      start = i + 1;
    } else if (css[i] === '}') {
      const top = stack.pop();
      if (top && top.prelude[0] !== '@') {
        const media = stack.filter((s) => s.prelude.startsWith('@media')).pop();
        out.push({ sel: top.prelude, body: css.slice(top.body, i), media: media ? media.prelude : '' });
      }
      start = i + 1;
    }
  }
  return out;
}
const declOf = (body, prop) => {
  const m = body.match(new RegExp('(?:^|[;{\\s])' + prop + '\\s*:\\s*([^;]+)'));
  return m ? m[1].trim() : null;
};

test('the popup photo is 120 px tall on a desktop and 72 px on a phone (the bottom nav\'s breakpoint or a short landscape screen), cover in both', () => {
  const NAV = '(max-width: 768px)', SHORT = '(max-height: 560px)';
  const PHONE = '@media ' + NAV + ', ' + SHORT;
  // The width is the one the bottom nav and the popup's other phone rules
  // use (#982), so a popup with the nav under it is a phone one; the height
  // is #839's short landscape screen (a phone on its side, no bottom nav).
  assert.ok(cssRules('bottom-nav.css').some((r) => r.media === '@media ' + NAV && r.sel === '.bottom-nav' && declOf(r.body, 'display') === 'flex'),
    'the bottom nav is no longer shown at ' + NAV);
  assert.ok(cssRules('style.css').some((r) => r.media.startsWith('@media ' + SHORT + ' and (orientation: landscape)')),
    'no short landscape rules at ' + SHORT);
  const rules = cssRules('style.css').filter((r) => r.sel.split(',').map((s) => s.trim()).includes('.map-popup-photo img'));
  const heights = rules.filter((r) => declOf(r.body, 'height') !== null).map((r) => [r.media, declOf(r.body, 'height')]);
  assert.deepStrictEqual(heights, [['', '120px'], [PHONE, '72px']], 'heights by media: ' + JSON.stringify(heights));
  const fits = rules.filter((r) => declOf(r.body, 'object-fit') !== null).map((r) => [r.media, declOf(r.body, 'object-fit')]);
  assert.deepStrictEqual(fits, [['', 'cover']], 'object-fit by media: ' + JSON.stringify(fits));
});

(async () => {
  let passed = 0, failed = 0;
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ✓ ' + t.name); }
    catch (e) { failed++; console.error('  ✗ ' + t.name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(`\n#1146 M1 popup photo: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
