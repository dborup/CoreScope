#!/usr/bin/env node
/* #1951: the area page's "Badges in this area" link (Analytics › Areas
 * (DAGI)) when /api/config/client answers after the card is drawn.
 *
 * Against the real server (its DAGI directory and area answers); only the
 * client config is held back, with nodeBadges set by the test. The config
 * answer leaves N ms after its request and never before the card is drawn,
 * so the card is always drawn without the config (checked, so a case can
 * not pass by drawing late).
 *
 *  1. Badges on, config 600 ms and 1500 ms late: one link "Badges in this
 *     area →" to #/tools/badges?area=kommune:0851 comes into the drawn
 *     card (the same element), the focus stays, the block under the head
 *     moves no more than the link's line, and a tap (phone) or click
 *     (desktop) opens Tools > Badges.
 *  2. Badges off, config 600 ms and 1500 ms late, and on time: never a link
 *     (before #1951 a late answer drew it and kept it).
 *  3. Badges on, config on time: the link.
 * At 375x560 and 360x640 (touch, real taps) and 1280x800.
 *
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1951-area-badges-link-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { installOffsiteStub } = require('./tests/e2e-offsite-stub');
installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const AREA = '/#/analytics?tab=dagi-areas&kommune=';
const LINK = '.analytics-dagi-badges-link';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

const VIEWS = [
  { name: '375x560 touch', mobile: true, viewport: { width: 375, height: 560 } },
  { name: '360x640 touch', mobile: true, viewport: { width: 360, height: 640 } },
  { name: '1280x800', mobile: false, viewport: { width: 1280, height: 800 } },
];

// opts.on: nodeBadges; opts.late: ms after the request (null: on time);
// the answer also waits for release() (the card is drawn).
async function open(browser, view, opts) {
  const context = await browser.newContext(view.mobile
    ? { viewport: view.viewport, isMobile: true, hasTouch: true, reducedMotion: 'reduce' }
    : { viewport: view.viewport, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let release;
  const drawn = new Promise(r => { release = r; });
  if (opts.late == null) release();
  await page.route('**/api/config/client', async route => {
    const since = Date.now();
    const response = await route.fetch();
    const body = await response.json();
    body.nodeBadges = opts.on;
    body.wireEnabled = false;
    if (opts.late != null) await Promise.all([sleep(opts.late - (Date.now() - since)), drawn]);
    return route.fulfill({ response, json: body });
  });
  return { context, page, errors, release };
}

// The card is drawn: its digest link is there. Returns whether the client
// config had arrived by then.
async function cardDrawn(page, name) {
  await page.waitForFunction(n => document.querySelector('.analytics-dagi-title')?.textContent === n &&
    !!document.querySelector('.analytics-dagi-digest-link'), name, { timeout: 20000 });
  return page.evaluate(() => window.MC_NODE_BADGES !== undefined);
}

const configArrived = page => page.waitForFunction(() => window.MC_NODE_BADGES !== undefined, null, { timeout: 10000 });
// Two frames after the config: the link has had its chance.
const twoFrames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const links = page => page.evaluate(sel => Array.from(document.querySelectorAll(sel)).map(a => ({
  text: a.textContent, href: a.getAttribute('href'),
  card: a.closest('.analytics-dagi-card')?.querySelector('.analytics-dagi-title')?.textContent,
})), LINK);

async function late(browser, view, ms) {
  const { context, page, errors, release } = await open(browser, view, { on: true, late: ms });
  try {
    await page.goto(BASE + AREA + '0851', { waitUntil: 'domcontentloaded' });
    assert(!await cardDrawn(page, 'Aalborg'), 'the config came before the card: the case tests nothing');
    assert((await links(page)).length === 0, 'a link before the config');
    const before = await page.evaluate(() => {
      const card = document.querySelector('.analytics-dagi-card');
      card.__e2e1951 = true;
      const sparks = card.querySelector('.analytics-dagi-sparks');
      sparks.scrollIntoView({ block: 'center' });
      document.querySelector('.analytics-dagi-digest-link').focus();
      return sparks.getBoundingClientRect().top;
    });
    release();
    await configArrived(page);
    await page.waitForSelector(LINK, { timeout: 5000 });
    await twoFrames(page);
    const got = await links(page);
    assert(got.length === 1, 'links: ' + JSON.stringify(got));
    assert(got[0].text === 'Badges in this area →' && got[0].href === '#/tools/badges?area=kommune:0851' && got[0].card === 'Aalborg', 'link: ' + JSON.stringify(got[0]));
    const after = await page.evaluate(sel => {
      const card = document.querySelector('.analytics-dagi-card');
      const head = card.querySelector('.analytics-dagi-head');
      const link = head.querySelector(sel);
      return {
        same: card.__e2e1951 === true,
        focus: document.activeElement && document.activeElement.className,
        top: card.querySelector('.analytics-dagi-sparks').getBoundingClientRect().top,
        line: link.getBoundingClientRect().height + (parseFloat(getComputedStyle(head).rowGap) || 0),
      };
    }, LINK);
    assert(after.same, 'the card was drawn again');
    assert(after.focus === 'analytics-dagi-digest-link', 'the focus moved to ' + after.focus);
    const moved = after.top - before;
    assert(moved >= -0.5 && moved <= after.line + 0.5, 'the block under the head moved ' + moved + ' px; the link line is ' + after.line + ' px');
    if (view.mobile) await tapWhenSettled(page, LINK);
    else await page.click(LINK);
    await page.waitForFunction(() => location.hash === '#/tools/badges?area=kommune:0851', null, { timeout: 5000 });
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await context.close(); }
}

// on/ms: the config's nodeBadges and delay (null: on time).
async function settled(browser, view, on, ms) {
  const { context, page, errors, release } = await open(browser, view, { on, late: ms });
  try {
    await page.goto(BASE + AREA + '0851', { waitUntil: 'domcontentloaded' });
    const arrived = await cardDrawn(page, 'Aalborg');
    if (ms != null) assert(!arrived, 'the config came before the card: the case tests nothing');
    release();
    await configArrived(page);
    await twoFrames(page);
    await sleep(300);
    const got = await links(page);
    assert(got.length === (on ? 1 : 0), 'links with badges ' + (on ? 'on' : 'off') + ': ' + JSON.stringify(got));
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    for (const view of VIEWS) {
      for (const ms of [600, 1500]) {
        await step(`${view.name}: badges on, config ${ms} ms late, the link comes into the drawn card`, () => late(browser, view, ms));
        await step(`${view.name}: badges off, config ${ms} ms late: no link`, () => settled(browser, view, false, ms));
      }
      await step(`${view.name}: badges off, config on time: no link`, () => settled(browser, view, false, null));
      await step(`${view.name}: badges on, config on time: the link`, () => settled(browser, view, true, null));
    }
  } finally { await browser.close(); }
  console.log(`#1951 area badges link: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch(e => { console.error(e); process.exitCode = 1; });
