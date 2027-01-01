/* Unit tests for customizer v2 core functions */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); }
}

function makeSandbox() {
  const storage = {};
  const localStorage = {
    _data: storage,
    getItem(k) { return k in storage ? storage[k] : null; },
    setItem(k, v) { storage[k] = String(v); },
    removeItem(k) { delete storage[k]; },
    clear() { for (const k in storage) delete storage[k]; }
  };
  const ctx = {
    window: {
      addEventListener: () => {},
      dispatchEvent: () => {},
      SITE_CONFIG: {},
      _SITE_CONFIG_ORIGINAL_HOME: null,
    },
    document: {
      readyState: 'loading',
      createElement: (tag) => ({
        id: '', textContent: '', innerHTML: '', className: '',
        setAttribute: () => {}, appendChild: () => {},
        style: {}, addEventListener: () => {},
        querySelectorAll: () => [], querySelector: () => null,
      }),
      head: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
      documentElement: {
        style: { setProperty: () => {}, removeProperty: () => {}, getPropertyValue: () => '' },
        dataset: { theme: 'dark' },
        getAttribute: () => 'dark',
      },
    },
    console,
    localStorage,
    setTimeout: (fn) => fn(),
    clearTimeout: () => {},
    Date, Math, Array, Object, JSON, String, Number, Boolean,
    parseInt, parseFloat, isNaN, Infinity, NaN, undefined,
    MutationObserver: class { observe() {} },
    HashChangeEvent: class {},
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts && opts.detail; } },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  ctx.window.localStorage = localStorage;
  ctx.self = ctx.window;
  return ctx;
}

function loadCustomizer() {
  const ctx = makeSandbox();
  const labelsCode = fs.readFileSync('public/payload-labels.js', 'utf8');
  const code = fs.readFileSync('public/customize-v2.js', 'utf8');
  vm.createContext(ctx);
  vm.runInContext(labelsCode, ctx, { filename: 'payload-labels.js' });
  // #1018: index.html loads my-nodes.js before the customizer.
  vm.runInContext(fs.readFileSync('public/my-nodes.js', 'utf8'), ctx, { filename: 'my-nodes.js' });
  vm.runInContext(code, ctx, { filename: 'customize-v2.js' });
  return { ctx, api: ctx.window._customizerV2, ls: ctx.localStorage };
}

console.log('\n📋 Customizer V2 — Core Function Tests\n');

// ── readOverrides ──
console.log('readOverrides:');
test('returns {} when key is absent', () => {
  const { api } = loadCustomizer();
  const result = api.readOverrides();
  assert.strictEqual(JSON.stringify(result), '{}');
});

test('returns {} when key contains invalid JSON', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('cs-theme-overrides', 'not json{{{');
  assert.strictEqual(JSON.stringify(api.readOverrides()), '{}');
});

test('returns {} when key contains a non-object (string)', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('cs-theme-overrides', '"just a string"');
  assert.strictEqual(JSON.stringify(api.readOverrides()), '{}');
});

test('returns {} when key contains an array', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('cs-theme-overrides', '[1,2,3]');
  assert.strictEqual(JSON.stringify(api.readOverrides()), '{}');
});

test('returns {} when key contains a number', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('cs-theme-overrides', '42');
  assert.strictEqual(JSON.stringify(api.readOverrides()), '{}');
});

test('returns parsed object when valid', () => {
  const { api, ls } = loadCustomizer();
  const data = { theme: { accent: '#ff0000' } };
  ls.setItem('cs-theme-overrides', JSON.stringify(data));
  assert.deepStrictEqual(api.readOverrides(), data);
});

// ── writeOverrides ──
console.log('\nwriteOverrides:');
test('writes serialized JSON to localStorage', () => {
  const { api, ls } = loadCustomizer();
  const data = { theme: { accent: '#ff0000' } };
  api.writeOverrides(data);
  assert.deepStrictEqual(JSON.parse(ls.getItem('cs-theme-overrides')), data);
});

test('removes key when delta is empty {}', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('cs-theme-overrides', '{"theme":{}}');
  api.writeOverrides({});
  assert.strictEqual(ls.getItem('cs-theme-overrides'), null);
});

test('round-trips correctly (write → read = identical)', () => {
  const { api } = loadCustomizer();
  const data = { theme: { accent: '#abc', text: '#def' }, nodeColors: { repeater: '#111' } };
  api.writeOverrides(data);
  assert.deepStrictEqual(api.readOverrides(), data);
});

test('strips invalid color values silently', () => {
  const { api, ls } = loadCustomizer();
  api.writeOverrides({ theme: { accent: 'not-a-color' } });
  // Invalid color is stripped by _validateDelta; remaining empty object is stored as '{}'
  const stored = JSON.parse(ls.getItem('cs-theme-overrides'));
  assert.strictEqual(stored.theme, undefined);
});

test('strips out-of-range opacity', () => {
  const { api, ls } = loadCustomizer();
  api.writeOverrides({ heatmapOpacity: 1.5 });
  const stored1 = JSON.parse(ls.getItem('cs-theme-overrides'));
  assert.strictEqual(stored1.heatmapOpacity, undefined);
  api.writeOverrides({ heatmapOpacity: -0.1 });
  const stored2 = JSON.parse(ls.getItem('cs-theme-overrides'));
  assert.strictEqual(stored2.heatmapOpacity, undefined);
});

test('accepts valid opacity', () => {
  const { api, ls } = loadCustomizer();
  api.writeOverrides({ heatmapOpacity: 0.5 });
  const stored = JSON.parse(ls.getItem('cs-theme-overrides'));
  assert.strictEqual(stored.heatmapOpacity, 0.5);
});

// ── computeEffective ──
console.log('\ncomputeEffective:');
test('returns server defaults when overrides is {}', () => {
  const { api } = loadCustomizer();
  // The server config carries `home` since #525; without it computeEffective
  // fills in DEFAULT_HOME.
  const defaults = { theme: { accent: '#aaa', text: '#bbb' }, nodeColors: { repeater: '#ccc' }, home: { heroTitle: 'Mesh' } };
  const result = api.computeEffective(defaults, {});
  assert.deepStrictEqual(result, defaults);
});

test('overrides a single key in a section', () => {
  const { api } = loadCustomizer();
  const defaults = { theme: { accent: '#aaa', text: '#bbb' } };
  const result = api.computeEffective(defaults, { theme: { accent: '#ff0000' } });
  assert.strictEqual(result.theme.accent, '#ff0000');
  assert.strictEqual(result.theme.text, '#bbb');
});

test('overrides multiple keys across sections', () => {
  const { api } = loadCustomizer();
  const defaults = { theme: { accent: '#aaa' }, nodeColors: { repeater: '#bbb' } };
  const result = api.computeEffective(defaults, { theme: { accent: '#111' }, nodeColors: { repeater: '#222' } });
  assert.strictEqual(result.theme.accent, '#111');
  assert.strictEqual(result.nodeColors.repeater, '#222');
});

test('does not mutate either input', () => {
  const { api } = loadCustomizer();
  const defaults = { theme: { accent: '#aaa' } };
  const overrides = { theme: { accent: '#bbb' } };
  const defCopy = JSON.stringify(defaults);
  const ovrCopy = JSON.stringify(overrides);
  api.computeEffective(defaults, overrides);
  assert.strictEqual(JSON.stringify(defaults), defCopy);
  assert.strictEqual(JSON.stringify(overrides), ovrCopy);
});

test('handles missing sections in overrides gracefully', () => {
  const { api } = loadCustomizer();
  const defaults = { theme: { accent: '#aaa' }, nodeColors: { repeater: '#bbb' } };
  const result = api.computeEffective(defaults, { theme: { accent: '#ccc' } });
  assert.strictEqual(result.nodeColors.repeater, '#bbb');
});

test('array values in home are fully replaced, not merged', () => {
  const { api } = loadCustomizer();
  const defaults = { home: { steps: [{ emoji: '1', title: 'a', description: 'b' }], heroTitle: 'X' } };
  const overrides = { home: { steps: [{ emoji: '2', title: 'c', description: 'd' }, { emoji: '3', title: 'e', description: 'f' }] } };
  const result = api.computeEffective(defaults, overrides);
  assert.strictEqual(result.home.steps.length, 2);
  assert.strictEqual(result.home.steps[0].emoji, '2');
  assert.strictEqual(result.home.heroTitle, 'X'); // untouched
});

test('top-level scalars are directly replaced', () => {
  const { api } = loadCustomizer();
  const defaults = { heatmapOpacity: 0.5 };
  const result = api.computeEffective(defaults, { heatmapOpacity: 0.8 });
  assert.strictEqual(result.heatmapOpacity, 0.8);
});

// #2055: Request is REQ, with the older name REQUEST (#1799). The server
// sends both keys; the visitor's pick is stored under REQ.
console.log('\n#2055 Request colour under two names:');
const SERVER_TC_2055 = { ADVERT: '#22c55e', REQ: '#a855f7', REQUEST: '#a855f7' };

test('the pick under REQ wins over the server\'s REQ and REQUEST', () => {
  const { api } = loadCustomizer();
  const eff = api.computeEffective({ typeColors: SERVER_TC_2055 }, { typeColors: { REQ: '#0b5d1e' } });
  assert.strictEqual(eff.typeColors.REQ, '#0b5d1e');
  assert.strictEqual(eff.typeColors.REQUEST, undefined, 'the legacy key is folded into REQ');
  assert.strictEqual(eff.typeColors.ADVERT, '#22c55e');
});

test('a server that sends only REQUEST still colours REQ', () => {
  const { api } = loadCustomizer();
  const eff = api.computeEffective({ typeColors: { REQUEST: '#123456' } }, {});
  assert.deepStrictEqual(JSON.parse(JSON.stringify(eff.typeColors)), { REQ: '#123456' });
});

test('a server that sends only REQ keeps it', () => {
  const { api } = loadCustomizer();
  const eff = api.computeEffective({ typeColors: { REQ: '#123456' } }, {});
  assert.deepStrictEqual(JSON.parse(JSON.stringify(eff.typeColors)), { REQ: '#123456' });
});

test('a stored pick under the old name REQUEST still wins over the server', () => {
  const { api } = loadCustomizer();
  const eff = api.computeEffective({ typeColors: SERVER_TC_2055 }, { typeColors: { REQUEST: '#0b5d1e' } });
  assert.strictEqual(eff.typeColors.REQ, '#0b5d1e');
});

test('within one layer REQ wins over REQUEST, whatever the key order', () => {
  const { api } = loadCustomizer();
  const a = api.computeEffective({ typeColors: { REQUEST: '#111111', REQ: '#222222' } }, {});
  const b = api.computeEffective({ typeColors: { REQ: '#222222', REQUEST: '#111111' } }, {});
  assert.strictEqual(a.typeColors.REQ, '#222222');
  assert.strictEqual(b.typeColors.REQ, '#222222');
  const c = api.computeEffective({ typeColors: SERVER_TC_2055 }, { typeColors: { REQ: '#0b5d1e', REQUEST: '#333333' } });
  assert.strictEqual(c.typeColors.REQ, '#0b5d1e');
});

test('folding does not change the server config or the stored overrides', () => {
  const { api } = loadCustomizer();
  const server = { typeColors: Object.assign({}, SERVER_TC_2055) };
  const user = { typeColors: { REQUEST: '#0b5d1e' } };
  api.computeEffective(server, user);
  assert.deepStrictEqual(server.typeColors, SERVER_TC_2055);
  assert.deepStrictEqual(user.typeColors, { REQUEST: '#0b5d1e' });
});

test('applyCSS gives --type-req and TYPE_COLORS.REQ the pick', () => {
  const { ctx, api } = loadCustomizer();
  const written = {};
  ctx.document.documentElement.style.setProperty = (k, v) => { written[k] = v; };
  ctx.window.TYPE_COLORS = { ADVERT: '#000000', REQ: '#000000' };
  const user = { typeColors: { REQ: '#0b5d1e' } };
  api.applyCSS(api.computeEffective({ typeColors: SERVER_TC_2055 }, user), user);
  assert.strictEqual(written['--type-req'], '#0b5d1e');
  assert.strictEqual(ctx.window.TYPE_COLORS.REQ, '#0b5d1e');
  assert.strictEqual(ctx.window.TYPE_COLORS.REQUEST, undefined);
});

test('applyCSS on an unfolded config still lets REQ win over REQUEST', () => {
  const { ctx, api } = loadCustomizer();
  const written = {};
  ctx.document.documentElement.style.setProperty = (k, v) => { written[k] = v; };
  ctx.window.TYPE_COLORS = { REQ: '#000000' };
  api.applyCSS({ typeColors: { REQ: '#0b5d1e', REQUEST: '#a855f7' } }, {});
  assert.strictEqual(written['--type-req'], '#0b5d1e');
  assert.strictEqual(ctx.window.TYPE_COLORS.REQ, '#0b5d1e');
});

test('applyCSS given only REQUEST colours Request', () => {
  const { ctx, api } = loadCustomizer();
  const written = {};
  ctx.document.documentElement.style.setProperty = (k, v) => { written[k] = v; };
  ctx.window.TYPE_COLORS = { REQ: '#000000' };
  api.applyCSS({ typeColors: { REQUEST: '#0b5d1e' } }, {});
  assert.strictEqual(written['--type-req'], '#0b5d1e');
  assert.strictEqual(ctx.window.TYPE_COLORS.REQ, '#0b5d1e');
});

test('the load-time pass gives TYPE_COLORS.REQ the stored pick, not a stored REQUEST', () => {
  const ctx = makeSandbox();
  ctx.window.TYPE_COLORS = { REQ: '#000000' };
  ctx.localStorage.setItem('cs-theme-overrides', JSON.stringify({ typeColors: { REQ: '#0b5d1e', REQUEST: '#a855f7' } }));
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx, { filename: 'payload-labels.js' });
  vm.runInContext(fs.readFileSync('public/my-nodes.js', 'utf8'), ctx, { filename: 'my-nodes.js' });
  vm.runInContext(fs.readFileSync('public/customize-v2.js', 'utf8'), ctx, { filename: 'customize-v2.js' });
  assert.strictEqual(ctx.window.TYPE_COLORS.REQ, '#0b5d1e');
});

test('the load-time pass with only REQUEST stored colours REQ', () => {
  const ctx = makeSandbox();
  ctx.window.TYPE_COLORS = { REQ: '#000000' };
  ctx.localStorage.setItem('cs-theme-overrides', JSON.stringify({ typeColors: { REQUEST: '#0b5d1e' } }));
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx, { filename: 'payload-labels.js' });
  vm.runInContext(fs.readFileSync('public/my-nodes.js', 'utf8'), ctx, { filename: 'my-nodes.js' });
  vm.runInContext(fs.readFileSync('public/customize-v2.js', 'utf8'), ctx, { filename: 'customize-v2.js' });
  assert.strictEqual(ctx.window.TYPE_COLORS.REQ, '#0b5d1e');
});

// ── validateShape ──
console.log('\nvalidateShape:');
test('accepts valid delta objects', () => {
  const { api } = loadCustomizer();
  const result = api.validateShape({ theme: { accent: '#fff' }, heatmapOpacity: 0.5 });
  assert.strictEqual(result.valid, true);
});

test('accepts empty object', () => {
  const { api } = loadCustomizer();
  assert.strictEqual(api.validateShape({}).valid, true);
});

test('rejects non-objects (string)', () => {
  const { api } = loadCustomizer();
  assert.strictEqual(api.validateShape('hello').valid, false);
});

test('rejects non-objects (array)', () => {
  const { api } = loadCustomizer();
  assert.strictEqual(api.validateShape([1, 2]).valid, false);
});

test('rejects non-objects (null)', () => {
  const { api } = loadCustomizer();
  assert.strictEqual(api.validateShape(null).valid, false);
});

test('warns on unknown top-level keys', () => {
  const { api } = loadCustomizer();
  const result = api.validateShape({ unknownKey: {} });
  // Unknown keys produce a console.warn but validateShape still returns valid
  assert.strictEqual(result.valid, true);
  assert.strictEqual(result.errors.length, 0);
});

test('validates section types (rejects non-object section)', () => {
  const { api } = loadCustomizer();
  const result = api.validateShape({ theme: 'not an object' });
  assert.strictEqual(result.valid, false);
});

test('accepts valid rgb() color values in theme', () => {
  const { api } = loadCustomizer();
  const result = api.validateShape({ theme: { accent: 'rgb(1,2,3)' } });
  assert.strictEqual(result.valid, true);
});

test('rejects out-of-range opacity values', () => {
  const { api } = loadCustomizer();
  assert.strictEqual(api.validateShape({ heatmapOpacity: 2.0 }).valid, false);
  assert.strictEqual(api.validateShape({ liveHeatmapOpacity: -1 }).valid, false);
});

// ── migrateOldKeys ──
console.log('\nmigrateOldKeys:');
test('migrates all 7 keys correctly', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('meshcore-user-theme', JSON.stringify({ theme: { accent: '#f00' }, branding: { siteName: 'Test' } }));
  ls.setItem('meshcore-timestamp-mode', 'absolute');
  ls.setItem('meshcore-timestamp-timezone', 'utc');
  ls.setItem('meshcore-timestamp-format', 'iso-seconds');
  ls.setItem('meshcore-timestamp-custom-format', 'YYYY-MM-DD');
  ls.setItem('meshcore-heatmap-opacity', '0.7');
  ls.setItem('meshcore-live-heatmap-opacity', '0.3');
  const result = api.migrateOldKeys();
  assert.strictEqual(result.theme.accent, '#f00');
  assert.strictEqual(result.branding.siteName, 'Test');
  assert.strictEqual(result.timestamps.defaultMode, 'absolute');
  assert.strictEqual(result.timestamps.timezone, 'utc');
  assert.strictEqual(result.heatmapOpacity, 0.7);
  assert.strictEqual(result.liveHeatmapOpacity, 0.3);
  // Legacy keys removed
  assert.strictEqual(ls.getItem('meshcore-user-theme'), null);
  assert.strictEqual(ls.getItem('meshcore-timestamp-mode'), null);
  // New key written
  assert.notStrictEqual(ls.getItem('cs-theme-overrides'), null);
});

test('handles partial migration (only some keys)', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('meshcore-timestamp-mode', 'ago');
  const result = api.migrateOldKeys();
  assert.strictEqual(result.timestamps.defaultMode, 'ago');
  assert.strictEqual(ls.getItem('meshcore-timestamp-mode'), null);
});

test('handles invalid JSON in meshcore-user-theme', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('meshcore-user-theme', '{bad json');
  const result = api.migrateOldKeys();
  // Should not crash, returns delta (possibly empty besides what was valid)
  assert(result !== null);
  assert.strictEqual(ls.getItem('meshcore-user-theme'), null);
});

test('skips migration if cs-theme-overrides already exists', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('cs-theme-overrides', '{"theme":{}}');
  ls.setItem('meshcore-user-theme', JSON.stringify({ theme: { accent: '#f00' } }));
  const result = api.migrateOldKeys();
  assert.strictEqual(result, null);
  // Legacy key NOT removed (migration skipped entirely)
  assert.notStrictEqual(ls.getItem('meshcore-user-theme'), null);
});

test('returns null when no legacy keys found', () => {
  const { api } = loadCustomizer();
  assert.strictEqual(api.migrateOldKeys(), null);
});

test('drops unknown keys from meshcore-user-theme', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('meshcore-user-theme', JSON.stringify({ theme: { accent: '#f00' }, unknownStuff: 'hi' }));
  const result = api.migrateOldKeys();
  assert.strictEqual(result.theme.accent, '#f00');
  assert.strictEqual(result.unknownStuff, undefined);
});

// ── THEME_CSS_MAP completeness ──
console.log('\nTHEME_CSS_MAP:');
test('includes surface3 mapping', () => {
  const { api } = loadCustomizer();
  assert.strictEqual(api.THEME_CSS_MAP.surface3, '--surface-3');
});

test('includes sectionBg mapping', () => {
  const { api } = loadCustomizer();
  assert.strictEqual(api.THEME_CSS_MAP.sectionBg, '--section-bg');
});

// #353: the 1-byte path hash warning colour is themeable.
test('maps pathHashWarn → --path-hash-warn (#353)', () => {
  const { api } = loadCustomizer();
  assert.strictEqual(api.THEME_CSS_MAP.pathHashWarn, '--path-hash-warn');
});

test('applyCSS writes --path-hash-warn when overridden (#353)', () => {
  const { ctx, api } = loadCustomizer();
  const written = {};
  ctx.document.documentElement.style.setProperty = (k, v) => { written[k] = v; };
  api.applyCSS({ theme: { pathHashWarn: '#123456' } }, {});
  assert.strictEqual(written['--path-hash-warn'], '#123456');
});

test('pathHashWarn has a label, a hint and an Advanced row (#353)', () => {
  const src = fs.readFileSync('public/customize-v2.js', 'utf8');
  assert.match(src, /pathHashWarn: '1-byte Path Hash'/);
  // #353 round 3: the hint describes a recommendation accent, not an error.
  assert.match(src, /pathHashWarn: '[^']*recommend[^']*1-byte path hash[^']*'/);
  assert.match(src, /var ADVANCED_KEYS = \[[^\]]*'pathHashWarn'/);
});

test('matches all keys from old app.js varMap', () => {
  const { api } = loadCustomizer();
  const expectedKeys = [
    'accent', 'accentHover', 'navBg', 'navBg2', 'navText', 'navTextMuted',
    'background', 'text', 'textMuted', 'border',
    'statusGreen', 'statusYellow', 'statusRed',
    'surface1', 'surface2', 'surface3',
    'cardBg', 'contentBg', 'inputBg',
    'rowStripe', 'rowHover', 'detailBg',
    'selectedBg', 'sectionBg',
    'font', 'mono'
  ];
  for (const key of expectedKeys) {
    assert(key in api.THEME_CSS_MAP, `Missing key: ${key}`);
  }
});

// ── _isOverridden tests ──
console.log('\n_isOverridden (value comparison):');

test('returns false when no overrides exist', () => {
  const { api } = loadCustomizer();
  api.init({ theme: { accent: '#aaa' } });
  assert.strictEqual(api.isOverridden('theme', 'accent'), false);
});

test('returns false when override matches server default', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#aaa' } }));
  api.init({ theme: { accent: '#aaa' } });
  assert.strictEqual(api.isOverridden('theme', 'accent'), false);
});

test('returns true when override differs from server default', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#bbb' } }));
  api.init({ theme: { accent: '#aaa' } });
  assert.strictEqual(api.isOverridden('theme', 'accent'), true);
});

test('returns false for key not in overrides', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#bbb' } }));
  api.init({ theme: { accent: '#aaa', border: '#ccc' } });
  assert.strictEqual(api.isOverridden('theme', 'border'), false);
});

test('returns true when server has no default for overridden key', () => {
  const { api, ls } = loadCustomizer();
  ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#bbb' } }));
  api.init({});
  assert.strictEqual(api.isOverridden('theme', 'accent'), true);
});

// ── Bug #518 Fixes ──

test('phantom overrides cleaned on init — matching scalars removed', () => {
  const { api, ls } = loadCustomizer();
  const server = { theme: { accent: '#4a9eff', border: '#e2e5ea' }, typeColors: { ADVERT: '#22c55e' } };
  ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#4a9eff' }, typeColors: { ADVERT: '#22c55e' } }));
  api.init(server);
  const delta = JSON.parse(ls.getItem('cs-theme-overrides') || '{}');
  assert.ok(!delta.theme, 'phantom theme override should be cleaned');
  assert.ok(!delta.typeColors, 'phantom typeColors override should be cleaned');
});

test('phantom overrides cleaned on init — matching arrays removed', () => {
  const { api, ls } = loadCustomizer();
  const server = { home: { steps: [{ emoji: '📡', title: 'Go', description: 'Do it' }] } };
  ls.setItem('cs-theme-overrides', JSON.stringify({ home: { steps: [{ emoji: '📡', title: 'Go', description: 'Do it' }] } }));
  api.init(server);
  const delta = JSON.parse(ls.getItem('cs-theme-overrides') || '{}');
  assert.ok(!delta.home, 'phantom home array override should be cleaned');
});

test('real overrides preserved after init cleanup', () => {
  const { api, ls } = loadCustomizer();
  const server = { theme: { accent: '#4a9eff' } };
  ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#ff0000' } }));
  api.init(server);
  const delta = JSON.parse(ls.getItem('cs-theme-overrides'));
  assert.strictEqual(delta.theme.accent, '#ff0000');
});

test('isOverridden handles array comparison via JSON.stringify', () => {
  const { api, ls } = loadCustomizer();
  const server = { home: { steps: [{ emoji: '📡', title: 'Go', description: 'Do' }] } };
  ls.setItem('cs-theme-overrides', JSON.stringify({ home: { steps: [{ emoji: '📡', title: 'Go', description: 'Do' }] } }));
  api.init(server);
  assert.strictEqual(api.isOverridden('home', 'steps'), false, 'matching array should not be overridden');
});

test('isOverridden returns true for differing arrays', () => {
  const { api, ls } = loadCustomizer();
  const server = { home: { steps: [{ emoji: '📡', title: 'Go', description: 'Do' }] } };
  ls.setItem('cs-theme-overrides', JSON.stringify({ home: { steps: [{ emoji: '🚀', title: 'New', description: 'Changed' }] } }));
  api.init(server);
  assert.strictEqual(api.isOverridden('home', 'steps'), true, 'differing array should be overridden');
});

test('setOverride prunes value matching server default', () => {
  const { api, ls } = loadCustomizer();
  const server = { theme: { accent: '#4a9eff' } };
  api.init(server);
  api.setOverride('theme', 'accent', '#4a9eff');
  // debounce fires synchronously in sandbox
  const delta = JSON.parse(ls.getItem('cs-theme-overrides') || '{}');
  assert.ok(!delta.theme || !delta.theme.accent, 'matching value should be pruned after setOverride');
});

// ── Fix #2: _cleanPhantomOverrides when server has no section ──

test('phantom overrides cleaned when server has NO home section', () => {
  const { api, ls } = loadCustomizer();
  // Server has theme but NO home — the common deployment case
  const server = { theme: { accent: '#4a9eff' } };
  ls.setItem('cs-theme-overrides', JSON.stringify({ home: { checklist: [], steps: [] } }));
  api.init(server);
  const delta = JSON.parse(ls.getItem('cs-theme-overrides') || '{}');
  assert.ok(!delta.home, 'phantom home override should be removed when server has no home section');
});

test('phantom overrides cleaned when server section is undefined — empty arrays removed', () => {
  const { api, ls } = loadCustomizer();
  const server = { theme: { accent: '#4a9eff' }, nodeColors: { repeater: '#dc2626' } };
  // timestamps has actual values (not phantom), home has empty arrays (phantom)
  ls.setItem('cs-theme-overrides', JSON.stringify({
    timestamps: { defaultMode: 'ago', timezone: 'local' },
    home: { checklist: [], steps: [] }
  }));
  api.init(server);
  const delta = JSON.parse(ls.getItem('cs-theme-overrides') || '{}');
  assert.ok(!delta.home, 'phantom home with empty arrays should be removed');
  // timestamps has non-empty values — preserved even without server section
  assert.ok(delta.timestamps, 'timestamps with actual values should be preserved');
  assert.strictEqual(delta.timestamps.defaultMode, 'ago');
});

// ── Fix #4: setOverride with value matching server default is NOT stored ──

test('setOverride with value matching server default is not stored', () => {
  const { api, ls } = loadCustomizer();
  const server = { theme: { accent: '#4a9eff', border: '#e2e5ea' } };
  api.init(server);
  // Set override to same value as server default
  api.setOverride('theme', 'accent', '#4a9eff');
  const delta = JSON.parse(ls.getItem('cs-theme-overrides') || '{}');
  assert.ok(!delta.theme || !delta.theme.accent, 'value matching server default should not be stored');
});

test('existing user overrides are NOT pruned by setOverride on other keys', () => {
  const { api, ls } = loadCustomizer();
  const server = { theme: { accent: '#4a9eff', border: '#e2e5ea' } };
  // User previously chose a custom accent (different from server default)
  ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#ff0000' } }));
  api.init(server);
  // Now user changes border — accent should be preserved
  api.setOverride('theme', 'border', '#00ff00');
  const delta = JSON.parse(ls.getItem('cs-theme-overrides') || '{}');
  assert.strictEqual(delta.theme.accent, '#ff0000', 'pre-existing custom override should be preserved');
  assert.strictEqual(delta.theme.border, '#00ff00', 'new non-matching override should be stored');
});

// ── Fix #895: export/import includes favorites and claimed nodes ──

test('readOverrides includes favorites from localStorage', () => {
  const { api, ls } = loadCustomizer();
  api.init({});
  ls.setItem('meshcore-favorites', JSON.stringify(['abc123', 'def456']));
  const data = api.readOverrides();
  assert.deepStrictEqual(data.favorites, ['abc123', 'def456'], 'favorites should be included in export');
});

test('readOverrides includes myNodes from localStorage', () => {
  const { api, ls } = loadCustomizer();
  api.init({});
  ls.setItem('meshcore-my-nodes', JSON.stringify([{pubkey: 'abc123', name: 'Node1', addedAt: 1000}]));
  const data = api.readOverrides();
  // #1018: the list now comes through MyNodes, built in the sandbox's realm.
  assert.deepStrictEqual(JSON.parse(JSON.stringify(data.myNodes)), [{pubkey: 'abc123', name: 'Node1', addedAt: 1000}], 'myNodes should be included in export');
});

test('writeOverrides restores favorites to localStorage', () => {
  const { api, ls } = loadCustomizer();
  api.init({});
  api.writeOverrides({ favorites: ['abc123', 'def456'] });
  const favs = JSON.parse(ls.getItem('meshcore-favorites') || '[]');
  assert.deepStrictEqual(favs, ['abc123', 'def456'], 'favorites should be written to meshcore-favorites');
});

test('writeOverrides restores myNodes to localStorage', () => {
  const { api, ls } = loadCustomizer();
  api.init({});
  const nodes = [{pubkey: 'abc123', name: 'Node1', addedAt: 1000}];
  api.writeOverrides({ myNodes: nodes });
  const stored = JSON.parse(ls.getItem('meshcore-my-nodes') || '[]');
  assert.deepStrictEqual(stored, nodes, 'myNodes should be written to meshcore-my-nodes');
});

test('validateShape accepts favorites array', () => {
  const { api } = loadCustomizer();
  api.init({});
  const result = api.validateShape({ favorites: ['abc123'] });
  assert.ok(result.valid, 'favorites array should be valid');
});

test('validateShape accepts myNodes array', () => {
  const { api } = loadCustomizer();
  api.init({});
  const result = api.validateShape({ myNodes: [{pubkey: 'abc', name: 'N', addedAt: 1}] });
  assert.ok(result.valid, 'myNodes array should be valid');
});

test('validateShape rejects non-array favorites', () => {
  const { api } = loadCustomizer();
  api.init({});
  const result = api.validateShape({ favorites: 'not-an-array' });
  assert.ok(!result.valid, 'non-array favorites should be invalid');
});

test('validateShape rejects non-array myNodes', () => {
  const { api } = loadCustomizer();
  api.init({});
  const result = api.validateShape({ myNodes: 'not-an-array' });
  assert.ok(!result.valid, 'non-array myNodes should be invalid');
});

// ── #342 M1: saved packet filters in the Export/Import file ──
console.log('\n#342 M1 saved filters in export/import:');
const SF_KEY = 'corescope_saved_filters_v1';
function loadCustomizerWithFilters() {
  const loaded = loadCustomizer();
  // index.html loads filter-ux.js after the customizer; it only has to be
  // there by the time an export or import runs.
  vm.runInContext(fs.readFileSync('public/filter-ux.js', 'utf8'), loaded.ctx, { filename: 'filter-ux.js' });
  loaded.api.init({});
  return loaded;
}

test('readOverrides adds the user saved filters, never the built-in starters', () => {
  const { api, ls } = loadCustomizerWithFilters();
  ls.setItem(SF_KEY, JSON.stringify([{ name: 'mine', expr: 'snr > 10', ts: 5 }]));
  const data = JSON.parse(JSON.stringify(api.readOverrides()));
  assert.deepStrictEqual(data.savedFilters, [{ name: 'mine', expr: 'snr > 10' }]);
});

test('an export without saved filters is byte for byte as before', () => {
  const seed = (ls) => {
    ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#ff00aa' }, distanceUnit: 'mi' }));
    ls.setItem('meshcore-favorites', JSON.stringify(['abc123']));
  };
  const before = loadCustomizer(); before.api.init({}); seed(before.ls);
  const after = loadCustomizerWithFilters(); seed(after.ls);
  const a = JSON.stringify(before.api.readOverrides(), null, 2);
  const b = JSON.stringify(after.api.readOverrides(), null, 2);
  assert.strictEqual(b, a);
  assert.ok(!('savedFilters' in after.api.readOverrides()), 'no empty savedFilters section');
});

test('writeOverrides stores imported filters through SavedFilters, not in cs-theme-overrides', () => {
  const { api, ls, ctx } = loadCustomizerWithFilters();
  ls.setItem(SF_KEY, JSON.stringify([{ name: 'old', expr: 'hops > 1', ts: 1 }]));
  api.writeOverrides({ theme: { accent: '#112233' }, savedFilters: [{ name: 'a', expr: 'snr > 1' }, { name: 'b', expr: 'type == ADVERT' }] });
  const names = ctx.window.FilterUX.SavedFilters.list().filter(f => !f.builtin).map(f => f.name);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(names)), ['a', 'b'], 'replaced like favorites');
  const stored = JSON.parse(ls.getItem('cs-theme-overrides'));
  assert.ok(!('savedFilters' in stored), 'savedFilters never lands in cs-theme-overrides');
  assert.strictEqual(stored.theme.accent, '#112233');
});

test('an import round trip restores the filters', () => {
  const { api, ls } = loadCustomizerWithFilters();
  ls.setItem(SF_KEY, JSON.stringify([{ name: 'one', expr: 'snr > 1', ts: 1 }, { name: 'two', expr: 'hops > 2', ts: 2 }]));
  const file = JSON.parse(JSON.stringify(api.readOverrides(), null, 2));
  ls.removeItem(SF_KEY);
  assert.ok(api.validateShape(file).valid);
  api.writeOverrides(file);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(api.readOverrides().savedFilters)), [{ name: 'one', expr: 'snr > 1' }, { name: 'two', expr: 'hops > 2' }]);
});

test('import drops oversized or malformed filter entries', () => {
  const { api, ls } = loadCustomizerWithFilters();
  api.writeOverrides({ savedFilters: [
    { name: 'ok', expr: 'snr > 1' },
    { name: 'x'.repeat(65), expr: 'snr > 1' },
    { name: 'big', expr: 'e'.repeat(501) },
    { name: 'num', expr: 42 },
    'junk', null,
  ] });
  const stored = JSON.parse(ls.getItem(SF_KEY));
  assert.deepStrictEqual(stored.map(f => f.name), ['ok']);
});

test('an old file without the section leaves the saved filters untouched', () => {
  const { api, ls } = loadCustomizerWithFilters();
  ls.setItem(SF_KEY, JSON.stringify([{ name: 'keep', expr: 'snr > 1', ts: 1 }]));
  const before = ls.getItem(SF_KEY);
  const file = { theme: { accent: '#445566' }, favorites: ['abc'] };
  assert.ok(api.validateShape(file).valid);
  api.writeOverrides(file);
  assert.strictEqual(ls.getItem(SF_KEY), before);
});

test('a section whose entries are all invalid leaves the saved filters untouched', () => {
  const { api, ls } = loadCustomizerWithFilters();
  ls.setItem(SF_KEY, JSON.stringify([{ name: 'keep', expr: 'snr > 1', ts: 1 }]));
  const before = ls.getItem(SF_KEY);
  api.writeOverrides({ savedFilters: [{ name: '', expr: '' }] });
  api.writeOverrides({ savedFilters: [] });
  assert.strictEqual(ls.getItem(SF_KEY), before);
});

test('a theme edit (read → write round trip) leaves the filter store byte for byte', () => {
  const { api, ls } = loadCustomizerWithFilters();
  ls.setItem(SF_KEY, JSON.stringify([{ name: 's', expr: 'snr > 1', ts: 1 }, { name: 'long', expr: 'x'.repeat(800), ts: 2 }]));
  const before = ls.getItem(SF_KEY);
  const delta = api.readOverrides();
  delta.theme = { accent: '#abcdef' };
  api.writeOverrides(delta);
  assert.strictEqual(ls.getItem(SF_KEY), before);
});

test('validateShape accepts a savedFilters array and rejects anything else', () => {
  const { api } = loadCustomizerWithFilters();
  assert.ok(api.validateShape({ savedFilters: [{ name: 'a', expr: 'snr > 1' }] }).valid);
  assert.ok(!api.validateShape({ savedFilters: 'nope' }).valid);
  assert.ok(!api.validateShape({ savedFilters: { name: 'a' } }).valid);
});

test('Reset All keeps the saved filters, like favorites', () => {
  const { api, ls } = loadCustomizerWithFilters();
  ls.setItem(SF_KEY, JSON.stringify([{ name: 'keep', expr: 'snr > 1', ts: 1 }]));
  const before = ls.getItem(SF_KEY);
  api.resetAll();
  assert.strictEqual(ls.getItem(SF_KEY), before);
});

test('savedFilters is a known section', () => {
  const src = fs.readFileSync('public/customize-v2.js', 'utf8');
  const m = src.match(/var VALID_SECTIONS = \[([^\]]*)\]/);
  assert.ok(m && /'savedFilters'/.test(m[1]), 'savedFilters in VALID_SECTIONS');
});

// ── #342 M1 review: F5, the import confirm (F2), the too-long notice (F1),
// and the visible answer after an import (F3 / #1486) ──
console.log('\n#342 M1 review: confirm, notice, import answer:');

test('F5: a savedFilters key inside cs-theme-overrides is never read back', () => {
  const { api, ls } = loadCustomizerWithFilters();
  ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#123456' }, savedFilters: [{ name: 'ghost', expr: 'snr > 1' }] }));
  assert.ok(!('savedFilters' in api.readOverrides()), 'no ghost section with an empty store');
  const delta = api.readOverrides();
  delta.theme = { accent: '#654321' };
  api.writeOverrides(delta);
  assert.strictEqual(ls.getItem(SF_KEY), null, 'a theme edit does not import the ghost list');
});

test('importConfirmText uses the reviewed text with at most 5 names', () => {
  const { api } = loadCustomizerWithFilters();
  assert.strictEqual(api.importConfirmText(['My night filter', 'Our group']),
    'This file replaces the packet filters saved in this browser. These saved filters are not in the file, or are different in it, and will be lost: My night filter, Our group. Import the file anyway?');
  assert.ok(/: a, b, c, d, e and 3 more\. Import the file anyway\?$/.test(api.importConfirmText(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])));
  assert.ok(api.importConfirmText(['z'.repeat(500)]).length < 260, 'a long name is shortened');
});

test('tooLongText names the filters that stay out of the file', () => {
  const { api } = loadCustomizerWithFilters();
  assert.strictEqual(api.tooLongText(['Long name']), '1 saved filter is too long to go in the file and stays only in this browser: Long name.');
  assert.strictEqual(api.tooLongText(['a', 'b']), '2 saved filters are too long to go in the file and stay only in this browser: a, b.');
  assert.strictEqual(api.tooLongText([]), '');
  assert.ok(/L\u2026$/.test(api.tooLongText(['L'.repeat(80)])), 'no period after the ellipsis');
  assert.ok(/L\u2026 Import the file anyway\?$/.test(api.importConfirmText(['L'.repeat(80)])));
});

function importCase(seed) {
  const loaded = loadCustomizerWithFilters();
  if (seed) loaded.ls.setItem(SF_KEY, JSON.stringify(seed));
  const asked = [];
  // The sandbox runs timers at once, so the answer is there on return.
  const run = (data, answer) => {
    let res;
    loaded.api.importText(typeof data === 'string' ? data : JSON.stringify(data), (msg) => { asked.push(msg); return answer; }, (r) => { res = r; });
    return res;
  };
  return Object.assign(loaded, { asked, run });
}

test('importText asks once when the file would delete or change a local filter; Cancel changes nothing', () => {
  const c = importCase([{ name: 'My night filter', expr: 'snr > 1', ts: 1 }]);
  c.ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#111111' } }));
  c.ls.setItem('meshcore-favorites', JSON.stringify(['aa']));
  const before = JSON.stringify(c.ls._data);
  const res = c.run({ theme: { accent: '#222222' }, favorites: ['bb'], savedFilters: [{ name: 'From laptop', expr: 'hops > 1' }] }, false);
  assert.strictEqual(c.asked.length, 1, 'one confirm');
  assert.ok(c.asked[0].indexOf('My night filter') !== -1);
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.cancelled, true);
  assert.strictEqual(JSON.stringify(c.ls._data), before, 'everything byte for byte');
});

test('importText on OK imports and says how many saved filters were replaced', () => {
  const c = importCase([{ name: 'a', expr: 'snr > 1', ts: 1 }, { name: 'b', expr: 'snr > 2', ts: 1 }, { name: 'keep', expr: 'hops > 1', ts: 1 }]);
  const res = c.run({ savedFilters: [{ name: 'keep', expr: 'hops > 1' }, { name: 'b', expr: 'snr > 3' }] }, true);
  assert.strictEqual(c.asked.length, 1);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.message, 'Imported. 2 saved filters replaced.');
  assert.deepStrictEqual(JSON.parse(c.ls.getItem(SF_KEY)).map(f => f.name), ['keep', 'b']);
  const one = importCase([{ name: 'a', expr: 'snr > 1', ts: 1 }]).run({ savedFilters: [{ name: 'x', expr: 'snr > 1' }] }, true);
  assert.strictEqual(one.message, 'Imported. 1 saved filter replaced.');
});

test('importText does not ask when nothing local would be lost', () => {
  const c = importCase([{ name: 'a', expr: 'snr > 1', ts: 1 }]);
  let res = c.run({ theme: { accent: '#333333' } }, false);
  assert.strictEqual(res.ok, true); assert.strictEqual(res.message, 'Imported.');
  res = c.run({ savedFilters: [{ name: '', expr: '' }] }, false);
  assert.strictEqual(res.ok, true);
  res = c.run({ savedFilters: [{ name: 'a', expr: 'snr > 1' }, { name: 'new', expr: 'hops > 1' }] }, false);
  assert.strictEqual(res.ok, true); assert.strictEqual(res.message, 'Imported.');
  assert.strictEqual(c.asked.length, 0, 'no dialog');
  assert.deepStrictEqual(JSON.parse(c.ls.getItem(SF_KEY)).map(f => f.name), ['a', 'new']);
});

test('importText keeps the error messages and changes nothing on a bad file', () => {
  const c = importCase([{ name: 'a', expr: 'snr > 1', ts: 1 }]);
  const before = JSON.stringify(c.ls._data);
  let res = c.run('not json{', true);
  assert.deepStrictEqual([res.ok, res.message], [false, 'Invalid JSON']);
  res = c.run({ savedFilters: 'nope' }, true);
  assert.deepStrictEqual([res.ok, res.message], [false, '"savedFilters" must be an array of saved filters']);
  assert.strictEqual(c.asked.length, 0);
  assert.strictEqual(JSON.stringify(c.ls._data), before);
});

// ── #1499: saved filters past 200 ──
console.log('\n#1499 saved filters past 200:');

test('overLimitText says how many saved filters do not fit in the file', () => {
  const { api } = loadCustomizerWithFilters();
  assert.strictEqual(api.overLimitText(0), '');
  assert.strictEqual(api.overLimitText(1), 'The file holds at most 200 saved filters. 1 saved filter does not fit and stays only in this browser.');
  assert.strictEqual(api.overLimitText(12), 'The file holds at most 200 saved filters. 12 saved filters do not fit and stay only in this browser.');
});

test('the Export panel says how many saved filters do not fit', () => {
  const src = fs.readFileSync('public/customize-v2.js', 'utf8');
  assert.ok(/data-cv2-over-limit/.test(src) && /SavedFilters\.overLimit\(\)/.test(src), 'the panel renders the over-limit note');
});

// ── #1499: import follow-ups ──
console.log('\n#1499 import follow-ups:');

// Timers that run only when the test moves the clock.
function fakeClock() {
  let now = 0, seq = 0;
  const due = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; due.set(id, { at: now + (ms || 0), fn }); return id; },
    clearTimeout(id) { due.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of due) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        due.delete(next[0]); now = next[1].at; next[1].fn();
      }
      now = end;
    },
    pending() { return due.size; },
  };
}
function loadCustomizerWithClock() {
  const ctx = makeSandbox();
  const clock = fakeClock();
  ctx.setTimeout = clock.setTimeout; ctx.clearTimeout = clock.clearTimeout;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx, { filename: 'payload-labels.js' });
  vm.runInContext(fs.readFileSync('public/my-nodes.js', 'utf8'), ctx, { filename: 'my-nodes.js' });
  vm.runInContext(fs.readFileSync('public/customize-v2.js', 'utf8'), ctx, { filename: 'customize-v2.js' });
  vm.runInContext(fs.readFileSync('public/filter-ux.js', 'utf8'), ctx, { filename: 'filter-ux.js' });
  const api = ctx.window._customizerV2;
  api.init({});
  clock.advance(10000);
  return { ctx, api, ls: ctx.localStorage, clock };
}

test('importConfirmText is in the singular for one name', () => {
  const { api } = loadCustomizerWithFilters();
  assert.strictEqual(api.importConfirmText(['My night filter']),
    'This file replaces the packet filters saved in this browser. This saved filter is not in the file, or is different in it, and will be lost: My night filter. Import the file anyway?');
  assert.ok(api.importConfirmText(['a', 'b']).indexOf('These saved filters are not in the file') !== -1, 'two names stay plural');
});

test('a filter saved in another tab while the question is open: nothing changes, the answer says so', () => {
  const c = importCase([{ name: 'mine', expr: 'snr > 1', ts: 1 }]);
  c.ls.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#111111' } }));
  let res;
  c.api.importText(JSON.stringify({ theme: { accent: '#222222' }, savedFilters: [{ name: 'file', expr: 'hops > 1' }] }), (msg) => {
    c.asked.push(msg);
    c.ls.setItem(SF_KEY, JSON.stringify([{ name: 'mine', expr: 'snr > 1', ts: 1 }, { name: 'tab two', expr: 'snr > 9', ts: 2 }]));
    return true;
  }, (r) => { res = r; });
  const after = JSON.stringify(c.ls._data);
  assert.strictEqual(c.asked.length, 1);
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.message, 'Your saved filters changed while this question was open. Nothing was changed; import the file again.');
  assert.deepStrictEqual(JSON.parse(c.ls.getItem(SF_KEY)).map(f => f.name), ['mine', 'tab two'], 'the other tab\'s filter is kept');
  assert.strictEqual(JSON.parse(c.ls.getItem('cs-theme-overrides')).theme.accent, '#111111', 'the theme is not imported either');
  assert.ok(after.indexOf('#222222') === -1);
});

test('the losses are counted again only after the other tab\'s change can arrive', () => {
  // Chromium hands a change from another tab to this one some milliseconds
  // after confirm() returns, so the check waits instead of reading at once.
  const c = loadCustomizerWithClock();
  c.ls.setItem(SF_KEY, JSON.stringify([{ name: 'mine', expr: 'snr > 1', ts: 1 }]));
  let res = null;
  c.api.importText(JSON.stringify({ savedFilters: [{ name: 'file', expr: 'hops > 1' }] }), () => true, (r) => { res = r; });
  assert.strictEqual(res, null, 'no answer before the wait');
  assert.deepStrictEqual(JSON.parse(c.ls.getItem(SF_KEY)).map(f => f.name), ['mine'], 'nothing written before the wait');
  c.ls.setItem(SF_KEY, JSON.stringify([{ name: 'mine', expr: 'snr > 1', ts: 1 }, { name: 'late', expr: 'snr > 2', ts: 2 }]));
  c.clock.advance(c.api.IMPORT_SETTLE_MS);
  assert.ok(res && !res.ok && /changed while this question was open/.test(res.message), JSON.stringify(res));
  assert.deepStrictEqual(JSON.parse(c.ls.getItem(SF_KEY)).map(f => f.name), ['mine', 'late']);
});

test('a change in another tab that loses nothing more lets the import go on', () => {
  const c = importCase([{ name: 'mine', expr: 'snr > 1', ts: 1 }]);
  let res;
  c.api.importText(JSON.stringify({ savedFilters: [{ name: 'file', expr: 'hops > 1' }] }), () => {
    // The other tab saved the very filter the file brings.
    c.ls.setItem(SF_KEY, JSON.stringify([{ name: 'mine', expr: 'snr > 1', ts: 1 }, { name: 'file', expr: 'hops > 1', ts: 2 }]));
    return true;
  }, (r) => { res = r; });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.deepStrictEqual(JSON.parse(c.ls.getItem(SF_KEY)).map(f => f.name), ['file']);
});

test('a cancelled import keeps a change that is still waiting to be saved', () => {
  for (const answer of ['cancel', 'changed']) {
    const c = loadCustomizerWithClock();
    c.ls.setItem(SF_KEY, JSON.stringify([{ name: 'mine', expr: 'snr > 1', ts: 1 }]));
    c.api.setOverride('theme', 'accent', '#abcdef');
    let res;
    c.api.importText(JSON.stringify({ theme: { accent: '#000000' }, savedFilters: [{ name: 'file', expr: 'hops > 1' }] }), () => {
      if (answer === 'cancel') return false;
      c.ls.setItem(SF_KEY, JSON.stringify([{ name: 'mine', expr: 'snr > 1', ts: 1 }, { name: 'new', expr: 'snr > 2', ts: 2 }]));
      return true;
    }, (r) => { res = r; });
    c.clock.advance(5000);
    assert.ok(res && !res.ok, answer + ': ' + JSON.stringify(res));
    const stored = JSON.parse(c.ls.getItem('cs-theme-overrides') || '{}');
    assert.strictEqual(stored.theme && stored.theme.accent, '#abcdef', answer + ': the pending accent was dropped: ' + JSON.stringify(stored));
  }
});

// A status line and an Import button for showImportResult().
function importPanel(c) {
  const status = { textContent: '', cls: {}, classList: { toggle(k, on) { status.cls[k] = !!on; } }, scrollIntoView() {} };
  const btn = { textContent: '', innerHTML: 'ICON Import File', focused: 0, focus() { btn.focused++; } };
  Object.defineProperty(btn, 'textContent', { get() { return this._t || ''; }, set(v) { this._t = v; this.innerHTML = v; } });
  c.ctx.document.getElementById = (id) => (id === 'cv2ImportStatus' ? status : id === 'cv2ImportFile' ? btn : null);
  return { status, btn };
}

test('the answer shows after 50 ms and stays until 8 s after the import', () => {
  const c = loadCustomizerWithClock();
  const { status } = importPanel(c);
  c.api.showImportResult({ ok: true, message: 'Imported.' });
  assert.strictEqual(status.textContent, '', 'set a moment later, so screen readers see a change');
  c.clock.advance(50);
  assert.strictEqual(status.textContent, 'Imported.');
  c.clock.advance(7949);
  assert.strictEqual(status.textContent, 'Imported.', 'still there at 7999 ms');
  c.clock.advance(1);
  assert.strictEqual(status.textContent, '', 'gone at 8000 ms');
  assert.strictEqual(c.api.IMPORT_ANSWER_MS, 8000);
});

test('a second answer inside the 8 s gets its own full time', () => {
  const c = loadCustomizerWithClock();
  const { status } = importPanel(c);
  c.api.showImportResult({ ok: true, message: 'Imported.' });
  c.clock.advance(6000);
  c.api.showImportResult({ ok: false, cancelled: true, message: 'Import cancelled. Nothing was changed.' });
  c.clock.advance(4000);
  assert.strictEqual(status.textContent, 'Import cancelled. Nothing was changed.');
  c.clock.advance(4000);
  assert.strictEqual(status.textContent, '');
});

test('after Cancel the Import button keeps its text; a refused file puts the reason there for 3 s', () => {
  const c = loadCustomizerWithClock();
  const { btn, status } = importPanel(c);
  c.api.showImportResult({ ok: false, cancelled: true, message: 'Import cancelled. Nothing was changed.' });
  c.clock.advance(100);
  assert.strictEqual(btn.innerHTML, 'ICON Import File', 'button untouched after Cancel');
  assert.strictEqual(status.cls['is-error'], false, 'a cancel is not an error');
  c.api.showImportResult({ ok: false, message: 'Invalid JSON' });
  assert.strictEqual(btn.textContent, 'Invalid JSON');
  assert.strictEqual(status.cls['is-error'], true);
  c.clock.advance(3000);
  assert.ok(/Import File<\/?/.test(btn.innerHTML) || /Import File$/.test(btn.innerHTML), 'restored: ' + btn.innerHTML);
});

test('after a successful import the focus goes back to the Import button', () => {
  const c = loadCustomizerWithClock();
  const { btn } = importPanel(c);
  c.api.showImportResult({ ok: true, message: 'Imported.' });
  assert.strictEqual(btn.focused, 1, 'the redrawn panel drops the focus; it is put back');
  c.api.showImportResult({ ok: false, cancelled: true, message: 'Import cancelled. Nothing was changed.' });
  assert.strictEqual(btn.focused, 1, 'a cancel does not redraw the panel, so the focus is left alone');
});

// ── #968 M2: the Live kiosk section ──
console.log('\n#968 M2 kiosk section:');
function loadCustomizerWithKiosk() {
  const ctx = makeSandbox();
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx, { filename: 'payload-labels.js' });
  vm.runInContext(fs.readFileSync('public/customize-v2.js', 'utf8'), ctx, { filename: 'customize-v2.js' });
  // index.html order: live-kiosk.js after the customizer (the lazy lookup).
  vm.runInContext(fs.readFileSync('public/live-kiosk.js', 'utf8'), ctx, { filename: 'live-kiosk.js' });
  return { ctx, api: ctx.window._customizerV2, ls: ctx.localStorage };
}

test('kiosk is a valid object section', () => {
  const { api } = loadCustomizerWithKiosk();
  assert.ok(api.VALID_SECTIONS.indexOf('kiosk') >= 0);
  assert.ok(api.validateShape({ kiosk: { scale: 1.5, safeInsetVmin: 4 } }).valid);
  assert.ok(!api.validateShape({ kiosk: [] }).valid, 'an array is not the section');
});

test('kiosk is merged over the server defaults like any object section', () => {
  const { api } = loadCustomizerWithKiosk();
  const eff = api.computeEffective({ kiosk: { scale: 1.5 } }, { kiosk: { safeInsetVmin: 6 } });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(eff.kiosk)), { scale: 1.5, safeInsetVmin: 6 });
});

test('kiosk overrides are stored and counted', () => {
  const { api, ls } = loadCustomizerWithKiosk();
  api.init({});
  api.writeOverrides({ kiosk: { scale: 2, safeInsetVmin: 6 } });
  assert.deepStrictEqual(JSON.parse(ls.getItem('cs-theme-overrides')), { kiosk: { scale: 2, safeInsetVmin: 6 } });
  assert.strictEqual(api.countOverrides('kiosk'), 2);
});

// ── Summary ──
console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
