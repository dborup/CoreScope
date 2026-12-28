'use strict';
// Two suites share the same simulated radio and use the real browser transport.
const fs = require('fs');
const path = require('path');
const { tapWhenSettled } = require('./e2e-tap');
const PW = 'Example42Radio';
const id = value => '[data-testid="account-' + value + '"]';

async function radioPage(browser, { viewport, theme, nodeKey, fake, onAdvert, mouse }) {
  const ctx = await browser.newContext({ viewport, hasTouch: !mouse, isMobile: viewport.width < 600 });
  if (onAdvert) await ctx.exposeFunction('__advert', onAdvert);
  await ctx.addInitScript({ content: fs.readFileSync(path.join(__dirname, 'fake-companion.js'), 'utf8') });
  await ctx.addInitScript(cfg => {
    localStorage.setItem('meshcore-theme', cfg.theme);
    localStorage.setItem('meshcore-user-level', 'experienced');
    for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
    const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms) };
    const f = window.__radio = window.FakeCompanion.create({ clock, latencyMs: 5, rttMs: 40,
      nodeKey: cfg.nodeKey, adminPassword: cfg.pw, onAdvert: window.__advert, ...cfg.fake });
    const apis = window.FakeCompanion.browserApis(f, {});
    for (const k of ['serial', 'bluetooth']) Object.defineProperty(Navigator.prototype, k, { get: () => apis[k], configurable: true });
    window.__locks = 0;
    Object.defineProperty(navigator, 'wakeLock', { value: { request: async () => {
      window.__locks++;
      return { addEventListener() {}, release() { window.__locks--; } };
    } } });
  }, { theme, nodeKey, fake, pw: PW });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [], sent = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => sent.push(m.text()));
  ctx.on('request', r => sent.push(r.url(), r.postData(), r.headers()));
  const tap = sel => mouse ? page.click(sel) : tapWhenSettled(page, sel);
  async function start(kind, prefix = 'oneclick') {
    await tap(id(prefix + '-password'));
    await page.fill(id(prefix + '-password'), PW);
    await tap(id(prefix + '-start-' + kind));
  }
  async function leaks() {
    const data = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, location.href]));
    return JSON.stringify([sent, data, errors]);
  }
  return { ctx, page, errors, start, tap, leaks };
}
module.exports = { radioPage, PW, id };
