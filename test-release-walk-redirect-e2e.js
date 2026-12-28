'use strict';
/* #1790: exercise release-walk itself in Chromium, using only two loopback
 * hostnames and synthetic HTTP replies. A report failure alone is not enough:
 * the other hostname must never receive the redirected request. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

const app = '<!doctype html><meta charset="utf-8"><title>Walk test</title><nav class="top-nav">Home</nav>';
function html(res, body = app) {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(body);
}
function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}
async function local(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return server;
}

(async () => {
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'release-walk-redirect-'));
  const reached = [];
  const target = await local((req, res) => {
    reached.push(req.url);
    html(res);
  });
  const destination = `http://localhost:${target.address().port}`;
  const sources = [];
  async function walk(name, reply) {
    const source = await local(reply);
    sources.push(source);
    const base = `http://127.0.0.1:${source.address().port}`;
    const dir = path.join(out, name);
    const result = await exec(process.execPath, [path.join(__dirname, 'scripts', 'release-walk.js'), '--base', base,
      '--out', dir, '--pages', '^Home \\(new visitor\\)$'], { timeout: 30000 })
      .then(({ stdout }) => ({ code: 0, stdout, stderr: '' }), ({ code, stdout, stderr }) => ({ code, stdout, stderr }));
    return { ...result, dir };
  }
  try {
    const rejected = await walk('cross-host', (req, res) => redirect(res, req.url === '/app' ? destination + '/foreign' : '/app'));
    assert.deepEqual(reached, [], 'the other hostname should not receive any navigation from the redirect chain');
    assert.equal(rejected.code, 1, rejected.stderr);
    assert.match(rejected.stderr, /redirect left the selected hostname/);
    await assert.rejects(fs.access(path.join(rejected.dir, 'results.json')), { code: 'ENOENT' });
    await assert.rejects(fs.access(path.join(rejected.dir, 'report.md')), { code: 'ENOENT' });
    console.log('  ✓ off-host redirect is blocked before following, even after a same-host hop');

    let apiReached = 0;
    let offHostApiRedirects = 0;
    let imageReached = 0;
    const accepted = await walk('same-host', (req, res) => {
      if (req.url === '/') return redirect(res, '/app');
      if (req.url === '/api/nodes?limit=50') {
        offHostApiRedirects++;
        return redirect(res, destination + '/foreign-api');
      }
      if (req.url === '/api/observers') return redirect(res, '/api/local-observers');
      if (req.url === '/api/local-observers') apiReached++;
      if (req.url.startsWith('/api/')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('[]'); }
      if (req.url === '/image') { imageReached++; return redirect(res, destination + '/foreign-image'); }
      return html(res, app + '<img alt="" src="/image">');
    });
    assert.deepEqual(reached, [], 'discovery and image requests must not escape the selected hostname either');
    assert.equal(offHostApiRedirects, 1, 'node discovery received the off-host redirect');
    assert.equal(apiReached, 1, 'same-host API discovery redirect was followed');
    assert(imageReached >= 4, 'each tour really requested the redirecting image');
    assert.equal(accepted.code, 0, accepted.stderr);
    const report = JSON.parse(await fs.readFile(path.join(accepted.dir, 'results.json'), 'utf8'));
    assert.equal(report.results.length, 4, accepted.stdout);
    assert(report.results.every(step => step.url.startsWith('/app')), 'all tours reach the redirected app on the allowed hostname');
    console.log('  ✓ four walks follow the same-host redirect; discovery and image redirects stay local to that host');
  } finally {
    await Promise.all([...sources, target].map(server => new Promise(resolve => server.close(resolve))));
    await fs.rm(out, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
