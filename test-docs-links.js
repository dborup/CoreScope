/**
 * Docs check (#1033 D1): every relative link in README.md and docs/**\/*.md
 * resolves, and every #anchor names a heading (or an explicit id) in its
 * target Markdown file. A moved or renamed doc, or a renamed heading, makes
 * this test red.
 *
 * Checked: Markdown links and images `[t](x)` / `![t](x)` and HTML
 * `href="x"` / `src="x"`. Skipped: absolute URLs (`http:`, `mailto:` …),
 * site paths starting with `/`, and anything inside fenced code blocks or
 * inline code.
 *
 * The helpers are exported so a doc-specific test (for example
 * test-issue-1018-owner-guide-docs.js) checks its files the same way.
 *
 * Usage: node test-docs-links.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;

// anchors returns the heading anchors GitHub generates for `md` (lower case,
// punctuation dropped, spaces to dashes, "-1", "-2" … for repeats), plus any
// explicit `id="…"` / `name="…"` on an HTML tag.
function anchors(md) {
  const out = new Set();
  const seen = new Map();
  stripFences(md).replace(/^#{1,6}[ \t]+(.+?)[ \t#]*$/gm, (_, h) => {
    const base = h.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').trim().toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M} _-]/gu, '').replace(/ /g, '-');
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    out.add(n ? base + '-' + n : base);
    return '';
  });
  md.replace(/<[a-z][^>]*\s(?:id|name)="([^"]+)"/gi, (_, id) => { out.add(id); return ''; });
  return out;
}

// stripFences blanks fenced code blocks, and stripCode inline code as well,
// keeping line breaks so reported line numbers stay right.
function stripFences(md) {
  return md.replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\2[^\n]*$/gm, (b) => b.replace(/[^\n]/g, ' '));
}
function stripCode(md) {
  return stripFences(md).replace(/`+[^`\n]*`+/g, (c) => ' '.repeat(c.length));
}

// links returns the relative link targets in `md` as { url, line }.
function links(md) {
  const text = stripCode(md);
  const out = [];
  const add = (url, at) => {
    url = url.trim().replace(/^<|>$/g, '');
    if (!url || /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('/')) return;
    out.push({ url, line: text.slice(0, at).split('\n').length });
  };
  let m;
  const md1 = /\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
  while ((m = md1.exec(text))) add(m[1], m.index);
  const html = /\s(?:href|src)="([^"]*)"/gi;
  while ((m = html.exec(text))) add(m[1], m.index);
  return out;
}

const anchorCache = new Map();
function anchorsOf(file) {
  if (!anchorCache.has(file)) anchorCache.set(file, anchors(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  return anchorCache.get(file);
}

// brokenLinks returns one message per relative link in `file` (a repo-relative
// path) whose target file, or whose anchor in a Markdown target, is missing.
function brokenLinks(file, md) {
  if (md === undefined) md = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const bad = [];
  for (const { url, line } of links(md)) {
    const hash = url.indexOf('#');
    let target = hash < 0 ? url : url.slice(0, hash);
    const anchor = hash < 0 ? '' : url.slice(hash + 1);
    target = target.split('?')[0];
    try { target = decodeURIComponent(target); } catch (_) { /* keep as written */ }
    const resolved = target ? path.posix.normalize(path.posix.join(path.posix.dirname(file), target)) : file;
    const where = file + ':' + line + ' → ' + url;
    if (resolved.startsWith('../') || !fs.existsSync(path.join(ROOT, resolved))) { bad.push(where + ' (missing ' + resolved + ')'); continue; }
    if (anchor && /\.md$/i.test(resolved) && !anchorsOf(resolved).has(decodeURIComponent(anchor).toLowerCase())) {
      bad.push(where + ' (no anchor #' + anchor + ' in ' + resolved + ')');
    }
  }
  return bad;
}

// docFiles returns README.md and every .md under docs/, repo-relative.
function docFiles() {
  const out = ['README.md'];
  (function walk(dir) {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const p = dir + '/' + e.name;
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) out.push(p);
    }
  })('docs');
  return out.sort();
}

module.exports = { anchors, links, brokenLinks, docFiles };

if (require.main === module) {
  let passed = 0, failed = 0;
  const test = (name, fn) => {
    try { fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
  };
  console.log('\n📄 #1033 D1 — relative links in README.md and docs/\n');

  test('the helpers: GitHub anchors, code is skipped, missing files and anchors are reported', () => {
    const a = anchors('# Live Moments\n## What "first ever" means\n## Setup\n## Setup\n### Kiosk (operator, `config.json`)\n```\n# not a heading\n```\n<a id="x-1"></a>');
    ['live-moments', 'what-first-ever-means', 'setup', 'setup-1', 'kiosk-operator-configjson', 'x-1'].forEach((k) => assert.ok(a.has(k), 'no anchor ' + k));
    assert.ok(!a.has('not-a-heading'), 'a heading inside a code block counted');
    const l = links('[a](x.md) ![i](img/p.png "t") [w](https://e.x) [s](/api) `[c](no.md)`\n```\n[d](no.md)\n```\n<img src="y.png">');
    assert.deepStrictEqual(l.map((x) => x.url), ['x.md', 'img/p.png', 'y.png']);
    const bad = brokenLinks('docs/user-guide/x.md', '[a](live.md) [b](nope.md) [c](live.md#no-such-heading) [d](#nowhere)\n# Here');
    assert.strictEqual(bad.length, 3, bad.join('; '));
  });

  test('every relative link in README.md and docs/**/*.md resolves, anchors included', () => {
    const files = docFiles();
    assert.ok(files.length > 20 && files.includes('docs/user-guide/live.md'), 'docs walk found ' + files.length + ' files');
    const bad = [].concat(...files.map((f) => brokenLinks(f)));
    assert.ok(!bad.length, bad.length + ' broken:\n    ' + bad.join('\n    '));
  });

  test('the moved guides are in the user guide and the old paths are gone (#1033 D1)', () => {
    ['moments.md', 'ancient-monuments.md'].forEach((f) => {
      assert.ok(fs.existsSync(path.join(ROOT, 'docs/user-guide', f)), 'docs/user-guide/' + f + ' is missing');
      assert.ok(!fs.existsSync(path.join(ROOT, 'docs', f)), 'docs/' + f + ' is still there');
    });
    const index = fs.readFileSync(path.join(ROOT, 'docs/user-guide/getting-started.md'), 'utf8');
    assert.ok(index.includes('](moments.md)') && index.includes('](ancient-monuments.md)'), 'not in the user-guide index');
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}
