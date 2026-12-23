#!/usr/bin/env node
/* test-admin-console-contrast.js — the admin console's colours:
 * only CoreScope's standard colours, copied into console.css (the
 * console does not follow the instance's theme), and every text and control
 * on them readable in the light and the dark scheme.
 *
 * Reads console.css, CoreScope's shipped theme (cmd/server/routes.go's
 * themeLightDefaults / themeDarkDefaults) and its palette (public/style.css's
 * --palette-* stops). No browser. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const CSS = fs.readFileSync(path.join(__dirname, 'admin-console/console.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const ROUTES = fs.readFileSync(path.join(__dirname, 'cmd/server/routes.go'), 'utf8');
const STYLE = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');

// The text of the block that opens at index i (at its '{'), braces balanced.
function blockAt(text, i) {
  const open = text.indexOf('{', i);
  let depth = 0;
  for (let j = open; j < text.length; j++) {
    if (text[j] === '{') depth++;
    if (text[j] === '}' && --depth === 0) return { body: text.slice(open + 1, j), end: j + 1, start: i };
  }
  throw new Error('unbalanced block at ' + i);
}

function vars(body) {
  const out = {};
  const re = /--([a-z0-9-]+)\s*:\s*([^;]+);/g;
  let m;
  while ((m = re.exec(body))) out[m[1]] = m[2].trim();
  return out;
}

const lightAt = CSS.indexOf(':root');
const LIGHT_BLOCK = blockAt(CSS, lightAt);
const mediaAt = CSS.indexOf('@media (prefers-color-scheme: dark)');
const MEDIA_BLOCK = blockAt(CSS, mediaAt);
const DARK_BLOCK = blockAt(MEDIA_BLOCK.body, MEDIA_BLOCK.body.indexOf(':root'));
const LIGHT = vars(LIGHT_BLOCK.body);
const DARK = Object.assign({}, LIGHT, vars(DARK_BLOCK.body));

function resolve(set, name) {
  let v = set[name];
  for (let n = 0; v && /^var\(--/.test(v) && n < 5; n++) v = set[v.slice(6, -1)];
  return v;
}

// CoreScope's standard colours: the shipped theme and the palette.
function standardColours() {
  const from = ROUTES.indexOf('var themeLightDefaults');
  const to = ROUTES.indexOf('func (s *Server) handleConfigTheme');
  const set = new Set((ROUTES.slice(from, to).match(/#[0-9a-fA-F]{6}\b/g) || []).map((h) => h.toLowerCase()));
  const re = /--palette-[a-z]+-\d+:\s*(#[0-9a-fA-F]{6})/g;
  let m;
  while ((m = re.exec(STYLE))) set.add(m[1].toLowerCase());
  return set;
}

function lum(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function ratio(a, b) {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const SCHEMES = [['light', LIGHT], ['dark', DARK]];
const MARKS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];

// [foreground, [backgrounds], minimum]: text 4.5:1, a field's edge or a
// mark's dot 3:1 (WCAG 1.4.3, 1.4.11). A filled button is told by its own
// text (on-accent on accent), as in CoreScope, whose dark cards carry the
// same #2563eb buttons at 2.93:1 to the card.
const PAIRS = [
  ['console-text', ['console-page', 'console-surface', 'console-code-bg', 'console-input-bg'], 4.5],
  ['console-muted', ['console-page', 'console-surface', 'console-code-bg'], 4.5],
  ['console-link', ['console-page', 'console-surface'], 4.5],
  ['console-warn', ['console-page', 'console-surface', 'console-code-bg'], 4.5],
  ['console-error', ['console-page', 'console-surface'], 4.5],
  ['console-ok', ['console-page', 'console-surface'], 4.5],
  ['console-on-accent', ['console-accent'], 4.5],
  ['console-nav-text', ['console-nav-bg', 'console-nav-bg2'], 4.5],
  ['console-nav-muted', ['console-nav-bg', 'console-nav-bg2'], 4.5],
  ['console-field-border', ['console-page', 'console-surface', 'console-input-bg'], 3],
].concat(MARKS.map((c) => ['mark-' + c, ['console-nav-bg', 'console-nav-bg2'], 3]));

test('every colour is a plain #rrggbb in the two :root blocks, and no rule outside them names a colour', () => {
  for (const [scheme, set] of SCHEMES) {
    for (const [k, v] of Object.entries(set)) {
      if (/#|rgb|hsl/i.test(v)) assert.match(v, /^#[0-9a-fA-F]{6}$/, scheme + ' --' + k + ': ' + v);
    }
  }
  const rest = CSS.slice(0, LIGHT_BLOCK.start) + CSS.slice(LIGHT_BLOCK.end, MEDIA_BLOCK.start) + CSS.slice(MEDIA_BLOCK.end);
  assert.deepStrictEqual(rest.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g), null, 'a colour outside :root');
  const darkOnly = MEDIA_BLOCK.body.slice(0, DARK_BLOCK.start) + MEDIA_BLOCK.body.slice(DARK_BLOCK.end);
  assert.strictEqual(darkOnly.trim(), '', 'the dark block holds only :root');
});

test('only CoreScope\'s standard colours (its shipped theme and palette), the mark\'s own eight aside', () => {
  const std = standardColours();
  assert.ok(std.size > 40, 'read the theme and the palette: ' + std.size);
  for (const [scheme, set] of SCHEMES) {
    for (const [k, v] of Object.entries(set)) {
      if (!/^#/.test(v) || /^mark-/.test(k)) continue;
      assert.ok(std.has(v.toLowerCase()), scheme + ' --' + k + ' ' + v + ' is not one of CoreScope\'s standard colours');
    }
  }
});

test('the page, the cards, the text and the top bar are CoreScope\'s own, light and dark', () => {
  const want = {
    light: { 'console-page': '#f4f5f7', 'console-surface': '#ffffff', 'console-text': '#1a1a2e', 'console-border': '#e2e5ea',
      'console-muted': '#374151', 'console-link': '#2563eb', 'console-nav-bg': '#0f0f23', 'console-nav-bg2': '#1a1a2e',
      'console-nav-text': '#ffffff', 'console-nav-muted': '#cbd5e1', 'console-accent': '#2563eb' },
    dark: { 'console-page': '#0f0f23', 'console-surface': '#232340', 'console-text': '#e2e8f0', 'console-border': '#334155',
      'console-muted': '#d1d5db', 'console-link': '#60a5fa', 'console-nav-bg': '#0f0f23', 'console-nav-bg2': '#1a1a2e',
      'console-accent': '#2563eb' },
  };
  for (const [scheme, set] of SCHEMES) {
    for (const [k, v] of Object.entries(want[scheme])) assert.strictEqual(resolve(set, k).toLowerCase(), v, scheme + ' --' + k);
  }
  assert.match(LIGHT['console-font'], /^-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif$/);
  assert.match(LIGHT['console-mono'], /^"SF Mono", "Fira Code", "Cascadia Code", Consolas, monospace$/);
});

test('every text on its backgrounds reads at 4.5:1 or more, a control\'s edge and the mark\'s dot at 3:1, light and dark', () => {
  const low = [];
  for (const [scheme, set] of SCHEMES) {
    for (const [fg, bgs, min] of PAIRS) {
      for (const bg of bgs) {
        const a = resolve(set, fg), b = resolve(set, bg);
        assert.ok(a && b, scheme + ': --' + fg + ' or --' + bg + ' is missing');
        const r = ratio(a, b);
        if (r < min) low.push(scheme + ' --' + fg + ' ' + a + ' on --' + bg + ' ' + b + ': ' + r.toFixed(2) + ' < ' + min);
      }
    }
  }
  assert.deepStrictEqual(low, []);
});

test('the contrast sum is WCAG\'s: black on white 21:1, a colour on itself 1:1, CoreScope\'s old accent on white 2.75:1', () => {
  assert.strictEqual(ratio('#000000', '#ffffff').toFixed(2), '21.00');
  assert.strictEqual(ratio('#4a9eff', '#4a9eff'), 1);
  assert.strictEqual(ratio('#ffffff', '#4a9eff').toFixed(2), '2.75');
});

test('the styles use the colour variables they name, and every one they name is set', () => {
  const used = new Set((CSS.match(/var\(--[a-z0-9-]+\)/g) || []).map((v) => v.slice(6, -1)));
  const missing = [...used].filter((k) => !(k in LIGHT));
  assert.deepStrictEqual(missing, [], 'used but not set');
  const unused = Object.keys(LIGHT).filter((k) => !used.has(k) && !PAIRS.some((p) => p[0] === k || p[1].includes(k)));
  assert.deepStrictEqual(unused, [], 'set but not used');
});

(async () => {
  let pass = 0, fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + '\n    ' + e.message); }
  }
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
