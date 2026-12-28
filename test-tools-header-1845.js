/**
 * #1845 — every page under Tools draws its heading and the help text under
 * it in one .tools-header block, styled by one rule in public/style.css with
 * the distances the Badges page set (#1834): 8 px under the heading, 16 px
 * under the block.
 *
 * 1. style.css: .tools-header, .tools-header h2 and .tools-header .help-text
 *    carry those margins, once each and outside any @media block; the old
 *    .badges-header rules are gone; .path-inspector-page sets no padding or
 *    margin of its own (it rides on .tools-landing, which reserves the
 *    bottom nav), and .traces-page reserves the bottom nav too.
 * 2. The pages that draw their markup as a string (New Nodes, Node Changes,
 *    Network Digest, Position Gaps, GPS Sanity, Observer Neighbors, Path
 *    Inspector, Trace Viewer) are loaded with vm.createContext and their
 *    init() run against a stub DOM: the page's first heading sits in a
 *    .tools-header block, with its help text (where it has one) as the next
 *    element in that block.
 * The pages built with createElement (Antenna Claims, Node Owners, Badges)
 * and the measured distances on every page are checked in a browser by
 * test-tools-spacing-1845-e2e.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '');

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ok  ', msg); }
  else { failed++; console.log('  FAIL', msg); }
}

// Top-level rules (outside any @media block): [{ sel, body }].
function topLevelRules(src) {
  const out = [];
  let depth = 0, start = 0;
  const media = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '{') {
      const sel = src.slice(start, i).trim();
      media.push(sel.startsWith('@'));
      if (!media.some(Boolean)) out.push({ sel, open: i, depth });
      depth++; start = i + 1;
    } else if (c === '}') {
      depth--; media.pop();
      const last = out[out.length - 1];
      if (last && last.close === undefined && last.depth === depth) last.close = i;
      start = i + 1;
    } else if (c === ';' && depth === 0) start = i + 1;
  }
  return out.filter((r) => r.close !== undefined).map((r) => ({ sel: r.sel.replace(/\s+/g, ' '), body: src.slice(r.open + 1, r.close) }));
}
const rules = topLevelRules(css);
const decl = (body, prop) => {
  const m = body.match(new RegExp('(?:^|;)\\s*' + prop + '\\s*:\\s*([^;]+)'));
  return m ? m[1].trim() : null;
};
const rulesFor = (sel) => rules.filter((r) => r.sel.split(',').map((s) => s.trim()).includes(sel));

console.log('# #1845 one header rule for the Tools pages');

const head = rulesFor('.tools-header');
assert(head.length === 1 && decl(head[0].body, 'margin-bottom') === '16px', '.tools-header has 16px under the block (got ' + head.map((r) => r.body.trim()).join(' | ') + ')');
const h2 = rulesFor('.tools-header h2');
assert(h2.length === 1 && decl(h2[0].body, 'margin') === '0 0 8px', '.tools-header h2 has margin 0 0 8px');
const help = rulesFor('.tools-header .help-text');
assert(help.length === 1 && decl(help[0].body, 'margin') === '0', '.tools-header .help-text has no margin');
assert(!/\.badges-header\b/.test(read('style.css')) && !/badges-header/.test(read('badges-page.js')), 'the old .badges-header rules and class are gone');
assert(rulesFor('.tools-header + .tools-section').some((r) => decl(r.body, 'margin-top') === '0'),
  'the Tools menu\'s first section leaves the distance to the header');
assert(!/\.tools-section:first-of-type/.test(css), '.tools-section:first-of-type is gone (the header is a div now)');
const pi = rules.filter((r) => /\.path-inspector-page\b/.test(r.sel));
assert(pi.every((r) => decl(r.body, 'padding') === null && decl(r.body, 'margin') === null && decl(r.body, 'padding-bottom') === null),
  '.path-inspector-page sets no padding or margin of its own (.tools-landing gives them)');
const tr = rulesFor('.traces-page');
assert(tr.length > 0 && tr.every((r) => /var\(\s*--bottom-nav-reserve\b/.test(decl(r.body, 'padding') || decl(r.body, 'padding-bottom') || '')),
  '.traces-page reserves the bottom nav (got ' + tr.map((r) => decl(r.body, 'padding')).join(' | ') + ')');

// ── 2. String-drawn pages, run for real against a stub DOM ──
// Anything the page touches is a stub that answers every property with
// another stub, so init() runs as far as it can after writing innerHTML.
function stub() {
  const fn = function () { return stub(); };
  return new Proxy(fn, {
    get(t, k) {
      if (k === Symbol.toPrimitive) return () => '';
      if (k === 'then') return undefined;
      if (k === 'length') return 0;
      if (k === 'forEach' || k === 'map' || k === 'filter') return () => [];
      return stub();
    },
    set() { return true; },
    apply() { return stub(); },
  });
}
function drawn(file, pageName, hash) {
  const pages = {};
  let html = '';
  const container = new Proxy({}, {
    get(t, k) { if (k === 'innerHTML') return html; return stub(); },
    set(t, k, v) { if (k === 'innerHTML') html = String(v); return true; },
  });
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    document: stub(), localStorage: stub(), sessionStorage: stub(), history: stub(),
    location: { hash: hash || '', search: '', pathname: '/' },
    URLSearchParams, Promise: { resolve: () => stub(), all: () => stub(), reject: () => stub() },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: () => 0,
    fetch: () => stub(), api: () => stub(),
    escapeHtml: (s) => String(s), escapeAttr: (s) => String(s),
    registerPage: (n, m) => { pages[n] = m; },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read(file), ctx, { filename: file });
  if (!pages[pageName]) throw new Error(file + ' registered no page ' + pageName);
  try { pages[pageName].init(container, ''); } catch (_) { /* the stub DOM stops it after the markup */ }
  return html;
}
const STRING_PAGES = [
  ['new-nodes.js', 'new-nodes-tool', true],
  ['node-changes.js', 'node-changes-tool', true],
  ['network-digest.js', 'network-digest-tool', true],
  ['position-gaps.js', 'position-gaps-tool', true],
  ['gps-sanity.js', 'gps-sanity-tool', true],
  ['observer-neighbors-tool.js', 'observer-neighbors-tool', true],
  ['path-inspector.js', 'path-inspector', true, '#/tools/path-inspector'],
  ['traces.js', 'traces', false, '#/tools/trace/'],
];
for (const [file, name, hasHelp, hash] of STRING_PAGES) {
  let html = '';
  try { html = drawn(file, name, hash); } catch (e) { assert(false, file + ': ' + e.message); continue; }
  const flat = html.replace(/\s+/g, ' ');
  const at = flat.search(/<h2\b/);
  const before = flat.slice(0, at);
  const open = before.lastIndexOf('<div class="tools-header">');
  assert(at > 0 && open >= 0 && !/<\/div>/.test(before.slice(open)), file + ': the first heading is in a .tools-header block');
  const afterH2 = flat.slice(flat.indexOf('</h2>', at) + 5).trim();
  if (hasHelp) {
    assert(/^<p class="help-text">/.test(afterH2), file + ': the help text follows the heading');
    const pEnd = afterH2.indexOf('</p>') + 4;
    assert(/^\s*'?<\/div>/.test(afterH2.slice(pEnd)), file + ': the block ends after the help text');
  } else {
    assert(/^<\/div>/.test(afterH2), file + ': the block ends after the heading');
  }
}
assert(/<div class="tools-landing path-inspector-page" style="max-width:900px">/.test(drawn('path-inspector.js', 'path-inspector', '#/tools/path-inspector')),
  'Path Inspector uses the Tools page wrapper and keeps its 900px width');

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
