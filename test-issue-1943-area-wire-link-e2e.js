#!/usr/bin/env node
/* #1943: the area page's "News from <kommune>" link (Analytics › Areas
 * (DAGI)) when /api/config/client answers after the card is drawn.
 *
 * Against the real server (its DAGI directory and area answers); only the
 * client config is held back, with wireEnabled set by the test. The config
 * answer leaves N ms after its request and never before the card is drawn,
 * so the card is always drawn without the config (checked, so a case can
 * not pass by drawing late).
 *
 *  1. 375x560 touch and 1280x800, config 600 ms and 1500 ms late: one link
 *     "News from Aalborg →" to #/wire?kommune=0851 comes into the drawn
 *     card (the same element, not a new card), the focus stays where it
 *     was, the block under the head moves no more than the link's line,
 *     and a tap (phone) or click (desktop) opens the Wire.
 *  2. The Wire off, config 1500 ms late and on time: never a link.
 *  3. The kommune changed (real taps on the phone) while the answer is on
 *     its way: one link, for the new kommune, in the new card.
 *
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1943-area-wire-link-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { installOffsiteStub } = require('./tests/e2e-offsite-stub');
installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const AREA = '/#/analytics?tab=dagi-areas&kommune=';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

// opts.on: wireEnabled; opts.late: ms after the request (null: on time);
// the answer also waits for release() (the card is drawn).
async function open(browser, mobile, opts) {
  const context = await browser.newContext(mobile
    ? { viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' }
    : { viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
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
    body.wireEnabled = opts.on;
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
  return page.evaluate(() => window.MC_WIRE_ENABLED !== undefined);
}

const configArrived = page => page.waitForFunction(() => window.MC_WIRE_ENABLED !== undefined, null, { timeout: 10000 });
// Two frames after the config: the link has had its chance.
const twoFrames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const links = page => page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-wire-link')).map(a => ({
  text: a.textContent, href: a.getAttribute('href'),
  card: a.closest('.analytics-dagi-card')?.querySelector('.analytics-dagi-title')?.textContent,
})));

async function late(browser, mobile, ms) {
  const { context, page, errors, release } = await open(browser, mobile, { on: true, late: ms });
  try {
    await page.goto(BASE + AREA + '0851', { waitUntil: 'domcontentloaded' });
    assert(!await cardDrawn(page, 'Aalborg'), 'the config came before the card: the case tests nothing');
    assert((await links(page)).length === 0, 'a link before the config');
    // The reader: the block under the head in the middle of the screen,
    // the keyboard focus on the digest link.
    const before = await page.evaluate(() => {
      const card = document.querySelector('.analytics-dagi-card');
      card.__e2e1943 = true;
      const sparks = card.querySelector('.analytics-dagi-sparks');
      sparks.scrollIntoView({ block: 'center' });
      document.querySelector('.analytics-dagi-digest-link').focus();
      return sparks.getBoundingClientRect().top;
    });
    release();
    await configArrived(page);
    await page.waitForSelector('.analytics-dagi-wire-link', { timeout: 5000 });
    await twoFrames(page);
    const got = await links(page);
    assert(got.length === 1, 'links: ' + JSON.stringify(got));
    assert(got[0].text === 'News from Aalborg →' && got[0].href === '#/wire?kommune=0851' && got[0].card === 'Aalborg', 'link: ' + JSON.stringify(got[0]));
    const after = await page.evaluate(() => {
      const card = document.querySelector('.analytics-dagi-card');
      const head = card.querySelector('.analytics-dagi-head');
      const link = head.querySelector('.analytics-dagi-wire-link');
      return {
        same: card.__e2e1943 === true,
        focus: document.activeElement && document.activeElement.className,
        top: card.querySelector('.analytics-dagi-sparks').getBoundingClientRect().top,
        line: link.getBoundingClientRect().height + (parseFloat(getComputedStyle(head).rowGap) || 0),
      };
    });
    assert(after.same, 'the card was drawn again');
    assert(after.focus === 'analytics-dagi-digest-link', 'the focus moved to ' + after.focus);
    const moved = after.top - before;
    assert(moved >= -0.5 && moved <= after.line + 0.5, 'the block under the head moved ' + moved + ' px; the link line is ' + after.line + ' px');
    const link = '.analytics-dagi-wire-link';
    if (mobile) await tapWhenSettled(page, link);
    else await page.click(link);
    await page.waitForFunction(() => location.hash === '#/wire?kommune=0851', null, { timeout: 5000 });
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await context.close(); }
}

async function off(browser, mobile, ms) {
  const { context, page, errors, release } = await open(browser, mobile, { on: false, late: ms });
  try {
    await page.goto(BASE + AREA + '0851', { waitUntil: 'domcontentloaded' });
    const arrived = await cardDrawn(page, 'Aalborg');
    if (ms != null) assert(!arrived, 'the config came before the card: the case tests nothing');
    release();
    await configArrived(page);
    await twoFrames(page);
    await sleep(300);
    const got = await links(page);
    assert(got.length === 0, 'links with the Wire off: ' + JSON.stringify(got));
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await context.close(); }
}

async function changeArea(browser, mobile) {
  const { context, page, errors, release } = await open(browser, mobile, { on: true, late: 600 });
  try {
    await page.goto(BASE + AREA + '0851', { waitUntil: 'domcontentloaded' });
    assert(!await cardDrawn(page, 'Aalborg'), 'the config came before the card: the case tests nothing');
    // Pick Aarhus in the DAGI control, as a reader does.
    const pick = async sel => { if (mobile) await tapWhenSettled(page, sel); else await page.click(sel); };
    await pick('#analyticsDagiFilter .dagi-trigger');
    await page.waitForSelector('.dagi-panel', { state: 'visible' });
    await pick('.dagi-search');
    await page.keyboard.type('aar', { delay: 30 });
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.dagi-option')).some(o => o.offsetParent && o.textContent === 'Aarhus'));
    await page.evaluate(() => Array.from(document.querySelectorAll('.dagi-option')).find(o => o.offsetParent && o.textContent === 'Aarhus').setAttribute('data-e2e', 'aarhus'));
    await pick('[data-e2e="aarhus"]');
    assert(!await cardDrawn(page, 'Aarhus'), 'the config came before the second card: the case tests nothing');
    release();
    await configArrived(page);
    await page.waitForSelector('.analytics-dagi-wire-link', { timeout: 5000 });
    await twoFrames(page);
    await sleep(300);
    const got = await links(page);
    assert(got.length === 1, 'links: ' + JSON.stringify(got));
    assert(got[0].text === 'News from Aarhus →' && got[0].href === '#/wire?kommune=0751' && got[0].card === 'Aarhus', 'link: ' + JSON.stringify(got[0]));
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    for (const mobile of [true, false]) {
      const size = mobile ? '375x560 touch' : '1280x800';
      for (const ms of [600, 1500]) {
        await step(`${size}: config ${ms} ms late, the link comes into the drawn card`, () => late(browser, mobile, ms));
      }
      await step(`${size}: Wire off, config 1500 ms late: no link`, () => off(browser, mobile, 1500));
      await step(`${size}: Wire off, config on time: no link`, () => off(browser, mobile, null));
      await step(`${size}: kommune changed while the config is on its way: one link, for the new kommune`, () => changeArea(browser, mobile));
    }
  } finally { await browser.close(); }
  console.log(`#1943 area Wire link: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch(e => { console.error(e); process.exitCode = 1; });
