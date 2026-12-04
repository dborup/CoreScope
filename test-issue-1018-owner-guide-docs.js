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
    'Gain', '−5 to 20 dBi', 'Direction the antenna points', '0–359°', 'Beamwidth', '10–180°',
    'TX power at the antenna port', '−9 to 37 dBm', 'Cable and connector loss', '0–20 dB', 'Battery capacity', 'Wh', '5000', 'Solar panel', '500 W',
    'Power', 'mains', 'solar', 'battery', 'Installation', 'roof', 'mast', 'indoor', 'portable',
    'Public contact', 'Contact for this site’s administrator']);
  // Each numeric field's table row names its own unit and range.
  [['Antenna height', '0–100 m'], ['Gain', '−5 to 20 dBi'], ['Direction the antenna points', '0–359°'], ['Beamwidth', '10–180°'],
    ['TX power at the antenna port', '−9 to 37 dBm'], ['Cable and connector loss', '0–20 dB'], ['Battery capacity', '0.1–5000 Wh'], ['Solar panel', '0.1–500 W']]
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

// F1 (review PR#1109, owner decision #1018 2026-12-03): only photos wait for
// an administrator. The public contact and a hand-typed hardware model are
// used at once.
test('3. station data: the public contact and a typed hardware model are used at once (only photos wait)', () => {
  const s = section(guide, '3. Enter your station data');
  assert.ok(/Used at once:\*\* everything you save, the public contact and a hardware model typed in by hand included/.test(s), 'no "used at once" line naming the contact and the model');
  assert.ok(/Waits for an administrator:\*\* only station photos/.test(s), 'no "only station photos wait" line');
  assert.ok(!/(public contact|hardware model)[^.\n]*(waits|waiting|checked by an administrator|after review)/i.test(s), '§3 says the public contact or the hardware model waits for review');
  assert.ok(!/waits? for an administrator:\*\* a new public contact/i.test(s), 'the old waiting rule is still there');
  const all = section(guide, 'Who sees what') + section(guide, 'If something does not work');
  assert.ok(!/yes, after review/.test(all), 'the overview still says the public contact comes after review');
  assert.ok(/\| Public contact \| yes \| yes \| yes \|/.test(all), 'the public contact row is not yes/yes/yes');
  assert.ok(/probation/i.test(section(guide, 'If something does not work')), 'troubleshooting does not name probation');
  assert.ok(!/it waits for the administrator\. The change log says so/.test(guide), 'the old troubleshooting line is back');
});

test('3. station data: Object is for a verified owner, and a node without a position offers Remove my station data (F7, F8)', () => {
  const s = section(guide, '3. Enter your station data');
  assert.ok(/If you are a verified owner, were there first/.test(s), 'Object is not limited to verified owners');
  assert.ok(!/If you were an owner first/.test(s), 'the old Object wording is back');
  assert.ok(s.includes('**Remove my station data**'), 'no Remove my station data');
  assert.ok(/node sends no position[^\n]*Remove my station data/.test(section(guide, 'If something does not work')), 'troubleshooting lacks the no-position case');
});

test('3. station data: the field table uses the form labels (F11)', () => {
  const s = section(guide, '3. Enter your station data');
  ['TX power at the antenna port', 'Cable and connector loss', 'Direction the antenna points', 'Battery capacity']
    .forEach((f) => assert.ok(s.split('\n').some((l) => l.startsWith('| ' + f + ' |')), 'no table row named ' + f));
});

test('4. photo: shipped UI, the photo follows Save through the link, replace rules (F3, F4, F9, F10)', () => {
  const s = section(guide, '4. Add a station photo');
  assert.ok(!/arrive with the next release|in advance/i.test(s), '§4 still says the photo UI is not shipped');
  assert.ok(!/does not offer the photo part|Saving through your link \(step 3\)/.test(s), 'the stale known gap is still in §4');
  assert.ok(/After \*\*Save\*\* with \*\*Set the details\*\* \(step 3\), \*\*Photos of the installation\*\* appears under \*\*Saved\.\*\*/.test(s), 'no photo-after-Save line');
  assert.ok(/replaces the photo still waiting for review on this node, also one a co-owner sent/.test(s), 'F9 wording missing');
  assert.ok(/shows only when the node has photos, and is ticked by default/.test(s), 'F10 wording missing');
});

test('4. photo: the code path needs the claim approved first (F5)', () => {
  assert.ok(/Code path:[^\n]*under \*\*To review\*\* first[^\n]*only then can the photo be approved/.test(checklist), 'checklist lacks the code-path approval item');
  assert.ok(!/Known gap/.test(checklist), 'the checklist still names the closed known gap');
  assert.ok(/After \*\*Save\*\* with details through the link, \*\*Photos of the installation\*\* shows under \*\*Saved\.\*\*/.test(checklist), 'checklist lacks the photo-after-Save item');
});

test('who sees what: owner totals count every link, the owner list needs consent, and the Owners tab exists (F6, F13)', () => {
  const s = section(guide, 'Who sees what');
  const row = s.split('\n').find((l) => l.startsWith('| Who the owners are'));
  assert.ok(row, 'no "Who the owners are" row');
  assert.ok(/Anonymous totals/.test(row) && /only if a verified owner opted in/.test(row), 'F6 row wording missing: ' + row);
  assert.ok(/public owner list/i.test(guide) && guide.includes('Show me as an owner of this node publicly'), 'the owner-list opt-in is not explained');
  assert.ok(/your newest public contact saved through a link becomes your name/.test(guide), 'the owner-list name rule is missing');
  assert.ok(guide.includes('`#/analytics?tab=owners`') && /Three Analytics tabs/.test(guide) && !/Two Analytics tabs/.test(guide), 'the Owners tab is not covered');
  assert.ok(read('public/analytics.js').includes('data-tab="owners"'), 'public/analytics.js has no Owners tab');
});

test('the checklist: wording fixes (F1, F12, F14)', () => {
  assert.ok(/shows every value at once, the public contact included/.test(checklist), 'checklist :34 is stale');
  assert.ok(!/waiting for the administrator\./.test(section(checklist, '3. Station data').split('\n').filter((l) => /public contact/.test(l)).join('\n')), 'checklist still has the public contact waiting');
  assert.ok(!/approves the public contact/i.test(checklist), 'the checklist still has the public-contact approval step');
  assert.ok(/With probation on \(`probationHours`\)[^\n]*Waiting for the administrator/.test(section(checklist, '3. Station data')), 'checklist lacks the probation item');
  assert.ok(/\*\*Object\*\* from the first \(verified\) account/.test(checklist), 'F7 checklist wording missing');
  assert.ok(/no \*\*You own this node\*\* form and no \*\*Change log\*\*/.test(checklist), 'F12 wording missing');
  assert.ok(/In a phone-sized window \(375×560\) or on a real phone/.test(checklist), 'F14 wording missing');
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
    'Given by the node owner', 'Edit station data', 'You own this node', 'Change log', 'Get one code', 'Link over ',
    'Remove my station data', 'Waiting for the administrator', 'Own this node',
    // the photo UI (#1102, merged)
    'Photos of the installation', 'Choose photo', 'Upload photo', 'Add another photo', 'Confirmed by the owner',
    ' shown on this node’s page',
    // the form labels the guide's field table uses
    'TX power at the antenna port', 'Cable and connector loss', 'Direction the antenna points', 'Battery capacity',
    'Show me as an owner of this node publicly']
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
  has(photo, ['Tick it and **Approve**', 'checklist box', '**Reject**', /no location or camera data/]);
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
