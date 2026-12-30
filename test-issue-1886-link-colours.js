/**
 * #1886: the Map's Important Links "Colour by: How often" lines take their
 * colours from CSS variables, which the customizer maps (AGENTS.md:
 * Theming). The dash pattern carries the meaning too, not the colour alone:
 * often heard solid, sometimes dashed, rarely dotted, each on a white edge.
 *
 * Runs the real public/customize-v2.js (tests/customizer-sandbox.js) and
 * reads public/style.css.
 *
 * Usage: node test-issue-1886-link-colours.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
const custSrc = fs.readFileSync(path.join(__dirname, 'public/customize-v2.js'), 'utf8');
const TOKENS = {
  impLinkOften: '--imp-link-often', impLinkSometimes: '--imp-link-sometimes',
  impLinkRarely: '--imp-link-rarely', impLinkEdge: '--imp-link-edge',
};
const BANDS = ['often', 'sometimes', 'rarely'];

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

// The rule body of a selector that names `cls`, e.g. .mc-imp-link-often.
function rule(cls) {
  const m = new RegExp('(^|\\n)[^{}\\n]*\\.' + cls + '\\b[^{}]*\\{([^}]*)\\}').exec(css);
  return m ? m[2] : '';
}

console.log('\n=== #1886 How often line colours ===');

test('each token is defined in :root and in both dark blocks', () => {
  Object.values(TOKENS).forEach((v) => {
    const defs = css.match(new RegExp(v + ':\\s*(#[0-9a-fA-F]{3,8});', 'g')) || [];
    assert.strictEqual(defs.length, 3, v + ': ' + defs.length + ' definitions');
  });
});

test('the white edge is white in light and dark', () => {
  const defs = css.match(/--imp-link-edge:\s*(#[0-9a-fA-F]{3,8});/g) || [];
  defs.forEach((d) => assert.ok(/#fff(fff)?;$/i.test(d), d));
});

test('the three bands have three different colours in each mode', () => {
  for (let i = 0; i < 3; i++) {
    const set = new Set(BANDS.map((b) => (css.match(new RegExp('--imp-link-' + b + ':\\s*(#[0-9a-fA-F]{3,8});', 'g')) || [])[i]
      .split(':')[1].trim().toLowerCase()));
    assert.strictEqual(set.size, 3, 'block ' + i + ': ' + [...set]);
  }
});

test('the sometimes orange is #ea580c in dark mode too (3.56:1 on the white edge)', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
  const all = css.match(/--imp-link-sometimes:\s*#[0-9a-fA-F]{6}/g) || [];
  assert.strictEqual(all.length, 3, 'light, dark @media and dark block');
  all.forEach((d) => assert.ok(/#ea580c$/i.test(d), d));
});

test('the legend says what the score is built from: how often and how recently', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public/map.js'), 'utf8');
  const tag = /<ul id="mcTopRoutesLegend"[^>]*>/.exec(src)[0];
  assert.ok(/aria-label="How often and how recently heard"/.test(tag), tag);
  assert.ok(/title="How often and how recently heard"/.test(tag), tag);
});

test('each line class strokes with its token and no literal colour', () => {
  ['edge'].concat(BANDS).forEach((b) => {
    const body = rule('mc-imp-link-' + b);
    assert.ok(new RegExp('stroke:\\s*var\\(--imp-link-' + b + '\\)').test(body), b + ': ' + body);
    assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(body), b + ': a literal colour');
  });
});

test('the pattern carries the meaning: often solid, sometimes dashed, rarely dotted (round dots)', () => {
  assert.ok(!/stroke-dasharray/.test(rule('mc-imp-link-often')), 'often heard is solid');
  const dash = /stroke-dasharray:\s*([\d.]+)\s+([\d.]+)/.exec(rule('mc-imp-link-sometimes'));
  assert.ok(dash && Number(dash[1]) >= 6, 'sometimes is dashed: ' + rule('mc-imp-link-sometimes'));
  const dot = /stroke-dasharray:\s*([\d.]+)\s+([\d.]+)/.exec(rule('mc-imp-link-rarely'));
  assert.ok(dot && Number(dot[1]) < 1 && Number(dot[2]) >= 6, 'rarely is dotted: ' + rule('mc-imp-link-rarely'));
  assert.ok(/stroke-linecap:\s*round/.test(rule('mc-imp-link-rarely')), 'dots need round caps');
  assert.ok(!/stroke-dasharray/.test(rule('mc-imp-link-edge')), 'the white edge is solid under every pattern');
});

test('customizer: the four tokens are mapped, labelled, described and in their own Theme-tab group', () => {
  const { loadCustomizer } = require('./tests/customizer-sandbox');
  const light = loadCustomizer({});
  Object.entries(TOKENS).forEach(([k, v]) => {
    assert.strictEqual(light.api.THEME_CSS_MAP[k], v, k);
    assert.ok((custSrc.match(new RegExp('\\b' + k + ": '", 'g')) || []).length >= 3, k + ': no label or description');
  });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(light.api.IMP_LINK_COLOR_KEYS)), Object.keys(TOKENS));
  assert.ok(/class="cust-imp-link-colors"/.test(custSrc), 'no Theme tab group');
});

test('customizer: the tokens stay out of preset detection', () => {
  const detect = custSrc.slice(custSrc.indexOf('var THEME_COLOR_KEYS = Object.keys(THEME_CSS_MAP)'), custSrc.indexOf('// ── Brand logo swap helper'));
  assert.ok(/IMP_LINK_COLOR_KEYS\.indexOf\(k\) === -1/.test(detect), 'the tokens are in preset detection');
});

test('customizer: a pick is applied per mode', () => {
  const { loadCustomizer } = require('./tests/customizer-sandbox');
  const picks = { theme: { impLinkOften: '#112233' }, themeDark: { impLinkOften: '#445566' } };
  const light = loadCustomizer({});
  light.api.init({});
  light.api.writeOverrides(picks);
  light.api.applyCSS(light.api.computeEffective({}, light.api.readOverrides()), light.api.readOverrides());
  assert.strictEqual(light.rootStyle._props['--imp-link-often'], '#112233');
  const dark = loadCustomizer({ theme: 'dark' });
  dark.api.init({});
  dark.api.writeOverrides(picks);
  dark.api.applyCSS(dark.api.computeEffective({}, dark.api.readOverrides()), dark.api.readOverrides());
  assert.strictEqual(dark.rootStyle._props['--imp-link-often'], '#445566');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
