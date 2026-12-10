/**
 * #1183 M3 — the observer score on the detail page, in My Mesh and in the
 * owner guide, from the real public/observer-approx.js, observer-score.js,
 * observer-score-ui.js, my-mesh-observers.js and observer-detail.js in vm
 * sandboxes (no copies).
 *
 *   - ObserverScore.loadCalibrations(api): the ONE shared clock-skew call
 *     (same path and TTL as the list), [] on failure.
 *   - MyMeshObservers.loadScores(api, observers): one request for any number
 *     of observers (never one per observer), none without observers.
 *   - ObserverScoreUI.scoreCard(): the detail page's Score card, built with
 *     createElement + textContent (the fake DOM throws on innerHTML): the
 *     values, the order of the deductions, their help topics, an observer
 *     with no score and a result with a component missing.
 *   - ObserverScoreUI.scoreStatCard() (the follow-up): the Score card in
 *     the stat grid, ONE <button> with aria-expanded/aria-controls, the
 *     score, its band and the hint line; Loading… and no score.
 *   - observerDetailSectionId: ?section=score targets the panel's heading,
 *     opens the panel, and the card's toggle writes or drops it.
 *   - Every "Full guide" anchor exists as a heading in owner-guide.md.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
const pending = [];
function t(name, fn) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log('  ✓ ' + name); },
    e => { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message)); }));
}

function fakeDoc() {
  function el(tag) {
    const node = {
      tagName: tag.toUpperCase(), children: [], attrs: {}, className: '', _text: '', href: '', type: '', id: '',
      listeners: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(c) { this.children.push(c); return c; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      insertAdjacentHTML() { throw new Error('insertAdjacentHTML used'); },
    };
    for (const k of ['innerHTML', 'outerHTML']) {
      Object.defineProperty(node, k, { get() { throw new Error(k + ' read'); }, set() { throw new Error(k + ' set'); } });
    }
    return node;
  }
  return {
    createElement: el,
    createElementNS: (_, tag) => el(tag),
    createTextNode: s => ({ tagName: '#text', children: [], textContent: String(s) }),
  };
}

function all(node, pred, out) {
  out = out || [];
  if (pred(node)) out.push(node);
  for (const c of node.children || []) all(c, pred, out);
  return out;
}
const cls = (node, c) => (' ' + (node.className || '') + ' ').includes(' ' + c + ' ');

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const NAV_SRC = fs.readFileSync(path.join(__dirname, 'public/nav-drawer.js'), 'utf8');
const REPO = (NAV_SRC.match(/window\.SOURCE_REPO_URL = '([^']+)'/) || [])[1];
const ctx = {
  window: { SOURCE_REPO_URL: REPO }, document: fakeDoc(), Number, Math, String, Date, Map, Array, Object, JSON, Promise, isFinite,
  encodeURIComponent, decodeURIComponent, URLSearchParams,
};
vm.createContext(ctx);
for (const f of ['public/observer-approx.js', 'public/observer-score.js', 'public/observer-score-ui.js', 'public/my-mesh-observers.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx);
}
const W = ctx.window;
const P = W.ObserverPosition, S = W.ObserverScore, U = W.ObserverScoreUI, M = W.MyMeshObservers;

const MIN = 60000, HOUR = 3600000;
const ago = ms => new Date(NOW - ms).toISOString();
const HOSTILE = '<img src=x onerror=alert(1)>';
const classify = v => (v ? { label: NOW - new Date(v).getTime() < HOUR ? 'Online' : NOW - new Date(v).getTime() < 24 * HOUR ? 'Stale' : 'Offline' } : null);
const severity = s => (Math.abs(s) >= 3600 ? 'critical' : Math.abs(s) >= 300 ? 'warning' : 'ok');
const deps = extra => Object.assign({ now: NOW, classify, positionState: P.positionState, skewSeverity: severity }, extra || {});

// The seed's LAG observer (test-fixtures/seed-1183-observer-score.sql):
// Online, GPS, packets 2 h behind, naive + a 4000 s offset, neighbour
// reports stopped 60 h ago -> 60.
const LAG = {
  id: 'AA' + '0'.repeat(62), name: 'Lag ' + HOSTILE, last_seen: ago(MIN), hasPosition: true, positionSource: 'gps',
  last_packet_at: ago(2 * HOUR + MIN), clock_naive: true, last_neighbors_report_at: ago(60 * HOUR),
};
const PERFECT = { id: 'BB' + '0'.repeat(62), name: 'Perfect', last_seen: ago(MIN), hasPosition: true, positionSource: 'gps', last_packet_at: ago(MIN) };
const NEVER = { id: 'CC' + '0'.repeat(62), name: 'Never', last_seen: ago(MIN), hasPosition: false };
const CALS = [{ observerID: LAG.id.toLowerCase(), offsetSec: 4000, samples: 6 }, { observerID: NEVER.id, offsetSec: 400, samples: 3 }];

function fakeApi(answer) {
  const calls = [];
  const fn = (p, opts) => { calls.push([p, opts]); return typeof answer === 'function' ? answer(p) : Promise.resolve(answer); };
  fn.calls = calls;
  return fn;
}

console.log('\n=== #1183 M3: the one shared clock-skew call ===');

t('loadCalibrations: the list\'s path and TTL, the array it answers', async () => {
  const api = fakeApi(CALS);
  const got = await S.loadCalibrations(api);
  assert.strictEqual(api.calls.length, 1);
  assert.strictEqual(api.calls[0][0], '/observers/clock-skew');
  assert.strictEqual(api.calls[0][1].ttl, 30000);
  assert.strictEqual(got.length, 2);
});

t('loadCalibrations: a failed or odd answer is [] (Clock is then n/a, never a deduction)', async () => {
  assert.deepStrictEqual(Array.from(await S.loadCalibrations(fakeApi(() => Promise.reject(new Error('500'))))), []);
  assert.deepStrictEqual(Array.from(await S.loadCalibrations(fakeApi({ error: 'x' }))), []);
  assert.deepStrictEqual(Array.from(await S.loadCalibrations(null)), []);
});

console.log('\n=== #1183 M3: My Mesh scores ===');

t('loadScores: ONE request for three observers, every score right', async () => {
  const api = fakeApi(CALS);
  const m = await M.loadScores(api, [LAG, PERFECT, NEVER], deps());
  assert.strictEqual(api.calls.length, 1, 'one bulk call, not one per observer');
  assert.strictEqual(api.calls[0][0], '/observers/clock-skew');
  assert.strictEqual(m.get(LAG.id).score, 60);
  assert.strictEqual(m.get(PERFECT.id).score, 100);
  // No position −20, never a packet −20, 400 s offset −10.
  assert.strictEqual(m.get(NEVER.id).score, 50);
});

t('loadScores: no observer, no request', async () => {
  const api = fakeApi(CALS);
  const m = await M.loadScores(api, [], deps());
  assert.strictEqual(api.calls.length, 0);
  assert.strictEqual(m.size, 0);
});

t('loadScores: a failed clock call leaves Clock n/a and still scores the rest', async () => {
  const m = await M.loadScores(fakeApi(() => Promise.reject(new Error('down'))), [NEVER], deps());
  const r = m.get(NEVER.id);
  assert.strictEqual(r.components.find(c => c.key === 'clock').state, 'na');
  assert.strictEqual(r.score, 60);
});

t('loadScores: an observer without an id gets no score', async () => {
  const m = await M.loadScores(fakeApi([]), [{ name: 'no id', last_seen: ago(MIN) }, PERFECT], deps());
  assert.strictEqual(m.size, 1);
  assert.ok(m.has(PERFECT.id));
});

t('loadScores never rejects: a scoring error is an empty Map (the rows show —)', async () => {
  // The tests run concurrently, so no monkeypatching of ObserverScore: a
  // record whose fields throw makes the real computeAll throw.
  const bad = Object.defineProperty({}, 'id', { get() { throw new Error('boom'); } });
  const m = await M.loadScores(fakeApi(CALS), [bad], deps());
  assert.strictEqual(m.size, 0);
});

t('the Score row says Loading… while the scores are on their way (review F1)', () => {
  assert.strictEqual(M.SCORE_LOADING, 'Loading…');
  assert.notStrictEqual(M.SCORE_LOADING, M.UNKNOWN_VALUE);
});

t('the Score row label and tip are fixed text', () => {
  assert.strictEqual(M.SCORE_ROW_LABEL, 'Score');
  assert.ok(/breakdown/i.test(M.SCORE_TIP));
});

console.log('\n=== #1183 M3: the detail page Score card ===');

function card(o, result, opts) {
  return U.scoreCard(result, o, ctx.document, Object.assign({ headingId: 'obsScoreHeading' }, opts || {}));
}

t('the card: heading target, total, deductions largest first with their help topics', () => {
  const r = S.compute(LAG, deps({ calibration: CALS[0] }));
  const helped = [];
  const c = card(LAG, r, { onHelp: (topic, btn) => helped.push([topic, btn.getAttribute('data-help')]) });
  assert.strictEqual(c.getAttribute('data-testid'), 'obs-detail-score');
  const h = all(c, n => n.id === 'obsScoreHeading')[0];
  assert.ok(h, 'the ?section=score target');
  assert.strictEqual(h.getAttribute('tabindex'), '-1');
  assert.strictEqual(h.textContent, 'Score');
  const total = all(c, n => cls(n, 'obs-score-total'))[0];
  assert.strictEqual(total.textContent, '60 %');
  assert.ok(cls(total, 'obs-score-warn'));
  const buttons = all(c, n => n.tagName === 'BUTTON' && cls(n, 'obs-score-ded'));
  assert.deepStrictEqual(buttons.map(b => [all(b, n => cls(n, 'obs-score-ded-label'))[0].textContent, b.getAttribute('data-help')]), [
    ['Naive timestamps, Clock off by 67 min −20', 'clock'],
    ['Packets lag the status −10', 'packets'],
    ['Neighbour reports stopped −10', 'neighbors'],
  ]);
  buttons[1].listeners.click[0]({ stopPropagation() {}, preventDefault() {} });
  assert.deepStrictEqual(helped, [['packets', 'packets']]);
  assert.ok(!c.textContent.includes('<img'), 'no observer text in the card');
});

t('the card: n/a components are listed muted, a perfect observer has nothing to fix', () => {
  const c = card(PERFECT, S.compute(PERFECT, deps()));
  assert.strictEqual(all(c, n => cls(n, 'obs-score-total'))[0].textContent, '100 %');
  assert.strictEqual(all(c, n => n.tagName === 'BUTTON').length, 0);
  assert.ok(all(c, n => cls(n, 'obs-score-none')).length === 1);
  const na = all(c, n => cls(n, 'obs-score-na')).map(n => n.textContent);
  assert.ok(na.some(s => s.startsWith('Clock: not measured')), na.join(' | '));
  assert.ok(na.some(s => s.startsWith('Neighbour reports: not used')), na.join(' | '));
});

t('the card: an observer with no score says so, with no buttons and no total', () => {
  const c = card(NEVER, null);
  assert.strictEqual(all(c, n => cls(n, 'obs-score-total')).length, 0);
  assert.strictEqual(all(c, n => n.tagName === 'BUTTON').length, 0);
  assert.ok(/No score/.test(c.textContent), c.textContent);
  assert.ok(all(c, n => n.id === 'obsScoreHeading')[0], 'the deep-link target exists without a score too');
});

t('the card: Loading… while the clock data is on its way, never "No score" or a number (review N1)', () => {
  const c = card(LAG, null, { loading: true });
  const loading = all(c, n => cls(n, 'obs-score-loading'));
  assert.strictEqual(loading.length, 1);
  assert.strictEqual(loading[0].textContent, 'Loading…');
  assert.ok(!/No score/.test(c.textContent), c.textContent);
  assert.strictEqual(all(c, n => cls(n, 'obs-score-unavailable')).length, 0);
  assert.strictEqual(all(c, n => cls(n, 'obs-score-total')).length, 0);
  assert.strictEqual(all(c, n => n.tagName === 'BUTTON').length, 0);
  assert.ok(all(c, n => n.id === 'obsScoreHeading')[0], 'the deep-link target exists while loading');
  // A result wins over the flag: the score, not Loading….
  const done = card(LAG, S.compute(LAG, deps({ calibration: CALS[0] })), { loading: true });
  assert.strictEqual(all(done, n => cls(n, 'obs-score-loading')).length, 0);
  assert.strictEqual(all(done, n => cls(n, 'obs-score-total'))[0].textContent, '60 %');
});

t('the card: a result with a component missing renders the others', () => {
  const r = S.compute(NEVER, deps({ calibration: CALS[1] }));
  const partial = { score: r.score, capped: false, components: r.components.filter(x => x.key !== 'clock') };
  const c = card(NEVER, partial);
  const labels = all(c, n => cls(n, 'obs-score-ded-label')).map(n => n.textContent);
  assert.deepStrictEqual(labels, ['Position missing −20', 'No packet ever −20']);
  assert.ok(!/Clock/.test(c.textContent));
});

t('the card: the Offline cap is explained', () => {
  const off = { id: 'DD' + '0'.repeat(62), last_seen: ago(72 * HOUR), hasPosition: true, last_packet_at: ago(72 * HOUR) };
  const c = card(off, S.compute(off, deps()));
  assert.strictEqual(all(c, n => cls(n, 'obs-score-total'))[0].textContent, '30 %');
  assert.ok(all(c, n => cls(n, 'obs-score-capped')).length === 1);
});

t('the card links to the guide\'s overview of the score', () => {
  const c = card(PERFECT, S.compute(PERFECT, deps()));
  const a = all(c, n => n.tagName === 'A')[0];
  assert.ok(a, 'a guide link');
  assert.ok(a.href.endsWith('/blob/HEAD/docs/user-guide/owner-guide.md#observer-score'), a.href);
});

t('the panel takes the detail page\'s title; Score stays the default', () => {
  const c = card(LAG, null, { title: 'Score breakdown' });
  assert.strictEqual(all(c, n => n.id === 'obsScoreHeading')[0].textContent, 'Score breakdown');
});

console.log('\n=== #1183 follow-up: the Score card in the stat grid ===');

function stat(result, opts) { return U.scoreStatCard(result, ctx.document, opts); }
const statParts = b => ({
  label: all(b, n => cls(n, 'stat-label'))[0].textContent,
  value: all(b, n => cls(n, 'obs-score-stat-value'))[0],
  hint: all(b, n => cls(n, 'obs-score-stat-hint'))[0].textContent.trim(),
});

t('the card is ONE button: collapsed by default, controls the panel, the score, its band and the hint', () => {
  const b = stat(S.compute(LAG, deps({ calibration: CALS[0] })), { controls: 'obsScoreRegion' });
  assert.strictEqual(b.tagName, 'BUTTON');
  assert.strictEqual(b.type, 'button');
  assert.ok(cls(b, 'stat-card'), 'styled as a stat card');
  assert.strictEqual(b.getAttribute('data-testid'), 'obs-detail-score-card');
  assert.strictEqual(b.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(b.getAttribute('aria-controls'), 'obsScoreRegion');
  const p = statParts(b);
  assert.strictEqual(p.label, 'Score');
  assert.strictEqual(p.value.textContent, '60 %');
  assert.ok(cls(p.value, 'obs-score-warn') && cls(p.value, 'stat-value'));
  assert.strictEqual(p.hint, '3 things to fix');
  assert.strictEqual(all(b, n => n.tagName === 'BUTTON').length, 1, 'no button inside the button');
  assert.strictEqual(stat(S.compute(LAG, deps({ calibration: CALS[0] })), { expanded: true }).getAttribute('aria-expanded'), 'true');
});

t('the hint: nothing to fix, one thing, the Offline cap', () => {
  const perfect = statParts(stat(S.compute(PERFECT, deps())));
  assert.deepStrictEqual([perfect.value.textContent, perfect.hint], ['100 %', 'Nothing to fix']);
  assert.ok(cls(perfect.value, 'obs-score-good'));
  const one = { score: 80, capped: false, components: [{ key: 'position', lost: 20 }, { key: 'packets', lost: 0 }] };
  assert.strictEqual(statParts(stat(one)).hint, '1 thing to fix');
  const off = { id: 'DD' + '0'.repeat(62), last_seen: ago(72 * HOUR), hasPosition: true, last_packet_at: ago(72 * HOUR) };
  const capped = statParts(stat(S.compute(off, deps())));
  assert.deepStrictEqual([capped.value.textContent, capped.hint], ['30 %', 'Offline, capped']);
  assert.ok(cls(capped.value, 'obs-score-bad'));
});

t('the card: Loading… while the clock data is on its way, a dash and "No score" without one, never a band', () => {
  const loading = statParts(stat(null, { loading: true }));
  assert.deepStrictEqual([loading.value.textContent, loading.hint], ['Loading…', '']);
  const none = statParts(stat(null));
  assert.deepStrictEqual([none.value.textContent, none.hint], ['—', 'No score']);
  for (const v of [loading.value, none.value]) assert.ok(!/obs-score-(good|warn|bad)/.test(v.className), v.className);
});

console.log('\n=== #1183 M3: ?section=score ===');

function detailCtx() {
  const c = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete', createElement: () => ({}), head: { appendChild: () => {} }, getElementById: () => null,
      addEventListener: () => {}, querySelectorAll: () => [], querySelector: () => null,
    },
    console, Date, Math, Array, Object, String, Number, Boolean, JSON, Promise, URLSearchParams,
    setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    encodeURIComponent, decodeURIComponent, isFinite, isNaN, location: { hash: '' },
    registerPage: () => {}, timeAgo: s => s, escapeHtml: s => s, api: () => Promise.resolve({}), CLIENT_TTL: {},
  };
  vm.createContext(c);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-detail.js'), 'utf8'), c);
  return c;
}

t('?section=score targets the Score card heading; neighbors still works', () => {
  const c = detailCtx();
  assert.strictEqual(c.window.observerDetailSectionId('#/observers/ABC?section=score'), 'obsScoreHeading');
  assert.strictEqual(c.window.observerDetailSectionId('#/observers/ABC?days=3&section=score'), 'obsScoreHeading');
  assert.strictEqual(c.window.observerDetailSectionId('#/observers/ABC?section=neighbors'), 'obsNeighborsHeading');
  assert.strictEqual(c.window.observerDetailSectionId('#/observers/ABC?section=Score'), null);
});

t('?section=score opens the panel; the card\'s toggle writes and drops it, and leaves another section alone', () => {
  const c = detailCtx();
  c.window.ObserverPosition = P;
  const W2 = c.window;
  assert.strictEqual(W2.observerScoreOpen('#/observers/ABC?section=score'), true);
  assert.strictEqual(W2.observerScoreOpen('#/observers/ABC?section=neighbors'), false);
  assert.strictEqual(W2.observerScoreOpen('#/observers/ABC'), false);
  assert.strictEqual(W2.observerScoreSectionHash('#/observers/ABC', true), '#/observers/ABC?section=score');
  assert.strictEqual(W2.observerScoreSectionHash('#/observers/ABC?days=3', true), '#/observers/ABC?days=3&section=score');
  assert.strictEqual(W2.observerScoreSectionHash('#/observers/ABC?section=score', true), null, 'already open');
  assert.strictEqual(W2.observerScoreSectionHash('#/observers/ABC?days=3&section=score', false), '#/observers/ABC?days=3');
  assert.strictEqual(W2.observerScoreSectionHash('#/observers/ABC?section=obs-placement', false), null, 'closing leaves the placement section alone');
  assert.strictEqual(W2.observerScoreSectionHash('#/observers/ABC?section=obs-placement', true), '#/observers/ABC?section=score');
  assert.strictEqual(W2.observerScoreSectionHash('#/nodes/ABC', true), null, 'not an observer page');
  // The placement list's toggle still works through the shared helper.
  assert.strictEqual(W2.observerPlacementSectionHash('#/observers/ABC', true), '#/observers/ABC?section=obs-placement');
  assert.strictEqual(W2.observerPlacementSectionHash('#/observers/ABC?section=score', false), null);
});

console.log('\n=== #1183 M3: every "Full guide" anchor exists in owner-guide.md ===');

// GitHub's heading anchors: lower case, punctuation other than "-" and "_"
// dropped, spaces to "-".
function slug(heading) {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}
const GUIDE = fs.readFileSync(path.join(__dirname, 'docs/user-guide/owner-guide.md'), 'utf8');
const ANCHORS = new Set(GUIDE.split('\n').filter(l => /^#{1,6}\s/.test(l)).map(l => slug(l.replace(/^#+\s*/, ''))));

t('slug() agrees with GitHub on the guide\'s own links', () => {
  assert.strictEqual(slug("Set your observer's position"), 'set-your-observers-position');
  assert.strictEqual(slug('Score: clock offset'), 'score-clock-offset');
});

t('GUIDE_ANCHORS covers the overview and every component', () => {
  const a = Array.from(U.GUIDE_ANCHORS);
  assert.ok(a.includes('observer-score'), a.join(','));
  // Position's help is #1182's, linked to its own section (checked below).
  for (const k of ['score-reporting', 'score-packets', 'score-naive-timestamps', 'score-clock-offset', 'score-neighbour-reports']) {
    assert.ok(a.includes(k), 'missing ' + k);
  }
});

t('every anchor the help links to is a heading in the guide', () => {
  const missing = Array.from(U.GUIDE_ANCHORS).filter(a => !ANCHORS.has(a));
  const posAnchor = P.GUIDE_PATH.split('#')[1];
  if (!ANCHORS.has(posAnchor)) missing.push(posAnchor);
  assert.deepStrictEqual(missing, []);
});

t('every help topic\'s Full guide link points at one of those anchors', () => {
  for (const topic of U.TOPICS) {
    const c = U.topicContent(topic, LAG, ctx.document);
    assert.ok(c, topic);
    const links = all(c.body, n => n.tagName === 'A').map(n => n.href).filter(h => /owner-guide\.md#/.test(h));
    assert.ok(links.length >= 1, topic + ' has a guide link');
    for (const h of links) assert.ok(ANCHORS.has(h.split('#')[1]), topic + ' -> ' + h);
  }
});

t('the guide has one subsection per component', () => {
  const sub = GUIDE.split('## Observer score')[1].split('\n## ')[0];
  const heads = sub.split('\n').filter(l => /^### /.test(l)).map(l => slug(l.slice(4)));
  assert.deepStrictEqual(heads, ['score-reporting', 'score-position', 'score-packets', 'score-naive-timestamps', 'score-clock-offset', 'score-neighbour-reports']);
});

Promise.all(pending).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
  if (failed) process.exit(1);
});
