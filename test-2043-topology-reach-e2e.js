/** #2043: Analytics › Topology, Per-Observer Reachability, against the local
 * server's own /api/analytics/topology. The default answer carries each
 * reach ring's first 8 nodes and its size as nodeCount; ?reach=all carries
 * every node. Checks, from the API: every ring has nodeCount, at most 8
 * nodes, and they are the first 8 of reach=all; the fixture has a ring that
 * is cut. In the browser, at 1280x800 and at 375x560 (touch, real taps):
 * the observer with a cut ring is chosen from the selector, every ring
 * shows its nodeCount, "+N more" counts from it, at most 8 nodes are drawn,
 * and the page does not scroll sideways. External requests are blocked.
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');

async function getJSON(url) {
  // The default answer is a recomputer snapshot: 503 while it warms up.
  for (let i = 0; i < 60; i++) {
    const r = await fetch(BASE + url);
    if (r.status === 200) return r.json();
    if (r.status !== 503) throw new Error(url + ': ' + r.status);
    await new Promise(res => setTimeout(res, 1000));
  }
  throw new Error(url + ': still warming up after 60 s');
}

(async () => {
  let passed = 0;
  const step = async (name, fn) => { await fn(); passed++; console.log('  ✅ ' + name); };

  const topo = await getJSON('/api/analytics/topology');
  const full = await getJSON('/api/analytics/topology?reach=all');
  let cutObs = null;
  await step('API: every ring has nodeCount and at most its first 8 nodes', async () => {
    assert.deepEqual(Object.keys(topo).sort(), Object.keys(full).sort(), 'same fields');
    for (const [id, obs] of Object.entries(full.perObserverReach)) {
      const d = topo.perObserverReach[id];
      assert(d, 'observer ' + id + ' missing from the default answer');
      obs.rings.forEach((ring, i) => {
        const dr = d.rings[i];
        assert.equal(ring.nodeCount, ring.nodes.length, 'reach=all nodeCount');
        assert.equal(dr.nodeCount, ring.nodes.length, 'default nodeCount is the ring size');
        assert.deepEqual(dr.nodes, ring.nodes.slice(0, 8), 'default nodes are the first 8');
        if (ring.nodes.length > 8 && !cutObs && topo.observers.some(o => o.id === id)) cutObs = id;
      });
    }
    assert(cutObs, 'fixture: no observer has a ring of more than 8 nodes');
  });

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  try {
    for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
      const mobile = vp.width <= 640;
      await step(`browser ${vp.width}x${vp.height}: rings show nodeCount, +N more from it, at most 8 nodes`, async () => {
        const ctx = await browser.newContext({ viewport: vp, hasTouch: mobile, isMobile: mobile });
        await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.goto(BASE + '/#/analytics?tab=topology', { waitUntil: 'domcontentloaded' });
        await page.locator('#reachContent .reach-ring').first().waitFor({ timeout: 60000 });
        const btn = page.locator(`#obsSelector .tab-btn[data-obs="${cutObs}"]`);
        await btn.scrollIntoViewIfNeeded();
        if (mobile) await btn.tap(); else await btn.click();
        await page.waitForFunction(id => {
          const b = document.querySelector(`#obsSelector .tab-btn[data-obs="${id}"]`);
          return b && b.classList.contains('active');
        }, cutObs);
        const rings = await page.locator('#reachContent .reach-ring').evaluateAll(els => els.map(el => ({
          count: el.querySelector('.reach-count').textContent.trim(),
          more: (el.querySelector('.reach-nodes .text-muted:last-child') || {}).textContent || '',
          drawn: el.querySelectorAll('.reach-nodes a, .reach-nodes .mono').length,
        })));
        const want = topo.perObserverReach[cutObs].rings;
        assert.equal(rings.length, want.length, 'one row per ring');
        rings.forEach((r, i) => {
          const n = want[i].nodeCount;
          assert.equal(r.count, `${n} node${n > 1 ? 's' : ''}`, 'ring ' + want[i].hops + ' size');
          assert(r.drawn <= 8 && r.drawn === Math.min(8, want[i].nodes.length), 'ring ' + want[i].hops + ' draws ' + r.drawn);
          if (n > 8) assert(r.more.includes(`+${n - 8} more`), 'ring ' + want[i].hops + ': "' + r.more + '"');
        });
        assert(want.some(r => r.nodeCount > 8), 'the chosen observer has a cut ring');
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert(sideways <= 1, 'page scrolls sideways by ' + sideways + ' px');
        if (process.env.SCREENSHOT_DIR) {
          await page.locator('#reachContent').scrollIntoViewIfNeeded();
          await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/2043-reach-${vp.width}x${vp.height}.png` });
        }
        assert.deepEqual(errors, [], 'page errors');
        await ctx.close();
      });
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed`);
})().catch(e => { console.error('  ❌ ' + (e && e.stack || e)); process.exit(1); });
