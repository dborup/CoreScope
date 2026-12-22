// test-branding-hero-logo-e2e.js
//
// Browser test for branding M2: a deployment's own logo on Home and in the
// nav, with a dark-theme variant (branding.logoUrlDark) and a "Powered by
// CoreScope" credit under the hero logo.
//
// The logo pair is two tiny plain-shape SVGs served by this test
// (page.route on /e2e-brand/*.svg), and the branding is put into the
// /api/config/theme answer the same way, so the fixture DB and the
// server's config are untouched and no real brand is involved.
//
// Checks: the default deployment is unchanged; the hero and the nav show
// the light logo in light and the dark one in dark, from the first frame the
// <img> exists (never the other theme's on a cold load); the theme toggle
// switches both live without a reload; logoUrl alone serves both themes;
// the credit links to the project's repository with rel=noopener; the site
// name stays as an accessible heading; the customizer's "Logo URL (dark
// theme)" field switches the nav live; no sideways scroll at 1280×800 and
// at 375×560 touch.
//
// PR #1358 review: a deployment without a logo shows the CoreScope SVG at
// its first paint, before /api/config/theme answers (F1); a slow branded
// deployment never flashes it; a broken logo is not tried again on every
// theme toggle (N2); the logo box equals the default SVG box (N3).
// A branded server stamps data-brand-logo on <html> (cmd/server
// stampBrandLogo, Go-tested); the branded steps here add the same stamp to
// the served document, since their branding is injected per test.
//
// Usage: BASE_URL=http://localhost:13581 node test-branding-hero-logo-e2e.js
'use strict';
const { chromium } = require('playwright');
const { unlockSiteAdmin } = require('./tests/e2e-site-admin');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const LIGHT = '/e2e-brand/light.svg';
const DARK = '/e2e-brand/dark.svg';
const svg = (fill) => '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100" viewBox="0 0 400 100">' +
  '<rect x="0" y="0" width="400" height="100" rx="12" fill="' + fill + '"/></svg>';
const LOGOS = { [LIGHT]: svg('#336699'), [DARK]: svg('#99ccff') };
const BRANDING = { siteName: 'Test Mesh', logoUrl: LIGHT, logoUrlDark: DARK };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// A fresh context. `branding` (or none) is merged into the theme answer;
// `theme` is the stored light/dark choice. Every src the hero and nav
// <img> ever get is recorded in window.__brandSrcs as 'hero:<src>' or
// 'nav:<src>' (flash check).
async function openPage(browser, opts) {
  const ctx = await browser.newContext(Object.assign({ viewport: { width: 1280, height: 800 } }, opts.context || {}));
  ctx.__logoHits = {};
  await ctx.route((url) => url.pathname.startsWith('/e2e-brand/'), async (route) => {
    const path = new URL(route.request().url()).pathname;
    ctx.__logoHits[path] = (ctx.__logoHits[path] || 0) + 1;
    if (ctx.__logoDelay) await new Promise((r) => setTimeout(r, ctx.__logoDelay));
    const body = LOGOS[path];
    try {
      await (body ? route.fulfill({ status: 200, contentType: 'image/svg+xml', body }) : route.fulfill({ status: 404, body: '' }));
    } catch (e) { /* context closed */ }
  });
  if (opts.logoDelay) ctx.__logoDelay = opts.logoDelay;
  if (opts.branding && opts.stamp !== false) {
    await ctx.route((url) => url.pathname === '/' || url.pathname === '/index.html', async (route) => {
      const res = await route.fetch();
      const html = (await res.text()).replace('<html lang="en">', '<html data-brand-logo lang="en">');
      await route.fulfill({ response: res, body: html });
    });
  }
  if (opts.branding || opts.themeGate || opts.themeDelay) {
    // A held or delayed answer may outlive a step's context: errors after
    // ctx.close() are ignored.
    await ctx.route((url) => url.pathname === '/api/config/theme', async (route) => {
      try {
        if (opts.themeGate) await opts.themeGate;
        if (opts.themeDelay) await new Promise((r) => setTimeout(r, opts.themeDelay));
        const res = await route.fetch();
        if (!opts.branding) return await route.fulfill({ response: res });
        let body = {};
        try { body = await res.json(); } catch (e) { body = {}; }
        body.branding = Object.assign({}, body.branding || {}, opts.branding);
        // A deployment names its hero heading too (home.heroTitle).
        body.home = Object.assign({}, body.home || {}, { heroTitle: opts.branding.siteName });
        await route.fulfill({ response: res, json: body });
      } catch (e) { /* context closed */ }
    });
  }
  await ctx.addInitScript((o) => {
    try {
      localStorage.setItem('meshcore-user-level', 'new');
      localStorage.setItem('meshcore-theme', o.theme);
      if (o.overrides) localStorage.setItem('cs-theme-overrides', JSON.stringify(o.overrides));
      if (o.myNodes) localStorage.setItem('meshcore-my-nodes', JSON.stringify(o.myNodes));
    } catch (e) {}
    window.__brandSrcs = [];
    new MutationObserver((muts) => {
      for (const m of muts) {
        const nodes = m.type === 'attributes' ? [m.target] : Array.from(m.addedNodes);
        for (const n of nodes) {
          if (n.nodeType !== 1) continue;
          const imgs = n.matches && n.matches('img') ? [n] : Array.from(n.querySelectorAll ? n.querySelectorAll('img') : []);
          for (const i of imgs) {
            if (i.matches('.home-hero-logo, .brand-logo') && i.getAttribute('src')) window.__brandSrcs.push((i.matches('.home-hero-logo') ? 'hero:' : 'nav:') + i.getAttribute('src'));
          }
        }
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
    // Was the inline CoreScope hero SVG ever painted (checked every frame
    // for the first 3 s)?
    // __heroSvgHiddenFrames counts frames in which the SVG is in the hero
    // but not painted (a pending or brand state), for the N2 retry check.
    window.__heroSvgSeen = false;
    window.__heroSvgHiddenFrames = 0;
    const t0 = performance.now();
    const tick = () => {
      const el = document.querySelector('.home-hero > svg.home-hero-logo');
      if (el) {
        const cs = getComputedStyle(el);
        if (cs.display !== 'none' && cs.visibility !== 'hidden') window.__heroSvgSeen = true;
        else window.__heroSvgHiddenFrames++;
      }
      if (performance.now() - t0 < 8000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, { theme: opts.theme || 'light', overrides: opts.overrides || null, myNodes: opts.myNodes || null });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => console.error('    [pageerror]', e.message));
  return { ctx, page };
}

function heroState(page) {
  return page.evaluate(() => {
    const hero = document.querySelector('.home-hero');
    const svgEl = hero && hero.querySelector(':scope > svg.home-hero-logo');
    const img = hero && hero.querySelector(':scope > img.home-hero-logo');
    const credit = hero && hero.querySelector(':scope > .home-hero-credit');
    const a = credit && credit.querySelector('a');
    const h1 = hero && hero.querySelector(':scope > h1');
    const nav = document.querySelector('.nav-brand .brand-logo');
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { w: r.width, h: r.height }; };
    return {
      svgShown: !!svgEl && getComputedStyle(svgEl).display !== 'none',
      img: img ? { src: img.getAttribute('src'), alt: img.getAttribute('alt'), loaded: img.complete && img.naturalWidth > 0, box: box(img) } : null,
      svgBox: box(svgEl),
      credit: credit ? { text: credit.textContent.trim(), color: getComputedStyle(credit).color, muted: (() => { const p = document.createElement('span'); p.style.color = 'var(--text-muted)'; hero.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; })() } : null,
      link: a ? { href: a.getAttribute('href'), rel: a.getAttribute('rel') || '', text: a.textContent.trim() } : null,
      repo: window.SOURCE_REPO_URL,
      h1: h1 ? { text: h1.textContent, srOnly: h1.classList.contains('sr-only'), w: h1.getBoundingClientRect().width } : null,
      navTag: nav ? nav.tagName.toLowerCase() : null,
      navSrc: nav && nav.tagName.toLowerCase() === 'img' ? nav.getAttribute('src') : null,
      srcs: window.__brandSrcs.slice(),
      heroSvgSeen: window.__heroSvgSeen,
      dark: document.documentElement.getAttribute('data-theme') === 'dark',
      sideScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

// waitBrand waits for the hero logo `src`, loaded, and the nav logo: `nav`
// when given, else any custom logo (the nav follows the nav background,
// dark in both built-in themes, not the page theme).
async function waitBrand(page, src, nav) {
  await page.waitForFunction(([s, nv]) => {
    const i = document.querySelector('.home-hero > img.home-hero-logo');
    const n = document.querySelector('.nav-brand .brand-logo');
    return i && i.getAttribute('src') === s && i.complete && i.naturalWidth > 0 &&
      n && n.tagName.toLowerCase() === 'img' && (nv ? n.getAttribute('src') === nv : /^\/e2e-brand\//.test(n.getAttribute('src') || ''));
  }, [src, nav || null], { timeout: 15000 });
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch();
  } catch (e) {
    if (process.env.CHROMIUM_REQUIRE === '1') {
      console.error('Chromium required but unavailable: ' + e.message);
      process.exit(1);
    }
    console.log('⚠️  Chromium unavailable, skipping: ' + e.message);
    process.exit(0);
  }

  console.log('\n=== Branding M2 — a deployment\'s own logo on Home and in the nav ===');

  await step('default deployment: inline CoreScope SVG, no credit, visible heading', async () => {
    const { ctx, page } = await openPage(browser, {});
    await page.goto(BASE + '/#/home', { waitUntil: 'load' });
    await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone && document.querySelector('.home-hero'));
    await page.waitForTimeout(400);
    const s = await heroState(page);
    await ctx.close();
    assert(s.svgShown, 'inline hero SVG not shown');
    assert(!s.img, 'unexpected hero <img>');
    assert(!s.credit, 'unexpected credit');
    assert(s.h1 && !s.h1.srOnly && s.h1.w > 1, 'hero heading not visible: ' + JSON.stringify(s.h1));
    assert(s.navTag === 'svg', 'nav brand is ' + s.navTag);
    assert(s.sideScroll <= 0, 'sideways scroll ' + s.sideScroll);
  });

  await step('default deployment, slow theme answer: the CoreScope SVG shows at first paint (F1)', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { ctx, page } = await openPage(browser, { themeGate: gate });
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      // The theme answer is held back: the hero must be painted without it.
      await page.waitForFunction(() => {
        const el = document.querySelector('.home-hero > svg.home-hero-logo');
        if (!el) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden';
      }, null, { timeout: 4000 }).catch(() => { throw new Error('hero SVG not visible while /api/config/theme is pending'); });
      const s = await page.evaluate(() => ({
        stamp: document.documentElement.hasAttribute('data-brand-logo'),
        init: !!(window._customizerV2 && window._customizerV2.initDone),
        pending: document.querySelector('.home-hero').classList.contains('home-hero--pending'),
        hidden: window.__heroSvgHiddenFrames,
      }));
      assert(!s.stamp, 'the default server stamped data-brand-logo');
      assert(!s.init, 'the theme answer was not held back');
      assert(!s.pending, 'home-hero--pending set without a logo');
      assert(s.hidden === 0, 'the SVG was hidden in ' + s.hidden + ' frames');
      release();
      await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
      const after = await heroState(page);
      assert(after.svgShown && !after.img, 'hero changed after the theme answer');
    } finally { release(); await ctx.close(); }
  });

  await step('branded deployment, slow theme and slow logo: no SVG flash, the logo once loaded (F1)', async () => {
    const { ctx, page } = await openPage(browser, { branding: BRANDING, theme: 'light', themeDelay: 800, logoDelay: 1500 });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    const early = await page.waitForFunction(() => {
      const hero = document.querySelector('.home-hero');
      return hero && { pending: hero.classList.contains('home-hero--pending'), init: !!(window._customizerV2 && window._customizerV2.initDone) };
    }).then((h) => h.jsonValue());
    await waitBrand(page, LIGHT);
    const s = await heroState(page);
    await ctx.close();
    assert(!early.init && early.pending, 'hero not pending before the theme answer: ' + JSON.stringify(early));
    assert(!s.heroSvgSeen, 'the CoreScope hero SVG was painted before the logo');
    assert(!s.svgShown && s.img.loaded, 'logo not shown: ' + JSON.stringify(s.img));
  });

  await step('the logo box equals the default SVG box at 1280×800 and 375×560 (N3)', async () => {
    for (const context of [
      { viewport: { width: 1280, height: 800 } },
      { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true },
    ]) {
      const tag = context.viewport.width + '×' + context.viewport.height;
      const def = await openPage(browser, { context });
      await def.page.goto(BASE + '/#/home', { waitUntil: 'load' });
      await def.page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone && document.querySelector('.home-hero > svg.home-hero-logo'));
      await def.page.waitForTimeout(400);
      const d = await heroState(def.page);
      await def.ctx.close();
      const br = await openPage(browser, { branding: BRANDING, theme: 'light', context });
      await br.page.goto(BASE + '/#/home', { waitUntil: 'load' });
      await waitBrand(br.page, LIGHT);
      await br.page.waitForTimeout(400);
      const b = await heroState(br.page);
      await br.ctx.close();
      assert(d.svgBox && d.svgBox.w > 100, tag + ' default SVG box ' + JSON.stringify(d.svgBox));
      assert(Math.abs(b.img.box.w - d.svgBox.w) <= 1 && Math.abs(b.img.box.h - d.svgBox.h) <= 1,
        tag + ': logo box ' + JSON.stringify(b.img.box) + ' != SVG box ' + JSON.stringify(d.svgBox));
    }
  });

  for (const vp of [
    { name: '1280×800', context: { viewport: { width: 1280, height: 800 } } },
    { name: '375×560 touch', context: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true } },
  ]) {
    for (const theme of ['light', 'dark']) {
      const want = theme === 'dark' ? DARK : LIGHT;
      const other = theme === 'dark' ? LIGHT : DARK;
      await step(vp.name + ' ' + theme + ': the hero shows the ' + theme + ' logo and the dark nav the dark one, credit, hidden heading', async () => {
        const { ctx, page } = await openPage(browser, { branding: BRANDING, theme, context: vp.context });
        await page.goto(BASE + '/#/home', { waitUntil: 'load' });
        await waitBrand(page, want, DARK);
        await page.waitForTimeout(400);
        const s = await heroState(page);
        const heading = await page.getByRole('heading', { level: 1, name: 'Test Mesh' }).count();
        await ctx.close();
        assert(s.dark === (theme === 'dark'), 'data-theme is not ' + theme);
        assert(!s.svgShown, 'inline hero SVG still shown');
        assert(s.img.alt === 'Test Mesh', 'alt is ' + s.img.alt);
        assert(s.img.box.w > 0 && s.img.box.h > 0 && s.img.box.h <= s.img.box.w / 4 + 1, 'hero box ' + JSON.stringify(s.img.box));
        // The built-in nav is dark in both themes, so it takes the logo made
        // for a dark background in light mode too (MeshView logo M3 on stg).
        assert(s.navSrc === DARK, 'nav src ' + s.navSrc);
        assert(!s.heroSvgSeen, 'the CoreScope hero SVG was painted before the logo');
        assert(!s.srcs.includes('hero:' + other), 'the ' + (theme === 'dark' ? 'light' : 'dark') + ' logo was shown in the hero on load: ' + JSON.stringify(s.srcs));
        assert(!s.srcs.includes('nav:' + LIGHT), 'the light logo was shown on the dark nav: ' + JSON.stringify(s.srcs));
        assert(s.credit && s.credit.text === 'Powered by CoreScope', 'credit: ' + JSON.stringify(s.credit));
        assert(s.credit.color === s.credit.muted, 'credit colour ' + s.credit.color + ' is not --text-muted ' + s.credit.muted);
        assert(s.link && s.link.href === s.repo && /^https:\/\//.test(s.repo), 'credit link ' + JSON.stringify(s.link) + ' repo ' + s.repo);
        assert(s.link.rel.split(/\s+/).includes('noopener'), 'rel is ' + s.link.rel);
        assert(s.h1 && s.h1.srOnly && s.h1.text === 'Test Mesh', 'heading: ' + JSON.stringify(s.h1));
        assert(heading === 1, 'site-name heading not in the accessibility tree');
        assert(s.sideScroll <= 0, 'sideways scroll ' + s.sideScroll);
      });
    }
  }

  await step('the theme toggle switches the hero live, without a reload; the dark nav keeps the dark logo', async () => {
    const { ctx, page } = await openPage(browser, { branding: BRANDING, theme: 'light' });
    await page.goto(BASE + '/#/home', { waitUntil: 'load' });
    await waitBrand(page, LIGHT, DARK);
    await page.evaluate(() => { window.__noReload = 1; });
    await page.click('#darkModeToggle');
    // The same frame: no wait for the 300 ms theme-refresh.
    const now = await page.evaluate(() => ({
      hero: document.querySelector('.home-hero > img.home-hero-logo').getAttribute('src'),
      nav: document.querySelector('.nav-brand .brand-logo').getAttribute('src'),
    }));
    await waitBrand(page, DARK, DARK);
    await page.click('#darkModeToggle');
    await waitBrand(page, LIGHT, DARK);
    const kept = await page.evaluate(() => window.__noReload === 1);
    const credits = await page.locator('.home-hero-credit').count();
    await ctx.close();
    assert(now.hero === DARK && now.nav === DARK, 'not switched at once: ' + JSON.stringify(now));
    assert(kept, 'the page reloaded');
    assert(credits === 1, credits + ' credits after two toggles');
  });

  await step('a customized light nav colour takes the light logo, in light and in dark', async () => {
    const light = { theme: { navBg: '#f5f5f5', navBg2: '#eeeeee' }, themeDark: { navBg: '#f5f5f5', navBg2: '#eeeeee' } };
    for (const theme of ['light', 'dark']) {
      const { ctx, page } = await openPage(browser, { branding: BRANDING, overrides: light, theme });
      await page.goto(BASE + '/#/home', { waitUntil: 'load' });
      await waitBrand(page, theme === 'dark' ? DARK : LIGHT, LIGHT);
      const navBg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--nav-bg').trim());
      await ctx.close();
      assert(navBg === '#f5f5f5', theme + ': --nav-bg is ' + navBg);
    }
  });

  await step('without logoUrlDark, logoUrl serves the dark theme too', async () => {
    const { ctx, page } = await openPage(browser, { branding: { siteName: 'Test Mesh', logoUrl: LIGHT }, theme: 'dark' });
    await page.goto(BASE + '/#/home', { waitUntil: 'load' });
    await waitBrand(page, LIGHT);
    await ctx.close();
  });

  await step('an unsafe logoUrlDark is ignored: logoUrl serves dark', async () => {
    const { ctx, page } = await openPage(browser, { branding: { siteName: 'Test Mesh', logoUrl: LIGHT, logoUrlDark: 'javascript:window.__xssM2=1' }, theme: 'dark' });
    await page.goto(BASE + '/#/home', { waitUntil: 'load' });
    await waitBrand(page, LIGHT);
    const fired = await page.evaluate(() => window.__xssM2 || 0);
    await ctx.close();
    assert(fired === 0, 'handler fired');
  });

  await step('customizer: "Logo URL (dark theme)" switches the nav live in dark', async () => {
    const { ctx, page } = await openPage(browser, { branding: { siteName: 'Test Mesh', logoUrl: LIGHT }, theme: 'dark' });
    await page.goto(BASE + '/#/home', { waitUntil: 'load' });
    await waitBrand(page, LIGHT);
    await unlockSiteAdmin(page);
    await page.click('#customizeToggle');
    const tab = await page.$('.cust-tab[data-tab="branding"]');
    if (tab) await tab.click();
    const inp = await page.waitForSelector('input[data-cv2-field="branding.logoUrlDark"]', { timeout: 5000 });
    const label = await page.evaluate((el) => el.closest('.cust-field').querySelector('label').textContent, inp);
    await inp.fill(DARK);
    await page.waitForFunction((s) => {
      const n = document.querySelector('.nav-brand .brand-logo');
      return n && n.getAttribute('src') === s;
    }, DARK, { timeout: 5000 });
    await waitBrand(page, DARK); // the hero follows after the debounced write
    await ctx.close();
    assert(/Logo URL \(dark theme\)/.test(label), 'label is ' + label);
  });

  await step('a stored logo override alone (light, slow theme answer): no SVG flash (F1)', async () => {
    // Light: no data-theme change runs the customizer pipeline before the
    // theme answer, so only BrandLogo.expected()'s override check keeps the
    // hero pending here (no server stamp: branding is not injected).
    const { ctx, page } = await openPage(browser, { overrides: { branding: { logoUrl: LIGHT } }, theme: 'light', themeDelay: 800 });
    await page.goto(BASE + '/#/home', { waitUntil: 'load' });
    await waitBrand(page, LIGHT);
    const s = await heroState(page);
    await ctx.close();
    assert(!s.heroSvgSeen, 'the CoreScope hero SVG was painted before the stored logo');
  });

  await step('customizer: the reset dot on a dark logo restores the default nav and hero', async () => {
    // themeDelay: a stored override alone (no server stamp) must also keep
    // the hero from flashing the SVG while the theme answer is pending.
    const { ctx, page } = await openPage(browser, { overrides: { branding: { logoUrlDark: DARK } }, theme: 'dark', themeDelay: 600 });
    await page.goto(BASE + '/#/home', { waitUntil: 'load' });
    await waitBrand(page, DARK);
    const flashed = await page.evaluate(() => window.__heroSvgSeen);
    assert(!flashed, 'the CoreScope hero SVG was painted before the stored logo');
    await unlockSiteAdmin(page);
    await page.click('#customizeToggle');
    const tab = await page.$('.cust-tab[data-tab="branding"]');
    if (tab) await tab.click();
    await page.click('.cv2-override-dot[data-reset-k="logoUrlDark"]');
    await page.waitForFunction(() => {
      const n = document.querySelector('.nav-brand .brand-logo');
      return n && !/e2e-brand/.test(n.getAttribute('src') || '') &&
        !document.querySelector('.home-hero > img.home-hero-logo');
    }, null, { timeout: 5000 });
    const s = await heroState(page);
    await ctx.close();
    assert(s.svgShown && !s.credit && s.h1 && !s.h1.srOnly, 'hero not back to default: ' + JSON.stringify({ svg: s.svgShown, credit: s.credit, h1: s.h1 }));
  });

  await step('a logo that does not load gives the hero back the SVG and heading', async () => {
    const { ctx, page } = await openPage(browser, { branding: { siteName: 'Test Mesh', logoUrl: '/e2e-brand/missing.svg' }, theme: 'light' });
    await page.goto(BASE + '/#/home', { waitUntil: 'load' });
    await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
    await page.waitForFunction(() => {
      const svgEl = document.querySelector('.home-hero > svg.home-hero-logo');
      return svgEl && getComputedStyle(svgEl).display !== 'none' && getComputedStyle(svgEl).visibility !== 'hidden' &&
        !document.querySelector('.home-hero > img.home-hero-logo');
    }, null, { timeout: 5000 });
    const s = await heroState(page);
    await ctx.close();
    assert(!s.credit && s.h1 && !s.h1.srOnly, 'hero: ' + JSON.stringify({ credit: s.credit, h1: s.h1 }));
  });

  await step('a broken logo is not tried again on theme toggles; another theme URL is (N2)', async () => {
    const MISSING = '/e2e-brand/missing.svg';
    const { ctx, page } = await openPage(browser, { branding: { siteName: 'Test Mesh', logoUrl: MISSING, logoUrlDark: DARK }, theme: 'light' });
    await page.goto(BASE + '/#/home', { waitUntil: 'load' });
    await page.waitForFunction(() => {
      const svgEl = document.querySelector('.home-hero > svg.home-hero-logo');
      return window._customizerV2 && window._customizerV2.initDone && svgEl &&
        getComputedStyle(svgEl).display !== 'none' && !document.querySelector('.home-hero > img.home-hero-logo');
    }, null, { timeout: 5000 });
    await page.click('#darkModeToggle');
    await waitBrand(page, DARK); // the dark URL is a different one: tried
    await page.waitForTimeout(400);
    // From here on (dark, the dark logo shown): every hero <img> made for
    // the broken URL, and every light-theme frame with the SVG not painted.
    // The nav <img> is not counted: it follows the theme in customize-v2.js.
    await page.evaluate((missing) => {
      window.__n2 = { hiddenLight: 0, retries: 0, on: true };
      const tick = () => {
        const el = document.querySelector('.home-hero > svg.home-hero-logo');
        if (el && document.documentElement.getAttribute('data-theme') !== 'dark') {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') window.__n2.hiddenLight++;
        }
        if (window.__n2.on) requestAnimationFrame(tick);
      };
      new MutationObserver((ms) => {
        for (const m of ms) {
          const ts = m.type === 'attributes' ? [m.target] : Array.from(m.addedNodes);
          for (const n of ts) if (n.nodeType === 1 && n.matches('img.home-hero-logo') && n.getAttribute('src') === missing) window.__n2.retries++;
        }
      }).observe(document.querySelector('.home-hero'), { childList: true, attributes: true, subtree: true, attributeFilter: ['src'] });
      requestAnimationFrame(tick);
    }, MISSING);
    await page.click('#darkModeToggle'); // back to light: the broken URL
    await page.waitForTimeout(500);
    await page.click('#darkModeToggle'); // dark again: its logo still shows
    await waitBrand(page, DARK);
    await page.click('#darkModeToggle'); // light once more
    await page.waitForTimeout(500);
    await page.evaluate(() => window.dispatchEvent(new Event('theme-refresh')));
    await page.waitForTimeout(500);
    const n2 = await page.evaluate(() => { window.__n2.on = false; return Object.assign({}, window.__n2); });
    const s = await heroState(page);
    await ctx.close();
    assert(n2.retries === 0, 'the hero tried the broken logo again ' + n2.retries + ' times');
    assert(n2.hiddenLight === 0, 'the SVG was hidden in ' + n2.hiddenLight + ' light frames');
    assert(s.svgShown && !s.img && !s.credit && s.h1 && !s.h1.srOnly, 'hero not on the default: ' + JSON.stringify({ svg: s.svgShown, img: s.img, h1: s.h1 }));
  });

  await step('with my nodes, "My Mesh" stays a visible heading under the logo', async () => {
    const res = await fetch(BASE + '/api/nodes?limit=1');
    const pk = ((await res.json()).nodes || [])[0].public_key;
    const { ctx, page } = await openPage(browser, { branding: BRANDING, theme: 'light', myNodes: [{ pubkey: pk, name: 'e2e', addedAt: Date.now() }] });
    await page.goto(BASE + '/#/home', { waitUntil: 'load' });
    await waitBrand(page, LIGHT);
    await page.waitForTimeout(400);
    const s = await heroState(page);
    await ctx.close();
    assert(s.h1 && s.h1.text === 'My Mesh' && !s.h1.srOnly && s.h1.w > 1, 'heading: ' + JSON.stringify(s.h1));
  });

  await browser.close();
  console.log('\n' + (passed + failed) + ' steps: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
