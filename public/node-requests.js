/* #1335 M2: one public stats snapshot per node view. The API counts address
 * bytes, not authenticated identities. Never resolve a byte on the client. */
(function (root) {
  'use strict';

  // enabled: request statistics are on, unless /api/config/client said off
  // (#1726). Before it answers they count as on, the server's default.
  function enabled() {
    return !(root && root.MC_REQUEST_STATS === false);
  }

  function applies(node) {
    return !!node && ['repeater', 'room', 'room_server', 'sensor'].includes(node.role);
  }

  const pubkeyForm = /^[0-9a-f]{64}$/i;
  const oneDecimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
  const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  // Below this rate the comparison only says that hardly anyone is asked:
  // two requests a day can be "more than 99% of repeaters".
  const COMPARE_FROM_PER_DAY = 10;
  function validNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  }
  // The counts are estimates: no more digits than a reader can use.
  function rounded(value) {
    if (value > 0 && value < 0.1) return 'under 0.1';
    return (value < 10 ? oneDecimal : whole).format(value);
  }
  function requestCount(value) { return whole.format(value) + (value === 1 ? ' request' : ' requests'); }
  function percent(value) {
    if (value > 0 && value < 1) return 'under 1%';
    if (value > 99 && value < 100) return 'over 99%';
    return whole.format(value) + '%';
  }
  function airtime(ms) {
    const seconds = ms / 1000;
    if (seconds > 0 && seconds < 0.1) return 'under 0.1\u00a0s';
    return 'about ' + (seconds > 120 ? rounded(seconds / 60) + '\u00a0min' : oneDecimal.format(seconds) + '\u00a0s');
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
    const details = [];
    if (validNumber(row.requests)) details.push(requestCount(row.requests) + (row.sharedPrefix ? ' for the whole prefix' : ''));
    if (validNumber(row.requestsPerDay)) details.push(rounded(row.requestsPerDay) + ' a day');
    if (validNumber(row.floodShare)) details.push(percent(row.floodShare * 100) + ' by flood');
    if (validNumber(row.airtimeMsPerDay)) details.push(airtime(row.airtimeMsPerDay) + ' of airtime a day');
    return {
      prefix: 'Prefix ' + String(row.prefix || 'unknown').toUpperCase(),
      // Counts belong to the prefix: a shared one is never split.
      lead: row.sharedPrefix ? (identities.length ? 'shared, possibly' : 'shared by several nodes') : identities.length ? 'probably' : '',
      identities,
      details: details.join(' · '),
    };
  }

  function formatCoverage(stats, period, hours) {
    if (!validNumber(stats.coverageHours) || !hours || stats.coverageHours === 0) {
      return `The server could not confirm how much of ${period} it has counted. The numbers may be too low.`;
    }
    if (stats.coverageHours >= hours) return '';
    return `Only ${whole.format(stats.coverageHours)} of the last ${whole.format(hours)} hours ${stats.coverageHours === 1 ? 'is' : 'are'} fully counted, so ${stats.requests === 0 ? 'some requests may be missing' : 'these daily numbers are probably too low'}.`;
  }

  // #1769: the routes' split of a shared prefix's requests, or null when
  // the prefix is not shared, nothing points either way, or the numbers
  // are not three counts that add up to the requests.
  function receiverSplit(stats) {
    const r = stats.receiver;
    if (!stats.ambiguous || !r || !validNumber(stats.requests)) return null;
    const parts = [r.couldBeThisNode, r.probablyOtherNode, r.unknown];
    if (!parts.every(validNumber) || parts[0] + parts[1] + parts[2] !== stats.requests || parts[0] + parts[1] === 0) return null;
    return r;
  }
  // The biggest part first, so that a large "the route does not tell"
  // is as plain as the other two; a tie keeps this order.
  function formatReceiver(r) {
    const parts = [
      [r.probablyOtherNode, n => `${n} probably went to another node.`],
      [r.couldBeThisNode, n => `${n} could have been for this node.`],
      [r.unknown, n => `For ${n} the route does not tell.`],
    ].filter(p => p[0] > 0).sort((a, b) => b[0] - a[0]).map(p => p[1](whole.format(p[0])));
    if (r.incomplete) parts.push('Not every route could be kept; those requests are among the ones where the route does not tell.');
    return parts.join(' ');
  }
  const ROUTE_HELP = 'A request sent along a known route carries the repeaters still ahead of it, and the last of them is next to the receiver. If that repeater is a known neighbour of another node with the prefix and not of this one, the request probably went to that node. This node is only ruled out once it was first heard at least a week ago and has several known neighbours. Each request is judged by its own route only. A request by flood or heard only on its last leg says nothing, and a last repeater that could be more than one node does not count. The neighbours are the links heard lately, so a node that has moved can be judged wrong. This is a best guess, never proof.';

  // Pure formatting, shared by the full page and slide-over. Missing fields
  // never turn into zeroes. Partial history uses the API's full-window rates.
  function formatStats(stats) {
    const hours = validNumber(stats.windowDays) ? stats.windowDays * 24 : 0;
    const period = !hours ? 'the period' : hours === 24 ? 'the last 24 hours' : `the last ${stats.windowDays} days`;
    const full = hours > 0 && validNumber(stats.coverageHours) && stats.coverageHours >= hours;
    const prefix = String(stats.prefix || 'unknown').toUpperCase();
    const perDay = validNumber(stats.requestsPerDay) ? rounded(stats.requestsPerDay) : null;
    const none = stats.requests === 0;
    const facts = [];
    if (validNumber(stats.loginsPerDay)) facts.push('Logins and similar: ' + rounded(stats.loginsPerDay) + ' a day');
    if (validNumber(stats.responsesPerDay)) facts.push('Answers: ' + rounded(stats.responsesPerDay) + ' a day');
    // A flood share or an airtime of no requests says nothing.
    if (!none && validNumber(stats.floodShare)) facts.push('Sent by flood: ' + percent(stats.floodShare * 100));
    if (!none && stats.airtimeMsPerDay > 0 && validNumber(stats.airtimeMsPerDay)) facts.push('Airtime: ' + airtime(stats.airtimeMsPerDay) + ' a day');
    const requesters = (stats.requesters || []).map(row => formatRequester(row, full && !stats.incomplete));
    const others = validNumber(stats.distinctRequesters) && stats.distinctRequesters > requesters.length;
    const split = receiverSplit(stats);
    const view = {
      headline: none ? 'No requests counted' : perDay === null ? 'Number of requests unknown' : perDay === '1' ? 'Asked once a day' : `Asked ${perDay} times a day`,
      total: none ? `in ${period}` : validNumber(stats.requests) ? `(${requestCount(stats.requests)} in ${period})` : '',
      coverage: formatCoverage(stats, period, hours),
      facts,
      // Rounded down, so "more often than 99%" is never more than was counted.
      comparison: validNumber(stats.percentile) && stats.percentile >= 1 && Math.round(stats.requestsPerDay * 10) / 10 >= COMPARE_FROM_PER_DAY
        ? `Asked more often than ${whole.format(Math.floor(stats.percentile))}% of the repeaters here.` : '',
      sharedNote: stats.ambiguous ? `Other nodes share the prefix ${prefix}, so the numbers may include them.` : '',
      shared: stats.ambiguous ? (stats.sharedPrefix || []).map(item => identity(item, false)).filter(Boolean) : [],
      heading: none ? '' : 'Who asks' + (others && requesters.length ? ` (top ${requesters.length} of ${whole.format(stats.distinctRequesters)} prefixes)` : ''),
      incompleteNote: stats.incomplete ? 'This list may be incomplete, so names are left out.' : '',
      requesters,
      sharedHeading: `Nodes that share the prefix ${prefix} (there may be more):`,
      help: [
        `A request is a question sent to this node over the mesh, for example for its status, telemetry or neighbours. It names the receiver only by a prefix: the first two characters of the key, here ${prefix}. Nodes with the same prefix are counted together.`,
        'A login is sent before asking and carries the full key of the sender, but only the prefix of the receiver, so which node it was meant for is not certain when several share the prefix. A login that fails and a question for the regions, owner or clock look the same from outside, so they are counted too. Only senders that ask often and logged in before asking can be named. A name is a best guess, never proof. Clients that stay logged in show only their prefix, and so does everyone while the period is only partly counted or the list may be incomplete.',
        'By flood means sent across the whole mesh instead of along a known route. Airtime is an estimate for the requests and their relays, from the radio settings of this site. Requests that no observer heard are not counted.',
      ],
      receiver: '',
    };
    if (!split) return view;
    // The count is the prefix's: say so, and what the routes say of it.
    const sharedBy = (stats.sharedPrefix || []).length;
    view.headline = `${requestCount(stats.requests)} to prefix ${prefix}`;
    view.total = `in ${period}${perDay === null ? '' : ` (${perDay} a day)`}, ${sharedBy ? `shared by ${whole.format(sharedBy + 1)} known nodes` : 'shared with other nodes'}.`;
    view.receiver = formatReceiver(split);
    if (view.comparison) view.comparison = `Prefix ${prefix} is asked more often than the prefixes of ${whole.format(Math.floor(stats.percentile))}% of the repeaters here.`;
    view.sharedNote = 'The other numbers here are for the whole prefix.';
    if (view.heading) view.heading = view.heading.replace('Who asks', `Who asks prefix ${prefix}`);
    view.help = view.help.concat(ROUTE_HELP);
    return view;
  }

  function element(tag, text, className) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  // Names come from the mesh: links are built in the DOM, never as HTML.
  // <bdi> keeps a name with right-to-left characters from turning the words
  // around it ("probably", "known exit") as well.
  function identityLink(item) {
    const link = element('a');
    link.append(element('bdi', item.name));
    link.href = item.href;
    return link;
  }
  function requesterTitle(row) {
    const title = element('div');
    title.append(element('strong', row.prefix));
    if (row.lead) title.append(': ' + row.lead);
    row.identities.forEach((item, i) => {
      title.append(i ? ' or ' : ' ', identityLink(item));
      if (item.knownExit) title.append(' (known exit)');
    });
    return title;
  }
  function render(content, view) {
    const headline = element('p', '', 'node-requests-headline');
    headline.append(element('strong', view.headline), ' ' + view.total);
    content.replaceChildren(headline);
    if (view.receiver) content.append(element('p', view.receiver, 'node-requests-receiver'));
    if (view.coverage) content.append(element('p', view.coverage));
    if (view.facts.length) {
      const facts = element('p', '', 'node-requests-facts');
      for (const fact of view.facts) facts.append(element('span', fact));
      content.append(facts);
    }
    if (view.comparison) content.append(element('p', view.comparison));
    if (view.sharedNote) content.append(element('p', view.sharedNote));
    if (view.heading) {
      content.append(element('h5', view.heading));
      if (view.incompleteNote) content.append(element('p', view.incompleteNote));
      const list = element('ul', '', 'node-requests-list');
      for (const row of view.requesters) {
        const li = element('li');
        li.append(requesterTitle(row), element('div', row.details));
        list.append(li);
      }
      content.append(view.requesters.length ? list : element('p', 'No senders to show.'));
    }
    const help = element('details', '', 'node-requests-help');
    help.append(element('summary', 'How is this counted?'));
    for (const text of view.help) help.append(element('p', text));
    if (view.shared.length) {
      help.append(element('p', view.sharedHeading));
      const list = element('ul', '', 'node-requests-shared');
      for (const item of view.shared) {
        const li = element('li');
        li.append(identityLink(item));
        list.append(li);
      }
      help.append(list);
    }
    content.append(help);
  }

  // Each view owns its own section. Keeping the same DOM node on theme or
  // timestamp redraw keeps its one outstanding request and settled content.
  // A stale answer may fill its detached section, never a later node's view.
  function create(node, fetchStats) {
    if (!enabled() || !applies(node) || !pubkeyForm.test(node.public_key || '')) return null;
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
      if (err && err.status === 404) {
        // The link here may have the focus: hand it to the sheet around it,
        // or the next Tab starts from the page underneath.
        const sheet = section.contains(document.activeElement) && section.closest('[role="dialog"]');
        section.hidden = true;
        if (sheet) sheet.focus();
      } else content.replaceChildren(element('p', 'Request statistics are unavailable.'));
    });
    return section;
  }

  // rounded, percent and airtime are shared with Analytics › Requests (#1548).
  const api = { applies, enabled, formatStats, create, rounded, percent, airtime };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NodeRequests = api;
})(typeof window !== 'undefined' ? window : null);
