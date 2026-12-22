/* Unit tests for the deployment logo on Home and in the nav (branding M2):
 * window.BrandLogo in public/customize-v2.js, run in a vm context with the
 * real public/roles.js (isSafeImageUrl, the check behind _brandUrlOk).
 *
 *  - urlFor(branding, dark): logoUrlDark while dark, logoUrl while light,
 *    logoUrl for both without logoUrlDark, an unsafe URL ignored.
 *  - hero(branding, dark): null without a custom logo (Home keeps the
 *    inline CoreScope SVG, no credit); else { src, alt, creditUrl }.
 *  - expected(): before the server's branding is in, a custom logo is
 *    expected only when the server stamped data-brand-logo on <html> or a
 *    stored override names a safe logo (PR #1358 review F1).
 *  - the customizer's Branding tab has the "Logo URL (dark theme)" field.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function load() {
  const storage = {};
  const localStorage = {
    getItem(k) { return k in storage ? storage[k] : null; },
    setItem(k, v) { storage[k] = String(v); },
    removeItem(k) { delete storage[k]; },
  };
  const el = () => ({
    id: '', textContent: '', innerHTML: '', className: '', style: {},
    setAttribute() {}, appendChild() {}, addEventListener() {},
    querySelectorAll: () => [], querySelector: () => null,
  });
  const ctx = {
    window: {
      addEventListener() {}, dispatchEvent() {}, SITE_CONFIG: {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      location: { hash: '', origin: 'https://mesh.example', protocol: 'https:' },
    },
    document: {
      readyState: 'loading', createElement: el, head: { appendChild() {} }, body: el(),
      getElementById: () => null, addEventListener() {},
      querySelectorAll: () => [], querySelector: () => null,
      documentElement: {
        style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
        dataset: {}, getAttribute: () => 'light',
      },
    },
    console, localStorage,
    setTimeout: (fn) => fn(), clearTimeout() {},
    MutationObserver: class { observe() {} },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    URL, Date, Math, JSON, Promise,
    // roles.js asks /api/config/client at load; nothing answers here.
    fetch: () => new Promise(() => {}),
  };
  ctx.window.localStorage = localStorage;
  ctx.window.document = ctx.document;
  ctx.self = ctx.window;
  vm.createContext(ctx);
  for (const f of ['payload-labels.js', 'roles.js', 'customize-v2.js']) {
    vm.runInContext(fs.readFileSync('public/' + f, 'utf8'), ctx, { filename: 'public/' + f });
  }
  // roles.js and customize-v2.js both publish on `window`.
  return ctx.window;
}

const W = load();
const BL = W.BrandLogo;
const LIGHT = '/brand/light.svg';
const DARK = 'https://logos.example/dark.svg';

console.log('\n📋 Branding M2 — deployment logo per theme\n');

test('window.BrandLogo is exported with urlFor and hero', () => {
  assert.ok(BL, 'window.BrandLogo missing');
  assert.strictEqual(typeof BL.urlFor, 'function');
  assert.strictEqual(typeof BL.hero, 'function');
});

console.log('navIsDark (the nav logo follows the nav background, not the page theme):');
test('the built-in dark nav (#0f0f23) is dark in a light page too', () => {
  assert.strictEqual(typeof BL.navIsDark, 'function');
  assert.strictEqual(BL.navIsDark('#0f0f23', false), true);
  assert.strictEqual(BL.navIsDark(' #1a1a2e ', false), true);
  assert.strictEqual(BL.navIsDark('rgb(15, 15, 35)', false), true);
});
test('a light nav colour is light in a dark page too', () => {
  assert.strictEqual(BL.navIsDark('#f5f5f5', true), false);
  assert.strictEqual(BL.navIsDark('#ffffff', true), false);
  assert.strictEqual(BL.navIsDark('rgb(230, 232, 239)', true), false);
});
test('the switch point is where black and white text contrast equally', () => {
  assert.strictEqual(BL.navIsDark('#737373', false), true);   // L ~ 0.171
  assert.strictEqual(BL.navIsDark('#777777', true), false);   // L ~ 0.184
});
test('an unreadable nav colour falls back to the page theme', () => {
  assert.strictEqual(BL.navIsDark('', true), true);
  assert.strictEqual(BL.navIsDark('', false), false);
  assert.strictEqual(BL.navIsDark('var(--x)', false), false);
  assert.strictEqual(BL.navIsDark(undefined, true), true);
});
test('a dark nav in a light page takes logoUrlDark (the logo for a dark background)', () => {
  const b = { logoUrl: LIGHT, logoUrlDark: DARK };
  assert.strictEqual(BL.urlFor(b, BL.navIsDark('#0f0f23', false)), DARK);
  assert.strictEqual(BL.urlFor(b, BL.navIsDark('#f5f5f5', true)), LIGHT);
});

console.log('urlFor:');
test('logoUrlDark while dark, logoUrl while light', () => {
  const b = { logoUrl: LIGHT, logoUrlDark: DARK };
  assert.strictEqual(BL.urlFor(b, true), DARK);
  assert.strictEqual(BL.urlFor(b, false), LIGHT);
});
test('without logoUrlDark, logoUrl serves both themes', () => {
  assert.strictEqual(BL.urlFor({ logoUrl: LIGHT }, true), LIGHT);
  assert.strictEqual(BL.urlFor({ logoUrl: LIGHT, logoUrlDark: '' }, true), LIGHT);
  assert.strictEqual(BL.urlFor({ logoUrl: LIGHT, logoUrlDark: null }, false), LIGHT);
});
test('only logoUrlDark: the dark logo while dark, none while light', () => {
  assert.strictEqual(BL.urlFor({ logoUrlDark: DARK }, true), DARK);
  assert.strictEqual(BL.urlFor({ logoUrlDark: DARK }, false), '');
});
test('an unsafe logoUrlDark is ignored (falls back to logoUrl)', () => {
  for (const bad of ['javascript:alert(1)', ' JaVa\tScRiPt:x', 'data:text/html,<b>x</b>', 'vbscript:x']) {
    assert.strictEqual(BL.urlFor({ logoUrl: LIGHT, logoUrlDark: bad }, true), LIGHT, bad);
  }
});
test('an unsafe logoUrl is ignored', () => {
  assert.strictEqual(BL.urlFor({ logoUrl: 'javascript:alert(1)' }, false), '');
  assert.strictEqual(BL.urlFor({ logoUrl: 'javascript:alert(1)', logoUrlDark: DARK }, false), '');
  assert.strictEqual(BL.urlFor({ logoUrl: 'javascript:alert(1)', logoUrlDark: DARK }, true), DARK);
});
test('no branding / no logo / non-string values → no custom logo', () => {
  assert.strictEqual(BL.urlFor(null, true), '');
  assert.strictEqual(BL.urlFor(undefined, false), '');
  assert.strictEqual(BL.urlFor({}, false), '');
  assert.strictEqual(BL.urlFor({ logoUrl: 42, logoUrlDark: { a: 1 } }, true), '');
});

console.log('hero:');
test('no custom logo → null (inline CoreScope SVG, no credit)', () => {
  assert.strictEqual(BL.hero({}, false), null);
  assert.strictEqual(BL.hero({ siteName: 'X' }, true), null);
  assert.strictEqual(BL.hero({ logoUrl: 'javascript:alert(1)' }, false), null);
  assert.strictEqual(BL.hero({ logoUrlDark: DARK }, false), null);
});
test('custom logo → src per theme, alt = site name, credit link', () => {
  W.SOURCE_REPO_URL = 'https://github.example/CoreScope';
  const b = { siteName: 'Test Mesh', logoUrl: LIGHT, logoUrlDark: DARK };
  const light = BL.hero(b, false), dark = BL.hero(b, true);
  assert.strictEqual(light.src, LIGHT);
  assert.strictEqual(dark.src, DARK);
  assert.strictEqual(light.alt, 'Test Mesh');
  assert.strictEqual(light.creditUrl, 'https://github.example/CoreScope');
});
test('alt falls back to CoreScope without a site name', () => {
  assert.strictEqual(BL.hero({ logoUrl: LIGHT }, false).alt, 'CoreScope');
});

console.log('expected:');
{
  const attrs = new Set();
  W.document.documentElement.hasAttribute = (n) => attrs.has(n);
  const store = (v) => { if (v === undefined) W.localStorage.removeItem('cs-theme-overrides'); else W.localStorage.setItem('cs-theme-overrides', typeof v === 'string' ? v : JSON.stringify(v)); };
  test('ready() is false before init (no server branding yet)', () => {
    assert.strictEqual(BL.ready(), false);
  });
  test('no stamp, no override → no logo expected (the SVG shows at first paint)', () => {
    store(undefined);
    assert.strictEqual(BL.expected(), false);
    store({ branding: { siteName: 'X' } });
    assert.strictEqual(BL.expected(), false);
    store({ theme: { accent: '#123456' } });
    assert.strictEqual(BL.expected(), false);
  });
  test('the server stamp data-brand-logo → a logo is expected', () => {
    store(undefined);
    attrs.add('data-brand-logo');
    try { assert.strictEqual(BL.expected(), true); } finally { attrs.delete('data-brand-logo'); }
  });
  test('a stored override with a safe logoUrl or logoUrlDark → expected', () => {
    store({ branding: { logoUrl: LIGHT } });
    assert.strictEqual(BL.expected(), true);
    store({ branding: { logoUrlDark: DARK } });
    assert.strictEqual(BL.expected(), true);
  });
  test('an unsafe, blank or non-string override, or broken storage → not expected', () => {
    for (const b of [{ logoUrl: 'javascript:alert(1)' }, { logoUrl: '' }, { logoUrlDark: 42 }, null]) {
      store({ branding: b });
      assert.strictEqual(BL.expected(), false, JSON.stringify(b));
    }
    store('{not json');
    assert.strictEqual(BL.expected(), false);
    store('null');
    assert.strictEqual(BL.expected(), false);
    store(undefined);
  });
}

console.log('customizer:');
test('Branding tab wires branding.logoUrlDark with an override dot', () => {
  const src = fs.readFileSync('public/customize-v2.js', 'utf8');
  assert.ok(/Logo URL \(dark theme\)' \+ _overrideDot\('branding', 'logoUrlDark'\)/.test(src), 'label + override dot');
  assert.ok(/data-cv2-field="branding\.logoUrlDark"/.test(src), 'input field');
  assert.ok(/b\.logoUrlDark && _brandUrlOk\(b\.logoUrlDark\)/.test(src), 'preview only for a safe URL');
});

console.log('\n' + (passed + failed) + ' tests: ' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed > 0 ? 1 : 0);
