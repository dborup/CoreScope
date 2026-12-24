/**
 * E2E (#1304 M3): the station photo UI against a running server with the CI
 * fixture. The CI server runs with accounts and antenna claims off, so the
 * account, the claim config, /station and every photo route are answered by
 * Playwright in the shapes of cmd/server (station_photos.go,
 * station_photos_manage.go, antenna_claims.go), from one in-test model of
 * the node's photos that the writes change the way the ingestor does
 * (approve places a photo last, or first with "make primary when approved";
 * an order rewrites the positions; the cover is the first approved photo).
 * Nothing is written to the server.
 *
 * Asserts:
 *   0. the owner's strip and "Upload photo" are in the station card's
 *      Edit (#1306 M2), under its fields: a bottom sheet on a phone, in
 *      place of the card on a desktop, with &edit=1 in the URL;
 *   1. owner, phone 375x560 light, cold start on Home, real taps: Edit,
 *      Upload photo, three photos chosen at once, three previews; Make primary when
 *      approved on the second; Upload 3 photos sends them one at a time
 *      (never two at once), each with its progress bar, the second with
 *      ?primary=1; the strip then lists the three as waiting for review;
 *      44 px, no sideways scroll;
 *   2. the cap: with 4 of 5 waiting, choosing 3 queues 1 and says 2 were
 *      left out; a 503 with Retry-After pauses the queue and it goes on;
 *   3. admin, desktop 1280x800 dark: the Photos view grouped by node, the
 *      images asked as ?size=thumb, Approve all waits for every tick; the
 *      admin approves 2 (one by its row, one by Approve all after a reject)
 *      and rejects 1; a photo uploaded after the list was drawn is not
 *      approved by Approve all (review F1: the request names the photos
 *      shown) and waits, unticked; a tap on a thumbnail fetches the full
 *      image;
 *   4. owner, phone 375x560 dark, real taps: ★ on the second approved photo
 *      makes it the primary (POST order, the station card's cover follows),
 *      ▶ moves a photo, Remove asks first and sends DELETE; Cancel closes
 *      Edit and drops it from the URL;
 *   5. visitor, phone 375x560 dark, real taps: the card's cover is the
 *      primary; the gallery shows lazy thumbnails, no full image; a tap
 *      opens the lightbox with the full image of that photo and its
 *      neighbours only; a finger swipe moves to the next; the link names
 *      the photo; Close gives the focus back; desktop 1280x800 light: the
 *      arrow keys wrap, Esc closes only the lightbox; a cold deep link
 *      #/nodes/{pk}?photo={id} opens that photo; a theme-refresh under the
 *      open lightbox leaves it on top of the gallery (#1409);
 *   6. privacy: a visitor never asks the owner routes and sees no strip, no
 *      pending or rejected photo (a deep link to one opens nothing); a
 *      non-admin on the admin page sees the key form only and no photo
 *      request is made; a hidden identity (#1023, /station 404) shows no
 *      section, no photo and opens nothing from a deep link.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1304-photos-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots for browser validation.
 *   E2E_ONLY=regex … runs the matching steps only (local iteration).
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
const ONLY = process.env.E2E_ONLY ? new RegExp(process.env.E2E_ONLY) : null;
const ADMIN_KEY = 'e2e-photo-admin-key-0123456789abcd';
const SECTION = '[data-testid="antenna-claim"]';
const STRIP = '[data-testid="ac-owner-photos"]';
const PITEM = '[data-testid="ac-owner-pitem"]';
const UPLOAD = '[data-testid="ac-photo-upload"]';
const OPEN = '[data-testid="ac-owner-photo-open"]';
const SEND = '[data-testid="ac-photo-send"]';
const PSTATUS = '[data-testid="ac-photo-status"]';
const THUMB = '[data-testid="station-card-thumb"]';
const GALLERY = '[data-testid="station-card-gallery"]';
const LIGHTBOX = '[data-testid="photo-lightbox"]';
const LB_IMG = '[data-testid="photo-lightbox-img"]';

let passed = 0, failed = 0;
async function step(name, fn) {
  if (ONLY && !ONLY.test(name)) return;
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const json = (body, status) => ({ status: status || 200, contentType: 'application/json', body: JSON.stringify(body) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── The fake photo service ───────────────────────────────────────────────
// One model per browser context: the node's photos and every request the
// page made. o.photos: the starting photos as [status, extra]; o.signedIn:
// the account is the node's verified owner; o.hidden: the node answers the
// #743 404 (a hidden identity); o.upload(n): a custom answer for the n-th
// upload.
function photoModel(pk, o) {
  let seq = 0, req = 0, clock = Date.UTC(2026, 11, 1);
  const m = { pk, photos: [], log: [], uploads: [], writes: [], images: [], inFlight: 0, mostInFlight: 0, waits: [] };
  const id = () => (0xa000 + (++seq)).toString(16).padStart(16, '0');
  m.add = (status, extra) => {
    const p = Object.assign({ id: id(), status, position: 0, primaryOnApprove: false, createdAt: ++clock, width: 1600, height: 1200 }, extra);
    if (status === 'approved') { p.approvedAt = ++clock; p.position = m.approved().length; }
    m.photos.push(p);
    return p;
  };
  m.approved = () => m.photos.filter((p) => p.status === 'approved').sort((a, b) => a.position - b.position || a.approvedAt - b.approvedAt);
  m.pending = () => m.photos.filter((p) => p.status === 'pending').sort((a, b) => a.createdAt - b.createdAt);
  m.byId = (x) => m.photos.find((p) => p.id === x);
  m.approve = (p) => {
    const ap = m.approved();
    p.status = 'approved';
    p.approvedAt = ++clock;
    p.position = p.primaryOnApprove ? (ap.length ? ap[0].position - 1 : 0) : (ap.length ? ap[ap.length - 1].position + 1 : 0);
  };
  m.remove = (p) => { m.photos = m.photos.filter((x) => x !== p); };
  m.station = () => {
    const ap = m.approved();
    return { details: { antennaType: 'omni' }, approvedAt: Date.UTC(2026, 10, 1),
      photos: ap.map((p) => ({ id: p.id, width: p.width, height: p.height, approvedAt: p.approvedAt })),
      coverPhotoId: ap.length ? ap[0].id : undefined };
  };
  m.ownerList = () => ({ photos: m.approved().map((p, i) => ({ id: p.id, status: 'approved', position: p.position, primary: i === 0, createdAt: p.createdAt, approvedAt: p.approvedAt }))
    .concat(m.pending().map((p) => ({ id: p.id, status: 'pending', position: 0, primaryOnApprove: p.primaryOnApprove || undefined, createdAt: p.createdAt }))),
    maxPendingPerNode: 5, maxApprovedPerNode: 8 });
  m.adminList = () => m.photos.slice().sort((a, b) => b.createdAt - a.createdAt).map((p) => ({ id: p.id, claimId: 'c'.repeat(16), pubkey: pk,
    name: 'Roof <b>mast</b>', role: 'repeater', status: p.status, claimStatus: 'approved', servable: true, bytes: 250000, width: p.width,
    height: p.height, createdAt: p.createdAt, reviewedAt: p.approvedAt, position: p.position, primary: p.status === 'approved' && m.approved()[0] === p }));
  m.rid = () => 'r' + (++req).toString(16).padStart(15, '0');
  (o.photos || []).forEach(([s, extra]) => m.add(s, extra));
  return m;
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1304 M3 station photo UI against ${BASE} ===\n`);

  const nodes = await (await fetch(BASE + '/api/nodes?limit=500')).json();
  const placed = (nodes.nodes || []).filter((n) => (n.role === 'repeater' || n.role === 'room') && n.lat && n.lon);
  assert(placed.length >= 2, 'the fixture needs two positioned repeaters');
  const PK = placed[0].public_key;
  const HIDDEN_PK = placed[1].public_key;
  let tinyJpeg = null;

  async function newCtx(o) {
    o = o || {};
    const ctx = await browser.newContext({ viewport: o.viewport || { width: 1280, height: 800 }, hasTouch: !!o.touch, isMobile: !!o.touch });
    const m = photoModel(PK, o);
    const jpeg = () => ({ status: 200, contentType: 'image/jpeg', body: tinyJpeg, headers: { 'Cache-Control': 'no-store' } });
    await ctx.route((u) => u.pathname.startsWith('/api/'), async (route) => {
      const r = route.request();
      const u = new URL(r.url());
      const p = u.pathname, method = r.method();
      m.log.push(method + ' ' + p + u.search);
      let mm;
      if (p === '/api/antenna-claims/config') return route.fulfill(json({ enabled: true, detailsEnabled: true, autoApproveDetails: false, photosEnabled: true,
        maxPendingPerNode: 5, maxApprovedPerNode: 8, pollInitialMs: 150, pollBackoff: 1, pollMaxMs: 150, pollMaxAttempts: 400, adminDefaultFilter: 'proven' }));
      if (p === '/api/account/config') return route.fulfill(json({ enabled: !!o.signedIn, available: !!o.signedIn, sessionDays: 30, loginCodeMinutes: 15,
        maxMyNodes: 200, companionSignIn: false, signatureAdd: false }));
      if (p === '/api/account') {
        if (!o.signedIn) return route.fulfill(json({ error: 'not signed in' }, 401));
        return route.fulfill(json({ accountId: 'acct-e2e', identityPrefix: '', myNodes: [], limits: { maxMyNodes: 200 },
          links: [{ id: 'link-e2e', pubkey: PK, tier: 'verified', via: 'advert', createdAt: Date.UTC(2026, 10, 1) }] }));
      }
      if ((mm = p.match(/^\/api\/nodes\/([0-9a-f]{64})\/(station|antenna)$/))) {
        if (o.hidden || mm[1] !== PK) return route.fulfill(json({ error: 'Not found' }, 404));
        return route.fulfill(json(mm[2] === 'station' ? m.station() : { antennaM: 12, antennaSource: 'owner', assumed: false }));
      }
      if ((mm = p.match(/^\/api\/nodes\/[0-9a-f]{64}\/photo\/([0-9a-f]{16})\.jpg$/))) {
        const ph = m.byId(mm[1]);
        m.images.push('public ' + mm[1] + (u.search || ' full'));
        // The public route serves approved photos only (anything else 404).
        if (!ph || ph.status !== 'approved') return route.fulfill(json({ error: 'photo not found' }, 404));
        return route.fulfill(jpeg());
      }
      if (p.startsWith('/api/account/nodes/' + PK + '/')) {
        if (!o.signedIn) return route.fulfill(json({ error: 'sign in' }, 401));
        const rest = p.slice(('/api/account/nodes/' + PK).length);
        if (rest === '/history' && method === 'GET') return route.fulfill(json({ pubkey: PK, entries: [], photoChanges: [] }));
        if (rest === '/photos' && method === 'GET') return route.fulfill(json(m.ownerList()));
        if ((mm = rest.match(/^\/photos\/([0-9a-f]{16})\.jpg$/))) { m.images.push('owner ' + mm[1] + u.search); return route.fulfill(jpeg()); }
        if (rest === '/photo' && method === 'POST') {
          m.uploads.push({ primary: u.searchParams.get('primary') === '1', type: r.headers()['content-type'], bytes: (r.postDataBuffer() || []).length });
          const n = m.uploads.length;
          m.inFlight++;
          m.mostInFlight = Math.max(m.mostInFlight, m.inFlight);
          await sleep(350); // a decode on the server: a second upload meanwhile would overlap
          m.inFlight--;
          const custom = o.upload && o.upload(n, m);
          if (custom) return route.fulfill(custom);
          const ph = m.add('pending', { primaryOnApprove: m.uploads[n - 1].primary });
          return route.fulfill(json({ photoId: ph.id, status: 'queued', width: 64, height: 48 }, 202));
        }
        if (rest === '/photos/order' && method === 'POST') {
          const body = JSON.parse(r.postData() || '{}');
          m.writes.push('order ' + body.order.join(','));
          body.order.forEach((x, i) => { m.byId(x).position = i; });
          return route.fulfill(json({ requestId: m.rid() }, 202));
        }
        if ((mm = rest.match(/^\/photos\/([0-9a-f]{16})\/primary-on-approve$/)) && method === 'POST') {
          const body = JSON.parse(r.postData() || '{}');
          m.writes.push('primary-on-approve ' + mm[1] + ' ' + body.on);
          m.byId(mm[1]).primaryOnApprove = body.on;
          return route.fulfill(json({ requestId: m.rid() }, 202));
        }
        if ((mm = rest.match(/^\/photos\/([0-9a-f]{16})$/)) && method === 'DELETE') {
          m.writes.push('remove ' + mm[1]);
          m.remove(m.byId(mm[1]));
          return route.fulfill(json({ requestId: m.rid() }, 202));
        }
        return route.fulfill(json({ error: 'unexpected ' + method + ' ' + rest }, 500));
      }
      if ((mm = p.match(/^\/api\/antenna-claims\/photos\/([0-9a-f]{16})$/))) {
        const ph = m.byId(mm[1]);
        return route.fulfill(ph ? json({ status: ph.status }) : json({ error: 'photo not found' }, 404));
      }
      // A queued write is applied at once: the status route answers 404.
      if (p.startsWith('/api/antenna-claims/requests/')) return route.fulfill(json({ error: 'not found' }, 404));
      if (p.startsWith('/api/admin/antenna-claims')) {
        if (r.headers()['x-api-key'] !== ADMIN_KEY) return route.fulfill(json({ error: 'unauthorized' }, 401));
        if (p === '/api/admin/antenna-claims/photos') return route.fulfill(json({ photos: m.adminList(), enabled: true }));
        if ((mm = p.match(/^\/api\/admin\/antenna-claims\/photos\/([0-9a-f]{16})$/))) { m.images.push('admin ' + mm[1] + (u.search || ' full')); return route.fulfill(jpeg()); }
        if ((mm = p.match(/^\/api\/admin\/antenna-claims\/photos\/([0-9a-f]{16})\/(approve|reject)$/))) {
          m.writes.push('admin ' + mm[2] + ' ' + mm[1]);
          const ph = m.byId(mm[1]);
          if (mm[2] === 'approve') m.approve(ph); else m.remove(ph);
          return route.fulfill(json({ requestId: m.rid() }, 202));
        }
        if (p === '/api/admin/antenna-claims/nodes/' + PK + '/photos/approve') {
          // As cmd/server and the ingestor (#1304 M3 review F1): the body
          // names the photos the page showed; only those still pending are
          // approved, any other pending photo stays pending.
          let ids = null;
          try { ids = JSON.parse(r.postData() || 'null').photoIds; } catch (_) {}
          if (!Array.isArray(ids) || !ids.length) return route.fulfill(json({ error: 'invalid request body' }, 400));
          m.writes.push('admin approve-node ' + ids.join(','));
          const shown = m.pending().filter((ph) => ids.includes(ph.id));
          if (!shown.length) return route.fulfill(json({ error: 'none of the photos shown waits for review any more' }, 409));
          shown.forEach(m.approve);
          return route.fulfill(json({ requestId: m.rid() }, 202));
        }
        if (p === '/api/admin/antenna-claims') return route.fulfill(json({ claims: [], enabled: true }));
      }
      return route.fallback();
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
    page.on('pageerror', (e) => errors.push(String(e)));
    if (!tinyJpeg) tinyJpeg = await JPEG.makeJpeg(page, 64, 48, 0.8);
    const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
    return { ctx, page, m, errors, tap };
  }

  // coldToNode: a cold start on Home, then More, Nodes and the node's row
  // by real taps (a phone), as a visitor reaches it.
  async function coldToNode(c, pk) {
    await c.page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await c.page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
    await c.tap('[data-bottom-nav-tab="more"]');
    await c.tap('[data-bottom-nav-more-route="nodes"]');
    await c.page.waitForSelector('tr[data-key="' + pk + '"]', { timeout: 15000 });
    await c.tap('tr[data-key="' + pk + '"]', 30);
  }
  // openEdit opens the owner's Edit from the station card (#1306 M2, real
  // tap or click): the photo strip and "Upload photo" live in Edit, under
  // its fields, in a bottom sheet on a phone (≤ 640 px) and in place of
  // the card on a desktop. Asserts that placement.
  async function openEdit(c, phone) {
    const EDIT = SECTION + ' [data-testid="station-card-edit"]';
    await c.page.waitForSelector(EDIT, { timeout: 15000 });
    if (phone) await c.tap(EDIT); else await c.page.click(EDIT);
    await c.page.waitForSelector(STRIP + ':visible', { timeout: 15000 });
    const where = await c.page.evaluate(([strip]) => {
      const s = document.querySelector(strip);
      const edit = s.closest('[data-testid="ac-edit"]');
      const block = s.closest('[data-testid="ac-owner-photo"]');
      const kids = edit ? [...edit.children] : [];
      const sheet = s.closest('[data-testid="station-edit-sheet"]');
      const card = document.querySelector('[data-testid="station-card"]');
      return { inEdit: !!edit, underFields: !!block && kids.indexOf(block) === kids.findIndex((k) => k.matches('.ac-edit-body')) + 1,
        sheet: !!(sheet && sheet.open), cardHidden: !card || !card.offsetParent, hash: location.hash };
    }, [STRIP]);
    assert(where.inEdit && where.underFields, 'the strip sits in Edit, under its fields: ' + JSON.stringify(where));
    if (phone) assert(where.sheet, 'a phone shows Edit in the sheet: ' + JSON.stringify(where));
    else assert(!where.sheet && where.cardHidden, 'a desktop shows Edit in place of the card: ' + JSON.stringify(where));
    assert(/[?&]edit=1/.test(where.hash), 'Edit is in the URL: ' + where.hash);
  }
  async function shot(page, name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, '1304-' + name + '.png') });
  }
  // fits: the control is at least 44 px high and inside the viewport.
  async function fits(page, sel, vpWidth) {
    const bs = await page.locator(sel).evaluateAll((els) => els.filter((e) => e.offsetParent).map((e) => e.getBoundingClientRect().toJSON()));
    assert(bs.length, sel + ' not visible');
    for (const b of bs) assert(b.height >= 44 && b.width >= 44 && b.x >= 0 && b.x + b.width <= vpWidth + 0.5, sel + ' ' + JSON.stringify(b));
  }
  const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
  const stripIds = (page) => page.$$eval(PITEM, (ls) => ls.map((l) => l.getAttribute('data-status') + ':' + l.getAttribute('data-photo-id')));
  async function chooseFiles(c, sel, files) {
    const chooser = c.page.waitForEvent('filechooser');
    await c.tap(sel);
    const fc = await chooser;
    assert(fc.isMultiple(), 'the file picker takes several photos');
    await fc.setFiles(files);
  }
  // swipe: a real finger swipe across el, dx px sideways (touch events
  // through CDP, which Chromium turns into pointer events).
  async function swipe(page, sel, dx) {
    const b = await page.locator(sel).boundingBox();
    const x = b.x + b.width / 2, y = b.y + b.height / 2;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * i / 8, y: y + i }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
  }
  const lbPhoto = (page) => page.$eval(LB_IMG, (i) => (i.getAttribute('src').match(/\/photo\/([0-9a-f]{16})\.jpg/) || [])[1]);

  // ── 1. Upload three photos in a row ─────────────────────────────────────
  await step('owner 375x560 light, cold start, real taps: three photos at once, one at a time with progress, then waiting in the strip', async () => {
    const c = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'light', signedIn: true, photos: [['approved']] });
    const { page, m } = c;
    await coldToNode(c, PK);
    await openEdit(c, true);
    assert(JSON.stringify(await stripIds(page)) === JSON.stringify(['approved:' + m.photos[0].id]), 'strip ' + await stripIds(page));
    await c.tap(OPEN);
    // The first tap opens the picker in Chromium too; choose by Choose photos.
    await page.waitForSelector(UPLOAD + ':visible');
    const files = [];
    for (let i = 0; i < 3; i++) files.push({ name: 'mast' + i + '.jpg', mimeType: 'image/jpeg', buffer: await JPEG.makeJpeg(page, 640 + i * 10, 480, 0.85) });
    await chooseFiles(c, '[data-testid="ac-photo-choose"]', files);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ac-photo-item"][data-state="ready"]').length === 3, null, { timeout: 15000 });
    assert(await page.textContent(SEND) === 'Upload 3 photos', 'send label ' + await page.textContent(SEND));
    await c.tap('[data-testid="ac-photo-item"]:nth-child(2) label:has([data-testid="ac-photo-primary"])');
    assert(await page.isChecked('[data-testid="ac-photo-item"]:nth-child(2) [data-testid="ac-photo-primary"]'), 'primary ticked');
    await fits(page, SEND, 375);
    await shot(page, 'upload-three-375-light');
    await c.tap(SEND);
    // Each item shows its progress bar while it goes.
    await page.waitForSelector('[data-testid="ac-photo-item"]:nth-child(1) [data-testid="ac-photo-progress"]:visible', { timeout: 5000 });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="ac-photo-item"]')].every((li) => /waiting for review/i.test(li.textContent)),
      null, { timeout: 20000 });
    await shot(page, 'upload-done-375-light');
    assert(m.uploads.length === 3, 'uploads ' + m.uploads.length);
    assert(m.mostInFlight === 1, 'uploads at once: ' + m.mostInFlight);
    assert(JSON.stringify(m.uploads.map((u) => u.primary)) === '[false,true,false]', 'primary flags ' + JSON.stringify(m.uploads));
    assert(m.uploads.every((u) => u.type === 'image/jpeg' && u.bytes > 100), JSON.stringify(m.uploads));
    const bars = await page.$$eval('[data-testid="ac-photo-progress"]', (bs) => bs.map((b) => b.value));
    assert(bars.every((v) => v === 100), 'progress ' + bars);
    assert(/3 photos: 3 waiting for review/.test(await page.textContent(PSTATUS)), await page.textContent(PSTATUS));
    // The strip reads the list again once the site stored the uploads.
    await page.waitForFunction((s) => document.querySelectorAll(s + '[data-status="pending"]').length === 3, PITEM, { timeout: 10000 });
    const pend = await page.$$eval(PITEM + '[data-status="pending"]', (ls) => ls.map((l) => [l.textContent.includes('Waiting for review'), !!l.querySelector('[data-act="primary-on-approve"]:checked')]));
    assert(JSON.stringify(pend) === '[[true,false],[true,true],[true,false]]', JSON.stringify(pend));
    assert(m.images.some((x) => x.startsWith('owner ') && x.endsWith('?size=thumb')), 'owner thumbnails ' + m.images);
    assert(await sideways(page) <= 0, 'sideways scroll');
    await fits(page, PITEM + ' button', 375);
    await shot(page, 'strip-pending-375-light');
    assert(!c.errors.length, c.errors.join('\n'));
    await c.ctx.close();
  });

  // ── 2. The cap, and Retry-After ─────────────────────────────────────────
  await step('owner 1280x800 light: at 4 of 5 waiting, 3 chosen queue 1 and say 2 were left out; a 503 with Retry-After waits and goes on', async () => {
    let refusedOnce = false;
    const c = await newCtx({ signedIn: true, theme: 'light', photos: [['approved'], ['pending'], ['pending'], ['pending'], ['pending']],
      upload: (n) => {
        if (refusedOnce) return null;
        refusedOnce = true;
        return { status: 503, contentType: 'application/json', headers: { 'Retry-After': '1' }, body: JSON.stringify({ error: 'photo processing is busy' }) };
      } });
    const { page, m } = c;
    await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
    await openEdit(c, false);
    await page.waitForFunction((s) => document.querySelectorAll(s).length === 5, PITEM, { timeout: 15000 });
    assert(/4 of 5 photos wait for review/.test(await page.textContent('[data-testid="ac-owner-photos-note"]')), 'note');
    await page.click(OPEN);
    await page.waitForSelector(UPLOAD + ':visible');
    const f = await JPEG.makeJpeg(page, 300, 200, 0.8);
    const chooser = page.waitForEvent('filechooser');
    await page.click('[data-testid="ac-photo-choose"]');
    await (await chooser).setFiles([1, 2, 3].map((i) => ({ name: 'p' + i + '.jpg', mimeType: 'image/jpeg', buffer: f })));
    await page.waitForSelector('[data-testid="ac-photo-item"][data-state="ready"]', { timeout: 10000 });
    assert(await page.locator('[data-testid="ac-photo-item"]').count() === 1, 'only the free place is queued');
    assert(/2 photos were left out/.test(await page.textContent('[data-testid="ac-photo-cap"]')), 'cap line');
    await page.click(SEND);
    await page.waitForFunction((s) => /busy\. Trying again/i.test(document.querySelector(s).textContent), PSTATUS, { timeout: 5000 });
    await page.waitForFunction((s) => /waiting for review/i.test(document.querySelector(s).textContent), PSTATUS, { timeout: 10000 });
    assert(m.uploads.length === 2, 'the same photo sent again after the pause: ' + m.uploads.length);
    // Full now: choosing again queues nothing and says why.
    await page.waitForFunction((s) => document.querySelectorAll(s + '[data-status="pending"]').length === 5, PITEM, { timeout: 10000 });
    const chooser2 = page.waitForEvent('filechooser');
    await page.click('[data-testid="ac-photo-choose"]');
    await (await chooser2).setFiles([{ name: 'p.jpg', mimeType: 'image/jpeg', buffer: f }]);
    await page.waitForFunction((s) => /already has 5 photos waiting for review/.test(document.querySelector(s).textContent), PSTATUS, { timeout: 5000 });
    assert(await page.locator(SEND + ':visible').count() === 0, 'Upload offered at the cap');
    assert(!c.errors.length, c.errors.join('\n'));
    await c.ctx.close();
  });

  // ── 3. The admin queue by node ──────────────────────────────────────────
  await step('admin 1280x800 dark: grouped by node, thumbnails, approve 2 and reject 1 (Approve all after every tick)', async () => {
    const c = await newCtx({ theme: 'dark', photos: [['approved'], ['pending'], ['pending'], ['pending']] });
    const { page, m } = c;
    const [, p1, p2, p3] = m.photos;
    await page.goto(BASE + '/#/tools/antenna-claims?filter=photos', { waitUntil: 'domcontentloaded' });
    await page.fill('[data-testid="ac-admin-key"]', ADMIN_KEY);
    await page.press('[data-testid="ac-admin-key"]', 'Enter');
    await page.waitForSelector('[data-testid="ac-photo-group"]', { timeout: 10000 });
    assert(await page.locator('[data-testid="ac-photo-group"]').count() === 1, 'one group for the node');
    assert(await page.textContent('[data-testid="ac-photo-group"] .ac-photo-group-name') === 'Roof <b>mast</b>', 'the node name is text');
    const order = await page.$$eval('[data-testid="ac-photo-group"] .ac-photo-item', (ls) => ls.map((l) => l.getAttribute('data-photo-id')));
    assert(JSON.stringify(order) === JSON.stringify([p1.id, p2.id, p3.id, m.photos[0].id]), 'pending first, in upload order: ' + order);
    // The rows near the screen fetch their image, as a thumbnail.
    await page.waitForFunction(() => (document.querySelector('.ac-photo-item img') || {}).src.startsWith('blob:'), null, { timeout: 10000 });
    const adminImgs = m.images.filter((x) => x.startsWith('admin '));
    assert(adminImgs.length >= 1 && adminImgs.every((x) => x.endsWith('?size=thumb')), 'admin images ' + m.images);
    const all = '[data-testid="ac-photo-approve-node"]';
    assert(await page.isDisabled(all), 'Approve all before any tick');
    // Approve p1 by its own row.
    const row = (id) => '.ac-photo-item[data-photo-id="' + id + '"]';
    await page.check(row(p1.id) + ' [data-testid="ac-photo-checked"]');
    await page.click(row(p1.id) + ' [data-decide="approve"]');
    await page.waitForFunction((s) => document.querySelector(s) && document.querySelector(s).getAttribute('data-status') === 'approved', row(p1.id), { timeout: 10000 });
    // Reject p2.
    await page.click(row(p2.id) + ' [data-decide="reject"]');
    await page.waitForFunction((s) => !document.querySelector(s), row(p2.id), { timeout: 10000 });
    // Approve all: p3 alone waits now; only after its tick.
    assert(await page.isDisabled(all), 'Approve all before the tick');
    await page.check(row(p3.id) + ' [data-testid="ac-photo-checked"]');
    assert(!(await page.isDisabled(all)), 'Approve all after every tick');
    await fits(page, all, 1280);
    await shot(page, 'admin-grouped-1280-dark');
    // Review F1: the owner uploads p4 after the list was drawn. Approve all
    // must approve only what the administrator saw and ticked (p3); p4
    // stays pending and shows up unticked in the refreshed list.
    const p4 = m.add('pending');
    await page.click(all);
    await page.waitForFunction((s) => document.querySelector(s) && document.querySelector(s).getAttribute('data-status') === 'approved', row(p3.id), { timeout: 10000 });
    assert(JSON.stringify(m.writes) === JSON.stringify(['admin approve ' + p1.id, 'admin reject ' + p2.id, 'admin approve-node ' + p3.id]), 'writes ' + m.writes);
    assert(m.approved().length === 3 && !m.byId(p2.id), 'approved 2 of the 3, rejected 1');
    assert(m.byId(p4.id).status === 'pending', 'the photo uploaded after the list was drawn was approved unseen');
    await page.waitForSelector(row(p4.id) + '[data-status="pending"]', { timeout: 10000 });
    assert(await page.isDisabled(all), 'Approve all for the new photo before its tick');
    // A tap on a thumbnail fetches the full image into the row.
    const before = m.images.length;
    await page.click(row(p1.id) + ' .ac-photo-review-link');
    await page.waitForFunction((s) => document.querySelector(s + ' .ac-photo-review-link').getAttribute('data-size') === 'full', row(p1.id), { timeout: 5000 });
    const fullAsked = m.images.filter((x) => x.endsWith(' full'));
    assert(fullAsked.join() === 'admin ' + p1.id + ' full' && m.images.slice(before).includes(fullAsked[0]), 'full image ' + m.images);
    assert(!c.errors.length, c.errors.join('\n'));
    await c.ctx.close();
  });

  // ── 4. The owner's strip: ★, ▶ and Remove ───────────────────────────────
  await step('owner 375x560 dark, real taps: ★ makes the second photo primary (the card follows), ▶ moves one, Remove asks first', async () => {
    const c = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'dark', signedIn: true,
      photos: [['approved'], ['approved'], ['approved'], ['pending']] });
    const { page, m } = c;
    const [a, b, d, pend] = m.photos;
    await coldToNode(c, PK);
    await openEdit(c, true);
    await page.waitForFunction((s) => document.querySelectorAll(s).length === 4, PITEM, { timeout: 15000 });
    const it = (id) => PITEM + '[data-photo-id="' + id + '"]';
    assert(await page.getAttribute(it(a.id) + ' [data-act="primary"]', 'aria-pressed') === 'true', 'A is the primary');
    await c.tap(it(b.id) + ' [data-act="primary"]');
    await page.waitForFunction(([s, id]) => (document.querySelector(s) || {}).getAttribute && document.querySelector(s).getAttribute('data-photo-id') === id, [PITEM, b.id], { timeout: 10000 });
    assert(m.writes[0] === 'order ' + [b.id, a.id, d.id].join(','), 'order ' + m.writes);
    assert(JSON.stringify((await stripIds(page)).slice(0, 3)) === JSON.stringify(['approved:' + b.id, 'approved:' + a.id, 'approved:' + d.id]), 'strip order');
    // ▶ on the (new) second photo, A, moves it after D.
    await c.tap(it(a.id) + ' [data-act="right"]');
    await page.waitForFunction(([s, id]) => document.querySelectorAll(s)[2].getAttribute('data-photo-id') === id, [PITEM, a.id], { timeout: 10000 });
    assert(m.writes[1] === 'order ' + [b.id, d.id, a.id].join(','), 'move ' + m.writes);
    // Remove the pending photo: the first tap only asks.
    await c.tap(it(pend.id) + ' [data-act="remove"]');
    assert(/Confirm remove/.test(await page.textContent(it(pend.id) + ' [data-act="remove"]')), 'confirm step');
    assert(m.writes.length === 2, 'nothing sent on the first tap');
    await c.tap(it(pend.id) + ' [data-act="remove"]');
    await page.waitForFunction((s) => !document.querySelector(s), it(pend.id), { timeout: 10000 });
    assert(m.writes[2] === 'remove ' + pend.id, 'remove ' + m.writes);
    await fits(page, PITEM + ' button', 375);
    assert(await sideways(page) <= 0, 'sideways scroll');
    await shot(page, 'strip-375-dark');
    // The station card's cover is the new primary (the same rule as the
    // map popup and the share card: coverPhotoId). Cancel closes Edit
    // (#1306 M2) and drops it from the URL, so the reload shows the card.
    await c.tap(SECTION + ' [data-testid="ac-edit-cancel"]');
    await page.waitForSelector(SECTION + ' [data-testid="station-edit-sheet"]', { state: 'detached' });
    assert(!/[?&]edit=/.test(page.url()), 'Cancel left Edit in the URL: ' + page.url());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector(THUMB + ' img', { timeout: 15000 });
    assert((await page.getAttribute(THUMB + ' img', 'src')).includes('/photo/' + b.id + '.jpg'), 'the cover is the new primary');
    assert(!c.errors.length, c.errors.join('\n'));
    await c.ctx.close();
  });

  // ── 5. The public gallery and lightbox ──────────────────────────────────
  await step('visitor 375x560 dark, real taps: cover, lazy gallery, the lightbox fetches only the photo and its neighbours, a swipe moves, Close returns', async () => {
    const c = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'dark',
      photos: [['approved'], ['approved'], ['approved'], ['approved'], ['approved'], ['pending']] });
    const { page, m } = c;
    const ids = m.approved().map((p) => p.id);
    await coldToNode(c, PK);
    await page.waitForSelector(THUMB + ' img', { timeout: 15000 });
    assert((await page.getAttribute(THUMB + ' img', 'src')).includes(ids[0]), 'the cover is the primary');
    await c.tap(THUMB);
    await page.waitForSelector(GALLERY + '[open] .ac-photo img');
    const lazy = await page.$$eval(GALLERY + ' .ac-photo img', (is) => is.map((i) => i.loading));
    assert(lazy.length === 5 && lazy.every((l) => l === 'lazy'), 'lazy thumbnails ' + lazy);
    assert(!m.images.some((x) => x.endsWith(' full')), 'no full image before the lightbox: ' + m.images);
    await c.tap(GALLERY + ' .ac-photo-fig:nth-child(2) .ac-photo', 30);
    await page.waitForSelector(LIGHTBOX + '[open]');
    await page.waitForFunction((s) => { const i = document.querySelector(s); return i && i.complete && i.naturalWidth > 0; }, LB_IMG);
    assert(await lbPhoto(page) === ids[1], 'opened at the tapped photo');
    await sleep(300);
    const fulls = m.images.filter((x) => x.endsWith(' full')).map((x) => x.split(' ')[1]).sort();
    assert(JSON.stringify(fulls) === JSON.stringify([ids[0], ids[1], ids[2]].sort()), 'full images: the photo and its neighbours only: ' + fulls);
    assert(page.url().includes('photo=' + ids[1]), 'the link names the photo: ' + page.url());
    await fits(page, '[data-testid="photo-lightbox-close"]', 375);
    await fits(page, '[data-testid="photo-lightbox-next"]', 375);
    await shot(page, 'lightbox-375-dark');
    await swipe(page, '[data-testid="photo-lightbox-stage"]', -160);
    await page.waitForFunction(([s, id]) => (document.querySelector(s).getAttribute('src') || '').includes(id), [LB_IMG, ids[2]], { timeout: 5000 });
    await swipe(page, '[data-testid="photo-lightbox-stage"]', 160);
    await page.waitForFunction(([s, id]) => (document.querySelector(s).getAttribute('src') || '').includes(id), [LB_IMG, ids[1]], { timeout: 5000 });
    assert(await page.textContent('[data-testid="photo-lightbox-count"]') === '2 / 5', 'count');
    await c.tap('[data-testid="photo-lightbox-close"]');
    await page.waitForSelector(LIGHTBOX, { state: 'detached' });
    assert(await page.evaluate(() => document.activeElement && document.activeElement.matches('.ac-photo')), 'the focus is back on the thumbnail');
    assert(await page.locator(GALLERY + '[open]').count() === 1, 'the gallery stays open');
    assert(!page.url().includes('photo='), 'the link drops the photo: ' + page.url());
    assert(!m.log.some((l) => l.includes('/api/account/nodes/')), 'a visitor asked an owner route');
    assert(await page.locator(STRIP).count() === 0, 'a visitor sees the owner strip');
    assert(!m.images.some((x) => x.includes(m.pending()[0].id)), 'the pending photo was asked');
    assert(!c.errors.length, c.errors.join('\n'));
    await c.ctx.close();
  });

  await step('visitor 1280x800 light: the arrow keys wrap, Esc closes only the lightbox; a cold deep link opens the photo', async () => {
    const c = await newCtx({ theme: 'light', photos: [['approved'], ['approved'], ['approved']] });
    const { page, m } = c;
    const ids = m.approved().map((p) => p.id);
    await page.goto(BASE + '/#/nodes/' + PK + '?photo=' + ids[2], { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(LIGHTBOX + '[open]', { timeout: 15000 });
    assert(await lbPhoto(page) === ids[2], 'the deep link opens its photo');
    await page.keyboard.press('ArrowRight');
    assert(await lbPhoto(page) === ids[0], 'after the last comes the first');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    assert(await lbPhoto(page) === ids[1], 'ArrowLeft');
    await shot(page, 'lightbox-1280-light');
    await page.keyboard.press('Escape');
    await page.waitForSelector(LIGHTBOX, { state: 'detached' });
    assert(/#\/nodes\//.test(page.url()) && !page.url().includes('photo='), 'Esc stays on the node page: ' + page.url());
    // From the card: the gallery, a thumbnail, Esc back to the gallery.
    await page.click(THUMB);
    await page.waitForSelector(GALLERY + '[open]');
    await page.click(GALLERY + ' .ac-photo-fig:nth-child(3) .ac-photo');
    await page.waitForSelector(LIGHTBOX + '[open]');
    await page.keyboard.press('Escape');
    await page.waitForSelector(LIGHTBOX, { state: 'detached' });
    assert(await page.locator(GALLERY + '[open]').count() === 1, 'Esc closed the gallery too');
    assert(!c.errors.length, c.errors.join('\n'));
    await c.ctx.close();
  });

  // #1409: a theme-refresh rebuilds the node page and adopt() closes and
  // reopens the section's open dialogs. The reopened gallery landed on top
  // of the lightbox, so Esc closed the gallery and left the lightbox. The
  // page's own boot-time refresh did it when it came late.
  for (const combo of [{ viewport: { width: 1280, height: 800 }, theme: 'light' }, { viewport: { width: 375, height: 560 }, touch: true, theme: 'dark' }]) {
    await step('visitor ' + combo.viewport.width + 'x' + combo.viewport.height + ' ' + combo.theme + ': a theme-refresh with the lightbox open keeps it on top of the gallery; Esc closes only the lightbox', async () => {
      const c = await newCtx(Object.assign({ photos: [['approved'], ['approved'], ['approved']] }, combo));
      const { page, m } = c;
      const ids = m.approved().map((p) => p.id);
      await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(THUMB, { timeout: 15000 });
      await sleep(800); // past the boot-time refresh: this step fires its own
      if (combo.touch) await c.tap(THUMB); else await page.click(THUMB);
      await page.waitForSelector(GALLERY + '[open]');
      const third = GALLERY + ' .ac-photo-fig:nth-child(3) .ac-photo';
      if (combo.touch) await c.tap(third, 30); else await page.click(third);
      await page.waitForSelector(LIGHTBOX + '[open]');
      await page.focus('[data-testid="photo-lightbox-next"]');
      await page.evaluate((g) => {
        window.__oldSection = document.querySelector(g).closest('[data-testid="antenna-claim"]');
        window.dispatchEvent(new CustomEvent('theme-refresh'));
      }, GALLERY);
      // The new section has the gallery: adopt() has run.
      await page.waitForFunction((g) => { const d = document.querySelector(g); return d && d.open && d.closest('[data-testid="antenna-claim"]') !== window.__oldSection; }, GALLERY, { timeout: 10000 });
      await sleep(100); // the queued close events
      const st = await page.evaluate((lb) => {
        const d = document.querySelector(lb), i = d && d.querySelector('img').getBoundingClientRect();
        const top = d && document.elementFromPoint(innerWidth / 2, i.top + i.height / 2);
        return { open: !!d && d.open, onTop: !!d && d.contains(top), focus: document.activeElement && document.activeElement.getAttribute('data-testid') };
      }, LIGHTBOX);
      assert(JSON.stringify(st) === JSON.stringify({ open: true, onTop: true, focus: 'photo-lightbox-next' }), 'the lightbox after a theme-refresh: ' + JSON.stringify(st));
      assert(await lbPhoto(page) === ids[2] && page.url().includes('photo=' + ids[2]), 'the photo and its link stay: ' + page.url());
      await page.keyboard.press('Escape');
      await page.waitForSelector(LIGHTBOX, { state: 'detached', timeout: 5000 });
      assert(await page.locator(GALLERY + '[open]').count() === 1, 'Esc closed the gallery too');
      assert(!page.url().includes('photo='), 'the link drops the photo: ' + page.url());
      await page.keyboard.press('Escape');
      await page.waitForSelector(GALLERY + ':not([open])', { state: 'attached', timeout: 5000 });
      assert(/#\/nodes\/[0-9a-f]{64}/.test(page.url()), 'Esc left the node page: ' + page.url());
      assert(!c.errors.length, c.errors.join('\n'));
      await c.ctx.close();
    });
  }

  // ── 6. Privacy ───────────────────────────────────────────────────────────
  await step('privacy: a deep link to a pending photo opens nothing; a non-admin sees the key form only; a hidden node shows nothing', async () => {
    let c = await newCtx({ theme: 'dark', photos: [['approved'], ['pending']] });
    const pend = c.m.pending()[0];
    await c.page.goto(BASE + '/#/nodes/' + PK + '?photo=' + pend.id, { waitUntil: 'domcontentloaded' });
    await c.page.waitForSelector(THUMB + ' img', { timeout: 15000 });
    await sleep(500);
    assert(await c.page.locator(LIGHTBOX).count() === 0, 'a pending photo opened');
    assert(!c.m.images.some((x) => x.includes(pend.id)), 'the pending photo was asked');
    assert(await c.page.locator(STRIP).count() === 0 && !c.m.log.some((l) => l.includes('/api/account/nodes/')), 'owner UI for a visitor');
    // The admin page without the key: the key form, no photo, no request.
    await c.page.goto(BASE + '/#/tools/antenna-claims?filter=photos', { waitUntil: 'domcontentloaded' });
    await c.page.waitForSelector('[data-testid="ac-admin-key"]', { timeout: 10000 });
    await sleep(500);
    assert(await c.page.locator('[data-testid="ac-photo-group"], .ac-photo-item').count() === 0, 'photos without the key');
    assert(!c.m.log.some((l) => l.includes('/api/admin/')), 'admin request without the key: ' + c.m.log.filter((l) => l.includes('/api/admin/')));
    await c.ctx.close();
    // A hidden identity: /station and /antenna answer 404 (#743).
    c = await newCtx({ theme: 'light', hidden: true, signedIn: true, photos: [['approved'], ['approved']] });
    const id = c.m.approved()[0].id;
    await c.page.goto(BASE + '/#/nodes/' + PK + '?photo=' + id, { waitUntil: 'domcontentloaded' });
    await c.page.waitForFunction(() => /\/nodes\//.test(location.hash) && document.querySelector('.node-detail, [data-testid="node-detail"], #nodeDetail, .node-full') !== null, null, { timeout: 15000 }).catch(() => {});
    await sleep(1500);
    assert(await c.page.locator(SECTION + ':visible').count() === 0, 'the hidden node shows its section');
    assert(await c.page.locator(LIGHTBOX + ', ' + THUMB + ', ' + STRIP).count() === 0, 'the hidden node shows a photo or the strip');
    assert(!c.m.images.length, 'photo requests for a hidden node: ' + c.m.images);
    assert(!c.m.log.some((l) => l.includes('/photos')), 'photo list requests for a hidden node');
    await c.ctx.close();
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
