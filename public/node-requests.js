/* #1335 M2, #2063: "Requests from the mesh" on a node page. A request names
 * its receiver by the first byte of the key only, so the page counts none:
 * it says why, how many known nodes share the byte (from one
 * /api/nodes/<key>/requests per view) and links to Analytics › Requests,
 * which counts the prefix. Never resolve a byte on the client. */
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
  // Number formats of Analytics › Requests and Airtime (#1548, #1805).
  function rounded(value) {
    if (value > 0 && value < 0.1) return 'under 0.1';
    return (value < 10 ? oneDecimal : whole).format(value);
  }
  function percent(value) {
    if (value > 0 && value < 1) return 'under 1%';
    if (value > 99 && value < 100) return 'over 99%';
    return whole.format(value) + '%';
  }
  function airtime(ms) {
    const seconds = ms / 1000;
    if (seconds > 0 && seconds < 0.1) return 'under 0.1 s';
    return 'about ' + (seconds > 120 ? rounded(seconds / 60) + ' min' : oneDecimal.format(seconds) + ' s');
  }

  // #2063: the other known nodes with this node's first byte, or null when
  // the answer does not say for certain: every entry a distinct full key
  // with the same byte that is not this node. The server lists only nodes
  // this site shows, so hidden and blocked nodes are never counted; its
  // "ambiguous" counts them too and is not read here.
  function otherKnownNodes(publicKey, stats) {
    const list = stats && stats.sharedPrefix;
    if (!Array.isArray(list)) return null;
    const own = publicKey.toLowerCase();
    const seen = new Set([own]);
    for (const item of list) {
      const pk = String((item && item.pubkey) || '').toLowerCase();
      if (!pubkeyForm.test(pk) || pk.slice(0, 2) !== own.slice(0, 2) || seen.has(pk)) return null;
      seen.add(pk);
    }
    return list.map(item => ({ name: item.name || item.pubkey, href: '#/nodes/' + item.pubkey }));
  }

  // Pure: what the section says. A request names its receiver by the first
  // byte of the key, so no count of the requests to the node is certain:
  // only the prefix and the number of known nodes with it are shown (#2063).
  function formatSection(publicKey, stats) {
    const prefix = publicKey.slice(0, 2).toUpperCase();
    const others = otherKnownNodes(publicKey, stats);
    const why = 'We cannot count the requests to this node. A request names its receiver only by the first two characters of the key';
    let text;
    if (!others) text = `${why}, here ${prefix}, and other nodes can start with ${prefix} too.`;
    else if (!others.length) text = `${why}, here ${prefix}. No other known node starts with ${prefix}, but a node that is not known here can.`;
    else text = `${why}, and ${whole.format(others.length + 1)} known nodes start with ${prefix}.`;
    const several = !!others && others.length > 0;
    return {
      text,
      linkLead: several ? 'See the requests to all of them together: ' : `See the requests to prefix ${prefix}: `,
      linkText: 'Analytics › Requests',
      href: '#/analytics?tab=requests&rtable=receivers&rprefix=' + prefix.toLowerCase(),
      othersHeading: several ? `Other known nodes that start with ${prefix}` : '',
      others: several ? others : [],
    };
  }

  function element(tag, text, className) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  // Names come from the mesh: links are built in the DOM, never as HTML.
  // <bdi> keeps a name with right-to-left characters from turning the
  // words around it as well.
  function link(text, href, isName) {
    const a = element('a');
    a.append(isName ? element('bdi', text) : text);
    a.href = href;
    return a;
  }
  function render(content, view) {
    const more = element('p', '', 'node-requests-more');
    more.append(view.linkLead, link(view.linkText, view.href));
    content.replaceChildren(element('p', view.text, 'node-requests-text'), more);
    if (!view.others.length) return;
    const fold = element('details', '', 'node-requests-help');
    fold.append(element('summary', view.othersHeading));
    const list = element('ul', '', 'node-requests-shared');
    for (const item of view.others) {
      const li = element('li');
      li.append(link(item.name, item.href, true));
      list.append(li);
    }
    fold.append(list);
    content.append(fold);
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
    const toSection = element('a', 'Link to section');
    toSection.href = '#/nodes/' + node.public_key + '?section=node-requests';
    header.append(title, toSection);
    const content = element('div');
    const loading = element('p', 'Loading…');
    loading.setAttribute('role', 'status');
    content.append(loading);
    section.append(header, content);
    // The answer only adds the number of known nodes; without it the
    // section says what holds anyway.
    fetchStats('/nodes/' + node.public_key + '/requests', { retry503: false, bust: true }).then(stats => {
      render(content, formatSection(node.public_key, stats));
    }).catch(err => {
      if (err && err.status === 404) {
        // The link here may have the focus: hand it to the sheet around it,
        // or the next Tab starts from the page underneath.
        const sheet = section.contains(document.activeElement) && section.closest('[role="dialog"]');
        section.hidden = true;
        if (sheet) sheet.focus();
      } else render(content, formatSection(node.public_key, null));
    });
    return section;
  }

  // rounded, percent and airtime are shared with Analytics › Requests (#1548).
  const api = { applies, enabled, formatSection, create, rounded, percent, airtime };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NodeRequests = api;
})(typeof window !== 'undefined' ? window : null);
