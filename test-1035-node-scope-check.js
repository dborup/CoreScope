/**
 * Unit tests for public/node-scope-check.js (#1035 M2), the "Recommended
 * scopes here (meshguide.dk)" section of the full node page.
 *
 * The real file runs in a vm sandbox (tests/fake-dom.js); fetch is a fake
 * whose answers are in GET /api/nodes/{pubkey}/scope-check's shape
 * (cmd/server/node_scope_check.go, curled from a local server).
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { El, makeDoc, loadPublic, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const PK = 'ab'.repeat(32);

function answer(over) {
  return Object.assign({
    pubkey: PK, applicable: true,
    recommendation: {
      covered: true, postnummer: '5000', postnummerName: 'Odense C', postalData: true, default: 'dk',
      scopes: [{ name: 'eu', kind: 'fixed' }, { name: 'europe', kind: 'fixed' }, { name: 'dk', kind: 'fixed' },
        { name: 'dk-fyn-odense', kind: 'region' }, { name: 'dk-fyn', kind: 'region' }, { name: 'dk5', kind: 'postal' }, { name: 'dk5000', kind: 'postal' }],
    },
    default: { scope: 'dk', status: 'recommended' },
    list: { reported: true, wildcard: true, listed: ['dk', 'dk-fyn'],
      notListed: [{ name: 'eu', kind: 'fixed' }, { name: 'europe', kind: 'fixed' }, { name: 'dk-fyn-odense', kind: 'region' }, { name: 'dk5', kind: 'postal' }, { name: 'dk5000', kind: 'postal' }],
      notMeshguide: ['dk-kb'] },
    listReportedAt: '2026-12-01T10:00:00Z',
    source: { name: 'meshguide.dk', url: 'https://meshguide.dk/#/defaults/region-scopes', repo: 'github.com/twinoak/meshguide.dk', commit: '9a5d7f5fd210d863067f87581e75eaf562327d71' },
  }, over || {});
}

function world(opts) {
  opts = opts || {};
  const doc = makeDoc();
  doc.createTextNode = (t) => { const e = new El('#text'); e._text = String(t); return e; };
  const calls = [];
  const fetch = (url) => {
    calls.push(url);
    if (opts.reject || (opts.rejectIf && opts.rejectIf())) return Promise.reject(new Error('network'));
    const body = opts.body === undefined ? answer() : opts.body;
    return Promise.resolve({ ok: opts.status ? opts.status < 400 : true, status: opts.status || 200, json: () => Promise.resolve(body) });
  };
  const extra = { document: doc, fetch };
  if (opts.Date) extra.Date = opts.Date;
  const w = loadPublic('node-scope-check.js', extra);
  if (opts.dagi) w.DagiFilter = opts.dagi;
  return { w, doc, calls, M: w.NodeScopeCheck };
}

const repeater = (over) => Object.assign({ public_key: PK, role: 'repeater', lat: 55.3959, lon: 10.3883 }, over || {});
const texts = (root, tag) => root.all().filter((e) => e.tagName === tag).map((e) => e.textContent);
const byTestId = (root, id) => root.all().find((e) => e.getAttribute('data-testid') === id);
const chipNames = (root) => root.all().filter((e) => e.classList.contains('badge-scope')).map((e) => e.textContent);

test('applies only to repeaters and rooms with an advertised position', () => {
  const { M } = world();
  assert.strictEqual(M.applies(repeater()), true);
  assert.strictEqual(M.applies(repeater({ role: 'room' })), true);
  assert.strictEqual(M.applies(repeater({ role: 'companion' })), false);
  assert.strictEqual(M.applies(repeater({ role: 'sensor' })), false);
  assert.strictEqual(M.applies(repeater({ lat: null, lon: null })), false);
  assert.strictEqual(M.applies(repeater({ lat: 0, lon: 0 })), false);
  assert.strictEqual(M.applies(repeater({ lat: 'x', lon: 10 })), false);
  assert.strictEqual(M.applies(repeater({ lat: 0, lon: 10.5 })), true, 'only 0,0 is the no-position sentinel');
  assert.strictEqual(M.applies(null), false);
});

test('render: lead, recommended chips, default, place and source link', () => {
  const { M } = world();
  const out = M.render(answer());
  assert.ok(out);
  assert.ok(texts(out, 'H4')[0].startsWith('Recommended scopes here'));
  assert.ok(/\(meshguide\.dk\)/.test(texts(out, 'H4')[0]));
  assert.ok(texts(out, 'P').some((t) => t === 'For the position this node advertises (5000 Odense C), meshguide.dk recommends:'));
  assert.deepStrictEqual(chipNames(byTestId(out, 'scope-check-recommended')), ['eu', 'europe', 'dk', 'dk-fyn-odense', 'dk-fyn', 'dk5', 'dk5000']);
  assert.ok(texts(out, 'P').includes('Recommended default scope: dk.'));
  assert.ok(!texts(out, 'P').some((t) => /postal scopes only/.test(t)), 'Fyn has postal scopes: no note');
  const a = out.all().find((e) => e.tagName === 'A');
  assert.strictEqual(a.href, 'https://meshguide.dk/#/defaults/region-scopes');
  assert.strictEqual(a.getAttribute('target'), '_blank');
  assert.ok(/noopener/.test(a.getAttribute('rel')));
  assert.ok(/Rules at commit 9a5d7f5\./.test(out.textContent));
  assert.ok(/Information only\. If the advertised position is wrong, so is this recommendation\./.test(out.textContent));
});

test('render: what the node has, in neutral words', () => {
  const { M } = world();
  const out = M.render(answer());
  const def = byTestId(out, 'scope-check-default');
  assert.strictEqual(def.textContent, 'dk the recommended default scope');
  assert.deepStrictEqual(chipNames(byTestId(out, 'scope-check-listed')), ['dk', 'dk-fyn']);
  const notListed = byTestId(out, 'scope-check-not-listed');
  assert.deepStrictEqual(chipNames(notListed), ['eu', 'europe', 'dk-fyn-odense', 'dk5', 'dk5000']);
  assert.ok(notListed.all().filter((e) => e.classList.contains('badge-scope')).every((e) => e.classList.contains('scope-check-chip-muted')));
  assert.deepStrictEqual(chipNames(byTestId(out, 'scope-check-unknown')), ['dk-kb']);
  assert.strictEqual(byTestId(out, 'scope-check-other'), undefined);
  const conf = byTestId(out, 'scope-check-configured');
  assert.ok(/From an observer report, 2026-12-01\./.test(conf.textContent));
  assert.ok(/The list also has \* \(unscoped floods\)\./.test(conf.textContent));
  // The only "wrong" is the position disclaimer; nothing judges the node.
  const judged = out.textContent.replace('If the advertised position is wrong, so is this recommendation.', '');
  assert.ok(!/wrong|misconfigur|error|invalid|should|must|missing|lacks/i.test(judged), 'never calls the node wrong: ' + judged);
});

test('render: every default status has its own neutral text', () => {
  const { M } = world();
  const want = {
    recommended: 'the recommended default scope',
    in_list: 'in the recommended list for this position',
    other_meshguide: 'a meshguide.dk scope recommended for other positions',
    not_meshguide: 'not among meshguide.dk’s scopes',
    undecoded: 'scoped with a region this instance has no name for',
    none: 'no default scope',
  };
  for (const [status, text] of Object.entries(want)) {
    const scope = status === 'none' || status === 'undecoded' ? undefined : 'dk-x';
    const def = byTestId(M.render(answer({ default: { scope, status }, defaultSource: 'inferred' })), 'scope-check-default');
    assert.ok(def.textContent.endsWith(text + ' (from an earlier scoped advert)'), status + ': ' + def.textContent);
    assert.strictEqual(M.defaultText(status), text);
  }
  assert.strictEqual(M.defaultText('bogus'), want.none);
  assert.strictEqual(M.defaultText('constructor'), want.none, 'no prototype keys');
});

// The server's answer for a newest flood advert with scope_name '' (the
// ingestor's "cannot be decoded", review F1 on #1106).
test('render: an undecodable newest flood advert reads "cannot be decoded" once, with its date', () => {
  const { M } = world();
  const def = byTestId(M.render(answer({ default: { status: 'undecoded' }, defaultSource: 'advert', defaultAdvertAt: '2026-12-02T07:30:00Z' })), 'scope-check-default');
  assert.deepStrictEqual(chipNames(def), ['cannot be decoded']);
  assert.ok(def.all().find((e) => e.classList.contains('badge-scope')).classList.contains('badge-scope-unknown'));
  assert.strictEqual(def.textContent, 'cannot be decoded the newest flood advert (2026-12-02) was scoped with a region this instance has no name for');
  assert.strictEqual(def.textContent.split('decoded').length, 2, 'said once (F6)');
});

test('render: each source of the default says where it comes from', () => {
  const { M } = world();
  const def = (over) => byTestId(M.render(answer(over)), 'scope-check-default').textContent;
  assert.strictEqual(def({ defaultSource: 'advert', defaultAdvertAt: '2026-12-02T09:00:00Z' }), 'dk the recommended default scope (newest flood advert, 2026-12-02)');
  assert.strictEqual(def({ defaultSource: 'inferred' }), 'dk the recommended default scope (from an earlier scoped advert)');
  assert.strictEqual(def({ defaultSource: 'confirmed', defaultConfirmedAt: '2026-12-02T12:00:00Z' }), 'dk the recommended default scope (reported by the node, 2026-12-02)');
  // The firmware's "*".
  assert.strictEqual(def({ default: { status: 'none' }, defaultSource: 'confirmed', defaultConfirmedAt: '2026-12-02T11:00:00Z' }), 'no default scope (reported by the node, 2026-12-02)');
  assert.strictEqual(def({ default: { status: 'none' }, defaultSource: 'advert', defaultAdvertAt: '2026-12-02T09:30:00Z' }), 'no default scope: the newest flood advert (2026-12-02) was not scoped');
  assert.strictEqual(def({ default: { status: 'none' } }), 'Not known: no flood advert from this node is stored here.');
});

// The Scope Audit Location view (#1035 M3) words the default with the
// same helper: plain strings, the same as the node page's row.
test('describeDefault: the shared wording, plain strings', () => {
  const { M } = world();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(M.describeDefault(answer({ default: { status: 'undecoded' }, defaultSource: 'advert', defaultAdvertAt: '2026-12-02T07:30:00Z' })))),
    { chip: 'cannot be decoded', unknown: true, text: 'the newest flood advert (2026-12-02) was scoped with a region this instance has no name for', from: '' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(M.describeDefault(answer({ defaultSource: 'inferred' })))),
    { chip: 'dk', unknown: false, text: 'the recommended default scope', from: 'from an earlier scoped advert' });
  assert.strictEqual(M.describeDefault(null).text, 'no default scope');
});

// Review R4 on #1106: a confirmation time is only shown with the node's own
// report, never next to a default from an advert or an unknown one.
test('render: a confirmation time only with the node\'s own report', () => {
  const { M } = world();
  for (const over of [
    { default: { status: 'none' }, defaultConfirmedAt: '2026-12-02T12:00:00Z' },
    { default: { status: 'none' }, defaultSource: 'advert', defaultConfirmedAt: '2026-12-02T12:00:00Z' },
    { defaultSource: 'advert', defaultConfirmedAt: '2026-12-02T12:00:00Z' },
    { defaultSource: 'inferred', defaultConfirmedAt: '2026-12-02T12:00:00Z' },
  ]) {
    const t = byTestId(M.render(answer(over)), 'scope-check-default').textContent;
    assert.ok(!/reported by the node/.test(t), JSON.stringify(over) + ': ' + t);
  }
});

test('render: no observer report, empty list, only *', () => {
  const { M } = world();
  let conf = byTestId(M.render(answer({ list: { reported: false } })), 'scope-check-configured');
  assert.strictEqual(conf.textContent, 'Not reported by an observer.');
  conf = byTestId(M.render(answer({ list: { reported: true, notListed: [{ name: 'dk', kind: 'fixed' }] }, listReportedAt: '' })), 'scope-check-configured');
  assert.ok(/^From an observer report\.The reported list is empty\./.test(conf.textContent), conf.textContent);
  conf = byTestId(M.render(answer({ list: { reported: true, wildcard: true, notListed: [{ name: 'dk', kind: 'fixed' }] } })), 'scope-check-configured');
  assert.ok(/Only \* \(unscoped floods\)\./.test(conf.textContent));
  assert.ok(!/The list also has/.test(conf.textContent));
  conf = byTestId(M.render(answer({ list: { reported: true, otherMeshguide: ['dk-mj'] } })), 'scope-check-configured');
  assert.deepStrictEqual(chipNames(byTestId(conf, 'scope-check-other')), ['dk-mj']);
});

test('render: outside Fyn and Sjælland says why there are no postal scopes', () => {
  const { M } = world();
  const out = M.render(answer({ recommendation: { covered: true, postnummer: '8000', postnummerName: 'Aarhus C', postalData: false, default: 'dk',
    scopes: [{ name: 'dk', kind: 'fixed' }, { name: 'dk-aarhus', kind: 'region' }] } }));
  assert.ok(texts(out, 'P').includes('meshguide.dk has postal scopes only for Fyn and Sjælland, so none are listed here.'));
  assert.ok(texts(out, 'P').includes('For the position this node advertises (8000 Aarhus C), meshguide.dk recommends:'));
});

test('render: nothing when not applicable', () => {
  const { M } = world();
  assert.strictEqual(M.render(answer({ applicable: false, notApplicable: 'role' })), null);
  assert.strictEqual(M.render(answer({ recommendation: null })), null);
  assert.strictEqual(M.render(null), null);
});

test('render: values are text, never markup (XSS)', () => {
  const { M } = world();
  const evil = '<img src=x onerror=alert(1)>';
  const out = M.render(answer({
    recommendation: { covered: true, postnummer: evil, postnummerName: evil, postalData: true, default: evil, scopes: [{ name: evil, kind: 'region' }] },
    default: { scope: evil, status: 'not_meshguide' },
    list: { reported: true, notMeshguide: [evil], otherMeshguide: [evil] },
    source: { url: 'javascript:alert(1)', commit: evil },
  }));
  assert.ok(out.textContent.includes(evil), 'shown as text');
  assert.ok(out.all().every((e) => e.innerHTML === undefined), 'no innerHTML anywhere');
  assert.strictEqual(out.all().find((e) => e.tagName === 'A').href, 'https://meshguide.dk/', 'only an https link');
  // Review R3 on #1106: "https://" anywhere but the start is not https.
  for (const url of ['javascript:alert(1)//https://meshguide.dk', 'http://evil.example/?https://', ' https://meshguide.dk']) {
    const a = M.render(answer({ source: { url } })).all().find((e) => e.tagName === 'A');
    assert.strictEqual(a.href, 'https://meshguide.dk/', url);
  }
  const src = fs.readFileSync(path.join(__dirname, 'public/node-scope-check.js'), 'utf8');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(src), 'no HTML sinks in the module');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), 'no colours in the module');
});

// A DagiFilter as on a cold deep link: no config (so no credit) until
// enabled() has loaded it (public/dagi-filter.js).
function coldDagi(on, credit) {
  let loaded = false;
  const d = { enabledCalls: 0 };
  d.enabled = () => { d.enabledCalls++; return Promise.resolve().then(() => { loaded = true; return on; }); };
  d.creditElement = () => (loaded ? credit : null);
  return d;
}

test('mount: one request, fills and shows the card, DAGI credit appended', async () => {
  const credit = new El('div'); credit.className = 'dagi-credit';
  const { M, doc, calls } = world({ dagi: { creditElement: () => credit } });
  const box = doc.createElement('div'); box.hidden = true;
  const ok = await M.mount(box, repeater());
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(calls, ['/api/nodes/' + PK + '/scope-check']);
  assert.strictEqual(box.hidden, false);
  assert.ok(box.find('scope-check').length === 1);
  assert.ok(box.contains(credit));
  assert.strictEqual(box.scrolls, undefined, 'the card scrolled itself');
});

// Review F3 on #1106: the credit must not depend on the Nodes list having
// loaded the DAGI config first.
test('mount: a cold deep link loads the DAGI config and shows the credit', async () => {
  const credit = new El('div'); credit.className = 'dagi-credit';
  const dagi = coldDagi(true, credit);
  const { M, doc, calls } = world({ dagi });
  const box = doc.createElement('div'); box.hidden = true;
  assert.strictEqual(await M.mount(box, repeater()), true);
  assert.strictEqual(dagi.enabledCalls, 1);
  assert.ok(box.contains(credit), 'credit on a cold deep link');
  assert.deepStrictEqual(calls, ['/api/nodes/' + PK + '/scope-check']);
});

// Review F7 on #1106: DAGI off makes no /scope-check request.
test('mount: DAGI off makes no request and keeps the card hidden', async () => {
  const { M, doc, calls } = world({ dagi: coldDagi(false, null) });
  const box = doc.createElement('div'); box.hidden = true;
  assert.strictEqual(await M.mount(box, repeater()), false);
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(box.hidden, true);
});

// #1106: the card's own scroll ran before the paths list above it came in,
// which then pushed the card off screen. The node page's deep-link scroll
// (deep-link-scroll.js) now reaches it, and holds it while the page fills.
test('mount never scrolls: the node page\'s deep-link scroll reaches the card', async () => {
  const { M, doc } = world();
  const box = doc.createElement('div'); box.hidden = true;
  assert.strictEqual(await M.mount(box, repeater()), true);
  assert.strictEqual(box.hidden, false);
  assert.strictEqual(box.scrolls, undefined);
});

test('mount: companions and unpositioned nodes make no request', async () => {
  const { M, doc, calls } = world();
  const box = doc.createElement('div'); box.hidden = true;
  assert.strictEqual(await M.mount(box, repeater({ role: 'companion' })), false);
  assert.strictEqual(await M.mount(box, repeater({ lat: null })), false);
  assert.strictEqual(await M.mount(null, repeater()), false);
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(box.hidden, true);
});

test('mount: stays hidden on 404, not applicable or a network error', async () => {
  for (const opts of [{ status: 404, body: null }, { body: answer({ applicable: false, notApplicable: 'outside' }) }, { reject: true }]) {
    const { M, doc } = world(opts);
    const box = doc.createElement('div'); box.hidden = true;
    assert.strictEqual(await M.mount(box, repeater()), false);
    assert.strictEqual(box.hidden, true);
    assert.strictEqual(box.children.length, 0);
  }
});

test('mount: a re-render of the same node reuses the answer; another node asks again', async () => {
  const { M, doc, calls } = world();
  const a = doc.createElement('div'), b = doc.createElement('div'), c = doc.createElement('div');
  await Promise.all([M.mount(a, repeater()), M.mount(b, repeater())]);
  assert.strictEqual(calls.length, 1, 'in-flight request reused');
  assert.strictEqual(a.hidden, false); assert.strictEqual(b.hidden, false);
  await M.mount(c, repeater({ public_key: 'cd'.repeat(32) }));
  assert.strictEqual(calls.length, 2);
  await M.mount(doc.createElement('div'), repeater());
  assert.strictEqual(calls.length, 3, 'one entry only');
});

test('mount: the reuse expires after a minute', async () => {
  let now = 1e12;
  const { M, doc, calls } = world({ Date: class extends Date { static now() { return now; } } });
  await M.mount(doc.createElement('div'), repeater());
  now += 59000;
  await M.mount(doc.createElement('div'), repeater());
  assert.strictEqual(calls.length, 1);
  now += 2000;
  await M.mount(doc.createElement('div'), repeater());
  assert.strictEqual(calls.length, 2);
});

test('mount: a failed request is not reused', async () => {
  let fail = true;
  const { M, doc, calls } = world({ rejectIf: () => fail });
  assert.strictEqual(await M.mount(doc.createElement('div'), repeater()), false);
  fail = false;
  const box = doc.createElement('div'); box.hidden = true;
  assert.strictEqual(await M.mount(box, repeater()), true);
  assert.strictEqual(calls.length, 2);
});

test('mount: a late answer for another node is dropped', async () => {
  const { M, doc } = world();
  const box = doc.createElement('div'); box.hidden = true;
  const p = M.mount(box, repeater());
  box.setAttribute('data-pubkey', 'cd'.repeat(32));
  assert.strictEqual(await p, false);
  assert.strictEqual(box.hidden, true);
});

test('wiring: nodes.js mounts the card and index.html loads the module before it', () => {
  const nodes = fs.readFileSync(path.join(__dirname, 'public/nodes.js'), 'utf8');
  assert.ok(/\$\{window\.NodeScopeCheck && window\.NodeScopeCheck\.applies\(n\) \? '<div class="node-full-card node-scope-check" id="node-scope-check" hidden><\/div>'/.test(nodes));
  assert.ok(/NodeScopeCheck\.mount\(document\.getElementById\('node-scope-check'\), n\)/.test(nodes));
  // #1106: ?section=node-scope-check goes through the page's one deep-link
  // scroll, like every other section, not a scroll of the card's own.
  assert.ok(!/get\('section'\) === 'node-scope-check'/.test(nodes));
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const a = html.indexOf('src="node-scope-check.js'), b = html.indexOf('src="nodes.js');
  assert.ok(a > 0 && a < b, 'node-scope-check.js loads before nodes.js');
});

test('css: the section uses variables only', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => /scope-check/.test(l)).join('\n');
  assert.ok(rules.length > 0);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(rules), 'hardcoded colour: ' + rules);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); await flush(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
