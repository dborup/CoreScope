/**
 * E2E (#598, port of upstream `Kpa-clawbot/CoreScope#2245`) — whole-path hop
 * inference in the packet detail pane and the map route view.
 *
 * Fixture packet 57224a4a01c9c682, observation 147: a 22-hop flood whose every
 * hop is a 1-byte prefix, with "10" at three positions and "D6" at two.
 *
 * On master the same node ("1000💥Repeater G2") is named at all three "10"
 * positions — a node forwards a given packet once (firmware wasSeen/markSeen),
 * so at least two of those are wrong — and the detail pane and the map route
 * view disagree at five of the 22 hops, because each resolves prefixes on its
 * own. Both are checked here.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-598-hop-path-inference-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { ownObservationBytes } = require('./tests/e2e-own-observation-bytes');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const PACKET = '57224a4a01c9c682';
const OBS = '147';
const HOPS = ['37', 'BB', '29', '87', '10', '9F', 'F5', '78', '70', '10', '2D', 'D6',
  '47', 'C0', '6B', 'E2', 'D6', 'EE', '20', '10', '04', '5B'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// The Path row's hops, in order, with what each one claims about itself.
// Falls back to the Path row itself when the inferred-hops span is absent, so
// the behavioural assertions below still run (and fail) on an unported build
// rather than stopping at a missing selector.
function readPathRow(page) {
  return page.evaluate(() => {
    const span = document.querySelector('.detail-path-hops') ||
      [...document.querySelectorAll('.detail-meta dt')]
        .filter(d => d.textContent.trim() === 'Path')
        .map(d => d.nextElementSibling)[0];
    if (!span) return null;
    return [...span.querySelectorAll('.hop')].map(el => ({
      text: el.textContent.trim(),
      href: el.getAttribute('href') || null,
      title: el.getAttribute('title') || '',
      unlisted: el.classList.contains('hop-unlisted'),
      guess: el.classList.contains('hop-ambiguous'),
    }));
  });
}
const HOP_SELECTOR = '.detail-path-hops .hop, .detail-meta dd .hop';

// The byte table's hop rows: the hex each holds, the node its label links to,
// and the Path row index it is the redraw target of (null for none).
function readByteHops(page) {
  return page.evaluate(() => [...document.querySelectorAll('table.field-table tr')]
    .filter(tr => tr.cells.length >= 3 && /^Hop\s+\d+/.test(tr.cells[1].textContent.trim()))
    .map(tr => {
      const name = tr.cells[1].querySelector('.detail-hop-name');
      const a = tr.cells[1].querySelector('.hop');
      return { idx: name ? name.dataset.hopIdx : null, href: a ? a.getAttribute('href') : null,
        hex: tr.cells[2].textContent.trim() };
    }));
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });

  async function openDetail(viewport, isMobile) {
    const ctx = await browser.newContext(Object.assign({ viewport: viewport },
      isMobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}));
    const page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on('pageerror', e => errors.push(String(e.message)));
    await page.goto(`${BASE}/#/packets/${PACKET}?obs=${OBS}&timeWindow=0`, { waitUntil: 'load' });
    await page.waitForSelector(HOP_SELECTOR, { timeout: 30000 });
    // The pane renders before the neighbour graph lands and redraws the hop
    // rows when it does; read the settled state.
    await page.waitForTimeout(2500);
    return { ctx, page, errors };
  }

  // Opens the desktop detail pane with /api/analytics/neighbor-graph held
  // back, so its first render is read before the graph lands. landGraph()
  // lets the graph through and returns once the pane has redrawn its hops in
  // place (#598): it marks the hop elements first and waits for them to be
  // replaced. ownBytes gives the observation its own bytes.
  async function openHeldDetail(ownBytes) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on('pageerror', e => errors.push(String(e.message)));
    let release;
    const held = new Promise(r => { release = r; });
    await page.route(u => u.pathname === '/api/analytics/neighbor-graph', async route => {
      await held;
      await route.continue();
    });
    if (ownBytes) await ownObservationBytes(page, PACKET);
    await page.goto(`${BASE}/#/packets/${PACKET}?obs=${OBS}&timeWindow=0`, { waitUntil: 'load' });
    await page.waitForSelector(HOP_SELECTOR, { timeout: 30000 });
    await page.waitForSelector('table.field-table', { timeout: 30000 });
    async function landGraph() {
      const marked = await page.evaluate(() => {
        const els = document.querySelectorAll('.detail-path-hops .hop, .detail-hop-name > *');
        els.forEach(el => { el.dataset.e2eStale = '1'; });
        return els.length;
      });
      assert(marked > 0, 'hop elements to watch for the redraw');
      release();
      await page.waitForFunction(() => !document.querySelector('[data-e2e-stale]'), null, { timeout: 15000 })
        .catch(() => { throw new Error('the pane did not redraw its hops when the neighbour graph landed'); });
    }
    return { ctx, page, errors, landGraph };
  }

  console.log(`\n#598 E2E against ${BASE} — packet ${PACKET}, observation ${OBS}\n`);

  // ── Desktop ──
  const desktop = await openDetail({ width: 1280, height: 900 }, false);
  const page = desktop.page;
  let hops = null;

  await step('the Path row renders all 22 hops from their own redrawable span', async () => {
    hops = await readPathRow(page);
    assert(hops, 'the Path row is readable');
    assert(hops.length === HOPS.length,
      `expected ${HOPS.length} hops, got ${hops.length}: ` + JSON.stringify(hops.map(h => h.text)));
    assert(await page.$('.detail-path-hops'),
      'and its hops sit in .detail-path-hops, the in-place redraw target');
  });

  await step('every hop was inferred — each says how likely it is, or why it is unlisted', async () => {
    const bad = hops.filter(h => !/% likely|no listed node with this prefix|no known node has this prefix|no GPS to check/.test(h.title));
    assert(bad.length === 0,
      'hops with no inferred tooltip: ' + JSON.stringify(bad.map(h => [h.text, h.title])));
  });

  await step('no node is named at two positions (a node forwards a flood once)', async () => {
    const named = hops.filter(h => h.href).map(h => h.href);
    const dupes = named.filter((h, i) => named.indexOf(h) !== i);
    assert(dupes.length === 0,
      'the same node appears at several hops: ' + JSON.stringify(dupes) +
      ' — full path ' + JSON.stringify(hops.map(h => h.text)));
  });

  await step('the prefix "10", at three positions, is not one node three times', async () => {
    const idx = HOPS.reduce((a, h, i) => (h === '10' ? a.concat(i) : a), []);
    assert(idx.length === 3, 'fixture: "10" sits at three positions, got ' + idx.length);
    // At most one of them can be a given node. Master names the same node at
    // all three; here the others are reported unlisted rather than guessed.
    const named = idx.map(i => hops[i].href).filter(Boolean);
    assert(new Set(named).size === named.length,
      'no node is named at two of the three "10" positions, got ' +
      JSON.stringify(idx.map(i => hops[i].text)));
    assert(new Set(idx.map(i => hops[i].text)).size > 1,
      'the three "10" hops do not all show the same thing, got ' +
      JSON.stringify(idx.map(i => hops[i].text)));
  });

  await step('an unlisted hop shows its hex prefix, not a node that shares it', async () => {
    const unlisted = hops.filter(h => h.unlisted);
    assert(unlisted.length > 0, 'this path has unlisted hops on the fixture catalogue');
    for (const h of unlisted) {
      if (/no GPS/.test(h.title)) continue; // a named node without a position
      assert(/^[0-9A-Fa-f]{2}$/.test(h.text),
        'an unlisted hop is labelled with its prefix, got ' + JSON.stringify(h.text));
    }
  });

  await step('a candidate badge opens a popover listing each candidate\'s likelihood', async () => {
    const btn = await page.$('.detail-path-hops .hop-conflict-btn, .detail-meta dd .hop-conflict-btn');
    assert(btn, 'at least one hop offers its candidates');
    await btn.click();
    await page.waitForSelector('.hop-conflict-popover', { timeout: 10000 });
    const pop = await page.evaluate(() => {
      const el = document.querySelector('.hop-conflict-popover');
      return { header: el.querySelector('.hop-conflict-header').textContent.trim(),
        items: [...el.querySelectorAll('.hop-conflict-item')].map(i => i.textContent.replace(/\s+/g, ' ').trim()) };
    });
    assert(/likely .+ \(\d+%\)|unlisted node \(\d+%\)/.test(pop.header),
      'the popover header states the inferred answer: ' + pop.header);
    assert(pop.items.length > 0, 'and lists the candidates');
    assert(pop.items.some(t => /\d+%|no GPS|hop \d+/.test(t)),
      'each candidate carries its likelihood (or where the path uses it instead): ' + JSON.stringify(pop.items));
    // Dismiss through the delegated document listener. Escape would reach
    // _pktEsc and close the whole detail panel (#282).
    await page.mouse.click(5, 5);
    await page.waitForSelector('.hop-conflict-popover', { state: 'detached', timeout: 10000 });
  });

  await step('no uncaught page error on the detail pane', async () => {
    assert(desktop.errors.length === 0, desktop.errors.join(' | '));
  });

  // ── The byte breakdown, before and after the neighbour graph lands ──
  // With bytes that hold the observation's own path, the byte table's hop
  // rows are the Path row's hops: every row names the same node, also after
  // the late redraw. The fixture's observation stores no bytes of its own,
  // so the pane shows the transmission's, whose path is 17 hops (#1876);
  // the first step gives it its own, the second checks the pane without.
  await step('with its own bytes, the byte breakdown names the same node as the Path row at every hop, before and after the redraw', async () => {
    const d = await openHeldDetail(true);
    try {
      for (const when of ['before the neighbour graph lands', 'after its redraw']) {
        if (when !== 'before the neighbour graph lands') await d.landGraph();
        const path = await readPathRow(d.page);
        const bytes = await readByteHops(d.page);
        assert(path && path.length === HOPS.length, `${when}: the Path row has ${HOPS.length} hops, got ${path ? path.length : 'none'}`);
        assert(bytes.length === HOPS.length, `${when}: the byte table lists all ${HOPS.length} hops, got ${bytes.length}`);
        bytes.forEach((b, i) => {
          assert(b.idx === String(i), `${when}: byte row ${i} carries index ${b.idx}`);
          assert(b.hex === HOPS[i], `${when}: byte row ${i} holds ${b.hex}, the path says ${HOPS[i]}`);
        });
        const mismatch = bytes.map((b, i) => [i, b.href, path[i].href]).filter(r => r[1] !== r[2]);
        assert(mismatch.length === 0, `${when}: byte table vs Path row: ` + JSON.stringify(mismatch));
        assert(!(await d.page.$('.field-path-note')), `${when}: no note, the bytes are the observation's own`);
      }
      assert(d.errors.length === 0, 'no uncaught page error: ' + d.errors.join(' | '));
    } finally {
      await d.ctx.close();
    }
  });

  await step('without bytes of its own, the note stands, the Path row keeps its 22 hops and no byte row claims one', async () => {
    const d = await openHeldDetail(false);
    try {
      for (const when of ['before the neighbour graph lands', 'after its redraw']) {
        if (when !== 'before the neighbour graph lands') await d.landGraph();
        const path = await readPathRow(d.page);
        assert(path && path.length === HOPS.length, `${when}: the Path row has ${HOPS.length} hops, got ${path ? path.length : 'none'}`);
        const note = await d.page.$eval('.field-path-note', el => el.textContent.trim()).catch(() => null);
        assert(note && note.includes(HOPS.join(' → ')),
          `${when}: the note names the observation's path, got ${JSON.stringify(note)}`);
        const bytes = await readByteHops(d.page);
        // The transmission's bytes: path length 0x11, the first 17 hops.
        assert(bytes.length === 17, `${when}: the byte table lists the 17 hops in its bytes, got ${bytes.length}`);
        assert(bytes.every((b, i) => b.hex === HOPS[i]), `${when}: and those bytes' hops: ` + JSON.stringify(bytes.map(b => b.hex)));
        const claimed = bytes.filter(b => b.idx !== null);
        assert(claimed.length === 0, `${when}: no byte row is a Path row hop's redraw target, got ` + JSON.stringify(claimed));
        assert(!(await d.page.$('.detail-hop-name')), `${when}: nothing in the pane is named as one of the Path row's hops but the Path row`);
      }
      assert(d.errors.length === 0, 'no uncaught page error: ' + d.errors.join(' | '));
    } finally {
      await d.ctx.close();
    }
  });

  // ── The map route view, for the same observation ──
  await step('the map route list matches the detail pane hop for hop', async () => {
    const errors = [];
    page.on('pageerror', e => errors.push(String(e.message)));
    await page.goto(`${BASE}/#/map?packet=${PACKET}&obs=${OBS}`, { waitUntil: 'load' });
    await page.waitForSelector('.mc-rt-row', { timeout: 30000 });
    await page.waitForTimeout(2000);
    const rows = await page.evaluate(() => [...document.querySelectorAll('.mc-rt-row')].map(r => ({
      name: (r.querySelector('.mc-rt-name') || r).textContent.replace(/\s+/g, ' ').trim(),
      fromPayload: /from payload/.test(r.textContent),
      unlisted: /unlisted/.test(r.textContent),
    })));
    const relays = rows.filter(r => !r.fromPayload);
    assert(relays.length === HOPS.length,
      `the route lists the 22 recorded relays (plus payload endpoints), got ${relays.length}: ` +
      JSON.stringify(rows.map(r => r.name)));
    // Each row's label is the node name, or the hex prefix for an unlisted hop
    // — the same thing the Path row shows.
    const mismatch = relays.map((r, i) => [i, r.name, hops[i].text])
      .filter(([, a, b]) => !a.includes(b) && !b.includes(a.replace(/ unlisted$/, '')));
    assert(mismatch.length === 0,
      'route row vs detail hop: ' + JSON.stringify(mismatch));
    const unlistedRows = relays.filter(r => r.unlisted).length;
    const unlistedHops = hops.filter(h => h.unlisted && !/no GPS/.test(h.title)).length;
    assert(unlistedRows === unlistedHops,
      `the route marks the same hops unlisted as the detail pane (${unlistedRows} vs ${unlistedHops})`);
    assert(errors.length === 0, 'no uncaught page error on the map: ' + errors.join(' | '));
  });

  await desktop.ctx.close();

  // ── Mobile ──
  await step('the same path renders on a 390px viewport, badges included', async () => {
    const m = await openDetail({ width: 390, height: 844 }, true);
    try {
      const mHops = await readPathRow(m.page);
      assert(mHops && mHops.length === HOPS.length,
        `expected ${HOPS.length} hops at 390px, got ${mHops ? mHops.length : 'no Path row'}`);
      const named = mHops.filter(h => h.href).map(h => h.href);
      assert(new Set(named).size === named.length, 'no node named twice at 390px');
      const btn = await m.page.$('.detail-path-hops .hop-conflict-btn, .detail-meta dd .hop-conflict-btn');
      assert(btn, 'a candidate badge is present at 390px');
      const box = await btn.boundingBox();
      assert(box && box.width > 0 && box.height > 0, 'and it is laid out, not collapsed');
      await btn.click();
      await m.page.waitForSelector('.hop-conflict-popover', { timeout: 10000 });
      const inView = await m.page.evaluate(() => {
        const r = document.querySelector('.hop-conflict-popover').getBoundingClientRect();
        return r.left >= 0 && r.right <= window.innerWidth + 1;
      });
      assert(inView, 'the candidate popover stays inside the 390px viewport');
      assert(m.errors.length === 0, 'no uncaught page error at 390px: ' + m.errors.join(' | '));
    } finally {
      await m.ctx.close();
    }
  });

  await browser.close();
  console.log(`\n#598 E2E: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
