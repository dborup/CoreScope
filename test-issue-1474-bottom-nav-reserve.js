/**
 * #1474 — on a phone the last element of a body-scrolling page sat under the
 * fixed bottom nav at full scroll (Observers, Observer detail, Perf, Tools).
 *
 * Cause: html/body are `height: 100%`, so `body { padding-bottom:
 * var(--bottom-nav-reserve) }` (bottom-nav.css) sits inside the viewport-high
 * body box and never reaches past overflowing content. A scrolling page has
 * to reserve the nav itself, as .analytics-page, .compare-page and
 * .acct-page already do.
 *
 * This guards the stylesheet side: each wrapper's bottom padding adds
 * --bottom-nav-reserve (0px on a computer), and the wrappers carry no inline
 * padding that would override the stylesheet. The geometry (the last row
 * clears the nav and takes a real tap) is checked in a browser by section
 * (o) of test-bottom-nav-1061-e2e.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
const css = read('style.css');

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ok  ', msg); }
  else { failed++; console.log('  FAIL', msg); }
}

// Top-level rules only (outside any @media block), so a phone-only override
// cannot stand in for the base rule.
function topLevelRules(src) {
  const out = [];
  let depth = 0, start = 0, inMedia = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 1; start = i + 1; continue; }
    if (c === '{') {
      const sel = src.slice(start, i).trim();
      inMedia.push(sel.startsWith('@'));
      if (!sel.startsWith('@')) out.push({ sel, depth, open: i, media: inMedia.slice(0, -1).some(Boolean) });
      depth++; start = i + 1;
    } else if (c === '}') {
      const last = out[out.length - 1];
      if (last && last.close === undefined && last.depth === depth - 1 && !inMedia[inMedia.length - 1]) last.close = i;
      inMedia.pop(); depth--; start = i + 1;
    } else if (c === ';' && depth === 0) start = i + 1;
  }
  return out.filter((r) => r.close !== undefined).map((r) => ({ sel: r.sel, media: r.media, body: src.slice(r.open + 1, r.close) }));
}

function bottomPadding(body) {
  const long = body.match(/padding-bottom\s*:\s*([^;]+)/);
  if (long) return long[1].trim();
  const short = body.match(/(?:^|[;\s])padding\s*:\s*([^;]+)/);
  if (!short) return null;
  // Split the shorthand on top-level spaces (calc() keeps its own spaces).
  const parts = []; let cur = '', depth = 0;
  for (const ch of short[1].replace(/!important/, '').trim()) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ' ' && depth === 0) { if (cur) parts.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) parts.push(cur);
  return parts.length >= 3 ? parts[2] : parts[0];
}

const rules = topLevelRules(css);
const reserves = (v) => !!v && /var\(\s*--bottom-nav-reserve\b/.test(v);

console.log('# #1474 scrolling pages reserve the bottom nav');

for (const sel of ['.observers-page', '.observer-detail-page', '#perfWrapper', '.tools-landing']) {
  const base = rules.filter((r) => !r.media && r.sel === sel);
  assert(base.length > 0, `${sel} has a base rule in style.css`);
  for (const r of base) {
    const v = bottomPadding(r.body);
    assert(reserves(v), `${sel} bottom padding adds --bottom-nav-reserve (got ${v})`);
  }
  // Same specificity, so an override only works after the base rule.
  const firstMedia = rules.findIndex((x) => x.media && x.sel === sel && bottomPadding(x.body) !== null);
  if (firstMedia >= 0) {
    const lastBase = rules.map((x) => !x.media && x.sel === sel).lastIndexOf(true);
    assert(lastBase < firstMedia, `${sel} base rule comes before its @media override`);
  }
  // A phone-width override of the shorthand must keep the reserve too.
  for (const r of rules.filter((x) => x.media && x.sel === sel)) {
    const v = bottomPadding(r.body);
    if (v !== null) assert(reserves(v), `${sel} @media override keeps --bottom-nav-reserve (got ${v})`);
  }
}

// An inline padding on the wrapper beats the stylesheet, so the markup must
// leave padding to the CSS.
const perf = read('perf.js');
const perfTag = perf.match(/<div id="perfWrapper"[^>]*>/);
assert(perfTag && !/style="[^"]*padding/.test(perfTag[0]), `perf.js #perfWrapper has no inline padding (${perfTag && perfTag[0]})`);
const od = read('observer-detail.js');
const odTag = od.match(/<div class="observer-detail-page"[^>]*>/);
assert(odTag && !/style="[^"]*padding/.test(odTag[0]), `observer-detail.js .observer-detail-page has no inline padding (${odTag && odTag[0]})`);

console.log(`\n# ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
