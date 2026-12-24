/* #1578: on the grouped Packets page, rows heard in the same second keep
 * one order: the server sorts grouped rows by `latest` and breaks a tie by
 * transmission id, the newest first, and the page does the same after a
 * live update. Before, the page kept ties in the order they happened to be
 * in, so a row that a live reception moved into a tie could sit at another
 * place than after a reload.
 *
 * The real packets page, app.js API helper, WebSocket and debounce run at
 * 1280x800 (mouse) and 375x560 (touch). Every request is fulfilled here,
 * including the WebSocket; no server, external service or real mesh data is
 * used.
 *
 * Usage: node test-issue-1578-packets-tie-order-e2e.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ORIGIN = 'http://127.0.0.1:18578';
const PUB = path.join(__dirname, 'public');
const NOW = Date.now();
const ago = min => new Date(NOW - min * 60000).toISOString();
const HA = '1578000000000001', HB = '1578000000000002', HC = '1578000000000003', HD = '1578000000000004';
const OBSERVERS = [{ id: 'obs-a', name: 'Alpha', iata: 'AAA' }, { id: 'obs-b', name: 'Bravo', iata: 'BBB' }];

// Grouped API rows (groupedTxsToPage), in the server's order: HA (id 1)
// and HB (id 2) were last heard in the same second, 8 minutes ago, so the
// newer transmission HB comes first; HC (id 3) was last heard 12 minutes
// ago. Transmission ids follow the first reception, as the ingestor
// inserts them. All lie inside the 15-minute window the suite sets.
function row(hash, txID, firstMin, latestMin) {
  return { id: txID, hash, first_seen: ago(firstMin), latest: ago(latestMin), count: 1, observer_count: 1,
    observation_count: 1, observer_id: 'obs-a', observer_name: 'obs-a', path_json: '[]',
    payload_type: 4, route_type: 1, raw_hex: '1100', decoded_json: '{"type":"ADVERT"}', snr: 5, rssi: -90 };
}
const initial = [row(HB, 2, 13, 8), row(HA, 1, 14, 8), row(HC, 3, 12, 12)];

// A frame's data.packet as IngestNewFromDB/IngestNewObservations send it:
// `id` the transmission's, `timestamp` and `first_seen` its first
// reception, the reception's own id and time in observation_id/_timestamp.
function frame(hash, txID, firstMin, rx) {
  return { id: txID, hash, first_seen: ago(firstMin), timestamp: ago(firstMin), observer_id: 'obs-b',
    observer_name: 'obs-b', path_json: '[]', payload_type: 4, route_type: 1, raw_hex: '1100',
    decoded_json: '{"type":"ADVERT"}', snr: 7, rssi: -80, observation_id: rx.id, observation_timestamp: ago(rx.min) };
}

async function run(browser, { width, height, touch }) {
  const label = width + 'x' + height;
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: !!touch, isMobile: !!touch });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let socket;
  await page.routeWebSocket('**', ws => { socket = ws; });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/api/packets') return route.fulfill({ json: { packets: initial, total: initial.length } });
    if (url.pathname === '/api/observers') return route.fulfill({ json: { observers: OBSERVERS } });
    if (url.pathname === '/api/nodes') return route.fulfill({ json: { nodes: [], total: 0 } });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    if (url.pathname === '/icons/phosphor-sprite.svg') return route.fulfill({
      contentType: 'image/svg+xml', body: fs.readFileSync(path.join(PUB, 'icons/phosphor-sprite.svg')) });
    return route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><html><body><main id="fixture"></main></body></html>' });
  });
  await page.goto(ORIGIN + '/#/packets');
  await page.evaluate(() => {
    try {
      localStorage.clear();
      localStorage.setItem('meshcore-timestamp-mode', 'absolute');
      // The window the fixture times are chosen for, on desktop and phone.
      localStorage.setItem('meshcore-time-window', '15');
    } catch (e) {}
  });
  await page.addStyleTag({ path: path.join(PUB, 'style.css') });
  for (const file of ['payload-labels.js', 'roles.js', 'my-nodes.js', 'app.js', 'packet-helpers.js', 'geo-distance.js',
    'hop-resolver.js', 'hop-display.js', 'scope-member-filter.js', 'area-filter.js', 'link-margin.js', 'table-sort.js']) {
    await page.addScriptTag({ path: path.join(PUB, file) });
  }
  await page.evaluate(() => {
    window.RegionFilter = { init(){}, onChange(){}, offChange(){}, setSelected(){}, getRegionParam(){ return ''; },
      placeMenu(){}, watchMenu(){ return function () {}; } };
    window.fixturePages = {};
    registerPage = (name, mod) => { window.fixturePages[name] = mod; };
  });
  await page.addScriptTag({ path: path.join(PUB, 'table-focus.js') }); // packets.js needs it (#1632)
  await page.addScriptTag({ path: path.join(PUB, 'packets.js') });
  await page.evaluate(async () => {
    await window.fixturePages.packets.init(document.getElementById('fixture'));
    connectWS();
  });
  await page.waitForSelector('#pktLeft[data-loaded="true"]');

  const send = packets => { for (const p of packets) socket.send(JSON.stringify({ type: 'packet', data: {
    packet: p, decoded: { header: { payloadTypeName: 'ADVERT' }, payload: {} } } })); };
  const order = () => page.locator('#pktBody tr[data-hash]:not(.group-child)').evaluateAll(rs => rs.map(r => r.dataset.hash));
  const waitCount = (hash, n) => page.waitForFunction(([h, c]) => {
    const g = document.querySelector('#pktBody tr[data-hash="' + h + '"] .badge-obs');
    return g && g.textContent.trim() === String(c);
  }, [hash, n]);
  const waitRow = hash => page.waitForSelector('#pktBody tr[data-hash="' + hash + '"]:not(.group-child)');
  let checks = 0;

  // The page sorts the loaded rows (Time, newest first) and keeps the
  // server's order of the tie.
  assert.deepEqual(await order(), [HB, HA, HC], label + ': the server order of a tie stays'); checks++;

  // A reception of HC (id 3) in the same second as HA and HB: after a
  // reload HC, the newest transmission of the three, comes first.
  send([frame(HC, 3, 12, { id: 701, min: 8 })]);
  await waitCount(HC, 2);
  assert.deepEqual(await order(), [HC, HB, HA], label + ': a row moved into a tie takes its place by transmission id'); checks++;
  console.log('PASS ' + label + ': a live reception that ties orders the row by transmission id, as a reload does');

  // A new packet heard in that second is the newest transmission: first.
  send([frame(HD, 4, 8, { id: 702, min: 8 })]);
  await waitRow(HD);
  assert.deepEqual(await order(), [HD, HC, HB, HA], label + ': a new live row in a tie'); checks++;
  console.log('PASS ' + label + ': a new live row heard in the same second comes first');

  if (touch) {
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(sideways, false, label + ': no sideways page scroll'); checks++;
  }
  await page.screenshot({ path: path.join(process.env.E2E_SHOT_DIR || require('node:os').tmpdir(), 'issue-1578-' + label + '.png') });
  assert.deepEqual(errors, [], label + ': page errors'); checks++;
  await context.close();
  return checks;
}

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  let checks = 0;
  try {
    checks += await run(browser, { width: 1280, height: 800 });
    checks += await run(browser, { width: 375, height: 560, touch: true });
  } finally {
    await browser.close();
  }
  console.log('test-issue-1578-packets-tie-order-e2e.js: ' + checks + ' checks passed');
}

main().catch(err => { console.error(err); process.exit(1); });
