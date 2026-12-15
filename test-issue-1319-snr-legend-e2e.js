#!/usr/bin/env node
'use strict';

// #1319 — the SNR Trend legend on a node's analytics page must keep every
// observer name reachable when many observers heard the node. Chart.js caps
// a bottom legend at half the chart's height and clips the rows beyond it.
//
// The real analytics page runs against a synthetic /analytics response with
// 30 observers (no live mesh data, local server only) at 1280x800 and
// 375x560, light and dark. It checks that:
//  - the built-in Chart.js legend is off and the plot keeps its full height;
//  - the HTML legend lists the top 10 observers by packet count, in that
//    order, and only those lines are drawn;
//  - "Show all (30)" reveals all 30 names and lines, each name inside its
//    card and the viewport width; "Show top 10" goes back;
//  - a click on a name hides its line and strikes the name through, a second
//    click brings both back;
//  - the legend text uses the theme's --text colour and a hostile observer
//    name stays text.
// Optional: SCREENSHOT_DIR=<dir> saves one screenshot per viewport/theme.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const PK = 'c131900000000000000000000000000000000000000000000000000000000000';
const OBSERVERS = 30;
const TOP = 10;
const HOSTILE = '<img src=x onerror="window.__pwn=1">';

// Observer k (1..30) has 31-k packets, so Obs 01 is busiest. They are
// inserted in a shuffled order so the legend must sort, not keep API order.
function observerName(k) {
  if (k === 7) return HOSTILE;
  if (k === 12) return 'Obs 12 with a rather long station name that must wrap';
  return 'Obs ' + String(k).padStart(2, '0');
}
function analytics() {
  const order = [];
  for (let k = 1; k <= OBSERVERS; k++) order.push(k);
  order.sort((a, b) => ((a * 7) % 31) - ((b * 7) % 31));
  const snrTrend = [];
  const t0 = Date.parse('2026-12-10T00:00:00Z');
  order.forEach(k => {
    for (let j = 0; j < OBSERVERS + 1 - k; j++) {
      snrTrend.push({ timestamp: new Date(t0 + (j * 37 + k) * 60000).toISOString(), snr: -10 + ((k * 3 + j) % 20), rssi: -100, observer_id: 'OBS' + String(k).padStart(2, '0'), observer_name: observerName(k) });
    }
  });
  snrTrend.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return {
    node: { name: 'Legend fixture', public_key: PK, role: 'repeater' },
    timeRange: { from: '2026-12-08T00:00:00Z', to: '2026-12-15T00:00:00Z', days: 7 },
    coverage: { partial: false },
    computedStats: { totalPackets: snrTrend.length, availabilityPct: 100, avgPacketsPerDay: 66, signalGrade: 'B', snrMean: 0, uniqueObservers: OBSERVERS, relayPct: 0, longestSilenceMs: 0 },
    activityTimeline: [], snrTrend,
    packetTypeBreakdown: [{ payload_type: 4, count: 300 }, { payload_type: 5, count: 165 }],
    observerCoverage: [], hopDistribution: [], peerInteractions: [], uptimeHeatmap: [],
  };
}
const expectedOrder = Array.from({ length: OBSERVERS }, (_, i) => observerName(i + 1));

async function legendState(page) {
  return page.evaluate(() => {
    const canvas = document.getElementById('snrChart');
    const chart = window.Chart && Chart.getChart(canvas);
    const legend = document.getElementById('snrLegend');
    const card = canvas && canvas.closest('.analytics-chart-card');
    const items = legend ? [...legend.querySelectorAll('.chart-series-legend-item')].filter(el => el.checkVisibility()) : [];
    const cardRect = card ? card.getBoundingClientRect() : null;
    const more = legend && legend.querySelector('.chart-series-legend-more');
    return {
      builtInLegend: !!(chart && chart.options.plugins.legend.display !== false),
      plotShare: chart ? chart.chartArea.height / chart.height : 0,
      visibleLines: chart ? chart.data.datasets.map((d, i) => chart.isDatasetVisible(i) ? d.label : null).filter(Boolean) : [],
      datasetCount: chart ? chart.data.datasets.length : 0,
      names: items.map(el => el.querySelector('.chart-series-legend-name').textContent),
      pressed: items.map(el => el.getAttribute('aria-pressed')),
      inCard: items.every(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.top >= cardRect.top - 0.5 && r.bottom <= cardRect.bottom + 0.5 && r.left >= cardRect.left - 0.5 && r.right <= cardRect.right + 0.5 && r.right <= window.innerWidth;
      }),
      more: more ? { text: more.textContent, expanded: more.getAttribute('aria-expanded') } : null,
      // The page itself overflows at 375px on master because of the Uptime
      // Heatmap, so this checks the legend's own box.
      legendOverflow: legend ? Math.max(legend.scrollWidth - legend.clientWidth, legend.getBoundingClientRect().right - window.innerWidth) : 0,
    };
  });
}

// #1322 finding 1: a bounding box inside the card is not enough, since a
// name clipped by an ancestor's overflow or squeezed to a sliver still
// passes. Each visible name is scrolled to the centre and must be fully
// readable: hit-testable at its centre, not cut short (no ellipsis or
// clipping), and as wide as its text on one line, or as wide as the legend
// allows when the text is longer than that.
async function unreadableNames(page) {
  return page.evaluate(() => {
    const list = document.querySelector('#snrLegend .chart-series-legend-list');
    const bad = [];
    for (const item of [...list.querySelectorAll('.chart-series-legend-item')].filter(el => el.checkVisibility())) {
      const name = item.querySelector('.chart-series-legend-name');
      item.scrollIntoView({ block: 'center', inline: 'center' });
      const r = name.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const probe = name.cloneNode(true);
      probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;width:auto;max-width:none';
      item.appendChild(probe);
      const textWidth = probe.getBoundingClientRect().width;
      probe.remove();
      const ib = item.getBoundingClientRect();
      const room = list.clientWidth - (ib.width - r.width);
      const why = [];
      // scrollIntoView also scrolls an overflow:hidden box, which would
      // reveal a name the user cannot reach, so inside the card no box may
      // be scrolled and the name must sit within every clipping box.
      for (let el = name.parentElement; el && !el.classList.contains('analytics-chart-card'); el = el.parentElement) {
        const cs = getComputedStyle(el);
        if (el.scrollTop || el.scrollLeft) why.push('scrolled inside ' + el.className);
        if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {
          const c = el.getBoundingClientRect();
          if (r.top < c.top - 0.5 || r.bottom > c.bottom + 0.5 || r.left < c.left - 0.5 || r.right > c.right + 0.5) why.push('clipped by ' + el.className);
        }
      }
      if (!hit || !item.contains(hit)) why.push('hidden under ' + (hit ? hit.className || hit.tagName : 'nothing'));
      if (name.scrollWidth > name.clientWidth + 1 || name.scrollHeight > name.clientHeight + 1) why.push('clipped');
      if (getComputedStyle(name).textOverflow === 'ellipsis') why.push('ellipsis');
      if (r.width + 1 < Math.min(textWidth, room)) why.push(`squeezed ${r.width.toFixed(0)}px < ${Math.min(textWidth, room).toFixed(0)}px`);
      if (why.length) bad.push(name.textContent + ': ' + why.join(', '));
    }
    window.scrollTo(0, 0);
    return bad;
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  let passed = 0;
  const viewports = [{ width: 1280, height: 800 }, { width: 375, height: 560 }];
  try {
    for (const theme of ['light', 'dark']) for (const vp of viewports) {
      const label = `${vp.width}x${vp.height} ${theme}`;
      const touch = vp.width === 375;
      const context = await browser.newContext({ viewport: vp, colorScheme: theme, hasTouch: touch });
      await context.addInitScript(t => { try { localStorage.setItem('meshcore-theme', t); } catch (e) {} }, theme);
      const body = JSON.stringify(analytics());
      await context.route(url => url.pathname === `/api/nodes/${PK}/analytics`, route => route.fulfill({ status: 200, contentType: 'application/json', body }));
      await context.route(url => url.pathname.startsWith(`/api/nodes/${PK}/`) && !url.pathname.endsWith('/analytics'), route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ packets: [], samples: [] }) }));
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.goto(`${BASE}/#/nodes/${PK}/analytics`, { waitUntil: 'domcontentloaded' });
      await page.locator('#snrChart').waitFor();
      await page.waitForFunction(() => window.Chart && Chart.getChart(document.getElementById('snrChart')));
      await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);

      let s = await legendState(page);
      assert.equal(s.builtInLegend, false, `${label}: the Chart.js legend (capped at half the chart height) must be off`);
      assert.ok(s.plotShare > 0.75, `${label}: the plot must keep its height, got ${s.plotShare.toFixed(2)} of the canvas`);
      assert.equal(s.datasetCount, OBSERVERS, `${label}: one line per observer`);
      assert.deepEqual(s.names, expectedOrder.slice(0, TOP), `${label}: top ${TOP} by packet count, busiest first`);
      assert.deepEqual(s.visibleLines, expectedOrder.slice(0, TOP), `${label}: only the top ${TOP} lines are drawn`);
      assert.ok(s.pressed.every(v => v === 'true'), `${label}: shown lines are pressed`);
      assert.deepEqual(s.more, { text: `Show all (${OBSERVERS})`, expanded: 'false' }, `${label}: show-all control`);
      assert.equal(await page.getAttribute('#snrLegend .chart-series-legend-more', 'aria-controls'), 'snrLegendList', `${label}: show-all names the list it expands`);
      assert.ok(s.inCard, `${label}: every legend name sits inside its card`);
      assert.deepEqual(await unreadableNames(page), [], `${label}: every top-${TOP} name is fully readable`);

      const legend = page.locator('#snrLegend');
      if (touch) await legend.locator('.chart-series-legend-more').tap();
      else await legend.locator('.chart-series-legend-more').click();
      s = await legendState(page);
      assert.deepEqual(s.names, expectedOrder, `${label}: Show all lists every observer, busiest first`);
      assert.deepEqual(s.visibleLines, expectedOrder, `${label}: Show all draws every line`);
      assert.ok(s.inCard, `${label}: every one of the ${OBSERVERS} names sits inside its card`);
      assert.ok(s.legendOverflow <= 0, `${label}: the legend does not overflow sideways (${s.legendOverflow}px)`);
      assert.deepEqual(s.more, { text: `Show top ${TOP}`, expanded: 'true' }, `${label}: collapse control`);
      assert.deepEqual(await unreadableNames(page), [], `${label}: every one of the ${OBSERVERS} names is fully readable`);
      for (const name of expectedOrder) {
        const item = legend.locator('.chart-series-legend-item', { has: page.locator('.chart-series-legend-name', { hasText: name }) }).first();
        await item.scrollIntoViewIfNeeded();
        assert.ok(await item.isVisible(), `${label}: "${name}" is reachable`);
      }

      // Click-to-hide, like the built-in legend: line hidden, name struck through.
      const last = legend.locator('.chart-series-legend-item').nth(OBSERVERS - 1);
      if (touch) {
        // Phones get 44px tap targets.
        const h = await page.evaluate(() => matchMedia('(pointer: coarse)').matches ? Math.min(...[...document.querySelectorAll('#snrLegend .chart-series-legend-item, #snrLegend .chart-series-legend-more')].filter(el => el.checkVisibility()).map(el => el.getBoundingClientRect().height)) : null);
        assert.ok(h === null || h >= 44, `${label}: legend tap targets are at least 44px (${h})`);
        await last.tap();
      } else await last.click();
      s = await legendState(page);
      assert.equal(s.pressed[OBSERVERS - 1], 'false', `${label}: clicked name is not pressed`);
      assert.ok(!s.visibleLines.includes(expectedOrder[OBSERVERS - 1]), `${label}: clicked line is hidden`);
      const deco = await last.locator('.chart-series-legend-name').evaluate(el => getComputedStyle(el).textDecorationLine);
      assert.match(deco, /line-through/, `${label}: hidden name is struck through`);
      // #1322 finding 2: a data refresh (time range) keeps Show all and the
      // hidden line.
      await page.evaluate(() => document.querySelector('#timeRangeBtns button[data-days="30"]').click());
      await page.waitForFunction(() => document.querySelector('#timeRangeBtns button[data-days="30"].active') && window.Chart && Chart.getChart(document.getElementById('snrChart')));
      s = await legendState(page);
      assert.deepEqual(s.more, { text: `Show top ${TOP}`, expanded: 'true' }, `${label}: Show all survives a refresh`);
      assert.deepEqual(s.names, expectedOrder, `${label}: all names still listed after a refresh`);
      assert.deepEqual(s.visibleLines, expectedOrder.slice(0, -1), `${label}: the hidden line stays hidden after a refresh`);
      assert.equal(s.pressed[OBSERVERS - 1], 'false', `${label}: hidden name still not pressed after a refresh`);
      if (SHOT_DIR) {
        fs.mkdirSync(SHOT_DIR, { recursive: true });
        await legend.scrollIntoViewIfNeeded();
        await page.locator('#snrChart').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOT_DIR, `after-${vp.width}-${theme}.png`) });
      }
      if (touch) await last.tap(); else await last.click();
      s = await legendState(page);
      assert.equal(s.pressed[OBSERVERS - 1], 'true', `${label}: second click presses it again`);
      assert.ok(s.visibleLines.includes(expectedOrder[OBSERVERS - 1]), `${label}: second click shows the line again`);

      // Theme colour, not a hard-coded one.
      const colours = await page.evaluate(() => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--text)';
        document.body.appendChild(probe);
        const want = getComputedStyle(probe).color;
        probe.remove();
        const got = getComputedStyle(document.querySelector('#snrLegend .chart-series-legend-item')).color;
        return { want, got };
      });
      assert.equal(colours.got, colours.want, `${label}: legend text uses --text`);
      assert.equal(await page.evaluate(() => window.__pwn), undefined, `${label}: hostile observer name stays text`);

      await legend.locator('.chart-series-legend-more').click();
      s = await legendState(page);
      assert.deepEqual(s.names, expectedOrder.slice(0, TOP), `${label}: Show top ${TOP} collapses the list`);
      assert.deepEqual(s.visibleLines, expectedOrder.slice(0, TOP), `${label}: Show top ${TOP} hides the other lines`);

      assert.deepEqual(errors, [], `${label}: page errors`);
      console.log(`  ✓ ${label}`);
      passed++;
      await context.close();
    }
  } finally { await browser.close(); }
  console.log(`#1319 SNR legend: ${passed}/4 passed`);
  if (passed !== 4) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
