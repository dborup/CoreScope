/* Issue #1594 — every Phosphor icon name the frontend asks for must exist
 * as a <symbol> in public/icons/phosphor-sprite.svg. A missing id renders
 * nothing (an empty gap), and no browser or console error points at it:
 * `#ph-database` (packets.js GRP_DATA preview) and `#ph-funnel`
 * (analytics.js "favorites hidden by the filter" note) shipped that way.
 *
 * Static scan of public/*.js and public/*.html (the issue asks for a scan
 * of every name used, so the files are read as text, not executed):
 *   - literal names: `ph-<name>` as a whole token (`#ph-x`, 'ph-x' passed
 *     to an icon() helper, …);
 *   - config glyph strings `'ph:<name>'`, which renderConfigGlyph() and its
 *     copies turn into `#ph-<name>`;
 *   - built names: a token that ends in `-` (`'ph-caret-' + dir`) must be
 *     listed in BUILT with every suffix the code can append.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const PUBLIC = path.join(__dirname, 'public');
const SPRITE = path.join(PUBLIC, 'icons', 'phosphor-sprite.svg');

// `ph-` tokens that are not sprite ids.
const NOT_ICONS = new Set(['ph-icon']); // the CSS class on every <svg>

// Names assembled at runtime from a prefix + suffix. A new prefix in the
// code fails the test until it is listed here with all its suffixes.
const BUILT = {
  'ph-caret-': ['up', 'down', 'left', 'right'],
};

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function spriteIds() {
  const svg = fs.readFileSync(SPRITE, 'utf8');
  const ids = [];
  const re = /<symbol\s+id="([^"]+)"/g;
  let m;
  while ((m = re.exec(svg))) ids.push(m[1]);
  return { svg, ids };
}

// Returns Map(name -> Set of "file" where it was seen) for literal names,
// and Map(prefix -> Set of files) for built-name prefixes.
function scanUses() {
  const literal = new Map();
  const prefixes = new Map();
  const add = (map, key, file) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(file);
  };
  const files = fs.readdirSync(PUBLIC)
    .filter((f) => /\.(js|html)$/.test(f))
    .sort();
  for (const f of files) {
    const src = fs.readFileSync(path.join(PUBLIC, f), 'utf8');
    // Whole-token `ph-…`: not preceded by a name character, so
    // `graph-based` and `glyph-frame` do not count.
    const tokRe = /(^|[^A-Za-z0-9_-])(ph-[a-z0-9][a-z0-9-]*)/g;
    let m;
    while ((m = tokRe.exec(src))) {
      const tok = m[2];
      if (NOT_ICONS.has(tok)) continue;
      if (tok.endsWith('-')) add(prefixes, tok, f);
      else add(literal, tok, f);
    }
    const cfgRe = /['"]ph:([a-z][a-z0-9-]+)['"]/g;
    while ((m = cfgRe.exec(src))) add(literal, 'ph-' + m[1], f);
  }
  return { literal, prefixes, files };
}

console.log('\n=== #1594 — every used Phosphor name is in the sprite ===');

const { svg, ids } = spriteIds();
const idSet = new Set(ids);
const { literal, prefixes, files } = scanUses();

test('the scan sees the frontend (sanity)', () => {
  assert.ok(files.length > 20, 'expected many public files, got ' + files.length);
  assert.ok(literal.size > 50, 'expected many icon names, got ' + literal.size);
  assert.ok(literal.has('ph-caret-down'), 'ph-caret-down literal not found');
});

test('sprite ids are unique', () => {
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepStrictEqual(dup, []);
});

test('every sprite symbol has the 256 viewBox and a path', () => {
  const bad = [];
  const re = /<symbol\s+id="([^"]+)"([^>]*)>([\s\S]*?)<\/symbol>/g;
  let m, n = 0;
  while ((m = re.exec(svg))) {
    n++;
    if (!/viewBox="0 0 256 256"/.test(m[2]) || !/<path d="[^"]+"/.test(m[3])) bad.push(m[1]);
  }
  assert.strictEqual(n, ids.length, 'every <symbol> must close');
  assert.deepStrictEqual(bad, []);
});

test('every literal ph-<name> used in public/*.js|*.html is in the sprite', () => {
  const missing = [];
  for (const [name, where] of literal) {
    if (!idSet.has(name)) missing.push(name + ' (' + [...where].join(', ') + ')');
  }
  assert.deepStrictEqual(missing, []);
});

test('ph-database and ph-funnel are in the sprite (#1594)', () => {
  assert.ok(idSet.has('ph-database'), 'ph-database missing');
  assert.ok(idSet.has('ph-funnel'), 'ph-funnel missing');
});

test('every built-name prefix is listed in BUILT', () => {
  const unlisted = [...prefixes.keys()].filter((p) => !BUILT[p])
    .map((p) => p + ' (' + [...prefixes.get(p)].join(', ') + ')');
  assert.deepStrictEqual(unlisted, []);
});

test('every BUILT prefix + suffix is in the sprite', () => {
  const missing = [];
  for (const p of Object.keys(BUILT)) {
    for (const s of BUILT[p]) if (!idSet.has(p + s)) missing.push(p + s);
  }
  assert.deepStrictEqual(missing, []);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
