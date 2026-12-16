/**
 * #1303 M6 (AGENTS rule 8) — the My Mesh values in the customizer.
 *
 * The real public/customize-v2.js and public/my-mesh-settings.js run in
 * vm sandboxes (tests/customizer-sandbox.js); nothing is copied.
 *   1. the myMesh section: a known object section, stored per browser,
 *      values by the module's rule, nothing accepted without it;
 *   2. import: validateShape names each bad value and what it must be;
 *   3. export / import round trip; Reset All clears the section;
 *   4. setMyMeshSetting: a default is a cleared override, a bad value is
 *      refused;
 *   5. the Display tab: a mount point, the badge, and the block built with
 *      createElement (a select per enum, a checkbox, a bounded number);
 *   6. docs/CUSTOMIZATION.md names every key with its values and default.
 * Usage: node test-issue-1303-m6-customizer.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { loadCustomizer } = require('./tests/customizer-sandbox');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const eq = (a, b, m) => assert.deepStrictEqual(plain(a), b, m);

function load(o) {
  o = o || {};
  return loadCustomizer({ theme: o.theme, scripts: o.noRule ? [] : ['my-mesh-settings.js'], setup: o.setup });
}
const DEFAULTS = { defaultView: 'overview', mapOpen: false, trends: 'both', skewFloor: 'warning', scoreFloor: 60 };

// ── 1. The section ──────────────────────────────────────────────────────────

test('myMesh is a known object section; values by the module rule', () => {
  const c = load();
  assert.ok(c.api.VALID_SECTIONS.indexOf('myMesh') >= 0, 'VALID_SECTIONS');
  eq(c.api.myMeshSettings({}), DEFAULTS);
  c.api.writeOverrides({ myMesh: { defaultView: 'list', mapOpen: 'yes', scoreFloor: 75, skewFloor: 'ok', extra: 1 } });
  eq(c.api.readOverrides(), { myMesh: { defaultView: 'list', scoreFloor: 75 } });
  assert.ok(c.warnings.some((w) => /myMesh\.mapOpen/.test(w)), 'a rejected value is logged');
  assert.ok(c.warnings.some((w) => /myMesh\.skewFloor/.test(w)), 'a rejected value is logged');
  eq(c.api.myMeshSettings(c.api.computeEffective({}, c.api.readOverrides())),
    Object.assign({}, DEFAULTS, { defaultView: 'list', scoreFloor: 75 }));
});

test('without the module on the page no value is accepted', () => {
  const c = load({ noRule: true });
  c.api.writeOverrides({ myMesh: { defaultView: 'list' } });
  eq(c.api.readOverrides(), {});
  assert.strictEqual(c.api.myMeshSettings({}), null);
});

test('persistence: the section is stored per browser in cs-theme-overrides', () => {
  const c = load();
  c.api.writeOverrides({ myMesh: { trends: '7d' } });
  eq(JSON.parse(c.localStorage.getItem('cs-theme-overrides')), { myMesh: { trends: '7d' } });
});

// ── 2. Import validation ────────────────────────────────────────────────────

test('validateShape names each bad value and what it must be; unknown keys only warn', () => {
  const { api, warnings } = load();
  const res = api.validateShape({ myMesh: { defaultView: 'grid', mapOpen: 'true', trends: '30d', skewFloor: 'ok', scoreFloor: 101, zoom: 3 } });
  assert.strictEqual(res.valid, false);
  const txt = res.errors.join('\n');
  assert.ok(/myMesh\.defaultView = "grid".*overview, list/.test(txt), txt);
  assert.ok(/myMesh\.mapOpen = "true".*true or false/.test(txt), txt);
  assert.ok(/myMesh\.trends = "30d".*both, 24h, 7d/.test(txt), txt);
  assert.ok(/myMesh\.skewFloor = "ok".*warning, critical, absurd/.test(txt), txt);
  assert.ok(/myMesh\.scoreFloor = "101".*whole number 0-100/.test(txt), txt);
  assert.ok(!/zoom/.test(txt), 'an unknown key is not an error');
  assert.ok(warnings.some((w) => /Unknown myMesh key.*zoom/.test(w)));
  assert.strictEqual(api.validateShape({ myMesh: 'list' }).valid, false, 'a non-object section');
  assert.strictEqual(api.validateShape({ myMesh: { defaultView: 'list', mapOpen: true } }).valid, true);
});

// ── 3. Export / import and Reset All ────────────────────────────────────────

test('export / import round trip', () => {
  const delta = { myMesh: { defaultView: 'list', mapOpen: true, trends: '24h', skewFloor: 'critical', scoreFloor: 45 } };
  const a = load();
  a.api.writeOverrides(delta);
  const exported = JSON.parse(JSON.stringify(a.api.readOverrides()));
  eq(exported, delta);
  const b = load();
  const v = b.api.validateShape(exported);
  assert.strictEqual(v.valid, true, JSON.stringify(v.errors));
  b.api.writeOverrides(exported);
  eq(b.api.readOverrides(), delta);
  eq(b.api.myMeshSettings(b.api.computeEffective({}, b.api.readOverrides())), delta.myMesh);
});

test('Reset All clears the section', () => {
  const c = load();
  c.api.init({});
  c.api.writeOverrides({ myMesh: { defaultView: 'list', scoreFloor: 10 } });
  c.api.resetAll();
  eq(c.api.readOverrides().myMesh || null, null);
  eq(c.api.myMeshSettings(c.api.computeEffective({}, c.api.readOverrides())), DEFAULTS);
});

// ── 4. The setter ───────────────────────────────────────────────────────────

test('setMyMeshSetting: a default is a cleared override, a bad value is refused', () => {
  const c = load();
  c.api.init({});
  assert.strictEqual(c.api.setMyMeshSetting('defaultView', 'list'), true);
  assert.strictEqual(c.api.setMyMeshSetting('mapOpen', true), true);
  assert.strictEqual(c.api.setMyMeshSetting('scoreFloor', 20), true);
  eq(c.api.readOverrides().myMesh, { defaultView: 'list', mapOpen: true, scoreFloor: 20 });
  assert.strictEqual(c.api.setMyMeshSetting('defaultView', 'overview'), true);
  assert.strictEqual(c.api.setMyMeshSetting('mapOpen', false), true);
  assert.strictEqual(c.api.setMyMeshSetting('scoreFloor', 60), true);
  assert.strictEqual(c.api.countOverrides('myMesh'), 0, 'a default typed back left an override (stale dot and badge)');
  assert.strictEqual(c.api.setMyMeshSetting('scoreFloor', 200), false);
  assert.strictEqual(c.api.setMyMeshSetting('trends', 'all'), false);
  assert.strictEqual(c.api.setMyMeshSetting('nope', 1), false);
  assert.strictEqual(c.api.countOverrides('myMesh'), 0);
  assert.strictEqual(load({ noRule: true }).api.setMyMeshSetting('trends', '7d'), false, 'accepted without the module');
});

// ── 5. The Display tab ──────────────────────────────────────────────────────

test('the Display badge counts the section', () => {
  const c = load();
  c.api.writeOverrides({ myMesh: { defaultView: 'list', trends: '7d' } });
  c.ctx.window.SITE_CONFIG = c.api.computeEffective({}, c.api.readOverrides());
  eq(c.api.countOverrides('myMesh'), 2);
  assert.ok(/data-tab="display"[^>]*>[\s\S]*?cv2-tab-badge">2</.test(c.api.renderTabs()), 'badge');
});

test('Display panel: a mount point for the section', () => {
  const html = load().api.renderDisplay();
  assert.ok(/<div data-cv2-my-mesh-mount><\/div>/.test(html), 'no mount point');
});

function fakeDoc() {
  function el(tag) {
    return {
      tagName: tag.toUpperCase(), children: [], attrs: {}, style: {}, className: '', textContent: '', dataset: {},
      appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
      removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; },
      // The two selector forms the dot sync uses: [attr] and .class.
      querySelectorAll(sel) {
        const m = /^\[([\w-]+)\]$/.exec(sel), cls = /^\.([\w-]+)$/.exec(sel), out = [];
        if (!m && !cls) throw new Error('fakeDoc selector: ' + sel);
        this.children.forEach((ch) => walk(ch, (n) => {
          if (m ? n.attrs && m[1] in n.attrs : String(n.className).split(' ').indexOf(cls[1]) >= 0) out.push(n);
        }));
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      setAttribute(n, v) { this.attrs[n] = String(v); },
      getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
      addEventListener() {},
      set innerHTML(v) { throw new Error('innerHTML used: ' + v); },
    };
  }
  return { createElement: el, createElementNS: (_ns, tag) => el(tag) };
}
function walk(n, fn) { fn(n); (n.children || []).forEach((c) => walk(c, fn)); }

test('the block: createElement only; a select per enum, a checkbox, a bounded number; current values; 48 px', () => {
  const c = load();
  c.api.writeOverrides({ myMesh: { defaultView: 'list', mapOpen: true, skewFloor: 'absurd', scoreFloor: 33 } });
  c.ctx.window.SITE_CONFIG = c.api.computeEffective({}, c.api.readOverrides());
  const root = c.api.buildMyMeshSettings(fakeDoc());
  assert.ok(root, 'no block');
  const by = {}, texts = [], labels = {};
  walk(root, (n) => {
    if (n.attrs && n.attrs['data-cv2-my-mesh']) by[n.attrs['data-cv2-my-mesh']] = n;
    if (n.tagName === 'LABEL') labels[n.attrs.for] = n;
    if (n.textContent) texts.push(n.textContent);
  });
  eq(Object.keys(by).sort(), ['defaultView', 'mapOpen', 'scoreFloor', 'skewFloor', 'trends']);
  const opts = (sel) => sel.children.filter((o) => o.tagName === 'OPTION').map((o) => o.attrs.value);
  eq([by.defaultView.tagName, opts(by.defaultView), by.defaultView.value], ['SELECT', ['overview', 'list'], 'list']);
  eq([by.trends.tagName, opts(by.trends), by.trends.value], ['SELECT', ['both', '24h', '7d'], 'both']);
  eq([by.skewFloor.tagName, opts(by.skewFloor), by.skewFloor.value], ['SELECT', ['warning', 'critical', 'absurd'], 'absurd']);
  eq([by.mapOpen.tagName, by.mapOpen.attrs.type, by.mapOpen.checked], ['INPUT', 'checkbox', true]);
  eq([by.scoreFloor.attrs.type, by.scoreFloor.attrs.min, by.scoreFloor.attrs.max, by.scoreFloor.attrs.step, by.scoreFloor.value],
    ['number', '0', '100', '1', '33']);
  Object.keys(by).forEach((k) => assert.ok(labels[by[k].attrs.id], 'a label for ' + k));
  assert.ok(texts.some((t) => /My Mesh/.test(t)), 'section title');
  // Owner decision 2026-12-16: the overview's "Needs attention" list is
  // gone; the floors act on the List's status marker, and the hints say so.
  eq(texts.filter((t) => /needs attention/i.test(t)), [], 'no hint names the dropped list');
  eq(texts.filter((t) => /status marker in the List/.test(t)).length, 2, 'both floor hints name the List marker');
  assert.ok(root.attrs['data-cv2-my-mesh-section'] !== undefined, 'section hook');
  assert.strictEqual(load({ noRule: true }).api.buildMyMeshSettings(fakeDoc()), null, 'shown without the module');
});

// rc4 QA F3: after two changes the section showed one reset dot until the
// customizer was reopened. The debounced write skips the full re-render
// while a control in the panel has focus (the select or box just changed),
// so the dots are put in step in place.
function dotKeys(root) {
  const out = [];
  walk(root, (n) => { if (n.className === 'cv2-override-dot') out.push(n.attrs['data-reset-k']); });
  return out.sort();
}

test('F3: syncOverrideDots puts each My Mesh dot in step after a change, without a re-render', () => {
  const c = load();
  c.api.init({});
  c.api.setMyMeshSetting('defaultView', 'list');
  const doc = fakeDoc();
  const root = c.api.buildMyMeshSettings(doc);
  eq(dotKeys(root), ['defaultView'], 'one change, one dot');
  const controls = [];
  walk(root, (n) => { if (n.attrs && n.attrs['data-cv2-my-mesh']) controls.push(n); });
  // Two more changes while the block stays mounted (the panel kept focus).
  assert.strictEqual(c.api.setMyMeshSetting('trends', '24h'), true);
  assert.strictEqual(c.api.setMyMeshSetting('mapOpen', true), true);
  eq(dotKeys(root), ['defaultView'], 'precondition: a stale block');
  c.api.syncOverrideDots(root, doc);
  eq(dotKeys(root), ['defaultView', 'mapOpen', 'trends'], 'three overrides, three dots');
  // A value set back to its default loses its dot; nothing is doubled.
  c.api.setMyMeshSetting('defaultView', 'overview');
  c.api.syncOverrideDots(root, doc);
  c.api.syncOverrideDots(root, doc);
  eq(dotKeys(root), ['mapOpen', 'trends'], 'a default has no dot, a second sync adds none');
  const after = [];
  walk(root, (n) => { if (n.attrs && n.attrs['data-cv2-my-mesh']) after.push(n); });
  assert.ok(after.length === controls.length && after.every((n, i) => n === controls[i]), 'the controls were rebuilt (focus lost)');
});

// ── 6. Docs ─────────────────────────────────────────────────────────────────

test('CUSTOMIZATION.md names every key with its values and default', () => {
  const doc = fs.readFileSync(path.join(__dirname, 'docs/CUSTOMIZATION.md'), 'utf8');
  assert.ok(/`myMesh\.defaultView` \(`overview` or `list`, default `overview`\)/.test(doc), 'defaultView');
  assert.ok(/`myMesh\.mapOpen` \(`true` or `false`, default `false`\)/.test(doc), 'mapOpen');
  assert.ok(/`myMesh\.trends` \(`both`, `24h` or `7d`, default `both`\)/.test(doc), 'trends');
  assert.ok(/`myMesh\.skewFloor` \(`warning`, `critical` or `absurd`, default `warning`\)/.test(doc), 'skewFloor');
  assert.ok(/`myMesh\.scoreFloor` \(0 to 100, default 60\)/.test(doc), 'scoreFloor');
  assert.ok(!/Needs attention/.test(doc), 'the dropped list is not named');
  ['user-guide/customization.md', 'user-guide/getting-started.md', 'user-guide/owner-account.md'].forEach((f) =>
    assert.ok(!/needs attention/i.test(fs.readFileSync(path.join(__dirname, 'docs', f), 'utf8')), f + ' names the dropped list'));
});

for (const [name, fn] of tests) {
  try { fn(); passed++; console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
