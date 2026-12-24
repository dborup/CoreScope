/**
 * E2E #1589: a late answer for a node that is no longer shown is dropped.
 *
 * The side pane (#nodesRight, renderDetail) and the full node page
 * (#nodeFullBody, loadFullNode) fill some sections after their own request:
 * paths, neighbours, clock skew and (full page, debug only) affinity. Node
 * A's answers looked their section up by id, so an answer that came after
 * the reader had moved on to node B filled B's section: B's name over A's
 * paths, until B's next redraw. Each step holds A's answers with a
 * Playwright route, moves on to B, waits until B is drawn, then lets A's
 * answers land. They carry a marker name. A watcher in the page records
 * whether B's view ever shows the marker (or A again) after that, so a
 * redraw of B that would hide it again cannot hide the bug.
 *
 *   side pane @1280x800:  paths, neighbours, clock skew held for A, then a
 *                         click on B (review I1 of PR #1572)
 *                         /health held for A, then a click on B
 *                         /api/nodes/A held while B is shown: B's name is
 *                         gone at once and the pane says "Loading…"
 *                         (review N2)
 *   full page @1280x800 and @375x560 (touch): paths, neighbours, clock skew
 *                         and the affinity debug panel held for A, then the
 *                         route goes to B
 *   full page @1280x800:  on a #/nodes/<prefix> route the node's own late
 *                         sections still fill (the check must not drop them)
 *
 * Usage:  BASE_URL=http://localhost:13581 node test-issue-1589-late-answers-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const COLD_MS = 30000;
const MARK = 'Late1589A';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function getJson(path) {
  const r = await fetch(BASE + path);
  if (!r.ok) throw new Error(path + ' → HTTP ' + r.status);
  return r.json();
}

// The answers node A gets once it is too late: A's real answers with every
// name replaced by MARK, so a section that shows one is plainly A's.
function lateAnswers(a, paths, neighbors) {
  return {
    paths: Object.assign({}, paths, {
      paths: paths.paths.map((p) => Object.assign({}, p, { hops: p.hops.map((h) => Object.assign({}, h, { name: MARK })) })),
    }),
    neighbors: Object.assign({}, neighbors, {
      neighbors: neighbors.neighbors.map((nb) => Object.assign({}, nb, { name: MARK, count: 50, ambiguous: false })),
    }),
    'clock-skew': {
      pubkey: a, severity: 'critical', recentMedianSkewSec: 86400 * 400, samples: [],
      recentHashEvidence: [{ hash: 'abcdef0123456789', observers: [{ observerName: MARK, skewSec: 1 }] }],
    },
    affinity: { edges: [{ nodeA: a, nodeB: 'ff', nodeBName: MARK, score: 1, weight: 1, observers: [] }] },
  };
}

// Hold the requests that `holds` match ([{ match(url), body }]) until
// release(); each is then answered with its body. done() resolves once all
// have been answered and the page has had time to draw them.
async function holdAnswers(page, holds) {
  let release;
  const gate = new Promise((r) => { release = r; });
  const pending = [], routes = [];
  for (const { match, body } of holds) {
    let answered;
    pending.push(new Promise((r) => { answered = r; }));
    const handler = async (route) => {
      await gate;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      answered();
    };
    routes.push([match, handler]);
    await page.route(match, handler);
  }
  return {
    release,
    done: async () => {
      await Promise.race([Promise.all(pending), new Promise((_, rej) => setTimeout(() => rej(new Error('held answers were never requested')), 10000))]);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 300))));
      for (const [match, handler] of routes) await page.unroute(match, handler);
    },
  };
}
const nodePath = (pathname) => ({ match: (url) => url.pathname === pathname });

// From now on, record whether the view `root` shows MARK or node `a` (its
// data-node or its name) at any moment, not only at the end.
function watchView(page, root, a, aName) {
  return page.evaluate(({ root, a, aName, MARK }) => {
    const seen = window.__seen1589 = [];
    const check = () => {
      const box = document.querySelector(root);
      if (!box) return;
      const name = box.querySelector('.node-detail-name');
      if (box.textContent.indexOf(MARK) >= 0) seen.push('marker in ' + ([...box.querySelectorAll('[id]')]
        .filter((el) => el.textContent.indexOf(MARK) >= 0 && ![...el.querySelectorAll('[id]')].some((c) => c.textContent.indexOf(MARK) >= 0))
        .map((el) => '#' + el.id).join(',') || root));
      if (box.getAttribute('data-node') === a) seen.push('data-node is A');
      if (name && name.textContent.indexOf(aName) === 0) seen.push('A\'s name');
    };
    check();
    const mo = new MutationObserver(check);
    mo.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-node', 'style'] });
    window.__stopWatch1589 = () => { mo.disconnect(); return [...new Set(seen)]; };
  }, { root, a, aName, MARK });
}
const stopWatch = (page) => page.evaluate(() => window.__stopWatch1589());

// The view's node, its name and whether its clock-skew section is shown.
function readView(page, root) {
  return page.evaluate((root) => {
    const box = document.querySelector(root);
    const skew = box && box.querySelector('#node-clock-skew');
    return {
      node: box && box.getAttribute('data-node'),
      name: ((box && box.querySelector('.node-detail-name')) || {}).textContent || null,
      skewShown: !!skew && skew.style.display !== 'none',
    };
  }, root);
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1589 late answers for another node are dropped, against ${BASE} ===\n`);
  const errors = [];

  // A fresh context per step: the page's api cache must not answer A's
  // requests before the step holds them.
  async function newPage(viewport, touch) {
    const ctx = await browser.newContext({ viewport, hasTouch: !!touch });
    // The affinity debug panel is one of the full page's late sections.
    await ctx.addInitScript(() => { try { localStorage.setItem('meshcore-affinity-debug', 'true'); } catch (e) { /* none */ } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page };
  }

  try {
    // A: a node with paths and neighbours (its late answers). B: another
    // named node with paths and no clock skew (a late skew answer for A
    // would show a section B does not have).
    const list = (await getJson('/api/nodes?limit=200')).nodes || [];
    let A = null, B = null, aPaths = null, aNeighbors = null;
    for (const n of list) {
      if (!n.name) continue;
      const k = encodeURIComponent(n.public_key);
      const p = await getJson(`/api/nodes/${k}/paths`);
      if (!p.paths || !p.paths.length) continue;
      if (!A) {
        const nb = await getJson(`/api/nodes/${k}/neighbors`);
        if (nb.neighbors && nb.neighbors.length) { A = n; aPaths = p; aNeighbors = nb; }
        continue;
      }
      if (n.name.indexOf(A.name) === 0 || A.name.indexOf(n.name) === 0) continue;
      const cs = await getJson(`/api/nodes/${k}/clock-skew`).catch(() => null);
      if (!cs || !cs.severity) { B = n; break; }
    }
    assert(A && B, 'no pair of nodes: A with paths and neighbours, B with paths and no clock skew');
    const a = A.public_key, b = B.public_key;
    const late = lateAnswers(a, aPaths, aNeighbors);
    const lateHolds = (keys) => keys.map((k) => (k === 'affinity'
      ? { match: (url) => url.pathname === '/api/debug/affinity' && url.searchParams.get('node') === a, body: late[k] }
      : Object.assign(nodePath(`/api/nodes/${a}/${k}`), { body: late[k] })));
    console.log(`  A = ${a.slice(0, 8)} "${A.name}", B = ${b.slice(0, 8)} "${B.name}"`);

    // ── Side pane @1280x800 ────────────────────────────────────────────
    const row = (k) => `#nodesBody tr[data-key="${k}"]`;
    async function sidePane() {
      const { ctx, page } = await newPage({ width: 1280, height: 800 });
      await page.goto(`${BASE}/#/nodes`, { waitUntil: 'load', timeout: COLD_MS });
      await page.waitForSelector(row(a), { timeout: COLD_MS });
      await page.waitForSelector(row(b), { timeout: COLD_MS });
      const shows = (name) => page.waitForFunction((name) => {
        const el = document.querySelector('#nodesRight .node-detail-name');
        return el && el.textContent.indexOf(name) === 0;
      }, name);
      return { ctx, page, shows };
    }

    await step('side pane@1280x800: A\'s late paths, neighbours and clock skew never fill B\'s pane (I1)', async () => {
      const { ctx, page, shows } = await sidePane();
      const held = await holdAnswers(page, lateHolds(['paths', 'neighbors', 'clock-skew']));
      await page.click(row(a));
      await shows(A.name);
      await page.click(row(b));
      await shows(B.name);
      await page.waitForFunction(() => {
        const el = document.querySelector('#pathsContent');
        return el && !/Loading paths/.test(el.textContent);
      });
      await watchView(page, '#nodesRight', a, A.name);
      held.release();
      await held.done();
      const seen = await stopWatch(page);
      const r = await readView(page, '#nodesRight');
      const info = JSON.stringify({ seen, r });
      assert(r.node === b && r.name.indexOf(B.name) === 0, 'the pane should show B: ' + info);
      assert(seen.length === 0, 'A\'s late answers must never show in B\'s pane: ' + info);
      assert(!r.skewShown, 'B has no clock skew; A\'s late answer must not show the section: ' + info);
      await ctx.close();
    });

    await step('side pane@1280x800: a late /health for A never draws A over B', async () => {
      const { ctx, page, shows } = await sidePane();
      const held = await holdAnswers(page, [Object.assign(nodePath(`/api/nodes/${a}/health`), { body: { stats: {}, recentPackets: [] } })]);
      await page.click(row(a));
      await page.click(row(b));
      await shows(B.name);
      await watchView(page, '#nodesRight', a, A.name);
      held.release();
      await held.done();
      const seen = await stopWatch(page);
      const r = await readView(page, '#nodesRight');
      assert(seen.length === 0 && r.node === b, 'the pane should go on showing B: ' + JSON.stringify({ seen, r }));
      await ctx.close();
    });

    await step('side pane@1280x800: picking another node drops the shown one at once, "Loading…" (N2)', async () => {
      const { ctx, page, shows } = await sidePane();
      await page.click(row(b));
      await shows(B.name);
      const held = await holdAnswers(page, [Object.assign(nodePath(`/api/nodes/${a}`), { body: await getJson(`/api/nodes/${encodeURIComponent(a)}?include=advertRoutes`) })]);
      await page.click(row(a));
      // Read in the task right after the click, while A's detail is held.
      const r = await page.evaluate((bName) => {
        const box = document.querySelector('#nodesRight');
        return { detail: !!box.querySelector('.node-detail'), text: box.textContent.trim().slice(0, 80), bShown: box.textContent.indexOf(bName) >= 0 };
      }, B.name);
      held.release();
      await held.done();
      const info = JSON.stringify(r);
      assert(!r.detail && !r.bShown, 'B\'s pane must go as soon as A is picked: ' + info);
      assert(r.text === 'Loading…', 'the pane should say Loading… while A loads: ' + info);
      await shows(A.name);
      await ctx.close();
    });

    // ── Full node page @1280x800 and @375x560 ──────────────────────────
    for (const [w, h, touch] of [[1280, 800, false], [375, 560, true]]) {
      const tag = `full page@${w}x${h}`;
      await step(`${tag}: A's late paths, neighbours, clock skew and affinity never fill B's page`, async () => {
        const { ctx, page } = await newPage({ width: w, height: h }, touch);
        const held = await holdAnswers(page, lateHolds(['paths', 'neighbors', 'clock-skew', 'affinity']));
        await page.goto(`${BASE}/#/nodes/${encodeURIComponent(a)}`, { waitUntil: 'load', timeout: COLD_MS });
        await page.waitForFunction((k) => {
          const body = document.querySelector('#nodeFullBody');
          return body && body.getAttribute('data-node') === k && body.querySelector('#fullPathsContent');
        }, a, { timeout: COLD_MS });
        await page.evaluate((k) => { location.hash = '#/nodes/' + encodeURIComponent(k); }, b);
        await page.waitForFunction((k) => {
          const body = document.querySelector('#nodeFullBody');
          const paths = body && body.querySelector('#fullPathsContent');
          return body && body.getAttribute('data-node') === k && paths && !/Loading paths/.test(paths.textContent);
        }, b, { timeout: COLD_MS });
        await watchView(page, '#nodeFullBody', a, A.name);
        held.release();
        await held.done();
        const seen = await stopWatch(page);
        const r = await readView(page, '#nodeFullBody');
        const info = JSON.stringify({ seen, r });
        assert(r.node === b && r.name.indexOf(B.name) === 0, 'the page should show B: ' + info);
        assert(seen.length === 0, 'A\'s late answers must never show on B\'s page: ' + info);
        assert(!r.skewShown, 'B has no clock skew; A\'s late answer must not show the section: ' + info);
        await ctx.close();
      });
    }

    // The check compares the view's data-node with the key a section asked
    // for. A #/nodes/<prefix> route resolves too; its own answers must land.
    await step('full page@1280x800: on a #/nodes/<prefix> route the node\'s own late sections still fill', async () => {
      const { ctx, page } = await newPage({ width: 1280, height: 800 });
      await page.goto(`${BASE}/#/nodes/${a.slice(0, 8)}`, { waitUntil: 'load', timeout: COLD_MS });
      await page.waitForFunction(() => {
        const paths = document.querySelector('#nodeFullBody #fullPathsContent');
        const nb = document.querySelector('#nodeFullBody #fullNeighborsContent');
        return paths && nb && !/Loading/.test(paths.textContent) && !/Loading/.test(nb.textContent);
      }, null, { timeout: COLD_MS });
      const r = await page.evaluate(() => ({
        node: document.querySelector('#nodeFullBody').getAttribute('data-node'),
        pathLinks: document.querySelectorAll('#fullPathsContent a[href^="#/nodes/"]').length,
        neighbours: document.querySelectorAll('#fullNeighborsContent tbody tr').length,
        skewShown: document.querySelector('#nodeFullBody #node-clock-skew').style.display !== 'none',
      }));
      const info = JSON.stringify(r);
      assert(r.node === a, 'data-node should hold the full key: ' + info);
      assert(r.pathLinks > 0 && r.neighbours > 0, 'the paths and neighbours should fill: ' + info);
      await ctx.close();
    });

    await step('no page errors', async () => {
      assert(errors.length === 0, errors.join(' | '));
    });
  } catch (e) {
    failed++;
    console.error('  ✗ setup: ' + e.message);
  } finally {
    await browser.close();
  }
  console.log(`\n=== #1589 late answers E2E: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})();
