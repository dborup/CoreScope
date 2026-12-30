/**
 * E2E (#1981): the node page's actions are outlined pills about 32 px high,
 * not filled blue buttons, and "Verified owner" is a small outlined badge
 * about 24 px high. The part one taps keeps its 44 px box on a phone: the
 * element is 44 px tall and only the drawn pill (its ::before) is smaller.
 *
 * Asserts, on the full node page (the fixture's repeater with a fix, with the
 * dhm and skraafoto client-config blocks stubbed as in #920, and with the
 * node's detail answered as a verified owner's):
 *   1. every action in the row (Copy URL, Copy short URL, Analytics, Reach,
 *      Observer, Terrain profile, Oblique photo) is drawn 28-36 px high with
 *      a visible outline and no fill, normal weight, text in the page's text
 *      colour (4.5:1 on the card), outline and icon at 3:1;
 *   2. phone (<= 768 px, touch): the element is at least 44 px high, real
 *      taps one pixel inside its top and bottom edge land on it, and two
 *      rows' tap boxes do not overlap; desktop: the box is the pill;
 *   3. a keyboard focus shows a 2 px ring on the pill, hover and pressed
 *      change the pill (not the element) on a pointer;
 *   4. "Copied!" does not move or resize any chip of the row; a long label
 *      and a missing chip leave no overlap and no sideways scroll;
 *   5. Verified owner: under the name, drawn 20-28 px high, outlined, not
 *      filled, a 44 px box on a phone with taps at its edges, and it still
 *      opens ?section=node-antenna;
 *   6. the side pane's chips (desktop) and the My Mesh card's and the map
 *      popup's chips (class markup placed on the page) are pills too;
 *   7. 1280x800, 800x1024, 390x844 and 375x560, light and dark where noted:
 *      no sideways scroll, no page errors.
 *
 * Usage:
 *   BASE_URL=http://localhost:17981 node test-issue-1981-smaller-node-buttons-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> and SHOT_PREFIX=before|after write the
 * report's screenshots.
 */
'use strict';
const { chromium } = require('playwright');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://localhost:13700';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const SHOT_PREFIX = process.env.SHOT_PREFIX || 'after';
const TP = '[data-testid="node-terrain-profile"]';
const SF = '[data-testid="node-skraafoto"]';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ceIEAAS0AlkWLoFAAAAAAElFTkSuQmCC',
  'base64');
const DHM_BLOCK = {
  enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort',
  minZoom: 7, maxZoom: 19, profile: true,
  bounds: [[54.4265, 7.99125], [57.778, 15.5995]],
  attribution: 'x', datasetName: 'x', datasetUrl: 'https://dataforsyningen.dk/data/930',
  licenseName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
  attributionDerived: 'x',
};
const SKF_BLOCK = {
  enabled: true, searchUrl: '/api/skraafoto/search',
  previewUrl: '/api/skraafoto/preview/{collection}/{item}', maxPx: 1024,
  note: 'x',
  credit: { attribution: 'x', owner: 'x', datasetName: 'x', datasetUrl: 'https://dataforsyningen.dk/data/930',
    licenseName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/' },
};

const COVERAGE_BLOCK = {
  enabled: true, maxRadiusKm: 40, radiusKm: 40, resolutionM: 30, rxHeightM: 2,
  pointAntenna: { m: 2, source: 'point-default' },
  radio: { txPowerDbm: 22, antennaGainDbi: 3, rxGainDbi: 3, lossDb: 0, sensitivityDbm: -130 }, dhm: true,
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// Runs in the page: everything a check needs about one element.
function probe([sel, bgSel]) {
  const parse = (s) => {
    let m = /^rgba?\(([^)]+)\)$/.exec(s);
    if (m) { const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; }
    m = /^color\(srgb ([^)]+)\)$/.exec(s);
    if (m) { const p = m[1].split(/[ /]+/).filter(Boolean).map(Number); return [p[0] * 255, p[1] * 255, p[2] * 255, p.length > 3 ? p[3] : 1]; }
    if (/^(oklch|oklab|lab|lch|color)\(/.test(s)) {
      const g = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      g.clearRect(0, 0, 1, 1); g.fillStyle = s; g.fillRect(0, 0, 1, 1);
      const d = g.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    }
    m = /\/ *([\d.]+) *\)$/.exec(s);
    return [0, 0, 0, m ? Number(m[1]) : 0];
  };
  const lum = (c) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const card = document.querySelector(bgSel);
  let bg = [255, 255, 255, 1];
  for (let e = card; e; e = e.parentElement) {
    const c = parse(getComputedStyle(e).backgroundColor);
    if (c[3] > 0.99) { bg = c; break; }
  }
  const el = document.querySelector(sel);
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el), ps = getComputedStyle(el, '::before');
  const hasPill = ps.content !== 'none' && ps.content !== 'normal';
  const icon = el.querySelector('.ph-icon');
  const probeText = document.createElement('span');
  probeText.style.color = 'var(--text)';
  document.body.appendChild(probeText);
  const textVar = getComputedStyle(probeText).color;
  probeText.remove();
  return {
    box: { x: r.x, y: r.y, w: r.width, h: r.height },
    drawnH: hasPill ? parseFloat(ps.height) : r.height,
    hasPill,
    elBgA: parse(cs.backgroundColor)[3],
    pillBgA: hasPill ? parse(ps.backgroundColor)[3] : 0,
    pillBgRaw: hasPill ? ps.backgroundColor : cs.backgroundColor,
    outlineW: hasPill ? parseFloat(ps.borderTopWidth) : parseFloat(cs.borderTopWidth),
    outlineStyle: hasPill ? ps.borderTopStyle : cs.borderTopStyle,
    outlineC: hasPill ? ps.borderTopColor : cs.borderTopColor,
    outlineRGB: parse(hasPill ? ps.borderTopColor : cs.borderTopColor).slice(0, 3),
    iconRGB: icon ? parse(getComputedStyle(icon).color).slice(0, 3) : null,
    weight: parseInt(cs.fontWeight, 10),
    color: cs.color, textVar,
    textRatio: ratio(parse(cs.color), bg),
    outlineRatio: ratio(parse(hasPill ? ps.borderTopColor : cs.borderTopColor), bg),
    iconRatio: icon ? ratio(parse(getComputedStyle(icon).color), bg) : 99,
    focusStyle: hasPill ? ps.outlineStyle : cs.outlineStyle,
    focusW: hasPill ? parseFloat(ps.outlineWidth) : parseFloat(cs.outlineWidth),
    focusRatio: ratio(parse(hasPill ? ps.outlineColor : cs.outlineColor), bg),
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1981 smaller node buttons against ${BASE} ===\n`);

  async function newCtx(o) {
    const ctx = await browser.newContext({
      viewport: o.viewport, hasTouch: !!o.touch, isMobile: !!o.touch,
      colorScheme: o.theme === 'dark' ? 'dark' : 'light',
    });
    const rec = { errors: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.dhm = DHM_BLOCK;
      config.skraafoto = SKF_BLOCK;
      config.coverage = COVERAGE_BLOCK;
      await route.fulfill({ response, json: config });
    });
    await ctx.route(url => new URL(url).pathname === '/api/skraafoto/search', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ photos: [] }) }));
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }));
    await ctx.route(url => new URL(url).pathname === '/api/map/dhm/wms', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }));
    if (o.verified || o.telemetry) {
      await ctx.route(url => /^\/api\/nodes\/[0-9a-f]{64}$/i.test(new URL(url).pathname), async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (body && body.node && o.verified) { body.node.ownerTier = 'verified'; body.node.ownerSince = '2026-11-01T00:00:00Z'; }
        if (body && o.telemetry) body.telemetry = true;
        await route.fulfill({ response, json: body });
      });
    }
    await ctx.addInitScript((theme) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-map-clustering', 'false');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    }, o.theme || 'light');
    const page = await ctx.newPage();
    page.on('pageerror', e => rec.errors.push(String(e)));
    return { ctx, page, rec };
  }

  // A route callback still in flight when the context closes throws
  // TargetClosedError out of route.fetch (review of PR#1985, finding 4).
  async function closeCtx(ctx) {
    await ctx.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    await ctx.close();
  }

  const node = await (async () => {
    const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    const list = await page.evaluate(async () => {
      const d = await (await fetch('/api/nodes?limit=2000')).json();
      return (d.nodes || d).map(n => ({ pk: n.public_key, name: n.name, lat: n.lat, lon: n.lon, role: n.role }));
    });
    await closeCtx(ctx);
    return list.find(n => n.lat != null && n.lon != null && !(n.lat === 0 && n.lon === 0) &&
      /^[0-9a-f]{64}$/i.test(n.pk) && n.name && n.role === 'repeater');
  })();
  assert(node, 'the fixture needs a repeater with a fix');
  const PK = node.pk.toLowerCase();
  const ROW = '.node-full-actions';
  const CARD = '.node-full-card';

  async function openPage(o) {
    const c = await newCtx(o);
    await c.page.goto(`${BASE}/#/nodes/${PK}`, { waitUntil: 'domcontentloaded' });
    await c.page.waitForSelector(`${CARD} ${ROW} ${SF}`, { timeout: 30000 });
    await c.page.waitForSelector(`${ROW} ${TP}`, { timeout: 10000 });
    if (o.verified) await c.page.waitForSelector('[data-testid="owner-badge"]', { timeout: 10000 });
    await c.page.waitForTimeout(400);
    return c;
  }
  // The node page with Telemetry and Predicted reach in the row too.
  async function newCtxOpen(o) {
    const c = await openPage(o);
    await c.page.waitForSelector(`${ROW} [data-testid="node-telemetry-btn"]`, { timeout: 15000 });
    await c.page.waitForSelector(`${ROW} [data-testid="node-predicted-reach"]`, { timeout: 15000 });
    await c.page.waitForTimeout(300);
    return c;
  }
  // Marks every chip of the row with data-c1981=<index> so each can be probed.
  async function mark(page, scope) {
    return page.$$eval(scope, (els) => { els.forEach((e, i) => e.setAttribute('data-c1981', String(i))); return els.map(e => e.textContent.replace(/\s+/g, ' ').trim()); });
  }
  const sel = (i) => `[data-c1981="${i}"]`;
  const rects = (page, scope) => page.$$eval(scope, els => els.map(e => { const r = e.getBoundingClientRect(); return { l: e.textContent.trim(), x: r.x, y: r.y, w: r.width, h: r.height }; }));
  const overlaps = (rs) => {
    const bad = [];
    for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) {
      const a = rs[i], b = rs[j];
      if (a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5) bad.push(a.l + ' / ' + b.l);
    }
    return bad;
  };
  const noScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

  const modes = [
    { name: '1280x800', viewport: { width: 1280, height: 800 }, theme: 'light', shot: '1280x800-light' },
    { name: '1280x800 dark', viewport: { width: 1280, height: 800 }, theme: 'dark', shot: '1280x800-dark' },
    { name: '800x1024', viewport: { width: 800, height: 1024 }, theme: 'light' },
    { name: '390x844 touch', viewport: { width: 390, height: 844 }, touch: true, theme: 'light', shot: '390x844-light' },
    { name: '390x844 touch dark', viewport: { width: 390, height: 844 }, touch: true, theme: 'dark', shot: '390x844-dark' },
    { name: '375x560 touch', viewport: { width: 375, height: 560 }, touch: true, theme: 'light' },
  ];

  for (const o of modes) {
    const phone = o.viewport.width <= 768;
    const { ctx, page, rec } = await openPage({ ...o, verified: true });
    const labels = await mark(page, `${ROW} > *`);
    console.log(`  [${o.name}] chips: ${labels.join(' | ')}`);
    await page.locator(ROW).scrollIntoViewIfNeeded();
    if (SHOT_DIR && o.shot) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: path.join(SHOT_DIR, `1981-${SHOT_PREFIX}-${o.shot}.png`) });
    }

    await step(`${o.name}: at least 7 chips, each drawn as an unfilled pill 28-36 px high with an outline`, async () => {
      assert(labels.length >= 7, 'only ' + labels.length + ': ' + labels.join(', '));
      for (let i = 0; i < labels.length; i++) {
        const p = await page.evaluate(probe, [sel(i), CARD]);
        assert(p.drawnH >= 28 && p.drawnH <= 36, `${labels[i]}: drawn ${p.drawnH} px`);
        assert(p.elBgA === 0 && p.pillBgA === 0, `${labels[i]}: filled (${p.pillBgRaw})`);
        assert(p.outlineW >= 1 && p.outlineStyle === 'solid', `${labels[i]}: no outline (${p.outlineW} ${p.outlineStyle})`);
        assert(p.weight <= 400, `${labels[i]}: weight ${p.weight}`);
        assert(p.color === p.textVar, `${labels[i]}: text ${p.color}, page text ${p.textVar}`);
        assert(p.textRatio >= 4.5, `${labels[i]}: text contrast ${p.textRatio.toFixed(2)}`);
        assert(p.outlineRatio >= 3, `${labels[i]}: outline contrast ${p.outlineRatio.toFixed(2)}`);
        assert(p.iconRatio >= 3, `${labels[i]}: icon contrast ${p.iconRatio.toFixed(2)}`);
      }
    });

    await step(`${o.name}: ${phone ? 'every tap box is at least 44 px high' : 'the box is the pill, under 44 px'}; no overlap, no sideways scroll`, async () => {
      const rs = await rects(page, `${ROW} > *`);
      for (const r of rs) {
        if (phone) assert(r.h >= 43.99 && r.w >= 43.99, `${r.l}: box ${r.w}x${r.h}`);
        else assert(r.h < 44 && r.h >= 28, `${r.l}: box ${r.h}`);
      }
      const bad = overlaps(rs);
      assert(!bad.length, 'overlap: ' + bad.join(', '));
      assert(await noScroll(page) <= 0, 'page scrolls sideways by ' + await noScroll(page));
      assert(await page.$eval(ROW, e => e.scrollWidth - e.clientWidth) <= 0, 'the row overflows');
    });

    if (phone) {
      await step(`${o.name}: real taps 1 px inside the top and bottom edge of the 44 px box hit the chip`, async () => {
        const i = labels.findIndex(l => /^Analytics$/.test(l));
        assert(i >= 0, 'no Analytics chip');
        for (const edge of ['top', 'bottom']) {
          await page.goto(`${BASE}/#/nodes/${PK}`, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector(`${ROW} ${TP}`, { timeout: 10000 });
          await mark(page, `${ROW} > *`);
          await page.locator(sel(i)).scrollIntoViewIfNeeded();
          const b = await page.locator(sel(i)).boundingBox();
          const y = edge === 'top' ? b.y + 1 : b.y + b.height - 1;
          await page.touchscreen.tap(b.x + b.width / 2, y);
          await page.waitForFunction(() => /\/analytics$/.test(location.hash), null, { timeout: 5000 })
            .catch(() => { throw new Error(`a tap at the ${edge} edge (y=${y}) did not open Analytics, hash=${'?'}`); });
        }
      });
    }
    await step(`${o.name}: ${rec.errors.length ? rec.errors.join(' | ') : 'no page errors'}`, async () => assert(rec.errors.length === 0, rec.errors.join(' | ')));
    await closeCtx(ctx);
  }

  // ── Verified owner ───────────────────────────────────────────────────────
  for (const o of [modes[0], modes[1], modes[3], modes[4], modes[5]]) {
    const phone = o.viewport.width <= 768;
    const { ctx, page } = await openPage({ ...o, verified: true });
    const B = '[data-testid="owner-badge"]';
    await page.evaluate((b) => document.querySelector(b).setAttribute('data-c1981', 'badge'), B);
    await step(`${o.name}: Verified owner is under the name, an unfilled outlined badge about 24 px high`, async () => {
      const p = await page.evaluate(probe, ['[data-c1981="badge"]', CARD]);
      assert(p.drawnH >= 20 && p.drawnH <= 28, 'drawn ' + p.drawnH);
      assert(p.elBgA === 0 && p.pillBgA === 0, 'filled: ' + p.pillBgRaw);
      assert(p.outlineW >= 1 && p.outlineStyle === 'solid', 'no outline');
      assert(p.textRatio >= 4.5, 'text contrast ' + p.textRatio.toFixed(2));
      assert(p.outlineRatio >= 3, 'outline contrast ' + p.outlineRatio.toFixed(2));
      const g = await page.evaluate(() => {
        const n = document.querySelector('.node-full-card .node-detail-name').getBoundingClientRect();
        const b = document.querySelector('[data-c1981="badge"]').getBoundingClientRect();
        const chips = document.querySelector('.node-detail-chips').getBoundingClientRect();
        return { nameBottom: n.bottom, top: b.top, bottom: b.bottom, chipsTop: chips.top };
      });
      assert(g.top >= g.nameBottom - 1 && g.bottom <= g.chipsTop + 1, 'not between the name and the role chips: ' + JSON.stringify(g));
    });
    await step(`${o.name}: Verified owner ${phone ? 'is a 44 px tap box and a tap at its top and bottom edge' : 'click'} still opens the owner section`, async () => {
      const b = await page.locator('[data-c1981="badge"]').boundingBox();
      if (phone) assert(b.height >= 43.99, 'box ' + b.height);
      const ys = phone ? [b.y + 1, b.y + b.height - 1] : [b.y + b.height / 2];
      for (const y of ys) {
        await page.goto(`${BASE}/#/nodes/${PK}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(B, { timeout: 10000 });
        await page.waitForTimeout(300);
        await page.evaluate((b2) => document.querySelector(b2).setAttribute('data-c1981', 'badge'), B);
        await page.locator('[data-c1981="badge"]').scrollIntoViewIfNeeded();
        const bb = await page.locator('[data-c1981="badge"]').boundingBox();
        const yy = phone ? (y === ys[0] ? bb.y + 1 : bb.y + bb.height - 1) : bb.y + bb.height / 2;
        if (phone) await page.touchscreen.tap(bb.x + bb.width / 2, yy); else await page.mouse.click(bb.x + bb.width / 2, yy);
        await page.waitForFunction(() => /section=node-antenna/.test(location.hash), null, { timeout: 5000 })
          .catch(() => { throw new Error('no navigation to section=node-antenna for a hit at y=' + yy); });
      }
    });
    await closeCtx(ctx);
  }

  // ── Focus, hover, pressed (desktop), Copied, long label, missing chip ──
  {
    const { ctx, page } = await openPage({ viewport: { width: 1280, height: 800 }, theme: 'light' });
    const labels = await mark(page, `${ROW} > *`);
    const rest = await page.evaluate(probe, [sel(0), CARD]);
    await step('keyboard focus: a 2 px ring on the pill at 3:1', async () => {
      await page.keyboard.press('Tab');
      await page.evaluate(() => document.querySelector('[data-c1981="0"]').focus());
      const p = await page.evaluate(probe, [sel(0), CARD]);
      assert(p.focusStyle !== 'none' && p.focusW >= 2, `focus ring ${p.focusStyle} ${p.focusW}`);
      assert(p.focusRatio >= 3, 'focus ring contrast ' + p.focusRatio.toFixed(2));
    });
    await step('hover and pressed change the pill, the element stays unfilled', async () => {
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await page.hover(sel(1));
      await page.waitForTimeout(350);
      const hov = await page.evaluate(probe, [sel(1), CARD]);
      assert(hov.pillBgA > 0, 'no hover state: ' + hov.pillBgRaw);
      assert(hov.elBgA === 0, 'the element itself is filled on hover');
      await page.mouse.down();
      await page.waitForTimeout(350);
      const act = await page.evaluate(probe, [sel(1), CARD]);
      await page.mouse.up();
      assert(act.pillBgA > hov.pillBgA, `no pressed state: hover ${hov.pillBgRaw}, pressed ${act.pillBgRaw}`);
      assert(rest.pillBgA === 0, 'rest is filled');
    });
    await step('"Copied!" moves and resizes no chip of the row', async () => {
      await page.evaluate(() => { window.copyToClipboard = (t, cb) => cb(); });
      const before = await rects(page, `${ROW} > *`);
      await page.click('#copyShortUrlBtn');
      await page.waitForFunction(() => /Copied/.test(document.getElementById('copyShortUrlBtn').textContent));
      const mid = await rects(page, `${ROW} > *`);
      await page.click('#copyUrlBtn');
      await page.waitForFunction(() => /Copied/.test(document.getElementById('copyUrlBtn').textContent));
      const mid2 = await rects(page, `${ROW} > *`);
      for (const after of [mid, mid2]) before.forEach((b, i) => {
        const a = after[i];
        assert(Math.abs(a.x - b.x) < 0.6 && Math.abs(a.y - b.y) < 0.6 && Math.abs(a.w - b.w) < 0.6 && Math.abs(a.h - b.h) < 0.6,
          `${b.l} moved: ${JSON.stringify(b)} -> ${JSON.stringify(a)}`);
      });
    });
    await step('a long translated label and a missing chip: no overlap, no sideways scroll', async () => {
      await page.evaluate(() => {
        document.getElementById('copyShortUrlBtn').lastChild.textContent = ' Kopier den korte adresse til udklipsholderen';
        document.querySelector('[data-c1981="3"]').remove();
      });
      const rs = await rects(page, `${ROW} > *`);
      assert(!overlaps(rs).length, 'overlap: ' + overlaps(rs).join(', '));
      assert(await noScroll(page) <= 0, 'page scrolls sideways');
    });
    void labels;
    await closeCtx(ctx);
  }
  {
    const { ctx, page } = await openPage({ viewport: { width: 375, height: 560 }, touch: true, theme: 'light' });
    await mark(page, `${ROW} > *`);
    await step('375x560: a long label and a missing chip: no overlap, no sideways scroll', async () => {
      await page.evaluate(() => {
        document.getElementById('copyShortUrlBtn').lastChild.textContent = ' Kopier den korte adresse til udklipsholderen';
        document.querySelector('[data-c1981="3"]').remove();
      });
      const rs = await rects(page, `${ROW} > *`);
      assert(!overlaps(rs).length, 'overlap: ' + overlaps(rs).join(', '));
      assert(await noScroll(page) <= 0, 'page scrolls sideways by ' + await noScroll(page));
    });
    await closeCtx(ctx);
  }

  // ── The side pane (desktop) ──────────────────────────────────────────────
  for (const theme of ['light', 'dark']) {
    const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 }, theme });
    await page.goto(`${BASE}/#/nodes`, { waitUntil: 'domcontentloaded' });
    const row = `tr[data-key="${node.pk}"]`;
    await page.waitForSelector(row, { timeout: 30000 });
    await page.locator(row + ' td:visible').first().click();
    await page.waitForSelector('#nodesRight .node-detail-actions ' + SF, { timeout: 10000 });
    await page.waitForTimeout(300);
    const labels = await mark(page, '#nodesRight .node-action-chip');
    if (SHOT_DIR && theme === 'light') await page.screenshot({ path: path.join(SHOT_DIR, `1981-${SHOT_PREFIX}-pane-1280x800-light.png`) });
    await step(`side pane (${theme}): ${labels.length} chips are unfilled outlined pills 28-36 px high`, async () => {
      assert(labels.length >= 5, 'only ' + labels.join(', '));
      for (let i = 0; i < labels.length; i++) {
        const p = await page.evaluate(probe, [sel(i), '#nodesRight']);
        assert(p.drawnH >= 28 && p.drawnH <= 36, `${labels[i]}: drawn ${p.drawnH}`);
        assert(p.elBgA === 0 && p.pillBgA === 0, `${labels[i]}: filled`);
        assert(p.outlineW >= 1 && p.outlineStyle === 'solid', `${labels[i]}: no outline`);
        assert(p.textRatio >= 4.5 && p.outlineRatio >= 3, `${labels[i]}: contrast ${p.textRatio.toFixed(2)} / ${p.outlineRatio.toFixed(2)}`);
      }
      const rs = await rects(page, '#nodesRight .node-action-chip');
      assert(!overlaps(rs).length, 'overlap ' + overlaps(rs).join(', '));
    });
    await step(`side pane (${theme}): the button row stays on one line from 420 px down to the narrowest pane (280 px)`, async () => {
      for (const w of [420, 360, 320, 280]) {
        await page.evaluate(w => { document.querySelector('#nodesRight').style.width = w + 'px'; }, w);
        await page.waitForTimeout(150);
        const r = await page.evaluate(() => {
          const row = document.querySelector('#nodesRight .node-detail-role');
          const rr = row.getBoundingClientRect();
          const kids = [...row.children].map(e => e.getBoundingClientRect());
          return { h: rr.height, tops: new Set(kids.map(k => Math.round(k.top))).size, over: Math.max(...kids.map(k => k.right)) - rr.right, n: kids.length };
        });
        assert(r.n >= 3 && r.tops === 1 && r.over <= 0.5 && r.h < 48, `pane ${w}px: ${JSON.stringify(r)}`);
      }
      await page.evaluate(() => { document.querySelector('#nodesRight').style.width = ''; });
    });
    await step(`side pane (${theme}): Copy URL is the same outlined chip; no filled blue button is left`, async () => {
      assert(labels.some(l => l.includes('Copy URL')), 'Copy URL is no chip: ' + labels.join(' | '));
      const filled = await page.$$eval('#nodesRight .btn-primary', els => els.filter(e => {
        const b = getComputedStyle(e).backgroundColor;
        return b !== 'rgba(0, 0, 0, 0)' && b !== 'transparent';
      }).map(e => e.textContent.trim()));
      assert(!filled.length, 'filled buttons in the pane: ' + filled.join(', '));
    });
    await closeCtx(ctx);
  }

  // ── The My Mesh card's and the map popup's chips: the same class ─────────
  for (const o of [modes[0], modes[1], modes[3]]) {
    const phone = o.viewport.width <= 768;
    const { ctx, page } = await openPage(o);
    await page.evaluate(() => {
      const chip = (t) => '<a href="#/x" class="btn-primary node-action-chip"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg><span>' + t + '</span></a>';
      const host = document.createElement('div');
      host.className = 'node-full-card';
      host.id = 'x1981';
      host.innerHTML = '<div class="mnc-tools" id="x1981-mnc">' + chip('Copy short URL') + chip('Analytics') + chip('Reach') + chip('Terrain profile') + '</div>' +
        '<div class="leaflet-container" style="height:auto;background:transparent"><div class="leaflet-popup-content"><div class="map-popup-tools" id="x1981-popup">' + chip('Analytics') + chip('Reach') + '</div></div></div>';
      document.querySelector('.node-full-card').before(host);
    });
    for (const [scope, name] of [['#x1981-mnc', 'My Mesh card'], ['#x1981-popup', 'map popup']]) {
      await page.$$eval('[data-c1981]', els => els.forEach(e => e.removeAttribute('data-c1981')));
      await mark(page, `${scope} .node-action-chip`);
      await step(`${o.name}: ${name}: chips are unfilled outlined pills 28-36 px high, tap box ${phone || scope === '#x1981-mnc' ? '>= 44 px' : 'the pill'}`, async () => {
        const n = await page.$$eval(`${scope} .node-action-chip`, e => e.length);
        for (let i = 0; i < n; i++) {
          const p = await page.evaluate(probe, [sel(i), '#x1981']);
          assert(p.drawnH >= 28 && p.drawnH <= 36, `chip ${i}: drawn ${p.drawnH}`);
          assert(p.elBgA === 0 && p.pillBgA === 0, `chip ${i}: filled`);
          assert(p.outlineW >= 1, `chip ${i}: no outline`);
          assert(p.textRatio >= 4.5, `chip ${i}: text contrast ${p.textRatio.toFixed(2)}`);
          if (phone || scope === '#x1981-mnc') assert(p.box.h >= 43.99, `chip ${i}: box ${p.box.h}`);
        }
      });
      // Re-marking the second scope restarts the index; clear the first.
      await page.$$eval('[data-c1981]', els => els.forEach(e => e.removeAttribute('data-c1981')));
    }
    await closeCtx(ctx);
  }


  // ── All nine buttons of the issue (review of PR#1985, finding 3) ─────────
  for (const o of [modes[0], modes[5]]) {
    const phone = o.viewport.width <= 768;
    const { ctx, page, rec } = await newCtxOpen({ ...o, verified: true, telemetry: true });
    const labels = await mark(page, `${ROW} > *`);
    await step(`${o.name}: the row holds all nine (${labels.join(', ')}), each an unfilled pill, no overlap, no sideways scroll`, async () => {
      assert(labels.length === 9, `${labels.length} chips: ${labels.join(' | ')}`);
      for (const want of ['Copy URL', 'Copy short URL', 'Analytics', 'Reach', 'Telemetry', 'Observer', 'Terrain profile', 'Predicted reach', 'Oblique photo']) {
        assert(labels.some(l => l.includes(want)), 'missing ' + want + ' in ' + labels.join(' | '));
      }
      for (let i = 0; i < labels.length; i++) {
        const p = await page.evaluate(probe, [sel(i), CARD]);
        assert(p.drawnH >= 28 && p.drawnH <= 36, `${labels[i]}: drawn ${p.drawnH}`);
        assert(p.elBgA === 0 && p.pillBgA === 0, `${labels[i]}: filled`);
        assert(p.outlineW >= 1 && p.outlineStyle === 'solid', `${labels[i]}: no outline`);
        assert(p.textRatio >= 4.5 && p.outlineRatio >= 3 && p.iconRatio >= 3, `${labels[i]}: contrast ${p.textRatio.toFixed(2)} / ${p.outlineRatio.toFixed(2)} / ${p.iconRatio.toFixed(2)}`);
        if (phone) assert(p.box.h >= 43.99, `${labels[i]}: box ${p.box.h}`);
      }
      const rs = await rects(page, `${ROW} > *`);
      assert(!overlaps(rs).length, 'overlap: ' + overlaps(rs).join(', '));
      assert(await noScroll(page) <= 0, 'page scrolls sideways by ' + await noScroll(page));
      assert(rec.errors.length === 0, rec.errors.join(' | '));
    });
    await closeCtx(ctx);
  }

  // ── The operator's colours reach the chips and the badge ─────────────────
  // (review of PR#1985, finding 1) The customizer sets --accent and
  // --owner-verified on <html>; the outline and icon follow them, with the
  // lightness held to where the card gives 3:1, light and dark.
  for (const theme of ['light', 'dark']) {
    const { ctx, page } = await openPage({ viewport: { width: 1280, height: 800 }, theme, verified: true });
    await mark(page, `${ROW} > *`);
    await page.evaluate(() => document.querySelector('[data-testid="owner-badge"]').setAttribute('data-c1981', 'badge'));
    const read = async () => ({
      chip: await page.evaluate(probe, [sel(2), CARD]),
      badge: await page.evaluate(probe, ['[data-c1981="badge"]', CARD]),
    });
    const dflt = await read();
    await step(`${theme}: the default look is the AA blue (outline and icon, chips and badge)`, async () => {
      const [r, g, b] = dflt.chip.outlineRGB;
      assert(b > r + 40 && b > g, `chip outline is not blue: ${r},${g},${b}`);
      assert(dflt.chip.outlineRatio >= 3 && dflt.chip.iconRatio >= 3 && dflt.badge.outlineRatio >= 3, 'default contrast');
    });
    for (const [name, accent, verified, hue] of [
      ['red accent, green badge', '#e11d2e', '#16a34a', 'red'],
      ['pale yellow accent and badge', '#ffee00', '#fff3a0', 'yellow'],
    ]) {
      await page.evaluate(([a, v]) => {
        document.documentElement.style.setProperty('--accent', a);
        document.documentElement.style.setProperty('--owner-verified', v);
      }, [accent, verified]);
      await page.waitForTimeout(150);
      const now = await read();
      await step(`${theme}: custom ${name} reaches the chips and the badge at 3:1`, async () => {
        const c = now.chip.outlineRGB, b = now.badge.outlineRGB;
        assert(now.chip.outlineC !== dflt.chip.outlineC, 'the chip outline did not change: ' + now.chip.outlineC);
        assert(now.badge.outlineC !== dflt.badge.outlineC, 'the badge outline did not change: ' + now.badge.outlineC);
        if (hue === 'red') {
          assert(c[0] > c[1] + 60 && c[0] > c[2] + 60, 'chip outline is not red: ' + c);
          assert(b[1] > b[0] + 30 && b[1] > b[2] + 30, 'badge outline is not green: ' + b);
          const i = now.chip.iconRGB;
          assert(i[0] > i[1] + 60, 'chip icon is not red: ' + i);
        } else {
          assert(c[0] > c[2] + 60 && c[1] > c[2] + 40, 'chip outline is not yellow: ' + c);
        }
        assert(now.chip.outlineRatio >= 3, 'chip outline contrast ' + now.chip.outlineRatio.toFixed(2));
        assert(now.chip.iconRatio >= 3, 'chip icon contrast ' + now.chip.iconRatio.toFixed(2));
        assert(now.badge.outlineRatio >= 3, 'badge outline contrast ' + now.badge.outlineRatio.toFixed(2));
        assert(now.chip.textRatio >= 4.5, 'chip text still readable');
      });
    }
    await closeCtx(ctx);
  }

  // ── The slide-over (tablet width) ────────────────────────────────────────
  // (review of PR#1985, findings 2 and 3) "Open full detail" is its one
  // filled button; its Telemetry button is a chip, as on the page.
  for (const theme of ['light', 'dark']) {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 800, height: 800 }, theme, telemetry: true });
    await page.goto(`${BASE}/#/nodes`, { waitUntil: 'domcontentloaded' });
    const row = `tr[data-key="${node.pk}"]`;
    await page.waitForSelector(row, { timeout: 30000 });
    await page.locator(row + ' td:visible').first().click();
    await page.waitForSelector('.slide-over-panel [data-testid="node-telemetry-btn"]', { timeout: 15000 });
    await page.waitForTimeout(300);
    const SO = '.slide-over-panel';
    await step(`slide-over (${theme}): Telemetry is an unfilled outlined pill; Open full detail stays filled`, async () => {
      await page.evaluate((so) => {
        document.querySelector(so + ' [data-testid="node-telemetry-btn"]').setAttribute('data-c1981', 'tel');
        document.querySelector(so + ' a.btn-primary[href^="#/nodes/"]:not([data-testid])').setAttribute('data-c1981', 'full');
      }, SO);
      const t = await page.evaluate(probe, ['[data-c1981="tel"]', SO]);
      assert(t.drawnH >= 28 && t.drawnH <= 36, 'telemetry drawn ' + t.drawnH);
      assert(t.elBgA === 0 && t.pillBgA === 0, 'telemetry is filled: ' + t.pillBgRaw);
      assert(t.outlineW >= 1 && t.outlineStyle === 'solid', 'telemetry has no outline');
      assert(t.textRatio >= 4.5 && t.outlineRatio >= 3 && t.iconRatio >= 3, `contrast ${t.textRatio.toFixed(2)} / ${t.outlineRatio.toFixed(2)} / ${t.iconRatio.toFixed(2)}`);
      const f = await page.evaluate(probe, ['[data-c1981="full"]', SO]);
      assert(f.elBgA > 0.99, 'Open full detail lost its fill: ' + f.pillBgRaw);
      const rs = await rects(page, `${SO} a.btn-primary[href^="#/nodes/"], ${SO} [data-testid="node-telemetry-btn"]`);
      assert(!overlaps(rs).length, 'overlap: ' + overlaps(rs).join(', '));
      assert(await noScroll(page) <= 0, 'sideways scroll');
      assert(rec.errors.length === 0, rec.errors.join(' | '));
    });
    await closeCtx(ctx);
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
