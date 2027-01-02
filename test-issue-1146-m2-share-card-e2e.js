#!/usr/bin/env node
/**
 * E2E (#1146 M2): the station photo on the node share card, on a real Go
 * server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (CORESCOPE_MIGRATE_BIN; or E2E_FIXTURE_DB)
 * with share.nodes.enabled, antenna claims and station details on (photos
 * are on by default) and one repeater in nodeBlacklist. Before the server
 * starts, the copy gets what the ingestor writes after an advert proof and
 * an administrator's approval: an approved station-details claim with an
 * approved photo (a solid magenta 480x360 JPEG thumbnail under
 * station-photos/<id>/ next to the database) for repeater A and for the
 * hidden repeater C; repeater B has none. Nothing leaves the machine.
 *
 * Asserts:
 *   1. 375x560 touch phone, cold start, real taps: More → Nodes → search →
 *      tap repeater A's row → tap Copy URL hands out /p?node=<pkA>;
 *   2. that link opened cold at 375x560: the /p page source names a card
 *      URL as og:image; the card is 200 image/png, 1200x630 by its IHDR,
 *      and the photo panel's centre (996, 340) is the photo's magenta, not
 *      the card background (read at (1190, 340), right of the panel inside
 *      the safe margin); the panel's four 1 px edges are the frame;
 *   3. repeater B (no photo): its card has no photo panel: no 1 px frame on
 *      the panel rect 816..1175 x 160..519 (A's card has one, all four
 *      edges one colour), no fill (under 15 % of the rect is not card
 *      background: clause text of the full-width pre-M2 grid may cross it),
 *      no magenta;
 *   4. hidden repeater C (blacklisted, with an approved photo): /p?node=
 *      and its card.png are both 404.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1146-m2-share-card-e2e.js
 * Optional: E2E_PORT_BASE (default 13800) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; E2E_SHOTS=<dir> writes the
 * fetched photo card and a screenshot of the /p landing at 375x560;
 * CHROMIUM_PATH; CHROMIUM_REQUIRE=1 fails instead of skipping without
 * Chromium.
 */
'use strict';

const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { createProcessGroup, waitFor, logText } = require('./scripts/e2e-real-stack');

const SELF = 'test-issue-1146-m2-share-card-e2e.js';
const ROOT = __dirname;
const SHOTS = process.env.E2E_SHOTS || '';
const A = { pk: '988396af0ff369c2178a8c2a303661bf26193257136ed4452b6eadd9547011e9', name: 'KN6PLV-BrkOxfLA-Yebes', claim: 'c1a1e2e0f0f11461', photo: '1146a0a0a0a0a0a1' };
const B = { pk: '300ddc9e145dbe6cb4d6c2d93c74e9f862f5e247783f64ef89a4732e68dd473c', name: 'R5-D4 300D Rak' };
const C = { pk: 'f13bb9481d8949d5c62ad81d484810c01a2a2a79265c1ffb7cdea380739d083e', name: 'CLTR Repeater', claim: 'c1a1e2e0f0f11463', photo: '1146c0c0c0c0c0c3' };
const MAGENTA = [230, 30, 160];
// The photo panel (internal/nodecard/render.go photoPanel): x 816–1176,
// y 160–520 of the 1200x630 card.
const PANEL = { x0: 816, y0: 160, x1: 1176, y1: 520 };
const PANEL_CENTRE = [996, 340];
// Plain card background: right of the panel, inside the 24 px safe margin.
const BACKGROUND_AT = [1190, 340];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

function requiredFile(variable) {
  assert(process.env[variable], variable + ' is required; see the test header');
  const file = path.resolve(process.env[variable]);
  assert(fs.statSync(file).isFile(), file + ' must be a file');
  return file;
}

// freePort is the first port from E2E_PORT_BASE up that can be bound.
async function freePort() {
  const base = Number(process.env.E2E_PORT_BASE || 13800);
  for (let port = base; port < base + 200; port++) {
    const ok = await new Promise(resolve => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('no free port from ' + base);
}

// decodePng decodes an 8-bit, non-interlaced PNG of colour type 2, 3 or 6
// (what Go's image/png writes) into { width, height, px(x, y) → [r,g,b] }.
function decodePng(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'not a PNG');
  let off = 8, ihdr = null, plte = null;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], ctype: data[9], interlace: data[12] };
    else if (type === 'PLTE') plte = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  assert(ihdr && ihdr.depth === 8 && ihdr.interlace === 0 && [2, 3, 6].includes(ihdr.ctype), 'unsupported PNG ' + JSON.stringify(ihdr));
  const bpp = { 2: 3, 3: 1, 6: 4 }[ihdr.ctype];
  const stride = ihdr.width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(stride * ihdr.height);
  for (let y = 0; y < ihdr.height; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? out[dst + i - bpp] : 0;
      const b = y > 0 ? out[dst - stride + i] : 0;
      const c = i >= bpp && y > 0 ? out[dst - stride + i - bpp] : 0;
      let v;
      switch (f) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break; }
        default: throw new Error('bad PNG filter ' + f);
      }
      out[dst + i] = v & 0xff;
    }
  }
  return {
    width: ihdr.width, height: ihdr.height,
    px(x, y) {
      const i = y * stride + x * bpp;
      if (ihdr.ctype === 3) return [plte[out[i] * 3], plte[out[i] * 3 + 1], plte[out[i] * 3 + 2]];
      return [out[i], out[i + 1], out[i + 2]];
    },
  };
}

const same = (p, q) => p[0] === q[0] && p[1] === q[1] && p[2] === q[2];
// frameEdges: each 1 px edge of the photo panel's rect, as its colour
// when the whole edge is one colour, else null.
function frameEdges(png) {
  const line = (pts) => pts.every(p => same(png.px(...p), png.px(...pts[0]))) ? png.px(...pts[0]) : null;
  const xs = [], ys = [];
  for (let x = PANEL.x0; x < PANEL.x1; x++) xs.push(x);
  for (let y = PANEL.y0; y < PANEL.y1; y++) ys.push(y);
  return {
    top: line(xs.map(x => [x, PANEL.y0])), bottom: line(xs.map(x => [x, PANEL.y1 - 1])),
    left: line(ys.map(y => [PANEL.x0, y])), right: line(ys.map(y => [PANEL.x1 - 1, y])),
  };
}
const near = (p, q, tol) => Math.abs(p[0] - q[0]) <= tol && Math.abs(p[1] - q[1]) <= tol && Math.abs(p[2] - q[2]) <= tol;

function meta(html, key) {
  const re = new RegExp('<meta (?:property|name)="' + key.replace(/[.:]/g, '\\$&') + '" content="([^"<>]*)">', 'g');
  const all = [...html.matchAll(re)];
  assert.equal(all.length, 1, 'exactly one ' + key + ' tag');
  return all[0][1].replace(/&amp;/g, '&');
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const migrateBin = requiredFile('CORESCOPE_MIGRATE_BIN');
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(SELF + ': FAIL — Chromium required: ' + err.message); process.exit(1); }
    console.log(SELF + ': SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1146-m2-'));
  const procs = createProcessGroup(dir); // sets CORESCOPE_INGESTOR_STATS inside dir
  const contexts = [];
  try {
    // ── The fixture copy, migrated and seeded before the server starts ───
    const db = path.join(dir, 'fixture.db');
    fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
    execFileSync(migrateBin, ['-db', db], { stdio: 'pipe' });
    const sql = (s) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, s], { encoding: 'utf8' }).trim();

    // A solid magenta 480x360 JPEG (the thumbnail bound is 480 px).
    const mk = await browser.newPage();
    const jpegB64 = await mk.evaluate((rgb) => {
      const c = document.createElement('canvas');
      c.width = 480; c.height = 360;
      const g = c.getContext('2d');
      g.fillStyle = 'rgb(' + rgb.join(',') + ')';
      g.fillRect(0, 0, 480, 360);
      return c.toDataURL('image/jpeg', 0.95).split(',')[1];
    }, MAGENTA);
    await mk.close();
    const jpeg = Buffer.from(jpegB64, 'base64');
    const sha = crypto.createHash('sha256').update(jpeg).digest('hex');
    const now = Date.now();
    for (const n of [A, C]) {
      const [lat, lon] = sql(`SELECT lat, lon FROM nodes WHERE public_key = '${n.pk}'`).split('|').map(Number);
      assert(Number.isFinite(lat) && lat !== 0, n.name + ' has no position in the fixture');
      // An approved claim whose station details are in force, proven at the
      // node's position: what the ingestor writes after the advert proof and
      // an administrator's approval; then the approved photo and its files.
      sql(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, proven_at, proof_lat, proof_lon,
             reviewed_at, approved_by, details_op, details_in_force, antenna_type, installation)
           VALUES ('${n.claim}', '${n.pk}', 'ABC234', 'approved', ${now - 60000}, ${now + 86400000}, ${now - 30000}, ${lat}, ${lon},
             ${now - 20000}, 'admin', 'set', 1, 'omni', 'mast')`);
      sql(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at)
           VALUES ('${n.photo}', '${n.claim}', '${n.pk}', 'approved', '${sha}', '${sha}', ${jpeg.length}, 480, 360, ${now - 15000}, ${now - 10000})`);
      const pdir = path.join(dir, 'station-photos', n.photo);
      fs.mkdirSync(pdir, { recursive: true });
      fs.writeFileSync(path.join(pdir, 'full.jpg'), jpeg);
      fs.writeFileSync(path.join(pdir, 'thumb.jpg'), jpeg);
    }
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      mqtt: { brokers: [] },
      // Owner claims stay closed without a strong API key.
      apiKey: 'e2e-1146-admin-key-0123456789abcdef',
      share: { nodes: { enabled: true } },
      antennaClaims: { enabled: true, detailsEnabled: true },
      nodeBlacklist: [C.pk],
    }));

    const port = await freePort();
    const BASE = 'http://127.0.0.1:' + port;
    const server = procs.start('server', serverBin, ['-config-dir', dir, '-db', db, '-public', path.join(ROOT, 'public'), '-port', String(port)]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: ' + logText(server).slice(-4000));
      return (await fetch(BASE + '/api/healthz')).ok;
    }, 60000);
    console.log('\n#1146 M2 — the station photo on the node share card (' + BASE + ')\n');

    const station = await (await fetch(BASE + '/api/nodes/' + A.pk + '/station')).json();
    assert.equal(station.coverPhotoId, A.photo, 'seeding: /station of A does not name the photo: ' + JSON.stringify(station));

    async function cold() {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      contexts.push(ctx);
      const errors = [];
      await ctx.addInitScript(() => {
        try {
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        } catch (_) {}
        // The clipboard is a recorder: what Copy URL hands out.
        window.__copied = [];
        try {
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
            writeText: (t) => { window.__copied.push(String(t)); return Promise.resolve(); },
          } });
        } catch (_) {}
      });
      const page = await ctx.newPage();
      page.on('pageerror', e => errors.push(String(e)));
      return { page, errors };
    }
    /* A list row can be re-rendered (a debounced search, a WebSocket
     * refresh) between finding it and tapping it; tap it again then. */
    async function tap(page, sel) {
      for (let attempt = 1; ; attempt++) {
        const loc = page.locator(sel).first();
        try {
          await loc.waitFor({ state: 'visible', timeout: 10000 });
          await loc.scrollIntoViewIfNeeded();
          await loc.tap();
          return;
        } catch (e) {
          if (attempt >= 3 || !/not attached|detached/i.test(e.message)) throw e;
        }
      }
    }
    async function card(url) {
      const r = await fetch(url);
      const body = Buffer.from(await r.arrayBuffer());
      return { status: r.status, type: r.headers.get('content-type'), body };
    }

    // ── 1. Copy URL on a phone, by taps ──────────────────────────────────
    let copied = '';
    await step('375x560 touch: More → Nodes → search → tap repeater A → tap Copy URL → /p?node=<pkA>', async () => {
      const { page, errors } = await cold();
      await page.goto(BASE + '/');
      await tap(page, '[data-bottom-nav-tab="more"]');
      await tap(page, '.bottom-nav-sheet a[href="#/nodes"], [role="dialog"] a[href="#/nodes"]');
      await tap(page, '#nodeSearch');
      await page.locator('#nodeSearch').fill(A.name);
      await page.waitForFunction((n) => {
        const rows = document.querySelectorAll('#nodesBody tr[data-value]');
        return rows.length > 0 && Array.from(rows).every(r => r.textContent.indexOf(n) >= 0);
      }, A.name, { timeout: 10000 });
      await tap(page, 'tr[data-value="' + A.pk + '"]');
      // #2069: a node page opened from the list carries the list's params (here
      // ?search=), so its Back returns to that list; Copy URL still gives the node only.
      await page.waitForFunction(pk => location.hash.split('?')[0] === '#/nodes/' + pk && document.getElementById('copyUrlBtn'), A.pk, { timeout: 10000 });
      await tap(page, '#copyUrlBtn');
      await page.waitForFunction(() => window.__copied.length > 0, null, { timeout: 5000 });
      copied = await page.evaluate(() => window.__copied[window.__copied.length - 1]);
      assert.equal(copied, BASE + '/p?node=' + A.pk);
      assert.deepEqual(errors, []);
    });

    // ── 2. The link opened cold; its og:image card carries the photo ─────
    await step('the copied /p link, cold at 375x560: og:image is a 1200x630 PNG whose photo panel shows the photo', async () => {
      assert(copied, 'nothing was copied');
      const { page, errors } = await cold();
      const resp = await page.goto(copied);
      assert.equal(resp.status(), 200);
      const image = meta(await resp.text(), 'og:image');
      assert(image.startsWith(BASE + '/api/nodes/' + A.pk + '/card.png?v='), 'og:image ' + image);
      await page.waitForFunction(name => {
        const el = document.querySelector('.node-detail-name');
        return el && el.textContent.indexOf(name) >= 0;
      }, A.name, { timeout: 15000 });
      if (SHOTS) {
        fs.mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: path.join(SHOTS, '1146-m2-p-landing-375x560.png') });
      }
      assert.deepEqual(errors, []);
      const got = await card(image);
      assert.equal(got.status, 200, 'card status');
      assert.equal(got.type, 'image/png', 'card content-type');
      assert.deepEqual([got.body.readUInt32BE(16), got.body.readUInt32BE(20)], [1200, 630], 'IHDR size');
      if (SHOTS) fs.writeFileSync(path.join(SHOTS, '1146-m2-card-photo.png'), got.body);
      const png = decodePng(got.body);
      const bg = png.px(...BACKGROUND_AT), centre = png.px(...PANEL_CENTRE);
      assert(!same(centre, bg), 'panel centre ' + centre + ' is the card background ' + bg + ': no photo drawn');
      assert(near(centre, MAGENTA, 24), 'panel centre ' + centre + ' is not the photo\'s magenta ' + MAGENTA);
      const edges = frameEdges(png);
      for (const [edge, c] of Object.entries(edges)) {
        assert(c && !same(c, bg) && same(c, edges.top), 'the ' + edge + ' edge of the panel is not the 1 px frame: ' + c);
      }
    });

    // ── 3. A node without a photo: no panel, the clause grid as before ───
    await step('repeater B (no photo): no photo panel or frame in 816..1175 x 160..519; the panel area is plain background but for clause text', async () => {
      const r = await fetch(BASE + '/p?node=' + B.pk);
      assert.equal(r.status, 200, '/p?node=B');
      const got = await card(meta(await r.text(), 'og:image'));
      assert.equal(got.status, 200, 'card status');
      const png = decodePng(got.body);
      const bg = png.px(...BACKGROUND_AT);
      const edges = frameEdges(png);
      for (const [edge, c] of Object.entries(edges)) {
        assert(c === null || same(c, bg), 'the ' + edge + ' edge of the panel is a solid ' + c + ' line: a photo frame on a photo-less card');
      }
      let off = 0;
      for (let y = PANEL.y0; y < PANEL.y1; y++) {
        for (let x = PANEL.x0; x < PANEL.x1; x++) if (!same(png.px(x, y), bg)) off++;
      }
      const area = (PANEL.x1 - PANEL.x0) * (PANEL.y1 - PANEL.y0);
      // Without a photo the clause grid keeps its full width (pre-M2), so
      // clause text may cross the panel area; text, not a filled panel.
      assert(off / area < 0.15, (100 * off / area).toFixed(1) + '% of the panel area is not background ' + bg + ': something is drawn there');
      assert(!near(png.px(...PANEL_CENTRE), MAGENTA, 24), 'the photo of another node is on B\'s card');
    });

    // ── 4. A hidden node with a photo: both 404 ──────────────────────────
    await step('hidden repeater C (blacklisted, approved photo): /p?node= and card.png are 404', async () => {
      assert.equal((await fetch(BASE + '/p?node=' + C.pk)).status, 404, '/p?node=C');
      assert.equal((await fetch(BASE + '/api/nodes/' + C.pk + '/card.png')).status, 404, 'card.png of C');
    });
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    await browser.close().catch(() => {});
    await procs.stopAll();
    if (failed === 0) fs.rmSync(dir, { recursive: true, force: true });
    else console.error('  logs kept in ' + dir);
  }
  console.log('\n' + SELF + ': ' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(SELF + ': FAIL ' + ((e && e.stack) || e)); process.exit(1); });
