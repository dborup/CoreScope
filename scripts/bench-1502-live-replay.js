#!/usr/bin/env node
/* #1502 — what a Live jump back in time costs.
 *
 *   BASE_URL=http://127.0.0.1:17502 SERVER_PID=1234 node scripts/bench-1502-live-replay.js api
 *   BASE_URL=http://127.0.0.1:17502 node scripts/bench-1502-live-replay.js browser
 *
 * Local servers only: BASE_URL is required and must be a loopback address.
 *
 * api:     for jumps of 1, 6 and 24 hours, the request(s) the build sends to
 *          start the replay. Prints the answer size (JSON and gzip), the time
 *          to the last byte and, with SERVER_PID, the server's peak RSS while
 *          it answered (sampled every 50 ms). Start a fresh server per run
 *          for a clean peak; JUMPS=6 limits the run to one jump.
 * browser: opens Live at 1280x800 and at 375x560 with the CPU slowed 4x,
 *          then jumps back with the real controls, two ways:
 *            scrub  - pause, scrub to the time and play (vcrReplayFromTs)
 *            rewind - the Rewind button with that timeline scope (vcrRewind)
 *          Prints the time until the first packet group plays, the /api/packets
 *          bytes received until then, how long the main thread was blocked
 *          (gaps over 50 ms in a 10 ms heartbeat) from the jump until 3 s
 *          after the replay starts, and the JS heap.
 */
'use strict';
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const BASE = process.env.BASE_URL;
if (!BASE || !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) {
  console.error('BASE_URL must be a local server, e.g. http://127.0.0.1:17502');
  process.exit(2);
}
const JUMPS = (process.env.JUMPS || '1,6,24').split(',').map(Number);
const MB = (n) => (n / 1048576).toFixed(2);

function rssKB(pid) {
  try { return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) || 0; } catch (_) { return 0; }
}

async function timedGet(url, pid) {
  let peak = pid ? rssKB(pid) : 0;
  const base = peak;
  const timer = pid ? setInterval(() => { peak = Math.max(peak, rssKB(pid)); }, 50) : null;
  const t0 = Date.now();
  const res = await fetch(url);
  const buf = Buffer.from(await res.arrayBuffer());
  const ms = Date.now() - t0;
  if (timer) clearInterval(timer);
  if (pid) peak = Math.max(peak, rssKB(pid));
  let body = {};
  try { body = JSON.parse(buf.toString('utf8')); } catch (_) {}
  const pkts = body.packets || [];
  const obs = pkts.reduce((n, p) => n + ((p.observations && p.observations.length) || 0), 0);
  return { status: res.status, bytes: buf.length, gzip: zlib.gzipSync(buf).length, ms, packets: pkts.length, obs,
    truncated: !!body.truncated, rssBaseMB: base / 1024, rssPeakMB: peak / 1024 };
}

async function api() {
  const pid = process.env.SERVER_PID;
  const now = Date.now();
  console.log('| Jump | Request | Packets | Observations | JSON MB | gzip MB | ms | server RSS before → peak MB |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const h of JUMPS) {
    const since = encodeURIComponent(new Date(now - h * 3600e3).toISOString());
    const reqs = [
      ['first page (#1502)', `/api/packets?limit=50&grouped=false&expand=observations&since=${since}&order=asc&maxObservations=1000`],
      ['later page (#1502)', `/api/packets?limit=500&grouped=false&expand=observations&since=${since}&order=asc&afterId=${encodeURIComponent(process.env.AFTER_ID || "1")}&maxObservations=5000`],
      ['rewind, master (2,000 desc)', `/api/packets?limit=2000&grouped=false&expand=observations&since=${since}`],
      ['scrub, master (10,000 asc)', `/api/packets?limit=10000&grouped=false&expand=observations&since=${since}&order=asc`],
    ];
    for (const [label, path] of reqs) {
      const r = await timedGet(BASE + path, pid);
      console.log(`| ${h} h | ${label}${r.status !== 200 ? " (HTTP " + r.status + ")" : ""} | ${r.packets} | ${r.obs}${r.truncated ? ' (cut)' : ''} | ${MB(r.bytes)} | ${MB(r.gzip)} | ${r.ms} | ${pid ? r.rssBaseMB.toFixed(0) + ' → ' + r.rssPeakMB.toFixed(0) : '—'} |`);
    }
  }
}

async function browser() {
  const { chromium } = require('playwright');
  const b = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('| Viewport | Jump | Way | First group plays after (ms) | /api/packets bytes until then (MB) | Main thread blocked until +3 s: total / longest (ms) | JS heap after (MB) |');
  console.log('|---|---|---|---|---|---|---|');
  for (const vp of [{ w: 1280, h: 800, cpu: 1 }, { w: 375, h: 560, cpu: 4 }]) {
    for (const h of JUMPS) {
      for (const way of ['scrub', 'rewind']) {
        const ctx = await b.newContext({ viewport: { width: vp.w, height: vp.h }, isMobile: vp.w < 500, hasTouch: vp.w < 500 });
        const page = await ctx.newPage();
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Network.enable');
        let bytes = 0, counting = false;
        const urls = new Map();
        cdp.on('Network.requestWillBeSent', (e) => { if (/\/api\/packets\?/.test(e.request.url)) urls.set(e.requestId, e.request.url); });
        cdp.on('Network.loadingFinished', (e) => { if (counting && urls.has(e.requestId)) bytes += e.encodedDataLength; });
        await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window._liveVCR && document.getElementById('vcrRewindBtn'), null, { timeout: 60000 });
        await page.waitForTimeout(2500);
        if (vp.cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: vp.cpu });
        // Blocked time from a 10 ms heartbeat: every gap over 50 ms is the
        // main thread busy. (The Long Tasks API reports nothing in headless
        // Chromium here, not even a 200 ms busy loop.)
        await page.evaluate(() => {
          window.__gaps = [];
          let last = performance.now();
          (function hb() { const n = performance.now(); if (n - last > 50) window.__gaps.push([last, n - last]); last = n; setTimeout(hb, 10); })();
        });
        counting = true;
        const t = await page.evaluate(async ({ h, way }) => {
          const V = window._liveVCR();
          const t0 = performance.now();
          if (way === 'scrub') {
            window._liveVcrPause();
            V.scrubTs = Date.now() - h * 3600e3;
            document.getElementById('vcrPauseBtn').click();
          } else {
            V.timelineScope = h * 3600e3;
            document.getElementById('vcrRewindBtn').click();
          }
          return await new Promise((resolve) => {
            const until = t0 + 180000;
            (function poll() {
              const now = performance.now();
              if (V.mode === 'REPLAY' && V.playhead > 0) return resolve({ t0, start: now });
              if (now > until) return resolve({ t0, start: null });
              requestAnimationFrame(poll);
            })();
          });
        }, { h, way });
        const bytesAtStart = bytes;
        await page.waitForTimeout(3000);
        const r = await page.evaluate(({ t0, start }) => {
          const end = (start || performance.now()) + 3000;
          let total = 0, max = 0;
          for (const [s, d] of window.__gaps) if (s + d >= t0 && s <= end) { total += d - 10; max = Math.max(max, d - 10); }
          return { total, max, heap: performance.memory ? performance.memory.usedJSHeapSize : 0 };
        }, t);
        const startMs = t.start == null ? 'did not start in 180 s' : Math.round(t.start - t.t0);
        console.log(`| ${vp.w}x${vp.h}${vp.cpu > 1 ? ' CPU/' + vp.cpu : ''} | ${h} h | ${way} | ${startMs} | ${MB(bytesAtStart)} | ${Math.round(r.total)} / ${Math.round(r.max)} | ${MB(r.heap)} |`);
        await ctx.close();
      }
    }
  }
  await b.close();
}

(process.argv[2] === 'browser' ? browser() : api()).catch((e) => { console.error(e); process.exit(1); });
