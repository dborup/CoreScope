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

function load(fetchImpl) {
  const ctx = { window: {}, Promise, Map, Math, Number, String, Array, encodeURIComponent };
  ctx.window.fetch = fetchImpl;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/node-badges.js'), 'utf8'), ctx);
  return ctx.window.NodeBadges;
}

const HOSTILE = '<img src=x onerror=alert(1)>';
const area = (layer, param, code, name) => ({ layer, param, code, name });
const NJ = area('region', 'dkregion', '1081', 'Nordjylland');
const MJ = { code: '1082', name: 'Midtjylland' };
const links = { kind: 'links', area: NJ, other: MJ, share: 0.95, packets: 1234 };
const hub = { kind: 'hub', area: area('kommune', 'kommune', '0851', 'Aalborg'), score: 0.1234 };
const busiest = { kind: 'busiest', area: area('kommune', 'kommune', '0851', 'Aalborg'), relayed: 812 };
const depends = { kind: 'depends', area: area('landsdel', 'landsdel', '218548', 'Nordjylland'), cutOff: 41 };

(async () => {
  console.log('── node-badges.js (#1780) ──');
  const B = load(() => Promise.reject(new Error('unused')));

  await t('labels', () => {
    assert.strictEqual(B.label(links), 'Links Nordjylland and Midtjylland');
    assert.strictEqual(B.label(hub), 'Main hub in Aalborg');
    assert.strictEqual(B.label(busiest), 'Busiest in Aalborg');
    assert.strictEqual(B.label(depends), '41 repeaters depend on it');
    assert.strictEqual(B.label({ kind: 'depends', cutOff: 1 }), '1 repeater depends on it');
    assert.strictEqual(B.label({ kind: 'unknown' }), '');
  });

  await t('sentences carry the real number: 95 % and 36 % alike', () => {
    assert.strictEqual(B.sentence(links), 'Carries 95% of the traffic heard between Nordjylland and Midtjylland (1,234 packets crossed).');
    assert.match(B.sentence(Object.assign({}, links, { share: 0.36 })), /^Carries 36% of the traffic heard between/);
    assert.strictEqual(B.sentence(hub), 'More of the mesh’s shortest routes go through this repeater than through any other in Aalborg (bridge score 0.12).');
    assert.strictEqual(B.sentence(busiest), 'Relayed 812 packets in the last 24 hours. No other repeater shown in Aalborg has been clearly busier.');
    assert.strictEqual(B.sentence(depends), '41 repeaters have their only known link to the rest of the mesh through this one. A second path would help.');
    assert.doesNotMatch(B.sentence(busiest) + B.sentence(hub), /best/i, 'busiest, never best');
  });

  await t('several pairs: the others are named', () => {
    const b = Object.assign({}, links, { also: [{ area: area('landsdel', 'landsdel', '218548', 'Nordjylland'), other: { code: '218546', name: 'Østjylland' }, share: 0.6, packets: 300 }] });
    assert.match(B.sentence(b), / Also the busiest between Nordjylland and Østjylland \(60%\)\.$/);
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
    assert.deepStrictEqual(m.get('ab').map(b => b.kind), ['links']);
    assert.strictEqual(B.index(null).size, 0);
    assert.strictEqual(B.index({ nodes: 'x' }).size, 0);
  });

  await t('the node page list: pill links and visible sentences, names as text', () => {
    const doc = fakeDoc();
    const evil = Object.assign({}, links, { area: area('region', 'dkregion', '1081', HOSTILE), other: { code: 'x', name: HOSTILE } });
    const ul = B.listEl(doc, [evil, depends]);
    const pills = all(ul, n => /node-badge /.test(n.className + ' ') && n.tagName === 'A');
    assert.strictEqual(pills.length, 2);
    assert.strictEqual(pills[0].getAttribute('href'), '#/analytics?tab=dagi-areas&dkregion=1081');
    assert.ok(ul.textContent.includes(HOSTILE), 'the name is shown as text');
    const why = all(ul, n => n.className === 'node-badge-why');
    assert.strictEqual(why.length, 2, 'each badge explains itself in visible text');
    const uses = all(ul, n => n.tagName === 'USE').map(n => n.getAttribute('href'));
    assert.deepStrictEqual(uses, ['/icons/phosphor-sprite.svg#ph-link', '/icons/phosphor-sprite.svg#ph-path']);
    assert.strictEqual(B.listEl(doc, []), null);
  });

  await t('the My Mesh line: a details whose summary has two pills and +N', () => {
    const doc = fakeDoc();
    const d = B.lineEl(doc, [links, hub, busiest]);
    assert.strictEqual(d.tagName, 'DETAILS');
    const summary = d.children[0];
    assert.strictEqual(summary.tagName, 'SUMMARY');
    assert.strictEqual(all(summary, n => n.getAttribute && n.getAttribute('data-kind')).length, 2);
    assert.ok(summary.textContent.endsWith('+1'));
    assert.strictEqual(all(summary, n => n.tagName === 'A').length, 0, 'no link inside the summary: a tap opens it');
    assert.strictEqual(all(d.children[1], n => n.className === 'node-badge-why').length, 3);
  });

  await t('one request per page load; a 404 or a failure is no badge', async () => {
    let calls = 0;
    const resp = { nodes: [{ pubkey: 'aa', badges: [links] }] };
    const N = load(() => { calls++; return Promise.resolve({ ok: true, json: () => Promise.resolve(resp) }); });
    const [a, b] = await Promise.all([N.load(), N.load()]);
    await N.load();
    assert.strictEqual(calls, 1);
    assert.strictEqual(a, b);
    assert.deepStrictEqual(N.peek('AA').map(x => x.kind), ['links']);
    assert.strictEqual(N.peek('bb').length, 0);
    const off = load(() => Promise.resolve({ ok: false, status: 404 }));
    assert.strictEqual((await off.load()).size, 0);
    const down = load(() => Promise.reject(new Error('net')));
    assert.strictEqual((await down.load()).size, 0);
  });

  await t('fill: a slot in the page fills when the answer lands; a detached one does not', async () => {
    let resolve;
    const N = load(() => new Promise(r => { resolve = r; }));
    const doc = fakeDoc();
    const inPage = doc.createElement('div'); inPage.hidden = true; doc.body.appendChild(inPage);
    const gone = doc.createElement('div'); gone.hidden = true;
    N.fill(inPage, 'AA');
    N.fill(gone, 'aa');
    resolve({ ok: true, json: () => Promise.resolve({ nodes: [{ pubkey: 'aa', badges: [links, depends] }] }) });
    await N.load();
    await new Promise(r => setTimeout(r, 0));
    assert.strictEqual(inPage.hidden, false);
    assert.strictEqual(all(inPage, n => n.className === 'node-badges-item').length, 2);
    assert.strictEqual(gone.hidden, true, 'a slot that left the page stays untouched');
    // Once loaded, a new slot (a card built off the document) fills at once.
    const card = doc.createElement('div'); card.hidden = true;
    N.fill(card, 'aa', 'line');
    assert.strictEqual(card.hidden, false);
    assert.strictEqual(card.children[0].tagName, 'DETAILS');
    // No badge: the slot stays hidden and empty.
    const none = doc.createElement('div'); none.hidden = true;
    N.fill(none, 'cc');
    assert.strictEqual(none.hidden, true);
    assert.strictEqual(none.children.length, 0);
  });

  await t('wired in: node page (page, side pane, slide-over) and My Mesh', () => {
    const nodes = fs.readFileSync(path.join(__dirname, 'public/nodes.js'), 'utf8');
    assert.strictEqual((nodes.match(/data-node-badges hidden/g) || []).length, 3);
    assert.strictEqual((nodes.match(/fillRepeaterBadges\((body|panel), n\)/g) || []).length, 3);
    const mm = fs.readFileSync(path.join(__dirname, 'public/my-mesh-overview.js'), 'utf8');
    assert.match(mm, /B\.fill\(slot, c\.key, 'line'\)/);
    assert.match(mm, /t\.closest\('\.node-badges-line'\)/, 'a tap on the line does not open the node');
    const home = fs.readFileSync(path.join(__dirname, 'public/home.js'), 'utf8');
    assert.match(home, /badges: window\.NodeBadges \|\| null/);
    const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
    assert.ok(html.indexOf('node-badges.js') > 0 && html.indexOf('node-badges.js') < html.indexOf('my-mesh-overview.js'));
  });

  await t('icons exist in the sprite; colours are theme variables', () => {
    const sprite = fs.readFileSync(path.join(__dirname, 'public/icons/phosphor-sprite.svg'), 'utf8');
    for (const id of ['ph-link', 'ph-share-network', 'ph-pulse', 'ph-path']) assert.ok(sprite.includes('id="' + id + '"'), id);
    const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
    const block = css.slice(css.indexOf('/* #1780'));
    assert.ok(block.length > 100);
    assert.doesNotMatch(block.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-f]{3,6}\b/i, 'no hex colour');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
