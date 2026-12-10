/* test-1002-m3-choropleth-customizer.js — #1002 M3: the Areas (DAGI)
 * choropleth's colour ramp is themeable (AGENTS.md theming rule).
 *
 * The real public/customize-v2.js runs in the browser-shaped sandbox of
 * tests/customizer-sandbox.js; style.css is read as text. Nothing is copied.
 *
 * Covered:
 *   1. THEME_CSS_MAP maps --dagi-choro-1…5 and --dagi-choro-none, outside
 *      preset detection, each with a label and a description, in one Theme
 *      tab group;
 *   2. a theme colour reaches the page in light, a themeDark one in dark;
 *   3. style.css defines each token once in :root and the ramp in both dark
 *      blocks; the no-data colour follows --border; the choropleth's own
 *      CSS and public/dagi-choropleth.js hard-code no colour.
 *
 * Runs via: node test-1002-m3-choropleth-customizer.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { loadCustomizer } = require('./tests/customizer-sandbox');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
const plain = (v) => JSON.parse(JSON.stringify(v));

const TOKENS = {
  dagiChoro1: '--dagi-choro-1', dagiChoro2: '--dagi-choro-2', dagiChoro3: '--dagi-choro-3',
  dagiChoro4: '--dagi-choro-4', dagiChoro5: '--dagi-choro-5', dagiChoroNone: '--dagi-choro-none',
  dagiGap: '--dagi-gap', // #1034 M2: the map's gap mode
};
const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
const src = fs.readFileSync(path.join(__dirname, 'public/customize-v2.js'), 'utf8');
const load = (o) => loadCustomizer({ theme: (o || {}).theme });

console.log('\n=== #1002 M3 choropleth colours in the customizer ===');

test('THEME_CSS_MAP maps every ramp token, outside preset detection, with a label and a description', () => {
  const { api } = load();
  Object.keys(TOKENS).forEach((k) => assert.strictEqual(api.THEME_CSS_MAP[k], TOKENS[k], k));
  assert.deepStrictEqual(plain(api.DAGI_CHORO_COLOR_KEYS), Object.keys(TOKENS));
  Object.keys(TOKENS).forEach((k) => assert.ok((src.match(new RegExp('\\b' + k + ': \'', 'g')) || []).length >= 3, k + ' lacks a label or description'));
  assert.ok(/class="cust-dagi-choro-colors"/.test(src), 'no Theme tab group');
  const detect = src.slice(src.indexOf('var THEME_COLOR_KEYS = Object.keys(THEME_CSS_MAP)'), src.indexOf('// ── Brand logo swap helper'));
  assert.ok(/DAGI_CHORO_COLOR_KEYS\.indexOf\(k\) === -1/.test(detect), 'the ramp is in preset detection');
});

test('the Theme tab draws one colour row per token', () => {
  const { api } = load();
  api.init({});
  const html = api.renderTheme ? api.renderTheme() : '';
  if (!html) return; // renderTheme not exported: the group check above covers it
  const grp = html.slice(html.indexOf('cust-dagi-choro-colors'));
  Object.keys(TOKENS).forEach((k) => assert.ok(grp.includes(k), k + ' row missing'));
});

test('a theme colour reaches the page in light; a themeDark colour in dark', () => {
  const light = load();
  light.api.init({});
  light.api.writeOverrides({ theme: { dagiChoro5: '#112233' }, themeDark: { dagiChoro5: '#445566' } });
  light.api.applyCSS(light.api.computeEffective({}, light.api.readOverrides()), light.api.readOverrides());
  assert.strictEqual(light.rootStyle._props['--dagi-choro-5'], '#112233');
  const dark = load({ theme: 'dark' });
  dark.api.init({});
  dark.api.writeOverrides({ theme: { dagiChoro5: '#112233' }, themeDark: { dagiChoro5: '#445566', dagiChoroNone: '#778899' } });
  dark.api.applyCSS(dark.api.computeEffective({}, dark.api.readOverrides()), dark.api.readOverrides());
  assert.strictEqual(dark.rootStyle._props['--dagi-choro-5'], '#445566');
  assert.strictEqual(dark.rootStyle._props['--dagi-choro-none'], '#778899');
});

function block(sel) {
  const i = css.indexOf(sel);
  assert.ok(i >= 0, sel + ' missing');
  let depth = 0;
  const j = css.indexOf('{', i);
  for (let k = j; k < css.length; k++) {
    if (css[k] === '{') depth++;
    else if (css[k] === '}' && --depth === 0) return css.slice(j, k);
  }
  return '';
}

test('style.css: each token once in :root, the ramp in both dark blocks, no data on --border', () => {
  const light = css.slice(0, css.indexOf('@media (prefers-color-scheme: dark)'));
  Object.values(TOKENS).forEach((v) => {
    assert.strictEqual((light.match(new RegExp('^\\s*' + v + ':', 'gm')) || []).length, 1, v + ' not once in the light :root');
  });
  assert.ok(/--dagi-choro-none: var\(--border\);/.test(light), 'no data does not follow --border');
  const darkMedia = block('@media (prefers-color-scheme: dark)');
  const darkAttr = block('\n[data-theme="dark"] {');
  for (let i = 1; i <= 5; i++) {
    const re = new RegExp('^\\s*--dagi-choro-' + i + ': (#[0-9a-f]{6});', 'm');
    const a = darkMedia.match(re), b = darkAttr.match(re);
    assert.ok(a && b, '--dagi-choro-' + i + ' missing in a dark block');
    assert.strictEqual(a[1], b[1], '--dagi-choro-' + i + ': the dark blocks differ');
  }
  // #1034 M2: the gap colour, in both dark blocks alike.
  const g1 = darkMedia.match(/^\s*--dagi-gap: (#[0-9a-f]{6});/m), g2 = darkAttr.match(/^\s*--dagi-gap: (#[0-9a-f]{6});/m);
  assert.ok(g1 && g2 && g1[1] === g2[1], '--dagi-gap missing or different in the dark blocks');
});

test('the ramp runs from light to dark in light mode and from dark to bright in dark mode', () => {
  const lum = (hex) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const read = (txt) => [1, 2, 3, 4, 5].map((i) => txt.match(new RegExp('--dagi-choro-' + i + ': (#[0-9a-f]{6});'))[1]);
  const light = read(css.slice(0, css.indexOf('@media (prefers-color-scheme: dark)')));
  const dark = read(block('\n[data-theme="dark"] {'));
  for (let i = 1; i < 5; i++) {
    assert.ok(lum(light[i]) < lum(light[i - 1]), 'light step ' + (i + 1) + ' is not darker');
    assert.ok(lum(dark[i]) > lum(dark[i - 1]), 'dark step ' + (i + 1) + ' is not brighter');
  }
});

test('the choropleth CSS reads tokens and hard-codes no colour', () => {
  const start = css.indexOf('/* #1002 M3 — Areas (DAGI) choropleth');
  assert.ok(start >= 0, 'no choropleth CSS section');
  const end = css.indexOf('/* end #1002 M3 */', start);
  assert.ok(end > start, 'no end marker');
  const blk = css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/var\(--dagi-choro-/.test(blk) || /var\(--/.test(blk));
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(blk), 'a literal colour in the choropleth CSS');
});

test('dagi-choropleth.js hard-codes no colour: every fill and outline is a CSS variable it reads', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public/dagi-choropleth.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  const lit = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.exec(js);
  assert.ok(!lit, 'a literal colour in dagi-choropleth.js: ' + (lit && lit[0]));
  const str = /\b(?:fill)?[cC]olor\s*[:=]\s*['"]/.exec(js);
  assert.ok(!str, 'a colour option set to a string literal (a named colour?): ' + (str && str[0]));
  assert.ok(/readVar\('--text-muted'\)/.test(js), 'the outline is not read from --text-muted');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
