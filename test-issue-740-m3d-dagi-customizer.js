/* test-issue-740-m3d-dagi-customizer.js — #740 M3d: the Danish areas
 * (DAGI) filter's settings in the customizer (public/customize-v2.js,
 * section `dagi`), the one rule they follow (public/dagi-filter.js,
 * DagiFilter.SETTINGS) and how the filter uses them.
 *
 * The real files run in vm sandboxes; nothing is copied. The customizer
 * runs in tests/customizer-sandbox.js, and dagi-filter.js (with
 * url-state.js) runs after it in the same realm, as index.html orders them.
 * A small element stub stands in for the DOM the control builds.
 *
 * Covered:
 *   1. the rule: two switches, both on by default, booleans only;
 *   2. the customizer: a known object section, only valid values stored,
 *      import validation (non-booleans refused, unknown keys warned),
 *      export round trip, the change event, Reset All, the Display badge,
 *      the rendered section (only where DAGI is offered);
 *   3. the filter, showControl off: no control, a link's DAGI param leaves
 *      the URL and is neither applied, saved nor sent (also on a cold start,
 *      before the customizer has booted); the saved choice comes back when
 *      it is turned on again, live, on the change event;
 *   4. the filter, showHiddenNotice off: no hidden-count notice on any page
 *      and no request for the count;
 *   5. the docs name both settings.
 *
 * Runs via: node test-issue-740-m3d-dagi-customizer.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { loadCustomizer: loadCustomizerSandbox } = require('./tests/customizer-sandbox');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
const plain = (o) => (o === undefined ? o : JSON.parse(JSON.stringify(o)));
const flush = () => new Promise((r) => setImmediate(r));

const KEYS = ['showControl', 'showHiddenNotice'];
const DEFAULTS = { showControl: true, showHiddenNotice: true };
const LS_FILTER = 'meshcore-dagi-filter';
const LS_OVERRIDES = 'cs-theme-overrides';

const CONFIG = {
  enabled: true,
  credit: 'Indeholder data fra Klimadatastyrelsen, DAGI, november 2026, CC BY 4.0 — data bearbejdet',
  source: { licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', termsUrl: 'https://dataforsyningen.dk/terms' },
  layers: [
    { layer: 'kommune', param: 'kommune', areas: [{ code: '0751', name: 'Aarhus' }, { code: '0860', name: 'Hjørring' }] },
    { layer: 'region', param: 'dkregion', areas: [{ code: '1082', name: 'Region Midtjylland' }] },
    { layer: 'postnummer', param: 'postnr', areas: [{ code: '8000', name: 'Aarhus C' }] },
  ],
};

/* ---------- a small element stub (what render() touches) ---------- */

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null;
    this.attrs = {}; this.className = ''; this.hidden = false; this.style = {}; this._text = ''; this.type = '';
    this.listeners = [];
  }
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      add: (c) => { if (!list().includes(c)) self.className = list().concat(c).join(' '); },
      remove: (c) => { self.className = list().filter((x) => x !== c).join(' '); },
    };
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children = []; this._text = String(v); }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, fn) { this.listeners.push([t, fn]); }
  removeEventListener() {}
  focus() {}
  all() { return [this].concat(...this.children.map((c) => c.all())); }
  find(cls) { return this.all().filter((e) => e.classList.contains(cls)); }
}

/**
 * The customizer, then url-state.js and dagi-filter.js in the same realm.
 * opts.overrides: the viewer's stored customizer overrides (cs-theme-overrides).
 * opts.stored: the saved filter choice. opts.hash: the URL hash.
 * opts.init: run the customizer's init({}) before dagi-filter.js loads
 * (false: a cold start, the customizer has not booted yet).
 * opts.noFilter: no dagi-filter.js at all (no rule on the page).
 * opts.dagi: window.MC_DAGI (default true).
 */
function load(opts) {
  opts = opts || {};
  const requests = [];
  const replaced = [];
  const listeners = {};
  const c = loadCustomizerSandbox({
    setup: (ctx) => {
      if (opts.overrides) ctx.localStorage.setItem(LS_OVERRIDES, JSON.stringify(opts.overrides));
      if (opts.stored) ctx.localStorage.setItem(LS_FILTER, JSON.stringify(opts.stored));
      const location = { hash: opts.hash || '#/nodes', origin: 'https://mesh.example', pathname: '/', search: '' };
      const history = { state: null, replaceState(st, _t, url) { location.hash = url; replaced.push(url); } };
      ctx.location = location;
      ctx.history = history;
      ctx.URLSearchParams = URLSearchParams;
      ctx.Promise = Promise;
      ctx.encodeURIComponent = encodeURIComponent;
      ctx.decodeURIComponent = decodeURIComponent;
      ctx.Intl = Intl;
      ctx.fetch = (url) => {
        requests.push(url);
        if (url === '/api/config/dagi') return Promise.resolve({ ok: true, json: () => Promise.resolve(CONFIG) });
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ unpositionedHidden: 4 }) });
      };
      ctx.document.createElement = (t) => new El(t);
      ctx.document.createElementNS = (_ns, t) => new El(t);
      const record = ctx.window.dispatchEvent;
      Object.assign(ctx.window, {
        location, history, MC_DAGI: opts.dagi === undefined ? true : opts.dagi,
        matchMedia: () => ({ matches: false }),
        addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
        removeEventListener: (t, fn) => { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
        dispatchEvent: (ev) => { record(ev); (listeners[ev.type] || []).slice().forEach((fn) => fn(ev)); return true; },
      });
    },
  });
  if (opts.init !== false) c.api.init({});
  if (!opts.noFilter) {
    ['url-state.js', 'dagi-filter.js'].forEach((f) => {
      vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), c.ctx, { filename: f });
    });
    c.ctx.window.URLState = c.ctx.URLState || c.ctx.window.URLState;
  }
  return Object.assign(c, {
    DF: c.ctx.window.DagiFilter, requests, replaced, location: c.ctx.location,
    stored: () => JSON.parse(c.localStorage.getItem(LS_OVERRIDES) || '{}'),
    saved: () => JSON.parse(c.localStorage.getItem(LS_FILTER) || 'null'),
    /** Store the section and run the pipeline, as a customizer change does. */
    set: (section) => {
      const ov = c.api.readOverrides();
      if (section) ov.dagi = section; else delete ov.dagi;
      c.api.writeOverrides(ov);
      // _runPipeline's order: SITE_CONFIG first, then applyCSS (the event).
      const eff = c.api.computeEffective({}, c.api.readOverrides());
      c.ctx.window.SITE_CONFIG = eff;
      c.api.applyCSS(eff, c.api.readOverrides());
    },
  });
}

async function mount(s) {
  const box = new El('div');
  await s.DF.init(box);
  await flush();
  return box;
}

// ── 1. The rule ─────────────────────────────────────────────────────────────

test('the rule: two switches, both on by default, booleans only', () => {
  const s = load();
  const R = s.DF.SETTINGS;
  assert(R && typeof R.valid === 'function' && typeof R.resolve === 'function', 'DagiFilter.SETTINGS missing');
  assert.deepStrictEqual(Array.from(R.KEYS), KEYS);
  assert.deepStrictEqual(plain(R.DEFAULTS), DEFAULTS);
  KEYS.forEach((k) => {
    assert.strictEqual(R.valid(k, true), true);
    assert.strictEqual(R.valid(k, false), true);
    [1, 0, 'true', 'false', null, undefined, {}, []].forEach((v) => assert.strictEqual(R.valid(k, v), false, k + ' = ' + JSON.stringify(v)));
  });
  assert.strictEqual(R.valid('enabled', true), false, 'an unknown key');
  assert.deepStrictEqual(plain(R.resolve({})), DEFAULTS);
  assert.deepStrictEqual(plain(R.resolve(null)), DEFAULTS);
  assert.deepStrictEqual(plain(R.resolve({ showControl: false, showHiddenNotice: 'no' })), { showControl: false, showHiddenNotice: true });
});

// ── 2. The customizer ───────────────────────────────────────────────────────

test('dagi is a known object section with the rule\'s keys', () => {
  const { api } = load();
  assert(api.VALID_SECTIONS.indexOf('dagi') >= 0);
  assert.deepStrictEqual(Array.from(api.DAGI_SETTING_KEYS), KEYS);
  assert.strictEqual(api.validateShape({ dagi: { showControl: false } }).valid, true);
  const bad = api.validateShape({ dagi: 'off' });
  assert.strictEqual(bad.valid, false);
  assert(/must be an object/.test(bad.errors.join(' ')), bad.errors.join(' '));
});

test('defaults: with nothing stored both settings are on', () => {
  const { api } = load();
  assert.deepStrictEqual(plain(api.dagiSettings(api.computeEffective({}, {}))), DEFAULTS);
  assert.deepStrictEqual(plain(api.dagiSettings({})), DEFAULTS);
});

test('isValidDagiSetting judges one key/value', () => {
  const { api } = load();
  assert.strictEqual(api.isValidDagiSetting('showControl', false), true);
  assert.strictEqual(api.isValidDagiSetting('showHiddenNotice', true), true);
  assert.strictEqual(api.isValidDagiSetting('showControl', 'false'), false);
  assert.strictEqual(api.isValidDagiSetting('showControl', 0), false);
  assert.strictEqual(api.isValidDagiSetting('layers', true), false);
});

test('only valid settings are stored; each rejected one warns', () => {
  const c = load();
  c.api.writeOverrides({ dagi: { showControl: 'no', showHiddenNotice: false, layers: true } });
  assert.deepStrictEqual(c.stored().dagi, { showHiddenNotice: false });
  assert.strictEqual(c.warnings.filter((w) => /Invalid Danish area filter setting/.test(w)).length, 1, c.warnings.join('\n'));
  const d = load();
  d.api.writeOverrides({ dagi: { showControl: false, showHiddenNotice: true } });
  assert.deepStrictEqual(d.stored().dagi, { showControl: false, showHiddenNotice: true });
});

test('without the rule on the page no setting is accepted', () => {
  const c = load({ noFilter: true });
  c.api.writeOverrides({ dagi: { showControl: false } });
  assert.strictEqual(c.stored().dagi, undefined);
  assert.strictEqual(c.api.dagiSettings({}), null);
  assert.strictEqual(c.api.renderDagiSettings(), '');
  assert.strictEqual(c.api.validateShape({ dagi: { showControl: false } }).valid, false);
});

test('import: a non-boolean is refused with its key named; an unknown key only warns', () => {
  const { api, warnings } = load();
  const res = api.validateShape({ dagi: { showControl: 'false', showHiddenNotice: 1, layers: 'kommune' } });
  assert.strictEqual(res.valid, false);
  const msg = res.errors.join(' | ');
  assert(/dagi\.showControl = "false" .*true or false/.test(msg), msg);
  assert(/dagi\.showHiddenNotice = "1" .*true or false/.test(msg), msg);
  assert.strictEqual(res.errors.length, 2, msg);
  assert(warnings.some((w) => /Unknown dagi key in import: layers/.test(w)), warnings.join('\n'));
  assert.strictEqual(api.validateShape({ dagi: { showControl: null } }).valid, false, 'null is not a boolean');
  assert.strictEqual(api.validateShape({ dagi: { showControl: false, showHiddenNotice: true } }).valid, true);
});

test('the dagi section survives an export round trip', () => {
  const first = load();
  const delta = { dagi: { showControl: false, showHiddenNotice: false } };
  first.api.writeOverrides(delta);
  const exported = first.api.readOverrides();
  assert.deepStrictEqual(plain(exported), delta);
  const second = load();
  const shape = second.api.validateShape(exported);
  assert.strictEqual(shape.valid, true, shape.errors.join('; '));
  second.api.writeOverrides(exported);
  assert.deepStrictEqual(plain(second.api.readOverrides()), delta);
  assert.deepStrictEqual(plain(second.api.dagiSettings(second.api.computeEffective({}, exported))), delta.dagi);
});

test('a changed setting announces dagi-settings-changed; an unchanged one is silent', () => {
  const c = load({ init: false });
  c.events.length = 0;
  c.api.writeOverrides({ dagi: { showHiddenNotice: false } });
  c.api.init({});
  c.events.length = 0;
  c.set({ showHiddenNotice: false, showControl: false });
  assert(c.events.indexOf('dagi-settings-changed') >= 0, 'no signal: ' + c.events.join(', '));
  c.events.length = 0;
  c.api.applyCSS(c.api.computeEffective({}, c.api.readOverrides()), c.api.readOverrides());
  assert.strictEqual(c.events.indexOf('dagi-settings-changed'), -1, 'a no-op run announced a change');
});

test('Reset All: the section is gone and the defaults apply', () => {
  const c = load();
  c.api.writeOverrides({ dagi: { showControl: false, showHiddenNotice: false } });
  c.api.resetAll();
  assert.strictEqual(c.localStorage.getItem(LS_OVERRIDES), null);
  assert.deepStrictEqual(plain(c.api.dagiSettings(c.api.computeEffective({}, c.api.readOverrides()))), DEFAULTS);
});

test('the Display tab badge counts the dagi overrides', () => {
  const c = load();
  const badge = () => {
    const m = c.api.renderTabs().match(/data-tab="display"[^>]*>[\s\S]*?<\/button>/);
    assert(m, 'no Display tab');
    const b = m[0].match(/cv2-tab-badge">(\d+)</);
    return b ? Number(b[1]) : 0;
  };
  assert.strictEqual(badge(), 0);
  c.api.writeOverrides({ dagi: { showControl: false } });
  assert.strictEqual(badge(), 1);
  c.api.writeOverrides({ dagi: { showControl: false, showHiddenNotice: false } });
  assert.strictEqual(badge(), 2);
});

test('the Danish Areas section: two checkboxes at the effective values, only where DAGI is offered', () => {
  const c = load();
  c.ctx.window.SITE_CONFIG = { dagi: { showControl: false } };
  const html = c.api.renderDagiSettings();
  assert(/Danish Areas/.test(html), html);
  const input = (h, key) => {
    const m = h.match(new RegExp('<input[^>]*data-cv2-dagi="' + key + '"[^>]*>'));
    return m && m[0];
  };
  assert(/type="checkbox"/.test(input(html, 'showControl')) && !/checked/.test(input(html, 'showControl')), input(html, 'showControl'));
  assert(/type="checkbox"/.test(input(html, 'showHiddenNotice')) && /checked/.test(input(html, 'showHiddenNotice')), input(html, 'showHiddenNotice'));
  KEYS.forEach((k) => assert(new RegExp('for="cv2-dagi-' + k + '"').test(html) && new RegExp('id="cv2-dagi-' + k + '"').test(html), k + ' label not bound'));
  assert(c.api.renderDisplay().indexOf('Danish Areas') >= 0, 'not in the Display tab');
  assert.strictEqual(load({ dagi: false }).api.renderDagiSettings(), '', 'shown without DAGI offered');
});

test('the customizer and the filter share one rule (no second copy of the keys or defaults)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'customize-v2.js'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert(/DagiFilter\.SETTINGS|DagiFilter && window\.DagiFilter\.SETTINGS|\.SETTINGS/.test(code));
  assert(!/showControl\s*:\s*true/.test(code), 'customize-v2.js hard-codes a dagi default');
});

// ── 3. The filter: showControl ──────────────────────────────────────────────

test('defaults: the control is shown and a link applies, as before M3d', async () => {
  const s = load({ hash: '#/nodes?kommune=0751' });
  assert.strictEqual(s.DF.syncFromUrl(s.location.hash), true);
  assert.deepStrictEqual(plain(s.DF.getSelected()), { param: 'kommune', code: '0751' });
  const box = await mount(s);
  assert.notStrictEqual(box.style.display, 'none');
  assert.strictEqual(box.find('dagi-trigger').length, 1);
  assert.strictEqual(s.DF.queryString(), '&kommune=0751');
});

test('showControl off: no control; a link\'s param leaves the URL, is not applied, saved or sent', async () => {
  const s = load({ overrides: { dagi: { showControl: false } }, stored: { param: 'kommune', code: '0860' },
    hash: '#/nodes?search=x&kommune=0751&role=repeater' });
  assert.strictEqual(s.DF.syncFromUrl(s.location.hash), false);
  assert.strictEqual(s.location.hash, '#/nodes?search=x&role=repeater', 'the param stayed in the URL');
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.DF.hashParam(), '');
  const box = await mount(s);
  assert.strictEqual(box.style.display, 'none');
  assert.strictEqual(box.find('dagi-trigger').length, 0, 'the control was drawn');
  await s.DF.ready();
  assert.strictEqual(s.DF.queryString(), '', 'a filter is applied');
  assert.strictEqual(s.DF.polygonQuery(), '');
  assert.deepStrictEqual(s.saved(), { param: 'kommune', code: '0860' }, 'the saved choice was touched');
  assert.strictEqual(s.DF.select({ param: 'kommune', code: '0751' }), false, 'select() picked while off');
  assert.strictEqual(s.DF.getSelected(), null);
});

test('showControl off on a cold start: the stored override counts before the customizer has booted', async () => {
  const s = load({ init: false, overrides: { dagi: { showControl: false } }, hash: '#/packets?postnr=8000' });
  assert.strictEqual(s.api.initDone, false);
  s.DF.syncFromUrl(s.location.hash);
  assert.strictEqual(s.location.hash, '#/packets');
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.saved(), null, 'the link was saved');
  await s.DF.ready();
  assert.strictEqual(s.DF.queryString(), '');
});

test('showControl off: a saved choice is not applied at load, and comes back when turned on', async () => {
  const s = load({ overrides: { dagi: { showControl: false } }, stored: { param: 'kommune', code: '0751' } });
  assert.strictEqual(s.DF.getSelected(), null, 'the saved choice applies while off');
  const seen = [];
  s.DF.onChange((sel) => seen.push(plain(sel)));
  const box = await mount(s);
  assert.strictEqual(box.find('dagi-trigger').length, 0);
  s.set({});
  await flush();
  assert.deepStrictEqual(plain(s.DF.getSelected()), { param: 'kommune', code: '0751' });
  assert.strictEqual(s.DF.queryString(), '&kommune=0751');
  assert.strictEqual(box.find('dagi-trigger').length, 1, 'the control did not come back');
  assert.notStrictEqual(box.style.display, 'none');
  assert.deepStrictEqual(seen, [{ param: 'kommune', code: '0751' }]);
});

test('turning showControl off live: the control goes, the selection is dropped (not forgotten) and announced', async () => {
  // #2069: a link alone is never saved, so the saved choice is the reader's own.
  const s = load({ stored: { param: 'kommune', code: '0751' }, hash: '#/nodes?kommune=0751' });
  s.DF.syncFromUrl(s.location.hash);
  const box = await mount(s);
  const seen = [];
  s.DF.onChange((sel) => seen.push(plain(sel)));
  s.set({ showControl: false });
  assert.deepStrictEqual(seen, [null]);
  assert.strictEqual(s.DF.queryString(), '');
  assert.strictEqual(box.style.display, 'none');
  assert.strictEqual(box.find('dagi-trigger').length, 0);
  assert.strictEqual(s.location.hash, '#/nodes', 'the param stayed in the URL');
  assert.deepStrictEqual(s.saved(), { param: 'kommune', code: '0751' });
});

test('showControl off: kiosk=1 with an area link is stripped too', () => {
  const s = load({ overrides: { dagi: { showControl: false } }, hash: '#/live?kiosk=1&kommune=0751&tour=a' });
  s.DF.syncFromUrl(s.location.hash);
  assert.strictEqual(s.location.hash, '#/live?kiosk=1&tour=a');
  assert.strictEqual(s.DF.getSelected(), null);
});

test('showControl off: Home\'s own ?postnr= (Find your area) is left alone', () => {
  const s = load({ overrides: { dagi: { showControl: false } }, hash: '#/home?postnr=8000&kommune=0751' });
  s.DF.syncFromUrl(s.location.hash, 'postnr');
  assert.strictEqual(s.location.hash, '#/home?postnr=8000');
  assert.strictEqual(s.DF.getSelected(), null);
});

test('turning showControl off live on Home keeps Home\'s own ?postnr= (#1236 F1)', () => {
  const s = load({ hash: '#/home?postnr=8000' });
  s.DF.syncFromUrl(s.location.hash, 'postnr');
  assert.strictEqual(s.DF.getSelected(), null, 'Home\'s postnr was applied');
  s.set({ showControl: false });
  assert.strictEqual(s.location.hash, '#/home?postnr=8000', 'the toggle stripped Home\'s postnr');
  s.set({});
  assert.strictEqual(s.location.hash, '#/home?postnr=8000', 'turning it on again touched Home\'s postnr');
  // A DAGI link param on Home still goes; Home's own stays.
  s.location.hash = '#/home?postnr=8000&kommune=0751';
  s.DF.syncFromUrl(s.location.hash, 'postnr');
  assert.deepStrictEqual(plain(s.DF.getSelected()), { param: 'kommune', code: '0751' });
  s.set({ showControl: false });
  assert.strictEqual(s.location.hash, '#/home?postnr=8000');
});

test('the remembered page param is the current page\'s: off on Packets strips postnr= there (#1236 F1)', () => {
  const s = load({ hash: '#/home?postnr=8000' });
  s.DF.syncFromUrl(s.location.hash, 'postnr');
  s.location.hash = '#/packets?postnr=8000';
  s.DF.syncFromUrl(s.location.hash);
  assert.deepStrictEqual(plain(s.DF.getSelected()), { param: 'postnr', code: '8000' });
  s.set({ showControl: false });
  assert.strictEqual(s.location.hash, '#/packets', 'Home\'s keep leaked to the next page');
});

test('controlShown() follows showControl', () => {
  const s = load();
  assert.strictEqual(s.DF.controlShown(), true);
  s.set({ showControl: false });
  assert.strictEqual(s.DF.controlShown(), false);
  s.set({});
  assert.strictEqual(s.DF.controlShown(), true);
});

test('the checkbox save: a value back at its default clears the override; an invalid one stores nothing (#1236 F5)', () => {
  const c = load({ overrides: { dagi: { showControl: false, showHiddenNotice: false } } });
  c.api.saveDagiSetting('showControl', true);
  assert.deepStrictEqual(c.stored().dagi, { showHiddenNotice: false }, 'the default was stored as an override');
  c.api.saveDagiSetting('showHiddenNotice', true);
  assert.strictEqual(c.stored().dagi, undefined, 'the section was left behind');
  c.api.saveDagiSetting('showControl', false);
  assert.deepStrictEqual(c.stored().dagi, { showControl: false });
  c.api.saveDagiSetting('showControl', 'false');
  c.api.saveDagiSetting('layers', false);
  assert.deepStrictEqual(c.stored().dagi, { showControl: false }, 'an invalid value was stored');
  const src = fs.readFileSync(path.join(__dirname, 'public', 'customize-v2.js'), 'utf8');
  assert(/data-cv2-dagi[\s\S]{0,200}_saveDagiSetting\(key, !!inp\.checked\)/.test(src), 'the checkbox does not save through _saveDagiSetting');
});

// ── 4. The filter: showHiddenNotice ─────────────────────────────────────────

test('showHiddenNotice on (default): the notices and the count as before', async () => {
  const s = load();
  assert(/^3 nodes have no position/.test(s.DF.hiddenNotice(3)), s.DF.hiddenNotice(3));
  assert.strictEqual(s.DF.hiddenShort(3), '3 nodes not on map');
  assert.strictEqual(await s.DF.hiddenCount(), 4);
  assert(s.requests.indexOf('/api/analytics/dagi-unpositioned') >= 0);
});

test('showHiddenNotice off: no notice anywhere and no request for the count', async () => {
  const s = load({ overrides: { dagi: { showHiddenNotice: false } } });
  assert.strictEqual(s.DF.hiddenNotice(3), '');
  assert.strictEqual(s.DF.hiddenShort(3), '');
  assert.strictEqual(await s.DF.hiddenCount(), 0);
  assert.strictEqual(s.requests.indexOf('/api/analytics/dagi-unpositioned'), -1, 'the count was asked for');
  s.set({});
  assert(/^3 nodes/.test(s.DF.hiddenNotice(3)), 'turning it on again did not bring the notice back');
});

// ── 5. Docs ─────────────────────────────────────────────────────────────────

test('docs/user-guide/area-filter.md names both settings and their defaults', () => {
  const doc = fs.readFileSync(path.join(__dirname, 'docs', 'user-guide', 'area-filter.md'), 'utf8');
  KEYS.forEach((k) => assert(doc.indexOf('`' + k + '`') >= 0, k + ' is not in the docs'));
  assert(/Customize.*Display|Display tab/i.test(doc), 'where to find the settings');
  assert(/stripped|removed from the (link|URL)/i.test(doc), 'what happens to a link param');
});

(async () => {
  console.log('\n=== #740 M3d: DAGI filter customizer settings ===');
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
