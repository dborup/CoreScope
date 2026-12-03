/**
 * Docs check (#1018, #1017): the owner guide (docs/user-guide/owner-guide.md)
 * walks the whole owner path, and the acceptance checklist
 * (docs/user-guide/owner-checklist.md) covers what the owner tries on a
 * test site before announcing it.
 *
 * Each section of the guide must name the facts an owner needs (fields,
 * units, limits, who sees what). The UI labels the guide quotes for merged
 * features must exist in public/, so a renamed button makes this test red.
 * Every image and relative link must resolve, every image in the guide's
 * folder must be used, and no internal infrastructure names may appear.
 *
 * Usage: node test-issue-1018-owner-guide-docs.js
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
const ROOT = __dirname;
const GUIDE = 'docs/user-guide/owner-guide.md';
const CHECKLIST = 'docs/user-guide/owner-checklist.md';
const IMG_DIR = 'docs/user-guide/img/owner-guide';
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const exists = (f) => fs.existsSync(path.join(ROOT, f));

// section returns the text of the "## <title…>" section (up to the next
// "## " heading), or fails.
function section(md, title) {
  const re = new RegExp('^## ' + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '.*$', 'm');
  const m = re.exec(md);
  assert.ok(m, 'no "## ' + title + '" section');
  const rest = md.slice(m.index + m[0].length);
  const next = rest.search(/^## /m);
  return next < 0 ? rest : rest.slice(0, next);
}
function has(s, keys) {
  keys.forEach((k) => assert.ok(k instanceof RegExp ? k.test(s) : s.includes(k), 'missing ' + String(k)));
}
// GitHub's heading anchor: lower case, punctuation dropped, spaces to dashes.
function anchors(md) {
  const out = new Set();
  md.replace(/^#{1,6} (.+)$/gm, (_, h) => {
    out.add(h.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-'));
    return '';
  });
  return out;
}
let publicSrc = null;
function publicJs() {
  if (publicSrc === null) {
    publicSrc = fs.readdirSync(path.join(ROOT, 'public')).filter((f) => f.endsWith('.js') || f.endsWith('.html'))
      .map((f) => read('public/' + f)).join('\n');
  }
  return publicSrc;
}

console.log('\n📄 #1018 / #1017 — the owner guide and the acceptance checklist\n');

const guide = exists(GUIDE) ? read(GUIDE) : '';
const checklist = exists(CHECKLIST) ? read(CHECKLIST) : '';

test('the guide exists and names the five steps in order', () => {
  assert.ok(guide, GUIDE + ' is missing');
  const order = ['## 1. Sign in with your companion', '## 2. Link your repeater or room server', '## 3. Enter your station data',
    '## 4. Add a station photo', '## 5. Where your data shows up'];
  let at = -1;
  order.forEach((h) => { const i = guide.indexOf(h); assert.ok(i > at, 'out of order or missing: ' + h); at = i; });
});

test('1. sign-in: Bluetooth, USB and the code, with a link to the account page guide', () => {
  const s = section(guide, '1. Sign in with your companion');
  has(s, ['**Sign in with Bluetooth**', '**Sign in with USB**', 'code', 'Chrome', 'Safari', 'iPhone', 'owner-account.md#signing-in', '**This is me**']);
});

test('2. linking: one click by admin login, blank and default password refused, self-reported vs verified and the upgrade', () => {
  const s = section(guide, '2. Link your repeater or room server');
  has(s, ['**Link with Bluetooth or USB**', 'admin password', /blank password/i, '`password`', /refused/,
    '**Admin login (self-reported)**', /verified owner/i, '`set name`', '`advert`', /upgrade|becomes a verified/i,
    'owner-account.md#linking-your-nodes']);
});

test('3. station data: every field with its unit and range', () => {
  const s = section(guide, '3. Enter your station data');
  has(s, ['**Edit station data**', '**Save**', 'You own this node',
    'Antenna height', '0–100 m', 'Hardware', 'Antenna type', 'omni', 'yagi', 'panel',
    'Gain', '−5 to 20 dBi', 'Direction', '0–359°', 'Beamwidth', '10–180°',
    'TX power', '−9 to 37 dBm', 'Cable loss', '0–20 dB', 'Battery', 'Wh', '5000', 'Solar panel', '500 W',
    'Power', 'mains', 'solar', 'battery', 'Installation', 'roof', 'mast', 'indoor', 'portable',
    'Public contact', 'Contact for this site’s administrator']);
  // Each numeric field's table row names its own unit and range.
  [['Antenna height', '0–100 m'], ['Gain', '−5 to 20 dBi'], ['Direction', '0–359°'], ['Beamwidth', '10–180°'],
    ['TX power', '−9 to 37 dBm'], ['Cable loss', '0–20 dB'], ['Battery', '0.1–5000 Wh'], ['Solar panel', '0.1–500 W']]
    .forEach(([f, unit]) => {
      const row = s.split('\n').find((l) => l.startsWith('| ' + f + ' |'));
      assert.ok(row, 'no table row for ' + f);
      assert.ok(row.includes(unit), f + ' row lacks ' + unit + ': ' + row);
    });
});

test('3. station data: public vs owner-only, the change log, co-owners, objections, probation off by default', () => {
  const s = section(guide, '3. Enter your station data');
  has(s, ['**Change log**', /only the owners/i, 'Co-owner A', '**Object**', '30 days', /probation/i, /off unless/i,
    /never shown publicly/i, /waits for an administrator|waits for the administrator/i, '100']);
});

test('4. photo: requirements, downscale, metadata stripped, admin approval, limits', () => {
  const s = section(guide, '4. Add a station photo');
  has(s, ['JPEG', 'PNG', '8 MB', '16 megapixels', '2048 px', '1600 px', /location/i, /camera/i,
    /administrator/i, /checklist/i, 'three', '7 days', '**Photos of the installation**', '**Choose photo**', '**Upload photo**',
    /faces/i, /number plates/i, '**Keep the photos shown on this node’s page**',
    /location \(GPS\) and camera data are removed before anything is sent/, /without any camera data \(no location/,
    /administrator looks at every photo before it is shown/, /never happens automatically/]);
});

test('5. where it shows: Station block, predicted reach, terrain profile, Hardware and Power cut', () => {
  const s = section(guide, '5. Where your data shows up');
  has(s, ['**Station**', 'EIRP', '**Predicted reach**', "**Use the owner's values for this node**", '**(owner)**',
    /terrain profile/i, 'Path loss', '**Hardware**', '`#/analytics?tab=hardware`', '**Power cut**', '`#/analytics?tab=power`',
    'Independent', 'Rides through', 'Goes down']);
});

test('the guide has a public / owner-only overview', () => {
  const s = section(guide, 'Who sees what');
  has(s, ['Public', 'Owners', 'Administrator', 'Contact for this site’s administrator', 'Change log']);
});

// The labels of merged features that the guide quotes must exist in the
// shipped UI, so a rename shows up here.
test('quoted UI labels of merged features exist in public/', () => {
  const src = publicJs();
  ['Sign in with Bluetooth', 'Sign in with USB', 'Link with Bluetooth or USB', 'Admin login (self-reported)',
    'Use the owner\\\'s values for this node', 'Power cut', 'Path loss', 'Antenna and station (owner)',
    'Given by the node owner']
    .forEach((label) => assert.ok(src.includes(label), 'not in public/: ' + label));
  const tabs = read('public/analytics.js');
  assert.ok(tabs.includes('data-tab="hardware">Hardware<') && tabs.includes('data-tab="power">Power cut<'), 'the Analytics tab buttons are not Hardware and Power cut');
});

test('every image exists, every image in the folder is used, and each has alt text', () => {
  const used = [];
  const re = /!\[([^\]]*)\]\(([^)]+)\)/g;
  let m;
  for (const [file, md] of [[GUIDE, guide], [CHECKLIST, checklist]]) {
    while ((m = re.exec(md))) {
      assert.ok(m[1].trim().length >= 10, 'short alt text for ' + m[2]);
      const p = path.posix.join(path.posix.dirname(file), m[2]);
      assert.ok(exists(p), 'missing image ' + p);
      used.push(path.posix.normalize(p));
    }
  }
  assert.ok(used.length >= 10, 'only ' + used.length + ' screenshots');
  const all = fs.readdirSync(path.join(ROOT, IMG_DIR)).map((f) => IMG_DIR + '/' + f);
  all.forEach((f) => assert.ok(used.includes(f), 'unused image ' + f));
  assert.ok(used.some((u) => /-phone\.png$/.test(u)) && used.some((u) => /-desktop\.png$/.test(u)), 'needs phone and desktop shots');
});

test('every relative link resolves, anchors included', () => {
  const re = /\]\(([^)#\s]*\.md)?(#[^)\s]+)?\)/g;
  for (const [file, md] of [[GUIDE, guide], [CHECKLIST, checklist]]) {
    let m;
    while ((m = re.exec(md))) {
      if (!m[1] && !m[2]) continue;
      const target = m[1] ? path.posix.join(path.posix.dirname(file), m[1]) : file;
      assert.ok(exists(target), file + ': missing ' + target);
      if (m[2]) assert.ok(anchors(read(target)).has(m[2].slice(1)), file + ': no anchor ' + m[2] + ' in ' + target);
    }
  }
});

test('no internal infrastructure names, addresses or private links', () => {
  for (const [file, md] of [[GUIDE, guide], [CHECKLIST, checklist]]) {
    assert.ok(md, file + ' is missing');
    const bad = md.match(/meshview\.dk|\blab\.|\bstg\b|staging host|hetzner|lupine|proxmox|\bpve\b|minimax|openclaw|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|MeshViewLive|@[a-z0-9-]+\b(?!\.)/i);
    assert.ok(!bad, file + ' names ' + (bad && bad[0]));
  }
});

test('the checklist covers USB and Bluetooth linking, station data, the photo and the visitor view', () => {
  assert.ok(checklist, CHECKLIST + ' is missing');
  has(checklist, ['- [ ]', /link via USB/i, /not yet tested with real hardware/i, /link via Bluetooth/i, /tested OK/i,
    /blank password/i, /`password`/, /Edit station data/, /Change log/, /photo/i, /Approve/, /visitor/i, /signed out/i,
    /Power cut/, /Hardware/, /Predicted reach/, '375×560', 'owner-guide.md']);
  const photo = section(checklist, '4. Station photo');
  has(photo, ['Tick it and **Approve**', 'checklist box', '**Reject**', /no location or camera data/, /Known gap/]);
  const items = checklist.match(/^\s*- \[ \]/gm) || [];
  assert.ok(items.length >= 15, 'only ' + items.length + ' checklist items');
});

test('the owner account page points to the guide', () => {
  assert.ok(read('docs/user-guide/owner-account.md').includes('(owner-guide.md)'), 'owner-account.md does not link owner-guide.md');
});

test('test-all.sh runs this test', () => {
  assert.ok(/^run test-issue-1018-owner-guide-docs\.js$/m.test(read('test-all.sh')), 'not in test-all.sh');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
