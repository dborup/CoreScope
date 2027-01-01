#!/usr/bin/env node
'use strict';

// #1908: MeshView Wire follows the site's design. The normal page wears the
// site's colours (light, dark and a customized theme), the lines sit in one
// card with a kind pill, and a dot beside the status line is green only
// while the page is live. Wall display keeps the terminal look exactly.
// /api/wire, /api/stats and /api/config/dagi are stubbed in the server's
// shapes, and the socket is a quiet one that stays open, so nothing on the
// way to the first lines waits on the server's timing (#1910 F6). The
// client config is the real one with wireEnabled and dagi set by the test.
//
// WIRE_WALL_PRINT=1 prints the wall's computed styles instead of checking
// them (how WALL below was taken from the page before #1908).

const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { installOffsiteStub } = require('./tests/e2e-offsite-stub');
const { settledFeedHeight } = require('./tests/e2e-wire-feed');
installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const key = i => (i + 1).toString(16).padStart(2, '0').repeat(32);
// Short names: a line never wraps, so the whole lines in view do not
// depend on the machine's monospace font.
const events = Array.from({ length: 14 }, (_, i) => ({
  id: 'e' + i, kind: i % 5 === 3 ? 'back' : 'new', big: i === 13,
  at: new Date(Date.UTC(2026, 11, 29, 1, i * 7, 52)).toISOString(),
  publicKey: key(i), name: 'Node ' + i, awayDays: i % 5 === 3 ? 15 : undefined,
}));

// GET /api/config/dagi, cut to one layer: the credit and a few kommuner.
const DAGI = {
  enabled: true,
  credit: 'Indeholder data fra Klimadatastyrelsen, DAGI, november 2026, CC BY 4.0 — data bearbejdet',
  layers: [{ layer: 'kommune', param: 'kommune', areas: [{ code: '0101', name: 'København' }, { code: '0147', name: 'Frederiksberg' }, { code: '0751', name: 'Aarhus' }] }],
};

// The terminal palette (wire.css before #1908): only the wall shows it.
const TERMINAL = ['rgb(10, 17, 14)', 'rgb(18, 35, 27)', 'rgb(228, 238, 231)', 'rgb(166, 187, 170)',
  'rgb(137, 224, 166)', 'rgb(255, 224, 145)', 'rgb(66, 98, 79)'];

// 390x844 showed 12 whole lines of these before #1908; the new page keeps
// at least as many.
const LINES_390 = 12;

// Every check runs and reports on its own, so a run on the old page shows
// each one red; the suite fails if any failed.
const failures = [];
async function check(name, fn) {
  try { await fn(); console.log('  ok   ' + name); } catch (err) {
    failures.push(name);
    console.log('  FAIL ' + name + ': ' + String(err.message).replace(/\s+/g, ' ').slice(0, 600));
  }
}

const SIZES = [
  { width: 375, height: 560 }, { width: 390, height: 844 },
  { width: 768, height: 1024 }, { width: 1280, height: 800 },
];

// socket: 'open' (a quiet socket that stays open) or 'closed' (every
// socket closes at once). reconnectMs sets the client config's
// wsReconnectMs, so no new socket comes during a check.
// lines: the events /api/wire answers with; fail: it answers 500.
async function open(browser, viewport, scheme, { socket = 'open', reconnectMs, lines = events, fail = false, locale = 'en-US' } = {}) {
  const phone = viewport.width < 700;
  const context = await browser.newContext({ viewport, colorScheme: scheme, isMobile: phone, hasTouch: phone, reducedMotion: 'reduce', locale, timezoneId: 'UTC' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // The handler keeps each open socket, so a test can close it.
  context.sockets = [];
  await context.routeWebSocket(/.*/, ws => { if (socket === 'closed') ws.close(); else context.sockets.push(ws); });
  await page.addInitScript(() => {
    // The swipe tips cover the controls on a phone.
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  });
  await page.route('**/api/config/client', async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.wireEnabled = true;
    body.dagi = true;
    if (reconnectMs) body.wsReconnectMs = reconnectMs;
    return route.fulfill({ response, json: body });
  });
  await page.route('**/api/config/dagi', route => route.fulfill({ json: DAGI }));
  await page.route('**/api/stats', route => route.fulfill({ json: { totalPackets: 42000, totalNodes: 2000, totalObservers: 37, packetsLastHour: 1412 } }));
  await page.route('**/api/wire?*', route => route.fulfill(fail ? { status: 500, body: 'Bad gateway' } : { json: { enabled: true, dagi: true, window: '24h', asOf: '2026-12-29T10:00:00Z', truncated: false, events: lines } }));
  return { context, page, errors };
}

async function arrive(page, hash, { goto = true } = {}) {
  if (goto) await page.goto(BASE + '/#/wire' + (hash || ''), { waitUntil: 'domcontentloaded' });
  else await page.evaluate(h => { location.hash = '#/wire' + h; }, hash || '');
  await until(page, 'the lines', n => document.querySelectorAll('.wire-line').length >= n, events.length);
  await until(page, 'the DAGI credit', () => (document.querySelector('.wire-credit')?.textContent || '').length > 20);
  await transitionsDone(page);
}

// A wait that, if it runs out, says what the page showed.
async function until(page, what, fn, arg) {
  try { await page.waitForFunction(fn, arg); } catch (err) {
    const shown = await page.evaluate(() => ({
      hash: location.hash, lines: document.querySelectorAll('.wire-line').length,
      status: document.querySelector('.wire-status')?.textContent || '', dot: document.querySelector('.wire-pulse')?.dataset.state || '',
      credit: (document.querySelector('.wire-credit')?.textContent || '').slice(0, 30),
    })).catch(() => ({}));
    throw new Error('waiting for ' + what + ': ' + err.message.split('\n')[0] + ' ' + JSON.stringify(shown));
  }
}

// The site's colours transition (the customizer applies the theme at
// start): read colours once they are done.
const transitionsDone = page => page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))));

// Contrast helpers, run in the page: the colour as drawn over the first
// opaque background up the tree.
const PAGE_HELPERS = () => {
  const parse = c => { const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(',').map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
  const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const backdrop = el => {
    const layers = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a === 1) break; }
    }
    return layers.reverse().reduce((under, top) => over(top, under), { r: 255, g: 255, b: 255, a: 1 });
  };
  const green = c => {
    const r = c.r / 255, g = c.g / 255, b = c.b / 255, max = Math.max(r, g, b), min = Math.min(r, g, b);
    if (max - min < 0.15 || max !== g) return false;
    const hue = 60 * ((b - r) / (max - min) + 2);
    return hue > 80 && hue < 170;
  };
  window.__wireDesign = { parse, over, ratio, backdrop, green };
};

// Every colour the page draws (text, background, visible border, focus
// outline, checkbox accent), with the element it came from.
function drawnColours(page) {
  return page.evaluate(() => {
    const out = [];
    const take = (el, pseudo) => {
      const cs = getComputedStyle(el, pseudo);
      if (pseudo && (cs.content === 'none' || cs.content === 'normal')) return;
      const where = el.className ? el.tagName + '.' + String(el.className).split(' ')[0] : el.tagName;
      out.push([where, 'color', cs.color], [where, 'background', cs.backgroundColor], [where, 'accent', cs.accentColor]);
      for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
        if (parseFloat(cs['border' + side + 'Width']) > 0 && cs['border' + side + 'Style'] !== 'none') out.push([where, 'border', cs['border' + side + 'Color']]);
      }
      if (cs.outlineStyle !== 'none') out.push([where, 'outline', cs.outlineColor]);
    };
    const root = document.querySelector('.wire-page');
    [root, ...root.querySelectorAll('*')].forEach(el => { if (el.getClientRects().length) { take(el); take(el, '::before'); } });
    return out;
  });
}

async function wholeLines(page) {
  await settledFeedHeight(page);
  return page.evaluate(() => {
    const s = document.querySelector('.wire-scroll').getBoundingClientRect();
    return [...document.querySelectorAll('.wire-line')].filter(l => { const r = l.getBoundingClientRect(); return r.top >= s.top - 1 && r.bottom <= s.bottom + 1; }).length;
  });
}

const dot = page => page.evaluate(async () => {
  // The site's colour transitions: read the dot once they are done.
  await Promise.all(document.getAnimations().map(a => a.finished.catch(() => {})));
  const p = document.querySelector('.wire-pulse');
  const cs = getComputedStyle(p, '::before');
  const h = window.__wireDesign;
  const fill = h.parse(cs.backgroundColor), edge = h.parse(cs.borderTopColor), bg = h.backdrop(p);
  const width = parseFloat(cs.width), ring = parseFloat(cs.borderTopWidth);
  return {
    shown: cs.content !== 'none' && cs.content !== 'normal' && cs.display !== 'none' && width >= 6,
    filled: !!fill && fill.a > 0 && ring * 2 < width,
    green: (!!fill && fill.a > 0 && h.green(h.over(fill, bg))) || (ring > 0 && !!edge && h.green(edge)),
    contrast: Math.max(fill && fill.a > 0 ? h.ratio(h.over(fill, bg), bg) : 0, ring > 0 && edge ? h.ratio(edge, bg) : 0),
    state: p.dataset.state || '',
  };
});

// 1. The site's colours at every size and theme: no terminal colour, no
// sideways scroll, 44 px targets, contrast, the card and the pills.
async function normalPage(browser, viewport, scheme) {
  const label = `${viewport.width}x${viewport.height} ${scheme}`;
  const { context, page, errors } = await open(browser, viewport, scheme);
  try {
    await arrive(page);
    await page.evaluate(PAGE_HELPERS);
    // The status line has its dot once the first answer is in.
    await page.waitForFunction(() => document.querySelector('.wire-pulse')?.dataset.state === 'live', null, { timeout: 5000 }).catch(() => {});

    await check(label + ': no terminal colour outside the wall display', async () => {
      const terminal = (await drawnColours(page)).filter(([, , c]) => TERMINAL.includes(c));
      assert.deepEqual(terminal, [], JSON.stringify(terminal.slice(0, 4)));
      if (scheme === 'light') assert.notEqual(await page.locator('.wire-page').evaluate(el => getComputedStyle(el).colorScheme), 'dark', 'controls forced dark');
    });
    await check(label + ': no sideways scroll', async () => {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    });

    // The site's own colours: the page on the site's background, the
    // heading in its text colour and font, the lines in one card with
    // rounded corners, still in the monospace font.
    await check(label + ': site background, heading, card and monospace lines', async () => {
      // The theme can still be applied after the first answer; wait until
      // the page shows the colours the site's variables hold now.
      await page.waitForFunction(() => {
        const css = name => { const probe = document.createElement('span'); probe.style.color = `var(${name})`; document.body.appendChild(probe); const c = getComputedStyle(probe).color; probe.remove(); return c; };
        return getComputedStyle(document.querySelector('.wire-scroll')).backgroundColor === css('--card-bg') && getComputedStyle(document.querySelector('.wire-head h2')).color === css('--text');
      }, null, { timeout: 3000, polling: 100 }).catch(() => {});
      await transitionsDone(page);
      const site = await page.evaluate(() => {
        const css = name => { const probe = document.createElement('span'); probe.style.color = `var(${name})`; document.body.appendChild(probe); const c = getComputedStyle(probe).color; probe.remove(); return c; };
        const card = getComputedStyle(document.querySelector('.wire-scroll'));
        const h2 = getComputedStyle(document.querySelector('.wire-head h2'));
        return {
          page: getComputedStyle(document.querySelector('.wire-page')).backgroundColor,
          heading: h2.color, text: css('--text'), headingFont: h2.fontFamily, siteFont: getComputedStyle(document.body).fontFamily,
          card: card.backgroundColor, cardBg: css('--card-bg'),
          border: card.borderLeftColor, siteBorder: css('--border'), borders: [card.borderTopWidth, card.borderRightWidth, card.borderBottomWidth, card.borderLeftWidth],
          radius: parseFloat(card.borderTopLeftRadius),
          lineFont: getComputedStyle(document.querySelector('.wire-message')).fontFamily, mono: getComputedStyle(document.querySelector('.wire-list')).fontFamily,
        };
      });
      assert.equal(site.page, 'rgba(0, 0, 0, 0)', 'the page paints its own background');
      assert.equal(site.heading, site.text, 'heading colour');
      assert.equal(site.headingFont, site.siteFont, 'heading font');
      assert.equal(site.card, site.cardBg, 'card background');
      assert.equal(site.border, site.siteBorder, 'card border');
      assert.deepEqual(site.borders, ['1px', '1px', '1px', '1px'], 'the card has a border all round');
      assert(site.radius >= 4, 'card corners ' + site.radius);
      assert(/mono/i.test(site.lineFont) && site.lineFont === site.mono, 'the lines keep the monospace font: ' + site.lineFont);
    });

    // The kind is a pill beside the time: a rounded frame in the text's
    // colour, the word inside it (the word is the sign, not the colour).
    await check(label + ': the kind is a pill beside the time', async () => {
      const pills = await page.evaluate(() => [...document.querySelectorAll('.wire-kind')].slice(-3).map(el => {
        const cs = getComputedStyle(el), t = el.parentElement.querySelector('time').getBoundingClientRect(), r = el.getBoundingClientRect();
        return { text: el.textContent, radius: parseFloat(cs.borderTopLeftRadius), border: parseFloat(cs.borderTopWidth), edge: cs.borderTopColor, color: cs.color, beside: Math.abs((r.top + r.bottom) / 2 - (t.top + t.bottom) / 2) <= 6 && r.left > t.right };
      }));
      for (const p of pills) {
        assert(p.radius >= 8 && p.border >= 1 && p.edge === p.color, 'not a pill: ' + JSON.stringify(p));
        assert(p.beside, 'not beside the time: ' + JSON.stringify(p));
      }
      assert.equal(pills.at(-1).text, 'Back · Big');
    });

    // Contrast: text at least 4.5 on what is behind it, the dot at least 3.
    await check(label + ': text contrast at least 4.5:1', async () => {
      const low = await page.evaluate(() => {
        const h = window.__wireDesign;
        const sel = ['.wire-head h2', '.wire-pulse', '.wire-line time', '.wire-row:not(.wire-big) .wire-kind', '.wire-big .wire-kind', '.wire-message', '.wire-credit', '.wire-controls .wire-button', '.wire-controls .wire-option'];
        const bad = [];
        for (const s of sel) for (const el of document.querySelectorAll(s)) {
          if (!el.getClientRects().length) continue;
          const bg = h.backdrop(el), fg = h.over(h.parse(getComputedStyle(el).color), bg), r = h.ratio(fg, bg);
          if (r < 4.5) bad.push(s + ' ' + el.textContent.trim().slice(0, 20) + ' ' + r.toFixed(2));
        }
        return bad;
      });
      assert.deepEqual(low, []);
    });
    await check(label + ': a green dot at least 3:1 while live', async () => {
      const live = await dot(page);
      assert(live.state === 'live' && live.shown && live.filled && live.green, JSON.stringify(live));
      assert(live.contrast >= 3, live.contrast.toFixed(2) + ':1');
    });

    // The site's floor for small text (#1668 M3): 14 px, or 12 px at
    // weight 500 or more.
    await check(label + ': pill, time and status line at least 12 px at weight 500', async () => {
      const small = await page.evaluate(() => ['.wire-kind', '.wire-line time', '.wire-pulse'].map(sel => {
        const cs = getComputedStyle(document.querySelector(sel));
        return [sel, parseFloat(cs.fontSize), Number(cs.fontWeight)];
      }).filter(([, size, weight]) => size < 14 && (size < 12 || weight < 500)));
      assert.deepEqual(small, []);
    });

    // The margins of the other pages under Tools (24 px; style.css
    // .tools-landing): at the sides, and above the heading except on a
    // phone, where 24 px would cost 390x844 its 12th whole line.
    await check(label + ': the margins of the Tools pages', async () => {
      const m = await page.evaluate(() => {
        const nav = document.querySelector('.top-nav').getBoundingClientRect(), h2 = document.querySelector('.wire-head h2').getBoundingClientRect();
        const card = document.querySelector('.wire-scroll').getBoundingClientRect();
        return { left: h2.left, right: innerWidth - card.right, top: h2.top - nav.bottom };
      });
      assert(Math.abs(m.left - 24) <= 0.5 && Math.abs(m.right - 24) <= 0.5, JSON.stringify(m));
      assert(Math.abs(m.top - (viewport.width <= 600 ? 16 : 24)) <= 0.5, JSON.stringify(m));
    });

    // Touch targets stay at 44 px.
    await check(label + ': 44 px targets', async () => {
      const small = await page.evaluate(() => [...document.querySelectorAll('.wire-controls .wire-button, .wire-controls .wire-option, .wire-controls select, .wire-line')]
        .filter(el => el.getClientRects().length).map(el => [el.textContent.trim().slice(0, 20), Math.round(el.getBoundingClientRect().height), Math.round(el.getBoundingClientRect().width)])
        .filter(([, h, w]) => h < 44 || w < 44));
      assert.deepEqual(small, []);
    });

    if (viewport.width === 390) {
      await check(label + ': at least ' + LINES_390 + ' whole lines in view', async () => {
        const n = await wholeLines(page);
        assert(n >= LINES_390, n + ' whole lines');
      });
    }
    await check(label + ': no page errors', async () => assert.deepEqual(errors, []));
  } finally { await context.close(); }
}

// 2. The dot: green only while live; paused, offline or without the socket
// it is a ring that is not green, and green again once the news comes in.
async function dotStates(browser, viewport, scheme) {
  const label = `${viewport.width}x${viewport.height} ${scheme}`;
  const { context, page, errors } = await open(browser, viewport, scheme);
  const phone = viewport.width < 700;
  try {
    await arrive(page);
    await page.evaluate(PAGE_HELPERS);
    const pause = page.locator('.wire-pause');
    const press = async () => (phone ? pause.tap() : pause.click());
    const state = s => page.waitForFunction(x => document.querySelector('.wire-pulse').dataset.state === x, s, { timeout: 5000 })
      .catch(() => assert.fail('the dot does not say ' + s));
    const notLive = (why, s) => check(label + ': the dot is a ring, not green, ' + why, async () => {
      await state(s);
      const d = await dot(page);
      assert(d.shown && !d.green && !d.filled, JSON.stringify(d));
      assert(d.contrast >= 3, d.contrast.toFixed(2) + ':1');
    });
    const isLive = why => check(label + ': the dot is green ' + why, async () => {
      await state('live');
      const d = await dot(page);
      assert(d.green && d.filled, JSON.stringify(d));
    });
    await isLive('once the news is in');
    await press();
    assert.equal(await pause.getAttribute('aria-pressed'), 'true');
    await notLive('while paused', 'paused');
    await press();
    await isLive('after Resume');
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await notLive('offline', 'lost');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await isLive('back online');
    await page.evaluate(() => window.dispatchEvent(new Event('corescope:ws-close')));
    await notLive('without the socket', 'lost');
    await page.evaluate(() => window.dispatchEvent(new Event('corescope:ws-open')));
    await isLive('when the socket is back');
    await check(label + ': no page errors (dot)', async () => assert.deepEqual(errors, []));
  } finally { await context.close(); }
}

// 3. The socket is already down when the page opens (#1910 F1): the dot
// is a ring from the first answer on, not green until a reconnect fails.
// The reader comes from Tools, so the close is over before the Wire is
// there; wsReconnectMs keeps the next socket away during the check.
async function socketDownAtStart(browser, viewport, scheme) {
  const label = `${viewport.width}x${viewport.height} ${scheme}`;
  const ring = page => page.evaluate(PAGE_HELPERS).then(() => dot(page)).then(async d => {
    assert.equal(await page.evaluate(() => window.isWSOpen()), false, 'the socket is open');
    assert(d.state === 'lost' && d.shown && !d.green && !d.filled, JSON.stringify(d));
  });
  const fromTools = async (page, close) => {
    await page.addInitScript(() => window.addEventListener('corescope:ws-close', () => { window.__wsClosed = true; }));
    await page.goto(BASE + '/#/tools', { waitUntil: 'domcontentloaded' });
    await close();
    await until(page, 'the socket to close', () => window.__wsClosed === true && !window.isWSOpen());
    await arrive(page, '', { goto: false });
    await ring(page);
  };
  const runs = [
    ['opened with every socket closed', { socket: 'closed', reconnectMs: 60000 }, () => {}],
    ['the socket closed on another page', { reconnectMs: 60000 }, async (page, context) => {
      await until(page, 'the socket', () => window.isWSOpen && window.isWSOpen());
      context.sockets.at(-1).close();
    }],
  ];
  for (const [why, options, close] of runs) {
    const { context, page, errors } = await open(browser, viewport, scheme, options);
    try {
      await check(label + ': ' + why + ', the dot is a ring', () => fromTools(page, () => close(page, context)));
      await check(label + ': no page errors (' + why + ')', async () => assert.deepEqual(errors, []));
    } finally { await context.close(); }
  }
}

// 4. Forced colours paint backgrounds as Canvas: the live dot stays a
// filled disc, so it still differs from the ring by shape.
async function forcedColours(browser, scheme) {
  const { context, page } = await open(browser, { width: 1280, height: 800 }, scheme);
  try {
    await page.emulateMedia({ forcedColors: 'active' });
    await arrive(page);
    const disc = () => page.evaluate(() => {
      const cs = getComputedStyle(document.querySelector('.wire-pulse'), '::before');
      return { state: document.querySelector('.wire-pulse').dataset.state, fill: cs.backgroundColor, edge: cs.borderTopColor };
    });
    await check('forced colours ' + scheme + ': live is a filled disc, paused a ring', async () => {
      await page.waitForFunction(() => document.querySelector('.wire-pulse').dataset.state === 'live');
      const live = await disc();
      assert.equal(live.fill, live.edge, 'live: ' + JSON.stringify(live));
      await page.locator('.wire-pause').click();
      const paused = await disc();
      // The ring's inside is Canvas or transparent, never the edge colour.
      assert(paused.state === 'paused' && paused.edge !== paused.fill, 'paused: ' + JSON.stringify(paused));
    });
  } finally { await context.close(); }
}

// 5. No lines (an empty window, a failed load): no empty card taller than
// what is in it (the credit, on a phone).
async function noLines(browser, viewport, scheme) {
  for (const [why, options, text] of [['empty window', { lines: [] }, 'Nothing new in this window.'], ['failed load', { fail: true }, 'Could not load MeshView Wire.']]) {
    const label = `${viewport.width}x${viewport.height} ${scheme} ${why}`;
    const { context, page, errors } = await open(browser, viewport, scheme, options);
    try {
      await page.goto(BASE + '/#/wire', { waitUntil: 'domcontentloaded' });
      await until(page, text, t => document.querySelector('.wire-status')?.textContent === t, text);
      // The credit comes with a good answer only.
      if (!options.fail) await until(page, 'the DAGI credit', () => (document.querySelector('.wire-credit')?.textContent || '').length > 20);
      await check(label + ': no empty card', async () => {
        const card = await page.evaluate(() => {
          const s = document.querySelector('.wire-scroll');
          const inside = [...s.children].reduce((h, el) => h + el.getBoundingClientRect().height, 0);
          return { height: s.getBoundingClientRect().height, inside };
        });
        assert(card.height <= card.inside + 1, JSON.stringify(card));
      });
      await check(label + ': no page errors', async () => assert.deepEqual(errors, []));
    } finally { await context.close(); }
  }
}

// 5b. The lines go away under a keyboard user (an empty answer, a failed
// one): the focus stays in the feed, never on <body>.
async function focusWhenLinesGo(browser, viewport, scheme) {
  for (const [why, answer, text] of [
    ['an empty answer', { json: { enabled: true, dagi: true, window: '24h', asOf: '2026-12-29T10:01:00Z', truncated: false, events: [] } }, 'Nothing new in this window.'],
    ['a failed answer', { status: 500, body: 'Bad gateway' }, 'Could not load MeshView Wire.'],
  ]) {
    for (const target of ['.wire-line', '.wire-scroll']) {
      const { context, page } = await open(browser, viewport, scheme);
      try {
        await arrive(page);
        await page.locator(target).last().focus();
        await page.route('**/api/wire?*', route => route.fulfill(answer));
        await page.evaluate(() => window.dispatchEvent(new Event('corescope:ws-open')));
        await until(page, text, t => document.querySelector('.wire-status')?.textContent === t, text);
        await check(`${viewport.width}x${viewport.height} ${scheme} ${why}, focus on ${target}: the focus stays in the feed`, async () => {
          const at = await page.evaluate(() => {
            const el = document.activeElement;
            return { el: el.tagName + '.' + el.className, inFeed: !!el.closest('.wire-scroll') };
          });
          assert(at.inFeed, JSON.stringify(at));
        });
      } finally { await context.close(); }
    }
  }
}

// 6. A customized theme (the customizer's own saved overrides): the page
// follows the site's variables.
async function customTheme(browser) {
  const { context, page } = await open(browser, { width: 1280, height: 800 }, 'light');
  try {
    await page.addInitScript(() => localStorage.setItem('cs-theme-overrides', JSON.stringify({
      theme: { text: '#3b2f1e', cardBg: '#fdf6e3', border: '#c9b98f', surface2: '#f5ecd2' },
    })));
    await arrive(page);
    await check('customized theme: the page follows the site variables', async () => {
        const got = await page.evaluate(() => ({
        heading: getComputedStyle(document.querySelector('.wire-head h2')).color,
        message: getComputedStyle(document.querySelector('.wire-message')).color,
        card: getComputedStyle(document.querySelector('.wire-scroll')).backgroundColor,
        border: getComputedStyle(document.querySelector('.wire-scroll')).borderTopColor,
        button: getComputedStyle(document.querySelector('.wire-pause')).backgroundColor,
      }));
      assert.deepEqual(got, { heading: 'rgb(59, 47, 30)', message: 'rgb(59, 47, 30)', card: 'rgb(253, 246, 227)', border: 'rgb(201, 185, 143)', button: 'rgb(245, 236, 210)' });
    });
  } finally { await context.close(); }
}

// 7. Wall display at 1920x1080 keeps the terminal look exactly: the
// computed styles of the page before #1908, in both themes (the pixel
// comparison of screenshots is in the PR). Machine-independent values only.
const WALL_PROPS = ['color', 'backgroundColor', 'colorScheme', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderTopColor', 'borderBottomColor', 'borderTopLeftRadius', 'gap', 'maxWidth', 'justifySelf', 'content', 'display'];
// '.wire-actions .wire-button' is the "N new lines" button, shown for the
// check ("Try again" and "View 7 days" share its rule); '.wire-line:hover'
// is the last line under the mouse.
const WALL_PARTS = ['.wire-page', '.wire-head h2', '.wire-pulse', '.wire-pulse::before', '.wire-scroll', '.wire-list', '.wire-line', '.wire-line time', '.wire-row:not(.wire-big) .wire-kind', '.wire-big .wire-kind', '.wire-message', '.wire-credit', '.wire-exit',
  '.wire-actions .wire-button', '.wire-line:hover'];
// #2081: one value differs from the page before #1908 on purpose: .wire-list
// is a grid (display: grid) whose columns every line takes as a subgrid, so
// the wall's kind and message are one straight column at any date.
const WALL = require('./test-fixtures/wire-wall-1908.json');

async function wallStyles(browser, scheme) {
  const { context, page } = await open(browser, { width: 1920, height: 1080 }, scheme);
  try {
    await arrive(page, '?wall=1');
    await page.waitForFunction(() => document.querySelector('.wire-page.wire-wall'));
    const read = ([parts, props]) => {
      const out = {};
      for (const part of parts) {
        const [sel, pseudo] = part.split('::');
        const el = [...document.querySelectorAll(sel)].pop();
        const cs = getComputedStyle(el, pseudo ? '::' + pseudo : null);
        // A pseudo-element without content draws nothing.
        if (pseudo && cs.content === 'none') { out[part] = { content: 'none' }; continue; }
        out[part] = {};
        for (const p of props) {
          // content and display matter for the pseudo-element only.
          if ((p === 'content') !== !!pseudo && (p === 'content' || p === 'display')) continue;
          out[part][p] = cs[p];
        }
      }
      return out;
    };
    // The hover first: the button below changes the feed's height.
    // The hover state follows the mouse a frame later.
    const hovered = on => page.waitForFunction(x => [...document.querySelectorAll('.wire-line')].pop().matches(':hover') === x &&
      new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))), on);
    await page.hover('.wire-line >> nth=-1');
    await hovered(true);
    const hover = (await page.evaluate(read, [['.wire-line'], WALL_PROPS]))['.wire-line'];
    await page.mouse.move(0, 0);
    await hovered(false);
    await page.evaluate(() => { [...document.querySelectorAll('.wire-actions .wire-button')].pop().hidden = false; });
    const out = await page.evaluate(read, [WALL_PARTS.filter(p => !p.endsWith(':hover')), WALL_PROPS]);
    out['.wire-line:hover'] = hover;
    // Chromium on macOS reports the font keyword BlinkMacSystemFont as
    // "system-ui"; the fixture has the stylesheet's own word.
    for (const part of Object.values(out)) if (part.fontFamily) part.fontFamily = part.fontFamily.replace('"system-ui"', 'BlinkMacSystemFont');
    return out;
  } finally { await context.close(); }
}

// 8. #2081 point 4: the kind and the message are one straight column, in
// the page and in wall display, whatever the date and the clock. The walk
// of v0.2.15 saw them move 7 px where "Dec 31, 10:10:52 PM" was followed by
// "Jan 1, 12:59:12 AM": each line was its own grid with a max-content time.
// Days with one and two digits, hours before and after 10 and noon, in a
// 12-hour (en-US) and two 24-hour locales (en-GB, da-DK).
const DAY_LINES = [
  [2026, 11, 31, 9, 1, 56], [2026, 11, 31, 11, 43, 23], [2026, 11, 31, 22, 10, 52],
  [2027, 0, 1, 0, 59, 12], [2027, 0, 1, 2, 23, 6], [2027, 0, 1, 9, 39, 45], [2027, 0, 1, 12, 5, 1],
].map(([y, mo, d, h, mi, s], i) => ({
  id: 'd' + i, kind: i % 3 === 1 ? 'back' : 'new', big: i === 2, at: new Date(Date.UTC(y, mo, d, h, mi, s)).toISOString(),
  publicKey: key(i), name: 'Node ' + i, awayDays: i % 3 === 1 ? 12 : undefined,
}));

async function straightColumn(browser, viewport, scheme, locale, wallDisplay) {
  const label = `${viewport.width}x${viewport.height} ${scheme} ${locale}${wallDisplay ? ' wall display' : ''}`;
  await check('one straight column at ' + label, async () => {
    const { context, page, errors } = await open(browser, viewport, scheme, { lines: DAY_LINES, locale });
    try {
      await page.goto(BASE + '/#/wire' + (wallDisplay ? '?wall=1' : ''), { waitUntil: 'domcontentloaded' });
      await until(page, 'the lines', n => document.querySelectorAll('.wire-line').length >= n, DAY_LINES.length);
      if (wallDisplay) await page.waitForFunction(() => document.querySelector('.wire-page.wire-wall'));
      await transitionsDone(page);
      const rows = await page.evaluate(() => [...document.querySelectorAll('.wire-line')].map(l => ({
        time: l.querySelector('time').textContent,
        kind: Math.round(l.querySelector('.wire-kind').getBoundingClientRect().left * 10) / 10,
        message: Math.round(l.querySelector('.wire-message').getBoundingClientRect().left * 10) / 10,
      })));
      // The times really differ in length: one- and two-digit days.
      assert.ok(new Set(rows.map(r => r.time.length)).size > 1, 'times of one length only: ' + rows.map(r => r.time).join(' | '));
      for (const part of ['kind', 'message']) {
        const xs = new Set(rows.map(r => r[part]));
        assert.equal(xs.size, 1, part + ' starts at ' + rows.map(r => r.time + ' → ' + r[part]).join(', '));
      }
      const wide = await page.evaluate(() => document.scrollingElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(wide <= 0, 'sideways scroll of ' + wide + ' px');
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

async function wall(browser) {
  const light = await wallStyles(browser, 'light');
  const dark = await wallStyles(browser, 'dark');
  if (process.env.WIRE_WALL_PRINT) { console.log(JSON.stringify(light, null, 1)); return; }
  for (const part of WALL_PARTS) {
    await check('wall display 1920x1080 unchanged: ' + part, async () => {
      assert.deepEqual(light[part], WALL[part], 'light');
      assert.deepEqual(dark[part], WALL[part], 'dark');
    });
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    await wall(browser);
    if (process.env.WIRE_WALL_PRINT) return;
    for (const scheme of ['light', 'dark']) {
      for (const viewport of SIZES) await normalPage(browser, viewport, scheme);
      await dotStates(browser, { width: 375, height: 560 }, scheme);
      await dotStates(browser, { width: 1280, height: 800 }, scheme);
    }
    for (const scheme of ['light', 'dark']) {
      await socketDownAtStart(browser, { width: 375, height: 560 }, scheme);
      await socketDownAtStart(browser, { width: 1280, height: 800 }, scheme);
    }
    for (const scheme of ['light', 'dark']) {
      await forcedColours(browser, scheme);
      await noLines(browser, { width: 375, height: 560 }, scheme);
      await noLines(browser, { width: 1280, height: 800 }, scheme);
      await focusWhenLinesGo(browser, { width: 375, height: 560 }, scheme);
      await focusWhenLinesGo(browser, { width: 1280, height: 800 }, scheme);
    }
    await customTheme(browser);
    for (const viewport of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) {
      for (const wallDisplay of [false, true]) {
        for (const locale of ['en-US', 'en-GB', 'da-DK']) await straightColumn(browser, viewport, 'light', locale, wallDisplay);
        await straightColumn(browser, viewport, 'dark', 'en-US', wallDisplay);
      }
    }
    if (failures.length) throw new Error(failures.length + ' checks failed:\n' + failures.join('\n'));
    console.log('MeshView Wire design tests passed (375x560, 390x844, 768x1024, 1280x800, wall 1920x1080; light and dark)');
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
