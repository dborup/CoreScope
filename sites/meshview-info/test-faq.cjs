// /faq: grouped <details> answers, a deep link opens its answer below the nav, every answer
// has a copy-link, the address follows the open question, every in-page and site link
// resolves, and every info page links to /faq/ from its footer. No external request.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { pages, start } = require('./site-server.cjs');
let site;
let browser;
const timeout = setTimeout(() => { console.error('TIMEOUT'); process.exit(1); }, 60000);
(async () => {
  site = await start();
  const origin = site.origin;
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const external = [], errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', r => { if (r.request().url().startsWith(origin)) return r.continue(); external.push(r.request().url()); return r.abort(); });

  for (const p of Object.keys(pages)) {
    await page.goto(origin + p + '/');
    assert.equal(await page.locator('footer a[href="/faq/"]').count(), 1, `${p}: one FAQ link in the footer`);
  }

  await page.goto(origin + '/faq/');
  const items = page.locator('details.faq-item');
  assert.equal(await items.count(), 45);
  assert.equal(await page.locator('details[open]').count(), 0, 'all answers closed without a hash');
  assert.equal(await page.locator('details.faq-item details, details.faq-item .faq-group').count(), 0, 'no answer nested inside another');
  const groups = await page.evaluate(() => [...document.querySelectorAll('.faq-group')].map(g => [g.id, g.querySelectorAll(':scope > details.faq-item').length]));
  assert.deepEqual(groups, [['kom-i-gang', 10], ['observer-og-mqtt', 11], ['kortet', 9], ['daekning-og-placering', 7], ['privatliv', 3], ['om-netvaerket', 5]]);
  const ids = await page.evaluate(() => [...document.querySelectorAll('[id]')].map(e => e.id));
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  const broken = await page.evaluate(() => [...document.querySelectorAll('a[href^="#"]')].map(a => a.getAttribute('href').slice(1)).filter(id => id && !document.getElementById(id)));
  assert.deepEqual(broken, [], 'in-page anchors resolve');
  for (const s of await page.locator('summary').all()) assert((await s.boundingBox()).height >= 44, 'summary target >= 44 px');

  // A tap opens an answer and the address then points at it; closing it clears the address again.
  const first = items.first();
  const firstId = await first.getAttribute('id');
  await first.locator('summary').tap();
  assert.equal(await first.evaluate(d => d.open), true);
  await page.waitForFunction(id => location.hash === '#' + id, firstId, { timeout: 2000 });
  await first.locator('summary').tap();
  await page.waitForFunction(() => !location.href.includes('#'), null, { timeout: 2000 });
  assert.equal(page.url(), origin + '/faq/', 'closing the answer leaves the plain page address');

  // Every answer ends with one copy-link to itself.
  const copyLinks = await page.evaluate(() => [...document.querySelectorAll('details.faq-item')].map(d => [d.id, [...d.querySelectorAll('.faq-a > .faq-link a')].map(a => a.getAttribute('href') + ' ' + a.textContent)]));
  assert.equal(copyLinks.length, 45);
  for (const [id, links] of copyLinks) assert.deepEqual(links, [`#${id} # Kopiér link til svaret`], `#${id} has one copy-link`);
  // The copy-link copies the full address of the answer, says so, and leaves the answer open
  // with its address in the address bar. The label comes back afterwards.
  const label = () => page.locator('#roller .faq-link a').textContent();
  await page.locator('#roller summary').tap();
  await page.locator('#roller .faq-link a').tap();
  await page.waitForFunction(() => document.querySelector('#roller .faq-link a').textContent === '✓ Link kopieret', null, { timeout: 2000 });
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), origin + '/faq/#roller', 'the full address is copied');
  assert.equal(page.url(), origin + '/faq/#roller');
  assert.equal(await page.locator('#roller').evaluate(d => d.open), true, 'copying keeps the answer open');
  await page.waitForFunction(() => document.querySelector('#roller .faq-link a').textContent === '# Kopiér link til svaret', null, { timeout: 4000 });
  // Without a usable clipboard the link points the reader at the address bar instead.
  for (const mode of ['missing', 'denied']) {
    await page.evaluate(m => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: m === 'missing' ? undefined : { writeText: () => Promise.reject(new Error('denied')) } }), mode);
    await page.locator('#roller .faq-link a').tap();
    await page.waitForFunction(() => document.querySelector('#roller .faq-link a').textContent === 'Kopiér adressen fra adresselinjen', null, { timeout: 2000 });
    assert.equal(page.url(), origin + '/faq/#roller', `clipboard ${mode}: the address bar has the answer's address`);
    await page.goto('about:blank');
    await page.goto(origin + '/faq/');
    await page.locator('#roller summary').tap();
    assert.equal(await label(), '# Kopiér link til svaret');
  }

  // A deep link opens its answer and shows it below the sticky nav; an in-page link does too.
  await page.goto('about:blank');
  await page.goto(origin + '/faq/#hash-storrelse');
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#hash-storrelse').evaluate(d => d.open), true, 'deep link opens the answer');
  // The linked question is marked with the accent colour; the others are not.
  const borders = await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('span'));
    probe.style.color = 'var(--accent)';
    const accent = getComputedStyle(probe).color;
    probe.remove();
    const border = id => getComputedStyle(document.getElementById(id)).borderTopColor;
    return { accent, target: border('hash-storrelse'), other: border('roller') };
  });
  assert.equal(borders.target, borders.accent, 'the linked question has the accent border');
  assert.notEqual(borders.other, borders.accent, 'other questions keep the normal border');
  // A deep link must land below the sticky nav: every question's scroll margin covers the nav height.
  // The nav wraps onto more rows on a narrow phone, so the narrow widths are measured too.
  for (const width of [320, 375, 390]) {
    await page.setViewportSize({ width, height: 740 });
    await page.goto('about:blank');
    await page.goto(origin + '/faq/#hash-storrelse');
    await page.evaluate(() => document.fonts.ready);
    const nav = await page.locator('nav').evaluate(n => n.getBoundingClientRect().height);
    const margins = await page.evaluate(() => [...document.querySelectorAll('details.faq-item, .faq-group')].map(e => parseFloat(getComputedStyle(e).scrollMarginTop)));
    assert(margins.every(m => m >= nav), `${width} px: scroll margin ${Math.min(...margins)} px covers the ${nav} px nav`);
    const top = await page.waitForFunction(() => {
      const d = document.getElementById('hash-storrelse');
      const t = d.getBoundingClientRect().top;
      return Math.abs(t - parseFloat(getComputedStyle(d).scrollMarginTop)) <= 2 ? t : false;
    }, null, { timeout: 5000 }).then(h => h.jsonValue());
    assert(top >= nav, `${width} px: the linked question lands below the ${nav} px nav (top ${top})`);
  }
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto(origin + '/faq/');
  await page.locator('#roller a[href="#observer"]').evaluate(a => a.closest('details').open = true);
  await page.locator('#roller a[href="#observer"]').tap();
  await page.waitForFunction(() => document.getElementById('observer').open);
  // Tapping the same in-page link again after closing the answer reopens it (the hash does not change).
  await page.locator('#observer').evaluate(d => { d.open = false; });
  await page.locator('#roller a[href="#observer"]').tap();
  await page.waitForFunction(() => document.getElementById('observer').open, null, { timeout: 2000 });
  // A link to an answer that is already open leaves it open (no toggle).
  await page.locator('#roller a[href="#observer"]').tap();
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#observer').evaluate(d => d.open), true, 'a link to an open answer keeps it open');
  // Mouse and keyboard reopen it too, not only touch.
  await page.locator('#observer').evaluate(d => { d.open = false; });
  await page.locator('#roller a[href="#observer"]').click();
  await page.waitForFunction(() => document.getElementById('observer').open, null, { timeout: 2000 });
  await page.locator('#observer').evaluate(d => { d.open = false; });
  await page.locator('#roller a[href="#observer"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.getElementById('observer').open, null, { timeout: 2000 });
  // Reduced motion: a re-tap jumps to the answer at once (no smooth scroll), and it lands below the nav.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('#observer').evaluate(d => { d.open = false; });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator('#roller').evaluate(d => { d.open = true; });
  await page.locator('#roller a[href="#observer"]').tap();
  const landed = await page.evaluate(() => new Promise(r => requestAnimationFrame(() => r(document.getElementById('observer').getBoundingClientRect().top))));
  const navH = await page.locator('nav').evaluate(n => n.getBoundingClientRect().height);
  const margin = await page.locator('#observer').evaluate(d => parseFloat(getComputedStyle(d).scrollMarginTop));
  assert(Math.abs(landed - margin) <= 2 && margin >= navH, `re-tapped answer lands at once at its ${margin} px scroll margin, below the ${navH} px nav (top ${landed})`);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Facts fixed after review: repeaters get the longer grace period, hidden is not deleted,
  // and hashtag channels are readable by anyone who knows the name.
  const text = id => page.locator('#' + id).evaluate(d => d.textContent.replace(/\s+/g, ' '));
  // The numbers are meshview.dk's: healthThresholds infraSilentHours 250 and nodeSilentHours 92
  // (the map greys a node at the silent threshold), retention nodeDays 7 and packetDays 30.
  const grey = await text('graa-noder');
  assert(!/repeatere skal høres oftere/i.test(grey), 'repeaters are not the ones that must be heard more often');
  assert(/ca\. 4 døgn for companions/.test(grey) && /ca\. 10 døgn for repeatere og room servers/.test(grey), 'map grey thresholds per role');
  assert(/i 7 dage, forsvinder helt fra kortet/.test(grey), 'nodes leave the map after 7 days');
  const hide = await text('skjul-node');
  assert(/ikke det samme som at slette/.test(hide) && !/fjerner/.test(hide), 'hiding is not presented as removal');
  // #1023 M1/M2: hidden adverts are no longer served on the packets page or Live.
  assert(!/ligger på pakkesiden/.test(hide) && !/vises også på Live-siden/.test(hide), 'hidden adverts are not claimed to stay on the packets page or Live');
  assert(/dens adverts vises hverken på pakkesiden eller Live-siden\. Det gælder også de adverts, den sendte før omdøbningen/.test(hide), 'hidden adverts, also pre-rename ones, are off the packets page and Live');
  assert(/står den ikke med navn i ruten/.test(hide), 'a hidden relay is not named as a hop');
  assert(/gemt som før, til de udløber efter 30 dage/.test(hide) && /omdøber du noden tilbage, vises den og alle dens adverts igen/.test(hide), 'packets are kept 30 days and a rename back shows them again');
  assert(/andre, der lytter med, kan stadig se navn og position/.test(hide), 'adverts are still public on air');
  // #1023 M3 (#1104): analytics and tools no longer name a hidden node; observers stay public.
  assert(!/Enkelte node- og analysevisninger/.test(hide) && /Analytics og Værktøjer nævner den heller ikke som node/.test(hide), 'analytics and tools do not name a hidden node');
  assert(/Er noden også observer, vises den stadig som observer med navn og position/.test(hide), 'a hidden node that is an observer is still shown as an observer');
  assert(/Tællinger og grafer medregner stadig dens trafik/.test(hide), 'counts and charts still include a hidden node\'s traffic');
  assert(/forsvinder den fra MeshViews nodekort, nodeliste og søgning/.test(hide) && !/slettes helt/.test(hide), 'hiding is scoped to the node map, list and search');
  assert(/Direkte beskeder mellem to noder er krypteret, og MeshView kan ikke læse dem/.test(await text('beskeder')), 'DMs are not readable');
  const msgs = await text('beskeder');
  assert(/alle, der kender navnet, kan derfor læse med/i.test(msgs), 'hashtag channel keys come from the name');
  assert(/privat kanal med din egen nøgle\. Den kan MeshView ikke læse/.test(msgs), 'a private channel with its own key is not readable');
  const data = await text('hvilke-data');
  assert(/Pakker, også kanalbeskeder, gemmes i 30 dage/.test(data), 'packet retention');
  assert(/navn, nøgle og sidste position gemmes stadig/.test(data) && /Ping Scores gemmer navnet/.test(data), 'says what is kept');
  assert(/En observer, der ikke har sendt data i 7 dage, vises ikke længere/.test(data), 'observer hide threshold');
  assert(/Node Changes\. Det slettes ikke automatisk/.test(data), 'name and position history is kept (nodeChangeDays 0)');
  // Owner 2026-12-10: MeshView cannot delete node data, so no answer offers deletion on request.
  const allAnswers = await page.locator('details.faq-item').evaluateAll(ds => ds.map(d => d.textContent.replace(/\s+/g, ' ')).join(' '));
  assert(!/slettet, så skriv/.test(allAnswers) && !/Vil du have den væk med det samme/.test(allAnswers), 'no answer offers deletion on request');
  assert(/MeshView kan ikke slette data om enkelte noder/.test(data) && /udløber som beskrevet ovenfor/.test(data), 'privacy: data cannot be deleted, it expires');
  assert(/MeshView kan ikke slette data om enkelte noder/.test(hide), 'hiding: deletion is not possible');
  const ghost = await text('spoegelse');
  assert(/kan ikke fjernes før tid/.test(ghost) && !/med det samme/.test(ghost), 'a ghost node cannot be removed early');
  assert(/genkende den i en pakkes rute/.test(await text('set-hoert')), 'last seen also moves on a recognised hop');
  const gone = await text('repeater-forsvinder');
  assert(/i 7 dage, forsvinder den fra kortet/.test(gone) && !/grå/.test(gone), 'repeater removal matches #graa-noder (removed before it greys)');
  assert(/ikke kun preset-navnet/.test(await text('radio-indstillinger')) && /coding rate 8/.test(await text('radio-indstillinger')), 'radio values incl. coding rate');
  // Observer server address matches the observer guide.
  const guideServer = fs.readFileSync(path.join(__dirname, 'observer.html'), 'utf8').match(/wss:\/\/[^\s<"]+/)[0];
  const faqText = await page.locator('details.faq-item').evaluateAll(ds => ds.map(d => d.textContent).join(' '));
  const esc = guideServer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert(new RegExp(esc + '(?![\\w/:.-])').test(faqText), 'FAQ names exactly the same observer server as /observer');

  // Reduced motion turns smooth scrolling off.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior), 'auto');
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Site-relative links point at pages that exist. "/#/…" is a view in the app, not an info page.
  const hrefs = await page.evaluate(() => [...new Set([...document.querySelectorAll('a[href^="/"]')].map(a => a.getAttribute('href')))]);
  const rel = [...new Set(hrefs.filter(h => !h.startsWith('/#/')).map(h => h.split('#')[0]))];
  assert(rel.length >= 6, 'the FAQ links to the other info pages');
  for (const href of rel) {
    const r = await page.request.get(origin + href, { maxRedirects: 0 });
    assert.equal(r.status(), 200, `${href} exists`);
  }
  assert.deepEqual(external, [], 'no external request');
  assert.deepEqual(errors, []);
  console.log('PASS: /faq 45 answers, deep links open answers below the nav, copy-links and the address follow the open answer, links resolve, footer link on every page');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  if (site) await site.close();
  clearTimeout(timeout);
});
