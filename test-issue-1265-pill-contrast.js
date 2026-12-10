/**
 * #1265 — every map cluster role pill meets WCAG 1.4.3 AA (≥ 4.5:1) for its
 * text, whatever sets the role colour:
 *   - the server-default nodeColors (cmd/server/routes.go, written into
 *     --mc-role-* by customize-v2.js when no CB preset is active, #1446),
 *   - every built-in colour-blind preset (cb-presets.js + the
 *     body[data-cb-preset] blocks in style.css),
 *   - a user's own node colour from the customizer,
 * in the light and the dark theme.
 *
 * The real public/roles.js, cb-presets.js and customize-v2.js run in one vm
 * context. getComputedStyle(body) resolves a custom property the way the
 * browser cascade does for a pill (a descendant of <body>):
 *   body inline > body[data-cb-preset="X"] rule (style.css) >
 *   :root inline > :root rule (style.css)
 * and the pill's text is the colour map.js gives it:
 *   var(--mc-role-X-text, #1a1a1a) on background var(--mc-role-X).
 *
 * Red on master: --mc-role-repeater-text stays #1a1a1a on the server
 * default #dc2626 (3.60:1) and companion #2563eb (3.37:1).
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const ROOT = __dirname;
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const ROLES = ['repeater', 'companion', 'room', 'sensor', 'observer'];
const THEMES = ['dark', 'light'];

// ── style.css: the :root role vars and each preset's body block ──────────
const css = read('public/style.css');
function declsOf(block) {
  const out = {};
  const re = /(--mc-role-[a-z-]+)\s*:\s*([^;]+);/g;
  let m;
  while ((m = re.exec(block))) out[m[1]] = m[2].replace(/\/\*.*?\*\//g, '').trim();
  return out;
}
const ROOT_CSS = {};
for (const m of css.matchAll(/(?:^|\n):root\s*\{([^}]*)\}/g)) Object.assign(ROOT_CSS, declsOf(m[1]));
const PRESET_CSS = {};
for (const m of css.matchAll(/body\[data-cb-preset="([a-z]+)"\]\s*\{([^}]*)\}/g)) PRESET_CSS[m[1]] = declsOf(m[2]);

// ── the server default nodeColors, read from the Go source ───────────────
function serverDefaultNodeColors() {
  const src = read('cmd/server/routes.go');
  const m = src.match(/nodeColors\s*:=\s*mergeMap\(map\[string\]interface\{\}\{([\s\S]*?)\}\s*,/);
  assert(m, 'nodeColors defaults not found in cmd/server/routes.go');
  const out = {};
  for (const kv of m[1].matchAll(/"([a-z]+)"\s*:\s*"(#[0-9a-fA-F]{6})"/g)) out[kv[1]] = kv[2];
  return out;
}
const SERVER_NODE_COLORS = serverDefaultNodeColors();

// ── WCAG ratio, independent of the code under test ──────────────────────
function lum(hex) {
  const h = hex.replace('#', '');
  const c = [0, 2, 4].map((i) => {
    const s = parseInt(h.slice(i, i + 2), 16) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function ratio(a, b) {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
const NAMED = { red: '#ff0000', navy: '#000080', gold: '#ffd700' };
function toHex(v) {
  v = String(v || '').trim().toLowerCase();
  if (NAMED[v]) return NAMED[v];
  let m = /^#([0-9a-f]{3})$/.exec(v);
  if (m) return '#' + m[1].replace(/./g, '$&$&');
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(v);
  if (m) return '#' + [m[1], m[2], m[3]].map((n) => (+n).toString(16).padStart(2, '0')).join('');
  throw new Error('cannot read colour "' + v + '"');
}

// ── a DOM just big enough for the three modules ──────────────────────────
function makeStyle() {
  const props = {};
  return {
    _props: props,
    color: '',
    display: '',
    setProperty(n, v) { props[n] = String(v); },
    removeProperty(n) { delete props[n]; },
    getPropertyValue(n) { return props[n] || ''; },
  };
}

function makeEnv(theme, storage) {
  storage = storage || {};
  const localStorage = {
    getItem: (k) => (k in storage ? storage[k] : null),
    setItem: (k, v) => { storage[k] = String(v); },
    removeItem: (k) => { delete storage[k]; },
  };
  const rootStyle = makeStyle();
  const bodyStyle = makeStyle();
  const bodyAttrs = {};
  const listeners = {};
  const docEl = {
    style: rootStyle,
    dataset: { theme },
    getAttribute: (n) => (n === 'data-theme' ? theme : null),
    setAttribute: () => {}, removeAttribute: () => {},
  };
  const body = {
    style: bodyStyle,
    setAttribute(n, v) { bodyAttrs[n] = String(v); },
    getAttribute(n) { return n in bodyAttrs ? bodyAttrs[n] : null; },
    removeAttribute(n) { delete bodyAttrs[n]; },
    hasAttribute(n) { return n in bodyAttrs; },
    appendChild() {}, removeChild() {},
  };
  // The cascade as seen by a pill (any <body> descendant).
  function resolve(name) {
    const inline = bodyStyle.getPropertyValue(name);
    if (inline) return inline;
    const preset = bodyAttrs['data-cb-preset'];
    if (preset && PRESET_CSS[preset] && PRESET_CSS[preset][name]) return PRESET_CSS[preset][name];
    return rootStyle.getPropertyValue(name) || ROOT_CSS[name] || '';
  }
  function getComputedStyle(el) {
    if (el === body || el === docEl) return { getPropertyValue: resolve };
    // the probe span for a CSS colour name
    const c = el && el.style && String(el.style.color || '').toLowerCase();
    const hex = NAMED[c];
    return { color: hex ? 'rgb(' + [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ') + ')' : '' };
  }
  const win = {
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener() {},
    dispatchEvent(ev) { (listeners[ev.type] || []).forEach((fn) => fn(ev)); return true; },
    SITE_CONFIG: {},
    matchMedia: () => ({ matches: theme === 'dark', addEventListener() {}, addListener() {} }),
  };
  const doc = {
    readyState: 'complete',
    documentElement: docEl,
    body,
    head: { appendChild() {} },
    createElement: () => {
      const st = makeStyle();
      // the probe: an unknown colour name leaves style.color empty, as in a browser
      return {
        style: new Proxy(st, {
          set(t, k, v) { t[k] = (k === 'color' && !NAMED[String(v).toLowerCase()] && !/^#|^rgb/.test(v)) ? '' : v; return true; },
        }),
        setAttribute() {}, appendChild() {}, addEventListener() {},
        querySelector: () => null, querySelectorAll: () => [],
      };
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const ctx = {
    window: win, document: doc, localStorage,
    console: { log: console.log, warn() {}, info() {}, error(...a) { if (!/PayloadLabels missing/.test(String(a[0]))) console.error(...a); } },
    getComputedStyle,
    setTimeout: (fn) => { fn(); return 0; }, clearTimeout() {},
    CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o && o.detail; } },
    Event: class { constructor(type) { this.type = type; } },
    MutationObserver: class { observe() {} disconnect() {} },
    HashChangeEvent: class {},
    navigator: { userAgent: 'node' },
    location: { hash: '', search: '', pathname: '/' },
    Proxy,
    fetch: () => new Promise(() => {}), // roles.js asks for /api/config/client; never answers here
  };
  Object.assign(win, { localStorage, document: doc, getComputedStyle, CustomEvent: ctx.CustomEvent, Event: ctx.Event, navigator: ctx.navigator, location: ctx.location, fetch: ctx.fetch });
  ctx.self = win;
  vm.createContext(ctx);
  for (const f of ['public/roles.js', 'public/cb-presets.js', 'public/customize-v2.js']) {
    vm.runInContext(read(f), ctx, { filename: f });
  }
  return { ctx, win, rootStyle, bodyStyle, bodyAttrs, resolve };
}

// The pill as map.js paints it: bg var(--mc-role-X), text
// var(--mc-role-X-text, #1a1a1a).
function pill(env, role) {
  const bg = toHex(env.resolve('--mc-role-' + role));
  const text = toHex(env.resolve('--mc-role-' + role + '-text') || '#1a1a1a');
  return { bg, text, ratio: ratio(text, bg) };
}
function assertAA(env, label) {
  const bad = [];
  for (const role of ROLES) {
    const p = pill(env, role);
    if (!(p.ratio >= 4.5)) bad.push(role + ' ' + p.text + ' on ' + p.bg + ' = ' + p.ratio.toFixed(2) + ':1');
  }
  assert(bad.length === 0, label + ': ' + bad.join('; '));
}
function boot(theme, userNodeColors) {
  const storage = {};
  if (userNodeColors) storage['cs-theme-overrides'] = JSON.stringify({ nodeColors: userNodeColors });
  storage['meshcore-theme'] = theme;
  const env = makeEnv(theme, storage);
  env.win._customizerV2.init({ nodeColors: Object.assign({}, SERVER_NODE_COLORS) });
  return env;
}

console.log('\n📋 #1265 — map cluster role pills meet 4.5:1\n');

test('the server default nodeColors are read from routes.go', () => {
  assert.deepStrictEqual(Object.keys(SERVER_NODE_COLORS).sort(), ROLES.slice().sort());
  assert.strictEqual(SERVER_NODE_COLORS.repeater.toLowerCase(), '#dc2626');
});

test('MCContrast.readableTextOn gives ≥ 4.5:1 on every grey and on every corner of the RGB cube', () => {
  const env = makeEnv('dark');
  const pick = env.win.MCContrast.readableTextOn;
  const samples = [];
  for (let g = 0; g < 256; g += 5) samples.push('#' + g.toString(16).padStart(2, '0').repeat(3));
  for (let r = 0; r < 256; r += 51) for (let g = 0; g < 256; g += 51) for (let b = 0; b < 256; b += 51) {
    samples.push('#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join(''));
  }
  for (const bg of samples) {
    const t = pick(bg);
    assert(ratio(t, bg) >= 4.5, bg + ' → ' + t + ' = ' + ratio(t, bg).toFixed(2));
  }
  assert.strictEqual(pick('#fff'), '#000000', '#rgb shorthand');
  assert.strictEqual(pick('rgb(220, 38, 38)'), '#ffffff', 'rgb() form');
  assert.strictEqual(pick('var(--x)'), null, 'unparsable → null');
});

for (const theme of THEMES) {
  test(`server-default nodeColors, no preset, ${theme}`, () => {
    const env = boot(theme);
    assert.strictEqual(env.bodyAttrs['data-cb-preset'], undefined, 'no preset active');
    // the pipeline really put the server palette on the pills
    assert.strictEqual(pill(env, 'repeater').bg, SERVER_NODE_COLORS.repeater.toLowerCase());
    assertAA(env, 'server defaults ' + theme);
  });

  test(`every built-in CB preset, ${theme}`, () => {
    const env = boot(theme);
    const MCP = env.win.MeshCorePresets;
    assert(MCP && MCP.list.length >= 5, 'presets loaded');
    for (const p of MCP.list) {
      MCP.applyPreset(p.id, { skipPersist: true });
      for (const role of ROLES) {
        assert.strictEqual(pill(env, role).bg, p.roleColors[role].toLowerCase(),
          p.id + ' ' + role + ' background is the preset colour');
      }
      assertAA(env, 'preset ' + p.id + ' ' + theme);
    }
    MCP.clearPreset();
    assert.strictEqual(pill(env, 'repeater').bg, SERVER_NODE_COLORS.repeater.toLowerCase(), 'clearPreset → server palette again');
    assertAA(env, 'after clearPreset ' + theme);
  });

  test(`a user's own node colours from the customizer, ${theme}`, () => {
    const picks = { repeater: '#777777', companion: '#ffff00', room: '#0000ff', sensor: '#808080', observer: '#3a7d44' };
    const env = boot(theme, picks);
    for (const role of ROLES) assert.strictEqual(pill(env, role).bg, picks[role], role + ' uses the pick');
    assertAA(env, 'user picks ' + theme);
  });

  test(`a user pick over an active preset, ${theme}`, () => {
    const env = boot(theme, { room: '#7a7a7a' });
    env.win.MeshCorePresets.applyPreset('trit', { skipPersist: true });
    assert.strictEqual(pill(env, 'room').bg, '#7a7a7a');
    assertAA(env, 'user pick over trit ' + theme);
  });

  test(`setRoleColorOverride (legacy customizer path) re-derives the text, ${theme}`, () => {
    const env = boot(theme);
    env.win.setRoleColorOverride('companion', '#fafafa');
    assert.strictEqual(pill(env, 'companion').text, '#000000');
    env.win.setRoleColorOverride('companion', '#101010');
    assert.strictEqual(pill(env, 'companion').text, '#ffffff');
    assertAA(env, 'override ' + theme);
  });
}

test('a CSS colour name in config.json is resolved, not left at #1a1a1a', () => {
  const env = makeEnv('dark');
  env.win._customizerV2.init({ nodeColors: Object.assign({}, SERVER_NODE_COLORS, { repeater: 'navy' }) });
  assert.strictEqual(env.bodyStyle.getPropertyValue('--mc-role-repeater-text'), '#ffffff');
});

test('an unresolvable colour drops the inline text so the style.css default applies', () => {
  const env = boot('dark');
  assert(env.bodyStyle.getPropertyValue('--mc-role-repeater-text'), 'set first');
  env.rootStyle.setProperty('--mc-role-repeater', 'not-a-colour');
  env.win.syncRoleTextColors();
  assert.strictEqual(env.bodyStyle.getPropertyValue('--mc-role-repeater-text'), '');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
