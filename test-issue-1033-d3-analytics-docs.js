/**
 * Docs drift check (#1033 D3): docs/user-guide/analytics.md keeps up with
 * the Analytics tab bar in public/analytics.js, and the links in the user
 * guide resolve.
 *
 * - every tab button has a "## <label>" section and a row in the tab table,
 *   with its `tab=` name, in the order of the tab bar;
 * - "A visitor sees **N tabs**" counts every tab but Owners (shown only with
 *   owner accounts) and Automatic senders (off by default, #1645);
 * - every relative link and #anchor in docs/user-guide/*.md resolves.
 *
 * #1277 adds test-docs-links.js, which checks the links of every doc. Once
 * that is on master, the link check here is redundant and can go.
 *
 * Usage: node test-issue-1033-d3-analytics-docs.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');

// The buttons inside the analyticsTabs bar, as { tab, label, hidden }.
function tabButtons(js) {
  const start = js.indexOf('id="analyticsTabs"');
  assert.ok(start >= 0, 'no analyticsTabs bar in public/analytics.js');
  const bar = js.slice(start, js.indexOf('id="analyticsContent"', start));
  const out = [];
  const re = /<button class="tab-btn[^"]*" data-tab="([^"]+)"(\s+hidden)?>([^<]+)<\/button>/g;
  let m;
  while ((m = re.exec(bar))) out.push({ tab: m[1], hidden: !!m[2], label: m[3].trim() });
  return out;
}

// GitHub's heading anchors: lower case, punctuation dropped, spaces to
// dashes, "-1", "-2" … for repeats. Headings in fenced code are skipped.
function stripFences(md) {
  return md.replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\2[^\n]*$/gm, (b) => b.replace(/[^\n]/g, ' '));
}
function anchors(md) {
  const out = new Set();
  const seen = new Map();
  for (const m of stripFences(md).matchAll(/^#{1,6}[ \t]+(.+?)[ \t#]*$/gm)) {
    const base = m[1].replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').trim().toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M} _-]/gu, '').replace(/ /g, '-');
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    out.add(n ? base + '-' + n : base);
  }
  return out;
}

// The relative Markdown links in `md` (inline code and code blocks skipped)
// whose file or #anchor does not exist, as "file:line → url" messages.
function brokenLinks(file, md) {
  const text = stripFences(md).replace(/`+[^`\n]*`+/g, (c) => ' '.repeat(c.length));
  const bad = [];
  for (const m of text.matchAll(/\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g)) {
    const url = m[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('/')) continue;
    const [target, anchor] = url.split('#');
    const resolved = target ? path.posix.join(path.posix.dirname(file), target.split('?')[0]) : file;
    const where = file + ':' + text.slice(0, m.index).split('\n').length + ' → ' + url;
    const self = resolved === file;
    if (!self && !fs.existsSync(path.join(__dirname, resolved))) bad.push(where + ' (missing ' + resolved + ')');
    else if (anchor && resolved.endsWith('.md') && !anchors(self ? md : read(resolved)).has(decodeURIComponent(anchor).toLowerCase())) {
      bad.push(where + ' (no anchor #' + anchor + ')');
    }
  }
  return bad;
}

console.log('\n📄 #1033 D3 — Analytics guide matches the tab bar\n');

const tabs = tabButtons(read('public/analytics.js'));
const md = read('docs/user-guide/analytics.md');

test('the helpers: tab buttons, GitHub anchors and broken links', () => {
  const t = tabButtons('<div id="analyticsTabs"><button class="tab-btn active" data-tab="a">A / B</button>' +
    '<button class="tab-btn" data-tab="c" hidden>C (D)</button></div><div id="analyticsContent">' +
    '<button class="tab-btn" data-tab="z">Not in the bar</button>');
  assert.deepStrictEqual(t, [{ tab: 'a', hidden: false, label: 'A / B' }, { tab: 'c', hidden: true, label: 'C (D)' }]);
  const a = anchors('# RF / Signal\n## Areas (DAGI)\n## Setup\n## Setup\n```\n## Not a heading\n```');
  ['rf--signal', 'areas-dagi', 'setup', 'setup-1'].forEach((k) => assert.ok(a.has(k), 'no anchor ' + k));
  assert.ok(!a.has('not-a-heading'), 'a heading in a code block counted');
  const bad = brokenLinks('docs/user-guide/x.md', '# Here\n[a](analytics.md#overview) [b](nope.md) [c](analytics.md#nope) [d](#here) [e](#gone) `[f](no.md)` [g](https://x.y)');
  assert.strictEqual(bad.length, 3, bad.join('; '));
});

test('the tab bar is found', () => {
  assert.ok(tabs.length >= 20, 'found ' + tabs.length + ' tab buttons');
  assert.ok(tabs.some((t) => t.tab === 'owners'), 'no Owners tab');
});

test('every tab has a "## <label>" section', () => {
  const missing = tabs.filter((t) => !new RegExp('^## ' + t.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'm').test(md));
  assert.ok(!missing.length, 'no section for: ' + missing.map((t) => t.label).join(', '));
});

test('the tab table lists every tab, its tab= name and its section, in tab-bar order', () => {
  const rows = [...md.matchAll(/^\| \[([^\]]+)\]\(#([^)]+)\) \|[^|]*\| `([^`]+)` \|$/gm)]
    .map((m) => ({ label: m[1], anchor: m[2], tab: m[3] }));
  assert.deepStrictEqual(rows.map((r) => r.label + ' = ' + r.tab), tabs.map((t) => t.label + ' = ' + t.tab));
  const a = anchors(md);
  const bad = rows.filter((r) => !a.has(r.anchor));
  assert.ok(!bad.length, 'row links to no section: ' + bad.map((r) => '#' + r.anchor).join(', '));
});

// #1645 M2: Automatic senders is off by default, so it is not counted either.
test('"A visitor sees N tabs" counts every tab but Owners and Automatic senders', () => {
  const m = md.match(/A visitor sees \*\*(\d+) tabs\*\*\. Two more, \*\*Owners\*\* and \*\*Automatic senders\*\*/);
  assert.ok(m, 'no "A visitor sees **N tabs**. Two more, **Owners** and **Automatic senders**" sentence');
  assert.strictEqual(Number(m[1]), tabs.filter((t) => t.tab !== 'owners' && t.tab !== 'automatic-senders').length);
});

test('every relative link and anchor in docs/user-guide/*.md resolves', () => {
  const files = fs.readdirSync(path.join(__dirname, 'docs/user-guide')).filter((f) => f.endsWith('.md'))
    .map((f) => 'docs/user-guide/' + f);
  assert.ok(files.includes('docs/user-guide/analytics.md'), 'user guide not found');
  const bad = [].concat(...files.map((f) => brokenLinks(f, read(f))));
  assert.ok(!bad.length, bad.length + ' broken:\n    ' + bad.join('\n    '));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
