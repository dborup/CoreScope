#!/usr/bin/env node
/**
 * #1986: fuzz the Channels picture path (public/channel-picture.js in front
 * of the vendored MCOimg decoder) and measure the worst time per picture.
 *
 *   node scripts/fuzz-channel-picture.js [count] [--browser] [--throttle N]
 *
 * Inputs: 70% mutated test pictures (1-6 random byte changes, a cut, a
 * repeat or an extension), 30% random bytes after a 0x13/0x14 head, every
 * one up to 167 payload bytes, sent through detect() as channel text. Then a
 * short search for slow inputs: the slowest are mutated again and kept when
 * slower. Without --browser it runs in Node (decode only); with it, in
 * Chromium (Playwright) with the CPU slowed N times (default 4) through the
 * DevTools protocol, decoding and painting each picture at its display size.
 * It reports the outcomes, the worst and 99.9th percentile time and the
 * slowest inputs, each timed again 5 times on its own (a slow first time
 * that does not come back is a stall of the run, not the input), and exits
 * 1 on a throw that escapes, a hang (one input over 2 s) or an input whose
 * own time is over 100 ms.
 *
 * Not run by CI (a minute or more); test-channel-picture.js runs a quick
 * 3,000-input version on every push.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const COUNT = Number(args.find((a) => /^\d+$/.test(a)) || 100000);
const BROWSER = args.includes('--browser');
const ti = args.indexOf('--throttle');
const THROTTLE = ti >= 0 ? Number(args[ti + 1]) : 4;
const SEARCH_ROUNDS = 5000;

const SEEDS = [
  '144c098f7721a2e7695b4477c2aa16ff70e1075ec6651ccaa01400', // im4, 16x16
  '1398123c6d8be84e58d5e21f2efcc0cbb88c43199402'            // im3, 16x16
];

// Crafted worst cases, built with MeshMonitor's own test builder
// (src/utils/mcoImage/v4/testBuilders.ts) at and just over CoreScope's
// limits (V4_LIMITS): figures from a colour run, a figure explosion through
// nested groups, path points through nested groups, full-size raster
// layers, text up to the code-point limit. Each is timed 5 times.
const CRAFTED = [
  ["figures-1024", "im4:eLyy>k3fK&/CAA"],
  ["cover-fills-1024", "im4:AAq(HDZL|L=VMt_~AAA"], // 256x256, every figure a rectangle over the whole picture
  ["figures-1025", "im4:eLyy>k3fh=/CAA"],
  ["groups-2^20", "im4:eLc_T}F(Yndg2;l{Jsx>6$P9/]T}F(Yndg2;vYvZYA@QAAMAoIAAGAUEAADAKCC\"BAFBBtBAFBBtBAFBBtBAFBBtBAFBBtBAFBAAA"],
  ["groups-2^10", "im4:eLc_T}F(Yndg2;l{Jsx>#ZOiAAYA@QAAMAoIAAGAUEAADAKCC\"BAAA"],
  ["path-3840", "im4:eLc_T}F(Yndg1egaRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfA)CA`Bv(CA`Bv(CA`BAAA"],
  ["path-7680", "im4:eLc_T}F(Yndg2;702z.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.H2PRfi!&iq*]w.HB!AAsA{eAAWArPAALA(HAAA"],
  ["raster-1x65536", "im4:[Cc_MDz(|sIAA"],
  ["raster-2x65536", "im4:[Cc_MDz(|s3(ZGJt_~QAA"],
  ["raster-8-small", "im4:[Cc_MDz(|s3(ZGJt_~RtzMS\"_~RtzMS\"_~RtzMS\"_~RtzMS\"_~RtzMS\"_~RtzMS\"_~QAA"],
  ["text-500cp", "im4:eLc_34]\"gz)_ZV*+,Vq`aH6}esksMuV|HiZEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWAA"],
  ["text-520cp", "im4:eLc_34]\"gz)_ZV*+,Vq`aH6}esksMuV|HiZEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAxWUEgAA"],
];

// The whole run as one function, so Node and the page run the same code.
function fuzz(CP, M, count, rounds, seedsHex, now, paintFn, crafted) {
  let rng = 19860;
  const rand = (n) => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng % n; };
  const seeds = seedsHex.map((h) => { const b = []; for (let i = 0; i < h.length; i += 2) b.push(parseInt(h.substr(i, 2), 16)); return b; });
  const outcomes = {};
  const times = [];
  let slow = []; // [ms, bytes]
  let escaped = 0;
  function textOf(b) { return b[0] === 0x14 ? 'im4:' + CP.base91Encode(b.slice(1)) : 'im' + (b[0] & 15) + ':' + CP.base91Encode(b); }
  function mutate(src) {
    let b = src.slice();
    const op = rand(5);
    if (op <= 1) { for (let k = 0, n = 1 + rand(6); k < n; k++) b[1 + rand(b.length - 1)] = rand(256); }
    else if (op === 2) b = b.slice(0, 2 + rand(b.length - 1));
    else if (op === 3) { while (b.length < 167 && rand(4)) b = b.concat(b.slice(1, 1 + rand(b.length))); b = b.slice(0, 167); }
    else { for (let k = 0, n = 1 + rand(40); k < n && b.length < 167; k++) b.push(rand(256)); }
    return b;
  }
  function one(b) {
    const info = CP.detect(textOf(b));
    const t0 = now();
    let out;
    try {
      if (!info) out = 'not a picture text';
      else if (!info.supported) out = 'unsupported';
      else {
        const pic = CP.decodeWith(M, info);
        if (paintFn) paintFn(pic);
        out = 'drawn';
      }
    } catch (e) {
      out = (e && e.name ? e.name : 'Error') + (e && /size limit|not decodable/.test(e.message) ? ' (our limit)' : '');
      if (!(e && typeof e.message === 'string')) escaped++; // an Error from either realm
    }
    const ms = now() - t0;
    outcomes[out] = (outcomes[out] || 0) + 1;
    times.push(ms);
    return ms;
  }
  function keep(ms, b) {
    if (slow.length < 20 || ms > slow[slow.length - 1][0]) {
      slow.push([ms, b]);
      slow.sort((x, y) => y[0] - x[0]);
      slow = slow.slice(0, 20);
    }
  }
  const craftedOut = crafted.map(([name, text]) => {
    const t = [];
    let out = '';
    for (let k = 0; k < 5; k++) {
      const t0 = now();
      try {
        const info = CP.detect(text);
        if (!info) out = 'not a picture text';
        else { const pic = CP.decodeWith(M, info); if (paintFn) paintFn(pic); out = 'drawn ' + pic.width + 'x' + pic.height; }
      } catch (e) { out = (e && e.name) + ': ' + (e && e.message); }
      t.push(now() - t0);
    }
    const first = t[0];
    t.sort((x, y) => x - y);
    return { name, bytes: (CP.detect(text) || {}).bytes, out, first, median: t[2], worst: t[4] };
  });
  for (let i = 0; i < count; i++) {
    let b;
    if (i % 10 < 7) b = mutate(seeds[i % seeds.length]);
    else { b = [rand(2) ? 0x13 : 0x14]; for (let j = 0, n = 1 + rand(166); j < n; j++) b.push(rand(256)); }
    keep(one(b), b);
  }
  for (let r = 0; r < rounds; r++) {
    const base = slow[rand(slow.length)][1];
    const b = mutate(base);
    keep(one(b), b);
  }
  // The slowest inputs again, each 5 times on its own: a slow first time
  // that does not come back is a stall of the run (garbage collection, the
  // GPU), not the input's cost.
  const retimed = slow.slice(0, 5).map((s) => {
    const t = [];
    for (let k = 0; k < 5; k++) t.push(one(s[1]));
    t.sort((x, y) => x - y);
    return { first: s[0], again: t };
  });
  times.length -= retimed.length * 5; // keep the run's own statistics
  const sorted = times.slice().sort((x, y) => x - y);
  const hex = (b) => b.map((x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
  return {
    inputs: times.length,
    outcomes,
    escaped,
    worstMs: sorted[sorted.length - 1],
    p999Ms: sorted[Math.floor(sorted.length * 0.999)],
    medianMs: sorted[Math.floor(sorted.length / 2)],
    totalMs: times.reduce((a, b) => a + b, 0),
    retimed,
    crafted: craftedOut,
    inputWorstMs: Math.max.apply(null, retimed.map((r) => r.again[2])),
    slowest: slow.slice(0, 3).map((s) => ({ ms: s[0], bytes: s[1].length, text: textOf(s[1]), hex: hex(s[1]) }))
  };
}

function read(f) { return fs.readFileSync(path.join(ROOT, f), 'utf8'); }
const SOURCES = ['public/channel-data.js', 'public/channel-picture.js', 'public/vendor/mcoimg-meshmonitor-46a0d4b/mcoimg-meshmonitor.global.js'];

function report(where, r) {
  console.log(`\n${where}: ${r.inputs} inputs in ${(r.totalMs / 1000).toFixed(1)} s`);
  for (const [k, v] of Object.entries(r.outcomes).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(7)}  ${k}`);
  console.log(`  per input: median ${r.medianMs.toFixed(3)} ms, 99.9% ${r.p999Ms.toFixed(2)} ms, worst ${r.worstMs.toFixed(2)} ms`);
  for (const s of r.slowest) console.log(`  slow: ${s.ms.toFixed(2)} ms, ${s.bytes} bytes, ${s.text.slice(0, 60)}${s.text.length > 60 ? '…' : ''}`);
  for (const t of r.retimed) console.log(`  slowest again: first ${t.first.toFixed(2)} ms, then ${t.again.map((x) => x.toFixed(2)).join(' / ')} ms`);
  console.log(`  worst input cost (median of 5 alone, of the 5 slowest): ${r.inputWorstMs.toFixed(2)} ms`);
  console.log('  crafted (5 runs each):');
  for (const c of r.crafted) console.log(`    ${c.name.padEnd(16)} ${String(c.bytes).padStart(4)} B  first ${c.first.toFixed(1)} ms, median ${c.median.toFixed(1)} ms, worst ${c.worst.toFixed(1)} ms  ${c.out.slice(0, 70)}`);
  const craftedWorst = Math.max.apply(null, r.crafted.map((c) => c.median));
  const bad = r.escaped > 0 || r.inputWorstMs > 100 || craftedWorst > 100 || r.worstMs > 2000;
  if (craftedWorst > 100) console.log('  FAIL: a crafted picture takes over 100 ms');
  if (r.escaped) console.log(`  FAIL: ${r.escaped} non-Error throws escaped`);
  if (r.inputWorstMs > 100) console.log('  FAIL: a picture takes over 100 ms');
  if (r.worstMs > 2000) console.log('  FAIL: one input took over 2 s (a hang)');
  return bad;
}

async function inBrowser() {
  const { chromium } = require(path.join(ROOT, 'node_modules', 'playwright'));
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ offline: true });
    const page = await ctx.newPage();
    await page.setContent('<!doctype html><body></body>');
    await page.evaluate(() => { window.MC_CHANNEL_PICTURES = true; });
    for (const f of SOURCES) await page.addScriptTag({ content: read(f) });
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
    const r = await page.evaluate(([src, count, rounds, seeds, crafted]) => {
      const fuzzFn = (0, eval)('(' + src + ')'); // the same function as in Node
      const CP = window.ChannelPicture;
      const canvas = document.createElement('canvas');
      const paint = (pic) => {
        const s = CP.displaySize(pic.width, pic.height);
        canvas.width = s.width; canvas.height = s.height;
        pic.paint(canvas.getContext('2d'), s.width, s.height, 'sans-serif');
        canvas.getContext('2d').getImageData(0, 0, 1, 1); // wait for the drawing
      };
      return fuzzFn(CP, window.MCOImgMeshMonitor, count, rounds, seeds, () => performance.now(), paint, crafted);
    }, [fuzz.toString(), COUNT, SEARCH_ROUNDS, SEEDS, CRAFTED]);
    return r;
  } finally {
    await browser.close();
  }
}

(async () => {
  let bad;
  if (BROWSER) {
    bad = report(`Chromium, CPU slowed ${THROTTLE}x, decode + paint`, await inBrowser());
  } else {
    const sb = { console, TextDecoder, MC_CHANNEL_PICTURES: true }; // TextDecoder: the decoder reads text in drawings with it
    sb.window = sb; sb.globalThis = sb;
    vm.createContext(sb);
    for (const f of SOURCES) vm.runInContext(read(f), sb, { filename: f });
    const r = fuzz(sb.ChannelPicture, sb.MCOImgMeshMonitor, COUNT, SEARCH_ROUNDS, SEEDS, () => Number(process.hrtime.bigint()) / 1e6, null, CRAFTED);
    bad = report('Node, decode only', r);
  }
  process.exit(bad ? 1 : 0);
})();
