/* #406: real packets DOM + app.js WebSocket batching with deterministic API
 * fixtures. Browser requests are fulfilled locally, including the WebSocket;
 * no running server, external service or real mesh data is used. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ORIGIN = 'http://127.0.0.1:18406';
const PUB = path.join(__dirname, 'public');
const hash = id => id.toString(16).padStart(16, '0');
function packet(id, decoded, type = 5) {
  return { id, hash: hash(id), payload_type: type, route_type: 1,
    timestamp: new Date().toISOString(), latest: new Date().toISOString(),
    path_json: '[]', decoded_json: typeof decoded === 'string' ? decoded : JSON.stringify({ type: 'CHAN', ...decoded }),
    observer_id: 'fixture-observer', observer_name: 'Fixture observer',
    count: 1, observation_count: 1, raw_hex: '1500', payload_length: 1 };
}
// Deliberately independently specified fixture lookup: it is NOT the production
// predicate under test. It models the backend's exact-name OR enc_<HEX> contract.
const initial = [packet(1, { channel: '#one', channelHashHex: 'AB' }),
  packet(2, { channel: '#two', channelHashHex: 'CD' }),
  packet(3, { channelHashHex: 'AB' }),
  // SQL fallback can select a row using t.channel_hash even when decoded_json
  // is sparse/null. REST does not expose that indexed column. Its selection
  // stays authoritative: the frontend must not re-filter this HTTP result.
  { ...packet(4, {}), decoded_json: null }];
const matches = { '#one': [1, 4], '#two': [2], enc_AB: [1, 3], enc_CD: [2] };
// #1470: grouped rows served after the live ones, for the reload comparison.
// Field list as cmd/server/store.go groupedTxsToPage writes a grouped row.
const served = [];
// #1497: GET /api/packets/<hash> bodies, for the rows a test expands or selects.
const details = {};
// #1517: POST /api/packets/observations results per hash, for a sort change.
const batches = {};
const apiCalls = [];

async function main() {
  const browser = await chromium.launch({ headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined });
  let checks = 0;
  try {
    // 1024 selects the real mobile cap of 1000 packets, without modifying JS.
    const page = await browser.newPage({ viewport: { width: 1024, height: 900 } });
    page.setDefaultTimeout(10000);
    // The checks below are about the Observer sort (#1517), a saved choice;
    // First heard, the default since #1547, has its own suites.
    await page.addInitScript(() => {
      if (sessionStorage.getItem('e2e406-sort')) return;
      sessionStorage.setItem('e2e406-sort', '1');
      localStorage.setItem('meshcore-obs-sort', 'observer');
    });
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    let socket, releaseNodes, nodesHeld;
    await page.routeWebSocket('**', ws => { socket = ws; });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname.startsWith('/api/')) apiCalls.push(url.pathname);
      if (url.pathname === '/api/packets') {
        requests.push(url.searchParams);
        let ids = matches[url.searchParams.get('channel')] || [1, 2, 3, 4];
        if (url.searchParams.has('hash')) ids = [Number.parseInt(url.searchParams.get('hash'), 16)];
        let packets = initial.filter(p => ids.includes(p.id));
        if (!url.searchParams.get('channel') && !url.searchParams.has('hash')) packets = served.concat(packets);
        return route.fulfill({ json: { packets, total: packets.length } });
      }
      if (url.pathname === '/api/packets/observations') {
        const { hashes } = route.request().postDataJSON();
        return route.fulfill({ json: { results: Object.fromEntries(hashes.filter(h => batches[h]).map(h => [h, batches[h]])) } });
      }
      if (url.pathname.startsWith('/api/packets/') && details[url.pathname.slice(13)]) {
        return route.fulfill({ json: details[url.pathname.slice(13)] });
      }
      if (url.pathname === '/api/channels') return route.fulfill({ json: { channels:
        ['#one', '#two', 'enc_AB', 'enc_CD'].map(h => ({ hash: h, name: h })) } });
      if (url.pathname === '/api/observers') return route.fulfill({ json: { observers: [
        { id: 'fixture-observer', name: 'Fixture observer', iata: 'AAA' },
        { id: 'fixture-observer-2', name: 'Second observer', iata: 'BBB' },
        { id: 'fixture-observer-3', name: 'Third observer', iata: 'CCC' }] } });
      if (url.pathname === '/api/nodes') {
        if (nodesHeld) {
          nodesHeld();
          await new Promise(resolve => { releaseNodes = resolve; });
        }
        return route.fulfill({ json: { nodes: [{ public_key: 'aa'.repeat(32), name: 'Fixture relay', role: 'repeater' }], total: 1 } });
      }
      if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
      if (url.pathname === '/icons/phosphor-sprite.svg') return route.fulfill({
        contentType: 'image/svg+xml', body: fs.readFileSync(path.join(PUB, 'icons/phosphor-sprite.svg')) });
      return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html><body><main id="fixture"></main></body></html>' });
    });
    await page.goto(ORIGIN + '/#/packets?channel=%23one');
    await page.addStyleTag({ path: path.join(PUB, 'style.css') });
    for (const file of ['payload-labels.js', 'roles.js', 'my-nodes.js', 'app.js', 'packet-helpers.js', 'packet-filter.js', 'geo-distance.js', 'hop-resolver.js', 'hop-display.js']) {
      await page.addScriptTag({ path: path.join(PUB, file) });
    }
    await page.evaluate(() => {
      // Only unrelated region/area controls are stubbed. The actual packets
      // page, filter select, API helper, WebSocket handler and debounce run.
      window.RegionFilter = { init(){}, onChange(){}, offChange(){}, setSelected(){}, getRegionParam(){ return ''; } };
      window.AreaFilter = { init(){}, onChange(){}, offChange(){}, getAreaParam(){ return ''; } };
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
    const shown = () => page.locator('#pktBody tr[data-hash]').evaluateAll(rows => rows.map(r => r.dataset.hash));
    const send = p => socket.send(JSON.stringify({ type: 'packet', data: {
      // This is the Go poller's shape: packets.js reads data.packet, not
      // live.js's top-level decoded.payload object.
      packet: p, decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { channel: '#decoy' } }
    } }));
    async function select(channel) {
      if (!(await page.locator('#fChannel').isVisible())) {
        await page.locator('#filterToggleBtn, .filter-toggle-btn-mirror').filter({ visible: true }).first().click();
      }
      const response = page.waitForResponse(r => {
        const url = new URL(r.url());
        return url.pathname === '/api/packets' && (url.searchParams.get('channel') || '') === channel;
      });
      await page.locator('#fChannel').selectOption(channel);
      await response;
      await page.waitForSelector('#pktLeft[data-loaded="true"]');
    }
    async function flush(accepted) {
      send(accepted);
      await page.waitForSelector('tr[data-hash="' + accepted.hash + '"]');
    }
    assert.deepEqual((await shown()).sort(), [hash(1), hash(4)]); checks++;
    assert.equal(requests.at(-1).get('channel'), '#one'); checks++;
    console.log('PASS: authoritative selected-channel HTTP row remains visible with null decoded metadata');
    // The accepted sentinel lets us observe completion of the same real WS
    // batch without a sleep or a false passing negative assertion.
    const before = requests.length;
    send(packet(10, { channel: '#two' }));
    send(packet(11, {}));
    send(packet(12, '{bad json'));
    send(packet(13, { channel: '#one' }, 4));
    await flush(packet(14, { channel: '#one', text: 'matching live packet' }));
    assert.deepEqual((await shown()).sort(), [hash(1), hash(4), hash(14)]); checks++;
    assert.equal(requests.length, before, 'live channel matching must not request packets'); checks++;
    console.log('PASS: named filter rejects other/missing/malformed/non-channel packets before live insertion');

    // More off-channel arrivals than the actual page cap must not evict
    // matching history, even though a render-only filter could hide them.
    for (let i = 1000; i < 2001; i++) send(packet(i, { channel: '#two' }));
    await flush(packet(2001, { channel: '#one' }));
    assert((await shown()).includes(hash(1)), 'off-channel traffic evicted matching history'); checks++;
    assert((await shown()).includes(hash(4)), 'unrelated live traffic removed authoritative sparse HTTP row'); checks++;
    assert.equal(requests.length, before, 'channel admission added a per-packet refetch'); checks++;
    console.log('PASS: over-cap off-channel live traffic cannot evict matching history');

    // Both observations of a matching transmission still update its group.
    send(packet(1, { channel: '#one', text: 'updated matching group' }));
    await flush(packet(15, { channel: '#one' }));
    await page.waitForFunction(() => /updated matching group/.test(document.querySelector('tr[data-hash="0000000000000001"]').textContent));
    assert.equal((await shown()).filter(h => h === hash(1)).length, 1); checks++;
    console.log('PASS: a matching group updates in place');

    await select('enc_AB');
    assert.deepEqual((await shown()).sort(), [hash(1), hash(3)]); checks++;
    send(packet(20, { channel: '#two', channelHashHex: 'CD' }));
    send(packet(21, { channelHash: 171 })); // Do not invent channelHashHex evidence.
    send(packet(22, { channelHashHex: 'ab' })); // Backend exact spelling.
    send(packet(23, { channel: '#renamed', channelHashHex: 'AB' }));
    await flush(packet(24, { channelHashHex: 'AB' }));
    assert.deepEqual((await shown()).sort(), [hash(1), hash(3), hash(23), hash(24)]); checks++;
    console.log('PASS: encrypted-hash filter also matches readable payloads, preserving exact backend semantics');

    // Pause uses the real bounded pauseBuffer, then admission consults the
    // current select when the queued packets resume rather than the old one.
    await page.locator('#pktPauseBtn').click();
    send(packet(30, { channelHashHex: 'AB' }));
    send(packet(31, { channel: '#two', channelHashHex: 'CD' }));
    await page.waitForFunction(() => document.querySelector('#pktPauseBtn').textContent.includes('2'));
    await select('#two');
    await page.locator('#pktPauseBtn').click();
    await page.waitForSelector('tr[data-hash="' + hash(31) + '"]');
    assert.deepEqual((await shown()).sort(), [hash(2), hash(31)]); checks++;
    assert.equal(requests.at(-1).get('channel'), '#two'); checks++;
    console.log('PASS: changing channel while paused applies the new filter to resumed traffic');

    // Initializing the real hop resolver awaits a bulk nodes request. Change
    // the selected channel during that await; the old update must not enter
    // the cache when resolution resumes (not merely be hidden at rendering).
    const held = new Promise(resolve => { nodesHeld = resolve; });
    await page.evaluate(() => {
      window.fixtureHopResolutions = 0;
      const resolve = HopResolver.resolve;
      HopResolver.resolve = function(...args) {
        window.fixtureHopResolutions++;
        return resolve.apply(this, args);
      };
    });
    const delayed = packet(35, { channel: '#two' });
    delayed.path_json = '["AA"]';
    send(delayed);
    let heldTimeout;
    try {
      await Promise.race([held, new Promise((_, reject) => {
        heldTimeout = setTimeout(() => reject(new Error('bulk hop request was not held')), 10000);
      })]);
    } finally { clearTimeout(heldTimeout); }
    await select('#one');
    releaseNodes();
    nodesHeld = null;
    await page.waitForFunction(() => window.fixtureHopResolutions > 0);
    await flush(packet(36, { channel: '#one' }));
    // The production test hook only snapshots internal cache identity; no
    // test packet enters the state through a hook.
    const cache = await page.evaluate(() => window._packetsTestAPI._packetHashes());
    assert(!cache.includes(hash(35)), 'old-channel packet entered cache after asynchronous hop resolution'); checks++;
    assert.deepEqual((await shown()).sort(), [hash(1), hash(4), hash(36)]); checks++;
    console.log('PASS: channel change during hop initialization rejects stale update before caching');

    await select('#two');

    await page.locator('#fGroup').click();
    await page.waitForSelector('#pktLeft[data-loaded="true"]');
    assert.equal(requests.at(-1).get('expand'), 'observations'); checks++;
    send(packet(40, { channel: '#one' }));
    await flush(packet(41, { channel: '#two' }));
    assert.deepEqual((await shown()).sort(), [hash(2), hash(41)]); checks++;
    console.log('PASS: flat observation mode applies the same live channel filter');

    // Hash pin deliberately bypasses saved channel, as it does in REST.
    await page.locator('#fHash').fill(hash(1));
    await page.waitForFunction(() => document.querySelector('#pktBody tr[data-hash]')?.dataset.hash === '0000000000000001');
    assert.equal(requests.at(-1).get('channel'), null); checks++;
    send(packet(1, { channel: '#one', text: 'pinned hash live' }));
    await page.waitForFunction(() => /pinned hash live/.test(document.querySelector('#pktBody').textContent));
    assert((await shown()).every(h => h === hash(1))); checks++;
    console.log('PASS: a pinned hash bypasses channel matching');
    await page.locator('#fHash').fill('');
    await page.waitForFunction(() => !location.hash.includes('hash='));
    await select('');
    send(packet(60, {}, 4));
    await flush(packet(61, {}));
    assert((await shown()).includes(hash(60)), 'empty channel selection must pass non-GRP traffic'); checks++;
    assert((await shown()).includes(hash(61)), 'empty channel selection must pass missing channel fields'); checks++;
    console.log('PASS: All Channels keeps normal unfiltered live traffic');

    // #1461: a live packet has no observer_iata of its own. The page adds it
    // from the observer list, so the region filter keeps live rows, flat and
    // grouped. The accepted row is sent last: it shows that both are handled.
    await page.locator('#packetFilterInput').fill('iata == "AAA"');
    await page.waitForSelector('#packetFilterInput.filter-active');
    send({ ...packet(70, { channel: '#one' }), observer_id: 'unknown-observer', observer_name: 'Elsewhere' });
    await flush(packet(71, { channel: '#one' }));
    assert(!(await shown()).includes(hash(70)), 'a live packet from outside the region must stay hidden'); checks++;
    await page.locator('#fGroup').click();
    await page.waitForSelector('#pktLeft[data-loaded="true"]');
    send({ ...packet(72, { channel: '#one' }), observer_id: 'unknown-observer', observer_name: 'Elsewhere' });
    await flush(packet(73, { channel: '#one' }));
    assert(!(await shown()).includes(hash(72)), 'a new live group from outside the region must stay hidden'); checks++;
    console.log('PASS: the region filter keeps live packets of the region, flat and grouped');

    // #1470: a live packet that starts a new group carries the fields the
    // grouped API row has and the filter reads. Each case sends a packet the
    // filter rejects, then one it accepts (the sentinel, as above).
    async function filterLive(expr, field, miss, hit) {
      await page.locator('#packetFilterInput').fill(expr);
      await page.waitForFunction(e => location.hash.includes('filter=' + encodeURIComponent(e)), expr);
      if (miss) send(miss);
      try { await flush(hit); } catch (e) { throw new Error('new live group hidden by `' + expr + '`: ' + field + ' not copied'); }
      if (miss) { assert(!(await shown()).includes(miss.hash), '`' + expr + '` must still hide a new live group that does not match'); checks++; }
      console.log('PASS: `' + expr + '` matches a new live group (' + field + ')');
    }
    const live = (id, extra) => ({ ...packet(id, { channel: '#one' }), ...extra });
    await filterLive('snr > 5', 'snr', live(80, { snr: 2 }), live(81, { snr: 8.5 }));
    await filterLive('rssi > -90', 'rssi', live(82, { rssi: -101 }), live(83, { rssi: -80 }));
    await filterLive('route == DIRECT', 'route_type', live(84, { route_type: 1 }), live(85, { route_type: 2 }));
    await filterLive('transport == true', 'route_type', live(86, { route_type: 1 }), live(87, { route_type: 0, scope_name: '#fixture' }));
    await filterLive('hops >= 2', 'path_json', live(88, { path_json: '["AA"]' }), live(89, { path_json: '["AA","BB"]' }));
    await filterLive('size > 2', 'raw_hex', live(90, { raw_hex: '1500' }), live(91, { raw_hex: '15000102' }));
    // A new group has one observation, so there is no new group to reject.
    await filterLive('observations >= 1', 'observation_count', null, live(93, {}));

    // The new live row renders as the same row does after a reload. Only the
    // time cell is left out: it shows the age, which moves between the two.
    await page.locator('#packetFilterInput').fill('');
    await page.waitForFunction(() => !location.hash.includes('filter='));
    const first = new Date(Date.now() - 1000).toISOString();
    const scoped = live(94, { route_type: 0, scope_name: '#fixture', snr: 6.25, rssi: -77,
      path_json: '["AA"]', raw_hex: '1400aabbccdd0102', timestamp: first, first_seen: first,
      direction: 'rx', observation_count: 1 });
    await flush(scoped);
    const cells = () => page.locator('tr[data-hash="' + scoped.hash + '"] td:not(.col-time)')
      .evaluateAll(tds => tds.map(td => td.className + ': ' + td.innerHTML));
    const liveCells = await cells();
    served.push({ hash: scoped.hash, first_seen: first, count: 1, observer_count: 1, observation_count: 1,
      latest: first, observer_id: scoped.observer_id, observer_name: scoped.observer_name, observer_iata: 'AAA',
      distinct_iatas: ['AAA'], path_json: scoped.path_json, payload_type: scoped.payload_type,
      route_type: 0, raw_hex: scoped.raw_hex, decoded_json: scoped.decoded_json, snr: 6.25, rssi: -77,
      scope_name: '#fixture' });
    await select('#one');
    await select('');
    assert.deepEqual(await cells(), liveCells, 'a new live group must render as it does after a reload'); checks++;
    console.log('PASS: a new live group renders as the same row after a reload');
    // #1497: a second observation of a live group. The header takes the
    // observation the server's pickBestObservation (cmd/server/store.go)
    // takes: the longest path, and on equal length the one that came first.
    // Observer, region, path, resolved path, SNR and RSSI move together.
    const relay = 'aa'.repeat(32);
    const second = { observer_id: 'fixture-observer-2', observer_name: 'Second observer' };
    const ago = s => new Date(Date.now() - s * 1000).toISOString();
    // A live observation as the server's WebSocket frame carries it
    // (IngestNewFromDB and IngestNewObservations in cmd/server/store.go):
    // `id` is the transmission's id, timestamp and first_seen are both the
    // transmission's first_seen, and there is no `latest`, no `count` and no
    // observation id (#1517). The observation's own time `t` reaches the page
    // only through the API's children (apiObs).
    const txFirstSeen = {};
    const obsOf = (id, t, extra) => {
      const firstSeen = txFirstSeen[id] || (txFirstSeen[id] = t);
      const { latest, count, payload_length, ...frame } = packet(id, { channel: '#one' });
      return { ...frame, timestamp: firstSeen, first_seen: firstSeen, ...extra };
    };
    async function setFilter(expr) {
      await page.locator('#packetFilterInput').fill(expr);
      if (expr) await page.waitForFunction(e => location.hash.includes('filter=' + encodeURIComponent(e)), expr);
      else await page.waitForFunction(() => !location.hash.includes('filter='));
    }
    // Sends the second observation, then a new group the filter accepts:
    // when that one is shown, the batch with the second observation is done.
    let sentinelId = 140;
    async function sendSecond(obs, sentinelSnr) {
      send(obs);
      await flush(live(sentinelId++, { snr: sentinelSnr }));
    }
    const t0 = ago(30), t1 = ago(20);
    const cases = {
      longer: [obsOf(120, t0, { snr: 2, rssi: -95, path_json: '["AA"]', resolved_path: [relay] }),
        obsOf(120, t1, { ...second, snr: 9, rssi: -70, path_json: '["AA","BB"]', resolved_path: [relay, null] }), 1],
      shorter: [obsOf(121, t0, { snr: 9, rssi: -70, path_json: '["AA","BB"]', resolved_path: [relay, null] }),
        obsOf(121, t1, { ...second, snr: 2, rssi: -95, path_json: '["AA"]', resolved_path: [relay] }), 0],
      equal: [obsOf(122, t0, { snr: 4, rssi: -88, path_json: '["AA"]', resolved_path: [relay] }),
        obsOf(122, t1, { ...second, snr: 7, rssi: -80, path_json: '["BB"]', resolved_path: [null] }), 0],
      // SNR 0 is a value: the filter tests it, it is not "no SNR".
      snrZero: [obsOf(123, t0, { snr: 3, rssi: -90, path_json: '[]', resolved_path: [] }),
        obsOf(123, t1, { ...second, snr: 0, rssi: -100, path_json: '["AA"]', resolved_path: [relay] }), 1],
    };
    const callsBefore = apiCalls.length;
    await setFilter('snr < 5');
    await flush(cases.longer[0]);
    await sendSecond(cases.longer[1], 1);
    assert(!(await shown()).includes(hash(120)), '`snr < 5` must hide the row once the longer path with SNR 9 heads it'); checks++;
    await setFilter('snr > 5');
    assert((await shown()).includes(hash(120)), '`snr > 5` must show the row the longer path with SNR 9 heads'); checks++;
    console.log('PASS: a longer second path heads the live row, the filter follows it');
    await flush(cases.shorter[0]);
    await sendSecond(cases.shorter[1], 8);
    assert((await shown()).includes(hash(121)), 'a shorter second path must not take the row from `snr > 5`'); checks++;
    await setFilter('snr < 5');
    assert(!(await shown()).includes(hash(121)), '`snr < 5` must still hide the row the longer first path heads'); checks++;
    console.log('PASS: a shorter second path leaves the header');
    await flush(cases.equal[0]);
    await sendSecond(cases.equal[1], 1);
    assert((await shown()).includes(hash(122)), 'an equal second path must not take the row from `snr < 5`'); checks++;
    await setFilter('snr > 5');
    assert(!(await shown()).includes(hash(122)), 'with equal paths the first observation keeps the header'); checks++;
    console.log('PASS: with equal paths the first observation keeps the header');
    await setFilter('snr < 5');
    await flush(cases.snrZero[0]);
    await sendSecond(cases.snrZero[1], 1);
    await setFilter('snr == 0');
    assert((await shown()).includes(hash(123)), '`snr == 0` must show the row an SNR 0 observation heads'); checks++;
    await setFilter('snr > 0');
    assert(!(await shown()).includes(hash(123)), '`snr > 0` must hide the row an SNR 0 observation heads'); checks++;
    console.log('PASS: an SNR of 0 heads the row as a value');
    assert.deepEqual(apiCalls.slice(callsBefore), [], 'a second observation must not call the server'); checks++;
    console.log('PASS: no server call for a second observation');
    // A new live group with SNR 0 (the gap #1470 left).
    await filterLive('snr == 0', 'snr 0', live(130, { snr: 3 }), live(131, { snr: 0 }));

    // An expanded row keeps its state, and the reader's sort of the children
    // (Observer, the default: the earliest observer first) still decides the
    // header, as before #1497.
    await setFilter('');
    const e1 = obsOf(124, t0, { snr: 3, rssi: -91, path_json: '["AA"]', resolved_path: [relay] });
    const e2 = obsOf(124, t1, { ...second, snr: 4, rssi: -89, path_json: '["BB"]', resolved_path: [null] });
    const IATA = { 'fixture-observer': 'AAA', 'fixture-observer-2': 'BBB', 'fixture-observer-3': 'CCC' };
    // One observation as the API returns it (ObservationResp in
    // cmd/server/routes.go): `id` is the observation's id, `timestamp` its
    // own time.
    const apiObs = (o, id, t) => ({ id, hash: o.hash, observer_id: o.observer_id, observer_name: o.observer_name,
      observer_iata: IATA[o.observer_id], snr: o.snr, rssi: o.rssi, path_json: o.path_json,
      resolved_path: o.resolved_path, direction: o.direction ?? null, raw_hex: o.raw_hex, timestamp: t });
    const groupRow = (o, extra) => ({ hash: o.hash, first_seen: t0, count: 2, observer_count: 2, observation_count: 2,
      latest: t1, observer_id: o.observer_id, observer_name: o.observer_name,
      observer_iata: IATA[o.observer_id], distinct_iatas: ['AAA', 'BBB'],
      path_json: o.path_json, resolved_path: o.resolved_path, payload_type: o.payload_type, route_type: o.route_type,
      raw_hex: o.raw_hex, decoded_json: o.decoded_json, snr: o.snr, rssi: o.rssi, scope_name: null, ...extra });
    details[hash(124)] = { packet: { ...groupRow(e1), id: 124 }, observations: [
      apiObs(e1, 1241, t0), apiObs(e2, 1242, t1)] };
    await flush(e1);
    await sendSecond(e2, 1);
    await page.locator('tr[data-hash="' + hash(124) + '"] td.col-expand').click();
    await page.waitForSelector('tr.expanded[data-hash="' + hash(124) + '"]');
    await page.waitForFunction(h => location.hash.includes(h), hash(124));
    const e3 = obsOf(124, ago(10), { ...second, snr: 9, rssi: -60, path_json: '["AA","BB","CC"]', resolved_path: [relay, null, null] });
    await sendSecond(e3, 1);
    const headerSnr = () => page.evaluate(h => window._packetsTestAPI._packetRow(h).snr, hash(124));
    assert(await page.locator('tr.expanded[data-hash="' + hash(124) + '"]').count(), 'an expanded row must stay expanded'); checks++;
    assert.equal(await headerSnr(), 3, 'the Observer sort of an expanded row must keep deciding its header'); checks++;
    assert((await page.evaluate(() => location.hash)).includes(hash(124)), 'the expanded row must stay selected'); checks++;
    console.log('PASS: an expanded row keeps its state and its sort decides the header');

    // #1517: collapsed again, the row shows what a reload shows, the best
    // observation of its children, and keeps following live packets.
    await page.locator('tr.group-header[data-hash="' + hash(124) + '"] td.col-expand').click();
    await page.waitForSelector('tr.group-header[data-hash="' + hash(124) + '"]:not(.expanded)');
    assert.equal(await headerSnr(), 9, 'a collapsed row must show its longest path'); checks++;
    const e4 = obsOf(124, ago(5), { snr: 1, rssi: -99, path_json: '["AA","BB","CC","DD"]', resolved_path: [relay, null, null, null] });
    await sendSecond(e4, 1);
    assert.equal(await headerSnr(), 1, 'a collapsed row must take a longer live path'); checks++;
    assert.equal(await page.evaluate(h => window._packetsTestAPI._packetRow(h).observer_count, hash(124)), 2,
      'an observer the children already hold must not count again'); checks++;
    console.log('PASS: a collapsed row keeps following live packets');

    // #1517: a third observation from an observer the row already counts,
    // and a fourth from another region.
    const third = { observer_id: 'fixture-observer-3', observer_name: 'Third observer' };
    const recount = [obsOf(126, t0, { snr: 4, rssi: -85, path_json: '["AA"]', resolved_path: [relay] }),
      obsOf(126, t1, { ...second, snr: 6, rssi: -80, path_json: '[]', resolved_path: [] }),
      obsOf(126, ago(15), { ...second, snr: 7, rssi: -78, path_json: '["CC"]', resolved_path: [null] }),
      obsOf(126, ago(12), { ...third, snr: 8, rssi: -75, path_json: '[]', resolved_path: [] })];
    await flush(recount[0]);
    for (const o of recount.slice(1)) await sendSecond(o, 1);
    const recounted = await page.evaluate(h => window._packetsTestAPI._packetRow(h), hash(126));
    assert.equal(recounted.observer_count, 3, 'an observer heard twice must count once'); checks++;
    assert.deepEqual(recounted.distinct_iatas, ['AAA', 'BBB', 'CCC'], 'the row must hold every region'); checks++;
    console.log('PASS: a live row counts each observer once and keeps every region');

    // #1517: of equally long paths the first heard heads the row, by the
    // server's rule (#1546): the lowest observation id. A live child has no
    // observation id, and its timestamp is the transmission's first_seen, so
    // it comes after every fetched child.
    const tie = [obsOf(127, t0, { snr: 2, rssi: -95, path_json: '["AA"]', resolved_path: [relay] }),
      obsOf(127, t1, { ...second, snr: 6, rssi: -82, path_json: '["BB","CC"]', resolved_path: [null, null] }),
      obsOf(127, ago(10), { ...third, snr: 5, rssi: -84, path_json: '["DD","EE"]', resolved_path: [null, null] })];
    details[hash(127)] = { packet: { ...groupRow(tie[1]), id: 127 }, observations: [
      apiObs(tie[0], 1271, t0), apiObs(tie[1], 1272, t1)] };
    await flush(tie[0]);
    await sendSecond(tie[1], 1);
    await page.locator('tr[data-hash="' + hash(127) + '"] td.col-expand').click();
    await page.waitForSelector('tr.expanded[data-hash="' + hash(127) + '"]');
    await sendSecond(tie[2], 1);
    await page.locator('tr.group-header[data-hash="' + hash(127) + '"] td.col-expand').click();
    await page.waitForSelector('tr.group-header[data-hash="' + hash(127) + '"]:not(.expanded)');
    assert.equal(await page.evaluate(h => window._packetsTestAPI._packetRow(h).snr, hash(127)), 6,
      'a live path as long as a fetched one must not take the collapsed row'); checks++;
    console.log('PASS: of equally long paths, the lowest observation id heads a collapsed row');

    // A selected (collapsed) row stays selected while its header changes.
    const s1 = obsOf(125, t0, { snr: 2, rssi: -95, path_json: '["AA"]', resolved_path: [relay] });
    const s2 = obsOf(125, t1, { ...second, snr: 8, rssi: -71, path_json: '["AA","BB"]', resolved_path: [relay, null] });
    details[hash(125)] = { packet: { ...s1, id: 125 }, observations: [{ ...s1, id: 1251 }] };
    await flush(s1);
    await page.locator('tr[data-hash="' + hash(125) + '"] td.col-size').click();
    await page.waitForFunction(h => location.hash.includes(h), hash(125));
    await page.waitForSelector('#pktRight:not(.empty)');
    await sendSecond(s2, 1);
    assert.equal(await page.evaluate(h => window._packetsTestAPI._packetRow(h).snr, hash(125)), 8, 'the longer path must head the selected row'); checks++;
    assert((await page.evaluate(() => location.hash)).includes(hash(125)), 'the selected row must stay selected'); checks++;
    assert.equal(await page.locator('#pktRight:not(.empty)').count(), 1, 'the detail pane must stay open'); checks++;
    console.log('PASS: a selected row stays selected while its header changes');

    // Each live row, field by field and cell by cell, against the same row
    // after a reload, served as groupedTxsToPage writes it with the header
    // pickBestObservation picks. The time cell shows the age, which moves.
    // The observer cell, region badges included, is compared whole (#1517),
    // at the suite's viewport, at 1280x800 and at 375x560.
    // `latest` is left out: the server's frames carry no observation time, so
    // a live row's `latest` stays at the transmission's first_seen until a
    // reload. That is older than #1517 and not fixed here.
    const FIELDS = ['observer_id', 'observer_name', 'observer_iata', 'path_json', 'resolved_path', 'snr', 'rssi',
      'count', 'observation_count', 'observer_count', 'distinct_iatas', 'first_seen'];
    const pick = row => Object.fromEntries(FIELDS.map(k => [k, row[k] ?? null]));
    // The path's overflow pill counts the hops that do not fit, measured
    // after layout, so it moves with a resize, not with the data: left out.
    // So do the clipped hops' marks that keep them out of the tab order (#1608).
    const rowCells = h => page.locator('tr[data-hash="' + h + '"]:not(.group-child) td:not(.col-time)')
      .evaluateAll(tds => tds.map(td => {
        const c = td.cloneNode(true);
        c.querySelectorAll('.path-overflow-pill').forEach(el => el.remove());
        c.querySelectorAll('[data-overflow-checked]').forEach(el => el.removeAttribute('data-overflow-checked'));
        c.querySelectorAll('[data-clipped-tab]').forEach(el => { el.removeAttribute('data-clipped-tab'); if (el.matches('a, button')) el.removeAttribute('tabindex'); });
        c.querySelectorAll('[data-clipped-chip]').forEach(el => el.removeAttribute('data-clipped-chip'));
        return td.className + ': ' + c.innerHTML;
      }));
    const VIEWPORTS = [{ width: 1024, height: 900 }, { width: 1280, height: 800 }, { width: 375, height: 560 }];
    const compared = Object.fromEntries(Object.entries(cases).map(([name, [first, sec, best]]) =>
      [name, { hash: first.hash, row: groupRow([first, sec][best]) }]));
    compared.recount = { hash: hash(126), row: groupRow(recount[0], { count: 4, observer_count: 3, observation_count: 4,
      latest: recount[3].timestamp, distinct_iatas: ['AAA', 'BBB', 'CCC'] }) };
    compared.collapsed = { hash: hash(124), row: groupRow(e4, { count: 4, observer_count: 2, observation_count: 4,
      latest: e4.timestamp }) };
    compared.tie = { hash: hash(127), row: groupRow(tie[1], { count: 3, observer_count: 3, observation_count: 3,
      distinct_iatas: ['AAA', 'BBB', 'CCC'] }) };
    // Rows for after the reload: served with two observers each.
    const r128 = [obsOf(128, t0, { snr: 3, rssi: -90, path_json: '["AA"]', resolved_path: [relay] }),
      obsOf(128, t1, { ...second, snr: 5, rssi: -85, path_json: '[]', resolved_path: [] }),
      obsOf(128, ago(8), { ...second, snr: 4, rssi: -87, path_json: '["CC"]', resolved_path: [null] })];
    details[hash(128)] = { packet: { ...groupRow(r128[0]), id: 128 }, observations: [
      apiObs(r128[0], 1281, t0), apiObs(r128[1], 1282, t1), apiObs(r128[2], 1283, ago(8))] };
    const r129 = [obsOf(129, t0, { snr: 2, rssi: -96, path_json: '["AA"]', resolved_path: [relay] }),
      obsOf(129, t1, { ...second, snr: 9, rssi: -66, path_json: '["AA","BB","CC"]', resolved_path: [relay, null, null] }),
      obsOf(129, ago(8), { snr: 7, rssi: -75, path_json: '[]', resolved_path: [] })];
    batches[hash(129)] = [apiObs(r129[0], 1291, t0), apiObs(r129[1], 1292, t1), apiObs(r129[2], 1293, ago(8))];
    // A resize can make the list re-measure its row height and redraw its
    // rows in a later frame (#1511): a row located before that is detached.
    // Wait until three frames in a row replace no row.
    const rowsSettled = () => page.evaluate(() => new Promise((resolve) => {
      const body = document.getElementById('pktBody');
      let quiet = 0, frames = 0;
      const mo = new MutationObserver(() => { quiet = 0; });
      mo.observe(body, { childList: true });
      const tick = () => requestAnimationFrame(() => {
        if (++quiet >= 3 || ++frames >= 300) { mo.disconnect(); resolve(); } else tick();
      });
      tick();
    }));
    async function snapshot() {
      const out = {};
      for (const vp of VIEWPORTS) {
        await page.setViewportSize(vp);
        await rowsSettled();
        for (const [name, { hash: h }] of Object.entries(compared)) {
          const tr = page.locator('tr[data-hash="' + h + '"]:not(.group-child)');
          await tr.scrollIntoViewIfNeeded();
          const cells = await rowCells(h);
          assert(cells.length > 0, name + ': row not drawn at ' + vp.width + 'x' + vp.height);
          out[name + '@' + vp.width] = { fields: pick(await page.evaluate(x => window._packetsTestAPI._packetRow(x), h)), cells };
        }
      }
      await page.setViewportSize(VIEWPORTS[0]);
      return out;
    }
    const liveRows = await snapshot();
    for (const { row } of Object.values(compared)) served.push(row);
    served.push(groupRow(r128[0]), groupRow(r129[1]));
    await select('#one');
    await select('');
    const reloaded = await snapshot();
    for (const key of Object.keys(liveRows)) {
      assert.deepEqual(liveRows[key].fields, reloaded[key].fields, key + ': the live row must hold the fields of the reloaded row'); checks++;
      assert.deepEqual(liveRows[key].cells, reloaded[key].cells, key + ': the live row must render as the reloaded row'); checks++;
    }
    console.log('PASS: each live row matches the reloaded row field by field at ' + VIEWPORTS.length + ' viewports');

    // #1517: a row loaded without children knows only its header's observer,
    // so a live observation from an observer the server already counted
    // counts again. The children fetched on expand are every observation:
    // the row recounts observer_count and distinct_iatas from them.
    const rowOf = h => page.evaluate(x => window._packetsTestAPI._packetRow(x), h);
    await sendSecond(r128[2], 1);
    assert.equal((await rowOf(hash(128))).observer_count, 3, 'the known limit, before the children are fetched'); checks++;
    await page.locator('tr[data-hash="' + hash(128) + '"] td.col-expand').click();
    await page.waitForSelector('tr.expanded[data-hash="' + hash(128) + '"]');
    assert.equal((await rowOf(hash(128))).observer_count, 2, 'an expand must recount the observers'); checks++;
    assert.deepEqual((await rowOf(hash(128))).distinct_iatas, ['AAA', 'BBB'], 'an expand must recount the regions'); checks++;
    await page.locator('tr.group-header[data-hash="' + hash(128) + '"] td.col-expand').click();
    await page.waitForSelector('tr.group-header[data-hash="' + hash(128) + '"]:not(.expanded)');
    console.log('PASS: an expand recounts a row from its children');

    // The same for the children a sort change fetches; and switching back to
    // the Observer sort gives a collapsed row the best observation again.
    async function obsSort(mode, h, snr) {
      if (!(await page.locator('#fObsSort').isVisible())) {
        await page.locator('#filterToggleBtn, .filter-toggle-btn-mirror').filter({ visible: true }).first().click();
      }
      await page.locator('#fObsSort').selectOption(mode);
      await page.waitForFunction(([x, s]) => window._packetsTestAPI._packetRow(x).snr === s, [h, snr]);
    }
    await sendSecond(r129[2], 1);
    assert.equal((await rowOf(hash(129))).observer_count, 3, 'the known limit, before the children are fetched'); checks++;
    await obsSort('path-asc', hash(129), 7);
    assert.equal((await rowOf(hash(129))).observer_count, 2, 'a sort change must recount the observers'); checks++;
    assert.deepEqual((await rowOf(hash(129))).distinct_iatas, ['AAA', 'BBB'], 'a sort change must recount the regions'); checks++;
    await obsSort('observer', hash(129), 9);
    assert.equal((await rowOf(hash(129))).path_json, r129[1].path_json, 'the Observer sort must give the row its longest path'); checks++;
    console.log('PASS: a sort change recounts a row, and the Observer sort gives it the best observation again');
    assert.deepEqual(errors, []); checks++;
    await page.evaluate(() => window.fixturePages.packets.destroy());
    console.log(checks + ' checks passed');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
