/* test-issue-1017-m7-customizer.js — #1017 M7: the Analytics Hardware group
 * colours and Power cut class colours are themeable (AGENTS.md theming rule,
 * rule 8).
 *
 * The real public/customize-v2.js (the customizer index.html loads) runs in
 * the browser-shaped sandbox of tests/customizer-sandbox.js; style.css is
 * read as text. Nothing is copied.
 *
 * Covered:
 *   1. THEME_CSS_MAP maps --hw-* and --power-*, outside preset detection,
 *      each with a label and a description, in one Theme tab group;
 *   2. a theme colour reaches the page in light, a themeDark one in dark;
 *   3. style.css defines each token once in :root and in both dark blocks
 *      (the same value in each), the unknown buckets follow --border, and
 *      the tabs' CSS hard-codes no colour;
 *   4. the variables analytics-stations.js uses are exactly these.
 *
 * Runs via: node test-issue-1017-m7-customizer.js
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
  hwEsp: '--hw-esp', hwNrf: '--hw-nrf', hwOther: '--hw-other', hwUnknown: '--hw-unknown',
  powerIndependent: '--power-independent', powerRidesThrough: '--power-rides-through',
  powerBatteryOnly: '--power-battery-only', powerDaylightOnly: '--power-daylight-only',
  powerGoesDown: '--power-goes-down', powerUnknown: '--power-unknown',
};
const FOLLOWS_BORDER = ['--hw-unknown', '--power-unknown'];
const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
const src = fs.readFileSync(path.join(__dirname, 'public/customize-v2.js'), 'utf8');
const mod = fs.readFileSync(path.join(__dirname, 'public/analytics-stations.js'), 'utf8');
const load = (o) => loadCustomizer({ theme: (o || {}).theme });

console.log('\n=== #1017 M7 hardware and power-cut colours in the customizer ===');

test('THEME_CSS_MAP maps every token, outside preset detection, with a label and a description', () => {
  const { api } = load();
  Object.keys(TOKENS).forEach((k) => assert.strictEqual(api.THEME_CSS_MAP[k], TOKENS[k], k));
  assert.deepStrictEqual(plain(api.STATION_AN_COLOR_KEYS), Object.keys(TOKENS));
  Object.keys(TOKENS).forEach((k) => assert.ok((src.match(new RegExp('\\b' + k + ': \'', 'g')) || []).length >= 3, k + ' lacks a label or description'));
  assert.ok(/class="cust-station-an-colors"/.test(src), 'no Theme tab group');
  const detect = src.slice(src.indexOf('var THEME_COLOR_KEYS = Object.keys(THEME_CSS_MAP)'), src.indexOf('// ── Brand logo swap helper'));
  assert.ok(/STATION_AN_COLOR_KEYS\.indexOf\(k\) === -1/.test(detect), 'the tokens are in preset detection');
});

test('a theme colour reaches the page in light; a themeDark colour in dark', () => {
  const light = load();
  light.api.init({});
  light.api.writeOverrides({ theme: { hwNrf: '#112233' }, themeDark: { hwNrf: '#445566' } });
  light.api.applyCSS(light.api.computeEffective({}, light.api.readOverrides()), light.api.readOverrides());
  assert.strictEqual(light.rootStyle._props['--hw-nrf'], '#112233');
  const dark = load({ theme: 'dark' });
  dark.api.init({});
  dark.api.writeOverrides({ theme: { powerGoesDown: '#112233' }, themeDark: { powerGoesDown: '#445566' } });
  dark.api.applyCSS(dark.api.computeEffective({}, dark.api.readOverrides()), dark.api.readOverrides());
  assert.strictEqual(dark.rootStyle._props['--power-goes-down'], '#445566');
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

test('style.css: each token once in :root and in both dark blocks; unknown follows --border', () => {
  const light = css.slice(0, css.indexOf('@media (prefers-color-scheme: dark)'));
  const darkMedia = block('@media (prefers-color-scheme: dark)');
  const darkAttr = block('\n[data-theme="dark"] {');
  Object.values(TOKENS).forEach((v) => {
    assert.strictEqual((light.match(new RegExp('^\\s*' + v + ':', 'gm')) || []).length, 1, v + ' not once in the light :root');
    if (FOLLOWS_BORDER.includes(v)) {
      assert.ok(new RegExp(v + ': var\\(--border\\);').test(light), v + ' does not follow --border');
      return;
    }
    const re = new RegExp('^\\s*' + v + ': (#[0-9a-f]{6});', 'm');
    const a = darkMedia.match(re), b = darkAttr.match(re);
    assert.ok(a && b, v + ' missing in a dark block');
    assert.strictEqual(a[1], b[1], v + ': the dark blocks differ');
  });
});

test('the tabs\' CSS reads tokens and hard-codes no colour', () => {
  const start = css.indexOf('/* #1017 M7 — Analytics Hardware and Power cut');
  assert.ok(start >= 0, 'no M7 CSS section');
  const end = css.indexOf('/* end #1017 M7 */', start);
  assert.ok(end > start, 'no end marker');
  const blk = css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/\.st-an-bar/.test(blk) && /var\(--/.test(blk));
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(blk), 'a literal colour in the M7 CSS');
});

test('analytics-stations.js uses exactly these variables', () => {
  const used = Array.from(new Set((mod.match(/'--(?:hw|power)-[a-z-]+'/g) || []).map((s) => s.slice(1, -1)))).sort();
  assert.deepStrictEqual(used, Object.values(TOKENS).slice().sort());
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
