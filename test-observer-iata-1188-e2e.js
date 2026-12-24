/**
 * E2E test (#1188): observer IATA must render alongside observer name
 * on packets rows and in the detail pane. Plus, the wireshark-style
 * filter grammar must accept `observer_iata` / `iata` expressions.
 *
 * Runs against the e2e fixture (see test-fixtures/e2e-fixture.db).
 * Observers in the fixture carry IATA codes (e.g. SJC, OAK, MRY),
 * so once the UI changes land, at least one rendered packet row must
 * carry one of those codes next to its observer name.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-observer-iata-1188-e2e.js
 */
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3000';

async function test(name, fn) {
  try {
    await fn();
    console.log(`  \u2705 ${name}`);
  } catch (err) {
    console.log(`  \u274c ${name}: ${err.message}`);
    process.exit(1);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

async function run() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
  });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);

  console.log(`\nRunning observer-IATA E2E tests against ${BASE}\n`);

  await test('Packets table renders an IATA badge in an observer cell', async () => {
    await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
    // Wide time window so fixture rows are in scope
    await page.evaluate(() => localStorage.setItem('meshcore-time-window', '525600'));
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('[data-loaded="true"]', { timeout: 20000 });
    await page.waitForSelector('table tbody tr:not([id^=vscroll])', { timeout: 15000 });

    // Cells in the Observer column should contain a `.badge-iata` element
    // for at least one row that has a known IATA.
    const iataBadges = await page.$$('td.col-observer .badge-iata');
    assert(iataBadges.length > 0,
      `expected at least one .badge-iata inside a .col-observer cell; got ${iataBadges.length}`);

    // The badge text should be a recognizable IATA code (3 uppercase letters)
    const text = (await iataBadges[0].textContent() || '').trim();
    assert(/^[A-Z]{3}$/.test(text), `expected 3-letter IATA in badge, got "${text}"`);
  });

  await test('Filter grammar: observer_iata == "<code>" narrows the table', async () => {
    await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-loaded="true"]', { timeout: 20000 });
    await page.waitForSelector('table tbody tr:not([id^=vscroll])', { timeout: 15000 });

    // Pick the first IATA shown in any badge in the table
    const firstBadge = await page.$('td.col-observer .badge-iata');
    assert(firstBadge, 'no .badge-iata found to pick a filter value from');
    const iata = (await firstBadge.textContent() || '').trim();
    assert(/^[A-Z]{3}$/.test(iata), `expected IATA, got "${iata}"`);

    // The IATA badges of each drawn row
    const rowAreas = () => page.evaluate(() =>
      Array.from(document.querySelectorAll('#pktTable tbody tr[data-hash]'), tr =>
        Array.from(tr.querySelectorAll('td.col-observer .badge-iata'), b => b.textContent.trim())));
    assert((await rowAreas()).some(areas => !areas.includes(iata)),
      `precondition: every drawn row has IATA ${iata}, so the filter has nothing to remove`);

    // Apply the filter — `iata == "XXX"` should leave rows visible
    const input = await page.$('#packetFilterInput');
    assert(input, 'packet filter input not found');
    await input.fill(`iata == "${iata}"`);
    await page.waitForTimeout(500); // debounce

    const rowsAfter = await rowAreas();
    assert(rowsAfter.length > 0, `expected matching rows for iata == "${iata}"`);

    // Every remaining row should carry the IATA. A packet heard in several
    // areas has a badge for each (#1189), so its row may show others too.
    // Whether such rows match depends on which row comes first (#1578).
    for (const areas of rowsAfter) {
      assert(areas.includes(iata), `row with IATA ${areas.join('+') || '(none)'} when filter is iata == "${iata}"`);
    }
  });

  await test('Mobile viewport (375px): observer column drops from row, but IATA badge still appears in expanded detail panel (#1415 locked spec)', async () => {
    // #1415 locked column-priority spec: col-observer is tier-3 (desktop only,
    // hidden ≤1024px). The iron rule: anything hidden from the row at the
    // current viewport MUST appear in the expanded Details pane. So at 375px:
    //   (a) `td.col-observer` is hidden (display:none via .col-hidden)
    //   (b) tapping a row opens the panel whose .detail-meta carries the
    //       Observer row + .badge-iata next to the observer name.
    //
    // Mobile caps a saved time window above 3 h back to 15 min (#340), so a
    // plain #/packets list here only had rows while the freshened fixture was
    // under 15 min old (#567). A ?hash= list suppresses the time window, so
    // pin a packet heard by exactly one IATA-tagged observer instead.
    const mobile = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const mpage = await mobile.newPage();
    mpage.setDefaultTimeout(15000);
    const res = await mpage.request.get(`${BASE}/api/packets?limit=500&groupByHash=true`);
    assert(res.ok(), `GET /api/packets: HTTP ${res.status()}`);
    const pinned = ((await res.json()).packets || [])
      .find(p => p.observation_count === 1 && /^[A-Z]{3}$/.test(p.observer_iata || ''));
    assert(pinned, 'fixture has no single-observation packet from an IATA-tagged observer');
    await mpage.goto(`${BASE}/#/packets?hash=${encodeURIComponent(pinned.hash)}`, { waitUntil: 'domcontentloaded' });
    await mpage.waitForSelector('[data-loaded="true"]', { timeout: 20000 });
    await mpage.waitForSelector('table tbody tr:not([id^=vscroll])', { timeout: 15000 });

    // (a) observer column hidden in the row at 375px
    // Query and read the cells in one evaluate: the list re-renders its rows
    // after data-loaded, and $eval's element, read in a second round trip,
    // can be detached by then. A detached <td> has computed display "" and
    // read as visible (#567).
    const observerCells = await mpage.evaluate(() =>
      Array.from(document.querySelectorAll('#pktTable tbody td.col-observer'), td => getComputedStyle(td).display));
    assert(observerCells.length > 0, 'no observer cell in the packets table at 375px');
    assert(observerCells.every(d => d === 'none'),
      `observer column should be hidden in rows at 375px (tier-3, desktop-only per #1415 spec), got display ${JSON.stringify(observerCells)}`);

    // (b) tap the row → detail panel renders observer + IATA badge. The list
    // re-renders its rows after data-loaded (hop and observer decoration), so
    // tap through a locator, which re-resolves a replaced row, rather than a
    // handle that can be detached by then (#567).
    await mpage.locator(`table tbody tr[data-hash="${pinned.hash}"]`).click();
    await mpage.waitForSelector('.detail-meta', { timeout: 10000 });
    // One evaluate again, so the badge is read from a single render.
    const badge = await mpage.evaluate(() => {
      const el = document.querySelector('.detail-meta .badge-iata');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height, text: el.textContent.trim() };
    });
    assert(badge, '.badge-iata must appear in .detail-meta after tapping a row at 375px');
    assert(badge.width > 0 && badge.height > 0,
      `.detail-meta .badge-iata has zero/no dimensions: ${badge.width}x${badge.height}`);
    const detailText = badge.text;
    assert(detailText === pinned.observer_iata,
      `.detail-meta .badge-iata shows "${detailText}", want the observer's IATA "${pinned.observer_iata}"`);
    await mobile.close();
  });

  await browser.close();
  console.log(`\nAll observer-IATA E2E tests passed.\n`);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
