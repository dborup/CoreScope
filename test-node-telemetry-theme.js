/**
 * The Telemetry view's four
 * graph colours in the customizer.
 *
 * The real public/customize-v2.js runs in a vm sandbox
 * (tests/customizer-sandbox.js) and public/node-remote.css is read as it
 * ships; nothing is copied.
 *   1. the keys: THEME_CSS_MAP maps telemetryLine1, telemetryLine2,
 *      telemetryFlood and telemetryDirect to --nt-line-1, --nt-line-2,
 *      --nt-flood and --nt-direct; each has a label and a one-line hint;
 *   2. preset detection: none is a THEME_COLOR_KEY, no preset defines one,
 *      and a recolour leaves the preset picked;
 *   3. node-remote.css: a light value in :root and a dark value in both dark
 *      blocks for each, the light ones the palette validator's;
 *   4. applyCSS, export and import: a pick reaches the variable in light and
 *      dark, and the keys round-trip through the exported JSON; Reset All
 *      strips them;
 *   5. the Theme tab's group: built with createElement only while the
 *      client config's gatewayTelemetry is on, one row per key for the mode
 *      being edited; a panel opened before the config landed asks again.
 * Usage: node test-node-telemetry-theme.js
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
const eq = (a, b, m) => (m === undefined ? assert.deepStrictEqual(plain(a), b) : assert.deepStrictEqual(plain(a), b, m));

const KEYS = ['telemetryLine1', 'telemetryLine2', 'telemetryFlood', 'telemetryDirect'];
const VARS = { telemetryLine1: '--nt-line-1', telemetryLine2: '--nt-line-2', telemetryFlood: '--nt-flood', telemetryDirect: '--nt-direct' };
// The values decided after the palette validator's run: light on the
// white card, dark the mock-up's. Line 1 is not the accent in either mode
// (light: too pale on white; dark: Sunset's and Ember's accents meet line 2).
const LIGHT = { '--nt-line-1': '#257de0', '--nt-line-2': '#c2410c', '--nt-flood': '#008f7a', '--nt-direct': '#a16207' };
const DARK = { '--nt-line-1': '#4a9eff', '--nt-line-2': '#e76624', '--nt-flood': '#00a888', '--nt-direct': '#d28e05' };

const CSS_FILE = path.join(__dirname, 'public/node-remote.css');

// Every declaration of a --nt-* colour in a stylesheet, with the chain of
// blocks it sits in (e.g. '@media (prefers-color-scheme: dark) > :root:not(...)').
function ntDeclarations(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const stack = [];
  let buf = '';
  for (const ch of text) {
    if (ch === '{') { stack.push(buf.trim()); buf = ''; }
    else if (ch === '}') { flush(); stack.pop(); buf = ''; }
    else if (ch === ';') { flush(); buf = ''; }
    else buf += ch;
  }
  function flush() {
    const m = buf.trim().match(/^(--nt-(?:line-1|line-2|flood|direct))\s*:\s*(.+)$/);
    if (m) out.push({ block: stack.join(' > '), name: m[1], value: m[2].trim() });
  }
  return out;
}

const LIGHT_BLOCK = ':root';
const DARK_BLOCKS = ['@media (prefers-color-scheme: dark) > :root:not([data-theme="light"])', '[data-theme="dark"]'];

// A small DOM for the createElement-built group; innerHTML throws.
function fakeDoc() {
  function el(tag) {
    return {
      tagName: tag.toUpperCase(), children: [], attrs: {}, style: {}, className: '', textContent: '', value: '', type: '',
      appendChild(c) { this.children.push(c); return c; },
      setAttribute(n, v) { this.attrs[n] = String(v); },
      getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
      addEventListener() {},
      set innerHTML(v) { throw new Error('innerHTML used: ' + v); },
    };
  }
  return { createElement: el, createElementNS: (_ns, tag) => el(tag) };
}
function walk(n, fn) { fn(n); (n.children || []).forEach((c) => walk(c, fn)); }
// The group's rows: { key, section, label, hint, value, hex, dot }.
function rows(group) {
  const out = [];
  walk(group, (n) => {
    if (n.className !== 'cust-color-row') return;
    const [left, input, hex] = n.children;
    const [label, hint] = left.children;
    const field = input.attrs['data-cv2-field'].split('.');
    const dot = label.children.find((c) => c.className === 'cv2-override-dot');
    out.push({ section: field[0], key: field[1], type: input.type, label: label.textContent, hint: hint.textContent,
      value: input.value, hex: hex.textContent, dot: dot ? dot.attrs['data-reset-k'] : null });
  });
  return out;
}

// o: { theme, telemetry (window.MC_GATEWAY_TELEMETRY; omitted: not set),
//      ready (window.MeshConfigReady), css (the stylesheet's values by name) }
function load(o) {
  o = o || {};
  return loadCustomizer({
    theme: o.theme,
    setup: (ctx) => {
      if ('telemetry' in o) ctx.window.MC_GATEWAY_TELEMETRY = o.telemetry;
      if (o.ready) ctx.window.MeshConfigReady = o.ready;
      // What the page draws with, as getComputedStyle reads it back.
      if (o.css) ctx.getComputedStyle = () => ({ getPropertyValue: (n) => o.css[n] || '' });
    },
  });
}

// ── 1. The keys ─────────────────────────────────────────────────────────────

test('THEME_CSS_MAP maps the four keys to --nt-line-1, --nt-line-2, --nt-flood and --nt-direct', () => {
  const { api } = load();
  eq(api.TELEMETRY_COLOR_KEYS, KEYS);
  KEYS.forEach((k) => assert.strictEqual(api.THEME_CSS_MAP[k], VARS[k], k));
  const mapped = Object.keys(api.THEME_CSS_MAP).filter((k) => /^--nt-/.test(api.THEME_CSS_MAP[k]));
  eq(mapped, KEYS);
});

test('each key has a label saying what it is for and a one-line hint naming the Telemetry view', () => {
  const { api } = load({ telemetry: true });
  const got = rows(api.buildTelemetryColors(fakeDoc()));
  eq(got.map((r) => r.label), ['Telemetry line 1', 'Telemetry line 2', 'Flood', 'Direct']);
  got.forEach((r) => {
    assert.ok(/^Telemetry view: /.test(r.hint), r.key + ' hint: ' + r.hint);
    assert.ok(!/\n/.test(r.hint) && r.hint.length <= 110, r.key + ' hint is not one line: ' + r.hint);
  });
  assert.ok(/flood/.test(got[2].hint) && /direct/.test(got[3].hint), 'flood and direct hints');
});

// ── 2. Preset detection ─────────────────────────────────────────────────────

test('kept out of preset detection: not THEME_COLOR_KEYS, and no preset defines one', () => {
  const { api } = load();
  KEYS.forEach((k) => assert.strictEqual(api.THEME_COLOR_KEYS.indexOf(k), -1, k + ' is in THEME_COLOR_KEYS'));
  Object.keys(api.PRESETS).forEach((id) => KEYS.forEach((k) => {
    const p = api.PRESETS[id];
    assert.ok(!(p.theme && k in p.theme) && !(p.themeDark && k in p.themeDark), id + ' defines ' + k);
  }));
});

test('a telemetry recolour, light or dark, leaves the picked preset detected', () => {
  const { api, ctx } = load();
  const p = api.PRESETS.ocean;
  ctx.window.SITE_CONFIG = { theme: Object.assign({}, p.theme), themeDark: Object.assign({}, p.themeDark) };
  assert.strictEqual(api.detectActivePreset(), 'ocean', 'the preset alone');
  ctx.window.SITE_CONFIG = {
    theme: Object.assign({}, p.theme, { telemetryFlood: '#123456', telemetryLine1: '#654321' }),
    themeDark: Object.assign({}, p.themeDark, { telemetryDirect: '#abcdef', telemetryLine2: '#fedcba' }),
  };
  assert.strictEqual(api.detectActivePreset(), 'ocean', 'a recoloured graph dropped the preset');
  ctx.window.SITE_CONFIG = { theme: Object.assign({}, p.theme, { accent: '#123456' }), themeDark: Object.assign({}, p.themeDark) };
  assert.strictEqual(api.detectActivePreset(), null, 'a page colour still does (the check means something)');
});

// ── 3. The stylesheet ───────────────────────────────────────────────────────

test('node-remote.css: one light value in :root and one dark value in each dark block, per variable', () => {
  const d = ntDeclarations(fs.readFileSync(CSS_FILE, 'utf8'));
  Object.values(VARS).forEach((v) => {
    const mine = d.filter((x) => x.name === v);
    eq(mine.map((x) => x.block), [LIGHT_BLOCK].concat(DARK_BLOCKS), v + ' blocks');
  });
});

test('node-remote.css: the light values are the palette validator’s, the dark ones the mock-up’s', () => {
  const d = ntDeclarations(fs.readFileSync(CSS_FILE, 'utf8'));
  Object.values(VARS).forEach((v) => {
    assert.strictEqual(d.find((x) => x.name === v && x.block === LIGHT_BLOCK).value.toLowerCase(), LIGHT[v], 'light ' + v);
    DARK_BLOCKS.forEach((b) => assert.strictEqual(d.find((x) => x.name === v && x.block === b).value.toLowerCase(), DARK[v], b + ' ' + v));
  });
});

test('no other stylesheet declares them', () => {
  const dir = path.join(__dirname, 'public');
  fs.readdirSync(dir).filter((f) => f.endsWith('.css') && f !== 'node-remote.css').forEach((f) => {
    eq(ntDeclarations(fs.readFileSync(path.join(dir, f), 'utf8')), [], f);
  });
});

// ── 4. applyCSS, export, import, reset ──────────────────────────────────────

test('applyCSS: a pick reaches its variable, light and dark (the dark one from themeDark)', () => {
  const c = load();
  c.api.init({});
  c.api.writeOverrides({ theme: { telemetryLine1: '#111111', telemetryLine2: '#222222', telemetryFlood: '#333333', telemetryDirect: '#444444' } });
  c.api.applyCSS(c.api.computeEffective({}, c.api.readOverrides()), c.api.readOverrides());
  eq(KEYS.map((k) => c.rootStyle._props[VARS[k]]), ['#111111', '#222222', '#333333', '#444444']);
  const d = load({ theme: 'dark' });
  d.api.init({});
  d.api.writeOverrides({ theme: { telemetryFlood: '#333333' }, themeDark: { telemetryFlood: '#00ffaa' } });
  d.api.applyCSS(d.api.computeEffective({}, d.api.readOverrides()), d.api.readOverrides());
  assert.strictEqual(d.rootStyle._props['--nt-flood'], '#00ffaa');
  assert.strictEqual(d.rootStyle._props['--nt-line-1'], undefined, 'an unpicked key is left to the stylesheet');
});

test('per mode: a light pick is not drawn in dark, a dark pick not in light, and a cleared pick leaves <html>', () => {
  const darkMode = (c, on) => { c.ctx.document.documentElement.getAttribute = (n) => (n === 'data-theme' ? (on ? 'dark' : 'light') : null); };
  const apply = (c) => c.api.applyCSS(c.api.computeEffective({}, c.api.readOverrides()), c.api.readOverrides());
  const c = load();
  c.api.init({});
  c.api.writeOverrides({ theme: { telemetryFlood: '#333333' } });
  apply(c);
  assert.strictEqual(c.rootStyle._props['--nt-flood'], '#333333', 'light draws the light pick');
  darkMode(c, true);
  apply(c);
  assert.strictEqual(c.rootStyle._props['--nt-flood'], undefined, 'dark draws node-remote.css’s dark flood, not the light pick');
  c.api.writeOverrides({ theme: { telemetryFlood: '#333333' }, themeDark: { telemetryFlood: '#00ffaa' } });
  apply(c);
  assert.strictEqual(c.rootStyle._props['--nt-flood'], '#00ffaa', 'dark draws the dark pick');
  darkMode(c, false);
  apply(c);
  assert.strictEqual(c.rootStyle._props['--nt-flood'], '#333333', 'light again: the light pick, not the dark one');
  c.api.writeOverrides({ themeDark: { telemetryFlood: '#00ffaa' } });
  apply(c);
  assert.strictEqual(c.rootStyle._props['--nt-flood'], undefined, 'a cleared light pick leaves <html> (the reset dot)');
});

test('dark: a light pick does not show in the dark rows', () => {
  const c = load({ theme: 'dark', telemetry: true, css: { '--nt-line-1': '#4a9eff', '--nt-line-2': '#e76624', '--nt-flood': '#00a888', '--nt-direct': '#d28e05' } });
  c.api.writeOverrides({ theme: { telemetryFlood: '#333333' } });
  c.ctx.window.SITE_CONFIG = c.api.computeEffective({}, c.api.readOverrides());
  const r = rows(c.api.buildTelemetryColors(fakeDoc()));
  eq(r.map((x) => x.value), ['#4a9eff', '#e76624', '#00a888', '#d28e05']);
  eq(r.map((x) => x.dot), [null, null, null, null]);
});

test('export / import round trip: all four keys, light and dark, and they draw after import', () => {
  const delta = {
    theme: { telemetryLine1: '#102030', telemetryLine2: '#203040', telemetryFlood: '#304050', telemetryDirect: '#405060' },
    themeDark: { telemetryLine1: '#a0b0c0', telemetryLine2: '#b0c0d0', telemetryFlood: '#c0d0e0', telemetryDirect: '#d0e0f0' },
  };
  const a = load();
  a.api.writeOverrides(delta);
  const exported = JSON.parse(JSON.stringify(a.api.readOverrides()));
  eq(exported, delta);
  const v = load().api.validateShape(exported);
  assert.strictEqual(v.valid, true, JSON.stringify(v.errors));
  ['light', 'dark'].forEach((mode) => {
    const b = load({ theme: mode });
    b.api.writeOverrides(exported);
    eq(b.api.readOverrides(), delta, mode + ' stored');
    b.api.init({});
    b.api.applyCSS(b.api.computeEffective({}, b.api.readOverrides()), b.api.readOverrides());
    const want = delta[mode === 'dark' ? 'themeDark' : 'theme'];
    KEYS.forEach((k) => assert.strictEqual(b.rootStyle._props[VARS[k]], want[k], mode + ' ' + k));
  });
  assert.strictEqual(load().api.validateShape({ theme: { telemetryFlood: 'red;}' } }).valid, false, 'a bad colour is accepted on import');
});

test('Reset All strips the four variables from <html>', () => {
  const c = load();
  c.api.init({});
  c.api.writeOverrides({ theme: { telemetryFlood: '#333333', telemetryDirect: '#444444' } });
  c.api.applyCSS(c.api.computeEffective({}, c.api.readOverrides()), c.api.readOverrides());
  assert.strictEqual(c.rootStyle._props['--nt-flood'], '#333333');
  c.api.resetAll();
  Object.values(VARS).forEach((v) => assert.strictEqual(c.rootStyle._props[v], undefined, v));
  eq(c.api.readOverrides(), {});
});

// ── 5. The Theme tab's group ────────────────────────────────────────────────

test('telemetry off: no group (flag false, or not set), and the Theme tab holds only an empty mount', () => {
  [{ telemetry: false }, {}].forEach((o) => {
    const { api } = load(o);
    assert.strictEqual(api.buildTelemetryColors(fakeDoc()), null, JSON.stringify(o));
    const mount = fakeDoc().createElement('div');
    api.fillTelemetryColors(mount, fakeDoc());
    eq(mount.children.length, 0);
    const html = api.renderTheme();
    assert.ok(html.includes('<div data-cv2-telemetry-colors-mount></div>'), 'the mount');
    assert.ok(!/Telemetry graphs|telemetryFlood/.test(html), 'the group in the markup');
  });
});

test('telemetry on: a "Telemetry graphs" group, one colour row per key, editing the light theme', () => {
  const { api } = load({ telemetry: true, css: LIGHT });
  const g = api.buildTelemetryColors(fakeDoc());
  assert.strictEqual(g.tagName, 'DETAILS');
  assert.strictEqual(g.className, 'cust-telemetry-colors');
  assert.strictEqual(g.children[0].tagName, 'SUMMARY');
  assert.strictEqual(g.children[0].textContent, 'Telemetry graphs (4 options)');
  const r = rows(g);
  eq(r.map((x) => [x.section, x.key, x.type]), KEYS.map((k) => ['theme', k, 'color']));
  // No override: the row shows what the stylesheet draws with.
  eq(r.map((x) => x.value), KEYS.map((k) => LIGHT[VARS[k]]));
  eq(r.map((x) => x.hex), KEYS.map((k) => LIGHT[VARS[k]]));
  eq(r.map((x) => x.dot), [null, null, null, null]);
  const mount = fakeDoc().createElement('div');
  api.fillTelemetryColors(mount, fakeDoc());
  assert.strictEqual(mount.children.length, 1);
  assert.strictEqual(mount.children[0].className, 'cust-telemetry-colors');
});

test('telemetry on, dark: the rows edit themeDark; a pick shows with its override dot', () => {
  const c = load({ theme: 'dark', telemetry: true, css: { '--nt-line-1': '#4a9eff', '--nt-line-2': '#e76624', '--nt-flood': '#00a888', '--nt-direct': '#d28e05' } });
  c.api.writeOverrides({ themeDark: { telemetryFlood: '#00ffaa' } });
  c.ctx.window.SITE_CONFIG = c.api.computeEffective({}, c.api.readOverrides());
  const r = rows(c.api.buildTelemetryColors(fakeDoc()));
  eq(r.map((x) => x.section), ['themeDark', 'themeDark', 'themeDark', 'themeDark']);
  eq(r.map((x) => x.value), ['#4a9eff', '#e76624', '#00ffaa', '#d28e05']);
  eq(r.map((x) => x.dot), [null, null, 'telemetryFlood', null]);
});

test('a panel opened before the client config landed asks once the config is in, and only then', async () => {
  // Not known yet: waits for MeshConfigReady, then looks at the mount.
  let release;
  const ready = new Promise((res) => { release = res; });
  const c = load({ ready });
  let looked = 0;
  const mount = fakeDoc().createElement('div');
  Object.defineProperty(mount, 'isConnected', { get() { looked++; return false; } });
  c.api.fillTelemetryColors(mount, fakeDoc());
  eq(mount.children.length, 0);
  await Promise.resolve();
  assert.strictEqual(looked, 0, 'looked before the config was in');
  c.ctx.window.MC_GATEWAY_TELEMETRY = true;
  release();
  await new Promise((res) => setImmediate(res));
  assert.strictEqual(looked, 1, 'did not look again once the config was in');
  // The config says off: nothing to wait for.
  const off = load({ telemetry: false, ready: new Promise(() => {}) });
  let offLooked = 0;
  const m2 = fakeDoc().createElement('div');
  Object.defineProperty(m2, 'isConnected', { get() { offLooked++; return true; } });
  off.api.fillTelemetryColors(m2, fakeDoc());
  await new Promise((res) => setImmediate(res));
  assert.strictEqual(offLooked, 0);
});

test('the Theme tab keeps its other groups and edits the same section (refactor guard)', () => {
  const l = load({ telemetry: true }).api.renderTheme();
  assert.ok(/<details class="cust-scope-colors"/.test(l) && /<details class="cust-fonts"/.test(l), 'groups');
  assert.ok(l.indexOf('data-cv2-telemetry-colors-mount') > l.indexOf('cust-scope-colors') &&
    l.indexOf('data-cv2-telemetry-colors-mount') < l.indexOf('cust-fonts'), 'the mount sits before Fonts');
  assert.ok(l.includes('data-cv2-field="theme.accent"'), 'light edits theme');
  assert.ok(load({ theme: 'dark' }).api.renderTheme().includes('data-cv2-field="themeDark.accent"'), 'dark edits themeDark');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
