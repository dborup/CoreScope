// The top menu and footer shared by every info page: the same menu in the same place, the
// same eight footer links, the link rules (own pages and app views in the same tab, own pages
// with a trailing slash, other sites in a new tab), the LIVE/OFFLINE dot, and "Kom i gang"
// landing on the guide section of the welcome page with a clean address.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { pages, sampleApi, start } = require('./site-server.cjs');

// Text and href, in order. On the welcome page itself "Kom i gang" is the in-page "#guide".
const MENU = [
  ['Live', 'https://meshview.dk/#/live'],
  ['Noder', '/#/nodes'],
  ['Kom i gang', '/velkommen/#guide'],
  ['Guider', '/guider/'],
  ['FAQ', '/faq/'],
  ['Værktøjer', '/vaerktoejer/']
];
// Text, href and target, in order.
const FOOTER = [
  ['MeshCore', 'https://meshcore.io', '_blank'],
  ['Guider', '/guider/', null],
  ['Bliv observer', '/observer/', null],
  ['FAQ', '/faq/', null],
  ['Status', 'https://status.meshview.dk/', null],
  ['MeshGuide', 'https://meshguide.dk/', '_blank'],
  ['Wiki', 'https://wiki.meshnet.dk/', '_blank'],
  ['Kontakt', 'mailto:kontakt@meshview.dk', null]
];
// Linked from the info pages but served next to them, not from this folder.
const SERVED_SEPARATELY = ['/vaerktoejer/signal-tester/'];
// Other sites open in a new tab; MeshView's own status page stays in the same tab.
const SAME_TAB_SITES = ['https://status.meshview.dk/'];
const routes = Object.keys(pages);

let site, browser;
const timeout = setTimeout(() => { console.error('TIMEOUT'); process.exit(1); }, 120000);
(async () => {
  site = await start({ api: sampleApi });
  const origin = site.origin;
  browser = await chromium.launch({ headless: true });

  // apiDown: every /api/ request fails. apiDelay: every /api/ answer is held back that long.
  async function open(width, { apiDown = false, apiDelay = 0 } = {}) {
    const context = await browser.newContext({ viewport: { width, height: 740 } });
    const page = await context.newPage();
    const state = { context, page, errors: [], external: [], health: 0 };
    page.on('pageerror', e => state.errors.push(e.message));
    await page.route('**/*', async route => {
      const url = route.request().url();
      if (!url.startsWith(origin)) { state.external.push(url); return route.abort(); }
      if (new URL(url).pathname.startsWith('/api/')) {
        if (new URL(url).pathname === '/api/health') state.health++;
        if (apiDown) return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
        if (apiDelay) await new Promise(resolve => setTimeout(resolve, apiDelay));
      }
      return route.continue();
    });
    return state;
  }
  const status = page => page.evaluate(() => [document.getElementById('api-status-text').textContent, document.getElementById('api-dot').classList.contains('offline')]);
  const untilStatus = (page, text) => page.waitForFunction(t => document.getElementById('api-status-text').textContent === t, text, { timeout: 5000 });

  // 1. Menu, footer and link rules on every page.
  const desktop = await open(1280);
  const checked = new Set();
  for (const route of routes) {
    const { page } = desktop;
    await page.goto(origin + route + '/');
    assert.deepEqual(await page.locator('nav .nav-inner').evaluate(n => [...n.children].map(c => c.className)), ['nav-brand', 'nav-links', 'nav-status'], `${route}: the menu is brand, links, status`);
    await untilStatus(page, 'LIVE');

    const menu = await page.locator('nav .nav-links a').evaluateAll(as => as.map(a => [a.textContent, a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('aria-current')]));
    const expectedMenu = MENU.map(([text, href]) => [text, route === '/velkommen' && href === '/velkommen/#guide' ? '#guide' : href, null, href === route + '/' ? 'page' : null]);
    assert.deepEqual(menu, expectedMenu, `${route}: menu links, same tab, own page marked`);
    assert.equal(await page.locator('nav .nav-brand a.logo').getAttribute('href'), '/velkommen/', `${route}: logo goes to the welcome page`);

    const footer = await page.locator('footer .footer-links a').evaluateAll(as => as.map(a => [a.textContent, a.getAttribute('href'), a.getAttribute('target')]));
    assert.deepEqual(footer, FOOTER, `${route}: footer links`);
    // The two GitHub repository links were taken out of the footer on 2026-12-01. Keep them out.
    assert.equal(await page.locator('footer a[href*="github.com"]').count(), 0, `${route}: no GitHub repository link in the footer`);

    const links = await page.locator('a[href]').evaluateAll(as => as.map(a => ({ href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel') || '' })));
    assert(links.length >= MENU.length + FOOTER.length, `${route}: links found`);
    for (const l of links) {
      const where = `${route}: ${l.href}`;
      if (l.href.startsWith('#') || l.href.startsWith('mailto:')) { assert.equal(l.target, null, `${where} stays in the tab`); continue; }
      if (l.href.startsWith('/#/') || l.href.startsWith('https://meshview.dk/#/')) { assert.equal(l.target, null, `${where}: an app view opens in the same tab`); continue; }
      if (l.href.startsWith('/')) {
        const pagePath = l.href.split('#')[0];
        assert.equal(l.target, null, `${where}: an own page opens in the same tab`);
        assert(pagePath.endsWith('/'), `${where}: an own page is linked with the trailing slash`);
        if (SERVED_SEPARATELY.includes(pagePath) || checked.has(pagePath)) continue;
        checked.add(pagePath);
        assert.equal((await page.request.get(origin + pagePath, { maxRedirects: 0 })).status(), 200, `${where} exists`);
        continue;
      }
      assert(l.href.startsWith('https://'), `${where}: another site is linked with https`);
      if (SAME_TAB_SITES.includes(l.href)) { assert.equal(l.target, null, `${where} opens in the same tab`); continue; }
      assert.equal(l.target, '_blank', `${where}: another site opens in a new tab`);
      assert(/\bnoopener\b/.test(l.rel), `${where}: rel="noopener" on a new-tab link`);
    }
    // The pages without live panels ask for the status once per load. The welcome page reads
    // it from its own data and does not ask at all.
    assert.equal(desktop.health, route === '/velkommen' ? 0 : 1, `${route}: /api/health requests on load`);
    desktop.health = 0;
    assert.deepEqual(await status(page), ['LIVE', false], `${route}: LIVE when the API answers`);
  }
  assert.deepEqual([...checked].sort(), routes.map(r => r + '/').sort(), 'the pages link to every info page, and to no page that is missing');
  assert.deepEqual(desktop.errors, [], 'no JS error');
  assert.deepEqual(desktop.external, [], 'no external request');
  await desktop.context.close();

  // 2. The dot says OFFLINE when the API does not answer.
  const down = await open(1280, { apiDown: true });
  for (const route of routes) {
    await down.page.goto(origin + route + '/');
    await untilStatus(down.page, 'OFFLINE');
    assert.deepEqual(await status(down.page), ['OFFLINE', true], `${route}: OFFLINE when the API fails`);
  }
  assert.deepEqual(down.errors, [], 'no JS error while the API is down');
  await down.context.close();

  // 3. The menu sits in the same place on every page, so it does not jump between pages.
  for (const width of [1280, 375]) {
    const view = await open(width);
    const boxes = {};
    for (const route of routes) {
      await view.page.goto(origin + route + '/');
      await view.page.evaluate(() => document.fonts.ready);
      await untilStatus(view.page, 'LIVE');
      boxes[route] = await view.page.evaluate(() => ['nav', 'nav .logo', 'nav .nav-links', 'nav .nav-status'].map(sel => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return [r.left, r.top, r.width, r.height].map(Math.round);
      }));
      assert.equal(await view.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${route} ${width} px: no sideways scroll`);
    }
    for (const route of routes) assert.deepEqual(boxes[route], boxes['/velkommen'], `${route} ${width} px: menu, logo, links and status where the welcome page has them`);
    await view.context.close();
  }

  // 4. "Kom i gang" shows the guide section of the welcome page with its heading below the
  //    sticky menu, and leaves no "#guide" in the address. The menu is 61 to 170 px tall across
  //    these widths. An old "#guide" link is tried at every width, the other ways at two.
  //    The live panels above the guide fill in after the page has scrolled (the API answers
  //    late here), and the heading must still be below the menu when they have.
  for (const width of [1280, 768, 600, 390, 375, 320]) {
    const view = await open(width, { apiDelay: 300 });
    const { page } = view;
    const guideTop = () => page.evaluate(() => Math.round(document.getElementById('guide').getBoundingClientRect().top));
    // "At the guide": the address has no hash, the panels above have their data, the section
    // has come to rest in the upper half of the window, and its heading is not behind the menu.
    const atGuide = async how => {
      await page.evaluate(() => document.fonts.ready);
      await page.waitForFunction(() => !document.getElementById('pkt-feed').textContent.includes('Henter'), null, { timeout: 5000 });
      await page.waitForFunction(() => {
        const top = Math.round(document.getElementById('guide').getBoundingClientRect().top);
        const resting = window.__guideTop === top;
        window.__guideTop = top;
        return resting && top >= -2 && top <= innerHeight / 2 && !location.href.includes('#');
      }, null, { timeout: 5000, polling: 150 });
      const at = await page.evaluate(() => ({ menu: Math.round(document.querySelector('nav').getBoundingClientRect().bottom), heading: Math.round(document.querySelector('#guide .section-tag').getBoundingClientRect().top) }));
      assert(at.heading >= at.menu, `${width} px, ${how}: the guide heading starts below the ${at.menu} px menu (it starts at ${at.heading} px)`);
    };
    // An old link that still has the hash.
    await page.goto(origin + '/velkommen/#guide');
    await atGuide('an old #guide link');
    if (width === 1280 || width === 375) {
      // From another page: the menu link.
      await page.goto(origin + '/faq/');
      await page.locator('nav .nav-links a', { hasText: 'Kom i gang' }).click();
      await page.waitForURL(origin + '/velkommen/', { timeout: 10000 });
      await atGuide('the menu link on /faq/');
      assert.equal(page.url(), origin + '/velkommen/', `${width} px: from /faq/ the address is the welcome page without a hash`);
      // On the welcome page: the menu link and the button in the hero.
      for (const link of ['nav .nav-links a[href="#guide"]', 'a.btn[href="#guide"]']) {
        await page.goto('about:blank');
        await page.goto(origin + '/velkommen/');
        assert(await guideTop() > 740, `${width} px: the guide section starts below the window`);
        assert.equal(await page.locator(link).count(), 1, `${width} px: one ${link}`);
        await page.locator(link).click();
        await atGuide(link);
        assert.equal(page.url(), origin + '/velkommen/', `${width} px: ${link} leaves the address without a hash`);
      }
    }
    assert.deepEqual(view.errors, [], 'no JS error');
    await view.context.close();
  }

  console.log('PASS: same menu and footer on all ' + routes.length + ' pages, link rules, LIVE/OFFLINE dot, menu position, "Kom i gang" lands on the guide below the menu with a clean address');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  if (site) await site.close();
  clearTimeout(timeout);
});
