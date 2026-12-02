// Shared by the browser tests: the route → file map of the info pages and a loopback
// server that serves them the way the site does (each page at "<route>/", the assets
// under /meshview-info-assets/). Not a test itself, and not for the web root.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// Public route → source file in this folder.
const pages = {
  '/velkommen': 'index.html',
  '/guider': 'guider.html',
  '/faq': 'faq.html',
  '/observer': 'observer.html',
  '/hardware': 'hardware.html',
  '/radio': 'radio.html',
  '/vaerktoejer': 'vaerktoejer.html'
};
const types = { '.css': 'text/css', '.js': 'text/javascript', '.ttf': 'font/ttf', '.jpg': 'image/jpeg', '.txt': 'text/plain' };

// Synthetic API answers for the welcome page's live panels and the LIVE dot.
function sampleApi(url) {
  const now = new Date().toISOString();
  return url.pathname === '/api/stats' ? { totalNodes: 1, totalPackets: 12, totalObservers: 1 } :
    url.pathname === '/api/nodes' ? [{ name: 'Testnode', role: 'repeater', last_seen: now, lat: 56, lon: 10 }] :
    url.pathname === '/api/observers' ? [{ name: 'Testobserver', packetsLastHour: 5 }] :
    [{ observer_name: 'Testobserver', snr: 8, timestamp: now }];
}

// api(url) returns the JSON value for an /api/ path. extra maps a test-only path to a
// function that returns an HTML string. Resolves to { origin, close }.
function start({ api = () => [], extra = {} } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(api(url)));
    }
    if (extra[url.pathname]) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(extra[url.pathname]());
    }
    // Like the site: "<route>" redirects to "<route>/", which is the page.
    if (pages[url.pathname]) { res.statusCode = 301; res.setHeader('Location', url.pathname + '/' + url.search); return res.end(); }
    let file = pages[url.pathname.replace(/\/$/, '')];
    if (url.pathname.startsWith('/meshview-info-assets/')) file = 'assets/' + url.pathname.slice('/meshview-info-assets/'.length);
    if (!file || file.includes('..') || !fs.existsSync(path.join(__dirname, file))) { res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', types[path.extname(file)] || 'text/html; charset=utf-8');
    res.end(fs.readFileSync(path.join(__dirname, file)));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(done => server.close(done))
  })));
}

module.exports = { pages, sampleApi, start };
