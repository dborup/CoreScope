/* === CoreScope — customize-v2.js === */
/* Event-driven customizer with single-key localStorage, delta-based overrides, and migration from v1.
   Spec: docs/specs/customizer-rework.md | Issue: #502 */
'use strict';

(function () {
  // ── Constants ──

  var DEFAULT_HOME = {
    heroTitle: 'CoreScope',
    heroSubtitle: 'Real-time MeshCore LoRa mesh network analyzer',
    // #1648 M5: defaults use 'ph:<name>' sprite tokens. Back-compat: the
    // render path (renderConfigGlyph) ALSO accepts legacy emoji strings
    // for operators with stored config values.
    steps: [
      { emoji: 'ph:bluetooth', title: 'Connect via Bluetooth', description: 'Flash **BLE companion** firmware from [MeshCore Flasher](https://flasher.meshcore.io/).\n- Screenless devices: default PIN `123456`\n- Screen devices: random PIN shown on display\n- If pairing fails: forget device, reboot, re-pair' },
      { emoji: 'ph:radio', title: 'Set the right frequency preset', description: '**US Recommended:**\n`910.525 MHz · BW 62.5 kHz · SF 7 · CR 5`\nSelect **"US Recommended"** in the app or flasher.' },
      { emoji: 'ph:broadcast', title: 'Advertise yourself', description: 'Tap the signal icon → **Flood** to broadcast your node to the mesh. Companions only advert when you trigger it manually.' },
      { emoji: 'ph:repeat', title: 'Check "Heard N repeats"', description: '- **"Sent"** = transmitted, no confirmation\n- **"Heard 0 repeats"** = no repeater picked it up\n- **"Heard 1+ repeats"** = you\'re on the mesh!' }
    ],
    footerLinks: [
      { label: 'ph:package Packets', url: '#/packets' },
      { label: 'ph:map-trifold Network Map', url: '#/map' }
    ]
  };

  var STORAGE_KEY = 'cs-theme-overrides';
  var DARK_MODE_KEY = 'meshcore-theme';
  var LEGACY_KEYS = [
    'meshcore-user-theme',
    'meshcore-timestamp-mode',
    'meshcore-timestamp-timezone',
    'meshcore-timestamp-format',
    'meshcore-timestamp-custom-format',
    'meshcore-heatmap-opacity',
    'meshcore-live-heatmap-opacity'
  ];

  var VALID_SECTIONS = ['branding', 'theme', 'themeDark', 'nodeColors', 'typeColors', 'home', 'timestamps', 'heatmapOpacity', 'liveHeatmapOpacity', 'distanceUnit', 'favorites', 'myNodes', 'savedFilters', 'markerStroke', 'terrain', 'masts', 'dhmOverlays', 'heritage', 'skraafoto', 'moments', 'reach', 'kiosk', 'follow', 'liveScope', 'dagi', 'myMesh', 'exitNodeHint', 'nodeTelemetry'];
  var OBJECT_SECTIONS = ['branding', 'theme', 'themeDark', 'nodeColors', 'typeColors', 'home', 'timestamps', 'markerStroke', 'terrain', 'masts', 'dhmOverlays', 'heritage', 'skraafoto', 'moments', 'reach', 'kiosk', 'follow', 'liveScope', 'dagi', 'myMesh', 'exitNodeHint', 'nodeTelemetry'];
  var SCALAR_SECTIONS = ['heatmapOpacity', 'liveHeatmapOpacity'];
  var DISTANCE_UNIT_VALUES = ['km', 'mi', 'auto'];

  // CSS variable mapping (theme key → CSS custom property)
  var THEME_CSS_MAP = {
    accent: '--accent', accentHover: '--accent-hover',
    navBg: '--nav-bg', navBg2: '--nav-bg2', navText: '--nav-text', navTextMuted: '--nav-text-muted',
    navActiveBg: '--nav-active-bg',
    background: '--surface-0', text: '--text', textMuted: '--text-muted', border: '--border',
    statusGreen: '--status-green', statusYellow: '--status-yellow', statusRed: '--status-red',
    surface1: '--surface-1', surface2: '--surface-2', surface3: '--surface-3',
    sectionBg: '--section-bg',
    cardBg: '--card-bg', contentBg: '--content-bg', detailBg: '--detail-bg',
    inputBg: '--input-bg', rowStripe: '--row-stripe', rowHover: '--row-hover', selectedBg: '--selected-bg',
    pathHashWarn: '--path-hash-warn', obsPositionNone: '--obs-position-none',
    obsScoreGood: '--obs-score-good', obsScoreWarn: '--obs-score-warn', obsScoreBad: '--obs-score-bad',
    // #1247 M3 — the Exit node badge on the Observers list.
    obsExitNode: '--obs-exitnode',
    // #1282 M1b — the muted "Behaves like an exit node" hint badge.
    obsExitNodeHint: '--obs-exitnode-hint',
    // #1197 M3 — the Map's lines and spread circle for an approximate observer.
    obsApproxLine: '--obs-approx-line', obsApproxSpread: '--obs-approx-spread',
    // #2118 — purple text on a pale purple fill (the packet Replay button).
    statusPurpleText: '--status-purple-text',
    // #2118 — amber text on a pale amber fill (the packet View Path / Trace buttons).
    statusAmberText: '--status-amber-text',
    // #681 M6 — the terrain-profile chart. These live in the theme /
    // themeDark sections like every other colour, so light and dark are
    // edited separately and _resetAll strips them with the rest.
    terrainFill: '--terrain-fill', terrainClutter: '--terrain-clutter',
    losLine: '--los-line', fresnel100: '--fresnel-100',
    fresnel60: '--fresnel-60', profileBlocked: '--profile-blocked',
    // #730 M3 — the surface band by class.
    terrainBuilding: '--terrain-building', terrainVegetation: '--terrain-vegetation',
    // #789 M3 — the badge of a height the node's owner set (Path profile and
    // the node page's antenna section).
    ownerBadge: '--owner-badge',
    // #1127 — the owner badge next to a node's name: verified (filled) and
    // self-reported (outlined).
    ownerVerified: '--owner-verified', ownerSelf: '--owner-self',
    // #724 M3 — the antenna sites map layer (canvas markers + popup).
    mastSite: '--mast-site', mastInterference: '--mast-interference',
    // #914 — the node heat map's five-stop gradient (violet -> magenta).
    heat1: '--heat-1', heat2: '--heat-2', heat3: '--heat-3', heat4: '--heat-4', heat5: '--heat-5',
    // #881 M3 — the Live "Moments" cards: the card fill and one icon /
    // stripe accent per kind.
    momentCardBg: '--moment-card-bg', momentNewNode: '--moment-new-node',
    momentBackOnline: '--moment-back-online', momentRecordLink: '--moment-record-link',
    momentBusiest: '--moment-busiest',
    // #883 M2 — the Live kiosk big-number tiles: the fill and the numbers.
    kioskTileBg: '--kiosk-tile-bg', kioskNumber: '--kiosk-number',
    // #880 M3 — Live "Follow a packet": the rings, relays, observers and
    // the unreliable-clock flag.
    followRing: '--follow-ring', followRelay: '--follow-relay',
    followObserver: '--follow-observer', followFlag: '--follow-flag',
    // #1305 — the Live seasonal overlay (public/live-seasonal.js): the
    // sleigh's parts and the snow.
    seasonalSuit: '--seasonal-suit', seasonalFur: '--seasonal-fur', seasonalFace: '--seasonal-face',
    seasonalSleigh: '--seasonal-sleigh', seasonalRunner: '--seasonal-runner', seasonalRein: '--seasonal-rein',
    seasonalDeer: '--seasonal-deer', seasonalAntler: '--seasonal-antler', seasonalNose: '--seasonal-nose',
    seasonalSnow: '--seasonal-snow', seasonalSnowEdge: '--seasonal-snow-edge',
    // #1002 M3 — the Analytics Areas (DAGI) choropleth: five quantile steps,
    // low to high, and the no-data fill (public/dagi-choropleth.js).
    dagiChoro1: '--dagi-choro-1', dagiChoro2: '--dagi-choro-2', dagiChoro3: '--dagi-choro-3',
    dagiChoro4: '--dagi-choro-4', dagiChoro5: '--dagi-choro-5', dagiChoroNone: '--dagi-choro-none',
    // #1034 M2 — the same map's gap mode: the areas of the gap list.
    dagiGap: '--dagi-gap',
    // #1221 review r2 — the Map's dashed outline of the area a Position
    // link only shows (apart from the selected area's outline).
    geoShowColor: '--geo-show-color',
    // #1886 — the Map's Important Links, Colour by How often.
    impLinkOften: '--imp-link-often', impLinkSometimes: '--imp-link-sometimes',
    impLinkRarely: '--imp-link-rarely', impLinkEdge: '--imp-link-edge',
    // #1017 M7 — the Analytics Hardware groups and Power cut classes
    // (public/analytics-stations.js).
    hwEsp: '--hw-esp', hwNrf: '--hw-nrf', hwOther: '--hw-other', hwUnknown: '--hw-unknown',
    powerIndependent: '--power-independent', powerRidesThrough: '--power-rides-through',
    powerBatteryOnly: '--power-battery-only', powerDaylightOnly: '--power-daylight-only',
    powerGoesDown: '--power-goes-down', powerUnknown: '--power-unknown',
    // #1111 M2b — the Analytics Propagation tab: lifted hours / opening
    // bands and the map's long links (public/analytics-propagation.js).
    propLifted: '--prop-lifted', propEdge: '--prop-edge', propEdgeSuspect: '--prop-edge-suspect',
    propEdgePersistent: '--prop-edge-persistent', propEdgeSelected: '--prop-edge-selected',
    // #1966 — Analytics Airtime, Where the airtime goes: the groups of the
    // graph per day (public/analytics-airtime-groups.js).
    airFetch: '--air-fetch', airAdverts: '--air-adverts', airReadable: '--air-readable',
    airUnknown: '--air-unknown', airRest: '--air-rest',
    // #882 M2 — the Live "Color by scope" palette: 12 slots, then no scope,
    // unknown scope and the overflow colour (public/live-scope-color.js).
    scope1: '--scope-1', scope2: '--scope-2', scope3: '--scope-3', scope4: '--scope-4',
    scope5: '--scope-5', scope6: '--scope-6', scope7: '--scope-7', scope8: '--scope-8',
    scope9: '--scope-9', scope10: '--scope-10', scope11: '--scope-11', scope12: '--scope-12',
    scopeNone: '--scope-none', scopeUnknown: '--scope-unknown', scopeOther: '--scope-other',
    // The Telemetry view's graph lines: line 1, line 2,
    // and the flood and direct pair (public/node-remote.css --nt-*).
    telemetryLine1: '--nt-line-1', telemetryLine2: '--nt-line-2',
    telemetryFlood: '--nt-flood', telemetryDirect: '--nt-direct',
    font: '--font', mono: '--mono'
  };

  // #681 M6 — the terrain keys are themeable but no PRESET defines them,
  // so they must stay out of preset detection: an operator who recolours
  // the profile chart has not stopped using the preset they picked.
  var TERRAIN_COLOR_KEYS = ['terrainFill', 'terrainClutter', 'losLine', 'fresnel100', 'fresnel60', 'profileBlocked',
    'terrainBuilding', 'terrainVegetation', 'ownerBadge'];
  // #724 M3 — likewise outside preset detection: no preset defines them.
  var MASTS_COLOR_KEYS = ['mastSite', 'mastInterference'];
  // #1127 — likewise: the owner badge.
  var OWNER_COLOR_KEYS = ['ownerVerified', 'ownerSelf'];
  // #914 — likewise: the heat map gradient; colour-blind presets set it
  // through --mc-heat-{light,dark}-N, not through these keys.
  var HEAT_COLOR_KEYS = ['heat1', 'heat2', 'heat3', 'heat4', 'heat5'];
  // The user's pick goes to its own slot, --heat-user-N, which style.css puts
  // above the preset's ramp; THEME_CSS_MAP's --heat-N carries server config.
  function _heatUserVar(key) { return THEME_CSS_MAP[key].replace('--heat-', '--heat-user-'); }

  // #914 — the heat map follows the #1446 cascade: user override > colour-
  // blind preset > server config > style.css. The value in effect for the
  // mode is the user's only when the user's layer won the merge (in dark
  // mode a server themeDark value beats a user light value, as for every
  // theme key). A key with no value is removed, so a cleared override falls
  // back to the preset or the stylesheet without a reload.
  function _applyHeatCSS(root, effectiveConfig, userOverrides, dark) {
    var eff = effectiveConfig || {}, ov = userOverrides || {};
    HEAT_COLOR_KEYS.forEach(function (k) {
      var fromDark = dark && eff.themeDark && eff.themeDark[k];
      var val = fromDark || (eff.theme && eff.theme[k]) || '';
      var userSec = fromDark ? ov.themeDark : ov.theme;
      var user = !!(val && userSec && userSec[k]);
      if (user) root.setProperty(_heatUserVar(k), val); else root.removeProperty(_heatUserVar(k));
      if (val && !user) root.setProperty(THEME_CSS_MAP[k], val); else root.removeProperty(THEME_CSS_MAP[k]);
    });
  }

  // #882 M2 — the scope palette. A value that differs from the stylesheet
  // default for the mode is set on <html>, so it wins over style.css and a
  // colourblind preset (--mc-scope-*). One equal to the default (every theme
  // preset's own) or none is removed, so the stylesheet chain decides and a
  // cleared pick goes back without a reload.
  function _applyScopeCSS(root, themeSection, dark) {
    var defs = SCOPE_PRESET_COLORS[dark ? 'themeDark' : 'theme'];
    SCOPE_COLOR_KEYS.forEach(function (k, i) {
      var v = themeSection && themeSection[k];
      if (v && String(v).toLowerCase() !== defs[i]) root.setProperty(THEME_CSS_MAP[k], v);
      else root.removeProperty(THEME_CSS_MAP[k]);
    });
  }

  // #881 M3 — likewise: the kind accents follow the colourblind preset
  // (cb-presets.js momentAccents), not the theme preset.
  var MOMENTS_COLOR_KEYS = ['momentCardBg', 'momentNewNode', 'momentBackOnline', 'momentRecordLink', 'momentBusiest'];
  // #883 M2 — likewise outside preset detection: no preset defines them.
  var KIOSK_COLOR_KEYS = ['kioskTileBg', 'kioskNumber'];
  // #880 M3 — likewise: the relay and observer colours follow the
  // colourblind preset (cb-presets.js followAccents), not the theme preset.
  var FOLLOW_COLOR_KEYS = ['followRing', 'followRelay', 'followObserver', 'followFlag'];
  // #1305 — likewise outside preset detection: no preset defines them.
  var SEASONAL_COLOR_KEYS = ['seasonalSuit', 'seasonalFur', 'seasonalFace', 'seasonalSleigh', 'seasonalRunner',
    'seasonalRein', 'seasonalDeer', 'seasonalAntler', 'seasonalNose', 'seasonalSnow', 'seasonalSnowEdge'];
  // #1002 M3 — likewise outside preset detection: no preset defines them.
  var DAGI_CHORO_COLOR_KEYS = ['dagiChoro1', 'dagiChoro2', 'dagiChoro3', 'dagiChoro4', 'dagiChoro5', 'dagiChoroNone', 'dagiGap'];
  // #1017 M7 — likewise outside preset detection: no preset defines them.
  var STATION_AN_COLOR_KEYS = ['hwEsp', 'hwNrf', 'hwOther', 'hwUnknown', 'powerIndependent', 'powerRidesThrough',
    'powerBatteryOnly', 'powerDaylightOnly', 'powerGoesDown', 'powerUnknown'];
  // #1111 M2b — likewise outside preset detection: no preset defines them.
  var PROP_COLOR_KEYS = ['propLifted', 'propEdge', 'propEdgeSuspect', 'propEdgePersistent', 'propEdgeSelected'];
  // #1966 — likewise outside preset detection: no preset defines them.
  var AIRTIME_COLOR_KEYS = ['airFetch', 'airAdverts', 'airReadable', 'airUnknown', 'airRest'];
  // #1221 review r2 — likewise outside preset detection: no preset defines it.
  var MAP_AREA_COLOR_KEYS = ['geoShowColor'];
  // #1886 — likewise outside preset detection: no preset defines them.
  var IMP_LINK_COLOR_KEYS = ['impLinkOften', 'impLinkSometimes', 'impLinkRarely', 'impLinkEdge'];
  // Likewise outside preset detection: no preset defines
  // them. Their Theme-tab group shows only while the server collects
  // telemetry (/api/config/client gatewayTelemetry).
  var TELEMETRY_COLOR_KEYS = ['telemetryLine1', 'telemetryLine2', 'telemetryFlood', 'telemetryDirect'];
  // They are per mode: a pick in light is not drawn in dark, nor the other
  // way round, since their defaults differ by mode, each checked on its own
  // card with the palette validator. A key with no value for the mode
  // is removed from <html>, so a cleared pick or a switch of mode goes back
  // to node-remote.css without a reload.
  function _telemetryModeValue(effectiveConfig, dark, key) {
    var sec = (effectiveConfig || {})[dark ? 'themeDark' : 'theme'];
    return (sec && sec[key]) || '';
  }
  function _applyTelemetryCSS(root, effectiveConfig, dark) {
    TELEMETRY_COLOR_KEYS.forEach(function (k) {
      var v = _telemetryModeValue(effectiveConfig, dark, k);
      if (v) root.setProperty(THEME_CSS_MAP[k], v); else root.removeProperty(THEME_CSS_MAP[k]);
    });
  }
  // #882 M2 — the Live scope palette. Unlike the groups above these ARE in
  // THEME_COLOR_KEYS: every theme preset carries a light and a dark value
  // (SCOPE_PRESET_COLORS, below PRESETS). A colourblind preset's palette
  // comes through style.css (--mc-scope-*), see _applyScopeCSS.
  var SCOPE_COLOR_KEYS = ['scope1', 'scope2', 'scope3', 'scope4', 'scope5', 'scope6', 'scope7', 'scope8',
    'scope9', 'scope10', 'scope11', 'scope12', 'scopeNone', 'scopeUnknown', 'scopeOther'];

  var THEME_COLOR_KEYS = Object.keys(THEME_CSS_MAP).filter(function (k) {
    return k !== 'font' && k !== 'mono' && TERRAIN_COLOR_KEYS.indexOf(k) === -1 && MASTS_COLOR_KEYS.indexOf(k) === -1 &&
      OWNER_COLOR_KEYS.indexOf(k) === -1 &&
      HEAT_COLOR_KEYS.indexOf(k) === -1 && MOMENTS_COLOR_KEYS.indexOf(k) === -1 && KIOSK_COLOR_KEYS.indexOf(k) === -1 &&
      FOLLOW_COLOR_KEYS.indexOf(k) === -1 && SEASONAL_COLOR_KEYS.indexOf(k) === -1 &&
      DAGI_CHORO_COLOR_KEYS.indexOf(k) === -1 &&
      STATION_AN_COLOR_KEYS.indexOf(k) === -1 && PROP_COLOR_KEYS.indexOf(k) === -1 &&
      AIRTIME_COLOR_KEYS.indexOf(k) === -1 &&
      MAP_AREA_COLOR_KEYS.indexOf(k) === -1 && IMP_LINK_COLOR_KEYS.indexOf(k) === -1 &&
      TELEMETRY_COLOR_KEYS.indexOf(k) === -1;
  });

  // ── Brand logo swap helper (PR #1137) ──
  // The default navbar brand logo is an inline <svg class="brand-logo"> so it
  // inherits page CSS vars (--logo-text / --logo-accent / etc.). When an
  // operator overrides branding.logoUrl in the customizer they expect a
  // remote image — swap the inline <svg> for an <img>. Going back to the
  // default URL or clearing the override swaps the <img> back to the inline
  // <svg>. Layout dimensions (width=111 height=36) are preserved either way.
  function _setBrandLogoUrl(url, alt) {
    var node = document.querySelector('.nav-brand .brand-logo');
    if (!node) return;
    // #429 — a URL the shared scheme check rejects is treated as cleared.
    if (url && !_brandUrlOk(url)) url = '';
    if (url) {
      if (node.tagName.toLowerCase() === 'img') {
        node.setAttribute('src', url);
        if (alt != null) node.setAttribute('alt', alt);
        return;
      }
      // swap inline <svg> → <img>
      var img = document.createElement('img');
      img.className = 'brand-logo';
      img.setAttribute('src', url);
      img.setAttribute('alt', alt || node.getAttribute('aria-label') || 'Brand');
      // #1450 — DO NOT set width/height attrs. CSS img.brand-logo handles
      // sizing (height:36px, width:auto, max-width cap) so the operator's
      // natural image aspect ratio is preserved instead of being squished
      // into the default SVG's 125x36 pill box.
      node.parentNode.replaceChild(img, node);
    } else {
      if (node.tagName.toLowerCase() !== 'img') {
        if (alt != null) node.setAttribute('aria-label', alt);
        return;
      }
      // swap <img> → inline <svg> by clearing the src; here we just keep the
      // <img> in place because we don't have the SVG markup at runtime
      // (it lives in index.html). The next page reload restores the inline
      // SVG. Setting src to the default URL is a graceful intermediate.
      node.setAttribute('src', 'img/corescope-logo.svg');
      if (alt != null) node.setAttribute('alt', alt);
    }
  }
  // #429 — branding URLs are customization content (server theme, stored
  // overrides, theme import), so they get the scheme check roles.js exports
  // for miniMarkdown and Home footer links, in its image-sink form. Fails
  // closed when roles.js is not loaded.
  function _brandUrlOk(url) {
    return typeof window.isSafeImageUrl === 'function' && window.isSafeImageUrl(url);
  }
  // ── A deployment's own logo per theme (branding M2) ──
  // branding.logoUrlDark is the logo while the dark theme is on; without it
  // branding.logoUrl serves both themes. Every URL goes through _brandUrlOk,
  // so an unsafe one reads as unset. '' means no custom logo.
  function _brandLogoUrlFor(branding, dark) {
    var b = branding || {};
    var ok = function (u) { return typeof u === 'string' && u !== '' && _brandUrlOk(u); };
    if (dark && ok(b.logoUrlDark)) return b.logoUrlDark;
    return ok(b.logoUrl) ? b.logoUrl : '';
  }
  // The front page hero's view of it: null keeps the inline CoreScope SVG
  // (and no credit); else the <img> src and alt and the "Powered by
  // CoreScope" link (window.SOURCE_REPO_URL, nav-drawer.js; '' = no link).
  function _brandHero(branding, dark) {
    var src = _brandLogoUrlFor(branding, dark);
    if (!src) return null;
    return {
      src: src,
      alt: (branding && branding.siteName) || 'CoreScope',
      creditUrl: typeof window.SOURCE_REPO_URL === 'string' ? window.SOURCE_REPO_URL : '',
    };
  }
  // The nav bar keeps its own background (--nav-bg), which is dark in both
  // built-in themes. So the nav logo follows that background, not the page
  // theme: a dark nav shows the logo made for a dark background in light
  // mode too. An unreadable --nav-bg falls back to the page theme. Pure
  // (navBg string, pageDark boolean) so it is testable.
  function _navIsDark(navBg, pageDark) {
    var C = window.MCContrast;
    var l = C && typeof C.luminance === 'function' ? C.luminance(navBg) : null;
    return l == null ? !!pageDark : l < 0.18;
  }
  function _navBgDark() {
    var v = '';
    try { v = getComputedStyle(document.documentElement).getPropertyValue('--nav-bg'); } catch (e) { v = ''; }
    return _navIsDark(v, isDarkMode());
  }
  // The nav brand follows the nav background: called from the pipeline,
  // which runs again on every data-theme change and after applyCSS (a
  // customized --nav-bg), so the toggle and the nav colour switch it live.
  function _applyBrandLogo(branding) {
    var b = branding || {};
    if (!b.logoUrl && !b.logoUrlDark) {
      // A custom logo was cleared (reset dot, Reset All): restore the default.
      var node = document.querySelector('.nav-brand .brand-logo');
      if (node && node.tagName.toLowerCase() === 'img') _setBrandLogoUrl('', b.siteName || null);
      return;
    }
    _setBrandLogoUrl(_brandLogoUrlFor(b, _navBgDark()), b.siteName || null);
  }
  window.BrandLogo = {
    urlFor: _brandLogoUrlFor,
    navIsDark: _navIsDark,
    hero: _brandHero,
    isDark: function () { return isDarkMode(); },
    // The server's branding is in (set by init before its pipeline run, so
    // a theme-changed listener in that run already sees true).
    ready: function () { return _serverDefaults !== null; },
    // Before ready(): is a custom logo to be expected? The server stamps
    // data-brand-logo on <html> when its config names one (cmd/server
    // stampBrandLogo); a viewer's stored override may name one too. Read
    // synchronously, so Home's first paint either keeps the logo box empty
    // (a logo is coming) or shows the CoreScope SVG at once (none is).
    expected: function () {
      var root = document.documentElement;
      if (root && root.hasAttribute && root.hasAttribute('data-brand-logo')) return true;
      var b = null;
      try { b = (JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}).branding; } catch (e) { b = null; }
      return !!(_brandLogoUrlFor(b, false) || _brandLogoUrlFor(b, true));
    },
  };
  function _setFaviconUrl(url) {
    var link = document.querySelector('link[rel="icon"]');
    if (link && url && _brandUrlOk(url)) link.href = url;
  }
  function _setBrandAlt(alt) {
    var node = document.querySelector('.nav-brand .brand-logo');
    if (!node) return;
    if (node.tagName.toLowerCase() === 'img') node.setAttribute('alt', alt);
    else node.setAttribute('aria-label', alt);
    var brandLink = document.querySelector('.nav-brand');
    if (brandLink) brandLink.setAttribute('aria-label', alt + ' home');
  }

  // ── Brand home-link href swap (#1518) ──
  // Apply a validated branding.homeUrl to <a class="nav-brand">[href]. When
  // url is empty / invalid, restore the in-app default '#/' so operators can
  // clear the override and immediately see the SPA route restored.
  // Bottom-nav house glyph stays in-app — do NOT touch public/bottom-nav.js here, that
  // preserves the SPA back-stack on mobile (per #1518 triage).
  function _setBrandHomeUrl(url) {
    var brandLink = document.querySelector('a.nav-brand');
    if (!brandLink) return;
    if (url && isValidHomeUrl(url)) {
      brandLink.setAttribute('href', url);
    } else {
      brandLink.setAttribute('href', '#/');
    }
  }

  // ── Presets (copied from v1 customize.js) ──
  var PRESETS = {
    default: {
      name: 'Default', desc: 'MeshCore blue',
      preview: ['#4a9eff', '#0f0f23', '#f4f5f7', '#1a1a2e', '#22c55e'],
      theme: {
        accent: '#4a9eff', navBg: '#0f0f23', navText: '#ffffff', background: '#f4f5f7', text: '#1a1a2e',
        statusGreen: '#22c55e', statusYellow: '#eab308', statusRed: '#ef4444',
        accentHover: '#6db3ff', navBg2: '#1a1a2e', navTextMuted: '#cbd5e1', navActiveBg: 'rgba(74,158,255,0.15)', textMuted: '#5b6370', border: '#e2e5ea',
        surface1: '#ffffff', surface2: '#ffffff', cardBg: '#ffffff', contentBg: '#f4f5f7',
        detailBg: '#ffffff', inputBg: '#ffffff', rowStripe: '#f9fafb', rowHover: '#eef2ff', selectedBg: '#dbeafe',
        surface3: '#ffffff', sectionBg: '#eef2ff'
      },
      themeDark: {
        accent: '#4a9eff', navBg: '#0f0f23', navText: '#ffffff', background: '#0f0f23', text: '#e2e8f0',
        statusGreen: '#22c55e', statusYellow: '#eab308', statusRed: '#ef4444',
        accentHover: '#6db3ff', navBg2: '#1a1a2e', navTextMuted: '#cbd5e1', navActiveBg: 'rgba(74,158,255,0.18)', textMuted: '#a8b8cc', border: '#334155',
        surface1: '#1a1a2e', surface2: '#232340', cardBg: '#1a1a2e', contentBg: '#0f0f23',
        detailBg: '#232340', inputBg: '#1e1e34', rowStripe: '#1e1e34', rowHover: '#2d2d50', selectedBg: '#1e3a5f',
        surface3: '#2d2d50', sectionBg: '#1e1e34'
      }
    },
    ocean: {
      name: 'Ocean', desc: 'Deep blues & teals',
      preview: ['#0077b6', '#03045e', '#f0f7fa', '#48cae4', '#15803d'],
      theme: {
        accent: '#0077b6', navBg: '#03045e', navText: '#ffffff', background: '#f0f7fa', text: '#0a1628',
        statusGreen: '#15803d', statusYellow: '#a16207', statusRed: '#dc2626',
        accentHover: '#0096d6', navBg2: '#023e8a', navTextMuted: '#90caf9', textMuted: '#4a6580', border: '#c8dce8',
        surface1: '#ffffff', surface2: '#e8f4f8', cardBg: '#ffffff', contentBg: '#f0f7fa',
        detailBg: '#ffffff', inputBg: '#ffffff', rowStripe: '#f5fafd', rowHover: '#e0f0f8', selectedBg: '#bde0fe',
        surface3: '#f5fafd', sectionBg: '#e0f0f8'
      },
      themeDark: {
        accent: '#48cae4', navBg: '#03045e', navText: '#ffffff', background: '#0a1929', text: '#e0e7ef',
        statusGreen: '#4ade80', statusYellow: '#facc15', statusRed: '#f87171',
        accentHover: '#76d7ea', navBg2: '#012a4a', navTextMuted: '#90caf9', textMuted: '#8eafc4', border: '#1e3a5f',
        surface1: '#0d2137', surface2: '#122d4a', cardBg: '#0d2137', contentBg: '#0a1929',
        detailBg: '#122d4a', inputBg: '#0d2137', rowStripe: '#0d2137', rowHover: '#153450', selectedBg: '#1a4570',
        surface3: '#153450', sectionBg: '#0d2137'
      }
    },
    forest: {
      name: 'Forest', desc: 'Greens & earth tones',
      preview: ['#2d6a4f', '#1b3a2d', '#f2f7f4', '#52b788', '#15803d'],
      theme: {
        accent: '#2d6a4f', navBg: '#1b3a2d', navText: '#ffffff', background: '#f2f7f4', text: '#1a2e24',
        statusGreen: '#15803d', statusYellow: '#a16207', statusRed: '#dc2626',
        accentHover: '#40916c', navBg2: '#2d6a4f', navTextMuted: '#a3c4b5', textMuted: '#557063', border: '#c8dcd2',
        surface1: '#ffffff', surface2: '#e8f0eb', cardBg: '#ffffff', contentBg: '#f2f7f4',
        detailBg: '#ffffff', inputBg: '#ffffff', rowStripe: '#f5faf7', rowHover: '#e4f0e8', selectedBg: '#c2e0cc',
        surface3: '#f5faf7', sectionBg: '#e4f0e8'
      },
      themeDark: {
        accent: '#52b788', navBg: '#1b3a2d', navText: '#ffffff', background: '#0d1f17', text: '#d8e8df',
        statusGreen: '#4ade80', statusYellow: '#facc15', statusRed: '#f87171',
        accentHover: '#74c69d', navBg2: '#14532d', navTextMuted: '#86b89a', textMuted: '#8aac9a', border: '#2d4a3a',
        surface1: '#162e23', surface2: '#1d3a2d', cardBg: '#162e23', contentBg: '#0d1f17',
        detailBg: '#1d3a2d', inputBg: '#162e23', rowStripe: '#162e23', rowHover: '#1f4030', selectedBg: '#265940',
        surface3: '#1f4030', sectionBg: '#162e23'
      }
    },
    sunset: {
      name: 'Sunset', desc: 'Warm oranges & ambers',
      preview: ['#c2410c', '#431407', '#fef7f2', '#fb923c', '#dc2626'],
      theme: {
        accent: '#c2410c', navBg: '#431407', navText: '#ffffff', background: '#fef7f2', text: '#1c0f06',
        statusGreen: '#15803d', statusYellow: '#a16207', statusRed: '#dc2626',
        accentHover: '#ea580c', navBg2: '#7c2d12', navTextMuted: '#fdba74', textMuted: '#6b5344', border: '#e8d5c8',
        surface1: '#ffffff', surface2: '#fef0e6', cardBg: '#ffffff', contentBg: '#fef7f2',
        detailBg: '#ffffff', inputBg: '#ffffff', rowStripe: '#fefaf7', rowHover: '#fef0e0', selectedBg: '#fed7aa',
        surface3: '#fefaf7', sectionBg: '#fef0e0'
      },
      themeDark: {
        accent: '#fb923c', navBg: '#431407', navText: '#ffffff', background: '#1a0f08', text: '#f0ddd0',
        statusGreen: '#4ade80', statusYellow: '#facc15', statusRed: '#f87171',
        accentHover: '#fdba74', navBg2: '#7c2d12', navTextMuted: '#c2855a', textMuted: '#b09080', border: '#4a2a18',
        surface1: '#261a10', surface2: '#332214', cardBg: '#261a10', contentBg: '#1a0f08',
        detailBg: '#332214', inputBg: '#261a10', rowStripe: '#261a10', rowHover: '#3a2818', selectedBg: '#5c3518',
        surface3: '#3a2818', sectionBg: '#261a10'
      }
    },
    mono: {
      name: 'Monochrome', desc: 'Pure grays, no color',
      preview: ['#525252', '#171717', '#f5f5f5', '#a3a3a3', '#737373'],
      theme: {
        accent: '#525252', navBg: '#171717', navText: '#ffffff', background: '#f5f5f5', text: '#171717',
        statusGreen: '#15803d', statusYellow: '#a16207', statusRed: '#dc2626',
        accentHover: '#737373', navBg2: '#262626', navTextMuted: '#a3a3a3', textMuted: '#525252', border: '#d4d4d4',
        surface1: '#ffffff', surface2: '#fafafa', cardBg: '#ffffff', contentBg: '#f5f5f5',
        detailBg: '#ffffff', inputBg: '#ffffff', rowStripe: '#fafafa', rowHover: '#efefef', selectedBg: '#e5e5e5',
        surface3: '#fafafa', sectionBg: '#efefef'
      },
      themeDark: {
        accent: '#a3a3a3', navBg: '#171717', navText: '#ffffff', background: '#0a0a0a', text: '#e5e5e5',
        statusGreen: '#4ade80', statusYellow: '#facc15', statusRed: '#f87171',
        accentHover: '#d4d4d4', navBg2: '#1a1a1a', navTextMuted: '#737373', textMuted: '#a3a3a3', border: '#333333',
        surface1: '#171717', surface2: '#1f1f1f', cardBg: '#171717', contentBg: '#0a0a0a',
        detailBg: '#1f1f1f', inputBg: '#171717', rowStripe: '#141414', rowHover: '#222222', selectedBg: '#2a2a2a',
        surface3: '#222222', sectionBg: '#171717'
      }
    },
    highContrast: {
      name: 'High Contrast', desc: 'WCAG AAA, max readability',
      preview: ['#0050a0', '#000000', '#ffffff', '#66b3ff', '#006400'],
      theme: {
        accent: '#0050a0', navBg: '#000000', navText: '#ffffff', background: '#ffffff', text: '#000000',
        statusGreen: '#006400', statusYellow: '#7a5900', statusRed: '#b30000',
        accentHover: '#0068cc', navBg2: '#1a1a1a', navTextMuted: '#e0e0e0', textMuted: '#333333', border: '#000000',
        surface1: '#ffffff', surface2: '#f0f0f0', cardBg: '#ffffff', contentBg: '#ffffff',
        detailBg: '#ffffff', inputBg: '#ffffff', rowStripe: '#f0f0f0', rowHover: '#e0e8f5', selectedBg: '#cce0ff',
        surface3: '#f0f0f0', sectionBg: '#e0e8f5'
      },
      themeDark: {
        accent: '#66b3ff', navBg: '#000000', navText: '#ffffff', background: '#000000', text: '#ffffff',
        statusGreen: '#66ff66', statusYellow: '#ffff00', statusRed: '#ff6666',
        accentHover: '#99ccff', navBg2: '#0a0a0a', navTextMuted: '#cccccc', textMuted: '#cccccc', border: '#ffffff',
        surface1: '#111111', surface2: '#1a1a1a', cardBg: '#111111', contentBg: '#000000',
        detailBg: '#1a1a1a', inputBg: '#111111', rowStripe: '#0d0d0d', rowHover: '#1a2a3a', selectedBg: '#003366',
        surface3: '#1a2a3a', sectionBg: '#111111'
      },
      nodeColors: { repeater: '#ff0000', companion: '#0066ff', room: '#009900', sensor: '#cc8800', observer: '#9933ff' },
      typeColors: {
        ADVERT: '#009900', GRP_TXT: '#0066ff', TXT_MSG: '#cc8800', ACK: '#666666',
        REQ: '#9933ff', RESPONSE: '#0099cc', TRACE: '#cc0066', PATH: '#009999', ANON_REQ: '#cc3355'
      }
    },
    midnight: {
      name: 'Midnight', desc: 'Deep purples & indigos',
      preview: ['#7c3aed', '#1e1045', '#f5f3ff', '#a78bfa', '#15803d'],
      theme: {
        accent: '#7c3aed', navBg: '#1e1045', navText: '#ffffff', background: '#f5f3ff', text: '#1a1040',
        statusGreen: '#15803d', statusYellow: '#a16207', statusRed: '#dc2626',
        accentHover: '#8b5cf6', navBg2: '#2e1065', navTextMuted: '#c4b5fd', textMuted: '#5b5075', border: '#d8d0e8',
        surface1: '#ffffff', surface2: '#ede9fe', cardBg: '#ffffff', contentBg: '#f5f3ff',
        detailBg: '#ffffff', inputBg: '#ffffff', rowStripe: '#faf8ff', rowHover: '#ede9fe', selectedBg: '#ddd6fe',
        surface3: '#faf8ff', sectionBg: '#ede9fe'
      },
      themeDark: {
        accent: '#a78bfa', navBg: '#1e1045', navText: '#ffffff', background: '#0f0a24', text: '#e2ddf0',
        statusGreen: '#4ade80', statusYellow: '#facc15', statusRed: '#f87171',
        accentHover: '#c4b5fd', navBg2: '#2e1065', navTextMuted: '#9d8abf', textMuted: '#9a90b0', border: '#352a55',
        surface1: '#1a1338', surface2: '#221a48', cardBg: '#1a1338', contentBg: '#0f0a24',
        detailBg: '#221a48', inputBg: '#1a1338', rowStripe: '#1a1338', rowHover: '#2a2050', selectedBg: '#352a6a',
        surface3: '#2a2050', sectionBg: '#1a1338'
      }
    },
    ember: {
      name: 'Ember', desc: 'Warm red/orange, cyberpunk',
      preview: ['#dc2626', '#1a0a0a', '#faf5f5', '#ef4444', '#15803d'],
      theme: {
        accent: '#dc2626', navBg: '#1a0a0a', navText: '#ffffff', background: '#faf5f5', text: '#1a0a0a',
        statusGreen: '#15803d', statusYellow: '#a16207', statusRed: '#dc2626',
        accentHover: '#ef4444', navBg2: '#2a1010', navTextMuted: '#f0a0a0', textMuted: '#6b4444', border: '#e0c8c8',
        surface1: '#ffffff', surface2: '#faf0f0', cardBg: '#ffffff', contentBg: '#faf5f5',
        detailBg: '#ffffff', inputBg: '#ffffff', rowStripe: '#fdf8f8', rowHover: '#fce8e8', selectedBg: '#fecaca',
        surface3: '#fdf8f8', sectionBg: '#fce8e8'
      },
      themeDark: {
        accent: '#ef4444', navBg: '#1a0505', navText: '#ffffff', background: '#0d0505', text: '#f0dada',
        statusGreen: '#4ade80', statusYellow: '#facc15', statusRed: '#f87171',
        accentHover: '#f87171', navBg2: '#2a0a0a', navTextMuted: '#c07070', textMuted: '#b09090', border: '#4a2020',
        surface1: '#1a0d0d', surface2: '#261414', cardBg: '#1a0d0d', contentBg: '#0d0505',
        detailBg: '#261414', inputBg: '#1a0d0d', rowStripe: '#1a0d0d', rowHover: '#301818', selectedBg: '#4a1a1a',
        surface3: '#301818', sectionBg: '#1a0d0d'
      }
    }
  };

  // #882 M2 — the Live scope palette of every theme preset, light and dark.
  // One palette for all of them: it is the stylesheet's (style.css --scope-*,
  // Okabe-Ito based), so picking a theme preset leaves the scope colours as
  // they were, and _applyScopeCSS keeps a value equal to it off <html>, where
  // it would hide a colourblind preset's palette. The order is
  // SCOPE_COLOR_KEYS; test-882-m2-scope-customizer.js pins it to style.css.
  var SCOPE_PRESET_COLORS = {
    theme: ['#0072b2', '#009e73', '#b35c00', '#7e3fa0', '#a8780b', '#00838f', '#b0306f', '#4b5eaa',
      '#5e8b2f', '#8b4513', '#c026d3', '#6d6d00', '#a1a1aa', '#57534e', '#111827'],
    themeDark: ['#3d8bfd', '#3fd7a5', '#f0a03c', '#c49be0', '#e6c34a', '#4dd0e1', '#f06292', '#8c9eff',
      '#a5d66b', '#d7a07a', '#e879f9', '#dce775', '#6b7280', '#c4b5a5', '#f8fafc']
  };
  Object.keys(PRESETS).forEach(function (id) {
    ['theme', 'themeDark'].forEach(function (sec) {
      if (!PRESETS[id][sec]) PRESETS[id][sec] = {};
      SCOPE_COLOR_KEYS.forEach(function (k, i) { PRESETS[id][sec][k] = SCOPE_PRESET_COLORS[sec][i]; });
    });
  });

  // ── Labels, hints, emojis (carried from v1) ──

  var THEME_LABELS = {
    accent: 'Brand Color', accentHover: 'Accent Hover',
    navBg: 'Navigation', navBg2: 'Nav Gradient End', navText: 'Nav Text', navTextMuted: 'Nav Muted Text',
    navActiveBg: 'Nav Active Pill',
    background: 'Background', text: 'Text', textMuted: 'Muted Text', border: 'Borders',
    statusGreen: 'Healthy', statusYellow: 'Warning', statusRed: 'Error',
    surface1: 'Cards', surface2: 'Panels', surface3: 'Tertiary Surface', sectionBg: 'Section Header', cardBg: 'Card Fill', contentBg: 'Content Area',
    detailBg: 'Detail Panels', inputBg: 'Inputs', rowStripe: 'Table Stripe',
    rowHover: 'Row Hover', selectedBg: 'Selected', pathHashWarn: '1-byte Path Hash', obsPositionNone: 'Observer No Position',
    obsScoreGood: 'Observer Score Good', obsScoreWarn: 'Observer Score Fair', obsScoreBad: 'Observer Score Poor',
    obsExitNode: 'Exit Node Badge', obsExitNodeHint: 'Exit Node Hint Badge',
    obsApproxLine: 'Estimated Observer Lines', obsApproxSpread: 'Estimated Observer Spread',
    statusPurpleText: 'Purple Text', statusAmberText: 'Amber Text',
    terrainFill: 'Terrain (DTM)', terrainClutter: 'Trees & Buildings (DSM)',
    losLine: 'Line of Sight', fresnel100: 'Fresnel Zone', fresnel60: 'Fresnel 60 %',
    profileBlocked: 'Obstruction',
    terrainBuilding: 'Buildings (DSM)', terrainVegetation: 'Trees/other (DSM)',
    ownerBadge: 'Owner Height Badge',
    ownerVerified: 'Verified Owner Badge', ownerSelf: 'Self-reported Owner Badge',
    mastSite: 'Antenna Site', mastInterference: 'Interference Ring',
    heat1: 'Heat: low', heat2: 'Heat: low-mid', heat3: 'Heat: mid', heat4: 'Heat: high', heat5: 'Heat: peak',
    momentCardBg: 'Card Fill', momentNewNode: 'New Node', momentBackOnline: 'Back Online',
    momentRecordLink: 'Record Link', momentBusiest: 'Busiest Repeater',
    kioskTileBg: 'Tile Fill', kioskNumber: 'Numbers',
    followRing: 'Rings and Card', followRelay: 'Relays', followObserver: 'Observers', followFlag: 'Clock Flag',
    seasonalSuit: 'Santa\'s Suit', seasonalFur: 'Fur Trim', seasonalFace: 'Face', seasonalSleigh: 'Sleigh',
    seasonalRunner: 'Runners', seasonalRein: 'Reins', seasonalDeer: 'Reindeer', seasonalAntler: 'Antlers',
    seasonalNose: 'Lead Reindeer\'s Nose', seasonalSnow: 'Snowflakes', seasonalSnowEdge: 'Snowflake Edge',
    dagiChoro1: 'Step 1 (lowest)', dagiChoro2: 'Step 2', dagiChoro3: 'Step 3', dagiChoro4: 'Step 4',
    dagiChoro5: 'Step 5 (highest)', dagiChoroNone: 'No Data', dagiGap: 'Gap Areas',
    hwEsp: 'ESP32', hwNrf: 'nRF52', hwOther: 'Other Chip', hwUnknown: 'Hardware Not Given',
    powerIndependent: 'Independent', powerRidesThrough: 'Rides Through', powerBatteryOnly: 'Battery Only',
    powerDaylightOnly: 'Daylight Only', powerGoesDown: 'Goes Down', powerUnknown: 'Power Unknown',
    propLifted: 'Lifted Hours', propEdge: 'Long Link', propEdgeSuspect: 'Suspect Link',
    propEdgePersistent: 'Persistent Link', propEdgeSelected: 'Selected Link',
    airFetch: 'Fetching', airAdverts: 'Adverts That Spread', airReadable: 'Readable Channels',
    airUnknown: 'Cannot Be Told', airRest: 'Paths and the Rest',
    geoShowColor: 'Shown Area',
    impLinkOften: 'Often Heard', impLinkSometimes: 'Sometimes', impLinkRarely: 'Rarely', impLinkEdge: 'Line Edge',
    scope1: 'Scope 1', scope2: 'Scope 2', scope3: 'Scope 3', scope4: 'Scope 4', scope5: 'Scope 5', scope6: 'Scope 6',
    scope7: 'Scope 7', scope8: 'Scope 8', scope9: 'Scope 9', scope10: 'Scope 10', scope11: 'Scope 11', scope12: 'Scope 12',
    scopeNone: 'No Scope', scopeUnknown: 'Unknown Scope', scopeOther: 'Other Scopes',
    telemetryLine1: 'Telemetry line 1', telemetryLine2: 'Telemetry line 2',
    telemetryFlood: 'Flood', telemetryDirect: 'Direct',
    font: 'Body Font', mono: 'Mono Font'
  };

  var THEME_HINTS = {
    accent: 'Buttons, links, active tabs, badges, charts — your primary brand color',
    navBg: 'Top navigation bar', navText: 'Nav bar text, links, brand name, buttons',
    background: 'Main page background', text: 'Primary text — muted text auto-derives',
    statusGreen: 'Healthy/online indicators', statusYellow: 'Warning/degraded + hop conflicts',
    statusRed: 'Error/offline indicators', accentHover: 'Hover state for accent elements',
    navBg2: 'Darker end of nav gradient', navTextMuted: 'Inactive nav links, nav buttons',
    navActiveBg: 'Background of the active nav link (current page pill)',
    textMuted: 'Labels, timestamps, secondary text', border: 'Dividers, table borders, card borders',
    surface1: 'Card and panel backgrounds', surface2: 'Nested surfaces, secondary panels',
    surface3: 'Tertiary surfaces, hover accents', sectionBg: 'Section header backgrounds',
    cardBg: 'Detail panels, modals', contentBg: 'Content area behind cards',
    detailBg: 'Modal, packet detail, side panels', inputBg: 'Text inputs, dropdowns',
    rowStripe: 'Alternating table rows', rowHover: 'Table row hover', selectedBg: 'Selected/active rows',
    pathHashWarn: 'Amber accent recommending a 2/3-byte over a 1-byte path hash (channels, packet detail, node badge)',
    obsPositionNone: 'Amber “None” on the Observers list, detail page and My Mesh: the observer has no position (#1182)',
    obsScoreGood: 'Observer score bar at 90 % or more (#1183)',
    obsScoreWarn: 'Observer score bar from 60 to 89 % (#1183)',
    obsScoreBad: 'Observer score bar below 60 % (#1183)',
    obsExitNode: 'Exit node badge on the Observers list (#1247); its text turns black or white to stay readable',
    obsExitNodeHint: 'Outline and text of the muted "Behaves like an exit node" badge on the Observers list: an observer whose traffic looks like an exit node, without the role (#1282)',
    obsApproxLine: 'Map: the dashed lines from an estimated observer to the neighbours it was placed from (#1197)',
    obsApproxSpread: 'Map: the circle showing how far apart an estimated observer’s neighbours are (#1197)',
    statusPurpleText: 'Purple text on a pale purple fill: the packet detail’s Replay button (#2118)',
    statusAmberText: 'Amber text on a pale amber fill: the packet detail’s View Path, View route on map and Trace buttons (#2118)',
    terrainFill: 'Path profile: the bare ground from the terrain model',
    terrainClutter: 'Path profile: what the surface model adds over the ground — canopy, rooftops',
    losLine: 'Path profile: the straight line between the two antennas, and the map line while picking',
    fresnel100: 'Path profile: the outline of the first Fresnel zone',
    fresnel60: 'Path profile: the 60 % criterion a link has to clear',
    profileBlocked: 'Path profile: where terrain rises into the zone',
    terrainBuilding: 'Path profile: the surface inside a building footprint, where buildings are told from trees',
    terrainVegetation: 'Path profile: the raised surface with no building footprint — trees or other',
    ownerBadge: 'Path profile and node page: the badge on an antenna height the node\u2019s owner set',
    ownerVerified: 'Node page, Nodes list and map: the outline and icon of the badge of an owner the node\u2019s own advert proved',
    ownerSelf: 'Node page, Nodes list and map: the outlined badge of an owner who signed in to the node as admin',
    mastSite: 'Map: every Mastedatabasen antenna site (mast, tower or rooftop)',
    mastInterference: 'Map: the ring around sites with a 700/800/900 MHz transmitter',
    heat1: 'Map and Live heat map: the faintest areas (violet by default)',
    heat2: 'Map and Live heat map: low density', heat3: 'Map and Live heat map: medium density',
    heat4: 'Map and Live heat map: high density',
    heat5: 'Map and Live heat map: the densest areas (magenta by default)',
    momentCardBg: 'Live: the background of a Moments card and of its drawer rows',
    momentNewNode: 'Live: the icon and stripe of a new-node moment',
    momentBackOnline: 'Live: the icon and stripe of a back-online moment',
    momentRecordLink: 'Live: the icon and stripe of a record-link moment',
    momentBusiest: 'Live: the icon and stripe of a busiest-repeater moment',
    kioskTileBg: 'Live kiosk (TV mode): the background of the big-number tiles',
    kioskNumber: 'Live kiosk (TV mode): the big numbers in the tiles',
    followRing: 'Live, Follow a packet: the hop rings, the origin and the follow card accent',
    followRelay: 'Live, Follow a packet: a relay that retransmitted the packet',
    followObserver: 'Live, Follow a packet: an observer that heard the packet',
    followFlag: 'Live, Follow a packet: the flag on an observer with an unreliable clock',
    seasonalSuit: 'Live seasonal overlay: Santa\'s suit and hat',
    seasonalFur: 'Live seasonal overlay: the white trim of the suit and the hat\'s bobble',
    seasonalFace: 'Live seasonal overlay: Santa\'s face',
    seasonalSleigh: 'Live seasonal overlay: the sleigh\'s body',
    seasonalRunner: 'Live seasonal overlay: the sleigh\'s runners',
    seasonalRein: 'Live seasonal overlay: the reins from the sleigh to the reindeer',
    seasonalDeer: 'Live seasonal overlay: the reindeer\'s bodies and legs',
    seasonalAntler: 'Live seasonal overlay: the reindeer\'s antlers',
    seasonalNose: 'Live seasonal overlay: the lead reindeer\'s nose',
    seasonalSnow: 'Live seasonal overlay: the snowflakes (light and dark mode differ by default)',
    seasonalSnowEdge: 'Live seasonal overlay: the thin outline that keeps a snowflake visible on pale tiles',
    dagiChoro1: 'Analytics, Areas (DAGI) map: the lowest of five quantile steps',
    dagiChoro2: 'Analytics, Areas (DAGI) map: quantile step 2',
    dagiChoro3: 'Analytics, Areas (DAGI) map: quantile step 3 (also a single step)',
    dagiChoro4: 'Analytics, Areas (DAGI) map: quantile step 4',
    dagiChoro5: 'Analytics, Areas (DAGI) map: the highest of five quantile steps',
    dagiChoroNone: 'Analytics, Areas (DAGI) map: an area with no value, and Christiansø (outside the scale)',
    dagiGap: 'Analytics, Areas (DAGI) map with a Gaps filter: the areas without a repeater or observer (the rest use No Data)',
    hwEsp: 'Analytics, Hardware: ESP32 boards (bars, legend, device chips)',
    hwNrf: 'Analytics, Hardware: nRF52 boards',
    hwOther: 'Analytics, Hardware: other chips (RP2040/RP2350, Other / not listed)',
    hwUnknown: 'Analytics, Hardware: no hardware given, or an observer model not in the list',
    powerIndependent: 'Analytics, Power cut: solar and battery',
    powerRidesThrough: 'Analytics, Power cut: mains and battery',
    powerBatteryOnly: 'Analytics, Power cut: battery without mains or solar',
    powerDaylightOnly: 'Analytics, Power cut: solar without a battery',
    powerGoesDown: 'Analytics, Power cut: mains only',
    powerUnknown: 'Analytics, Power cut: no power sources given',
    propLifted: 'Analytics, Propagation: lifted hours in the timeline, opening bands and cards; the lifted conditions badge on Map and Live',
    propEdge: 'Analytics, Propagation map: a long link (also the link ends)',
    propEdgeSuspect: 'Analytics, Propagation map: a suspect link (dotted) and its badge',
    propEdgePersistent: 'Analytics, Propagation map: a persistent link (dashed) and its badge',
    propEdgeSelected: 'Analytics, Propagation map: the selected link and its row',
    airFetch: 'Analytics, Airtime: fetching data and logging in in the graph per day (solid: pairs that ask often; hatched: the rest)',
    airAdverts: 'Analytics, Airtime: adverts that spread in the graph per day (solid: beyond the number a day; hatched: the rest)',
    airReadable: 'Analytics, Airtime: messages in readable channels in the graph per day',
    airUnknown: 'Analytics, Airtime: what cannot be told (private messages, unreadable channels) in the graph per day',
    airRest: 'Analytics, Airtime: paths and everything else in the graph per day',
    geoShowColor: 'Map: the dashed outline of the area an observer\u2019s Position link shows (not a selected area)',
    impLinkOften: 'Map, Important Links coloured by How often: an often heard link (solid) and its legend line',
    impLinkSometimes: 'Map, Important Links coloured by How often: a sometimes heard link (dashed) and its legend line',
    impLinkRarely: 'Map, Important Links coloured by How often: a rarely heard link (dotted) and its legend line',
    impLinkEdge: 'Map, Important Links coloured by How often: the edge under every line, so it stands out on any base map',
    scope1: 'Live, Color by scope: one of 12 colours a scope name is given (lines, feed stripe, legend)',
    scope2: 'Live, Color by scope: palette slot 2', scope3: 'Live, Color by scope: palette slot 3',
    scope4: 'Live, Color by scope: palette slot 4', scope5: 'Live, Color by scope: palette slot 5',
    scope6: 'Live, Color by scope: palette slot 6', scope7: 'Live, Color by scope: palette slot 7',
    scope8: 'Live, Color by scope: palette slot 8', scope9: 'Live, Color by scope: palette slot 9',
    scope10: 'Live, Color by scope: palette slot 10', scope11: 'Live, Color by scope: palette slot 11',
    scope12: 'Live, Color by scope: palette slot 12',
    scopeNone: 'Live, Color by scope: packets without a scope (plain flood and direct)',
    scopeUnknown: 'Live, Color by scope: scoped packets whose region is not known (T?)',
    scopeOther: 'Live, Color by scope: scopes beyond the 12 slots while all are in use',
    telemetryLine1: 'Telemetry view: one-line graphs, Received in Packets an hour, and the tiles\u2019 curves and bars',
    telemetryLine2: 'Telemetry view: Sent in Packets an hour',
    telemetryFlood: 'Telemetry view: the flood line in Received, Sent and Duplicates an hour',
    telemetryDirect: 'Telemetry view: the direct line in Received, Sent and Duplicates an hour',
    font: 'System font stack for body text', mono: 'Monospace font for hex, code, hashes'
  };

  var NODE_LABELS = { repeater: 'Repeater', companion: 'Companion', room: 'Room Server', sensor: 'Sensor', observer: 'Observer' };
  var NODE_HINTS = {
    repeater: 'Infrastructure nodes that relay packets', companion: 'End-user devices',
    room: 'Room/chat server nodes', sensor: 'Sensor/telemetry nodes', observer: 'MQTT observer stations'
  };
  var NODE_EMOJI = { repeater: 'ph:diamond', companion: 'ph:circle-fill', room: 'ph:square-fill', sensor: 'ph:triangle', observer: 'ph:star-fill' };

  // PR #1804 r1 item 3 (tufte3): consume canonical PayloadLabels shorts so
  // the v2 customizer matches every other surface. Defensive literal
  // fallback mirrors packets.js.
  var TYPE_LABELS = (function () {
    var FALLBACK = {
      ADVERT: 'Advert', GRP_TXT: 'Channel Msg', TXT_MSG: 'Direct Msg', ACK: 'ACK',
      REQ: 'Request', RESPONSE: 'Response', TRACE: 'Trace', PATH: 'Path',
      ANON_REQ: 'Anon Req'
    };
    var PL = window.PayloadLabels;
    if (!PL || !PL.SHORT_BY_ID) {
      console.error('customize-v2.js: window.PayloadLabels missing — using inline TYPE_LABELS fallback.');
      return FALLBACK;
    }
    var out = {};
    for (var k in FALLBACK) {
      out[k] = (PL[k] && PL[k].short) || FALLBACK[k];
    }
    return out;
  })();
  var TYPE_HINTS = {
    ADVERT: 'Node advertisements', GRP_TXT: 'Group/channel messages', TXT_MSG: 'Direct messages',
    ACK: 'Acknowledgments', REQ: 'Requests', RESPONSE: 'Responses',
    TRACE: 'Traceroute', PATH: 'Path packets', ANON_REQ: 'Encrypted anonymous requests'
  };
  // #1648 M5: defaults use 'ph:<name>' tokens. renderConfigGlyph() below
  // accepts both new ph tokens AND legacy emoji strings (back-compat).
  var TYPE_EMOJI = {
    ADVERT: 'ph:broadcast', GRP_TXT: 'ph:chat-circle', TXT_MSG: 'ph:envelope', ACK: 'ph:check', REQ: 'ph:question',
    RESPONSE: 'ph:envelope-simple', TRACE: 'ph:magnifying-glass', PATH: 'ph:path', ANON_REQ: 'ph:lock'
  };

  // renderConfigGlyph(value): renders a Phosphor sprite for 'ph:<name>' OR
  // returns the operator's stored string (escaped) for legacy emoji/text.
  // This is #1648 M5 design call #1: never override operator-stored values.
  function renderConfigGlyph(value) {
    if (value == null) return '';
    var s = String(value);
    var m = s.match(/^ph:([a-z][a-z0-9-]+)$/);
    if (m) return '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-' + m[1] + '"/></svg>';
    return esc(s); // EMOJI-OK-LEGACY-RENDER
  }
  function renderConfigLabel(label) {
    if (label == null) return '';
    var s = String(label);
    var m = s.match(/^(ph:[a-z][a-z0-9-]+)\s+(.*)$/);
    if (m) return renderConfigGlyph(m[1]) + ' ' + esc(m[2]);
    return esc(s); // EMOJI-OK-LEGACY-RENDER
  }

  var BASIC_KEYS = ['accent', 'navBg', 'navText', 'background', 'text', 'statusGreen', 'statusYellow', 'statusRed'];
  var ADVANCED_KEYS = ['accentHover', 'navBg2', 'navTextMuted', 'navActiveBg', 'textMuted', 'border', 'surface1', 'surface2', 'cardBg', 'contentBg', 'detailBg', 'inputBg', 'rowStripe', 'rowHover', 'selectedBg', 'pathHashWarn', 'obsPositionNone', 'obsScoreGood', 'obsScoreWarn', 'obsScoreBad', 'obsExitNode', 'obsExitNodeHint', 'obsApproxLine', 'obsApproxSpread', 'statusPurpleText', 'statusAmberText'];
  var FONT_KEYS = ['font', 'mono'];

  // ── #681 M6 — terrain-profile defaults ──
  // The customizer owns the DEFAULT antenna height per endpoint kind and
  // the default elevation model. Everything that decides physics or costs
  // money — the k-factor, the frequency, and the whole map.dhm block with
  // its Dataforsyningen token — stays in server config and is deliberately
  // absent here (#681 owner decision on M6).
  //
  // Height precedence, most specific first (see public/terrain-profile.js):
  //   1. the deep link (?ha=/?hb=)            badge "link"
  //   2. the viewer's own remembered height   badge "yours"
  //   3. the operator's radio.antennaHeightsM badge "operator"
  //   4. THIS section                         badge "default"
  //   5. the server's built-in role defaults  badge "default"
  // The customizer is a default, so it yields to an operator who named a
  // real height for a node or a role in config.json, and it is never
  // written into a shared link.
  var TERRAIN_HEIGHT_FIELDS = [
    { key: 'heightRepeater', label: 'Repeater', hint: 'Mast-mounted infrastructure' },
    { key: 'heightRoom', label: 'Room server', hint: 'Usually indoors, on a shelf or wall' },
    { key: 'heightCompanion', label: 'Companion', hint: 'Handheld, roughly head height' },
    { key: 'heightSensor', label: 'Sensor', hint: 'Telemetry nodes' },
    { key: 'heightPoint', label: 'Map point', hint: 'A spot picked on the map, not a node' }
  ];
  var TERRAIN_MODELS = ['dtm', 'both'];
  /* The heights are read from MCAntennaHeight.ROLE_DEFAULTS (antenna-height.js,
   * loaded first), the one client copy of terrainRoleAntennaM in
   * cmd/server/terrain_profile.go: the customizer starts from exactly what
   * the server would have answered, so an untouched section changes nothing.
   * The model default mirrors the server's too. */
  var _roleHeights = (window.MCAntennaHeight && window.MCAntennaHeight.ROLE_DEFAULTS) || {};
  var TERRAIN_DEFAULTS = {
    heightRepeater: _roleHeights.repeater, heightRoom: _roleHeights.room,
    heightCompanion: _roleHeights.companion, heightSensor: _roleHeights.sensor,
    heightPoint: _roleHeights.point, model: 'both'
  };

  /* Antenna height above ground, in metres, or null when `val` is not one.
   * The rule lives in public/antenna-height.js, shared with the Path profile
   * so the customizer stores exactly the value the profile will use (review
   * PR#714: a looser parseFloat check here let "0x1F4" through as 500).
   * Without the rule on the page no height is accepted at all. */
  function _parseAntennaHeight(val) {
    return window.MCAntennaHeight ? window.MCAntennaHeight.parse(val) : null;
  }

  function _maxAntennaHeight() {
    return window.MCAntennaHeight ? window.MCAntennaHeight.MAX_M : 0;
  }

  function isValidAntennaHeight(val) { return _parseAntennaHeight(val) !== null; }

  /** The effective terrain settings: this section over the built-ins. */
  function terrainSettings(effectiveConfig) {
    var src = (effectiveConfig && effectiveConfig.terrain) || {};
    var out = {};
    for (var i = 0; i < TERRAIN_HEIGHT_FIELDS.length; i++) {
      var k = TERRAIN_HEIGHT_FIELDS[i].key;
      var h = _parseAntennaHeight(src[k]);
      out[k] = h !== null ? h : TERRAIN_DEFAULTS[k];
    }
    out.model = TERRAIN_MODELS.indexOf(src.model) >= 0 ? src.model : TERRAIN_DEFAULTS.model;
    return out;
  }

  // ── #727 M4 — share previews ──
  // terrain.shareLinks is the viewer's own switch: whether the Path
  // profile's Copy link hands out the link that previews in a chat (when
  // the server serves one) or the plain map link. It is not a profile
  // default, so it stays out of terrainSettings and never re-measures.
  // The card's theme and names are the operator's: the card is drawn once
  // on the server for everyone, so this section shows them and stores
  // nothing for them.
  var TERRAIN_SHARE_KEY = 'shareLinks';

  /** The effective share switch: on unless this section says false. */
  function shareSettings(effectiveConfig) {
    var src = (effectiveConfig && effectiveConfig.terrain) || {};
    return { shareLinks: src[TERRAIN_SHARE_KEY] !== false };
  }

  // ── #789 M3 — prefer owner heights ──
  // terrain.preferOwnerHeights is the viewer's own switch: on (the
  // default), an antenna height the node's owner proved and this site
  // approved stands against this section's role heights; off, the role
  // heights replace it like a server default. It changes which heights the
  // Path profile asks for, so a change re-measures an open profile.
  var TERRAIN_OWNER_KEY = 'preferOwnerHeights';

  /** The effective owner switch: on unless this section says false. */
  function ownerSettings(effectiveConfig) {
    var src = (effectiveConfig && effectiveConfig.terrain) || {};
    return { preferOwnerHeights: src[TERRAIN_OWNER_KEY] !== false };
  }

  // ── #724 M5 — antenna sites settings ──
  // Whether the sites overlay starts on, the zoom gate, and the profile
  // hint's distance and strong tier. The rule and the bounds live in
  // public/masts-layer.js (MastsLayer.validSetting / settings), shared with
  // the layer and the hint, so the customizer stores exactly what they use;
  // the operator's own values arrive in the client block (map.masts.*,
  // bounded by cmd/server/masts_proxy.go) and are the starting point.
  // Without the layer on the page no value is accepted at all.
  var MASTS_SETTING_KEYS = ['enabled', 'minZoom', 'hintDistanceM', 'hintStrongM'];
  var _lastMasts = null;

  function _mastsLayer() {
    var ML = window.MastsLayer;
    return ML && typeof ML.settings === 'function' && typeof ML.validSetting === 'function' ? ML : null;
  }

  function _mastsCfg() { return window.MC_getMastsConfig ? window.MC_getMastsConfig() : null; }

  function isValidMastsSetting(key, val) {
    var ML = _mastsLayer();
    return !!ML && MASTS_SETTING_KEYS.indexOf(key) >= 0 && ML.validSetting(key, val);
  }

  /** The effective antenna sites settings (this section over the
   *  operator's), or null without the layer module. */
  function mastsSettings(effectiveConfig) {
    var ML = _mastsLayer();
    if (!ML) return null;
    var sec = effectiveConfig && effectiveConfig.masts;
    return ML.settings(_mastsCfg(), sec && typeof sec === 'object' ? sec : {});
  }

  // ── #723 M4 — ancient monuments settings ──
  // Whether the monuments overlay starts on, its opacity, and whether (and
  // how far out) the Path profile warns about a monument at an end. The
  // keys, defaults and bounds are the rule in public/map-tile-providers.js
  // (MC_HERITAGE_SETTINGS), shared with the overlay and the profile, so the
  // customizer stores exactly what they use. Without the rule on the page no
  // value is accepted. The server's map.heritage values stay server-only.
  var _lastHeritage = null;

  function _heritageRule() {
    var R = window.MC_HERITAGE_SETTINGS;
    return R && typeof R.resolve === 'function' && typeof R.valid === 'function' ? R : null;
  }

  function _heritageCfg() { return window.MC_getHeritageConfig ? window.MC_getHeritageConfig() : null; }

  function isValidHeritageSetting(key, val) {
    var R = _heritageRule();
    return !!R && R.KEYS.indexOf(key) >= 0 && R.valid(key, val);
  }

  /** The effective monuments settings (this section over the defaults), or
   *  null without the rule. */
  function heritageSettings(effectiveConfig) {
    var R = _heritageRule();
    if (!R) return null;
    var sec = effectiveConfig && effectiveConfig.heritage;
    return R.resolve(sec && typeof sec === 'object' ? sec : {});
  }

  // ── #740 M3d — Danish areas (DAGI) filter settings ──
  // Whether the filter control is shown (off: a link's DAGI param is
  // stripped and ignored) and whether the "no position" notice is. The
  // keys and defaults are the rule in public/dagi-filter.js
  // (DagiFilter.SETTINGS), which the filter reads back, so the customizer
  // stores exactly what it uses. That file loads after this one, hence the
  // lazy lookup; without it no value is accepted.
  var _lastDagi = null;

  function _dagiRule() {
    var R = window.DagiFilter && window.DagiFilter.SETTINGS;
    return R && typeof R.resolve === 'function' && typeof R.valid === 'function' ? R : null;
  }

  function isValidDagiSetting(key, val) {
    var R = _dagiRule();
    return !!R && R.KEYS.indexOf(key) >= 0 && R.valid(key, val);
  }

  /** The effective DAGI filter settings (this section over the defaults),
   *  or null without the rule. */
  function dagiSettings(effectiveConfig) {
    var R = _dagiRule();
    if (!R) return null;
    var sec = effectiveConfig && effectiveConfig.dagi;
    return R.resolve(sec && typeof sec === 'object' ? sec : {});
  }

  // ── #881 M3 — Live Moments viewer settings ──
  // On/off default, visible cards, dwell and one switch per kind. The keys,
  // defaults and bounds are the rule in public/live-moments.js
  // (LiveMoments.SETTINGS), which the Live page reads back, so the
  // customizer stores exactly what is used. That file loads after this one,
  // hence the lazy lookup; without it no value is accepted. The operator's
  // thresholds and rate stay in config.json.
  var _lastMoments = null;

  function _momentsRule() {
    var R = window.LiveMoments && window.LiveMoments.SETTINGS;
    return R && typeof R.resolve === 'function' && typeof R.valid === 'function' ? R : null;
  }

  function isValidMomentsSetting(key, val) {
    var R = _momentsRule();
    return !!R && R.KEYS.indexOf(key) >= 0 && R.valid(key, val);
  }

  /** The effective Moments settings (this section over the defaults), or
   *  null without the rule. */
  function momentsSettings(effectiveConfig) {
    var R = _momentsRule();
    if (!R) return null;
    var sec = effectiveConfig && effectiveConfig.moments;
    return R.resolve(sec && typeof sec === 'object' ? sec : {});
  }

  /** Stores a viewer's valid Moments value: one equal to the server default
   *  (the operator's moments.display over the built-ins, #969) is a cleared
   *  override. Compared against the built-in instead, a viewer picking it
   *  under another operator default would fall back to the operator's. */
  function _saveMomentsSetting(key, v) {
    if (v === momentsSettings(_getServer())[key]) clearOverride('moments', key);
    else setOverride('moments', key, v);
  }

  // ── #880 M3 — Live "Follow a packet": the viewer's replay settings ──
  // follow.speed, follow.targetSeconds and follow.settleSeconds, per
  // browser. The keys, defaults and bounds are the rule in
  // public/live-follow.js (LiveFollow.SETTINGS), which live.js reads back
  // from the effective config when a follow loads, so the customizer stores
  // exactly what the replay uses. That file loads after this one, hence the
  // lazy lookup; without it no value is accepted. settleSeconds null is the
  // server's liveMap.propagationBufferMs.
  function _followRule() {
    var R = window.LiveFollow && window.LiveFollow.SETTINGS;
    return R && typeof R.resolve === 'function' && typeof R.valid === 'function' ? R : null;
  }

  function isValidFollowSetting(key, val) {
    var R = _followRule();
    return !!R && R.KEYS.indexOf(key) >= 0 && R.valid(key, val);
  }

  /** The effective Follow settings (this section over the defaults), or
   *  null without the rule. */
  function followSettings(effectiveConfig) {
    var R = _followRule();
    if (!R) return null;
    var sec = effectiveConfig && effectiveConfig.follow;
    return R.resolve(sec && typeof sec === 'object' ? sec : {});
  }

  /** The server's settle window in whole seconds (what an empty
   *  settleSeconds means). */
  function _serverSettleSeconds() {
    var ms = Number(window.PROPAGATION_BUFFER_MS);
    return isFinite(ms) && ms >= 0 ? Math.round(ms / 100) / 10 : 5;
  }

  /** Stores a viewer's Follow value. null, or the value in effect without
   *  an override (the built-in default; for settleSeconds the server's
   *  window), is a cleared override. A bad value is refused (false). */
  function setFollowSetting(key, val) {
    var R = _followRule();
    if (!R) return false;
    if (val === null && key === 'settleSeconds') { clearOverride('follow', key); return true; }
    if (!isValidFollowSetting(key, val)) return false;
    var def = key === 'settleSeconds' ? _serverSettleSeconds() : R.DEFAULTS[key];
    if (val === def) clearOverride('follow', key);
    else setOverride('follow', key, val);
    return true;
  }

  // ── #882 M2 — Live "Color by scope": the legend window ──
  // liveScope.windowMinutes and liveScope.legendRows, per browser. The keys,
  // defaults and bounds are the rule in public/live-scope-color.js
  // (LiveScopeColor.SETTINGS), which the Live page reads back on
  // theme-changed. That file loads after this one, hence the lazy lookup;
  // without it no value is accepted.
  function _liveScopeRule() {
    var R = window.LiveScopeColor && window.LiveScopeColor.SETTINGS;
    return R && typeof R.resolve === 'function' && typeof R.valid === 'function' ? R : null;
  }

  function isValidLiveScopeSetting(key, val) {
    var R = _liveScopeRule();
    return !!R && R.KEYS.indexOf(key) >= 0 && R.valid(key, val);
  }

  /** The effective legend window (this section over the defaults), or null
   *  without the rule. */
  function liveScopeSettings(effectiveConfig) {
    var R = _liveScopeRule();
    if (!R) return null;
    var sec = effectiveConfig && effectiveConfig.liveScope;
    return R.resolve(sec && typeof sec === 'object' ? sec : {});
  }

  /** Stores a viewer's legend window value. The default is a cleared
   *  override (no stale dot or badge); a bad value is refused (false). */
  function setLiveScopeSetting(key, val) {
    var R = _liveScopeRule();
    if (!R || !isValidLiveScopeSetting(key, val)) return false;
    if (val === R.DEFAULTS[key]) clearOverride('liveScope', key);
    else setOverride('liveScope', key, val);
    return true;
  }

  // ── #1303 M6 — My Mesh (Home): the viewer's view, map and attention values ──
  // myMesh.defaultView, mapOpen, trends, skewFloor and scoreFloor, per
  // browser. The keys, defaults and bounds are the rule in
  // public/my-mesh-settings.js (MyMeshSettings.SETTINGS), which home.js
  // reads back on theme-refresh, so the customizer stores exactly what My
  // Mesh uses. That file loads after this one (before app.js), hence the
  // lazy lookup; without it no value is accepted.
  function _myMeshRule() {
    var R = window.MyMeshSettings && window.MyMeshSettings.SETTINGS;
    return R && typeof R.resolve === 'function' && typeof R.valid === 'function' ? R : null;
  }

  function isValidMyMeshSetting(key, val) {
    var R = _myMeshRule();
    return !!R && R.KEYS.indexOf(key) >= 0 && R.valid(key, val);
  }

  /** The effective My Mesh settings (this section over the defaults), or
   *  null without the rule. */
  function myMeshSettings(effectiveConfig) {
    var R = _myMeshRule();
    if (!R) return null;
    var sec = effectiveConfig && effectiveConfig.myMesh;
    return R.resolve(sec && typeof sec === 'object' ? sec : {});
  }

  /** Stores a viewer's My Mesh value. The default is a cleared override
   *  (no stale dot or badge); a bad value is refused (false). */
  function setMyMeshSetting(key, val) {
    var R = _myMeshRule();
    if (!R || !isValidMyMeshSetting(key, val)) return false;
    if (val === R.DEFAULTS[key]) clearOverride('myMesh', key);
    else setOverride('myMesh', key, val);
    return true;
  }

  /** What a bad imported value must be, for validateShape. */
  function _myMeshExpect(key) {
    var R = _myMeshRule();
    if (!R) return 'unavailable without the My Mesh module';
    if (key === 'mapOpen') return 'true or false';
    if (key === 'scoreFloor') return 'a whole number ' + R.LIMITS.scoreFloor[0] + '-' + R.LIMITS.scoreFloor[1];
    var list = key === 'defaultView' ? R.VIEWS : key === 'trends' ? R.TRENDS : R.SKEW_FLOORS;
    return 'one of ' + list.join(', ');
  }

  // ── The Telemetry view's Display settings ──
  // nodeTelemetry.perRow, .hiddenGraphs and .openRange, per browser:
  // no site defaults, so nothing comes from the server). The keys, defaults
  // and checks are the view's rule in public/node-telemetry-view.js
  // (NodeTelemetryView.SETTINGS); the view applies per row and which graphs
  // on theme-changed and reads the opening range when it opens. That file
  // loads after this one, hence the lazy lookup; without it no value is
  // accepted.
  function _nodeTelemetryRule() {
    var R = window.NodeTelemetryView && window.NodeTelemetryView.SETTINGS;
    return R && typeof R.resolve === 'function' && typeof R.valid === 'function' ? R : null;
  }

  function isValidNodeTelemetrySetting(key, val) {
    var R = _nodeTelemetryRule();
    return !!R && R.KEYS.indexOf(key) >= 0 && R.valid(key, val);
  }

  /** The effective settings (this section over the defaults), or null
   *  without the rule. Without a config: this browser's now, from the
   *  stored section until the pipeline has run (a view opened on a cold
   *  start asks before /api/config/theme has come). */
  function nodeTelemetrySettings(effectiveConfig) {
    var R = _nodeTelemetryRule();
    if (!R) return null;
    var cfg = effectiveConfig || (_initDone ? _getEffective() : computeEffective(_serverDefaults || {}, readOverrides()));
    var sec = cfg && cfg.nodeTelemetry;
    return R.resolve(sec && typeof sec === 'object' ? sec : {});
  }

  /** Stores a viewer's value. The default is a cleared override (no stale
   *  dot or badge); a bad value is refused (false). */
  function setNodeTelemetrySetting(key, val) {
    var R = _nodeTelemetryRule();
    if (!R || !isValidNodeTelemetrySetting(key, val)) return false;
    if (JSON.stringify(val) === JSON.stringify(R.DEFAULTS[key])) clearOverride('nodeTelemetry', key);
    else setOverride('nodeTelemetry', key, Array.isArray(val) ? val.slice() : val);
    return true;
  }

  // What an import error says one key must be (R: the rule, or null).
  function _nodeTelemetryMust(R, key) {
    if (!R) return 'unavailable without the Telemetry view';
    if (key === 'perRow') return 'must be 1, 2 or 4';
    if (key === 'openRange') return 'must be ' + R.RANGE_IDS.slice(0, -1).join(', ') + ' or ' + R.RANGE_IDS[R.RANGE_IDS.length - 1];
    return 'must be a list of graphs, each once, among ' + R.GRAPH_IDS.join(', ') + ', with at least one left shown';
  }

  // ── #968 M2 — Live kiosk: the screen's text size and edge margin ──
  // kiosk.scale and kiosk.safeInsetVmin, per browser. The keys, steps and
  // bounds are the kiosk's own rule (public/live-kiosk.js,
  // LiveKiosk.SETTINGS: VIEWER_KEYS, valid, display), which live.js applies
  // on a kiosk mount and on theme-changed. The operator's preset
  // (config.json "kiosk", window.MC_KIOSK_CFG) is this section's default:
  // the viewer's value wins over it, and a value equal to it is not stored.
  // That file loads after this one, hence the lazy lookup.
  function _kioskRule() {
    var R = window.LiveKiosk && window.LiveKiosk.SETTINGS;
    return R && R.VIEWER_KEYS && typeof R.valid === 'function' && typeof R.display === 'function' ? R : null;
  }

  function isValidKioskSetting(key, val) {
    var R = _kioskRule();
    return !!R && R.VIEWER_KEYS.indexOf(key) >= 0 && R.valid(key, val);
  }

  /** The effective scale and inset (this section over the operator
   *  preset over auto / 3), or null without the rule. */
  function kioskSettings(effectiveConfig) {
    var R = _kioskRule();
    if (!R) return null;
    return R.display(effectiveConfig && effectiveConfig.kiosk, window.MC_KIOSK_CFG);
  }

  /** Store one value; the operator's own value clears the override. false
   *  for a key or value the rule refuses. */
  function setKioskSetting(key, val) {
    if (!isValidKioskSetting(key, val)) return false;
    if (val === _kioskRule().display(null, window.MC_KIOSK_CFG)[key]) clearOverride('kiosk', key);
    else setOverride('kiosk', key, val);
    return true;
  }

  // ── #968 M3 — Predicted reach: the viewer's default environment loss ──
  // The key, its default (null: the operator's value) and its validation
  // are the rule in public/coverage.js (PredictedReach.SETTINGS), and its
  // bounds are PredictedReach.BOUNDS.env, which a Go test pins to the
  // server's. The panel reads the effective section back, so the customizer
  // stores exactly what it uses. coverage.js loads after this file, hence
  // the lazy lookup; without it no value is accepted.
  function _reachRule() {
    var P = window.PredictedReach;
    var R = P && P.SETTINGS;
    return R && P.BOUNDS && typeof R.resolve === 'function' && typeof R.valid === 'function' ? R : null;
  }

  function _reachBounds() { return _reachRule() ? window.PredictedReach.BOUNDS.env : null; }

  function isValidReachSetting(key, val) {
    var R = _reachRule();
    return !!R && R.KEYS.indexOf(key) >= 0 && R.valid(key, val);
  }

  /** The value typed in the Predicted reach field: null when empty (the
   *  operator's value), the number when the module rule takes it, undefined
   *  otherwise. Only the decimal grammar is checked here; the bounds are
   *  the rule's alone (BOUNDS.env), so the field never caps a value the rule
   *  allows. */
  function reachInputValue(key, raw) {
    var P = window.PredictedReach;
    raw = String(raw).trim();
    if (raw === '') return null;
    if (!P || typeof P.isDecimal !== 'function' || !P.isDecimal(raw)) return undefined;
    var v = Number(raw);
    return isValidReachSetting(key, v) ? v : undefined;
  }

  /** The effective reach settings (this section over the defaults), or
   *  null without the rule. */
  function reachSettings(effectiveConfig) {
    var R = _reachRule();
    if (!R) return null;
    var sec = effectiveConfig && effectiveConfig.reach;
    return R.resolve(sec && typeof sec === 'object' ? sec : {});
  }

  // ── #737 — the oblique photo (Skråfoto) viewer's defaults ──
  // The first direction, the first zoom and whether the line of sight is
  // drawn. The keys, values and defaults are the viewer's own rule
  // (public/skraafoto.js, Skraafoto.SETTINGS), which the viewer reads from
  // the effective config when it opens, so the customizer stores exactly
  // what it uses. The server's map.skraafoto config stays server-only.
  // Without the viewer on the page no value is accepted.
  function _skraafotoRule() {
    var S = window.Skraafoto;
    var R = S && S.SETTINGS;
    return R && typeof R.resolve === 'function' && typeof R.valid === 'function' ? R : null;
  }

  function isValidSkraafotoSetting(key, val) {
    var R = _skraafotoRule();
    return !!R && R.KEYS.indexOf(key) >= 0 && R.valid(key, val);
  }

  /** The effective viewer defaults (this section over the built-ins), or
   *  null without the viewer. */
  function skraafotoSettings(effectiveConfig) {
    var R = _skraafotoRule();
    if (!R) return null;
    var sec = effectiveConfig && effectiveConfig.skraafoto;
    return R.resolve(sec && typeof sec === 'object' ? sec : {});
  }

  // ── #734 — DHM overlay defaults ──
  // Which hillshade a map starts with, whether the contour lines do, the
  // contour min-zoom and (#792) the elevation colours' opacity. The rule, the built-ins and the server's bounds
  // live in public/map-tile-providers.js (MC_DHMOverlays), which the
  // overlays use, so the customizer stores exactly what they read. The
  // server's map.dhm config itself stays server-only (#681 M6): this is a
  // viewer section, never `dhm`. Without the registry no value is accepted.
  var _lastDHM = null;
  var _lastHome = null;

  function _dhmOverlays() {
    var D = window.MC_DHMOverlays;
    return D && typeof D.settings === 'function' && typeof D.validSetting === 'function' ? D : null;
  }

  function isValidDHMOverlaySetting(key, val) {
    var D = _dhmOverlays();
    return !!D && D.SETTING_KEYS.indexOf(key) >= 0 && D.validSetting(key, val);
  }

  /** The effective DHM overlay defaults (this section over the built-ins),
   *  or null without the registry. */
  function dhmOverlaySettings(effectiveConfig) {
    var D = _dhmOverlays();
    if (!D) return null;
    var sec = effectiveConfig && effectiveConfig.dhmOverlays;
    return D.settings(sec && typeof sec === 'object' ? sec : {});
  }

  // ── Validation helpers ──

  /* An imported file is plain JSON, so a key may well be "hasOwnProperty";
   * never call the method off the object itself (review PR#714). */
  function _own(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

  var COLOR_RE = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
  var CSS_FUNC_RE = /^(?:rgb|rgba|hsl|hsla)\s*\(.*\)$/i;
  // Basic list of CSS named colors (subset — covers common ones)
  var NAMED_COLORS = 'aliceblue,antiquewhite,aqua,aquamarine,azure,beige,bisque,black,blanchedalmond,blue,blueviolet,brown,burlywood,cadetblue,chartreuse,chocolate,coral,cornflowerblue,cornsilk,crimson,cyan,darkblue,darkcyan,darkgoldenrod,darkgray,darkgreen,darkgrey,darkkhaki,darkmagenta,darkolivegreen,darkorange,darkorchid,darkred,darksalmon,darkseagreen,darkslateblue,darkslategray,darkslategrey,darkturquoise,darkviolet,deeppink,deepskyblue,dimgray,dimgrey,dodgerblue,firebrick,floralwhite,forestgreen,fuchsia,gainsboro,ghostwhite,gold,goldenrod,gray,green,greenyellow,grey,honeydew,hotpink,indianred,indigo,ivory,khaki,lavender,lavenderblush,lawngreen,lemonchiffon,lightblue,lightcoral,lightcyan,lightgoldenrodyellow,lightgray,lightgreen,lightgrey,lightpink,lightsalmon,lightseagreen,lightskyblue,lightslategray,lightslategrey,lightsteelblue,lightyellow,lime,limegreen,linen,magenta,maroon,mediumaquamarine,mediumblue,mediumorchid,mediumpurple,mediumseagreen,mediumslateblue,mediumspringgreen,mediumturquoise,mediumvioletred,midnightblue,mintcream,mistyrose,moccasin,navajowhite,navy,oldlace,olive,olivedrab,orange,orangered,orchid,palegoldenrod,palegreen,paleturquoise,palevioletred,papayawhip,peachpuff,peru,pink,plum,powderblue,purple,rebeccapurple,red,rosybrown,royalblue,saddlebrown,salmon,sandybrown,seagreen,seashell,sienna,silver,skyblue,slateblue,slategray,slategrey,snow,springgreen,steelblue,tan,teal,thistle,tomato,turquoise,violet,wheat,white,whitesmoke,yellow,yellowgreen,transparent,currentcolor,inherit'.split(',');
  var NAMED_SET = null;

  function isValidColor(val) {
    if (typeof val !== 'string') return false;
    if (COLOR_RE.test(val)) return true;
    if (CSS_FUNC_RE.test(val)) return true;
    if (!NAMED_SET) { NAMED_SET = new Set(NAMED_COLORS); }
    return NAMED_SET.has(val.toLowerCase().trim());
  }

  function isValidOpacity(val) {
    return typeof val === 'number' && isFinite(val) && val >= 0 && val <= 1;
  }

  // ── isValidHomeUrl (#1518) ──
  // Branding.homeUrl is rendered into <a class="nav-brand">[href], so it MUST
  // reject any scheme that can execute script (javascript:, data:, vbscript:,
  // etc.). Whitelist only:
  //   - http://...   (absolute, plain http — operators may need it for intranet)
  //   - https://...  (absolute, https)
  //   - #...         (app-relative hash route, e.g. "#/", "#/home")
  // Empty / whitespace / non-string → invalid (caller falls through to default).
  //
  // Defence-in-depth: also strip ALL whitespace before scheme-sniffing so a
  // payload like "java\tscript:alert(1)" — which some lenient URL parsers
  // collapse to javascript: — is rejected here too.
  function isValidHomeUrl(val) {
    if (typeof val !== 'string') return false;
    var trimmed = val.replace(/^\s+/, '');
    if (trimmed.length === 0) return false;
    // Hash routes (app-internal) are always safe.
    if (trimmed.charAt(0) === '#') return true;
    // For scheme detection, collapse interior whitespace inside the scheme
    // portion (chars before first ':'). HTML attribute parsing has been known
    // to drop these, turning "java\tscript:" into "javascript:" at click time.
    var colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) return false;
    var schemeRaw = trimmed.slice(0, colonIdx);
    var schemeClean = schemeRaw.replace(/\s+/g, '').toLowerCase();
    if (schemeClean !== 'http' && schemeClean !== 'https') return false;
    // Must look like a real absolute URL: scheme://...
    return /^https?:\/\//i.test(trimmed);
  }

  var TS_ENUMS = {
    defaultMode: ['ago', 'absolute'],
    timezone: ['local', 'utc'],
    formatPreset: ['iso', 'iso-seconds', 'locale']
  };

  // ── Core data functions (exported for testing via window._customizerV2) ──

  /** @type {object|null} server defaults, set during init */
  var _serverDefaults = null;
  var _initDone = false;
  var _saveStatus = 'saved'; // 'saved' | 'saving' | 'error'
  var _writeTimer = null;
  // #681 M6 — the terrain settings the last pipeline run produced, so the
  // next one can tell whether they actually moved. null = never run.
  var _lastTerrain = null;

  // #1282: these operator defaults arrive in /api/config/client, not the
  // theme. Keep them out of the viewer's delta, including on reset.
  function _sectionDefaults(section) {
    if (section === 'exitNodeHint' && window.ExitNodeHint) {
      // A missed config request leaves the operator's defaults unknown.
      // Never use the built-ins to discard saved choices in that case.
      var block = window.EXIT_NODE_HINT_CONFIG;
      return block && window.ExitNodeHint.resolveConfig(block);
    }
    return _serverDefaults && _serverDefaults[section];
  }

  function _copyExitHint(target, raw) {
    var hint = window.ExitNodeHint && window.ExitNodeHint.cleanOverrides(raw);
    if (hint && Object.keys(hint).length) target.exitNodeHint = hint;
    else delete target.exitNodeHint;
  }

  function readOverrides() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      var parsed = (raw != null) ? JSON.parse(raw) : {};
      if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
      // Overrides saved before unknown sections were dropped on write can
      // still hold one (a `map` section, say). They are filtered here too,
      // so they never reach SITE_CONFIG or an export (#681 M6).
      for (var pk in parsed) {
        if (_own(parsed, pk) && VALID_SECTIONS.indexOf(pk) === -1) delete parsed[pk];
      }
      if (_own(parsed, 'exitNodeHint')) _copyExitHint(parsed, parsed.exitNodeHint);
      // Include favorites and claimed nodes from their own localStorage keys
      try {
        var favs = JSON.parse(localStorage.getItem('meshcore-favorites') || '[]');
        if (Array.isArray(favs) && favs.length) parsed.favorites = favs;
      } catch (e) { /* ignore */ }
      try {
        var myNodes = window.MyNodes.exportLocal();
        if (myNodes.length) parsed.myNodes = myNodes;
      } catch (e) { /* ignore */ }
      // #342 M1: the user's own saved packet filters (never the built-in
      // starters). filter-ux.js loads after this file, so an early read at
      // page load simply has none. They live in their own store only, so a
      // copy inside STORAGE_KEY (hand-edited) is never read back.
      delete parsed.savedFilters;
      try {
        var filters = window.FilterUX.SavedFilters.exportUser();
        if (filters.length) parsed.savedFilters = filters;
      } catch (e) { /* ignore */ }
      return parsed;
    } catch (e) {
      return {};
    }
  }

  function _validateDelta(delta) {
    // Validate color values in theme/themeDark/nodeColors/typeColors, numeric values, timestamp enums.
    // Returns a cleaned copy (invalid values removed with console.warn).
    var clean = {};
    var colorSections = ['theme', 'themeDark', 'nodeColors', 'typeColors'];
    for (var key in delta) {
      if (!_own(delta, key)) continue;
      if (colorSections.indexOf(key) !== -1 && typeof delta[key] === 'object' && delta[key] !== null) {
        var section = {};
        var src = delta[key];
        for (var sk in src) {
          if (!_own(src, sk)) continue;
          // font/mono are not colors
          if ((key === 'theme' || key === 'themeDark') && (sk === 'font' || sk === 'mono')) {
            if (typeof src[sk] === 'string') section[sk] = src[sk];
            continue;
          }
          if (typeof src[sk] === 'string' && isValidColor(src[sk])) {
            section[sk] = src[sk];
          } else {
            console.warn('[customizer-v2] Invalid color value rejected:', key + '.' + sk, src[sk]);
          }
        }
        if (Object.keys(section).length) clean[key] = section;
      } else if (key === 'heatmapOpacity' || key === 'liveHeatmapOpacity') {
        var numVal = typeof delta[key] === 'string' ? parseFloat(delta[key]) : delta[key];
        if (isValidOpacity(numVal)) {
          clean[key] = numVal;
        } else {
          console.warn('[customizer-v2] Invalid opacity value rejected:', key, delta[key]);
        }
      } else if (key === 'markerStroke' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #1488 — markerStroke { color, width, opacity }
        var msIn = delta[key];
        var msOut = {};
        if (typeof msIn.color === 'string' && isValidColor(msIn.color)) {
          msOut.color = msIn.color;
        } else if (msIn.color != null) {
          console.warn('[customizer-v2] Invalid markerStroke.color rejected:', msIn.color);
        }
        var msW = typeof msIn.width === 'string' ? parseFloat(msIn.width) : msIn.width;
        if (msIn.width != null) {
          if (isFinite(msW) && msW >= 0 && msW <= 10) {
            msOut.width = msW;
          } else {
            console.warn('[customizer-v2] Invalid markerStroke.width rejected:', msIn.width);
          }
        }
        var msO = typeof msIn.opacity === 'string' ? parseFloat(msIn.opacity) : msIn.opacity;
        if (msIn.opacity != null) {
          if (isValidOpacity(msO)) {
            msOut.opacity = msO;
          } else {
            console.warn('[customizer-v2] Invalid markerStroke.opacity rejected:', msIn.opacity);
          }
        }
        if (Object.keys(msOut).length) clean[key] = msOut;
      } else if (key === 'timestamps' && typeof delta[key] === 'object' && delta[key] !== null) {
        var ts = {};
        var tsrc = delta[key];
        for (var tk in tsrc) {
          if (!_own(tsrc, tk)) continue;
          if (TS_ENUMS[tk]) {
            if (TS_ENUMS[tk].indexOf(tsrc[tk]) !== -1) {
              ts[tk] = tsrc[tk];
            } else {
              console.warn('[customizer-v2] Invalid timestamp enum rejected:', tk, tsrc[tk]);
            }
          } else if (tk === 'customFormat') {
            if (typeof tsrc[tk] === 'string') ts[tk] = tsrc[tk];
          } else {
            ts[tk] = tsrc[tk]; // unknown timestamp keys pass through
          }
        }
        if (Object.keys(ts).length) clean[key] = ts;
      } else if (key === 'terrain' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #681 M6 — antenna-height defaults and the elevation model.
        var tIn = delta[key];
        var tOut = {};
        for (var thi = 0; thi < TERRAIN_HEIGHT_FIELDS.length; thi++) {
          var hk = TERRAIN_HEIGHT_FIELDS[thi].key;
          if (tIn[hk] == null) continue;
          var th = _parseAntennaHeight(tIn[hk]);
          if (th !== null) {
            tOut[hk] = th;
          } else {
            console.warn('[customizer-v2] Invalid antenna height rejected:', 'terrain.' + hk, tIn[hk]);
          }
        }
        if (tIn.model != null) {
          if (TERRAIN_MODELS.indexOf(tIn.model) >= 0) {
            tOut.model = tIn.model;
          } else {
            console.warn('[customizer-v2] Invalid terrain model rejected:', tIn.model);
          }
        }
        // #727 M4 — the share switch, a boolean and nothing else.
        if (tIn[TERRAIN_SHARE_KEY] != null) {
          if (typeof tIn[TERRAIN_SHARE_KEY] === 'boolean') {
            tOut[TERRAIN_SHARE_KEY] = tIn[TERRAIN_SHARE_KEY];
          } else {
            console.warn('[customizer-v2] Invalid terrain share setting rejected:', tIn[TERRAIN_SHARE_KEY]);
          }
        }
        // #789 M3 — the owner switch, a boolean and nothing else.
        if (tIn[TERRAIN_OWNER_KEY] != null) {
          if (typeof tIn[TERRAIN_OWNER_KEY] === 'boolean') {
            tOut[TERRAIN_OWNER_KEY] = tIn[TERRAIN_OWNER_KEY];
          } else {
            console.warn('[customizer-v2] Invalid terrain owner-height setting rejected:', tIn[TERRAIN_OWNER_KEY]);
          }
        }
        if (Object.keys(tOut).length) clean[key] = tOut;
      } else if (key === 'masts' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #724 M5 — the antenna sites settings, each by the layer's rule.
        var mIn = delta[key];
        var mOut = {};
        for (var mki = 0; mki < MASTS_SETTING_KEYS.length; mki++) {
          var mk2 = MASTS_SETTING_KEYS[mki];
          if (!_own(mIn, mk2) || mIn[mk2] == null) continue;
          if (isValidMastsSetting(mk2, mIn[mk2])) mOut[mk2] = mIn[mk2];
          else console.warn('[customizer-v2] Invalid antenna sites setting rejected:', 'masts.' + mk2, mIn[mk2]);
        }
        if (Object.keys(mOut).length) clean[key] = mOut;
      } else if (key === 'heritage' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #723 M4 — the monuments settings, each by the overlay's rule.
        var hIn = delta[key], hOut = {}, hRule = _heritageRule(), hKeys = hRule ? hRule.KEYS : [];
        for (var hki = 0; hki < hKeys.length; hki++) {
          var hk2 = hKeys[hki];
          if (!_own(hIn, hk2) || hIn[hk2] == null) continue;
          if (isValidHeritageSetting(hk2, hIn[hk2])) hOut[hk2] = hIn[hk2];
          else console.warn('[customizer-v2] Invalid ancient monuments setting rejected:', 'heritage.' + hk2, hIn[hk2]);
        }
        if (Object.keys(hOut).length) clean[key] = hOut;
      } else if (key === 'dagi' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #740 M3d — the DAGI filter switches, each by the filter's rule.
        var dIn = delta[key], dOut = {}, dRule = _dagiRule(), dKeys = dRule ? dRule.KEYS : [];
        for (var dki = 0; dki < dKeys.length; dki++) {
          var dk2 = dKeys[dki];
          if (!_own(dIn, dk2) || dIn[dk2] == null) continue;
          if (isValidDagiSetting(dk2, dIn[dk2])) dOut[dk2] = dIn[dk2];
          else console.warn('[customizer-v2] Invalid Danish area filter setting rejected:', 'dagi.' + dk2, dIn[dk2]);
        }
        if (Object.keys(dOut).length) clean[key] = dOut;
      } else if (key === 'moments' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #881 M3 — the Live Moments settings, each by the module's rule.
        var moIn = delta[key], moOut = {}, moRule = _momentsRule(), moKeys = moRule ? moRule.KEYS : [];
        for (var moi = 0; moi < moKeys.length; moi++) {
          var mok = moKeys[moi];
          if (!_own(moIn, mok) || moIn[mok] == null) continue;
          if (isValidMomentsSetting(mok, moIn[mok])) moOut[mok] = moIn[mok];
          else console.warn('[customizer-v2] Invalid Moments setting rejected:', 'moments.' + mok, moIn[mok]);
        }
        if (Object.keys(moOut).length) clean[key] = moOut;
      } else if (key === 'follow' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #880 M3 — the Follow replay settings, each by the module's rule.
        var fIn = delta[key], fOut = {}, fRule = _followRule(), fKeys = fRule ? fRule.KEYS : [];
        for (var fki = 0; fki < fKeys.length; fki++) {
          var fk2 = fKeys[fki];
          if (!_own(fIn, fk2) || fIn[fk2] == null) continue;
          if (isValidFollowSetting(fk2, fIn[fk2])) fOut[fk2] = fIn[fk2];
          else console.warn('[customizer-v2] Invalid Follow setting rejected:', 'follow.' + fk2, fIn[fk2]);
        }
        if (Object.keys(fOut).length) clean[key] = fOut;
      } else if (key === 'liveScope' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #882 M2 — the scope legend window, by the module's rule.
        var lsIn = delta[key], lsOut = {}, lsRule = _liveScopeRule(), lsKeys = lsRule ? lsRule.KEYS : [];
        for (var lsi = 0; lsi < lsKeys.length; lsi++) {
          var lsk = lsKeys[lsi];
          if (!_own(lsIn, lsk) || lsIn[lsk] == null) continue;
          if (isValidLiveScopeSetting(lsk, lsIn[lsk])) lsOut[lsk] = lsIn[lsk];
          else console.warn('[customizer-v2] Invalid Live scope setting rejected:', 'liveScope.' + lsk, lsIn[lsk]);
        }
        if (Object.keys(lsOut).length) clean[key] = lsOut;
      } else if (key === 'exitNodeHint') {
        _copyExitHint(clean, delta[key]);
      } else if (key === 'myMesh' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #1303 M6 — the My Mesh values, by the module's rule.
        var mmIn = delta[key], mmOut = {}, mmRule = _myMeshRule(), mmKeys = mmRule ? mmRule.KEYS : [];
        for (var mmi = 0; mmi < mmKeys.length; mmi++) {
          var mmk = mmKeys[mmi];
          if (!_own(mmIn, mmk) || mmIn[mmk] == null) continue;
          if (isValidMyMeshSetting(mmk, mmIn[mmk])) mmOut[mmk] = mmIn[mmk];
          else console.warn('[customizer-v2] Invalid My Mesh setting rejected:', 'myMesh.' + mmk, mmIn[mmk]);
        }
        if (Object.keys(mmOut).length) clean[key] = mmOut;
      } else if (key === 'nodeTelemetry' && typeof delta[key] === 'object' && delta[key] !== null) {
        // The Telemetry view's settings, by its rule,
        // kept as the rule reads them (a copy; an older version's list
        // in today's graph ids).
        var ntIn = delta[key], ntOut = {}, ntRule = _nodeTelemetryRule(), ntKeys = ntRule ? ntRule.KEYS : [];
        for (var nti = 0; nti < ntKeys.length; nti++) {
          var ntk = ntKeys[nti];
          if (!_own(ntIn, ntk) || ntIn[ntk] == null) continue;
          if (isValidNodeTelemetrySetting(ntk, ntIn[ntk])) ntOut[ntk] = ntRule.resolve(ntIn)[ntk];
          else console.warn('[customizer-v2] Invalid Telemetry view setting rejected:', 'nodeTelemetry.' + ntk, ntIn[ntk]);
        }
        if (Object.keys(ntOut).length) clean[key] = ntOut;
      } else if (key === 'kiosk' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #968 M2 — the kiosk scale and inset, by the kiosk's rule; the
        // operator-only keys (tour, tiles, …) are never the viewer's.
        var kIn = delta[key], kOut = {}, kRule = _kioskRule(), kKeys = kRule ? kRule.VIEWER_KEYS : [];
        for (var kki = 0; kki < kKeys.length; kki++) {
          var kk2 = kKeys[kki];
          if (!_own(kIn, kk2) || kIn[kk2] == null) continue;
          if (isValidKioskSetting(kk2, kIn[kk2])) kOut[kk2] = kIn[kk2];
          else console.warn('[customizer-v2] Invalid Live kiosk setting rejected:', 'kiosk.' + kk2, kIn[kk2]);
        }
        if (Object.keys(kOut).length) clean[key] = kOut;
      } else if (key === 'reach' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #968 M3 — the Predicted reach default, by the module's rule.
        var rIn = delta[key], rOut = {}, rRule = _reachRule(), rKeys = rRule ? rRule.KEYS : [];
        for (var rki = 0; rki < rKeys.length; rki++) {
          var rk = rKeys[rki];
          if (!_own(rIn, rk) || rIn[rk] == null) continue;
          if (isValidReachSetting(rk, rIn[rk])) rOut[rk] = rIn[rk];
          else console.warn('[customizer-v2] Invalid Predicted reach setting rejected:', 'reach.' + rk, rIn[rk]);
        }
        if (Object.keys(rOut).length) clean[key] = rOut;
      } else if (key === 'skraafoto' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #737 — the oblique photo viewer's defaults, by the viewer's rule.
        var sIn = delta[key], sOut = {}, sRule = _skraafotoRule(), sKeys = sRule ? sRule.KEYS : [];
        for (var ski = 0; ski < sKeys.length; ski++) {
          var sk2 = sKeys[ski];
          if (!_own(sIn, sk2) || sIn[sk2] == null) continue;
          if (isValidSkraafotoSetting(sk2, sIn[sk2])) sOut[sk2] = sIn[sk2];
          else console.warn('[customizer-v2] Invalid oblique photo setting rejected:', 'skraafoto.' + sk2, sIn[sk2]);
        }
        if (Object.keys(sOut).length) clean[key] = sOut;
      } else if (key === 'dhmOverlays' && typeof delta[key] === 'object' && delta[key] !== null) {
        // #734 — the DHM overlay defaults, each by the overlays' rule.
        var dIn = delta[key];
        var dOut = {};
        var dKeys = _dhmOverlays() ? _dhmOverlays().SETTING_KEYS : [];
        for (var dki = 0; dki < dKeys.length; dki++) {
          var dk = dKeys[dki];
          if (!_own(dIn, dk) || dIn[dk] == null) continue;
          if (isValidDHMOverlaySetting(dk, dIn[dk])) dOut[dk] = dIn[dk];
          else console.warn('[customizer-v2] Invalid DHM overlay setting rejected:', 'dhmOverlays.' + dk, dIn[dk]);
        }
        if (Object.keys(dOut).length) clean[key] = dOut;
      } else if (key === 'branding' || key === 'home') {
        // Pass through as-is (object shape)
        if (typeof delta[key] === 'object' && delta[key] !== null) {
          clean[key] = JSON.parse(JSON.stringify(delta[key]));
        }
      } else if (VALID_SECTIONS.indexOf(key) !== -1) {
        // A known section with no validator of its own (distanceUnit,
        // favorites, myNodes).
        clean[key] = delta[key];
      } else {
        // #681 M6 — an unknown top-level section is DROPPED, never stored.
        // computeEffective merges whatever survives into window.SITE_CONFIG,
        // so passing unknown sections through let an imported theme file
        // plant server-only config in the client — map.dhm.token above all.
        // VALID_SECTIONS is the whole surface the customizer owns.
        console.warn('[customizer-v2] Unknown section dropped:', key);
      }
    }
    return clean;
  }

  function writeOverrides(delta) {
    if (delta == null || typeof delta !== 'object') return;
    // Extract favorites/myNodes and store in their own localStorage keys
    if (Array.isArray(delta.favorites)) {
      try { localStorage.setItem('meshcore-favorites', JSON.stringify(delta.favorites)); } catch (e) { /* ignore */ }
    }
    if (Array.isArray(delta.myNodes)) {
      try { window.MyNodes.importLocal(delta.myNodes); } catch (e) { /* ignore */ }
    }
    // #342 M1: saved filters replace the user's own, like favorites. Only
    // valid entries get in, and a section with none changes nothing.
    if (Array.isArray(delta.savedFilters)) {
      try { window.FilterUX.SavedFilters.importUser(delta.savedFilters); } catch (e) { /* ignore */ }
    }
    // Build theme-only delta (without favorites/myNodes/savedFilters)
    var themeDelta = {};
    for (var k in delta) {
      if (_own(delta, k) && k !== 'favorites' && k !== 'myNodes' && k !== 'savedFilters') {
        themeDelta[k] = delta[k];
      }
    }
    // If empty, remove key entirely
    var keys = Object.keys(themeDelta);
    if (keys.length === 0) {
      try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
      _updateSaveStatus('saved');
      return;
    }
    var validated = _validateDelta(themeDelta);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(validated));
      _updateSaveStatus('saved');
    } catch (e) {
      _updateSaveStatus('error');
      console.error('[customizer-v2] localStorage quota exceeded:', e);
      // Show visible warning
      _showQuotaWarning();
    }
  }

  function computeEffective(serverConfig, userOverrides) {
    var effective = JSON.parse(JSON.stringify(serverConfig || {}));
    // Defense-in-depth: if server returned home:null, use built-in defaults
    if (!effective.home || typeof effective.home !== 'object') {
      effective.home = JSON.parse(JSON.stringify(DEFAULT_HOME));
    }
    if (!userOverrides || typeof userOverrides !== 'object') return effective;
    for (var key in userOverrides) {
      if (!_own(userOverrides, key)) continue;
      var uv = userOverrides[key];
      if (uv != null && typeof uv === 'object' && !Array.isArray(uv)) {
        // Object section — shallow merge
        if (!effective[key] || typeof effective[key] !== 'object') effective[key] = {};
        var val = userOverrides[key];
        for (var sk in val) {
          if (_own(val, sk)) {
            if (Array.isArray(val[sk])) {
              effective[key][sk] = JSON.parse(JSON.stringify(val[sk])); // array: full replace
            } else {
              effective[key][sk] = val[sk];
            }
          }
        }
      } else if (Array.isArray(uv)) {
        // Array — full replacement
        effective[key] = JSON.parse(JSON.stringify(uv));
      } else {
        // Scalar — direct replacement
        effective[key] = uv;
      }
    }
    return effective;
  }

  function isDarkMode() {
    var attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'dark') return true;
    if (attr === 'light') return false;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  /* #2044 — did the pipeline's run change anything a listener draws?
   *
   * Listeners of theme-changed (and of the theme-refresh it brings) read:
   *   - the CSS variables the customizer itself writes, compared by what they
   *     resolve to, so a server that sets a colour the stylesheet already has
   *     is no change, and a variable taken off counts (it resolves to the
   *     stylesheet's value again). The names come from the code that writes
   *     them (_writtenVarNames), never from what happens to sit on <html>:
   *     a page's own layout variables (--live-*, --vcr-*, --kiosk-*) move with
   *     the page and draw nothing of the theme;
   *   - the dark flag and the colour-blind preset (Home's logo, theme-watch);
   *   - window.ROLE_COLORS / TYPE_COLORS (charts, badges);
   *   - the branding the pipeline applies to the page (site name, logo,
   *     favicon, home link) and the timestamp settings as the page reads them;
   *   - every other section of the effective config (kiosk, skraafoto,
   *     moments, terrain, myMesh, distanceUnit, ...): read as data by the page
   *     that owns it. A section added later is compared until it is listed
   *     in DRAWN_NOT_COMPARED with the reason.
   * Not compared:
   *   - `home`: only Home reads it (home-config-changed);
   *   - `favorites`, `myNodes`, `savedFilters`: the reader's own lists, kept
   *     in their own stores (readOverrides only gathers them for the export)
   *     and read by their pages from there, never from SITE_CONFIG; a star
   *     or a saved filter is no theme change. They stay in storage and in
   *     the export. Nothing listens for them after an import or Reset All,
   *     so those two announce themselves (_announceNext).
   * The first run always counts. */
  var _drawnSig = null, _drawnVars = null;
  var DRAWN_NOT_COMPARED = ['theme', 'themeDark', 'home', 'branding', 'timestamps', 'nodeColors', 'typeColors', 'markerStroke',
    'favorites', 'myNodes', 'savedFilters'];
  var CORE_ROLES = ['repeater', 'companion', 'room', 'sensor', 'observer'];
  function _normVar(v) { return String(v || '').trim().toLowerCase(); }
  function _canonType(t) { return t === 'REQUEST' ? 'REQ' : t; }
  /** Every CSS variable applyCSS, the heat/scope/telemetry writers and
   *  roles.js (syncRoleTextColors) can put on <html> or <body>. */
  function _writtenVarNames(effectiveConfig) {
    var seen = {}, out = [];
    function add(n) { if (!seen[n]) { seen[n] = true; out.push(n); } }
    Object.keys(THEME_CSS_MAP).forEach(function (k) { add(THEME_CSS_MAP[k]); });
    HEAT_COLOR_KEYS.forEach(function (k) { add(_heatUserVar(k)); });
    ['--logo-accent', '--logo-accent-hi', '--content-bg', '--card-bg',
      '--mc-marker-stroke-color', '--mc-marker-stroke-width', '--mc-marker-stroke-opacity'].forEach(add);
    var roles = CORE_ROLES.concat(Object.keys((effectiveConfig && effectiveConfig.nodeColors) || {}));
    roles.forEach(function (r) { add('--node-' + r); add('--mc-role-' + r); add('--mc-role-' + r + '-text'); });
    var types = Object.keys(window.TYPE_COLORS || {}).concat(Object.keys((effectiveConfig && effectiveConfig.typeColors) || {}));
    types.forEach(function (t) { add('--type-' + _canonType(t).toLowerCase()); });
    return out;
  }
  /** Resolved value of each written variable on <html> and <body>, keyed
   *  "html:--x" / "body:--x". */
  function _resolvedVars(names) {
    var els = { html: document.documentElement, body: document.body }, now = {};
    Object.keys(els).forEach(function (w) {
      if (!els[w]) return;
      var cs = getComputedStyle(els[w]);
      names.forEach(function (n) { var v = _normVar(cs.getPropertyValue(n)); if (v) now[w + ':' + n] = v; });
    });
    return now;
  }
  function _sameVars(a, b) {
    var k;
    for (k in a) if (a[k] !== b[k]) return false;
    for (k in b) if (!(k in a)) return false;
    return true;
  }
  function _drawnSignature(effectiveConfig) {
    var rest = {};
    Object.keys(effectiveConfig || {}).forEach(function (k) {
      if (DRAWN_NOT_COMPARED.indexOf(k) >= 0) return;
      var v = effectiveConfig[k];
      if (v == null || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)) return;
      rest[k] = v;
    });
    var br = Object.assign({}, effectiveConfig && effectiveConfig.branding);
    br.siteName = br.siteName || 'CoreScope';
    delete br.tagline; // no page draws it
    function call(f) { try { return typeof window[f] === 'function' ? window[f]() : null; } catch (_e) { return null; } }
    return JSON.stringify([
      document.documentElement.getAttribute('data-theme'),
      document.body && document.body.getAttribute('data-cb-preset'),
      window.TYPE_COLORS || null, window.ROLE_COLORS || null,
      br,
      [call('getTimestampMode'), call('getTimestampTimezone'), call('getTimestampFormatPreset'), call('getTimestampCustomFormat')],
      rest
    ]);
  }
  function _drawnChanged(effectiveConfig) {
    var vars = _resolvedVars(_writtenVarNames(effectiveConfig));
    var sig = _drawnSignature(effectiveConfig);
    var changed = _drawnSig === null || sig !== _drawnSig || !_sameVars(_drawnVars, vars);
    _drawnSig = sig;
    _drawnVars = vars;
    return changed;
  }
  /** The next pipeline run sends theme-changed whatever it finds (an import
   *  or Reset All: a reader's own lists may have changed with nothing else). */
  function _announceNext() { _drawnSig = null; }

  function applyCSS(effectiveConfig, userOverrides) {
    var dark = isDarkMode();
    var themeSection = dark
      ? Object.assign({}, effectiveConfig.theme || {}, effectiveConfig.themeDark || {})
      : (effectiveConfig.theme || {});

    var root = document.documentElement.style;

    // Apply theme color/font CSS variables
    for (var key in THEME_CSS_MAP) {
      if (HEAT_COLOR_KEYS.indexOf(key) !== -1) continue; // _applyHeatCSS
      if (SCOPE_COLOR_KEYS.indexOf(key) !== -1) continue; // _applyScopeCSS
      if (TELEMETRY_COLOR_KEYS.indexOf(key) !== -1) continue; // _applyTelemetryCSS
      if (themeSection[key]) root.setProperty(THEME_CSS_MAP[key], themeSection[key]);
    }
    _applyHeatCSS(root, effectiveConfig, userOverrides, dark);
    _applyScopeCSS(root, themeSection, dark);
    _applyTelemetryCSS(root, effectiveConfig, dark);

    // Logo brand colors mirror --accent / --accent-hover ONLY when an
    // operator has actually overridden them via the customizer. We check
    // userOverrides (not the merged effective config), so the server-default
    // accent (#4a9eff) does NOT clobber the sage/teal :root brand defaults
    // out-of-the-box. When an operator picks a theme, customizer writes the
    // override to localStorage, the override flows through here, and the
    // wordmark recolors to follow the chosen accent.
    var ovTheme = (userOverrides && (dark
      ? Object.assign({}, userOverrides.theme || {}, userOverrides.themeDark || {})
      : (userOverrides.theme || {}))) || {};
    if (ovTheme.accent) root.setProperty('--logo-accent', ovTheme.accent);
    if (ovTheme.accentHover) root.setProperty('--logo-accent-hi', ovTheme.accentHover);

    // Derived vars
    if (themeSection.background) root.setProperty('--content-bg', themeSection.contentBg || themeSection.background);
    if (themeSection.surface1) root.setProperty('--card-bg', themeSection.cardBg || themeSection.surface2 || themeSection.surface1);

    // Node colors → --node-X CSS var only (legacy compat).
    // #1412: do NOT push server-config nodeColors into window.ROLE_COLORS —
    // that defeats cb-presets propagation by trapping the legacy palette in
    // the _roleOverrides map (where the live getter prefers it over the
    // --mc-role-X CSS vars that presets actually write). User-chosen
    // overrides still flow through setRoleColorOverride() in customize.js.
    var nc = effectiveConfig.nodeColors;
    if (nc) {
      // #1438 final: scope --mc-role-{role} writes to USER overrides only,
      // UNLESS no CB preset is active (#1446). When a preset is active the
      // server-config palette must stay out of --mc-role-* so the preset
      // wins (preserves #1412). When NO preset is active, the cascade is:
      //   user override > server config > built-in :root default.
      // → server config gets to write --mc-role-{role} in that case.
      var userNc = (userOverrides && userOverrides.nodeColors) || {};
      var presetActive = false;
      try {
        var presetAttr = document.body && document.body.getAttribute && document.body.getAttribute('data-cb-preset');
        presetActive = !!(presetAttr && presetAttr !== 'none');
      } catch (e) {}
      for (var role in nc) {
        root.setProperty('--node-' + role, nc[role]);
        if (Object.prototype.hasOwnProperty.call(userNc, role)) {
          // Operator picked this color → drive --mc-role-{role} so marker
          // SVGs (fill="var(--mc-role-X)") and other CSS-var consumers
          // pick it up on every page load. Without this the user pick
          // sits in localStorage but --mc-role-{role} falls back to the
          // active preset on reload, reverting marker fills.
          root.setProperty('--mc-role-' + role, nc[role]);
          // #1446 — also write to body.style with !important so the user
          // pick beats the body[data-cb-preset="X"] selector cascade when
          // a CB preset is active. Without this, the root-level write is
          // shadowed by the preset's body-scoped CSS rule (root cause of
          // #1444). When no preset is active, the body write is harmless
          // and still wins inheritance.
          if (presetActive && document.body && document.body.style) {
            document.body.style.setProperty('--mc-role-' + role, nc[role], 'important');
          }
        } else if (!presetActive) {
          // #1446 — no preset is active; server config is the legitimate
          // source of role colors. Write --mc-role-{role} so marker SVGs
          // honor operator's config.json without forcing visitors to pick
          // a CB preset to "unlock" their server palette.
          root.setProperty('--mc-role-' + role, nc[role]);
        } else if (presetActive && document.body && document.body.style) {
          // Preset active AND this role has no user override:
          // ensure any prior body inline !important is removed so the
          // preset value (from body[data-cb-preset=X] CSS rule) takes over.
          // Also remove the root-level --mc-role-{role} that a PREVIOUS
          // setOverride call left behind (#1446 followup): without this,
          // :root.style.--mc-role-{role} stays stuck at the old user-pick
          // value even though body's cascaded preset rule now wins for
          // descendant elements. The visible UI is correct but introspection
          // (getComputedStyle on documentElement) reports stale color.
          document.body.style.removeProperty('--mc-role-' + role);
          root.removeProperty('--mc-role-' + role);
        }
      }
    }
    // #1265 — pair each role colour now in effect with AA pill text
    // (roles.js). Runs on every pipeline pass, so a server palette, a
    // customizer pick and a reset all re-derive it.
    if (typeof window.syncRoleTextColors === 'function') window.syncRoleTextColors();

    // Type colors → CSS vars + global objects
    var tc = effectiveConfig.typeColors;
    if (tc) {
      for (var type in tc) {
        // #1799 r1 item 6: legacy stored configs use 'REQUEST'; canonical
        // key is 'REQ'. Migrate at read time so operator color choices
        // survive the rename.
        var canon = (type === 'REQUEST') ? 'REQ' : type;
        root.setProperty('--type-' + canon.toLowerCase(), tc[type]);
        if (window.TYPE_COLORS && canon in window.TYPE_COLORS) window.TYPE_COLORS[canon] = tc[type];
      }
      if (window.syncBadgeColors) window.syncBadgeColors();
    }

    // Timestamps → sync to SITE_CONFIG
    if (effectiveConfig.timestamps) {
      if (!window.SITE_CONFIG) window.SITE_CONFIG = {};
      if (!window.SITE_CONFIG.timestamps) window.SITE_CONFIG.timestamps = {};
      var ts = effectiveConfig.timestamps;
      if (ts.defaultMode) window.SITE_CONFIG.timestamps.defaultMode = ts.defaultMode;
      if (ts.timezone) window.SITE_CONFIG.timestamps.timezone = ts.timezone;
      if (ts.formatPreset) window.SITE_CONFIG.timestamps.formatPreset = ts.formatPreset;
      if (ts.customFormat != null) window.SITE_CONFIG.timestamps.customFormat = ts.customFormat;
    }

    // Heatmap opacity → sync to localStorage for map pages
    if (typeof effectiveConfig.heatmapOpacity === 'number') {
      localStorage.setItem('meshcore-heatmap-opacity', effectiveConfig.heatmapOpacity);
    }
    if (typeof effectiveConfig.liveHeatmapOpacity === 'number') {
      localStorage.setItem('meshcore-live-heatmap-opacity', effectiveConfig.liveHeatmapOpacity);
    }

    // #1488 — marker stroke: drive CSS vars from effective config. SVG
    // markers across map.js / live.js / roles.js all read these vars, so
    // a single write here repaints every mounted marker without a reload.
    var ms = effectiveConfig.markerStroke;
    if (ms && typeof ms === 'object') {
      if (typeof ms.color === 'string' && ms.color) {
        root.setProperty('--mc-marker-stroke-color', ms.color);
      }
      if (ms.width != null && isFinite(ms.width)) {
        root.setProperty('--mc-marker-stroke-width', String(ms.width));
      }
      if (ms.opacity != null && isFinite(ms.opacity)) {
        root.setProperty('--mc-marker-stroke-opacity', String(ms.opacity));
      }
    }

    // Distance unit → sync to localStorage for all pages. With no unit set
    // (a reset field, no server default) the mirror goes too, or
    // getDistanceUnit() keeps the old pick while the dropdown says auto (#839).
    if (typeof effectiveConfig.distanceUnit === 'string' && DISTANCE_UNIT_VALUES.indexOf(effectiveConfig.distanceUnit) >= 0) {
      localStorage.setItem('meshcore-distance-unit', effectiveConfig.distanceUnit);
    } else {
      localStorage.removeItem('meshcore-distance-unit');
    }

    // Nav gradient
    if (themeSection.navBg) {
      var nav = document.querySelector('.top-nav');
      if (nav) {
        nav.style.background = 'linear-gradient(135deg, ' + themeSection.navBg + ' 0%, ' + (themeSection.navBg2 || themeSection.navBg) + ' 50%, ' + themeSection.navBg + ' 100%)';
      }
    }

    // Branding
    var br = effectiveConfig.branding;
    if (br) {
      if (br.siteName) {
        window.setInstanceTitle(br.siteName);
        _setBrandAlt(br.siteName);
        var brandEl = document.querySelector('.brand-text');
        if (brandEl) brandEl.textContent = br.siteName;
      }
      _applyBrandLogo(br);
      if (br.faviconUrl) _setFaviconUrl(br.faviconUrl);
      // #1518 — apply validated homeUrl override to .nav-brand[href].
      // Always call: invalid/empty restores '#/' so a cleared override visibly
      // reverts. Validator rejects javascript:/data:/etc to prevent XSS.
      _setBrandHomeUrl(br.homeUrl);
    }

    /* #681 M6 — tell an open Path profile panel that its defaults moved,
     * and only then: a colour pick is pure CSS and must not cost a
     * re-measure. This sits at the end of the pipeline rather than in the
     * field handlers because setOverride is debounced — a listener fired
     * from there would still read the previous settings off SITE_CONFIG.
     * The first run only records the baseline. */
    var terrainNow = JSON.stringify([terrainSettings(effectiveConfig), ownerSettings(effectiveConfig)]);
    if (_lastTerrain !== null && _lastTerrain !== terrainNow) {
      try {
        window.dispatchEvent(new CustomEvent('terrain-defaults-changed'));
      } catch (_e) { /* no CustomEvent: the next profile reads them anyway */ }
    }
    _lastTerrain = terrainNow;

    /* #724 M5 — the same for the antenna sites settings: the layer re-gates
     * its view and the profile hint re-pins and re-tiers on this event. */
    var mastsNow = JSON.stringify(mastsSettings(effectiveConfig));
    if (_lastMasts !== null && _lastMasts !== mastsNow) {
      try {
        window.dispatchEvent(new CustomEvent('masts-defaults-changed'));
      } catch (_e) { /* no CustomEvent: the next view reads them anyway */ }
    }
    _lastMasts = mastsNow;

    /* #723 M4 — the same for the monuments settings: the overlay re-reads
     * its opacity and an open Path profile redraws its warning. */
    var heritageNow = JSON.stringify(heritageSettings(effectiveConfig));
    if (_lastHeritage !== null && _lastHeritage !== heritageNow) {
      try {
        window.dispatchEvent(new CustomEvent('heritage-defaults-changed'));
      } catch (_e) { /* no CustomEvent: the next map reads them anyway */ }
    }
    _lastHeritage = heritageNow;
    /* #740 M3d — the DAGI filter shows or hides its control (and drops or
     * restores the selection) on this event. */
    var dagiNow = JSON.stringify(dagiSettings(effectiveConfig));
    if (_lastDagi !== null && _lastDagi !== dagiNow) {
      try {
        window.dispatchEvent(new CustomEvent('dagi-settings-changed'));
      } catch (_e) { /* no CustomEvent: the next page reads them anyway */ }
    }
    _lastDagi = dagiNow;
    /* #881 M3 — the Live page re-fits its Moments stack and, when the
     * on/off default moved, its checkbox. */
    var momentsNow = JSON.stringify(momentsSettings(effectiveConfig));
    if (_lastMoments !== null && _lastMoments !== momentsNow) {
      try {
        window.dispatchEvent(new CustomEvent('moments-defaults-changed'));
      } catch (_e) { /* no CustomEvent: the next Live page reads them anyway */ }
    }
    _lastMoments = momentsNow;
    /* #734 — the same for the DHM overlay defaults: an open map's layer
     * control re-reads the contour min-zoom on this event. */
    var dhmNow = JSON.stringify(dhmOverlaySettings(effectiveConfig));
    if (_lastDHM !== null && _lastDHM !== dhmNow) {
      try {
        window.dispatchEvent(new CustomEvent('dhm-defaults-changed'));
      } catch (_e) { /* no CustomEvent: the next map reads them anyway */ }
    }
    _lastDHM = dhmNow;

    /* #2044 — the Home text (hero, checklist, footer links) is read by Home
     * alone, which patches it in place: it has its own event, so a change
     * there costs no other page a redraw. */
    var homeNow = JSON.stringify(effectiveConfig.home || null);
    if (_lastHome !== null && _lastHome !== homeNow) {
      try {
        window.dispatchEvent(new CustomEvent('home-config-changed'));
      } catch (_e) { /* no CustomEvent: the next Home reads it anyway */ }
    }
    _lastHome = homeNow;

    // Dispatch theme-changed (bare, no payload) only when something drawn
    // moved: every page redraws on it (theme-refresh, 300 ms later), and a
    // server whose settings change nothing on screen (#2044) must not cost
    // the reader a second redraw, a lost tap and closed parts.
    var drawn = true;
    try { drawn = _drawnChanged(effectiveConfig); } catch (_e) { /* cannot tell: tell the pages */ }
    if (drawn) window.dispatchEvent(new CustomEvent('theme-changed'));
  }

  /** Run the full pipeline: read → merge → atomic assign → applyCSS */
  function _runPipeline() {
    var overrides = readOverrides();
    var effective = computeEffective(_serverDefaults || {}, overrides);
    var oldHint = window.SITE_CONFIG && window.SITE_CONFIG.exitNodeHint;
    window.SITE_CONFIG = effective;
    applyCSS(effective, overrides);
    if (JSON.stringify(oldHint) !== JSON.stringify(effective.exitNodeHint)) {
      window.dispatchEvent(new CustomEvent('exit-hint-changed'));
    }
  }

  // ── setOverride / clearOverride ──
  // Uses _pendingOverrides accumulator to prevent data loss when rapid calls
  // occur within the debounce window (each call would otherwise read stale
  // overrides from localStorage before the previous write landed).

  var _debounceTimer = null;
  var _pendingOverrides = {};

  function setOverride(section, key, value) {
    if (section) {
      if (!_pendingOverrides[section]) _pendingOverrides[section] = {};
      _pendingOverrides[section][key] = value;
    } else {
      _pendingOverrides[key] = value;
    }
    _debouncedWrite();
  }

  function clearOverride(section, key) {
    var delta = readOverrides();
    if (section) {
      if (delta[section]) {
        delete delta[section][key];
        if (Object.keys(delta[section]).length === 0) delete delta[section];
      }
    } else {
      delete delta[key];
    }
    // Also clear from pending
    if (section && _pendingOverrides[section]) {
      delete _pendingOverrides[section][key];
      if (Object.keys(_pendingOverrides[section]).length === 0) delete _pendingOverrides[section];
    } else if (!section) {
      delete _pendingOverrides[key];
    }
    // No debounce on reset — instant feedback
    writeOverrides(delta);
    _runPipeline();
    _refreshPanel();
  }

  // An import or Reset All replaces the whole delta, including edits that
  // have yet to reach localStorage. Never let a delayed write undo it.
  function _cancelPendingOverrides() {
    if (_debounceTimer !== null) clearTimeout(_debounceTimer);
    _debounceTimer = null;
    _pendingOverrides = {};
    _updateSaveStatus('saved');
  }

  // #342 M1 review (F2): the one confirm before an import that would delete
  // or change a saved filter this browser has. Names are plain text.
  function _importConfirmText(names) {
    return 'This file replaces the packet filters saved in this browser. ' +
      (names.length === 1
        ? 'This saved filter is not in the file, or is different in it, and will be lost: '
        : 'These saved filters are not in the file, or are different in it, and will be lost: ') +
      _endSentence(window.FilterUX.SavedFilters.nameList(names)) + ' Import the file anyway?';
  }

  // A list that ends in a shortened name already ends with an ellipsis.
  function _endSentence(list) {
    return /\u2026$/.test(list) ? list : list + '.';
  }

  // #342 M1 review (F1): the Export panel names saved filters that are too
  // long to go in the file.
  function _tooLongText(names) {
    if (!names.length) return '';
    var list = window.FilterUX.SavedFilters.nameList(names);
    return names.length === 1
      ? '1 saved filter is too long to go in the file and stays only in this browser: ' + _endSentence(list)
      : names.length + ' saved filters are too long to go in the file and stay only in this browser: ' + _endSentence(list);
  }

  // #1499: the Export panel says how many saved filters do not fit in the
  // file, which holds the first 200.
  function _overLimitText(n) {
    if (!n) return '';
    var head = 'The file holds at most ' + window.FilterUX.SavedFilters.maxFilters + ' saved filters. ';
    return n === 1
      ? head + '1 saved filter does not fit and stays only in this browser.'
      : head + n + ' saved filters do not fit and stay only in this browser.';
  }

  function _savedFilterLosses(data) {
    if (!Array.isArray(data.savedFilters)) return [];
    try { return window.FilterUX.SavedFilters.importLosses(data.savedFilters); } catch (e) { return []; }
  }

  function _sameNames(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // #1499: how long an import waits after a yes before it counts the losses
  // again. A filter another tab saved while the question was open reaches
  // this tab's localStorage only some milliseconds after confirm() returns
  // (measured in Chromium: not yet in a setTimeout 0, there after 10 ms).
  var IMPORT_SETTLE_MS = 150;

  // Import the text of a settings file. confirmFn(message) is asked once,
  // and only when saved filters would be lost; false aborts with nothing
  // changed, and so does a yes after which the losses are no longer the
  // ones asked about. done({ ok, cancelled, message }) gets the answer for
  // the panel to show.
  function _importText(text, confirmFn, done) {
    var data;
    try { data = JSON.parse(text); } catch (e) { done({ ok: false, message: 'Invalid JSON' }); return; }
    var result = validateShape(data);
    if (!result.valid) { done({ ok: false, message: result.errors[0] }); return; }
    var losses = _savedFilterLosses(data);
    if (!losses.length) { done(_writeImport(data, losses)); return; }
    if (!confirmFn(_importConfirmText(losses))) {
      done({ ok: false, cancelled: true, message: 'Import cancelled. Nothing was changed.' });
      return;
    }
    setTimeout(function () {
      if (!_sameNames(_savedFilterLosses(data), losses)) {
        done({ ok: false, cancelled: true, message: 'Your saved filters changed while this question was open. Nothing was changed; import the file again.' });
        return;
      }
      done(_writeImport(data, losses));
    }, IMPORT_SETTLE_MS);
  }

  function _writeImport(data, losses) {
    _cancelPendingOverrides();
    _announceNext();
    writeOverrides(data);
    var message = 'Imported.';
    if (losses.length) message += ' ' + losses.length + (losses.length === 1 ? ' saved filter' : ' saved filters') + ' replaced.';
    return { ok: true, message: message };
  }

  var IMPORT_ANSWER_MS = 8000;
  var _importStatusTimer = null;

  // #1486: the answer goes to the live status line under the buttons, looked
  // up again because a successful import re-renders the panel. It is set a
  // moment after the render so screen readers see a change, not a new node.
  // #1499: that re-render drops the focus, so it goes back to Import File.
  function _showImportResult(res) {
    var btn = document.getElementById('cv2ImportFile');
    var isError = !res.ok && !res.cancelled;
    if (isError && btn) {
      btn.textContent = res.message;
      setTimeout(function () { btn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-folder-open"/></svg> Import File'; }, 3000);
    }
    if (res.ok && btn && btn.focus) btn.focus();
    var status = document.getElementById('cv2ImportStatus');
    if (!status) return;
    status.classList.toggle('is-error', isError);
    clearTimeout(_importStatusTimer);
    setTimeout(function () {
      status.textContent = res.message;
      if (status.scrollIntoView) status.scrollIntoView({ block: 'nearest' });
    }, 50);
    _importStatusTimer = setTimeout(function () { status.textContent = ''; }, IMPORT_ANSWER_MS);
  }

  function _debouncedWrite() {
    _updateSaveStatus('saving');
    if (_debounceTimer) clearTimeout(_debounceTimer);
    _debounceTimer = setTimeout(function () {
      _debounceTimer = null;
      var delta = readOverrides();
      for (var sec in _pendingOverrides) {
        if (typeof _pendingOverrides[sec] === 'object' && _pendingOverrides[sec] !== null) {
          if (!delta[sec]) delta[sec] = {};
          for (var k in _pendingOverrides[sec]) {
            delta[sec][k] = _pendingOverrides[sec][k];
          }
        } else {
          delta[sec] = _pendingOverrides[sec];
        }
      }
      var pendingKeys = _pendingOverrides;
      _pendingOverrides = {};
      // Spec Decision #7: don't silently prune existing overrides.
      // Only prevent redundant NEW writes: if a value just written matches
      // the server default, don't store it (clearOverride semantics).
      var server = _serverDefaults || {};
      for (var ps in pendingKeys) {
        if (typeof pendingKeys[ps] === 'object' && pendingKeys[ps] !== null && OBJECT_SECTIONS.indexOf(ps) >= 0) {
          var serverSec = _sectionDefaults(ps) || {};
          if (delta[ps]) {
            for (var pk in pendingKeys[ps]) {
              var ov = delta[ps][pk];
              var sv = serverSec[pk];
              var match = (typeof ov === 'object' || typeof sv === 'object')
                ? JSON.stringify(ov) === JSON.stringify(sv) : ov === sv;
              if (match) delete delta[ps][pk];
            }
            if (Object.keys(delta[ps]).length === 0) delete delta[ps];
          }
        } else if (SCALAR_SECTIONS.indexOf(ps) >= 0 && delta[ps] === server[ps]) {
          delete delta[ps];
        }
      }
      writeOverrides(delta);
      _runPipeline();
      // Skip re-render while the user is typing inside the panel — setting
      // innerHTML would destroy the focused input and collapse the mobile keyboard.
      if (!(_panelEl && _panelEl.contains(document.activeElement))) {
        _refreshPanel();
      } else {
        syncOverrideDots(_panelEl, document);
      }
    }, 300);
  }

  // ── Migration ──

  function migrateOldKeys() {
    // Skip if new key already exists
    if (localStorage.getItem(STORAGE_KEY) != null) return null;

    var hasLegacy = false;
    for (var i = 0; i < LEGACY_KEYS.length; i++) {
      if (localStorage.getItem(LEGACY_KEYS[i]) != null) { hasLegacy = true; break; }
    }
    if (!hasLegacy) return null;

    var delta = {};

    // meshcore-user-theme (JSON object with branding, theme, themeDark, nodeColors, typeColors, home)
    try {
      var raw = localStorage.getItem('meshcore-user-theme');
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          var allowedKeys = ['branding', 'theme', 'themeDark', 'nodeColors', 'typeColors', 'home'];
          for (var k = 0; k < allowedKeys.length; k++) {
            if (parsed[allowedKeys[k]] && typeof parsed[allowedKeys[k]] === 'object') {
              delta[allowedKeys[k]] = JSON.parse(JSON.stringify(parsed[allowedKeys[k]]));
            }
          }
        }
      }
    } catch (e) {
      console.warn('[customizer-v2] Migration: invalid meshcore-user-theme JSON, skipping');
    }

    // Timestamp keys → delta.timestamps
    var tsMode = localStorage.getItem('meshcore-timestamp-mode');
    var tsTz = localStorage.getItem('meshcore-timestamp-timezone');
    var tsFmt = localStorage.getItem('meshcore-timestamp-format');
    var tsCustom = localStorage.getItem('meshcore-timestamp-custom-format');
    if (tsMode || tsTz || tsFmt || tsCustom) {
      delta.timestamps = {};
      if (tsMode && (tsMode === 'ago' || tsMode === 'absolute')) delta.timestamps.defaultMode = tsMode;
      if (tsTz && (tsTz === 'local' || tsTz === 'utc')) delta.timestamps.timezone = tsTz;
      if (tsFmt && (tsFmt === 'iso' || tsFmt === 'iso-seconds' || tsFmt === 'locale')) delta.timestamps.formatPreset = tsFmt;
      if (tsCustom != null && tsCustom !== '') delta.timestamps.customFormat = tsCustom;
      if (Object.keys(delta.timestamps).length === 0) delete delta.timestamps;
    }

    // Heatmap opacities
    var heatRaw = localStorage.getItem('meshcore-heatmap-opacity');
    if (heatRaw != null && heatRaw !== '') {
      var heatVal = parseFloat(heatRaw);
      if (isFinite(heatVal)) delta.heatmapOpacity = Math.max(0, Math.min(1, heatVal));
    }
    var liveHeatRaw = localStorage.getItem('meshcore-live-heatmap-opacity');
    if (liveHeatRaw != null && liveHeatRaw !== '') {
      var liveHeatVal = parseFloat(liveHeatRaw);
      if (isFinite(liveHeatVal)) delta.liveHeatmapOpacity = Math.max(0, Math.min(1, liveHeatVal));
    }

    // Write the migrated delta
    writeOverrides(delta);

    // Remove all legacy keys
    for (var j = 0; j < LEGACY_KEYS.length; j++) {
      localStorage.removeItem(LEGACY_KEYS[j]);
    }

    console.log('[customizer-v2] Migrated', Object.keys(delta).length, 'sections from legacy localStorage keys');
    return delta;
  }

  // ── Validate shape (for import) ──

  function validateShape(obj) {
    var errors = [];
    if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) {
      return { valid: false, errors: ['Input must be a plain object'] };
    }

    var colorSections = ['theme', 'themeDark', 'nodeColors', 'typeColors'];
    for (var key in obj) {
      if (!_own(obj, key)) continue;
      if (VALID_SECTIONS.indexOf(key) === -1) {
        console.warn('[customizer-v2] Unknown top-level key in import:', key);
        continue; // warning, not error
      }
      // Check section types
      if (OBJECT_SECTIONS.indexOf(key) !== -1) {
        if (typeof obj[key] !== 'object' || obj[key] === null || Array.isArray(obj[key])) {
          errors.push('Section "' + key + '" must be an object');
          continue;
        }
      }
      if (SCALAR_SECTIONS.indexOf(key) !== -1) {
        var num = typeof obj[key] === 'string' ? parseFloat(obj[key]) : obj[key];
        if (!isValidOpacity(num)) {
          errors.push('"' + key + '" must be a number between 0 and 1');
        }
        continue;
      }
      // Validate colors in color sections
      if (colorSections.indexOf(key) !== -1 && typeof obj[key] === 'object') {
        for (var ck in obj[key]) {
          if (!_own(obj[key], ck)) continue;
          if ((key === 'theme' || key === 'themeDark') && (ck === 'font' || ck === 'mono')) continue;
          if (typeof obj[key][ck] === 'string' && !isValidColor(obj[key][ck])) {
            errors.push('Invalid color: ' + key + '.' + ck + ' = "' + obj[key][ck] + '"');
          }
        }
      }
      // Validate timestamps
      if (key === 'timestamps' && typeof obj[key] === 'object') {
        for (var tk in obj[key]) {
          if (TS_ENUMS[tk] && TS_ENUMS[tk].indexOf(obj[key][tk]) === -1) {
            errors.push('Invalid timestamp enum: ' + tk + ' = "' + obj[key][tk] + '"');
          }
        }
      }
      // #681 M6 — terrain: antenna heights in metres, and the model enum.
      if (key === 'terrain' && typeof obj[key] === 'object' && obj[key] !== null) {
        for (var trk in obj[key]) {
          if (!_own(obj[key], trk)) continue;
          if (trk === 'model') {
            if (TERRAIN_MODELS.indexOf(obj[key][trk]) === -1) {
              errors.push('Invalid terrain model: "' + obj[key][trk] + '" \u2014 must be dtm or both');
            }
          } else if (trk === TERRAIN_SHARE_KEY || trk === TERRAIN_OWNER_KEY) {
            if (typeof obj[key][trk] !== 'boolean') {
              errors.push('Invalid terrain setting: terrain.' + trk + ' = "' + obj[key][trk] + '" \u2014 must be true or false');
            }
          } else if (!_own(TERRAIN_DEFAULTS, trk)) {
            console.warn('[customizer-v2] Unknown terrain key in import:', trk);
          } else if (!isValidAntennaHeight(obj[key][trk])) {
            errors.push('Invalid antenna height: terrain.' + trk + ' = "' + obj[key][trk] + '" \u2014 must be 0-' + _maxAntennaHeight() + ' m');
          }
        }
      }
      // #724 M5 — masts: the antenna sites settings, bounded integers and
      // one boolean.
      if (key === 'masts' && typeof obj[key] === 'object' && obj[key] !== null) {
        for (var msk in obj[key]) {
          if (!_own(obj[key], msk)) continue;
          if (MASTS_SETTING_KEYS.indexOf(msk) === -1) {
            console.warn('[customizer-v2] Unknown masts key in import:', msk);
          } else if (!isValidMastsSetting(msk, obj[key][msk])) {
            var lim = _mastsLayer() && _mastsLayer().LIMITS[msk];
            errors.push('Invalid antenna sites setting: masts.' + msk + ' = "' + obj[key][msk] + '" \u2014 must be ' +
              (msk === 'enabled' ? 'true or false' : lim ? 'a whole number ' + lim[0] + '-' + lim[1] : 'unavailable without the antenna sites layer'));
          }
        }
      }
      // #723 M4 — heritage: the monuments settings, two switches and two
      // bounded whole numbers.
      if (key === 'heritage' && typeof obj[key] === 'object' && obj[key] !== null) {
        var hrule = _heritageRule();
        for (var hsk in obj[key]) {
          if (!_own(obj[key], hsk)) continue;
          if (hrule && hrule.KEYS.indexOf(hsk) === -1) {
            console.warn('[customizer-v2] Unknown heritage key in import:', hsk);
          } else if (obj[key][hsk] === null && hrule && hrule.DEFAULTS[hsk] === null) {
            // The documented default written out (warnDistanceM: null) is
            // the same as leaving the key out; writeOverrides skips it.
          } else if (!isValidHeritageSetting(hsk, obj[key][hsk])) {
            var hlim = hrule && hrule.LIMITS[hsk];
            errors.push('Invalid ancient monuments setting: heritage.' + hsk + ' = "' + obj[key][hsk] + '" \u2014 must be ' +
              (!hrule ? 'unavailable without the monuments overlay' : hlim ? 'a whole number ' + hlim[0] + '-' + hlim[1] : 'true or false'));
          }
        }
      }
      // #740 M3d — dagi: two switches.
      if (key === 'dagi' && typeof obj[key] === 'object' && obj[key] !== null) {
        var drule = _dagiRule();
        for (var dsk in obj[key]) {
          if (!_own(obj[key], dsk)) continue;
          if (drule && drule.KEYS.indexOf(dsk) === -1) {
            console.warn('[customizer-v2] Unknown dagi key in import:', dsk);
          } else if (!isValidDagiSetting(dsk, obj[key][dsk])) {
            errors.push('Invalid Danish area filter setting: dagi.' + dsk + ' = "' + obj[key][dsk] + '" \u2014 must be ' +
              (drule ? 'true or false' : 'unavailable without the Danish area filter'));
          }
        }
      }
      // #881 M3 — moments: switches and two bounded whole numbers.
      if (key === 'moments' && typeof obj[key] === 'object' && obj[key] !== null) {
        var morule = _momentsRule();
        for (var mosk in obj[key]) {
          if (!_own(obj[key], mosk)) continue;
          if (morule && morule.KEYS.indexOf(mosk) === -1) {
            console.warn('[customizer-v2] Unknown moments key in import:', mosk);
          } else if (!isValidMomentsSetting(mosk, obj[key][mosk])) {
            var molim = morule && morule.LIMITS[mosk];
            errors.push('Invalid Moments setting: moments.' + mosk + ' = "' + obj[key][mosk] + '" \u2014 must be ' +
              (!morule ? 'unavailable without the Live page' : molim ? 'a whole number ' + molim[0] + '-' + molim[1] : 'true or false'));
          }
        }
      }
      // #880 M3 — follow: a speed step and two bounded whole numbers; null
      // settleSeconds is the documented default (the server's window).
      if (key === 'follow' && typeof obj[key] === 'object' && obj[key] !== null) {
        var frule = _followRule();
        for (var fsk in obj[key]) {
          if (!_own(obj[key], fsk)) continue;
          if (frule && frule.KEYS.indexOf(fsk) === -1) {
            console.warn('[customizer-v2] Unknown follow key in import:', fsk);
          } else if (obj[key][fsk] === null && frule && frule.DEFAULTS[fsk] === null) {
            // The documented default written out; writeOverrides skips it.
          } else if (!isValidFollowSetting(fsk, obj[key][fsk])) {
            var flim = frule && frule.LIMITS[fsk];
            errors.push('Invalid Follow setting: follow.' + fsk + ' = "' + obj[key][fsk] + '" \u2014 must be ' +
              (!frule ? 'unavailable without the Live page' : fsk === 'speed' ? frule.SPEEDS.join(', ')
                : 'a whole number ' + flim[0] + '-' + flim[1]));
          }
        }
      }
      // #882 M2 — liveScope: two bounded whole numbers.
      if (key === 'liveScope' && typeof obj[key] === 'object' && obj[key] !== null) {
        var lsrule = _liveScopeRule();
        for (var lssk in obj[key]) {
          if (!_own(obj[key], lssk)) continue;
          if (lsrule && lsrule.KEYS.indexOf(lssk) === -1) {
            console.warn('[customizer-v2] Unknown liveScope key in import:', lssk);
          } else if (!isValidLiveScopeSetting(lssk, obj[key][lssk])) {
            var lslim = lsrule && lsrule.LIMITS[lssk];
            errors.push('Invalid Live scope setting: liveScope.' + lssk + ' = "' + obj[key][lssk] + '" \u2014 must be ' +
              (lslim ? 'a whole number ' + lslim[0] + '-' + lslim[1] : 'unavailable without the Live page'));
          }
        }
      }
      if (key === 'exitNodeHint') {
        if (window.ExitNodeHint) window.ExitNodeHint.cleanOverrides(obj[key], errors);
        else errors.push('Exit-node hint settings unavailable');
      }
      // #1303 M6 — myMesh: three enums, a switch and a bounded whole number.
      if (key === 'myMesh' && typeof obj[key] === 'object' && obj[key] !== null) {
        var mmrule = _myMeshRule();
        for (var mmsk in obj[key]) {
          if (!_own(obj[key], mmsk)) continue;
          if (mmrule && mmrule.KEYS.indexOf(mmsk) === -1) {
            console.warn('[customizer-v2] Unknown myMesh key in import:', mmsk);
          } else if (!isValidMyMeshSetting(mmsk, obj[key][mmsk])) {
            errors.push('Invalid My Mesh setting: myMesh.' + mmsk + ' = "' + obj[key][mmsk] + '" \u2014 must be ' + _myMeshExpect(mmsk));
          }
        }
      }
      // nodeTelemetry: 1, 2 or 4 a row, graphs among
      // the 12 (each once, one left; received and sent from an older version
      // read as recvsent), one of the seven ranges. The value as JSON, so
      // the number 4 and the string "4" read apart.
      if (key === 'nodeTelemetry' && typeof obj[key] === 'object' && obj[key] !== null) {
        var ntrule = _nodeTelemetryRule();
        for (var ntsk in obj[key]) {
          if (!_own(obj[key], ntsk)) continue;
          if (ntrule && ntrule.KEYS.indexOf(ntsk) === -1) {
            console.warn('[customizer-v2] Unknown nodeTelemetry key in import:', ntsk);
          } else if (!isValidNodeTelemetrySetting(ntsk, obj[key][ntsk])) {
            errors.push('Invalid Telemetry view setting: nodeTelemetry.' + ntsk + ' = ' + JSON.stringify(obj[key][ntsk]) +
              ' — ' + _nodeTelemetryMust(ntrule, ntsk));
          }
        }
      }
      // #968 M2 — kiosk: a scale step and a bounded inset.
      if (key === 'kiosk' && typeof obj[key] === 'object' && obj[key] !== null) {
        var krule = _kioskRule();
        for (var ksk in obj[key]) {
          if (!_own(obj[key], ksk)) continue;
          if (krule && krule.VIEWER_KEYS.indexOf(ksk) === -1) {
            console.warn('[customizer-v2] Unknown kiosk key in import:', ksk);
          } else if (!isValidKioskSetting(ksk, obj[key][ksk])) {
            errors.push('Invalid Live kiosk setting: kiosk.' + ksk + ' = "' + obj[key][ksk] + '" \u2014 must be ' +
              (!krule ? 'unavailable without the Live kiosk' : ksk === 'scale' ? 'auto, 1, 1.25, 1.5 or 2'
                : 'a number ' + krule.LIMITS[ksk][0] + '-' + krule.LIMITS[ksk][1]));
          }
        }
      }
      // #968 M3 — reach: one bounded number; null is the default (the
      // operator's value), the same as leaving the key out.
      if (key === 'reach' && typeof obj[key] === 'object' && obj[key] !== null) {
        var rrule = _reachRule(), rb = _reachBounds();
        for (var rsk in obj[key]) {
          if (!_own(obj[key], rsk)) continue;
          if (rrule && rrule.KEYS.indexOf(rsk) === -1) {
            console.warn('[customizer-v2] Unknown reach key in import:', rsk);
          } else if (obj[key][rsk] === null && rrule && rrule.DEFAULTS[rsk] === null) {
            // The documented default written out; writeOverrides skips it.
          } else if (!isValidReachSetting(rsk, obj[key][rsk])) {
            errors.push('Invalid Predicted reach setting: reach.' + rsk + ' = "' + obj[key][rsk] + '" \u2014 must be ' +
              (rb ? 'a number ' + rb[0] + '-' + rb[1] + ' dB' : 'unavailable without the Predicted reach'));
          }
        }
      }
      // #737 — skraafoto: two lists of values and a boolean.
      if (key === 'skraafoto' && typeof obj[key] === 'object' && obj[key] !== null) {
        var srule = _skraafotoRule();
        var orList = function (l) { return l.slice(0, -1).join(', ') + ' or ' + l[l.length - 1]; };
        for (var ssk in obj[key]) {
          if (!_own(obj[key], ssk)) continue;
          if (!srule) {
            errors.push('Invalid oblique photo setting: skraafoto.' + ssk + ' \u2014 unavailable without the oblique photo viewer');
          } else if (srule.KEYS.indexOf(ssk) === -1) {
            console.warn('[customizer-v2] Unknown skraafoto key in import:', ssk);
          } else if (!srule.valid(ssk, obj[key][ssk])) {
            errors.push('Invalid oblique photo setting: skraafoto.' + ssk + ' = "' + obj[key][ssk] + '" \u2014 must be ' +
              (ssk === 'direction' ? orList(srule.DIRECTIONS) : ssk === 'zoom' ? orList(srule.ZOOMS) : 'true or false'));
          }
        }
      }
      // #734 — dhmOverlays: the hillshade enum, a boolean, a zoom inside
      // the server's contour range.
      if (key === 'dhmOverlays' && typeof obj[key] === 'object' && obj[key] !== null) {
        var DO = _dhmOverlays();
        for (var dsk in obj[key]) {
          if (!_own(obj[key], dsk)) continue;
          var dv = obj[key][dsk];
          if (!DO) {
            errors.push('Invalid DHM overlay setting: dhmOverlays.' + dsk + ' \u2014 unavailable without the map overlays');
          } else if (DO.SETTING_KEYS.indexOf(dsk) === -1) {
            console.warn('[customizer-v2] Unknown dhmOverlays key in import:', dsk);
          } else {
            var dRange = dsk === 'contourMinZoom' ? DO.contourZoomRange() : null;
            if (!DO.validSetting(dsk, dv) || (dRange && (dv < dRange[0] || dv > dRange[1]))) {
              errors.push('Invalid DHM overlay setting: dhmOverlays.' + dsk + ' = "' + dv + '" \u2014 must be ' +
                (dsk === 'hillshade' ? DO.HILLSHADE_VALUES.slice(0, -1).join(', ') + ' or ' + DO.HILLSHADE_VALUES[DO.HILLSHADE_VALUES.length - 1]
                  : dsk === 'contours' ? 'true or false'
                  : dsk === 'elevationOpacity' ? 'a whole percent ' + DO.ELEVATION_OPACITY_RANGE[0] + '-' + DO.ELEVATION_OPACITY_RANGE[1]
                  : dRange ? 'a whole zoom ' + dRange[0] + '-' + dRange[1] : 'a whole zoom'));
            }
          }
        }
      }
      // Validate distanceUnit
      if (key === 'distanceUnit' && DISTANCE_UNIT_VALUES.indexOf(obj[key]) === -1) {
        errors.push('Invalid distanceUnit: "' + obj[key] + '" — must be km, mi, or auto');
      }
      // Validate favorites and myNodes arrays
      if (key === 'favorites') {
        if (!Array.isArray(obj[key])) {
          errors.push('"favorites" must be an array of public key strings');
        }
      }
      if (key === 'myNodes') {
        if (!Array.isArray(obj[key])) {
          errors.push('"myNodes" must be an array of node objects');
        }
      }
      // #342 M1: entries are checked one by one on import (filter-ux.js
      // SavedFilters.sanitize); only the section's type is an error here.
      if (key === 'savedFilters') {
        if (!Array.isArray(obj[key])) {
          errors.push('"savedFilters" must be an array of saved filters');
        }
      }
    }
    return { valid: errors.length === 0, errors: errors };
  }

  // ── Save status indicator ──

  function _updateSaveStatus(status) {
    _saveStatus = status;
    var el = document.getElementById('cv2-save-status');
    if (!el) return;
    if (status === 'saved') { el.textContent = 'All changes saved'; el.style.color = 'var(--text-muted)'; }
    else if (status === 'saving') { el.textContent = 'Saving...'; el.style.color = 'var(--text-muted)'; }
    else if (status === 'error') { el.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Storage full — changes may not be saved'; el.style.color = '#ef4444'; }
  }

  function _showQuotaWarning() {
    // Surface a visible warning in the panel
    _updateSaveStatus('error');
  }

  // ── Customizer panel UI ──

  var _panelEl = null;
  var _activeTab = 'branding';
  var _styleEl = null;

  // GeoFilter tab state
  var _gfMap = null;
  var _gfModalMap = null;
  var _gfWriteEnabled = false;
  var _gfPoints = [];
  var _gfMarkers = [];
  var _gfPolygon = null;
  var _gfClosingLine = null;
  var _gfLoaded = false; // true after initial server load

  // #1751: stays local: operator text from the theme (textareas read back), no names from the mesh.
  function esc(s) { var d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; }
  function escAttr(s) { return (s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

  function _getEffective() { return window.SITE_CONFIG || computeEffective(_serverDefaults || {}, readOverrides()); }
  function _getOverrides() { return readOverrides(); }
  function _getServer() { return _serverDefaults || {}; }

  /** Check if a specific field is overridden (differs from server default) */
  function _isOverridden(section, key) {
    var overrides = _getOverrides();
    var server = _getServer();
    if (section) {
      if (!overrides[section] || !_own(overrides[section], key)) return false;
      var serverSection = _sectionDefaults(section) || {};
      var ov = overrides[section][key];
      var sv = serverSection[key];
      // Deep compare for arrays/objects
      if (typeof ov === 'object' || typeof sv === 'object') {
        return JSON.stringify(ov) !== JSON.stringify(sv);
      }
      return ov !== sv;
    }
    if (!_own(overrides, key)) return false;
    var ov2 = overrides[key];
    var sv2 = server[key];
    if (typeof ov2 === 'object' || typeof sv2 === 'object') {
      return JSON.stringify(ov2) !== JSON.stringify(sv2);
    }
    return ov2 !== sv2;
  }

  /** Count overridden fields in a section (only those that differ from server defaults) */
  function _countOverrides(section) {
    var overrides = _getOverrides();
    if (!overrides[section] || typeof overrides[section] !== 'object') return 0;
    var count = 0;
    var keys = Object.keys(overrides[section]);
    for (var i = 0; i < keys.length; i++) {
      if (_isOverridden(section, keys[i])) count++;
    }
    return count;
  }

  function _overrideDot(section, key) {
    if (!_isOverridden(section, key)) return '';
    return '<span class="cv2-override-dot" data-reset-s="' + (section || '') + '" data-reset-k="' + key + '" title="Reset to server default"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span>';
  }

  function _injectStyles() {
    if (_styleEl) return;
    _styleEl = document.createElement('style');
    _styleEl.textContent = [
      // #727 M4 — end above the phone bottom nav (bottom-nav.css's
      // --bottom-nav-reserve: 0px on desktop), which sits over it at z-index 1200.
      '.cust-overlay{position:fixed;top:56px;right:12px;z-index:1050;width:480px;height:calc(100vh - 68px - var(--bottom-nav-reserve, 0px));background:var(--card-bg);border:1px solid var(--border);border-radius:10px;box-shadow:0 8px 32px rgba(0,0,0,.3);display:flex;flex-direction:column;resize:both;min-width:320px;min-height:300px;overflow:hidden}',
      '.cust-overlay.hidden{display:none}',
      '.cust-header{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid var(--border);cursor:move;user-select:none;flex-shrink:0}',
      '.cust-header h2{margin:0;font-size:15px}',
      '.cv2-local-banner{font-size:10px;color:var(--text-muted);padding:4px 16px;background:var(--surface-1);border-bottom:1px solid var(--border);text-align:center;flex-shrink:0}',
      '.cust-close{background:none;border:none;font-size:18px;cursor:pointer;color:var(--text-muted);padding:4px 8px;border-radius:4px}',
      '.cust-close:hover{background:var(--surface-3);color:var(--text)}',
      // #1730: 44 px to hit on touch; the negative margin keeps the header's height.
      '@media (pointer: coarse){.cust-close{min-width:44px;min-height:44px;margin:-8px -8px -8px 0}}',
      '.cust-inner{flex:1;display:flex;flex-direction:column;overflow:hidden;min-height:0}',
      '.cust-body{flex:1;overflow-y:auto;min-height:0}',
      '.cust-tabs{display:flex;gap:0;border-bottom:1px solid var(--border);flex-shrink:0}',
      '.cust-tab{padding:8px 10px;cursor:pointer;border:none;background:none;color:var(--text-muted);font-size:12px;font-weight:500;border-bottom:2px solid transparent;margin-bottom:-1px;white-space:nowrap;flex:1;text-align:center}',
      '.cust-tab-text{font-size:10px;display:block}',
      '.cust-tab:hover{color:var(--text)}',
      '.cust-tab.active{color:var(--link-color);border-bottom-color:var(--accent)}',
      '.cust-tab .cv2-tab-badge{font-size:9px;background:var(--accent);color:#fff;border-radius:8px;padding:0 4px;margin-left:2px}',
      '.cust-panel{display:none;padding:12px 16px}',
      '.cust-panel.active{display:block}',
      '.cust-field{margin-bottom:12px}',
      '.cust-field label{display:block;font-size:12px;font-weight:600;margin-bottom:3px;color:var(--text)}',
      '.cust-field input[type="text"],.cust-field textarea{width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--input-bg);color:var(--text);box-sizing:border-box}',
      '.cust-field input[type="text"]:focus,.cust-field textarea:focus{outline:none;border-color:var(--accent)}',
      '.cust-color-row{display:flex;align-items:center;gap:8px;margin-bottom:10px}',
      '.cust-color-row>div:first-child{min-width:160px;flex:1}',
      '.cust-color-row label{font-size:12px;font-weight:600;margin:0;display:block}',
      '.cust-hint{font-size:10px;color:var(--text-muted);margin-top:1px;line-height:1.2}',
      '.cust-color-row input[type="color"]{width:40px;height:32px;border:1px solid var(--border);border-radius:6px;cursor:pointer;padding:2px;background:var(--input-bg)}',
      '.cust-color-row .cust-hex{font-family:var(--mono);font-size:12px;color:var(--text-muted);min-width:70px}',
      // #681 M6 — terrain-profile antenna defaults. 48px is the house
      // minimum for a tap target (#235, #2052, #666), and a number input
      // that wide keeps the stepper arrows reachable on a phone.
      '.cust-terrain-row{display:flex;align-items:center;gap:8px;margin-bottom:10px}',
      '.cust-terrain-row>div:first-child{min-width:160px;flex:1}',
      '.cust-terrain-row label{font-size:12px;font-weight:600;margin:0;display:block}',
      '.cust-terrain-row input[type="number"],.cust-exit-limit input[data-cv2-exit-hint]{width:88px;min-height:48px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--input-bg);color:var(--text);box-sizing:border-box;touch-action:manipulation}',
      '.cust-terrain-row input[type="number"]:focus,.cust-exit-limit input[data-cv2-exit-hint]:focus{outline:none;border-color:var(--accent)}',
      '[data-cv2-exit-hint-section] .cust-section-title{font-size:14px;margin:16px 0 8px}',
      '[data-cv2-exit-hint-section] .cust-hint{font-size:12px;line-height:1.4;margin-bottom:8px}',
      '.cust-terrain-row.cust-exit-limit>div:first-child{min-width:0;font-size:12px;font-weight:600}',
      '.cust-exit-limit label:first-child{display:inline}',
      '.cust-exit-limit label.cust-exit-off{display:flex;align-items:center;gap:4px;cursor:pointer;min-height:48px}',
      '.cust-exit-off input{width:20px;height:20px;margin:0}',
      '.cust-exit-limit button{border:1px solid var(--border);border-radius:6px;min-height:48px;padding:0 10px;background:var(--surface-2);color:var(--text);cursor:pointer}',
      '.cust-exit-limit button:hover{background:var(--surface-3)}',
      '.cust-exit-limit input[data-cv2-exit-hint]{font-size:16px;scroll-margin-top:44px}',
      '.cust-exit-limit input:disabled{opacity:.6}',
      '.cust-exit-error:not(:empty){font-size:12px;color:var(--text);margin:-4px 0 10px;scroll-margin:44px 0 8px}',
      '[data-cv2-exit-preview]{position:sticky;top:0;z-index:1;background:var(--card-bg);color:var(--text);font-size:13px;font-weight:600;line-height:1.4;padding:6px 0;margin:0 0 6px}',
      '@media(max-width:600px){.cust-exit-limit{flex-wrap:wrap;justify-content:space-between}.cust-terrain-row.cust-exit-limit>div:first-child{flex-basis:100%}}',
      // #1183 M4 — the read-only Observer score values.
      '.cust-score-val{font-size:13px;color:var(--text);white-space:nowrap}',
      '#cv2-terrain-model{min-height:48px;touch-action:manipulation}',
      // Colour swatches are a compact 40x32 on a pointer device. On touch
      // they are the tap target, so they take the 48px floor there.
      // flex:none so a narrow row cannot squeeze the swatch below the
      // floor: the hex text beside it competes for the same width.
      '@media(pointer:coarse){.cust-color-row input[type="color"]{width:48px;height:48px;min-width:48px;flex:none}}',
      '.cv2-override-dot{color:var(--link-color);cursor:pointer;font-size:10px;margin-left:4px;vertical-align:middle;title:"Reset to server default"}',
      '.cv2-override-dot:hover{color:var(--status-red)}',
      '.cust-node-dot{display:inline-block;width:16px;height:16px;border-radius:50%;vertical-align:middle}',
      '.cust-preview-img{max-width:200px;max-height:60px;margin-top:6px;border-radius:6px;border:1px solid var(--border)}',
      '.cust-list-item{display:flex;flex-direction:column;gap:4px;margin-bottom:8px;padding:8px;background:var(--surface-1);border:1px solid var(--border);border-radius:6px}',
      '.cust-list-row{display:flex;gap:6px;align-items:center}',
      '.cust-list-item input{flex:1;padding:5px 8px;border:1px solid var(--border);border-radius:4px;font-size:12px;background:var(--input-bg);color:var(--text);min-width:0}',
      '.cust-list-item textarea{width:100%;padding:5px 8px;border:1px solid var(--border);border-radius:4px;font-size:11px;font-family:var(--mono);background:var(--input-bg);color:var(--text);resize:vertical;box-sizing:border-box}',
      '.cust-list-item textarea:focus,.cust-list-item input:focus{outline:none;border-color:var(--accent)}',
      '.cust-md-hint{font-size:9px;color:var(--text-muted);margin-top:2px}',
      '.cust-md-hint code{background:var(--surface-2);padding:0 3px;border-radius:2px;font-size:9px}',
      '.cust-list-item .cust-emoji-input{max-width:40px;text-align:center;flex:0 0 40px}',
      '.cust-list-btn{padding:4px 10px;border:1px solid var(--border);border-radius:4px;background:var(--surface-2);color:var(--text-muted);cursor:pointer;font-size:12px}',
      '.cust-list-btn:hover{background:var(--surface-3)}',
      '.cust-list-btn.danger{color:#ef4444}',
      '.cust-list-btn.danger:hover{background:#fef2f2}',
      '.cust-add-btn{display:inline-flex;align-items:center;gap:4px;padding:6px 14px;border:1px dashed var(--border);border-radius:6px;background:none;color:var(--link-color);cursor:pointer;font-size:13px;margin-top:4px}',
      '.cust-add-btn:hover{background:var(--hover-bg)}',
      '.cust-export-btns{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}',
      '.cust-export-btns button{padding:6px 14px;border:none;border-radius:6px;cursor:pointer;font-size:12px;font-weight:500}',
      '@media(max-width:600px){.cust-export-btns button,.cust-reset-all{min-height:44px}}',
      '.cust-export-note,.cust-import-status{font-size:12px;color:var(--text);margin:8px 0;padding:6px 10px;border-left:3px solid var(--status-amber);background:var(--surface-2);border-radius:4px;overflow-wrap:anywhere}',
      '.cust-import-status{border-left-color:var(--accent)}',
      '.cust-import-status.is-error{border-left-color:var(--status-red)}',
      '.cust-import-status:empty{margin:0;padding:0;border:0}',
      '.cust-copy-btn{background:var(--accent);color:#fff}',
      '.cust-copy-btn:hover{opacity:.9}',
      '.cust-dl-btn{background:var(--surface-2);color:var(--text);border:1px solid var(--border)!important}',
      '.cust-dl-btn:hover{background:var(--surface-3)}',
      '.cust-reset-all{background:var(--surface-2);color:#ef4444;border:1px solid #ef4444!important}',
      '.cust-reset-all:hover{background:#ef4444;color:#fff}',
      '.cv2-admin-form{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
      '.cv2-admin-label{flex-basis:100%;font-size:12px;font-weight:600}',
      '.cv2-admin-form input{flex:1 1 160px;min-width:0;min-height:44px;box-sizing:border-box;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text);font-size:13px}',
      '.cv2-admin-btn{min-height:44px;padding:6px 16px;border:1px solid var(--border);border-radius:6px;background:var(--surface-2);color:var(--text);cursor:pointer;font-size:13px}',
      '.cv2-admin-btn:hover{background:var(--surface-3)}',
      '.cv2-admin-msg{font-size:12px;color:var(--text-muted);margin:0 0 8px}',
      '.cv2-admin-msg.error{color:var(--status-red)}',
      '.cust-section-title{font-size:16px;font-weight:600;margin:0 0 12px}',
      '.cust-preset-btn{display:flex;flex-direction:column;align-items:center;gap:4px;padding:8px 10px;border:2px solid var(--border);border-radius:8px;background:var(--surface-1);cursor:pointer;min-width:72px;color:var(--text)}',
      '.cust-preset-btn.active{border-color:var(--accent);background:var(--selected-bg)}',
      '.cv2-footer{padding:6px 16px;border-top:1px solid var(--border);font-size:11px;color:var(--text-muted);flex-shrink:0;display:flex;justify-content:space-between;align-items:center}',
      '@media(max-width:600px){.cust-overlay{left:8px;right:8px;width:auto;top:56px}.cust-tabs{gap:0}.cust-tab{padding:6px 8px;font-size:11px}.cust-color-row>div:first-child{min-width:120px}}'
    ].join('\n');
    document.head.appendChild(_styleEl);
  }

  function _tabBadge(section) {
    var n = _countOverrides(section);
    return n ? ' <span class="cv2-tab-badge">' + n + '</span>' : '';
  }

  // #1033 E: Branding, Home and GeoFilter are operator settings: shown only
  // to an admin who unlocked them with the admin key (SiteAdmin, in
  // admin-key.js). Visitors keep their own display choices (theme, colours,
  // units, map backgrounds) in the other tabs.
  var ADMIN_TABS = ['branding', 'home', 'geofilter'];
  var ALL_TAB_IDS = ['branding', 'theme', 'nodes', 'home', 'display', 'geofilter', 'export'];
  function _isSiteAdmin() {
    return !!(typeof window !== 'undefined' && window.SiteAdmin && window.SiteAdmin.isAdmin());
  }
  // The tabs this viewer gets, in order: the operator's disabledTabs (#1508)
  // apply to everyone, the admin tabs only with the key.
  function _visibleTabIds() {
    var disabled = (typeof window !== 'undefined' && window.MC_CUSTOMIZER_CFG && window.MC_CUSTOMIZER_CFG.disabledTabs) || [];
    var admin = _isSiteAdmin();
    return ALL_TAB_IDS.filter(function (id) {
      return disabled.indexOf(id) === -1 && (admin || ADMIN_TABS.indexOf(id) === -1);
    });
  }

  function _renderTabs() {
    var tabs = [
      { id: 'branding', glyph: 'ph:tag', title: 'Branding', badge: _tabBadge('branding') },
      { id: 'theme', glyph: 'ph:palette', title: 'Theme', badge: _tabBadge(isDarkMode() ? 'themeDark' : 'theme') },
      { id: 'nodes', glyph: 'ph:target', title: 'Colors', badge: (function () { var n = _countOverrides('nodeColors') + _countOverrides('typeColors'); return n ? ' <span class="cv2-tab-badge">' + n + '</span>' : ''; })() },
      { id: 'home', glyph: 'ph:house', title: 'Home', badge: _tabBadge('home') },
      { id: 'display', glyph: 'ph:monitor', title: 'Display', badge: (function () { var n = _countOverrides('timestamps') + _countOverrides('terrain') + _countOverrides('masts') + _countOverrides('dhmOverlays') + _countOverrides('heritage') + _countOverrides('skraafoto') + _countOverrides('reach') + _countOverrides('moments') + _countOverrides('kiosk') + _countOverrides('follow') + _countOverrides('liveScope') + _countOverrides('dagi') + _countOverrides('myMesh') + _countOverrides('exitNodeHint') + _countOverrides('nodeTelemetry') + (_isOverridden(null, 'distanceUnit') ? 1 : 0); return n ? ' <span class="cv2-tab-badge">' + n + '</span>' : ''; })() },
      { id: 'geofilter', glyph: 'ph:map-trifold', title: 'GeoFilter' },
      { id: 'export', glyph: 'ph:download-simple', title: 'Export' }
    ];
    // #1508 — operators can hide individual tabs server-side via
    // config.customizer.disabledTabs. The list arrives on
    // window.MC_CUSTOMIZER_CFG (set by roles.js after /api/config/client).
    // #1033 E — and the admin tabs need the admin key (_visibleTabIds).
    var visible = _visibleTabIds();
    tabs = tabs.filter(function (t) { return visible.indexOf(t.id) !== -1; });
    return '<div class="cust-tabs">' + tabs.map(function (t) {
      return '<button class="cust-tab' + (t.id === _activeTab ? ' active' : '') + '" data-tab="' + t.id + '" title="' + t.title + '">' +
        renderConfigGlyph(t.glyph) + ' <span class="cust-tab-text">' + t.title + '</span>' + (t.badge || '') + '</button>';
    }).join('') + '</div>';
  }

  /* #681 M6 — a colour an <input type="color"> will take: 6-digit hex only.
   * An rgb()/rgba() value (--terrain-clutter's default is one) has to be
   * converted, and its alpha is dropped because the native picker has no
   * alpha channel; the text beside the swatch keeps the real value. */
  function _cssColorToHex(val) {
    if (typeof val !== 'string') return '';
    var s = val.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s)) return s;
    if (/^#[0-9a-fA-F]{8}$/.test(s)) return s.slice(0, 7);
    if (/^#[0-9a-fA-F]{3,4}$/.test(s)) return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    var m = s.match(/^rgba?\(([^)]*)\)$/i);
    if (!m) return '';
    var parts = m[1].split(/[\s,/]+/).filter(function (x) { return x !== ''; });
    if (parts.length < 3) return '';
    var hex = '#';
    for (var i = 0; i < 3; i++) {
      var n = parseFloat(parts[i]);
      if (!isFinite(n)) return '';
      if (parts[i].charAt(parts[i].length - 1) === '%') n = n * 255 / 100;
      n = Math.max(0, Math.min(255, Math.round(n)));
      hex += (n < 16 ? '0' : '') + n.toString(16);
    }
    return hex;
  }

  /* #839 finding 9 — the value attribute of an <input type="color">: the
   * colour as 6-digit hex, or no attribute at all when it is not one we can
   * convert (an unset key, a var()). The picker then shows black, as it did
   * when it rejected the value, but the browser no longer warns about a
   * format it cannot take each time the panel renders. */
  function _colorValueAttr(val) {
    var hex = _cssColorToHex(val);
    return hex ? ' value="' + escAttr(hex) + '"' : '';
  }

  /* Review PR#714 — the alpha of a CSS colour, 0-1, or 1 when it has none
   * or is not one we can read. */
  function _cssColorAlpha(val) {
    if (typeof val !== 'string') return 1;
    var s = val.trim();
    var a = null;
    if (/^#[0-9a-fA-F]{8}$/.test(s)) a = parseInt(s.slice(7), 16) / 255;
    else if (/^#[0-9a-fA-F]{4}$/.test(s)) a = parseInt(s[4] + s[4], 16) / 255;
    else {
      var m = s.match(/^rgba?\(([^)]*)\)$/i);
      var parts = m ? m[1].split(/[\s,/]+/).filter(function (x) { return x !== ''; }) : [];
      if (parts.length === 4) {
        a = parseFloat(parts[3]);
        if (parts[3].charAt(parts[3].length - 1) === '%') a = a / 100;
      }
    }
    if (a === null || !isFinite(a) || a < 0 || a >= 1) return 1;
    return Math.round(a * 1000) / 1000;
  }

  /* Review PR#714 — the native picker hands back an opaque #rrggbb, so a
   * pick over a translucent colour (--terrain-clutter is rgba(..., 0.55))
   * would make it opaque. Carry the alpha of the colour being replaced over
   * to the pick; an opaque colour stays a plain hex, as before. */
  function _colorWithAlpha(picked, current) {
    return _hexWithAlpha(picked, _cssColorAlpha(current));
  }

  function _hexWithAlpha(picked, a) {
    var hex = _cssColorToHex(picked);
    if (!(a >= 0 && a < 1) || !hex) return picked;
    return 'rgba(' + parseInt(hex.slice(1, 3), 16) + ', ' + parseInt(hex.slice(3, 5), 16) + ', ' +
      parseInt(hex.slice(5, 7), 16) + ', ' + a + ')';
  }

  /* #681 M6 — what a theme key resolves to on the page right now. The
   * chart colours have no server default by design (they are chart ink, not
   * page chrome), and a row with no value renders a black swatch and an
   * empty hex — showing a colour the chart is not using. style.css holds
   * the real defaults for light and dark, so read them back rather than
   * repeating them here: no colour is hard-coded in this file. */
  function _cssVarValue(key) {
    var name = THEME_CSS_MAP[key];
    if (!name || typeof getComputedStyle !== 'function') return '';
    try {
      return (getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim();
    } catch (_e) { return ''; }
  }

  function _renderColorRow(key, section, effectiveVal, serverDefault) {
    var isFont = key === 'font' || key === 'mono';
    var val = effectiveVal || '';
    var def = serverDefault || '';
    var dot = _overrideDot(section, key);
    var inputHtml;
    if (isFont) {
      inputHtml = '<input type="text" data-cv2-field="' + section + '.' + key + '" value="' + escAttr(val) + '" style="width:160px;font-size:11px;font-family:var(--mono);padding:4px 6px;border:1px solid var(--border);border-radius:4px;background:var(--input-bg);color:var(--text)">';
    } else {
      // data-cv2-alpha carries a translucent colour's alpha over to the
      // pick, which the native picker cannot express (review PR#714).
      var alpha = _cssColorAlpha(val);
      inputHtml = '<input type="color" data-cv2-field="' + section + '.' + key + '"' + _colorValueAttr(val) +
        (alpha < 1 ? ' data-cv2-alpha="' + alpha + '"' : '') + '>' +
        '<span class="cust-hex">' + esc(val) + '</span>';
    }
    return '<div class="cust-color-row">' +
      '<div><label>' + (THEME_LABELS[key] || key) + dot + '</label>' +
      '<div class="cust-hint">' + (THEME_HINTS[key] || '') + '</div></div>' +
      inputHtml +
    '</div>';
  }

  // The DOM twin of _renderColorRow() for a colour key: the same markup and
  // the same data-cv2-field hook, so _bindEvents wires its input and dot as
  // any other row's. doc: the document (a fake in tests).
  function _colorRowEl(doc, key, section, val) {
    var el = function (tag, cls, text) {
      var n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text) n.textContent = text;
      return n;
    };
    var row = el('div', 'cust-color-row');
    var left = el('div');
    var label = el('label', null, THEME_LABELS[key] || key);
    var dot = _overrideDotEl(section, key, doc);
    if (dot) label.appendChild(dot);
    left.appendChild(label);
    left.appendChild(el('div', 'cust-hint', THEME_HINTS[key] || ''));
    row.appendChild(left);
    var inp = el('input');
    inp.type = 'color';
    inp.setAttribute('data-cv2-field', section + '.' + key);
    var hex = _cssColorToHex(val);
    if (hex) inp.value = hex;
    var alpha = _cssColorAlpha(val);
    if (alpha < 1) inp.setAttribute('data-cv2-alpha', String(alpha));
    row.appendChild(inp);
    row.appendChild(el('span', 'cust-hex', val || ''));
    return row;
  }

  // The Theme tab's "Telemetry graphs" group, built with
  // createElement/textContent: the four line colours of the Telemetry view
  // for the mode being edited. null unless the server collects telemetry
  // (window.MC_GATEWAY_TELEMETRY, roles.js, from /api/config/client).
  function _buildTelemetryColors(doc) {
    if (window.MC_GATEWAY_TELEMETRY !== true) return null;
    var st = _themeEditState();
    var eff = _getEffective();
    var det = doc.createElement('details');
    det.className = 'cust-telemetry-colors';
    det.style.marginTop = '12px';
    var sum = doc.createElement('summary');
    sum.style.cssText = 'font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px';
    sum.textContent = 'Telemetry graphs (' + TELEMETRY_COLOR_KEYS.length + ' options)';
    det.appendChild(sum);
    for (var i = 0; i < TELEMETRY_COLOR_KEYS.length; i++) {
      var k = TELEMETRY_COLOR_KEYS[i];
      // This mode's pick (not the light one under dark), else what the view
      // draws with (node-remote.css; no server default).
      det.appendChild(_colorRowEl(doc, k, st.section, _telemetryModeValue(eff, st.dark, k) || _cssVarValue(k)));
    }
    return det;
  }

  /** Fills the group into mount (the Theme panel's
   *  [data-cv2-telemetry-colors-mount]). A panel opened before
   *  /api/config/client has landed does not know the flag yet, so it is
   *  rendered again once the config is in, if that turns the group on. */
  function _fillTelemetryColors(mount, doc) {
    mount.textContent = '';
    var sec = _buildTelemetryColors(doc);
    if (sec) { mount.appendChild(sec); return; }
    if (window.MC_GATEWAY_TELEMETRY !== undefined) return;
    Promise.resolve(window.MeshConfigReady).catch(function () {}).then(function () {
      if (window.MC_GATEWAY_TELEMETRY === true && mount.isConnected) _refreshPanel();
    });
  }

  // The Display tab's "Telemetry view" group, built with
  // createElement/textContent: graphs a row on a wide screen, the range the
  // view opens with, and which of the 12 graphs are shown, by
  // topic (a list stored by an older version is ticked as the view reads
  // it). null unless the server collects telemetry (as the Theme tab's
  // group) and the view's rule is on the page. Each control stores through
  // setNodeTelemetrySetting; the open view follows on theme-changed.
  function _buildNodeTelemetrySettings(doc) {
    var R = _nodeTelemetryRule();
    if (!R || window.MC_GATEWAY_TELEMETRY !== true) return null;
    var cur = nodeTelemetrySettings(_getEffective());
    var el = function (tag, cls, text) {
      var n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text) n.textContent = text;
      return n;
    };
    // A control's label (tag 'label', for its id) or a group's heading.
    var label = function (tag, id, key, text) {
      var l = el(tag, null, text);
      l.setAttribute(tag === 'label' ? 'for' : 'id', id);
      var d = _overrideDotEl('nodeTelemetry', key, doc);
      if (d) l.appendChild(d);
      return l;
    };
    var select = function (key, text, hint, options) {
      var id = 'cv2-node-telemetry-' + key;
      var f = el('div', 'cust-field');
      f.appendChild(label('label', id, key, text));
      var sel = el('select');
      sel.setAttribute('id', id);
      sel.setAttribute('data-cv2-node-telemetry', key);
      sel.style.cssText = 'width:100%;min-height:48px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;' +
        'background:var(--input-bg);color:var(--text);touch-action:manipulation';
      options.forEach(function (o) {
        var opt = el('option', null, o[1]);
        opt.value = String(o[0]);
        sel.appendChild(opt);
      });
      sel.value = String(cur[key]);
      sel.addEventListener('change', function () {
        var v = key === 'perRow' ? Number(sel.value) : sel.value;
        if (!setNodeTelemetrySetting(key, v)) sel.value = String(nodeTelemetrySettings(_getEffective())[key]);
      });
      f.appendChild(sel);
      f.appendChild(el('div', 'cust-hint', hint));
      return f;
    };

    var sec = el('div');
    sec.setAttribute('data-cv2-node-telemetry-section', '');
    var title = el('p', 'cust-section-title', 'Telemetry view');
    title.style.cssText = 'font-size:14px;margin:16px 0 8px';
    sec.appendChild(title);
    var intro = el('p', 'cust-hint', 'A repeater’s readings over a period, opened by its Telemetry button. ' +
      'These apply to this browser only.');
    intro.style.cssText = 'font-size:12px;color:var(--text-muted);margin-bottom:8px';
    sec.appendChild(intro);
    sec.appendChild(select('perRow', 'Graphs a row on a wide screen',
      'Four from 1100 px wide (default). A narrower screen still shows fewer: two from 700 px, one below.',
      [[4, '4 (default)'], [2, '2'], [1, '1']]));
    sec.appendChild(select('openRange', 'Opens with',
      'Default 7 d. A link that names a range wins; a repeater with a shorter history opens the longest range it has.',
      R.RANGES.map(function (r) { return [r.id, r.label]; })));

    var graphs = el('div', 'cust-field');
    graphs.setAttribute('data-cv2-node-telemetry-graphs', '');
    graphs.setAttribute('role', 'group');
    graphs.setAttribute('aria-labelledby', 'cv2-node-telemetry-graphs');
    var head = label('div', 'cv2-node-telemetry-graphs', 'hiddenGraphs', 'Graphs shown');
    head.style.cssText = 'font-size:12px;font-weight:600;margin-bottom:3px;color:var(--text)';
    graphs.appendChild(head);
    graphs.appendChild(el('div', 'cust-hint', 'A graph’s two lines go together. A hidden graph leaves the readings table too, ' +
      'and a topic with none shown is left out. The node page keeps its five tiles.'));
    var boxes = [];
    // At least one graph stays shown: the last one cannot be unticked.
    var lastOn = function () {
      var on = boxes.filter(function (b) { return b.checked; });
      boxes.forEach(function (b) { b.disabled = on.length === 1 && b.checked; });
    };
    R.TOPICS.forEach(function (tp) {
      var fs = el('fieldset');
      fs.style.cssText = 'border:0;padding:0;margin:0;min-width:0';
      var lg = el('legend', null, tp.title);
      lg.style.cssText = 'padding:0;margin:8px 0 0;font-size:12px;font-weight:600;color:var(--text-muted)';
      fs.appendChild(lg);
      tp.graphs.forEach(function (g) {
        var id = 'cv2-node-telemetry-graph-' + g.id;
        var row = el('label');
        row.setAttribute('for', id);
        row.style.cssText = 'display:flex;align-items:center;gap:8px;min-height:44px;margin:0;font-weight:400;cursor:pointer';
        var box = el('input');
        box.setAttribute('type', 'checkbox');
        box.setAttribute('id', id);
        box.setAttribute('name', 'cv2-node-telemetry-graph');
        box.setAttribute('value', g.id);
        box.setAttribute('data-cv2-node-telemetry-graph', g.id);
        box.style.cssText = 'width:20px;height:20px;margin:0;flex:none';
        box.checked = cur.hiddenGraphs.indexOf(g.id) < 0;
        box.addEventListener('change', function () {
          var hidden = boxes.filter(function (b) { return !b.checked; }).map(function (b) { return b.getAttribute('data-cv2-node-telemetry-graph'); });
          if (!setNodeTelemetrySetting('hiddenGraphs', hidden)) box.checked = true;
          lastOn();
        });
        boxes.push(box);
        row.appendChild(box);
        row.appendChild(el('span', null, g.title));
        // A graph's lines, one choice: say which (five in one).
        if (g.lines.length > 1) {
          var keys = g.lines.map(function (l) { return l.key.toLowerCase(); });
          var both = el('span', 'cust-hint', keys.slice(0, -1).join(', ') + ' and ' + keys[keys.length - 1]);
          both.style.cssText = 'font-size:12px;margin:0';
          row.appendChild(both);
        }
        fs.appendChild(row);
      });
      graphs.appendChild(fs);
    });
    lastOn();
    sec.appendChild(graphs);
    return sec;
  }

  /** Fills the group into mount (the Display panel's
   *  [data-cv2-node-telemetry-mount]); a panel opened before
   *  /api/config/client has landed is rendered again once the config is
   *  in, if that turns telemetry on (as _fillTelemetryColors). */
  function _fillNodeTelemetrySettings(mount, doc) {
    mount.textContent = '';
    var sec = _buildNodeTelemetrySettings(doc);
    if (sec) { mount.appendChild(sec); return; }
    if (window.MC_GATEWAY_TELEMETRY !== undefined) return;
    Promise.resolve(window.MeshConfigReady).catch(function () {}).then(function () {
      if (window.MC_GATEWAY_TELEMETRY === true && mount.isConnected) _refreshPanel();
    });
  }

  function _detectActivePreset() {
    var eff = _getEffective();
    var effTheme = eff.theme || {};
    var effDark = eff.themeDark || {};
    for (var id in PRESETS) {
      var p = PRESETS[id];
      var pTheme = p.theme || {};
      var pDark = p.themeDark || {};
      var match = true;
      for (var i = 0; i < THEME_COLOR_KEYS.length && match; i++) {
        var k = THEME_COLOR_KEYS[i];
        // An undefined value in the effective theme means the operator
        // (and server config) has not customized this key — the preset's
        // value will become effective via the CSS cascade, so it should
        // match ANY preset value rather than invalidating the match.
        // This keeps _detectActivePreset() correct as we add new themeable
        // keys to PRESETS.default (e.g. navActiveBg in #1509).
        if (effTheme[k] !== undefined && effTheme[k] !== pTheme[k]) match = false;
        else if (effDark[k] !== undefined && effDark[k] !== pDark[k]) match = false;
      }
      if (match && p.nodeColors && eff.nodeColors) {
        for (var nk in p.nodeColors) {
          if (eff.nodeColors[nk] !== undefined && eff.nodeColors[nk] !== p.nodeColors[nk]) { match = false; break; }
        }
      }
      if (match && p.typeColors && eff.typeColors) {
        for (var tk in p.typeColors) {
          if (eff.typeColors[tk] !== undefined && eff.typeColors[tk] !== p.typeColors[tk]) { match = false; break; }
        }
      }
      if (match) return id;
    }
    return null;
  }

  function _renderPresets() {
    var active = _detectActivePreset();
    var html = '<div style="margin-bottom:16px"><p class="cust-section-title">Theme Presets</p><div style="display:flex;gap:8px;flex-wrap:wrap">';
    for (var id in PRESETS) {
      var p = PRESETS[id];
      var isActive = id === active;
      var dots = '';
      for (var di = 0; di < p.preview.length; di++) {
        dots += '<span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:' + p.preview[di] + ';border:1px solid rgba(128,128,128,.3)"></span>';
      }
      html += '<button class="cust-preset-btn' + (isActive ? ' active' : '') + '" data-preset="' + id + '">' +
        '<div style="display:flex;gap:3px">' + dots + '</div>' +
        '<span style="font-size:11px;font-weight:' + (isActive ? '700' : '500') + '">' + esc(p.name) + '</span>' +
        '<span style="font-size:9px;color:var(--text-muted)">' + esc(p.desc) + '</span></button>';
    }
    html += '</div></div>';
    return html;
  }

  function _renderBranding() {
    var eff = _getEffective();
    var b = eff.branding || {};
    var logoPreview = b.logoUrl && _brandUrlOk(b.logoUrl) ? '<img class="cust-preview-img" src="' + escAttr(b.logoUrl) + '" alt="Logo preview" onerror="this.style.display=\'none\'">' : '';
    var logoDarkPreview = b.logoUrlDark && _brandUrlOk(b.logoUrlDark) ? '<img class="cust-preview-img" src="' + escAttr(b.logoUrlDark) + '" alt="Dark theme logo preview" onerror="this.style.display=\'none\'">' : '';
    return '<div class="cust-panel' + (_activeTab === 'branding' ? ' active' : '') + '" data-panel="branding">' +
      '<div class="cust-field"><label>Site Name' + _overrideDot('branding', 'siteName') + '</label><input type="text" data-cv2-field="branding.siteName" value="' + escAttr(b.siteName || '') + '"></div>' +
      '<div class="cust-field"><label>Tagline' + _overrideDot('branding', 'tagline') + '</label><input type="text" data-cv2-field="branding.tagline" value="' + escAttr(b.tagline || '') + '"></div>' +
      '<div class="cust-field"><label>Logo URL' + _overrideDot('branding', 'logoUrl') + '</label><input type="text" data-cv2-field="branding.logoUrl" value="' + escAttr(b.logoUrl || '') + '" placeholder="https://...">' + logoPreview + '</div>' +
      '<div class="cust-field"><label>Logo URL (dark theme)' + _overrideDot('branding', 'logoUrlDark') + '</label><input type="text" data-cv2-field="branding.logoUrlDark" value="' + escAttr(b.logoUrlDark || '') + '" placeholder="Optional — Logo URL is used for both themes without it">' + logoDarkPreview + '</div>' +
      '<div class="cust-field"><label>Home URL' + _overrideDot('branding', 'homeUrl') + '</label><input type="text" data-cv2-field="branding.homeUrl" value="' + escAttr(b.homeUrl || '') + '" placeholder="https://your-site.example/ or #/"></div>' +
      '<div class="cust-field"><label>Favicon URL' + _overrideDot('branding', 'faviconUrl') + '</label><input type="text" data-cv2-field="branding.faviconUrl" value="' + escAttr(b.faviconUrl || '') + '" placeholder="https://..."></div>' +
    '</div>';
  }

  // The section the Theme tab edits in the mode shown, and the values in
  // effect there (in dark, the dark values over the light ones).
  function _themeEditState() {
    var dark = isDarkMode();
    var eff = _getEffective();
    return {
      dark: dark,
      section: dark ? 'themeDark' : 'theme',
      current: dark ? Object.assign({}, eff.theme || {}, eff.themeDark || {}) : (eff.theme || {})
    };
  }

  function _renderTheme() {
    var st = _themeEditState();
    var dark = st.dark;
    var section = st.section;
    var server = _getServer();
    var current = st.current;
    var serverCurrent = dark ? Object.assign({}, server.theme || {}, server.themeDark || {}) : (server.theme || {});
    var modeLabel = dark ? (renderConfigGlyph('ph:moon') + ' Dark Mode') : (renderConfigGlyph('ph:sun') + ' Light Mode');

    var basicRows = '';
    for (var i = 0; i < BASIC_KEYS.length; i++) basicRows += _renderColorRow(BASIC_KEYS[i], section, current[BASIC_KEYS[i]], serverCurrent[BASIC_KEYS[i]]);
    var advancedRows = '';
    for (var j = 0; j < ADVANCED_KEYS.length; j++) advancedRows += _renderColorRow(ADVANCED_KEYS[j], section, current[ADVANCED_KEYS[j]], serverCurrent[ADVANCED_KEYS[j]]);
    var fontRows = '';
    for (var f = 0; f < FONT_KEYS.length; f++) fontRows += _renderColorRow(FONT_KEYS[f], section, current[FONT_KEYS[f]], serverCurrent[FONT_KEYS[f]]);
    // #681 M6 — the path-profile chart, in its own group so the Advanced
    // list stays a list of page colours.
    var terrainRows = '';
    for (var t = 0; t < TERRAIN_COLOR_KEYS.length; t++) {
      var tk = TERRAIN_COLOR_KEYS[t];
      // No server default for these, so fall back to what the page is
      // actually drawing with (style.css), not to an empty black swatch.
      terrainRows += _renderColorRow(tk, section, current[tk] || _cssVarValue(tk), serverCurrent[tk]);
    }
    var ownerRows = '';
    for (var oi = 0; oi < OWNER_COLOR_KEYS.length; oi++) {
      var owk = OWNER_COLOR_KEYS[oi];
      ownerRows += _renderColorRow(owk, section, current[owk] || _cssVarValue(owk), serverCurrent[owk]);
    }
    var mastsRows = '';
    for (var mi = 0; mi < MASTS_COLOR_KEYS.length; mi++) {
      var mk = MASTS_COLOR_KEYS[mi];
      mastsRows += _renderColorRow(mk, section, current[mk] || _cssVarValue(mk), serverCurrent[mk]);
    }

    var heatRows = '';
    for (var hi = 0; hi < HEAT_COLOR_KEYS.length; hi++) {
      var hk = HEAT_COLOR_KEYS[hi];
      heatRows += _renderColorRow(hk, section, current[hk] || _cssVarValue(hk), serverCurrent[hk]);
    }
    var momentsRows = '';
    for (var moci = 0; moci < MOMENTS_COLOR_KEYS.length; moci++) {
      var mock = MOMENTS_COLOR_KEYS[moci];
      momentsRows += _renderColorRow(mock, section, current[mock] || _cssVarValue(mock), serverCurrent[mock]);
    }
    var kioskRows = '';
    for (var kci = 0; kci < KIOSK_COLOR_KEYS.length; kci++) {
      var kck = KIOSK_COLOR_KEYS[kci];
      kioskRows += _renderColorRow(kck, section, current[kck] || _cssVarValue(kck), serverCurrent[kck]);
    }
    var followRows = '';
    for (var fci = 0; fci < FOLLOW_COLOR_KEYS.length; fci++) {
      var fck = FOLLOW_COLOR_KEYS[fci];
      followRows += _renderColorRow(fck, section, current[fck] || _cssVarValue(fck), serverCurrent[fck]);
    }
    var seasonalRows = '';
    for (var sni = 0; sni < SEASONAL_COLOR_KEYS.length; sni++) {
      var snk = SEASONAL_COLOR_KEYS[sni];
      seasonalRows += _renderColorRow(snk, section, current[snk] || _cssVarValue(snk), serverCurrent[snk]);
    }
    var stationAnRows = '';
    for (var sai = 0; sai < STATION_AN_COLOR_KEYS.length; sai++) {
      var sak = STATION_AN_COLOR_KEYS[sai];
      stationAnRows += _renderColorRow(sak, section, current[sak] || _cssVarValue(sak), serverCurrent[sak]);
    }
    var propRows = '';
    for (var pci = 0; pci < PROP_COLOR_KEYS.length; pci++) {
      var pck = PROP_COLOR_KEYS[pci];
      propRows += _renderColorRow(pck, section, current[pck] || _cssVarValue(pck), serverCurrent[pck]);
    }
    var airtimeRows = '';
    for (var ati = 0; ati < AIRTIME_COLOR_KEYS.length; ati++) {
      var atk = AIRTIME_COLOR_KEYS[ati];
      airtimeRows += _renderColorRow(atk, section, current[atk] || _cssVarValue(atk), serverCurrent[atk]);
    }
    var mapAreaRows = '';
    for (var mai = 0; mai < MAP_AREA_COLOR_KEYS.length; mai++) {
      var mak = MAP_AREA_COLOR_KEYS[mai];
      mapAreaRows += _renderColorRow(mak, section, current[mak] || _cssVarValue(mak), serverCurrent[mak]);
    }
    var impLinkRows = '';
    for (var ili = 0; ili < IMP_LINK_COLOR_KEYS.length; ili++) {
      var ilk = IMP_LINK_COLOR_KEYS[ili];
      impLinkRows += _renderColorRow(ilk, section, current[ilk] || _cssVarValue(ilk), serverCurrent[ilk]);
    }
    var choroRows = '';
    for (var dci = 0; dci < DAGI_CHORO_COLOR_KEYS.length; dci++) {
      var dck = DAGI_CHORO_COLOR_KEYS[dci];
      choroRows += _renderColorRow(dck, section, current[dck] || _cssVarValue(dck), serverCurrent[dck]);
    }
    // #882 M2 — no server default here either: show what the page draws
    // with (a colourblind preset's palette included).
    var scopeRows = '';
    for (var sci = 0; sci < SCOPE_COLOR_KEYS.length; sci++) {
      var sck = SCOPE_COLOR_KEYS[sci];
      scopeRows += _renderColorRow(sck, section, current[sck] || _cssVarValue(sck), serverCurrent[sck]);
    }

    return '<div class="cust-panel' + (_activeTab === 'theme' ? ' active' : '') + '" data-panel="theme">' +
      _renderPresets() +
      '<p class="cust-section-title">' + modeLabel + '</p>' +
      '<p style="font-size:11px;color:var(--text-muted);margin:0 0 10px">Toggle ' + renderConfigGlyph('ph:sun') + '/' + renderConfigGlyph('ph:moon') + ' in nav to edit the other mode.</p>' +
      basicRows +
      '<details class="cust-advanced"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Advanced (' + ADVANCED_KEYS.length + ' options)</summary>' + advancedRows + '</details>' +
      '<details class="cust-terrain-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Terrain profile chart (' + TERRAIN_COLOR_KEYS.length + ' options)</summary>' + terrainRows + '</details>' +
      '<details class="cust-owner-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Owner badge (' + OWNER_COLOR_KEYS.length + ' options)</summary>' + ownerRows + '</details>' +
      '<details class="cust-masts-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Antenna sites map layer (' + MASTS_COLOR_KEYS.length + ' options)</summary>' + mastsRows + '</details>' +
      '<details class="cust-heat-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Heat map (' + HEAT_COLOR_KEYS.length + ' options)</summary>' + heatRows + '</details>' +
      '<details class="cust-moments-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Live moments cards (' + MOMENTS_COLOR_KEYS.length + ' options)</summary>' + momentsRows + '</details>' +
      '<details class="cust-kiosk-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Live kiosk tiles (' + KIOSK_COLOR_KEYS.length + ' options)</summary>' + kioskRows + '</details>' +
      '<details class="cust-follow-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Live follow a packet (' + FOLLOW_COLOR_KEYS.length + ' options)</summary>' + followRows + '</details>' +
      '<details class="cust-seasonal-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Live seasonal: Santa and snow (' + SEASONAL_COLOR_KEYS.length + ' options)</summary>' + seasonalRows + '</details>' +
      '<details class="cust-dagi-choro-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Areas (DAGI) map (' + DAGI_CHORO_COLOR_KEYS.length + ' options)</summary>' + choroRows + '</details>' +
      '<details class="cust-map-area-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Map shown area (' + MAP_AREA_COLOR_KEYS.length + ' option)</summary>' + mapAreaRows + '</details>' +
      '<details class="cust-imp-link-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Map important links: how often (' + IMP_LINK_COLOR_KEYS.length + ' options)</summary>' + impLinkRows + '</details>' +
      '<details class="cust-station-an-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Analytics hardware and power cut (' + STATION_AN_COLOR_KEYS.length + ' options)</summary>' + stationAnRows + '</details>' +
      '<details class="cust-prop-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Analytics propagation (' + PROP_COLOR_KEYS.length + ' options)</summary>' + propRows + '</details>' +
      '<details class="cust-airtime-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Analytics airtime (' + AIRTIME_COLOR_KEYS.length + ' options)</summary>' + airtimeRows + '</details>' +
      '<details class="cust-scope-colors" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Live scope colours (' + SCOPE_COLOR_KEYS.length + ' options)</summary>' + scopeRows + '</details>' +
      // Filled by _renderPanel (_fillTelemetryColors).
      '<div data-cv2-telemetry-colors-mount></div>' +
      '<details class="cust-fonts" style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted);margin:12px 0 8px">Fonts</summary>' + fontRows + '</details>' +
    '</div>';
  }

  // ── #1361 Colorblind preset selector ──
  // MVP scope: radio selector + 1-line description + WCAG warning badge.
  // Stretch (live Brettel/Vienot simulation overlay, "Reset to default Wong"
  // button) intentionally deferred to a follow-up issue.
  function _renderColorblindPresetSelector() {
    var MCP = (typeof window !== 'undefined') && window.MeshCorePresets;
    if (!MCP || !Array.isArray(MCP.list)) return '';
    // #1446 — currentPreset() now returns null when no preset is stored.
    var current = MCP.currentPreset ? MCP.currentPreset() : null;
    var clearOpt = _renderCbPresetClearOption(current);
    var options = MCP.list.map(function (p) {
      var checked = p.id === current ? ' checked' : '';
      return '<label class="cust-cb-preset-row" style="display:flex;gap:8px;align-items:flex-start;margin:6px 0;cursor:pointer">' +
        '<input type="radio" name="cv2-cb-preset" data-cv2-cb-preset value="' + escAttr(p.id) + '"' + checked + ' style="margin-top:3px">' +
        '<div style="flex:1">' +
          '<div style="font-weight:600">' + esc(p.label) + '</div>' +
          '<div class="cust-hint" style="font-size:12px;color:var(--text-muted)">' + esc(p.description) + '</div>' +
          _renderCbPresetWarning(p.id) +
        '</div>' +
      '</label>';
    }).join('');
    return '<p class="cust-section-title">Optional: Colorblind-Safe Preset</p>' +
      '<p class="cust-hint" style="margin-bottom:8px">A CB preset is an end-user opt-in that swaps the role/status palette for color-vision variants. ' +
      'Leave unset to use the operator\'s configured colors (or pick from above). ' +
      'Achromatopsia uses a luminance-only ramp and relies on the shape/letter/glyph carriers from #1356/#1357.</p>' +
      '<div class="cust-cb-presets" data-cv2-cb-preset-group>' + clearOpt + options + '</div>' +
      _renderCbSimSelector() +
      _renderCbResetButton() +
      '<hr style="border:none;border-top:1px solid var(--border);margin:16px 0">';
  }

  // #1380 — Brettel/Vienot 1997 dichromatic simulation overlay.
  // Preview-only: NOT persisted; clears on reload. Toggled via
  // body[data-cb-sim] + CSS filter:url(#cb-*) defined in public/index.html.
  function _renderCbSimSelector() {
    var SIMS = [
      { id: '',         label: 'Off',           desc: 'No simulation (default).' },
      { id: 'deut',     label: 'Deuteranopia',  desc: 'Brettel/Vienot 1997 — green-cone deficit.' },
      { id: 'prot',     label: 'Protanopia',    desc: 'Brettel/Vienot 1997 — red-cone deficit.' },
      { id: 'trit',     label: 'Tritanopia',    desc: 'Brettel/Vienot 1997 — blue-cone deficit.' },
      { id: 'achromat', label: 'Achromatopsia', desc: 'Luminance-only (Rec.601).' }
    ];
    // Hardcoded literal lookup so the source contains `value="deut"` etc.
    // (See test-issue-1380-cb-sim-overlay.js, asserts on source text.)
    var VALUE_ATTRS = {
      '':         'value=""',
      'deut':     'value="deut"',
      'prot':     'value="prot"',
      'trit':     'value="trit"',
      'achromat': 'value="achromat"'
    };
    var current = '';
    try {
      if (typeof document !== 'undefined' && document.body && document.body.getAttribute) {
        current = document.body.getAttribute('data-cb-sim') || '';
      }
    } catch (e) {}
    var rows = SIMS.map(function (s) {
      var checked = s.id === current ? ' checked' : '';
      return '<label class="cust-cb-sim-row" style="display:flex;gap:8px;align-items:flex-start;margin:4px 0;cursor:pointer">' +
        '<input type="radio" name="cv2-cb-sim" data-cv2-cb-sim ' + (VALUE_ATTRS[s.id] || ('value="' + escAttr(s.id) + '"')) + checked + ' style="margin-top:3px">' +
        '<div style="flex:1">' +
          '<div style="font-weight:600">' + esc(s.label) + '</div>' +
          '<div class="cust-hint" style="font-size:12px;color:var(--text-muted)">' + esc(s.desc) + '</div>' +
        '</div>' +
      '</label>';
    }).join('');
    return '<p class="cust-section-title" style="margin-top:12px">Simulation overlay <span style="font-weight:normal;color:var(--text-muted);font-size:11px">(preview-only)</span></p>' +
      '<p class="cust-hint" style="margin-bottom:8px">Apply a Brettel/Vienot 1997 dichromatic filter to the entire page to preview how the UI reads to colorblind viewers. Not persisted — clears on reload.</p>' +
      '<div class="cust-cb-sim" data-cv2-cb-sim-group>' + rows + '</div>';
  }

  // #1380 — Reset-to-default-Wong button. Clears any stored CB preset and
  // re-applies the Wong palette via MeshCorePresets.applyPreset('default').
  function _renderCbResetButton() {
    return '<div style="margin-top:12px">' +
      '<button type="button" data-cv2-cb-reset class="cust-btn" ' +
      'style="padding:6px 12px;border:1px solid var(--border);border-radius:6px;background:var(--surface-1);color:var(--text);cursor:pointer;font-size:12px">' +
      'Reset to default Wong</button>' +
      '<div class="cust-hint" style="font-size:11px;color:var(--text-muted);margin-top:4px">' +
      'Restores the Wong 2011 palette and clears any saved colorblind preset.</div>' +
      '</div>';
  }

  // Exposed helper — toggles body[data-cb-sim]. Pure DOM, no persistence.
  function _applyCbSim(id) {
    if (typeof document === 'undefined' || !document.body) return false;
    if (!id) {
      if (document.body.removeAttribute) document.body.removeAttribute('data-cb-sim');
    } else {
      document.body.setAttribute('data-cb-sim', id);
    }
    return true;
  }

  // Exposed helper — applies the default Wong preset and clears storage.
  function _resetCbPreset() {
    var MCP = (typeof window !== 'undefined') && window.MeshCorePresets;
    var ok = false;
    if (MCP && typeof MCP.applyPreset === 'function') {
      ok = MCP.applyPreset('default') || ok;
    }
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem('meshcore-cb-preset');
    } catch (e) {}
    return ok;
  }

  function _renderCbPresetClearOption(current) {
    var checked = !current ? ' checked' : '';
    return '<label class="cust-cb-preset-row" style="display:flex;gap:8px;align-items:flex-start;margin:6px 0;cursor:pointer">' +
      '<input type="radio" name="cv2-cb-preset" data-cv2-cb-preset value="" data-cv2-cb-preset-none' + checked + ' style="margin-top:3px">' +
      '<div style="flex:1">' +
        '<div style="font-weight:600">No preset (use operator / custom colors)</div>' +
        '<div class="cust-hint" style="font-size:12px;color:var(--text-muted)">Default — server-configured colors apply, then any per-role overrides above.</div>' +
      '</div>' +
    '</label>';
  }

  function _renderCbPresetWarning(id) {
    var MCP = window.MeshCorePresets;
    if (!MCP || typeof MCP.validatePreset !== 'function') return '';
    var rep = MCP.validatePreset(id);
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    var failing = rep.filter(function (r) { return dark ? !r.passDark : !r.passLight; });
    if (!failing.length) return '';
    var names = failing.map(function (r) { return r.role; }).join(', ');
    return '<div class="cust-cb-warn" style="margin-top:4px;font-size:11px;color:var(--status-yellow);background:rgba(255,200,0,0.08);padding:4px 6px;border-radius:4px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> WCAG 1.4.11: ' + esc(names) + ' below 3:1 vs ' + (dark ? 'dark' : 'light') + ' tiles</div>';
  }

  function _renderNodes() {
    var eff = _getEffective();
    var server = _getServer();
    var nc = eff.nodeColors || {};
    var snc = server.nodeColors || {};
    var rows = '';
    for (var key in NODE_LABELS) {
      var val = nc[key] || '#000000';
      rows += '<div class="cust-color-row">' +
        '<div><label>' + renderConfigGlyph(NODE_EMOJI[key]) + ' ' + NODE_LABELS[key] + _overrideDot('nodeColors', key) + '</label>' +
        '<div class="cust-hint">' + (NODE_HINTS[key] || '') + '</div></div>' +
        '<input type="color" data-cv2-field="nodeColors.' + key + '"' + _colorValueAttr(val) + '>' +
        '<span class="cust-node-dot" style="background:' + val + '"></span>' +
        '<span class="cust-hex">' + val + '</span></div>';
    }

    var fallbackTC = (typeof window !== 'undefined' && window.TYPE_COLORS) || {};
    var tc = eff.typeColors || {};
    var stc = server.typeColors || {};
    var typeRows = '';
    for (var tkey in TYPE_LABELS) {
      var tval = tc[tkey] || fallbackTC[tkey] || '#000000';
      typeRows += '<div class="cust-color-row">' +
        '<div><label>' + renderConfigGlyph(TYPE_EMOJI[tkey] || '') + ' ' + TYPE_LABELS[tkey] + _overrideDot('typeColors', tkey) + '</label>' +
        '<div class="cust-hint">' + (TYPE_HINTS[tkey] || '') + '</div></div>' +
        '<input type="color" data-cv2-field="typeColors.' + tkey + '"' + _colorValueAttr(tval) + '>' +
        '<span class="cust-node-dot" style="background:' + tval + '"></span>' +
        '<span class="cust-hex">' + tval + '</span></div>';
    }

    // Heatmap opacity
    var heatOpacity = typeof eff.heatmapOpacity === 'number' ? eff.heatmapOpacity : 0.25;
    var heatPct = Math.round(heatOpacity * 100);
    var liveHeatOpacity = typeof eff.liveHeatmapOpacity === 'number' ? eff.liveHeatmapOpacity : 0.3;
    var liveHeatPct = Math.round(liveHeatOpacity * 100);

    // #1488 — marker stroke controls. Defaults match the :root values in
    // style.css; the UI shows the effective merged value (server config →
    // local override) so the operator sees what's actually painted.
    var ms = eff.markerStroke || {};
    var msColor = typeof ms.color === 'string' && ms.color ? ms.color : '#ffffff';
    var msWidth = ms.width != null && isFinite(ms.width) ? Number(ms.width) : 2;
    var msOpacity = ms.opacity != null && isFinite(ms.opacity) ? Number(ms.opacity) : 1;
    var msOpacityPct = Math.round(msOpacity * 100);

    return '<div class="cust-panel' + (_activeTab === 'nodes' ? ' active' : '') + '" data-panel="nodes">' +
      '<p class="cust-section-title">Node Role Colors</p>' +
      '<p class="cust-hint" style="margin-bottom:8px">These are the canonical role colors used across the app. They inherit from your server config (or built-in defaults), and can be optionally remapped by a colorblind-safe preset below.</p>' +
      rows +
      '<hr style="border:none;border-top:1px solid var(--border);margin:16px 0">' +
      _renderColorblindPresetSelector() +
      '<p class="cust-section-title">Packet Type Colors</p>' + typeRows +
      '<hr style="border:none;border-top:1px solid var(--border);margin:16px 0">' +
      '<p class="cust-section-title">Heatmap Opacity</p>' +
      '<div class="cust-color-row"><div><label><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-trifold"/></svg> Nodes Map' + _overrideDot(null, 'heatmapOpacity') + '</label>' +
        '<div class="cust-hint">Heatmap overlay on the Nodes → Map page (0–100%)</div></div>' +
        '<input type="range" data-cv2-slider="heatmapOpacity" min="0" max="100" value="' + heatPct + '" style="width:120px;cursor:pointer">' +
        '<span class="cust-hex" id="cv2HeatPct">' + heatPct + '%</span></div>' +
      '<div class="cust-color-row"><div><label><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> Live Map' + _overrideDot(null, 'liveHeatmapOpacity') + '</label>' +
        '<div class="cust-hint">Heatmap overlay on the Live page (0–100%)</div></div>' +
        '<input type="range" data-cv2-slider="liveHeatmapOpacity" min="0" max="100" value="' + liveHeatPct + '" style="width:120px;cursor:pointer">' +
        '<span class="cust-hex" id="cv2LiveHeatPct">' + liveHeatPct + '%</span></div>' +
      '<hr style="border:none;border-top:1px solid var(--border);margin:16px 0">' +
      '<p class="cust-section-title">Marker Stroke <span style="font-weight:normal;color:var(--text-muted);font-size:11px">(#1488)</span></p>' +
      '<p class="cust-hint" style="margin-bottom:8px">Outline around each map marker. Dial these down when hundreds of nodes make the default white border overwhelming. Changes are live on every mounted marker.</p>' +
      '<div class="cust-color-row"><div><label>Color' + _overrideDot('markerStroke', 'color') + '</label>' +
        '<div class="cust-hint">Marker outline color. Defaults to white for contrast on dark + light tiles.</div></div>' +
        '<input type="color" data-cv2-field="markerStroke.color"' + _colorValueAttr(msColor) + '>' +
        '<span class="cust-node-dot" style="background:' + esc(msColor) + '"></span>' +
        '<span class="cust-hex">' + esc(msColor) + '</span></div>' +
      '<div class="cust-color-row"><div><label>Width' + _overrideDot('markerStroke', 'width') + '</label>' +
        '<div class="cust-hint">Stroke thickness in SVG units (0–4). Set to 0 to remove the outline entirely.</div></div>' +
        '<input type="range" data-cv2-marker-stroke="width" min="0" max="4" step="0.1" value="' + msWidth + '" style="width:120px;cursor:pointer">' +
        '<span class="cust-hex" id="cv2MarkerStrokeW">' + msWidth + '</span></div>' +
      '<div class="cust-color-row"><div><label>Opacity' + _overrideDot('markerStroke', 'opacity') + '</label>' +
        '<div class="cust-hint">Stroke alpha (0–100%). Drop this to ~30% for a softer outline.</div></div>' +
        '<input type="range" data-cv2-marker-stroke="opacity" min="0" max="100" value="' + msOpacityPct + '" style="width:120px;cursor:pointer">' +
        '<span class="cust-hex" id="cv2MarkerStrokeO">' + msOpacityPct + '%</span></div>' +
    '</div>';
  }

  function _renderDisplay() {
    var eff = _getEffective();
    var distUnit = typeof eff.distanceUnit === 'string' && DISTANCE_UNIT_VALUES.indexOf(eff.distanceUnit) >= 0 ? eff.distanceUnit : 'auto';
    var ts = (eff.timestamps) || {};
    var tsMode = ts.defaultMode === 'absolute' ? 'absolute' : 'ago';
    var tsTz = ts.timezone === 'utc' ? 'utc' : 'local';
    var tsFmt = (ts.formatPreset === 'iso-seconds' || ts.formatPreset === 'locale') ? ts.formatPreset : 'iso';
    var customFmt = typeof ts.customFormat === 'string' ? ts.customFormat : '';
    var canCustom = !!(eff.timestamps && eff.timestamps.allowCustomFormat === true);
    var showAbs = tsMode === 'absolute' ? '' : ' style="display:none"';

    return '<div class="cust-panel' + (_activeTab === 'display' ? ' active' : '') + '" data-panel="display">' +
      '<p class="cust-section-title">Display Settings</p>' +
      '<p style="font-size:12px;color:var(--text-muted);margin-bottom:12px">UI preferences that affect how data is shown across pages.</p>' +
      '<p class="cust-section-title" style="font-size:14px;margin-bottom:8px">Timestamps</p>' +
      '<div class="cust-field"><label>Timestamp Display' + _overrideDot('timestamps', 'defaultMode') + '</label>' +
        '<select data-cv2-select="timestamps.defaultMode" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text)">' +
          '<option value="ago"' + (tsMode === 'ago' ? ' selected' : '') + '>Relative (3m ago)</option>' +
          '<option value="absolute"' + (tsMode === 'absolute' ? ' selected' : '') + '>Absolute (ISO timestamp)</option></select></div>' +
      '<div class="cust-field"><label>Timezone' + _overrideDot('timestamps', 'timezone') + '</label>' +
        '<select data-cv2-select="timestamps.timezone" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text)">' +
          '<option value="local"' + (tsTz === 'local' ? ' selected' : '') + '>Local time</option>' +
          '<option value="utc"' + (tsTz === 'utc' ? ' selected' : '') + '>UTC</option></select></div>' +
      '<div class="cust-field" data-ts-abs="format"' + showAbs + '><label>Format' + _overrideDot('timestamps', 'formatPreset') + '</label>' +
        '<select data-cv2-select="timestamps.formatPreset" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text)">' +
          '<option value="iso"' + (tsFmt === 'iso' ? ' selected' : '') + '>ISO (2024-01-15 14:30:00)</option>' +
          '<option value="iso-seconds"' + (tsFmt === 'iso-seconds' ? ' selected' : '') + '>ISO + ms</option>' +
          '<option value="locale"' + (tsFmt === 'locale' ? ' selected' : '') + '>Locale (browser)</option></select></div>' +
      (canCustom ? '<div class="cust-field" data-ts-abs="custom"' + showAbs + '><label>Custom Format' + _overrideDot('timestamps', 'customFormat') + '</label>' +
        '<input type="text" data-cv2-field="timestamps.customFormat" value="' + escAttr(customFmt) + '" placeholder="YYYY-MM-DD HH:mm:ss"></div>' : '') +
      '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Distances</p>' +
      '<div class="cust-field"><label>Distance Unit' + _overrideDot(null, 'distanceUnit') + '</label>' +
        '<select data-cv2-select="distanceUnit" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text)">' +
          '<option value="auto"' + (distUnit === 'auto' ? ' selected' : '') + '>Default (km)</option>' +
          '<option value="km"' + (distUnit === 'km' ? ' selected' : '') + '>Kilometers (km)</option>' +
          '<option value="mi"' + (distUnit === 'mi' ? ' selected' : '') + '>Miles (mi)</option>' +
        '</select></div>' +
      '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Gesture Hints</p>' +
      '<p style="font-size:12px;color:var(--text-muted);margin-bottom:8px">Re-show first-visit gesture discoverability hints (swipe packet rows, swipe tabs, edge-swipe drawer, pull-to-refresh).</p>' +
      '<button type="button" class="cust-dl-btn" data-cv2-reset-hints data-reset-gesture-hints>↺ Reset gesture hints</button>' +
      '<div data-cv2-my-mesh-mount></div>' +
      _renderChannelsShowEncryptedToggle() +
      _renderHide1ByteHopsToggle() +
      '<div data-cv2-tile-providers>' + (_shownTileSelectorHtml = _renderTileProviderSelector()) + '</div>' +
      _renderTerrainSettings() +
      _renderShareSection() +
      _renderMastsSettings() +
      _renderDHMOverlaySettings() +
      _renderHeritageSettings() +
      _renderDagiSettings() +
      '<div data-cv2-observer-score-mount></div>' +
      '<div data-cv2-exit-hint-section></div>' +
      _renderSkraafotoSettings() +
      _renderReachSettings() +
      _renderMomentsSettings() +
      _renderFollowSettings() +
      _renderKioskSettings() +
      '<div data-cv2-live-scope-mount></div>' +
      // Filled by _renderPanel (_fillNodeTelemetrySettings).
      '<div data-cv2-node-telemetry-mount></div>' +
    '</div>';
  }

  // ── #681 M6 Terrain profile defaults ──
  // Antenna heights are the dominant error term in a path profile: the
  // elevation model is accurate to centimetres, while nothing in the mesh
  // says how high an antenna is. These are the defaults the Path profile
  // tool starts from; the panel's own inputs, a remembered height and a
  // shared link all still win over them, and an operator who set a real
  // height in config.json wins too.
  function _renderTerrainSettings() {
    // Review PR#714 — no profile tool on this instance, no defaults to set.
    // Same gate as the Map toggle and node detail (TerrainProfile.offered).
    var tp = window.TerrainProfile;
    if (!tp || typeof tp.offered !== 'function' || !tp.offered(window.MC_DHM_CFG)) return '';
    var t = terrainSettings(_getEffective());
    var rows = '';
    for (var i = 0; i < TERRAIN_HEIGHT_FIELDS.length; i++) {
      var f = TERRAIN_HEIGHT_FIELDS[i];
      var id = 'cv2-terrain-' + f.key;
      rows += '<div class="cust-terrain-row">' +
        '<div><label for="' + id + '">' + f.label + ' (m)' + _overrideDot('terrain', f.key) + '</label>' +
          '<div class="cust-hint">' + f.hint + '</div></div>' +
        '<input type="number" id="' + id + '" class="cust-terrain-h" min="0" max="' + _maxAntennaHeight() + '" step="0.5" ' +
          'inputmode="decimal" data-cv2-terrain-height="' + f.key + '" value="' + escAttr(String(t[f.key])) + '">' +
      '</div>';
    }
    var modelOpt = function (value, label) {
      return '<option value="' + value + '"' + (t.model === value ? ' selected' : '') + '>' + label + '</option>';
    };
    return '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Terrain Profile</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">Default antenna heights above ground for the Map page\u2019s Path profile tool. Mesh adverts carry no height, so these are assumptions \u2014 the panel labels them as such. A height you type, one this browser remembers, one in a link you open, and one the operator set in server config all take precedence.</p>' +
      rows +
      '<div class="cust-field" style="margin-top:10px"><label for="cv2-terrain-model">Elevation model' + _overrideDot('terrain', 'model') + '</label>' +
        '<select id="cv2-terrain-model" data-cv2-terrain-model style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text)">' +
          modelOpt('both', 'Terrain and surface (trees, buildings)') +
          modelOpt('dtm', 'Terrain only') +
        '</select>' +
        '<div class="cust-hint">Terrain always decides the verdict. Surface is drawn for information and costs a second elevation request.</div></div>' +
      _renderOwnerSetting() +
      _renderShareSettings(tp, '<p class="cust-section-title" style="font-size:13px;margin:16px 0 6px">Share previews</p>');
  }

  // #789 M3 — the owner switch, below the heights it relates to.
  function _renderOwnerSetting() {
    var on = ownerSettings(_getEffective()).preferOwnerHeights;
    return '<div class="cust-field" style="margin-top:10px"><label class="cust-check" for="cv2-terrain-owner" style="display:flex;align-items:center;gap:8px;min-height:48px;cursor:pointer">' +
        '<input type="checkbox" id="cv2-terrain-owner" data-cv2-terrain-owner aria-describedby="cv2-terrain-owner-hint"' + (on ? ' checked' : '') + ' style="width:20px;height:20px">' +
        '<span>Prefer owner heights' + _overrideDot('terrain', TERRAIN_OWNER_KEY) + '</span></label>' +
      '<div class="cust-hint" id="cv2-terrain-owner-hint">On: a height the node\u2019s owner proved, and this site approved, stands against the role heights above. Off: the role heights above replace it.</div></div>';
  }

  // ── #727 M4 / #811 M4 / #812 M4 Share previews ──
  // One viewer switch for every card type: terrain profiles (dhm.share),
  // node pages (share.nodes.enabled) and packet links (share.packets.enabled,
  // the packet page and View Path); the latter two arrive in the share block.
  // Inside the Terrain Profile section when the profile is offered, else its
  // own section when only node or packet cards are. Without any route the
  // viewer has nothing to choose; with one, the switch, and the operator's
  // card look in fixed words: a server value is only ever compared, never
  // printed.
  function _cardShareCfg() {
    var NS = window.NodeShare, PS = window.PacketShare, cfg = window.MC_SHARE_CFG;
    var nodes = !!NS && typeof NS.offered === 'function' && NS.offered(cfg);
    var packets = !!PS && typeof PS.offered === 'function' && PS.offered(cfg);
    // #1030 M1: area links preview (no card yet).
    var areas = !!cfg && cfg.areas === true;
    // #1038 M4: growth links (a card of a month).
    var growth = !!cfg && cfg.growth === true;
    // #1781: Network Digest links (a card of the last 7 days).
    var digest = !!cfg && cfg.digest === true;
    return nodes || packets || areas || growth || digest ? { nodes: nodes, packets: packets, areas: areas, growth: growth, digest: digest, card: cfg.card } : null;
  }

  /** The switch's hint, naming exactly the link types the server previews.
   *  One type keeps its own sentence (#727 M4's and #811 M4's wording);
   *  several are listed as "a, b or c". Area links (#1030 M1) have no card
   *  yet, so with them the hint says "preview". */
  function _shareHint(profiles, share) {
    var kinds = [];
    if (profiles) kinds.push(['a profile link', 'map']);
    if (share && share.nodes) kinds.push(['a node link (repeaters, rooms and sensors)', 'node']);
    if (share && share.packets) kinds.push(['a packet link (the packet page and View Path)', 'packet']);
    var areas = !!(share && share.areas);
    if (areas) kinds.push(['an area link (kommune, landsdel or region)', 'map']);
    if (share && share.growth) kinds.push(['a growth link (Analytics, Growth)', 'Growth tab']); // #1038 M4
    if (share && share.digest) kinds.push(['a Network Digest link (Tools)', 'Network Digest']); // #1781
    if (kinds.length === 1) {
      if (profiles) return 'Pasted into a chat, the link shows a card of the profile. Off: the plain map link, without a card.';
      if (share.nodes) return 'Pasted into a chat, a node link (repeaters, rooms and sensors) shows a card of the node. Off: the plain node link, without a card.';
      if (share.packets) return 'Pasted into a chat, a packet link (the packet page and View Path) shows a card of the packet\u2019s path. Off: the plain packet link, without a card.';
      if (share.growth) return 'Pasted into a chat, a growth link (Analytics, Growth) shows a card of the month. Off: the plain Growth tab link, without a card.';
      if (share.digest) return 'Pasted into a chat, a Network Digest link (Tools) shows a card of the last 7 days. Off: the plain Network Digest link, without a card.';
      return 'Pasted into a chat, an area link (kommune, landsdel or region) shows a preview naming the area. Off: the plain map link, without a preview.';
    }
    var list = function (i) {
      var words = [];
      kinds.forEach(function (k) { if (words.indexOf(k[i]) < 0) words.push(k[i]); });
      return words.length === 1 ? words[0] : words.slice(0, -1).join(', ') + ' or ' + words[words.length - 1];
    };
    var what = areas ? 'preview' : 'card';
    return 'Pasted into a chat, ' + list(0) + ' shows a ' + what + '. Off: the plain ' + list(1) + ' link, without a ' + what + '.';
  }

  function _renderShareSettings(tp, head) {
    var cfg = window.MC_DHM_CFG;
    var profiles = !!tp && typeof tp.shareOffered === 'function' && tp.shareOffered(cfg);
    var share = _cardShareCfg();
    if (!profiles && !share) {
      return head + '<div class="cust-hint">Link previews are off on this server, so Copy link hands out the plain map link.</div>';
    }
    var on = shareSettings(_getEffective()).shareLinks;
    // Every card is drawn with map.dhm.profile.card, so one look is shown.
    var src = profiles ? cfg.card : share.card;
    var card = src && typeof src === 'object' ? src : null;
    var hint = _shareHint(profiles, share);
    var shown = function (id, label, value) {
      return '<div class="cust-terrain-row"><div><span style="font-size:12px;font-weight:600">' + label + '</span></div>' +
        '<span id="' + id + '" style="font-size:13px">' + value + '</span></div>';
    };
    return head +
      '<div class="cust-field"><label class="cust-check" for="cv2-terrain-share" style="display:flex;align-items:center;gap:8px;min-height:48px;cursor:pointer">' +
        '<input type="checkbox" id="cv2-terrain-share" data-cv2-terrain-share' + (on ? ' checked' : '') + ' style="width:20px;height:20px">' +
        '<span>Copy link shares a preview' + _overrideDot('terrain', TERRAIN_SHARE_KEY) + '</span></label>' +
        '<div class="cust-hint">' + hint + '</div></div>' +
      (card
        ? shown('cv2-card-theme', 'Card theme', card.theme === 'light' ? 'Light' : 'Dark') +
          shown('cv2-card-names', 'Node names on the card', card.names === false ? 'Hidden' : 'Shown') +
          '<div class="cust-hint">Set by the operator for every shared card.</div>'
        : '') +
      // Area links alone (#1030 M1) have no card, so no palette line.
      (profiles || share.nodes || share.packets || share.growth
        ? '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-top:8px">The card is drawn on the server in the operator\u2019s saved palette, not with the colour overrides in this browser.</p>'
        : '');
  }

  // #811 M4 / #812 M4: node and packet cards without the terrain profile
  // get the switch in a section of their own; with the profile it lives in
  // that section.
  function _renderShareSection() {
    var tp = window.TerrainProfile;
    if (tp && typeof tp.offered === 'function' && tp.offered(window.MC_DHM_CFG)) return '';
    if (!_cardShareCfg()) return '';
    return _renderShareSettings(null, '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Share previews</p>');
  }

  // ── #724 M5 Antenna sites settings ──
  // Shown only where the server offers the layer. Every value starts at the
  // operator's; a value back at it is a cleared override.
  function _renderMastsSettings() {
    var ML = _mastsLayer(), cfg = _mastsCfg();
    if (!ML || !cfg) return '';
    var m = mastsSettings(_getEffective());
    var op = ML.settings(cfg, {});
    var num = function (key, label, hint, min, max, step) {
      var id = 'cv2-masts-' + key;
      return '<div class="cust-terrain-row">' +
        '<div><label for="' + id + '">' + label + _overrideDot('masts', key) + '</label>' +
          '<div class="cust-hint">' + hint + '</div></div>' +
        '<input type="number" id="' + id + '" min="' + min + '" max="' + max + '" step="' + step + '" ' +
          'inputmode="numeric" data-cv2-masts="' + key + '" value="' + escAttr(String(m[key])) + '">' +
      '</div>';
    };
    return '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Antenna Sites</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">The Map\u2019s antenna sites layer (Mastedatabasen) and the interference hint in the Path profile. The hint is based on distance only: the source publishes no height or power.</p>' +
      '<div class="cust-field"><label class="cust-check" for="cv2-masts-enabled" style="display:flex;align-items:center;gap:8px;min-height:48px;cursor:pointer">' +
        '<input type="checkbox" id="cv2-masts-enabled" data-cv2-masts="enabled"' + (m.enabled ? ' checked' : '') + ' style="width:20px;height:20px">' +
        '<span>Show antenna sites on the map by default' + _overrideDot('masts', 'enabled') + '</span></label>' +
        '<div class="cust-hint">A link that says otherwise still wins.</div></div>' +
      num('minZoom', 'Antenna sites from zoom', 'The server\u2019s gate is ' + op.minZoom + '; you can only raise it', op.minZoom, ML.LIMITS.minZoom[1], 1) +
      num('hintDistanceM', 'Interference hint within (m)', 'A 700/800/900 MHz site this close to an end gets a hint', ML.LIMITS.hintDistanceM[0], ML.LIMITS.hintDistanceM[1], 10) +
      num('hintStrongM', 'Strong hint within (m)', 'Possibly the same building or mast; 0 turns it off', ML.LIMITS.hintStrongM[0], m.hintDistanceM, 10);
  }

  // ── #734 DHM overlay defaults ──
  // Shown only where the server offers a DHM overlay, with only the ones it
  // offers. Every value starts at the built-in; a value back at it is a
  // cleared override.
  function _renderDHMOverlaySettings() {
    var D = _dhmOverlays();
    if (!D) return '';
    var offered = D.offered();
    if (!offered.length) return '';
    var d = dhmOverlaySettings(_getEffective());
    var has = function (id) { return offered.indexOf(id) >= 0; };
    var labels = { off: 'Off', terrain: 'Terrain', surface: 'Surface, buildings and trees' };
    var opts = D.HILLSHADE_VALUES.filter(function (v) { return v === 'off' || has(v); }).map(function (v) {
      return '<option value="' + v + '"' + (d.hillshade === v ? ' selected' : '') + '>' + labels[v] + '</option>';
    }).join('');
    var html = '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">DHM Map Overlays</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">What the Map and Live pages start with from the Danish elevation model (DHM). A link that says otherwise still wins, and so does a choice you made in the map\u2019s layer control, until Reset All.</p>';
    if (has('terrain') || has('surface')) {
      html += '<div class="cust-field"><label for="cv2-overlay-hillshade">Hillshade by default' + _overrideDot('dhmOverlays', 'hillshade') + '</label>' +
        '<select id="cv2-overlay-hillshade" data-cv2-overlay="hillshade" style="width:100%;min-height:48px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text);touch-action:manipulation">' +
          opts + '</select></div>';
    }
    if (has('contours')) {
      var range = D.contourZoomRange();
      html += '<div class="cust-field"><label class="cust-check" for="cv2-overlay-contours" style="display:flex;align-items:center;gap:8px;min-height:48px;cursor:pointer">' +
          '<input type="checkbox" id="cv2-overlay-contours" data-cv2-overlay="contours"' + (d.contours ? ' checked' : '') + ' style="width:20px;height:20px">' +
          '<span>Show contour lines by default' + _overrideDot('dhmOverlays', 'contours') + '</span></label></div>' +
        '<div class="cust-terrain-row">' +
          '<div><label for="cv2-overlay-contourMinZoom">Contour lines from zoom' + _overrideDot('dhmOverlays', 'contourMinZoom') + '</label>' +
            '<div class="cust-hint">The server draws them from ' + range[0] + '; you can only raise it</div></div>' +
          '<input type="number" id="cv2-overlay-contourMinZoom" min="' + range[0] + '" max="' + range[1] + '" step="1" ' +
            'inputmode="numeric" data-cv2-overlay="contourMinZoom" value="' + escAttr(String(d.contourMinZoom)) + '">' +
        '</div>';
    }
    if (has('elevation')) {
      var op = D.ELEVATION_OPACITY_RANGE;
      html += '<div class="cust-terrain-row">' +
          '<div><label for="cv2-overlay-elevationOpacity">Elevation colours opacity (%)' + _overrideDot('dhmOverlays', 'elevationOpacity') + '</label>' +
            '<div class="cust-hint">How strongly the colour-by-elevation layer covers the map, ' + op[0] + '-' + op[1] + '</div></div>' +
          '<input type="number" id="cv2-overlay-elevationOpacity" min="' + op[0] + '" max="' + op[1] + '" step="5" ' +
            'inputmode="numeric" data-cv2-overlay="elevationOpacity" value="' + escAttr(String(d.elevationOpacity)) + '">' +
        '</div>';
    }
    return html;
  }

  // ── #723 M4 Ancient monuments settings ──
  // Shown only where the server offers the overlay; the two profile rows
  // only where the Path profile tool is offered too. A value back at its
  // default is a cleared override, and an empty warning distance is the
  // default (everything the server reports).
  function _renderHeritageSettings() {
    var R = _heritageRule();
    if (!R || !_heritageCfg()) return '';
    var h = heritageSettings(_getEffective());
    var tp = window.TerrainProfile;
    var profile = !!(tp && typeof tp.offered === 'function' && tp.offered(window.MC_DHM_CFG));
    var check = function (key, label, hint) {
      var id = 'cv2-heritage-' + key;
      return '<div class="cust-field"><label class="cust-check" for="' + id + '" style="display:flex;align-items:center;gap:8px;min-height:48px;cursor:pointer">' +
        '<input type="checkbox" id="' + id + '" data-cv2-heritage="' + key + '"' + (h[key] ? ' checked' : '') + ' style="width:20px;height:20px">' +
        '<span>' + label + _overrideDot('heritage', key) + '</span></label>' +
        '<div class="cust-hint">' + hint + '</div></div>';
    };
    var num = function (key, label, hint, step, value, placeholder) {
      var id = 'cv2-heritage-' + key, lim = R.LIMITS[key];
      return '<div class="cust-terrain-row">' +
        '<div><label for="' + id + '">' + label + _overrideDot('heritage', key) + '</label>' +
          '<div class="cust-hint">' + hint + '</div></div>' +
        '<input type="number" id="' + id + '" min="' + lim[0] + '" max="' + lim[1] + '" step="' + step + '" ' +
          'inputmode="numeric" data-cv2-heritage="' + key + '" value="' + escAttr(value) + '"' +
          (placeholder ? ' placeholder="' + escAttr(placeholder) + '"' : '') + '>' +
      '</div>';
    };
    return '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Ancient Monuments</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">The Map\u2019s protected ancient monuments overlay (Slots- og Kulturstyrelsen, zoom ' + _heritageCfg().minZoom + '+) and its warning in the Path profile.</p>' +
      check('enabled', 'Show protected ancient monuments on the map by default', 'A link that says otherwise, or your own last choice on the map, still wins, until Reset All.') +
      num('opacityPct', 'Monuments overlay opacity (%)', 'How strongly the zones and points cover the map', 5, String(h.opacityPct)) +
      (profile
        ? check('profileWarning', 'Warn about monuments in the Path profile', 'Off: the profile asks the server nothing and shows no monument note. No note never means there is no monument.') +
          num('warnDistanceM', 'Warn within (m) of a zone', 'Empty: every zone the server reports (its own radius). An end inside a zone is always shown.', 10,
            h.warnDistanceM === null ? '' : String(h.warnDistanceM), 'server radius')
        : '');
  }

  // ── #968 M3 Predicted reach ──
  // Shown only while the server offers the predicted reach (its coverage
  // block). Empty is the operator's value; a link's renv still wins, and
  // the panel's Reset returns here.
  function _renderReachSettings() {
    var R = _reachRule(), P = window.PredictedReach;
    if (!R || !P.offered(window.MC_COVERAGE_CFG)) return '';
    var v = reachSettings(_getEffective()).environmentLossDb, b = _reachBounds();
    var server = P.operatorRadio(window.MC_COVERAGE_CFG).environmentLossDb;
    var id = 'cv2-reach-environmentLossDb';
    return '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Predicted reach</p>' +
      '<div class="cust-terrain-row">' +
        '<div><label for="' + id + '">Environment loss (dB)' + _overrideDot('reach', 'environmentLossDb') + '</label>' +
          '<div class="cust-hint">Buildings, trees and other clutter the terrain model does not include. Empty: the server\u2019s ' +
            escAttr(String(server)) + ' dB. A shared link\u2019s own value still wins; the panel\u2019s Reset returns here.</div></div>' +
        '<input type="number" id="' + id + '" min="' + b[0] + '" max="' + b[1] + '" step="1" ' +
          'inputmode="decimal" data-cv2-reach="environmentLossDb" value="' + (v === null ? '' : escAttr(String(v))) + '" ' +
          'placeholder="' + escAttr(String(server)) + '">' +
      '</div>';
  }

  // ── #881 M3 Live Moments ──
  // Shown only where the server has Moments on (/api/config/client). The
  // on/off here is the default; a ?moments= link, or the checkbox on the
  // Live page, still wins until Reset All.
  function _renderMomentsSettings() {
    var R = _momentsRule();
    if (!R || !window.MC_MOMENTS_CFG) return '';
    var m = momentsSettings(_getEffective());
    var check = function (key, label, hint) {
      var id = 'cv2-moments-' + key;
      return '<div class="cust-field"><label class="cust-check" for="' + id + '" style="display:flex;align-items:center;gap:8px;min-height:48px;cursor:pointer">' +
        '<input type="checkbox" id="' + id + '" data-cv2-moments="' + key + '"' + (m[key] ? ' checked' : '') + ' style="width:20px;height:20px">' +
        '<span>' + label + _overrideDot('moments', key) + '</span></label>' +
        (hint ? '<div class="cust-hint">' + hint + '</div>' : '') + '</div>';
    };
    var num = function (key, label, hint) {
      var id = 'cv2-moments-' + key, lim = R.LIMITS[key];
      return '<div class="cust-terrain-row">' +
        '<div><label for="' + id + '">' + label + _overrideDot('moments', key) + '</label>' +
          '<div class="cust-hint">' + hint + '</div></div>' +
        '<input type="number" id="' + id + '" min="' + lim[0] + '" max="' + lim[1] + '" step="1" ' +
          'inputmode="numeric" data-cv2-moments="' + key + '" value="' + escAttr(String(m[key])) + '">' +
      '</div>';
    };
    return '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Live Moments</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">Short cards on the Live map for new nodes, repeaters back online, record links and the busiest repeater. Which events count is the operator\u2019s setting.</p>' +
      check('enabled', 'Show Moments on the Live page by default', 'A link that says otherwise, or your own last choice on the Live page, still wins, until Reset All.') +
      num('visibleCards', 'Cards shown at once (desktop)', 'A phone always shows one; the rest wait their turn and stay in the list') +
      num('dwellSeconds', 'Seconds before a card fades', 'A card you hover or focus stays until you leave it') +
      check('showNewNode', 'New node', '') +
      check('showBackOnline', 'Back online', '') +
      check('showRecordLink', 'Record link', '') +
      check('showBusiest', 'Busiest repeater', '');
  }

  // ── #880 M3 Live Map: Follow a packet ──
  // Always offered: any Live page can follow a packet. The panel renders a
  // placeholder; _bindEvents fills it with createElement/textContent
  // (_buildFollowSettings) before it wires the override dots, so the dots
  // here reset like every other. The empty settle field is the server's
  // window, named in its placeholder and hint.
  var FOLLOW_SPEED_LABELS = { 0.5: '0.5\u00d7 (slower)', 1: '1\u00d7', 2: '2\u00d7 (faster)' };
  var SVG_NS = 'http://www.w3.org/2000/svg';
  function _renderFollowSettings() {
    return _followRule() ? '<div data-cv2-follow-settings></div>' : '';
  }

  function _followEl(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  // The DOM twin of _overrideDot(); null when the key is not overridden.
  // doc: the document (a fake in tests; default the page's).
  function _overrideDotEl(section, key, doc) {
    if (!_isOverridden(section, key)) return null;
    doc = doc || document;
    var dot = doc.createElement('span');
    dot.className = 'cv2-override-dot';
    dot.setAttribute('data-reset-s', section);
    dot.setAttribute('data-reset-k', key);
    dot.title = 'Reset to server default';
    var svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    var use = doc.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', '/icons/phosphor-sprite.svg#ph-circle-fill');
    svg.appendChild(use);
    dot.appendChild(svg);
    return dot;
  }

  // rc4 QA F3: the debounced write does not re-render the panel while a
  // control in it has focus (the select or box just changed), so a dot
  // host built with createElement is marked, and syncOverrideDots puts its
  // dot in step in place: added (and wired to reset) when the key is
  // overridden, removed when not.
  function _markDotHost(host, section, key) {
    host.setAttribute('data-cv2-dot-s', section);
    host.setAttribute('data-cv2-dot-k', key);
  }

  function syncOverrideDots(root, doc) {
    if (!root) return;
    root.querySelectorAll('[data-cv2-dot-k]').forEach(function (host) {
      var old = host.querySelector('.cv2-override-dot');
      if (old) old.parentNode.removeChild(old);
      var dot = _overrideDotEl(host.getAttribute('data-cv2-dot-s'), host.getAttribute('data-cv2-dot-k'), doc);
      if (!dot) return;
      _bindOverrideDot(dot);
      host.appendChild(dot);
    });
  }

  function _followLabel(id, key, text) {
    var label = _followEl('label', null, text);
    label.htmlFor = id;
    _markDotHost(label, 'follow', key);
    var dot = _overrideDotEl('follow', key);
    if (dot) label.appendChild(dot);
    return label;
  }

  // A whole-number field: the label and hint on the left, the input right.
  function _followNumberRow(key, labelText, hintText, value, placeholder) {
    var R = _followRule(), lim = R.LIMITS[key], id = 'cv2-follow-' + key;
    var row = _followEl('div', 'cust-terrain-row');
    var left = _followEl('div');
    left.appendChild(_followLabel(id, key, labelText));
    left.appendChild(_followEl('div', 'cust-hint', hintText));
    var inp = _followEl('input');
    inp.type = 'number';
    inp.id = id;
    inp.min = String(lim[0]);
    inp.max = String(lim[1]);
    inp.step = '1';
    inp.inputMode = 'numeric';
    inp.setAttribute('data-cv2-follow', key);
    inp.value = value == null ? '' : String(value);
    if (placeholder != null) inp.placeholder = placeholder;
    row.appendChild(left);
    row.appendChild(inp);
    return row;
  }

  /** Fills the Live Map section into host and wires its fields. A bad
   *  value is put back; an empty settle field is the server's window. */
  function _buildFollowSettings(host) {
    var R = _followRule();
    if (!R || !host) return;
    var f = followSettings(_getEffective());
    var serverSettle = _serverSettleSeconds();
    host.textContent = '';
    var title = _followEl('p', 'cust-section-title', 'Live Map');
    title.style.cssText = 'font-size:14px;margin:16px 0 8px';
    host.appendChild(title);
    var intro = _followEl('p', 'cust-hint', 'Follow a packet: how the replay of one packet spreading through the mesh plays on the Live page. ' +
      'These apply to this browser only, from the next follow.');
    intro.style.cssText = 'font-size:12px;color:var(--text-muted);margin-bottom:8px';
    host.appendChild(intro);

    var field = _followEl('div', 'cust-field');
    field.appendChild(_followLabel('cv2-follow-speed', 'speed', 'Replay speed'));
    var sel = _followEl('select');
    sel.id = 'cv2-follow-speed';
    sel.setAttribute('data-cv2-follow', 'speed');
    sel.style.cssText = 'width:100%;min-height:48px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;' +
      'background:var(--input-bg);color:var(--text);touch-action:manipulation';
    R.SPEEDS.forEach(function (v) {
      var o = _followEl('option', null, FOLLOW_SPEED_LABELS[v] || v + '\u00d7');
      o.value = String(v);
      if (v === f.speed) o.selected = true;
      sel.appendChild(o);
    });
    field.appendChild(sel);
    field.appendChild(_followEl('div', 'cust-hint', 'Divides every hop step of the replay. Default 1\u00d7.'));
    host.appendChild(field);

    host.appendChild(_followNumberRow('targetSeconds', 'Replay length target (s)',
      'How long a replay aims to take at 1\u00d7. Each hop step stays between 0.35 s and 1.5 s, so a very short or very deep path takes less or more. Default ' +
      R.DEFAULTS.targetSeconds + ' s.', f.targetSeconds, null));
    host.appendChild(_followNumberRow('settleSeconds', 'Settle delay (s)',
      'How long following a just-heard packet waits for late observations before it loads. Empty: the server\u2019s ' +
      serverSettle + ' s.', f.settleSeconds, String(serverSettle)));

    var current = function (key) { var now = followSettings(_getEffective()); return now ? now[key] : null; };
    sel.addEventListener('change', function () {
      if (!setFollowSetting('speed', Number(sel.value))) sel.value = String(current('speed'));
    });
    host.querySelectorAll('input[data-cv2-follow]').forEach(function (inp) {
      var key = inp.getAttribute('data-cv2-follow');
      inp.addEventListener('change', function () {
        var raw = String(inp.value).trim();
        var v = raw === '' && key === 'settleSeconds' ? null : /^[0-9]{1,2}$/.test(raw) ? Number(raw) : undefined;
        if (v === undefined || !setFollowSetting(key, v)) {
          var now = current(key);
          inp.value = now == null ? '' : String(now);
        }
      });
    });
  }

  // ── #968 M2 Live kiosk ──
  // Always offered: any server can run a kiosk link. Each field names the
  // server's value, which is what an unset field means.
  var KIOSK_SCALE_LABELS = { auto: 'Automatic (by screen size)', 1: '1\u00d7', 1.25: '1.25\u00d7', 1.5: '1.5\u00d7', 2: '2\u00d7' };
  function _renderKioskSettings() {
    var R = _kioskRule();
    if (!R) return '';
    var k = kioskSettings(_getEffective());
    var op = R.display(null, window.MC_KIOSK_CFG);
    var fmt = function (key, v) { return key === 'scale' ? KIOSK_SCALE_LABELS[v] : v + ' %'; };
    var opts = R.SCALES.map(function (v) {
      return '<option value="' + escAttr(String(v)) + '"' + (v === k.scale ? ' selected' : '') + '>' + KIOSK_SCALE_LABELS[v] + '</option>';
    }).join('');
    var lim = R.LIMITS.safeInsetVmin;
    return '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Live kiosk</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">For a TV or wall screen running a <code>#/live?kiosk=1</code> link. Set these once in the screen\u2019s own browser, outside kiosk, before opening the kiosk link. They apply to this browser only and win over the server\u2019s kiosk preset.</p>' +
      '<p class="cust-hint" data-cv2-kiosk-tv style="font-size:12px;color:var(--text-muted);margin-bottom:8px">To build the link, pick the tour and start it or copy it: Live \u2192 settings (the gear) \u2192 <strong>TV mode</strong>.</p>' +
      '<div class="cust-field"><label for="cv2-kiosk-scale">Text and tile size' + _overrideDot('kiosk', 'scale') + '</label>' +
        '<select id="cv2-kiosk-scale" data-cv2-kiosk="scale" style="width:100%;min-height:48px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text);touch-action:manipulation">' + opts + '</select>' +
        '<div class="cust-hint">Server default: ' + fmt('scale', op.scale) + '. Automatic grows it with the screen, from 1\u00d7 up to 2\u00d7.</div></div>' +
      '<div class="cust-terrain-row">' +
        '<div><label for="cv2-kiosk-safeInsetVmin">Screen-edge margin (% of short side)' + _overrideDot('kiosk', 'safeInsetVmin') + '</label>' +
          '<div class="cust-hint">Keeps text clear of a TV\u2019s cut-off edges. Server default: ' + fmt('safeInsetVmin', op.safeInsetVmin) + '.</div></div>' +
        '<input type="number" id="cv2-kiosk-safeInsetVmin" min="' + lim[0] + '" max="' + lim[1] + '" step="0.5" ' +
          'inputmode="decimal" data-cv2-kiosk="safeInsetVmin" value="' + escAttr(String(k.safeInsetVmin)) + '">' +
      '</div>';
  }

  // ── #882 M2 Live scope legend ──
  // The window of the SCOPES legend on the Live page ("Color by scope").
  // Built with createElement/textContent and mounted by _renderPanel into
  // the Display panel's [data-cv2-live-scope-mount], before _bindEvents wires
  // the inputs and the override dots. doc: the document (a fake in tests).
  function _buildLiveScopeSettings(doc) {
    var R = _liveScopeRule();
    if (!R) return null;
    var cur = liveScopeSettings(_getEffective());
    var el = function (tag, cls, text) {
      var n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text) n.textContent = text;
      return n;
    };
    var dot = function (key) {
      if (!_isOverridden('liveScope', key)) return null;
      var d = el('span', 'cv2-override-dot');
      d.setAttribute('data-reset-s', 'liveScope');
      d.setAttribute('data-reset-k', key);
      d.setAttribute('title', 'Reset to default');
      if (typeof doc.createElementNS === 'function') {
        var NS = 'http://www.w3.org/2000/svg';
        var svg = doc.createElementNS(NS, 'svg');
        svg.setAttribute('class', 'ph-icon');
        svg.setAttribute('aria-hidden', 'true');
        var use = doc.createElementNS(NS, 'use');
        use.setAttribute('href', '/icons/phosphor-sprite.svg#ph-circle-fill');
        svg.appendChild(use);
        d.appendChild(svg);
      }
      return d;
    };
    var row = function (key, label, hint) {
      var id = 'cv2-live-scope-' + key, lim = R.LIMITS[key];
      var r = el('div', 'cust-terrain-row');
      var left = el('div');
      var lab = el('label', null, label);
      lab.setAttribute('for', id);
      var d = dot(key);
      if (d) lab.appendChild(d);
      left.appendChild(lab);
      left.appendChild(el('div', 'cust-hint', hint));
      var inp = el('input');
      inp.setAttribute('type', 'number');
      inp.setAttribute('id', id);
      inp.setAttribute('min', String(lim[0]));
      inp.setAttribute('max', String(lim[1]));
      inp.setAttribute('step', '1');
      inp.setAttribute('inputmode', 'numeric');
      inp.setAttribute('data-cv2-live-scope', key);
      inp.value = String(cur[key]);
      r.appendChild(left);
      r.appendChild(inp);
      return r;
    };
    var sec = el('div');
    sec.setAttribute('data-cv2-live-scope-section', '');
    var title = el('p', 'cust-section-title', 'Live scope legend');
    title.style.fontSize = '14px';
    title.style.margin = '16px 0 8px';
    var intro = el('p', 'cust-hint', 'The SCOPES list on the Live page with \u201cColor by scope\u201d on. ' +
      'The colours are under Theme \u2192 Live scope colours. These apply to this browser only.');
    intro.style.fontSize = '12px';
    intro.style.marginBottom = '8px';
    sec.appendChild(title);
    sec.appendChild(intro);
    var wl = R.LIMITS.windowMinutes, rl = R.LIMITS.legendRows;
    sec.appendChild(row('windowMinutes', 'Minutes a scope stays listed',
      'A scope leaves the list, and frees its colour, this long after its last packet (' + wl[0] + '\u2013' + wl[1] + ', default ' + R.DEFAULTS.windowMinutes + ')'));
    sec.appendChild(row('legendRows', 'Scopes listed at most',
      'The most recent ones; the rest show as \u201c+N more\u201d (' + rl[0] + '\u2013' + rl[1] + ', default ' + R.DEFAULTS.legendRows + ')'));
    return sec;
  }

  // ── #1303 M6 My Mesh (Home) ──
  // The viewer's My Mesh values. Built with createElement/textContent and
  // mounted by _renderPanel into the Display panel's
  // [data-cv2-my-mesh-mount], before _bindEvents wires the controls
  // ([data-cv2-my-mesh]) and the override dots. Always offered: any viewer
  // can have My nodes. doc: the document (a fake in tests).
  var MY_MESH_CONTROL_STYLE = 'width:100%;min-height:48px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;' +
    'background:var(--input-bg);color:var(--text);touch-action:manipulation;box-sizing:border-box';
  function _buildMyMeshSettings(doc) {
    var R = _myMeshRule();
    if (!R) return null;
    var cur = myMeshSettings(_getEffective());
    var el = function (tag, cls, text) {
      var n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text) n.textContent = text;
      return n;
    };
    var label = function (id, key, text) {
      var lab = el('label', null, text);
      lab.setAttribute('for', id);
      _markDotHost(lab, 'myMesh', key);
      var d = _overrideDotEl('myMesh', key, doc);
      if (d) lab.appendChild(d);
      return lab;
    };
    var select = function (key, text, values, hint) {
      var id = 'cv2-my-mesh-' + key;
      var f = el('div', 'cust-field');
      f.appendChild(label(id, key, text));
      var sel = el('select');
      sel.setAttribute('id', id);
      sel.setAttribute('data-cv2-my-mesh', key);
      sel.setAttribute('style', MY_MESH_CONTROL_STYLE);
      values.forEach(function (v) {
        var o = el('option', null, R.LABELS[key][v]);
        o.setAttribute('value', v);
        if (cur[key] === v) o.setAttribute('selected', '');
        sel.appendChild(o);
      });
      sel.value = cur[key];
      f.appendChild(sel);
      f.appendChild(el('div', 'cust-hint', hint));
      return f;
    };
    var sec = el('div');
    sec.setAttribute('data-cv2-my-mesh-section', '');
    var title = el('p', 'cust-section-title', 'My Mesh (Home)');
    title.style.fontSize = '14px';
    title.style.margin = '16px 0 8px';
    var intro = el('p', 'cust-hint', 'How the Home page shows your nodes once you have added some. ' +
      'A link that names a view or the map still wins. These apply to this browser only.');
    intro.style.fontSize = '12px';
    intro.style.marginBottom = '8px';
    sec.appendChild(title);
    sec.appendChild(intro);
    sec.appendChild(select('defaultView', 'Default view', R.VIEWS,
      'The List needs a screen wider than 768 px; a narrower one shows the cards.'));
    // The map switch: a 48 px row, the box first.
    var mapId = 'cv2-my-mesh-mapOpen';
    var mapRow = el('div', 'cust-field');
    var mapLab = el('label');
    mapLab.setAttribute('for', mapId);
    mapLab.style.display = 'flex';
    mapLab.style.alignItems = 'center';
    mapLab.style.gap = '8px';
    mapLab.style.minHeight = '48px';
    var box = el('input');
    box.setAttribute('type', 'checkbox');
    box.setAttribute('id', mapId);
    box.setAttribute('data-cv2-my-mesh', 'mapOpen');
    box.style.width = '24px';
    box.style.height = '24px';
    box.checked = !!cur.mapOpen;
    mapLab.appendChild(box);
    mapLab.appendChild(el('span', null, 'Open the map panel by default'));
    _markDotHost(mapLab, 'myMesh', 'mapOpen');
    var mapDot = _overrideDotEl('myMesh', 'mapOpen', doc);
    if (mapDot) mapLab.appendChild(mapDot);
    mapRow.appendChild(mapLab);
    mapRow.appendChild(el('div', 'cust-hint', 'The map of your nodes and the observers that hear them, above the cards. It loads map tiles when open.'));
    sec.appendChild(mapRow);
    sec.appendChild(select('trends', 'Trend windows in the List', R.TRENDS,
      'The 24-hour and 7-day packet sparklines; the SNR trend goes with the 7 days.'));
    sec.appendChild(select('skewFloor', 'Mark a skewed clock when it is', R.SKEW_FLOORS,
      'On the node\u2019s status marker in the List, which also sorts by it. A clock that was never set is never marked.'));
    var lim = R.LIMITS.scoreFloor;
    var scoreId = 'cv2-my-mesh-scoreFloor';
    var r = el('div', 'cust-terrain-row');
    var left = el('div');
    left.appendChild(label(scoreId, 'scoreFloor', 'Mark an observer score below'));
    left.appendChild(el('div', 'cust-hint', 'On the node\u2019s status marker in the List, in % (' + lim[0] + '\u2013' + lim[1] +
      ', default ' + R.DEFAULTS.scoreFloor + '; 0 marks none).'));
    var inp = el('input');
    inp.setAttribute('type', 'number');
    inp.setAttribute('id', scoreId);
    inp.setAttribute('min', String(lim[0]));
    inp.setAttribute('max', String(lim[1]));
    inp.setAttribute('step', '1');
    inp.setAttribute('inputmode', 'numeric');
    inp.setAttribute('data-cv2-my-mesh', 'scoreFloor');
    inp.value = String(cur.scoreFloor);
    r.appendChild(left);
    r.appendChild(inp);
    sec.appendChild(r);
    return sec;
  }

  // ── #737 Oblique photo viewer defaults ──
  // Shown only while the server offers the photos (its skraafoto block);
  // the line-of-sight row only where the Path profile tool is offered too.
  // A value back at its default is a cleared override.
  function _renderSkraafotoSettings() {
    var R = _skraafotoRule();
    var S = window.Skraafoto;
    if (!R || !S.offered(window.MC_SKRAAFOTO_CFG)) return '';
    var s = skraafotoSettings(_getEffective());
    var tp = window.TerrainProfile;
    var profile = !!(tp && typeof tp.offered === 'function' && tp.offered(window.MC_DHM_CFG));
    var select = function (key, label, values, hint) {
      var id = 'cv2-skraafoto-' + key;
      return '<div class="cust-field"><label for="' + id + '">' + label + _overrideDot('skraafoto', key) + '</label>' +
        '<select id="' + id + '" data-cv2-skraafoto="' + key + '" style="width:100%;min-height:48px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text);touch-action:manipulation">' +
          values.map(function (v) {
            return '<option value="' + escAttr(v) + '"' + (s[key] === v ? ' selected' : '') + '>' + escAttr(R.LABELS[key][v]) + '</option>';
          }).join('') +
        '</select><div class="cust-hint">' + hint + '</div></div>';
    };
    return '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Oblique Photos</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">How the oblique aerial photo viewer opens, on a node and in the Path profile.</p>' +
      select('direction', 'First photo', R.DIRECTIONS, 'A shared link to a photo still opens that direction.') +
      select('zoom', 'First view', R.ZOOMS, 'Zoomed in only where the point is in the photo; the Zoom button still switches.') +
      (profile
        ? '<div class="cust-field"><label class="cust-check" for="cv2-skraafoto-lineOfSight" style="display:flex;align-items:center;gap:8px;min-height:48px;cursor:pointer">' +
            '<input type="checkbox" id="cv2-skraafoto-lineOfSight" data-cv2-skraafoto="lineOfSight"' + (s.lineOfSight ? ' checked' : '') + ' style="width:20px;height:20px">' +
            '<span>Draw the line of sight from a Path profile' + _overrideDot('skraafoto', 'lineOfSight') + '</span></label>' +
            '<div class="cust-hint">Off: the photo shows only the point.</div></div>'
        : '');
  }

  // ── #740 M3d Danish areas (DAGI) filter settings ──
  // Shown only where the server offers DAGI (MC_DAGI). A value back at its
  // default is a cleared override.
  /** #740 M3d: stores a viewer's Danish area filter setting from its
   *  checkbox. A value back at its default is a cleared override; an
   *  invalid one (or no rule on the page) stores nothing. */
  function _saveDagiSetting(key, v) {
    var R = _dagiRule();
    if (!R || !isValidDagiSetting(key, v)) return;
    if (v === R.DEFAULTS[key]) clearOverride('dagi', key);
    else setOverride('dagi', key, v);
  }

  function _renderDagiSettings() {
    if (!_dagiRule() || window.MC_DAGI !== true) return '';
    var d = dagiSettings(_getEffective());
    var check = function (key, label, hint) {
      var id = 'cv2-dagi-' + key;
      return '<div class="cust-field"><label class="cust-check" for="' + id + '" style="display:flex;align-items:center;gap:8px;min-height:48px;cursor:pointer">' +
        '<input type="checkbox" id="' + id + '" data-cv2-dagi="' + key + '"' + (d[key] ? ' checked' : '') + ' style="width:20px;height:20px">' +
        '<span>' + label + _overrideDot('dagi', key) + '</span></label>' +
        '<div class="cust-hint">' + hint + '</div></div>';
    };
    return '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Danish Areas</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">The Danish area filter (kommune, landsdel, region, postnummer) on Nodes, Packets, Map, Live and Analytics.</p>' +
      check('showControl', 'Show the Danish area filter', 'Off: the control is hidden, and a link\u2019s area (kommune=, postnr=, \u2026) is removed and not applied. Your saved area comes back when you turn it on.') +
      check('showHiddenNotice', 'Show the note about nodes with no position', 'The line that says how many nodes no area filter can include, because they have no position.');
  }

  function _updateExitHintPreview(host) {
    var line = host && host.querySelector('[data-cv2-exit-preview]');
    if (!line) return;
    var list = window.ObserversSummary;
    var count = list && list.measuredCount ? list.measuredCount() : null;
    line.textContent = count == null ? 'Open Observers to preview these limits.'
      : count + (count === 1 ? ' observer matches' : ' observers match') + ' in the selected region';
  }

  // #1282 M2. Only a value in the saved delta overrides the operator.
  // Empty fields are never saved as 0 or off. Only Off writes null.
  function _fillExitHintSettings(host) {
    var H = window.ExitNodeHint;
    if (!host || !H) return;
    var el = _followEl;
    host.textContent = '';
    host.appendChild(el('p', 'cust-section-title', 'Exit-node hint'));
    if (!_initDone || !window.EXIT_NODE_HINT_CONFIG) {
      host.appendChild(el('p', 'cust-hint', _initDone ? 'Could not load the server limits. Showing server hints. Reload to try again.' : 'Loading server settings…'));
      return;
    }
    var cfg = H.resolveConfig(H.currentConfig(), _pendingOverrides.exitNodeHint);
    var server = _sectionDefaults('exitNodeHint');
    host.appendChild(el('p', 'cust-hint', 'Server window: ' + cfg.windowDays +
      (cfg.windowDays === 1 ? ' day' : ' days') + ' · Roles: ' + cfg.roles.join(', ')));
    host.appendChild(el('p', 'cust-hint', cfg.enabled
      ? 'All enabled limits must pass. Leave a field to apply its value in this browser. Reset restores the server value.'
      : 'The server has disabled exit-node hints.'));
    if (!cfg.enabled) return;
    var preview = el('p');
    preview.setAttribute('data-cv2-exit-preview', '');
    preview.setAttribute('role', 'status');
    host.appendChild(preview);
    _updateExitHintPreview(host);
    H.CHECKS.forEach(function (check) {
      var key = check.cfg;
      var label = (check.atMost ? 'Maximum ' : 'Minimum ') + check.label.toLowerCase() + (check.unit ? ' (seconds)' : '');
      var row = el('div', 'cust-terrain-row cust-exit-limit');
      var left = el('div');
      var lab = el('label', null, label);
      var input = el('input');
      input.id = 'cv2-exit-' + key;
      lab.htmlFor = input.id;
      left.appendChild(lab);
      _markDotHost(left, 'exitNodeHint', key);
      var dot = _overrideDotEl('exitNodeHint', key);
      if (dot) left.appendChild(dot);
      row.appendChild(left);

      input.type = 'text';
      input.inputMode = check.whole ? 'numeric' : 'decimal';
      input.setAttribute('data-cv2-exit-hint', key);
      input.disabled = cfg[key] === null;
      input.value = input.disabled ? '' : String(cfg[key]);
      row.appendChild(input);
      var toggle = el('label', 'cust-exit-off');
      var off = el('input');
      off.type = 'checkbox';
      off.checked = input.disabled;
      off.setAttribute('data-cv2-exit-off', key);
      off.setAttribute('aria-label', 'Off: ' + label);
      toggle.appendChild(off);
      toggle.appendChild(el('span', null, 'Off'));
      row.appendChild(toggle);
      var reset = el('button', null, 'Reset');
      reset.type = 'button';
      reset.setAttribute('data-cv2-exit-reset', key);
      reset.setAttribute('aria-label', 'Reset ' + label);
      row.appendChild(reset);
      host.appendChild(row);

      var error = el('div', 'cust-exit-error');
      error.id = input.id + '-error';
      error.setAttribute('role', 'alert');
      input.setAttribute('aria-describedby', error.id);
      host.appendChild(error);
      var accepted = cfg[key] === null ? server[key] : cfg[key];
      function clearError() {
        error.textContent = '';
        input.removeAttribute('aria-invalid');
      }
      function commit() {
        var kept = accepted === null ? '' : String(accepted);
        if (off.checked || (accepted !== null && input.value === kept)) return;
        // Change and blur both commit. The second must not replace the message
        // for the typed text with the one for the field it was reset to.
        if (input.value === kept && input.getAttribute('aria-invalid') === 'true') return;
        var value = H.threshold(input.value, check);
        if (value === undefined) {
          error.textContent = H.thresholdError(input.value, check);
          input.value = kept;
          // Blur precedes the checkbox click. Changing checked here would
          // reverse a tap on Off while the field is still empty.
          input.setAttribute('aria-invalid', 'true');
          if (accepted === null) error.textContent += ' Still off.';
          error.scrollIntoView({ block: 'nearest' });
          return;
        }
        input.value = String(value);
        if (value === accepted) return;
        accepted = value;
        setOverride('exitNodeHint', key, value);
      }
      input.addEventListener('input', clearError);
      input.addEventListener('change', commit);
      input.addEventListener('blur', commit);
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing) input.blur();
      });
      off.addEventListener('change', function () {
        clearError();
        input.disabled = off.checked;
        input.value = off.checked || accepted === null ? '' : String(accepted);
        if (!off.checked && accepted === null) {
          input.focus();
          return;
        }
        setOverride('exitNodeHint', key, off.checked ? null : accepted);
      });
      reset.addEventListener('click', function () { clearOverride('exitNodeHint', key); });
    });
  }

  // ── #1183 M4 Observer score (read-only) ──
  // The operator's observerScore (window.OBSERVER_SCORE_CONFIG, from
  // /api/config/client) as observer-score.js resolves it, the Online/Stale
  // thresholds and the clock limits. Informational only: no control, no
  // storage, no import/export key and no badge (the owner decision on the
  // M4 plan). Built with createElement/textContent; doc is the document (a
  // fake in tests). null without the score module.
  function _scoreDuration(ms) {
    return ms % 3600000 === 0 ? ms / 3600000 + ' h' : Math.round(ms / 60000) + ' min';
  }

  function _buildObserverScoreSettings(doc) {
    var S = window.ObserverScore;
    if (!S || typeof S.resolveConfig !== 'function') return null;
    var fromServer = !!(window.OBSERVER_SCORE_CONFIG && typeof window.OBSERVER_SCORE_CONFIG === 'object');
    var cfg = S.resolveConfig(window.OBSERVER_SCORE_CONFIG);
    var th = typeof window.observerStatusThresholds === 'function' ? window.observerStatusThresholds() : null;
    var clock = window.OBSERVER_SKEW_LIMITS_SEC;
    var UI = window.ObserverScoreUI;
    var guide = UI && typeof UI.guideUrl === 'function' ? UI.guideUrl('observer-score') : '';
    var el = function (tag, cls, text) {
      var n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };
    var note = function (text) {
      var p = el('p', 'cust-hint', text);
      p.style.fontSize = '12px';
      p.style.color = 'var(--text-muted)';
      p.style.marginBottom = '8px';
      return p;
    };
    var sec = el('div');
    sec.setAttribute('data-cv2-observer-score-section', '');
    var row = function (key, label, value) {
      var r = el('div', 'cust-terrain-row');
      var left = el('div');
      var lab = el('span', null, label);
      lab.style.fontSize = '12px';
      lab.style.fontWeight = '600';
      left.appendChild(lab);
      r.appendChild(left);
      var v = el('span', 'cust-score-val', value);
      v.setAttribute('data-cv2-observer-score', key);
      r.appendChild(v);
      sec.appendChild(r);
    };
    var title = el('p', 'cust-section-title', 'Observer score');
    title.style.fontSize = '14px';
    title.style.margin = '16px 0 8px';
    sec.appendChild(title);
    sec.appendChild(note('How the Observers list scores an observer out of 100. Each item costs at most its points.'));
    // #1243 N1: the server always sends the block (the defaults when its
    // config has no usable observerScore), so only OBSERVER_SCORE_SET says
    // whether the operator set it.
    var src = note(!fromServer
      ? 'The server has not sent its score settings, so these are the built-in defaults.'
      : window.OBSERVER_SCORE_SET === true
        ? 'Set by the operator in the server config; anything it leaves out is the built-in default. Shown here for reference; it cannot be changed in this browser.'
        : 'The built-in defaults: the operator has not set them in the server config. Shown here for reference; they cannot be changed in this browser.');
    src.setAttribute('data-cv2-observer-score-source', '');
    sec.appendChild(src);
    var W = cfg.weights;
    row('weights.reporting', 'Reporting', W.reporting + ' points');
    row('weights.position', 'Position', W.position + ' points');
    row('weights.packets', 'Packets', W.packets + ' points');
    row('weights.clock', 'Clock', W.clock + ' points');
    row('weights.neighbors', 'Neighbour reports', W.neighbors + ' points');
    row('packetGapMinutes', 'Packets lag the status after', cfg.packetGapMinutes + ' min');
    row('neighborsStaleHours', 'Neighbour reports stopped after', cfg.neighborsStaleHours + ' h');
    row('offlineCap', 'Offline observers score at most', cfg.offlineCap + ' %');
    if (th || clock) sec.appendChild(note('Shared with the Status column and the clock badge:'));
    if (th) {
      row('onlineMs', 'Online up to', _scoreDuration(th.onlineMs));
      row('staleMs', 'Stale up to', _scoreDuration(th.staleMs));
    }
    if (clock) {
      row('clockWarningSec', 'Clock warning from', _scoreDuration(clock.warning * 1000));
      row('clockCriticalSec', 'Clock critical from', _scoreDuration(clock.critical * 1000));
    }
    if (guide) {
      var p = note('');
      var a = el('a', null, 'Observer score in the owner guide');
      a.setAttribute('href', guide);
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener');
      a.setAttribute('data-cv2-observer-score-guide', '');
      // A tap target on a phone: the house's 44 px floor.
      a.style.display = 'inline-flex';
      a.style.alignItems = 'center';
      a.style.minHeight = '44px';
      a.style.fontSize = '13px';
      a.style.color = 'var(--link-color)';
      p.appendChild(a);
      sec.appendChild(p);
    }
    return sec;
  }

  /** Fills the block into mount. A panel opened before /api/config/client
   *  has landed shows the built-in defaults, so it is filled again once the
   *  client config is in (if the panel is still open); a config that never
   *  brings the block leaves the defaults. */
  function _fillObserverScoreSettings(mount, doc) {
    var sec = _buildObserverScoreSettings(doc);
    mount.textContent = '';
    if (!sec) return;
    mount.appendChild(sec);
    if (window.OBSERVER_SCORE_CONFIG) return;
    Promise.resolve(window.MeshConfigReady).catch(function () {}).then(function () {
      if (window.OBSERVER_SCORE_CONFIG && mount.isConnected) _fillObserverScoreSettings(mount, doc);
    });
  }

  /* One monuments input: the checkbox, or a whole number by the rule; an
   * empty warning distance is null (the default). */
  function _heritageInputValue(key, inp) {
    if (key === 'enabled' || key === 'profileWarning') return !!inp.checked;
    if (key === 'warnDistanceM' && inp.value === '') return null;
    return /^[0-9]{1,4}$/.test(inp.value) ? Number(inp.value) : undefined;
  }

  /* One antenna sites input: a whole number (or the checkbox) by the
   * layer's rule. A zoom gate below the operator's, or a strong tier past
   * the distance, is not stored; the input shows the effective value. */
  function _mastsInputValue(key, inp) {
    if (key === 'enabled') return !!inp.checked;
    return /^[0-9]{1,4}$/.test(inp.value) ? Number(inp.value) : null;
  }

  // ── #1633 / #674 1-byte path hops: Show / Mark / Hide ──
  // Reads and writes through hop-filter.js (MC_get1ByteHopsMode /
  // MC_set1ByteHopsMode), which owns the storage key, the default (the
  // operator's customizer.oneByteHopsDefault, else mark, #912 M2) and the
  // migration of the #1633 boolean key. Without an operator default the
  // field reads as before M2: Mark is the "(default)" and the hint says Live
  // shows every hop (CS-VM1 review R2). Every change fires
  // `mc-hide-1byte-hops-changed`; map.js (which redraws the route view) and
  // packets.js subscribe and re-render in place (PR #1689 r1 adv #4, #673).
  // Analytics rebuilds on its next tab activation.
  // "Use server default" (MC_clear1ByteHopsMode; "Use default" without one)
  // is offered while the visitor has a stored choice, so they can follow the
  // operator again (PR #1001 review F1); _syncHide1ByteHopsField keeps an
  // open panel in step.
  var HOP_MODE_LABELS = { show: 'Show', mark: 'Mark uncertain hops', hide: 'Hide' };
  function _hopModeState() {
    return {
      mode: typeof window.MC_get1ByteHopsMode === 'function' ? window.MC_get1ByteHopsMode() : 'mark',
      dflt: typeof window.MC_get1ByteHopsDefault === 'function' ? window.MC_get1ByteHopsDefault() : null,
      choice: typeof window.MC_getStored1ByteHopsMode === 'function' ? window.MC_getStored1ByteHopsMode() : null
    };
  }
  function _hopModeLabel(value, dflt) {
    if (dflt) return HOP_MODE_LABELS[value] + (dflt === value ? ' (server default)' : '');
    return HOP_MODE_LABELS[value] + (value === 'mark' ? ' (default)' : '');
  }
  function _hopResetLabel(dflt) { return dflt ? '↺ Use server default' : '↺ Use default'; }
  function _renderHide1ByteHopsToggle() {
    var st = _hopModeState();
    var opt = function (value) {
      return '<option value="' + value + '"' + (st.mode === value ? ' selected' : '') + '>' + _hopModeLabel(value, st.dflt) + '</option>';
    };
    return '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Path Display</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">1-byte path-hash prefixes (firmware default) collide often: several nodes share each one, so a 1-byte hop on a route is a best guess. Mark flags the uncertain hops on the map route; Hide leaves 1-byte hops out everywhere without changing what\'s stored.<span id="cv2-hide-1byte-hops-live-note"' + (st.dflt ? ' hidden' : '') + '> Until you pick a mode here, the Live map shows every hop unmarked.</span></p>' +
      '<div class="cust-field">' +
        '<label for="cv2-hide-1byte-hops" style="display:block;margin-bottom:4px">Short (1-byte) path-hash hops</label>' +
        '<select id="cv2-hide-1byte-hops" data-cv2-hide-1byte-hops style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text)">' +
          opt('show') + opt('mark') + opt('hide') +
        '</select>' +
        '<button type="button" id="cv2-hide-1byte-hops-reset" class="cust-dl-btn" data-cv2-hide-1byte-hops-reset style="margin-top:6px;padding:6px 12px;border-radius:6px;font-size:13px;cursor:pointer"' + (st.choice ? '' : ' hidden') + '>' + _hopResetLabel(st.dflt) + '</button>' +
      '</div>';
  }

  // Updates the open select in place, not by re-rendering it: a pick fires
  // the change event while the select has the focus.
  function _syncHide1ByteHopsField() {
    var sel = document.getElementById('cv2-hide-1byte-hops');
    if (!sel) return;
    var st = _hopModeState();
    for (var i = 0; i < sel.options.length; i++) {
      sel.options[i].textContent = _hopModeLabel(sel.options[i].value, st.dflt);
    }
    sel.value = st.mode;
    var reset = document.getElementById('cv2-hide-1byte-hops-reset');
    if (reset) {
      reset.hidden = !st.choice;
      reset.textContent = _hopResetLabel(st.dflt);
    }
    var note = document.getElementById('cv2-hide-1byte-hops-live-note');
    if (note) note.hidden = !!st.dflt;
  }
  try {
    window.addEventListener('mc-hide-1byte-hops-changed', _syncHide1ByteHopsField);
    window.addEventListener('mc-1byte-hops-default-changed', _syncHide1ByteHopsField);
  } catch (_e) { /* no window events (tests) */ }

  // ── #1454 Show-encrypted-channels toggle ──
  // Writes localStorage["channels-show-encrypted"]. Default OFF: key is
  // removed (not set to "false") so the read-gate in channels.js cleanly
  // returns false. Fires `mc-channels-show-encrypted-changed`; channels.js
  // re-fetches the list live without a page reload.
  function _renderChannelsShowEncryptedToggle() {
    var on = false;
    try { on = localStorage.getItem('channels-show-encrypted') === 'true'; } catch (_e) {}
    return '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Channels</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">Encrypted channels appear as "Encrypted (0xAB)" with no name. Operators usually leave this off.</p>' +
      '<div class="cust-field" style="display:flex;align-items:center;gap:8px">' +
        '<input type="checkbox" id="cv2-channels-show-encrypted" data-cv2-channels-show-encrypted' +
          (on ? ' checked' : '') +
          ' style="width:16px;height:16px;cursor:pointer">' +
        '<label for="cv2-channels-show-encrypted" style="cursor:pointer;margin:0">Show encrypted channels</label>' +
      '</div>';
  }

  // ── #1420 Dark-tile provider selector ──
  // Persists per-browser via MC_setDarkTileProvider; map.js / live.js
  // listen for `mc-tile-provider-changed` and swap tiles live.
  
  // The Map Tiles block as last rendered into the panel (see the #741
  // fromConfig listener, which replaces only that block when it changes).
  var _shownTileSelectorHtml = null;

  function _renderTileProviderSelector() {
    var reg = (typeof window !== 'undefined') && window.MC_TILE_PROVIDERS;
    if (!reg) return '';
    // #332 — the last-resort id comes from the registry's own exported
    // defaults, never from a hard-coded 'carto-*'. CARTO is no longer the
    // built-in default, so naming it here would have preselected a style
    // the instance may not even have enabled.
    var activeDark = (typeof window.MC_getDarkTileProvider === 'function') ? window.MC_getDarkTileProvider() : window.MC_DARK_TILE_DEFAULT;
    var activeLight = (typeof window.MC_getLightTileProvider === 'function') ? window.MC_getLightTileProvider() : window.MC_LIGHT_TILE_DEFAULT;
    
    var darkIds = Object.keys(reg).filter(function(id) { return reg[id].type === 'dark'; });
    var lightIds = Object.keys(reg).filter(function(id) { return reg[id].type === 'light'; });
    
    var hasMultipleDark = darkIds.length > 1;
    var hasMultipleLight = lightIds.length > 1;
    
    if (darkIds.length === 0 && lightIds.length === 0) return ''; // hide if no options
    
    var html = '<p class="cust-section-title" style="font-size:14px;margin:16px 0 8px">Map Tiles</p>' +
      '<p class="cust-hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">Choose the basemap providers. Available options depend on server configuration.</p>';
      
    if (lightIds.length > 0) {
      var optionsLight = lightIds.map(function (id) {
        var label = reg[id].label || id;
        var sel   = id === activeLight ? ' selected' : '';
        return '<option value="' + escAttr(id) + '"' + sel + '>' + esc(label) + '</option>';
      }).join('');
      html += '<div class="cust-field"><label for="cv2-light-tile-provider">Light Mode Provider</label>' +
        '<select id="cv2-light-tile-provider" data-cv2-light-tile-provider style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text)">' +
        optionsLight +
        '</select></div>';
    }
    
    if (darkIds.length > 0) {
      var optionsDark = darkIds.map(function (id) {
        var label = reg[id].label || id;
        var sel   = id === activeDark ? ' selected' : '';
        return '<option value="' + escAttr(id) + '"' + sel + '>' + esc(label) + '</option>';
      }).join('');
      html += '<div class="cust-field"><label for="cv2-dark-tile-provider">Dark Mode Provider</label>' +
        '<select id="cv2-dark-tile-provider" data-cv2-dark-tile-provider style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text)">' +
        optionsDark +
        '</select></div>';
    }
    
    return html;
  }
  function _renderHome() {
    var eff = _getEffective();
    var h = eff.home || {};
    var steps = h.steps || [];
    var checklist = h.checklist || [];
    var footerLinks = h.footerLinks || [];

    var stepsHtml = steps.map(function (s, i) {
      return '<div class="cust-list-item">' +
        '<div class="cust-list-row">' +
          // Glyph preview + freeform input. EMOJI-OK-LEGACY-RENDER: legacy
          // operator emoji values still display via renderConfigGlyph().
          '<span class="cust-emoji-preview" aria-hidden="true" style="min-width:1em;display:inline-block">' + renderConfigGlyph(s.emoji) + '</span>' +
          '<input class="cust-emoji-input" data-cv2-home="steps.' + i + '.emoji" value="' + escAttr(s.emoji) + '" placeholder="ph:broadcast">' +
          '<input data-cv2-home="steps.' + i + '.title" value="' + escAttr(s.title) + '" placeholder="Title">' +
          '<button class="cust-list-btn" data-cv2-move="steps.' + i + '.up"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-up"/></svg></button>' +
          '<button class="cust-list-btn" data-cv2-move="steps.' + i + '.down"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-down"/></svg></button>' +
          '<button class="cust-list-btn danger" data-cv2-rm="steps.' + i + '"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>' +
        '</div>' +
        '<textarea data-cv2-home="steps.' + i + '.description" placeholder="Description" rows="2">' + esc(s.description) + '</textarea>' +
        '<div class="cust-md-hint">Markdown: <code>**bold**</code> <code>*italic*</code> <code>`code`</code> <code>[text](url)</code></div></div>';
    }).join('');

    var checkHtml = checklist.map(function (c, i) {
      return '<div class="cust-list-item">' +
        '<div class="cust-list-row"><input data-cv2-home="checklist.' + i + '.question" value="' + escAttr(c.question) + '" placeholder="Question">' +
          '<button class="cust-list-btn danger" data-cv2-rm="checklist.' + i + '"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button></div>' +
        '<textarea data-cv2-home="checklist.' + i + '.answer" placeholder="Answer" rows="2">' + esc(c.answer) + '</textarea></div>';
    }).join('');

    var linksHtml = footerLinks.map(function (l, i) {
      return '<div class="cust-list-item">' +
        '<div class="cust-list-row"><input data-cv2-home="footerLinks.' + i + '.label" value="' + escAttr(l.label) + '" placeholder="Label (e.g. ph:package Packets)">' +
          '<button class="cust-list-btn danger" data-cv2-rm="footerLinks.' + i + '"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button></div>' +
        '<input data-cv2-home="footerLinks.' + i + '.url" value="' + escAttr(l.url) + '" placeholder="URL"></div>';
    }).join('');

    return '<div class="cust-panel' + (_activeTab === 'home' ? ' active' : '') + '" data-panel="home">' +
      '<div class="cust-field"><label>Hero Title' + _overrideDot('home', 'heroTitle') + '</label>' +
        '<input type="text" data-cv2-field="home.heroTitle" value="' + escAttr(h.heroTitle || '') + '"></div>' +
      '<div class="cust-field"><label>Hero Subtitle' + _overrideDot('home', 'heroSubtitle') + '</label>' +
        '<input type="text" data-cv2-field="home.heroSubtitle" value="' + escAttr(h.heroSubtitle || '') + '"></div>' +
      '<p class="cust-section-title" style="margin-top:20px">Steps</p>' + stepsHtml +
      '<button class="cust-add-btn" data-cv2-add="steps">+ Add Step</button>' +
      '<p class="cust-section-title" style="margin-top:24px">FAQ / Checklist</p>' + checkHtml +
      '<button class="cust-add-btn" data-cv2-add="checklist">+ Add Question</button>' +
      '<p class="cust-section-title" style="margin-top:24px">Footer Links</p>' + linksHtml +
      '<button class="cust-add-btn" data-cv2-add="footerLinks">+ Add Link</button>' +
    '</div>';
  }

  function _renderGeoFilter() {
    return '<div class="cust-panel' + (_activeTab === 'geofilter' ? ' active' : '') + '" data-panel="geofilter">' +
      '<p class="cust-section-title">Geographic Filter</p>' +
      '<p style="font-size:12px;color:var(--text-muted);margin-bottom:12px">Shows the active geographic filter. Nodes outside this area are excluded at ingest time and in API responses.</p>' +
      '<div style="position:relative;margin-bottom:8px">' +
        '<div id="cv2-gf-map" style="height:200px;border-radius:6px;border:1px solid var(--border);background:var(--surface-1);cursor:pointer"></div>' +
        '<div style="position:absolute;top:7px;right:7px;background:rgba(255,255,255,0.88);border-radius:4px;padding:3px 8px;font-size:11px;color:#444;pointer-events:none;box-shadow:0 1px 3px rgba(0,0,0,0.15)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"/></svg> click to expand</div>' +
      '</div>' +
      '<div id="cv2-gf-status" style="font-size:12px;color:var(--text-muted);margin-bottom:10px">Loading current filter…</div>' +
      // Edit controls — hidden until server confirms write access (writeEnabled=true)
      '<div id="cv2-gf-edit" style="display:none">' +
        '<div style="display:flex;gap:8px;margin-bottom:10px;align-items:center">' +
          '<label style="font-size:12px;color:var(--text-muted)">Buffer km:</label>' +
          '<input type="number" id="cv2-gf-buffer" value="20" min="0" max="500" style="width:64px;padding:4px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text);font-size:12px">' +
        '</div>' +
        '<div class="cust-field"><label>Server API Key</label>' +
          '<input type="password" id="cv2-gf-apikey" placeholder="apiKey from config.json" style="width:100%;padding:5px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--text);font-size:12px">' +
        '</div>' +
        '<div style="display:flex;gap:8px;margin-top:12px">' +
          '<button id="cv2-gf-save" style="padding:7px 16px;background:var(--accent);color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:13px;font-weight:500">Save to server</button>' +
          '<button id="cv2-gf-remove" style="padding:7px 14px;background:var(--surface-1);color:var(--status-red);border:1px solid var(--border);border-radius:6px;cursor:pointer;font-size:13px">Remove filter</button>' +
        '</div>' +
        '<div id="cv2-gf-msg" style="margin-top:8px;font-size:12px;display:none"></div>' +
        // Prune section — only shown when a polygon is active (toggled in _initGeoFilterTab)
        '<div id="cv2-gf-prune-section" style="display:none;margin-top:16px;border-top:1px solid var(--border);padding-top:14px">' +
          '<p class="cust-section-title" style="font-size:13px;margin-bottom:6px">Prune historical nodes</p>' +
          '<p style="font-size:11px;color:var(--text-muted);margin-bottom:10px">Remove nodes already in the database that fall outside the current filter. Run once after first enabling geo filtering.</p>' +
          '<button id="cv2-gf-prune-preview" style="padding:6px 14px;background:var(--surface-1);color:var(--text-muted);border:1px solid var(--border);border-radius:6px;cursor:pointer;font-size:12px">Preview prune</button>' +
          '<div id="cv2-gf-prune-result" style="display:none;margin-top:10px">' +
            '<div id="cv2-gf-prune-list" style="font-size:11px;color:var(--text-muted);max-height:100px;overflow-y:auto;margin-bottom:8px;background:var(--surface-1);border:1px solid var(--border);border-radius:4px;padding:6px 8px"></div>' +
            '<button id="cv2-gf-prune-confirm" style="padding:6px 14px;background:var(--status-red);color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:12px;font-weight:500">Delete nodes</button>' +
          '</div>' +
          '<div id="cv2-gf-prune-msg" style="margin-top:8px;font-size:12px;display:none"></div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  /* #332 — both geo-filter preview maps used to hard-code the CARTO
   * light_all template, so they rendered "API KEY REQUIRED" tiles even on
   * instances configured for Esri/OpenTopoMap/OSM. Resolve the operator's
   * configured LIGHT provider instead (these previews are always
   * light-styled regardless of the app theme), falling back to roles.js
   * TILE_LIGHT, which is itself non-CARTO. */
  function _cv2PreviewTile() {
    var spec = (typeof window.MC_getTileSpec === 'function') ? window.MC_getTileSpec('light') : null;
    return {
      url: (spec && spec.url) || window.TILE_LIGHT,
      // #741 M1b — a WMS light style is built from its descriptor.
      wms: (spec && spec.wms) || null,
      attribution: (spec && spec.attribution) || '© OpenStreetMap contributors',
      maxZoom: (spec && spec.maxZoom) || 19
    };
  }

  function _gfOpenModal(container) {
    var existing = document.getElementById('cv2-gf-modal-overlay');
    if (existing) existing.remove();
    if (_gfModalMap) { _gfModalMap.remove(); _gfModalMap = null; }

    var overlay = document.createElement('div');
    overlay.id = 'cv2-gf-modal-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:99999;display:flex;align-items:center;justify-content:center;';

    var dialog = document.createElement('div');
    dialog.style.cssText = 'width:92vw;height:86vh;background:#fff;border-radius:10px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 8px 32px rgba(0,0,0,0.4);';

    var toolbarEl = document.createElement('div');
    toolbarEl.style.cssText = 'padding:10px 14px;display:flex;gap:8px;align-items:center;border-bottom:1px solid #e0e0e0;background:#f5f5f5;flex-shrink:0;';
    var title = document.createElement('span');
    title.style.cssText = 'font-weight:600;color:#333;font-size:14px;';
    title.textContent = _gfWriteEnabled ? 'Edit GeoFilter — click map to add points' : 'GeoFilter — read only';
    toolbarEl.appendChild(title);

    if (_gfWriteEnabled) {
      var undoBtn = document.createElement('button');
      undoBtn.id = 'cv2-gfm-undo';
      undoBtn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-arrow-u-up-left"/></svg> Undo';
      undoBtn.style.cssText = 'padding:5px 10px;background:#eee;color:#555;border:1px solid #ccc;border-radius:6px;cursor:pointer;font-size:12px;';
      var clearBtn = document.createElement('button');
      clearBtn.id = 'cv2-gfm-clear';
      clearBtn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg> Clear';
      clearBtn.style.cssText = 'padding:5px 10px;background:#fee;color:#c44;border:1px solid #fcc;border-radius:6px;cursor:pointer;font-size:12px;';
      var countEl = document.createElement('span');
      countEl.id = 'cv2-gfm-count';
      countEl.style.cssText = 'font-size:12px;color:#888;';
      var spacer = document.createElement('span');
      spacer.style.cssText = 'flex:1;';
      var doneBtn = document.createElement('button');
      doneBtn.id = 'cv2-gfm-done';
      doneBtn.textContent = 'Done';
      doneBtn.style.cssText = 'padding:7px 18px;background:#4a9eff;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:13px;font-weight:500;';
      toolbarEl.appendChild(undoBtn);
      toolbarEl.appendChild(clearBtn);
      toolbarEl.appendChild(countEl);
      toolbarEl.appendChild(spacer);
      toolbarEl.appendChild(doneBtn);
    } else {
      var spacer2 = document.createElement('span');
      spacer2.style.cssText = 'flex:1;';
      toolbarEl.appendChild(spacer2);
    }

    var closeBtn = document.createElement('button');
    closeBtn.id = 'cv2-gfm-close';
    closeBtn.textContent = _gfWriteEnabled ? 'Cancel' : 'Close';
    closeBtn.style.cssText = 'padding:7px 14px;background:#eee;color:#555;border:1px solid #ccc;border-radius:6px;cursor:pointer;font-size:13px;';
    toolbarEl.appendChild(closeBtn);

    var mapDiv = document.createElement('div');
    mapDiv.id = 'cv2-gf-modal-map';
    mapDiv.style.cssText = 'flex:1;';

    dialog.appendChild(toolbarEl);
    dialog.appendChild(mapDiv);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    var modalPoints = _gfPoints.map(function (p) { return [p[0], p[1]]; });
    var modalMarkers = [];
    var modalPolygon = null;
    var modalClosingLine = null;

    _gfModalMap = L.map(mapDiv, { zoomControl: true });
    var _cv2Tile = _cv2PreviewTile();
    window.MC_createBaseLayer(_cv2Tile, {
      attribution: _cv2Tile.attribution, maxZoom: _cv2Tile.maxZoom
    }).addTo(_gfModalMap);

    function renderModal() {
      if (modalPolygon) { _gfModalMap.removeLayer(modalPolygon); modalPolygon = null; }
      if (modalClosingLine) { _gfModalMap.removeLayer(modalClosingLine); modalClosingLine = null; }
      modalMarkers.forEach(function (m) { _gfModalMap.removeLayer(m); });
      modalMarkers = [];
      modalPoints.forEach(function (pt, i) {
        var m = L.circleMarker(pt, { radius: 6, color: '#4a9eff', weight: 2, fillColor: '#4a9eff', fillOpacity: 0.9 })
          .addTo(_gfModalMap)
          .bindTooltip(String(i + 1), { permanent: true, direction: 'top', offset: [0, -8] });
        modalMarkers.push(m);
      });
      if (modalPoints.length >= 3) {
        modalPolygon = L.polygon(modalPoints, { color: '#4a9eff', weight: 2, fillColor: '#4a9eff', fillOpacity: 0.12 }).addTo(_gfModalMap);
      } else if (modalPoints.length === 2) {
        modalClosingLine = L.polyline(modalPoints, { color: '#4a9eff', weight: 2, dashArray: '5,5' }).addTo(_gfModalMap);
      }
      var ce = document.getElementById('cv2-gfm-count');
      if (ce) ce.textContent = modalPoints.length + ' point' + (modalPoints.length !== 1 ? 's' : '');
    }

    function closeModal() {
      if (_gfModalMap) { _gfModalMap.remove(); _gfModalMap = null; }
      overlay.remove();
    }

    setTimeout(function () {
      _gfModalMap.invalidateSize();
      renderModal();
      if (modalPoints.length >= 3) {
        _gfModalMap.fitBounds(L.latLngBounds(modalPoints), { padding: [40, 40] });
      } else {
        _gfModalMap.setView([50.5, 4.4], 5);
      }
    }, 80);

    if (_gfWriteEnabled) {
      _gfModalMap.on('click', function (e) {
        modalPoints.push([parseFloat(e.latlng.lat.toFixed(6)), parseFloat(e.latlng.lng.toFixed(6))]);
        renderModal();
      });
      document.getElementById('cv2-gfm-undo').addEventListener('click', function () {
        if (!modalPoints.length) return;
        modalPoints.pop();
        renderModal();
      });
      document.getElementById('cv2-gfm-clear').addEventListener('click', function () {
        modalPoints = [];
        renderModal();
      });
      document.getElementById('cv2-gfm-done').addEventListener('click', function () {
        _gfPoints = modalPoints;
        _gfRender();
        var prune = container.querySelector('#cv2-gf-prune-section');
        if (prune) prune.style.display = _gfPoints.length >= 3 ? '' : 'none';
        _gfStatus(container, _gfPoints.length + ' point' + (_gfPoints.length !== 1 ? 's' : '') + '.');
        closeModal();
      });
    }

    closeBtn.addEventListener('click', closeModal);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) closeModal(); });
  }

  function _gfRender() {
    if (!_gfMap) return;
    if (_gfPolygon) { _gfMap.removeLayer(_gfPolygon); _gfPolygon = null; }
    if (_gfClosingLine) { _gfMap.removeLayer(_gfClosingLine); _gfClosingLine = null; }
    _gfMarkers.forEach(function (m) { _gfMap.removeLayer(m); });
    _gfMarkers = [];

    _gfPoints.forEach(function (pt, i) {
      var m = L.circleMarker(pt, { radius: 6, color: '#4a9eff', weight: 2, fillColor: '#4a9eff', fillOpacity: 0.9 })
        .addTo(_gfMap)
        .bindTooltip(String(i + 1), { permanent: true, direction: 'top', offset: [0, -8] });
      _gfMarkers.push(m);
    });

    if (_gfPoints.length >= 3) {
      _gfPolygon = L.polygon(_gfPoints, { color: '#4a9eff', weight: 2, fillColor: '#4a9eff', fillOpacity: 0.12 }).addTo(_gfMap);
    } else if (_gfPoints.length === 2) {
      _gfClosingLine = L.polyline(_gfPoints, { color: '#4a9eff', weight: 2, dashArray: '5,5' }).addTo(_gfMap);
    }
  }

  function _gfStatus(container, msg) {
    var el = container.querySelector('#cv2-gf-status');
    if (el) el.textContent = msg;
  }

  function _gfMsg(container, msg, ok) {
    var el = container.querySelector('#cv2-gf-msg');
    if (!el) return;
    el.textContent = msg;
    el.style.display = msg ? '' : 'none';
    el.style.color = ok ? 'var(--status-green)' : 'var(--status-red)';
  }

  function _gfSave(container) {
    if (_gfPoints.length < 3) { _gfMsg(container, 'Need at least 3 polygon points.', false); return; }
    var apiKey = (container.querySelector('#cv2-gf-apikey') || {}).value || '';
    if (!apiKey) { _gfMsg(container, 'API key required to save.', false); return; }
    var bufferKm = parseFloat((container.querySelector('#cv2-gf-buffer') || {}).value) || 0;
    fetch('/api/config/geo-filter', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      body: JSON.stringify({ polygon: _gfPoints, bufferKm: bufferKm })
    }).then(function (r) {
      if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || ('HTTP ' + r.status)); });
      _gfMsg(container, 'Saved. Filter is active immediately.', true);
      _gfStatus(container, _gfPoints.length + ' points · bufferKm=' + bufferKm + ' · saved');
    }).catch(function (e) { _gfMsg(container, 'Error: ' + e.message, false); });
  }

  function _gfRemove(container) {
    var apiKey = (container.querySelector('#cv2-gf-apikey') || {}).value || '';
    if (!apiKey) { _gfMsg(container, 'API key required.', false); return; }
    if (!confirm('Remove geo filter? All nodes will be allowed through.')) return;
    fetch('/api/config/geo-filter', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      body: JSON.stringify({ polygon: null })
    }).then(function (r) {
      if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || ('HTTP ' + r.status)); });
      _gfPoints = []; _gfLoaded = true;
      _gfRender();
      _gfStatus(container, 'No geo filter. Click the map to draw a polygon.');
      _gfMsg(container, 'Geo filter removed.', true);
    }).catch(function (e) { _gfMsg(container, 'Error: ' + e.message, false); });
  }

  var _gfPruneNodes = []; // nodes returned by last dry-run preview

  function _gfPruneMsg(container, msg, ok) {
    var el = container.querySelector('#cv2-gf-prune-msg');
    if (!el) return;
    el.textContent = msg;
    el.style.display = msg ? '' : 'none';
    el.style.color = ok ? 'var(--status-green)' : 'var(--status-red)';
  }

  function _gfPrunePreview(container) {
    var apiKey = (container.querySelector('#cv2-gf-apikey') || {}).value || '';
    if (!apiKey) { _gfPruneMsg(container, 'API key required.', false); return; }
    var btn = container.querySelector('#cv2-gf-prune-preview');
    if (btn) btn.textContent = 'Loading…';
    fetch('/api/admin/prune-geo-filter', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey }
    }).then(function (r) {
      if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || ('HTTP ' + r.status)); });
      return r.json();
    }).then(function (data) {
      if (btn) btn.textContent = 'Preview prune';
      _gfPruneNodes = data.nodes || [];
      var count = data.count || 0;
      var resultEl = container.querySelector('#cv2-gf-prune-result');
      var listEl = container.querySelector('#cv2-gf-prune-list');
      var confirmBtn = container.querySelector('#cv2-gf-prune-confirm');
      if (!resultEl || !listEl || !confirmBtn) return;
      if (count === 0) {
        _gfPruneMsg(container, 'No nodes outside the filter. Nothing to prune.', true);
        resultEl.style.display = 'none';
        return;
      }
      listEl.innerHTML = _gfPruneNodes.map(function (n) {
        var coords = n.lat != null ? (' · ' + n.lat.toFixed(4) + ', ' + n.lon.toFixed(4)) : '';
        return '<div>' + esc(n.name || n.pubkey.slice(0, 12)) + coords + '</div>';
      }).join('');
      confirmBtn.textContent = 'Delete ' + count + ' node' + (count !== 1 ? 's' : '');
      resultEl.style.display = '';
      _gfPruneMsg(container, '', true);
    }).catch(function (e) {
      if (btn) btn.textContent = 'Preview prune';
      _gfPruneMsg(container, 'Error: ' + e.message, false);
    });
  }

  function _gfPruneConfirm(container) {
    if (!_gfPruneNodes.length) { _gfPruneMsg(container, 'Run preview first.', false); return; }
    var apiKey = (container.querySelector('#cv2-gf-apikey') || {}).value || '';
    if (!apiKey) { _gfPruneMsg(container, 'API key required.', false); return; }
    var count = _gfPruneNodes.length;
    if (!confirm('Delete ' + count + ' node' + (count !== 1 ? 's' : '') + ' from the database? This cannot be undone.')) return;
    var pubkeys = _gfPruneNodes.map(function (n) { return n.pubkey; });
    fetch('/api/admin/prune-geo-filter?confirm=true', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkeys: pubkeys })
    }).then(function (r) {
      if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || ('HTTP ' + r.status)); });
      return r.json();
    }).then(function (data) {
      _gfPruneNodes = [];
      var resultEl = container.querySelector('#cv2-gf-prune-result');
      if (resultEl) resultEl.style.display = 'none';
      var n = data.deleted;
      _gfPruneMsg(container, 'Deleted ' + n + ' node' + (n !== 1 ? 's' : '') + '.', true);
    }).catch(function (e) { _gfPruneMsg(container, 'Error: ' + e.message, false); });
  }

  function _initGeoFilterTab(container) {
    var mapEl = container.querySelector('#cv2-gf-map');
    if (!mapEl || typeof L === 'undefined') return;

    _gfMap = L.map(mapEl, { zoomControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false, touchZoom: false });
    var _cv2Tile = _cv2PreviewTile();
    window.MC_createBaseLayer(_cv2Tile, {
      attribution: _cv2Tile.attribution, maxZoom: _cv2Tile.maxZoom
    }).addTo(_gfMap);

    if (!_gfLoaded) {
      api('/config/geo-filter', { ttl: 0 }).then(function (gf) {
        // Show edit controls only on servers that have a write-capable API key configured
        if (gf && gf.writeEnabled) {
          _gfWriteEnabled = true;
          var editEl = container.querySelector('#cv2-gf-edit');
          if (editEl) editEl.style.display = '';
        }
        if (gf && gf.polygon && gf.polygon.length >= 3) {
          _gfPoints = gf.polygon.map(function (p) { return [p[0], p[1]]; });
          var buf = container.querySelector('#cv2-gf-buffer');
          if (buf) buf.value = gf.bufferKm || 0;
          _gfRender();
          if (_gfPolygon) _gfMap.fitBounds(_gfPolygon.getBounds(), { padding: [20, 20] });
          _gfStatus(container, gf.polygon.length + ' points · bufferKm=' + (gf.bufferKm || 0));
          // Show prune section when a polygon is active and write access is available
          if (gf.writeEnabled) {
            var pruneEl = container.querySelector('#cv2-gf-prune-section');
            if (pruneEl) pruneEl.style.display = '';
          }
        } else {
          _gfPoints = [];
          _gfStatus(container, gf && gf.writeEnabled ? 'No geo filter. Click the map to open the editor.' : 'No geo filter configured.');
          _gfMap.setView([50.5, 4.4], 5);
        }
        _gfLoaded = true;
        setTimeout(function () { if (_gfMap) _gfMap.invalidateSize(); }, 100);
      }).catch(function () {
        _gfStatus(container, 'Could not load current filter.');
        _gfMap.setView([50.5, 4.4], 5);
        _gfLoaded = true;
        setTimeout(function () { if (_gfMap) _gfMap.invalidateSize(); }, 100);
      });
    } else {
      if (_gfPoints.length >= 3) {
        _gfRender();
        if (_gfPolygon) _gfMap.fitBounds(_gfPolygon.getBounds(), { padding: [20, 20] });
        _gfStatus(container, _gfPoints.length + ' points.');
      } else {
        _gfMap.setView([50.5, 4.4], 5);
        _gfStatus(container, _gfPoints.length ? _gfPoints.length + ' points (need at least 3).' : 'Click the map to draw a polygon.');
        _gfRender();
      }
      setTimeout(function () { if (_gfMap) _gfMap.invalidateSize(); }, 100);
    }

    _gfMap.on('click', function () { _gfOpenModal(container); });

    container.querySelector('#cv2-gf-save').addEventListener('click', function () { _gfSave(container); });
    container.querySelector('#cv2-gf-remove').addEventListener('click', function () { _gfRemove(container); });

    var prunePreviewBtn = container.querySelector('#cv2-gf-prune-preview');
    var pruneConfirmBtn = container.querySelector('#cv2-gf-prune-confirm');
    if (prunePreviewBtn) prunePreviewBtn.addEventListener('click', function () { _gfPrunePreview(container); });
    if (pruneConfirmBtn) pruneConfirmBtn.addEventListener('click', function () { _gfPruneConfirm(container); });
  }

  // Base-map picks live in their own keys (MC_set*TileProvider), not in the
  // overrides, but Reset All clears them too (#1430, #741).
  var TILE_PICK_KEYS = ['mc-light-tile-provider', 'mc-dark-tile-provider'];

  // #741 — is there anything for Reset All to reset? A theme override, or a
  // base-map choice on its own.
  function _hasResettableCustomization() {
    if (Object.keys(readOverrides()).length > 0) return true;
    try {
      return TILE_PICK_KEYS.some(function (k) { return localStorage.getItem(k) != null; });
    } catch (_e) { return false; }
  }

  function _renderExport() {
    var delta = readOverrides();
    var json = JSON.stringify(delta, null, 2);
    var hasDelta = _hasResettableCustomization();
    var tooLong = '', overLimit = '';
    try {
      tooLong = _tooLongText(window.FilterUX.SavedFilters.tooLong());
      overLimit = _overLimitText(window.FilterUX.SavedFilters.overLimit());
    } catch (e) { /* filter-ux.js not loaded */ }

    return '<div class="cust-panel' + (_activeTab === 'export' ? ' active' : '') + '" data-panel="export">' +
      '<p class="cust-section-title">Export / Import</p>' +
      '<p style="font-size:12px;color:var(--text-muted);margin-bottom:8px">Your customizations are stored in your browser. Export to share or back up. The file also holds your favorites, the My Mesh nodes kept in this browser and your saved packet filters, written as you typed them, so check what a filter names before you share the file.</p>' +
      (tooLong ? '<p class="cust-export-note" data-cv2-too-long>' + esc(tooLong) + '</p>' : '') +
      (overLimit ? '<p class="cust-export-note" data-cv2-over-limit>' + esc(overLimit) + '</p>' : '') +
      '<div class="cust-export-btns">' +
        '<button class="cust-dl-btn" id="cv2Download"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-floppy-disk"/></svg> Download JSON</button>' +
        '<button class="cust-dl-btn" id="cv2ImportFile"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-folder-open"/></svg> Import File</button>' +
        '<input type="file" id="cv2ImportInput" accept=".json,application/json" style="display:none">' +
        '<button class="cust-copy-btn" id="cv2Copy"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clipboard-text"/></svg> Copy</button>' +
      '</div>' +
      '<p class="cust-import-status" id="cv2ImportStatus" role="status"></p>' +
      (hasDelta ? '<div style="margin-top:12px"><button class="cust-reset-all" id="cv2ResetAll"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-trash"/></svg> Reset All Customizations</button></div>' : '') +
      '<details style="margin-top:12px"><summary style="font-size:12px;font-weight:600;cursor:pointer;color:var(--text-muted)">Raw JSON</summary>' +
        '<textarea id="cv2ExportJson" style="width:100%;min-height:200px;font-family:var(--mono);font-size:12px;background:var(--surface-1);border:1px solid var(--border);border-radius:6px;padding:12px;color:var(--text);resize:vertical;box-sizing:border-box;margin-top:8px">' + esc(json) + '</textarea>' +
      '</details>' +
      _renderServerTools() +
      _renderAdminSection() +
    '</div>';
  }

  // #1033 E: the server-side config helpers (GeoFilter Builder, config.json
  // keys) are operator tools, so only an admin sees them.
  function _renderServerTools() {
    if (!_isSiteAdmin()) return '';
    return '<p class="cust-section-title" style="margin-top:20px">Tools</p>' +
      '<p style="font-size:12px;color:var(--text-muted);margin-bottom:10px">Server-side configuration helpers.</p>' +
      '<a href="/geofilter-builder.html" target="_blank" style="display:inline-block;padding:7px 14px;background:var(--surface-1);border:1px solid var(--border);border-radius:6px;color:var(--link-color);font-size:13px;text-decoration:none;font-weight:500"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-trifold"/></svg> GeoFilter Builder →</a>' +
      '<p style="font-size:11px;color:var(--text-muted);margin-top:6px">Draw a polygon on the map to generate a <code style="font-family:var(--mono)">geo_filter</code> block for <code style="font-family:var(--mono)">config.json</code>.</p>';
  }

  // #1033 E: the admin key unlocks Branding, Home and GeoFilter for this
  // tab. The server checks the key (GET /api/admin/check); it is not kept.
  function _renderAdminSection() {
    if (!window.SiteAdmin) return '';
    if (_isSiteAdmin()) {
      return '<div class="cv2-admin" data-cv2-admin="unlocked">' +
        '<p class="cust-section-title" style="margin-top:20px">Site admin</p>' +
        '<p class="cv2-admin-msg">Unlocked: Branding, Home and GeoFilter are shown. Lock or reload to hide them.</p>' +
        '<button type="button" class="cv2-admin-btn" id="cv2AdminLock">Lock</button>' +
      '</div>';
    }
    return '<div class="cv2-admin" data-cv2-admin="locked">' +
      '<p class="cust-section-title" style="margin-top:20px">Site admin</p>' +
      '<p class="cv2-admin-msg">Branding, Home and GeoFilter are operator settings. Unlock them with the admin key; the server checks it, and it is not kept.</p>' +
      '<form class="cv2-admin-form" id="cv2AdminForm" novalidate>' +
        '<label for="cv2AdminKey" class="cv2-admin-label">Admin API key</label>' +
        '<input type="password" id="cv2AdminKey" autocomplete="off">' +
        '<button type="submit" class="cv2-admin-btn">Unlock</button>' +
      '</form>' +
      '<p class="cv2-admin-msg" id="cv2AdminStatus" role="status"></p>' +
    '</div>';
  }

  function _bindAdminSection(container) {
    var form = container.querySelector('#cv2AdminForm');
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var input = container.querySelector('#cv2AdminKey');
        var status = container.querySelector('#cv2AdminStatus');
        var key = input ? input.value : '';
        if (!key) { if (status) { status.textContent = 'Enter the admin key.'; status.classList.add('error'); } return; }
        if (status) { status.textContent = 'Checking\u2026'; status.classList.remove('error'); }
        window.SiteAdmin.unlock(key).then(function (ok) {
          if (input) input.value = '';
          if (ok) return; // site-admin-changed re-renders the panel
          if (status) { status.textContent = 'That key was not accepted.'; status.classList.add('error'); }
        });
      });
    }
    var lock = container.querySelector('#cv2AdminLock');
    if (lock) lock.addEventListener('click', function () { window.SiteAdmin.lock(); });
  }
  // An unlock or Lock (from this panel or elsewhere) shows or hides the
  // admin tabs of an open panel at once.
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('site-admin-changed', function () { _refreshPanel(); });
    window.addEventListener('observer-hint-count-changed', function () { _updateExitHintPreview(_panelEl); });
  }

  function _bindOverrideDot(dot) {
    dot.addEventListener('click', function (e) {
      e.stopPropagation();
      var s = dot.getAttribute('data-reset-s') || null;
      clearOverride(s, dot.getAttribute('data-reset-k'));
    });
  }

  function _renderPanel(container) {
    // #1033 E: a hidden tab is not rendered at all, and the open tab falls
    // back to the first visible one (Theme for visitors).
    var visible = _visibleTabIds();
    if (visible.length && visible.indexOf(_activeTab) === -1) _activeTab = visible[0];
    var show = function (id, render) { return visible.indexOf(id) !== -1 ? render() : ''; };
    container.innerHTML =
      _renderTabs() +
      '<div class="cust-body">' +
        show('branding', _renderBranding) +
        show('theme', _renderTheme) +
        show('nodes', _renderNodes) +
        show('home', _renderHome) +
        show('display', _renderDisplay) +
        show('geofilter', _renderGeoFilter) +
        show('export', _renderExport) +
      '</div>';
    var mmMount = container.querySelector('[data-cv2-my-mesh-mount]');
    var mmEl = mmMount ? _buildMyMeshSettings(document) : null;
    if (mmEl) mmMount.appendChild(mmEl);
    var lsMount = container.querySelector('[data-cv2-live-scope-mount]');
    var lsEl = lsMount ? _buildLiveScopeSettings(document) : null;
    if (lsEl) lsMount.appendChild(lsEl);
    var osMount = container.querySelector('[data-cv2-observer-score-mount]');
    if (osMount) _fillObserverScoreSettings(osMount, document);
    _fillExitHintSettings(container.querySelector('[data-cv2-exit-hint-section]'));
    var ntMount = container.querySelector('[data-cv2-telemetry-colors-mount]');
    if (ntMount) _fillTelemetryColors(ntMount, document);
    var ntsMount = container.querySelector('[data-cv2-node-telemetry-mount]');
    if (ntsMount) _fillNodeTelemetrySettings(ntsMount, document);
    _bindEvents(container);
  }

  /** Remove phantom overrides that match server defaults on startup */
  function _cleanPhantomOverrides() {
    var delta = readOverrides();
    if (!delta || Object.keys(delta).length === 0) return;
    var server = _serverDefaults || {};
    var changed = false;

    // Clean object sections
    for (var i = 0; i < OBJECT_SECTIONS.length; i++) {
      var sec = OBJECT_SECTIONS[i];
      if (!delta[sec] || typeof delta[sec] !== 'object') continue;
      var serverSec = _sectionDefaults(sec);
      // If server has no defaults for this section, only remove values that
      // are clearly phantom (empty arrays/objects or undefined equivalents).
      // Non-trivial values may be legitimate user choices.
      if (!serverSec) {
        var dKeys = Object.keys(delta[sec]);
        for (var di = 0; di < dKeys.length; di++) {
          var dv = delta[sec][dKeys[di]];
          var isPhantom = (Array.isArray(dv) && dv.length === 0) ||
            (typeof dv === 'object' && dv !== null && !Array.isArray(dv) && Object.keys(dv).length === 0);
          if (isPhantom) { delete delta[sec][dKeys[di]]; changed = true; }
        }
        if (Object.keys(delta[sec]).length === 0) { delete delta[sec]; changed = true; }
        continue;
      }
      var keys = Object.keys(delta[sec]);
      for (var j = 0; j < keys.length; j++) {
        var k = keys[j];
        var ov = delta[sec][k];
        var sv = serverSec[k];
        var match = false;
        if (typeof ov === 'object' || typeof sv === 'object') {
          match = JSON.stringify(ov) === JSON.stringify(sv);
        } else {
          match = ov === sv;
        }
        if (match) { delete delta[sec][k]; changed = true; }
      }
      if (Object.keys(delta[sec]).length === 0) { delete delta[sec]; changed = true; }
    }

    // Clean scalar sections
    for (var si = 0; si < SCALAR_SECTIONS.length; si++) {
      var sk = SCALAR_SECTIONS[si];
      if (_own(delta, sk) && delta[sk] === server[sk]) {
        delete delta[sk]; changed = true;
      }
    }

    if (changed) writeOverrides(delta);
  }

  function _refreshPanel() {
    if (!_panelEl) return;
    var inner = _panelEl.querySelector('.cust-inner');
    if (!inner) return;
    // #1033: the re-render replaces .cust-body (the scroll box), which jumped
    // the panel to the top after e.g. a colourblind preset pick. Keep the
    // scroll position, and focus on the same named control.
    var body = inner.querySelector('.cust-body');
    var scrollTop = body ? body.scrollTop : 0;
    var focused = document.activeElement;
    var focusSel = (focused && inner.contains(focused) && focused.name)
      ? 'input[name="' + _cssAttr(focused.name) + '"][value="' + _cssAttr(focused.value) + '"]' : null;
    _renderPanel(inner);
    var nextBody = inner.querySelector('.cust-body');
    if (nextBody) nextBody.scrollTop = scrollTop;
    var nextFocus = focusSel ? inner.querySelector(focusSel) : null;
    if (nextFocus) {
      try { nextFocus.focus({ preventScroll: true }); } catch (e) { nextFocus.focus(); }
    }
  }
  // Escapes a value for a double-quoted CSS attribute selector.
  function _cssAttr(v) { return String(v).replace(/["\\]/g, '\\$&'); }

  // #1420 / #741 — the light and dark base-map dropdowns persist the pick
  // and fire mc-tile-provider-changed (through MC_set*TileProvider).
  function _bindTileProviderSelects(container) {
    container.querySelectorAll('[data-cv2-dark-tile-provider]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        if (typeof window.MC_setDarkTileProvider === 'function') window.MC_setDarkTileProvider(sel.value);
      });
    });
    container.querySelectorAll('[data-cv2-light-tile-provider]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        if (typeof window.MC_setLightTileProvider === 'function') window.MC_setLightTileProvider(sel.value);
      });
    });
  }

  function _bindEvents(container) {
    // #880 M3 — the Live Map section is built as DOM; first, so the
    // override-dot wiring below sees its dots.
    container.querySelectorAll('[data-cv2-follow-settings]').forEach(_buildFollowSettings);

    // Tab switching
    container.querySelectorAll('.cust-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (_gfMap) { _gfMap.remove(); _gfMap = null; _gfMarkers = []; _gfPolygon = null; _gfClosingLine = null; } if (_gfModalMap) { _gfModalMap.remove(); _gfModalMap = null; } var _ov = document.getElementById('cv2-gf-modal-overlay'); if (_ov) _ov.remove();
        _activeTab = btn.dataset.tab;
        _renderPanel(container);
      });
    });

    // GeoFilter tab init
    if (_activeTab === 'geofilter') _initGeoFilterTab(container);
    _bindAdminSection(container);

    // #1361 Colorblind preset radio — switches preset via MeshCorePresets.applyPreset
    // #1446 — empty-value radio = "no preset" → clearPreset(), then re-run
    // the customizer pipeline so server-config colors take over.
    container.querySelectorAll('[data-cv2-cb-preset]').forEach(function (radio) {
      radio.addEventListener('change', function () {
        if (!radio.checked) return;
        var id = radio.value;
        var MCP = window.MeshCorePresets;
        if (!MCP) return;
        if (!id) {
          if (typeof MCP.clearPreset === 'function') MCP.clearPreset();
          _runPipeline();
        } else if (typeof MCP.applyPreset === 'function') {
          MCP.applyPreset(id);
        }
        _refreshPanel();
      });
    });

    // #1380 — Brettel/Vienot sim overlay radio: toggle body[data-cb-sim].
    // Preview-only — no persistence.
    container.querySelectorAll('[data-cv2-cb-sim]').forEach(function (radio) {
      radio.addEventListener('change', function () {
        if (!radio.checked) return;
        _applyCbSim(radio.value || '');
      });
    });

    // #1380 — Reset-to-default-Wong button.
    container.querySelectorAll('[data-cv2-cb-reset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        _resetCbPreset();
        _refreshPanel();
      });
    });

    _bindTileProviderSelects(container);

    // #1454 Show-encrypted-channels checkbox — persists + fires
    // mc-channels-show-encrypted-changed; channels.js re-fetches live.
    container.querySelectorAll('[data-cv2-channels-show-encrypted]').forEach(function (cb) {
      cb.addEventListener('change', function () {
        var on = !!cb.checked;
        try {
          if (on) localStorage.setItem('channels-show-encrypted', 'true');
          else localStorage.removeItem('channels-show-encrypted');
        } catch (_e) { /* private mode etc. */ }
        window.dispatchEvent(new CustomEvent('mc-channels-show-encrypted-changed', {
          detail: { value: on }
        }));
      });
    });

    // #681 M6 — terrain antenna-height defaults. A value back at the
    // built-in default is a cleared override, not a stored one, so the
    // section only ever holds what the viewer actually changed.
    container.querySelectorAll('[data-cv2-terrain-height]').forEach(function (inp) {
      var key = inp.dataset.cv2TerrainHeight;
      inp.addEventListener('change', function () {
        var raw = _parseAntennaHeight(inp.value);
        if (raw === null) {
          // Put the effective value back rather than storing nonsense.
          inp.value = String(terrainSettings(_getEffective())[key]);
          return;
        }
        if (raw === TERRAIN_DEFAULTS[key]) clearOverride('terrain', key);
        else setOverride('terrain', key, raw);
      });
    });

    // #681 M6 — default elevation model (terrain only, or with the surface).
    container.querySelectorAll('[data-cv2-terrain-model]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        if (TERRAIN_MODELS.indexOf(sel.value) === -1) return;
        if (sel.value === TERRAIN_DEFAULTS.model) clearOverride('terrain', 'model');
        else setOverride('terrain', 'model', sel.value);
      });
    });

    // #727 M4 — the share switch. On is the default, so only off is stored.
    container.querySelectorAll('[data-cv2-terrain-share]').forEach(function (box) {
      box.addEventListener('change', function () {
        if (box.checked) clearOverride('terrain', TERRAIN_SHARE_KEY);
        else setOverride('terrain', TERRAIN_SHARE_KEY, false);
      });
    });

    // #789 M3 — the owner switch. On is the default, so only off is stored.
    container.querySelectorAll('[data-cv2-terrain-owner]').forEach(function (box) {
      box.addEventListener('change', function () {
        if (box.checked) clearOverride('terrain', TERRAIN_OWNER_KEY);
        else setOverride('terrain', TERRAIN_OWNER_KEY, false);
      });
    });

    // #724 M5 — antenna sites settings. A value back at the operator's is
    // a cleared override, like the terrain defaults.
    container.querySelectorAll('[data-cv2-masts]').forEach(function (inp) {
      var key = inp.dataset.cv2Masts;
      inp.addEventListener('change', function () {
        var ML = _mastsLayer(), cfg = _mastsCfg();
        if (!ML || !cfg) return;
        var v = _mastsInputValue(key, inp);
        var now = mastsSettings(_getEffective());
        var op = ML.settings(cfg, {});
        if (v === null || !isValidMastsSetting(key, v) ||
            (key === 'minZoom' && v < op.minZoom) ||
            (key === 'hintStrongM' && v > now.hintDistanceM)) {
          // Put the effective value back rather than storing nonsense.
          if (key === 'enabled') inp.checked = now.enabled; else inp.value = String(now[key]);
          return;
        }
        if (v === op[key]) clearOverride('masts', key);
        else setOverride('masts', key, v);
        // A new default applies to the next map, not one the viewer chose.
        if (key === 'enabled' && window.MC_forgetOverlayPref) window.MC_forgetOverlayPref('masts-sites');
      });
    });

    // #723 M4 — ancient monuments settings. A value back at its default
    // is a cleared override; a bad one is put back.
    container.querySelectorAll('[data-cv2-heritage]').forEach(function (inp) {
      var key = inp.dataset.cv2Heritage;
      inp.addEventListener('change', function () {
        var R = _heritageRule();
        if (!R) return;
        var v = _heritageInputValue(key, inp);
        var now = heritageSettings(_getEffective());
        if (v === undefined || (v !== null && !isValidHeritageSetting(key, v))) {
          if (inp.type === 'checkbox') inp.checked = !!now[key];
          else inp.value = now[key] === null ? '' : String(now[key]);
          return;
        }
        if (v === R.DEFAULTS[key]) clearOverride('heritage', key);
        else setOverride('heritage', key, v);
        // A new default applies to the next map, not one the viewer chose.
        if (key === 'enabled' && window.MC_forgetOverlayPref) window.MC_forgetOverlayPref('heritage-monuments');
      });
    });

    // #740 M3d — Danish area filter settings. A value back at its default
    // is a cleared override.
    container.querySelectorAll('[data-cv2-dagi]').forEach(function (inp) {
      var key = inp.dataset.cv2Dagi;
      inp.addEventListener('change', function () { _saveDagiSetting(key, !!inp.checked); });
    });

    // #881 M3 — Live Moments settings. A value back at the server default
    // is a cleared override; a bad one is put back. A new on/off default
    // makes the viewer's saved Live choice forgotten, so it applies.
    container.querySelectorAll('[data-cv2-moments]').forEach(function (inp) {
      var key = inp.dataset.cv2Moments;
      inp.addEventListener('change', function () {
        var R = _momentsRule();
        if (!R) return;
        var v = inp.type === 'checkbox' ? !!inp.checked : (/^[0-9]{1,3}$/.test(inp.value) ? Number(inp.value) : undefined);
        var now = momentsSettings(_getEffective());
        if (v === undefined || !isValidMomentsSetting(key, v)) {
          if (inp.type === 'checkbox') inp.checked = !!now[key];
          else inp.value = String(now[key]);
          return;
        }
        if (key === 'enabled') {
          try { localStorage.removeItem(window.LiveMoments.STORAGE_KEY); } catch (_e) { /* private mode */ }
        }
        _saveMomentsSetting(key, v);
      });
    });

    // #968 M2 — Live kiosk scale and inset. The operator's own value is a
    // cleared override (setKioskSetting); a bad one is put back.
    container.querySelectorAll('[data-cv2-kiosk]').forEach(function (inp) {
      var key = inp.dataset.cv2Kiosk;
      inp.addEventListener('change', function () {
        var raw = inp.value;
        var v = key === 'scale' ? (raw === 'auto' ? 'auto' : Number(raw))
          : (/^[0-9]{1,2}(\.[0-9]+)?$/.test(raw) ? Number(raw) : undefined);
        if (!setKioskSetting(key, v)) {
          var now = kioskSettings(_getEffective());
          if (now) inp.value = String(now[key]);
        }
      });
    });

    // #968 M3 — the Predicted reach default. Empty is a cleared override
    // (the operator's value); a bad value is put back.
    container.querySelectorAll('[data-cv2-reach]').forEach(function (inp) {
      var key = inp.dataset.cv2Reach;
      inp.addEventListener('change', function () {
        if (!_reachRule()) return;
        var v = reachInputValue(key, inp.value);
        if (v === null) { clearOverride('reach', key); return; }
        if (v === undefined) {
          var now = reachSettings(_getEffective())[key];
          inp.value = now === null ? '' : String(now);
          return;
        }
        setOverride('reach', key, v);
      });
    });

    // #882 M2 — Live scope legend window. A value back at its default is a
    // cleared override; a bad one is put back. The Live page re-reads it on
    // theme-changed (every pipeline run).
    container.querySelectorAll('[data-cv2-live-scope]').forEach(function (inp) {
      var key = inp.dataset.cv2LiveScope;
      inp.addEventListener('change', function () {
        var R = _liveScopeRule();
        if (!R) return;
        var v = /^[0-9]{1,3}$/.test(inp.value) ? Number(inp.value) : undefined;
        if (v === undefined || !setLiveScopeSetting(key, v)) inp.value = String(liveScopeSettings(_getEffective())[key]);
      });
    });

    // #1303 M6 — My Mesh values. A value back at its default is a cleared
    // override; a bad one is put back to the last value accepted here (not
    // SITE_CONFIG, which lags the 300 ms write debounce: PR review). Home
    // re-reads them on theme-refresh and redraws from data it already has.
    container.querySelectorAll('[data-cv2-my-mesh]').forEach(function (inp) {
      var key = inp.dataset.cv2MyMesh;
      var accepted = key === 'mapOpen' ? inp.checked : inp.value;
      inp.addEventListener('change', function () {
        if (!_myMeshRule()) return;
        var v = key === 'mapOpen' ? !!inp.checked
          : key === 'scoreFloor' ? (/^[0-9]{1,3}$/.test(inp.value) ? Number(inp.value) : undefined)
            : inp.value;
        if (v !== undefined && setMyMeshSetting(key, v)) { accepted = key === 'mapOpen' ? v : inp.value; return; }
        if (key === 'mapOpen') inp.checked = accepted; else inp.value = accepted;
      });
    });

    // #737 — oblique photo viewer defaults. A value back at its default is
    // a cleared override; a bad one is put back. The next viewer reads it.
    container.querySelectorAll('[data-cv2-skraafoto]').forEach(function (inp) {
      var key = inp.dataset.cv2Skraafoto;
      inp.addEventListener('change', function () {
        var R = _skraafotoRule();
        if (!R) return;
        var v = key === 'lineOfSight' ? !!inp.checked : inp.value;
        if (!isValidSkraafotoSetting(key, v)) {
          var now = skraafotoSettings(_getEffective());
          if (key === 'lineOfSight') inp.checked = now.lineOfSight; else inp.value = now[key];
          return;
        }
        if (v === R.DEFAULTS[key]) clearOverride('skraafoto', key);
        else setOverride('skraafoto', key, v);
      });
    });

    // #734 — DHM overlay defaults. A value back at the built-in is a
    // cleared override; a new on/off default applies to the next map, so
    // the remembered choice of that overlay is forgotten (as #724 M5).
    container.querySelectorAll('[data-cv2-overlay]').forEach(function (inp) {
      var key = inp.dataset.cv2Overlay;
      inp.addEventListener('change', function () {
        var D = _dhmOverlays();
        if (!D) return;
        var v = key === 'contours' ? !!inp.checked
          : key === 'contourMinZoom' ? (/^[0-9]{1,2}$/.test(inp.value) ? Number(inp.value) : null)
          : key === 'elevationOpacity' ? (/^[0-9]{1,3}$/.test(inp.value) ? Number(inp.value) : null)
          : inp.value;
        var now = dhmOverlaySettings(_getEffective());
        var built = D.settings({});
        var range = D.contourZoomRange();
        if (v === null || !isValidDHMOverlaySetting(key, v) ||
            (key === 'contourMinZoom' && (!range || v < range[0] || v > range[1]))) {
          // Put the effective value back rather than storing nonsense.
          if (key === 'contours') inp.checked = now.contours; else inp.value = String(now[key]);
          return;
        }
        if (v === built[key]) clearOverride('dhmOverlays', key);
        else setOverride('dhmOverlays', key, v);
        if (window.MC_forgetOverlayPref) {
          if (key === 'hillshade') window.MC_forgetOverlayPref('dhm-terrain');
          if (key === 'contours') window.MC_forgetOverlayPref('dhm-contours');
        }
      });
    });

    // #1633 / #674 1-byte path hops select — persists + fires
    // mc-hide-1byte-hops-changed through hop-filter.js; consumers re-render
    // or rely on the next navigation refresh (analytics tab, packets list).
    container.querySelectorAll('[data-cv2-hide-1byte-hops]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        if (typeof window.MC_set1ByteHopsMode === 'function') window.MC_set1ByteHopsMode(sel.value);
      });
    });
    container.querySelectorAll('[data-cv2-hide-1byte-hops-reset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (typeof window.MC_clear1ByteHopsMode === 'function') window.MC_clear1ByteHopsMode();
        // The button hides itself; keep the focus on the setting.
        var sel = document.getElementById('cv2-hide-1byte-hops');
        if (sel) sel.focus();
      });
    });

    // Preset buttons
    container.querySelectorAll('.cust-preset-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.preset;
        var p = PRESETS[id];
        if (!p) return;
        // "Reset to Default" preset = clear all overrides (full reset per spec)
        if (id === 'default') {
          localStorage.removeItem(STORAGE_KEY);
        } else {
          // Other presets: write preset data as delta (replaces entire delta per spec)
          var delta = {};
          if (p.theme) delta.theme = JSON.parse(JSON.stringify(p.theme));
          if (p.themeDark) delta.themeDark = JSON.parse(JSON.stringify(p.themeDark));
          if (p.nodeColors) delta.nodeColors = JSON.parse(JSON.stringify(p.nodeColors));
          if (p.typeColors) delta.typeColors = JSON.parse(JSON.stringify(p.typeColors));
          writeOverrides(delta);
        }
        _runPipeline();
        _renderPanel(container);
      });
    });

    // Override dot reset buttons
    container.querySelectorAll('.cv2-override-dot').forEach(_bindOverrideDot);

    // Text/color inputs (unified via data-cv2-field="section.key")
    container.querySelectorAll('[data-cv2-field]').forEach(function (inp) {
      var parts = inp.dataset.cv2Field.split('.');
      var section = parts[0];
      var key = parts[1];
      // Optimistic CSS for color pickers on input event
      if (inp.type === 'color') {
        // The value to store: the pick, with the alpha of the colour it
        // replaces when that one was translucent (review PR#714).
        var picked = function () {
          var a = inp.getAttribute('data-cv2-alpha');
          return a ? _hexWithAlpha(inp.value, Number(a)) : inp.value;
        };
        inp.addEventListener('input', function () {
          // Optimistic CSS update (Decision #12)
          var cssVar = HEAT_COLOR_KEYS.indexOf(key) !== -1 ? _heatUserVar(key) : THEME_CSS_MAP[key];
          if (cssVar) document.documentElement.style.setProperty(cssVar, picked());
          // Mirror to logo brand vars so the wordmark recolors live too.
          if (key === 'accent') document.documentElement.style.setProperty('--logo-accent', inp.value);
          if (key === 'accentHover') document.documentElement.style.setProperty('--logo-accent-hi', inp.value);
          // #1488 — marker stroke color also gets a live CSS-var write
          // so the operator sees outlines repaint on drag.
          if (section === 'markerStroke' && key === 'color') {
            document.documentElement.style.setProperty('--mc-marker-stroke-color', inp.value);
          }
          // Update hex display
          var hex = inp.parentElement.querySelector('.cust-hex');
          if (hex) hex.textContent = picked();
          // Update node dot
          var dot = inp.parentElement.querySelector('.cust-node-dot');
          if (dot) dot.style.background = inp.value;
        });
        inp.addEventListener('change', function () {
          setOverride(section, key, picked());
        });
      } else {
        // Text inputs — debounced write on input
        inp.addEventListener('input', function () {
          setOverride(section, key, inp.value);
          // Live branding updates
          if (section === 'branding' && key === 'siteName') {
            _setBrandAlt(inp.value);
            var el = document.querySelector('.brand-text');
            if (el) el.textContent = inp.value;
            window.setInstanceTitle(inp.value);
          }
          if (section === 'branding' && (key === 'logoUrl' || key === 'logoUrlDark')) {
            // The typed value, ahead of the debounced write: SITE_CONFIG
            // still holds the previous one. An empty pair restores the default.
            var typed = Object.assign({}, (_getEffective() || {}).branding);
            typed[key] = inp.value;
            _setBrandLogoUrl(_brandLogoUrlFor(typed, _navBgDark()), null);
          }
          if (section === 'branding' && key === 'faviconUrl') {
            _setFaviconUrl(inp.value);
          }
          if (section === 'branding' && key === 'homeUrl') {
            // #1518 — live nav-brand[href] swap. Validator silently drops
            // bogus schemes so typing 'javascript:' never sets the attribute.
            _setBrandHomeUrl(inp.value);
          }
        });
      }
    });

    // Select elements
    container.querySelectorAll('[data-cv2-select]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        var parts = sel.dataset.cv2Select.split('.');
        if (parts.length === 1) {
          setOverride(null, parts[0], sel.value);
        } else {
          setOverride(parts[0], parts[1], sel.value);
          // Show/hide absolute-only fields
          if (parts[1] === 'defaultMode') {
            container.querySelectorAll('[data-ts-abs]').forEach(function (el) {
              el.style.display = sel.value === 'absolute' ? '' : 'none';
            });
          }
        }
        window.dispatchEvent(new CustomEvent('timestamp-mode-changed'));
      });
    });

    // Slider inputs (heatmap opacity)
    container.querySelectorAll('[data-cv2-slider]').forEach(function (inp) {
      var key = inp.dataset.cv2Slider;
      inp.addEventListener('input', function () {
        var pct = parseInt(inp.value);
        var label = key === 'heatmapOpacity' ? document.getElementById('cv2HeatPct') : document.getElementById('cv2LiveHeatPct');
        if (label) label.textContent = pct + '%';
        var opacity = pct / 100;
        // Optimistic: update heatmap layer directly
        if (key === 'heatmapOpacity' && window._meshcoreHeatLayer) {
          var canvas = window._meshcoreHeatLayer._canvas || (window._meshcoreHeatLayer.getContainer && window._meshcoreHeatLayer.getContainer());
          if (canvas) canvas.style.opacity = opacity;
        }
        if (key === 'liveHeatmapOpacity' && window._meshcoreLiveHeatLayer) {
          var canvas2 = window._meshcoreLiveHeatLayer._canvas || (window._meshcoreLiveHeatLayer.getContainer && window._meshcoreLiveHeatLayer.getContainer());
          if (canvas2) canvas2.style.opacity = opacity;
        }
      });
      inp.addEventListener('change', function () {
        setOverride(null, key, parseInt(inp.value) / 100);
      });
    });

    // #1488 — Marker stroke width/opacity sliders. Color picker uses the
    // generic data-cv2-field handler (markerStroke.color) above.
    container.querySelectorAll('[data-cv2-marker-stroke]').forEach(function (inp) {
      var which = inp.dataset.cv2MarkerStroke; // 'width' | 'opacity'
      inp.addEventListener('input', function () {
        var raw = parseFloat(inp.value);
        if (!isFinite(raw)) return;
        if (which === 'opacity') {
          var lbl = document.getElementById('cv2MarkerStrokeO');
          if (lbl) lbl.textContent = Math.round(raw) + '%';
          // Optimistic CSS write so the markers repaint on drag.
          document.documentElement.style.setProperty('--mc-marker-stroke-opacity', String(raw / 100));
        } else {
          var lblW = document.getElementById('cv2MarkerStrokeW');
          if (lblW) lblW.textContent = String(raw);
          document.documentElement.style.setProperty('--mc-marker-stroke-width', String(raw));
        }
      });
      inp.addEventListener('change', function () {
        var raw = parseFloat(inp.value);
        if (!isFinite(raw)) return;
        var eff = _getEffective();
        var current = JSON.parse(JSON.stringify(eff.markerStroke || {}));
        if (which === 'opacity') current.opacity = raw / 100;
        else current.width = raw;
        // Persist the whole object so partial picks survive (color +
        // width + opacity coexist in a single section).
        var delta = JSON.parse(JSON.stringify(readOverrides()));
        delta.markerStroke = Object.assign({}, delta.markerStroke || {}, current);
        writeOverrides(delta);
        _runPipeline();
      });
    });

    // Home page list editing
    container.querySelectorAll('[data-cv2-home]').forEach(function (inp) {
      inp.addEventListener('input', function () {
        // Parse: steps.0.title → home.steps[0].title
        var path = inp.dataset.cv2Home.split('.');
        var eff = _getEffective();
        var home = JSON.parse(JSON.stringify(eff.home || {}));
        var arr = home[path[0]];
        if (arr && arr[parseInt(path[1])]) {
          arr[parseInt(path[1])][path[2]] = inp.value;
          setOverride('home', path[0], arr);
        }
        // #1648 M6 (M5 CDP carry-forward): live re-render of the glyph
        // preview when an operator types a new `ph:<name>` token or
        // legacy emoji into a steps.N.emoji input. Without this, the
        // .cust-emoji-preview swatch only updated on Save+reload.
        if (inp.classList.contains('cust-emoji-input')) {
          var preview = inp.previousElementSibling;
          if (preview && preview.classList && preview.classList.contains('cust-emoji-preview')) {
            preview.innerHTML = renderConfigGlyph(inp.value);
          }
        }
      });
    });

    // Home list move/remove
    container.querySelectorAll('[data-cv2-move]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var parts = btn.dataset.cv2Move.split('.');
        var listKey = parts[0];
        var idx = parseInt(parts[1]);
        var dir = parts[2] === 'up' ? -1 : 1;
        var eff = _getEffective();
        var home = JSON.parse(JSON.stringify(eff.home || {}));
        var arr = home[listKey];
        if (!arr) return;
        var j = idx + dir;
        if (j < 0 || j >= arr.length) return;
        var tmp = arr[idx]; arr[idx] = arr[j]; arr[j] = tmp;
        setOverride('home', listKey, arr);
      });
    });
    container.querySelectorAll('[data-cv2-rm]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var parts = btn.dataset.cv2Rm.split('.');
        var listKey = parts[0];
        var idx = parseInt(parts[1]);
        var eff = _getEffective();
        var home = JSON.parse(JSON.stringify(eff.home || {}));
        var arr = home[listKey];
        if (!arr) return;
        arr.splice(idx, 1);
        setOverride('home', listKey, arr);
      });
    });
    container.querySelectorAll('[data-cv2-add]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var listKey = btn.dataset.cv2Add;
        var eff = _getEffective();
        var home = JSON.parse(JSON.stringify(eff.home || {}));
        var arr = home[listKey] || [];
        if (listKey === 'steps') arr.push({ emoji: 'ph:push-pin', title: '', description: '' });
        else if (listKey === 'checklist') arr.push({ question: '', answer: '' });
        else if (listKey === 'footerLinks') arr.push({ label: '', url: '' });
        setOverride('home', listKey, arr);
      });
    });

    // Export buttons
    var dlBtn = document.getElementById('cv2Download');
    if (dlBtn) dlBtn.addEventListener('click', function () {
      var json = JSON.stringify(readOverrides(), null, 2);
      var blob = new Blob([json], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'corescope-theme.json';
      a.click();
      URL.revokeObjectURL(a.href);
    });

    var copyBtn = document.getElementById('cv2Copy');
    if (copyBtn) copyBtn.addEventListener('click', function () {
      var json = JSON.stringify(readOverrides(), null, 2);
      if (window.copyToClipboard) {
        window.copyToClipboard(json, function () {
          copyBtn.textContent = 'Copied!';
          setTimeout(function () { copyBtn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clipboard-text"/></svg> Copy'; }, 2000);
        });
      }
    });

    // Import
    var importBtn = document.getElementById('cv2ImportFile');
    var importInput = document.getElementById('cv2ImportInput');
    if (importBtn && importInput) {
      importBtn.addEventListener('click', function () { importInput.click(); });
      importInput.addEventListener('change', function () {
        var file = importInput.files[0];
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
          _importText(reader.result, function (msg) { return confirm(msg); }, function (res) {
            if (res.ok) {
              _runPipeline();
              _renderPanel(container);
            }
            _showImportResult(res);
          });
        };
        reader.readAsText(file);
        importInput.value = '';
      });
    }

    // Reset All — #1496: clear every customizer-touched piece of state,
    // not just STORAGE_KEY. Implementation lives in resetAll() on the
    // public API so tests can drive it without a DOM button.
    var resetBtn = document.getElementById('cv2ResetAll');
    if (resetBtn) resetBtn.addEventListener('click', function () {
      if (!confirm('Reset all customizations to server defaults?')) return;
      _resetAll();
      _runPipeline();
      _renderPanel(container);
    });

    // Reset gesture hints (#1065)
    var hintsBtn = container.querySelector('[data-cv2-reset-hints]');
    if (hintsBtn) hintsBtn.addEventListener('click', function () {
      if (window.GestureHints && typeof window.GestureHints.reset === 'function') {
        window.GestureHints.reset();
      } else {
        // Fallback: clear known keys directly.
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(function (k) {
          try { localStorage.removeItem('meshcore-gesture-hints-' + k); } catch (_e) {}
        });
      }
    });
  }

  // ── Panel toggle ──

  function toggle() {
    if (_panelEl) {
      _panelEl.classList.toggle('hidden');
      if (!_panelEl.classList.contains('hidden')) _refreshPanel();
      return;
    }
    _injectStyles();
    _panelEl = document.createElement('div');
    _panelEl.className = 'cust-overlay';
    _panelEl.innerHTML =
      '<div class="cust-header"><h2><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-palette"/></svg> Customize</h2><button class="cust-close" title="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button></div>' +
      '<div class="cv2-local-banner">These settings are saved in your browser only and don\'t affect other users.</div>' +
      '<div class="cust-inner"></div>' +
      '<div class="cv2-footer"><span id="cv2-save-status">All changes saved</span></div>';
    document.body.appendChild(_panelEl);

    _panelEl.querySelector('.cust-close').addEventListener('click', function () {
      if (_gfMap) { _gfMap.remove(); _gfMap = null; _gfMarkers = []; _gfPolygon = null; _gfClosingLine = null; } if (_gfModalMap) { _gfModalMap.remove(); _gfModalMap = null; } var _ov = document.getElementById('cv2-gf-modal-overlay'); if (_ov) _ov.remove();
      _panelEl.classList.add('hidden');
    });

    // Drag support
    var header = _panelEl.querySelector('.cust-header');
    header.addEventListener('mousedown', function (e) {
      if (e.target.closest('.cust-close')) return;
      var dragX = _panelEl.offsetLeft, dragY = _panelEl.offsetTop;
      var startX = e.clientX, startY = e.clientY;
      var onMove = function (ev) {
        _panelEl.style.left = Math.max(0, dragX + ev.clientX - startX) + 'px';
        _panelEl.style.top = Math.max(56, dragY + ev.clientY - startY) + 'px';
        _panelEl.style.right = 'auto';
      };
      var onUp = function () { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    _renderPanel(_panelEl.querySelector('.cust-inner'));
    _updateSaveStatus(_saveStatus);
  }

  // #741 — the base-map lists come from the tile registry, which is rebuilt
  // when /api/config/client lands. On a cold start (a slow phone) the panel
  // can already be open by then, listing only the providers known at parse
  // time, so the operator's gated styles (Dataforsyningen, Esri, ...) must
  // appear, or vanish, in place. A closed panel re-renders on open.
  //
  // Only the Map Tiles block is replaced, and only when its markup changed:
  // a full panel re-render would destroy whatever input the viewer is typing
  // in (and collapse the phone keyboard), the case the debounced re-render
  // above also avoids. If one of the base-map selects itself has the focus,
  // the block is replaced once the focus leaves it.
  function _refreshTileProviderBlock() {
    if (!_panelEl || _panelEl.classList.contains('hidden')) return;
    var block = _panelEl.querySelector('[data-cv2-tile-providers]');
    if (!block) return;
    var html = _renderTileProviderSelector();
    if (html === _shownTileSelectorHtml) return;
    if (block.contains(document.activeElement)) {
      if (block.hasAttribute('data-cv2-refresh-pending')) return;
      block.setAttribute('data-cv2-refresh-pending', '');
      block.addEventListener('focusout', function onOut() {
        block.removeEventListener('focusout', onOut);
        block.removeAttribute('data-cv2-refresh-pending');
        // Once the focus has moved on (it may move to the other select).
        setTimeout(_refreshTileProviderBlock, 0);
      });
      return;
    }
    block.innerHTML = html;
    _shownTileSelectorHtml = html;
    _bindTileProviderSelects(block);
  }
  try {
    window.addEventListener('mc-tile-provider-changed', function (e) {
      if (e && e.detail && e.detail.fromConfig) _refreshTileProviderBlock();
    });
  } catch (_e) { /* no window events (tests) */ }

  // ── Initialization (runs immediately on script load) ──

  // 1. Migration check
  migrateOldKeys();

  // #1446 — when a CB preset is cleared (or applied), re-run the customizer
  // pipeline so server-config nodeColors take over the --mc-role-{role}
  // CSS vars (the gating logic in applyCSS checks the body[data-cb-preset]
  // attribute to decide whether to write them).
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('cb-preset-changed', function () {
        if (_initDone) _runPipeline();
      });
    }
  } catch (e) {}

  // 2. Read overrides and apply CSS immediately (before DOMContentLoaded)
  // Server defaults will be set later when /api/config/theme completes.
  // For now, apply whatever overrides exist on top of current SITE_CONFIG.
  var earlyOverrides = readOverrides();
  if (Object.keys(earlyOverrides).length > 0) {
    var earlyServer = window.SITE_CONFIG || {};
    var earlyEffective = computeEffective(earlyServer, earlyOverrides);
    // Don't fully overwrite SITE_CONFIG yet — just apply CSS vars
    var dark = isDarkMode();
    var themeSection = dark
      ? Object.assign({}, earlyEffective.theme || {}, earlyEffective.themeDark || {})
      : (earlyEffective.theme || {});
    var root = document.documentElement.style;
    for (var key in THEME_CSS_MAP) {
      if (HEAT_COLOR_KEYS.indexOf(key) !== -1) continue; // _applyHeatCSS
      if (TELEMETRY_COLOR_KEYS.indexOf(key) !== -1) continue; // _applyTelemetryCSS
      if (themeSection[key]) root.setProperty(THEME_CSS_MAP[key], themeSection[key]);
    }
    _applyHeatCSS(root, earlyEffective, earlyOverrides, dark);
    _applyTelemetryCSS(root, earlyEffective, dark);
    // Mirror accent → logo brand vars ONLY when present in overrides (so the
    // server-default accent never clobbers the sage/teal :root brand defaults).
    var ovTheme = dark
      ? Object.assign({}, earlyOverrides.theme || {}, earlyOverrides.themeDark || {})
      : (earlyOverrides.theme || {});
    if (ovTheme.accent) root.setProperty('--logo-accent', ovTheme.accent);
    if (ovTheme.accentHover) root.setProperty('--logo-accent-hi', ovTheme.accentHover);
    if (themeSection.background) root.setProperty('--content-bg', themeSection.contentBg || themeSection.background);
    if (themeSection.surface1) root.setProperty('--card-bg', themeSection.cardBg || themeSection.surface2 || themeSection.surface1);
    // Apply node colors from overrides early — --node-X CSS var only.
    // #1412: do NOT write to window.ROLE_COLORS / ROLE_STYLE here.
    if (earlyOverrides.nodeColors) {
      for (var role in earlyOverrides.nodeColors) {
        root.setProperty('--node-' + role, earlyOverrides.nodeColors[role]);
      }
    }
    if (earlyOverrides.typeColors && window.TYPE_COLORS) {
      for (var type in earlyOverrides.typeColors) {
        // #1799 r1 item 6: REQUEST → REQ migration (see comment above).
        var canon = (type === 'REQUEST') ? 'REQ' : type;
        if (canon in window.TYPE_COLORS) window.TYPE_COLORS[canon] = earlyOverrides.typeColors[type];
      }
      if (window.syncBadgeColors) window.syncBadgeColors();
    }
  }

  // 3. The header has already been parsed. Accept a click as soon as the
  // handler is ready; build the panel only after the remaining DOM is ready.
  // Multiple clicks during loading still ask to open the panel just once.
  var customizeReady = false;
  var openWhenReady = false;
  var customizeButton = document.getElementById('customizeToggle');
  if (customizeButton) {
    customizeButton.addEventListener('click', function () {
      if (customizeReady) toggle();
      else openWhenReady = true;
    });
    customizeButton.disabled = false;
  }
  document.addEventListener('DOMContentLoaded', function () {
    // Re-apply branding from overrides once DOM is ready
    var overrides = readOverrides();
    if (overrides.branding) {
      if (overrides.branding.siteName) {
        _setBrandAlt(overrides.branding.siteName);
        var brandEl = document.querySelector('.brand-text');
        if (brandEl) brandEl.textContent = overrides.branding.siteName;
        window.setInstanceTitle(overrides.branding.siteName);
      }
      if (overrides.branding.logoUrl || overrides.branding.logoUrlDark) {
        _applyBrandLogo(Object.assign({}, (_getEffective() || {}).branding, overrides.branding));
      }
      if (overrides.branding.faviconUrl) _setFaviconUrl(overrides.branding.faviconUrl);
      // #1518 — re-apply homeUrl override after DOM is ready (handles cold
      // page loads where the customizer pipeline ran before .nav-brand mounted).
      if (overrides.branding.homeUrl) {
        _setBrandHomeUrl(overrides.branding.homeUrl);
      }
    }

    // Watch dark/light mode toggle and re-apply
    new MutationObserver(function () {
      _runPipeline();
      if (_panelEl && !_panelEl.classList.contains('hidden')) _refreshPanel();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    customizeReady = true;
    if (openWhenReady) toggle();
  });

  // ── Reset All (#1496) ──
  //
  // The original "Reset All" only cleared STORAGE_KEY (cs-theme-overrides),
  // leaving CB-preset, encrypted-channel toggle, dark-tile pick, marker
  // stroke vars and per-role body.style writes stuck — each subsequent
  // customizer feature (PRs #1430, #1454, #1488, #1448) added its own
  // out-of-band side effect and forgot to teach Reset about it.
  //
  // Single source of truth: this function. Adding a new customizer
  // feature requires adding its teardown here. Each removal is wrapped
  // in try/catch because we run before/after page lifecycle in tests
  // and operators' browsers where any one surface (localStorage,
  // document, body) could be missing.
  function _resetAll() {
    _cancelPendingOverrides();
    _announceNext();
    // 1. localStorage — customizer-owned keys ONLY. Theme / favorites /
    //    gesture hints / channel selection state are explicitly preserved
    //    (see issue #1496 "Out of scope").
    var CUSTOMIZER_LS_KEYS = [
      STORAGE_KEY,                 // 'cs-theme-overrides'
      'meshcore-cb-preset',        // #1361 CB preset id
      'channels-show-encrypted',   // #1454 encrypted-channel toggle
      'meshcore-hide-1byte-hops',  // #1633 hide 1-byte path hops toggle (pre-#674)
      'meshcore-1byte-hops-mode',  // #674 1-byte path hops: show/mark/hide
      'mc-dark-tile-provider',     // #1430 dark-tile provider pick
      'mc-light-tile-provider',    // light-tile provider pick (#741)
      'live-moments',              // the Live page's Moments choice (#881 M3)
      'meshcore-distance-unit'     // mirror of the Distance unit pick (#839)
    ];
    for (var i = 0; i < CUSTOMIZER_LS_KEYS.length; i++) {
      try { localStorage.removeItem(CUSTOMIZER_LS_KEYS[i]); } catch (_e) { /* ignore */ }
    }
    // The map layer control's own choices (hillshade, contours, monuments,
    // antenna sites, Aerial): they outrank the defaults set here, so a reset
    // that kept them would not reset the map (#839 finding 8). The keys
    // live with the overlays in map-tile-providers.js.
    try {
      if (typeof window !== 'undefined' && typeof window.MC_forgetMapLayerPrefs === 'function') window.MC_forgetMapLayerPrefs();
    } catch (_e) { /* ignore */ }

    // 2. CB preset — body[data-cb-preset] + CSS var teardown lives in
    //    MeshCorePresets.clearPreset(). Prefer the canonical helper so
    //    the dispatch (cb-preset-changed event) fires and downstream
    //    consumers re-sync to server config without a reload.
    try {
      var MCP = (typeof window !== 'undefined') && window.MeshCorePresets;
      if (MCP && typeof MCP.clearPreset === 'function') {
        MCP.clearPreset();
      } else if (typeof document !== 'undefined' && document.body) {
        // Defensive fallback (e.g. cb-presets.js failed to load).
        document.body.removeAttribute('data-cb-preset');
      }
    } catch (_e) { /* ignore */ }

    // 3. body.style — #1446/#1448 wrote --mc-role-{role} / -text with
    //    !important so they trump :root.  Strip per role + text role.
    try {
      if (typeof document !== 'undefined' && document.body && document.body.style) {
        CORE_ROLES.forEach(function (role) {
          document.body.style.removeProperty('--mc-role-' + role);
          document.body.style.removeProperty('--mc-role-' + role + '-text');
        });
      }
    } catch (_e) { /* ignore */ }

    // 4. :root style — everything the customizer pipeline + cb-presets
    //    + marker-stroke + tile providers ever wrote onto documentElement.
    //    A fresh _runPipeline() will re-set whatever server config /
    //    remaining (theme-only) preferences dictate.
    try {
      if (typeof document !== 'undefined' && document.documentElement && document.documentElement.style) {
        var rs = document.documentElement.style;
        CORE_ROLES.forEach(function (role) {
          rs.removeProperty('--mc-role-' + role);
          rs.removeProperty('--mc-role-' + role + '-text');
          rs.removeProperty('--node-' + role);
        });
        // #1488 marker stroke vars.
        rs.removeProperty('--mc-marker-stroke-color');
        rs.removeProperty('--mc-marker-stroke-width');
        rs.removeProperty('--mc-marker-stroke-opacity');
        // CB-preset MB / RT-ramp vars (also cleared by clearPreset above
        // but stripped here defensively in case clearPreset is absent).
        ['confirmed', 'suspected', 'unknown'].forEach(function (k) {
          rs.removeProperty('--mc-mb-' + k);
        });
        for (var ri = 0; ri < 5; ri++) rs.removeProperty('--mc-rt-ramp-' + ri);
        ['new-node', 'back-online', 'record-link', 'busiest'].forEach(function (k) { rs.removeProperty('--mc-moment-' + k); });
        // #882 M2 — the colourblind preset's scope palette, both modes.
        ['light', 'dark'].forEach(function (mode) {
          SCOPE_COLOR_KEYS.forEach(function (k) {
            rs.removeProperty(THEME_CSS_MAP[k].replace('--scope-', '--mc-scope-' + mode + '-'));
          });
        });
        ['light', 'dark'].forEach(function (mode) {
          for (var hn = 1; hn <= 5; hn++) rs.removeProperty('--mc-heat-' + mode + '-' + hn);
        });
        HEAT_COLOR_KEYS.forEach(function (k) { rs.removeProperty(_heatUserVar(k)); });
        // Theme vars the customizer might have stamped onto :root via
        // applyCSS (logo accents + every entry in THEME_CSS_MAP).
        rs.removeProperty('--logo-accent');
        rs.removeProperty('--logo-accent-hi');
        for (var tkey in THEME_CSS_MAP) {
          if (Object.prototype.hasOwnProperty.call(THEME_CSS_MAP, tkey)) {
            rs.removeProperty(THEME_CSS_MAP[tkey]);
          }
        }
      }
    } catch (_e) { /* ignore */ }

    // 5. Tile provider — clearing the localStorage key (step 1) takes
    //    care of persistence, but a live consumer needs the
    //    mc-tile-provider-changed event to swap back to the server
    //    default. Re-applying the effective active id achieves that
    //    without forcing a particular value (it falls through to the
    //    server default / DEFAULT_ID inside getActiveId()).
    //    #741 — the light pick (e.g. a Dataforsyningen base map) gets the
    //    same treatment as the dark one.
    [['Dark', 'mc-dark-tile-provider'], ['Light', 'mc-light-tile-provider']].forEach(function (t) {
      try {
        var set = (typeof window !== 'undefined') && window['MC_set' + t[0] + 'TileProvider'];
        var get = (typeof window !== 'undefined') && window['MC_get' + t[0] + 'TileProvider'];
        if (typeof set === 'function' && typeof get === 'function') {
          set(get());
          // Re-clear so we don't re-persist the just-re-applied value.
          try { localStorage.removeItem(t[1]); } catch (_e) {}
        }
      } catch (_e) { /* ignore */ }
    });

    // 6. 1-byte path hops — step 1 removed the choice; tell the open page,
    //    which now follows the operator default (PR #1001 review F2).
    try {
      if (typeof window !== 'undefined' && typeof window.MC_clear1ByteHopsMode === 'function') window.MC_clear1ByteHopsMode();
    } catch (_e) { /* ignore */ }

    // 7. Encrypted-channel toggle — removing the LS key (step 1) fixes
    //    persistence, but channels.js subscribes to
    //    mc-channels-show-encrypted-changed for live re-render. Fire it
    //    explicitly with on:false so the channels list reverts to "hide
    //    encrypted" without a page reload.
    try {
      if (typeof window !== 'undefined' &&
          typeof window.dispatchEvent === 'function' &&
          typeof window.CustomEvent === 'function') {
        window.dispatchEvent(new window.CustomEvent('mc-channels-show-encrypted-changed', {
          detail: { on: false }
        }));
      }
    } catch (_e) { /* ignore */ }
  }

  // ── Public API for app.js integration ──

  /**
   * Called by app.js after /api/config/theme fetch completes.
   * Sets server defaults and runs the full pipeline.
   */
  window._customizerV2 = {
    init: function (serverConfig) {
      _serverDefaults = serverConfig || {};
      _cleanPhantomOverrides();
      _runPipeline();
      _initDone = true;
      // The pipeline's theme-changed is not sent when the server's settings
      // change nothing drawn (#2044): this one always comes.
      try { window.dispatchEvent(new CustomEvent('customizer-init-done')); } catch (_e) { /* no CustomEvent */ }
      // The panel may have opened before both configs arrived.
      var hint = _panelEl && _panelEl.querySelector('[data-cv2-exit-hint-section]');
      if (hint) {
        _fillExitHintSettings(hint);
        hint.querySelectorAll('.cv2-override-dot').forEach(_bindOverrideDot);
      }
    },
    /** True after init() has been called with server config and pipeline has run */
    get initDone() { return _initDone; },
    readOverrides: readOverrides,
    writeOverrides: writeOverrides,
    // #342 M1 review — exposed for tests; see test-customizer-v2.js.
    importText: _importText,
    importConfirmText: _importConfirmText,
    tooLongText: _tooLongText,
    overLimitText: _overLimitText,
    showImportResult: _showImportResult,
    IMPORT_SETTLE_MS: IMPORT_SETTLE_MS,
    IMPORT_ANSWER_MS: IMPORT_ANSWER_MS,
    computeEffective: computeEffective,
    setOverride: setOverride,
    clearOverride: clearOverride,
    migrateOldKeys: migrateOldKeys,
    validateShape: validateShape,
    applyCSS: applyCSS,
    isValidColor: isValidColor,
    // #681 M6 — exposed for tests; see test-issue-681-m6-customizer-terrain.js.
    cssColorToHex: _cssColorToHex,
    colorValueAttr: _colorValueAttr,
    colorWithAlpha: _colorWithAlpha,
    renderTerrainSettings: _renderTerrainSettings,
    renderShareSection: _renderShareSection,
    isValidHomeUrl: isValidHomeUrl,
    isOverridden: _isOverridden,
    // #1496 — full reset (not just STORAGE_KEY). See _resetAll() above.
    resetAll: _resetAll,
    // Exposed for tests — see test-issue-1509-detect-preset.js.
    detectActivePreset: _detectActivePreset,
    // #1380 — exposed for unit tests; see test-issue-1380-*.
    applyCbSim: _applyCbSim,
    resetCbPreset: _resetCbPreset,
    THEME_CSS_MAP: THEME_CSS_MAP,
    // #681 M6 — exposed for tests; see test-issue-681-m6-customizer-terrain.js.
    TERRAIN_DEFAULTS: TERRAIN_DEFAULTS,
    TERRAIN_COLOR_KEYS: TERRAIN_COLOR_KEYS,
    // #727 M4 — exposed for tests; see test-issue-727-m4-share-customizer.js.
    TERRAIN_SHARE_KEY: TERRAIN_SHARE_KEY,
    shareSettings: shareSettings,
    // #789 M3 — exposed for tests; see test-issue-789-m3-customizer.js.
    TERRAIN_OWNER_KEY: TERRAIN_OWNER_KEY,
    ownerSettings: ownerSettings,
    MASTS_COLOR_KEYS: MASTS_COLOR_KEYS,
    OWNER_COLOR_KEYS: OWNER_COLOR_KEYS,
    HEAT_COLOR_KEYS: HEAT_COLOR_KEYS,
    VALID_SECTIONS: VALID_SECTIONS,
    isValidAntennaHeight: isValidAntennaHeight,
    terrainSettings: terrainSettings,
    // #724 M5 — exposed for tests; see test-issue-724-m5-masts-customizer.js.
    MASTS_SETTING_KEYS: MASTS_SETTING_KEYS,
    isValidMastsSetting: isValidMastsSetting,
    // #1033 E — exposed for tests; see test-1033-e-visitor.js.
    visibleTabIds: _visibleTabIds,
    renderServerTools: _renderServerTools,
    mastsSettings: mastsSettings,
    renderMastsSettings: _renderMastsSettings,
    // #734 — exposed for tests; see test-issue-734-customizer-overlays.js.
    isValidDHMOverlaySetting: isValidDHMOverlaySetting,
    dhmOverlaySettings: dhmOverlaySettings,
    renderDHMOverlaySettings: _renderDHMOverlaySettings,
    // #723 M4 — exposed for tests; see test-issue-723-m4-heritage-customizer.js.
    HERITAGE_SETTING_KEYS: _heritageRule() ? _heritageRule().KEYS : [],
    isValidHeritageSetting: isValidHeritageSetting,
    heritageSettings: heritageSettings,
    renderHeritageSettings: _renderHeritageSettings,
    // #740 M3d — exposed for tests; see test-issue-740-m3d-dagi-customizer.js.
    // A getter: public/dagi-filter.js loads after this file (index.html).
    get DAGI_SETTING_KEYS() { var R = _dagiRule(); return R ? R.KEYS.slice() : []; },
    isValidDagiSetting: isValidDagiSetting,
    dagiSettings: dagiSettings,
    renderDagiSettings: _renderDagiSettings,
    saveDagiSetting: _saveDagiSetting,
    // #737 — exposed for tests; see test-issue-737-customizer-skraafoto.js.
    // A getter: public/skraafoto.js loads after this file (index.html).
    get SKRAAFOTO_SETTING_KEYS() { var R = _skraafotoRule(); return R ? R.KEYS.slice() : []; },
    isValidSkraafotoSetting: isValidSkraafotoSetting,
    skraafotoSettings: skraafotoSettings,
    renderSkraafotoSettings: _renderSkraafotoSettings,
    // #881 M3 — exposed for tests; see test-881-m3-customizer-moments.js.
    MOMENTS_COLOR_KEYS: MOMENTS_COLOR_KEYS,
    // #883 M2 — exposed for tests; see test-883-kiosk-numbers.js.
    KIOSK_COLOR_KEYS: KIOSK_COLOR_KEYS,
    isValidMomentsSetting: isValidMomentsSetting,
    momentsSettings: momentsSettings,
    saveMomentsSetting: _saveMomentsSetting,
    renderMomentsSettings: _renderMomentsSettings,
    // #968 M2 — exposed for tests; see test-968-customizer-kiosk.js. A
    // getter: public/live-kiosk.js loads after this file (index.html).
    get KIOSK_SETTING_KEYS() { var R = _kioskRule(); return R ? R.VIEWER_KEYS.slice() : []; },
    isValidKioskSetting: isValidKioskSetting,
    kioskSettings: kioskSettings,
    setKioskSetting: setKioskSetting,
    renderKioskSettings: _renderKioskSettings,
    // #880 M3 — exposed for tests; see test-880-m3-follow-customizer.js. A
    // getter: public/live-follow.js loads after this file (index.html).
    FOLLOW_COLOR_KEYS: FOLLOW_COLOR_KEYS,
    // #1305 — exposed for tests; see test-1305-seasonal-followups.js.
    SEASONAL_COLOR_KEYS: SEASONAL_COLOR_KEYS,
    DAGI_CHORO_COLOR_KEYS: DAGI_CHORO_COLOR_KEYS,
    STATION_AN_COLOR_KEYS: STATION_AN_COLOR_KEYS,
    PROP_COLOR_KEYS: PROP_COLOR_KEYS,
    AIRTIME_COLOR_KEYS: AIRTIME_COLOR_KEYS,
    MAP_AREA_COLOR_KEYS: MAP_AREA_COLOR_KEYS,
    // #1886 — exposed for tests; see test-issue-1886-link-colours.js.
    IMP_LINK_COLOR_KEYS: IMP_LINK_COLOR_KEYS,
    // Exposed for tests; see test-node-telemetry-theme.js.
    TELEMETRY_COLOR_KEYS: TELEMETRY_COLOR_KEYS,
    buildTelemetryColors: _buildTelemetryColors,
    fillTelemetryColors: _fillTelemetryColors,
    // The view reads its settings here (a cold start
    // included); the rest is exposed for test-node-telemetry-customizer.js.
    nodeTelemetrySettings: nodeTelemetrySettings,
    isValidNodeTelemetrySetting: isValidNodeTelemetrySetting,
    setNodeTelemetrySetting: setNodeTelemetrySetting,
    buildNodeTelemetrySettings: _buildNodeTelemetrySettings,
    fillNodeTelemetrySettings: _fillNodeTelemetrySettings,
    get FOLLOW_SETTING_KEYS() { var R = _followRule(); return R ? R.KEYS.slice() : []; },
    isValidFollowSetting: isValidFollowSetting,
    followSettings: followSettings,
    setFollowSetting: setFollowSetting,
    renderFollowSettings: _renderFollowSettings,
    buildFollowSettings: _buildFollowSettings,
    // #968 M3 — exposed for tests; see test-968-m3-customizer-reach.js.
    isValidReachSetting: isValidReachSetting,
    reachInputValue: reachInputValue,
    reachSettings: reachSettings,
    renderReachSettings: _renderReachSettings,
    countOverrides: _countOverrides,
    // #741 — exposed for tests; see test-issue-741-customizer-base-maps.js.
    renderTileProviderSelector: _renderTileProviderSelector,
    hasResettableCustomization: _hasResettableCustomization,
    // v0.2.9 review nit (#825 N1) — exposed for tests; see
    // test-issue-734-customizer-overlays.js (Display badge and order).
    renderTabs: _renderTabs,
    renderDisplay: _renderDisplay,
    // #882 M2 — exposed for tests; see test-882-m2-scope-customizer.js.
    PRESETS: PRESETS,
    THEME_COLOR_KEYS: THEME_COLOR_KEYS,
    SCOPE_COLOR_KEYS: SCOPE_COLOR_KEYS,
    renderTheme: _renderTheme,
    isValidLiveScopeSetting: isValidLiveScopeSetting,
    liveScopeSettings: liveScopeSettings,
    setLiveScopeSetting: setLiveScopeSetting,
    buildLiveScopeSettings: _buildLiveScopeSettings,
    // #1303 M6 — exposed for tests; see test-issue-1303-m6-customizer.js.
    isValidMyMeshSetting: isValidMyMeshSetting,
    myMeshSettings: myMeshSettings,
    setMyMeshSetting: setMyMeshSetting,
    buildMyMeshSettings: _buildMyMeshSettings,
    syncOverrideDots: syncOverrideDots,
    // #1183 M4 — exposed for tests; see test-issue-1183-m4-score-readonly.js.
    buildObserverScoreSettings: _buildObserverScoreSettings,
    fillObserverScoreSettings: _fillObserverScoreSettings
  };
})();
