/* === CoreScope — home.js (My Mesh Dashboard) === */
'use strict';

(function () {
  let searchTimeout = null;
  let miniMap = null;
  let searchAbort = null; // AbortController for document-level listeners
  let _themeRefreshHandler = null;
  let _brandHandler = null;
  // Logo URLs that failed to load (404, not an image). Home keeps the
  // CoreScope SVG for them instead of retrying on every theme toggle or
  // refresh; an entry is dropped once the branding no longer names it, so
  // a changed config tries again. At most the two configured URLs.
  const failedLogos = new Set();
  // #1248: the config-driven markup on screen, so a theme-refresh replaces
  // only what changed (refreshHome).
  let shownChecklist = '';
  let shownFooterLinks = '';
  let _myNodesUnsub = null;
  // #1183 M3: the newest My Mesh grid render. The scores fill in after the
  // grid is drawn; an answer for an older render must not touch newer cards.
  let myNodesRenderId = 0;
  // #1039 M1: Find your area. areaGen drops a mount or lookup that a
  // re-render or a navigation overtook; lookupSeq a lookup a newer one did.
  let areaGen = 0;
  let lookupSeq = 0;
  let areaShareTimer = null;

  // #1648 M5: home steps + footerLinks may store either a 'ph:<name>' sprite
  // token (new defaults) or a legacy emoji/text string (operator config).
  // Return safe HTML — sprite for ph tokens, escaped text for everything
  // else. EMOJI-OK-LEGACY-RENDER below preserves operator-stored emoji.
  function _renderHomeGlyph(value) {
    if (value == null) return '';
    const s = String(value);
    const m = s.match(/^ph:([a-z][a-z0-9-]+)$/);
    if (m) return `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-${m[1]}"/></svg>`;
    return _escHtml(s); // EMOJI-OK-LEGACY-RENDER
  }
  function _renderHomeLabel(label) {
    if (label == null) return '';
    const s = String(label);
    const m = s.match(/^(ph:[a-z][a-z0-9-]+)\s+(.*)$/);
    if (m) return _renderHomeGlyph(m[1]) + ' ' + _escHtml(m[2]);
    return _escHtml(s); // EMOJI-OK-LEGACY-RENDER
  }
  // #429 — footerLinks come from importable Home customization, so the URL
  // gets the same scheme check as miniMarkdown links (roles.js). A rejected
  // URL renders as its label text.
  function footerLinkHtml(l) {
    const href = window.safeUrlAttr(l.url);
    const label = _renderHomeLabel(l.label);
    if (!href) return label;
    return `<a href="${href}" class="home-footer-link" target="_blank" rel="noopener">${label}</a>`;
  }
  function _escHtml(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

  const PREF_KEY = 'meshcore-user-level';
  // #1018 M1: the list lives in MyNodes (my-nodes.js): the browser's list
  // signed out, the account's synced list signed in.
  function getMyNodes() { return MyNodes.list(); }
  function addMyNode(pubkey, name) { return MyNodes.add(pubkey, name); }
  function removeMyNode(pubkey) { MyNodes.remove(pubkey); }
  function isMyNode(pubkey) { return MyNodes.has(pubkey); }
  // #1670: signed in, an add or remove made before the account was read on
  // this page waits for that read (MyNodes.add returns null), and may then
  // not be made at all. The buttons show what MyNodes holds, never what
  // was tapped: paintClaim draws a search result's button from it, and
  // MyNodes.onChange draws them again once the change is made.
  const CLAIMED_HTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check"/></svg> Mine';
  function paintClaim(btn) {
    const mine = isMyNode(btn.dataset.key);
    btn.classList.toggle('claimed', mine);
    btn.title = mine ? 'Remove from My Mesh' : 'Add to My Mesh';
    btn.innerHTML = mine ? CLAIMED_HTML : '+ Claim';
  }
  // The health panel's "+ Add to My Mesh" waiting for that read: {key,
  // done}, one at a time; done runs once the node is on the list.
  let healthClaimWait = null;
  // #1715: the health panel's "+ Add to My Mesh" is there while its node is
  // not on My Mesh, hidden while it is. MyNodes.onChange paints it again,
  // so an add the account refuses brings it back in the open panel.
  function paintHealthClaim(btn) { btn.hidden = isMyNode(btn.dataset.key); }
  // My Mesh cards opt into advert intervals on their health request. The
  // health panel reuses that URL for claimed nodes so the client cache
  // answers it; other nodes keep the plain URL and skip the advert scan.
  // #262/#902: the ONE /observers call site. The My Mesh grid calls it once
  // per render and the health panel once per open; both are served by the
  // CLIENT_TTL.observers cache. A failed request yields an unavailable index.
  function loadObserverIndex() {
    return api('/observers', { ttl: CLIENT_TTL.observers })
      .then(payload => MyMeshObservers.index(payload), () => MyMeshObservers.index(null));
  }

  // #1076: the recommended advert settings (nodes.recommendedAdverts of
  // /api/config/client), or null when the operator has the check off.
  // MeshConfigReady never rejects; a missing one means no client config.
  function recommendedAdvertsConfig() {
    return Promise.resolve(window.MeshConfigReady).then(() => RecommendedAdverts.config(window.MC_RECOMMENDED_ADVERTS_CFG));
  }

  // #1076 F5: a node claimed from its open health panel was requested
  // without include=advertIntervals, so the panel has no check yet. Fetch
  // the opt-in once (only when the check is on and applies to the role, so
  // nothing else pays the route scan) and fill the panel's slot, unless the
  // panel has moved on to another node meanwhile.
  async function fillHealthRecAdverts(slot, pubkey, role, cfg) {
    if (!slot || !cfg || !RecommendedAdverts.appliesTo(role)) return;
    try {
      const h = await api(healthPath(pubkey, true), { ttl: CLIENT_TTL.nodeHealth });
      if (slot.isConnected) slot.innerHTML = RecommendedAdverts.html(RecommendedAdverts.verdict(h.advertIntervals, cfg, (h.node || {}).role, h.advertRouteBackfill));
    } catch { /* the panel keeps working without the check */ }
  }

  function healthPath(pubkey, myMesh) {
    return '/nodes/' + encodeURIComponent(pubkey) + '/health' + (myMesh ? '?include=advertIntervals' : '');
  }

  function isExperienced() { return localStorage.getItem(PREF_KEY) === 'experienced'; }
  function setLevel(level) { localStorage.setItem(PREF_KEY, level); }

  function init(container) {
    // #1780: the badges' one request starts with the route; the cards
    // read it when they are drawn.
    if (window.NodeBadges && getMyNodes().length) window.NodeBadges.load();
    if (!localStorage.getItem(PREF_KEY)) {
      showChooser(container);
    } else {
      renderHome(container);
    }
    _themeRefreshHandler = function() { refreshHome(container); };
    window.addEventListener('theme-refresh', _themeRefreshHandler);
    // theme-changed comes straight from the customizer pipeline, which runs
    // on every data-theme change: the hero logo switches with the toggle in
    // the same frame (theme-refresh comes 300 ms later).
    _brandHandler = function() { syncHeroBrand(container.querySelector('.home-hero')); };
    window.addEventListener('theme-changed', _brandHandler);
    // #2044: an answer that fails, is empty or changes nothing drawn sends no
    // theme-changed, yet BrandLogo.ready() has flipped: this one always comes
    // and lets go of the logo box kept empty while a logo was expected.
    window.addEventListener('customizer-init-done', _brandHandler);
    // #2044: the pipeline sends no theme-changed (so no theme-refresh) for a
    // server answer that changes only the Home text; it sends this.
    window.addEventListener('home-config-changed', _themeRefreshHandler);
  }

  // #1491: the chooser's first draw waits for /api/config/client, for at
  // most CHOOSER_CONFIG_WAIT_MS, so Find your area (DAGI on) and the
  // chooser come in one frame and no button moves under a tap. A config
  // that has already settled (a normal load, any later visit) costs no
  // wait: the draw runs as a microtask, before the first paint. A later
  // config puts the block below the chooser, where it moves nothing.
  // Not a customizer value: it only bounds a wait the visitor never sees
  // on a healthy server.
  const CHOOSER_CONFIG_WAIT_MS = 500;
  // A draw still waiting is dropped by a newer one, or by leaving Home
  // (#app outlives the page, so the next page must not get the chooser).
  let chooserGen = 0;
  let chooserPending = false;

  function showChooser(container) {
    const gen = ++chooserGen;
    chooserPending = true;
    const ready = typeof window.meshConfigReadyWithin === 'function'
      ? window.meshConfigReadyWithin(CHOOSER_CONFIG_WAIT_MS) : Promise.resolve(true);
    ready.then((inTime) => {
      if (gen !== chooserGen) return;
      chooserPending = false;
      drawChooser(container, inTime);
    });
  }

  function drawChooser(container, inTime) {
    // The h1 leads (#1491): it is the one heading every case has (DAGI
    // off, a late or missing config), so the route focus always lands on it.
    container.innerHTML = `
      <div class="home-area-slot" id="homeAreaSlot"></div>
      <section class="home-chooser">
        <h1 data-route-focus>${escapeHtml(chooserTitle())}</h1>
        <p>How familiar are you with MeshCore?</p>
        <div class="chooser-options">
          <button class="chooser-btn new" id="chooseNew">
            <span class="chooser-icon" aria-hidden="true"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-plant"/></svg></span>
            <strong>I\u2019m new</strong>
            <span>Show me setup guides and tips</span>
          </button>
          <button class="chooser-btn exp" id="chooseExp">
            <span class="chooser-icon" aria-hidden="true"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lightning"/></svg></span>
            <strong>I know what I\u2019m doing</strong>
            <span>Just the analyzer, skip the guides</span>
          </button>
        </div>
      </section>${inTime ? '' : '\n      <div class="home-area-slot home-area-slot-late" id="homeAreaSlotLate"></div>'}`;
    document.getElementById('chooseNew').addEventListener('click', () => { setLevel('new'); renderHome(container); });
    document.getElementById('chooseExp').addEventListener('click', () => { setLevel('experienced'); renderHome(container); });
    // #1326 M1: Find your area sits above the chooser on every cold start
    // (empty, or with the answer of a shared #/home?postnr= link, #1039);
    // the chooser stays unanswered below it. With the config in, the block
    // mounts a microtask later, before the next paint: the same frame (#1491).
    mountArea(document.getElementById(inTime ? 'homeAreaSlot' : 'homeAreaSlotLate'));
    // The route focus ran while the page was still empty and fell back to
    // #app: it moves to the h1, unless the visitor has moved it meanwhile.
    const active = document.activeElement;
    if (!active || active === document.body || active === container) {
      const h1 = container.querySelector('[data-route-focus]');
      h1.setAttribute('tabindex', '-1');
      h1.focus({ preventScroll: true });
    }
  }

  // #1248: theme-refresh comes once on every cold load (~0.3–0.4 s after the
  // first paint, when the server theme and config arrive) and again on each
  // customizer change. Rebuilding Home for it threw away what the visitor
  // was doing: an open card, typed text, an open dialog. Nothing on Home
  // needs a rebuild for it. Colours are CSS variables and follow on their
  // own, and timeAgo does not depend on the timestamp mode. What the refresh
  // can change is the config text: the hero title and subtitle, the
  // checklist, the footer links, the recruiting card's links (#1034 M3) and
  // the chooser's site name. Those are updated in place, each only when it
  // changed, so the boot refresh still brings the server's home and
  // branding config to a Home first rendered without it.
  function refreshHome(container) {
    if (!localStorage.getItem(PREF_KEY)) {
      const h1 = container.querySelector('.home-chooser > h1');
      if (h1) setText(h1, chooserTitle()); else if (!chooserPending) showChooser(container);
      return;
    }
    const hero = container.querySelector('.home-hero');
    if (!hero) { renderHome(container); return; }
    const homeCfg = window.SITE_CONFIG?.home || null;
    // With nodes the hero says "My Mesh", which no config changes.
    if (!getMyNodes().length) {
      setText(hero.querySelector(':scope > h1'), heroTitle(homeCfg));
      setText(hero.querySelector(':scope > p'), heroSubtitle(homeCfg));
    }
    syncHeroBrand(hero);
    const list = container.querySelector('.home-checklist');
    const listHtml = checklistSection(homeCfg);
    if (list && listHtml !== shownChecklist) {
      list.outerHTML = listHtml;
      shownChecklist = listHtml;
      wireChecklist(container);
    }
    // #1303 M6: a My Mesh value changed in the customizer: redrawn from the
    // data already in hand, no request.
    refreshMyMesh();
    // #1034 M3: the recruiting card patches its own links (config text).
    const gap = container.querySelector('#homeGapCard');
    if (gap && window.HomeGapCard) window.HomeGapCard.refresh(gap);
    const links = container.querySelector('.home-footer-links');
    const linksHtml = footerLinks(homeCfg);
    if (links && linksHtml !== shownFooterLinks) {
      links.innerHTML = linksHtml;
      shownFooterLinks = linksHtml;
    }
  }
  function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }

  // Branding M2: a deployment's own logo (branding.logoUrl, logoUrlDark
  // while dark; window.BrandLogo in customize-v2.js checks the URLs) takes
  // the inline CoreScope SVG's place, with a small "Powered by CoreScope"
  // line under it. The site-name <h1> then stays for screen readers only;
  // "My Mesh" (with nodes) stays visible. Without a custom logo nothing
  // changes. Built with createElement/setAttribute, never an HTML string.
  function syncHeroBrand(hero) {
    if (!hero) return;
    const BL = window.BrandLogo;
    const branding = window.SITE_CONFIG?.branding;
    let brand = BL ? BL.hero(branding, BL.isDark()) : null;
    if (failedLogos.size) {
      for (const u of failedLogos) {
        if (u !== branding?.logoUrl && u !== branding?.logoUrlDark) failedLogos.delete(u);
      }
      if (brand && failedLogos.has(brand.src)) brand = null;
    }
    hero.classList.toggle('home-hero--brand', !!brand);
    // Until the server's branding is in, the logo box stays empty (its
    // space kept) only when a custom logo is expected, so a branded
    // deployment never flashes the CoreScope SVG and a default one shows
    // it at its first paint.
    hero.classList.toggle('home-hero--pending', !!BL && !BL.ready() && BL.expected());
    const h1 = hero.querySelector(':scope > h1');
    if (h1) h1.classList.toggle('sr-only', !!brand && !getMyNodes().length);
    let img = hero.querySelector(':scope > img.home-hero-logo');
    let credit = hero.querySelector(':scope > .home-hero-credit');
    if (!brand) {
      if (img) img.remove();
      if (credit) credit.remove();
      return;
    }
    if (!img) {
      img = document.createElement('img');
      img.className = 'home-hero-logo home-hero-logo-img';
      // A logo that does not load (404, not an image) gives the hero back
      // the CoreScope SVG and a visible heading, not a broken-image box,
      // and is not tried again while the branding names it (failedLogos).
      img.addEventListener('error', () => {
        failedLogos.add(img.getAttribute('src'));
        syncHeroBrand(hero);
      });
      hero.prepend(img);
    }
    if (img.getAttribute('src') !== brand.src) img.setAttribute('src', brand.src);
    if (img.getAttribute('alt') !== brand.alt) img.setAttribute('alt', brand.alt);
    if (!credit) {
      credit = document.createElement('div');
      credit.className = 'home-hero-credit';
      img.after(credit);
    }
    const link = credit.querySelector('a');
    if (brand.creditUrl && (!link || link.getAttribute('href') !== brand.creditUrl)) {
      const a = document.createElement('a');
      a.setAttribute('href', brand.creditUrl);
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener');
      a.textContent = 'Powered by CoreScope';
      credit.replaceChildren(a);
    } else if (!brand.creditUrl && credit.textContent !== 'Powered by CoreScope') {
      credit.textContent = 'Powered by CoreScope';
    }
  }
  function siteName() { return window.SITE_CONFIG?.branding?.siteName || 'CoreScope'; }
  function chooserTitle() { return 'Welcome to ' + siteName(); }
  function heroTitle(homeCfg) { return homeCfg?.heroTitle || siteName(); }
  function heroSubtitle(homeCfg) { return homeCfg?.heroSubtitle || 'Find your nodes to start monitoring them.'; }
  function checklistSection(homeCfg) {
    return `<section class="home-checklist">
        <h2><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-rocket"/></svg> Getting on the mesh${homeCfg?.steps ? '' : ' — SF Bay Area'}</h2>
        ${checklist(homeCfg)}
      </section>`;
  }
  function footerLinks(homeCfg) {
    return homeCfg?.footerLinks ? homeCfg.footerLinks.map(footerLinkHtml).join('') : `
          <a href="#/packets" class="home-footer-link"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-package"/></svg> Packets</a>
          <a href="#/map" class="home-footer-link"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-trifold"/></svg> Network Map</a>
          <a href="#/live" class="home-footer-link"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> Live</a>
          <a href="#/nodes" class="home-footer-link"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> All Nodes</a>
          <a href="#/channels" class="home-footer-link"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chats"/></svg> Channels</a>`;
  }
  function wireChecklist(container) {
    container.querySelectorAll('.checklist-q').forEach(q => {
      const toggle = () => {
        const item = q.parentElement;
        item.classList.toggle('open');
        q.setAttribute('aria-expanded', item.classList.contains('open'));
      };
      q.addEventListener('click', toggle);
      q.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
      });
    });
  }

  function renderHome(container) {
    const exp = isExperienced();
    const myNodes = getMyNodes();
    const hasNodes = myNodes.length > 0;
    const homeCfg = window.SITE_CONFIG?.home || null;
    shownChecklist = checklistSection(homeCfg);
    shownFooterLinks = footerLinks(homeCfg);

    container.innerHTML = `
      <section class="home-hero">
        <svg class="home-hero-logo" xmlns="http://www.w3.org/2000/svg" width="1200" height="300" viewBox="0 0 1200 300" aria-hidden="true" focusable="false"><path d="M540 100 A 30 30 0 1 0 540 160" fill="none" stroke="var(--logo-accent)" stroke-width="8" opacity="1.00"/>
<path d="M540 73 A 57 57 0 1 0 540 187" fill="none" stroke="var(--logo-accent)" stroke-width="8" opacity="0.82"/>
<path d="M540 46 A 84 84 0 1 0 540 214" fill="none" stroke="var(--logo-accent)" stroke-width="8" opacity="0.64"/>
<path d="M540 19 A 111 111 0 1 0 540 241" fill="none" stroke="var(--logo-accent)" stroke-width="8" opacity="0.46"/>
<path d="M660 100 A 30 30 0 1 1 660 160" fill="none" stroke="var(--logo-accent-hi)" stroke-width="8" opacity="1.00"/>
<path d="M660 73 A 57 57 0 1 1 660 187" fill="none" stroke="var(--logo-accent-hi)" stroke-width="8" opacity="0.82"/>
<path d="M660 46 A 84 84 0 1 1 660 214" fill="none" stroke="var(--logo-accent-hi)" stroke-width="8" opacity="0.64"/>
<path d="M660 19 A 111 111 0 1 1 660 241" fill="none" stroke="var(--logo-accent-hi)" stroke-width="8" opacity="0.46"/>

<polyline points="540.00,130.00 540.30,130.17 540.60,130.35 540.90,130.53 541.20,130.71 541.50,130.89 541.80,131.07 542.10,131.26 542.40,131.45 542.70,131.64 543.00,131.83 543.30,132.02 543.60,132.21 543.90,132.41 544.20,132.61 544.50,132.80 544.80,133.00 545.10,133.20 545.40,133.40 545.70,133.60 546.00,133.81 546.30,134.01 546.60,134.21 546.90,134.42 547.20,134.62 547.50,134.82 547.80,135.03 548.10,135.23 548.40,135.44 548.70,135.64 549.00,135.84 549.30,136.04 549.60,136.24 549.90,136.44 550.20,136.64 550.50,136.83 550.80,137.02 551.10,137.22 551.40,137.41 551.70,137.59 552.00,137.78 552.30,137.96 552.60,138.14 552.90,138.31 553.20,138.49 553.50,138.66 553.80,138.82 554.10,138.98 554.40,139.14 554.70,139.29 555.00,139.44 555.30,139.58 555.60,139.71 555.90,139.84 556.20,139.97 556.50,140.09 556.80,140.20 557.10,140.31 557.40,140.41 557.70,140.50 558.00,140.59 558.30,140.67 558.60,140.74 558.90,140.80 559.20,140.85 559.50,140.90 559.80,140.94 560.10,140.97 560.40,140.99 560.70,141.00 561.00,141.00 561.30,140.99 561.60,140.97 561.90,140.95 562.20,140.91 562.50,140.86 562.80,140.80 563.10,140.73 563.40,140.65 563.70,140.56 564.00,140.46 564.30,140.35 564.60,140.23 564.90,140.09 565.20,139.95 565.50,139.79 565.80,139.62 566.10,139.44 566.40,139.25 566.70,139.05 567.00,138.84 567.30,138.61 567.60,138.38 567.90,138.13 568.20,137.87 568.50,137.60 568.80,137.33 569.10,137.04 569.40,136.74 569.70,136.43 570.00,136.11 570.30,135.78 570.60,135.45 570.90,135.10 571.20,134.75 571.50,134.38 571.80,134.01 572.10,133.64 572.40,133.25 572.70,132.86 573.00,132.46 573.30,132.06 573.60,131.65 573.90,131.24 574.20,130.82 574.50,130.40 574.80,129.98 575.10,129.56 575.40,129.13 575.70,128.71 576.00,128.28 576.30,127.85 576.60,127.43 576.90,127.00 577.20,126.58 577.50,126.17 577.80,125.75 578.10,125.35 578.40,124.94 578.70,124.55 579.00,124.16 579.30,123.78 579.60,123.41 579.90,123.05 580.20,122.70 580.50,122.36 580.80,122.03 581.10,121.71 581.40,121.41 581.70,121.13 582.00,120.85 582.30,120.60 582.60,120.36 582.90,120.14 583.20,119.93 583.50,119.75 583.80,119.58 584.10,119.43 584.40,119.31 584.70,119.20 585.00,119.12 585.30,119.06 585.60,119.02 585.90,119.00 586.20,119.01 586.50,119.04 586.80,119.09 587.10,119.17 587.40,119.27 587.70,119.39 588.00,119.54 588.30,119.71 588.60,119.91 588.90,120.13 589.20,120.37 589.50,120.64 589.80,120.92 590.10,121.24 590.40,121.57 590.70,121.92 591.00,122.30 591.30,122.69 591.60,123.11 591.90,123.54 592.20,123.99 592.50,124.46 592.80,124.94 593.10,125.44 593.40,125.95 593.70,126.48 594.00,127.01 594.30,127.56 594.60,128.11 594.90,128.67 595.20,129.24 595.50,129.81 595.80,130.38 596.10,130.96 596.40,131.53 596.70,132.10 597.00,132.67 597.30,133.24 597.60,133.79 597.90,134.34 598.20,134.87 598.50,135.40 598.80,135.91 599.10,136.40 599.40,136.88 599.70,137.34 600.00,137.78 600.30,138.19 600.60,138.59 600.90,138.96 601.20,139.30 601.50,139.61 601.80,139.90 602.10,140.15 602.40,140.37 602.70,140.56 603.00,140.72 603.30,140.84 603.60,140.93 603.90,140.98 604.20,141.00 604.50,140.98 604.80,140.92 605.10,140.83 605.40,140.70 605.70,140.53 606.00,140.32 606.30,140.08 606.60,139.80 606.90,139.49 607.20,139.14 607.50,138.75 607.80,138.34 608.10,137.89 608.40,137.42 608.70,136.91 609.00,136.38 609.30,135.82 609.60,135.24 609.90,134.64 610.20,134.01 610.50,133.37 610.80,132.72 611.10,132.05 611.40,131.37 611.70,130.69 612.00,130.00 612.30,129.31 612.60,128.62 612.90,127.93 613.20,127.25 613.50,126.58 613.80,125.91 614.10,125.27 614.40,124.64 614.70,124.03 615.00,123.45 615.30,122.89 615.60,122.36 615.90,121.86 616.20,121.39 616.50,120.96 616.80,120.57 617.10,120.21 617.40,119.90 617.70,119.64 618.00,119.41 618.30,119.24 618.60,119.11 618.90,119.03 619.20,119.00 619.50,119.02 619.80,119.09 620.10,119.21 620.40,119.39 620.70,119.61 621.00,119.88 621.30,120.20 621.60,120.57 621.90,120.98 622.20,121.44 622.50,121.94 622.80,122.48 623.10,123.06 623.40,123.68 623.70,124.33 624.00,125.01 624.30,125.71 624.60,126.44 624.90,127.19 625.20,127.96 625.50,128.73 625.80,129.52 626.10,130.31 626.40,131.10 626.70,131.89 627.00,132.67 627.30,133.44 627.60,134.19 627.90,134.93 628.20,135.63 628.50,136.31 628.80,136.96 629.10,137.57 629.40,138.14 629.70,138.67 630.00,139.15 630.30,139.58 630.60,139.95 630.90,140.28 631.20,140.54 631.50,140.75 631.80,140.90 632.10,140.98 632.40,141.00 632.70,140.96 633.00,140.85 633.30,140.68 633.60,140.44 633.90,140.14 634.20,139.78 634.50,139.36 634.80,138.89 635.10,138.36 635.40,137.78 635.70,137.14 636.00,136.47 636.30,135.75 636.60,134.99 636.90,134.20 637.20,133.38 637.50,132.54 637.80,131.68 638.10,130.81 638.40,129.93 638.70,129.05 639.00,128.17 639.30,127.31 639.60,126.45 639.90,125.62 640.20,124.82 640.50,124.05 640.80,123.31 641.10,122.62 641.40,121.98 641.70,121.39 642.00,120.85 642.30,120.38 642.60,119.97 642.90,119.63 643.20,119.36 643.50,119.17 643.80,119.05 644.10,119.00 644.40,119.03 644.70,119.14 645.00,119.33 645.30,119.59 645.60,119.93 645.90,120.34 646.20,120.83 646.50,121.38 646.80,121.99 647.10,122.67 647.40,123.40 647.70,124.18 648.00,125.01 648.30,125.87 648.60,126.77 648.90,127.69 649.20,128.64 649.50,129.60 649.80,130.56 650.10,131.52 650.40,132.47 650.70,133.40 651.00,134.31 651.30,135.19 651.60,136.02 651.90,136.82 652.20,137.56 652.50,138.24 652.80,138.86 653.10,139.41 653.40,139.88 653.70,140.27 654.00,140.59 654.30,140.81 654.60,140.95 654.90,141.00 655.20,140.96 655.50,140.82 655.80,140.60 656.10,140.29 656.40,139.89 656.70,139.40 657.00,138.84 657.30,138.19 657.60,137.48 657.90,136.70 658.20,135.86 658.50,134.97 658.80,134.03 659.10,133.06 659.40,132.06 659.70,131.03 660.00,130.00" fill="none" stroke="var(--logo-muted)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" opacity="1.0"/>
<circle cx="540" cy="130" r="13" fill="var(--logo-accent)"/>
<circle cx="660" cy="130" r="13" fill="var(--logo-accent-hi)"/>
<text x="426.20" y="161.68" font-family="Aldrich, monospace" font-size="88" text-anchor="end" dominant-baseline="alphabetic" font-weight="700" letter-spacing="4.4" fill="var(--logo-accent)">CORE</text><text x="773.80" y="161.68" font-family="Aldrich, monospace" font-size="88" text-anchor="start" dominant-baseline="alphabetic" font-weight="700" letter-spacing="4.4" fill="var(--logo-accent-hi)">SCOPE</text><text x="604.00" y="279.20" font-family="Aldrich, monospace" font-size="20" text-anchor="middle" dominant-baseline="alphabetic" font-weight="500" letter-spacing="8" fill="var(--logo-muted)">MESH ANALYZER</text></svg>
        <h1>${hasNodes ? 'My Mesh' : escapeHtml(heroTitle(homeCfg))}</h1>
        <p>${hasNodes ? 'Your nodes at a glance. Add more by searching below.' : escapeHtml(heroSubtitle(homeCfg))}</p>
        <div class="home-search-wrap">
          <input type="text" id="homeSearch" placeholder="Search by node name or public key…" autocomplete="off" aria-label="Search nodes" role="combobox" aria-expanded="false" aria-owns="homeSuggest" aria-autocomplete="list" aria-activedescendant="">
          <div class="home-suggest" id="homeSuggest" role="listbox"></div>
        </div>
        <div class="home-account" id="homeAccount"></div>
        <div class="home-area-slot" id="homeAreaSlot"></div>
      </section>

      <section class="my-mesh-overview" id="myMeshOverview" aria-label="My Mesh overview" hidden></section>
      <section class="my-mesh-map" id="myMeshMap" aria-label="Map of my nodes" hidden></section>
      ${hasNodes ? '<div class="my-nodes-grid" id="myNodesGrid"><div class="my-nodes-loading">Loading your nodes…</div></div>' : '<div class="my-nodes-grid" id="myNodesGrid"></div>'}
      <div class="my-mesh-list" id="myMeshList" hidden></div>
      <dialog class="mnc-observers-dialog" id="homeObserversDialog" aria-labelledby="homeObserversTitle">
        <div class="mnc-dialog-header"><h2 id="homeObserversTitle"></h2><button type="button" class="mnc-dialog-close" aria-label="Close observer list">Close</button></div>
        <ul class="mnc-dialog-list"></ul>
      </dialog>

      ${!hasNodes ? `
        <div class="onboarding-prompt">
          <div class="onboard-icon" aria-hidden="true"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg></div>
          <h2>Claim your first node</h2>
          <p>Search for your node above, or paste your public key. Once claimed, you'll see live status, signal quality, and who's hearing you.</p>
        </div>
      ` : ''}

      <div class="home-detail-area">
        <div class="home-health" id="homeHealth"></div>
        <div class="home-journey" id="homeJourney"></div>
      </div>

      <div class="home-stats" id="homeStats"></div>

      <section class="home-gap-card" id="homeGapCard" aria-label="Missing observers and repeaters" hidden></section>

      ${exp ? '' : shownChecklist}

      <section class="home-footer">
        <div class="home-footer-links">
          ${shownFooterLinks}
        </div>
        <div class="home-level-toggle">
          <small>${exp ? 'Want setup guides? ' : 'Already know MeshCore? '}
          <a href="#" id="toggleLevel" style="color:var(--link-color)">${exp ? 'Show new user tips' : 'Hide guides'}</a></small>
        </div>
      </section>
    `;
    syncHeroBrand(container.querySelector('.home-hero'));

    document.getElementById('toggleLevel')?.addEventListener('click', (e) => {
      e.preventDefault();
      setLevel(exp ? 'new' : 'experienced');
      renderHome(container);
    });

    setupSearch(container);
    mountArea(document.getElementById('homeAreaSlot'));
    loadStats();
    // #1034 M3: the recruiting card (hidden unless DAGI and gap links are on).
    if (window.HomeGapCard) window.HomeGapCard.mount(document.getElementById('homeGapCard'));
    if (hasNodes) loadMyNodes();
    // #1018 M1: the sign-in entry, and a re-render once the account's list
    // arrives (or changes from another page's add/remove).
    if (window.Account) Account.mountEntry(document.getElementById('homeAccount'));
    if (_myNodesUnsub) _myNodesUnsub();
    _myNodesUnsub = MyNodes.onChange(function () {
      if (document.getElementById('myNodesGrid')) loadMyNodes();
      // #1670: at most 10 search results.
      document.querySelectorAll('#homeSuggest .suggest-claim').forEach(paintClaim);
      document.querySelectorAll('#homeHealth .health-claim').forEach(paintHealthClaim);
      if (healthClaimWait && isMyNode(healthClaimWait.key)) {
        const w = healthClaimWait;
        healthClaimWait = null;
        w.done();
      }
    });

    wireChecklist(container);
  }

  function setupSearch(container) {
    const input = document.getElementById('homeSearch');
    const suggest = document.getElementById('homeSuggest');
    if (!input || !suggest) return;

    input.addEventListener('input', () => {
      clearTimeout(searchTimeout);
      const q = input.value.trim();
      if (!q) { suggest.classList.remove('open'); input.setAttribute('aria-expanded', 'false'); input.setAttribute('aria-activedescendant', ''); return; }
      searchTimeout = setTimeout(async () => {
        try {
          const data = await api('/nodes/search?q=' + encodeURIComponent(q), { ttl: CLIENT_TTL.nodeSearch });
          const nodes = data.nodes || [];
          if (!nodes.length) {
            suggest.innerHTML = '<div class="suggest-empty">No nodes found</div>';
          } else {
            suggest.innerHTML = nodes.slice(0, 10).map((n, idx) => {
              const claimed = isMyNode(n.public_key);
              return `<div class="suggest-item" role="option" id="suggest-${idx}" data-key="${n.public_key}" data-name="${escapeAttr(n.name || '')}">
                <div class="suggest-main">
                  <span class="suggest-name">${escapeHtml(n.name || 'Unknown')}</span>
                  <small class="suggest-key">${truncate(n.public_key, 16)}</small>
                </div>
                <div class="suggest-actions">
                  <span class="suggest-role badge-${n.role || 'unknown'}">${n.role || '?'}</span>
                  <button class="suggest-claim ${claimed ? 'claimed' : ''}" data-key="${n.public_key}" data-name="${escapeAttr(n.name || '')}" title="${claimed ? 'Remove from My Mesh' : 'Add to My Mesh'}">
                    ${claimed ? CLAIMED_HTML : '+ Claim'}
                  </button>
                </div>
              </div>`;
            }).join('');
          }
          suggest.classList.add('open');
          input.setAttribute('aria-expanded', 'true');
          input.setAttribute('aria-activedescendant', '');

          // Claim buttons
          suggest.querySelectorAll('.suggest-claim').forEach(btn => {
            btn.addEventListener('click', (e) => {
              e.stopPropagation();
              const pk = btn.dataset.key;
              const nm = btn.dataset.name;
              // MyNodes.onChange re-renders the grid (#1018 M1).
              if (isMyNode(pk)) removeMyNode(pk);
              else if (addMyNode(pk, nm) === false) { btn.textContent = 'List full'; return; }
              paintClaim(btn);
            });
          });
        } catch { suggest.classList.remove('open'); input.setAttribute('aria-expanded', 'false'); }
      }, 200);
    });

    suggest.addEventListener('click', (e) => {
      const item = e.target.closest('.suggest-item');
      if (!item || !item.dataset.key || e.target.closest('.suggest-claim')) return;
      suggest.classList.remove('open');
      input.setAttribute('aria-expanded', 'false');
      input.value = '';
      loadHealth(item.dataset.key);
    });

    // Use AbortController so re-calling setupSearch won't stack listeners
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    document.addEventListener('click', handleOutsideClick, { signal: searchAbort.signal });
  }

  function handleOutsideClick(e) {
    const suggest = document.getElementById('homeSuggest');
    const input = document.getElementById('homeSearch');
    if (suggest && !e.target.closest('.home-search-wrap')) {
      suggest.classList.remove('open');
      if (input) { input.setAttribute('aria-expanded', 'false'); input.setAttribute('aria-activedescendant', ''); }
    }
  }

  function destroy() {
    clearTimeout(searchTimeout);
    if (window.HomeGapCard) window.HomeGapCard.stop();
    if (searchAbort) { searchAbort.abort(); searchAbort = null; }
    if (miniMap) { miniMap.remove(); miniMap = null; }
    const observersDialog = document.getElementById('homeObserversDialog');
    if (observersDialog?.open) observersDialog.close();
    if (_themeRefreshHandler) { window.removeEventListener('theme-refresh', _themeRefreshHandler); window.removeEventListener('home-config-changed', _themeRefreshHandler); _themeRefreshHandler = null; }
    if (_brandHandler) { window.removeEventListener('theme-changed', _brandHandler); window.removeEventListener('customizer-init-done', _brandHandler); _brandHandler = null; }
    if (_myNodesUnsub) { _myNodesUnsub(); _myNodesUnsub = null; }
    // #1303: drop the overview bound to this page's grid and any render
    // still waiting on its requests.
    overview = null;
    overviewGrid = null;
    lastMyMeshInput = null;
    shownMyMeshSig = '';
    shownMyMeshSettings = null;
    // #1303 M4: the map panel's Leaflet map and its theme watch go with it.
    if (mapPanel) { mapPanel.destroy(); mapPanel = null; }
    unwatchWide();
    myNodesRenderId++;
    clearTimeout(pendingTimer);
    pendingTimer = null;
    areaGen++;
    lookupSeq++;
    chooserGen++;
    chooserPending = false;
    clearTimeout(areaShareTimer);
    areaShareTimer = null;
  }

  // ==================== FIND YOUR AREA (#1039 M1) ====================
  // One GET /api/analytics/dagi-area per lookup (a slot lookup in the
  // background pass, ~2 KB), cached by the api helper for AREA_TTL_MS so a
  // Home re-render (the level toggle, a My Mesh change) asks nothing again.
  // /api/config/dagi (29 KB, once per page session, shared with the DAGI
  // filter) is fetched on the first focus or keystroke, or for a
  // #/home?postnr= link; never on a plain Home or chooser render. The block
  // is shown only when /api/config/client says DAGI is on. Everything is
  // built with createElement and textContent: no area name, code or node
  // name reaches an HTML sink.
  const AREA_TTL_MS = 60000;
  const AREA_SHARE_FEEDBACK_MS = 1500;

  function areaEl(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = plainName(text); // #1751: names in the area card
    return n;
  }

  // A Phosphor sprite icon; the href is a literal per call site.
  function areaIcon(use) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.appendChild(use);
    return svg;
  }
  function areaUse() { return document.createElementNS('http://www.w3.org/2000/svg', 'use'); }
  function mapPinIcon() { const u = areaUse(); u.setAttribute('href', '/icons/phosphor-sprite.svg#ph-map-pin'); return areaIcon(u); }
  function shareIcon() { const u = areaUse(); u.setAttribute('href', '/icons/phosphor-sprite.svg#ph-share-network'); return areaIcon(u); }

  function buildAreaBlock() {
    const section = areaEl('section', 'home-area');
    section.id = 'homeArea';
    section.setAttribute('aria-labelledby', 'homeAreaTitle');
    const h2 = areaEl('h2', 'home-area-heading');
    h2.id = 'homeAreaTitle';
    h2.appendChild(mapPinIcon());
    h2.appendChild(document.createTextNode(' ' + HomeArea.TEXT.heading));
    section.appendChild(h2);
    const form = areaEl('form', 'home-area-form');
    form.noValidate = true;
    form.setAttribute('role', 'search');
    const label = areaEl('label', 'home-area-label', HomeArea.TEXT.label);
    label.htmlFor = 'homeAreaInput';
    form.appendChild(label);
    const row = areaEl('div', 'home-area-row');
    const input = areaEl('input', 'home-area-input');
    input.id = 'homeAreaInput';
    input.type = 'text';
    // #1326 M2: a postnummer or a kommune/town name, so a text keyboard;
    // no browser autofill or spellcheck over the pick list.
    input.inputMode = 'text';
    input.setAttribute('inputmode', 'text');
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('autocapitalize', 'words');
    input.setAttribute('enterkeyhint', 'search');
    input.maxLength = HomeArea.MAX_LENGTH;
    input.placeholder = HomeArea.TEXT.placeholder;
    input.setAttribute('aria-describedby', 'homeAreaHint');
    const find = areaEl('button', 'home-area-find', HomeArea.TEXT.find);
    find.type = 'submit';
    row.appendChild(input);
    row.appendChild(find);
    form.appendChild(row);
    const hint = areaEl('p', 'home-area-hint');
    hint.id = 'homeAreaHint';
    hint.setAttribute('aria-live', 'polite');
    form.appendChild(hint);
    section.appendChild(form);
    // #1326 M2: the pick list for a name with two or more matches, right
    // under the field (above a phone keyboard), labelled by the hint.
    const choices = areaEl('ul', 'home-area-choices');
    choices.id = 'homeAreaChoices';
    choices.setAttribute('aria-labelledby', 'homeAreaHint');
    choices.hidden = true;
    section.appendChild(choices);
    const card = areaEl('div', 'home-area-card');
    card.id = 'homeAreaCard';
    card.hidden = true;
    section.appendChild(card);
    return { section, form, input, find, hint, choices, card };
  }

  function clearChoices(ui) {
    ui.choices.hidden = true;
    ui.choices.textContent = '';
  }

  // The pick list: one button per area (a kommune or a postnummer), then
  // "N more: type more letters". A tap looks that one area up; nothing is
  // requested before it.
  function renderChoices(ui, gen, r) {
    clearChoices(ui);
    r.choices.forEach((c) => {
      const li = areaEl('li', '');
      const b = areaEl('button', 'home-area-choice');
      b.type = 'button';
      b.dataset.param = c.param;
      b.dataset.code = c.code;
      b.appendChild(areaEl('span', 'home-area-choice-name', c.label));
      b.appendChild(areaEl('span', 'home-area-choice-kind', c.kind));
      b.addEventListener('click', () => runSelLookup(ui, gen, c, true));
      li.appendChild(b);
      ui.choices.appendChild(li);
    });
    if (r.more) ui.choices.appendChild(areaEl('li', 'home-area-choices-more', HomeArea.moreText(r.more)));
    ui.choices.hidden = false;
    // A phone keyboard covers about the lower half (#1326 M1): when the
    // list would end under it, the field moves up under the top bar, so
    // the list starts right below it.
    if (ui.choices.getBoundingClientRect().bottom > window.innerHeight / 2 && typeof ui.form.scrollIntoView === 'function') {
      ui.form.scrollIntoView({ block: 'start' });
    }
  }

  function areaHint(ui, text, isError) {
    ui.hint.textContent = text || '';
    ui.hint.classList.toggle('home-area-error', !!isError);
    if (isError) ui.input.setAttribute('aria-invalid', 'true');
    else ui.input.removeAttribute('aria-invalid');
  }

  // The lookup in the URL only (never in localStorage), with replaceState.
  function writeAreaHash(sel) {
    const hash = String(location.hash || '');
    if (hash.indexOf('#/home') !== 0) return;
    const next = HomeArea.hashWith(hash, sel);
    if (next === hash) return;
    try { history.replaceState(history.state, '', next); } catch { /* Safari throttles replaceState */ }
  }

  const areaDeps = {
    ready: () => DagiFilter.enabled(),
    entryFor: (sel) => DagiFilter.entryFor(sel),
    findByName: (q, layers) => DagiFilter.findByName(q, layers),
    fetchArea: (code, param) => api(HomeArea.requestPath(code, param), { ttl: AREA_TTL_MS }),
    // #1326 M5: the area's channels, the Channels page's ?area= request,
    // only while the client config says the server has suggestions; off,
    // nothing is requested and the card is as before. The card waits for
    // it at most HomeArea.CHANNELS_GRACE_MS after the area answer, so a 503
    // fails at once (the card shows without the list) instead of riding out
    // the warm-up retries of up to a minute. No list unless the answer says
    // the meshguide file is loaded (areaGroups).
    channels: (area) => (window.MC_CHANNEL_SUGGESTIONS === true && window.ChannelSuggestions
      ? api(ChannelSuggestions.areaPath(area), { ttl: AREA_TTL_MS, retry503: false })
        .then(ChannelSuggestions.areaGroups)
      : null),
    links: () => DagiFilter.gapLinks(),
    // The Areas tab's URL check (analytics-dagi-areas.js loads after this
    // file, so it is read at call time).
    safeLink: (u) => (window.AnalyticsDagiAreas ? AnalyticsDagiAreas.safeLink(u) : ''),
  };

  function mountArea(slot) {
    if (!slot || !window.HomeArea || !window.DagiFilter) return;
    const sel = HomeArea.hashSel(location.hash);
    const gen = ++areaGen;
    Promise.resolve(window.MeshConfigReady).then(() => {
      if (gen !== areaGen || !slot.isConnected || window.MC_DAGI !== true) return;
      const ui = buildAreaBlock();
      slot.appendChild(ui.section);
      wireArea(ui, gen);
      // A #/home?postnr= link is a postnummer code only (a name in it is
      // invalid); #1326 M2: #/home?findKommune= gets the name once known.
      if (sel) runSelLookup(ui, gen, sel, false);
    });
  }

  function wireArea(ui, gen) {
    let warmed = false;
    const warm = () => {
      if (warmed) return;
      warmed = true;
      // The config, once per page session: then the name preview works.
      DagiFilter.enabled().then(() => { if (gen === areaGen) updateAreaPreview(ui); });
    };
    ui.input.addEventListener('focus', warm);
    // A pick list belongs to the text it was made for: editing drops it.
    ui.input.addEventListener('input', () => { warm(); clearChoices(ui); updateAreaPreview(ui); });
    ui.form.addEventListener('submit', (e) => {
      e.preventDefault();
      runAreaLookup(ui, gen, ui.input.value, true);
    });
  }

  function updateAreaPreview(ui) {
    const p = HomeArea.parse(ui.input.value);
    if (p.state === 'invalid') { areaHint(ui, HomeArea.message(p), true); return; }
    if (p.state === 'short') { areaHint(ui, HomeArea.message(p), false); return; }
    if (p.state === 'empty') { areaHint(ui, '', false); return; }
    areaHint(ui, HomeArea.preview(p.code, areaDeps.entryFor, areaDeps.findByName), false);
  }

  function runAreaLookup(ui, gen, raw, scroll) {
    const seq = ++lookupSeq;
    const p = HomeArea.parse(raw);
    if (p.state === 'ok') {
      areaHint(ui, HomeArea.lookingUp(p.code), false);
      // In the hash at once, so a re-render (the level toggle) during the
      // request mounts the same lookup again; an unknown code leaves it below.
      writeAreaHash(p.code);
    }
    showAreaResult(ui, gen, seq, HomeArea.lookup(raw, areaDeps), scroll);
  }

  // #1326 M2: one area by {param, code}: a pick, a related postnummer or a
  // #/home?findKommune= link.
  function runSelLookup(ui, gen, sel, scroll) {
    const seq = ++lookupSeq;
    clearChoices(ui);
    if (sel.param === 'postnr') ui.input.value = sel.code;
    const r0 = HomeArea.resolveSel(sel, areaDeps.entryFor);
    areaHint(ui, HomeArea.lookingUp(r0.ok ? r0 : sel), false);
    writeAreaHash(sel.param === 'postnr' ? sel.code : sel);
    showAreaResult(ui, gen, seq, HomeArea.lookupSel(sel, areaDeps), scroll);
  }

  function showAreaResult(ui, gen, seq, pending, scroll) {
    pending.then((r) => {
      if (seq !== lookupSeq || gen !== areaGen || !ui.section.isConnected) return;
      if (!r.ok) {
        ui.card.hidden = true;
        ui.card.textContent = '';
        if (r.state === 'choices') {
          // A pick list is not an error; the hint names it.
          areaHint(ui, r.message, false);
          renderChoices(ui, gen, r);
          writeAreaHash('');
          return;
        }
        clearChoices(ui);
        areaHint(ui, r.message, true);
        // An unchecked or unknown code leaves the link; a failed request
        // keeps it, so a reload tries again.
        if (r.state !== 'error') writeAreaHash('');
        return;
      }
      clearChoices(ui);
      const res = r.resolved;
      writeAreaHash(res.param === 'kommune' ? { param: 'kommune', code: res.code } : res.typed);
      if (res.param === 'kommune') ui.input.value = res.name;
      // The polite hint announces the result to screen readers.
      areaHint(ui, HomeArea.showing(r.view.title), false);
      renderAreaCard(ui, r, gen);
      if (scroll && typeof ui.card.scrollIntoView === 'function') ui.card.scrollIntoView({ block: 'start' });
    });
  }

  // The channels saved in this browser (channel-decrypt.js), for "Added".
  function savedChannelNames() {
    try { return new Set(Object.keys(ChannelDecrypt.getStoredKeys() || {})); } catch { return new Set(); }
  }

  function renderAreaCard(ui, r, gen) {
    const v = r.view;
    const card = ui.card;
    card.textContent = '';
    const head = areaEl('div', 'home-area-head');
    head.appendChild(areaEl('h3', 'home-area-title', v.title));
    head.appendChild(areaEl('p', 'home-area-meta', [v.population, v.window].filter(Boolean).join(' · ')));
    card.appendChild(head);

    // #1326 M2 (owner decision 3): a kommune card offers its same-named
    // postnumre; a tap looks that postnummer up in place.
    if (v.related.length) {
      const rel = areaEl('nav', 'home-area-related');
      rel.setAttribute('aria-labelledby', 'homeAreaRelatedTitle');
      const rt = areaEl('span', 'home-area-related-title', v.relatedTitle);
      rt.id = 'homeAreaRelatedTitle';
      rel.appendChild(rt);
      v.related.forEach((c) => {
        const a = areaEl('a', 'home-area-chip home-area-related-link', c.label);
        a.href = c.href;
        a.dataset.code = c.code;
        a.addEventListener('click', (e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
          e.preventDefault();
          runSelLookup(ui, gen, { param: 'postnr', code: c.code }, true);
        });
        rel.appendChild(a);
      });
      card.appendChild(rel);
    }

    const stats = areaEl('dl', 'home-area-stats');
    v.stats.forEach((s) => {
      const box = areaEl('div', 'home-area-stat');
      box.dataset.stat = s.key;
      box.appendChild(areaEl('dt', '', s.label));
      box.appendChild(areaEl('dd', '', s.value));
      stats.appendChild(box);
    });
    card.appendChild(stats);

    if (v.nearest) card.appendChild(areaEl('p', 'home-area-nearest', v.nearest));

    // #1782: ranked by packets another repeater passed on; before the
    // first traffic count the box says so instead of a list.
    if (v.repeaters.length || v.repeatersPending) {
      const box = areaEl('div', 'home-area-repeaters');
      box.appendChild(areaEl('h4', '', HomeArea.TEXT.busiestTitle));
      box.appendChild(areaEl('p', 'home-area-repeaters-note', HomeArea.TEXT.busiestNote));
      if (v.repeaters.length) {
        const ol = areaEl('ol', '');
        v.repeaters.forEach((b) => {
          const li = areaEl('li', '');
          const a = areaEl('a', 'home-area-repeater', b.name);
          a.href = b.href;
          li.appendChild(a);
          li.appendChild(areaEl('span', 'home-area-relayed', b.count));
          ol.appendChild(li);
        });
        box.appendChild(ol);
      } else {
        box.appendChild(areaEl('p', 'home-area-repeaters-note', v.repeatersPending));
      }
      card.appendChild(box);
    }

    if (v.gaps.length) {
      const ul = areaEl('ul', 'home-area-gaps');
      v.gaps.forEach((g) => {
        const li = areaEl('li', '', g.text);
        li.dataset.gap = g.key;
        if (g.link) {
          li.appendChild(document.createTextNode(' · '));
          const a = areaEl('a', 'home-area-gap-link', g.link.text);
          a.href = g.link.href;
          if (g.link.external) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
          li.appendChild(a);
        }
        ul.appendChild(li);
      });
      card.appendChild(ul);
    }

    const hidden = DagiFilter.hiddenShort(v.unpositioned);
    if (hidden) {
      const p = areaEl('p', 'home-area-unpositioned', hidden);
      p.title = DagiFilter.hiddenNotice(v.unpositioned);
      card.appendChild(p);
    }

    // #1326 M5: the area's channels, with "+ Add" to the Channels page.
    if (v.channels && window.ChannelSuggestions) {
      card.appendChild(ChannelSuggestions.buildAreaList(document, Object.assign({
        titleId: 'homeAreaChannelsTitle', added: savedChannelNames(), formatAgo: timeAgo,
      }, v.channels)));
    }

    const nav = areaEl('nav', 'home-area-links');
    nav.setAttribute('aria-label', 'Explore ' + v.title);
    HomeArea.links(v.code, v.param).forEach((l) => {
      const a = areaEl('a', 'home-area-chip', l.label);
      a.href = l.href;
      a.dataset.link = l.key;
      nav.appendChild(a);
    });
    const checklist = document.querySelector('.home-checklist');
    if (checklist) {
      const b = areaEl('button', 'home-area-chip', 'Getting started');
      b.type = 'button';
      b.dataset.link = 'start';
      b.addEventListener('click', () => {
        const target = document.querySelector('.home-checklist');
        if (target) target.scrollIntoView({ block: 'start' });
      });
      nav.appendChild(b);
    }
    const share = areaEl('button', 'home-area-chip home-area-share');
    share.type = 'button';
    share.dataset.link = 'share';
    share.appendChild(shareIcon());
    share.appendChild(document.createTextNode(' Share'));
    const status = areaEl('span', 'home-area-share-status');
    status.setAttribute('role', 'status');
    share.addEventListener('click', () => {
      if (!window.AreaShare) return;
      DagiFilter.shareOrCopy(window.AreaShare.copyURL(HomeArea.shareSel(v.code, v.param)), v.title, () => {
        if (!status.isConnected) return;
        status.textContent = 'Link copied';
        clearTimeout(areaShareTimer);
        areaShareTimer = setTimeout(() => { areaShareTimer = null; status.textContent = ''; }, AREA_SHARE_FEEDBACK_MS);
      });
    });
    nav.appendChild(share);
    card.appendChild(nav);
    card.appendChild(status);

    const credit = DagiFilter.creditElement();
    if (credit) card.appendChild(credit);
    else if (v.credit) card.appendChild(areaEl('p', 'dagi-credit', v.credit));
    if (v.populationSource && window.AnalyticsDagiAreas) {
      const pc = AnalyticsDagiAreas.popCredit(document, v.populationSource);
      if (pc) card.appendChild(pc);
    }
    card.hidden = false;
  }

  // ==================== MY NODES DASHBOARD (#1303 M2) ====================
  // One render asks for every node at once, so it makes four requests for
  // any N up to accounts.maxMyNodes (200), where it made N + 3 before
  // (five when a node is a ≈ observer, see below):
  //   1. POST /api/my-mesh/summary with all My nodes keys (cached per key
  //      set for CLIENT_TTL.nodeHealth; WS traffic drops it early);
  //   2. /observers, the cached observer index (#262);
  //   3. one bulk clock-skew for the observer scores, only when a node is an
  //      observer (#1183 M3);
  //   4. /stats (loadStats).
  // 5. The ≈ observers' "Placed from" rows add one bulk request (through a
  //    60 s cache) only when a node is a ≈ observer (#1197 M4).
  // A key the server would refuse, past accounts.maxMyNodes (413) or not a
  // 64-hex pubkey (400), is left out of the POST and drawn as its own
  // failed card, so it cannot fail every other card (review F2). "Show more" and the List row markers ask
  // nothing; Full health and "View all" observers ask for one node's health
  // after a tap. my-mesh-overview.js draws it all as DOM, reusing each card
  // whose inputs did not change.
  let overview = null;       // MyMeshOverview view bound to the current grid
  let overviewGrid = null;
  let shownObserverIndex = null;
  // #1076: the cards whose advert settings check the user opened. It
  // outlives the overview view, so a Home re-render (the level toggle) does
  // not close them. Keys are My Mesh pubkeys: bounded by the list.
  const openRecAdverts = new Set();
  // #1303 Q7: the server answers advertIntervals pending once its cold-scan
  // budget per request is spent; ask again (bypassing the cache) this long
  // after a render that had any. Each retry fills up to the next budget.
  // At most PENDING_RETRIES in a row (200 keys / 24 scans is 9 requests).
  const PENDING_RETRY_MS = 5000;
  const PENDING_RETRIES = 10;
  let pendingTimer = null;
  let pendingRetries = 0;
  // The observer scores of the last render, by observer id (bounded by the
  // observers). A new render starts from them, so a score item and a
  // node's score do not vanish and come back while this render's bulk
  // clock-skew answer is on its way: an unchanged node keeps its attention
  // item and its List row (PR #1332 review F1/N2). The cards' Score rows
  // still wait for their own render's answer (setScores).
  let lastScores = null;

  function loadSummary(keys, bust) {
    if (!keys.length) return Promise.resolve({ nodes: [] });
    return api('/my-mesh/summary', { ttl: CLIENT_TTL.nodeHealth, bust: !!bust, post: { keys } });
  }

  // The server's accounts.maxMyNodes (GET /api/account/config, asked once
  // per page by account.js), or its default when that is not known. The
  // config is already in flight at boot; My Mesh waits for it at most
  // KEY_LIMIT_WAIT_MS, so a slow config cannot hold back the cards.
  const DEFAULT_MAX_MY_NODES = 200;
  const KEY_LIMIT_WAIT_MS = 1500;
  async function myNodesKeyLimit() {
    let max = 0;
    try {
      if (window.Account && typeof Account.maxMyNodes === 'function') {
        max = await Promise.race([Account.maxMyNodes(), new Promise((r) => setTimeout(() => r(0), KEY_LIMIT_WAIT_MS))]);
      }
    } catch { /* the default */ }
    return max > 0 ? max : DEFAULT_MAX_MY_NODES;
  }

  // decision 4 / Q4: every tier of the account's links counts as owned.
  function ownedLink(key) {
    return window.Account && typeof Account.linkFor === 'function' ? Account.linkFor(key) : null;
  }

  function overviewDeps() {
    return {
      viewState: MyMeshViewState, attention: MyMeshAttention, activity: MyMeshActivity,
      observers: MyMeshObservers, heardBy: HeardBy, recommended: RecommendedAdverts,
      position: window.ObserverPosition || null, scoreUI: window.ObserverScoreUI || null,
      trends: MyMeshTrends, parts: MyMeshOverview.parts,
      // #1303 M4: "Who hears me" and the card's shortcut chips (#920).
      reach: MyMeshReach, geo: GeoDistance,
      // #1303 M5: the completeness meter on owned cards (shared with #1306 M3).
      completeness: window.StationCompleteness || null,
      // #1780: the repeater badges' line on a card (one request per page load).
      badges: window.NodeBadges || null,
      tools: typeof window.nodeToolActions === 'function' && typeof window.mountConfigAction === 'function'
        ? { actions: window.nodeToolActions, mount: window.mountConfigAction } : null,
      timeAgo, truncate,
    };
  }

  // #1303 M3 / Q6: the List view needs a wide screen. One media-query
  // listener per Home page (removed in destroy), never a resize handler.
  let wideMql = null;
  let wideHandler = null;
  function isWide() {
    if (!wideMql && window.matchMedia) wideMql = window.matchMedia(MyMeshViewState.WIDE_QUERY);
    return !!(wideMql && wideMql.matches);
  }
  function watchWide(view) {
    unwatchWide();
    isWide();
    if (!wideMql) return;
    wideHandler = () => view.setWide(wideMql.matches);
    if (wideMql.addEventListener) wideMql.addEventListener('change', wideHandler);
    else if (wideMql.addListener) wideMql.addListener(wideHandler);
  }
  function unwatchWide() {
    if (wideMql && wideHandler) {
      if (wideMql.removeEventListener) wideMql.removeEventListener('change', wideHandler);
      else if (wideMql.removeListener) wideMql.removeListener(wideHandler);
    }
    wideHandler = null;
  }

  // #1303 M6: the viewer's My Mesh values (Customize → Display → My Mesh).
  // SITE_CONFIG wins once the customizer's boot pipeline has run; before
  // it (a cold Home can render first) the stored section applies, so a
  // customized default view or map is there from the first paint.
  function storedMyMesh() {
    try {
      const c = window._customizerV2;
      return c && typeof c.readOverrides === 'function' ? c.readOverrides().myMesh : null;
    } catch { return null; }
  }
  function myMeshSettings() { return MyMeshSettings.current(window.SITE_CONFIG, storedMyMesh()); }

  // #1303: the My Mesh keys in the URL (view, sort, node and, M4,
  // map), written with replaceState beside postnr=. M6: an omitted view= or
  // map= is the viewer's default, and only what differs from it is written.
  function myMeshState(settings) {
    return MyMeshViewState.fromHash(location.hash, MyNodes.keys(), MyMeshSettings.viewDefaults(settings || myMeshSettings()));
  }
  function writeMyMeshState(patch) {
    const hash = String(location.hash || '');
    if (hash.indexOf('#/home') !== 0) return;
    const settings = myMeshSettings();
    const next = MyMeshViewState.hashWith(hash, Object.assign(myMeshState(settings), patch), MyMeshSettings.viewDefaults(settings));
    if (next === hash) return;
    try { history.replaceState(history.state, '', next); } catch { /* Safari throttles replaceState */ }
  }

  function myMeshView(grid) {
    if (overview && overviewGrid === grid) return overview;
    overviewGrid = grid;
    const settings = myMeshSettings();
    const state = myMeshState(settings);
    shownMyMeshSig = MyMeshSettings.signature(settings);
    shownMyMeshSettings = settings;
    overview = MyMeshOverview.create({
      grid,
      overview: document.getElementById('myMeshOverview'),
      list: document.getElementById('myMeshList'),
      deps: overviewDeps(),
      view: state.view,
      sort: state.sort,
      find: state.find,
      node: state.node,
      hidden: MyMeshSettings.hiddenColumns(settings.trends),
      wide: isWide(),
      openRec: openRecAdverts,
      on: {
        // MyNodes.onChange re-renders, and the empty Home once the last
        // node is gone (#1033).
        remove: (key) => removeMyNode(key),
        open: (key) => loadHealth(key),
        action: myMeshAction,
        // #1303 M3: the List view's keys.
        view: (v) => writeMyMeshState({ view: v }),
        sort: (s) => writeMyMeshState({ sort: s }),
        find: (s) => writeMyMeshState({ find: s }),
        expand: (key) => writeMyMeshState({ node: key }),
      },
    });
    watchWide(overview);
    return overview;
  }

  // #1303 M4: the opt-in map panel above the cards, one per Home page. It
  // is made closed (or open for map=1) and makes no Leaflet map until it is
  // opened; its data is set on every render (MyMeshReach.mapData, O(N x 5)).
  let mapPanel = null;
  const COARSE_QUERY = '(pointer: coarse)';
  function myMeshMapPanel() {
    const host = document.getElementById('myMeshMap');
    if (!host) return null;
    if (mapPanel && host.firstChild) return mapPanel;
    if (mapPanel) mapPanel.destroy();
    mapPanel = MyMeshMap.create({
      host,
      open: myMeshState().map,
      deps: {
        L: window.L, geo: GeoDistance, themeWatch: window.ThemeWatch || null,
        applyTiles: (map) => (window._applyTilesToNodeMap ? window._applyTilesToNodeMap(map) : null),
        coarse: () => !!(window.matchMedia && window.matchMedia(COARSE_QUERY).matches),
      },
      on: { toggle: (open) => writeMyMeshState({ map: open }) },
    });
    return mapPanel;
  }

  // #772 / #1303 M4: the card's Copy short URL, with the node page's
  // "Copied!" feedback (text only, the button keeps its icon). #1770: the
  // card's role (data-role, from the summary) picks the /p?node= link as on
  // the node page; without one it is the plain link.
  function copyShortUrl(key, btn) {
    const text = btn.querySelector('.mnc-short-url-text');
    window.copyToClipboard(NodeShare.shortCopyURL(key, btn.getAttribute('data-role')), () => {
      if (!text) return;
      window.holdChipWidth(btn, 2000);
      text.textContent = 'Copied!';
      setTimeout(() => { text.textContent = 'Copy short URL'; }, 2000);
    });
  }

  function myMeshAction(action, key, btn) {
    if (action === 'node') window.location.hash = '#/nodes/' + encodeURIComponent(key);
    // #262: the MATCHED observer record's own id (observers rows are
    // upper-case, nodes rows lower-case, #1836), never the re-cased key.
    if (action === 'observer') {
      const href = MyMeshObservers.pageHref(MyMeshObservers.match(shownObserverIndex, key));
      if (href) window.location.hash = href;
    }
    if (action === 'health') loadHealth(key);
    if (action === 'packets') window.location.hash = '#/packets/' + key;
    if (action === 'observers') showObserversFor(btn, key);
    if (action === 'short-url') copyShortUrl(key, btn);
  }

  // The summary carries the top direct observers only; the full lists are
  // the node's health, fetched on the tap (the card cache's URL).
  async function showObserversFor(btn, key) {
    let heard = HeardBy.lists(null);
    try { heard = HeardBy.lists(await api(healthPath(key, true), { ttl: CLIENT_TTL.nodeHealth })); } catch { /* an empty list says so */ }
    if (btn.isConnected) showObservers(btn, heard);
  }

  async function loadMyNodes(opts) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
    if (!(opts && opts.bust)) pendingRetries = 0;
    const grid = document.getElementById('myNodesGrid');
    if (!grid) return;
    const myNodes = getMyNodes();

    // Update hero text dynamically
    const h1 = document.querySelector('.home-hero > h1');
    const heroP = document.querySelector('.home-hero > p');
    if (myNodes.length) {
      if (h1) h1.textContent = 'My Mesh';
      if (heroP) heroP.textContent = 'Your nodes at a glance. Add more by searching below.';
      syncHeroBrand(document.querySelector('.home-hero'));
      // Hide onboarding prompt
      const onboard = document.querySelector('.onboarding-prompt');
      if (onboard) onboard.style.display = 'none';
    }

    if (!myNodes.length) {
      // #1033: the last node was removed (here or on another page). Render the
      // empty Home again, so the configured hero title and subtitle and
      // "Claim your first node" come back without a reload. Skipped when the
      // page already shows that state (onboarding prompt present and shown).
      const onboard = document.querySelector('.onboarding-prompt');
      // #1303 M4: the open map panel goes with the cards (its map and theme
      // watch would otherwise live on, detached, until Home is left).
      if (mapPanel) { mapPanel.destroy(); mapPanel = null; }
      if (!onboard || onboard.style.display === 'none') { renderHome(grid.parentElement); return; }
      grid.replaceChildren();
      return;
    }

    const renderId = ++myNodesRenderId;
    const view = myMeshView(grid);
    const keyLimit = await myNodesKeyLimit();
    if (renderId !== myNodesRenderId || !grid.isConnected) return;
    const req = MyMeshOverview.requestKeys(myNodes, keyLimit);
    const [summary, observerIndex, recCfg] = await Promise.all([
      loadSummary(req.keys, opts && opts.bust).catch(() => null),
      loadObserverIndex(),
      // #1076: the recommended advert settings come with the client config.
      recommendedAdvertsConfig(),
    ]);
    if (renderId !== myNodesRenderId || !grid.isConnected) return;
    shownObserverIndex = observerIndex;
    const deps = overviewDeps();
    const input = { myNodes, summary, observerIndex, recCfg, linkFor: ownedLink, scores: lastScores, skipped: req.skipped, keyLimit,
      floors: MyMeshSettings.floors(myMeshSettings()) };
    lastMyMeshInput = input;
    const model = MyMeshOverview.buildModel(input, deps);
    // Load once at Home entry and let real data reloads (e.g. the saved
    // nodes changed) refresh an expired answer. A view-only redraw can
    // consume a fresh or pending answer without starting another request.
    if (deps.badges && model.entries.some(entry => entry.role === 'repeater')) deps.badges.load();
    view.render(model);
    // #1303 M4: the map panel's nodes, observers and lines, from the same
    // summary and observer index (no request; the map itself only draws
    // once it is opened).
    const panel = myMeshMapPanel();
    if (panel) panel.setData(MyMeshReach.mapData(model.cards.map(c => ({ key: c.key, name: c.model.name, s: c.model.s })), observerIndex, deps));
    if (summary && Array.isArray(summary.nodes) && summary.nodes.some(n => n && n.pending) && pendingRetries < PENDING_RETRIES) {
      pendingRetries++;
      pendingTimer = setTimeout(() => { if (renderId === myNodesRenderId) loadMyNodes({ bust: true }); }, PENDING_RETRY_MS);
    }

    // #1183 M3: ONE bulk clock-skew request scores every observer node (the
    // List's attention markers need them all, not only the drawn page); none when no
    // node is an observer. The cards say Loading… until it lands.
    const observers = myNodes.map(mn => MyMeshObservers.match(observerIndex, mn.pubkey)).filter(Boolean);
    MyMeshObservers.loadScores(api, observers).catch(() => new Map()).then(scores => {
      if (renderId !== myNodesRenderId || !grid.isConnected) return;
      view.setScores(scores);
      lastScores = scores;
      if (!observers.length) return;
      input.scores = scores;
      view.renderOverview(MyMeshOverview.buildModel(input, deps));
    });
    // #1197 M4: what each ≈ observer's position rests on (one bulk request
    // through the ≈ help's 60 s cache; none when no node is ≈).
    MyMeshObservers.loadPlacements(observers).catch(() => new Map()).then(sets => {
      if (renderId !== myNodesRenderId || !grid.isConnected) return;
      view.setPlacements(sets);
    });
  }

  // #1303 M6: the settings the shown My Mesh was drawn with, and the input
  // of its last render (summary, observer index, scores): a customizer
  // change redraws from these, without a request.
  let shownMyMeshSig = '';
  let shownMyMeshSettings = null;
  let lastMyMeshInput = null;

  /**
   * refreshMyMesh(): on theme-refresh (every customizer pipeline run, and
   * once at boot). Nothing happens unless the My Mesh values changed, and
   * then only the part that changed (MyMeshSettings.changes):
   *   - the floors: the strip and the List rows' markers are rebuilt from
   *     the last input (renderOverview; the cards do not read the floors).
   *     A trend-only or view-only change rebuilds nothing (PR #1349 N2);
   *   - the trend windows: the List columns, a class on the table;
   *   - the default view and map, only when those two changed: applied
   *     while the URL does not name them (myMeshState reads the URL over the
   *     new defaults), so the page and its link stay one state. A floor or
   *     trend change never touches the view or the map (PR review: a toggle
   *     whose URL write Safari throttled away would otherwise snap back).
   * A floor change is O(N) for N nodes, no request: buildModel runs on data
   * in memory. Any other change is O(1) plus the view or map switch.
   */
  function refreshMyMesh() {
    if (!overview || !overviewGrid || !overviewGrid.isConnected) return;
    const settings = myMeshSettings();
    const sig = MyMeshSettings.signature(settings);
    if (sig === shownMyMeshSig) return;
    const changed = MyMeshSettings.changes(shownMyMeshSettings, settings);
    shownMyMeshSig = sig;
    shownMyMeshSettings = settings;
    if (changed.trends) overview.setHidden(MyMeshSettings.hiddenColumns(settings.trends));
    if (changed.view) {
      const state = myMeshState(settings);
      overview.setView(state.view);
      if (mapPanel) mapPanel.setOpen(state.map);
    }
    if (changed.floors && lastMyMeshInput) {
      lastMyMeshInput.floors = MyMeshSettings.floors(settings);
      overview.renderOverview(MyMeshOverview.buildModel(lastMyMeshInput, overviewDeps()));
    }
  }

  // heard is HeardBy.lists(health): direct observers first, then the relay
  // ones, each marked so the list stays truthful about what was received.
  function showObservers(trigger, heard) {
    const dialog = document.getElementById('homeObserversDialog');
    if (!dialog) return;
    const cardName = trigger.closest('.my-node-card')?.querySelector('.mnc-name')?.textContent || 'Node';
    dialog.querySelector('#homeObserversTitle').textContent = `${plainName(cardName)} · ${heard.direct.length} direct, ${heard.relay.length} via relay`;
    const list = dialog.querySelector('.mnc-dialog-list');
    const fragment = document.createDocumentFragment();
    heard.direct.concat(heard.relay).forEach((observer, i) => {
      const item = document.createElement('li');
      item.textContent = plainName(HeardBy.observerName(observer)) + (i >= heard.direct.length ? ' (via relay)' : '');
      fragment.appendChild(item);
    });
    list.replaceChildren(fragment);
    dialog.querySelector('.mnc-dialog-close').onclick = () => dialog.close();
    dialog.onclick = (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
    };
    dialog.onclose = () => { if (trigger.isConnected) trigger.focus(); };
    dialog.showModal();
  }

  // #304 point 3/5: the evidence behind the badge and the two numbers that
  // need their sample scope spelled out, in a native <details> so the card
  // stays compact and the explanation is reachable by keyboard AND touch —
  // a title tooltip is neither. Timestamps are rendered separately, never
  // merged: "last own advert" is the node's own transmission, "last
  // attributed relay activity" is other traffic whose observed path named
  // this node, and it is only reported when it is newer than that advert.
  function renderMyMeshEvidence(ev, activity, stats) {
    const hops = MyMeshActivity.hops(stats);
    const trend = MyMeshActivity.compare24h(activity);
    const row = (label, value, tip) =>
      `<div class="mnc-evidence-row"${tip ? ` title="${escapeAttr(tip)}"` : ''}><strong>${escapeHtml(label)}</strong> <span>${escapeHtml(value)}</span></div>`;
    return `<details class="mnc-evidence"><summary>${escapeHtml(MyMeshActivity.EVIDENCE_SUMMARY)}</summary>` +
      row(MyMeshActivity.ADVERT_ROW_LABEL, ev.advertText || timeAgo(ev.advertAt)) +
      row(MyMeshActivity.RELAY_ROW_LABEL, ev.relayText || timeAgo(ev.relayAt)) +
      (ev.isObserver ? row(MyMeshActivity.OBSERVER_ROW_LABEL, timeAgo(ev.observerReportedAt) + (ev.observerText ? ' · ' + ev.observerText : '')) : '') +
      `<div class="mnc-evidence-note">${escapeHtml(ev.explanation)}</div>` +
      row(MyMeshActivity.WINDOW_ROW_LABEL, MyMeshActivity.windowText(activity), MyMeshActivity.TRAFFIC_TIP) +
      row(MyMeshActivity.COMPARE_ROW_LABEL, trend.text, trend.tip) +
      row(hops.label, hops.value, hops.tip) +
      '</details>';
  }

  // ==================== STATS ====================
  async function loadStats() {
    try {
      const s = await api('/stats', { ttl: CLIENT_TTL.nodeSearch });
      const el = document.getElementById('homeStats');
      if (!el) return;
      // #2129: each figure says what it counts. Packets are distinct
      // transmissions over the kept time; receptions are observations, so
      // one packet heard by 25 observers counts 25 times (as MeshView Wire's
      // status line says). Thousands separators for both.
      const fmt = v => v == null ? '\u2014' : Number(v).toLocaleString('en-US');
      el.innerHTML = `
        <div class="home-stat" title="Distinct packets kept, whatever the number of observers that heard them"><div class="val">${fmt(s.totalTransmissions ?? s.totalPackets)}</div><div class="lbl">Packets stored</div></div>
        <div class="home-stat"><div class="val">${s.totalNodes ?? '\u2014'}</div><div class="lbl">Nodes</div></div>
        <div class="home-stat"><div class="val">${s.totalObservers ?? '\u2014'}</div><div class="lbl">Observers</div></div>
        <div class="home-stat" title="Receptions in the last 24 hours: one packet heard by 25 observers counts 25 times"><div class="val">${fmt(s.packetsLast24h)}</div><div class="lbl">Receptions 24h</div></div>
      `;
    } catch {}
  }

  // ==================== HEALTH DETAIL ====================
  async function loadHealth(pubkey) {
    const card = document.getElementById('homeHealth');
    const journey = document.getElementById('homeJourney');
    if (!card) return;
    card.innerHTML = '<p style="color:var(--text-muted);padding:12px">Loading…</p>';
    card.classList.add('visible');
    if (journey) journey.classList.remove('visible');

    try {
      // #902: the cached bulk observer roster, fetched alongside, never per node.
      const [h, observerIndex, recAdvertsCfg] = await Promise.all([
        api(healthPath(pubkey, isMyNode(pubkey)), { ttl: CLIENT_TTL.nodeHealth }),
        loadObserverIndex(),
        recommendedAdvertsConfig(),
      ]);
      const observerReportedAt = MyMeshObservers.reportedAt(observerIndex, pubkey);
      const node = h.node || {};
      const stats = h.stats || {};
      const packets = h.recentPackets || [];
      const hasLocation = node.lat != null && node.lon != null;
      const heard = HeardBy.lists(h);
      const claimed = isMyNode(pubkey);

      // #304: the panel reads the same evidence model as the cards, so the
      // badge, the SNR attribution and the traffic window cannot drift apart
      // between the two views.
      const ev = MyMeshActivity.statusEvidence({ node, stats, observerReportedAt });
      const heardAt = ev.heardAt;
      const status = ev.status;
      const color = ev.confident && status === 'healthy' ? 'green' : status === 'silent' ? 'red' : ev.quiet ? 'muted' : 'yellow';
      const statusMsg = ev.source === 'observer'
        ? `${ev.text} ${timeAgo(ev.statusAt)}`
        : (ev.quiet ? ev.label + ' · ' : '') +
          (heardAt ? `${ev.quiet ? 'last' : 'Last'} heard ${timeAgo(heardAt)}` : 'No confirmed activity in the current window') +
          (ev.source === 'relay' ? ' · ' + MyMeshActivity.ATTRIBUTED_SUFFIX : '');

      const snr = MyMeshActivity.snr(stats, heard.direct);
      const traffic = MyMeshActivity.traffic24h(h.activity24h, node.role);
      const trend = MyMeshActivity.compare24h(h.activity24h);
      const hops = MyMeshActivity.hops(stats);

      card.innerHTML = `
        <div class="health-banner ${color}">
          <span class="${ev.cls}" aria-label="${escapeAttr(ev.text)}">${ev.confident && status === 'healthy' ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg>' : status === 'silent' ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x-circle"/></svg>' : ev.quiet ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-moon"/></svg>' : '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg>'}</span>
          <span><strong>${escapeHtml(node.name || truncate(pubkey, 16))}</strong> — ${statusMsg}</span>
          <button class="health-claim" data-key="${escapeAttr(pubkey)}" data-name="${escapeAttr(node.name || '')}"${claimed ? ' hidden' : ''}>+ Add to My Mesh</button>
        </div>
        <div class="health-body">
          <div class="health-metrics">
            <div class="health-metric" title="${escapeAttr(traffic.tip)}"><div class="val">${escapeHtml(traffic.value)}</div><div class="lbl">${escapeHtml(traffic.label)}</div><div class="mnc-metric-sub" title="${escapeAttr(trend.tip)}">${escapeHtml(trend.text)}</div></div>
            <div class="health-metric" title="${escapeAttr(HeardBy.DIRECT_TIP)}"><div class="val">${heard.direct.length}</div><div class="lbl">Direct observers</div></div>
            <div class="health-metric"><div class="val">${heardAt ? timeAgo(heardAt) : '—'}</div><div class="lbl">Last seen</div></div>
            <div class="health-metric" title="${escapeAttr(snr.tip)}"><div class="val">${escapeHtml(snr.value)}</div><div class="lbl">${escapeHtml(snr.label)}</div></div>
            <div class="health-metric" title="${escapeAttr(hops.tip)}"><div class="val">${escapeHtml(hops.value)}</div><div class="lbl">${escapeHtml(hops.label)}</div></div>
          </div>
          ${renderMyMeshEvidence(ev, h.activity24h, stats)}
          <div class="health-rec-adverts">${RecommendedAdverts.html(RecommendedAdverts.verdict(h.advertIntervals, recAdvertsCfg, node.role, h.advertRouteBackfill))}</div>
          ${heard.direct.length || heard.relay.length ? `<div class="health-observers"><strong title="${escapeAttr(HeardBy.DIRECT_TIP)}">Heard directly by:</strong> ${heard.direct.length ? heard.direct.map(o => escapeHtml(HeardBy.observerName(o))).join(', ') : `<span class="text-muted" title="${escapeAttr(HeardBy.EMPTY_DIRECT_TIP)}">none proven</span>`}</div>` : ''}
          ${heard.relay.length ? `<div class="health-observers"><strong title="${escapeAttr(HeardBy.RELAY_TIP)}">Heard via relay by:</strong> ${heard.relay.map(o => escapeHtml(HeardBy.observerName(o))).join(', ')}</div>` : ''}
          ${hasLocation ? '<div class="health-map" id="healthMap"></div>' : ''}
          <div class="health-timeline">
            <h3>Recent Activity</h3>
            ${packets.length ? packets.slice(0, 10).map(p => {
              const decoded = p.decoded_json ? JSON.parse(p.decoded_json) : {};
              const obsId = p.observer_name || p.observer_id || '?';
              return `<div class="timeline-item" tabindex="0" role="button" data-pkt='${JSON.stringify({
                from: node.name || truncate(pubkey, 12),
                observers: [obsId],
                type: p.payload_type,
                time: p.timestamp || p.created_at
              }).replace(/'/g, '&#39;')}'>
                <span class="badge" style="background:var(--type-${payloadTypeColor(p.payload_type)})">${escapeHtml(payloadTypeName(p.payload_type))}</span>
                <span>via ${escapeHtml(obsId)}</span>
                <span class="time">${timeAgo(p.timestamp || p.created_at)}</span>
                <span class="snr">${p.snr != null ? Number(p.snr).toFixed(1) + ' dB' : ''}</span>
              </div>`;
            }).join('') : '<p style="color:var(--text-muted);font-size:.85rem">No recent packets found for this node.</p>'}
          </div>
        </div>
      `;

      // Claim button in health detail
      card.querySelector('.health-claim')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const btn = e.currentTarget;
        const done = () => {
          if (!btn.isConnected) return; // the panel shows another node now
          paintHealthClaim(btn);
          fillHealthRecAdverts(card.querySelector('.health-rec-adverts'), pubkey, node.role, recAdvertsCfg);
          const h1 = document.querySelector('.home-hero > h1');
          if (h1) h1.textContent = 'My Mesh';
        };
        // MyNodes.onChange re-renders the grid; null: waiting for the
        // account read (#1670), false: the list is full.
        const added = addMyNode(pubkey, node.name);
        if (added === true) done();
        else if (added === null) healthClaimWait = { key: pubkey, done };
        else btn.textContent = 'List full';
      });

      // Mini map
      if (hasLocation && typeof L !== 'undefined') {
        if (miniMap) { miniMap.remove(); miniMap = null; }
        const mapEl = document.getElementById('healthMap');
        if (mapEl) {
          miniMap = L.map(mapEl, { zoomControl: false, attributionControl: false }).setView([node.lat, node.lon], 12);
          // #741 M1a — this minimap still hardcodes OSM (#756 left that
          // out of scope), but it builds the layer through the registry's
          // one factory like every other map.
          window.MC_createBaseLayer({
            url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
            attribution: '© OpenStreetMap contributors',
          }).addTo(miniMap);
          // #756 — this minimap was the one map #752/#754 left out of scope
          // (it hardcodes OSM, not the registry's provider), but it still
          // needs a credit; route it through the same shared control as
          // every other inset, compact so it fits a 150px card.
          if (typeof window.MC_ensureAttribution === 'function') {
            window.MC_ensureAttribution(miniMap, { compact: true });
          }
          L.marker([node.lat, node.lon]).addTo(miniMap);
          // Leaving Home (destroy) or opening another node's health within
          // these 100 ms removes this map and nulls or replaces miniMap, so
          // resize only the map this timer was set for, and only if it is
          // still the live one (#1033).
          const map = miniMap;
          setTimeout(() => { if (miniMap === map) map.invalidateSize(); }, 100);
        }
      }

      // Scroll to health card
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });

      // Timeline click/keyboard → journey
      card.querySelectorAll('.timeline-item').forEach(item => {
        const activate = () => { try { showJourney(JSON.parse(item.dataset.pkt)); } catch {} };
        item.addEventListener('click', activate);
        item.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); }
        });
      });
    } catch (e) {
      card.innerHTML = '<p style="color:var(--status-red, #ef4444);padding:12px">Failed to load node health.</p>';
    }
  }

  function showJourney(data) {
    const el = document.getElementById('homeJourney');
    if (!el) return;
    const nodes = [];
    nodes.push({ name: data.from, meta: 'Sender' });
    if (data.observers && data.observers.length) {
      data.observers.forEach(o => nodes.push({ name: o, meta: 'Observer' }));
    }
    const flow = nodes.map((n, i) => {
      const nodeHtml = `<div class="journey-node"><div class="node-name">${escapeHtml(n.name)}</div><div class="node-meta">${n.meta}</div></div>`;
      return i < nodes.length - 1 ? nodeHtml + '<div class="journey-arrow"></div>' : nodeHtml;
    }).join('');
    el.innerHTML = `<div class="journey-title">Packet Journey — ${escapeHtml(payloadTypeName(data.type))}</div><div class="journey-flow">${flow}</div>`;
    el.classList.add('visible');
  }

  // ==================== HELPERS ====================
  // #1751: the shared escapeHtml of app.js, which also drops a name's
  // direction marks; every call here is element text, nothing is read back.
  // plainName (stripDirectionMarks, app.js) does the same for textContent.
  // The bodies below only run without app.js, as in unit tests.
  function escapeHtml(s) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(s);
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }
  function plainName(s) {
    return typeof window.stripDirectionMarks === 'function' ? window.stripDirectionMarks(s) : String(s);
  }
  /* #368: one shared implementation, defined and exported by public/roles.js
     (which index.html loads before this file) so the Markdown link
     destinations in miniMarkdown() and the attribute sinks here cannot drift
     apart. Behaviour is unchanged from the local copy this replaces. */
  function escapeAttr(s) { return window.escapeAttr(s); }
  function timeSinceMs(d) { return Date.now() - d.getTime(); }

  function checklist(homeCfg) {
    var html = '';
    // Render steps (getting started guide)
    if (homeCfg?.steps?.length) {
      html += homeCfg.steps.map(s => `<div class="checklist-item"><div class="checklist-q" role="button" tabindex="0" aria-expanded="false">${_renderHomeGlyph(s.emoji || '')} ${escapeHtml(s.title)}</div><div class="checklist-a">${window.miniMarkdown ? miniMarkdown(s.description) : escapeHtml(s.description)}</div></div>`).join('');
    }
    // Render FAQ/checklist (additional Q&A)
    if (homeCfg?.checklist?.length) {
      if (html) html += '<h3 style="margin:24px 0 12px;font-size:16px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-question"/></svg> FAQ</h3>';
      html += homeCfg.checklist.map(i => `<div class="checklist-item"><div class="checklist-q" role="button" tabindex="0" aria-expanded="false">${escapeHtml(i.question)}</div><div class="checklist-a">${window.miniMarkdown ? miniMarkdown(i.answer) : escapeHtml(i.answer)}</div></div>`).join('');
    }
    // Fallback: Bay Area defaults when no config at all
    if (!html) {
      const items = [
        { q: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chats"/></svg> First: Join the Bay Area MeshCore Discord',
          a: '<p>The community Discord is the best place to get help and find local mesh enthusiasts.</p><p><a href="https://discord.gg/q59JzsYTst" target="_blank" rel="noopener" style="color:var(--link-color);font-weight:600">Join the Discord ↗</a></p><p>Start with <strong>#intro-to-meshcore</strong> — it has detailed setup instructions.</p>' },
        { q: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-bluetooth"/></svg> Step 1: Connect via Bluetooth',
          a: '<p>Flash <strong>BLE companion</strong> firmware from <a href="https://flasher.meshcore.io/" target="_blank" rel="noopener" style="color:var(--link-color)">MeshCore Flasher</a>.</p><ul><li>Screenless devices: default PIN <code>123456</code></li><li>Screen devices: random PIN shown on display</li><li>If pairing fails: forget device, reboot, re-pair</li></ul>' },
        { q: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-radio"/></svg> Step 2: Set the right frequency preset',
          a: '<p><strong>US Recommended:</strong></p><div style="margin:8px 0;padding:8px 12px;background:var(--surface-1);border-radius:6px;font-family:var(--mono);font-size:.85rem">910.525 MHz · BW 62.5 kHz · SF 7 · CR 5</div><p>Select <strong>"US Recommended"</strong> in the app or flasher.</p>' },
        { q: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> Step 3: Advertise yourself',
          a: '<p>Tap the signal icon → <strong>Flood</strong> to broadcast your node to the mesh. Companions only advert when you trigger it manually.</p>' },
        { q: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-repeat"/></svg> Step 4: Check "Heard N repeats"',
          a: '<ul><li><strong>"Sent"</strong> = transmitted, no confirmation</li><li><strong>"Heard 0 repeats"</strong> = no repeater picked it up</li><li><strong>"Heard 1+ repeats"</strong> = you\'re on the mesh!</li></ul>' },
        { q: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-pin"/></svg> Repeaters near you?',
          a: '<p><a href="#/map" style="color:var(--link-color)">Check the network map</a> to see active repeaters.</p>' }
      ];
      html = items.map(i => `<div class="checklist-item"><div class="checklist-q" role="button" tabindex="0" aria-expanded="false">${i.q}</div><div class="checklist-a">${i.a}</div></div>`).join('');
    }
    return html;
  }

  window._homeEscapeHtmlForTest = escapeHtml;
  window._homeAreaElForTest = areaEl;
  window._homeShowObserversForTest = showObservers;
  window._homeLoadStatsForTest = loadStats;
  registerPage('home', { init, destroy });
})();
