/**
 * Docs check (#1397): the Packets guide's "Score and link margin" section,
 * its filter bar examples and the links to it.
 *
 * - Every filter in the section (inline code and fenced lines), the filter
 *   bar's example block and the FAQ's node filter compile with the real
 *   public/packet-filter.js, and the ones the guide explains match what it
 *   says they match.
 * - The SNR threshold table the guide quotes is internal/lora's (and the
 *   firmware's, when firmware/ is cloned next to this file).
 * - The weak-to-strong table and the length-penalty example are recomputed
 *   with packetScoreInt (RadioLibWrappers.cpp), in float and in double; the
 *   formula is first checked against internal/lora's own test cases. The
 *   margin column is formatted by the real public/link-margin.js.
 * - The facts the "look out for" list rests on are pinned in the code: the
 *   grouped row has no score, its SNR comes from the longest-path
 *   observation, meshcore-ha's score is hidden, SF8 is the default.
 * - The links from faq.md and owner-guide.md resolve.
 *
 * What this test does NOT guard: the advice prose (what to use the numbers
 * for, the noise example). It is checked by hand.
 *
 * Usage: node test-issue-1397-score-margin-docs.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { brokenLinks } = require('./test-docs-links');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const PACKETS = 'docs/user-guide/packets.md';
const FAQ = 'docs/user-guide/faq.md';
const OWNER = 'docs/user-guide/owner-guide.md';

// section returns the "<hashes> <title>" section of the file f, up to the
// next heading of the same level or higher.
function section(f, title, level) {
  const h = '#'.repeat(level || 2) + ' ';
  const md = read(f);
  const at = md.indexOf('\n' + h + title + '\n');
  assert.ok(at >= 0, f + ' has no "' + h + title + '" section');
  const rest = md.slice(at + 1);
  const next = new RegExp('\\n#{1,' + (level || 2) + '} ').exec(rest.slice(1));
  return next ? rest.slice(0, next.index + 1) : rest;
}

// filters returns every fenced line and every inline code span of md.
function filters(md) {
  const out = [];
  const noFences = md.replace(/^```[^\n]*\n([\s\S]*?)^```$/gm, (_, body) => {
    body.split('\n').map((l) => l.trim()).filter(Boolean).forEach((l) => out.push(l));
    return '';
  });
  noFences.replace(/`([^`\n]+)`/g, (_, c) => { out.push(c); return ''; });
  return out;
}

// The real modules, loaded as index.html loads them.
const ctx = { window: {}, console };
vm.createContext(ctx);
['payload-labels.js', 'link-margin.js', 'packet-filter.js'].forEach((f) => vm.runInContext(read('public/' + f), ctx));
const PF = ctx.window.PacketFilter;
const LM = ctx.window.LinkMargin;

// The firmware's threshold table, from internal/lora.
const loraGo = read('internal/lora/score.go');
const THR = JSON.parse('[' + /var snrThreshold = \[\.\.\.\]float64\{([^}]*)\}/.exec(loraGo)[1] + ']');
const thrOf = (sf) => THR[sf - 7];
LM.configure({ sf: 8, snrThresholdDb: thrOf(8) });

// packetScoreInt (RadioLibWrappers.cpp), reported as (int)(score * 1000)
// (Dispatcher.cpp). f32 follows the firmware's float variables; without it
// the same sums in double.
function score1000(snr, sf, len, f32) {
  const f = f32 ? Math.fround : (x) => x;
  if (sf < 7) return 0;
  const s = f(snr), t = f(thrOf(sf));
  if (s < t) return 0;
  const sc = f(Math.max(0, Math.min(1, ((s - t) / 10.0) * (1 - len / 256.0))));
  return Math.trunc(f(sc * 1000));
}

const SECTION = section(PACKETS, 'Score and link margin');

console.log('\n📄 #1397 — the score and link margin guide\n');

test('the score formula here reproduces internal/lora\'s firmware cases', () => {
  const cases = [...read('internal/lora/score_test.go').matchAll(/\{(-?[\d.]+), (\d+), (\d+), (-?[\d.]+)\},/g)];
  assert.ok(cases.length >= 6, 'only ' + cases.length + ' cases found');
  cases.forEach(([, snr, sf, len, want]) => {
    const got = score1000(Number(snr), Number(sf), Number(len), false);
    assert.strictEqual(got, Math.trunc(Number(want) * 1000), 'snr ' + snr + ' sf ' + sf + ' len ' + len);
  });
});

test('the guide quotes the threshold table (' + THR.join(', ') + ' dB for SF7..SF12)', () => {
  assert.strictEqual(THR.length, 6);
  for (let i = 1; i < THR.length; i++) assert.strictEqual(THR[i] - THR[i - 1], -2.5, 'step SF' + (i + 6) + '→SF' + (i + 7));
  [
    'it is ' + thrOf(8) + ' dB at SF8, ' + thrOf(7) + ' dB at SF7 and 2.5 dB lower for each SF step up to ' + thrOf(12) + ' dB at SF12',
  ].forEach((k) => assert.ok(SECTION.includes(k), 'missing ' + JSON.stringify(k)));
  const fw = path.join(__dirname, 'firmware/src/helpers/radiolib/RadioLibWrappers.cpp');
  if (fs.existsSync(fw)) {
    const body = /static float snr_threshold\[\] = \{([\s\S]*?)\};/.exec(fs.readFileSync(fw, 'utf8'))[1];
    assert.deepStrictEqual(body.replace(/\/\/[^\n]*/g, '').split(',').map(Number), THR, 'firmware snr_threshold');
  } else {
    console.log('     (firmware/ not cloned here: compared with internal/lora only)');
  }
});

test('the worked examples in "What they are" add up', () => {
  const m = /an SNR of (-?\d+) dB has a margin of \+(\d+) dB/.exec(SECTION);
  assert.ok(m, 'no margin example');
  assert.strictEqual(LM.marginForSnr(Number(m[1])), Number(m[2]));
  const p = /an SNR of (-?\d+) dB \(a margin of \+(\d+) dB\): a (\d+)-byte packet gets a score of (\d+), a (\d+)-byte packet only (\d+)\./.exec(SECTION);
  assert.ok(p, 'no length-penalty example');
  const [, snr, margin, l1, s1, l2, s2] = p.map(Number);
  assert.strictEqual(LM.marginForSnr(snr), margin);
  [[l1, s1], [l2, s2]].forEach(([len, want]) => {
    assert.strictEqual(score1000(snr, 8, len, true), want, len + ' bytes, float');
    assert.strictEqual(score1000(snr, 8, len, false), want, len + ' bytes, double');
  });
  assert.ok(SECTION.includes('margin ÷ 10 × (1 − length ÷ 256), times 1000'), 'the formula sentence changed');
  assert.ok(loraGo.includes('clamp((snr - snr_threshold[sf - 7]) / 10 x (1 - len / 256), 0, 1)'), 'internal/lora formula comment changed');
});

test('the weak-to-strong table is the firmware formula', () => {
  const at = /for a (\d+)-byte packet at SF(\d+):/.exec(SECTION);
  assert.ok(at, 'no "for a N-byte packet at SFn:" sentence');
  const len = Number(at[1]), sf = Number(at[2]);
  assert.strictEqual(sf, 8, 'LM is configured for SF8');
  const rows = [...SECTION.matchAll(/^\| (-?\d+(?:\.\d+)?) dB \| ([^|]+) \| (\d+) \| [^|]+ \|$/gm)];
  assert.ok(rows.length >= 6, 'only ' + rows.length + ' rows');
  let last = -Infinity;
  rows.forEach(([, snrS, marginCell, scoreS]) => {
    const snr = Number(snrS);
    assert.ok(snr > last, 'rows not from weak to strong at ' + snr);
    last = snr;
    assert.strictEqual(marginCell.trim(), LM.formatMargin(LM.marginDb(snr, thrOf(sf))), 'margin at ' + snr + ' dB');
    assert.strictEqual(Number(scoreS), score1000(snr, sf, len, true), 'score at ' + snr + ' dB (float)');
    assert.strictEqual(Number(scoreS), score1000(snr, sf, len, false), 'score at ' + snr + ' dB (double)');
  });
  assert.strictEqual(Number(rows[rows.length - 1][3]), 1000, 'the strongest row shows the stop at 1000');
});

test('the rules of thumb are marked as this guide\'s own', () => {
  ['under 3 dB fragile, over 10 dB comfortable', "are this guide's own rules of thumb. They are not MeshCore's."]
    .forEach((k) => assert.ok(SECTION.includes(k), 'missing ' + JSON.stringify(k)));
});

test('every filter in the section, the filter bar and the FAQ compiles with packet-filter.js', () => {
  const bar = /### Wireshark-style filter bar\n[\s\S]*?```\n([\s\S]*?)\n```/.exec(read(PACKETS));
  assert.ok(bar, 'no filter bar example block');
  const faq6 = section(FAQ, '6. How do I filter packets by a specific node?');
  const all = filters(SECTION).concat(bar[1].split('\n'), filters(faq6));
  assert.ok(all.length >= 9, 'only ' + all.length + ' filters found');
  all.forEach((e) => assert.strictEqual(PF.compile(e).error, null, JSON.stringify(e)));
  assert.ok(bar[1].split('\n').some((l) => /^margin\b/.test(l)), 'the filter bar block does not mention margin');
});

test('the explained filters match what the guide says', () => {
  // The filters below are the ones the guide shows, with the words around
  // them, so neither can change alone.
  const packets = read(PACKETS);
  assert.ok(packets.includes('```\ntype == ADVERT && snr > 5 && hops < 3\npayload.name contains "MyNode" && iata == "SJC"\nmargin < 3\n```'), 'the filter bar block changed');
  ['an SNR (signal-to-noise ratio) over 5 dB after fewer than 3 hops', 'name contains "MyNode", heard by an observer in the SJC region', 'a link margin under 3 dB: see']
    .forEach((k) => assert.ok(packets.includes(k), 'missing ' + JSON.stringify(k)));
  ['`margin < 3` shows the packets heard with less than 3 dB to spare', '`margin < 3 && observer == "MyObserver"`', '`margin >= 10` shows the comfortable ones', '`observer == "MyObserver" && type == ADVERT`']
    .forEach((k) => assert.ok(SECTION.includes(k), 'missing ' + JSON.stringify(k)));
  const link = /#\/packets\?filter=([^`]+)`/.exec(packets);
  assert.ok(link, 'no filter link for phones');
  assert.strictEqual(decodeURIComponent(link[1]), 'margin < 3');
  const advert = (o) => Object.assign({ payload_type: 4, route_type: 1, path_json: '["a1"]' }, o);
  const t = (e, pkt) => PF.compile(e).filter(pkt);
  // Filter bar.
  assert.ok(t('type == ADVERT && snr > 5 && hops < 3', advert({ snr: 6 })));
  assert.ok(!t('type == ADVERT && snr > 5 && hops < 3', advert({ snr: 6, path_json: '["a","b","c"]' })));
  const named = advert({ decoded_json: JSON.stringify({ name: 'MyNode 2' }), observer_iata: 'SJC' });
  assert.ok(t('payload.name contains "MyNode" && iata == "SJC"', named));
  assert.ok(!t('payload.name contains "MyNode" && iata == "SJC"', Object.assign({}, named, { observer_iata: 'SFO' })));
  assert.ok(t('payload.name == "NodeName"', advert({ decoded_json: JSON.stringify({ name: 'NodeName' }) })), 'FAQ 6');
  // Margin, at SF8.
  assert.ok(t('margin < 3', { snr: -8 }) && !t('margin < 3', { snr: -5 }));
  assert.ok(t('margin >= 10', { snr: 0 }) && !t('margin >= 10', { snr: -1 }));
  assert.ok(!t('margin < 3', { snr: null }), 'no SNR, no margin');
  assert.ok(t('margin < 3 && observer == "MyObserver"', { snr: -8, observer_name: 'MyObserver' }));
  assert.ok(t('observer == "MyObserver" && type == ADVERT', advert({ observer_name: 'MyObserver' })));
  // A row without a score matches no score filter: the list goes empty.
  assert.ok(!t('score > 500', { snr: 5 }));
});

test('grouped view: the guide says which filters test one observation only', () => {
  const packets = read(PACKETS);
  assert.ok(packets.includes('**Turn off Group by Hash when you filter on the observer, the signal or the path** (`observer`, `iata`, `snr`, `rssi`, `margin`, `hops`, `path`).'), 'no warning at the filter bar');
  assert.ok(SECTION.includes('Turn off **Group by Hash** first'), 'no warning before the advice');
  assert.ok(!/\*\*Ungroup\*\*/.test(packets), 'there is no Ungroup button');
  assert.ok(packets.includes('On a phone the filter bar is hidden.'), 'no phone note');
  assert.ok(!/^- \*\*(SNR|RSSI|From|Hops)\*\*/m.test(section(PACKETS, 'What each row shows')), 'the list has no such column');
  const js = read('public/packets.js');
  assert.ok(/id="fGroup"[^>]*>Group by Hash<\/button>/.test(js), 'the Group by Hash button was renamed');
  assert.ok(js.includes('placeholder="Node name…"') && read(FAQ).includes('**Node name…**'), 'FAQ 6: the Node name box');
  assert.ok(/get\('filter'\)/.test(js), 'the packets page no longer reads ?filter=');
  assert.ok(/#pktLeft \.pkt-filter-expr\s*\{\s*display:\s*none !important/.test(read('public/style.css')), 'the filter bar is no longer hidden on a phone: update the guide');
});

test('the code backs the "where from" and "look out for" claims', () => {
  const types = read('cmd/server/types.go');
  const grouped = /type GroupedPacketResp struct \{([\s\S]*?)\n\}/.exec(types)[1];
  assert.ok(/SNR\s/.test(grouped) && !/Score/.test(grouped), 'a grouped list row now has a score: update the guide');
  assert.ok(read('public/packet-filter.js').includes('list rows have none yet'), 'the score field help no longer says list rows have none');
  const storeGo = read('cmd/server/store.go');
  const pick = /func pickBestObservation\(tx \*StoreTx\) \{([\s\S]*?)\n\}/.exec(storeGo)[1];
  const outranks = /func outranksHeader\([^)]*\) bool \{([\s\S]*?)\n\}/.exec(storeGo); // #1520: the rule moved here
  assert.ok(/best := bestObservation\(tx\.Observations\)/.test(pick) && /tx\.SNR = best\.SNR/.test(pick) &&
    outranks && /return aLen > bLen \|\|/.test(outranks[1]), 'the grouped row no longer takes the longest-path observation\'s SNR');
  assert.ok(read('cmd/server/observation_score_filter.go').includes('const constantScoreClientPrefix = "meshcore-dev/meshcore-ha"'), 'meshcore-ha score handling changed');
  assert.ok(/const DefaultSF = 8\b/.test(loraGo), 'the default SF is no longer 8');
  assert.ok(/SF:\s+lora\.DefaultSF,/.test(read('cmd/server/relay_airtime_share.go')), 'the default preset no longer uses lora.DefaultSF');
  assert.ok(/LR1110, LR1121,\s*\/\/ LR2021[\s\S]*?as if at SF10/.test(loraGo), 'internal/lora no longer notes the LR11x0 SF10 scoring');
  assert.ok(read(PACKETS).includes('at first the one with the longest path'), 'the guide no longer says which observation a grouped row shows');
  ['SF8 if none is set', 'LR1110, LR1121 or LR2021', 'as if the network ran at SF10', 'meshcore-ha sends 1000 for every packet']
    .forEach((k) => assert.ok(SECTION.includes(k), 'missing ' + JSON.stringify(k)));
});

test('the UI labels the guide quotes exist in public/packets.js', () => {
  const js = read('public/packets.js');
  ['">Score / margin</dt>', '<th title="Firmware packet score, 0-1000">Score</th>', '">Margin</th>', 'data-col="margin"']
    .forEach((k) => assert.ok(js.includes(k), 'public/packets.js no longer has ' + k));
  assert.ok(/return '—';[\s\S]*formatScore[\s\S]*'—'/.test(read('public/link-margin.js')), 'link-margin.js no longer shows "—"');
  ['**Score / margin**', '**Score** and a **Margin** column'].forEach((k) => assert.ok(SECTION.includes(k), 'missing ' + k));
});

test('faq.md and owner-guide.md link to the section; every link resolves', () => {
  const link = '(packets.md#score-and-link-margin)';
  const faq11 = section(FAQ, '11. What do score and margin mean?');
  assert.ok(faq11.includes(link), 'faq.md question 11 has no link');
  assert.ok(faq11.includes('(' + thrOf(8) + ' dB at SF8)'), 'faq.md question 11 quotes another SF8 threshold');
  const owner = section(OWNER, 'Observer score');
  const line = owner.split('\n').find((l) => l.includes(link));
  assert.ok(line, 'owner-guide.md Observer score has no link');
  assert.ok(line.includes('0–100 %') && line.includes('0–1000'), 'the owner guide line does not tell the two scores apart');
  const bad = [PACKETS, FAQ, OWNER].flatMap((f) => brokenLinks(f, read(f)));
  assert.ok(!bad.length, bad.join('; '));
});

test('test-all.sh runs this test', () => {
  assert.ok(/^run test-issue-1397-score-margin-docs\.js$/m.test(read('test-all.sh')), 'not in test-all.sh');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
