'use strict';
/* #1977 part 2: Tools › What does a message cost?
 *
 * Two Go servers of its own on migrated copies of the fixture with
 * test-fixtures/seed-1966-airtime-groups.sql,
 * test-fixtures/seed-1977-airtime-route.sql and
 * test-fixtures/seed-1977-message-cost.sql (readable channel messages by
 * scope, private messages by flood):
 *   A  hashRegions #land, #land-east, #land-town, #land-north (groups on);
 *   B  analytics.airtimeGroups.enabled false.
 * Checks:
 *   - the answer's costs equal an independent count of A's rows over all
 *     data (scripts/airtime-groups-check-1966.js), the whole groups too;
 *   - 1280x800 and 375x560, light (real input from Tools, then the card)
 *     and dark (deep link): the Tools header, the four cards (the widest,
 *     no scope, a region, the local one) as the page's own model gives
 *     them from the answer, one dot picture per card with its label and
 *     the dots' colours from the theme, the summary and the advice, the
 *     first card's airtime on the first screen above the bottom bar, the
 *     plain words under it, 44 px targets on a phone, no sideways scroll,
 *     one share request; Advert and Fetch data by tap or click with
 *     ?send= in the address; another scope picked with ?scope=, kept on a
 *     reload; screenshots when E2E_SCREENSHOT_DIR is set;
 *   - wide screens (1280) put the cards two by two, the phone (375) one
 *     under another; the plain words say #wardriving is left out;
 *   - stray days (the seed's four ACKs with old times, apart from the
 *     rest): the answer lists them, the Airtime tab's days chart leaves
 *     them out with a note, and the period under the figures starts after
 *     them; the seed's held day (13 days ago, apart from the rest but with
 *     real airtime) stays in both. The dates come from the database and
 *     the days apart from the count's day rows, so the suite holds on the
 *     fixture as CI prepares it (scripts/prepare-e2e-fixture.sh moves the
 *     fixture's own packets to today) and on the raw one, on any date;
 *   - the Airtime tab's sentence links to the page;
 *   - B: the page says the figures are switched off.
 *
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1977-message-cost-e2e.js
 *
 * E2E_PORT_BASE (default 19785) is the first port tried; E2E_FIXTURE_DB is
 * the fixture to copy.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
process.env.E2E_PORT_BASE = process.env.E2E_PORT_BASE || '19785';
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');
const { countGroups, compare } = require('./scripts/airtime-groups-check-1966');


// #2060: the picture's price for the widest scope, no scope and the local
// scope, read from the page (run inside the browser) and checked here.
const PICTURE_STATE = () => {
  const g = document.querySelector('.mc-picture');
  if (!g) return null;
  const track = el => el.querySelector('.mc-bar').getBoundingClientRect().width;
  return {
    titles: [...document.querySelectorAll('.mc-picture-title')].map(e => e.textContent),
    labelledby: document.querySelector('.mc-picture-rows').getAttribute('aria-labelledby'),
    titleId: document.querySelector('.mc-picture-title').id,
    notes: [...document.querySelectorAll('.mc-other-note')].map(e => e.textContent),
    rows: [...g.querySelectorAll('.mc-picture-row')].map(r => ({
      scope: r.dataset.scope,
      label: r.querySelector('.mc-other-label').textContent,
      text: r.querySelector('.mc-other-secs').textContent,
      fill: r.querySelector('.mc-bar-fill').getBoundingClientRect().width,
      track: track(r),
      right: Math.max(r.querySelector('.mc-other-label').getBoundingClientRect().right, r.querySelector('.mc-other-secs').getBoundingClientRect().right),
    })),
    others: [...document.querySelectorAll('.mc-others > li:not(.mc-picture)')].map(r => ({ fill: r.querySelector('.mc-bar-fill').getBoundingClientRect().width, track: track(r) })),
    sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    width: innerWidth,
  };
};
function checkPicture(p, m, width) {
  assert(p, 'the picture group is there');
  assert.deepEqual(p.titles, ['A picture (IM3 or IM4) as channel data'], 'one heading');
  assert.equal(p.labelledby, p.titleId, 'the rows are named by the heading');
  assert.equal(p.notes.filter(n => n.includes('Calculated, not measured.')).length, 1, 'said once');
  assert.deepEqual(p.rows.map(r => r.scope), m.picture.rows.map(r => r.scope), 'widest, no scope, local');
  assert.deepEqual(p.rows.map(r => r.label), m.picture.rows.map(r => r.label), 'each row says its scope and its repeaters');
  assert.deepEqual(p.rows.map(r => r.text), m.picture.rows.map(r => r.text));
  assert(p.rows.every(r => r.right <= p.width), 'rows fit the screen');
  assert.equal(p.sideways, 0, 'no sideways scroll');
  // One scale: bars in proportion to the seconds, the widest the longest.
  const all = p.rows.concat(p.others);
  const modelFrac = m.others.map(r => r.frac).concat(m.picture.rows.map(r => r.frac));
  const shown = p.others.concat(p.rows);
  shown.forEach((b, i) => assert(Math.abs(b.fill / b.track - Math.max(0.02, modelFrac[i])) < 0.03 || b.fill >= 4, 'bar ' + i));
  assert(p.rows[0].fill >= Math.max.apply(null, all.map(r => r.fill)) - 0.5, 'the widest scope\'s picture is the longest bar');
  assert(Math.min.apply(null, all.map(r => r.fill)) >= 4, 'the smallest bar can be seen: ' + Math.min.apply(null, all.map(r => r.fill)));
}

const SEEDS = ['test-fixtures/seed-1966-airtime-groups.sql', 'test-fixtures/seed-1977-airtime-route.sql', 'test-fixtures/seed-1977-message-cost.sql'];
const SCOPES = ['#land', '#land-east', '#land-town', '#land-north'];
const SHARE = '/api/analytics/relay-airtime-share';
const PAGE = '/#/tools/message-cost';
const sql = (db, q) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, q]).toString().trim();
const dayAfter = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
// The days apart, counted here on their own from the count's day rows by
// the words of the rule (#1977): the stretches of consecutive days before
// the newest one whose days together hold under 1 % of the busiest day's
// airtime. days: oldest first.
function apartOf(days) {
  const top = days.reduce((m, d) => Math.max(m, d.total), 0);
  if (!(top > 0)) return [];
  const runs = [];
  for (const d of days) {
    const n = Math.round(Date.parse(d.date + 'T00:00:00Z') / 86400e3), r = runs[runs.length - 1];
    if (r && n === r.last + 1) { r.days.push(d); r.last = n; } else runs.push({ last: n, days: [d] });
  }
  return runs.slice(0, -1).filter(r => r.days.reduce((a, d) => a + d.total, 0) * 100 < top).flatMap(r => r.days.map(d => d.date));
}
// Filled in by the first check, from server A's database: the seed's stray
// days (four ACKs with old times) and held day (seed-1977-message-cost.sql),
// the days apart and the days the page shows.
let STRAYS, HELD, APART, SHOWN;

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1977-cost-'));
  const shots = process.env.E2E_SCREENSHOT_DIR || '';
  let A, B, browser, passed = 0;
  const next = srv => { process.env.E2E_PORT_BASE = String(Number(new URL(srv.base).port) + 1); };
  try {
    A = await startServer(serverBin, path.join(scratch, 'a'), undefined, SEEDS, { hashRegions: SCOPES });
    next(A);
    B = await startServer(serverBin, path.join(scratch, 'b'), undefined, SEEDS, { analytics: { airtimeGroups: { enabled: false } } });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });

    async function check(name, run, opts = {}) {
      const { width = 1280, height = 800, theme = 'light', base = A.base } = opts;
      const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: width <= 640, isMobile: width <= 640 });
      await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
      await ctx.addInitScript(t => {
        localStorage.setItem('meshcore-theme', t);
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      }, theme);
      const page = await ctx.newPage();
      const errors = [];
      const shares = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('response', async r => {
        const u = new URL(r.url());
        if (u.pathname !== SHARE) return;
        const entry = { window: u.searchParams.get('window') || '', status: r.status() };
        shares.push(entry);
        try { entry.json = await r.json(); } catch (_) { /* aborted */ }
      });
      page.setDefaultTimeout(20000);
      try {
        await run(page, { base, shares, width, height, theme });
        assert.deepEqual(errors, [], 'page errors');
        passed++;
        console.log('  ✓ ' + name);
      } finally { await ctx.close(); }
    }
    const press = (page, sel, width) => width <= 640 ? page.locator(sel).first().tap() : page.locator(sel).first().click();
    const drawn = page => page.waitForFunction(() => document.querySelector('.mc-page .mc-body') && !/Loading/.test(document.querySelector('.mc-body').textContent));

    await check('the answer\'s costs agree with an independent count of the rows', async () => {
      const answer = await (await fetch(A.base + SHARE)).json();
      const db = path.join(scratch, 'a', 'fixture.db');
      const mine = countGroups(db, { scopes: SCOPES });
      assert.deepEqual(compare(mine, answer), []);
      STRAYS = sql(db, 'SELECT substr(first_seen, 1, 10) FROM transmissions WHERE id BETWEEN 1979100 AND 1979103 ORDER BY first_seen').split('\n');
      HELD = sql(db, 'SELECT DISTINCT substr(first_seen, 1, 10) FROM transmissions WHERE id BETWEEN 1979200 AND 1979239');
      APART = apartOf(mine.days);
      SHOWN = mine.days.map(d => d.date).filter(d => !APART.includes(d));
      const c = answer.groups.costs;
      const key = s => s.kind === 'named' ? s.name : s.kind;
      assert.deepEqual(c.scopes.map(key), ['#land', 'none', '#land-east', 'other', '#land-town'], 'by airtime; #land-north under 50');
      assert.equal(c.scopesUnder, 1);
      // The stray days are in the answer and apart; the held day is in it,
      // apart from the rest (no packets the day before or after), and not.
      const days = answer.groups.days.map(d => d.date);
      assert.equal(STRAYS.length, 4);
      assert.deepEqual(days.filter(d => STRAYS.includes(d)), STRAYS, days.join());
      assert(STRAYS.every(d => APART.includes(d)), 'the stray days are apart: ' + APART.join());
      assert(/^\d{4}-\d\d-\d\d$/.test(HELD) && days.includes(HELD) && !days.includes(dayAfter(HELD, -1)) && !days.includes(dayAfter(HELD, 1)), 'the held day stands alone: ' + days.join());
      assert(!APART.includes(HELD) && SHOWN.includes(HELD), 'a day apart with real airtime stays: ' + APART.join());
      // #1977 part 3: the server marks the days apart (one rule,
      // agApartDays), the same the rule gives here, none of them ahead of
      // the clock; they are in no hour of the day: a stray adds no day to
      // its hour.
      assert.deepEqual(answer.groups.days.filter(d => d.apart).map(d => d.date), APART, 'the days apart, by the rule');
      assert(answer.groups.days.every(d => d.ahead === false), 'no day ahead of the clock');
      assert.equal(answer.groups.apartPct, 1);
      const kept = answer.groups.days.filter(d => !d.apart).length;
      assert(answer.groups.hours.days.every(n => n <= kept), `days per hour ${answer.groups.hours.days.join()} over ${kept} days not apart`);
      assert.deepEqual(c.scopes.map(s => s.repeaters.median), [42, 19, 14, 6, 4]);
      assert(c.private && c.private.messages >= 60 && c.advert && c.fetchFlood && c.fetchDirect.packets > 0);
    });

    for (const [width, height, theme] of [[1280, 800, 'light'], [1280, 800, 'dark'], [375, 560, 'light'], [375, 560, 'dark']]) {
      await check(`${width}x${height} ${theme}: four scopes side by side, what you send, the address`, async (page, { base, shares }) => {
        if (theme === 'light') {
          // Real input: Tools, then the card.
          await page.goto(base + '/#/tools');
          await page.waitForSelector('[data-testid="tools-message-cost-card"]');
          await press(page, '[data-testid="tools-message-cost-card"]', width);
        } else {
          await page.goto(base + PAGE);
        }
        await drawn(page);
        assert.equal(await page.evaluate(() => location.hash), '#/tools/message-cost');
        assert.equal(shares.length, 1, 'one share request: ' + JSON.stringify(shares.map(s => s.window)));
        const answer = shares[0].json;
        const m = await page.evaluate(a => window.MessageCost.model(a, window.MessageCost.parseView({})), answer);
        const s = await page.evaluate(() => {
          const v = name => { const d = document.createElement('div'); d.style.color = 'var(' + name + ')'; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; };
          const secs = document.querySelector('.mc-card-secs').getBoundingClientRect();
          const tab = document.querySelector('[data-bottom-nav-tab="more"]');
          const visible = tab && tab.getBoundingClientRect().height > 0;
          return {
            title: document.title,
            header: [...document.querySelectorAll('.mc-page > .tools-header > *')].map(e => e.tagName + ':' + e.textContent),
            cards: [...document.querySelectorAll('.mc-card')].map(c => ({
              key: c.dataset.card,
              title: c.querySelector('.mc-card-title').textContent,
              secs: c.querySelector('.mc-card-secs').textContent,
              line: c.querySelector('.mc-card-line').textContent,
              dots: c.querySelector('svg.mc-dots') ? c.querySelector('svg.mc-dots').getAttribute('aria-label') : '',
              role: c.querySelector('svg.mc-dots') ? c.querySelector('svg.mc-dots').getAttribute('role') : '',
              colour: c.querySelector('svg.mc-dots') ? getComputedStyle(c.querySelector('svg.mc-dots circle')).fill : '',
            })),
            tip: document.querySelector('.mc-tip').textContent,
            others: [...document.querySelectorAll('.mc-others > li:not(.mc-picture) .mc-other-label')].map(e => e.textContent),
            foot: document.querySelector('.mc-foot').textContent,
            warning: v('--warning'), success: v('--success'), accent: v('--accent'),
            secs: { top: secs.top, bottom: secs.bottom }, barTop: visible ? tab.getBoundingClientRect().top : innerHeight,
            scrollY,
            sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            boxes: [...document.querySelectorAll('.mc-card')].map(c => { const r = c.getBoundingClientRect(); return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width) }; }),
            pageWidth: document.querySelector('.mc-page').getBoundingClientRect().width,
            small: [...document.querySelectorAll('.mc-page button, .mc-page select, .mc-page a')].filter(e => e.getBoundingClientRect().height && e.getBoundingClientRect().height < 43.5).map(e => e.textContent),
          };
        });
        assert.equal(s.title.split(' ')[0] + ' ' + s.title.split(' ')[1], 'What does', 'the tab title: ' + s.title);
        assert.deepEqual(s.header, ['H2:What does a message cost?', 'P:Every repeater that passes your message on uses airtime. Choose what you send, and see how far it goes.']);
        assert.deepEqual(s.cards.map(c => c.key), ['#land', 'none', '#land-east', '#land-town']);
        assert.deepEqual(s.cards.map(c => c.secs), m.cards.map(c => c.secondsText), 'the page\'s own model');
        assert.deepEqual(s.cards.map(c => c.title), ['#land', 'No scope', '#land-east', '#land-town']);
        assert.equal(s.cards[0].line, 'typically 42 repeaters (middle half 36–48), from 200 messages');
        assert.deepEqual(s.cards.map(c => c.dots), ['42 dots, one for each repeater', '19 dots, one for each repeater', '14 dots, one for each repeater', '4 dots, one for each repeater']);
        assert(s.cards.every(c => c.role === 'img'));
        assert.equal(s.cards[0].colour, s.warning, 'the widest in --warning');
        assert.equal(s.cards[1].colour, s.accent);
        assert.equal(s.cards[3].colour, s.success, 'the local one in --success');
        const ratio = m.summary.map(p => p.text != null ? p.text : p.name).join('');
        assert.match(ratio, /^One message to #land costs as much airtime as about (ten|11|eleven) to #land-town\.$/);
        assert(s.tip.includes(ratio) && s.tip.includes('Use the smallest scope that reaches the people you write to.'));
        assert.deepEqual(s.others, ['Advert that spreads', 'Private message, route not known', 'Fetch data, sent to the whole mesh', 'Fetch data, known route']);
        checkPicture(await page.evaluate(PICTURE_STATE), m, width);
        for (const t of ['One dot is one repeater we saw pass it on; there may be more.', 'Scopes far from our observers look smaller than they are.', 'not silent for that long',
          'Channel messages in #wardriving are left out of the message counts, so a scope used mostly by wardriving can be missing from the list.']) assert(s.foot.includes(t), t);
        // The period runs over the days shown: it starts after the stray
        // days, at the first day kept (the held day or an older one with
        // real airtime, such as the raw fixture's own day).
        const first = new Date(SHOWN[0] + 'T00:00:00Z'), last = new Date(answer.groups.days[answer.groups.days.length - 1].date + 'T00:00:00Z');
        const fmt = (t, o) => t.toLocaleDateString('en-GB', Object.assign({ timeZone: 'UTC' }, o));
        const period = 'Measured ' + (first.getUTCMonth() === last.getUTCMonth() ? fmt(first, { day: 'numeric' }) : fmt(first, { day: 'numeric', month: 'long' })) + '–' + fmt(last, { day: 'numeric', month: 'long' }) + '.';
        assert(!STRAYS.includes(SHOWN[0]) && SHOWN[0] <= HELD, 'the period starts at a day kept, the held day at the latest: ' + SHOWN[0]);
        assert(s.foot.includes(period), period + ' in ' + s.foot);
        // Two by two on a wide screen, one under another on a phone.
        const [c0, c1, c2, c3] = s.boxes;
        if (width >= 900) {
          assert(s.pageWidth > 900, 'the page widens: ' + s.pageWidth);
          assert(c0.top === c1.top && c2.top === c3.top && c2.top > c0.top, 'two rows: ' + JSON.stringify(s.boxes));
          assert(c0.left === c2.left && c1.left > c0.left + c0.width - 1 && Math.abs(c0.width - c1.width) <= 1, 'two columns: ' + JSON.stringify(s.boxes));
        } else {
          assert(s.boxes.every((b, i) => b.left === c0.left && b.width === c0.width && (i === 0 || b.top > s.boxes[i - 1].top)), 'one column: ' + JSON.stringify(s.boxes));
        }
        assert.equal(s.scrollY, 0);
        assert(s.secs.top >= 0 && s.secs.bottom <= s.barTop, 'the first card\'s airtime on the first screen: ' + JSON.stringify(s.secs) + ' ' + s.barTop);
        if (width <= 640) {
          assert(s.barTop < height, 'the bottom bar is there on a phone');
          assert.deepEqual(s.small, [], 'touch targets under 44px');
        }
        assert.equal(s.sideways, 0, 'no sideways scroll');
        if (shots) {
          // after the page's fade-in
          await page.waitForFunction(() => getComputedStyle(document.getElementById('app')).opacity === '1');
          await page.waitForTimeout(400);
          await page.screenshot({ path: path.join(shots, `1977-cost-${width}-${theme}-first.png`) });
        }
        if (shots) await page.screenshot({ path: path.join(shots, `1977-cost-${width}-${theme}-full.png`), fullPage: true });

        // Compare with changes only the local row.
        const before = await page.evaluate(PICTURE_STATE);
        await page.selectOption('#mc-scope', 'other');
        await page.waitForFunction(() => /scope=other/.test(location.hash));
        const after = await page.evaluate(PICTURE_STATE);
        const mo = await page.evaluate(a => window.MessageCost.model(a, window.MessageCost.parseView({ scope: 'other' })), answer);
        assert.deepEqual(after.rows.slice(0, 2), before.rows.slice(0, 2), 'the widest scope and no scope stay');
        assert.equal(after.rows[2].scope, 'Other scopes');
        assert.equal(after.rows[2].label, mo.picture.rows[2].label);
        assert.notEqual(after.rows[2].label, before.rows[2].label);
        if (shots) await page.screenshot({ path: path.join(shots, `2060-picture-${width}-${theme}.png`), fullPage: true });
        // Another scope, in the address and kept on a reload.
        await page.selectOption('#mc-scope', 'other');
        await page.waitForFunction(() => /scope=other/.test(location.hash));
        assert.equal(await page.locator('.mc-card').last().getAttribute('data-card'), 'other');
        assert.match(await page.locator('.mc-tip-main').textContent(), /to Other scopes\.$/);
        await page.reload();
        await drawn(page);
        assert.equal(await page.locator('.mc-card').last().getAttribute('data-card'), 'other');
        assert.equal(await page.locator('#mc-scope').inputValue(), 'other');

        // What you send: Advert, then Fetch data.
        await press(page, '.mc-seg-btn[data-send="advert"]', width);
        await page.waitForFunction(() => /send=advert/.test(location.hash));
        assert.deepEqual(await page.locator('.mc-card').evaluateAll(cs => cs.map(c => c.dataset.card)), ['advert', 'zero']);
        assert.equal(await page.locator('.mc-seg-btn[data-send="advert"]').getAttribute('aria-pressed'), 'true');
        await press(page, '.mc-seg-btn[data-send="fetch"]', width);
        await page.waitForFunction(() => /send=fetch/.test(location.hash));
        assert.deepEqual(await page.locator('.mc-card').evaluateAll(cs => cs.map(c => c.dataset.card)), ['flood', 'direct']);
        assert.match(await page.locator('[data-card="direct"] .mc-card-secs').textContent(), /^about /);
        assert.equal(await page.locator('[data-card="direct"] svg').getAttribute('class'), 'mc-dots mc-dots-estimate');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
        if (shots) await page.screenshot({ path: path.join(shots, `1977-cost-${width}-${theme}-fetch.png`) });
        assert.equal(shares.filter(x => x.window === '').length, 2, 'one request a load, none per click');
      }, { width, height, theme });
    }

    for (const [width, height, theme] of [[1280, 800, 'light'], [375, 560, 'dark']]) {
      await check(`#2060 ${width}x${height} ${theme}: a picture of 100 s or more is said in minutes, one unit a row`, async (page, { base }) => {
        await page.route(u => new URL(u).pathname === SHARE, async route => {
          const r = await route.fetch();
          const j = await r.json();
          for (const sc of j.groups.costs.scopes) if (sc.name === '#land') sc.repeaters = { low: 150, median: 166, high: 180 };
          await route.fulfill({ response: r, json: j });
        });
        await page.goto(base + PAGE);
        await drawn(page);
        const p = await page.evaluate(PICTURE_STATE);
        assert.match(p.rows[0].text, /^about \d+\.\d–\d+\.\d min$/, p.rows[0].text);
        assert.match(p.rows[0].label, /^to #land, 166 repeaters$/);
        assert.match(p.rows[1].text, /^about \d+–\d+ s$/, 'under 100 s stays in seconds: ' + p.rows[1].text);
        assert.equal(p.sideways, 0);
        const nodes = await page.locator('.mc-picture-row').count();
        assert.equal(nodes, 3);
      }, { width, height, theme });
    }

    // PR#1991 review F3: a 60-character scope name (with markup in it)
    // wraps on a phone; the page does not widen and the name stays text.
    for (const [width, height] of [[375, 560], [360, 640]]) {
      await check(`${width}x${height}: a 60-character scope name wraps, no sideways scroll`, async (page, { base }) => {
        const long = ('#land-<img src=x onerror=window.__mcX=1>' + 'x'.repeat(60)).slice(0, 60);
        await page.route(u => new URL(u).pathname === SHARE, async route => {
          const r = await route.fetch();
          const j = await r.json();
          for (const sc of j.groups.costs.scopes) if (sc.name === '#land-town') sc.name = long;
          await route.fulfill({ response: r, json: j });
        });
        await page.goto(base + PAGE);
        await drawn(page);
        const s = await page.evaluate(n => {
          const tip = document.querySelector('.mc-tip').getBoundingClientRect();
          const names = [...document.querySelectorAll('.mc-tip .mc-name')];
          const label = [...document.querySelectorAll('.mc-other-label')].map(e => e.getBoundingClientRect().right);
          return {
            sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            named: names.some(e => e.textContent === n),
            inside: names.every(e => e.getBoundingClientRect().right <= tip.right + 0.5),
            labels: label.every(r => r <= innerWidth),
            img: document.querySelectorAll('.mc-page img').length,
            ran: window.__mcX === 1,
            last: document.querySelector('.mc-card:last-of-type .mc-card-title').textContent,
          };
        }, long);
        assert.equal(s.last, long, 'the local card has the long name');
        assert(s.named && s.inside, 'the name is in the summary and inside its box: ' + JSON.stringify(s));
        assert(s.labels, 'the Other things labels fit');
        assert.equal(s.sideways, 0, 'no sideways scroll');
        assert.equal(s.img, 0, 'the markup is text');
        assert.equal(s.ran, false);
      }, { width, height });
    }

    await check('the Airtime tab links to the page', async (page, { base }) => {
      await page.goto(base + '/#/analytics?tab=airtime');
      await page.waitForSelector('[data-part="groups"] .air-g-cost-link');
      // The days chart leaves the stray days out, with a note.
      const answer = await (await fetch(base + SHARE)).json();
      const rows = await page.locator('.air-g-day').evaluateAll(rs => rs.map(r => r.dataset.date));
      assert.deepEqual(rows, SHOWN);
      assert(rows.includes(HELD) && STRAYS.every(d => !rows.includes(d)), 'the held day stays, the stray days go: ' + rows.join());
      assert.equal(await page.locator('.air-g-apart').textContent(), APART.length + ' days apart from the others, with under 1% of the busiest day\'s airtime, are not shown; their airtime is in the figures above.');
      assert.match(await page.locator('.air-g-cost').textContent(), /^A channel message with a small scope costs far less airtime than one to the whole mesh: see What does a message cost\?$/);
      await page.locator('.air-g-cost-link').click();
      await drawn(page);
      assert.equal(await page.evaluate(() => location.hash), '#/tools/message-cost');
      assert.equal(await page.locator('.mc-card').count(), 4);
    });

    await check('switched off: the page says why', async (page, { base }) => {
      await page.goto(base + PAGE);
      await drawn(page);
      assert.match(await page.locator('.mc-message').textContent(), /analytics\.airtimeGroups is switched off/);
      assert.equal(await page.locator('.mc-card').count(), 0);
    }, { base: B.base, width: 375, height: 560 });

    console.log(`\n${passed} passed, 0 failed`);
  } catch (e) {
    console.error(e);
    if (A) console.error('server A log tail:\n' + A.log().slice(-3000));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    if (A) await stop(A.child);
    if (B) await stop(B.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
})();
