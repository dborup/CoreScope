#!/usr/bin/env node
/* E2E (#1017 M6): station photos end to end with the real binaries.
 *
 * Starts its own ingestor and server (both built from this repo) against a
 * temp copy of the E2E fixture database, behind the minimal MQTT broker of
 * scripts/e2e-real-stack.js, with antenna claims and station details on
 * (photos are on by default). A positioned repeater gets an approved
 * station-details claim, written into the copy as the ingestor writes it
 * after an advert proof (no advert can be signed for a fixture node). Then:
 *
 *   1. owner, phone 375x560, light, cold start on the claim link, real
 *      taps: the photo part appears once the claim is approved; a 16 MP
 *      (4608x3456, EXIF orientation 6, GPS) JPEG is previewed and sent as
 *      a 1536x2048 JPEG without any metadata (the canvas downscale), and
 *      the status reaches "waiting for review" through the ingestor;
 *   2. admin, desktop 1280x800, dark: Tools > Antenna Height Claims >
 *      Photos shows the pending image (fetched with the key as a blob, the
 *      key never in a URL) under the review checklist; Approve waits for
 *      the checklist; approving is applied by the ingestor;
 *   3. node page, desktop, light: the Station block shows the thumbnail,
 *      lazy, with width and height, one request per photo and none for the
 *      full image; the public thumb and full carry no metadata;
 *   4. EXIF never reaches the public image even when the client is skipped:
 *      a JPEG with GPS EXIF and orientation 6 posted straight to the upload
 *      route comes out of the public route upright and without metadata;
 *   5. node page, phone 375x560, dark, cold start: both photos fit the
 *      screen, a re-render of the page (theme-refresh) keeps the thumbnail
 *      where the reader scrolled it, a real tap on it opens the full image;
 *   6. removing the approved photo in the admin view takes it off the node
 *      page and its public URL answers 404;
 *   7. owner, desktop, light: a third photo (small, not reduced) uploaded
 *      and rejected while pending: the owner's status says it is gone and
 *      the admin list no longer has it;
 *   and the photo frame takes the theme's --border in light and dark.
 *
 * Env:
 *   CORESCOPE_SERVER_BIN   (default ./corescope-server)
 *   CORESCOPE_INGESTOR_BIN (default ./corescope-ingestor)
 *   FIXTURE_DB             (default test-fixtures/e2e-fixture.db)
 *   PUBLIC_DIR             (default public)
 *   CHROMIUM_PATH, CHROMIUM_REQUIRE=1 (fail instead of skip without Chromium)
 *   E2E_SHOTS=<dir>        also writes screenshots for browser validation
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub({ httpCache: true }); // no host but ours, browser cache kept (#1575)
const { startFakeBroker, freePort, createProcessGroup, waitFor, logText } = require('./scripts/e2e-real-stack');
const { tapWhenSettled } = require('./tests/e2e-tap');
const JPEG = require('./tests/jpeg-fixture');

const SELF = 'test-issue-1017-m6-photo-e2e.js';
const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOTS = process.env.E2E_SHOTS || '';
const API_KEY = 'e2e-photo-admin-key-0123456789abcdef';
const CLAIM_ID = 'c1a1e2e0f0f01017';
const GPS_MARKER = 'CORESCOPE-GPS-55.6761N';
// Every wait for the server's 30 s claim snapshot (ownerHeightsTTL).
const SNAPSHOT_WAIT = 45000;
const TIMEOUT = 20000;

const UPLOAD = '[data-testid="ac-photo-upload"]';
const CHOOSE = '[data-testid="ac-photo-choose"]';
const PREVIEW = '[data-testid="ac-photo-preview"]';
const SIZE = '[data-testid="ac-photo-size"]';
const SEND = '[data-testid="ac-photo-send"]';
const PSTATUS = '[data-testid="ac-photo-status"]';
const PHOTOS = '[data-testid="ac-photos"]';
// #1306: the station card's cover thumbnail (a button that opens the gallery).
const CARD_THUMB = '#node-antenna [data-testid="station-card-thumb"]';

// countNodeRebuilds (an init script) counts the full node page's re-renders
// after a theme-refresh in window.__m6Rebuilds, and the refreshes in
// window.__m6Refreshes. app.js fires one ~300 ms after /api/config/theme
// answers, and loadFullNode rebuilds #nodeFullBody when the page was drawn
// before that answer (#1390); the count goes up once the new body is in (a
// new first card).
function countNodeRebuilds() {
  window.__m6Rebuilds = 0;
  window.__m6Refreshes = 0;
  window.addEventListener('theme-refresh', () => {
    window.__m6Refreshes++;
    const body = document.getElementById('nodeFullBody');
    if (!body) { window.__m6Rebuilds++; return; } // no node page yet: nothing to redraw
    const old = body.querySelector(':scope > .node-full-card');
    const mo = new MutationObserver(() => {
      const now = body.querySelector(':scope > .node-full-card');
      if (now && now !== old) { mo.disconnect(); window.__m6Rebuilds++; }
    });
    mo.observe(body, { childList: true });
  });
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;

async function main() {
  for (const f of [SERVER_BIN, INGESTOR_BIN, FIXTURE_DB]) {
    if (!fs.existsSync(f)) { console.error(SELF + ': FAIL — missing ' + f); process.exit(1); }
  }
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(SELF + ': FAIL — Chromium required: ' + err.message); process.exit(1); }
    console.log(SELF + ': SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-photo-e2e-'));
  const procs = createProcessGroup(dir);
  const broker = await startFakeBroker();
  const env = { db: path.join(dir, 'meshcore.db'), port: await freePort(), serverDir: path.join(dir, 'server'), ingestorConfig: path.join(dir, 'ingestor.json') };
  const base = 'http://127.0.0.1:' + env.port;
  fs.copyFileSync(FIXTURE_DB, env.db);
  fs.mkdirSync(env.serverDir);
  const claims = { enabled: true, detailsEnabled: true };
  fs.writeFileSync(env.ingestorConfig, JSON.stringify({
    dbPath: env.db,
    mqttSources: [{ name: 'e2e', broker: 'mqtt://127.0.0.1:' + broker.port, topics: ['meshcore/#'], connectTimeoutSec: 5 }],
    antennaClaims: claims,
  }));
  fs.writeFileSync(path.join(env.serverDir, 'config.json'), JSON.stringify({ apiKey: API_KEY, antennaClaims: claims }));
  const sql = (s) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', env.db, s], { encoding: 'utf8' }).trim();
  const pageErrors = [];
  const contexts = [];

  async function newPage(o) {
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: !!o.touch, isMobile: !!o.touch });
    contexts.push(ctx);
    await ctx.addInitScript((theme) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, o.theme);
    const page = await ctx.newPage();
    page.setDefaultTimeout(TIMEOUT);
    page.on('pageerror', (e) => pageErrors.push(o.label + ': ' + e.message));
    return page;
  }
  async function shot(page, name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, 'm6-' + name + '.png'), fullPage: false });
  }
  const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
  async function api(method, p, body, headers) {
    const res = await fetch(base + '/api' + p, { method, headers: Object.assign({}, headers || {}), body });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) {}
    return { status: res.status, data, headers: res.headers };
  }
  const admin = (method, p) => api(method, p, undefined, { 'X-API-Key': API_KEY });
  async function getBytes(p) {
    const res = await fetch(base + p);
    return { status: res.status, type: res.headers.get('content-type'), cache: res.headers.get('cache-control'), body: Buffer.from(await res.arrayBuffer()) };
  }
  // captureUploads records each photo upload the page sends, body
  // included, and lets it through to the server (a Blob body is only
  // readable from a route, not from a request event).
  async function captureUploads(page) {
    const got = [];
    await page.route(u => /^\/api\/antenna-claims\/requests\/[0-9a-f]+\/photo$/.test(pathOf(u)), async (r) => {
      const entry = { type: r.request().headers()['content-type'], body: r.request().postDataBuffer(), path: pathOf(r.request().url()) };
      entry.response = new Promise((resolve) => { entry.resolve = resolve; });
      got.push(entry);
      const res = await r.fetch();
      entry.resolve(await res.json().catch(() => null));
      await r.fulfill({ response: res });
    });
    return got;
  }
  // borderIsTheme: the photo frame's border is the theme's --border.
  async function borderIsTheme(page, sel) {
    const got = await page.evaluate((s) => {
      const img = document.querySelector(s);
      const probe = document.createElement('span');
      probe.style.color = 'var(--border)';
      document.body.appendChild(probe);
      const want = getComputedStyle(probe).color;
      probe.remove();
      return { have: getComputedStyle(img).borderTopColor, want };
    }, sel);
    assert(got.have === got.want, 'photo frame border ' + got.have + ' is not --border ' + got.want);
  }

  try {
    const ingestor = procs.start('ingestor', INGESTOR_BIN, ['-config', env.ingestorConfig]);
    await waitFor('ingestor MQTT subscription', () => {
      if (ingestor.exitCode !== null) throw new Error('ingestor exited: see ' + ingestor.logFile);
      return /MQTT \[e2e\] subscribed/.test(logText(ingestor));
    }, 60000);
    const server = procs.start('server', SERVER_BIN, ['-port', String(env.port), '-db', env.db, '-public', PUBLIC_DIR, '-config-dir', env.serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    console.log('\n=== #1017 M6 station photos, real server and ingestor at ' + base + ' ===\n');

    const nodes = (await (await fetch(base + '/api/nodes?limit=500')).json()).nodes || [];
    const node = nodes.find(n => n.role === 'repeater' && n.lat && n.lon && Number(n.lat) !== 0 && n.name);
    assert(node, 'the fixture needs a positioned repeater');
    const PK = node.public_key;
    const now = Date.now();
    // An approved claim whose station details are in force, proven at the
    // node's position just now: what the ingestor writes after the advert
    // proof and an administrator's approval.
    sql(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, proven_at, proof_lat, proof_lon,
           reviewed_at, approved_by, details_op, details_in_force, antenna_type, installation)
         VALUES ('${CLAIM_ID}', '${PK}', 'ABC234', 'approved', ${now - 60000}, ${now + 86400000}, ${now - 30000}, ${Number(node.lat)}, ${Number(node.lon)},
           ${now - 20000}, 'admin', 'set', 1, 'omni', 'mast')`);
    const cfg = await (await fetch(base + '/api/antenna-claims/config')).json();
    assert(cfg.enabled && cfg.detailsEnabled && cfg.photosEnabled === true, 'photos are not on: ' + JSON.stringify(cfg));

    const ownerPage = await newPage({ viewport: { width: 375, height: 560 }, touch: true, theme: 'light', label: 'owner' });
    const ownerUploads = await captureUploads(ownerPage);
    const big = JPEG.withExif(await JPEG.makeJpeg(ownerPage, 4608, 3456, 0.9), { orientation: 6, marker: GPS_MARKER });
    assert(JPEG.hasMetadata(big, GPS_MARKER), 'the fixture lost its EXIF');
    let first = null; // { id, body }

    await step('owner 375x560 light, cold start on the claim link, real taps: a 16 MP photo is sent at 2048 px, without EXIF', async () => {
      const tap = (sel, minH) => tapWhenSettled(ownerPage, sel, { minHeight: minH });
      await ownerPage.goto(base + '/#/nodes/' + PK + '?section=node-antenna&claim=' + CLAIM_ID, { waitUntil: 'domcontentloaded' });
      await ownerPage.waitForSelector(UPLOAD + ':visible', { timeout: 30000 });
      assert(/review/i.test(await ownerPage.textContent(UPLOAD)), 'the upload part does not say photos are reviewed');
      const chooser = ownerPage.waitForEvent('filechooser');
      await tap(CHOOSE);
      await (await chooser).setFiles({ name: 'mast.jpg', mimeType: 'image/jpeg', buffer: big });
      await ownerPage.waitForSelector(PREVIEW + ':visible', { timeout: 30000 });
      await ownerPage.waitForFunction((s) => { const i = document.querySelector(s); return i && i.complete && i.naturalWidth > 0; }, PREVIEW);
      const nat = await ownerPage.$eval(PREVIEW, i => [i.naturalWidth, i.naturalHeight]);
      assert(nat[0] === 1536 && nat[1] === 2048, 'preview is ' + nat + ', not the upright 1536x2048');
      const sizeText = await ownerPage.textContent(SIZE);
      assert(/1536 × 2048 px/.test(sizeText) && /reduced from 3456 × 4608/.test(sizeText), 'size text: ' + sizeText);
      const side = await sideways(ownerPage);
      assert(side <= 0, 'the page scrolls sideways by ' + side + ' px');
      const prev = await ownerPage.$eval(PREVIEW, i => i.getBoundingClientRect().width);
      assert(prev <= 375 - 16, 'the preview is wider than the screen: ' + prev);
      await shot(ownerPage, 'owner-preview-375-light');
      await tap(SEND);
      await waitFor('the upload', () => ownerUploads.length === 1);
      const up = ownerUploads[0];
      const body = up.body;
      assert(up.path === '/api/antenna-claims/requests/' + CLAIM_ID + '/photo', 'posted to ' + up.path);
      assert(up.type === 'image/jpeg', 'content-type ' + up.type);
      const dims = JPEG.size(body);
      assert(dims && dims.width === 1536 && dims.height === 2048, 'sent ' + JSON.stringify(dims));
      // Orientation 6 turns the stored top-left corner to the top right:
      // the red block is there, and not at the bottom right (a flip).
      const tr = await JPEG.pixelAt(ownerPage, body, 0.95, 0.04), br = await JPEG.pixelAt(ownerPage, body, 0.95, 0.96);
      assert(JPEG.isRed(tr) && !JPEG.isRed(br), 'not upright: top right ' + tr + ', bottom right ' + br);
      assert(Math.max(dims.width, dims.height) <= 2048, 'more than 2048 px sent');
      // No EXIF, GPS, XMP or comment leaves the browser (its sRGB ICC
      // profile may: colour data only).
      const meta = JPEG.hasMetadata(body, GPS_MARKER, { allowIcc: true });
      assert(!meta, 'the upload carries metadata: ' + meta);
      assert(body.length < 8 * 1024 * 1024, 'the upload is over the 8 MiB cap: ' + body.length);
      const res = await up.response;
      assert(res && /^[0-9a-f]{16}$/.test(res.photoId), 'no photo id: ' + JSON.stringify(res));
      first = { id: res.photoId, body };
      await ownerPage.waitForFunction((s) => /waiting for review/i.test((document.querySelector(s) || {}).textContent || ''), PSTATUS, { timeout: 30000 });
      assert(fs.existsSync(path.join(dir, 'station-photos', first.id, 'full.jpg')), 'the ingestor did not store the photo');
      await shot(ownerPage, 'owner-pending-375-light');
    });

    const adminPage = await newPage({ viewport: { width: 1280, height: 800 }, theme: 'dark', label: 'admin' });
    const adminImageRequests = [];
    adminPage.on('request', (r) => { if (pathOf(r.url()).startsWith('/api/admin/antenna-claims/photos/')) adminImageRequests.push(r); });
    async function openAdminPhotos() {
      await adminPage.goto(base + '/#/tools/antenna-claims?filter=photos', { waitUntil: 'domcontentloaded' });
      await adminPage.waitForSelector('[data-testid="ac-admin-key"]', { timeout: 15000 });
      await adminPage.fill('[data-testid="ac-admin-key"]', API_KEY);
      await adminPage.press('[data-testid="ac-admin-key"]', 'Enter');
      await adminPage.waitForSelector('[data-testid="ac-photo-checklist"]');
    }
    const row = (id) => '.ac-photo-item[data-photo-id="' + id + '"]';

    await step('admin 1280x800 dark: the pending photo under the checklist; Approve waits for it; the ingestor applies it', async () => {
      assert(first, 'no upload');
      await openAdminPhotos();
      assert((await adminPage.getAttribute('.ac-filter[data-filter="photos"]', 'aria-pressed')) === 'true', 'the Photos view is not selected');
      const checklist = await adminPage.textContent('[data-testid="ac-photo-checklist"]');
      for (const re of [/faces/i, /house numbers/i, /number plates/i, /screens/i]) assert(re.test(checklist), 'checklist misses ' + re);
      await adminPage.waitForSelector(row(first.id) + '[data-status="pending"]');
      const img = row(first.id) + ' [data-testid="ac-photo-review-img"]';
      await adminPage.waitForFunction((s) => { const i = document.querySelector(s); return i && i.complete && i.naturalWidth > 0 && i.src.indexOf('blob:') === 0; }, img);
      const keyed = adminImageRequests.filter(r => pathOf(r.url()) === '/api/admin/antenna-claims/photos/' + first.id);
      assert(keyed.length === 1, 'image requests: ' + keyed.length);
      assert(keyed[0].headers()['x-api-key'] === API_KEY, 'the image was asked without the key');
      assert(!adminImageRequests.some(r => r.url().indexOf(API_KEY) >= 0) && adminPage.url().indexOf(API_KEY) < 0, 'the key is in a URL');
      const approve = row(first.id) + ' [data-decide="approve"]';
      assert(await adminPage.isDisabled(approve), 'Approve is enabled before the checklist is ticked');
      await adminPage.check(row(first.id) + ' [data-testid="ac-photo-checked"]');
      assert(!(await adminPage.isDisabled(approve)), 'Approve stays disabled after the checklist');
      await borderIsTheme(adminPage, img);
      await shot(adminPage, 'admin-photos-1280-dark');
      await adminPage.click(approve);
      await adminPage.waitForSelector(row(first.id) + '[data-status="approved"]', { timeout: 30000 });
      await adminPage.waitForFunction(() => /Done/.test((document.querySelector('.ac-item-status[data-kind="success"], #acAdminStatus[data-kind="success"]') || {}).textContent || ''));
      const st = await api('GET', '/antenna-claims/photos/' + first.id);
      assert(st.data && st.data.status === 'approved', 'status ' + JSON.stringify(st.data));
    });

    await step('owner: the status says the photo is shown', async () => {
      await ownerPage.waitForFunction((s) => /shown on the node page/i.test((document.querySelector(s) || {}).textContent || ''), PSTATUS, { timeout: SNAPSHOT_WAIT });
    });

    const nodePage = await newPage({ viewport: { width: 1280, height: 800 }, theme: 'light', label: 'node-desktop' });
    await step('node page 1280x800 light: the lazy thumbnail, one request per photo, no full image', async () => {
      const seen = [];
      nodePage.on('request', (r) => { if (/\/photo\//.test(pathOf(r.url()))) seen.push(r.url()); });
      await waitFor('the approved photo on /station', async () => {
        const st = await api('GET', '/nodes/' + PK + '/station');
        return st.data && Array.isArray(st.data.photos) && st.data.photos.some(p => p.id === first.id);
      }, SNAPSHOT_WAIT);
      seen.length = 0;
      await nodePage.goto(base + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
      // #1306: the station card shows the cover photo; a tap on it opens
      // the gallery, where each photo is a lazy thumbnail linked to its
      // full image.
      await nodePage.waitForFunction((t) => { const i = document.querySelector(t + ' img'); return i && i.complete && i.naturalWidth > 0; }, CARD_THUMB, { timeout: 30000 });
      assert(seen.length === 1 && /size=thumb$/.test(seen[0]), 'photo requests before the gallery: ' + JSON.stringify(seen));
      await nodePage.click(CARD_THUMB);
      const thumb = PHOTOS + ' img';
      await nodePage.waitForSelector(thumb, { state: 'attached', timeout: 30000 });
      await nodePage.$eval(thumb, i => i.scrollIntoView({ block: 'center' }));
      await nodePage.waitForFunction((s) => { const i = document.querySelector(s); return i && i.complete && i.naturalWidth > 0; }, thumb);
      const a = await nodePage.$eval(thumb, (i) => ({ loading: i.getAttribute('loading'), w: i.getAttribute('width'), h: i.getAttribute('height'), alt: i.alt,
        src: new URL(i.src).pathname + new URL(i.src).search, nat: [i.naturalWidth, i.naturalHeight], href: new URL(i.closest('a').href).pathname }));
      assert(a.loading === 'lazy', 'loading=' + a.loading);
      // The stored full image's size (the server re-encodes to at most 1600 px).
      assert(a.w === '1200' && a.h === '1600', 'width/height ' + a.w + 'x' + a.h);
      assert(a.alt === 'Installation photo', 'alt ' + a.alt);
      assert(a.src === '/api/nodes/' + PK + '/photo/' + first.id + '.jpg?size=thumb', 'src ' + a.src);
      assert(a.href === '/api/nodes/' + PK + '/photo/' + first.id + '.jpg', 'href ' + a.href);
      assert(Math.max(a.nat[0], a.nat[1]) <= 480, 'the thumbnail is ' + a.nat);
      await nodePage.waitForTimeout(500);
      // The gallery's thumbnail is the cover's URL: no second request.
      assert(seen.length === 1 && /size=thumb$/.test(seen[0]), 'photo requests on the node page: ' + JSON.stringify(seen));
      await borderIsTheme(nodePage, thumb);
      await shot(nodePage, 'node-1280-light');
      await nodePage.keyboard.press('Escape');
      for (const size of ['thumb', 'full']) {
        const got = await getBytes('/api/nodes/' + PK + '/photo/' + first.id + '.jpg' + (size === 'thumb' ? '?size=thumb' : ''));
        assert(got.status === 200 && got.type === 'image/jpeg', size + ' ' + got.status + ' ' + got.type);
        assert(/immutable/.test(got.cache), size + ' cache ' + got.cache);
        const meta = JPEG.hasMetadata(got.body, GPS_MARKER);
        assert(!meta, 'the public ' + size + ' carries metadata: ' + meta);
      }
      const full = JPEG.size((await getBytes('/api/nodes/' + PK + '/photo/' + first.id + '.jpg')).body);
      assert(full.width === 1200 && full.height === 1600, 'public full is ' + JSON.stringify(full));
    });

    let second = null;
    await step('EXIF never reaches the public image: a GPS + orientation 6 JPEG posted straight to the route comes out clean and upright', async () => {
      const raw = JPEG.withExif(await JPEG.makeJpeg(nodePage, 800, 600, 0.9), { orientation: 6, marker: GPS_MARKER });
      const up = await api('POST', '/antenna-claims/requests/' + CLAIM_ID + '/photo', raw, { 'Content-Type': 'image/jpeg' });
      assert(up.status === 202 && up.data && /^[0-9a-f]{16}$/.test(up.data.photoId), 'upload ' + up.status + ' ' + JSON.stringify(up.data));
      second = up.data.photoId;
      await waitFor('the second photo pending', async () => (await api('GET', '/antenna-claims/photos/' + second)).data.status === 'pending');
      const ok = await admin('POST', '/admin/antenna-claims/photos/' + second + '/approve');
      assert(ok.status === 202, 'approve ' + ok.status);
      await waitFor('the second photo approved', async () => (await api('GET', '/antenna-claims/photos/' + second)).data.status === 'approved');
      await waitFor('the second photo public', async () => (await getBytes('/api/nodes/' + PK + '/photo/' + second + '.jpg')).status === 200, SNAPSHOT_WAIT);
      for (const q of ['', '?size=thumb']) {
        const got = await getBytes('/api/nodes/' + PK + '/photo/' + second + '.jpg' + q);
        const meta = JPEG.hasMetadata(got.body, GPS_MARKER);
        assert(!meta, 'public image' + q + ' carries metadata: ' + meta);
      }
      const fullBody = (await getBytes('/api/nodes/' + PK + '/photo/' + second + '.jpg')).body;
      const dims = JPEG.size(fullBody);
      assert(dims.width === 600 && dims.height === 800, 'not upright: ' + JSON.stringify(dims));
      const tr = await JPEG.pixelAt(nodePage, fullBody, 0.95, 0.04), br = await JPEG.pixelAt(nodePage, fullBody, 0.95, 0.96);
      assert(JPEG.isRed(tr) && !JPEG.isRed(br), 'the server did not turn it upright: top right ' + tr + ', bottom right ' + br);
    });

    await step('node page 375x560 dark, cold start: both photos fit, a re-render keeps them in place, a real tap opens the full image', async () => {
      const page = await newPage({ viewport: { width: 375, height: 560 }, touch: true, theme: 'dark', label: 'node-phone' });
      await page.addInitScript(countNodeRebuilds);
      const seen = [];
      page.on('request', (r) => { if (/\/photo\//.test(pathOf(r.url()))) seen.push(r.url()); });
      await page.goto(base + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
      // The load-time refresh first, then one re-render of our own: the
      // load-time one renders only when the theme came late (#1390).
      await page.waitForFunction(() => window.__m6Refreshes >= 1, null, { timeout: 30000 });
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
      await page.waitForFunction(() => window.__m6Rebuilds >= 1, null, { timeout: 30000 });
      // #1306: the card's thumbnail is the cover, the photo the /station
      // answer names (coverPhotoId: the server decides it, #1146; the
      // newest approved, or the primary once #1304 orders the photos), one
      // of the two approved here. A re-render of the node (a theme-refresh)
      // keeps it where the reader scrolled it: it used to clamp the scroll
      // position, and the thumbnail left the screen.
      const cover = (await api('GET', '/nodes/' + PK + '/station')).data.coverPhotoId;
      assert(cover === first.id || cover === second, 'cover ' + cover + ' is neither approved photo');
      const coverImg = CARD_THUMB + ' img[src*="' + cover + '.jpg"]';
      await page.waitForSelector(coverImg, { timeout: 30000 });
      await page.locator(CARD_THUMB).evaluate(e => e.scrollIntoView({ block: 'center' }));
      const where = () => page.locator(CARD_THUMB).evaluate(e => ({ top: e.getBoundingClientRect().top, scrollTop: document.getElementById('nodeFullBody').scrollTop }));
      const before = await where();
      const rebuilds = await page.evaluate(() => {
        const n = window.__m6Rebuilds;
        window.dispatchEvent(new CustomEvent('theme-refresh'));
        return n;
      });
      await page.waitForFunction((n) => window.__m6Rebuilds > n, rebuilds);
      // Once the new page is in, and after its late parts (paths, clock
      // skew) have answered again.
      for (const wait of [0, 500]) {
        await page.waitForTimeout(wait);
        const after = await where();
        assert(Math.abs(after.top - before.top) < 1 && Math.abs(after.scrollTop - before.scrollTop) < 1,
          'a re-render moved the thumbnail (+' + wait + ' ms): ' + JSON.stringify(before) + ' -> ' + JSON.stringify(after));
      }
      await tapWhenSettled(page, CARD_THUMB);
      await page.waitForFunction((s) => document.querySelectorAll(s + ' img').length === 2, PHOTOS, { timeout: 30000 });
      const links = PHOTOS + ' a.ac-photo';
      for (let i = 0; i < 2; i++) {
        await page.locator(links).nth(i).evaluate(e => e.scrollIntoView({ block: 'center' }));
        await page.waitForFunction(([s, n]) => { const i = document.querySelectorAll(s + ' img')[n]; return i && i.complete && i.naturalWidth > 0; }, [PHOTOS, i]);
        const b = await page.locator(links).nth(i).boundingBox();
        assert(b.x >= 0 && b.x + b.width <= 375 && b.height >= 44, 'thumbnail ' + i + ' box ' + JSON.stringify(b));
      }
      const side = await sideways(page);
      assert(side <= 0, 'the node page scrolls sideways by ' + side + ' px');
      assert(seen.length === 2 && seen.every(u => /size=thumb/.test(u)), 'photo requests: ' + JSON.stringify(seen));
      await borderIsTheme(page, PHOTOS + ' img');
      await shot(page, 'node-375-dark');
      const target = links + '[href$="' + second + '.jpg"]';
      await page.locator(target).evaluate(e => e.scrollIntoView({ block: 'center' }));
      // #1304 M3: the tap opens the lightbox at that photo, full size,
      // from the real public route.
      await tapWhenSettled(page, target);
      const img = '[data-testid="photo-lightbox"][open] [data-testid="photo-lightbox-img"]';
      await page.waitForFunction((s) => { const i = document.querySelector(s); return i && i.complete && i.naturalWidth > 0; }, img, { timeout: 20000 });
      const src = await page.getAttribute(img, 'src');
      assert(pathOf(new URL(src, base).href) === '/api/nodes/' + PK + '/photo/' + second + '.jpg', 'opened ' + src);
    });

    await step('admin: Remove takes the approved photo off the node page; its public URL answers 404', async () => {
      await adminPage.click('.ac-filter[data-filter="photos"]');
      const remove = row(first.id) + ' [data-decide="reject"]';
      await adminPage.waitForSelector(remove);
      assert((await adminPage.textContent(remove)).trim() === 'Remove', 'the approved photo button is not Remove');
      await adminPage.click(remove);
      assert((await adminPage.textContent(remove)).trim() === 'Confirm remove', 'no confirm step before Remove');
      await adminPage.click(remove);
      await adminPage.waitForSelector(row(first.id), { state: 'detached', timeout: 30000 });
      const gone = await getBytes('/api/nodes/' + PK + '/photo/' + first.id + '.jpg?size=thumb');
      assert(gone.status === 404, 'removed photo answers ' + gone.status);
      assert(!fs.existsSync(path.join(dir, 'station-photos', first.id)), 'the files of the removed photo are still there');
      await waitFor('the node page without the removed photo', async () => {
        await nodePage.goto(base + '/#/nodes/' + PK + '?r=' + Date.now(), { waitUntil: 'domcontentloaded' });
        await nodePage.waitForSelector(CARD_THUMB, { timeout: 15000 });
        await nodePage.click(CARD_THUMB);
        await nodePage.waitForFunction((s) => document.querySelectorAll(s + ' img').length >= 1, PHOTOS, { timeout: 15000 });
        const srcs = await nodePage.$$eval(PHOTOS + ' img', is => is.map(i => i.getAttribute('src')));
        return srcs.length === 1 && srcs[0].indexOf(second) >= 0;
      }, SNAPSHOT_WAIT);
    });

    await step('owner 1280x800 light: a small photo is sent as it is sized; rejected while pending, the owner sees it is gone', async () => {
      const page = await newPage({ viewport: { width: 1280, height: 800 }, theme: 'light', label: 'owner-desktop' });
      const uploads = await captureUploads(page);
      await page.goto(base + '/#/nodes/' + PK + '?section=node-antenna&claim=' + CLAIM_ID, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(UPLOAD + ':visible', { timeout: 30000 });
      const small = await JPEG.makeJpeg(page, 640, 480, 0.9);
      const chooser = page.waitForEvent('filechooser');
      await page.click(CHOOSE);
      await (await chooser).setFiles({ name: 'antenna.jpg', mimeType: 'image/jpeg', buffer: small });
      await page.waitForSelector(PREVIEW + ':visible', { timeout: 30000 });
      const sizeText = await page.textContent(SIZE);
      assert(/^640 × 480 px, \d+ kB$/.test(sizeText), 'size text ' + sizeText);
      await page.click(SEND);
      await waitFor('the upload', () => uploads.length === 1);
      const sent = JPEG.size(uploads[0].body);
      assert(sent.width === 640 && sent.height === 480, 'sent ' + JSON.stringify(sent));
      const res = await uploads[0].response;
      await page.waitForFunction((s) => /waiting for review/i.test((document.querySelector(s) || {}).textContent || ''), PSTATUS, { timeout: 30000 });
      await shot(page, 'owner-pending-1280-light');
      await adminPage.click('.ac-filter[data-filter="photos"]');
      const reject = row(res.photoId) + ' [data-decide="reject"]';
      await adminPage.waitForSelector(reject);
      assert((await adminPage.textContent(reject)).trim() === 'Reject', 'the pending photo button is not Reject');
      await adminPage.click(reject);
      await adminPage.waitForSelector(row(res.photoId), { state: 'detached', timeout: 30000 });
      assert((await admin('GET', '/admin/antenna-claims/photos')).data.photos.every(p => p.id !== res.photoId), 'the rejected photo is still listed');
      await page.waitForFunction((s) => /rejected, removed, or not reviewed in time/i.test((document.querySelector(s) || {}).textContent || ''), PSTATUS, { timeout: SNAPSHOT_WAIT });
      assert(!fs.existsSync(path.join(dir, 'station-photos', res.photoId)), 'the rejected photo files are still there');
    });

    await step('no page errors', async () => {
      assert(pageErrors.length === 0, pageErrors.join('\n'));
    });
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    await browser.close().catch(() => {});
    await procs.stopAll();
    broker.close();
    if (failed === 0) fs.rmSync(dir, { recursive: true, force: true });
    else console.error('  logs kept in ' + dir);
  }
  console.log('\n' + SELF + ': ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(SELF + ': FAIL ' + ((e && e.stack) || e)); process.exit(1); });
