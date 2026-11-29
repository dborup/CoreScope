/**
 * E2E #1044: the Channels header says which period its message count covers.
 *
 * On a phone at 375x560 from a cold start (Home, no storage), real taps:
 * Channels (bottom nav) -> a channel row. The header reads
 * "<name> — N messages since <day month>", the date is the one /api/channels
 * reports as that channel's oldestMessage, and the tooltip names the packet
 * retention when the client config carries retention.packetDays > 0 (it is
 * injected here: the fixture config has none) and is absent for 0.
 *
 * The CI fixture has no channel called Public; #test is its busiest channel.
 *
 * Usage:
 *   BASE_URL=http://localhost:13800 node test-issue-1044-channel-period-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13800';
const CHANNEL = '#test';
let failures = 0;
function assert(c, m) { if (!c) { failures++; console.log('  ❌ ' + m); } else console.log('  ✅ ' + m); }

async function walk(browser, packetDays) {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await ctx.route('**/api/config/client', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.retention = { packetDays };
    await route.fulfill({ response: res, body: JSON.stringify(body) });
  });
  let channelsBody = null;
  page.on('response', async (r) => {
    if (/\/api\/channels(\?|$)/.test(r.url()) && r.ok()) { try { channelsBody = await r.json(); } catch (e) { /* not json */ } }
  });
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  const settle = async () => {
    await page.waitForTimeout(1200);
    await page.evaluate(() => document.querySelectorAll('.gesture-hint-dismiss').forEach((b) => b.click()));
    await page.waitForTimeout(250);
  };
  await settle();
  await page.tap('.bottom-nav [data-route="channels"]');
  await settle();
  const rowSel = `.ch-item[data-hash="${CHANNEL}"], .ch-row[data-hash="${CHANNEL}"]`;
  await page.waitForSelector(rowSel, { state: 'visible', timeout: 15000 });
  await page.tap(rowSel);
  await page.waitForFunction(() => /messages/.test((document.querySelector('#chHeader .ch-header-text') || {}).textContent || ''), null, { timeout: 15000 });
  const out = await page.evaluate(() => {
    const el = document.querySelector('#chHeader .ch-header-text');
    return { text: el.textContent.trim(), title: el.getAttribute('title') || '' };
  });
  const row = channelsBody && (channelsBody.channels || []).find((c) => c.name === CHANNEL);
  await ctx.close();
  return { out, row, errors };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1044 channel header period against ${BASE} ===\n`);

  const a = await walk(browser, 30);
  console.log('  header: ' + JSON.stringify(a.out));
  assert(!!a.row && !!a.row.oldestMessage, '/api/channels carries oldestMessage for ' + CHANNEL);
  assert(/ messages since \S+/.test(a.out.text) || / messages since /.test(a.out.text), 'header says "since": ' + a.out.text);
  if (a.row && a.row.oldestMessage) {
    const day = new Date(a.row.oldestMessage).getDate();
    assert(a.out.text.includes('since') && new RegExp('since\\D*\\b' + day + '\\b|since\\s+\\w+\\s+' + day + '\\b').test(a.out.text),
      'the date is the channel\'s oldest message (day ' + day + ')');
    assert(a.out.text.includes(Number(a.row.messageCount).toLocaleString('en-US')) || a.out.text.includes(String(a.row.messageCount)),
      'the count is the row\'s messageCount (' + a.row.messageCount + ')');
  }
  assert(a.out.title === 'Messages are kept for 30 days on this site', 'tooltip names the retention: "' + a.out.title + '"');
  assert(a.errors.length === 0, 'no page errors ' + a.errors.join('|'));

  const b = await walk(browser, 0);
  assert(/ messages since /.test(b.out.text), 'packetDays 0 still shows the period');
  assert(b.out.title === '', 'packetDays 0 (no limit): no tooltip');
  assert(b.errors.length === 0, 'no page errors (no-limit run)');

  await browser.close();
  console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
