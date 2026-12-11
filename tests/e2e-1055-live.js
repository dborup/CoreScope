'use strict';
/**
 * Shared harness of the #1055 Live area-filter E2E suites (M2:
 * test-issue-1055-m2-live-dagi-e2e.js, M3: test-issue-1055-m3-area-rule-e2e.js,
 * the panel: test-issue-1055-live-panel-e2e.js):
 * an own Go server on a migrated copy of the fixture seeded with
 * test-fixtures/seed-1055-live-dagi-nodes.sql, and the Live page helpers.
 * Moved here from the M2 suite unchanged (startServer takes the areas).
 */
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function requiredFile(variable) {
  assert(process.env[variable], variable + ' is required; see the test header');
  const file = path.resolve(process.env[variable]);
  assert(fs.statSync(file).isFile(), file + ' must be a file');
  return file;
}

async function freePort() {
  const base = Number(process.env.E2E_PORT_BASE || 13900);
  for (let port = base; port < base + 200; port++) {
    const ok = await new Promise(resolve => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('no free port from ' + base);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await ended;
  clearTimeout(timer);
}

// seed is the SQL file applied to the migrated copy; the #1055 suites use
// the default, #1035 M2 (test-issue-1035-m2-node-scope-check-e2e.js) its own.
// extra is merged into config.json (#1122: estimatedPositions).
async function startServer(serverBin, dir, areas, seed, extra) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  // seed: one SQL file, or a list applied in order (#1221 review F1).
  for (const f of [].concat(seed || 'test-fixtures/seed-1055-live-dagi-nodes.sql')) {
    execFileSync('sqlite3', ['-cmd', '.timeout 5000', db],
      { input: fs.readFileSync(path.join(ROOT, f)), stdio: ['pipe', 'pipe', 'pipe'] });
  }
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(Object.assign({ mqtt: { brokers: [] }, areas }, extra)));
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let log = '';
  // The server reads the ingestor's stats file for /api/healthz; the default
  // one in /tmp is left by any suite that ran an ingestor before (it shows a
  // stale-source pill on Live five minutes later, #1092 review G1). No
  // ingestor runs here, so the path in this suite's own dir never exists.
  const child = spawn(serverBin, ['-config-dir', dir, '-db', db, '-public', path.join(ROOT, 'public'), '-port', String(port)],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CORESCOPE_INGESTOR_STATS: path.join(dir, 'ingestor-stats.json') } });
  child.stdout.on('data', c => { log = (log + c).slice(-60000); });
  child.stderr.on('data', c => { log = (log + c).slice(-60000); });
  for (let n = 0; n < 300; n++) {
    assert(child.exitCode === null && child.signalCode === null, 'server exited: ' + log);
    try {
      const r = await fetch(base + '/api/config/client', { signal: AbortSignal.timeout(2000) });
      if (r.ok) return { child, base, log: () => log };
    } catch (_) { /* not up yet */ }
    await delay(100);
  }
  throw new Error('server startup timed out: ' + log);
}

function tracker(page) {
  const t = { members: [], maps: [] };
  page.on('request', r => {
    const u = new URL(r.url());
    if (u.pathname !== '/api/nodes') return;
    (u.searchParams.get('geoFilter') === '0' ? t.members : t.maps).push(u.searchParams);
  });
  return t;
}

async function liveReady(page) {
  await page.waitForFunction(() => window._liveWSHandler && window._liveWSHandler() &&
    window._liveMemberScopesReady && window._liveMemberScopesReady(), null, { timeout: 20000 });
}
const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
// The notice's full text: since the #1055 owner report (the panel PR) it is
// the explanation under the one-line notice ("why?"), word for word as before.
const notice = (page) => page.evaluate(() => { const e = document.getElementById('liveScopeNotice'); return e.hidden ? '' : document.getElementById('liveScopeWhy').textContent; });
async function inject(page, pkts) {
  await page.evaluate(ps => ps.forEach(p => window._liveBufferPacket(p)), pkts);
}
async function openControls(page) {
  const open = await page.evaluate(() => document.getElementById('liveControlsToggle').getAttribute('aria-expanded') === 'true');
  if (!open) await page.click('#liveControlsToggle');
  await page.waitForSelector('#liveAreaFilter .region-dropdown-trigger', { state: 'visible' });
}
// A finger tap where the control is (the #998 suite's tap). tapWhenSettled
// centres the control with scrollIntoView, which on Live scrolls Leaflet's
// own container (the gear sits in it) and shifts the map pane; here the
// control must already be on screen, be the element at its centre, and be
// tall enough (the 30 px Live clear has a 48 px hit area, so minHeight).
// Before the box is read the control must hold still for three animation
// frames as the element at its centre (#1087 review N5: a list still laying
// out or scrolling moved the row under the tap); polled per frame, no fixed
// sleep, and the asserts below report a control that never settles.
async function tapInPlace(page, sel, minHeight) {
  const loc = page.locator(sel).first();
  await loc.waitFor({ state: 'visible', timeout: 10000 });
  await loc.scrollIntoViewIfNeeded();
  await loc.evaluate(el => new Promise(resolve => {
    const end = performance.now() + 5000;
    let last = '', still = 0;
    (function tick() {
      const r = el.getBoundingClientRect();
      const at = [r.left, r.top, r.width, r.height].map(Math.round).join();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      still = at === last && !!hit && el.contains(hit) ? still + 1 : 0;
      last = at;
      if (still >= 3 || performance.now() > end) resolve();
      else requestAnimationFrame(tick);
    })();
  }));
  const b = await loc.boundingBox();
  const vp = page.viewportSize();
  assert(b && b.x >= 0 && b.x + b.width <= vp.width && b.y >= 0 && b.y + b.height <= vp.height, sel + ' off screen ' + JSON.stringify(b));
  assert(b.height >= (minHeight || 44), sel + ' is ' + b.height + ' px tall');
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  const hit = await loc.evaluate((el, [x, y]) => { const t = document.elementFromPoint(x, y); return !!t && el.contains(t); }, [x, y]);
  assert(hit, sel + ' is covered at its centre');
  await page.touchscreen.tap(x, y);
  await delay(550); // two taps a finger apart (tests/e2e-tap.js)
  return b;
}


module.exports = { requiredFile, freePort, stop, startServer, tracker, liveReady, hashParams, notice, inject, openControls, tapInPlace, delay };
