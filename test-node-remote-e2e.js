/**
 * E2E (gateway downlink): "Remote access" on a repeater's node
 * page, in a real browser against a running server with the CI fixture.
 *
 * The CI server runs with accounts and the gateway off, so Playwright
 * answers /api/account*, /api/gateway/observers and /api/gateway/tx in the
 * shapes of cmd/server/gateway.go, and replaces the app's WebSocket. Behind
 * that "gateway" a simulated repeater (tests/fake-repeater.js) opens what
 * the page sends and answers with the real sealing code, so the page's own
 * WebCrypto has to get every byte right. Its key is a firmware test key, so
 * the node page shows it in place of a fixture repeater: every API request
 * for it is answered with the fixture repeater's data, keys swapped. Nothing
 * is written anywhere and nothing goes on air.
 *
 * Asserts, at 375x560 in light and dark (real taps) and at 1280x800:
 *   1. the section shows for a verified owner (the link's key in any case),
 *      and the observer choice lists only observers that offer downlink AND
 *      heard the repeater directly, best SNR first; an observer name with
 *      markup shows as text;
 *   2. Ping sends one direct ANON_REQ to the target through the chosen
 *      observer, the controls are off while it runs, and it shows the clock
 *      the repeater answered with;
 *   3. Guest status sends login, PATH, status and telemetry requests in that
 *      order through the observer picked, and shows the status and sensor
 *      tables; a later Ping clears them;
 *   4. the throwaway key's seed, private key and shared secret reach no
 *      storage (IndexedDB contents included), cookie, URL, DOM or console
 *      (the seeds are caught as crypto.getRandomValues makes them), and the
 *      page stops listening to the WebSocket between commands;
 *   5. controls are at least 44 px and nothing scrolls sideways;
 *   6. ?section=node-remote scrolls the section into view, even when it
 *      shows after the page's own deep-link scroll;
 *   7. a refusal (429 with Retry-After) says when to try again; one
 *      that says the account no longer owns the observer
 *      (observer_not_owned) reads the observers again, drops it from the
 *      picker and still says why;
 *   8. a repeater that gives a blank login admin access: the page stops after
 *      the login, warns with the setperm command for its key, keeps the
 *      warning (a ping, a reload in the tab) and offers no more guest logins
 *      until the owner says the admin password is set;
 *   9. no section for a self-reported link, a node that is not a repeater,
 *      accounts off or the gateway off; a plain note when no usable observer
 *      heard the repeater directly, or when the browser's crypto fails;
 *  10. moving to another node in the middle of a command ends it (the
 *      WebSocket listener goes);
 *  11. a site admin (the account answer's gatewaySiteAdmin) on a repeater
 *      it does not own: the section with a line that says so, Ping by a
 *      real tap with no password, and no telemetry read or console button
 *      (375 light and dark, 1280); signed in with no link and no site
 *      admin: no section and no gateway read (375, 1280).
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-node-remote-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes screenshots.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const path = require('path');
const { tapWhenSettled: tapCentred } = require('./tests/e2e-tap');
const { recordReRenders, settled, readerScrolls } = require('./tests/node-page-settled');
const { closeDropsRoutes } = require('./tests/e2e-quiet-close');
const MC = require('./public/mesh-crypto.js');
const MR = require('./public/mesh-remote.js');
const { createFakeRepeater, SEED_B } = require('./tests/fake-repeater.js');
// Every coordinate tap comes after the reader's own scroll to the control
// (readerScrolls in tests/node-page-settled.js).
async function tapWhenSettled(page, sel, opts) {
  await readerScrolls(page);
  return tapCentred(page, sel, opts);
}

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';

const mc = MC.createMeshCrypto(MC.webCryptoProvider(globalThis.crypto));
// Made-up observers: the e2e's fake observer key, and three filler keys.
const OBS_NEAR = '7045D37977F5A6B9EECF5345C8FE42698ABBE5B39D1C44D8E900EA3786CF24AB';
const OBS_ODD = 'D3'.repeat(32); // offers downlink, heard it directly, markup in its name
const OBS_FAR = 'B1'.repeat(32); // offers downlink, never heard it directly
const OBS_OFF = 'C2'.repeat(32); // heard it directly, downlink off
const SPACING = 200;
const ODD_NAME = '<img src=x onerror="window.__xss=1">';
const DIRECT = [
  { observer_id: OBS_ODD.toLowerCase(), observer_name: 'odd', packetCount: 3, avgSnr: 2 },
  { observer_id: OBS_NEAR.toLowerCase(), observer_name: 'Hill', packetCount: 9, avgSnr: 7.5 },
  { observer_id: OBS_OFF, observer_name: 'Off', packetCount: 4, avgSnr: 9 },
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function gwObservers(nearLeftMs) {
  const at = Math.floor(Date.now() / 1000);
  return {
    observers: [
      { id: OBS_NEAR, name: 'Hill observer', iata: 'CPH', v: 1, state: 'on', budget_ms: 36000, left_ms: nearLeftMs == null ? 30000 : nearLeftMs, at: at, usable: true },
      { id: OBS_ODD, name: ODD_NAME, v: 1, state: 'on', budget_ms: 36000, left_ms: 36000, at: at, usable: true },
      { id: OBS_FAR, name: 'Far observer', v: 1, state: 'on', budget_ms: 36000, left_ms: 36000, at: at, usable: true },
      { id: OBS_OFF, name: 'Off observer', v: 1, state: 'off', budget_ms: 36000, left_ms: 0, at: at, usable: false },
    ],
    spacing_ms: SPACING,
  };
}

function accountBody(target, name, tier) {
  return {
    identityPrefix: 'a1b2c3d4', identityName: 'E2E owner', signedInAt: Date.now(),
    myNodes: [{ pubkey: target, name: name, role: 'repeater', addedAt: 1 }],
    limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
    links: [{
      pubkey: target, name: name, role: 'repeater', linkId: '0'.repeat(31) + '1', tier: tier, method: 'manual',
      linkedAt: Date.UTC(2026, 10, 1), showPublic: false, showPublicConsent: 0, objectionOpen: false, coOwners: [],
    }],
    notices: [], unreadNotices: 0,
  };
}

const sentKey = (tx) => MC.toHex(MR.parsePacket(MC.fromHex(tx)).payload.subarray(1, 33));
const kinds = (posts) => posts.map((p) => {
  const pkt = MR.parsePacket(MC.fromHex(p.tx));
  return pkt.payloadName + '/' + pkt.routeName;
});

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== Gateway remote access against ${BASE} ===\n`);

  const B = await mc.identityFromSeed(MC.fromHex(SEED_B));
  const B_HEX = MC.toHex(B.pubKey);
  // A fixture repeater lends the test key its node page.
  const res = await fetch(BASE + '/api/nodes?role=repeater&limit=1');
  const fixture = ((await res.json()).nodes || [])[0];
  if (!fixture || !/^[0-9a-f]{64}$/.test(fixture.public_key)) throw new Error('the fixture has no repeater');
  const FIX = fixture.public_key;
  const NAME = fixture.name || 'Repeater';
  const cres = await fetch(BASE + '/api/nodes?role=companion&limit=1');
  const companion = ((await cres.json()).nodes || [])[0];
  if (!companion || !/^[0-9a-f]{64}$/.test(companion.public_key)) throw new Error('the fixture has no companion');

  // o: { theme, viewport, tier, linkUpper, as (a fixture node to lend its
  // page), accountsOff, gatewayOff, observersDelay, brokenCrypto, direct,
  // refusal, fakeOpts, routes (the routes call's list; none: 404) }
  async function newCtx(o) {
    const mobile = o.viewport.width < 600;
    // A pass-on route still reading when a step closes ctx is dropped quietly.
    const ctx = closeDropsRoutes(await browser.newContext({ viewport: o.viewport, hasTouch: mobile, isMobile: mobile }));
    // Every 32-byte random value the page makes (the throwaway seeds), for
    // the leak check.
    await ctx.addInitScript(() => {
      const seeds = [];
      const orig = crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues = function (a) {
        const out = orig(a);
        if (a && a.length === 32) seeds.push(Array.from(a, (b) => b.toString(16).padStart(2, '0')).join(''));
        return out;
      };
      Object.defineProperty(window, '__e2eSeeds', { value: () => seeds.slice() });
    });
    if (o.brokenCrypto) {
      await ctx.addInitScript(() => { crypto.subtle.deriveBits = () => Promise.reject(new Error('no X25519 here')); });
    }
    await ctx.addInitScript((t) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
        }
      } catch (_) {}
    }, o.theme || 'light');
    // The page's own re-render after it loads: a tap waits for it (settled).
    await recordReRenders(ctx);
    const rec = { posts: [], postAt: [], emits: [], sockets: [], gwReads: 0, ids: 0, routeGets: 0, routeModes: [], hopsGets: 0, telReads: 0 };
    if (o.theme) {
      await ctx.addInitScript((t) => {
        try { if (!sessionStorage.getItem('e2e-theme')) { sessionStorage.setItem('e2e-theme', '1'); localStorage.setItem('meshcore-theme', t); } } catch (_) {}
      }, o.theme);
    }
    await ctx.routeWebSocket(/.*/, (ws) => { rec.sockets.push(ws); });
    const wsSend = (msg) => { const ws = rec.sockets[rec.sockets.length - 1]; if (ws) ws.send(JSON.stringify(msg)); };
    let observer = OBS_NEAR;
    rec.fake = createFakeRepeater({
      mc: mc, MC: MC, MR: MR, identity: B, opts: o.fakeOpts, clock: Math.floor(Date.now() / 1000) - 53,
      emit: (raw, hash) => {
        // What the fake sent and when (the PATH timing is measured by it).
        rec.emits.push({ at: Date.now(), hash: hash, route: MR.parsePacket(raw).routeName });
        wsSend({ type: 'packet', data: {
          hash: hash, raw_hex: MC.toHex(raw), observer_id: observer, observer_name: 'Hill observer',
          timestamp: new Date().toISOString(), route_type: MR.parsePacket(raw).routeType, payload_type: MR.parsePacket(raw).payloadType,
        } });
      },
    });
    // The test key's node page: the fixture repeater's answers, keys swapped.
    const lend = o.as || FIX;
    const anyCase = (hex) => new RegExp(hex, 'gi');
    await ctx.route((u) => u.pathname.startsWith('/api/') && u.href.toLowerCase().includes(B_HEX), async (r) => {
      const url = r.request().url().replace(anyCase(B_HEX), lend);
      const real = await r.fetch({ url: url });
      let text = (await real.text()).replace(anyCase(lend), B_HEX);
      if (/^\/api\/nodes\/[0-9a-f]{64}\/health$/.test(new URL(url).pathname)) {
        const h = JSON.parse(text);
        h.directObservers = o.direct || DIRECT;
        text = JSON.stringify(h);
      }
      return r.fulfill({ response: real, body: text });
    });
    const json = (r, status, body, headers) => r.fulfill({ status: status, headers: Object.assign({ 'content-type': 'application/json' }, headers || {}), body: JSON.stringify(body) });
    await ctx.route((u) => u.pathname.startsWith('/api/account') || u.pathname.startsWith('/api/gateway/'), async (r) => {
      const req = r.request();
      const p = new URL(req.url()).pathname;
      if (p === '/api/account/config') return json(r, 200, { enabled: !o.accountsOff, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200, adminConsole: !!o.console });
      if (p === '/api/account' && req.method() === 'GET') {
        const body = accountBody(o.linkUpper ? B_HEX.toUpperCase() : B_HEX, NAME, o.tier || 'verified');
        // Signed in, no link to this repeater; a site admin
        // (gateway.siteAdminAccounts) or not.
        if (o.noLink || o.siteAdmin) body.links = [];
        if (o.siteAdmin) body.gatewaySiteAdmin = true;
        return json(r, 200, body);
      }
      if (p === '/api/gateway/observers') {
        rec.gwReads++;
        if (o.observersDelay) await new Promise((res) => setTimeout(res, o.observersDelay));
        // The gateway lists only the account's own Scouts: none of its own
        // is an empty list.
        // noOwnScout 'quiet': one of its own, not reported lately.
        if (o.noOwnScout) return json(r, 200, { observers: [], spacing_ms: 3000, own_scouts: o.noOwnScout === 'quiet' ? 1 : 0 });
        if (o.gatewayOff) return json(r, 404, { error: 'not found' });
        // lostScout: the link to the observer a command went through ended
        // meanwhile, so the list no longer has it.
        const list = gwObservers(o.nearLeftMs);
        if (rec.lost) list.observers = list.observers.filter((x) => x.id !== rec.lost);
        return json(r, 200, list);
      }
      if (p.startsWith('/api/gateway/routes/')) {
        rec.routeGets++;
        // The section's call, and the telemetry block's ?for=telemetry.
        rec.routeModes.push(new URL(req.url()).searchParams.get('for') || '');
        return o.routes && p === '/api/gateway/routes/' + B_HEX ? json(r, 200, { target: B_HEX, routes: o.routes }) : json(r, 404, { error: 'not mocked' });
      }
      if (p.startsWith('/api/gateway/telemetry')) rec.telReads++;
      if (p.startsWith('/api/gateway/hops/')) {
        // The own-route picker's one call.
        rec.hopsGets++;
        return o.ownHops && p === '/api/gateway/hops/' + B_HEX ? json(r, 200, o.ownHops) : json(r, 404, { error: 'not mocked' });
      }
      if (p === '/api/gateway/tx' && req.method() === 'POST') {
        const body = JSON.parse(req.postData());
        rec.posts.push(body);
        rec.postAt.push(Date.now());
        if (o.refusal) return json(r, o.refusal.status, o.refusal.body, o.refusal.headers);
        if (o.lostScout && !rec.lost) {
          rec.lost = body.observer;
          return json(r, 403, { error: 'the gateway sends only through an observer whose node you own', reason: 'observer_not_owned' });
        }
        const id = (++rec.ids).toString(16).padStart(32, '0');
        await json(r, 202, { id: id });
        observer = body.observer;
        // A server restart (a deploy) right after it took the command: the
        // live feed drops, and its result never reaches this page.
        if (o.restartOnPost) { const ws = rec.sockets[rec.sockets.length - 1]; if (ws) await ws.close(); return; }
        setTimeout(async () => {
          wsSend({ type: 'downlink_result', data: { id: id, status: 'published' } });
          if (o.dropBudget === true || (o.dropBudget === 'first' && rec.ids === 1)) {
            return wsSend({ type: 'downlink_result', data: { id: id, status: 'dropped', reason: 'budget' } });
          }
          wsSend({ type: 'downlink_result', data: { id: id, status: 'sent' } });
          await rec.fake.handle(MC.fromHex(body.tx));
        }, 30);
        return;
      }
      return json(r, 404, { error: 'not mocked' });
    });
    const page = await ctx.newPage();
    const errors = [];
    rec.console = [];
    page.on('pageerror', (e) => errors.push(String(e.message)));
    page.on('console', (m) => rec.console.push(m.text()));
    return { ctx, page, rec, errors };
  }

  async function shot(page, name) {
    if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }

  async function openNode(page, suffix) {
    await page.goto(BASE + '/#/nodes/' + B_HEX + (suffix || ''), { waitUntil: 'domcontentloaded' });
  }

  async function statusText(page) {
    return page.$eval('[data-testid="node-remote-status"]', (e) => [e.textContent, e.getAttribute('data-kind')]);
  }

  // The key material the page made: every captured seed, its private key
  // halves and its shared secret with the repeater. Where it must not be:
  // storage (IndexedDB contents too), cookie, URL, DOM, console.
  async function leaks(page, rec) {
    const seeds = await page.evaluate(() => window.__e2eSeeds());
    const material = [];
    for (const seed of seeds) {
      const id = await mc.identityFromSeed(MC.fromHex(seed));
      material.push(seed, MC.toHex(id.prvKey).slice(0, 64), MC.toHex(id.prvKey).slice(64), MC.toHex(await mc.sharedSecret(id, B.pubKey)));
    }
    const where = await page.evaluate(async () => {
      const parts = [];
      for (const st of [localStorage, sessionStorage]) for (let i = 0; i < st.length; i++) parts.push(st.key(i) + '=' + st.getItem(st.key(i)));
      parts.push(document.documentElement.outerHTML, location.href, document.cookie);
      const dbs = indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name).sort() : [];
      for (const name of dbs) {
        try {
          const db = await new Promise((res, rej) => { const q = indexedDB.open(name); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
          for (const store of Array.from(db.objectStoreNames)) {
            const all = await new Promise((res) => { const q = db.transaction(store, 'readonly').objectStore(store).getAll(); q.onsuccess = () => res(q.result); q.onerror = () => res([]); });
            parts.push(JSON.stringify(all, (k, v) => (v instanceof Uint8Array ? Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('') : v)));
          }
          db.close();
        } catch (_) { /* a database it cannot open holds nothing of ours */ }
      }
      return { text: parts.join('\n').toLowerCase(), dbs: dbs };
    });
    const text = where.text + '\n' + rec.console.join('\n').toLowerCase();
    return { seeds: seeds.length, leaked: material.filter((m) => text.includes(m)).length, dbs: where.dbs };
  }

  const listeners = (page) => page.evaluate(() => wsListeners.length);

  // ── 1–6: the whole flow, phone light and dark, then desktop ──────────────
  for (const run of [
    { theme: 'light', viewport: { width: 375, height: 560 }, label: 'phone light' },
    { theme: 'dark', viewport: { width: 375, height: 560 }, label: 'phone dark' },
    { theme: 'light', viewport: { width: 1280, height: 800 }, label: 'desktop', linkUpper: true, pick: OBS_ODD },
  ]) {
    const { ctx, page, rec, errors } = await newCtx(run);
    const mobile = run.viewport.width < 600;
    const tapOpts = mobile ? {} : { minHeight: 0 };
    const click = async (sel) => { await settled(page); return mobile ? tapWhenSettled(page, sel) : page.click(sel); };
    let idbBefore = [];
    let keyHex = '';
    let idle = 0;
    await step(run.label + ': the section shows with only usable, directly-heard observers, best SNR first', async () => {
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      idbBefore = await page.evaluate(async () => indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name).sort() : []);
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      const opts = await page.$$eval('[data-testid="node-remote-observer"] option', (os) => os.map((x) => [x.value, x.textContent]));
      // The owner's own route last.
      assert(JSON.stringify(opts.map((x) => x[0])) === JSON.stringify([OBS_NEAR, OBS_ODD, 'own']), 'options ' + JSON.stringify(opts));
      assert(opts[0][1] === 'Hill observer (CPH) · SNR 7.5 dB · 30.0 s airtime left', 'label ' + opts[0][1]);
      assert(opts[1][1].indexOf(ODD_NAME) === 0, 'the markup shows as text: ' + opts[1][1]);
      const xss = await page.evaluate(() => [window.__xss, document.querySelectorAll('#node-remote img').length]);
      assert(xss[0] === undefined && xss[1] === 0, 'no element from the observer name ' + JSON.stringify(xss));
      const heading = await page.$eval('#node-remote h4', (e) => e.textContent);
      assert(heading === 'Remote access', heading);
      const consoleBlocks = await page.$$eval('[data-testid="node-console"]', (els) => els.length);
      assert(consoleBlocks === 0, 'no admin console block where the server offers none: ' + consoleBlocks);
      idle = await listeners(page);
    });
    await step(run.label + ': Ping sends one direct ANON_REQ through the chosen observer and shows the clock', async () => {
      if (mobile) await click('[data-testid="node-remote-ping"]', tapOpts);
      else {
        // Clicked in the page, so the controls are read in the same task.
        const busy = await page.evaluate(() => {
          document.querySelector('[data-testid="node-remote-ping"]').click();
          return ['ping', 'guest', 'observer'].map((t) => document.querySelector('[data-testid="node-remote-' + t + '"]').disabled);
        });
        assert(JSON.stringify(busy) === '[true,true,true]', 'controls off while it runs: ' + JSON.stringify(busy));
      }
      await page.waitForSelector('[data-testid="node-remote-clock"]', { timeout: 15000 });
      const [text, kind] = await statusText(page);
      assert(/^It answered after [0-9.]+ s\.$/.test(text) && kind === 'success', text + ' / ' + kind);
      assert(rec.posts.length === 1, rec.posts.length + ' posts');
      const p = rec.posts[0];
      assert(p.observer === OBS_NEAR && p.target.toLowerCase() === B_HEX, JSON.stringify({ o: p.observer, t: p.target }));
      assert(JSON.stringify(kinds(rec.posts)) === '["ANON_REQ/DIRECT"]', kinds(rec.posts).join());
      keyHex = sentKey(p.tx);
      const rows = await page.$$eval('[data-testid="node-remote-clock"] tr', (trs) => trs.map((t) => t.textContent));
      // The fake's clock runs a minute behind; its features byte says
      // forwarding off and a UART bridge (0x81).
      assert(rows.length === 3 && /^Its clock.* s behind this browser\)$/.test(rows[0]) && /Forwarding\s*off/.test(rows[1]) &&
        /Bridge\s*UART/.test(rows[2]), JSON.stringify(rows));
    });
    await step(run.label + ': Guest status logs in, sends PATH, status and telemetry, and shows both tables', async () => {
      const before = rec.posts.length;
      if (run.pick) await page.selectOption('[data-testid="node-remote-observer"]', run.pick);
      await click('[data-testid="node-remote-guest"]', tapOpts);
      await page.waitForSelector('[data-testid="node-remote-telemetry"]', { timeout: 20000 });
      const [text, kind] = await statusText(page);
      assert(/^Logged in as guest after [0-9.]+ s\.$/.test(text) && kind === 'success', text + ' / ' + kind);
      const sent = rec.posts.slice(before);
      assert(JSON.stringify(kinds(sent)) === JSON.stringify(['ANON_REQ/DIRECT', 'PATH/DIRECT', 'REQ/DIRECT', 'REQ/DIRECT']), kinds(sent).join());
      assert(sentKey(sent[0].tx) === keyHex, 'one key for the page: the login uses the ping\'s key');
      const through = run.pick || OBS_NEAR;
      assert(sent.every((x) => x.observer === through), 'all through ' + through.slice(0, 8) + ': ' + sent.map((x) => x.observer.slice(0, 8)).join());
      const status = await page.$eval('[data-testid="node-remote-status-table"]', (e) => e.textContent);
      assert(/Battery\s*4\.12 V/.test(status) && /Uptime\s*1d 1h 1m/.test(status), status);
      const sensors = await page.$$eval('[data-testid="node-remote-telemetry"] tr', (trs) => trs.map((t) => t.textContent));
      assert(sensors.length === 2 && /Voltage\s*4\.12/.test(sensors[0]) && /Temperature\s*31\.4/.test(sensors[1]), JSON.stringify(sensors));
      await shot(page, 'node-remote-' + run.label.replace(/ /g, '-'));
    });
    await step(run.label + ': a later Ping clears the tables', async () => {
      await click('[data-testid="node-remote-ping"]', tapOpts);
      await page.waitForSelector('[data-testid="node-remote-clock"]', { timeout: 15000 });
      const left = await page.$$eval('[data-testid="node-remote-status-table"], [data-testid="node-remote-telemetry"]', (els) => els.length);
      assert(left === 0, left + ' old tables');
    });
    await step(run.label + ': the key\'s seed, private key and secret reach no storage, cookie, URL, DOM or console; no listener is left', async () => {
      const s = await leaks(page, rec);
      assert(keyHex.length === 64 && s.seeds >= 1 && s.leaked === 0 && JSON.stringify(s.dbs) === JSON.stringify(idbBefore), JSON.stringify(s));
      assert(await listeners(page) === idle, 'listening between commands');
    });
    await step(run.label + ': controls at least 44 px, nothing scrolls sideways', async () => {
      const sizes = await page.$$eval('#node-remote button, #node-remote select', (els) => els.map((e) => e.getBoundingClientRect().height));
      assert(sizes.length === 3 && sizes.every((h) => h >= 44), JSON.stringify(sizes));
      const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert(w <= 0, 'scrolls sideways by ' + w + ' px');
    });
    await step(run.label + ': no page errors', async () => { assert(errors.length === 0, errors.join(' | ')); });
    await ctx.close();
  }

  // ── 6: the deep link, the section showing after the page's own scroll ──
  {
    const { ctx, page } = await newCtx({ viewport: { width: 375, height: 560 }, observersDelay: 1500 });
    await step('?section=node-remote scrolls the section into view', async () => {
      await openNode(page, '?section=node-remote');
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      await page.waitForFunction(() => {
        const r = document.getElementById('node-remote').getBoundingClientRect();
        return r.top >= 0 && r.top < innerHeight / 2;
      }, null, { timeout: 5000 });
    });
    await ctx.close();
  }

  // ── 7: a refusal ─────────────────────────────────────────────────────────
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 },
      refusal: { status: 429, headers: { 'Retry-After': '12' }, body: { error: 'too many', reason: 'rate_limited' } } });
    await step('a 429 says when to try again, and nothing is resent', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      await tapWhenSettled(page, '[data-testid="node-remote-ping"]');
      await page.waitForFunction(() => /Too many/.test(document.querySelector('[data-testid="node-remote-status"]').textContent), null, { timeout: 10000 });
      const [text, kind] = await statusText(page);
      assert(text === 'Too many commands. Try again in 12 s.' && kind === 'error', text + ' / ' + kind);
      await page.waitForTimeout(800);
      assert(rec.posts.length === 1, rec.posts.length + ' posts');
      const enabled = await page.$eval('[data-testid="node-remote-ping"]', (b) => !b.disabled);
      assert(enabled, 'Ping can be tapped again');
    });
    await ctx.close();
  }

  // ── 7a: the link to the observer ended while the page was open ──────────
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, lostScout: true });
    await step('refused observer_not_owned: the page reads the observers again, drops that one and keeps saying why', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      const before = await page.$$eval('[data-testid="node-remote-observer"] option', (os) => os.map((x) => x.value));
      await tapWhenSettled(page, '[data-testid="node-remote-ping"]');
      await page.waitForFunction(() => {
        const s = document.querySelector('[data-testid="node-remote-status"]');
        return s && /Pick one of your own/.test(s.textContent);
      }, null, { timeout: 10000 });
      await page.waitForFunction((lost) => ![...document.querySelectorAll('[data-testid="node-remote-observer"] option')].some((x) => x.value.toUpperCase().indexOf(lost) === 0),
        rec.lost, { timeout: 10000 });
      const after = await page.$$eval('[data-testid="node-remote-observer"] option', (os) => os.map((x) => x.value));
      const [text, kind] = await statusText(page);
      assert(text === 'MeshView sends only through an observer on a node your account owns. Pick one of your own observers.' && kind === 'error', text + ' / ' + kind);
      assert(before.some((v) => v.toUpperCase().indexOf(rec.lost) === 0) && after.length === before.length - 1, JSON.stringify([before, after, rec.lost]));
      assert(rec.gwReads === 2 && rec.posts.length === 1, rec.gwReads + ' observers reads, ' + rec.posts.length + ' posts');
      const enabled = await page.$eval('[data-testid="node-remote-ping"]', (b) => !b.disabled);
      assert(enabled, 'Ping can be tapped again');
      await shot(page, 'node-remote-observer-lost-375');
    });
    await ctx.close();
  }

  // ── 7b: no airtime left ──────────────────────────────────────────────────
  const airtime = (page) => page.$eval('[data-testid="node-remote-airtime"]', (e) => [e.hidden, e.textContent]);
  const SPENT_HINT = 'Hill observer (CPH) had less than a second of airtime left at its last report, so it will probably drop a command sent now. Its airtime comes back as the hour goes on.';
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, nearLeftMs: 0 });
    await step('an observer with no airtime left is offered last, and picking it shows a warning', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      const opts = await page.$$eval('[data-testid="node-remote-observer"] option', (os) => os.map((x) => [x.value, x.textContent]));
      assert(JSON.stringify(opts.map((x) => x[0])) === JSON.stringify([OBS_ODD, OBS_NEAR, 'own']), 'options ' + JSON.stringify(opts));
      assert(opts[1][1] === 'Hill observer (CPH) · SNR 7.5 dB · 0.0 s airtime left', 'label ' + opts[1][1]);
      let [hidden, text] = await airtime(page);
      assert(hidden === true && text === '', 'no warning for the observer with airtime: ' + JSON.stringify([hidden, text]));
      await page.selectOption('[data-testid="node-remote-observer"]', OBS_NEAR);
      [hidden, text] = await airtime(page);
      assert(hidden === false && text === SPENT_HINT, 'the warning: ' + JSON.stringify([hidden, text]));
      await shot(page, 'remote-airtime-warning');
      await page.selectOption('[data-testid="node-remote-observer"]', OBS_ODD);
      [hidden] = await airtime(page);
      assert(hidden === true, 'gone again for the other observer');
      assert(rec.posts.length === 0, rec.posts.length + ' posts');
    });
    await ctx.close();
  }
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, dropBudget: true });
    await step('a budget drop marks the observer as out of airtime in the list and warns', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      let [hidden] = await airtime(page);
      assert(hidden === true, 'no warning before');
      await tapWhenSettled(page, '[data-testid="node-remote-ping"]');
      await page.waitForFunction(() => /dropped it/.test(document.querySelector('[data-testid="node-remote-status"]').textContent), null, { timeout: 10000 });
      const [msg, kind] = await statusText(page);
      assert(msg === 'The observer dropped it: its airtime for the hour is used up.' && kind === 'error', msg + ' / ' + kind);
      const label = await page.$eval('[data-testid="node-remote-observer"]', (s) => [s.value, s.selectedOptions[0].textContent]);
      assert(label[0] === OBS_NEAR && label[1] === 'Hill observer (CPH) · SNR 7.5 dB · 0.0 s airtime left', 'label ' + JSON.stringify(label));
      let text;
      [hidden, text] = await airtime(page);
      assert(hidden === false && text === SPENT_HINT, 'the warning: ' + JSON.stringify([hidden, text]));
      await shot(page, 'remote-budget-drop');
      assert(rec.posts.length === 1, rec.posts.length + ' posts');
    });
    await ctx.close();
  }
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, dropBudget: 'first' });
    await step('after a budget drop, a command through that observer that goes out reads its airtime again', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      const before = await page.$eval('[data-testid="node-remote-observer"]', (s) => s.selectedOptions[0].textContent);
      await tapWhenSettled(page, '[data-testid="node-remote-ping"]');
      await page.waitForFunction(() => /dropped it/.test(document.querySelector('[data-testid="node-remote-status"]').textContent), null, { timeout: 10000 });
      assert((await airtime(page))[0] === false, 'warned after the drop');
      assert(rec.gwReads === 1, rec.gwReads + ' observer reads before the next ping');
      await page.waitForFunction(() => !document.querySelector('[data-testid="node-remote-ping"]').disabled, null, { timeout: 10000 });
      await tapWhenSettled(page, '[data-testid="node-remote-ping"]');
      await page.waitForFunction((b) => document.querySelector('[data-testid="node-remote-observer"]').selectedOptions[0].textContent === b,
        before, { timeout: 15000 });
      const [hidden, text] = await airtime(page);
      assert(hidden === true && text === '', 'the warning is gone: ' + JSON.stringify([hidden, text]));
      assert(rec.gwReads === 2, rec.gwReads + ' observer reads: one more, after the command went out');
      await page.waitForFunction(() => /^It answered after/.test(document.querySelector('[data-testid="node-remote-status"]').textContent), null, { timeout: 15000 });
      assert(rec.posts.length === 2, rec.posts.length + ' posts');
    });
    await ctx.close();
  }

  // ── 8: admin with no password ────────────────────────────────────────────
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, fakeOpts: { admin: true } });
    await step('a blank login answered as admin: stop, warn, and give the setperm command', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-guest"]', { timeout: 20000 });
      await tapWhenSettled(page, '[data-testid="node-remote-guest"]');
      await page.waitForSelector('[data-testid="node-remote-admin-warning"]', { timeout: 15000 });
      await page.waitForTimeout(800);
      assert(JSON.stringify(kinds(rec.posts)) === '["ANON_REQ/DIRECT"]', 'only the login went out: ' + kinds(rec.posts).join());
      const cmd = await page.$eval('[data-testid="node-remote-admin-warning"] code', (e) => e.textContent);
      assert(cmd === 'setperm ' + sentKey(rec.posts[0].tx) + ' 0', cmd);
      const [text, kind] = await statusText(page);
      assert(/ADMIN/.test(text) && kind === 'error', text);
      assert(rec.fake.flashWrites === 1, 'the repeater saved the key');
      await shot(page, 'node-remote-admin-warning');
    });
    await step('the warning stays through a ping, and Guest status stays off', async () => {
      await tapWhenSettled(page, '[data-testid="node-remote-ping"]');
      await page.waitForSelector('[data-testid="node-remote-clock"]', { timeout: 15000 });
      const s = await page.evaluate(() => [!document.querySelector('[data-testid="node-remote-admin-warning"]').hidden,
        document.querySelector('[data-testid="node-remote-guest"]').disabled]);
      assert(JSON.stringify(s) === '[true,true]', JSON.stringify(s));
    });
    await step('after a reload in the tab, the warning shows the key again until the owner says the password is set', async () => {
      const key = sentKey(rec.posts[0].tx);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="node-remote-admin-done"]', { timeout: 20000 });
      const cmds = await page.$$eval('[data-testid="node-remote-admin-warning"] code', (els) => els.map((e) => e.textContent));
      assert(JSON.stringify(cmds) === JSON.stringify(['setperm ' + key + ' 0']), JSON.stringify(cmds));
      assert(await page.$eval('[data-testid="node-remote-guest"]', (b) => b.disabled), 'Guest status off');
      const sizes = await page.$$eval('#node-remote button, #node-remote select', (els) => els.map((e) => e.getBoundingClientRect().height));
      assert(sizes.every((h) => h >= 44), JSON.stringify(sizes));
      await tapWhenSettled(page, '[data-testid="node-remote-admin-done"]');
      const after = await page.evaluate(() => [document.querySelector('[data-testid="node-remote-admin-warning"]').hidden,
        document.querySelector('[data-testid="node-remote-guest"]').disabled, sessionStorage.getItem('corescope-node-remote-blank-admin')]);
      assert(JSON.stringify(after) === '[true,false,"{}"]', JSON.stringify(after));
      const s = await leaks(page, rec);
      assert(s.leaked === 0, 'key material leaked: ' + JSON.stringify(s));
    });
    await ctx.close();
  }

  // ── 9: when there is no section ──────────────────────────────────────────
  for (const c of [
    { label: 'a self-reported link shows no section and asks the gateway nothing', o: { tier: 'self_reported' }, reads: 0 },
    { label: 'a verified link to a node that is not a repeater shows no section', o: { as: companion.public_key }, reads: 0, anyAccount: true, noHost: true },
    { label: 'accounts off shows no section', o: { accountsOff: true }, reads: 0, anyAccount: true },
    { label: 'the gateway off (404) shows no section', o: { gatewayOff: true }, reads: 1 },
  ]) {
    const { ctx, page, rec } = await newCtx(Object.assign({ viewport: { width: 375, height: 560 } }, c.o));
    await step(c.label, async () => {
      await openNode(page);
      if (c.noHost) {
        // The node page has no host for it (nodes.js, repeaters only).
        await page.waitForSelector('.node-full-card', { state: 'attached', timeout: 20000 });
        await page.waitForTimeout(1500);
        assert(await page.$('#node-remote') === null, 'a host on a non-repeater\'s page');
      } else {
        await page.waitForSelector('#node-remote', { state: 'attached', timeout: 20000 });
        if (!c.anyAccount) await page.waitForFunction(() => window.Account && window.Account.enabled && window.Account.enabled(), null, { timeout: 10000 });
        await page.waitForTimeout(1500);
        const hidden = await page.$eval('#node-remote', (e) => e.hidden && e.childElementCount === 0);
        assert(hidden, 'the section is hidden and empty');
      }
      assert(rec.gwReads === c.reads, rec.gwReads + ' gateway reads');
    });
    await ctx.close();
  }
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, direct: [DIRECT[2]] });
    await step('no usable observer heard it directly: a note, and only the own route to pick, not opened by itself', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-none"]', { timeout: 20000 });
      const note = await page.textContent('[data-testid="node-remote-none"]');
      assert(note === 'No observer that offers remote access has heard this repeater lately, directly or through a repeater in between. You can still pick your own route.', note);
      const opts = await page.$$eval('[data-testid="node-remote-observer"] option', (os) => os.map((x) => [x.value, x.textContent, x.selected]));
      assert(JSON.stringify(opts) === JSON.stringify([['', 'No route offered', true], ['own', 'Own route\u2026', false]]), 'options ' + JSON.stringify(opts));
      const off = await page.$$eval('[data-testid="node-remote-ping"], [data-testid="node-remote-guest"]', (bs) => bs.map((b) => b.disabled));
      assert(JSON.stringify(off) === '[true,true]', 'Ping and Guest status ' + JSON.stringify(off));
      assert(!(await page.$('[data-testid="own-route"]')) && rec.hopsGets === 0 && rec.posts.length === 0, rec.hopsGets + ' hops reads, ' + rec.posts.length + ' posts');
    });
    await ctx.close();
  }

  // The gateway lists only the account's own Scouts (contract §9, Q10).
  for (const vp of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) {
    const { ctx, page, rec } = await newCtx({ viewport: vp, noOwnScout: true, routes: [] });
    await step('no Scout of its own (' + vp.width + 'px): one line, a link to Link a node, and nothing to pick or press', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-no-own"]', { timeout: 20000 });
      const line = await page.textContent('[data-testid="node-remote-no-own"]');
      assert(line === 'MeshView sends only through observers on nodes your account owns, and your account owns none that offers remote access. To use one, link its node to your account.', line);
      const href = await page.$eval('[data-testid="node-remote-no-own"] a', (a) => a.getAttribute('href'));
      assert(href === '#/account?tab=links', 'link ' + href);
      // Nothing to press, so no intro about pinging; the link wears the
      // theme's link colour, is one piece at least 44 px tall, and a tap
      // at its centre lands on it.
      const intro = await page.$eval('#node-remote', (e) => e.textContent.indexOf('Ping this repeater') >= 0);
      assert(!intro, 'the intro is shown');
      const link = await page.$eval('[data-testid="node-remote-no-own"] a', (a) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--link-color)';
        document.body.appendChild(probe);
        const want = getComputedStyle(probe).color;
        probe.remove();
        const r = a.getBoundingClientRect();
        a.scrollIntoView({ block: 'center' });
        const c = a.getBoundingClientRect();
        const hit = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
        return { color: getComputedStyle(a).color, want: want, h: r.height, pieces: a.getClientRects().length, hit: hit === a || a.contains(hit) };
      });
      assert(link.color === link.want && link.h >= 44 && link.pieces === 1 && link.hit, 'link ' + JSON.stringify(link));
      for (const id of ['node-remote-observer', 'node-remote-ping', 'node-remote-guest', 'node-remote-none', 'own-route']) {
        assert(!(await page.$('[data-testid="' + id + '"]')), id + ' shown');
      }
      // Telemetry that is off has nothing to turn on: its block stays hidden.
      assert(!(await page.$('[data-testid="node-telemetry-toggle"]')), 'Turn on offered');
      assert(rec.hopsGets === 0 && rec.posts.length === 0, rec.hopsGets + ' hops reads, ' + rec.posts.length + ' posts');
      await page.$eval('#node-remote', (e) => e.scrollIntoView({ block: 'center' }));
      await shot(page, 'node-remote-no-own-' + vp.width);
    });
    await ctx.close();
  }
  {
    // Its own Scout is linked but has not reported lately: check it, not link it.
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, noOwnScout: 'quiet', routes: [] });
    await step('its own Scout quiet (375px): the line says to check that it is on and online, with no link and nothing to press', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-no-own"][data-why="quiet"]', { timeout: 20000 });
      const line = await page.textContent('[data-testid="node-remote-no-own"]');
      assert(line === 'MeshView sends only through observers on nodes your account owns, and none of yours has reported lately that it offers remote access. Check that it is on and online.', line);
      assert(!(await page.$('[data-testid="node-remote-no-own"] a')), 'a link to link it');
      for (const id of ['node-remote-observer', 'node-remote-ping', 'node-remote-guest', 'node-remote-none', 'own-route', 'node-telemetry-toggle']) {
        assert(!(await page.$('[data-testid="' + id + '"]')), id + ' shown');
      }
      assert(rec.hopsGets === 0 && rec.posts.length === 0, rec.hopsGets + ' hops reads, ' + rec.posts.length + ' posts');
      await page.$eval('#node-remote', (e) => e.scrollIntoView({ block: 'center' }));
      await shot(page, 'node-remote-own-quiet-375');
    });
    await ctx.close();
  }

  // ── the site admin (gateway.siteAdminAccounts, contract §9, Q10) ──
  // The gateway lists every Scout to a site admin, and the node page offers
  // Ping and Guest status on a repeater it does not own, with a line that
  // says so; no telemetry and no admin console for that repeater.
  const SITE_ADMIN_LINE = 'You do not own this repeater. As a site admin you may still ping it and read its guest status through any observer that offers remote access; MeshView logs each send as a site admin\u2019s.';
  for (const v of [
    { vp: { width: 375, height: 560 }, theme: 'light' },
    { vp: { width: 375, height: 560 }, theme: 'dark' },
    { vp: { width: 1280, height: 800 }, theme: 'light' },
  ]) {
    const { ctx, page, rec, errors } = await newCtx({ viewport: v.vp, theme: v.theme, siteAdmin: true, console: true });
    const tag = v.vp.width + 'px, ' + v.theme;
    await step('a site admin on a repeater it does not own (' + tag + '): the line, Ping and Guest status; no telemetry, no admin console', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-site-admin"]', { timeout: 20000 });
      const line = await page.textContent('[data-testid="node-remote-site-admin"]');
      assert(line === SITE_ADMIN_LINE, line);
      for (const id of ['node-remote-observer', 'node-remote-ping', 'node-remote-guest']) {
        assert(await page.$('[data-testid="' + id + '"]'), id + ' missing');
      }
      // Not even the telemetry block's host: it stays the owners'.
      for (const id of ['node-telemetry', 'node-telemetry-toggle', 'node-console', 'node-remote-no-own']) {
        assert(!(await page.$('[data-testid="' + id + '"]')), id + ' shown');
      }
      assert(rec.telReads === 0, rec.telReads + ' telemetry reads');
      const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert(w <= 0, 'scrolls sideways by ' + w + ' px');
      await page.$eval('#node-remote', (e) => e.scrollIntoView({ block: 'center' }));
      await shot(page, 'node-remote-site-admin-' + v.vp.width + '-' + v.theme);
    });
    if (v.vp.width === 375 && v.theme === 'light') {
      await step('a site admin\u2019s Ping (a real tap): one direct ANON_REQ through the observer picked, and the clock', async () => {
        await page.tap('[data-testid="node-remote-ping"]');
        await page.waitForSelector('[data-testid="node-remote-clock"]', { timeout: 15000 });
        assert(rec.posts.length === 1 && rec.posts[0].observer === OBS_NEAR && rec.posts[0].target.toLowerCase() === B_HEX, JSON.stringify(rec.posts.map((x) => x.observer)));
        assert(JSON.stringify(kinds(rec.posts)) === '["ANON_REQ/DIRECT"]', kinds(rec.posts).join());
        assert(rec.posts.every((x) => !('password' in x)), 'a password field');
      });
    }
    await step('a site admin (' + tag + '): no page errors', async () => { assert(errors.length === 0, errors.join(' | ')); });
    await ctx.close();
  }
  // A site admin on a repeater it does not own whose admin password is blank:
  // the owner's steps (set a password, setperm) need CLI the site admin does
  // not have, so the warning is for the owner, there is no "I have set an
  // admin password" button, and Guest status stays off for that repeater.
  {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, siteAdmin: true, console: true, fakeOpts: { admin: true } });
    await step('a site admin\u2019s Guest status on a repeater with a blank admin password: a warning for its owner, no button, Guest status off', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-site-admin"]', { timeout: 20000 });
      await page.waitForFunction(() => !document.querySelector('[data-testid="node-remote-guest"]').disabled, null, { timeout: 15000 });
      await tapWhenSettled(page, '[data-testid="node-remote-guest"]');
      await page.waitForSelector('[data-testid="node-remote-admin-warning"]', { timeout: 15000 });
      await page.waitForTimeout(800);
      assert(JSON.stringify(kinds(rec.posts)) === '["ANON_REQ/DIRECT"]', 'only the login went out: ' + kinds(rec.posts).join());
      assert(rec.posts.every((x) => !('password' in x)), 'a password field');
      const text = await page.textContent('[data-testid="node-remote-admin-warning"]');
      assert(/You do not own this repeater: tell its owner/.test(text), text);
      assert(!/I have set an admin password/.test(text), 'the owner\u2019s button text: ' + text);
      assert(!(await page.$('[data-testid="node-remote-admin-done"]')), 'the owner\u2019s button is shown');
      const cmd = await page.$eval('[data-testid="node-remote-admin-warning"] code', (e) => e.textContent);
      assert(cmd === 'setperm ' + sentKey(rec.posts[0].tx) + ' 0', cmd);
      assert(await page.$eval('[data-testid="node-remote-guest"]', (b) => b.disabled), 'Guest status on');
      await page.$eval('[data-testid="node-remote-admin-warning"]', (e) => e.scrollIntoView({ block: 'center' }));
      await shot(page, 'node-remote-site-admin-blank-admin');
    });
    await step('after a reload in the tab, the site admin still gets no button and Guest status stays off', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="node-remote-admin-warning"]', { timeout: 20000 });
      await page.waitForSelector('[data-testid="node-remote-site-admin"]', { timeout: 20000 });
      assert(!(await page.$('[data-testid="node-remote-admin-done"]')), 'the owner\u2019s button is shown');
      assert(await page.$eval('[data-testid="node-remote-guest"]', (b) => b.disabled), 'Guest status on');
      assert(errors.length === 0, errors.join(' | '));
    });
    await ctx.close();
  }
  for (const vp of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) {
    const { ctx, page, rec } = await newCtx({ viewport: vp, noLink: true, console: true });
    await step('signed in, no link to it and no site admin (' + vp.width + 'px): no section, and the gateway is asked nothing', async () => {
      await openNode(page);
      await page.waitForSelector('#node-remote', { state: 'attached', timeout: 20000 });
      await page.waitForFunction(() => window.Account && window.Account.enabled && window.Account.enabled(), null, { timeout: 10000 });
      await page.waitForTimeout(1500);
      const hidden = await page.$eval('#node-remote', (e) => e.hidden && e.childElementCount === 0);
      assert(hidden, 'the section is hidden and empty');
      assert(rec.gwReads === 0 && rec.telReads === 0, rec.gwReads + ' gateway reads, ' + rec.telReads + ' telemetry reads');
    });
    await ctx.close();
  }

  // ── a route through a repeater in between ──────────────────
  {
    // Hill hears the test repeater directly; Far observer only through E2E
    // Middle (5a17), whose neighbour list names it.
    const at = Math.floor(Date.now() / 1000) - 3600;
    const ROUTES = [
      { observer: OBS_NEAR, observerName: 'Hill observer', iata: 'CPH', leftMs: 30000, cli: false, snr: 7.5, hops: [] },
      { observer: OBS_FAR, observerName: 'Far observer', iata: '', leftMs: 36000, cli: false, snr: 6.5,
        hops: [{ prefix: '5a17', pubkey: '5a17' + '00'.repeat(30), name: 'E2E Middle', evidence: 'neighbour_list', snr: 9, evidenceAt: at }] },
    ];
    const VIA = OBS_FAR + '~5a17';
    const sel = '[data-testid="node-remote-observer"]';
    const linkRoute = (page) => page.evaluate(() => new URLSearchParams(location.hash.split('?')[1] || '').get('route'));
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, direct: [DIRECT[1]], routes: ROUTES });
    await step('the picker offers a route through a repeater in between, with who hears whom; the routes are asked once each', async () => {
      await openNode(page, '?section=node-remote');
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      const opts = await page.$$eval(sel + ' option', (os) => os.map((x) => [x.value, x.textContent, x.selected]));
      assert(JSON.stringify(opts) === JSON.stringify([
        [OBS_NEAR, 'Hill observer (CPH) · SNR 7.5 dB · 30.0 s airtime left', true],
        [VIA, 'Far observer · via E2E Middle (5a17) · SNR 6.5 dB · 36.0 s airtime left', false],
        ['own', 'Own route\u2026', false],
      ]), 'options ' + JSON.stringify(opts));
      const detail = () => page.textContent('[data-testid="node-remote-route-detail"]');
      assert(await detail() === 'Hill observer (CPH) hears this repeater directly at SNR 7.5 dB.', 'direct detail ' + await detail());
      assert(JSON.stringify(rec.routeModes.slice().sort()) === JSON.stringify(['', 'telemetry']),
        JSON.stringify(rec.routeModes) + ' routes reads (the section once, the telemetry block once in its telemetry mode)');
      assert(await linkRoute(page) === null, 'nothing in the link before a pick');
      await page.selectOption(sel, VIA);
      const d = await detail();
      assert(d.indexOf('Far observer hears E2E Middle at SNR 6.5 dB. A neighbour list has E2E Middle and this repeater hearing each other at SNR 9.0 dB, ') === 0, 'via detail ' + d);
      assert(await linkRoute(page) === VIA, 'the pick is in the link: ' + await linkRoute(page));
      assert(await page.$('[data-testid="node-remote-route-gone"]') === null, 'no note when the link names nothing');
    });
    await step('Ping through the repeater in between goes DIRECT along [5a17] through Far observer', async () => {
      await tapWhenSettled(page, '[data-testid="node-remote-ping"]');
      await page.waitForSelector('[data-testid="node-remote-clock"]', { timeout: 15000 });
      const [text, kind] = await statusText(page);
      assert(/^It answered after [0-9.]+ s\.$/.test(text) && kind === 'success', text + ' / ' + kind);
      const sent = rec.posts.map((x) => {
        const pk = MR.parsePacket(MC.fromHex(x.tx));
        return [pk.payloadName, pk.routeName, pk.path.join(' '), pk.hashSize, x.observer];
      });
      assert(JSON.stringify(sent) === JSON.stringify([['ANON_REQ', 'DIRECT', '5a17', 2, OBS_FAR]]), JSON.stringify(sent));
    });
    await step('the link opens with its route picked; a route not offered now is said, and the best one picked', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      assert(await page.$eval(sel, (e) => e.value) === VIA, 'picked from the link');
      assert(await linkRoute(page) === VIA, 'the link keeps it');
      // A fresh load: the same node's view is kept on a hash change alone.
      await openNode(page, '?section=node-remote&route=' + 'AA'.repeat(32) + '~beef');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="node-remote-route-gone"]', { timeout: 20000 });
      assert(await page.$eval(sel, (e) => e.value) === OBS_NEAR, 'the best one picked');
      const gone = await page.textContent('[data-testid="node-remote-route-gone"]');
      assert(gone === 'The route in this page\u2019s link is not offered now, so the best one is picked.', gone);
    });
    await ctx.close();
  }
  // ── the owner's own route ───────────────────────────────
  {
    const OWN_HOPS = {
      target: B_HEX, maxHops: 2, needsEvidence: false,
      observers: [{ observer: OBS_FAR, observerName: 'Far observer', iata: '', leftMs: 36000, cli: false, heardTarget: false, snr: null, hears: [{ prefix: '5a17', snr: 9 }] }],
      repeaters: [
        { prefix: '5a17', pubkey: '5a17' + '00'.repeat(30), name: 'E2E Middle', lat: null, lon: null, hearsTarget: null },
        { prefix: '77aa', pubkey: '77aa' + '00'.repeat(30), name: 'E2E Far end', lat: null, lon: null, hearsTarget: { evidence: 'neighbour_list', snr: 6, evidenceAt: null } },
      ],
      links: [{ a: '5a17', b: '77aa', evidence: 'neighbour_graph', snr: 4, evidenceAt: null }],
    };
    const KEY = 'own~' + OBS_FAR.toUpperCase() + '~5a1777aa';
    const sel = '[data-testid="node-remote-observer"]';
    const linkRoute = (page) => page.evaluate(() => new URLSearchParams(location.hash.split('?')[1] || '').get('route'));
    const choice = (prefix) => '[data-testid="own-route-choice"][data-prefix="' + prefix + '"]';
    const steps = (page) => page.$$eval('[data-testid="own-route-steps"] li', (els) => els.map((e) => e.textContent));
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, direct: [DIRECT[1]], ownHops: OWN_HOPS });
    await step('"Own route\u2026" opens the picker on one hops call, and Ping goes DIRECT along [5a17 77aa] through Far observer, with own', async () => {
      await openNode(page, '?section=node-remote');
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      const opts = await page.$$eval(sel + ' option', (os) => os.map((x) => [x.value, x.textContent]));
      assert(JSON.stringify(opts[opts.length - 1]) === JSON.stringify(['own', 'Own route\u2026']) && opts.length === 2, 'options ' + JSON.stringify(opts));
      assert(rec.hopsGets === 0, 'the hops call before the pick');
      await settled(page);
      await page.selectOption(sel, 'own');
      await page.waitForSelector(choice('5a17'), { timeout: 10000 });
      assert(rec.hopsGets === 1, rec.hopsGets + ' hops reads');
      const detail = await page.textContent('[data-testid="node-remote-route-detail"]');
      assert(detail === 'Pick the observer and the repeaters in between below, in order from the observer. Ping and Guest status go along that route.', detail);
      assert(await linkRoute(page) === 'own~' + OBS_FAR.toUpperCase() + '~', 'the direct own route in the link: ' + await linkRoute(page));
      await tapWhenSettled(page, choice('5a17'));
      await page.waitForSelector(choice('77aa'), { timeout: 10000 });
      await tapWhenSettled(page, choice('77aa'));
      await page.waitForSelector('[data-testid="own-route-full"]', { timeout: 10000 });
      assert(await linkRoute(page) === KEY, 'the chain in the link: ' + await linkRoute(page));
      await shot(page, 'node-remote-own-route');
      await tapWhenSettled(page, '[data-testid="node-remote-ping"]');
      await page.waitForSelector('[data-testid="node-remote-clock"]', { timeout: 15000 });
      const [text, kind] = await statusText(page);
      assert(/^It answered after [0-9.]+ s\.$/.test(text) && kind === 'success', text + ' / ' + kind);
      const sent = rec.posts.map((x) => {
        const pk = MR.parsePacket(MC.fromHex(x.tx));
        return [pk.payloadName, pk.routeName, pk.path.join(' '), pk.hashSize, x.observer, x.own];
      });
      assert(JSON.stringify(sent) === JSON.stringify([['ANON_REQ', 'DIRECT', '5a17 77aa', 2, OBS_FAR, true]]), JSON.stringify(sent));
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    });
    await step('the link opens the own route with its observer and chain', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="own-route-full"]', { timeout: 20000 });
      assert(await page.$eval(sel, (e) => e.value) === 'own', 'own picked from the link');
      const st = await steps(page);
      assert(st.length === 4 && st[1].indexOf('E2E Middle (5a17)') === 0 && st[2].indexOf('E2E Far end (77aa)') === 0, 'steps ' + JSON.stringify(st));
      assert(!(await page.$eval('[data-testid="node-remote-ping"]', (b) => b.disabled)), 'Ping offered');
      assert(await page.$('[data-testid="node-remote-route-gone"]') === null, 'no note for a link to an own route');
    });
    await ctx.close();
    // gateway.ownRouteNeedsEvidence: Ping and Guest status wait for a route
    // with evidence for every link.
    const strict = await newCtx({ viewport: { width: 1280, height: 800 }, direct: [DIRECT[1]], ownHops: Object.assign({}, OWN_HOPS, { needsEvidence: true }) });
    await step('where an own route needs evidence, Ping and Guest status wait for one with evidence for every link', async () => {
      const p = strict.page;
      const off = () => p.$$eval('[data-testid="node-remote-ping"], [data-testid="node-remote-guest"]', (bs) => bs.map((b) => b.disabled).join());
      await openNode(p, '?section=node-remote');
      await p.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      await settled(p);
      await p.selectOption(sel, 'own');
      await p.waitForSelector(choice('5a17'), { timeout: 10000 });
      // Directly from Far observer, which never heard it: no evidence.
      assert(await off() === 'true,true', 'direct, unproven: ' + await off());
      await p.click(choice('5a17'));
      await p.waitForSelector(choice('77aa'), { timeout: 10000 });
      assert(await off() === 'true,true', 'E2E Middle to this repeater, unproven: ' + await off());
      await p.click(choice('77aa'));
      await p.waitForSelector('[data-testid="own-route-full"]', { timeout: 10000 });
      assert(await off() === 'false,false', 'every link proven: ' + await off());
      assert(strict.rec.posts.length === 0, 'posted');
    });
    await strict.ctx.close();
    // The same picker with positions has a map. A tap beside a
    // marker's middle picks it; the link carries the chain; leaving the page
    // removes the map (Leaflet takes its id off the element).
    const at = (() => {
      const la = Number(fixture.lat), lo = Number(fixture.lon);
      return fixture.lat != null && fixture.lon != null && isFinite(la) && isFinite(lo) && !(la === 0 && lo === 0) ? [la, lo] : [55.68, 12.57];
    })();
    const placed = Object.assign({}, OWN_HOPS, { repeaters: [
      Object.assign({}, OWN_HOPS.repeaters[0], { lat: at[0] + 0.01, lon: at[1] + 0.01 }),
      Object.assign({}, OWN_HOPS.repeaters[1], { lat: at[0] + 0.006, lon: at[1] + 0.004 }),
    ] });
    const mapped = await newCtx({ viewport: { width: 375, height: 560 }, direct: [DIRECT[1]], ownHops: placed });
    await step('Remote access\u2019s own route picked by taps on its map; the map goes with the page', async () => {
      const p = mapped.page;
      const marker = (prefix) => '[data-testid="own-route-map"] path.or-map-' + prefix;
      // Centred until on screen and still, after the reader's own scroll,
      // which ends the page's hold on its deep-linked section
      // (readerScrolls).
      const middle = async (prefix) => {
        await settled(p);
        await readerScrolls(p);
        let prev = null;
        for (let i = 0; i < 100; i++) {
          const c = await p.$eval(marker(prefix), (e) => {
            document.querySelector('[data-testid="own-route-map"]').scrollIntoView({ block: 'center' });
            const r = e.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          });
          if (c.y > 0 && c.y < 560 && prev && prev.x === c.x && prev.y === c.y) return c;
          prev = c;
          await p.waitForTimeout(100);
        }
        throw new Error('the marker ' + prefix + ' never held still on screen: ' + JSON.stringify(prev));
      };
      await openNode(p, '?section=node-remote');
      await p.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      await settled(p);
      await p.selectOption(sel, 'own');
      await p.waitForSelector(marker('77aa') + '[data-state="unproven"]', { timeout: 10000 });
      assert(await p.$eval(marker('5a17'), (e) => e.getAttribute('data-state')) === 'heard', 'E2E Middle heard by Far observer');
      let c = await middle('5a17');
      await p.touchscreen.tap(c.x - 15, c.y);
      await p.waitForSelector(marker('77aa') + '[data-state="heard"]', { timeout: 10000 });
      c = await middle('77aa');
      await p.touchscreen.tap(c.x, c.y + 15);
      await p.waitForSelector('[data-testid="own-route-full"]', { timeout: 10000 });
      assert(await linkRoute(p) === KEY, 'the chain in the link: ' + await linkRoute(p));
      const st = await steps(p);
      assert(st.length === 4 && st[1].indexOf('E2E Middle (5a17)') === 0 && st[2].indexOf('E2E Far end (77aa)') === 0, 'steps ' + JSON.stringify(st));
      await shot(p, 'node-remote-own-route-map');
      await p.evaluate(() => { window.__orMap = document.querySelector('[data-testid="own-route-map"]'); });
      assert(await p.evaluate(() => window.__orMap._leaflet_id !== undefined), 'a Leaflet map on the element');
      await p.evaluate(() => { location.hash = '#/packets'; });
      await p.waitForFunction(() => window.__orMap._leaflet_id === undefined, null, { timeout: 10000 });
      assert(mapped.rec.hopsGets === 1, mapped.rec.hopsGets + ' hops reads');
      assert(mapped.rec.posts.length === 0, 'posted');
      assert(!mapped.errors.length, 'page errors: ' + mapped.errors.join('; '));
    });
    await mapped.ctx.close();
  }
  {
    // Hill offered directly and through E2E Middle: one observer, one hour's
    // airtime, so a budget drop marks both of its options.
    const ROUTES = [{ observer: OBS_NEAR, observerName: 'Hill observer', iata: 'CPH', leftMs: 30000, cli: false, snr: 5,
      hops: [{ prefix: '5a17', pubkey: '5a17' + '00'.repeat(30), name: 'E2E Middle', evidence: 'neighbour_graph', snr: 3, evidenceAt: null }] }];
    const { ctx, page } = await newCtx({ viewport: { width: 375, height: 560 }, direct: [DIRECT[1]], routes: ROUTES, dropBudget: true });
    await step('a budget drop marks the observer out of airtime on its direct option and on its option through a repeater in between', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      await tapWhenSettled(page, '[data-testid="node-remote-ping"]');
      await page.waitForFunction(() => /dropped it/.test(document.querySelector('[data-testid="node-remote-status"]').textContent), null, { timeout: 10000 });
      const opts = await page.$$eval('[data-testid="node-remote-observer"] option', (os) => os.map((x) => x.textContent));
      assert(JSON.stringify(opts) === JSON.stringify([
        'Hill observer (CPH) · SNR 7.5 dB · 0.0 s airtime left',
        'Hill observer (CPH) · via E2E Middle (5a17) · SNR 5.0 dB · 0.0 s airtime left',
        'Own route\u2026',
      ]), 'options ' + JSON.stringify(opts));
    });
    await ctx.close();
  }

  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, brokenCrypto: true });
    await step('crypto that fails the self-test: a plain note, no buttons', async () => {
      await openNode(page);
      await page.waitForFunction(() => /cannot do the encryption/.test((document.getElementById('node-remote') || {}).textContent || ''), null, { timeout: 20000 });
      const n = await page.$$eval('#node-remote button, #node-remote select', (els) => els.length);
      assert(n === 0 && rec.posts.length === 0, n + ' controls, ' + rec.posts.length + ' posts');
    });
    await ctx.close();
  }

  // ── 10: moving to another node mid-command ───────────────────────────────
  {
    const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 }, fakeOpts: { silent: 'clock' } });
    await step('moving to another node in the middle of a command ends it', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      const base = await listeners(page);
      await page.click('[data-testid="node-remote-ping"]');
      await page.waitForFunction((n) => wsListeners.length === n + 1, base, { timeout: 5000 });
      await page.goto(BASE + '/#/nodes/' + FIX, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction((fix) => (document.querySelector('.node-full-card, .node-detail, #node-remote') && location.hash.includes(fix)), FIX, { timeout: 20000 });
      await page.waitForTimeout(1000);
      const now = await listeners(page);
      assert(now === base, 'listeners ' + base + ' → ' + now + ' (the old command still listens)');
    });
    await ctx.close();
  }

  // ── 11: a PATH sent into a flood's copies ─────────────────
  // The fake loses the first PATH, and each flooded answer is heard again
  // 0.6 s and 1.6 s after it, as relays pass it on.
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 }, fakeOpts: { losePaths: 1, floodCopies: [600, 1600] } });
    await step('the PATH waits 2 s after the login answer\'s last copy, and goes once more when the status still comes by flood', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-guest"]', { timeout: 20000 });
      const idle = await listeners(page);
      await page.click('[data-testid="node-remote-guest"]');
      await page.waitForSelector('[data-testid="node-remote-telemetry"]', { timeout: 60000 });
      assert(JSON.stringify(kinds(rec.posts)) === JSON.stringify(['ANON_REQ/DIRECT', 'PATH/DIRECT', 'REQ/DIRECT', 'PATH/DIRECT', 'REQ/DIRECT']), kinds(rec.posts).join());
      const copies = (hash) => rec.emits.filter((e) => e.hash === hash);
      const login = copies(rec.emits[0].hash);
      const status = copies(rec.emits[3].hash);
      assert(login.length === 3 && login.every((e) => e.route === 'FLOOD') && status.length === 3 && status.every((e) => e.route === 'FLOOD'),
        'the login and status answers flooded, each heard three times: ' + JSON.stringify(rec.emits.map((e) => [e.hash, e.route])));
      const first = rec.postAt[1] - login[2].at;
      const second = rec.postAt[3] - status[2].at;
      assert(first >= 2000 - 150 && first < 2000 + 1500, 'the first PATH ' + first + ' ms after the login answer\'s last copy');
      assert(second >= 2000 - 150 && second < 2000 + 1500, 'the second PATH ' + second + ' ms after the status answer\'s last copy');
      const sensors = rec.emits[rec.emits.length - 1];
      assert(sensors.route === 'DIRECT' && copies(sensors.hash).length === 1, 'the sensors came DIRECT along the second PATH: ' + JSON.stringify(sensors));
      const [text, kind] = await statusText(page);
      assert(/^Logged in as guest after [0-9.]+ s\.$/.test(text) && kind === 'success', text + ' / ' + kind);
      const table = await page.$eval('[data-testid="node-remote-status-table"]', (e) => e.textContent);
      assert(/Battery\s*4\.12 V/.test(table), table);
      assert(await listeners(page) === idle, 'no listener left after it');
      assert(rec.console.filter((l) => l.indexOf('Waiting for the repeaters') >= 0).length === 0, 'no console noise');
      await shot(page, 'node-remote-n5-path-again');
    });
    await ctx.close();
  }

  // ── 12: a status answer lost on air ────────────────────────
  // The fake handles the first status request but its answer is never heard:
  // after the page's 20 s wait it asks once more, as a new packet.
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 }, fakeOpts: { loseAnswers: { status: 1 } } });
    await step('a status answer lost on air is asked for once more, and the page says so', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-guest"]', { timeout: 20000 });
      const idle = await listeners(page);
      await page.click('[data-testid="node-remote-guest"]');
      await page.waitForFunction(() => {
        const e = document.querySelector('[data-testid="node-remote-status"]');
        return e && e.textContent === 'No answer. Asking once more…';
      }, null, { timeout: 40000 });
      await page.waitForSelector('[data-testid="node-remote-telemetry"]', { timeout: 40000 });
      assert(JSON.stringify(kinds(rec.posts)) === JSON.stringify(['ANON_REQ/DIRECT', 'PATH/DIRECT', 'REQ/DIRECT', 'REQ/DIRECT', 'REQ/DIRECT']), kinds(rec.posts).join());
      assert(rec.posts[2].tx !== rec.posts[3].tx, 'the status asked for again is a new packet');
      const gap = rec.postAt[3] - rec.postAt[2];
      assert(gap >= 20000 - 150 && gap < 20000 + 3000, 'asked again after the 20 s wait (' + gap + ' ms)');
      const [text, kind] = await statusText(page);
      assert(/^Logged in as guest after [0-9.]+ s\.$/.test(text) && kind === 'success', text + ' / ' + kind);
      const table = await page.$eval('[data-testid="node-remote-status-table"]', (e) => e.textContent);
      assert(/Battery\s*4\.12 V/.test(table), table);
      assert(await listeners(page) === idle, 'no listener left after it');
      await shot(page, 'node-remote-n6-asked-again');
    });
    await ctx.close();
  }

  // ── 9: a server restart while a command waits ───────────────────────────
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, restartOnPost: true });
    await step('a server restart while Ping waits: the page says it did not see how it went, never that it did not go out', async () => {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 20000 });
      const idle = await listeners(page);
      await tapWhenSettled(page, '[data-testid="node-remote-ping"]');
      await page.waitForFunction(() => /dropped while this page waited/.test(document.querySelector('[data-testid="node-remote-status"]').textContent),
        null, { timeout: 30000 });
      const [text, kind] = await statusText(page);
      assert(text === 'The connection to CoreScope dropped while this page waited, so it did not see how the command went. It may have gone out.',
        text + ' / ' + kind);
      assert(!/did not go out/.test(text), text);
      assert(rec.posts.length === 1, rec.posts.length + ' posts: nothing is resent');
      assert(rec.sockets.length >= 2, 'the page opened the live feed again (' + rec.sockets.length + ')');
      assert(await page.$eval('[data-testid="node-remote-ping"]', (b) => !b.disabled), 'Ping can be tapped again');
      assert(await listeners(page) === idle, 'no listener left after it');
      await shot(page, 'node-remote-restart-unknown');
    });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => {
  console.error('test crashed: ' + (e && e.stack || e));
  process.exit(1);
});
