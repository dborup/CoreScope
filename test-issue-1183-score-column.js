/**
 * #1183 M2 — the Observers list Score column, its breakdown, the help
 * topics and the #/observers?sort= deep link, from the real
 * public/observer-approx.js, observer-score.js and observer-score-ui.js in a
 * vm sandbox with a tiny fake DOM.
 *
 * The fake DOM throws on innerHTML / outerHTML / insertAdjacentHTML, so the
 * breakdown and the help topics must be built with createElement +
 * textContent. The score cell is an HTML string for the row template, so it
 * is checked to carry no observer text at all (only the number, the band
 * and the deduction count).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

function fakeDoc() {
  function el(tag) {
    const node = {
      tagName: tag.toUpperCase(), children: [], attrs: {}, className: '', _text: '', href: '', type: '',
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
// The guide links use #1182's repository URL (nav-drawer.js, window.SOURCE_REPO_URL).
const NAV_SRC = fs.readFileSync(path.join(__dirname, 'public/nav-drawer.js'), 'utf8');
const REPO = (NAV_SRC.match(/window\.SOURCE_REPO_URL = '([^']+)'/) || [])[1];
// #1854: the sandbox's Intl counts its NumberFormat constructions (with or
// without `new`), so the perf test below can tell a cell that builds a
// formatter per number from one that does not, on any machine.
const intlCount = { numberFormat: 0 };
function CountedNumberFormat(...args) { intlCount.numberFormat++; return new Intl.NumberFormat(...args); }
CountedNumberFormat.prototype = Intl.NumberFormat.prototype;
CountedNumberFormat.supportedLocalesOf = Intl.NumberFormat.supportedLocalesOf;
const ctx = {
  window: { SOURCE_REPO_URL: REPO }, document: fakeDoc(), Number, Math, String, Date, Map, Array, Object, JSON, isFinite,
  encodeURIComponent, decodeURIComponent, URLSearchParams,
  Intl: Object.create(Intl, { NumberFormat: { value: CountedNumberFormat } }),
};
vm.createContext(ctx);
for (const f of ['public/observer-approx.js', 'public/observer-score.js', 'public/observer-score-ui.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx);
}
const P = ctx.window.ObserverPosition;
const S = ctx.window.ObserverScore;
const U = ctx.window.ObserverScoreUI;

const MIN = 60000, HOUR = 3600000;
const ago = ms => new Date(NOW - ms).toISOString();
const HOSTILE = '<img src=x onerror=alert(1)>';
// Online by this classifier, so the tests do not depend on observers.js.
const classify = v => (v ? { label: NOW - new Date(v).getTime() < HOUR ? 'Online' : 'Offline' } : null);
const deps = extra => Object.assign({ now: NOW, classify, positionState: P.positionState, skewSeverity: s => (Math.abs(s) >= 3600 ? 'critical' : Math.abs(s) >= 300 ? 'warning' : 'ok') }, extra || {});
// Online, no position (−20), packets lag (−10): 70 with 2 deductions.
const twoDed = { id: 'AA01', name: 'Two ' + HOSTILE, last_seen: ago(MIN), last_packet_at: ago(MIN + 61 * MIN), hasPosition: false };
const perfect = { id: 'AA02', name: 'Perfect', last_seen: ago(MIN), last_packet_at: ago(MIN), hasPosition: true };
const offline = { id: 'AA03', name: 'Off ' + HOSTILE, last_seen: ago(3 * HOUR), last_packet_at: null, hasPosition: true, last_neighbors_report_at: ago(60 * HOUR) };

console.log('\n=== #1183 M2 Score column ===');

t('ObserverScoreUI is exposed with its builders', () => {
  assert.ok(U, 'window.ObserverScoreUI');
  for (const f of ['band', 'cellHtml', 'ariaLabel', 'deductionText', 'breakdownContent', 'openBreakdown', 'topicContent', 'openHelp', 'parseSortLink', 'withSortLink']) {
    assert.strictEqual(typeof U[f], 'function', f);
  }
  assert.deepStrictEqual([...U.TOPICS], ['reporting', 'position', 'packets', 'clock', 'clock-offset', 'neighbors']);
});

t('band: ≥ 90 good, 60–89 warn, < 60 bad (both sides of each edge)', () => {
  assert.strictEqual(U.band(100), 'good');
  assert.strictEqual(U.band(90), 'good');
  assert.strictEqual(U.band(89), 'warn');
  assert.strictEqual(U.band(60), 'warn');
  assert.strictEqual(U.band(59), 'bad');
  assert.strictEqual(U.band(0), 'bad');
});

t('cellHtml: the number, the band, the bar width and the accessible name', () => {
  const r = S.compute(twoDed, deps());
  assert.strictEqual(r.score, 70);
  const html = U.cellHtml(r);
  assert.ok(html.includes('>70 %<'), html);
  assert.ok(/class="obs-score obs-score-warn"/.test(html), html);
  assert.ok(html.includes('data-action="obs-score"'), 'delegated action');
  assert.ok(html.includes('role="button"') && html.includes('tabindex="0"') && html.includes('aria-haspopup="dialog"'), html);
  assert.ok(html.includes('aria-label="Score 70 %, 2 deductions"'), html);
  assert.ok(html.includes('data-w="7"'), html);
  assert.ok(!/style=/.test(html), 'no per-row inline style');
  assert.ok(!/<svg|<button/.test(html), 'no per-row SVG or button (the #1199 render regression)');
});

t('ariaLabel: singular, none, and capped', () => {
  const one = S.compute(Object.assign({}, perfect, { hasPosition: false }), deps());
  assert.strictEqual(U.ariaLabel(one), 'Score 80 %, 1 deduction');
  assert.strictEqual(U.ariaLabel(S.compute(perfect, deps())), 'Score 100 %, no deductions');
  const off = S.compute(offline, deps());
  assert.strictEqual(off.capped, true);
  assert.strictEqual(U.ariaLabel(off), 'Score 30 %, capped while offline, 2 deductions');
});

// A neighbour report 30 h old sits between the old 24 h and the new 48 h
// default, so it tells them apart (#1205 review r4 N2): free under 48 h,
// −10 under 24 h. The 60 h fixtures above are stale under both.
const quiet = { id: 'AA05', name: 'Quiet', last_seen: ago(MIN), last_packet_at: ago(MIN), hasPosition: true, last_neighbors_report_at: ago(30 * HOUR) };

t('a neighbour report 30 h old costs nothing under the 48 h default, 10 under 24 h', () => {
  assert.strictEqual(S.DEFAULTS.neighborsStaleHours, 48);
  const def = S.compute(quiet, deps());
  assert.strictEqual(def.score, 100);
  assert.strictEqual(U.ariaLabel(def), 'Score 100 %, no deductions');
  assert.ok(U.cellHtml(def).includes('>100 %<'));
  const old = S.compute(quiet, deps({ config: { neighborsStaleHours: 24 } }));
  assert.strictEqual(old.score, 90);
  assert.strictEqual(U.ariaLabel(old), 'Score 90 %, 1 deduction');
  assert.deepStrictEqual([...S.deductions(old)].map(d => U.deductionText(d)), ['Neighbour reports stopped −10']);
});

t('cellHtml: no result is a muted dash with no action', () => {
  const html = U.cellHtml(null);
  assert.ok(html.includes('—') && !html.includes('data-action'), html);
});

t('cellHtml never carries the observer’s text (a hostile name stays out)', () => {
  const html = U.cellHtml(S.compute(twoDed, deps()));
  assert.ok(!html.includes('<img') && !html.includes('Two') && !html.includes('AA01'), html);
});

t('deductionText: the label and a real minus sign', () => {
  assert.strictEqual(U.deductionText({ label: 'Position missing', lost: 20 }), 'Position missing −20');
});

t('breakdownContent: deductions largest first, as buttons opening their help topic', () => {
  const r = S.compute(twoDed, deps());
  const got = [];
  const body = U.breakdownContent(r, twoDed, ctx.document, { onHelp: (topic, btn) => got.push([topic, btn]) });
  assert.ok(cls(body, 'obs-score-breakdown'), body.className);
  const btns = all(body, n => n.tagName === 'BUTTON');
  assert.deepStrictEqual(btns.map(b => all(b, n => cls(n, 'obs-score-ded-label'))[0].textContent), ['Position missing −20', 'Packets lag the status −10']);
  assert.deepStrictEqual(btns.map(b => b.getAttribute('data-help')), ['position', 'packets']);
  assert.ok(btns.every(b => b.type === 'button' && cls(b, 'obs-score-ded')), 'real buttons');
  // A click opens the matching help and never reaches the row.
  let stopped = 0;
  btns[1].listeners.click[0]({ stopPropagation() { stopped++; }, preventDefault() {} });
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0][0], 'packets');
  assert.strictEqual(got[0][1], btns[1]);
  assert.strictEqual(stopped, 1, 'click stopped');
});

t('breakdownContent: the total, OK components, and n/a in muted text with the reason', () => {
  const r = S.compute(twoDed, deps());
  const body = U.breakdownContent(r, twoDed, ctx.document, {});
  const total = all(body, n => cls(n, 'obs-score-total'))[0];
  assert.strictEqual(total.textContent, '70 %');
  const na = all(body, n => cls(n, 'obs-score-na'));
  assert.deepStrictEqual(na.map(n => n.textContent), [
    'Clock: not measured — No clock data for this observer',
    'Neighbour reports: not used — Opt-in, and not on every device',
  ]);
  assert.ok(na.every(n => cls(n, 'text-muted')), 'muted');
  const ok = all(body, n => cls(n, 'obs-score-ok'));
  assert.deepStrictEqual(ok.map(n => n.textContent), ['Reporting — Status: Online']);
  assert.ok(!body.textContent.includes('<img'), 'hostile name is not in the breakdown');
});

t('breakdownContent: a perfect observer says there is nothing to fix', () => {
  const body = U.breakdownContent(S.compute(perfect, deps()), perfect, ctx.document, {});
  assert.strictEqual(all(body, n => n.tagName === 'BUTTON').length, 0);
  assert.ok(body.textContent.includes('Nothing to fix'), body.textContent);
});

t('breakdownContent: the offline cap is explained', () => {
  const body = U.breakdownContent(S.compute(offline, deps()), offline, ctx.document, {});
  assert.ok(all(body, n => cls(n, 'obs-score-capped')).length === 1, 'capped note');
  assert.ok(body.textContent.includes('capped at 30 %'), body.textContent);
});

t('topicContent: every topic has a title, steps and its own guide section', () => {
  const anchors = new Set();
  for (const topic of U.TOPICS) {
    const c = U.topicContent(topic, twoDed, ctx.document);
    assert.ok(c && typeof c.title === 'string' && c.title.length > 3, topic + ' title');
    const links = all(c.body, n => n.tagName === 'A');
    const guide = links.find(a => a.textContent === 'Full guide →');
    assert.ok(guide, topic + ': a Full guide link');
    assert.ok(guide.href.startsWith(REPO + '/blob/HEAD/docs/user-guide/owner-guide.md#'), guide.href);
    anchors.add(guide.href.split('#')[1]);
    assert.ok(links.every(a => a.getAttribute('rel') === 'noopener noreferrer'), topic + ' rel');
    if (topic !== 'position') assert.ok(all(c.body, n => n.tagName === 'LI').length >= 2, topic + ': at least two steps');
  }
  assert.strictEqual(anchors.size, U.TOPICS.length, 'each topic links to its own section: ' + [...anchors].join(', '));
});

t('topicContent: the guide links share #1182’s SOURCE_REPO_URL; without an https one there is no link', () => {
  assert.ok(REPO && /^https:\/\//.test(REPO), 'nav-drawer.js defines window.SOURCE_REPO_URL');
  const src = fs.readFileSync(path.join(__dirname, 'public/observer-score-ui.js'), 'utf8');
  assert.ok(!src.includes('github.com/'), 'observer-score-ui.js hardcodes no repository URL');
  const saved = ctx.window.SOURCE_REPO_URL;
  try {
    for (const bad of [undefined, 'javascript:alert(1)//']) {
      ctx.window.SOURCE_REPO_URL = bad;
      for (const topic of U.TOPICS) {
        const c = U.topicContent(topic, twoDed, ctx.document);
        assert.ok(c, topic + ': still has content');
        assert.ok(!all(c.body, n => n.tagName === 'A').some(a => /owner-guide/.test(a.href)), topic + ': no guide link for ' + bad);
        // position is #1182's helpContent, whose link row is #1199's.
        if (topic !== 'position') assert.strictEqual(all(c.body, n => cls(n, 'obs-pos-help-links')).length, 0, topic + ': no empty link row');
      }
    }
  } finally { ctx.window.SOURCE_REPO_URL = saved; }
});

t('topicContent: position is #1182’s help, unchanged', () => {
  const c = U.topicContent('position', twoDed, ctx.document);
  assert.ok(c.body.textContent.includes('set lat') && c.body.textContent.includes('set advert.loc prefs'), 'the #1182 text');
  assert.strictEqual(c.testid, 'obs-position-help');
});

t('topicContent: an unknown topic is null (no empty sheet)', () => {
  assert.strictEqual(U.topicContent('nope', twoDed, ctx.document), null);
});

t('topicContent: a hostile name stays text', () => {
  for (const topic of U.TOPICS) {
    const c = U.topicContent(topic, twoDed, ctx.document);
    assert.strictEqual(all(c.body, n => n.tagName === 'IMG').length, 0, topic);
  }
});

t('the guide has a section for every topic anchor', () => {
  const md = fs.readFileSync(path.join(__dirname, 'docs/user-guide/owner-guide.md'), 'utf8');
  const slug = h => h.trim().toLowerCase().replace(/[^\w\- ]+/g, '').replace(/ /g, '-');
  const slugs = new Set(md.split('\n').filter(l => /^#{2,4} /.test(l)).map(l => slug(l.replace(/^#+ /, ''))));
  for (const topic of U.TOPICS) {
    const a = U.topicContent(topic, twoDed, ctx.document).body;
    const href = all(a, n => n.tagName === 'A' && n.textContent === 'Full guide →')[0].href;
    assert.ok(slugs.has(href.split('#')[1]), topic + ': no guide heading for #' + href.split('#')[1]);
  }
});

// The PR #1205 review's F2–F6: the texts say what the ingestor does
// (cmd/ingestor/main.go: status is counted for any IATA, only the global
// observerIATAWhitelist drops it; the per-source iataFilter drops packets
// only; db.go normalizeReportTS: a neighbour report > 15 min ahead or with
// no time zone is not counted).
t('topic texts match the ingestor (IATA, region filters, neighbour report times, default weights)', () => {
  const text = topic => U.topicContent(topic, twoDed, ctx.document).body.textContent;
  const md = fs.readFileSync(path.join(__dirname, 'docs/user-guide/owner-guide.md'), 'utf8');
  for (const [where, s] of [['help', text('reporting') + text('packets') + text('clock') + text('clock-offset') + text('neighbors')], ['guide', md]]) {
    assert.ok(!/or the message is not counted|so set an IATA code|but not status|always has|dated in the future is dropped/.test(s), where + ': an old, wrong claim');
    assert.ok(s.includes('If the operator limits observers to some regions, the IATA code must be one of them.'), where + ': reporting IATA');
    assert.ok(s.includes('a per-source region filter drops packets but keeps status'), where + ': packets region filter');
    assert.ok(/global observer-region limit drops both/.test(s), where + ': the global limit drops both');
    assert.ok(/more than 15 minutes ahead, or with no time zone in its timestamp, is not counted/.test(s), where + ': neighbour report drop');
    assert.ok(/clock running behind makes reports look old/.test(s), where + ': a clock behind');
    assert.ok(/and so does the observer firmware/.test(s), where + ': clock wording');
    assert.ok(/[Aa]t the default weights/.test(s), where + ': default weights');
  }
});

// ── The deep link ──
t('parseSortLink: ?sort= and ?dir=, unknown values ignored', () => {
  const p = h => JSON.parse(JSON.stringify(U.parseSortLink(h)));
  assert.deepStrictEqual(p('#/observers?sort=score'), { column: 'score', direction: null });
  assert.deepStrictEqual(p('#/observers?sort=score&dir=asc'), { column: 'score', direction: 'asc' });
  assert.deepStrictEqual(p('#/observers?position=none&sort=last_seen&dir=DESC'), { column: 'last_seen', direction: 'desc' });
  assert.deepStrictEqual(p('#/observers?sort=score&dir=sideways'), { column: 'score', direction: null });
  assert.strictEqual(U.parseSortLink('#/observers'), null);
  assert.strictEqual(U.parseSortLink('#/observers?sort='), null);
  assert.strictEqual(U.parseSortLink('#/observers?sort=x"]<img>'), null, 'not a sort key');
});

t('withSortLink: sets sort and dir, keeps the other params in order', () => {
  assert.strictEqual(U.withSortLink('#/observers', 'score', 'asc'), '#/observers?sort=score&dir=asc');
  assert.strictEqual(U.withSortLink('#/observers?region=CPH&position=none', 'score', 'desc'), '#/observers?region=CPH&position=none&sort=score&dir=desc');
  assert.strictEqual(U.withSortLink('#/observers?sort=name&dir=asc&position=gps', 'score', 'desc'), '#/observers?sort=score&dir=desc&position=gps');
  // And #1182's position filter still composes with it.
  assert.strictEqual(P.withPositionFilter('#/observers?sort=score&dir=asc', 'none'), '#/observers?sort=score&dir=asc&position=none');
});

// ── Wiring (source checks; the E2E suite drives the page) ──
const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
t('index.html loads observer-score-ui.js after observer-score.js and before observers.js', () => {
  const html = read('public/index.html');
  const a = html.indexOf('src="observer-score.js'), b = html.indexOf('src="observer-score-ui.js'), c = html.indexOf('src="observers.js');
  assert.ok(a > 0 && b > a && c > b, [a, b, c].join(' '));
});

t('observers.js: a numeric Score column right after Status, priority 2', () => {
  const src = read('public/observers.js');
  const head = src.match(/<thead><tr>([\s\S]*?)<\/tr><\/thead>/)[1];
  const keys = [...head.matchAll(/data-sort-key="([^"]+)"/g)].map(m => m[1]);
  assert.deepStrictEqual(keys.slice(0, 3), ['status', 'score', 'name']);
  assert.ok(/<th scope="col" data-priority="2" data-sort-key="score" data-type="numeric"[^>]*>Score<\/th>/.test(head), 'the Score th');
});

t('observers.js scores once per load (computeAll), not per row', () => {
  const src = read('public/observers.js');
  assert.strictEqual((src.match(/ObserverScore\.computeAll\(/g) || []).length, 1, 'one computeAll');
  assert.ok(!/ObserverScore\.compute\(/.test(src), 'no per-row compute');
});

t('CSS: the bands are variables defaulting to the status colours, mapped in the customizer', () => {
  const css = read('public/style.css');
  assert.match(css, /--obs-score-good:\s*var\(--status-green\);/);
  assert.match(css, /--obs-score-warn:\s*var\(--status-amber\);/);
  assert.match(css, /--obs-score-bad:\s*var\(--status-red\);/);
  for (const b of ['good', 'warn', 'bad']) {
    const rule = css.match(new RegExp('\\.obs-score-' + b + '\\s*\\{([^}]*)\\}'));
    assert.ok(rule, '.obs-score-' + b);
    assert.match(rule[1], new RegExp('--obs-score-band:\\s*var\\(--obs-score-' + b + '\\)'));
  }
  for (let i = 0; i <= 10; i++) assert.ok(css.includes('.obs-score[data-w="' + i + '"] { --obs-score-pct: ' + i * 10 + '%; }'), 'bar decile ' + i);
  const rule = css.match(/\.obs-score\s*\{([^}]*)\}/)[1];
  assert.ok(!/#[0-9a-f]{3,8}\b|rgb\(/i.test(rule), 'no hardcoded colour in .obs-score');
  const cz = read('public/customize-v2.js');
  for (const [k, v] of [['obsScoreGood', 'good'], ['obsScoreWarn', 'warn'], ['obsScoreBad', 'bad']]) {
    assert.ok(cz.includes(k + ": '--obs-score-" + v + "'"), k + ' in THEME_CSS_MAP');
    assert.ok(new RegExp('ADVANCED_KEYS = \\[[^\\]]*\'' + k + '\'').test(cz), k + ' in ADVANCED_KEYS');
  }
});

// #1854: one cold run of 2,000 cells against 10 ms failed on a loaded
// machine (14 and 18 ms) without a fault in the code. The fault it guards,
// a cell that builds an Intl.NumberFormat for its number, is now counted:
// all 8,000 cells (2,000 drawn 4 times) may construct at most 2 formatters
// together, a fixed number whatever the cell count. A loose clock check
// stays as a second guard: each sample draws the 2,000 cells 4 times (about
// 4 ms on a quiet machine), and the median of 5 samples after a warm-up
// must stay under 40 ms.
t('perf: 2,000 score cells as strings, drawn 4 times: at most 2 Intl.NumberFormat constructions for all cells, under 40 ms (median of 5)', () => {
  const list = [];
  for (let i = 0; i < 2000; i++) list.push(Object.assign({}, twoDed, { id: 'P' + i, hasPosition: i % 3 === 0 }));
  const map = S.computeAll(list, deps());
  const cells = () => { let n = 0; for (let k = 0; k < 4; k++) for (const o of list) n += U.cellHtml(map.get(o.id)).length; return n; };
  const built = intlCount.numberFormat;
  cells(); // warm-up, and the counted pass
  const perCells = intlCount.numberFormat - built;
  assert.ok(perCells <= 2, perCells + ' Intl.NumberFormat constructions for 8,000 cells');
  const times = [];
  for (let k = 0; k < 5; k++) {
    const t0 = process.hrtime.bigint();
    const n = cells();
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    assert.ok(n > 0);
  }
  times.sort((x, y) => x - y);
  assert.ok(times[2] < 40, 'median ' + times[2].toFixed(2) + ' ms (runs ' + times.map((x) => x.toFixed(2)).join(', ') + ')');
});

// A browser fires a <dialog>'s `close` event as a queued task, not inside
// close(). This fake does the same (the queue runs on flush()), so a sheet
// that only leaves the DOM in its close handler is still there right after
// the next one opens: the PR #1205 review's F1.
function dialogDoc() {
  const queue = [];
  function el(tag) {
    const node = {
      tagName: tag.toUpperCase(), children: [], attrs: {}, className: '', listeners: {}, parentNode: null, open: false, _text: '',
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
      removeChild(c) { this.children = this.children.filter(x => x !== c); c.parentNode = null; return c; },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === body; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      focus() { doc.activeElement = this; },
      showModal() { this.open = true; },
      close() {
        if (!this.open) return;
        this.open = false;
        queue.push(() => (this.listeners.close || []).forEach(fn => fn({ target: this })));
      },
      get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
    };
    return node;
  }
  const body = el('body');
  const doc = {
    body, activeElement: null,
    createElement: el,
    createElementNS: (_, tag) => el(tag),
    createTextNode: s => ({ tagName: '#text', children: [], textContent: String(s) }),
    flush() { while (queue.length) queue.shift()(); },
  };
  return doc;
}

t('openSheet: one sheet at a time, at once — the replaced dialog leaves the DOM synchronously (F1)', () => {
  const doc = dialogDoc();
  const win = { addEventListener() {}, removeEventListener() {} };
  const c = { window: win, document: doc, Number, Math, String, encodeURIComponent, decodeURIComponent, URLSearchParams };
  vm.createContext(c);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-approx.js'), 'utf8'), c);
  const A = c.window.ObserverApprox;
  const anchor = doc.createElement('span');
  doc.body.appendChild(anchor);
  const first = A.openSheet(anchor, { title: 'One', body: doc.createElement('div'), testid: 'obs-score-breakdown' });
  assert.deepStrictEqual(doc.body.children.filter(n => n.tagName === 'DIALOG'), [first]);
  const second = A.openSheet(anchor, { title: 'Two', body: doc.createElement('div'), testid: 'obs-help', topic: 'packets' });
  // Before the queued close event runs: only the new sheet is in the DOM.
  assert.deepStrictEqual(doc.body.children.filter(n => n.tagName === 'DIALOG').map(n => n.getAttribute('data-testid')), ['obs-help']);
  assert.strictEqual(first.open, false, 'the replaced sheet is closed');
  assert.strictEqual(first.parentNode, null, 'the replaced sheet is detached');
  // The late close event of the first sheet changes nothing: the new one
  // stays open, keeps its focus, and the anchor does not steal it back.
  const focused = doc.activeElement;
  doc.flush();
  assert.strictEqual(second.open, true);
  assert.strictEqual(second.parentNode, doc.body);
  assert.strictEqual(doc.activeElement, focused, 'focus stays in the new sheet');
  // Closing the second sheet returns focus to the anchor.
  second.close();
  doc.flush();
  assert.strictEqual(second.parentNode, null);
  assert.strictEqual(doc.activeElement, anchor);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
