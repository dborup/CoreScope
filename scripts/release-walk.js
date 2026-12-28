#!/usr/bin/env node
'use strict';
/* release-walk.js — walk every page before a release (#1726).
 *
 *   node scripts/release-walk.js [--root DIR] [--base URL] [--out DIR]
 *                                [--port N] [--only on|off] [--pages RE]
 *
 * Without --base it starts its own stacks from --root (default: this
 * repo): the fixture (test-fixtures/e2e-fixture.db, prepared as CI does) in
 * a temp dir, the real ingestor on a fake MQTT broker (it migrates and owns
 * every write), then two servers, one with every optional feature the
 * fixture can show switched on, one with every optional feature off.
 * --root may be an exported release tree (git archive vX | tar -x) with its
 * binaries built in it, so the same walk runs on a release candidate or an
 * older tag. With --base it walks a server that is already running (the
 * "on" walk only; the server's own config decides what is on). HTTP
 * redirects may change the URL but must stay on the selected hostname.
 *
 * Each walk runs at 375x560 (touch, isMobile) and 1280x800 (mouse), light
 * and dark, each in a cold browser context: Home as a new visitor, then the
 * pages in the order a visitor reaches them, opened by taps on the bottom
 * nav (phone) or clicks on the top nav (desktop), the Analytics tabs by
 * their tab buttons and the details by a row of their lists; then every
 * address of the tour once more as a cold reload of the deep link. After
 * each step the page is checked for: a console error or uncaught
 * exception, a failed or >= 400 request to the server, sideways scroll,
 * clipped text, "undefined" / "NaN" / "null" in the text, a spinner or
 * "Loading" still there 10 s after the step began, a control under 40 px
 * (phone only) and Danish UI words in the English UI. The "off" walk also
 * fails a step for a request to the endpoint of a feature that is off.
 *
 * Output in --out (default ./release-walk-out): results.json, report.md (one
 * row per page, size and theme, then the faults grouped by kind) and a
 * screenshot per failing step under shots/. Exit code 0 even with faults:
 * the report is the result. If the first page is not the app there is no
 * walk, and the command exits nonzero.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SIZES = [
  { name: '375x560', viewport: { width: 375, height: 560 }, phone: true },
  { name: '1280x800', viewport: { width: 1280, height: 800 }, phone: false },
];
const THEMES = ['light', 'dark'];
const SETTLE_QUIET_MS = 1200;
const SPINNER_MS = 10000;
const MIN_TAP_PX = 40;
const SKIP = Symbol('skip');
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

const ANALYTICS_TABS = ['overview', 'rf', 'topology', 'channels', 'hashsizes', 'collisions', 'subpaths', 'nodes',
  'my-repeaters', 'repeater-metrics', 'requests', 'distance', 'propagation', 'neighbor-graph', 'rf-health',
  'clock-health', 'roles', 'growth', 'advert-intervals', 'scopes', 'foreign-traffic', 'wardriving', 'areas',
  'hardware', 'power', 'owners', 'dagi-areas', 'prefix-tool'];

// Endpoints of the optional features. The "off" walk fails a step that asks
// one of them. A feature's config probe (/api/account/config,
// /api/config/dagi, ...) is how a page learns that the feature is off, so
// it is not counted.
const FEATURE_ENDPOINTS = [
  { feature: 'accounts', re: /^\/api\/account\/(?!config$)/ },
  { feature: 'dagi', re: /^\/api\/analytics\/dagi-/ },
  { feature: 'channelProposals', re: /^\/api\/channel-proposals\/(?!config$)/ },
  { feature: 'antennaClaims', re: /^\/api\/antenna-claims\/(?!config$)/ },
  { feature: 'repeaterRequestStats', re: /^\/api\/(nodes\/[0-9a-f]+\/requests|analytics\/requests)$/ },
  { feature: 'gateway', re: /^\/api\/gateway/ },
  { feature: 'automaticSenders', re: /^\/api\/analytics\/automatic-senders/ },
  { feature: 'moments', re: /^\/api\/moments/ },
  { feature: 'share', re: /\/card\.png$/ },
  { feature: 'privacy', re: /^\/api\/privacy/ },
];

// Words of a Danish UI string; the English UI has none of them, place and
// node names rarely do. A hit is reported, not proven.
const DANISH_RE = /(^|[^\p{L}])(ikke|eller|også|Annuller|Søg|Indstillinger|Tilbage|Næste|Hjælp|Opdater|sekunder|minutter|Indlæser|Vis alle|Luk)(?=$|[^\p{L}])/u;

// ── pure helpers (test-release-walk.js) ─────────────────────────────────

function featureOf(urlPath) {
  for (const f of FEATURE_ENDPOINTS) if (f.re.test(urlPath)) return f.feature;
  return null;
}

// summarize groups the faults of every step by kind and message, so one
// fault seen on 40 pages is one entry with 40 places.
function summarize(steps) {
  const groups = new Map();
  for (const s of steps) {
    for (const f of s.faults) {
      const key = f.kind + '\u0000' + f.detail;
      let g = groups.get(key);
      if (!g) { g = { kind: f.kind, detail: f.detail, places: [], shot: null }; groups.set(key, g); }
      if (!g.shot && s.shot) g.shot = s.shot;
      g.places.push(s.walk + ' ' + s.size + ' ' + s.theme + ' ' + s.page + (s.mode === 'reload' ? ' (reload)' : ''));
    }
  }
  return Array.from(groups.values()).sort((a, b) => b.places.length - a.places.length || a.kind.localeCompare(b.kind));
}

// table returns one markdown row per walk, page, size and theme: "pass" or
// the kinds of fault, tour and reload together.
function table(steps) {
  const rows = new Map();
  for (const s of steps) {
    const key = [s.walk, s.page, s.size, s.theme].join('|');
    let r = rows.get(key);
    if (!r) { r = { walk: s.walk, page: s.page, size: s.size, theme: s.theme, kinds: new Set() }; rows.set(key, r); }
    s.faults.forEach((f) => r.kinds.add(f.kind));
  }
  const cell = (v) => String(v).replace(/\|/g, '\\|');
  const lines = ['| Walk | Page | Size | Theme | Result |', '|---|---|---|---|---|'];
  for (const r of rows.values()) {
    lines.push('| ' + [r.walk, r.page, r.size, r.theme, r.kinds.size ? Array.from(r.kinds).sort().join(', ') : 'pass'].map(cell).join(' | ') + ' |');
  }
  return lines.join('\n');
}

// ── in-page checks ──────────────────────────────────────────────────────

/* Runs in the page. Returns [{kind, detail}]. */
function pageChecks(opts) {
  const out = [];
  const vw = window.innerWidth;
  const de = document.documentElement;
  if (de.scrollWidth > vw + 1) out.push({ kind: 'sideways-scroll', detail: 'page is ' + de.scrollWidth + ' px wide at ' + vw });
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    // 2 px or less is the screen-reader-only pattern; off the page is a
    // skip link waiting for focus.
    if (r.width <= 2 || r.height <= 2 || r.right <= 0 || r.bottom <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  const describe = (el, withText) => {
    let d = el.tagName.toLowerCase();
    if (el.id) d += '#' + el.id;
    else if (el.classList.length) d += '.' + Array.from(el.classList).slice(0, 2).join('.');
    if (withText === false) return d;
    const t = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30);
    return t ? d + ' "' + t + '"' : d;
  };
  // Text: undefined/NaN/null, Danish words, "Loading".
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const bad = new Set(), danish = new Set();
  let loading = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n.nodeValue;
    if (!t || !t.trim()) continue;
    const el = n.parentElement;
    if (!el || el.closest('script,style,noscript,textarea,code,pre,template,[hidden],[aria-hidden="true"]')) continue;
    if (!visible(el)) continue;
    const m = t.match(/(^|[^\w-])(undefined|NaN|null)(?![\w-])/);
    if (m) bad.add(describe(el) + ': ' + t.trim().slice(0, 60));
    if (opts.danishRe && new RegExp(opts.danishRe, 'u').test(t)) danish.add(t.trim().slice(0, 60));
    if (/^\s*Loading/.test(t)) loading = loading || describe(el);
  }
  bad.forEach((b) => out.push({ kind: 'bad-text', detail: b }));
  danish.forEach((d) => out.push({ kind: 'language', detail: d }));
  const spinner = Array.from(document.querySelectorAll('.spinner,[aria-busy="true"],[class*="-loading"],.loading')).find(visible);
  if (opts.spinners && (spinner || loading)) out.push({ kind: 'spinner-10s', detail: spinner ? describe(spinner) : loading });
  // Clipped text: an element with its own text that hides what does not fit,
  // without an ellipsis to say so.
  for (const el of document.querySelectorAll('body *')) {
    if (!Array.from(el.childNodes).some((c) => c.nodeType === 3 && c.nodeValue.trim())) continue;
    if (el.scrollWidth <= el.clientWidth + 2 || el.clientWidth === 0) continue;
    const cs = getComputedStyle(el);
    if (cs.overflowX === 'visible' || cs.textOverflow === 'ellipsis' || el.closest('.leaflet-container,svg')) continue;
    if (cs.overflowX === 'auto' || cs.overflowX === 'scroll') continue;
    if (!visible(el)) continue;
    out.push({ kind: 'clipped-text', detail: describe(el) });
  }
  // Controls a finger must hit, phone only.
  if (opts.phone) {
    const small = [];
    for (const el of document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=tab]')) {
      if (!visible(el) || el.disabled) continue;
      if (el.closest('.leaflet-control-attribution,.leaflet-marker-pane,svg')) continue;
      const cs = getComputedStyle(el);
      // A link in running text is read, not aimed at.
      if (el.tagName === 'A' && cs.display === 'inline' && el.parentElement && el.parentElement.textContent.trim().length > el.textContent.trim().length + 3) continue;
      const box = (el.tagName === 'INPUT' && /checkbox|radio/.test(el.type) && el.closest('label')) ? el.closest('label') : el;
      const r = box.getBoundingClientRect();
      // Grouped by control, not by label: a path of 12 hop links is one fault.
      if (r.height < opts.minTap) small.push(describe(el, false) + ' (' + Math.round(r.height) + ' px high)');
    }
    small.forEach((s) => out.push({ kind: 'small-control', detail: s }));
  }
  return out;
}

// ── walking ─────────────────────────────────────────────────────────────

function argv() {
  const a = { root: path.resolve(__dirname, '..'), out: path.resolve('release-walk-out'), port: 17900, only: null, pages: null, base: null };
  const v = process.argv.slice(2);
  for (let i = 0; i < v.length; i++) {
    const k = v[i].replace(/^--/, ''), val = v[i + 1];
    if (k === 'root') a.root = path.resolve(val);
    else if (k === 'out') a.out = path.resolve(val);
    else if (k === 'port') a.port = Number(val);
    else if (k === 'only') a.only = val;
    else if (k === 'pages') a.pages = new RegExp(val);
    else if (k === 'base') a.base = val.replace(/\/$/, '');
    else { console.error('unknown option ' + v[i]); process.exit(2); }
    i++;
  }
  return a;
}

// tour returns the steps of one walk: {page, nav} where nav says how the
// visitor gets there.
function tour(ids) {
  const t = [
    { page: 'Home (new visitor)', nav: { goto: '#/home', fresh: true } },
    { page: 'Home (returning)', nav: { goto: '#/home', returning: true } },
    { page: 'Live', nav: { route: 'live' } },
    { page: 'Packets', nav: { route: 'packets' } },
    { page: 'Packet detail', nav: { row: '#pktBody tr[data-action="select-hash"], #pktBody tr[data-hash]', fallback: ids.packet && '#/packets/' + ids.packet } },
    { page: 'Map', nav: { route: 'map' } },
    { page: 'Channels', nav: { route: 'channels' } },
    { page: 'Nodes', nav: { route: 'nodes' } },
    { page: 'Node detail', nav: { goto: ids.node && '#/nodes/' + ids.node } },
    { page: 'Observers', nav: { route: 'observers' } },
    { page: 'Observer detail', nav: { goto: ids.observer && '#/observers/' + encodeURIComponent(ids.observer) } },
    { page: 'Analytics', nav: { route: 'analytics' } },
  ];
  for (const tab of ANALYTICS_TABS) t.push({ page: 'Analytics: ' + tab, nav: { tab, goto: '#/analytics?tab=' + tab } });
  t.push(
    { page: 'Compare', nav: { goto: '#/compare' } },
    { page: 'Tools', nav: { route: 'tools' } },
    { page: 'Regions', nav: { route: 'regions' } },
    { page: 'Perf', nav: { route: 'perf' } },
    { page: 'Privacy', nav: { goto: '#/privacy' } },
    { page: 'Account (signed out)', nav: { goto: '#/account' } },
    { page: 'Customizer', nav: { customizer: true } },
  );
  if (ids.signedIn) t.push({ page: 'Account (signed in)', nav: { goto: '#/account', signIn: true } });
  for (const [label, p] of ids.shares) t.push({ page: 'Share: ' + label, nav: { share: p } });
  // A detail the server has no row for is left out, not failed.
  return t.filter((s) => !('goto' in s.nav) || s.nav.goto || s.nav.tab);
}

async function settle(page, startedAt, inflight) {
  // Quiet: no request to the server in flight for SETTLE_QUIET_MS, or the
  // spinner budget is spent.
  let quietSince = Date.now();
  while (Date.now() - startedAt < SPINNER_MS) {
    if (inflight.size) quietSince = Date.now();
    else if (Date.now() - quietSince >= SETTLE_QUIET_MS) break;
    await page.waitForTimeout(150);
  }
}

async function openNav(page, route, phone) {
  if (phone) {
    const tab = page.locator('.bottom-nav-tab[data-route="' + route + '"]');
    if (await tab.isVisible().catch(() => false)) { await tab.tap(); return; }
    await page.locator('.bottom-nav-tab[data-route="more"]').tap();
    await page.locator('.bottom-nav-sheet-item[data-route="' + route + '"]').tap({ timeout: 5000 });
    return;
  }
  // Live hides the top nav until the mouse comes near it (#62).
  await page.mouse.move(400, 5);
  await page.waitForTimeout(300);
  const inline = page.locator('.nav-links a[data-route="' + route + '"]');
  if (await inline.isVisible().catch(() => false)) { await inline.click(); return; }
  await page.click('#navMoreBtn');
  await page.click('#navMoreMenu a[href="#/' + route + '"]', { timeout: 5000 });
}

async function walkCombo(browser, base, w, size, theme, steps, results, outDir, args, signIn) {
  const ctx = await browser.newContext({ viewport: size.viewport, hasTouch: size.phone, isMobile: size.phone });
  await ctx.addInitScript((t) => {
    try {
      if (!sessionStorage.getItem('walk-init')) {
        sessionStorage.setItem('walk-init', '1');
        localStorage.setItem('meshcore-theme', t);
      }
    } catch (_) { /* about:blank has no storage */ }
  }, theme);
  const page = await ctx.newPage();
  await watchRedirects(page, base);
  let log = [];
  const inflight = new Set();
  const origin = new URL(base).origin;
  page.on('console', (m) => { if (m.type() === 'error') log.push({ kind: 'console-error', detail: m.text().slice(0, 160) }); });
  page.on('pageerror', (e) => log.push({ kind: 'console-error', detail: 'uncaught: ' + String(e.message).slice(0, 160) }));
  page.on('request', (r) => { if (r.url().startsWith(origin)) inflight.add(r); });
  page.on('requestfinished', (r) => inflight.delete(r));
  page.on('requestfailed', (r) => {
    inflight.delete(r);
    if (!r.url().startsWith(origin)) return;
    const err = r.failure() ? r.failure().errorText : '';
    if (/ERR_ABORTED/.test(err)) return; // the page cancelled it
    log.push({ kind: 'failed-request', detail: new URL(r.url()).pathname + ' ' + err });
  });
  page.on('response', (r) => {
    if (!r.url().startsWith(origin) || r.status() < 400) return;
    log.push({ kind: 'failed-request', detail: r.request().method() + ' ' + new URL(r.url()).pathname + ' ' + r.status() });
  });
  page.on('request', (r) => {
    if (w.name !== 'off' || !r.url().startsWith(origin)) return;
    const f = featureOf(new URL(r.url()).pathname);
    if (f) log.push({ kind: 'off-feature-request', detail: f + ': ' + new URL(r.url()).pathname });
  });

  const visited = [];
  const run = async (s, mode, fn) => {
    log = [];
    const startedAt = Date.now();
    let navError = null;
    try {
      if (await fn() === SKIP) return false;
    } catch (e) { navError = String(e.message).split('\n')[0].slice(0, 160); }
    await settle(page, startedAt, inflight);
    let faults = [];
    if (navError) faults.push({ kind: 'navigation', detail: navError });
    else {
      // A spinner only counts once SPINNER_MS have passed since the step began.
      let checks = await page.evaluate(pageChecks, { phone: size.phone, minTap: MIN_TAP_PX, danishRe: DANISH_RE.source, spinners: false }).catch((e) => [{ kind: 'navigation', detail: 'check failed: ' + e.message.slice(0, 100) }]);
      const spin = await page.evaluate(() => !!document.querySelector('.spinner,[aria-busy="true"],[class*="-loading"],.loading') || /(^|\n)\s*Loading/.test(document.body.innerText)).catch(() => false);
      if (spin) {
        const left = SPINNER_MS - (Date.now() - startedAt);
        if (left > 0) await page.waitForTimeout(left);
        const again = await page.evaluate(pageChecks, { phone: false, minTap: 0, danishRe: null, spinners: true }).catch(() => []);
        checks = checks.concat(again.filter((c) => c.kind === 'spinner-10s'));
      }
      faults = checks;
    }
    faults = faults.concat(log);
    // One fault per kind and detail per step.
    const seen = new Set();
    faults = faults.filter((f) => { const k = f.kind + f.detail; if (seen.has(k)) return false; seen.add(k); return true; });
    const rec = { walk: w.name, size: size.name, theme, page: s.page, mode, url: page.url().replace(origin, ''), faults };
    if (faults.some((f) => f.kind !== 'small-control' && f.kind !== 'language')) {
      rec.shot = path.join('shots', [w.name, size.name, theme, mode, s.page].join('-').replace(/[^\w.-]+/g, '_') + '.png');
      await page.screenshot({ path: path.join(outDir, rec.shot) }).catch(() => { rec.shot = null; });
    }
    results.push(rec);
    process.stdout.write((faults.length ? 'x' : '.'));
    return true;
  };

  for (const s of steps) {
    if (args.pages && !args.pages.test(s.page)) continue;
    const n = s.nav;
    const walked = await run(s, 'tour', async () => {
      if (n.signIn) await signIn(page);
      if (n.fresh) { await page.goto(base + '/' + n.goto, { waitUntil: 'domcontentloaded' }); return; }
      if (n.returning) {
        await page.evaluate(() => localStorage.setItem('meshcore-user-level', 'experienced'));
        await page.goto(base + '/' + n.goto, { waitUntil: 'domcontentloaded' });
        return;
      }
      if (n.share) { await page.goto(base + n.share, { waitUntil: 'domcontentloaded' }); return; }
      if (!page.url().startsWith(origin) || page.url().includes('/p?')) await page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
      if (n.route) { await openNav(page, n.route, size.phone); await page.waitForFunction((r) => location.hash.startsWith('#/' + r), n.route, { timeout: 10000 }); return; }
      if (n.tab) {
        if (!page.url().includes('#/analytics')) await openNav(page, 'analytics', size.phone);
        const btn = page.locator('.tab-btn[data-tab="' + n.tab + '"]');
        // The tab strip is drawn with the page: wait for it, not the tab.
        await page.locator('.tab-btn[data-tab="overview"]').waitFor({ state: 'attached', timeout: 10000 });
        // A tab of a feature that is off is hidden (the off walk) or not in
        // this build (an older release): nothing to walk.
        if (!(await btn.count()) || (w.name === 'off' && !(await btn.isVisible()))) return SKIP;
        if (!(await btn.isVisible())) throw new Error('tab button ' + n.tab + ' is not shown');
        if (size.phone) await btn.tap(); else await btn.click();
        return;
      }
      if (n.row) {
        const row = page.locator(n.row).first();
        try {
          await row.waitFor({ timeout: 10000 });
          if (size.phone) await row.tap(); else await row.click();
        } catch (e) {
          if (!n.fallback) throw e;
          await page.goto(base + '/' + n.fallback, { waitUntil: 'domcontentloaded' });
        }
        return;
      }
      if (n.customizer) {
        const btn = page.locator('#customizeToggle, [data-action="customize"], button[aria-label*="ustomi"]').first();
        if (await btn.isVisible().catch(() => false)) { if (size.phone) await btn.tap(); else await btn.click(); return; }
        if (size.phone) {
          await page.locator('.bottom-nav-tab[data-route="more"]').tap();
          await page.locator('.bottom-nav-sheet-item', { hasText: /ustomi/ }).first().tap({ timeout: 5000 });
          return;
        }
        throw new Error('no Customizer button found');
      }
      await page.goto(base + '/' + n.goto, { waitUntil: 'domcontentloaded' });
    });
    if (walked && !n.customizer && !n.fresh && !n.returning) visited.push({ s, url: page.url() });
  }
  // Reload every deep link the tour reached, cold.
  for (const v of visited) {
    await run(v.s, 'reload', async () => {
      await page.goto('about:blank');
      await page.goto(v.url, { waitUntil: 'domcontentloaded' });
    });
  }
  await ctx.close();
}

// ── stacks ──────────────────────────────────────────────────────────────

function onConfig(base, apiKey) {
  return {
    apiKey,
    branding: { publicBaseUrl: base },
    accounts: { enabled: true, companionSignIn: { enabled: true }, passkeys: { enabled: true } },
    antennaClaims: { enabled: true, detailsEnabled: true },
    channelProposals: { enabled: true },
    automaticSenders: { enabled: true },
    share: { nodes: { enabled: true }, packets: { enabled: true }, areas: { enabled: true }, growth: { enabled: true } },
    nodes: { recommendedAdverts: { enabled: true, zeroHopIntervalMinutes: 0, floodIntervalHours: 12 } },
    live: { seasonal: { enabled: true, santa: { enabled: true }, snow: { enabled: true } } },
    moments: { enabled: true },
    privacy: { enabled: true },
    clientRxCoverage: { enabled: true },
    areas: { CPH: { label: 'Copenhagen', latMin: 55.5, latMax: 55.9, lonMin: 12.2, lonMax: 12.8 } },
  };
}

function offConfig(apiKey) {
  return {
    apiKey,
    dagi: { enabled: false },
    estimatedPositions: { enabled: false },
    repeaterRequestStats: { enabled: false },
    exitNodeHint: { enabled: false },
    scopeCheck: { publicList: false },
  };
}

async function startStacks(args, tmp) {
  const { startFakeBroker, createProcesses, waitFor } = require(path.join(args.root, 'tests', 'e2e-real-stack'));
  const bin = (n) => path.join(args.root, 'corescope-' + n);
  const db = path.join(tmp, 'meshcore.db');
  fs.copyFileSync(path.join(args.root, 'test-fixtures', 'e2e-fixture.db'), db);
  const prep = path.join(args.root, 'scripts', 'prepare-e2e-fixture.sh');
  if (fs.existsSync(prep)) execFileSync('bash', [prep, db], { cwd: args.root, env: { ...process.env, CORESCOPE_MIGRATE_BIN: bin('migrate') }, stdio: 'ignore' });
  else { execFileSync('bash', [path.join(args.root, 'tools', 'freshen-fixture.sh'), db], { stdio: 'ignore' }); execFileSync(bin('migrate'), ['-db', db], { stdio: 'ignore' }); }
  const procs = createProcesses(tmp);
  const broker = await startFakeBroker();
  const apiKey = 'walk-' + Math.random().toString(16).slice(2);
  const on = 'http://localhost:' + args.port, off = 'http://localhost:' + (args.port + 1);
  const ingCfg = path.join(tmp, 'ingestor.json');
  fs.writeFileSync(ingCfg, JSON.stringify(Object.assign({ dbPath: db, mqttSources: [{ name: 'walk', broker: 'mqtt://127.0.0.1:' + broker.port, topics: ['meshcore/#'], connectTimeoutSec: 5 }] }, onConfig(on, apiKey))));
  const ing = procs.start('ingestor', bin('ingestor'), ['-config', ingCfg]);
  await waitFor('ingestor subscribed', () => { if (ing.exitCode !== null) throw new Error('ingestor exited: ' + ing.logFile); return procs.logHas(ing, /subscribed/); }, 60000);
  // One account, signed in by a companion signature (#1170).
  const crypto = require('crypto');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pk = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const sql = (s) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, s], { encoding: 'utf8' });
  const now = Date.now(), iso = new Date().toISOString();
  sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${pk}', 'Walk Companion', 'companion', '${iso}', '${iso}', 1)`);
  const aid = crypto.randomBytes(16).toString('hex'), iid = crypto.randomBytes(16).toString('hex');
  sql(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES ('${aid}', ${now}, ${now})`);
  sql(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES ('${iid}', '${aid}', '${pk}', ${now})`);
  const walks = [];
  const pub = path.join(args.root, 'public');
  for (const [name, url, cfg] of [['on', on, onConfig(on, apiKey)], ['off', off, offConfig(apiKey)]]) {
    if (args.only && args.only !== name) continue;
    const dir = path.join(tmp, 'server-' + name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
    const srv = procs.start('server-' + name, bin('server'), ['-port', url.split(':').pop(), '-db', db, '-public', pub, '-config-dir', dir]);
    await waitFor(name + ' server health', async () => { if (srv.exitCode !== null) throw new Error('server exited: ' + srv.logFile); return (await fetch(url + '/api/healthz')).ok; }, 90000);
    walks.push({ name, base: url, signer: name === 'on' ? { pk, privateKey } : null });
  }
  return { walks, stop: async () => { await procs.stopAll(); broker.close(); } };
}

function sameWalkHost(url, base) {
  const parsed = new URL(url, base);
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname === new URL(base).hostname;
}

const wrongHost = () => new Error('release-walk: redirect left the selected hostname (check --base)');

// Playwright routes only the first request in a redirect chain. Inspect
// Chromium's redirect response before following it instead, without changing
// the shared tile stub or the rules for regular E2E suites.
async function watchRedirects(page, base) {
  const cdp = await page.context().newCDPSession(page);
  let blocked = false;
  cdp.on('Fetch.requestPaused', ({ requestId, request, responseStatusCode, responseHeaders }) => {
    const location = REDIRECT_STATUS.has(responseStatusCode) && responseHeaders?.find(h => h.name.toLowerCase() === 'location');
    let reject = false;
    if (location) {
      try { reject = !sameWalkHost(new URL(location.value, request.url), base); }
      catch (_) { reject = true; }
    }
    if (reject) blocked = true;
    const method = reject ? 'Fetch.failRequest' : 'Fetch.continueRequest';
    const params = reject ? { requestId, errorReason: 'BlockedByClient' } : { requestId };
    cdp.send(method, params).catch(() => { /* Page may close with an intercepted request pending. */ });
  });
  await cdp.send('Fetch.enable', { patterns: [{ requestStage: 'Response' }] });
  return () => blocked;
}

// The three fixture-discovery GETs use Node rather than Chromium, so apply
// the same hostname check on each redirect before making the next request.
async function fetchWalk(base, pathname) {
  let url = new URL(base + pathname);
  for (let i = 0; i <= 20; i++) {
    const res = await fetch(url, { redirect: 'manual' });
    const location = REDIRECT_STATUS.has(res.status) && res.headers.get('location');
    if (!location) return res;
    await res.body?.cancel();
    url = new URL(location, url);
    if (!sameWalkHost(url, base)) throw wrongHost();
  }
  throw new Error('release-walk: too many redirects');
}

async function ids(base) {
  const j = async (p) => { try { const r = await fetchWalk(base, p); return r.ok ? r.json() : null; } catch (e) { return null; } };
  const nodes = await j('/api/nodes?limit=50');
  const list = nodes && (nodes.nodes || nodes);
  const rep = Array.isArray(list) ? (list.find((n) => n.role === 'repeater') || list[0]) : null;
  const obs = await j('/api/observers');
  const olist = obs && (obs.observers || obs);
  const pk = await j('/api/packets?limit=1');
  const plist = pk && (pk.packets || pk);
  const r = {
    node: rep ? rep.public_key : null,
    observer: Array.isArray(olist) && olist[0] ? olist[0].id : null,
    packet: Array.isArray(plist) && plist[0] ? plist[0].hash : null,
    shares: [],
  };
  if (r.node) r.shares.push(['node', '/p?node=' + r.node]);
  if (r.packet) r.shares.push(['packet', '/p?packet=' + r.packet]);
  return r;
}

// Verify the browser really reached the application before recording any
// step. Keep the probe separate so the tour still starts cold in each context.
async function checkApp(browser, base) {
  const page = await browser.newPage();
  try {
    const blocked = await watchRedirects(page, base);
    let response;
    try { response = await page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' }); }
    catch (e) { if (blocked()) throw wrongHost(); throw e; }
    if (response && !sameWalkHost(page.url(), base)) throw wrongHost();
    if (!response || !response.ok() || !(await page.locator('.top-nav, [data-bottom-nav]').count())) {
      throw new Error('release-walk: the first page is not the CoreScope app (check --base and app navigation)');
    }
  } finally {
    await page.close();
  }
}

async function main() {
  const args = argv();
  fs.mkdirSync(path.join(args.out, 'shots'), { recursive: true });
  const playwright = require(path.join(args.root, 'node_modules', 'playwright'));
  const { chromium } = playwright;
  const { installOffsiteStub } = require(path.resolve(__dirname, '..', 'tests', 'e2e-offsite-stub'));
  installOffsiteStub({ base: args.base }, playwright);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-walk-'));
  let stacks = { walks: [{ name: 'on', base: args.base, signer: null }], stop: async () => {} };
  if (!args.base) stacks = await startStacks(args, tmp);
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  const results = [];
  try {
    for (const w of stacks.walks) {
      await checkApp(browser, w.base);
      const found = await ids(w.base);
      found.signedIn = !!w.signer;
      if (w.name === 'off') found.shares = found.shares.map(([l, p]) => [l + ' (off)', p]);
      const steps = tour(found);
      const signIn = async (page) => {
        const crypto = require('crypto');
        const api = (m, u, b) => page.evaluate(async ([m, u, b]) => {
          const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
          return { status: r.status, body: await r.json().catch(() => null) };
        }, [m, u, b]);
        const ch = await api('POST', '/account/login/challenge', {});
        if (ch.status !== 200) throw new Error('sign-in challenge ' + ch.status);
        const sig = crypto.sign(null, Buffer.from(ch.body.challenge, 'ascii'), w.signer.privateKey).toString('hex');
        const s = await api('POST', '/account/login/signed', { challengeId: ch.body.challengeId, pubkey: w.signer.pk, signature: sig });
        if (s.status !== 200) throw new Error('sign-in ' + s.status);
        await page.goto(w.base + '/#/account', { waitUntil: 'domcontentloaded' });
      };
      const combos = [];
      for (const size of SIZES) for (const theme of THEMES) combos.push(walkCombo(browser, w.base, w, size, theme, steps, results, args.out, args, signIn));
      await Promise.all(combos);
    }
  } finally {
    await browser.close();
    await stacks.stop();
  }
  const groups = summarize(results);
  fs.writeFileSync(path.join(args.out, 'results.json'), JSON.stringify({ results, groups }, null, 2));
  const md = ['# Release walk', '', 'Root: ' + path.basename(args.root), '', '## Pages', '', table(results), '', '## Faults', ''];
  for (const g of groups) {
    md.push('- **' + g.kind + '** ' + g.detail + ' — ' + g.places.length + ' place(s), e.g. ' + g.places.slice(0, 3).join('; ') + (g.shot ? ' — ' + g.shot : ''));
  }
  fs.writeFileSync(path.join(args.out, 'report.md'), md.join('\n') + '\n');
  console.log('\n' + results.length + ' steps, ' + groups.length + ' distinct faults. Report: ' + path.join(args.out, 'report.md'));
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });

module.exports = { featureOf, summarize, table, pageChecks, tour, checkApp, ANALYTICS_TABS, FEATURE_ENDPOINTS };
