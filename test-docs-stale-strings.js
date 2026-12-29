/**
 * Docs drift check (#1033): statements the #1033 triage found stale in the
 * user guide must not come back. Each guide lists the patterns that
 * described UI that no longer exists.
 *
 * To cover another guide, add an entry to STALE.
 *
 * Usage: node test-docs-stale-strings.js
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

// file → [pattern, why it is stale]
const STALE = {
  'docs/user-guide/channels.md': [
    // Bold anywhere, or a line that starts with the field name (bold, italic
    // or plain), bare or as a list item (-, *, 1. or 1)) or table cell.
    // "observer" alone is a normal word in this guide.
    [/\*\*Observer\*\*|^\s*(?:[-*|]|\d+[.)])?\s*\**Observer\**\s*[|—:–-]/, 'a message has no single "Observer" field; the details line shows "N observers"'],
    // #1267: the region dropdown's checkboxes toggle one region each, the
    // menu stays open, and Channels carries the selection as ?region=.
    [/ticking a region shows only that region/i, 'in the dropdown, unticking a region from All keeps the others (region-filter.js nextSelection)'],
    [/menu closes after each/i, 'the dropdown menu stays open between ticks (region-filter.js applySelection → refresh)'],
    [/not part of the (?:page )?address/i, 'the Channels address carries ?region= (channels.js channelsUrl / syncRegionInUrl)'],
  ],
  'docs/user-guide/nodes.md': [
    [/Advert count/i, 'the column is "Adverts"'],
    // Word-bounded, so the config key healthThresholds.infraSilentHours still passes.
    [/\bDegraded\b/i, 'the status is only Active or Stale'],
    [/\bSilent\b/i, 'the status is only Active or Stale'],
  ],
  'docs/user-guide/customization.md': [
    [/Tools → Customization/, 'the customizer opens from the Customize (palette) button, or More → Customize on a phone'],
    [/Export JSON|Import JSON/, 'the Export tab buttons are Download JSON, Import File and Copy'],
    [/Reset to Defaults/, 'the button is "Reset All Customizations"'],
    [/yellow \(degraded\)/i, 'the status colours are labelled Healthy, Warning and Error'],
  ],
  // Home still says Active / Degraded / Silent (roles.js getHealthLabel), so
  // only the old card contents are stale here.
  'docs/user-guide/getting-started.md': [
    [/SNR, hops/i, 'the My Mesh card shows All traffic · 24 h, Direct observers and Direct SNR; hops are only in Full health'],
    // #1863: /api/stats packetsLastHour counts observations, one per
    // observer that heard a packet; the Wire status line says receptions.
    [/packets heard in the last hour/i, 'the MeshView Wire status line counts receptions, not packets (wire.js pulseText)'],
  ],
  // #1275: a site is drawn as a mast symbol (masts-layer.js GLYPH), with a
  // row in the Node Types legend (map.js renderMastsLegend). The guide
  // needs no "dot" at all, so the word alone is the check.
  'docs/user-guide/antenna-sites.md': [
    [/\bdots?\b/i, 'an antenna site is a mast symbol, not a dot (masts-layer.js GLYPH, drawGlyph)'],
  ],
};

// Returns "line N: text" for every line of md that matches re.
function hits(md, re) {
  return md.split('\n')
    .map((line, i) => (re.test(line) ? 'line ' + (i + 1) + ': ' + line.trim() : null))
    .filter(Boolean);
}

console.log('\n📄 #1033 — stale statements stay out of the user guide\n');

test('the checker finds a stale string and skips the config key', () => {
  assert.deepStrictEqual(hits('a\n| 🟡 Degraded | x |', /\bDegraded\b/i), ['line 2: | 🟡 Degraded | x |']);
  assert.deepStrictEqual(hits('`healthThresholds.infraSilentHours`', /\bSilent\b/i), []);
});

test('the Observer check catches the list and table forms', () => {
  const re = STALE['docs/user-guide/channels.md'][0][0];
  for (const line of [
    '- **Observer** — which observer captured it',
    '| Observer | Which observer captured it |',
    '| **Observer** | Which observer captured it |',
    '- *Observer*: which observer captured it',
    '1. Observer: which observer captured it',
    '2) **Observer** — which observer captured it',
    'Observer: which observer captured it',
  ]) assert.deepStrictEqual(hits(line, re), ['line 1: ' + line], line);
  for (const line of [
    '| **N observers** | How many observers heard it |',
    'the observer that heard it',
    'Observers: how many heard it',
    '1. Observers heard it twice',
  ]) assert.deepStrictEqual(hits(line, re), [], line);
});

test('the region checks catch the text from before #1267', () => {
  const md = [
    '- With **more than 4 regions**, it is a dropdown that reads **All Regions**, the chosen regions (up to two), or **N Regions**. Its menu has an **All** checkbox and one checkbox per region. From **All**, ticking a region shows only that region. After that, each tick adds or removes one region. The menu closes after each click, so open it again for the next region.',
    'Your choice is saved in this browser and shared with the other pages that have a region filter. On the Channels page it is not part of the page address, so a copied channel link does not carry it.',
  ].join('\n');
  const res = STALE['docs/user-guide/channels.md'].slice(1).map(([re]) => re);
  assert.strictEqual(res.length, 3);
  assert.deepStrictEqual(res.map((re) => hits(md, re).length), [1, 1, 1]);
  // The pill bar keeps its gesture: a click from All shows only that region.
  assert.deepStrictEqual(res.map((re) => hits('From **All**, a click on a region shows only that region.', re).length), [0, 0, 0]);
});

test('the antenna-site check catches the text from before #1275 and skips the new', () => {
  const re = STALE['docs/user-guide/antenna-sites.md'][0][0];
  for (const line of [
    '- **Antenna sites (mast, tower or rooftop)** shows each site as a small dot. The sites appear from zoom 13.',
    'Untick **Antenna sites** to hide the dots.',
    'An antenna site is always a small round dot with no label.',
    'Click (or tap) a dot to open its popup:',
  ]) assert.deepStrictEqual(hits(line, re), ['line 1: ' + line], line);
  for (const line of [
    '- **Antenna sites (mast, tower or rooftop)** shows each site as a small mast symbol: a lattice mast with an antenna and two radio waves on top.',
    'Untick **Antenna sites** to hide the symbols.',
    'Click (or tap) a mast symbol to open its popup:',
    'A link goes to mastedatabasen.dk.',
  ]) assert.deepStrictEqual(hits(line, re), [], line);
});

// The names and numbers the antenna-site and hop texts quote, read from the
// code, so a renamed group or a changed default fails here.
test('the antenna-site guide and the hop figures match the code', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  const guide = read('docs/user-guide/antenna-sites.md');
  const customizer = read('public/customize-v2.js');
  const themePanel = customizer.slice(customizer.indexOf('data-panel="theme"'));
  assert.ok(themePanel.length < customizer.length, 'the Theme panel is in customize-v2.js');
  const group = /cust-masts-colors[^>]*><summary[^>]*>([^<(]+?) \(/.exec(themePanel);
  assert.ok(group, 'the mast colour group is in the Theme panel');
  assert.ok(customizer.includes("id: 'theme', glyph: 'ph:palette', title: 'Theme'"), 'the tab is called Theme');
  assert.ok(guide.includes('[Customize → Theme](customization.md#colours), in the folded group **' + group[1] + '**'), 'path to the colour');
  const zoom = /var MIN_ZOOM = (\d+);/.exec(read('public/masts-layer.js'))[1];
  assert.deepStrictEqual(guide.match(/zoom \d+/g), ['zoom ' + zoom, 'zoom ' + zoom], 'the zoom the sites appear from');
  const hops = /const maxPathHashCount = (\d+)/.exec(read('cmd/server/hop_stats.go'))[1];
  assert.ok(read('docs/user-guide/analytics.md').includes('(for example more than ' + hops + ' hops)'), 'the hop limit');
});

// #1849: where a relative meshguideChatsPath is read. LoadConfig joins it
// to the directory where it found config.json (-config-dir or its data/),
// without following a symlink; the Docker image's /app/config.json is a
// link to /app/data/config.json (docker/entrypoint-go.sh) and the server
// runs with -config-dir /app, so the path is read under /app.
test('the meshguideChatsPath notes say where a relative path is read (#1849)', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  const note = JSON.parse(read('config.example.json'))._comment_meshguideChatsPath;
  const guide = read('docs/user-guide/configuration.md').split('\n').find((l) => l.startsWith('`meshguideChatsPath`'));
  assert.ok(note && guide, 'both notes');
  for (const [name, text] of [['config.example.json', note], ['configuration.md', guide]]) {
    assert.ok(!/directory (?:holding|that holds) (?:THIS |`)?config\.json/.test(text), name + ': no "the directory that holds config.json"');
    assert.ok(text.includes('-config-dir'), name + ': names -config-dir');
    assert.ok(/data\/` subdirectory|data\/ subdirectory/.test(text), name + ': names the data/ subdirectory');
    assert.ok(/symlink/i.test(text) && /not followed/.test(text), name + ': a symlinked config is not followed');
    assert.ok(text.includes('/app/data/config.json') && text.includes('/app/data/meshguide-chats.json'), name + ': the Docker image case');
    assert.ok(/read under `?\/app`?, not in (?:your|the) data volume/.test(text), name + ': in the image a relative path is read under /app, not in the data volume');
  }
  // The facts the notes quote, read from the code.
  assert.ok(read('docker/entrypoint-go.sh').includes('ln -sf /app/data/config.json /app/config.json'), 'the image links the config');
  // The four files the Dockerfile copies.
  for (const f of ['supervisord-go', 'supervisord-go-no-mosquitto', 'supervisord-go-no-caddy', 'supervisord-go-no-mosquitto-no-caddy']) {
    assert.ok(read('docker/' + f + '.conf').includes('corescope-server -config-dir /app '), f + ': -config-dir /app');
  }
});

// #1849: the same rule for a relative hashRegionsPath (internal/regions
// ResolvePath, called by both processes with the config path each one
// read). The ingestor runs with -config /app/config.json in the image, the
// server with -config-dir /app: both read the link, so /app.
test('the hashRegionsPath notes say where a relative path is read (#1849)', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  const note = JSON.parse(read('config.example.json'))._comment_hashRegionsPath;
  const dep = read('docs/deployment.md');
  const start = dep.indexOf('### Large region lists in an external file');
  const rule = dep.slice(start, dep.indexOf('\n### ', start + 1)).split('\n- **').find((b) => b.startsWith('A relative path'));
  assert.ok(note && start >= 0 && rule, 'both notes');
  for (const [name, raw] of [['config.example.json', note], ['deployment.md', rule]]) {
    const text = raw.replace(/\s+/g, ' ');
    assert.ok(!/directory holding (?:THIS |`)?config\.json/.test(text), name + ': no "the directory holding config.json"');
    assert.ok(!/never the process working directory/.test(text), name + ': the default -config / -config-dir is the working directory');
    assert.ok(text.includes('-config ') || text.includes('-config` '), name + ': names the ingestor\'s -config');
    assert.ok(text.includes('-config-dir'), name + ': names -config-dir');
    assert.ok(/data\/` subdirectory|data\/ subdirectory/.test(text), name + ': names the data/ subdirectory');
    assert.ok(/symlinked `?config\.json`? is not followed/.test(text), name + ': a symlinked config is not followed');
    assert.ok(text.includes('/app/data/config.json') && text.includes('/app/data/hash-regions.json'), name + ': the Docker image case');
    assert.ok(/read under `?\/app`?, not in (?:your|the) data volume/.test(text), name + ': read under /app, not in the data volume');
  }
  const src = read('internal/regions/path.go');
  assert.ok(/return filepath\.Join\(dir, path\)/.test(src) && src.includes('dir := filepath.Dir(configPath)'), 'ResolvePath joins to the config\'s directory');
  assert.ok(!/EvalSymlinks/.test(src), 'ResolvePath does not follow a symlink');
  for (const f of ['supervisord-go', 'supervisord-go-no-mosquitto', 'supervisord-go-no-caddy', 'supervisord-go-no-mosquitto-no-caddy']) {
    assert.ok(read('docker/' + f + '.conf').includes('corescope-ingestor -config /app/config.json'), f + ': ingestor -config /app/config.json');
  }
});

// #1849: the API description of relay-airtime-share says what is counted,
// as the Overview caption does (cmd/server/relay_airtime_share.go
// distinctRelayCount reads the resolved-path index).
test('the relay-airtime-share API description says what is counted (#1849)', () => {
  const line = fs.readFileSync(path.join(__dirname, 'cmd/server/openapi.go'), 'utf8').split('\n').find((l) => l.includes('"GET /api/analytics/relay-airtime-share"'));
  assert.ok(line, 'the openapi entry');
  assert.ok(!line.includes('repeaters that relayed it'), 'no "repeaters that relayed it"');
  assert.ok(line.includes('named in its resolved paths'), 'the resolved paths');
  assert.ok(line.includes('the repeaters still ahead in its path, heard or not'), 'a known route\'s hops still ahead');
  assert.ok(line.includes('a hop prefix that fits several repeaters counts only when the neighbour graph leaves one candidate'), 'the prefix rule');
  assert.ok(line.includes("The originator's own TX is excluded"), 'the sender is excluded');
});

for (const [file, patterns] of Object.entries(STALE)) {
  const md = fs.readFileSync(path.join(__dirname, file), 'utf8');
  for (const [re, why] of patterns) {
    test(file + ' has no ' + re, () => {
      const found = hits(md, re);
      assert.strictEqual(found.length, 0, why + '\n      ' + found.join('\n      '));
    });
  }
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
