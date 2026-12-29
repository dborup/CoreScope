#!/usr/bin/env node
/* #1845 — E2E: every page under Tools has the same header distances.
 *
 * The Badges page (#1834) set them: 8 px between the heading and the help
 * text under it, 16 px between that header block and the next block. The
 * shared rule is .tools-header in public/style.css. This suite measures, in
 * a real browser, on every page opened from the Tools menu:
 *   the Tools menu, New Nodes, Node Changes, Network Digest, Position Gaps,
 *   GPS Sanity, Observer Neighbors, Antenna Claims, Node Owners (accounts on:
 *   the key form, then after Unlock the Links, Summary and Scout updates
 *   views), Path Inspector (with a long candidate table), Trace Viewer (a
 *   real packet of the fixture) and Badges;
 * at 375x560 and 768x1024 (touch, bottom nav shown) and 1280x800 (mouse):
 *   1. the heading's bottom to the help text's top is 8 px (a page with no
 *      help text: the heading to the next block is 16 px);
 *   2. the help text's bottom to the top of the next block with a box is
 *      16 px;
 *   3. nothing scrolls sideways;
 *   4. at full scroll the page's last element ends above the bottom nav
 *      (the window's bottom on a computer) and is hit there by itself.
 * Ping Scores (#/ping-scores) is linked from Tools but is not a Tools page:
 * it is left out on purpose (see the PR).
 *
 * The Node Owners admin answers, /api/paths/inspect and
 * /api/analytics/node-badges come from Playwright in the server's shapes;
 * everything else is the real server. Nothing is written anywhere.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-tools-spacing-1845-e2e.js
 * Screenshots go to $SHOT_DIR when set.
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOT_DIR = process.env.SHOT_DIR || '';
const ADMIN_KEY = 'e2e-admin-key-strong-enough-1845';
const UNDER_HEADING = 8;
const UNDER_BLOCK = 16;
const TOL = 0.5;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.message || e).split('\n').slice(0, 12).join('\n     ')); }
}
const pathOf = (u) => new URL(String(u)).pathname;
const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

// /api/paths/inspect in the shape of cmd/server/path_inspect.go: enough
// candidates that the table runs past the bottom nav on a phone.
function inspectAnswer() {
  const candidates = [];
  for (let i = 0; i < 24; i++) {
    candidates.push({ path: ['aa' + i, 'bb' + i], names: ['Hill ' + i, 'Ridge ' + i], score: 0.9 - i / 100, speculative: i % 5 === 4,
      evidence: { perHop: [{ prefix: 'aa', candidatesConsidered: 3, chosen: 'aa' + i, edgeWeight: 0.5 }] } });
  }
  return { candidates, input: { prefixes: ['aa', 'bb'], hops: 2 }, stats: { beamWidth: 20, expansionsRun: 40, elapsedMs: 3 } };
}
// /api/analytics/node-badges in the shape test-badges-page-1834-e2e.js uses.
function badgesAnswer(keys) {
  const VEJLE = { layer: 'kommune', param: 'kommune', code: '0630', name: 'Vejle' };
  return {
    linksBuiltAt: '2026-12-25T05:00:00Z', trafficBuiltAt: '2026-12-25T05:00:00Z', areasAt: '2026-12-25T05:01:00Z',
    rules: { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2, hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3 },
    nodes: keys.map((k, i) => ({ pubkey: k, badges: [{ kind: 'busiest', area: VEJLE, passedOn: 100 + i }, { kind: 'hub', area: VEJLE, score: 0.2 }] })),
  };
}
// /api/admin/owner-analytics in the shape of cmd/server/owner_analytics_admin.go.
function summaryAnswer() {
  const now = Date.now();
  const K = (c) => c.repeat(64);
  const recentChanges = [];
  for (let i = 0; i < 12; i++) {
    recentChanges.push({ kind: 'linked', at: now - i * 600e3, id: String(i).padStart(32, '0'), pubkey: K('2'), nodeName: 'Ridge ' + i,
      accountId: String(200 + i).padStart(32, '0'), displayName: 'Owner ' + i, tier: 'verified', method: 'manual' });
  }
  return { enabled: true, totals: { owners: 7, linkedNodes: 6, links: 10, publicOwners: 5, publicLinks: 6 },
    openObjections: { count: 0, rows: [] }, pendingPhotos: { count: 0, nodes: 0, rows: [] }, recentChanges, generatedAt: new Date(now).toISOString() };
}

// GET /api/admin/gateway/update in the server's shape. The real server refuses
// the made-up key, and the page then draws the key form again in place of the
// Scout updates view.
function updatesAnswer() {
  const now = Math.floor(Date.now() / 1000);
  const scout = (id, name, more) => Object.assign({ id: id.repeat(32), name, source: 'devauth', state: 'on', update: true, model: 'Heltec V3',
    firmwareVersion: 'scout-1.4.0 (b120)', at: now - 20, heardAt: now - 5, askable: true }, more);
  return { ready: true, enabled: true, now, perScoutHours: 6, confirmMinutes: 12, noNewVersionMinutes: 30,
    scouts: [scout('A1', 'Hill'), scout('B2', 'Valley', { state: 'off', update: false, askable: false, blocked: 'observer_no_update' })],
    log: [{ id: 'e5'.repeat(16), createdAt: now - 9000, askedBy: 'operator', observer: 'B2'.repeat(32), name: 'Valley', source: 'devauth', status: 'started',
      publishedAt: now - 9000, resultAt: now - 8990, startedAt: now - 8990, outcome: 'updated', outcomeAt: now - 8000,
      firmwareBefore: 'scout-1.3.0 (b110)', firmwareAfter: 'scout-1.4.0 (b120)', heardAt: now - 60 }] };
}

// Reads the header of the page whose root matches rootSel: the distances
// under the heading and under the block, whether the page scrolls sideways
// and, at full scroll, the page's last element against the bottom nav.
function measure(rootSel) {
  const root = document.querySelector(rootSel);
  if (!root) return { error: 'no ' + rootSel };
  const h2 = root.querySelector('h2');
  if (!h2) return { error: 'no heading in ' + rootSel };
  // A closed <details> keeps its content's boxes: checkVisibility() says
  // whether the element is drawn at all.
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.width > 0 && el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true });
  };
  const sib = h2.nextElementSibling;
  const help = sib && sib.classList.contains('help-text') && shown(sib) ? sib : null;
  const last = help || h2;
  // The header block: the shared wrapper when there is one, else the
  // heading and its help text themselves.
  const block = h2.parentElement !== root && h2.parentElement.contains(last) ? h2.parentElement : null;
  let next = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n === last || last.contains(n) || (block && block.contains(n)) || n.contains(last)) continue;
    if (!(last.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
    if (n.closest('svg')) continue;
    if (shown(n)) { next = n; break; }
  }
  const hr = h2.getBoundingClientRect();
  const out = {
    hasHelp: !!help,
    underHeading: help ? help.getBoundingClientRect().top - hr.bottom : null,
    underBlock: next ? next.getBoundingClientRect().top - last.getBoundingClientRect().bottom : null,
    next: next ? next.tagName.toLowerCase() + (next.id ? '#' + next.id : '') + (next.className && typeof next.className === 'string' ? '.' + next.className.trim().split(/\s+/).join('.') : '') : null,
    sideways: document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth,
  };
  window.scrollTo(0, document.scrollingElement.scrollHeight);
  const nav = document.querySelector('.bottom-nav');
  const navShown = nav && getComputedStyle(nav).display !== 'none';
  const navTop = navShown ? nav.getBoundingClientRect().top : window.innerHeight;
  // The last element: the one whose visible part (inside any clipping
  // ancestor up to the root) ends lowest.
  let best = null, bestBottom = -Infinity;
  root.querySelectorAll('*').forEach((el) => {
    if (el.closest('svg') || !shown(el)) return;
    const r = el.getBoundingClientRect();
    let bottom = r.bottom;
    for (let a = el.parentElement; a && a !== root.parentElement; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.overflowY !== 'visible') bottom = Math.min(bottom, a.getBoundingClientRect().bottom);
    }
    if (bottom > r.top && bottom >= bestBottom) { best = el; bestBottom = bottom; }
  });
  if (best) {
    const r = best.getBoundingClientRect();
    const x = Math.min(Math.max(r.left + Math.min(12, r.width / 2), 1), window.innerWidth - 2);
    const y = Math.min(bestBottom, navTop) - Math.min(3, (bestBottom - r.top) / 2);
    const hit = document.elementFromPoint(x, y);
    out.lastEnd = bestBottom;
    out.navTop = navTop;
    out.lastHit = !!(hit && (hit === best || best.contains(hit)));
    out.lastName = best.tagName.toLowerCase() + (best.className && typeof best.className === 'string' ? '.' + best.className.trim().split(/\s+/)[0] : '') + ' "' + (best.textContent || '').trim().slice(0, 30) + '"';
  }
  window.scrollTo(0, 0);
  return out;
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1845 Tools pages: one set of header distances, against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=20')).json();
  const repKeys = (nodesResp.nodes || nodesResp).filter((n) => n && n.public_key && n.name).slice(0, 8).map((n) => n.public_key.toLowerCase());
  const pkts = await (await fetch(BASE + '/api/packets?limit=200')).json();
  const tracePkt = (pkts.packets || []).slice().sort((a, b) => (b.observation_count || 0) - (a.observation_count || 0))[0];
  if (!tracePkt) throw new Error('the fixture has no packet to trace');

  // ready: what must be on the page before it is measured.
  const PAGES = [
    { name: 'Tools menu', hash: '#/tools', root: '.tools-landing', ready: '.tools-card' },
    { name: 'New Nodes', hash: '#/tools/new-nodes', root: '.tools-landing', ready: '#new-nodes-table-wrap > *' },
    { name: 'Node Changes', hash: '#/tools/node-changes', root: '.tools-landing', ready: '#node-changes-table-wrap > *' },
    { name: 'Network Digest', hash: '#/tools/network-digest', root: '.network-digest-page', ready: '#network-digest-content > *, #network-digest-sections > *' },
    { name: 'Position Gaps', hash: '#/tools/position-gaps', root: '.tools-landing', ready: '#position-gaps-content > *' },
    { name: 'GPS Sanity', hash: '#/tools/gps-sanity', root: '.tools-landing', ready: '#gps-sanity-content > *' },
    { name: 'Observer Neighbors', hash: '#/tools/observer-neighbors', root: '.tools-landing', ready: '#obs-nb-table-wrap > *' },
    { name: 'Antenna Claims', hash: '#/tools/antenna-claims', root: '.ac-admin', ready: '#acAdminBody > *' },
    { name: 'Node Owners (key form)', hash: '#/tools/node-owners', root: '[data-testid="owners-admin"]', ready: '[data-testid="owners-admin-key"]' },
    { name: 'Node Owners (Links)', hash: '#/tools/node-owners?filter=active', root: '[data-testid="owners-admin"]', ready: '.ac-toolbar', unlock: true },
    { name: 'Node Owners (Summary)', click: '[data-testid="owners-admin-summary-tab"]', root: '[data-testid="owners-admin"]', ready: '[data-testid="owners-admin-summary"] > *' },
    { name: 'Node Owners (Scout updates)', click: '[data-testid="owners-admin-updates-tab"]', root: '[data-testid="owners-admin"]', ready: '[data-testid="owners-admin-updates-tab"][aria-pressed="true"]', then: '[data-testid="gw-update-scout"]' },
    { name: 'Path Inspector', hash: '#/tools/path-inspector?prefixes=aa,bb', root: '.path-inspector-page', ready: '.path-inspector-stats' },
    { name: 'Trace Viewer', hash: '#/tools/trace/' + tracePkt.hash, root: '.traces-page', ready: '#traceResults .trace-summary, #traceResults .trace-empty' },
    { name: 'Badges', hash: '#/tools/badges', root: '.badges-page', ready: '.badges-card' },
  ];
  const SIZES = [
    { name: '375x560', viewport: { width: 375, height: 560 }, touch: true },
    { name: '768x1024', viewport: { width: 768, height: 1024 }, touch: true },
    { name: '1280x800', viewport: { width: 1280, height: 800 }, touch: false },
  ];

  for (const size of SIZES) {
    const ctx = await browser.newContext({ viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch, serviceWorkers: 'block' });
    await ctx.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', 'light');
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
    });
    // Owner accounts on (the Node Owners page needs them, #1170).
    await ctx.route((u) => pathOf(u) === '/api/account/config', (r) => json(r, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 }));
    await ctx.route((u) => pathOf(u) === '/api/admin/account-links', (r) => json(r, { links: [] }));
    await ctx.route((u) => pathOf(u) === '/api/admin/owner-analytics', (r) => json(r, summaryAnswer()));
    await ctx.route((u) => pathOf(u) === '/api/admin/gateway/update', (r) => json(r, updatesAnswer()));
    await ctx.route((u) => pathOf(u) === '/api/paths/inspect', (r) => json(r, inspectAnswer()));
    await ctx.route((u) => pathOf(u) === '/api/analytics/node-badges', (r) => json(r, badgesAnswer(repKeys)));
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    let first = true;
    for (const p of PAGES) {
      await step(size.name + ' ' + p.name + ': ' + UNDER_HEADING + ' px under the heading, ' + UNDER_BLOCK + ' px under the block, no sideways scroll, the end clears the bottom nav', async () => {
        // The Node Owners views are opened with their buttons, as a user does.
        if (p.click) await page.click(p.click);
        else if (first) { await page.goto(BASE + '/' + p.hash, { waitUntil: 'domcontentloaded' }); first = false; }
        else await page.evaluate((h) => { location.hash = h; }, p.hash);
        if (p.unlock) {
          await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 15000 });
          await page.fill('[data-testid="owners-admin-key"]', ADMIN_KEY);
          await page.keyboard.press('Enter');
        }
        await page.waitForSelector(p.root + ' h2', { timeout: 15000 });
        await page.waitForSelector(p.ready, { timeout: 20000 });
        if (p.then) await page.waitForSelector(p.then, { timeout: 20000 });
        await page.evaluate(() => document.fonts && document.fonts.ready);
        await page.waitForTimeout(150);
        const m = await page.evaluate(measure, p.root);
        if (m.error) throw new Error(m.error);
        if (SHOT_DIR && /^(New Nodes|Path Inspector|Trace Viewer|Badges)$/.test(p.name)) {
          await page.screenshot({ path: path.join(SHOT_DIR, p.name.replace(/\s+/g, '-').toLowerCase() + '-' + size.name + '.png') });
        }
        const why = [];
        if (m.hasHelp) {
          if (Math.abs(m.underHeading - UNDER_HEADING) > TOL) why.push('heading to help text ' + m.underHeading.toFixed(1) + ' px, want ' + UNDER_HEADING);
        } else if (/Tools menu|Trace Viewer/.test(p.name) === false) {
          why.push('no help text under the heading');
        }
        if (m.underBlock === null) why.push('no block after the header');
        else if (Math.abs(m.underBlock - UNDER_BLOCK) > TOL) why.push((m.hasHelp ? 'help text' : 'heading') + ' to the next block (' + m.next + ') ' + m.underBlock.toFixed(1) + ' px, want ' + UNDER_BLOCK);
        if (m.sideways > 1) why.push('scrolls sideways by ' + m.sideways + ' px');
        if (!(m.lastEnd <= m.navTop + TOL)) why.push('last element ' + m.lastName + ' ends at ' + (m.lastEnd || 0).toFixed(1) + ', below the bottom nav at ' + (m.navTop || 0).toFixed(1));
        else if (!m.lastHit) why.push('last element ' + m.lastName + ' is not hit by itself at full scroll');
        if (why.length) throw new Error(why.join('; '));
      });
    }
    await step(size.name + ': no page error', async () => {
      if (errors.length) throw new Error(errors.join('\n'));
    });
    await ctx.close();
  }

  await browser.close();
  console.log('\n#1845 Tools spacing: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
