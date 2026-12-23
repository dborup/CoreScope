/* Scope Audit: one bulk request, local search, and a bounded keyed row diff.
 * Three views share the controls: declarations (#378), observed transport
 * (#414) and location (#1035 M3: what meshguide.dk recommends where each
 * repeater and room stands, next to what it has; information only). Their
 * evidence is kept apart; no view turns absence into a configuration verdict. */
(function(root) {
  'use strict';
  var PAGE_SIZE = 50;
  function windowValue(value) { return ['1h', '24h', '7d'].indexOf(value) >= 0 ? value : '24h'; }
  // Firmware matches region names exactly (strcmp); only a leading # is optional.
  function normalizeScope(value) { return String(value || '').trim().replace(/^#/, '').trim(); }
  // #1035 M3 Location view: filters (slf=) and sorts (sls=). Every filter is
  // a neutral category of GET /api/scope-check, never a finding.
  var LOCATION_FILTERS = [
    { key: '', label: 'All' },
    { key: 'default-elsewhere', label: 'Default scope not in the list for here' },
    { key: 'default-undecoded', label: 'Default scope cannot be decoded' },
    { key: 'default-none', label: 'No default scope, or not known' },
    { key: 'list-reported', label: 'Configured list reported' },
    { key: 'list-without-dk', label: 'Configured list without dk' },
    { key: 'list-not-meshguide', label: 'List has names meshguide.dk does not have' }
  ];
  var LOCATION_SORTS = [{ key: '', label: 'Postnummer' }, { key: 'name', label: 'Name' }];
  function pick(list, value) { return list.some(function(o) { return o.key === value; }) ? value : ''; }
  function viewValue(value) { return value === 'transport' || value === 'location' ? value : 'declared'; }
  function stateFromHash(hash) {
    var p = new URLSearchParams(String(hash || '').split('?')[1] || '');
    return { window: windowValue(p.get('swin')), query: p.get('saq') || '', page: Math.max(0, Math.floor(Number(p.get('sap')) || 0)),
      view: viewValue(p.get('sav')), scope: normalizeScope(p.get('scope')),
      filter: pick(LOCATION_FILTERS, p.get('slf') || ''), sort: pick(LOCATION_SORTS, p.get('sls') || '') };
  }
  function scopeNames(list) { return (list || []).map(function(s) { return s && s.name; }).filter(Boolean).map(String); }
  function locationDefault(row) { return (row && row.default && row.default.status) || 'none'; }
  function listWithoutDefault(row) {
    var l = row && row.list, rec = row && row.recommendation;
    return !!(l && l.reported) && scopeNames(l.notListed).indexOf(String((rec && rec.default) || 'dk')) >= 0;
  }
  var LOCATION_TESTS = {
    'default-elsewhere': function(r) { var d = locationDefault(r); return d === 'other_meshguide' || d === 'not_meshguide'; },
    'default-undecoded': function(r) { return locationDefault(r) === 'undecoded'; },
    'default-none': function(r) { return locationDefault(r) === 'none'; },
    'list-reported': function(r) { return !!(r.list && r.list.reported); },
    'list-without-dk': listWithoutDefault,
    'list-not-meshguide': function(r) { return !!(r.list && r.list.reported && (r.list.notMeshguide || []).length); }
  };
  // Filter, search and sort the Location rows; the server's order is by
  // postnummer, name and key, so the default sort keeps it.
  function locationRows(rows, state) {
    var test = LOCATION_TESTS[state.filter], q = String(state.query || '').trim().toLowerCase();
    var out = rows.filter(function(r) {
      if (test && !test(r)) return false;
      if (!q) return true;
      var rec = r.recommendation || {}, d = r.default || {}, l = r.list || {};
      return [r.name, r.pubkey, rec.postnummer, rec.postnummerName, d.scope].concat(l.listed || [], l.otherMeshguide || [], l.notMeshguide || [])
        .join(' ').toLowerCase().indexOf(q) >= 0;
    });
    if (state.sort === 'name') {
      out.sort(function(a, b) {
        var c = String(a.name || '').localeCompare(String(b.name || ''), 'da');
        return c || (String(a.pubkey) < String(b.pubkey) ? -1 : String(a.pubkey) > String(b.pubkey) ? 1 : 0);
      });
    }
    return out;
  }
  function transportPath(state, region) {
    return '/scope-audit/transport?window=' + encodeURIComponent(windowValue(state.window)) +
      (state.scope ? '&scope=' + encodeURIComponent(state.scope) : '') + (region ? '&region=' + encodeURIComponent(region) : '');
  }
  function searchRows(rows, query) {
    var q = String(query || '').trim().toLowerCase();
    return rows.filter(function(r) {
      return !q || [r.name, r.publicKey, r.configuredScope].concat(r.declaredScopes || []).join(' ').toLowerCase().indexOf(q) >= 0;
    });
  }
  function searchTransportRows(rows, query) {
    var q = String(query || '').trim().toLowerCase();
    return rows.filter(function(r) {
      if (!q) return true;
      var d = r.declaration || {};
      return [r.name, r.publicKey].concat(d.declaredScopes || [], (r.observedScopes || []).map(function(s) { return s.name; })).join(' ').toLowerCase().indexOf(q) >= 0;
    });
  }
  function declarationAge(seconds) {
    if (seconds == null || !Number.isFinite(Number(seconds))) return 'Unknown';
    var n = Math.max(0, Number(seconds));
    return n < 3600 ? Math.floor(n / 60) + 'm' : n < 86400 ? Math.floor(n / 3600) + 'h' : Math.floor(n / 86400) + 'd';
  }
  function count(value) { return Math.max(0, Number(value) || 0); }
  // #1455: the declarations report is built in the background on the server;
  // #1469: the transport scan too, answered the same way.
  var POLL_MS = 5000;
  function formatAge(seconds) {
    var n = Math.floor(count(seconds));
    if (n < 60) return n + ' s';
    if (n < 3600) return Math.floor(n / 60) + ' min';
    if (n < 86400) return Math.floor(n / 3600) + ' h ' + Math.floor(n % 3600 / 60) + ' min';
    return Math.floor(n / 86400) + ' d ' + Math.floor(n % 86400 / 3600) + ' h';
  }
  // When the served report was built, how old it was when this page got it,
  // and whether a newer one is on its way or the last refresh failed. Never
  // claims more freshness than the server reported.
  function reportAgeText(data) {
    if (!data || !data.generatedAt) return '';
    var d = new Date(data.generatedAt);
    var at = isNaN(d.getTime()) ? String(data.generatedAt) : d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    var text = 'Report built at ' + at + (data.ageSeconds != null ? ', ' + formatAge(data.ageSeconds) + ' old when loaded.' : '.');
    if (data.refreshing) text += ' A newer report is being built; this page updates when it is ready.';
    if (data.refreshError) text += ' The last refresh failed (' + String(data.refreshError) + '); this is the last finished report.';
    return text;
  }
  // status is the 202 answer's: "building", or "queued" (#1469, transport
  // view: the server's build slots are busy and nothing was started yet).
  function buildingText(window, elapsedSeconds, status) {
    var w = windowValue(window);
    var text = status === 'queued'
      ? 'The ' + w + ' report waits for a free build slot: other reports are being built. It is built and appears here when a slot is free.'
      : 'The ' + w + ' report is being built in the background' + (count(elapsedSeconds) ? ' (started ' + formatAge(elapsedSeconds) + ' ago)' : '') + '. It appears here when it is ready.';
    return text + (w === '1h' ? '' : ' On a busy server this can take a few minutes; the 1h window is faster.');
  }
  // #1370 evidence policy: the server's minEvidenceTransmissions (2 when an
  // older server leaves it out). Below it nothing is a finding.
  var DEFAULT_MIN_EVIDENCE = 2;
  function minEvidence(value) { return count(value) || DEFAULT_MIN_EVIDENCE; }
  function packets(n) { return n + ' different packet' + (n === 1 ? '' : 's'); }
  function assessment(row) {
    if (row.status === 'no-evidence' || !count(row.forwarded)) return 'No forwarding evidence';
    if (row.status === 'insufficient-evidence') return 'Too little forwarding evidence';
    var findings = (row.undeclaredObserved || []).length || row.wildcardContradiction;
    if (row.incompleteEvidence || row.staleDeclaration || count(row.unknownScopeObserved)) return findings ? 'Findings · incomplete evidence' : 'Incomplete evidence';
    return findings || (row.notObserved || []).length ? 'Findings to investigate' : 'Consistent with observations';
  }
  // Each declared scope in one of three states: observed, not observed (a
  // finding with enough evidence) or insufficient evidence (neutral). The
  // state is in the visible label and the tooltip, not only in the colour.
  function declaredScopeStates(row, min) {
    var n = minEvidence(min);
    var observed = new Set((row.observedScopes || []).map(function(s) { return String(s.name); }));
    var thin = Array.isArray(row.insufficientEvidence) ? new Set(row.insufficientEvidence.map(String)) : new Set();
    return (row.declaredScopes || []).map(function(name) {
      var s = String(name);
      if (observed.has(s)) return { name: s, state: 'observed', label: s + ' · observed',
        title: 'Seen on packets credited to this repeater in this window. What observers heard, not a confirmed configuration.' };
      if (thin.has(s)) return { name: s, state: 'insufficient', label: s + ' · not enough data',
        title: 'Not enough traffic to tell: fewer than ' + packets(n) + ' carried ' + s + ' in this window, or fewer than ' + packets(n) +
          ' were credited to this repeater. Neither a finding nor a confirmation.' };
      return { name: s, state: 'not-observed', label: s + ' · not observed',
        title: 'At least ' + packets(n) + ' carried ' + s + ' in this window and at least ' + packets(n) + ' were credited to this repeater, ' +
          'but none showed it carrying ' + s + '. What observers heard, not a confirmed configuration fault.' };
    });
  }
  // Labels for the server's transport evidence categories (scope_audit_transport.go).
  function transportEvidence(row, scope, minForwarded) {
    var s = String(scope || '');
    switch (row.evidence) {
      case 'carrier': return { title: 'Seen carrying ' + s, detail: '' };
      case 'not-seen-carrying': return { title: 'Not seen carrying ' + s, detail: 'Observation only, not a configuration finding', caution: true };
      case 'ambiguous': return { title: 'Ambiguous attribution', detail: 'A hop prefix it shares with another repeater carried ' + s };
      case 'incomplete': return { title: 'Incomplete evidence', detail: 'Unknown scopes or frames stored without headers may hide ' + s };
      case 'low-evidence': return { title: 'Too little traffic', detail: 'Fewer than ' + count(minForwarded) + ' forwarded transmissions' };
      case 'no-scope-traffic': return { title: 'No ' + s + ' traffic here', detail: 'Nobody in this population was seen carrying it' };
      default: return { title: 'Forwarding observed', detail: s ? '' : 'Choose a scope to compare carriers' };
    }
  }
  var VIEWS = {
    declared: {
      columns: ['Repeater', 'Declaration / age', 'Declared scopes', 'Observed forwarding', 'Assessment'],
      intro: ['Whole-network audit. The audit window is independent of the global time and region filters.',
        'Compares confirmed observer declarations with forwarding observed in the selected window. Everything here is what observers heard, not a confirmed configuration. A declared scope without observed traffic does not prove a configuration fault. Observer coverage, quiet regions and configuration changes can explain gaps.',
        'A scope is marked not observed, and unscoped forwarding without a declared * is reported, only when at least two different packets support it. Several observers hearing the same packet count once. With less traffic the scope shows not enough data, which is neither a finding nor a confirmation.',
        'Short windows may contain little traffic; 7d may span configuration changes. Declarations older than 7d or with an unknown timestamp, unknown scopes and ambiguous hop attribution make the evidence incomplete.']
    },
    location: {
      columns: ['Node', 'Where it stands', 'Recommended here (meshguide.dk)', 'Default scope', 'Configured scopes'],
      intro: ['Every repeater and room with an advertised position in Denmark: the scopes meshguide.dk recommends where it stands, next to the scopes it has. Information only: a node’s operator may have good reasons for scopes that differ from the recommendation.',
        'Default scope is the scope of the node’s own flood adverts. Configured scopes come from an observer report and are shown only when one exists. A scope name this instance cannot decode is shown as such. A recommendation is only as good as the position the node advertises.',
        'meshguide.dk has postal scopes only for Fyn and Sjælland; elsewhere the recommendation is its region scopes and dk. Results are cached for 30 seconds.']
    },
    transport: {
      columns: ['Repeater', 'Declaration (separate)', 'Seen carrying', 'Carrier / non-carrier', 'Transport evidence'],
      intro: ['Every repeater seen forwarding flood traffic in the selected window, including repeaters never asked for a declaration. Choose a scope to see who was seen carrying it. The global region filter limits the population to observers in those regions; counts, rows and details all use it.',
        'Limitations: transport evidence is what observers heard forwarded, not what a repeater is configured to do. Not seen carrying a scope is never a configuration fault: quiet traffic, observer coverage and the paths that happened to be heard explain absence.',
        'Only TRANSPORT_FLOOD and FLOOD count; each transmission counts once per repeater. A hop prefix shared by several repeaters is credited to none of them, so repeaters seen only through shared prefixes are not listed. Unknown scopes, frames stored without headers and too little traffic are reported as their own categories. Results are built in the background and refreshed at most every 30 seconds; the page says how old they are.']
    }
  };
  function mount(container, options) {
    var doc = container.ownerDocument;
    var rows = [], rowNodes = new Map(), generation = 0, active = true, searchTimer = null, minForwarded = 0, responseScope = '', minEvidenceTx = DEFAULT_MIN_EVIDENCE, pollTimer = null;
    var state = stateFromHash(options.hash());
    var regionParam = options.region || function() { return ''; };
    function element(tag, text, cls) {
      var el = doc.createElement(tag);
      if (text != null) el.textContent = String(text);
      if (cls) el.className = cls;
      return el;
    }
    function add(parent, tag, text, cls) { var el = element(tag, text, cls); parent.appendChild(el); return el; }
    add(container, 'h3', 'Scope Audit');
    var switcher = add(container, 'div', null, 'scope-audit-controls');
    var VIEW_LABELS = { declared: 'Declarations', transport: 'Transport', location: 'Location' };
    var viewButtons = ['declared', 'transport', 'location'].map(function(v) {
      var btn = add(switcher, 'button', VIEW_LABELS[v], 'tab-btn'); btn.dataset.auditView = v;
      btn.addEventListener('click', function() {
        if (state.view === v) return;
        state.view = v; state.page = 0; save(); return load(state.window);
      });
      return btn;
    });
    var intro = add(container, 'div'); intro.id = 'scope-audit-intro';
    var toolbar = add(container, 'div', null, 'scope-audit-controls');
    var windowButtons = ['1h', '24h', '7d'].map(function(w) {
      var btn = add(toolbar, 'button', w, 'tab-btn'); btn.dataset.win = w; btn.dataset.auditWindow = 'true';
      btn.addEventListener('click', function() { options.onWindow(w); });
      return btn;
    });
    // Location filter and sort (#1035 M3); the list has no time window.
    function selectControl(text, id, list, value, onChange) {
      var lab = add(toolbar, 'label', text + ' '); lab.id = id + '-label';
      var sel = add(lab, 'select'); sel.id = id;
      list.forEach(function(o) { var opt = add(sel, 'option', o.label); opt.value = o.key; });
      sel.value = value;
      sel.addEventListener('change', function() {
        if (!active || !container.isConnected) return;
        onChange(sel.value); state.page = 0; save(); render();
      });
      return { label: lab, select: sel };
    }
    var filterControl = selectControl('Show', 'scope-audit-location-filter', LOCATION_FILTERS, state.filter, function(v) { state.filter = pick(LOCATION_FILTERS, v); });
    var sortControl = selectControl('Sort by', 'scope-audit-location-sort', LOCATION_SORTS, state.sort, function(v) { state.sort = pick(LOCATION_SORTS, v); });
    var scopeLabel = add(toolbar, 'label', 'Scope '); scopeLabel.id = 'scope-audit-scope-label';
    var scopeInput = add(scopeLabel, 'input'); scopeInput.type = 'search'; scopeInput.id = 'scope-audit-scope'; scopeInput.value = state.scope;
    scopeInput.placeholder = 'e.g. dk-nord'; scopeInput.setAttribute('list', 'scope-audit-scope-list');
    var scopeList = add(toolbar, 'datalist'); scopeList.id = 'scope-audit-scope-list';
    scopeInput.addEventListener('change', function() {
      if (!active || !container.isConnected) return;
      var next = normalizeScope(scopeInput.value);
      scopeInput.value = next;
      if (next === state.scope) return;
      state.scope = next; state.page = 0; save(); return load(state.window);
    });
    var label = add(toolbar, 'label'); label.id = 'scope-audit-search-label';
    var labelText = add(label, 'span', 'Search repeaters / scopes ');
    var input = add(label, 'input'); input.type = 'search'; input.id = 'scope-audit-search'; input.value = state.query;
    input.placeholder = 'Name, public key or scope';
    var refresh = add(toolbar, 'button', 'Refresh', 'tab-btn');
    refresh.addEventListener('click', function() { load(state.window, true); });
    var message = add(container, 'p', '', 'text-muted'); message.id = 'scope-audit-message'; message.setAttribute('role', 'status');
    var summary = add(container, 'p'); summary.id = 'scope-audit-summary';
    var population = add(container, 'p', '', 'text-muted'); population.id = 'scope-audit-population';
    var wrap = add(container, 'div', null, 'scope-audit-table-wrap');
    var table = add(wrap, 'table', null, 'data-table scope-audit-table'); table.id = 'scope-audit-table';
    var header = add(add(table, 'thead'), 'tr');
    var tbody = add(table, 'tbody'); tbody.id = 'scope-audit-rows';
    var pager = add(container, 'div', null, 'scope-audit-controls');
    var previous = add(pager, 'button', 'Previous', 'tab-btn');
    var pageLabel = add(pager, 'span');
    var next = add(pager, 'button', 'Next', 'tab-btn');
    var shownView = null;
    // Header, intro and the row cache belong to one view; switching rebuilds them.
    function applyView() {
      if (shownView === state.view) return;
      shownView = state.view;
      var view = VIEWS[state.view];
      intro.textContent = '';
      view.intro.forEach(function(t) { add(intro, 'p', t, 'text-muted'); });
      header.textContent = '';
      view.columns.forEach(function(t) { add(header, 'th', t); });
      var location = state.view === 'location';
      table.className = 'data-table scope-audit-table' + (state.view === 'transport' ? ' scope-transport-table' : location ? ' scope-transport-table scope-location-table' : '');
      rowNodes.forEach(function(cached) { cached.el.remove(); }); rowNodes.clear(); rows = [];
      summary.textContent = ''; population.textContent = '';
      scopeLabel.hidden = state.view !== 'transport';
      windowButtons.forEach(function(b) { b.hidden = location; });
      filterControl.label.hidden = sortControl.label.hidden = !location;
      labelText.textContent = location ? 'Search nodes / places / scopes ' : 'Search repeaters / scopes ';
      input.placeholder = location ? 'Name, key, postnummer or scope' : 'Name, public key or scope';
      container.classList.toggle('scope-audit-transport', state.view !== 'declared');
      viewButtons.forEach(function(b) { b.classList.toggle('active', b.dataset.auditView === state.view); });
    }
    function save() { options.onState(state.query, state.page, state.view, state.scope, { filter: state.filter, sort: state.sort }); }
    previous.addEventListener('click', function() { state.page = Math.max(0, state.page - 1); save(); render(); });
    next.addEventListener('click', function() { state.page++; save(); render(); });
    input.addEventListener('input', function() {
      if (!active || !container.isConnected) return;
      clearTimeout(searchTimer);
      state.query = input.value; state.page = 0; save();
      searchTimer = setTimeout(function() { if (active && container.isConnected) render(); }, 150);
    });
    function cell(tr, labelText) { var td = add(tr, 'td'); td.dataset.label = labelText; return td; }
    function nameCell(tr, r, pk) {
      var key = String(pk != null ? pk : r.publicKey || '');
      var name = cell(tr, pk != null ? 'Node' : 'Repeater');
      var link = add(name, 'a', r.name || key.slice(0, 16));
      link.href = '#/nodes/' + encodeURIComponent(key);
      add(name, 'div', r.role || 'Repeater', 'text-muted');
    }
    function chipList(parent, names, cls) {
      var box = add(parent, 'span', null, 'scope-check-chips');
      names.forEach(function(n) { add(box, 'span', n, 'badge-scope' + (cls ? ' ' + cls : '')); });
      return box;
    }
    function locLine(parent, text, names, cls, testid) {
      if (!names.length) return;
      var line = add(parent, 'div', null, 'scope-check-line'); line.dataset.testid = testid;
      add(line, 'span', text + ': ', 'scope-check-label');
      chipList(line, names, cls);
    }
    function shortDate(v) { var d = new Date(v); return v && !isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : ''; }
    // Wording of the default scope is the node page's (#1035 M2,
    // NodeScopeCheck.describeDefault): the same row, the same words.
    function defaultParts(r) {
      var nsc = root.NodeScopeCheck;
      if (nsc && typeof nsc.describeDefault === 'function') return nsc.describeDefault(r);
      var d = (r && r.default) || {};
      return { chip: d.status === 'undecoded' ? 'cannot be decoded' : (d.scope ? String(d.scope) : null), unknown: d.status === 'undecoded', text: String(d.status || ''), from: '' };
    }
    function locationRowElement(r) {
      var pk = String(r.pubkey || ''), rec = r.recommendation || {}, l = r.list || {};
      var tr = element('tr'); tr.dataset.publicKey = pk;
      nameCell(tr, r, pk);
      var where = cell(tr, 'Where it stands');
      add(where, 'div', [rec.postnummer, rec.postnummerName].filter(Boolean).join(' '));
      if (!rec.postalData) add(where, 'div', 'No postal scopes here', 'text-muted');
      var recommended = cell(tr, 'Recommended here (meshguide.dk)');
      chipList(recommended, scopeNames(rec.scopes)).dataset.testid = 'scope-location-recommended';
      var def = cell(tr, 'Default scope'); def.dataset.testid = 'scope-location-default';
      var dp = defaultParts(r);
      if (dp.chip) add(def, 'span', dp.chip, dp.unknown ? 'badge-scope badge-scope-unknown' : 'badge-scope');
      add(def, 'div', dp.text + (dp.from ? ' (' + dp.from + ')' : ''), 'scope-check-note');
      var conf = cell(tr, 'Configured scopes'); conf.dataset.testid = 'scope-location-list';
      if (!l.reported) { add(conf, 'div', 'Not reported by an observer', 'scope-check-note'); return tr; }
      var listed = (l.listed || []).map(String), notListed = scopeNames(l.notListed);
      add(conf, 'div', 'Has ' + listed.length + ' of ' + (listed.length + notListed.length) + ' recommended' + (l.wildcard ? ' · also *' : ''));
      locLine(conf, 'Not in the list', notListed, 'scope-check-chip-muted', 'scope-location-not-listed');
      locLine(conf, 'Recommended elsewhere', (l.otherMeshguide || []).map(String), '', 'scope-location-other');
      locLine(conf, 'Not a meshguide.dk scope', (l.notMeshguide || []).map(String), '', 'scope-location-unknown');
      var when = shortDate(r.listReportedAt);
      add(conf, 'div', 'Observer report' + (when ? ', ' + when : ''), 'scope-check-note');
      return tr;
    }
    function rowElement(r) {
      var tr = element('tr'); tr.dataset.publicKey = String(r.publicKey || '');
      nameCell(tr, r);
      var declaration = add(tr, 'td');
      add(declaration, 'div', r.configuredScope === '' ? 'Empty declaration · no flood scopes' : r.allowsUnscoped ? 'Allows unscoped (*)' : 'Scoped only');
      add(declaration, 'div', declarationAge(r.declarationAgeSeconds) + (r.staleDeclaration ? ' · stale / unknown timestamp' : ''), 'text-muted');
      if (r.configuredScopeAt) declaration.title = String(r.configuredScopeAt);
      var scopes = add(tr, 'td');
      declaredScopeStates(r, minEvidenceTx).forEach(function(s) {
        var chip = add(scopes, 'span', s.label, 'scope-audit-chip' + (s.state === 'not-observed' ? ' scope-audit-caution' : s.state === 'insufficient' ? ' scope-audit-insufficient' : ''));
        chip.title = s.title; chip.dataset.scopeState = s.state;
      });
      if (!(r.declaredScopes || []).length) add(scopes, 'span', 'No named scopes', 'text-muted');
      var traffic = add(tr, 'td');
      (r.observedScopes || []).forEach(function(s) { add(traffic, 'div', String(s.name) + ': ' + count(s.count)); });
      add(traffic, 'div', 'Unscoped: ' + count(r.unscopedObserved));
      if (count(r.unknownScopeObserved)) add(traffic, 'div', 'Unknown scopes: ' + count(r.unknownScopeObserved), 'scope-audit-caution');
      if (count(r.ambiguousHops)) add(traffic, 'div', 'Ambiguous hops: ' + count(r.ambiguousHops), 'scope-audit-caution');
      var status = add(tr, 'td');
      add(status, 'strong', assessment(r));
      if (r.status === 'insufficient-evidence') add(status, 'div', 'Fewer than ' + packets(minEvidenceTx) + ' credited to this repeater in this window', 'text-muted');
      if ((r.notObserved || []).length) add(status, 'div', count(r.notObserved.length) + ' declared scope(s) not observed', 'text-muted');
      if ((r.insufficientEvidence || []).length) add(status, 'div', count(r.insufficientEvidence.length) + ' declared scope(s) without enough data', 'text-muted');
      if ((r.undeclaredObserved || []).length) add(status, 'div', 'Observed outside declaration: ' + r.undeclaredObserved.join(', '), 'scope-audit-caution');
      if (r.wildcardContradiction) {
        add(status, 'div', 'Unscoped forwarding without declared *', 'scope-audit-caution').title =
          'At least ' + packets(minEvidenceTx) + ' without a scope were credited to this repeater, which declares no *. What observers heard, not a confirmed configuration.';
      } else if (!r.allowsUnscoped && count(r.unscopedObserved)) {
        var thin = add(status, 'div', count(r.unscopedObserved) + ' unscoped ' + (count(r.unscopedObserved) === 1 ? 'packet' : 'packets') + ': below the ' + minEvidenceTx + '-packet minimum, not a finding', 'text-muted scope-audit-insufficient-note');
        thin.title = 'Unscoped forwarding without a declared * is reported only when at least ' + packets(minEvidenceTx) + ' support it. One packet can rest on a hop prefix that belongs to another repeater.';
      }
      return tr;
    }
    function transportRowElement(r) {
      var tr = element('tr'); tr.dataset.publicKey = String(r.publicKey || '');
      var scope = responseScope;
      nameCell(tr, r);
      var declaration = cell(tr, 'Declaration'), d = r.declaration;
      if (!d) {
        add(declaration, 'div', 'Never asked');
        add(declaration, 'div', 'No declaration answer: not the same as an empty declaration', 'text-muted');
      } else {
        add(declaration, 'div', d.configuredScope === '' ? 'Empty declaration' : (d.declaredScopes || []).join(', ') + (d.allowsUnscoped ? (d.declaredScopes || []).length ? ', *' : '*' : ''));
        if (scope && d.declaresScope != null) add(declaration, 'div', (d.declaresScope ? 'Declares ' : 'Does not declare ') + scope, 'text-muted');
        if (d.staleDeclaration) add(declaration, 'div', 'Stale / unknown timestamp', 'text-muted');
        if (d.configuredScopeAt) declaration.title = String(d.configuredScopeAt);
      }
      var carried = cell(tr, 'Seen carrying');
      (r.observedScopes || []).forEach(function(s) {
        add(carried, 'span', String(s.name) + ': ' + count(s.count), 'scope-audit-chip' + (String(s.name) === scope ? ' scope-audit-selected' : ''));
      });
      if (r.observedScopesTruncated) add(carried, 'span', 'more…', 'text-muted');
      if (count(r.unscoped)) add(carried, 'div', 'Unscoped: ' + count(r.unscoped));
      if (count(r.unknownScope)) add(carried, 'div', 'Unknown scopes: ' + count(r.unknownScope), 'scope-audit-caution');
      if (count(r.ambiguousHops)) add(carried, 'div', 'Ambiguous hops: ' + count(r.ambiguousHops), 'scope-audit-caution');
      if (count(r.legacyObservations)) add(carried, 'div', 'Without frame header: ' + count(r.legacyObservations), 'scope-audit-caution');
      var split = cell(tr, 'Carrier / non-carrier');
      if (scope && r.carrier != null) {
        add(split, 'div', 'With ' + scope + ': ' + count(r.carrier));
        add(split, 'div', 'Without ' + scope + ': ' + count(r.nonCarrier));
      }
      add(split, 'div', count(r.forwarded) + ' forwarded', 'text-muted');
      var status = cell(tr, 'Transport evidence'), e = transportEvidence(r, scope, minForwarded);
      add(status, 'strong', e.title, e.caution ? 'scope-audit-caution' : null);
      if (e.detail) add(status, 'div', e.detail, 'text-muted');
      return tr;
    }
    function render() {
      var transport = state.view === 'transport', location = state.view === 'location';
      var filtered = location ? locationRows(rows, state) : (transport ? searchTransportRows : searchRows)(rows, state.query);
      var pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
      if (state.page >= pages) { state.page = pages - 1; save(); }
      var visible = filtered.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
      var keep = new Set();
      function rowKey(r) { return String((location ? r.pubkey : r.publicKey) || ''); }
      visible.forEach(function(r) {
        var key = rowKey(r); keep.add(key);
        var signature = responseScope + '|' + minEvidenceTx + '|' + JSON.stringify(r), cached = rowNodes.get(key);
        if (!cached || cached.signature !== signature) {
          var tr = (location ? locationRowElement : transport ? transportRowElement : rowElement)(r);
          if (cached) tbody.replaceChild(tr, cached.el);
          cached = { el: tr, signature: signature }; rowNodes.set(key, cached);
        }
      });
      rowNodes.forEach(function(cached, key) { if (!keep.has(key)) { cached.el.remove(); rowNodes.delete(key); } });
      visible.forEach(function(r, index) {
        var node = rowNodes.get(rowKey(r)).el;
        if (tbody.children[index] !== node) tbody.insertBefore(node, tbody.children[index] || null);
      });
      pageLabel.textContent = filtered.length + ' of ' + rows.length + (location ? ' nodes' : ' repeaters') + ' · Page ' + (state.page + 1) + ' of ' + pages;
      previous.disabled = state.page === 0; next.disabled = state.page + 1 >= pages;
      if (location) {
        if (!filtered.length) message.textContent = rows.length ? 'No nodes match this search and filter.' : 'No repeater or room with an advertised position in Denmark.';
        else if (message.dataset.loaded) message.textContent = 'What meshguide.dk recommends where each node stands, next to what it has. Information only.';
        return;
      }
      if (!filtered.length) message.textContent = rows.length ? 'No repeaters match this search.' : transport ? 'No repeater was seen forwarding flood traffic in this window and region.' : 'No confirmed observer declarations available. An unknown declaration is not the same as an empty declaration.';
      else if (message.dataset.loaded) message.textContent = 'Observed forwarding in ' + state.window + '. Results are limited to available observer coverage.';
    }
    function showTransportSummary(data) {
      var s = data.summary || {}, p = data.population || {}, scope = responseScope;
      var text = count(s.total) + ' repeaters seen forwarding · ' + count(s.neverQueried) + ' never asked · ' + count(s.declared) + ' with a declaration';
      if (scope) {
        text += ' · ' + count(s.carrier) + ' carrying ' + scope + ' · ' + count(s.notSeenCarrying) + ' not seen carrying · ' + count(s.ambiguous) + ' ambiguous · ' +
          count(s.incomplete) + ' incomplete · ' + count(s.lowEvidence) + ' too little traffic' + (count(s.noScopeTraffic) ? ' · ' + count(s.noScopeTraffic) + ' without ' + scope + ' traffic' : '');
      }
      summary.textContent = text;
      var region = Array.isArray(data.region) ? data.region.map(String).join(', ') : '';
      var pop = 'Population: ' + count(p.transmissions) + ' flood transmissions, ' + count(p.observations) + ' observations' +
        (region ? ' heard by ' + count(p.regionObservers) + ' observer' + (count(p.regionObservers) === 1 ? '' : 's') + ' in ' + region : ' from all observers') +
        (scope && p.scopeTransmissions != null ? ' · ' + count(p.scopeTransmissions) + ' carried ' + scope : '') +
        ' · ' + count(p.ambiguousHops) + ' ambiguous hops credited to nobody.';
      var c = data.coverage || {};
      if (!c.complete) pop += c.oldestObservation ? ' Captures start at ' + String(c.oldestObservation) + ': the window is not fully covered.' : ' No stored observations: the window is not covered.';
      if (data.truncated) pop += ' Rows are truncated.';
      var age = reportAgeText(data);
      population.textContent = age ? pop + ' ' + age : pop;
      scopeList.textContent = '';
      (data.scopes || []).forEach(function(sc) { var o = add(scopeList, 'option'); o.value = String(sc.name); });
    }
    function showLocationSummary(data) {
      var s = data.summary || {};
      summary.textContent = count(s.total) + ' repeaters and rooms with a position in Denmark · default scope: ' +
        count(s.defaultRecommended) + ' dk (the recommended default) · ' + count(s.defaultInList) + ' in the list for here · ' +
        count(s.defaultOtherMeshguide) + ' recommended elsewhere · ' + count(s.defaultNotMeshguide) + ' not a meshguide.dk scope · ' +
        count(s.defaultUndecoded) + ' cannot be decoded · ' + count(s.defaultNone) + ' no default scope or not known · configured list reported for ' +
        count(s.listReported) + ' (' + count(s.listWithoutDk) + ' without dk)';
      population.textContent = 'Not listed: ' + count(s.outside) + ' with a position outside Denmark, ' + count(s.unpositioned) +
        ' without an advertised position. Companions and sensors are not checked. ';
      var src = data.source || {};
      var a = add(population, 'a', 'meshguide.dk ↗');
      a.href = /^https:\/\//.test(String(src.url || '')) ? String(src.url) : 'https://meshguide.dk/';
      a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer');
      if (src.commit) add(population, 'span', ' rules at commit ' + String(src.commit).slice(0, 7) + '.');
      var dagi = root.DagiFilter;
      var credit = dagi && typeof dagi.creditElement === 'function' ? dagi.creditElement() : null;
      if (credit) population.appendChild(credit);
    }
    async function load(w, bust) {
      state.window = windowValue(w);
      applyView();
      toolbar.querySelectorAll('[data-win]').forEach(function(b) { b.classList.toggle('active', b.dataset.win === state.window); });
      var token = ++generation;
      clearTimeout(pollTimer); pollTimer = null;
      if (!active) return;
      var transport = state.view === 'transport', location = state.view === 'location';
      if (transport) save(); // a changed global region reaches the shareable link
      message.textContent = 'Loading scope audit…'; delete message.dataset.loaded;
      try {
        var path = location ? '/scope-check' : transport ? transportPath(state, regionParam()) : '/scope-audit?window=' + encodeURIComponent(state.window);
        var data = await options.api(path, { ttl: 30000, bust: !!bust, retry503: false });
        if (token !== generation || !active || !container.isConnected) return;
        // #1455/#1469: no finished report yet; ask again until the build is done.
        if (!location && data && (data.status === 'building' || data.status === 'queued') && !Array.isArray(data.rows)) {
          rows = []; render(); summary.textContent = ''; population.textContent = '';
          message.textContent = buildingText(state.window, data.elapsedSeconds, data.status);
          poll(token);
          return;
        }
        if (!data || data.error || !Array.isArray(data.rows)) throw new Error(data && data.error || 'Invalid audit response');
        rows = data.rows;
        if (location) {
          responseScope = '';
          showLocationSummary(data);
        } else if (transport) {
          responseScope = normalizeScope(data.scope); minForwarded = count(data.minForwarded);
          showTransportSummary(data);
          if (data.refreshing) poll(token);
        } else {
          var s = data.summary || {};
          minEvidenceTx = minEvidence(data.minEvidenceTransmissions);
          population.textContent = reportAgeText(data);
          if (data.refreshing) poll(token);
          summary.textContent = count(s.total) + ' confirmed declarations · ' + count(s.notObserved) + ' with unobserved scopes · ' + count(s.insufficientEvidence) + ' with scopes lacking data · ' + count(s.undeclaredObserved) + ' with undeclared scopes · ' + count(s.wildcardContradiction) + ' unscoped mismatches · ' + count(s.incomplete) + ' incomplete · ' + count(data.ambiguousHops) + ' ambiguous hop observations';
        }
        message.dataset.loaded = 'true'; render();
      } catch (err) {
        if (token !== generation || !active || !container.isConnected) return;
        rows = []; render(); summary.textContent = ''; population.textContent = '';
        message.textContent = location && (err.status === 403 || err.status === 404)
          ? (err.status === 403 ? 'The operator keeps this list private.' : 'This list needs the DAGI areas, which are off on this instance.')
          : 'Failed to load scope audit: ' + String((err.body && err.body.error) || err.message || err) + '. Use Refresh to retry.' +
            (!location && state.window !== '1h' ? ' The 1h window is faster.' : '');
      }
    }
    // One pending poll at most; a newer load, a view change or leaving the
    // page (generation) cancels it.
    function poll(token) {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(function() {
        pollTimer = null;
        if (token === generation && active && container.isConnected && state.view !== 'location') load(state.window, true);
      }, POLL_MS);
    }
    applyView();
    return { load: load, syncState: function(hash) { clearTimeout(searchTimer); state = stateFromHash(hash); generation++; input.value = state.query; scopeInput.value = state.scope; filterControl.select.value = state.filter; sortControl.select.value = state.sort; applyView(); render(); }, setActive: function(value) { active = value; generation++; clearTimeout(pollTimer); }, destroy: function() { active = false; generation++; clearTimeout(searchTimer); clearTimeout(pollTimer); } };
  }
  // Hash after a view-state change. Transport-only params are dropped in the declared view;
  // a present region= is written back so a copied transport link carries it (#531 syncs only a present region=).
  // loc ({filter, sort}) is the Location view's state, written only there.
  function hashWithState(hash, query, page, view, scope, region, loc) {
    var parts = String(hash || '').split('?'); var params = new URLSearchParams(parts[1] || '');
    if (query) params.set('saq', query); else params.delete('saq');
    if (page) params.set('sap', String(page)); else params.delete('sap');
    if (view === 'transport' || view === 'location') params.set('sav', view); else params.delete('sav');
    var filter = view === 'location' && loc ? pick(LOCATION_FILTERS, loc.filter || '') : '';
    var sort = view === 'location' && loc ? pick(LOCATION_SORTS, loc.sort || '') : '';
    if (filter) params.set('slf', filter); else params.delete('slf');
    if (sort) params.set('sls', sort); else params.delete('sls');
    if (view === 'transport' && scope) params.set('scope', scope); else params.delete('scope');
    if (view === 'transport' && region) params.set('region', region);
    return parts[0] + (params.toString() ? '?' + params.toString() : '');
  }
  var exported = { mount: mount, hashWithState: hashWithState, windowValue: windowValue, stateFromHash: stateFromHash, searchRows: searchRows, searchTransportRows: searchTransportRows, declarationAge: declarationAge, assessment: assessment, declaredScopeStates: declaredScopeStates,
    normalizeScope: normalizeScope, transportPath: transportPath, transportEvidence: transportEvidence, pageSize: PAGE_SIZE,
    locationRows: locationRows, listWithoutDefault: listWithoutDefault, formatAge: formatAge, reportAgeText: reportAgeText, buildingText: buildingText, pollMs: POLL_MS, locationFilters: LOCATION_FILTERS, locationSorts: LOCATION_SORTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.ScopeAudit = exported;
})(typeof window !== 'undefined' ? window : globalThis);
