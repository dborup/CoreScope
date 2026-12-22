/* #1335 M2: one public stats snapshot per node view. The API counts address
 * bytes, not authenticated identities. Never resolve a byte on the client. */
(function (root) {
  'use strict';

  function applies(node) {
    return !!node && ['repeater', 'room', 'room_server', 'sensor'].includes(node.role);
  }

  const pubkeyForm = /^[0-9a-f]{64}$/i;
  const numbers = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
  function validNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  }
  function number(value) {
    if (!validNumber(value)) return '—';
    return value > 0 && value < 0.01 ? '< 0.01' : numbers.format(value);
  }
  function percent(value) { return validNumber(value) ? number(value) + '%' : '—'; }
  function airtime(ms) {
    if (!validNumber(ms)) return '—';
    if (ms > 0 && ms < 1000) return number(ms) + ' ms';
    return number(ms / 1000) + ' s';
  }
  function identity(item, probable) {
    if (!item || !pubkeyForm.test(item.pubkey || '') || (probable && item.matchedBy !== 'login-prefix')) return null;
    if (probable && !item.name) return null;
    const knownExit = probable && item.knownExit === true;
    return {
      name: item.name || item.pubkey,
      href: knownExit ? '#/observers/' + item.pubkey.toUpperCase() : '#/nodes/' + item.pubkey,
      knownExit,
    };
  }

  function formatRequester(row, canName) {
    const candidates = row.sharedPrefix ? (row.candidates || []) : [row];
    const identities = canName ? candidates.map(item => identity(item, true)).filter(Boolean) : [];
    const metrics = [];
    if (validNumber(row.requestsPerDay)) metrics.push(number(row.requestsPerDay) + ' requests/day');
    if (validNumber(row.floodShare)) metrics.push(percent(row.floodShare * 100) + ' flood');
    if (validNumber(row.airtimeMsPerDay)) metrics.push(airtime(row.airtimeMsPerDay) + ' estimated airtime/day');
    const count = number(row.requests) + (row.requests === 1 ? ' request in window' : ' requests in window');
    const prefix = 'Prefix ' + String(row.prefix || 'unknown').toUpperCase();
    let note = 'Identity known only by prefix.';
    if (row.sharedPrefix) note = 'Shared requester prefix. Counts belong to the prefix, not to an individual.' + (identities.length ? '' : ' Identity known only by prefix.');
    if (identities.length) note += (row.sharedPrefix ? ' Probable login-prefix matches, not confirmed senders.' : '');
    if (identities.length && !row.sharedPrefix) note = 'Probable login-prefix match, not a confirmed sender.';
    return { prefix, count, metrics, note, identities };
  }

  // Pure formatting, shared by the full page and slide-over. Missing fields
  // never turn into zeroes. Partial history uses the API's full-window rates.
  function formatStats(stats) {
    const days = stats.windowDays;
    const hours = days * 24;
    const full = validNumber(stats.coverageHours) && stats.coverageHours >= hours;
    const coverage = (full ? `Coverage: ${number(stats.coverageHours)} of ${number(hours)} hourly buckets (including the current hour).`
      : stats.coverageHours === 0 || !validNumber(stats.coverageHours)
        ? 'Coverage is not verified; the loaded history may be incomplete.'
        : `Incomplete coverage: ${number(stats.coverageHours)} of ${number(hours)} hourly buckets.`)
      + ` Daily rates use the full ${number(days)}-day window; unheard traffic is not counted.`;
    return {
      summary: [
        ['Requests / day', number(stats.requestsPerDay)],
        ['Logins / day', number(stats.loginsPerDay)],
        ['Responses / day', number(stats.responsesPerDay)],
        ['Flood share', percent(validNumber(stats.floodShare) ? stats.floodShare * 100 : null)],
        ['Estimated airtime / day', airtime(stats.airtimeMsPerDay)],
        ['Distinct requester prefixes', number(stats.distinctRequesters)],
        ['Destination prefix', String(stats.prefix || 'unknown').toUpperCase()],
      ],
      coverage,
      comparison: validNumber(stats.percentile) ? 'More requests than ' + percent(stats.percentile) + ' of visible repeaters (by destination prefix).' : '',
      sharedNote: stats.ambiguous ? 'Other nodes share this key prefix; the numbers may include them. Not all matching identities may be visible.' : '',
      shared: stats.ambiguous ? (stats.sharedPrefix || []).map(item => identity(item, false)).filter(Boolean) : [],
      incompleteNote: stats.incomplete ? 'The requester ranking may be incomplete; names are withheld.' : '',
      requesters: (stats.requesters || []).map(row => formatRequester(row, full && !stats.incomplete)),
    };
  }

  function element(tag, text, className) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  function appendIdentities(parent, identities) {
    const list = element('ul', '', 'node-requests-identities');
    for (const item of identities) {
      const li = element('li');
      const link = element('a', item.name);
      link.href = item.href;
      li.append(link);
      if (item.knownExit) li.append(element('span', ' (known exit)'));
      list.append(li);
    }
    parent.append(list);
  }
  function render(content, view) {
    const dl = element('dl', '', 'node-requests-summary');
    for (const [label, value] of view.summary) dl.append(element('dt', label), element('dd', value));
    content.replaceChildren(dl, element('p', view.coverage));
    if (view.comparison) content.append(element('p', view.comparison));
    content.append(element('p', 'Airtime is estimated from observed REQs and relays using the configured LoRa preset. REQs address a key prefix, not a verified node.'));
    if (view.sharedNote) content.append(element('p', view.sharedNote));
    if (view.shared.length) appendIdentities(content, view.shared);
    content.append(element('h5', 'Top requester prefixes (up to 10)'));
    if (view.incompleteNote) content.append(element('p', view.incompleteNote));
    content.append(element('p', 'Persistent sessions, requests before a matching login or insufficient history can leave identities known only by prefix.'));
    if (!view.requesters.length) {
      content.append(element('p', 'No requester prefixes listed in the loaded history.'));
      return;
    }
    const list = element('ul', '', 'node-requests-list');
    for (const row of view.requesters) {
      const li = element('li');
      li.append(element('strong', row.prefix + ' — ' + row.count));
      if (row.metrics.length) li.append(element('div', row.metrics.join(' · ')));
      li.append(element('div', row.note));
      if (row.identities.length) appendIdentities(li, row.identities);
      list.append(li);
    }
    content.append(list);
  }

  // Each view owns its own section. Keeping the same DOM node on theme or
  // timestamp redraw keeps its one outstanding request and settled content.
  // A stale answer may fill its detached section, never a later node's view.
  function create(node, fetchStats) {
    if (!applies(node) || !pubkeyForm.test(node.public_key || '')) return null;
    const section = element('section', '', 'node-full-card node-requests');
    section.id = 'node-requests';
    section.dataset.node = node.public_key;
    const header = element('div', '', 'node-requests-header');
    const title = element('h4', 'Requests from the mesh');
    title.id = 'node-requests-heading';
    section.setAttribute('aria-labelledby', title.id);
    const link = element('a', 'Link to section');
    link.href = '#/nodes/' + node.public_key + '?section=node-requests';
    header.append(title, link);
    const content = element('div');
    const loading = element('p', 'Loading request statistics…');
    loading.setAttribute('role', 'status');
    content.append(loading);
    section.append(header, content);
    fetchStats('/nodes/' + node.public_key + '/requests', { retry503: false, bust: true }).then(stats => {
      render(content, formatStats(stats));
    }).catch(err => {
      if (err && err.status === 404) section.hidden = true;
      else content.replaceChildren(element('p', 'Request statistics are unavailable.'));
    });
    return section;
  }

  const api = { applies, formatStats, create };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NodeRequests = api;
})(typeof window !== 'undefined' ? window : null);
