#!/usr/bin/env node
/* #1304 M3 — unit tests for public/station-photo-lightbox.js, the public
 * gallery's lightbox, and the gallery order of public/station-photos.js:
 * the real production files in a vm context with tests/fake-dom.js. The
 * index wraps, only the open photo and its neighbours are fetched at full
 * size, a horizontal swipe moves, the arrow keys move, Esc stays in the
 * lightbox, the deep link #/nodes/{pk}?photo={id} opens it and closing it
 * gives the focus back. The browser flow is test-issue-1304-photos-e2e.js. */
'use strict';

const assert = require('assert');
const { El, makeDoc, loadPublic, flush } = require('./tests/fake-dom');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function eq(a, b, m) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); }

const PK = 'ab'.repeat(32);
const ids = ['a1a1a1a1a1a1a1a1', 'b2b2b2b2b2b2b2b2', 'c3c3c3c3c3c3c3c3', 'd4d4d4d4d4d4d4d4'];
const photos = ids.map((id, i) => ({ id, width: 1600, height: 1200, approvedAt: 1000 + i }));

// A dialog for the fake DOM: showModal/close and the close event.
El.prototype.showModal = function () { this.open = true; };
El.prototype.close = function () { if (!this.open) return; this.open = false; this.fire('close'); };
El.prototype.remove = function () { if (this.parentNode) this.parentNode.removeChild(this); };
El.prototype.focus = function () { this.ownerDoc.activeElement = this; };

function env(hash) {
  const doc = makeDoc();
  const make = doc.createElement;
  doc.createElement = (t) => { const e = make(t); e.ownerDoc = doc; return e; };
  const loaded = [];
  function Image() {}
  Object.defineProperty(Image.prototype, 'src', { set(v) { loaded.push(v); } });
  const loc = { hash: hash || '#/nodes/' + PK + '?section=node-antenna' };
  const hist = { replaceState(_s, _t, url) { loc.hash = url; } };
  const winEvents = new El('window');
  const win = loadPublic('station-photo-lightbox.js', { document: doc, Image });
  win.location = loc;
  win.history = hist;
  win.addEventListener = (t, f) => winEvents.addEventListener(t, f);
  win.removeEventListener = (t, f) => winEvents.removeEventListener(t, f);
  const sp = loadPublic('station-photos.js', { document: doc });
  return { LB: win.MCPhotoLightbox, SP: sp.MCStationPhotos, doc, loaded, loc, winEvents };
}
const { LB, SP } = env();
const full = (pk, id) => '/api/nodes/' + pk + '/photo/' + id + '.jpg';

// ── Pure helpers ─────────────────────────────────────────────────────────
test('wrapIndex wraps both ways; -1 for an empty gallery', () => {
  assert.strictEqual(LB.wrapIndex(4, 4), 0);
  assert.strictEqual(LB.wrapIndex(-1, 4), 3);
  assert.strictEqual(LB.wrapIndex(9, 4), 1);
  assert.strictEqual(LB.wrapIndex(2, 4), 2);
  assert.strictEqual(LB.wrapIndex(0, 0), -1);
});

test('preloadIndexes: the open photo, then the next and the previous, each once', () => {
  eq(LB.preloadIndexes(0, 4), [0, 1, 3]);
  eq(LB.preloadIndexes(3, 4), [3, 0, 2]);
  eq(LB.preloadIndexes(1, 2), [1, 0]);
  eq(LB.preloadIndexes(0, 1), [0]);
  eq(LB.preloadIndexes(0, 0), []);
});

test('swipeStep: a horizontal swipe of 40 px or more moves; a vertical one or a short one does not', () => {
  assert.strictEqual(LB.swipeStep(-60, 10), 1, 'finger to the left: the next photo');
  assert.strictEqual(LB.swipeStep(60, -5), -1, 'finger to the right: the previous photo');
  assert.strictEqual(LB.swipeStep(-39, 0), 0);
  assert.strictEqual(LB.swipeStep(-60, 70), 0, 'mostly vertical: a scroll');
  assert.strictEqual(LB.swipeStep(NaN, 0), 0);
});

test('photoParam reads ?photo= of a node hash; photoHash sets and drops it, keeping the rest', () => {
  assert.strictEqual(LB.photoParam('#/nodes/' + PK + '?section=node-antenna&photo=' + ids[1]), ids[1]);
  assert.strictEqual(LB.photoParam('#/nodes/' + PK + '?photo=nothex'), '');
  assert.strictEqual(LB.photoParam('#/nodes/' + PK), '');
  assert.strictEqual(LB.photoHash('#/nodes/' + PK + '?section=node-antenna', ids[2]), '#/nodes/' + PK + '?section=node-antenna&photo=' + ids[2]);
  assert.strictEqual(LB.photoHash('#/nodes/' + PK + '?photo=' + ids[2] + '&section=x', ''), '#/nodes/' + PK + '?section=x');
  assert.strictEqual(LB.photoHash('#/nodes/' + PK + '?photo=' + ids[2], ''), '#/nodes/' + PK);
  assert.strictEqual(LB.photoHash('#/nodes/' + PK, 'nothex'), '#/nodes/' + PK);
});

test('stationPhotos: the gallery starts with the primary (coverPhotoId), then the owner’s order', () => {
  const r = { details: { antennaType: 'omni' }, photos, coverPhotoId: ids[2] };
  eq(SP.stationPhotos(r).map((p) => p.id), [ids[2], ids[0], ids[1], ids[3]]);
  eq(SP.stationPhotos(Object.assign({}, r, { coverPhotoId: ids[0] })).map((p) => p.id), ids);
  eq(SP.stationPhotos(Object.assign({}, r, { coverPhotoId: 'ffffffffffffffff' })).map((p) => p.id), ids, 'an unknown cover changes nothing');
});

// ── The lightbox in a fake DOM ───────────────────────────────────────────
function byTest(doc, id) { return doc.body.all().find((e) => e.getAttribute && e.getAttribute('data-testid') === id); }

test('open shows the photo at full size and fetches only its neighbours, and puts ?photo= in the link', () => {
  const e = env();
  const opener = e.doc.createElement('a');
  const lb = e.LB.open({ pubkey: PK, photos, index: 1, opener, fullUrl: full });
  const dlg = byTest(e.doc, 'photo-lightbox');
  assert.ok(dlg && dlg.open, 'the dialog is open');
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-img').src, full(PK, ids[1]));
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-count').textContent, '2 / 4');
  eq(e.loaded.sort(), [full(PK, ids[0]), full(PK, ids[2])].sort(), 'only the neighbours are fetched besides the open one');
  assert.strictEqual(e.loc.hash, '#/nodes/' + PK + '?section=node-antenna&photo=' + ids[1]);
  assert.ok(lb.isOpen());
});

test('the arrow keys move and wrap; Esc does not reach the node page', () => {
  const e = env();
  e.LB.open({ pubkey: PK, photos, index: 3, opener: null, fullUrl: full });
  const dlg = byTest(e.doc, 'photo-lightbox');
  let stopped = false;
  dlg.fire('keydown', { key: 'ArrowRight', stopPropagation() {} });
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-img').src, full(PK, ids[0]), 'after the last comes the first');
  dlg.fire('keydown', { key: 'ArrowLeft', stopPropagation() {} });
  dlg.fire('keydown', { key: 'ArrowLeft', stopPropagation() {} });
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-img').src, full(PK, ids[2]));
  assert.strictEqual(e.loc.hash.split('photo=')[1], ids[2]);
  dlg.fire('keydown', { key: 'Escape', stopPropagation() { stopped = true; } });
  assert.ok(stopped, 'Esc is stopped at the lightbox (the native Esc closes it)');
});

test('a swipe with a finger moves to the next and the previous photo; a tap does not', () => {
  const e = env();
  e.LB.open({ pubkey: PK, photos, index: 0, opener: null, fullUrl: full });
  const stage = byTest(e.doc, 'photo-lightbox-stage');
  const swipe = (dx, dy) => {
    stage.fire('pointerdown', { pointerId: 1, clientX: 200, clientY: 300, isPrimary: true });
    stage.fire('pointerup', { pointerId: 1, clientX: 200 + dx, clientY: 300 + dy, isPrimary: true });
  };
  swipe(-80, 4);
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-img').src, full(PK, ids[1]));
  swipe(90, -3);
  swipe(90, -3);
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-img').src, full(PK, ids[3]));
  swipe(3, 2);
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-img').src, full(PK, ids[3]), 'a tap stays');
  stage.fire('pointerdown', { pointerId: 1, clientX: 200, clientY: 300, isPrimary: true });
  stage.fire('pointercancel', { pointerId: 1 });
  stage.fire('pointerup', { pointerId: 1, clientX: 50, clientY: 300, isPrimary: true });
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-img').src, full(PK, ids[3]), 'a cancelled pointer is no swipe');
});

test('closing gives the focus back to the opener, drops ?photo= and the dialog', () => {
  const e = env();
  const opener = e.doc.createElement('a');
  e.LB.open({ pubkey: PK, photos, index: 0, opener, fullUrl: full });
  byTest(e.doc, 'photo-lightbox-close').click();
  assert.strictEqual(e.doc.activeElement, opener);
  assert.strictEqual(e.loc.hash, '#/nodes/' + PK + '?section=node-antenna');
  assert.strictEqual(byTest(e.doc, 'photo-lightbox'), undefined);
  assert.strictEqual(e.LB.isOpen(), false);
});

test('hold: the lightbox goes back on top of a reopened dialog with its focus and photo; its close event tears nothing down (#1409)', () => {
  const e = env();
  assert.strictEqual(e.LB.hold(), null, 'nothing to hold without a lightbox');
  const opener = e.doc.createElement('a');
  const lb = e.LB.open({ pubkey: PK, photos, index: 1, opener, fullUrl: full });
  // The browser queues the close event: it arrives when the dialog is open
  // again. The order of the showModal calls is the top layer's order.
  const queued = [], calls = [];
  lb.dlg.close = function () { this.open = false; calls.push('close'); queued.push(() => this.fire('close')); };
  lb.dlg.showModal = function () { this.open = true; calls.push('showModal'); };
  const next = byTest(e.doc, 'photo-lightbox-next');
  next.focus();
  const raise = e.LB.hold();
  opener.focus(); // the reopened gallery takes the focus
  raise();
  eq(calls, ['close', 'showModal']);
  queued.forEach((f) => f());
  assert.strictEqual(e.doc.activeElement, next, 'the focus is not back where it was');
  assert.ok(e.LB.isOpen() && lb.dlg.parentNode, 'the lightbox was torn down');
  assert.ok(e.loc.hash.includes('photo=' + ids[1]), 'the link dropped the photo: ' + e.loc.hash);
  // Closed in between: raise does not open it again.
  const late = e.LB.hold();
  lb.dlg.close();
  queued.pop()();
  late();
  assert.ok(!e.LB.isOpen() && !lb.dlg.open, 'a closed lightbox came back');
});

test('one photo: no previous or next, and nothing else is fetched', () => {
  const e = env();
  e.LB.open({ pubkey: PK, photos: photos.slice(0, 1), index: 0, opener: null, fullUrl: full });
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-prev').hidden, true);
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-next').hidden, true);
  eq(e.loaded, []);
});

test('openFromHash opens at the linked photo only when it is one of the shown photos', () => {
  let e = env('#/nodes/' + PK + '?photo=' + ids[2]);
  assert.ok(e.LB.openFromHash(PK, photos, e.loc.hash, full));
  assert.strictEqual(byTest(e.doc, 'photo-lightbox-img').src, full(PK, ids[2]));
  // Asked again (a re-render of the section): the open lightbox stays one.
  assert.strictEqual(e.LB.openFromHash(PK, photos, e.loc.hash, full), false);
  assert.strictEqual(e.doc.body.all().filter((x) => x.getAttribute && x.getAttribute('data-testid') === 'photo-lightbox').length, 1);
  e = env('#/nodes/' + PK + '?photo=ffffffffffffffff');
  assert.strictEqual(e.LB.openFromHash(PK, photos, e.loc.hash, full), false, 'a pending, rejected or unknown photo opens nothing');
  assert.strictEqual(byTest(e.doc, 'photo-lightbox'), undefined);
  e = env('#/nodes/' + PK);
  assert.strictEqual(e.LB.openFromHash(PK, photos, e.loc.hash, full), false);
});

test('leaving the node page closes the lightbox', () => {
  const e = env();
  e.LB.open({ pubkey: PK, photos, index: 0, opener: null, fullUrl: full });
  e.loc.hash = '#/map';
  e.winEvents.fire('hashchange');
  assert.strictEqual(e.LB.isOpen(), false);
  assert.strictEqual(byTest(e.doc, 'photo-lightbox'), undefined);
});

// #1304 M3 review F3 (and F4, mutant MC): the lightbox listens for
// hashchange on window only while it is open. Three open/close cycles, by
// Close, by Esc (the dialog's close) and by leaving the page, leave no
// listener behind; an open over an open lightbox closes the first, so one
// listener and one dialog remain.
test('no hashchange listener outlives the lightbox, across opens; a second open closes the first', () => {
  const e = env();
  assert.strictEqual(e.winEvents.count('hashchange'), 0);
  for (let k = 0; k < 3; k++) {
    e.loc.hash = '#/nodes/' + PK + '?section=node-antenna';
    e.LB.open({ pubkey: PK, photos, index: k, opener: null, fullUrl: full });
    assert.strictEqual(e.winEvents.count('hashchange'), 1, 'open ' + k);
    if (k === 0) byTest(e.doc, 'photo-lightbox-close').click();
    else if (k === 1) byTest(e.doc, 'photo-lightbox').close();
    else { e.loc.hash = '#/map'; e.winEvents.fire('hashchange'); }
    assert.strictEqual(e.LB.isOpen(), false, 'closed ' + k);
    assert.strictEqual(e.winEvents.count('hashchange'), 0, 'listeners after close ' + k);
  }
  e.loc.hash = '#/nodes/' + PK;
  const first = e.LB.open({ pubkey: PK, photos, index: 0, opener: null, fullUrl: full });
  const second = e.LB.open({ pubkey: PK, photos, index: 1, opener: null, fullUrl: full });
  assert.strictEqual(first.isOpen(), false, 'the first lightbox is closed');
  assert.strictEqual(second.isOpen(), true);
  assert.strictEqual(e.winEvents.count('hashchange'), 1, 'one listener for the open lightbox');
  assert.strictEqual(e.doc.body.all().filter((x) => x.getAttribute && x.getAttribute('data-testid') === 'photo-lightbox').length, 1);
  second.close();
  assert.strictEqual(e.winEvents.count('hashchange'), 0);
});

// ── station-photos.js: the gallery's thumbnails open the lightbox ────────
function galleryEnv() {
  const doc = makeDoc();
  const sp = loadPublic('station-photos.js', { document: doc });
  const opened = [];
  sp.MCPhotoLightbox = { open: (o) => { opened.push(o); return {}; }, openFromHash: (...a) => { opened.push(a); return true; } };
  return { SP: sp.MCStationPhotos, opened };
}

test('a tap on a gallery thumbnail opens the lightbox at that photo; a new-tab click keeps the link', () => {
  const g = galleryEnv();
  const box = g.SP.renderPhotos(PK, photos);
  const links = box.all().filter((e) => e.tagName === 'A');
  assert.strictEqual(links.length, 4);
  assert.strictEqual(links[2].href, full(PK, ids[2]), 'the link to the full image stays (no script, a new tab)');
  const ev = links[2].fire('click', { button: 0 });
  assert.ok(ev.defaultPrevented);
  assert.strictEqual(g.opened.length, 1);
  const o = g.opened[0];
  assert.strictEqual(o.index, 2);
  assert.strictEqual(o.opener, links[2]);
  assert.strictEqual(o.pubkey, PK);
  assert.strictEqual(o.fullUrl(PK, ids[1]), full(PK, ids[1]));
  const img = links[0].all().find((e) => e.tagName === 'IMG');
  assert.strictEqual(img.loading, 'lazy', 'the gallery thumbnails load lazily');
  for (const mod of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }]) {
    const e2 = links[1].fire('click', Object.assign({ button: 0 }, mod));
    assert.ok(!e2.defaultPrevented, JSON.stringify(mod));
  }
  assert.strictEqual(g.opened.length, 1);
});

test('openPhotoLink hands the deep link to the lightbox with the public image URL', () => {
  const g = galleryEnv();
  assert.strictEqual(g.SP.openPhotoLink(PK, photos, '#/nodes/' + PK + '?photo=' + ids[1]), true);
  const a = g.opened[0];
  assert.strictEqual(a[0], PK);
  assert.strictEqual(a[2], '#/nodes/' + PK + '?photo=' + ids[1]);
  assert.strictEqual(a[3](PK, ids[1]), full(PK, ids[1]));
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ok ' + t.name); }
    catch (e) { console.error('  FAIL ' + t.name + '\n    ' + String(e && e.stack || e).split('\n').slice(0, 3).join('\n    ')); process.exitCode = 1; }
  }
  await flush();
  console.log('\ntest-1304-photo-lightbox.js: ' + passed + '/' + tests.length + ' passed');
})();
