/* #1780 M1 — repeater badges, client side: public/node-badges.js run in
 * vm.createContext (the real file). Labels and sentences with their
 * numbers, the Areas (DAGI) deep link, My Mesh's "+N", textContent only
 * (hostile names), the one request per page load and the fill of a slot.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

// A small DOM: innerHTML is refused, so every text must go in as text.
function fakeDoc() {
  const doc = {};
  function node(tag) {
    const n = {
      tagName: String(tag).toUpperCase(), children: [], attrs: {}, className: '', hidden: false, _text: '', parentNode: null, ownerDocument: doc,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      removeAttribute(k) { delete this.attrs[k]; },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      replaceChildren(...cs) { this.children = []; cs.forEach(c => this.appendChild(c)); },
      get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      get isConnected() { let p = this; while (p.parentNode) p = p.parentNode; return p === doc.body; },
    };
    Object.defineProperty(n, 'innerHTML', { get() { throw new Error('innerHTML read'); }, set() { throw new Error('innerHTML set'); } });
    return n;
  }
  doc.createElement = node;
  doc.createElementNS = (ns, tag) => node(tag);
  doc.body = node('body');
  return doc;
}
function all(n, pred, out) {
  out = out || [];
  if (pred(n)) out.push(n);
  (n.children || []).forEach(c => all(c, pred, out));
  return out;
}

function load(fetchImpl, win) {
  const ctx = { window: Object.assign({}, win || {}), Promise, Map, Math, Number, String, Array, Date, encodeURIComponent };
  ctx.window.fetch = fetchImpl;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/node-badges.js'), 'utf8'), ctx);
  return ctx.window.NodeBadges;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const ok = (resp) => Promise.resolve({ ok: true, json: () => Promise.resolve(resp) });

const HOSTILE = '<img src=x onerror=alert(1)>';
const area = (layer, param, code, name) => ({ layer, param, code, name });
const NJ = area('region', 'dkregion', '1081', 'Region Nordjylland');
const MJ = { code: '1082', name: 'Region Midtjylland' };
const links = { kind: 'links', area: NJ, other: MJ, share: 0.95, packets: 1234, hours: 168 };
const hub = { kind: 'hub', area: area('kommune', 'kommune', '0851', 'Aalborg'), score: 0.25 };
const busiest = { kind: 'busiest', area: area('kommune', 'kommune', '0851', 'Aalborg'), passedOn: 812 };
const depends = { kind: 'depends', area: area('landsdel', 'landsdel', '218548', 'Landsdel Nordjylland'), cutOff: 41 };

(async () => {
  console.log('── node-badges.js (#1780) ──');
  const B = load(() => Promise.reject(new Error('unused')));

  await t('labels; "Region " and "Landsdel " dropped in the pill (F4)', () => {
    assert.strictEqual(B.label(links), 'Links Nordjylland and Midtjylland');
    assert.strictEqual(B.label(Object.assign({}, links, { area: area('landsdel', 'landsdel', 'x', 'Landsdel Vest- og Sydsjælland'), other: { name: 'Landsdel Københavns omegn' } })),
      'Links Vest- og Sydsjælland and Københavns omegn');
    assert.strictEqual(B.label(hub), 'Main hub in Aalborg');
    assert.strictEqual(B.label(busiest), 'Key relay in Aalborg');
    assert.strictEqual(B.label(depends), '41 repeaters depend on it');
    assert.strictEqual(B.label({ kind: 'depends', cutOff: 1 }), '1 repeater depends on it');
    assert.strictEqual(B.label({ kind: 'unknown' }), '');
  });

  await t('sentences carry the real number, the full names and the period', () => {
    assert.strictEqual(B.sentence(links), 'Carries 95% of the traffic heard between Region Nordjylland and Region Midtjylland (1,234 packets crossed in the last 7 days).');
    assert.match(B.sentence(Object.assign({}, links, { share: 0.36 })), /^Carries 36% of the traffic heard between/);
    assert.match(B.sentence(Object.assign({}, links, { hours: 36 })), /crossed in the last 36 hours\)\.$/);
    assert.match(B.sentence(Object.assign({}, links, { hours: 0 })), /crossed in all the traffic the server holds\)\.$/);
    assert.strictEqual(B.sentence(hub), 'More of the mesh’s shortest routes go through this repeater than through any other in Aalborg (bridge score 25.0%).');
    assert.strictEqual(B.sentence(busiest), 'Other repeaters passed on 812 packets from this one in the last 24 hours. The badge goes to the leader in Aalborg and stays with it while the counts are close.');
    assert.strictEqual(B.sentence(depends), '41 repeaters have their only known link to the rest of the mesh through this one. A second path would help.');
    assert.doesNotMatch(B.sentence(busiest) + B.sentence(hub), /best|busiest|busier/i);
  });

  await t('period words', () => {
    assert.strictEqual(B.period(24), 'in the last 24 hours');
    assert.strictEqual(B.period(48), 'in the last 2 days');
    assert.strictEqual(B.period(1), 'in the last 1 hour');
    assert.strictEqual(B.period(null), 'in all the traffic the server holds');
  });

  await t('several pairs: the others are named', () => {
    const b = Object.assign({}, links, { also: [{ area: area('landsdel', 'landsdel', '218548', 'Landsdel Nordjylland'), other: { code: '218546', name: 'Landsdel Østjylland' }, share: 0.6, packets: 300 }] });
    assert.match(B.sentence(b), / Also carries the most traffic between Landsdel Nordjylland and Landsdel Østjylland \(60%\)\.$/);
    assert.doesNotMatch(B.sentence(b), /busiest/i, 'no "busiest" (#1829 M1, #1849)');
  });

  await t('two extra pairs: both are named, in order (#1849 M1)', () => {
    const b = Object.assign({}, links, { also: [
      { area: area('landsdel', 'landsdel', '218548', 'Landsdel Nordjylland'), other: { code: '218546', name: 'Landsdel Østjylland' }, share: 0.6, packets: 300 },
      { area: area('landsdel', 'landsdel', '218546', 'Landsdel Østjylland'), other: { code: '218547', name: 'Landsdel Sydjylland' }, share: 0.25, packets: 120 },
    ] });
    assert.match(B.sentence(b), / Also carries the most traffic between Landsdel Nordjylland and Landsdel Østjylland \(60%\), Landsdel Østjylland and Landsdel Sydjylland \(25%\)\.$/);
  });

  await t('the user guide says the same about the other pairs (#1849)', () => {
    const md = require('fs').readFileSync(require('path').join(__dirname, 'docs/user-guide/nodes.md'), 'utf8');
    const linksLine = md.split('\n').find((l) => l.startsWith('- **Links '));
    assert.ok(linksLine, 'the Links badge line');
    assert.match(linksLine, /When it also carries the most traffic between other pairs, the sentence names them with its share of each\./);
    assert.doesNotMatch(md, /busiest between/i);
  });

  await t('the link is the Areas (DAGI) tab deep link for the area', () => {
    assert.strictEqual(B.href(links), '#/analytics?tab=dagi-areas&dkregion=1081');
    assert.strictEqual(B.href(busiest), '#/analytics?tab=dagi-areas&kommune=0851');
    assert.strictEqual(B.href(depends), '#/analytics?tab=dagi-areas&landsdel=218548');
    assert.strictEqual(B.href({ kind: 'hub', area: { param: 'kommune', code: '0851&x=<1>' } }), '#/analytics?tab=dagi-areas&kommune=0851%26x%3D%3C1%3E');
    assert.strictEqual(B.href({ kind: 'hub' }), '');
  });

  await t('My Mesh: the first two and +N', () => {
    const c = B.compact([links, hub, busiest, depends]);
    assert.deepStrictEqual(c.shown.map(b => b.kind), ['links', 'hub']);
    assert.strictEqual(c.more, 2);
    assert.strictEqual(B.compact([links]).more, 0);
    assert.strictEqual(B.compact(null).shown.length, 0);
  });

  await t('index: by lower-case key, unknown kinds dropped, junk is empty', () => {
    const m = B.index({ nodes: [{ pubkey: 'AB', badges: [links, { kind: 'nope' }] }, { pubkey: 'cd', badges: [] }, null] });
    assert.strictEqual(m.size, 1);
    assert.strictEqual(m.get('ab').map(b => b.kind).join(), 'links');
    assert.strictEqual(B.index(null).size, 0);
    assert.strictEqual(B.index({ nodes: 'x' }).size, 0);
  });

  await t('the wide node page list: pill links and visible sentences, names as text', () => {
    const doc = fakeDoc();
    const evil = Object.assign({}, links, { area: area('region', 'dkregion', '1081', HOSTILE), other: { code: 'x', name: HOSTILE } });
    const ul = B.listEl(doc, [evil, depends]);
    const pills = all(ul, n => /node-badge /.test(n.className + ' ') && n.tagName === 'A');
    assert.strictEqual(pills.length, 2);
    assert.strictEqual(pills[0].getAttribute('href'), '#/analytics?tab=dagi-areas&dkregion=1081');
    assert.ok(ul.textContent.includes(HOSTILE), 'the name is shown as text');
    assert.strictEqual(all(ul, n => n.className === 'node-badge-why').length, 2, 'each badge explains itself in visible text');
    const uses = all(ul, n => n.tagName === 'USE').map(n => n.getAttribute('href'));
    assert.deepStrictEqual(uses, ['/icons/phosphor-sprite.svg#ph-link', '/icons/phosphor-sprite.svg#ph-path']);
    assert.strictEqual(B.listEl(doc, []), null);
  });

  await t('the narrow node page fold: every pill in the summary, the sentences and links behind one tap (F3)', () => {
    const doc = fakeDoc();
    const d = B.foldEl(doc, [links, hub, busiest, depends]);
    assert.strictEqual(d.tagName, 'DETAILS');
    const summary = d.children[0];
    assert.strictEqual(all(summary, n => n.getAttribute && n.getAttribute('data-kind')).length, 4, 'all pills stay visible');
    assert.strictEqual(all(summary, n => n.tagName === 'A').length, 0, 'no link inside the summary: a tap opens it');
    const body = d.children[1];
    assert.strictEqual(all(body, n => n.className === 'node-badge-why').length, 4);
    assert.deepStrictEqual(all(body, n => n.tagName === 'A').map(a => a.getAttribute('href')),
      ['#/analytics?tab=dagi-areas&dkregion=1081', '#/analytics?tab=dagi-areas&kommune=0851', '#/analytics?tab=dagi-areas&kommune=0851', '#/analytics?tab=dagi-areas&landsdel=218548']);
    assert.strictEqual(B.foldEl(doc, []), null);
  });

  await t('the My Mesh line: two pills and +N, and the narrow variant one pill and +N (F4)', () => {
    const doc = fakeDoc();
    const d = B.lineEl(doc, [links, hub, busiest]);
    assert.strictEqual(d.tagName, 'DETAILS');
    const summary = d.children[0];
    const pills = all(summary, n => n.getAttribute && n.getAttribute('data-kind'));
    assert.strictEqual(pills.length, 2);
    assert.ok(/node-badge-2nd/.test(pills[1].className), 'the second pill is the one a narrow card hides');
    assert.strictEqual(all(summary, n => /node-badge-more-wide/.test(n.className))[0].textContent, '+1');
    assert.strictEqual(all(summary, n => /node-badge-more-narrow/.test(n.className))[0].textContent, '+2');
    assert.strictEqual(all(summary, n => n.tagName === 'A').length, 0, 'no link inside the summary: a tap opens it');
    assert.strictEqual(all(d.children[1], n => n.className === 'node-badge-why').length, 3);
    const one = B.lineEl(doc, [links]).children[0];
    assert.strictEqual(all(one, n => /node-badge-more/.test(n.className)).length, 0, 'one badge: no +N');
  });

  await t('labelsFit: both pills only when no label is cut (F4)', () => {
    assert.strictEqual(B.labelsFit([{ scrollWidth: 100, clientWidth: 100 }, { scrollWidth: 80, clientWidth: 81 }]), true);
    assert.strictEqual(B.labelsFit([{ scrollWidth: 100, clientWidth: 100 }, { scrollWidth: 80, clientWidth: 20 }]), false);
  });

  await t('one request while fresh; a 404 or a failure is no badge', async () => {
    let calls = 0;
    const resp = { nodes: [{ pubkey: 'aa', badges: [links] }] };
    const N = load(() => { calls++; return ok(resp); });
    const [a, b] = await Promise.all([N.load(), N.load()]);
    await N.load();
    assert.strictEqual(calls, 1);
    assert.strictEqual(a, b);
    assert.strictEqual(N.peek('AA').map(x => x.kind).join(), 'links');
    assert.strictEqual(N.peek('bb').length, 0);
    const off = load(() => Promise.resolve({ ok: false, status: 404 }));
    assert.strictEqual((await off.load()).size, 0);
    const down = load(() => Promise.reject(new Error('net')));
    assert.strictEqual((await down.load()).size, 0);
  });

  await t('a good answer is kept 10 minutes, then asked again at the next drawing (F6)', async () => {
    let calls = 0, now = 1000;
    const N = load(() => { calls++; return ok({ linksBuiltAt: '2026-12-30T05:00:00Z', trafficBuiltAt: '2026-12-30T05:00:00Z', areasAt: '2026-12-30T05:00:00Z', nodes: [{ pubkey: 'aa', badges: [calls === 1 ? links : hub] }] }); });
    N.setClock(() => now);
    await N.load();
    now += N.KEEP_MS - 1;
    assert.ok(N.peek('aa'), 'still fresh');
    await N.load();
    assert.strictEqual(calls, 1);
    now += 1;
    assert.strictEqual(N.peek('aa'), null, 'stale: not drawn from');
    await N.load();
    assert.strictEqual(calls, 2);
    assert.strictEqual(N.peek('aa')[0].kind, 'hub', 'the new answer');
  });

  await t('a failure is never kept: tried again at the next drawing, at most once a minute (F6)', async () => {
    let calls = 0, now = 1000, fail = true;
    const N = load(() => { calls++; return fail ? Promise.reject(new Error('net')) : ok({ nodes: [{ pubkey: 'aa', badges: [links] }] }); });
    N.setClock(() => now);
    await N.load();
    assert.strictEqual(calls, 1);
    now += N.RETRY_MS - 1;
    assert.strictEqual((await N.load()).size, 0);
    assert.strictEqual(calls, 1, 'not again within a minute');
    now += 1;
    fail = false;
    await N.load();
    assert.strictEqual(calls, 2);
    assert.ok(N.peek('aa'), 'the retry was kept');
  });

  await t('no request when the client config says the badges are off (F7)', async () => {
    let calls = 0;
    const N = load(() => { calls++; return ok({ nodes: [] }); }, { MC_NODE_BADGES: false, MeshConfigReady: Promise.resolve() });
    assert.strictEqual((await N.load()).size, 0);
    assert.strictEqual(calls, 0);
    let resolveCfg;
    const win = { MeshConfigReady: new Promise((r) => { resolveCfg = r; }) };
    const N2 = load(() => { calls++; return ok({ nodes: [] }); }, win);
    const p = N2.load();
    await tick();
    assert.strictEqual(calls, 0, 'waits for the client config');
    resolveCfg();
    await p;
    assert.strictEqual(calls, 1, 'asks when the config did not say off');
  });

  await t('fill: a slot waiting to reopen loses its mark when the answer has no badges for it (#1960)', async () => {
    const N = load(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ nodes: [{ pubkey: 'bb', badges: [links] }] }) }));
    const doc = fakeDoc();
    const empty = doc.createElement('div'); empty.hidden = true; doc.body.appendChild(empty);
    const full = doc.createElement('div'); full.hidden = true; doc.body.appendChild(full);
    N.fill(empty, 'aa', 'fold', { reopen: true });
    N.fill(full, 'bb', 'fold', { reopen: true });
    assert.strictEqual(empty.getAttribute('data-reopen-badges'), '', 'waiting: marked');
    await N.load();
    await tick();
    assert.strictEqual(empty.hidden, true, 'no badges: the slot stays hidden');
    assert.strictEqual(empty.getAttribute('data-reopen-badges'), null, 'no badges: the mark goes, so a later fold does not open by itself');
    assert.strictEqual(full.getAttribute('data-reopen-badges'), null, 'with badges the mark goes too');
    assert.strictEqual(full.children[0].open, true);
  });

  await t('fill: a slot in the page fills when the answer lands; a detached one does not', async () => {
    let resolve;
    const N = load(() => new Promise(r => { resolve = r; }));
    const doc = fakeDoc();
    const inPage = doc.createElement('div'); inPage.hidden = true; doc.body.appendChild(inPage);
    const reopened = doc.createElement('div'); reopened.hidden = true; doc.body.appendChild(reopened);
    N.fill(reopened, 'aa', 'fold', { reopen: true });
    const gone = doc.createElement('div'); gone.hidden = true;
    N.fill(inPage, 'AA', 'list');
    N.fill(gone, 'aa', 'list');
    await tick();
    resolve({ ok: true, json: () => Promise.resolve({ nodes: [{ pubkey: 'aa', badges: [links, depends] }] }) });
    await N.load();
    await tick();
    assert.strictEqual(inPage.hidden, false);
    assert.strictEqual(reopened.children[0].open, true, 'a late badge answer restores the open fold');
    assert.strictEqual(all(inPage, n => n.className === 'node-badges-item').length, 2);
    assert.strictEqual(gone.hidden, true, 'a slot that left the page stays untouched');
    // Once loaded, a new slot (a card built off the document) fills at once.
    const card = doc.createElement('div'); card.hidden = true;
    N.fill(card, 'aa', 'line');
    assert.strictEqual(card.hidden, false);
    assert.strictEqual(card.children[0].className, 'node-badges-line');
    const fold = doc.createElement('div'); fold.hidden = true;
    N.fill(fold, 'aa', 'fold');
    assert.strictEqual(fold.children[0].className, 'node-badges-fold');
    // No badge: the slot stays hidden and empty.
    const none = doc.createElement('div'); none.hidden = true;
    N.fill(none, 'cc', 'list');
    assert.strictEqual(none.hidden, true);
    assert.strictEqual(none.children.length, 0);
  });

  // #1834: the Badges page (Tools › Fun) tells off, failed and empty apart,
  // offers "Try again", shows the rules of the answer and names the kinds.
  await t('#1834 state: idle, ok, failed, off (client config or 404)', async () => {
    const N = load(() => ok({ rules: { minCutOff: 3 }, nodes: [] }));
    assert.strictEqual(N.state(), 'idle');
    assert.strictEqual(N.rules(), null);
    await N.load();
    assert.strictEqual(N.state(), 'ok');
    assert.strictEqual(N.rules().minCutOff, 3, 'the rules of the answer are kept');
    const down = load(() => Promise.reject(new Error('net')));
    await down.load();
    assert.strictEqual(down.state(), 'failed');
    await down.load();
    assert.strictEqual(down.state(), 'failed', 'still failed inside the retry minute');
    const gone = load(() => Promise.resolve({ ok: false, status: 404 }));
    await gone.load();
    assert.strictEqual(gone.state(), 'off', 'the server says DAGI or the badges are off');
    const err = load(() => Promise.resolve({ ok: false, status: 500 }));
    await err.load();
    assert.strictEqual(err.state(), 'failed');
    const cfgOff = load(() => ok({ nodes: [] }), { MC_NODE_BADGES: false });
    await cfgOff.load();
    assert.strictEqual(cfgOff.state(), 'off');
  });

  await t('#1834 retry: "Try again" asks at once, inside the retry minute', async () => {
    let calls = 0, fail = true;
    const N = load(() => { calls++; return fail ? Promise.reject(new Error('net')) : ok({ nodes: [{ pubkey: 'aa', badges: [links] }] }); });
    N.setClock(() => 5000);
    await N.load();
    assert.strictEqual(calls, 1);
    fail = false;
    const m = await N.retry();
    assert.strictEqual(calls, 2, 'asked again although the minute has not passed');
    assert.strictEqual(m.get('aa')[0].kind, 'links');
    assert.strictEqual(N.state(), 'ok');
    await N.retry();
    assert.strictEqual(calls, 2, 'a fresh answer is not asked for again');
  });

  await t('#1834 the kinds and their shown names ("Key relay" is busiest; #1817 "Firewall")', () => {
    assert.deepStrictEqual(Array.from(B.KINDS), ['links', 'hub', 'busiest', 'depends', 'firewall']);
    assert.deepStrictEqual(Object.assign({}, B.NAMES), { links: 'Links', hub: 'Main hub', busiest: 'Key relay', depends: 'Depend on it', firewall: 'Firewall' });
  });

  await t('#1834 short: one line with only the number behind the badge', () => {
    assert.strictEqual(B.short(links), 'Carries 95% of the traffic between them');
    const two = Object.assign({}, links, { also: [{ area: NJ, other: MJ, share: 0.4, packets: 300 }] });
    assert.strictEqual(B.short(two), 'Carries 95% of the traffic between them (+1 more pair)');
    assert.strictEqual(B.short(Object.assign({}, two, { also: [two.also[0], two.also[0]] })), 'Carries 95% of the traffic between them (+2 more pairs)');
    assert.strictEqual(B.short({ kind: 'hub', score: 0.207 }), 'Bridge score 20.7%');
    assert.strictEqual(B.short({ kind: 'busiest', passedOn: 2976 }), '2,976 packets passed on by others in 24 hours');
    assert.strictEqual(B.short({ kind: 'depends', cutOff: 4 }), '4 repeaters depend on it');
    assert.strictEqual(B.short({ kind: 'depends', cutOff: 1 }), '1 repeater depends on it');
    assert.strictEqual(B.short({ kind: 'nope' }), '');
    assert.strictEqual(B.short(null), '');
  });

  await t('#1834 whyEl and kindIcon are shared: the Why? fold holds the existing sentences and Areas links', () => {
    const doc = fakeDoc();
    const ul = B.whyEl(doc, [links, depends]);
    assert.strictEqual(all(ul, n => n.className === 'node-badge-why').map(n => n.textContent).join('|'), B.sentence(links) + '|' + B.sentence(depends));
    assert.strictEqual(all(ul, n => n.tagName === 'A').length, 2, 'one Areas link per badge with an area');
    const svg = B.kindIcon(doc, 'hub');
    assert.strictEqual(svg.children[0].getAttribute('href'), '/icons/phosphor-sprite.svg#ph-share-network');
    assert.strictEqual(B.kindIcon(doc, 'nope'), null);
  });

  await t('#1834 rule: how a repeater gets each badge, with the limits and the period of the answer', () => {
    const R = { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2, hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3 };
    const l = B.rule('links', R, 168);
    assert.match(l, /most packets between two regions or two landsdele/);
    assert.match(l, /at least 100 packets crossed in the last 7 days/);
    assert.match(B.rule('links', R, 0), /in all the traffic the server holds/);
    assert.match(B.rule('links', R, null), /at least 100 packets crossed\./, 'no links badge: no period claimed');
    const h = B.rule('hub', R);
    assert.match(h, /highest bridge score in its kommune/);
    assert.match(h, /at least 5% and 1\.5 times/);
    assert.match(h, /below 4% or 1\.3 times/);
    assert.match(h, /at least 3 active repeaters/);
    const k = B.rule('busiest', R);
    assert.match(k, /in the last 24 hours/);
    assert.match(k, /at least 50/);
    assert.match(k, /10% ahead on 2 area passes in a row/);
    const d = B.rule('depends', R);
    assert.match(d, /at least 3 repeaters off the main network/);
    assert.match(d, /not a prize/);
    assert.match(d, /second path/);
    assert.strictEqual(B.rule('hub', null), '');
    assert.strictEqual(B.rule('nope', R), '');
  });

  await t('wired in: node page (page, side pane, slide-over) and My Mesh, the load at route entry', () => {
    const nodes = fs.readFileSync(path.join(__dirname, 'public/nodes.js'), 'utf8');
    assert.strictEqual((nodes.match(/data-node-badges hidden/g) || []).length, 3);
    assert.strictEqual((nodes.match(/fillRepeaterBadges\(body, n, false, badgesOpen\)/g) || []).length, 1, 'the full page, with the fold the reader had open (#1954)');
    // The slide-over and the side pane are narrow on a wide screen too: they always fold.
    assert.strictEqual((nodes.match(/fillRepeaterBadges\(body, n, true, badgesOpen\)/g) || []).length, 1, 'slide-over, with the fold the reader had open (#1960)');
    assert.strictEqual((nodes.match(/fillRepeaterBadges\(panel, n, true, badgesOpen\)/g) || []).length, 1, 'side pane');
    assert.match(nodes, /matchMedia\('\(max-width: 767px\)'\)/);
    assert.match(nodes, /narrow \? 'fold' : 'list'/);
    const init = nodes.slice(nodes.indexOf('function init(app, routeParam)'), nodes.indexOf('function init(app, routeParam)') + 1200);
    assert.match(init, /window\.NodeBadges\.load\(\)/, 'nodes.js starts the request at route entry');
    const mm = fs.readFileSync(path.join(__dirname, 'public/my-mesh-overview.js'), 'utf8');
    assert.match(mm, /B\.fill\(slot, c\.key, 'line', \{ cacheOnly: true \}\)/);
    assert.match(mm, /t\.closest\('\.node-badges-line'\)/, 'a tap on the line does not open the node');
    const home = fs.readFileSync(path.join(__dirname, 'public/home.js'), 'utf8');
    assert.match(home, /badges: window\.NodeBadges \|\| null/);
    assert.match(home, /window\.NodeBadges\.load\(\)/, 'home starts the request at route entry');
    const roles = fs.readFileSync(path.join(__dirname, 'public/roles.js'), 'utf8');
    assert.match(roles, /window\.MC_NODE_BADGES = cfg\.nodeBadges === true/);
    const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
    assert.ok(html.indexOf('node-badges.js') > 0 && html.indexOf('node-badges.js') < html.indexOf('my-mesh-overview.js'));
  });

  await t('icons exist in the sprite; colours are theme variables', () => {
    const sprite = fs.readFileSync(path.join(__dirname, 'public/icons/phosphor-sprite.svg'), 'utf8');
    for (const id of ['ph-link', 'ph-share-network', 'ph-pulse', 'ph-path', 'ph-caret-down']) assert.ok(sprite.includes('id="' + id + '"'), id);
    const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
    const block = css.slice(css.indexOf('/* #1780'));
    assert.ok(block.length > 100);
    assert.doesNotMatch(block.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-f]{3,6}\b/i, 'no hex colour');
    assert.match(block, /summary\.is-one \.node-badge-2nd/);
  });

  // #1948: which kinds the server has not counted yet, from the answer's own
  // timestamps and rules (no server field of its own).
  const T = '2026-12-30T05:00:00Z';
  const FWRULES = { linkMinPackets: 100, firewall: { maxHop: 4 } };
  const same = (a, b) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b));
  const answer = (o) => Object.assign({ nodes: [], rules: FWRULES }, o);
  const ALLAT = { linksBuiltAt: T, trafficBuiltAt: T, areasAt: T, firewallAt: T };
  const without = (k) => { const a = Object.assign({}, ALLAT); delete a[k]; return a; };

  await t('#1948 status: nothing counted, one kind missing, all counted, empty or not', () => {
    // The page's real case: links and areas set, traffic and firewall missing, no node.
    let s = B.status(answer({ linksBuiltAt: T, areasAt: T }));
    assert.strictEqual(s.starting, true);
    same(s.kinds, ['links', 'busiest', 'firewall']);
    // Only firewall missing, no node: the first count is done, so not "starting".
    s = B.status(answer(without('firewallAt')));
    assert.strictEqual(s.starting, false);
    same(s.kinds, ['firewall']);
    // Everything counted, nobody holds a badge: nothing is pending.
    s = B.status(answer(ALLAT));
    assert.strictEqual(s.starting, false);
    same(s.kinds, []);
    // Each timestamp gates its own kinds.
    same(B.status(answer(without('linksBuiltAt'))).kinds, ['depends']);
    same(B.status(answer(without('areasAt'))).kinds, ['hub', 'busiest']);
    same(B.status(answer(without('trafficBuiltAt'))).kinds, ['links', 'busiest']);
    // Without a timestamp but with a badge in the answer, the first count is not "starting".
    s = B.status(answer({ linksBuiltAt: T, areasAt: T, nodes: [{ pubkey: 'a'.repeat(64), badges: [{ kind: 'hub' }] }] }));
    assert.strictEqual(s.starting, false);
    same(s.kinds, ['links', 'busiest', 'firewall']);
  });

  await t('#1948 status: a kind that is off is never pending (no rules.firewall)', () => {
    const noFw = { nodes: [], rules: { linkMinPackets: 100 } };
    same(B.status(Object.assign({}, noFw, ALLAT)).kinds, []);
    same(B.status(Object.assign({}, noFw, without('areasAt'))).kinds, ['hub', 'busiest']);
    // The rules of an answer that has none: only the timestamps decide, firewall is off.
    same(B.status({ nodes: [], linksBuiltAt: T, trafficBuiltAt: T, areasAt: T }).kinds, []);
  });

  await t('#1948 status: anything that is not an answer is not pending', () => {
    [null, undefined, 'x', 5, []].forEach((x) => same(B.status(x), { kinds: [], starting: false, expired: [] }));
  });

  await t('#1948 pendingNote: the issue\'s words, one kind named, a long wait promises nothing', () => {
    const st = (kinds, starting) => ({ kinds, starting });
    assert.strictEqual(B.pendingNote(st([], false), 0), '');
    assert.strictEqual(B.pendingNote(st(['links', 'busiest', 'firewall'], true), 0),
      'The server has just started and is still counting. The badges come back in a few minutes.');
    assert.strictEqual(B.pendingNote(st(['firewall'], false), 0), 'Firewall is still being counted. The badges that are ready are shown.');
    assert.strictEqual(B.pendingNote(st(['hub', 'busiest'], false), 0), 'Main hub and Key relay are still being counted. The badges that are ready are shown.');
    assert.strictEqual(B.pendingNote(st(['links', 'hub', 'firewall'], false), 0), 'Links, Main hub and Firewall are still being counted. The badges that are ready are shown.');
    // After LONG_MS the promise of minutes is gone, in both states.
    const long = B.LONG_MS;
    assert.ok(long >= 5 * 60 * 1000, 'a long wait starts at five minutes or more');
    const a = B.pendingNote(st(['links'], true), long);
    const b = B.pendingNote(st(['firewall'], false), long);
    assert.doesNotMatch(a + b, /few minutes/);
    assert.match(a, /still counting/);
    assert.match(b, /Firewall is still being counted/);
    assert.strictEqual(B.pendingNote(st(['links'], true), long - 1).includes('a few minutes'), true);
    assert.strictEqual(B.pendingNote(st(['firewall'], false), 0, 'empty'), 'Firewall is still being counted. No repeater holds a badge of the other kinds right now.');
    assert.strictEqual(B.pendingNote(st(['firewall'], false), 0, 'kind'), 'Firewall is still being counted. Its badges appear here when it is done.');
    assert.strictEqual(B.pendingNote(st(['hub', 'firewall'], false), long, 'kind'), 'Main hub and Firewall are still being counted. This is taking longer than usual. Their badges appear here when it is done.');
  });

  await t('#2093 an expired Firewall pass: the answer of the server says "still being counted", never "just started"', () => {
    // The server's answer once the last Firewall pass is 75 minutes old
    // with no newer one: every other timestamp, other badges, the firewall
    // rules and no firewallAt. The server tries the pass again, so the
    // line says it is still being counted, and after a long wait that it
    // takes longer than usual; never "nobody" and never a restart.
    const expired = answer(Object.assign(without('firewallAt'), { nodes: [{ pubkey: 'a'.repeat(64), badges: [{ kind: 'hub', area: { name: 'Odense' } }] }] }));
    const s = B.status(expired);
    assert.strictEqual(s.starting, false);
    same(s.kinds, ['firewall']);
    assert.strictEqual(B.pendingNote(s, 0), 'Firewall is still being counted. The badges that are ready are shown.');
    assert.strictEqual(B.pendingNote(s, B.LONG_MS), 'Firewall is still being counted. This is taking longer than usual. The badges that are ready are shown.');
  });

  await t('#2111 status: a kind the server could not count recently is pending and named, never "starting"', () => {
    // The answer once the traffic walk is older than its limit: no
    // trafficBuiltAt, links and busiest in expired, another kind's badge.
    const hub = [{ pubkey: 'a'.repeat(64), badges: [{ kind: 'hub', area: { name: 'Odense' } }] }];
    let s = B.status(answer(Object.assign(without('trafficBuiltAt'), { expired: ['links', 'busiest'], nodes: hub })));
    same(s.kinds, ['links', 'busiest']);
    same(s.expired, ['links', 'busiest']);
    assert.strictEqual(s.starting, false);
    // No badge and no traffic stamp left: still no restart.
    s = B.status(answer({ linksBuiltAt: T, areasAt: T, firewallAt: T, expired: ['links', 'busiest'] }));
    assert.strictEqual(s.starting, false);
    same(s.kinds, ['links', 'busiest']);
    // Main hub expired by its bridge pass, which has no stamp: pending from expired alone.
    s = B.status(answer(Object.assign({}, ALLAT, { expired: ['hub'] })));
    same(s.kinds, ['hub']);
    same(s.expired, ['hub']);
    // The #2093 state as the server now sends it.
    s = B.status(answer(Object.assign(without('firewallAt'), { expired: ['firewall'] })));
    same([s.kinds, s.expired], [['firewall'], ['firewall']]);
    // Server order whatever the order sent; anything else is ignored.
    same(B.status(answer(Object.assign({}, ALLAT, { expired: ['depends', 'links'] }))).expired, ['links', 'depends']);
    same(B.status(answer(Object.assign({}, ALLAT, { expired: ['nope', 5, null] }))), { kinds: [], starting: false, expired: [] });
    same(B.status(answer(Object.assign({}, ALLAT, { expired: 'links' }))), { kinds: [], starting: false, expired: [] });
  });

  await t('#2111 pendingNote: "could not count" for the expired kinds, beside the ones still being counted', () => {
    const st = (kinds, expired) => ({ kinds, starting: false, expired });
    const long = B.LONG_MS;
    assert.strictEqual(B.pendingNote(st(['links', 'busiest'], ['links', 'busiest']), 0),
      'The server could not count Links and Key relay recently. The badges that are ready are shown.');
    // No promise of time for a kind that failed, however long the wait.
    assert.strictEqual(B.pendingNote(st(['firewall'], ['firewall']), long), 'The server could not count Firewall recently. The badges that are ready are shown.');
    assert.strictEqual(B.pendingNote(st(['hub'], ['hub']), 0, 'empty'), 'The server could not count Main hub recently. No repeater holds a badge of the other kinds right now.');
    assert.strictEqual(B.pendingNote(st(['hub'], ['hub']), 0, 'kind'), 'The server could not count Main hub recently. Its badges come back when a count succeeds.');
    assert.strictEqual(B.pendingNote(st(['hub', 'busiest'], ['hub', 'busiest']), 0, 'kind'), 'The server could not count Main hub and Key relay recently. Their badges come back when a count succeeds.');
    // Both at once: the expired kinds first, then the ones still being counted.
    assert.strictEqual(B.pendingNote(st(['links', 'busiest', 'firewall'], ['firewall']), 0),
      'The server could not count Firewall recently. Links and Key relay are still being counted. The badges that are ready are shown.');
    assert.strictEqual(B.pendingNote(st(['depends', 'firewall'], ['depends']), long),
      'The server could not count Depend on it recently. Firewall is still being counted. This is taking longer than usual. The badges that are ready are shown.');
    // Every kind gone and nobody holds a badge: no "other kinds" to speak of.
    assert.strictEqual(B.pendingNote(st(B.KINDS.slice(), B.KINDS.slice()), 0, 'empty'),
      'The server could not count Links, Main hub, Key relay, Depend on it and Firewall recently. Their badges come back when a count succeeds.');
    // Without expired, the #1948 words stay.
    assert.strictEqual(B.pendingNote({ kinds: ['firewall'], starting: false }, 0), 'Firewall is still being counted. The badges that are ready are shown.');
  });

  await t('#2111 pendingFor: one kind of a status, with its expired state (the Badges page filter)', () => {
    const s = { kinds: ['links', 'busiest', 'firewall'], starting: false, expired: ['links', 'busiest'] };
    same(B.pendingFor(s, 'links'), { kinds: ['links'], starting: false, expired: ['links'] });
    same(B.pendingFor(s, 'firewall'), { kinds: ['firewall'], starting: false, expired: [] });
    same(B.pendingFor({ kinds: ['hub'], starting: true }, 'hub'), { kinds: ['hub'], starting: false, expired: [] });
    assert.strictEqual(B.pendingNote(B.pendingFor(s, 'busiest'), 0, 'kind'), 'The server could not count Key relay recently. Its badges come back when a count succeeds.');
  });

  await t('#1948 the answer: pending is read from the last good answer, and asked again after a minute', async () => {
    let n = 0;
    const answers = [answer({ linksBuiltAt: T, areasAt: T }), answer(ALLAT)];
    const win = { MC_NODE_BADGES: true };
    const NBx = load(() => ok(answers[Math.min(n++, 1)]), win);
    let now = 1000000;
    NBx.setClock(() => now);
    assert.strictEqual(NBx.pending(), null, 'nothing before an answer');
    await NBx.load();
    assert.strictEqual(NBx.pending().starting, true);
    await NBx.load();
    assert.strictEqual(n, 1, 'inside the minute: no new request');
    now += NBx.PENDING_KEEP_MS + 1;
    await NBx.load();
    assert.strictEqual(n, 2, 'a pending answer is asked again after a minute, not after ten');
    same(NBx.pending().kinds, []);
    now += NBx.PENDING_KEEP_MS + 1;
    await NBx.load();
    assert.strictEqual(n, 2, 'a complete answer is kept the usual ten minutes');
    now += NBx.KEEP_MS;
    await NBx.load();
    assert.strictEqual(n, 3);
  });

  await t('#1948 a failed ask keeps the last good answer\'s pending state', async () => {
    let n = 0;
    const NBx = load(() => (n++ ? Promise.resolve({ ok: false, status: 500 }) : ok(answer({ linksBuiltAt: T, areasAt: T }))), { MC_NODE_BADGES: true });
    let now = 1000000;
    NBx.setClock(() => now);
    await NBx.load();
    now += NBx.PENDING_KEEP_MS + 1;
    await NBx.load();
    assert.strictEqual(NBx.state(), 'failed');
    assert.strictEqual(NBx.pending().starting, true, 'the page keeps what it shows and tries again');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
