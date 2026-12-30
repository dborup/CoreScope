#!/usr/bin/env node
/* #1834 — E2E: Tools › Fun › Badges (public/badges-page.js).
 *
 * GET /api/analytics/node-badges is answered by a hand-made fixture in the
 * server's shape (page.route) for five real repeaters of the fixture
 * server, plus one pubkey that is not in the node list (a hidden
 * repeater: never shown or counted). Everything else is the real server.
 *
 * Covered at 1280x800 (mouse) and 375x560 (touch, real taps), light and
 * dark, from a cold start:
 *   1. the Tools page's Fun card opens #/tools/badges; one card per
 *      visible repeater in the order most badges first ("depends" not
 *      counted), then the name; each card: its name (a link to the node
 *      page) and every badge with its label and sentence, the "also" pairs
 *      of a links badge on the same card; the filters' counts; the hidden
 *      pubkey nowhere; compact rows (icon, label in bold, one short line
 *      with the number, no pill), a card with three badges at most 230 px
 *      high at 375 px, the name tight in the card with a 44 px tap, the
 *      sentences and Areas links behind a closed "Why?" fold; the header's
 *      room under the heading (focus frame) and under the block; the
 *      "depends" row in the warning colour; text contrast >= 4.5; 44 px
 *      targets; no sideways scroll; one badge request per page load;
 *   2. a filter (aria-pressed, the cards, the address, the live line), a
 *      search on an area name with æ ø å in any case (the counts stay), a
 *      reload keeps both, Back returns to the Tools page;
 *   3. a tap on a name opens its node page.
 * And once each (375x560 touch, light, unless said):
 *   4. typing in the search while the answer is slow: the field keeps its
 *      focus, text and caret when the cards are drawn, and they are
 *      filtered by it;
 *   5. nothing to show, badges off (404) and a failed request with Try
 *      again (two requests in all, then the cards); no page error;
 *   6. the area page (Analytics › Areas (DAGI)) links to the area's badges
 *      (#1844: area=kommune:0630, test-badges-area-1844-e2e.js has the rest).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-badges-page-1834-e2e.js
 * Screenshots go to $SHOT_DIR when set.
 */
'use strict';
const assert = require('assert');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOT_DIR = process.env.SHOT_DIR || '';
const HIDDEN = 'f'.repeat(64);

const area = (layer, param, code, name) => ({ layer, param, code, name });
const SYD = area('region', 'dkregion', '1083', 'Region Syddanmark');
const MID = { code: '1082', name: 'Region Midtjylland' };
const VEJLE = area('kommune', 'kommune', '0630', 'Vejle');
const AABENRAA = area('kommune', 'kommune', '0580', 'Aabenraa');
const AERO = area('kommune', 'kommune', '0492', 'Ærø');

function fixture(keys) {
  const [a, b, c, d, e] = keys;
  return {
    linksBuiltAt: '2026-12-25T05:00:00Z', trafficBuiltAt: '2026-12-25T05:00:00Z', areasAt: '2026-12-25T05:01:00Z',
    rules: { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2, hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3 },
    nodes: [
      { pubkey: a, badges: [{ kind: 'links', area: SYD, other: MID, share: 0.85, packets: 912, hours: 168,
        also: [{ area: area('landsdel', 'landsdel', '218549', 'Landsdel Sydjylland'), other: { code: '218550', name: 'Landsdel Østjylland' }, share: 0.4, packets: 300 }] },
      { kind: 'busiest', area: VEJLE, passedOn: 3838 }] },
      { pubkey: b, badges: [{ kind: 'hub', area: AABENRAA, score: 0.2 }, { kind: 'depends', area: AABENRAA, cutOff: 5 }] },
      { pubkey: c, badges: [{ kind: 'hub', area: AERO, score: 0.3 }, { kind: 'busiest', area: AERO, passedOn: 70 }, { kind: 'depends', area: AERO, cutOff: 4 }] },
      { pubkey: d, badges: [{ kind: 'depends', area: VEJLE, cutOff: 3 }] },
      { pubkey: e, badges: [{ kind: 'busiest', area: AABENRAA, passedOn: 120 }] },
      { pubkey: HIDDEN, badges: [{ kind: 'hub', area: VEJLE, score: 0.5 }, { kind: 'busiest', area: VEJLE, passedOn: 9999 }] },
    ],
  };
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 20).join('\n     ')); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1834 Tools › Badges E2E against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=50')).json();
  const repeaters = (nodesResp.nodes || nodesResp).filter((n) => n && n.public_key && n.role === 'repeater' && n.name &&
    !/vejle|aabenraa|ærø|sydjylland|østjylland/i.test(n.name));
  assert.ok(repeaters.length >= 5, 'the fixture has at least 5 named repeaters, got ' + repeaters.length);
  const five = repeaters.slice(0, 5);
  const keys = five.map((n) => n.public_key.toLowerCase());
  const nameOf = {};
  five.forEach((n) => { nameOf[n.public_key.toLowerCase()] = n.name; });
  const FIX = fixture(keys);
  const [A, B, C, D, E] = keys;
  // Most badges first ("depends" not counted), then the name, Danish order.
  const prizes = (k) => FIX.nodes.find((n) => n.pubkey === k).badges.filter((b) => b.kind !== 'depends').length;
  const ORDER = keys.slice().sort((x, y) => (prizes(y) - prizes(x)) || nameOf[x].localeCompare(nameOf[y], 'da', { sensitivity: 'base' }) || (x < y ? -1 : 1));

  async function newCtx(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
    await ctx.addInitScript((args) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', args.theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', args.theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, { theme: o.theme });
    const page = await ctx.newPage();
    const errors = [], badgeReqs = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    await page.route((u) => u.pathname === '/api/analytics/node-badges', async (route) => {
      badgeReqs.push(Date.now());
      const n = badgeReqs.length;
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
      const reply = o.reply ? o.reply(n) : { status: 200, body: FIX };
      route.fulfill({ status: reply.status, contentType: 'application/json', body: JSON.stringify(reply.body) });
    });
    const tap = (sel) => (touch ? tapWhenSettled(page, sel) : page.click(sel));
    return { ctx, page, errors, badgeReqs, tap };
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    const file = path.join(SHOT_DIR, name + '.png');
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})))).catch(() => {});
    await page.screenshot({ path: file, fullPage: false });
    console.log('     screenshot ' + file);
  }
  const noSideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);
  const shownKeys = (page) => page.$$eval('.badges-card:not([hidden])', (c) => c.map((x) => x.dataset.pubkey));
  const live = (page) => page.locator('.badges-live').textContent();
  const pressed = (page) => page.$$eval('.badges-filter[aria-pressed="true"]', (b) => b.map((x) => x.dataset.kind));
  const countsOf = (page) => page.$$eval('.badges-filter', (b) => b.map((x) => x.dataset.kind + ' ' + x.querySelector('.badges-filter-count').textContent).join(', '));
  const ALL_COUNTS = 'all 5, links 1, hub 2, busiest 3, depends 3';
  // The contrast of a text against the card it sits on.
  const textContrast = (page, sel) => page.evaluate((s) => {
    const el = document.querySelector(s);
    const rgba = (c) => { const m = c.match(/[\d.]+/g).map(Number); return { r: m[0], g: m[1], b: m[2], a: m.length > 3 ? m[3] : 1 }; };
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    const stack = [];
    for (let n = el; n; n = n.parentElement) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      stack.push(c);
      if (c.a === 1) break;
    }
    stack.reverse().forEach((c) => { bg = { r: c.r * c.a + bg.r * (1 - c.a), g: c.g * c.a + bg.g * (1 - c.a), b: c.b * c.a + bg.b * (1 - c.a), a: 1 }; });
    const fg = rgba(getComputedStyle(el).color);
    const lum = (c) => ['r', 'g', 'b'].map((k) => { const v = c[k] / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); })
      .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const [l1, l2] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (l1 + 0.05) / (l2 + 0.05);
  }, sel);
  // Every tap target on the page is at least 44 px high. A card's name is
  // a short line whose link reaches 44 px with a ::before: its hit area is
  // read with elementFromPoint 21 px above and below its middle.
  const smallTargets = (page) => page.$$eval('.badges-page a, .badges-page button, .badges-page input, .badges-page summary', (els) =>
    els.filter((e) => e.offsetParent !== null && e.getBoundingClientRect().height < 43.5 && !e.closest('.badges-card-name'))
      .map((e) => e.className + ' ' + e.textContent.slice(0, 30) + ' ' + e.getBoundingClientRect().height));
  const nameHit = (page, sel) => page.$eval(sel, (a) => {
    a.scrollIntoView({ block: 'center' });
    const r = a.getBoundingClientRect();
    const x = r.left + Math.min(10, r.width / 2), y = r.top + r.height / 2;
    return [y - 21, y + 21].every((yy) => { const h = document.elementFromPoint(x, yy); return h === a || a.contains(h); });
  });

  for (const size of [{ name: '1280x800', viewport: { width: 1280, height: 800 } }, { name: '375x560', viewport: { width: 375, height: 560 }, touch: true }]) {
    for (const theme of ['light', 'dark']) {
      const tag = size.name + ' ' + theme;
      await step(tag + ': the Tools card opens the page; cards, order, filter, search, deep link, reload, Back, the node page', async () => {
        const { ctx, page, errors, badgeReqs, tap } = await newCtx({ viewport: size.viewport, touch: size.touch, theme });
        try {
          await page.goto(BASE + '/#/tools', { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('[data-testid="tools-badges-card"]', { timeout: 15000 });
          assert.match(await page.locator('.tools-section', { has: page.locator('[data-testid="tools-badges-card"]') }).locator('.tools-section-title').textContent(), /^Fun$/);
          await tap('[data-testid="tools-badges-card"]');
          await page.waitForFunction(() => location.hash === '#/tools/badges', null, { timeout: 5000 });
          await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });

          // 1. The cards.
          assert.deepStrictEqual(await shownKeys(page), ORDER, 'most badges first, depends not counted, then the name');
          assert.strictEqual(await page.locator('[data-pubkey="' + HIDDEN + '"]').count(), 0, 'the hidden repeater has no card');
          assert.strictEqual(await countsOf(page), ALL_COUNTS, 'counts without the hidden repeater');
          assert.deepStrictEqual(await pressed(page), ['all']);
          assert.strictEqual(await live(page), '5 of 5 repeaters shown.');
          assert.strictEqual(await page.locator('.badges-live').getAttribute('aria-live'), 'polite');
          assert.strictEqual(await page.locator('[aria-live="polite"].badges-live, .badges-page [role="status"]').count(), 1, 'one live line');
          const cardA = page.locator('.badges-card[data-pubkey="' + A + '"]');
          assert.strictEqual(await cardA.locator('.badges-card-name a').textContent(), nameOf[A]);
          assert.strictEqual(await cardA.locator('.badges-card-name a').getAttribute('href'), '#/nodes/' + A);
          // Compact rows: icon, label in bold, one short line with the number.
          assert.strictEqual(await page.locator('.badges-card .node-badge').count(), 0, 'no pills');
          assert.deepStrictEqual(await cardA.locator('.badges-row-label').allTextContents(), ['Links Syddanmark and Midtjylland', 'Key relay in Vejle']);
          assert.deepStrictEqual(await cardA.locator('.badges-row-num').allTextContents(), ['Carries 85% of the traffic between them (+1 more pair)', '3,838 packets passed on by others in 24 hours']);
          assert.deepStrictEqual(await page.locator('.badges-card[data-pubkey="' + B + '"] .badges-row-num').allTextContents(), ['Bridge score 20.0%', '5 repeaters depend on it']);
          // The header: the heading's focus frame (2 px at 2 px) clears the
          // intro, and the block has room below it.
          const head = await page.evaluate(() => {
            const h = document.querySelector('.tools-header h2').getBoundingClientRect();
            const p = document.querySelector('.tools-header .help-text').getBoundingClientRect();
            const c = document.querySelector('.badges-controls').getBoundingClientRect();
            return { underHeading: p.top - h.bottom, underHeader: c.top - p.bottom };
          });
          assert.ok(head.underHeading >= 6, 'room under the heading for its focus frame: ' + head.underHeading);
          assert.ok(head.underHeader >= 12, 'room under the header: ' + head.underHeader);
          // The name sits tight: at most 10 px between the card's top border
          // and the name's line, and 8 px between it and the first row.
          const nameGap = await page.$eval('.badges-card[data-pubkey="' + A + '"]', (c) => {
            const top = c.getBoundingClientRect().top, n = c.querySelector('.badges-card-name').getBoundingClientRect(), r = c.querySelector('.badges-row').getBoundingClientRect();
            return { above: n.top - top, below: r.top - n.bottom };
          });
          assert.ok(nameGap.above <= 10 && nameGap.below <= 8, 'tight name: ' + JSON.stringify(nameGap));
          assert.ok(await nameHit(page, '.badges-card[data-pubkey="' + A + '"] .badges-card-name a'), 'the name takes a 44 px tap');
          if (size.touch) {
            // A card with three badges is at most about 230 px high at 375 px.
            const hC = await page.$eval('.badges-card[data-pubkey="' + C + '"]', (c) => c.getBoundingClientRect().height);
            assert.ok(hC <= 230, 'a three-badge card is ' + hC + ' px high');
            assert.ok(await page.$eval('.badges-card[data-pubkey="' + A + '"]', (c) => c.getBoundingClientRect().height) <= 230);
          }
          // The sentences: one closed Why? fold per card, opened by a tap.
          assert.strictEqual(await page.locator('.badges-card details.badges-why:not([open])').count(), 5, 'every fold starts closed');
          assert.strictEqual(await cardA.locator('.node-badge-why').first().isVisible(), false);
          await tap('.badges-card[data-pubkey="' + A + '"] .badges-why > summary');
          await page.waitForFunction((k) => document.querySelector('.badges-card[data-pubkey="' + k + '"] .badges-why').open, A, { timeout: 3000 });
          const whyA = await cardA.locator('.node-badge-why').allTextContents();
          assert.match(whyA[0], /^Carries 85% of the traffic heard between Region Syddanmark and Region Midtjylland \(912 packets crossed in the last 7 days\)\. Also carries the most traffic between Landsdel Sydjylland and Landsdel Østjylland \(40%\)\.$/);
          assert.match(whyA[1], /^Other repeaters passed on 3,838 packets from this one in the last 24 hours\./);
          assert.strictEqual(await cardA.locator('a.node-badge-area').first().getAttribute('href'), '#/analytics?tab=dagi-areas&dkregion=1083');
          assert.deepStrictEqual(await smallTargets(page), [], '44 px targets in the open fold');
          await tap('.badges-card[data-pubkey="' + A + '"] .badges-why > summary');
          await page.waitForFunction((k) => !document.querySelector('.badges-card[data-pubkey="' + k + '"] .badges-why').open, A, { timeout: 3000 });
          assert.strictEqual(await page.locator('.badges-card[data-pubkey="' + D + '"] .badges-row-label').textContent(), 'Depend on it');
          assert.strictEqual(await page.locator('.badges-card[data-pubkey="' + D + '"] .badges-row-num').textContent(), '3 repeaters depend on it');
          // "Depend on it" in the warning colour; the label keeps its contrast.
          const warn = await page.evaluate(() => {
            const probe = document.createElement('span');
            probe.style.color = 'var(--warning)';
            document.body.appendChild(probe);
            const c = getComputedStyle(probe).color;
            probe.remove();
            return c;
          });
          const dep = page.locator('.badges-card[data-pubkey="' + D + '"] .badges-row-depends');
          assert.strictEqual(await dep.evaluate((p) => getComputedStyle(p).borderLeftColor), warn, 'depends row border is --warning');
          assert.strictEqual(await dep.locator('.ph-icon').evaluate((i) => getComputedStyle(i).color), warn, 'depends icon is --warning');
          const hubRow = page.locator('.badges-card[data-pubkey="' + B + '"] .badges-row-hub');
          assert.notStrictEqual(await hubRow.locator('.ph-icon').evaluate((i) => getComputedStyle(i).color), warn, 'a prize is not in the warning colour');
          for (const sel of ['.badges-card[data-pubkey="' + D + '"] .badges-row-label', '.badges-card[data-pubkey="' + D + '"] .badges-row-num',
            '.badges-card[data-pubkey="' + A + '"] .badges-row-label', '.badges-card[data-pubkey="' + A + '"] .badges-row-num']) {
            const ratio = await textContrast(page, sel);
            assert.ok(ratio >= 4.5, sel + ' contrast ' + ratio.toFixed(2));
          }
          // How a repeater gets each badge, with the period.
          const how = await page.locator('.badges-how-list').textContent();
          assert.match(how, /Links.*at least 100 packets crossed in the last 7 days/);
          assert.match(how, /Key relay.*in the last 24 hours/);
          assert.match(how, /Depend on it.*not a prize/);
          assert.deepStrictEqual(await smallTargets(page), [], '44 px targets');
          assert.ok(await noSideways(page), 'no sideways scroll');
          await shot(page, 'badges-all-' + size.name + '-' + theme);

          // 2. A filter.
          await tap('.badges-filter[data-kind="busiest"]');
          assert.deepStrictEqual(await pressed(page), ['busiest']);
          assert.deepStrictEqual(await shownKeys(page), ORDER.filter((k) => [A, C, E].includes(k)));
          assert.strictEqual(await page.evaluate(() => location.hash), '#/tools/badges?kind=busiest');
          assert.strictEqual(await live(page), '3 of 5 repeaters shown.');
          // A search on an area name, upper case, æ ø å; the counts stay.
          if (size.touch) await tap('#badges-search'); else await page.click('#badges-search');
          await page.keyboard.type('ÆRØ');
          await page.waitForFunction(() => location.hash.includes('q='), null, { timeout: 3000 });
          assert.deepStrictEqual(await shownKeys(page), [C]);
          assert.strictEqual(await page.evaluate(() => location.hash), '#/tools/badges?kind=busiest&q=%C3%86R%C3%98');
          assert.strictEqual(await countsOf(page), ALL_COUNTS, 'the counts are for all cards, not the search');
          assert.strictEqual(await live(page), '1 of 5 repeaters shown.');
          await page.fill('#badges-search', 'vejle');
          assert.deepStrictEqual(await shownKeys(page), [A], 'Key relay in Vejle');
          await tap('.badges-filter[data-kind="all"]');
          assert.deepStrictEqual(await shownKeys(page), ORDER.filter((k) => [A, D].includes(k)), 'vejle in all kinds');
          await page.fill('#badges-search', 'østjylland');
          assert.deepStrictEqual(await shownKeys(page), [A], 'a pair in also is found');
          await page.fill('#badges-search', 'nowhere at all');
          assert.deepStrictEqual(await shownKeys(page), []);
          assert.ok(await page.locator('.badges-none').isVisible(), 'says nothing matches');
          assert.strictEqual(await live(page), '0 of 5 repeaters shown.');
          await page.fill('#badges-search', nameOf[E].split(' ')[0].toUpperCase());
          assert.ok((await shownKeys(page)).includes(E), 'a name, any case');
          await tap('.badges-filter[data-kind="depends"]');
          await page.fill('#badges-search', 'aabenraa');
          assert.deepStrictEqual(await shownKeys(page), [B]);
          assert.ok(await noSideways(page));
          if (size.touch) await shot(page, 'badges-depends-aabenraa-' + size.name + '-' + theme);

          assert.strictEqual(badgeReqs.length, 1, 'one badge request before the reload, got ' + badgeReqs.length);
          // Reload: the address keeps the filter and the search.
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
          assert.strictEqual(await page.inputValue('#badges-search'), 'aabenraa');
          assert.deepStrictEqual(await pressed(page), ['depends']);
          assert.deepStrictEqual(await shownKeys(page), [B]);
          // Back: to the Tools page (filter and search replace the entry).
          await page.goBack({ waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => location.hash === '#/tools', null, { timeout: 5000 });
          await page.waitForSelector('[data-testid="tools-badges-card"]', { timeout: 15000 });

          // 3. A tap on a name opens the node page.
          await page.goForward({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
          const nameSel = '.badges-card[data-pubkey="' + B + '"] .badges-card-name a';
          if (size.touch) await tapWhenSettled(page, nameSel, { minHeight: 16 }); else await page.click(nameSel);
          await page.waitForFunction((k) => location.hash.toLowerCase() === '#/nodes/' + k, B, { timeout: 5000 });
          assert.strictEqual(badgeReqs.length, 2, 'one badge request per page load (the reload is the second), got ' + badgeReqs.length);
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });
    }
  }

  const PHONE = { viewport: { width: 375, height: 560 }, touch: true, theme: 'light' };

  await step('375x560: typing while the answer is slow keeps the field, its text and caret; the cards follow it', async () => {
    const { ctx, page, errors, tap } = await newCtx(Object.assign({ delayMs: 1500 }, PHONE));
    try {
      await page.goto(BASE + '/#/tools/badges', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#badges-search', { timeout: 15000 });
      assert.strictEqual(await page.locator('.badges-card').count(), 0, 'no cards yet');
      await tap('#badges-search');
      await page.keyboard.type('vejle');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      const st = await page.evaluate(() => ({ focus: document.activeElement && document.activeElement.id, value: document.activeElement.value, caret: document.activeElement.selectionStart }));
      assert.deepStrictEqual(st, { focus: 'badges-search', value: 'vejle', caret: 3 });
      assert.deepStrictEqual(await shownKeys(page), ORDER.filter((k) => [A, D].includes(k)));
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  for (const c of [
    { name: 'nothing to show', reply: () => ({ status: 200, body: { linksBuiltAt: FIX.linksBuiltAt, trafficBuiltAt: FIX.trafficBuiltAt, areasAt: FIX.areasAt, rules: FIX.rules, nodes: [] } }), text: 'No repeater holds a badge right now.' },
    { name: 'only a hidden repeater', reply: () => ({ status: 200, body: { linksBuiltAt: FIX.linksBuiltAt, trafficBuiltAt: FIX.trafficBuiltAt, areasAt: FIX.areasAt, rules: FIX.rules, nodes: FIX.nodes.filter((n) => n.pubkey === HIDDEN) } }), text: 'No repeater holds a badge right now.' },
    { name: 'badges off (404)', reply: () => ({ status: 404, body: { error: 'node badges are off' } }), text: 'Badges are switched off on this server.' },
  ]) {
    await step('375x560 dark: ' + c.name + ': a plain sentence, no error, no Try again', async () => {
      const { ctx, page, errors } = await newCtx(Object.assign({}, PHONE, { theme: 'dark', reply: c.reply }));
      try {
        await page.goto(BASE + '/#/tools/badges', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.badges-message', { timeout: 15000 });
        assert.strictEqual(await page.locator('.badges-message').textContent(), c.text);
        assert.strictEqual(await page.locator('.badges-retry').count(), 0);
        assert.strictEqual(await page.locator('.badges-card').count(), 0);
        assert.ok(!(await page.locator('.badges-controls').isVisible()), 'no filters without cards');
        assert.ok((await page.locator('.badges-page').textContent()).indexOf(HIDDEN.slice(0, 8)) < 0, 'not hinted at');
        assert.ok(await noSideways(page));
        assert.deepStrictEqual(errors, []);
        await shot(page, 'badges-' + c.name.replace(/\W+/g, '-') + '-375x560-dark');
      } finally { await ctx.close(); }
    });
  }

  await step('375x560: a failed request offers Try again; a tap asks once more and shows the cards', async () => {
    const { ctx, page, errors, badgeReqs, tap } = await newCtx(Object.assign({}, PHONE, {
      reply: (n) => (n === 1 ? { status: 500, body: { error: 'boom' } } : { status: 200, body: FIX }),
    }));
    try {
      await page.goto(BASE + '/#/tools/badges?kind=hub', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.badges-retry', { timeout: 15000 });
      assert.strictEqual(await page.locator('.badges-message').textContent(), 'The badges could not be loaded.');
      await shot(page, 'badges-failed-375x560-light');
      await tap('.badges-retry');
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      assert.strictEqual(badgeReqs.length, 2);
      assert.deepStrictEqual(await shownKeys(page), ORDER.filter((k) => [B, C].includes(k)), 'the deep link\'s filter holds');
      assert.strictEqual(await page.evaluate(() => document.activeElement && document.activeElement.dataset.kind), 'hub', 'focus lands on the pressed filter');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  await step('375x560: the area page links to the badges of its area', async () => {
    const { ctx, page, errors, tap } = await newCtx(PHONE);
    try {
      await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0630', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.analytics-dagi-badges-link', { timeout: 20000 });
      assert.strictEqual(await page.locator('.analytics-dagi-badges-link').textContent(), 'Badges in this area →');
      await tap('.analytics-dagi-badges-link');
      // #1844: exactly the area, by its layer param and code (not a search).
      await page.waitForFunction(() => location.hash === '#/tools/badges?area=kommune:0630', null, { timeout: 5000 });
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      assert.strictEqual(await page.inputValue('#badges-search'), '');
      assert.strictEqual(await page.locator('.badges-area-text').textContent(), 'Area: Vejle');
      assert.deepStrictEqual(await shownKeys(page), ORDER.filter((k) => [A, D].includes(k)));
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
