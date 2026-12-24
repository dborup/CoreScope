/**
 * E2E (#1017 M6): the station photo UI against a running server with the CI
 * fixture, the claim and photo routes answered by Playwright in the shapes
 * of cmd/server/antenna_claims.go and station_photos.go (the CI server runs
 * with antenna claims off; nothing is written). The real upload, review and
 * node-page flow with the real server and ingestor is
 * test-issue-1017-m6-photo-e2e.js.
 *
 * Asserts:
 *   1. the same sitting, phone 375x560 dark, cold start on Home, real taps:
 *      Set the details, Get code, and once the claim is proven the photo
 *      part is in the claim view; a transparent PNG is sent as a JPEG with
 *      white where it was transparent; the status follows the photo;
 *   2. nothing is offered before the proof, for a height-only claim, or
 *      while photos are off; then no photo request at all;
 *   3. the upload route's refusals (409, 413, 503) say what to do, and the
 *      owner can choose again;
 *   4. "Keep the current photos": shown only when the node has photos,
 *      ticked by default, so a details set sends photo:"keep"; unticked it
 *      sends nothing; no checkbox, no key without photos;
 *   5. the node page: +0 photo requests without photos; with 3 photos
 *      exactly 3 thumbnail requests and none for the full images;
 *   6. desktop 1280x800 light: the photo controls are 44 px and the page
 *      does not scroll sideways;
 *   7. the admin Photos view: Approve stays off for a photo whose claim is
 *      not approved yet, saying why; an image that does not load says so;
 *   8. with /station held there is no form and no Save (#1306: the section
 *      waits for the answer); after it, or after a held answer that fails
 *      (no Keep box then), a Save still sends photo:"keep" (review PR#1102
 *      F6, PR#1333 F4);
 *   9. admin Photos at 375x560: the last row scrolls clear of the bottom
 *      nav and a real tap reaches its Remove (review PR#1102 F5); a claim
 *      row's disabled Approve keeps its look (#898 PR#908 F7, PR#1102 F2);
 *  10. the admin Photos view's object URLs and observers go when the admin
 *      switches to a claim filter (review PR#1102 F8) and on Lock (N4); an
 *      image still on its way at Lock opens no object URL.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1017-m6-photo-ui-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots for browser validation.
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');
const JPEG = require('./tests/jpeg-fixture');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.E2E_SHOTS || '';
const ADMIN_KEY = 'e2e-antenna-admin-key-0123456789';
const REQ_ID = 'abcdef0123456789';
const PHOTO_ID = '0f1e2d3c4b5a6978';
const CODE = '7KX9QM';
const SECTION = '[data-testid="antenna-claim"]';
const UPLOAD = '[data-testid="ac-photo-upload"]';
const CHOOSE = '[data-testid="ac-photo-choose"]';
const PREVIEW = '[data-testid="ac-photo-preview"]';
const SEND = '[data-testid="ac-photo-send"]';
const PSTATUS = '[data-testid="ac-photo-status"]';
const KEEP = '[data-testid="ac-keep-photos"]';
const PHOTOS = '[data-testid="ac-photos"]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
function pathOf(url) { return new URL(url).pathname; }
const json = (body, status) => ({ status: status || 200, contentType: 'application/json', body: JSON.stringify(body) });
const photo = (i) => ({ id: PHOTO_ID.slice(0, 15) + i, width: 1600, height: 1200, approvedAt: Date.UTC(2026, 11, 1) });

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1017 M6 station photo UI against ${BASE} ===\n`);

  const nodes = await (await fetch(BASE + '/api/nodes?limit=500')).json();
  const list = nodes.nodes || [];
  const positioned = new Set(list.filter(n => (n.role === 'repeater' || n.role === 'room') && n.lat && n.lon).map(n => n.public_key));
  const PK = list.find(n => positioned.has(n.public_key)).public_key;
  let tinyJpeg = null;

  // newCtx answers the claim and photo routes. o.photosEnabled (default
  // true); o.station: the /station answer; o.claimStatus: a function of the
  // poll count giving the claim status; o.upload: the upload answer.
  async function newCtx(o) {
    o = o || {};
    const ctx = await browser.newContext({ viewport: o.viewport || { width: 1280, height: 800 }, hasTouch: !!o.touch, isMobile: !!o.touch });
    const rec = { posts: [], uploads: [], photoReqs: [], claimPolls: 0, photoPolls: 0 };
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/config', r => r.fulfill(json({
      enabled: true, detailsEnabled: true, photosEnabled: o.photosEnabled !== false,
      pollInitialMs: 200, pollBackoff: 1, pollMaxMs: 200, pollMaxAttempts: 600 })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna$/.test(pathOf(u)), r => r.fulfill(json({ antennaM: 18.5, antennaSource: 'owner', assumed: false })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/station$/.test(pathOf(u)), async r => {
      // o.stationGate: a promise the /station answer waits for (a slow
      // server); o.stationStatus: a failing one.
      if (o.stationGate) await o.stationGate;
      return r.fulfill(json(o.station || { details: null }, o.stationStatus)).catch(() => {});
    });
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna-claims$/.test(pathOf(u)), r => {
      rec.posts.push(JSON.parse(r.request().postData() || 'null'));
      return r.fulfill(json({ requestId: REQ_ID, code: CODE, expiresAt: Date.now() + 86400000, nameBudgetBytes: 23, suggestedName: 'Roof ' + CODE }, 202));
    });
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/requests/' + REQ_ID, r =>
      r.fulfill(json({ status: (o.claimStatus || (() => 'approved'))(++rec.claimPolls) })));
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/requests/' + REQ_ID + '/photo', r => {
      rec.uploads.push({ type: r.request().headers()['content-type'], body: r.request().postDataBuffer() });
      const a = o.upload ? o.upload(rec.uploads.length) : { status: 202, body: { photoId: PHOTO_ID, status: 'queued', width: 64, height: 32 } };
      return r.fulfill(json(a.body, a.status));
    });
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/photos/' + PHOTO_ID, r =>
      r.fulfill(json({ status: ++rec.photoPolls < 3 ? 'queued' : 'pending' })));
    await ctx.route(u => /\/photo\/[0-9a-f]{16}\.jpg$/.test(pathOf(u)), r => {
      rec.photoReqs.push(r.request().url());
      return r.fulfill({ status: 200, contentType: 'image/jpeg', body: tinyJpeg });
    });
    await ctx.addInitScript((theme) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, o.theme || 'light');
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    if (!tinyJpeg) tinyJpeg = await JPEG.makeJpeg(page, 64, 48, 0.8);
    return { ctx, page, rec, errors };
  }
  async function openNode(page, pk, hash) {
    await page.goto(BASE + '/#/nodes/' + pk + (hash || ''), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(SECTION + ':visible', { timeout: 15000 });
    if (!/claim=/.test(hash || '')) await openClaimForm(page);
  }
  // #1306: on a node with no owner the claim is folded behind "Claim this
  // node"; tap (a phone's finger) or click it open: step 1 of the stepper
  // (#1306 M4), with the details fields (accounts are off here).
  async function openClaimForm(page, tap) {
    const sel = SECTION + ' [data-testid="ac-claim-open"]';
    await page.waitForSelector(sel);
    await (tap ? tap(sel) : page.click(sel));
    await page.waitForSelector(SECTION + ' [data-testid="ac-next"]:visible');
  }
  // getCode is the stepper's Next (step 1 → 2) and Get code (step 2).
  async function getCode(page, tap) {
    const click = tap || ((sel) => page.click(sel));
    await click(SECTION + ' [data-testid="ac-next"]');
    await page.waitForSelector(SECTION + ' [data-testid="ac-submit"]:visible');
    await click(SECTION + ' [data-testid="ac-submit"]');
  }
  async function shot(page, name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, 'm6-ui-' + name + '.png') });
  }
  async function box(page, sel, vpWidth) {
    const b = await page.locator(sel).first().boundingBox();
    assert(b, sel + ' not visible');
    assert(b.height >= 44 && b.x >= 0 && b.x + b.width <= vpWidth + 0.5, sel + ' ' + JSON.stringify(b));
  }
  const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);

  // ── 1. The same sitting ─────────────────────────────────────────────────
  await step('phone 375x560 dark, cold start on Home, real taps: details, code, proof, then a photo in the same view', async () => {
    const vp = { width: 375, height: 560 };
    const { ctx, page, rec, errors } = await newCtx({ viewport: vp, touch: true, theme: 'dark',
      claimStatus: (n) => n < 3 ? 'pending' : 'proven' });
    const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
    await tap('[data-bottom-nav-tab="more"]');
    await tap('[data-bottom-nav-more-route="nodes"]');
    await page.waitForSelector('tr[data-key]', { timeout: 15000 });
    const keys = await page.$$eval('tr[data-key]', rs => rs.map(r => r.getAttribute('data-key')));
    const pk = keys.find(k => positioned.has(k));
    assert(pk, 'no positioned repeater or room in the list');
    await tap('tr[data-key="' + pk + '"]', 30);
    await page.waitForSelector(SECTION + ':visible', { timeout: 15000 });
    await openClaimForm(page, (sel) => tap(sel));
    await tap('[data-testid="ac-antenna-type"]');
    await page.selectOption('[data-testid="ac-antenna-type"]', 'omni');
    await getCode(page, (sel) => tap(sel));
    await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
    assert(JSON.stringify(rec.posts) === '[{"details":{"antennaType":"omni"}}]', JSON.stringify(rec.posts));
    assert(await page.locator(UPLOAD).count() === 0, 'the photo part is offered before the proof');
    await page.waitForSelector(UPLOAD + ':visible', { timeout: 15000 });
    await box(page, CHOOSE, vp.width);
    // The upload is labelled by its own title (review PR#1102 F9).
    const label = await page.evaluate((s) => {
      const w = document.querySelector(s), id = w.getAttribute('aria-labelledby');
      return { mine: !!(id && w.querySelector('#' + CSS.escape(id))), same: document.querySelectorAll('[id="' + id + '"]').length };
    }, UPLOAD);
    assert(label.mine && label.same === 1, 'upload label ' + JSON.stringify(label));
    const png = await JPEG.makePng(page, 300, 200);
    const chooser = page.waitForEvent('filechooser');
    await tap(CHOOSE);
    await (await chooser).setFiles({ name: 'mast.png', mimeType: 'image/png', buffer: png });
    await page.waitForSelector(PREVIEW + ':visible', { timeout: 15000 });
    await box(page, SEND, vp.width);
    const side = await sideways(page);
    assert(side <= 0, 'the page scrolls sideways by ' + side + ' px');
    await shot(page, 'same-sitting-375-dark');
    await tap(SEND);
    await page.waitForFunction((s) => /waiting for review/i.test((document.querySelector(s) || {}).textContent || ''), PSTATUS, { timeout: 10000 });
    assert(rec.uploads.length === 1 && rec.uploads[0].type === 'image/jpeg', 'upload ' + JSON.stringify(rec.uploads.map(u => u.type)));
    const sent = JPEG.size(rec.uploads[0].body);
    assert(sent.width === 300 && sent.height === 200, 'sent ' + JSON.stringify(sent));
    const left = await JPEG.pixelAt(page, rec.uploads[0].body, 0.25, 0.5);
    assert(left.every(v => v >= 245), 'the transparent half is not white: ' + left);
    const right = await JPEG.pixelAt(page, rec.uploads[0].body, 0.75, 0.5);
    assert(JPEG.isRed(right), 'the red half is ' + right);
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 2. Not offered ──────────────────────────────────────────────────────
  for (const [what, o] of [
    ['before the proof', { claimStatus: () => 'pending' }],
    ['while photos are off', { photosEnabled: false }],
  ]) {
    await step('nothing offered ' + what + ', and no photo request', async () => {
      const { ctx, page, rec } = await newCtx(o);
      await openNode(page, PK, '?section=node-antenna&claim=' + REQ_ID);
      await page.waitForFunction(() => /./.test((document.querySelector('[data-testid="ac-status"]') || {}).textContent || ''));
      await page.waitForTimeout(800);
      assert(await page.locator(UPLOAD).count() === 0, 'the photo part is shown ' + what);
      assert(rec.uploads.length === 0 && rec.photoPolls === 0, JSON.stringify(rec));
      await ctx.close();
    });
  }
  await step('nothing offered for a height-only claim', async () => {
    const { ctx, page, rec } = await newCtx({ claimStatus: (n) => n < 2 ? 'pending' : 'approved' });
    await openNode(page, PK);
    await page.fill('[data-testid="ac-height"]', '12');
    await getCode(page);
    await page.waitForFunction(() => /approved/i.test((document.querySelector('[data-testid="ac-status"]') || {}).textContent || ''), null, { timeout: 10000 });
    await page.waitForTimeout(500);
    assert(await page.locator(UPLOAD).count() === 0, 'the photo part is shown for a height-only claim');
    await ctx.close();
  });

  // ── 3. Refusals ─────────────────────────────────────────────────────────
  await step('the upload refusals say what to do, and the owner can choose again', async () => {
    const answers = [
      { status: 409, body: { error: 'a photo can be added only …' }, re: /proven or approved/i },
      { status: 413, body: { error: 'the photo is too large to upload' }, re: /too large/i },
      { status: 503, body: { error: 'photo processing is busy' }, re: /busy/i },
    ];
    const { ctx, page, rec } = await newCtx({ upload: (n) => answers[n - 1] });
    await openNode(page, PK, '?section=node-antenna&claim=' + REQ_ID);
    await page.waitForSelector(UPLOAD + ':visible', { timeout: 10000 });
    for (const a of answers) {
      const chooser = page.waitForEvent('filechooser');
      await page.click(CHOOSE);
      await (await chooser).setFiles({ name: 'a.jpg', mimeType: 'image/jpeg', buffer: tinyJpeg });
      await page.waitForSelector(SEND + ':visible:enabled');
      await page.click(SEND);
      await page.waitForFunction(([s, src]) => {
        const e = document.querySelector(s);
        return e && e.getAttribute('data-kind') === 'error' && new RegExp(src, 'i').test(e.textContent);
      }, [PSTATUS, a.re.source], { timeout: 10000 });
    }
    assert(rec.uploads.length === 3, 'uploads ' + rec.uploads.length);
    await ctx.close();
  });

  await step('a file the browser cannot read is refused before any request', async () => {
    const { ctx, page, rec } = await newCtx();
    await openNode(page, PK, '?section=node-antenna&claim=' + REQ_ID);
    await page.waitForSelector(UPLOAD + ':visible', { timeout: 10000 });
    const chooser = page.waitForEvent('filechooser');
    await page.click(CHOOSE);
    await (await chooser).setFiles({ name: 'notes.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('not an image at all') });
    await page.waitForFunction((s) => /JPEG or PNG/.test((document.querySelector(s) || {}).textContent || ''), PSTATUS, { timeout: 10000 });
    assert(await page.locator(SEND + ':visible').count() === 0, 'Upload offered for an unreadable file');
    assert(rec.uploads.length === 0, 'an unreadable file was sent');
    await ctx.close();
  });

  // ── 4. Keep the current photos ──────────────────────────────────────────
  await step('a details set keeps the node’s photos unless the owner unticks it', async () => {
    const station = { details: { antennaType: 'omni' }, approvedAt: Date.UTC(2026, 11, 1), photos: [photo(1)] };
    const { ctx, page, rec } = await newCtx({ station, claimStatus: () => 'pending' });
    await openNode(page, PK);
    await page.waitForSelector(KEEP + ':visible');
    assert(await page.isChecked(KEEP), 'keep is not ticked by default');
    // Untouched pre-filled details are not sent (#1306 M4): choosing the
    // antenna type again makes them a details set.
    await page.selectOption('[data-testid="ac-antenna-type"]', 'omni');
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]');
    await page.click('[data-testid="ac-new"]');
    await page.waitForSelector(KEEP + ':visible');
    await page.selectOption('[data-testid="ac-antenna-type"]', 'omni');
    await page.uncheck(KEEP);
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]');
    assert(rec.posts.length === 2 && rec.posts[0].photo === 'keep' && !('photo' in rec.posts[1]), JSON.stringify(rec.posts));
    await ctx.close();
    const plain = await newCtx({ station: { details: { antennaType: 'omni' }, approvedAt: 1 }, claimStatus: () => 'pending' });
    await openNode(plain.page, PK);
    await plain.page.waitForSelector('[data-testid="ac-details-fields"]:visible');
    assert(await plain.page.locator(KEEP + ':visible').count() === 0, 'keep offered without photos');
    await plain.page.selectOption('[data-testid="ac-antenna-type"]', 'omni');
    await getCode(plain.page);
    await plain.page.waitForSelector('[data-testid="ac-code"]');
    assert(!('photo' in plain.rec.posts[0]), JSON.stringify(plain.rec.posts));
    await plain.ctx.close();
  });

  // ── 5. Node page requests ───────────────────────────────────────────────
  // #1306: the station card shows the cover photo (coverPhotoId) as one
  // thumbnail; the others are asked only when its gallery opens.
  await step('node page: +0 photo requests without photos; 3 photos are 1 cover thumbnail, then 3 thumbnails in the gallery, no full image', async () => {
    let { ctx, page, rec } = await newCtx({ station: { details: { installation: 'mast' }, approvedAt: 1 } });
    await openNode(page, PK);
    await page.waitForSelector('[data-testid="ac-station"]:visible');
    await page.waitForLoadState('networkidle').catch(() => {});
    assert(rec.photoReqs.length === 0 && await page.locator(PHOTOS).count() === 0, 'photo requests ' + rec.photoReqs.length);
    await ctx.close();
    ({ ctx, page, rec } = await newCtx({ station: { details: { installation: 'mast' }, approvedAt: 1, photos: [photo(1), photo(2), photo(3)], coverPhotoId: photo(3).id } }));
    await openNode(page, PK);
    const THUMB = '[data-testid="station-card-thumb"]';
    await page.waitForFunction((t) => { const i = document.querySelector(t + ' img'); return i && i.complete && i.naturalWidth > 0; }, THUMB);
    await page.waitForLoadState('networkidle').catch(() => {});
    assert(rec.photoReqs.length === 1 && rec.photoReqs[0].endsWith('/api/nodes/' + PK + '/photo/' + photo(3).id + '.jpg?size=thumb'), 'before the gallery: ' + JSON.stringify(rec.photoReqs));
    assert(await page.locator(PHOTOS).count() === 0, 'the gallery is built before a tap');
    await page.click(THUMB);
    await page.waitForFunction((s) => document.querySelectorAll(s + ' img').length === 3, PHOTOS);
    await page.locator(PHOTOS).evaluate(e => e.scrollIntoView({ block: 'center' }));
    await page.waitForFunction((s) => Array.from(document.querySelectorAll(s + ' img')).every(i => i.complete && i.naturalWidth > 0), PHOTOS);
    await page.waitForLoadState('networkidle').catch(() => {});
    // Exactly the cover, then one request per gallery thumbnail. A routed
    // context runs without the browser cache (Playwright turns it off), so
    // the gallery asks photo 3 again here; with the real server's immutable
    // cache that is the cover's one request (test-issue-1017-m6-photo-e2e.js
    // counts it).
    const want = [3, 1, 2, 3].map((i) => BASE + '/api/nodes/' + PK + '/photo/' + photo(i).id + '.jpg?size=thumb');
    assert(rec.photoReqs.length === 4 && rec.photoReqs[0] === want[0] &&
      JSON.stringify(rec.photoReqs.slice(1).sort()) === JSON.stringify(want.slice(1).sort()), JSON.stringify(rec.photoReqs));
    const caption = await page.textContent(PHOTOS);
    assert(/confirmed by the owner/i.test(caption), 'caption: ' + caption);
    await ctx.close();
  });

  // ── 6. Desktop layout ───────────────────────────────────────────────────
  await step('desktop 1280x800 light: 44 px photo controls, no sideways scroll', async () => {
    const { ctx, page } = await newCtx({ theme: 'light' });
    await openNode(page, PK, '?section=node-antenna&claim=' + REQ_ID);
    await page.waitForSelector(UPLOAD + ':visible', { timeout: 10000 });
    await box(page, CHOOSE, 1280);
    const chooser = page.waitForEvent('filechooser');
    await page.click(CHOOSE);
    await (await chooser).setFiles({ name: 'a.jpg', mimeType: 'image/jpeg', buffer: tinyJpeg });
    await page.waitForSelector(SEND + ':visible');
    await box(page, SEND, 1280);
    const side = await sideways(page);
    assert(side <= 0, 'sideways by ' + side);
    await shot(page, 'upload-1280-light');
    await ctx.close();
  });

  // ── 7. Admin Photos view ────────────────────────────────────────────────
  await step('admin: Approve stays off until the claim is approved, and a missing image says so', async () => {
    const { ctx, page } = await newCtx({ theme: 'dark' });
    const rows = [
      { id: PHOTO_ID, claimId: REQ_ID, pubkey: PK, name: 'Roof <b>x</b>', role: 'repeater', status: 'pending', claimStatus: 'proven', servable: false, bytes: 200000, width: 1600, height: 1200, createdAt: Date.now() },
    ];
    await ctx.route(u => pathOf(u) === '/api/admin/antenna-claims/photos', r => {
      if (r.request().headers()['x-api-key'] !== ADMIN_KEY) return r.fulfill(json({ error: 'unauthorized' }, 401));
      return r.fulfill(json({ photos: rows, enabled: true }));
    });
    await ctx.route(u => pathOf(u).startsWith('/api/admin/antenna-claims/photos/'), r => r.fulfill(json({ error: 'photo not found' }, 404)));
    await page.goto(BASE + '/#/tools/antenna-claims?filter=photos', { waitUntil: 'domcontentloaded' });
    await page.fill('[data-testid="ac-admin-key"]', ADMIN_KEY);
    await page.press('[data-testid="ac-admin-key"]', 'Enter');
    const row = '.ac-photo-item[data-photo-id="' + PHOTO_ID + '"]';
    await page.waitForSelector(row);
    assert((await page.textContent(row + ' .ac-item-name')) === 'Roof <b>x</b>', 'the node name is not plain text');
    await page.check(row + ' [data-testid="ac-photo-checked"]');
    assert(await page.isDisabled(row + ' [data-decide="approve"]'), 'Approve is on for a claim that is not approved');
    assert(/approve the claim/i.test(await page.textContent(row)), 'no reason given');
    await page.waitForFunction((s) => /could not be loaded/i.test((document.querySelector(s) || {}).textContent || ''), row);
    await ctx.close();
  });

  // ── 8. Keep while /station is unknown ─────────────────────────────────
  await step('/station held: no form and no Save before the answer; after it, or after a held answer that fails, a Save keeps the photos', async () => {
    let release;
    const gate = new Promise((res) => { release = res; });
    const station = { details: { antennaType: 'omni' }, approvedAt: Date.UTC(2026, 11, 1), photos: [photo(1)] };
    const slow = await newCtx({ station, stationGate: gate, claimStatus: () => 'pending' });
    try {
      // #1306: the owner section waits for /station (its 404 keeps the
      // section hidden), so no Save can go out before the answer on the
      // first draw; once in, the photos are kept as before.
      await slow.page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
      await slow.page.waitForSelector('#nodeFullBody .node-full-card', { timeout: 15000 });
      await slow.page.waitForTimeout(1000);
      assert(await slow.page.locator(SECTION + ':visible').count() === 0, 'the section shows before /station answered');
      release();
      await openNode(slow.page, PK);
      await slow.page.selectOption('[data-testid="ac-antenna-type"]', 'yagi');
      await getCode(slow.page);
      await slow.page.waitForSelector('[data-testid="ac-code"]');
      assert(slow.rec.posts.length === 1 && slow.rec.posts[0].photo === 'keep', JSON.stringify(slow.rec.posts));
    } finally { release(); await slow.ctx.close(); }
    // Review PR#1333 F4: the anonymous form's guards for an unknown photo
    // count (PR#1102 F6) are reached with /station held and then failing:
    // the section waits for the answer, and the form that opens after it
    // offers no Keep box (the count is unknown) and sends photo "keep".
    let releaseFail;
    const failGate = new Promise((res) => { releaseFail = res; });
    const failing = await newCtx({ station: { error: 'boom' }, stationStatus: 500, stationGate: failGate, claimStatus: () => 'pending' });
    try {
      await failing.page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
      await failing.page.waitForSelector('#nodeFullBody .node-full-card', { timeout: 15000 });
      await failing.page.waitForTimeout(1000);
      assert(await failing.page.locator(SECTION + ':visible').count() === 0, 'the section shows before /station answered');
      assert(await failing.page.locator('[data-testid="ac-next"]').count() === 0, 'a claim button before /station answered');
      releaseFail();
      await openNode(failing.page, PK);
      await failing.page.selectOption('[data-testid="ac-antenna-type"]', 'omni');
      assert(await failing.page.locator(KEEP + ':visible').count() === 0, 'keep offered while the photo count is unknown');
      await getCode(failing.page);
      await failing.page.waitForSelector('[data-testid="ac-code"]');
      assert(failing.rec.posts.length === 1 && failing.rec.posts[0].photo === 'keep', JSON.stringify(failing.rec.posts));
    } finally { releaseFail(); await failing.ctx.close(); }
  });

  // ── 9. Admin on a phone ─────────────────────────────────────────────────
  await step('admin Photos 375x560: the last row clears the bottom nav and its Remove takes a real tap; claim rows keep their look', async () => {
    const vp = { width: 375, height: 560 };
    const { ctx, page } = await newCtx({ viewport: vp, touch: true, theme: 'light' });
    const rows = [1, 2, 3, 4].map((i) => ({ id: PHOTO_ID.slice(0, 15) + i, claimId: REQ_ID, pubkey: PK, name: 'Roof ' + i, role: 'repeater',
      status: 'approved', claimStatus: 'approved', servable: true, bytes: 200000, width: 1600, height: 1200, createdAt: Date.now() - i, reviewedAt: Date.now() }));
    await ctx.route(u => pathOf(u) === '/api/admin/antenna-claims/photos', r => r.fulfill(json({ photos: rows, enabled: true })));
    await ctx.route(u => pathOf(u).startsWith('/api/admin/antenna-claims/photos/'), r => r.fulfill({ status: 200, contentType: 'image/jpeg', body: tinyJpeg }));
    await page.goto(BASE + '/#/tools/antenna-claims?filter=photos', { waitUntil: 'domcontentloaded' });
    await page.fill('[data-testid="ac-admin-key"]', ADMIN_KEY);
    await page.press('[data-testid="ac-admin-key"]', 'Enter');
    const last = '.ac-photo-item[data-photo-id="' + rows[3].id + '"] [data-decide="reject"]';
    await page.waitForSelector(last);
    // Scroll every scroller as far as it goes: the button must end above the nav.
    const pos = await page.evaluate((sel) => {
      [document.scrollingElement, document.getElementById('app')].forEach((e) => { if (e) e.scrollTop = e.scrollHeight; });
      const b = document.querySelector(sel).getBoundingClientRect();
      const row = document.querySelector(sel).closest('li').getBoundingClientRect();
      const nav = document.querySelector('nav.bottom-nav');
      const top = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : innerHeight;
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return { rowBottom: row.bottom, navTop: top, onButton: !!(hit && hit.closest(sel)) };
    }, last);
    // The whole last row, its buttons and its lines, scrolls clear of the nav.
    assert(pos.rowBottom <= pos.navTop && pos.onButton, 'last row under the nav: ' + JSON.stringify(pos));
    await tapWhenSettled(page, last);
    await page.waitForSelector(last + '[data-confirm="yes"]', { timeout: 5000 });
    await shot(page, 'admin-photos-375-light');
    // A disabled claim-row button is not dimmed (only photo rows are).
    const op = await page.evaluate(() => {
      const li = document.createElement('li');
      li.className = 'ac-item';
      li.innerHTML = '<div class="ac-item-actions"><button class="btn btn-primary" disabled>Approve</button></div>';
      document.getElementById('acAdminList').appendChild(li);
      const v = getComputedStyle(li.querySelector('button')).opacity;
      li.remove();
      return v;
    });
    assert(op === '1', 'a disabled claim-row button is dimmed: ' + op);
    await ctx.close();
  });

  // ── 10. Photo rows are disposed with the view ───────────────────────────
  await step('admin Photos: a claim filter and Lock revoke the images and stop the observers', async () => {
    const { ctx, page } = await newCtx({ viewport: { width: 375, height: 560 }, theme: 'light' });
    // Twelve rows: the first ones load their image, the rest wait off screen
    // with a live observer.
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: PHOTO_ID.slice(0, 14) + String(i).padStart(2, '0'), claimId: REQ_ID, pubkey: PK,
      name: 'Roof ' + i, role: 'repeater', status: 'pending', claimStatus: 'approved', servable: true, bytes: 200000, width: 1600, height: 1200, createdAt: Date.now() - i }));
    await ctx.route(u => pathOf(u) === '/api/admin/antenna-claims/photos', r => r.fulfill(json({ photos: rows, enabled: true })));
    // hold: the second row's image waits for it (an image still on its way).
    let hold = null;
    // The handler returns at once: Playwright waits for it before the next.
    await ctx.route(u => pathOf(u).startsWith('/api/admin/antenna-claims/photos/'), r => {
      const answer = () => r.fulfill({ status: 200, contentType: 'image/jpeg', body: tinyJpeg }).catch(() => {});
      if (hold && pathOf(r.request().url()).endsWith(rows[1].id)) hold.then(answer);
      else return answer();
    });
    await ctx.route(u => pathOf(u) === '/api/admin/antenna-claims', r => r.fulfill(json({ claims: [], enabled: true })));
    await page.addInitScript(() => {
      const live = window.__liveObservers = new Set();
      const urls = window.__urls = new Set();
      const IO = window.IntersectionObserver.prototype;
      const observe = IO.observe, disconnect = IO.disconnect, create = URL.createObjectURL, revoke = URL.revokeObjectURL;
      IO.observe = function (t) { live.add(this); return observe.call(this, t); };
      IO.disconnect = function () { live.delete(this); return disconnect.call(this); };
      URL.createObjectURL = function (b) { const u = create.call(URL, b); urls.add(u); return u; };
      URL.revokeObjectURL = function (u) { urls.delete(u); return revoke.call(URL, u); };
    });
    const state = () => page.evaluate(() => {
      const srcs = [...document.querySelectorAll('.ac-photo-item img')].map(i => i.src).filter(s => s.startsWith('blob:'));
      return { observers: window.__liveObservers.size, shown: srcs, open: [...window.__urls] };
    });
    const loaded = async () => {
      await page.waitForFunction(() => [...document.querySelectorAll('.ac-photo-item img')].some(i => i.src.startsWith('blob:')));
      const s = await state();
      assert(s.shown.length > 0 && s.shown.length < rows.length && s.observers > 0, 'not a part-loaded list: ' + JSON.stringify(s));
      return s;
    };
    // gone: no observer is left, and no object URL is open.
    const gone = async (what) => {
      const s = await state();
      assert(s.observers === 0 && s.open.length === 0, what + ' left ' + s.observers + ' observers and ' + s.open.length + ' object URLs');
    };
    await page.goto(BASE + '/#/tools/antenna-claims?filter=photos', { waitUntil: 'domcontentloaded' });
    await page.fill('[data-testid="ac-admin-key"]', ADMIN_KEY);
    await page.press('[data-testid="ac-admin-key"]', 'Enter');
    await loaded();
    await page.click('.ac-filter[data-filter="proven"]');
    await page.waitForSelector('#acAdminList .ac-empty');
    await gone('a claim filter');
    // Back to Photos; the second row's image is held as it scrolls near,
    // then Lock: the held image arrives after the list went and opens no
    // object URL.
    let release;
    hold = new Promise((res) => { release = res; });
    await page.click('.ac-filter[data-filter="photos"]');
    await loaded();
    // #1304 M3: the row asks the thumbnail (?size=thumb): match the path.
    const held = page.waitForRequest(r => pathOf(r.url()).endsWith(rows[1].id));
    await page.locator('.ac-photo-item[data-photo-id="' + rows[1].id + '"]').scrollIntoViewIfNeeded();
    await held;
    await page.click('.ac-toolbar button:has-text("Lock")');
    await page.waitForSelector('[data-testid="ac-admin-key"]');
    await gone('Lock');
    const late = page.waitForResponse(r => pathOf(r.url()).endsWith(rows[1].id));
    release();
    await late;
    await page.waitForTimeout(300);
    await gone('an image that arrived after Lock');
    await ctx.close();
  });

  await browser.close();
  console.log(`\ntest-issue-1017-m6-photo-ui-e2e.js: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
