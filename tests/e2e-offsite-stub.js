'use strict';
/* No request from an E2E page leaves the machine (#1575).
 *
 * page.goto waits for `load`, and `load` waits for every map tile the page
 * asked for before it. Suites that let the base map's tiles come from the
 * internet timed out whenever one tile server was slow (#1575: 1920x1080
 * kiosk steps of the Live map size suite, `page.goto: Timeout 30000ms
 * exceeded`).
 *
 * stubOffsite(target) routes every http(s) request to a host other than
 * localhost, 127.0.0.1 or [::1] on a BrowserContext (or Page) to a 1x1 PNG.
 * A real image, not an empty answer: Leaflet then marks the tile loaded
 * (.leaflet-tile-loaded) and axe sees an image behind the map's text, as
 * with the real tiles. Requests to the CoreScope server under test are not
 * touched, so a slow or broken server still fails the suite.
 *
 * installOffsiteStub() does that for every context a suite opens: it wraps
 * launch/launchPersistentContext of the Playwright browser types so that
 * browser.newContext() and browser.newPage() return a context that already
 * has the stub, including contexts opened by shared helpers under tests/.
 * A suite calls it once, at the top. Each suite calls it itself instead of
 * the shard runner injecting it, so a suite run on its own behaves the same
 * as in CI.
 *
 * The stub is the first route of each context, and Playwright tries routes
 * newest first: a route a suite adds later still wins for its own URLs.
 * A release walk with --base also leaves that exact hostname alone: use
 * installOffsiteStub({ base: url }) for this routing mode.
 *
 * installOffsiteStub({ httpCache: true }) is for a suite that checks the
 * browser's HTTP cache (a reload answered from cache or by a 304, one
 * request per image). Playwright turns that cache off in a context with any
 * route, so this mode adds no route: Chromium is launched with
 * --host-resolver-rules that make every host but localhost, 127.0.0.1 and
 * [::1] fail at once (net::ERR_NAME_NOT_RESOLVED), and tiles stay blank.
 */

const { Buffer } = require('node:buffer');
const OFFSITE = /^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i;
const TILE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ceIEAAS0AlkWLoFAAAAAAElFTkSuQmCC', 'base64');
// The rule covers IP literals too, so loopback is excluded by name and by
// address; Chromium spells the IPv6 one without brackets.
const NO_OTHER_HOSTS = '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE ::1';

function tileAnswer(route) {
  return route.fulfill({ status: 200, contentType: 'image/png', body: TILE });
}

const stubbed = new WeakSet();

async function stubOffsite(target, baseHost) {
  if (stubbed.has(target)) return;
  stubbed.add(target);
  const pattern = baseHost ? url =>
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    !['localhost', '127.0.0.1', '[::1]', baseHost].includes(url.hostname) : OFFSITE;
  await target.route(pattern, tileAnswer);
}

function wrapBrowser(browser, baseHost) {
  const newContext = browser.newContext.bind(browser);
  const newPage = browser.newPage.bind(browser);
  browser.newContext = async (...args) => {
    const ctx = await newContext(...args);
    await stubOffsite(ctx, baseHost);
    return ctx;
  };
  browser.newPage = async (...args) => {
    const page = await newPage(...args);
    await stubOffsite(page.context(), baseHost);
    return page;
  };
  return browser;
}

function withResolverRule(options) {
  const o = Object.assign({}, options);
  o.args = (o.args || []).concat(NO_OTHER_HOSTS);
  return o;
}

const wrapped = new WeakSet();

function installOffsiteStub(opts, playwright) {
  const httpCache = !!(opts && opts.httpCache);
  const baseHost = opts && opts.base ? new URL(opts.base).hostname : null;
  let pw = playwright;
  if (!pw) {
    try { pw = require('playwright'); } catch (_) { return; } // suite skips on its own
  }
  for (const name of ['chromium', 'firefox', 'webkit']) {
    const type = pw[name];
    if (!type || wrapped.has(type)) continue;
    wrapped.add(type);
    const launch = type.launch.bind(type);
    const launchPersistentContext = type.launchPersistentContext.bind(type);
    if (httpCache) {
      if (name !== 'chromium') continue; // the resolver rule is a Chromium flag
      type.launch = (options) => launch(withResolverRule(options));
      type.launchPersistentContext = (dir, options) => launchPersistentContext(dir, withResolverRule(options));
      continue;
    }
    type.launch = async (...args) => wrapBrowser(await launch(...args), baseHost);
    type.launchPersistentContext = async (...args) => {
      const ctx = await launchPersistentContext(...args);
      await stubOffsite(ctx, baseHost);
      return ctx;
    };
  }
}

module.exports = { OFFSITE, NO_OTHER_HOSTS, stubOffsite, installOffsiteStub };
