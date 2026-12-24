/**
 * The Telemetry view's E2E mocks (shared with the
 * Customize suite and the observer page suite): the 17 readings, the
 * period answer worked out as cmd/server/gateway_telemetry_history.go does,
 * today's answer, the Scout's list, and a Playwright context that answers
 * /api/gateway/telemetry* with them and turns gatewayTelemetry on in
 * /api/config/client. Nothing is written anywhere.
 */
'use strict';
const { closeDropsRoutes } = require('./e2e-quiet-close');
const DAY = 86400;
const HOUR = 3600;
// The server's ranges: span back from the end (0: All) and bucket.
const RANGES = { '24h': [DAY, 0], '7d': [7 * DAY, 0], '30d': [30 * DAY, 6 * HOUR], '90d': [90 * DAY, DAY], '180d': [180 * DAY, DAY], '365d': [365 * DAY, DAY], all: [0, DAY] };
const RANGE_IDS = ['24h', '7d', '30d', '90d', '180d', '365d', 'all'];
const NAME = 'E2E <b>repeater</b>';
const SCOUT_NAME = 'Hill observer';
// The site's settings as the server sends them with the Scout's list
// (GatewayTelemetrySchedule), at their defaults.
const SCHEDULE = { turnMinutes: 60, sensorsHours: 3, dailyHours: 24, backoffAfter: 3, backoffHours: 6, observerPerHour: 20, spacingSeconds: 3, tickSeconds: 30 };

// The 17 readings and how they wander; the order is the table's (each
// reading at its first place in the grid).
const TAU = 2 * Math.PI;
const WAVE = (t, days) => Math.sin(t / (days * DAY) * TAU);
const READINGS = [
  ['voltage', 1, (t) => 3.95 + 0.15 * WAVE(t, 30)],
  ['temperature', 1, (t) => 12 + 8 * WAVE(t, 365) + 3 * WAVE(t, 1)],
  ['tx_air_pct', 0, (t) => 2.5 + 1.5 * WAVE(t, 3)],
  ['tx_queue', 0, (t) => Math.round(1 + WAVE(t, 0.5))],
  ['noise_floor_dbm', 0, (t) => -112 + 3 * WAVE(t, 2)],
  ['rx_air_pct', 0, (t) => 9 + 3 * WAVE(t, 1)],
  ['last_rssi_dbm', 0, (t) => -85 + 8 * WAVE(t, 0.3)],
  ['last_snr_db', 0, (t) => 4 + 3 * WAVE(t, 0.7)],
  ['recv_flood_per_hour', 0, (t) => 0.75 * (120 + 30 * WAVE(t, 1))],
  ['recv_direct_per_hour', 0, (t) => 0.25 * (120 + 30 * WAVE(t, 1))],
  ['sent_flood_per_hour', 0, (t) => 0.6 * (30 + 8 * WAVE(t, 1))],
  ['sent_direct_per_hour', 0, (t) => 0.4 * (30 + 8 * WAVE(t, 1))],
  ['recv_errors_per_hour', 0, (t) => 1 + WAVE(t, 4)],
  ['recv_per_hour', 0, (t) => 120 + 30 * WAVE(t, 1)],
  ['sent_per_hour', 0, (t) => 30 + 8 * WAVE(t, 1)],
  ['flood_dups_per_hour', 0, (t) => 60 + 10 * WAVE(t, 2)],
  ['direct_dups_per_hour', 0, (t) => 3 + 2 * WAVE(t, 5)],
];
const COLUMNS = ['Battery', 'Temperature', 'Transmit airtime', 'Packets waiting to send', 'Noise floor', 'Channel activity',
  'Last packet’s RSSI', 'Last packet’s SNR', 'Received by flood', 'Received direct', 'Sent by flood', 'Sent direct', 'Receive errors',
  'Received', 'Sent', 'Flood duplicates', 'Direct duplicates'];
// The 18 lines in the order the view draws them:
// Receive errors is drawn in Received and sent an hour and in its own graph.
const DRAWN = READINGS.concat([READINGS.find((r) => r[0] === 'recv_errors_per_hour')]);
const r3 = (v) => Math.round(v * 1000) / 1000;
const alignDown = (x, b) => x - (((x % b) + b) % b);
const alignUp = (x, b) => alignDown(x + b - 1, b);

// The hourly readings' times in [lo, hi): two minutes past each hour.
function hours(lo, hi) {
  const out = [];
  let t = alignDown(lo, HOUR) + 120;
  if (t < lo) t += HOUR;
  for (; t < hi; t += HOUR) out.push(t);
  return out;
}

// The period answer, as the server works it out (gwHistoryWindow,
// gwHistoryRanges): o.firstAt, o.restarts, o.now.
function periodAnswer(o, range, endParam) {
  const now = o.now();
  const [span, b] = RANGES[range];
  let from, to;
  if (range === 'all') {
    from = alignDown(o.firstAt, DAY);
    to = alignUp(now + 1, DAY);
  } else {
    const e = endParam == null ? now : Math.min(Math.max(endParam, o.firstAt), now);
    const stop = e + 1;
    from = b ? alignDown(stop - span, b) : stop - span;
    to = b ? alignUp(stop, b) : stop;
  }
  const lo = Math.max(from, o.firstAt);
  const hi = Math.min(to, now + 1);
  const ts = hours(lo, hi);
  const lastT = ts.length ? ts[ts.length - 1] : null;
  const series = READINGS.map(([name, channel, f]) => {
    const s = { name: name, channel: channel, latest: lastT == null ? null : [lastT, r3(f(lastT))] };
    if (!b) s.points = ts.map((t) => [t, r3(f(t))]);
    else {
      s.buckets = [];
      for (let start = from; start < to; start += b) {
        if (start + b <= o.firstAt || start > now) continue;
        const mean = f(start + b / 2);
        const amp = Math.abs(f(start) - f(start + b / 4)) + 0.5;
        // Counts and shares are never below zero.
        const low = /_dbm$|_db$|^temperature$/.test(name) ? mean - amp : Math.max(0, mean - amp);
        s.buckets.push([start, r3(mean), r3(low), r3(mean + amp), b / HOUR]);
      }
    }
    return s;
  });
  series.push({ name: 'radio_error_flags', channel: 0, latest: lastT == null ? null : [lastT, 2] });
  series.sort((x, y) => x.channel - y.channel || (x.name < y.name ? -1 : 1));
  return {
    name: NAME, range: range, from: from, to: to, bucketSecs: b, firstAt: o.firstAt, retentionDays: 0, truncated: false,
    restarts: o.restarts.filter((t) => t >= from && t < to), series: series,
  };
}

// Today's answer (the public shape): the last 7 days hourly, the uptime
// with the latest restart, and the Scout.
function todayAnswer(o, obsId) {
  const now = o.now();
  const ts = hours(Math.max(now - 7 * DAY, o.firstAt), now + 1);
  const restart = o.restarts[o.restarts.length - 1];
  const series = READINGS.map(([name, channel, f]) => ({ name, channel, points: ts.map((t) => [t, r3(f(t))]) }));
  series.push({ name: 'uptime_secs', channel: 0, points: ts.map((t) => [t, t >= restart ? t - restart : t - (now - 400 * DAY)]) });
  return {
    enabled: true, intervalMinutes: 60, backedOff: false, lastOkAt: ts.length ? ts[ts.length - 1] : null, series: series,
    firmware: { version: 'v1.19.0', at: now - 3 * HOUR }, neighbours: null, clock: null,
    via: { id: obsId, key: obsId.toUpperCase(), name: SCOUT_NAME },
  };
}

// o: { viewport, theme, history (days of readings, default 3650), off
// (the client config says telemetry is off), gone (the server answers
// 404), hold (a range whose first answer waits for rec.release()),
// holdConfig (/api/config/client waits for rec.releaseConfig()),
// button (the keys whose node detail answer says telemetry: true, as
// the server would with readings public; default [FIX]), todayEmpty
// (today's answer has no readings of the last 7 days: an opted-out
// repeater with older ones), scout (the Scout's lists:
// { <observer key in upper case>: [{pubkey, name, lastOkAt}] }, an
// observer not in it answering an empty list), scoutStatus (the Scout's
// list fails with this status) }
function contextMaker(browser, FIX, OBS) {
  return async function newCtx(o) {
    const mobile = o.viewport.width < 600;
    // A pass-on route still reading when a step closes ctx is dropped quietly.
    const ctx = closeDropsRoutes(await browser.newContext({ viewport: o.viewport, hasTouch: mobile, isMobile: mobile }));
    await ctx.addInitScript((t) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
        }
      } catch (_) {}
      // The view marks an answer's arrival and its last graph drawn; here
      // the time from one to the second animation frame after the other.
      window.__ntv = { drawn: 0, runs: [], answerAt: 0 };
      const mark = performance.mark.bind(performance);
      performance.mark = function (name, opts) {
        const r = mark(name, opts);
        if (name === 'node-telemetry-answer') window.__ntv.answerAt = performance.now();
        if (name === 'node-telemetry-drawn') {
          const a = window.__ntv.answerAt;
          requestAnimationFrame(() => requestAnimationFrame(() => {
            window.__ntv.runs.push(performance.now() - a);
            window.__ntv.drawn++;
          }));
        }
        return r;
      };
    }, o.theme || 'light');
    await ctx.routeWebSocket(/.*/, () => {});
    const now = () => Math.floor(Date.now() / 1000);
    const days = o.history || 3650;
    const n0 = now();
    const rec = {
      gets: [], held: null,
      o: { now: now, firstAt: alignDown(n0, DAY) - (days - 1) * DAY + 3 * HOUR,
        restarts: [n0 - 800 * DAY, n0 - 120 * DAY, n0 - 30 * HOUR].filter((t) => t > alignDown(n0, DAY) - (days - 1) * DAY + 3 * HOUR) },
      release: null, releaseConfig: null,
    };
    if (!rec.o.restarts.length) rec.o.restarts = [n0 - 30 * HOUR];
    const configGate = o.holdConfig ? new Promise((resolve) => { rec.releaseConfig = resolve; }) : null;
    const json = (r, status, body) => r.fulfill({ status: status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await ctx.route((u) => u.pathname === '/api/config/client', async (r) => {
      if (configGate) await configGate;
      const real = await r.fetch();
      const c = await real.json();
      if (o.off) delete c.gatewayTelemetry;
      else c.gatewayTelemetry = true;
      return r.fulfill({ response: real, body: JSON.stringify(c) });
    });
    // Node detail with include=advertRoutes: telemetry: true for o.button,
    // as cmd/server answers when the public would see readings.
    const withButton = new Set((o.button || [FIX]).map((k) => k.toLowerCase()));
    await ctx.route((u) => /^\/api\/nodes\/[0-9a-fA-F]{64}$/.test(u.pathname), async (r) => {
      const u = new URL(r.request().url());
      const real = await r.fetch();
      if (real.status() !== 200) return r.fulfill({ response: real });
      const d = await real.json();
      const pk = u.pathname.split('/').pop().toLowerCase();
      if (withButton.has(pk) && u.searchParams.getAll('include').join(',').split(',').includes('advertRoutes')) d.telemetry = true;
      return r.fulfill({ response: real, body: JSON.stringify(d) });
    });
    await ctx.route((u) => u.pathname.startsWith('/api/account') || u.pathname.startsWith('/api/gateway/'), async (r) => {
      const u = new URL(r.request().url());
      const p = u.pathname;
      if (p.startsWith('/api/account')) return json(r, p === '/api/account' ? 401 : 404, { error: 'not signed in' });
      if (!p.startsWith('/api/gateway/telemetry/')) return json(r, 404, { error: 'not mocked' });
      rec.gets.push(p + u.search);
      if (o.gone) return json(r, 404, { error: 'not found' });
      // The Scout's list, as cmd/server answers it:
      // the key in any case, 400 for one that is not 64 hex.
      const scoutKey = /^\/api\/gateway\/telemetry\/observer\/([^/]+)$/.exec(p);
      if (scoutKey) {
        const key = decodeURIComponent(scoutKey[1]);
        if (!/^[0-9a-fA-F]{64}$/.test(key)) return json(r, 400, { error: 'invalid observer key' });
        if (o.scoutStatus) return json(r, o.scoutStatus, { error: 'mocked failure' });
        return json(r, 200, { repeaters: (o.scout || {})[key.toUpperCase()] || [], schedule: SCHEDULE, lastHour: 7 });
      }
      if (p === '/api/gateway/telemetry/' + FIX) {
        if (o.todayEmpty) return json(r, 200, { enabled: false, intervalMinutes: 60, backedOff: false, lastOkAt: null, series: [], firmware: null, neighbours: null, clock: null, via: null });
        return json(r, 200, todayAnswer(rec.o, OBS.id));
      }
      if (p === '/api/gateway/telemetry/' + FIX + '/series') {
        const range = u.searchParams.get('range');
        if (!RANGES[range]) return json(r, 400, { error: 'bad range' });
        const end = u.searchParams.has('end') ? Number(u.searchParams.get('end')) : null;
        const body = periodAnswer(rec.o, range, end);
        if (o.hold === range && !rec.held) {
          rec.held = true;
          await new Promise((resolve) => { rec.release = resolve; });
        }
        return json(r, 200, body);
      }
      return json(r, 404, { error: 'not found' });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    // Every request the page makes (the Telemetry button's request count).
    rec.requests = [];
    page.on('request', (q) => rec.requests.push(q.url()));
    return { ctx, page, rec, errors };
  }
}

module.exports = {
  DAY, HOUR, RANGES, RANGE_IDS, NAME, SCOUT_NAME, READINGS, COLUMNS, DRAWN, r3, alignDown, alignUp,
  hours, periodAnswer, todayAnswer, contextMaker,
};
