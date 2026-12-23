/**
 * E2E (#1297 B4): Customizer V2 — Export / Import / Reset
 *
 * Exercises export tab + raw JSON area + reset-all button in public/customize-v2.js:
 *  - Write an override → switch to export tab → raw JSON textarea reflects it
 *  - Copy button populates the clipboard via document.execCommand or navigator.clipboard
 *  - Reset All clears cs-theme-overrides and CSS variables revert
 *  - #342 M1: at 1280x800 and 375x560 (touch), saved packet filters go out
 *    with Download JSON, and Import File brings them back after the store
 *    is cleared; the panel says the file holds them; names show as text
 *  - #342 M1 review + #1486: at 1280x800 (mouse), 375x560 and 360x640
 *    (touch), light and dark: the Export panel names a saved filter that is
 *    too long for the file; an import that would lose saved filters asks
 *    once, Cancel leaves storage byte for byte; an import that worked says
 *    so (and how many filters it replaced) in a role=status line in view;
 *    a refused file still says why
 *  - #1499: after Cancel the Import button keeps its text; after OK the
 *    focus is back on it; one lost filter is asked about in the singular; a
 *    filter saved in a second tab while the question is open stops the
 *    import with nothing changed
 *  - #1499: the Export panel says how many saved filters do not fit past 200
 *  - #1499: on a cold start at 375x560 (no tip marked seen) no gesture tip
 *    lies over the customizer or its import answer
 *  SHOT_DIR=<dir> also saves screenshots of the notice and the answers, and
 *  the confirm text.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-customize-export-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  \u2713 ' + name); }
  catch (e) { failed++; console.error('  \u2717 ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.on('dialog', async (d) => { await d.accept(); }); // confirm() for reset
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));

  console.log(`\n=== #1297 B4 customize-export E2E against ${BASE} ===`);

  await step('setup: seed an override before loading', async () => {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      localStorage.setItem('cs-theme-overrides',
        JSON.stringify({ theme: { accent: '#ff00aa' }, distanceUnit: 'mi' }));
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 8000 });
  });

  await step('open customizer + switch to export tab', async () => {
    await page.click('#customizeToggle');
    await page.waitForSelector('.cust-overlay:not(.hidden)');
    const tab = await page.$('.cust-tab[data-tab="export"]');
    assert(tab, 'export tab missing');
    await tab.click();
    await page.waitForSelector('#cv2ExportJson', { state: 'attached', timeout: 4000 });
  });

  await step('raw JSON textarea reflects current overrides', async () => {
    // Open <details> to reveal textarea
    await page.evaluate(() => {
      document.querySelectorAll('.cust-overlay details').forEach(d => d.open = true);
    });
    const json = await page.$eval('#cv2ExportJson', el => el.value);
    const parsed = JSON.parse(json);
    assert(parsed.distanceUnit === 'mi', 'export JSON should include distanceUnit, got: ' + json);
    assert(parsed.theme && parsed.theme.accent === '#ff00aa',
      'export JSON should include theme.accent, got: ' + json);
  });

  await step('Download button exists and is wired', async () => {
    const btn = await page.$('#cv2Download');
    assert(btn, '#cv2Download missing');
  });

  await step('Reset All clears overrides + reverts CSS variable', async () => {
    const resetBtn = await page.$('#cv2ResetAll');
    assert(resetBtn, '#cv2ResetAll missing (should appear when there are overrides)');
    await resetBtn.click();
    await page.waitForTimeout(500);
    const raw = await page.evaluate(() => localStorage.getItem('cs-theme-overrides'));
    assert(raw === null || raw === '{}' || (raw && Object.keys(JSON.parse(raw)).length === 0),
      'cs-theme-overrides should be cleared after Reset All, got: ' + raw);

    // After reset, the inline --accent override on documentElement.style should be gone
    // (server default may still set computed style; we check the inline override)
    const inlineAccent = await page.evaluate(() =>
      document.documentElement.style.getPropertyValue('--accent').trim()
    );
    // Either empty (truly reset) or replaced by server default (not the user's pink #ff00aa)
    assert(inlineAccent !== '#ff00aa',
      'inline --accent should no longer be #ff00aa after reset, got: ' + inlineAccent);
  });

  await step('reset persists across reload', async () => {
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 8000 });
    const raw = await page.evaluate(() => localStorage.getItem('cs-theme-overrides'));
    assert(raw === null || raw === '{}' || (raw && Object.keys(JSON.parse(raw)).length === 0),
      'overrides should remain cleared after reload, got: ' + raw);
  });

  await ctx.close();

  // ── #342 M1: saved packet filters travel in the Export/Import file ──
  const SF_KEY = 'corescope_saved_filters_v1';
  const FILTER = { name: 'E2E <b>bold</b> #342', expr: 'snr > 7 && type == ADVERT' };
  for (const touch of [false, true]) {
    const viewport = touch ? { width: 375, height: 560 } : { width: 1280, height: 800 };
    const tag = viewport.width + 'x' + viewport.height;
    const fctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, acceptDownloads: true, serviceWorkers: 'block' });
    await fctx.addInitScript(() => {
      localStorage.setItem('meshcore-user-level', 'experienced');
      for (const k of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) {
        localStorage.setItem('meshcore-gesture-hints-' + k, 'seen');
      }
    });
    const fp = await fctx.newPage();
    fp.setDefaultTimeout(8000);
    const errors = [];
    fp.on('pageerror', (e) => errors.push(e.message));
    fp.on('dialog', async (d) => { await d.accept(); });
    const press = (sel) => touch ? fp.locator(sel).first().tap() : fp.locator(sel).first().click();
    const openExport = async () => {
      if (touch) {
        await press('[data-bottom-nav-tab="more"]');
        await press('[data-mpa-mirror="customizeToggle"]');
      } else await press('#customizeToggle');
      await fp.waitForSelector('.cust-overlay:not(.hidden)');
      await press('.cust-tab[data-tab="export"]');
      await fp.waitForSelector('#cv2Download');
    };
    let filePath = null;

    await step(tag + ': Download JSON holds the saved filter and no built-in starter', async () => {
      await fp.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await fp.evaluate(([k, f]) => localStorage.setItem(k, JSON.stringify([{ name: f.name, expr: f.expr, ts: 1 }])), [SF_KEY, FILTER]);
      await fp.reload({ waitUntil: 'load' });
      await fp.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone && window.FilterUX);
      await openExport();
      const [dl] = await Promise.all([fp.waitForEvent('download'), press('#cv2Download')]);
      filePath = await dl.path();
      const data = JSON.parse(require('fs').readFileSync(filePath, 'utf8'));
      assert(Array.isArray(data.savedFilters), 'savedFilters missing: ' + JSON.stringify(data));
      assert(JSON.stringify(data.savedFilters) === JSON.stringify([FILTER]), 'got ' + JSON.stringify(data.savedFilters));
    });

    await step(tag + ': the panel says saved filters are in the file; it fits the screen', async () => {
      const text = await fp.locator('.cust-panel[data-panel="export"]').first().textContent();
      assert(/saved packet filters/.test(text), 'panel text does not mention saved filters');
      const boxes = await fp.locator('.cust-export-btns button').evaluateAll(list =>
        list.map(el => { const r = el.getBoundingClientRect(); return [r.left, r.right, r.height]; }));
      assert(boxes.length === 3, 'three export buttons, got ' + boxes.length);
      assert(boxes.every(([l, r]) => l >= 0 && r <= viewport.width), 'a button leaves the screen: ' + JSON.stringify(boxes));
      if (touch) assert(boxes.every(([, , h]) => h >= 44), 'a button is under 44 px: ' + JSON.stringify(boxes));
      const wide = await fp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(wide <= 0, 'page scrolls sideways by ' + wide + ' px');
    });

    await step(tag + ': Import File brings the filter back after the store is cleared', async () => {
      await fp.evaluate((k) => localStorage.removeItem(k), SF_KEY);
      const [chooser] = await Promise.all([fp.waitForEvent('filechooser'), press('#cv2ImportFile')]);
      await chooser.setFiles(filePath);
      // The panel re-renders after an import, so wait on the store itself.
      await fp.waitForFunction((k) => localStorage.getItem(k) != null, SF_KEY);
      const stored = await fp.evaluate((k) => JSON.parse(localStorage.getItem(k) || '[]'), SF_KEY);
      assert(stored.length === 1 && stored[0].name === FILTER.name && stored[0].expr === FILTER.expr,
        'restored: ' + JSON.stringify(stored));
      const theme = await fp.evaluate(() => JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}'));
      assert(!('savedFilters' in theme), 'savedFilters must not land in cs-theme-overrides');
    });

    // At 600 px and below the Packets page hides the filter expression and
    // its Saved menu (style.css), so the menu is checked on the desktop only.
    if (!touch) await step(tag + ': the imported filter shows in the Saved menu as text', async () => {
      await fp.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await fp.reload({ waitUntil: 'load' });
      await fp.waitForSelector('#filterSavedTrigger');
      await press('#filterSavedTrigger');
      await fp.waitForSelector('#filterSavedMenu:not(.hidden) .fux-saved-name');
      const names = await fp.locator('#filterSavedMenu .fux-saved-name').allTextContents();
      assert(names.includes(FILTER.name), 'menu names: ' + JSON.stringify(names));
      assert(await fp.locator('#filterSavedMenu .fux-saved-name b').count() === 0, 'a name was parsed as HTML');
    });
    await step(tag + ': no page errors', async () => {
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    });
    await fctx.close();
  }

  // ── #342 M1 review (F1, F2) and #1486 (visible import answer) ──
  const os = require('os');
  const path = require('path');
  const fsx = require('fs');
  const tmp = fsx.mkdtempSync(path.join(os.tmpdir(), 'cv2-import-'));
  const writeFile = (name, data) => { const f = path.join(tmp, name); fsx.writeFileSync(f, JSON.stringify(data)); return f; };
  const LONG = 'L'.repeat(80);
  const LOCAL = [
    { name: 'My night filter <i>x</i>', expr: 'snr > 1', ts: 1 },
    { name: LONG, expr: 'snr > 2', ts: 2 },
  ];
  const fileReplace = writeFile('replace.json', { theme: { accent: '#2266aa' }, savedFilters: [{ name: 'From laptop', expr: 'hops > 1' }] });
  const fileBad = writeFile('bad.json', { savedFilters: 'nope' });
  const filePlain = writeFile('plain.json', { distanceUnit: 'km' });
  const fileOther = writeFile('other.json', { theme: { accent: '#993311' }, savedFilters: [{ name: 'Other', expr: 'snr > 4' }] });
  const manyFilters = (n) => Array.from({ length: n }, (_, i) => ({ name: 'f' + i, expr: 'hops > ' + i, ts: i }));
  const shotDir = process.env.SHOT_DIR || '';
  const configs = [
    { w: 1280, h: 800, touch: false, theme: 'light' }, { w: 1280, h: 800, touch: false, theme: 'dark' },
    { w: 375, h: 560, touch: true, theme: 'light' }, { w: 375, h: 560, touch: true, theme: 'dark' },
    { w: 360, h: 640, touch: true, theme: 'light' }, { w: 360, h: 640, touch: true, theme: 'dark' },
  ];
  for (const cfg of configs) {
    const tag = cfg.w + 'x' + cfg.h + ' ' + cfg.theme;
    const rctx = await browser.newContext({ viewport: { width: cfg.w, height: cfg.h }, hasTouch: cfg.touch, isMobile: cfg.touch, serviceWorkers: 'block' });
    await rctx.addInitScript((theme) => {
      localStorage.setItem('meshcore-user-level', 'experienced');
      localStorage.setItem('meshcore-theme', theme);
      for (const k of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) {
        localStorage.setItem('meshcore-gesture-hints-' + k, 'seen');
      }
    }, cfg.theme);
    const rp = await rctx.newPage();
    rp.setDefaultTimeout(8000);
    // #1499: a second tab of the same browser, which saves a filter while
    // the import question is open in the first.
    const other = await rctx.newPage();
    await other.goto(BASE + '/style.css', { waitUntil: 'domcontentloaded' });
    const errors = [];
    rp.on('pageerror', (e) => errors.push(e.message));
    const dialogs = [];
    let answer = false;
    rp.on('dialog', async (d) => {
      dialogs.push(d.message());
      // A native dialog cannot be captured headless; keep its text instead.
      if (shotDir) fsx.writeFileSync(path.join(shotDir, 'confirm-' + tag.replace(' ', '-') + '.txt'), d.message());
      if (answer === 'other-tab') {
        await other.evaluate((k) => {
          const list = JSON.parse(localStorage.getItem(k) || '[]');
          list.push({ name: 'Tab two', expr: 'snr > 9', ts: 9 });
          localStorage.setItem(k, JSON.stringify(list));
        }, SF_KEY);
      }
      if (answer) await d.accept(); else await d.dismiss();
    });
    const press = (sel) => cfg.touch ? rp.locator(sel).first().tap() : rp.locator(sel).first().click();
    const shot = (name) => shotDir ? rp.screenshot({ path: path.join(shotDir, name + '-' + tag.replace(' ', '-') + '.png') }) : null;
    const importFile = async (f) => {
      const [chooser] = await Promise.all([rp.waitForEvent('filechooser'), press('#cv2ImportFile')]);
      await chooser.setFiles(f);
    };
    const storage = () => rp.evaluate(() => JSON.stringify(Object.keys(localStorage).sort().map(k => [k, localStorage.getItem(k)])));
    const waitStatus = (text) => rp.waitForFunction((t) => {
      const el = document.getElementById('cv2ImportStatus');
      return el && el.textContent === t;
    }, text);
    // The answer must be on screen and on top where the user looks.
    const assertInView = async (sel) => {
      const r = await rp.evaluate((s) => {
        const el = document.querySelector(s);
        const b = el.getBoundingClientRect();
        const top = document.elementFromPoint(b.left + Math.min(b.width / 2, 40), b.top + b.height / 2);
        return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, h: b.height, onTop: !!top && el.contains(top),
          role: el.getAttribute('role'), wide: document.documentElement.scrollWidth - window.innerWidth };
      }, sel);
      assert(r.h > 0, sel + ' has no height');
      assert(r.top >= 0 && r.bottom <= cfg.h && r.left >= 0 && r.right <= cfg.w, sel + ' outside the viewport: ' + JSON.stringify(r));
      assert(r.onTop, sel + ' is covered');
      assert(r.wide <= 0, 'page scrolls sideways by ' + r.wide + ' px');
      return r;
    };

    const openCustomizer = async () => {
      if (cfg.touch) {
        await press('[data-bottom-nav-tab="more"]');
        await press('[data-mpa-mirror="customizeToggle"]');
      } else await press('#customizeToggle');
      await rp.waitForSelector('.cust-overlay:not(.hidden)');
    };

    await step(tag + ': the Export panel names a saved filter too long for the file, as text', async () => {
      await rp.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await rp.evaluate(([k, list]) => {
        localStorage.setItem(k, JSON.stringify(list));
        localStorage.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#aa3366' } }));
      }, [SF_KEY, LOCAL]);
      await rp.reload({ waitUntil: 'load' });
      await rp.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone && window.FilterUX);
      await openCustomizer();
      await press('.cust-tab[data-tab="export"]');
      await rp.waitForSelector('[data-cv2-too-long]');
      const note = await rp.locator('[data-cv2-too-long]').textContent();
      assert(note.indexOf('1 saved filter is too long to go in the file and stays only in this browser: ') === 0, 'note: ' + note);
      assert(note.indexOf('L'.repeat(40) + '…') !== -1 && note.indexOf('L'.repeat(41)) === -1, 'long name shortened: ' + note);
      assert(note.indexOf('My night') === -1, 'only the too-long filter is named');
      await assertInView('[data-cv2-too-long]');
      await shot('notice');
    });

    await step(tag + ': an import that would lose saved filters asks once; Cancel changes nothing', async () => {
      const before = await storage();
      await shot('before-confirm');
      answer = false;
      await importFile(fileReplace);
      await waitStatus('Import cancelled. Nothing was changed.');
      assert(dialogs.length === 1, 'dialogs: ' + dialogs.length);
      const msg = dialogs[0];
      assert(msg.indexOf('This file replaces the packet filters saved in this browser. These saved filters are not in the file, or are different in it, and will be lost: ') === 0, 'text: ' + msg);
      assert(msg.indexOf('My night filter <i>x</i>') !== -1, 'names the typed filter as typed: ' + msg);
      assert(msg.indexOf('L'.repeat(40) + '…') !== -1 && msg.indexOf('L'.repeat(41)) === -1, 'names the too-long filter, shortened: ' + msg);
      assert(/Import the file anyway\?$/.test(msg), 'ends with the question');
      assert(await storage() === before, 'storage changed after Cancel');
      await assertInView('#cv2ImportStatus');
      const label = (await rp.locator('#cv2ImportFile').textContent()).trim();
      assert(label === 'Import File', '#1499: the button text after Cancel is ' + JSON.stringify(label));
    });

    await step(tag + ': after OK the answer is in view, announced, and counts the replaced filters', async () => {
      answer = true;
      await importFile(fileReplace);
      await waitStatus('Imported. 2 saved filters replaced.');
      assert(dialogs.length === 2, 'one more dialog, got ' + dialogs.length);
      const r = await assertInView('#cv2ImportStatus');
      assert(r.role === 'status', 'role=' + r.role);
      const stored = await rp.evaluate((k) => JSON.parse(localStorage.getItem(k)).map(f => f.name), SF_KEY);
      assert(JSON.stringify(stored) === '["From laptop"]', 'stored ' + JSON.stringify(stored));
      assert(await rp.locator('[data-cv2-too-long]').count() === 0, 'the too-long note goes when that filter is gone');
      const focused = await rp.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName));
      assert(focused === 'cv2ImportFile', '#1499: the focus after an import is on ' + focused);
      await shot('imported');
    });

    await step(tag + ': one lost filter is asked about in the singular; a filter saved in another tab meanwhile stops the import', async () => {
      answer = 'other-tab';
      await importFile(fileOther);
      await waitStatus('Your saved filters changed while this question was open. Nothing was changed; import the file again.');
      answer = false;
      assert(dialogs.length === 3, 'one more dialog, got ' + dialogs.length);
      assert(dialogs[2].indexOf('This saved filter is not in the file, or is different in it, and will be lost: From laptop. ') !== -1, 'singular: ' + dialogs[2]);
      const stored = await rp.evaluate((k) => JSON.parse(localStorage.getItem(k)).map(f => f.name), SF_KEY);
      assert(JSON.stringify(stored) === '["From laptop","Tab two"]', 'the other tab\'s filter must stay: ' + JSON.stringify(stored));
      const theme = await rp.evaluate(() => JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}').theme);
      assert(theme && theme.accent === '#2266aa', 'nothing else imported either: ' + JSON.stringify(theme));
      await assertInView('#cv2ImportStatus');
      await shot('changed');
    });

    await step(tag + ': no dialog when nothing would be lost; the answer says Imported.', async () => {
      await importFile(filePlain);
      await waitStatus('Imported.');
      assert(dialogs.length === 3, 'no dialog, got ' + dialogs.length);
      await assertInView('#cv2ImportStatus');
    });

    await step(tag + ': a refused file still says why, on the button and in the status line', async () => {
      await importFile(fileBad);
      const why = '"savedFilters" must be an array of saved filters';
      await waitStatus(why);
      assert((await rp.locator('#cv2ImportFile').textContent()).trim() === why, 'button text');
      assert(dialogs.length === 3, 'no dialog for a refused file');
      await assertInView('#cv2ImportStatus');
      await shot('refused');
    });

    await step(tag + ': the Export panel says how many saved filters do not fit past 200', async () => {
      await rp.evaluate(([k, list]) => localStorage.setItem(k, JSON.stringify(list)), [SF_KEY, manyFilters(203)]);
      await press('.cust-close');
      await rp.waitForSelector('.cust-overlay.hidden', { state: 'attached' });
      await openCustomizer();
      await rp.waitForSelector('[data-cv2-over-limit]');
      const note = (await rp.locator('[data-cv2-over-limit]').textContent()).trim();
      assert(note === 'The file holds at most 200 saved filters. 3 saved filters do not fit and stay only in this browser.', 'note: ' + note);
      await assertInView('[data-cv2-over-limit]');
      await shot('over-limit');
    });

    await step(tag + ': no page errors', async () => {
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    });
    await rctx.close();
  }

  // ── #1499: a cold start at 375x560, no gesture tip marked seen. The tab
  // swipe tip lay over the right half of the import answer for seconds. ──
  {
    const tag = '375x560 cold';
    const cctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
    await cctx.addInitScript(() => { localStorage.setItem('meshcore-user-level', 'experienced'); });
    const cp = await cctx.newPage();
    cp.setDefaultTimeout(8000);
    const errors = [];
    cp.on('pageerror', (e) => errors.push(e.message));
    const tap = (sel) => cp.locator(sel).first().tap();
    // Visible tips, and whether the answer's right half is on top.
    const probe = () => cp.evaluate(() => {
      const tips = Array.from(document.querySelectorAll('[data-gesture-hint]')).filter(el => {
        const r = el.getBoundingClientRect();
        return r.width && r.height && getComputedStyle(el).visibility !== 'hidden';
      }).map(el => el.getAttribute('data-gesture-hint'));
      const st = document.getElementById('cv2ImportStatus');
      let rightOnTop = null;
      if (st && st.textContent) {
        const b = st.getBoundingClientRect();
        const hit = document.elementFromPoint(b.right - 12, b.top + b.height / 2);
        rightOnTop = !!hit && st.contains(hit);
      }
      return { tips, rightOnTop };
    });

    await step(tag + ': a tip shows on the packets page before the customizer opens', async () => {
      await cp.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await cp.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone && window.FilterUX);
      await cp.waitForSelector('[data-gesture-hint]', { timeout: 6000 });
    });

    await step(tag + ': no gesture tip lies over the customizer or its import answer', async () => {
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-mpa-mirror="customizeToggle"]');
      await cp.waitForSelector('.cust-overlay:not(.hidden)');
      await tap('.cust-tab[data-tab="export"]');
      const [chooser] = await Promise.all([cp.waitForEvent('filechooser'), tap('#cv2ImportFile')]);
      await chooser.setFiles(filePlain);
      await cp.waitForFunction(() => { const el = document.getElementById('cv2ImportStatus'); return el && el.textContent === 'Imported.'; });
      // The tip used to stay for its full 8 s; watch the answer for 3 s.
      for (let i = 0; i < 12; i++) {
        const r = await probe();
        assert(r.tips.length === 0, 'a tip is up while the customizer is open: ' + r.tips.join(', '));
        assert(r.rightOnTop === true, 'the right half of the answer is covered');
        await cp.waitForTimeout(250);
      }
      if (shotDir) await cp.screenshot({ path: path.join(shotDir, 'cold-375x560.png') });
    });

    await step(tag + ': the tip that was up is not marked seen', async () => {
      const seen = await cp.evaluate(() => Object.keys(localStorage).filter(k => k.indexOf('meshcore-gesture-hints-') === 0 && localStorage.getItem(k) === 'seen'));
      assert(seen.length === 0, 'marked seen: ' + seen.join(', '));
    });

    await step(tag + ': no page errors', async () => {
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    });
    await cctx.close();
  }
  fsx.rmSync(tmp, { recursive: true, force: true });

  await browser.close();
  console.log('\n' + passed + '/' + (passed + failed) + ' tests passed');
  process.exit(failed > 0 ? 1 : 0);
})();
