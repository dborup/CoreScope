/* #1552: on the grouped Packets page a row that grows live shows the time of
 * its newest reception, as a reload does (the grouped row's `latest`), not
 * the packet's first reception. A frame carries the reception's own time
 * and observation id in data.packet (observation_timestamp, observation_id);
 * its `timestamp` stays the first reception. The id decides which of two
 * equally long paths heads a row (the server's rule, #1546), also when a new
 * packet's frames arrive newest first. A frame of an older server (no new
 * fields) works as before.
 *
 * The real packets page, app.js API helper, WebSocket and debounce run at
 * 1280x800 (mouse) and 375x560 (touch). Every request is fulfilled here,
 * including the WebSocket; no server, external service or real mesh data is
 * used.
 *
 * Usage: node test-issue-1552-packets-live-row-time-e2e.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ORIGIN = 'http://127.0.0.1:18552';
const PUB = path.join(__dirname, 'public');
const NOW = Date.now();
const ago = min => new Date(NOW - min * 60000).toISOString();
const H1 = '1552000000000001', H2 = '1552000000000002', H3 = '1552000000000003';
const OBSERVERS = [
  { id: 'obs-a', name: 'Alpha', iata: 'AAA' }, { id: 'obs-b', name: 'Bravo', iata: 'BBB' },
  { id: 'obs-c', name: 'Charlie', iata: 'CCC' }, { id: 'obs-d', name: 'Delta', iata: 'DDD' }];

// Grouped API rows (groupedTxsToPage): H2 heard 8 min ago sorts above H1,
// first and last heard 12 min ago. Both lie inside the 15-minute window
// the suite sets: the page, like the server (?since= on first_seen), leaves out a
// live reception of a packet first heard before the window.
function row(hash, txID, minutes, observer) {
  return { hash, id: txID, first_seen: ago(minutes), latest: ago(minutes), count: 1, observer_count: 1,
    observation_count: 1, observer_id: observer, observer_name: observer, path_json: '[]',
    payload_type: 4, route_type: 1, raw_hex: '1100', decoded_json: '{"type":"ADVERT"}', snr: 5, rssi: -90 };
}
const initial = [row(H2, 2, 8, 'obs-b'), row(H1, 1, 12, 'obs-a')];

// A frame's data.packet as IngestNewFromDB/IngestNewObservations send it:
// `id` the transmission's, `timestamp` and `first_seen` its first reception.
function frame(hash, txID, firstSeenMin, observer, pathJSON, rx) {
  const p = { id: txID, hash, first_seen: ago(firstSeenMin), timestamp: ago(firstSeenMin), observer_id: observer,
    observer_name: observer, path_json: pathJSON, payload_type: 4, route_type: 1, raw_hex: '1100',
    decoded_json: '{"type":"ADVERT"}', snr: 7, rssi: -80, observation_count: 2 };
  if (rx) Object.assign(p, { observation_id: rx.id, observation_timestamp: ago(rx.min) });
  return p;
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
    if (url.pathname === '/api/packets/' + H1) return route.fulfill({ json: {
      packet: { ...initial[1], timestamp: ago(12) },
      observations: [{ id: 500, observer_id: 'obs-a', observer_name: 'obs-a', path_json: '[]', timestamp: ago(12), snr: 5, rssi: -90 }] } });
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
    'hop-resolver.js', 'hop-display.js', 'scope-member-filter.js', 'area-filter.js', 'link-margin.js']) {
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

  // One WebSocket message per frame, as the hub sends them; app.js batches
  // the ones that arrive inside its debounce.
  const send = packets => { for (const p of packets) socket.send(JSON.stringify({ type: 'packet', data: {
    packet: p, decoded: { header: { payloadTypeName: 'ADVERT' }, payload: {} } } })); };
  const order = () => page.locator('#pktBody tr[data-hash]:not(.group-child)').evaluateAll(rs => rs.map(r => r.dataset.hash));
  const timeText = sel => page.locator(sel + ' > td.col-time .timestamp-text').first().innerText();
  const absolute = iso => page.evaluate(i => formatAbsoluteTimestamp(i), iso);
  const observerOf = hash => page.locator('#pktBody tr[data-hash="' + hash + '"]:not(.group-child) > td.col-observer')
    .getAttribute('data-filter-value');
  const waitCount = (hash, n) => page.waitForFunction(([h, c]) => {
    const g = document.querySelector('#pktBody tr[data-hash="' + h + '"] .badge-obs');
    return g && g.textContent.trim() === String(c);
  }, [hash, n]);
  let checks = 0;

  assert.deepEqual(await order(), [H2, H1]); checks++;
  assert.equal(await timeText('tr[data-hash="' + H1 + '"]'), await absolute(ago(12))); checks++;

  // A second reception of H1, two minutes ago, from a current server.
  send([frame(H1, 1, 12, 'obs-c', '[]', { id: 501, min: 2 })]);
  await waitCount(H1, 2);
  assert.equal(await timeText('tr[data-hash="' + H1 + '"]'), await absolute(ago(2)),
    label + ': the row shows its newest reception'); checks++;
  assert.deepEqual(await order(), [H1, H2], label + ': and sorts by it, as a reload does'); checks++;
  console.log('PASS ' + label + ': a live reception moves the row time to its own time and the row to the top');

  // A frame of an older server: no new fields, the time as before.
  send([frame(H2, 2, 8, 'obs-c', '[]')]);
  await waitCount(H2, 2);
  assert.equal(await timeText('tr[data-hash="' + H2 + '"]'), await absolute(ago(8)), label + ': old frame'); checks++;
  console.log('PASS ' + label + ': a frame without the new fields keeps the row time as today');

  // A new packet whose two receptions of equally long paths arrive newest
  // first in one batch (IngestNewFromDB's order): the lower id heads the row.
  send([frame(H3, 3, 5, 'obs-d', '["AA"]', { id: 602, min: 1 }), frame(H3, 3, 5, 'obs-b', '["BB"]', { id: 601, min: 5 })]);
  await waitCount(H3, 2);
  assert.equal(await observerOf(H3), 'Bravo', label + ': observation 601 heads the row, as after a reload'); checks++;
  assert.equal(await timeText('tr[data-hash="' + H3 + '"]'), await absolute(ago(1)), label + ': newest reception'); checks++;
  assert.deepEqual(await order(), [H3, H1, H2]); checks++;
  console.log('PASS ' + label + ': of equally long live paths the lowest observation id heads a new row');

  if (!touch) {
    // An expanded row: a live child shows its own reception time.
    await page.locator('tr[data-hash="' + H1 + '"] > td.col-expand').click();
    await page.waitForSelector('tr.group-child[data-parent-hash="' + H1 + '"]');
    send([frame(H1, 1, 12, 'obs-d', '[]', { id: 503, min: 0.5 })]);
    await waitCount(H1, 3);
    const childTimes = await page.locator('tr.group-child[data-parent-hash="' + H1 + '"] > td.col-time .timestamp-text').allInnerTexts();
    assert(childTimes.includes(await absolute(ago(0.5))), label + ': live child time ' + JSON.stringify(childTimes)); checks++;
    assert.equal(await timeText('tr[data-hash="' + H1 + '"]:not(.group-child)'), await absolute(ago(0.5))); checks++;
    console.log('PASS ' + label + ': a live child of an expanded row shows its own reception time');
  } else {
    // At phone width the time column stays on screen and is not cut off.
    const box = await page.locator('tr[data-hash="' + H1 + '"] > td.col-time').boundingBox();
    assert(box && box.width > 0 && box.x >= 0 && box.x + box.width <= width + 1, label + ': time cell on screen ' + JSON.stringify(box)); checks++;
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(sideways, false, label + ': no sideways page scroll'); checks++;
    console.log('PASS ' + label + ': the time cell is on screen at phone width');
  }
  await page.screenshot({ path: path.join(process.env.E2E_SHOT_DIR || require('node:os').tmpdir(), 'issue-1552-' + label + '.png') });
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
  console.log('test-issue-1552-packets-live-row-time-e2e.js: ' + checks + ' checks passed');
}

main().catch(err => { console.error(err); process.exit(1); });
