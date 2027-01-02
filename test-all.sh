#!/bin/sh
# Run every unit test file, then print a summary.
#
# A failing file does not stop the run: every file runs, the failures are
# listed at the end, and the script exits 1 if any file failed.
# Only files that run with plain `node` and no server belong here. E2E files
# run in the Playwright step of .github/workflows/deploy.yml.
#
# Every file runs with scripts/unit-test-guard.js preloaded. A file whose
# async test loop waits on a promise that never settles would otherwise exit
# 0 by itself, with the test that hung and every test after it not run: the
# guard makes it fail (#2001). A file's own exit code is kept.
GUARD="$(pwd)/scripts/unit-test-guard.js"

passed=0
failed=0
failed_files=

run() {
  echo ""
  echo "── $1"
  if node --require "$GUARD" "$1"; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1))
    failed_files="$failed_files $1"
  fi
}

echo "═══════════════════════════════════════"
echo "  CoreScope — Test Suite"
echo "═══════════════════════════════════════"

# Unit tests (deterministic, fast)
echo ""
echo "── Unit Tests ──"
run test-packet-filter.js
run test-channel-data-names.js
run test-channel-picture.js
run test-channels-picture-1986.js
run test-channel-picture-details-2057.js
run test-2067-message-airtime.js
run test-node-relays.js
run test-link-margin.js
run test-observer-score-check.js
run test-issue-1397-m2-observer-score-data.js
run test-observer-relays.js
run test-layered-layout.js
run test-relay-graph.js
run test-issue-1686-observer-relays-retry.js
run test-packet-filter-ux.js
run test-issue-995-saved-menu-listener.js
run test-issue-121-clear-filters-selection.js
run test-clear-filters.js
run test-issue-147-packets-url-detail-params.js
run test-issue-1711-packets-load-status.js
run test-issue-1913-packets-held-live.js
run test-issue-96-hide-control.js
run test-issue-180-packets-detail-close.js
run test-aging.js
run test-issue-1065-gesture-hints-gates.js
run test-frontend-helpers.js
run test-node-badges.js
run test-badges-page.js
run test-firewall-badge-1817.js
run test-tools-header-1845.js
run test-node-top-card-1792.js
run test-issue-1740-bidi-marks.js
run test-issue-1751-direction-marks.js
run test-issue-1480-account-favorites.js
run test-342-favorites-sync.js
run test-1734-expected-errors.js
run test-deep-link-scroll.js
run test-health-status.js
run test-issue-902-observer-credit.js
run test-issue-918-observer-credit-parity.js
run test-bottom-nav-route-coverage.js
run test-app-api-inflight-cleanup-rejection.js
run test-app-api-bust-inflight-243.js
run test-nodes-advert-ws-bust-279.js
run test-issue-120-distance-building.js
run test-privacy-page.js
run test-issue-336-external-asset-pinning.js
run test-issue-628-vendor-gitattributes.js
run test-issue-442-instrumented-vendor-copy.js
run test-issue-715-og-denmark.js
run test-issue-739-og-outline.js
run test-nav-dynamic-link-lifecycle.js
run test-nav-first-load-fit.js
run test-nav-priority-scheduler.js
run test-nav-fit-late-width-1982.js
run test-nav-stats-throttle-491.js
run test-geo-filter.js
run test-fetch-all-nodes-pagination.js
run test-nodes-geo-scope-filter.js
run test-issue-996-role-pill-counts.js
run test-nodes-export.js
run test-nodes-export-wiring.js
run test-nodes-export-order.js
run test-nodes-export-narrow-wait.js
run test-my-repeaters-dashboard.js
run test-repeater-metric-scatter.js
run test-top-routes-overlay.js
run test-important-links-byte-filter.js
run test-issue-1976-often-start-number.js
run test-issue-1886-link-colours.js
run test-issue-807-hash-size-unknown.js
run test-url-state.js
run test-page-title-563.js
run test-node-adverts.js
run test-node-requests.js
run test-1548-requests-analytics.js
run test-2064-probable-receiver.js
run test-1805-airtime-tab.js
run test-issue-1968-share-words.js
run test-1765-request-name-share.js
run test-1726-request-stats-off.js
run test-1966-airtime-groups.js
run test-1977-airtime-route.js
run test-1977-message-cost.js
run test-1977-airtime-hours.js
run test-release-walk.js
run test-1645-automatic-senders.js
run test-recommended-adverts.js
run test-advert-interval-analytics.js
run test-heard-by.js
run test-issue-262-mymesh-observer.js
run test-issue-304-my-mesh-metrics.js
run test-issue-1303-attention.js
run test-issue-1303-card-sig.js
run test-issue-1303-view-state.js
run test-issue-1303-trends.js
run test-issue-1303-list.js
run test-issue-1303-api-post.js
run test-issue-1303-reach.js
run test-issue-1303-completeness.js
run test-issue-1303-m6-settings.js
run test-issue-1303-m6-customizer.js
run test-issue-254-affinity-debug-toggle.js
run test-issue-258-column-widths.js
run test-issue-259-nodes-esc-listener.js
run test-issue-282-pktesc-listener.js
run test-881-packets-init-race.js
run test-1578-packets-live-tie.js
run test-issue-1692-live-window.js
run test-issue-1547-row-observation.js
run test-issue-282-comment-guards.js
run test-issue-314-chscroll-listener.js
run test-issue-405-observers-listener-leak.js
run test-issue-322-comment-guards.js
run test-backup-sqlite-safety.js
run test-issue-372-broker-check.js
run test-issue-441-disable-mosquitto.js
run test-perf-go-runtime.js
run test-channel-psk-ux.js
run test-channel-sidebar-layout.js
run test-channel-row-menu.js
run test-channel-fluid-layout.js
run test-channel-modal-ux.js
run test-channel-decrypt-insecure-context.js
run test-channel-qr.js
run test-channel-qr-wiring.js
run test-channel-issue-1087.js
run test-issue-1326-channel-suggestions.js
run test-issue-1326-home-channels.js
run test-issue-1409-no-encrypted-flood.js
run test-analytics-channels-integration.js
run test-analytics-foreign-traffic-tab.js
run test-scope-audit.js
run test-1370-scope-audit-evidence.js
run test-issue-1045-message-hash-scope.js
run test-issue-1764-hygiene-view.js
run test-1455-scope-audit-background.js
run test-1469-scope-transport-background.js
run test-analytics-nodes-without-scope.js
run test-issue-560-role-breakdown.js
run test-analytics-table-ids-unique.js
run test-issue-1872-analytics-scroll-box.js
run test-analytics-relay-airtime-dumbbell.js
run test-2043-topology-reach.js
run test-analytics-1849.js
run test-live-vcr-mode-contrast.js
run test-observers-headings.js
run test-issue-1789-observer-firmware-cols.js
run test-issue-1648-m1-emoji-scan.js
run test-issue-1648-m2-emoji-scan.js
run test-issue-1648-m3-emoji-scan.js
run test-issue-1648-m6-final-sweep.js
run test-issue-1648-m6-lint-self.js
run test-issue-1883-redirect-history.js
run test-issue-1890-og-url.js
run test-issue-646-og-meta.js
run test-traces.js
run test-live-multibyte-filter.js
run test-live-heard-filter.js
run test-live-replay-pages.js
run test-own-packets.js
run test-own-packets-picker.js
run test-1033-live-feed-hold.js
run test-1033-e-visitor.js
run test-live-scope-color.js
run test-881-live-moments.js
run test-881-m3-customizer-moments.js
run test-882-m2-scope-customizer.js
run test-883-kiosk-params.js
run test-883-kiosk-tour.js
run test-883-kiosk-numbers.js
run test-883-kiosk-moments.js
run test-883-m3-kiosk.js
run test-968-kiosk-preset.js
run test-968-customizer-kiosk.js
run test-998-live-tv-mode.js
run test-1040-kiosk-area.js
run test-1040-kiosk-area-numbers.js
run test-1038-map-timemachine.js
run test-958-movable-moments.js
run test-969-operator-display-defaults.js
run test-live-follow.js
run test-live-overlay.js
run test-1969-leaflet-teardown.js
run test-live-seasonal.js
run test-1305-seasonal-followups.js
run test-880-m3-follow-customizer.js
run test-map-last-heard-options.js
run test-issue-124-rx-coverage-viewport.js
run test-rx-coverage-escape.js
run test-issue-125-live-toggles-wiring.js
run test-issue-2052-touch-target-css.js
run test-channel-proposals.js
run test-admin-key.js
run test-hardware.js
run test-antenna-claims.js
run test-1150-installations.js
run test-station-photos.js
run test-1304-photo-upload.js
run test-1304-photo-owner.js
run test-1304-photo-lightbox.js
run test-1304-photo-admin.js
run test-1145-owner-photo.js
run test-1127-owner-badge.js
run test-1306-station-card.js
run test-1306-owner-edit.js
run test-issue-1914-saved-line-scroll.js
run test-1306-completeness-meter.js
run test-1306-claim-stepper.js
run test-issue-1017-station-block.js
run test-issue-1146-m1-popup-photo.js
run test-issue-1017-m7-analytics-stations.js
run test-issue-1017-m7-customizer.js
run test-1018-account.js
run test-1018-companion-link.js
run test-1170-m2-companion-signin.js
run test-1018-m2a-links.js
run test-1617-account-rows.js
# #1340: an owner records that a new node replaces an old one
run test-1340-account-successions.js
run test-1762-account-page.js
run test-1129-companions.js
run test-companion-scout-account.js
run test-companion-scout-pages.js
run test-1170-passkeys.js
run test-1170-account-a11y.js
run test-1114-m3-owners-admin.js
run test-1018-m2b-oneclick.js
run test-1154-node-cli.js
run test-1154-verified-oneclick.js
run test-1018-m2d-station.js
run test-1114-m2-owners-tab.js
run test-1111-propagation-tab.js
run test-1111-lifted-badge.js
run test-1295-propagation-range.js
run test-1038-growth-tab.js
run test-1038-growth-area.js
run test-1038-growth-share.js
run test-issue-1781-digest-share.js
run test-1186-owner-name.js
run test-1114-m4-owners-trend.js
run test-1188-owners-layout.js
run test-packet-detail-channel-xss.js
run test-channels-name-escaping.js

# #1418 — route-view v2 (Tufte) coverage
run test-issue-1418-raw-hex-extraction.js
run test-issue-1418-edge-weights.js
run test-issue-1418-cb-preset-ramp.js
run test-issue-1418-spider-fan.js
run test-issue-1418-deeplink-hops-channels.js
run test-issue-165-hop-ambiguity-badge.js
run test-issue-165-hop-resolution-per-observer.js
run test-issue-1418-polish-review.js
run test-issue-532-route-hop-count.js
run test-issue-2134-route-fit-padding.js
run test-issue-1420-tile-providers.js
run test-issue-1614-tile-url-function.js
run test-issue-332-tile-provider-fallback.js
run test-issue-1575-offsite-stub.js
run test-issue-680-dhm-terrain.js
run test-issue-723-heritage-overlay.js
run test-issue-724-masts-layer.js
run test-issue-1033-map-legend.js
run test-issue-914-heat-gradient.js
run test-issue-929-route-overlays.js
run test-issue-724-masts-hint.js
run test-issue-724-m5-masts-customizer.js
run test-issue-872-masts-source-down.js
run test-issue-723-heritage-info.js
run test-issue-723-profile-warning.js
run test-issue-723-m4-heritage-customizer.js
run test-issue-740-m3d-dagi-customizer.js
run test-issue-681-profile-tool.js
run test-issue-681-m5-node-entry.js
run test-issue-920-node-action-chips.js
run test-issue-681-m6-customizer-terrain.js
run test-issue-790-profile-compact.js
run test-issue-721-move-endpoints.js
run test-issue-727-share-link.js
run test-issue-811-node-share-handoff.js
run test-issue-1770-short-link-card.js
run test-issue-812-packet-share-handoff.js
run test-issue-812-viewpath-share-handoff.js
run test-issue-1030-m1-area-share-handoff.js
run test-issue-1030-m1-share-customizer.js
run test-issue-1030-m3-area-share.js
run test-issue-1030-m1-docs.js
run test-issue-1033-d3-analytics-docs.js
run test-docs-stale-strings.js
run test-issue-811-m4-node-share.js
run test-issue-811-m4-share-customizer.js
run test-issue-811-m4-docs.js
run test-issue-812-m4-packet-share.js
run test-issue-812-m4-share-customizer.js
run test-issue-812-m4-docs.js
run test-issue-1018-owner-guide-docs.js
run test-issue-1197-m5-owner-guide-docs.js
run test-issue-1247-exit-node-docs.js
run test-issue-1397-score-margin-docs.js
run test-issue-1677-guide-docs.js
run test-issue-1033-map-guide-stale.js
run test-docs-links.js
run test-issue-727-m4-share-customizer.js
run test-issue-789-m3-customizer.js
run test-issue-781-profile-cursor.js
run test-issue-839-profile-ux.js
run test-issue-737-skraafoto-viewer.js
run test-issue-737-m3c-skraafoto-marks.js
run test-issue-737-customizer-skraafoto.js
run test-issue-839-card-skraafoto.js
run test-issue-390-legacy-tile-followups.js
run test-issue-728-esri-imagery.js
run test-issue-728-ortho-base.js
run test-issue-1123-sea-skip.js
run test-issue-728-dhm-tile-retry.js
run test-issue-728-ortho-followups.js
run test-packets-window-pinned.js
run test-tap-when-settled.js
run test-nav-open-helper.js
run test-nav-click-race-1861.js
run test-touch-swipe-helper.js
run test-map-phone-settle.js
run test-live-settle.js
run test-issue-733-dhm-credit.js
run test-issue-734-dhm-overlays.js
run test-issue-734-customizer-overlays.js
run test-issue-792-elevation-overlay.js
run test-issue-860-elevation-ramp.js
run test-issue-1124-elevation-raw.js
run test-issue-1124-elevation-range.js
run test-issue-738-foreign-fill-ui.js
run test-issue-941-predicted-reach.js
run test-issue-959-popup-actions.js
run test-issue-962-reach-env-loss.js
run test-issue-1017-m4-station-models.js
run test-968-m3-customizer-reach.js
run test-issue-1778-reach-calculate.js
run test-issue-1833-reach-simple.js
run test-issue-730-buildings-ui.js
run test-issue-752-inset-attribution.js
run test-issue-741-base-layer-factory.js
run test-skaermkort-settle.js
run test-issue-741-skaermkort.js
run test-issue-741-natur-friluft.js
run test-issue-1065-skaermkort-datafordeler.js
run test-issue-741-customizer-base-maps.js
run test-issue-839-map-chrome-fit.js
run test-issue-1269-popup-room-stack.js
run test-issue-1280-map-yield.js
run test-issue-839-map-polish.js
run test-issue-1273-vcr-chrome-room.js
run test-issue-1273-map-yield.js
run test-issue-845-layer-groups.js
run test-issue-859-layer-control.js
run test-issue-873-base-deep-link.js
run test-issue-764-no-osm-fallback.js
run test-issue-1438-marker-css-vars.js
run test-issue-1438-customizer-mcrole.js
run test-issue-1446-cb-preset-cascade.js
run test-issue-1380-cb-sim-overlay.js
run test-issue-1380-cb-reset-button.js
run test-issue-1450-logo-aspect.js
run test-issue-1454-channels-toggle.js
run test-issue-1456-score-labels.js

# #1461 mobile UX overhaul + #1470 node-detail tile helper (#1468 covered by E2E)
run test-issue-1461-mobile-page-actions.js
run test-issue-1470-node-tile-helper.js
run test-issue-1485-live-anim-z.js
run test-live-anims.js
run test-issue-1532-live-fullscreen.js
run test-issue-1833-legend-toggle-vcr-offset.js
run test-issue-875-legend-toggle-control.js
run test-naive-banner-tone.js
run test-issue-1473-reserved-prefixes.js
run test-issue-1473-prefix-generator.js
run test-issue-1789-prefix-place.js
run test-issue-1959-first-byte.js
run test-issue-1770-mobile-row-clamp.js
run test-issue-1849-trace-hashbytes.js
run test-issue-608-observation-route.js
run test-node-analytics-hop-chart.js
run test-issue-1319-snr-legend.js
run test-page-lifecycle-2248.js
run test-issue-562-battery-badge.js
run test-analytics-hop-depth-ui.js
run test-channels-ping-bot-reply.js
run test-channels-observed-path-hash-size.js
run test-channels-client-state-152.js
run test-packet-path-map.js
run test-area-nodes-map.js
run test-ping-scores.js
run test-observer-neighbors-report-badge.js
run test-observer-direct-neighbors-panel.js
run test-issue-633-observer-neighbors-ui.js
run test-analytics-areas-tab.js
run test-observer-neighbors-tool.js
run test-new-nodes-tool.js
run test-node-changes-tool.js
run test-issue-2129-figures.js
run test-network-digest-tool.js
run test-wire.js
run test-wire-sound.js
run test-real-stack-port-claim.js
run test-position-gaps-tool.js
run test-gps-sanity-tool.js
run test-estimated-positions-config.js
run test-map-scope-filter.js
run test-issue-117-ws-watchdog.js
run test-issue-937-ws-backoff.js
run test-issue-111-drawer-version.js
run test-issue-614-version-notice.js
run test-883-version-autoreload.js

# Previously run only by the JS unit step in deploy.yml (#174)
run test-packet-filter-time.js
run test-packets.js
run test-confidence-indicator.js
run test-issue-1340-neighbor-list.js
run test-1659-analytics-warmup.js
run test-analytics-tab-state-and-query.js
run test-analytics-subtab-deeplinks-205.js
run test-hash-stats-sort-226.js
run test-hash-stats-one-byte-1788.js
run test-analytics-sorting-236.js
run test-channels-merge-1498-unit.js
run test-issue-1518-home-url.js
run test-branding-hero-logo.js
run test-live-region-filter.js
run test-issue-416-region-quick-picks.js
run test-issue-1033-region-toggle.js
run test-issue-1136-observer-iata-map.js
run test-channel-issue-1101.js
run test-observer-iata-1188.js
run test-pull-to-reconnect-1091.js
run test-issue-1279-p2-code-filter.js
run test-area-filter.js
run test-scope-member-filter.js
run test-1055-live-dagi.js
run test-1055-m3-area-rule.js
run test-dagi-filter.js
run test-issue-2069-link-area.js
run test-issue-1039-home-area.js
run test-issue-1326-home-newcomer.js
run test-issue-1326-kommune-search.js
run test-issue-1491-home-first-screen.js
run test-issue-1499-hints-customizer.js
run test-issue-1865-swipe-tip.js
run test-issue-1889-row-swipe-tip.js
run test-analytics-dagi-areas.js
run test-analytics-dagi-areas-compare.js
run test-analytics-dagi-areas-cards.js
run test-issue-1829-relay-airtime.js
run test-issue-1916-partial-airtime-note.js
run test-analytics-dagi-links.js
run test-analytics-dagi-traffic.js
run test-issue-1037-dagi-power.js
run test-home-gap-card.js
run test-dagi-choropleth.js
run test-analytics-dagi-areas-map.js
run test-1002-m3-choropleth-customizer.js
run test-issue-1490-choropleth-perf-ratio.js
run test-1002-perf-helper-cleanup.js
run test-issue-740-m3b-dagi-packets-map.js
run test-issue-740-fit-area-links.js
run test-issue-740-m3c-dagi-analytics.js
run test-issue-1293-marker-shapes.js
run test-issue-1356-map-a11y.js
run test-issue-1360-pill-letter-count.js
run test-issue-1364-pill-no-clamp.js
run test-issue-1375-scope-stats-fetch.js
run test-issue-1361-cb-presets.js
run test-issue-1407-cb-preset-propagation.js
run test-issue-1265-pill-contrast.js
run test-issue-1412-customizer-no-override.js
run test-issue-1846-observers-width.js
run test-issue-1474-bottom-nav-reserve.js
run test-issue-1562-observers-summary.js
run test-issue-1122-observer-approx.js
run test-issue-1247-observer-role.js
run test-issue-1247-m3-observer-role-list.js
run test-exit-node-hint-1282.js
run test-issue-1182-observer-position.js
run test-issue-1221-position-map-link.js
run test-issue-1197-placement-list.js
run test-issue-1183-observer-score.js
run test-issue-1183-score-column.js
run test-issue-1183-m4-score-readonly.js
run test-issue-1243-observers-config-wait.js
run test-issue-1183-m3-score-detail.js
run test-issue-1122-observer-setting.js
run test-issue-1122-coverage-script-postnummer.js
run test-issue-1197-map-overlay.js
run test-issue-1197-estimate-neighbours.js
run test-issue-479-observer-airtime.js
run test-issue-497-observer-rx-airtime.js
run test-issue-1509-nav-active-bg.js
run test-issue-1509-detect-preset.js
run test-issue-353-path-hash-warn.js
run test-issue-480-no-scope.js
run test-live.js
run test-issue-912-live-1byte-hops.js
run test-issue-220-live-filter-readiness.js
run test-coverage-gate.js
run test-node-reach-coverage.js
run test-reach-rank.js
run test-node-reach-429-retry.js
run test-node-reach-map-destroy.js
run test-issue-1107-live-layout.js
run test-issue-1619-feed-detail-card-draggable.js
run test-xss-escape-sinks.js
run test-issue-368-minimarkdown-links.js
run test-issue-429-config-url-schemes.js
run test-issue-393-slowpath-doc-bound.js
run test-preflight-xss-gate.js
run test-issue-1648-m4-emoji-scan.js
run test-issue-1753-copy-url-slash.js
run test-issue-1668-m3-typography.js
run test-mqtt-status-panel.js
run test-issue-1697-mqtt-mobile-e2e.js
run test-warmup-banner.js
run test-warmup-banner-stale-pill-894.js
run test-issue-1633-hide-1byte-hops.js
run test-issue-673-map-hide-inferred.js
run test-issue-674-1byte-hop-modes.js
run test-issue-1668-m4-per-route.js
run test-a11y-axe-1668-selftest.js
run test-a11y-1716-rf-range-btn-active.js
run test-issue-1705-subpath-contrast.js
run test-a11y-axe-routes-coverage.js

# Green unit tests that no runner registered before (#174 inventory)
run test-1108-region-hide-nodes.js
run test-issue-531-region-url.js
run test-region-settle.js
run test-458-scope-name-case.js
run test-a11y-1715-dark-role-swatches.js
run test-analytics-distance-view-path.js
run test-analytics-wardriving-tab.js
run test-issue-1878-column-measure-holds-height.js
run test-issue-1878-lists-survive-refresh.js
run test-issue-1881-late-answer.js
run test-anl1-tooltip-render.js
run test-channel-color-picker.js
run test-channel-decrypt-ecb.js
run test-channel-decrypt-m345.js
run test-channel-live-decrypt-userprefix.js
run test-channel-live-decrypt.js
run test-color-picker-ux.js
run test-compare-flood-filter.js
run test-compare-overlap.js
run test-issue-122-compare-reference-many.js
run test-embed-mode-1369.js
run test-geofilter-draft.js
run test-hash-color.js
run test-issue-1166-first-seen-column.js
run test-issue-199-missing-node.js
run test-1340-node-replacement.js
run test-issue-740-node-place.js
run test-issue-1852-relay-totals.js
run test-issue-1189-composed-cell.js
run test-issue-1189-live-iata-badge.js
run test-issue-217-full-names.js
run test-issue-1415-packets-layout.js
run test-issue-1488-marker-stroke-vars.js
run test-issue-1496-reset-all-complete.js
run test-issue-1563-aggregate-and-inflight.js
run test-issue-1574-live-map-max-nodes.js
run test-issue-1606-pagination.js
run test-issue-2109-nodes-late-answers.js
run test-issue-2112-draw-tickets.js
run test-issue-1644-redesign.js
run test-table-focus.js
run test-issue-1594-sprite-symbols.js
run test-issue-1648-followup-phosphor-leaks.js
run test-issue-1648-m5-emoji-scan.js
run test-issue-1668-m2-contrast.js
run test-issue-1825-observer-node-cross-links.js
run test-issue-1836-crossnav-case-normalization.js
run test-issue-1843-node-qr-quiet-zone.js
run test-live-dt-cap-1524.js
run test-live-legend-helper.js
run test-node-reach-coverage-debounce.js
run test-observer-detail-view-path.js
run test-issue-1634-observer-recent-width.js
run test-observer-detail-ownership.js
run test-634-example-packet-link.js
run test-634-node-preview-metadata.js
run test-issue-1787-prefix-partners.js
run test-observer-naive-clock-1478.js
run test-path-inspector.js
run test-payload-labels-content.js
run test-payload-labels-namespace.js
run test-perf-anomaly.js
run test-perf-render-1258.js
run test-perf-ws-clients.js
run test-pull-to-reconnect.js
run test-rx-coverage-config-race.js
run test-slideover-1056-rowsel-strict.js
run test-map-clustering.js
run test-panel-corner.js
run test-customizer-v2.js

# Repaired orphans (#189)
run test-channel-colors.js
run test-channel-ux-followup.js
run test-channel-ux-round2.js
run test-drag-manager.js
run test-fluid-scaffolding.js
run test-hop-resolver-affinity.js
run test-issue-912-max-hop-dist.js
run test-issue-912-m2-1byte-operator-default.js
run test-issue-598-hop-path-inference.js
run test-issue-598-hop-path-detail.js
run test-issue-1470-card-bg-contrast.js
run test-issue-1646-compare-polish.js
run test-perf-disk-io-1120.js
run test-table-sort.js
run test-regions-map.js
run test-meshguide-sync.js
run test-1035-scope-guide.js
run test-1035-node-scope-check.js
run test-1035-meshguide-drift.js

# Gateway downlink (docs/specs/gateway-downlink.md): the browser's MeshCore
# crypto and packets, and the bench prototype built on them
run test-mesh-crypto.js
run test-mesh-remote.js
# the transport shared by Remote access and the admin console
run test-mesh-session.js
run test-gateway-proto.js
run test-gateway-proto-crypto.js
# the Remote access section on a repeater's node page
run test-node-remote.js
# its background telemetry graphs, and the admin's hide checkbox
run test-node-telemetry.js
# the picker of the owner's own route through repeaters
run test-own-route.js
run test-own-route-picker.js
# its map of the repeaters on the node page
run test-own-route-map.js
# the Telemetry view and the drawing it shares
run test-node-telemetry-view.js
# its four graph colours in Customize
run test-node-telemetry-theme.js
# its graphs a row, which graphs and opening range in Customize
run test-node-telemetry-customizer.js
# the admin console's key store and origin check
run test-admin-console-keystore.js
# its admin passkey, whose PRF the node keys are worked out from
run test-admin-console-passkey.js
# its node and key screen
run test-admin-console-enrol.js
# the console's access check with its stable key
run test-admin-console-session.js
# its screen, live feed and API helper
run test-admin-console-check.js
# its command box
run test-admin-console-cli.js
# its removal screen
run test-admin-console-remove.js
# moving a node to another admin passkey
run test-admin-console-move.js
# its settings rows and scope tools
run test-admin-console-settings.js
run test-admin-console-scopes.js
# its view kit for MeshView's data
run test-admin-console-data.js
# the chosen node's overview from MeshView's data
run test-admin-console-overview.js
run test-admin-console-neighbours.js
run test-admin-console-contrast.js
# The console's tabs and fixed command line.
run test-admin-console-tabs.js
# the account page's view of the console's reports per node
run test-account-adminkeys.js
# the account page's telemetry through the account's Scouts
run test-account-scouts.js
run test-telemetry-admin.js
# The operator's Scout updates section (updates through MeshView).
run test-gateway-update-admin.js
# A site admin's Update the Scout block on the node page, and the words
# and refresh it shares with the operator's section.
run test-node-scout-update.js

# test-all.sh self-test (#174)
run test-test-all.js
# the guard test-all.sh starts every file with (#2001)
run test-unit-test-guard.js
run test-ci-parallel-gates.js
run test-ci-shards.js
run test-api-ready-helper.js
run test-ci-go-shards.js
run test-ci-shard-rebalance.js
# E2E fixture age: the shift, the audit's suite finder, CI's prep script (#1614)
run test-fixture-age-audit.js
# No E2E seed gives two packets the same content: the server merges them at start (#1935)
run test-seed-content-twins.js
# No unit file gives an async test to a runner that does not wait (#2015)
run test-check-async-tests-awaited.js
run scripts/check-async-tests-awaited.js

echo ""
echo "═══════════════════════════════════════"
echo "  $passed passed, $failed failed ($((passed + failed)) files)"
if [ "$failed" -gt 0 ]; then
  echo "  Failed:"
  for f in $failed_files; do
    echo "    $f"
  done
  echo "═══════════════════════════════════════"
  exit 1
fi
echo "  All tests passed"
echo "═══════════════════════════════════════"
