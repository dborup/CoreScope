package main

import (
	"encoding/json"
	"fmt"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/dhm"
	"github.com/meshcore-analyzer/regions"
)

// routeMeta holds metadata for a single API route.
type routeMeta struct {
	Summary     string      `json:"summary"`
	Description string      `json:"description,omitempty"`
	Tag         string      `json:"tag"`
	Auth        bool        `json:"auth,omitempty"`
	QueryParams []paramMeta `json:"queryParams,omitempty"`
	// Response, when non-nil, is the OpenAPI schema object for the 200
	// application/json response body. Routes without it fall back to the
	// generic {"type":"object"} placeholder. Use schemaRef(...) to point
	// at a named entry in components/schemas (see componentSchemas).
	Response map[string]interface{} `json:"-"`
	// Errors documents the non-200 status codes a route answers with, on top
	// of the 400/404/405 the whole API shares (see info.description). Bodies
	// default to the ApiError shape writeError produces (#266).
	Errors []routeError `json:"-"`
}

// routeError is one documented non-200 response of a route (#334).
type routeError struct {
	Status      string // HTTP status code, e.g. "413"
	Description string
	Schema      *openAPISchema
	Headers     map[string]openAPIHeader
}

type paramMeta struct {
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Required    bool     `json:"required,omitempty"`
	Type        string   `json:"type"`           // "string", "integer", "boolean"
	Enum        []string `json:"enum,omitempty"` // the only accepted values, if fixed
}

// dagiParamMetas documents the #740 DAGI params of an endpoint; what says
// what a code does there.
func dagiParamMetas(what string) []paramMeta {
	return []paramMeta{
		{Name: "kommune", Description: "DAGI kommunekode (e.g. 0751, GET /api/config/dagi). " + what, Type: "string"},
		{Name: "landsdel", Description: "DAGI landsdel id_lokalid (e.g. 218546), as kommune.", Type: "string"},
		{Name: "dkregion", Description: "DAGI regionskode (e.g. 1082), as kommune. Not region, the observer IATA filter.", Type: "string"},
		{Name: "postnr", Description: "Postnummer (e.g. 8000), as kommune; a node at sea matches none, and a street postcode selects its group.", Type: "string"},
	}
}

// routeDescriptions returns metadata for all known API routes.
// Key format: "METHOD /path/pattern"
// The answers every owner photo route (#1304) shares, and those of its
// writes.
const (
	ownerPhotoRoutes = " 403 while accounts or photos are off; 401 without a session; 404 for a node the account has no active link to, or a hidden node; 403 for a self-reported link (only a verified owner, any verified co-owner, manages photos)."
	ownerPhotoWrites = " Same-origin JSON only (403); charged to accounts.writesPerHour and accounts.writesPerHourPerAccount (429 with Retry-After). Returns 202 {requestId}: poll GET /api/antenna-claims/requests/{requestId}, which answers queued, then error with the reason, or 404 once applied; the ingestor checks the link, the session and the photo again. The public /station follows within its 30 s snapshot."
)

// prefixAPIRouteRules is what both /api/prefix/* routes share (#1808).
const prefixAPIRouteRules = "Repeaters count by the Prefix Tool's place rule (#1789, #1807): a repeater is in reach when it is within reach km of the place (great-circle distance), within two hops of the picked node in the published neighbour graph (near= only; ambiguous edges never count) or the picked node itself; one with no known distance that is not heard is not judged, and its prefixes are never called free. Every repeater counts, whatever the region filter or geo_filter: archived repeaters last seen within prefixApi.inactiveDays (default 30) too. A row that cannot be read as typed (a coordinate stored as text, for example) keeps its key, name and role: a repeater counts without a position (not judged, listed as such); when its role is not text either (a number in a column without a type), it blocks its prefixes like a repeater without a position and is counted, but is never listed, named or placed (a row that reads as typed has a text role, so a number there is a role other than repeater). When such a row's name cannot be read, it is handled as a hidden repeater. A key the last good archive read saw in the node list that is now in neither list moved after that read, as its row was then: it counts as that row archived (within inactiveDays), and an archive row of it in that read predates the move and is not used; a key that read has no row for is handled as a hidden repeater until the next good read. Hidden and blacklisted repeaters block their prefixes at every place alike (answered not_judged) and are never counted, listed, named or placed; a repeater the node list leaves out by geo_filter counts and blocks by distance but is never listed or placed either. First bytes 00 and FF are never suggested and never free (firmware keygen convention, #1473). There is no field for a private key: a near, key, prefix or keep value longer than 64 characters is refused (400 private_key_refused), and the access log writes only the route of /api/prefix/* (any other path under it as /api/prefix/REDACTED), without its query string. v is 1; fields are only ever added within v1, so ignore fields you do not know. Errors are {error, code}. Limits: prefixApi.perMinute per client address (default 60; not enforced behind an untrusted local proxy) and prefixApi.globalPerMinute for all callers together (default 1200); 429 with Retry-After. Served from memory: no packet scan and no database query per request, except one read of the archive of inactive nodes while there is no usable read of it (at most once per retry delay, 1 s doubling up to 30 s); the classification of a place is cached (1024 places). Another site's browser can read it only through corsAllowedOrigins."

func routeDescriptions() map[string]routeMeta {
	return map[string]routeMeta{
		// Config
		"GET /api/analytics/propagation": {Summary: "Long hops and tropospheric openings (#1111)", Description: "Long adjacent hops (>= rules.longHopKm, at most rules.maxKm) of flood packets, classified at ingest from every observation in the packet store and, after a restart, from the database by a background walk of the window (history; #1258): adjacent path hops and last hop -> observer only (no gap bridging), hop prefixes of at least 2 bytes, each end the only known key with that prefix among all nodes of any role, observers, blacklisted and hidden identities, and a positioned repeater or room. Edges are undirected (from has the smaller key). buckets are the UTC hours of the window, oldest first: uniquePackets counts transmissions with at least one long hop (by first_seen; hidden identities' too, as every count does), edges the distinct long edges heard that hour, persistentEdges how many of them are persistent now, maxKm the longest of those edges; edges and maxKm leave out hidden identities' edges. An edge seen on >= rules.persistentMinDays of the last rules.persistentWindowDays UTC days is persistent (likely a wrong position, a collision or a mobile node): listed in persistentEdges, never in topEdges. The suspect rule judges nodes over the same 14 days (#1225). A node is isolated in an hour in which it has a long edge where it is not the observer end, unless an adjacent relay neighbour (relay <-> relay in a path, never last hop -> observer) under rules.suspectNeighbourKm vouches for it that hour; a neighbour does not vouch when, in that hour, it has a long edge of its own (as the observer end too) to a node under rules.suspectNeighbourKm from one of the node's long-edge partners in that hour (partners on any of the node's long edges, as the observer end too): it hears the same far cluster and travels with the node (an onboard observer, sibling or room). A node isolated in at least rules.suspectMinHours of its long-edge hours as a non-observer end, and in at least rules.suspectShare of them, counted across all its long edges, is suspect, and so is each of its edges with one of those isolated hours; the observer end of an edge is never judged. Each node row names at most its 16 most recently heard neighbours; an hour whose neighbour was dropped from the row vouches. Hidden identities' edges count toward the judgement but are never listed. Suspect edges stay in topEdges and are also listed in suspectEdges. The three edge lists hold at most 50 each, after filtering by nodes and sorting by packets (default) or km. These options also apply to from/to ranges. The list selection does not affect buckets, openings, judgements or counts. medianSnr is the median SNR (1 dB) of last hop -> observer receptions only and null without one; snrSamples is their count. Do not rank by it. Edges with a hidden identity (#1023) at either end are never listed, only counted in withheldEdges. The regular distance analytics keep their 300 km cut. The edge map holds at most rules.edgeCap edges (least recently seen dropped first, counted in evictedEdges). Per hour, hubEdges (Yh) counts that hour's edges that are neither persistent nor hidden, after dropping every edge that touches one of the hour's rules.hubDrop highest-degree nodes (a node needs degree >= 2 to count; equal degrees go to the smaller key), so one mobile or misplaced node's star cannot lift an hour; an hour is lifted when uniquePackets >= rules.liftedMinPackets and hubEdges >= rules.liftedMinHubEdges. openings are the runs of lifted hours, merging runs separated by at most rules.openingGapHours unlifted hours, clipped to the window; their start/end can be sent back as from/to. Instead of hours, from and to (whole UTC hours, RFC3339, inclusive) select a range within the last rules.maxHours hours; the lists then hold only edges with an hour in the range, while persistent and suspect are still judged over the 14 days ending now. hours (default 168) is clamped to 1..rules.maxHours: the days the database keeps (retention.packetDays), at least 14 and at most 31 (packetDays 0, keep forever: 31). history tells how far the walk of those days got after a restart: while history.loading is true the index does not yet hold them all and the answer is not final. indexFrom is the oldest hour the index holds data for (null before any): when the database keeps less than 14 days, persistence cannot yet reach rules.persistentMinDays. judgement tells whether the suspect rule's judgement ran out of its fixed work budget: with truncatedEdges above 0 it did, and the nodes left were judged without the co-moving test (every neighbour present vouches). Served from memory, no database query.", Tag: "analytics", Response: schemaRef("PropagationResponse"),
			QueryParams: []paramMeta{
				{Name: "sort", Description: "List order: packets (default, also used for unknown values) ranks by packet count then distance; km ranks by distance then packet count. Both descend and break ties by endpoint public keys ascending. Does not affect longestLink.", Type: "string"},
				{Name: "nodes", Description: "Comma-separated full 64-hex public keys, case-insensitive. Uses the first 20 distinct valid keys; malformed values are ignored. Lists and longestLink consider only visible edges touching either selected endpoint, or all visible edges if no valid key remains.", Type: "string"},
				{Name: "hours", Description: "Window in UTC hours ending now (default 168, clamped to 1..rules.maxHours: retention.packetDays in hours, at least 336 and at most 744). Not together with from/to (400).", Type: "integer"},
				{Name: "from", Description: "First UTC hour of a range, RFC3339 whole hour (e.g. 2026-12-04T09:00:00Z), within the last rules.maxHours hours. Requires to; 400 otherwise.", Type: "string"},
				{Name: "to", Description: "Last UTC hour of the range, inclusive, RFC3339 whole hour, not before from and not in the future. Requires from; 400 otherwise.", Type: "string"},
			}},
		"GET /api/analytics/propagation/now": {Summary: "Lifted conditions now (#1111 M3)", Description: "Whether the last hour looks like a tropospheric opening, for the badge on the Map and Live pages. packets (X) counts the transmissions first seen in the window that were counted over at least one long edge that is neither persistent nor hidden; hubEdges (Yh) counts those edges, distinct, after dropping every edge that touches one of the window's thresholds.hubDrop highest-degree nodes (a node needs degree >= 2; equal degrees go to the smaller key), as in GET /api/analytics/propagation. Long, persistent and hidden mean the same as there. The window is the current thresholds.slotMinutes slot and the slots before it, windowMinutes in all (so it covers the last windowMinutes minus up to one slot). Only observations this process ingested live are counted, never the startup load, a background fill or the history walk. state is lifted when packets >= thresholds.minPackets and hubEdges >= thresholds.minHubEdges, else normal; it is unknown (and lifted false) until windowMinutes of live ingest are held after a start, after a live poll that could not be classified, or after a pause of thresholds.staleMinutes, while nothing was ingested for thresholds.staleMinutes, and while the history walk after a restart is still loading (history.loading of GET /api/analytics/propagation). The counts are given in every state. Cached for 60 seconds; served from memory, no database query. No node is named.", Tag: "analytics", Response: schemaRef("PropagationNowResponse")},

		"GET /api/config/cache":          {Summary: "Get cache configuration", Tag: "config"},
		"GET /api/config/client":         {Summary: "Client-visible operator configuration", Description: "growth.events, when present, lists the site media milestones in date order, with date (YYYY-MM-DD), label and optional HTTPS url. Includes estimatedPositions: {enabled: boolean, observers: boolean}, the effective server-startup policy for neighbor-derived position estimates. Missing server configuration defaults to enabled; explicit false suppresses these estimates in node detail, live and archived paths, and estimate-dependent analytics. observers is the switch for the #1122 postnummer placement of observers without a position alone (GET /api/observers positionSource \"postnummer\" and the wardriving observer coverage): the config key estimatedPositions.observers when set, otherwise the same value as enabled, so {enabled: false, observers: true} places observers and estimates nothing else. Reported GPS and independent IATA/name-match observer positioning are unchanged. Restart the server to change the policy. nodes (omitted unless nodes.recommendedAdverts.enabled) is {recommendedAdverts: {enabled, zeroHopIntervalMinutes, floodIntervalHours, floodIntervalMinHours, floodIntervalMaxHours, minObservations, tolerancePercent, sourceName, sourceUrl, zeroHopAllowOff?, zeroHopSourceName?, zeroHopSourceUrl?}}, the resolved recommended advert settings (#1076): floodIntervalMinHours-floodIntervalMaxHours is the recommended flood.advert.interval range in whole hours (#1130; min = max = floodIntervalHours in the single-value form, both 0 when flood adverts are recommended off) and floodIntervalHours its lower bound. zeroHopAllowOff (#1773, omitted unless true, never with zeroHopIntervalMinutes 0) means zero-hop adverts off are not in conflict either; zeroHopSourceName (omitted: the zero-hop line credits sourceName and sourceUrl) and zeroHopSourceUrl (omitted: no link) credit the zero-hop recommendation. observerScore (always present) is {weights: {reporting, position, packets, clock, neighbors}, packetGapMinutes, neighborsStaleHours, offlineCap}, the resolved weights and thresholds of the #1183 observer score the browser computes: whole numbers, the weights add up to 100, offlineCap is 0-100; the defaults 30/20/20/20/10, 60, 48 and 30 when config.json has no usable observerScore section. observerScoreSet (always present) is whether config.json has a usable observerScore section; false means observerScore is the defaults. dagi (#1039) is whether the DAGI endpoints answer: dagi.enabled (missing: on) and an embedded DAGI asset that loads; nodeBadges (#1780) is whether GET /api/analytics/node-badges answers: dagi and nodeBadges.enabled (missing: on); Home hides its Find your area block when it is false. channelPictures (#1986, always present) is channelPictures.enabled (missing: on): Channels lists GRP_DATA pictures and offers Show picture, loading its decoder on the first press; on false it shows picture texts as plain text and never loads the decoder. frameAirtimeMs (#2057, always present since #2067) is 256 whole milliseconds: entry n is the time on air of one transmission of an n-byte frame (0..255, the firmware's MAX_TRANS_UNIT) under analytics.loraPreset, by lora.TimeOnAir, the formula of the Airtime tab; Channels shows each message's \"airtime at least\" from it, relayHashCount and minFrameBytes (each entry at the lower edge of its whole millisecond), and a picture's airtime from airBytes when it has no relayHashCount. dagiGapLinks (#1034 M3, omitted unless dagi is true and dagi.gapLinks sets a link) is {observerGuideUrl?, hardwareUrl?}, the same links as GET /api/config/dagi's gapLinks; the Home recruiting card shows only with it, so Home never fetches /api/config/dagi for it. channelSuggestions (#1326 M4, omitted unless meshguideChatsPath is set) is true while meshguideChatsPath is set, even before its file loads; the Channels page then asks GET /api/known-channels for the meshguide rows and shows its suggestions only then, so with it absent the page makes no new request. linkMargin (#1397, always present) is {sf, snrThresholdDb}: the spreading factor the link margin assumes (analytics.loraPreset.sf, default 8, the same key as the airtime metric) and the firmware's SNR threshold for it in dB (snr_threshold in RadioLibWrappers.cpp: SF7 -7.5 to SF12 -20; null for SF6, which the firmware does not score). The packet view's margin is an observation's snr minus snrThresholdDb. automaticSenders (#1645, omitted while off) is true while automaticSenders.enabled is on, the same condition under which GET /api/analytics/automatic-senders answers; the Analytics tab Bots shows only with it, so no page asks that endpoint while it is off. gatewayTelemetry (omitted while off) is true while the gateway's background telemetry is on (gateway.enabled and gateway.telemetry.enabled); a repeater's page then asks GET /api/gateway/telemetry/{pubkey}. gatewayUpdates (omitted while off) is true while updates through MeshView are on (gateway.enabled and gateway.updates.enabled); a site admin's node page then asks GET /api/gateway/update/{observer}.", Tag: "config"},
		"GET /api/config/regions":        {Summary: "Get configured regions", Tag: "config"},
		"GET /api/config/regions/groups": {Summary: "Get configured region quick-pick groups", Tag: "config"},

		// Network growth (#1038 M1)
		"GET /api/analytics/growth": {Summary: "Network growth over time: the daily snapshot and first heard by month", Description: "#1038 M1. {scope, role?, from, to, available, lastSnapshot?, days: [{day, backfilled, roles: [{role, active, activeForeign, newHeard, newHeardForeign}]}], firstHeardByMonth: [{month, roles: [{role, domestic, foreign}]}]}. days is the ingestor's daily snapshot (network_daily), one entry per UTC day of [from, to] that has one, oldest first; a day without a snapshot is left out. Per role (repeater, companion, room, sensor, observer; every role listed, zero without a row): active is the identities heard that day (an own advert or a unique flood relay hop for nodes, a report for observers), newHeard those whose earliest first_seen over nodes and inactive_nodes is that day; the *Foreign fields are the identities outside Denmark: a position in no DAGI kommune and more than 0.5 km from one (an observer by its node's position; daily snapshots use embedded DAGI when available, first-heard totals use DAGI when enabled and available, otherwise foreign_advert applies, also for missing positions). backfilled marks a day the ingestor computed later than the run right after it closed: the first run's backfill and any day missed while the ingestor was down, counted from the retained packets with the directory (roles, positions, names) of the day it ran. available is false (days empty) until the ingestor has created the snapshot tables. firstHeardByMonth is every UTC month from the first to now's (zeros included, at most 120 months back) with the nodes first heard that month (earliest first_seen over nodes and inactive_nodes, so a returning node is not new again), per node role, domestic and foreign apart (the same geographic rule); observers are not in it. It is rebuilt with each new snapshot, so a node first heard this month appears once the next snapshot is written (or the visibility changes). Hidden identities (nodeBlacklist, observerBlacklist, hiddenNamePrefixes) are in no count. Cached until the next snapshot or a visibility change.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "scope", Description: "all (default), region:<regionskode> (e.g. region:1081) or area:<kommunekode> (e.g. area:0851). A node counts in the DAGI region and kommune of its position; region and area need DAGI on.", Type: "string"},
				{Name: "role", Description: "Only this role. Omitted: every role.", Type: "string", Enum: []string{"repeater", "companion", "room", "sensor", "observer"}},
				{Name: "from", Description: "First UTC day, YYYY-MM-DD. Default: 89 days before to.", Type: "string"},
				{Name: "to", Description: "Last UTC day, YYYY-MM-DD, inclusive. Default: yesterday (the newest day that can have a snapshot). At most 731 days from from.", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "An unknown scope, region or kommune code (or DAGI off with a region or area scope), an unknown role, a malformed date, from after to, or a range over 731 days."},
				{Status: "500", Description: "The database could not be read."},
			}},
		// #1038 M3: every area's first-heard counts in one answer.
		"GET /api/analytics/growth/areas": {Summary: "First heard by month per DAGI region and kommune, for one node role", Description: "#1038 M3. {role, available, regions: [{code, months: [{month, domestic, foreign}]}], areas: [...the same per kommune], unplaced: [{month, domestic, foreign}]}. One answer with every DAGI region and kommune (in code order, each listed even without a count), so the Growth tab's per-area table switches area with no request. An area's months are the UTC months with at least one node of the role first heard there, oldest first, at most 120 months back; a month without one is left out. The counts are firstHeardByMonth of GET /api/analytics/growth?scope=region:<code>|area:<code> for the role: the earliest first_seen over nodes and inactive_nodes, a node placed by its position with the DAGI lookup, domestic and foreign by the same geographic rule, hidden identities in no count. unplaced is the nodes of the role in no kommune (no usable position, or abroad). available is false when DAGI is off (no areas; every node unplaced). Cached per role until the next snapshot or a visibility change.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "role", Description: "The node role counted. Default: repeater.", Type: "string", Enum: []string{"repeater", "companion", "room", "sensor"}},
			},
			Errors: []routeError{
				{Status: "400", Description: "A role that is not a node role (observers have no first-heard count)."},
				{Status: "500", Description: "The database could not be read."},
			}},

		// DAGI (#740 M2)
		"GET /api/analytics/growth/timelapse.gif": {Summary: "Timelapse of network growth (animated 1080x1080 GIF)", Description: "The map time machine as an animated GIF for posts and newsletters (#1038 M6): one frame per UTC day, ISO week or month from the first node first heard by MeshView (with range, the step that holds the range's first day, when later; a node first heard before the first frame is active in it, never new) to today, 150 ms per frame, the last held for 3 s, looping. Each frame draws the outline of Denmark (every DAGI region) or of the scope's area, a dot per node active in the step (first heard by its end and last heard in or after it) in its role colour, the nodes first heard in the step larger and brighter, the step (\"17 Dec 2026\", \"Week 47 · Nov 2026\" or \"Nov 2026\") and \"N active · M new\" in the header, after the scope the choice (#1460: node types and period, e.g. \"Repeaters · 90 days\", or \"Last 104 days\" when cut; every type and the whole history add nothing), the article milestones of the validated growth.events (label only, no link) for 5 frames from the frame that holds their date (two at most; none outside the range or after today), the site name and \"first heard by MeshView\" in the footer. The nodes are those of GET /api/nodes/timeline: nodes and inactive_nodes, hidden identities (nodeBlacklist, the observer blacklist, hiddenNamePrefixes, hidden adverts) and nodes without a position left out; foreign nodes (outside every Danish kommune by more than 0.5 km, dagi.IsForeign) only with foreign=1. Only the nodes inside the map frame are drawn and counted, and the first frame is the step of the earliest of them, so with foreign=1 the counts can be lower than the time machine's (foreign nodes far from Denmark are left out; near the border they count). With role, only those node types are drawn and counted. Unlike the time machine, a node disappears in the first step it is silent in (no fading). Each frame carries its numbers as a 7-bit ASCII GIF comment: frame=<k> lo=<YYYY-MM-DD> hi=<YYYY-MM-DD> active=<N> new=<M>. Read-only. Query keys, each read only when given once: scope (all, region:<regionskode> or area:<kommunekode>, the growth endpoint's rule; a scope keeps the nodes the growth series place in it), step (day, week or month, default week), foreign (1 to include foreign nodes; the whole network only: with a scope it is read as off, the same GIF), role (#1460: a comma-separated list of repeater, companion, room, sensor; normalised to a fixed order, repeats and anything else such as observer dropped, none or all four no filter) and range (#1460: 30d, 90d, 1y or all, default all). Unknown or crafted values fall back to the defaults and unknown keys are ignored. Cached per scope, step, foreign, node types, range, milestones (dates and labels), UTC day and visibility (16 GIFs or 32 MiB, LRU), so a link renders once a day; a GIF not in the cache is charged to the per-client budget map.dhm.profile.rateLimitPerMin and drawn in a render slot of its own, one GIF at a time, apart from the share cards' slots (503 with Retry-After, the charge refunded, while another GIF renders or when a render runs past 60 s). Cache-Control public, max-age=600 (the share cards'); Content-Disposition names the file from the parsed values (network-growth[-<kind>-<code>][-<role>...][-<range>]-<step>[-foreign].gif). X-CoreScope-Card says hit, miss or refused. At most 104 frames (the newest). The size grows with the nodes drawn: about 0.9 MB at 3,000 nodes over 104 weeks, 0.8 MB over 104 days with foreign nodes and milestones, 3.7 MB at 30,000 over 104 weeks (measured on synthetic nodes); the 4 MiB budget is enforced at run time: a GIF that would pass it is a 500 in plain text, never a cut-off file, and is not cached. 404 unless share.growth.enabled. (#1038)", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "scope", Description: "all (default), region:<regionskode> or area:<kommunekode>; another value reads as all.", Type: "string"},
				{Name: "step", Description: "One frame per day, week (default) or month; another value reads as week.", Type: "string"},
				{Name: "foreign", Description: "1 to include foreign nodes; whole network only (read as off with a scope).", Type: "string"},
				{Name: "role", Description: "Comma-separated node types: repeater, companion, room, sensor. Default: all.", Type: "string"},
				{Name: "range", Description: "30d, 90d, 1y or all (default); another value reads as all.", Type: "string"},
			}},
		"GET /api/analytics/growth/{month}/card.png": {Summary: "Share card of a month of network growth (1200x630 PNG, the og:image of /p?growth=)", Description: "The link-preview card of one UTC month (YYYY-MM) of network growth (#1038 M4): the nodes first heard by MeshView that month by role (repeaters, companions, room servers, sensors when there are any), the nodes heard on the month's newest daily snapshot (left out when the month has none), and the new nodes per month of up to a year before it as bars, with the site name. The current month is drawn so far. Foreign nodes are not counted and hidden identities are in no count. The numbers are those of GET /api/analytics/growth, read-only. Query keys: scope (optional; all, region:<regionskode> or area:<kommunekode>, the growth endpoint's rule) and v, a cache-bust of at most 64 bytes that is accepted and ignored. A malformed month or scope is 400; a month before the history, after the current one or more than 120 months back, or an unknown scope code, is 404. Cards are cached (64 entries, 10 min) by the values they show; a cached card is not charged. A card not in the cache is charged to the per-client budget map.dhm.profile.rateLimitPerMin and drawn in the render slots shared with the other share cards. Cache-Control public, max-age=600. X-CoreScope-Card says hit, miss or refused. The card's theme is map.dhm.profile.card's. 404 unless share.growth.enabled. (#1038)", Tag: "analytics"},
		"GET /api/dagi/{layer}/{code}/card.png":      {Summary: "Share card of a DAGI area (1200x630 PNG, the og:image of /p?kommune=, /p?landsdel=, /p?dkregion=)", Description: "The link-preview card of one DAGI area (#1030 M2): the area filled and outlined over Danish land (DAGI) and the neighbouring land (Natural Earth, public domain), a Denmark locator inset, the area's name and kind, and its nodes as active / total for repeaters, companions, room servers and observers (an observation in the last 24 h), sensors only when the area has one, with the DAGI credit (CC BY 4.0) and the site name. layer is kommune, landsdel or region; code is the area's code (1-8 digits). Postnummer has no card yet (404). The counts come from the published Areas (DAGI) analytics snapshot, which leaves hidden identities out; without one, or while it predates a blacklist or hidden-prefix change, the card has no counts. A card request never starts an analytics pass, reads no database and takes no packet-store lock. The only query key is v, a cache-bust of at most 64 bytes that is accepted and ignored. Cards are cached (64 entries, 10 min) by the values they show; a cached card is not charged. A card not in the cache is charged to the per-client budget map.dhm.profile.rateLimitPerMin and drawn in the render slots shared with the other share cards. Cache-Control public, max-age=600. X-CoreScope-Card says hit, miss or refused. The card's theme is map.dhm.profile.card's. 404 unless share.areas.enabled and DAGI is on. (#1030)", Tag: "config"},
		"GET /api/config/dagi":                       {Summary: "DAGI filter values (kommune, landsdel, region, postnummer)", Description: "#740 M2: what the DAGI filters accept, from Klimadatastyrelsen's administrative boundaries (DAGI, embedded). {enabled, credit, source: {owner, dataset, license, licenseUrl, termsUrl, generation, downloaded}, layers: [{layer, param, areas: [{code, name, outsideKommune?, codes?}]}]}. Layers in order kommune (param kommune, kommunekode), landsdel (param landsdel, the DAGI id_lokalid: the asset has no NUTS code), region (param dkregion, regionskode; region is the observer IATA filter) and postnummer (param postnr). Entries are sorted by code; names are for the client to sort. Street postcodes are not listed one by one: every postnummer named like a street postcode (København K, København V, Frederiksberg C) is one entry, coded by the group's lowest code, with every member in codes; each member code selects the group. The credit must be shown with anything drawn from the data. With dagi.enabled false: {enabled: false, layers: []}. The params filter GET /api/nodes, GET /api/packets (by the ADVERT sender) and every endpoint that takes area, by the node's own position, ANDed with area, region and each other; nodes without a usable position match none.", Tag: "config"},
		"GET /api/analytics/dagi-unpositioned": {Summary: "Nodes no DAGI filter can include", Description: "#740 M3c: {unpositionedHidden}, how many visible nodes (hidden identities left out) have no usable position, so no DAGI selection (kommune, landsdel, dkregion, postnr) can include them: the count /api/nodes reports as dagi.unpositionedHidden beside a DAGI-filtered list. It covers the whole node list and takes no params. Answered from the in-memory DAGI membership snapshot, as fresh as the node snapshot (30 s). The Analytics page shows it beside the DAGI control.", Tag: "analytics",
			Errors: []routeError{{Status: "404", Description: "DAGI is off (dagi.enabled false)."}}},
		"GET /api/config/dagi/polygons": {Summary: "DAGI boundaries to draw", Description: "#740 M2: the simplified DAGI polygons of one layer, or of one code: {layer, param, credit, quantum, encoding, features: [{code, name, group?, rings}]}. rings are the asset's own encoding: [lon0, lat0, dlon, dlat, ...] in quantum degrees, the closing vertex implicit, even-odd. group is set on the members of a postnummer group, and a member code returns the whole group. Cache-Control public, max-age=86400, and an ETag (If-None-Match, compared weakly and as a list, gives 304). About 310 KB (137 KB gzipped) for the whole kommune layer.", Tag: "config",
			QueryParams: []paramMeta{
				{Name: "layer", Description: "The layer.", Type: "string", Required: true, Enum: []string{"kommune", "landsdel", "region", "postnummer"}},
				{Name: "code", Description: "Only this code's feature (a postnummer group: every member). Omitted: the whole layer.", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "No or an unknown layer, or an empty code."},
				{Status: "404", Description: "An unknown code, or DAGI is off (dagi.enabled false)."},
			}},

		"GET /api/analytics/dagi-area": {Summary: "Overview of one DAGI area (kommune, landsdel, region, postnummer)", Description: "#1002 M1: the Areas (DAGI) tab's numbers for one area, from one background pass over every area per analytics cycle (no per-request compute). {layer, param, generatedAt, windowFrom, windowTo, partialWindow, coveredHours, credit, region? (a kommune's region), row: {code, name, outsideKommune?, group?, areaKm2, nodes, repeaters, activeRepeaters, rooms, companions, sensors, otherRoles, active, degraded, silent, new7d, observers, heard, relayed, avgHopsHeard, avgHopsRelayed, repeatersPer100Km2, observersPer100Km2, gaps?, observersListed, region? (kommune), staleRepeaterLastSeen?, nearestRepeaterKm?, nearestObserverKm?, population?}, heardPerHour[24], relayedPerHour[24], busiestRepeaters: [{publicKey, name, relayed, passedOn}] (at most 5; #1782: ranked by passedOn, then relayed, then name and key, and a repeater with passedOn 0 is not listed; passedOn is the packets of the last 24 h that another repeater passed on after it, from the 15-minute traffic walk, a lower bound since only routes that reached an observer are seen; relayed counts distinct transmissions attributed by the resolved index or a named flood hop in that same walk), busiestPending? (true until the first traffic walk has run, which waits for the end of the startup load: busiestRepeaters is then empty), relayAirtime? (#1829 M2, a kommune only: the card's \"Seen relay airtime, at least\" list, {minPct (0.5), windowHours (24), windowTo? (when the repeater relay pass the figures come from ran, every 5 minutes by default: its 24 h end there; absent before the first one), repeaters: [{publicKey, name, seenAirtimePct, observers?, reportedTxAirtimePct?, reportedHours?}]} (never null: every visible repeater in the kommune with seenAirtimePct at least minPct, most first, then name and key; an order, not a rank). seenAirtimePct is the repeater's est_airtime_pct_24h from GET /api/nodes, in percent of 24 h: LoRa time on air (the analytics.loraPreset formula of Relay Airtime Share and the Airtime tab) of every transmission the repeater was seen relaying in a flood path an observer heard, its own adverts left out; a lower bound, since only what reaches an observer is counted, so a repeater far from observers looks quiet; a hop that names more than one node is credited to nobody. observers is how many observers saw it relay (their own flood path named it in the same 24 h), each counted once, hidden identities left out; absent when there is none to count (#2115: one rule with GET /api/nodes, which gives the same figure). reportedTxAirtimePct is, for a repeater that is itself a listed observer, the transmit share its own airtime counter reports (observer_metrics tx_air_secs): everything it transmits, not only relaying, over reportedHours (the last 24 h, or since its last restart; null below 30 minutes of samples or with none in the last 15 minutes); both absent otherwise. Hidden and blacklisted repeaters are in no list and no count), totals: {nodes, unpositioned, outsideDenmark, observersUnpositioned}, population? ({credit, owner, referenceDate, license, licenseUrl, termsUrl, tables, tableLinks: [{id, period, url}] (the StatBank tables this layer's numbers come from)})}. Nodes count by their own position through the DAGI filter's membership, so row.nodes equals /api/nodes' total for the same param. Traffic covers the last 24 h: heard counts a transmission once per area with an observation by an observer whose node is in the area; relayed once per area with a resolved relay hop on a node in the area. Hidden identities (nodeBlacklist, hiddenNamePrefixes, and for observers and relays also the observer blacklist) are left out of every count and list; a blacklist or hidden-prefix change is never served from an older pass, and a repeater renamed to a hidden name since the pass is left out of busiestRepeaters and relayAirtime when the answer is served (#2115). region, area and window do not apply. areaKm2 is the land area (postnumre are clipped to the coast, #1032). activeRepeaters is how many of repeaters are active (the rest are degraded or silent). repeatersPer100Km2 (active repeaters only) and observersPer100Km2 are unrounded and null for Christiansø and for every postnummer; gaps as in GET /api/analytics/dagi-areas. #1037 M1: with station details on, power is {repeaters (= row.repeaters), withPower (of them, with an approved station that gives power sources), classes (the Power cut tab's classes over the area's shown stations of repeaters), stations: [{pubkey, name, role, class, batteryWh?, solarW?}] (those with power sources, best class first, at most 20), truncated, enough (at least 5 with power and half the repeaters: only then may shares be shown)}; a station counts exactly when GET /api/nodes/{pubkey}/station shows it (hidden, blacklisted, moved and unpositioned ones never). Absent with station details off.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "kommune", Description: "A kommunekode, e.g. 0751. Exactly one of kommune, landsdel, dkregion and postnr.", Type: "string"},
				{Name: "landsdel", Description: "A landsdel id_lokalid.", Type: "string"},
				{Name: "dkregion", Description: "A regionskode, e.g. 1082.", Type: "string"},
				{Name: "postnr", Description: "A postnummer; a street postcode selects its group.", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "None or more than one DAGI param, or an unknown code (unknown kommune, ...)."},
				{Status: "404", Description: "DAGI is off (dagi.enabled false, or the asset does not load)."},
			}},
		"GET /api/analytics/dagi-area/nodes": {Summary: "The nodes behind one count of a DAGI area's card", Description: "#1230: the Areas (DAGI) card's list for one count, from the same background pass as GET /api/analytics/dagi-area (one predicate per kind, shared with the count, so total equals the card's number). {layer, param, code (the area's filter key), name, kind, generatedAt (the pass, equal to the card's), windowFrom, windowTo, total, truncated, limit (500), rows: [{publicKey, name, role, lastSeen? (nodes.last_seen as the pass read it, RFC 3339: what /api/nodes reports as last_seen and last_heard), state? (quiet only: degraded or silent), observerId?, observerName?, lastObservation? (observers only: the node's latest observation in the window, whose observer name is visible)}], stale?, card?}. With generatedAt (the pass of the card the client shows) and another pass published: stale is true and card is {row (dagi-area's row), coveredHours} from the list's own pass, so the client redraws the counts with the list; both absent otherwise. Rows are by name, then key; at most limit of them, truncated when total is larger. Kinds: nodes, repeaters, inactive-repeaters (repeaters minus activeRepeaters), rooms, companions, sensors, other (otherRoles), active, quiet (degraded plus silent), new (new7d) and observers (an observation in the window). Hidden identities are in no list, as in no count; a node renamed to a hidden name or blacklisted since the pass is left out of rows and total when the answer is served, and the card's count follows at the next pass (#2115). Computed per request from the published pass: O(members of the area).", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "layer", Description: "kommune, landsdel, region or postnummer.", Type: "string"},
				{Name: "key", Description: "A code of the layer (the card's row.code); a street postcode selects its group.", Type: "string"},
				{Name: "kind", Description: "nodes, repeaters, inactive-repeaters, rooms, companions, sensors, other, active, quiet, new or observers.", Type: "string"},
				{Name: "generatedAt", Description: "Optional: the generatedAt of the card the client shows. Another pass than the list's gives stale and card (never echoed).", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "No or an unknown layer, key or kind (never echoed)."},
				{Status: "404", Description: "DAGI is off (dagi.enabled false, or the asset does not load)."},
			}},

		"GET /api/analytics/dagi-links": {Summary: "Radio links between DAGI areas (region, landsdel, kommune)", Description: "#1036 M1: which areas of one layer have a radio link between a relay in one and a relay in the other, from the server's neighbour graph over the store window (hours; 0 = unlimited). Built once per graph rebuild and served pre-encoded; with area= filtered per request in O(pairs). ?layer=region|landsdel|kommune (default landsdel; postnummer is refused) and optionally &area=<a code of that layer>. {layer, area? (with area=), builtAt (when the graph was built), hours, rules: {minHeard (5), maxKm (120), roles ([repeater, room])}, totals: {links, placed, ambiguous, withheld, nonRepeater, belowMinHeard, unpositioned, abroad, doubtful} (every graph edge except a self-loop in exactly one bucket, in that order of rules, whole network also with area=), within, crossing (placed links inside one area / between two; with area=: inside it / out of it), pairs: [{a, b ({code, name}; a.code < b.code), links, heard, repeaters (distinct repeaters on the pair's links), busiest ({pubkey, name, area}: the relay with the largest sum of heard over the pair's links), topShare (that sum's share of heard, 0..1), top: [{from (in a), to (in b), heard, km}] (at most 5, by heard)}] (by links, then heard, then codes), isolated: [{area, repeaters}] (areas whose relays have placed links, none out of the area), doubtful: [link] (links over maxKm between two areas of the layer: never counted; at most 50, by heard), doubtfulCrossing (how many there are)}. heard is how often the two relays were heard hearing each other (the neighbour graph's count, mostly from adverts), not the packets carried across the link. A relay is a repeater or a room server (room includes room_server) seen as a uniquely resolved hop in a flood path during this window. Only rooms need this evidence from the traffic walk. They have room=true when named. Pairs and isolated areas include rooms separately from repeaters (zero omitted). A link counts only between two relays of the node list, both resolved to one key (ambiguous hop prefixes are never guessed), both with an own position in a DAGI kommune (estimated positions are not used), heard at least minHeard times and at most maxKm apart. Hidden identities (nodeBlacklist, hiddenNamePrefixes) are left out and counted as withheld; a blacklist or hidden-prefix change, or a change of the hidden key set, is never served from an older build. #1036 M3, real traffic across the borders (one background walk over the store's flood observations every 15 minutes, merged into these pairs): traffic (null before the first walk): {builtAt, hours, packets (unique flood packets with a hop pair), hopPairs, placed, oneByte, withheld, unresolved, unplaced, tooFar (every hop pair of a flood copy in one bucket, in that order of rules: a 1-byte hash is never named, a blacklisted relay breaks the pair, a 2- or 3-byte hash must fit exactly one relay, a named relay needs its own position in a DAGI kommune, and two placed relays more than maxKm apart are never counted, as a link that long is not; the packet's other hop pairs still count), placedShare (placed / hopPairs, 0..1), crossingPackets (unique packets that crossed a border of this layer), pairsLinksOnly, pairsTrafficOnly (pairs of this layer with counted links and no traffic, and the reverse)}, whole network also with area=; and on each pair traffic (null before the first walk): {packets (unique packets that went from a relay in one area straight to the next relay in the other, once however many observers heard it), aToB, bToA (of them each way, in path order), repeaters (distinct relays on its crossings, hidden ones included), busiest ({pubkey, name, area}: the relay that carried the most packets across, ties to the lower key; null when it is hidden), busiestWithheld (the busiest is hidden: counted, never named), busiestPackets, busiestShare (busiestPackets / packets), busiestSoleShare (the share of packets whose every crossing copy went through it), top: [{node ({pubkey, name, area}, null when hidden), hidden, packets, soleShare}] (at most 5, by packets)}. A pair with traffic and no counted link is listed with links 0, busiest null and no top, after the linked pairs (pairs sort by links, heard, packets, codes). 404 with DAGI off; 400 for another layer or an unknown area.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "layer", Description: "The layer (default landsdel).", Type: "string", Enum: []string{"region", "landsdel", "kommune"}},
				{Name: "area", Description: "A code of the layer: only the pairs, island entry and doubtful links that touch it.", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "Another layer (postnummer too), or an unknown area code."},
				{Status: "404", Description: "DAGI is off (dagi.enabled false)."},
			}},
		"GET /api/analytics/dagi-links/cuts": {Summary: "Single points of failure per DAGI area (region, landsdel, kommune)", Description: "#1036 M2: per area, the relays whose removal cuts at least minCutOff (3) of the area's repeaters off the largest radio network, and the separate networks, over the links GET /api/analytics/dagi-links counts (its placed links) and, by the same rules, the routes in the packets (#1813: two relays next to each other in the path of at least minHeard flood packets). Relays abroad with a position are in the network as a way around but in no count. Roles follow dagi-links. A cut can be a relaying room (repeater.room=true). Counts of rooms are separate (rooms on the response, areas, networks and network areas, mainRooms on the response and separateRooms on areas, zero omitted). Only placed repeaters determine component and piece sizes, cut thresholds and affected counts. Built with those links once per graph rebuild and traffic walk and served pre-encoded; with area= filtered per request. ?layer=region|landsdel|kommune (default landsdel; postnummer is refused) and optionally &area=<a code of that layer>. {layer, area? (with area=), builtAt, hours, rules: {minHeard, maxKm, roles, minCutOff}, totals (dagi-links' totals: links that are not placed are not in the network and may hold a second path; withheld counts links of hidden identities, which are never named), repeaters (repeaters with a placed link), mainRepeaters (of them in the largest network), routeLinks (links only the routes showed, not in totals), pending (only when true: not all packets are read since a restart, and nothing is listed), areas: [{area ({code, name}), repeaters (the area's repeaters with a placed link), separate (of them outside the largest network), cuts: [{repeater ({pubkey, name, area}; it may be in another area, or abroad with an empty area), cutOff (repeaters it cuts off in all), cutOffHere (of them in this area), areas: [{area, count}] (what it cuts off per area, by count)}] (by cutOffHere, cutOff, pubkey; at most 20), cutsTotal (all of them, listed or not)}] (areas with a cut, by their largest cutOffHere then code; with area=: that area's entry, cuts or not), networks: [{repeaters, areas: [{area, count}]}] (the components other than the largest, by repeaters; with area=: those with a relay in it)}. When a relay is removed, the largest piece left stays and the others are cut off (ties: the piece with the lowest key); a cut inside a separate network is not listed. It describes the links counted in the window: a link heard less often, longer, unplaced, hidden or not seen (few observers) may be a second path. #1037 M3: with area= and station details on, each listed cut has power, the relay's power-cut class (unknown when its station is not shown). 404 with DAGI off; 400 for another layer or an unknown area.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "layer", Description: "The layer (default landsdel).", Type: "string", Enum: []string{"region", "landsdel", "kommune"}},
				{Name: "area", Description: "A code of the layer: only its entry and the separate networks with a repeater in it.", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "Another layer (postnummer too), or an unknown area code."},
				{Status: "404", Description: "DAGI is off (dagi.enabled false)."},
			}},
		"GET /api/analytics/node-badges": {Summary: "Repeater badges (#1780)", Description: "Every repeater's badges in one answer, for the node page and My Mesh (fetched once). {linksBuiltAt?, trafficBuiltAt?, areasAt?, firewallAt?, rules: {linkMinPackets 100, minCutOff 3, kommuneMinActive 3, kommuneMinPassedOn 50, leadPercent 10, leadPasses 2, hubMinScore 0.05, hubLead 1.5, hubKeepScore 0.04, hubKeepLead 1.3, firewall?: {maxHop 4, minOffered 10, minExpect 10, minExpectKeep 8, minNear 30, minScopedFar 5, minScoped 30, days 7}}, nodes: [{pubkey (lower case), badges: [{kind: links|hub|busiest|depends|firewall, area: {layer, param, code, name} (the Areas (DAGI) tab deep link #/analytics?tab=dagi-areas&<param>=<code>), other?, share?, packets?, also?: [{area, other, share, packets}], score?, passedOn?, cutOff?, variant?, hop?, offered?, near?, scoped?}] (in that order)}] (by pubkey)}. links: the busiest carrier (dagi-links traffic busiest/busiestShare) of a region or landsdel pair with at least 100 crossing packets, none when it is withheld; region before landsdel, then most packets. hub: the highest bridge score of every repeater in the kommune, hidden ones included (a hidden leader: none), at least 0.05 and 1.5 times the next, kept down to 0.04 and 1.3 times. busiest: Key relay in the kommune. Ranked by packets passed on by another repeater (dagi-area busiestRepeaters, at least 50 passedOn in the last 24 h). A challenger needs a 10% lead on two scheduled passes in a row while the holder remains in the top five. hub and busiest need 3 active repeaters in the kommune; after a restart both are absent until the first DAGI pass and bridge pass that began after the startup load (busiest also needs the first traffic walk) (a forced pass never steps busiest). links badges carry hours, the traffic walk's window (absent when unlimited). depends: cutOff (dagi-links/cuts, the same total on every layer) of at least 3. firewall (#1817, Firewall): from an hourly pass over the store's last 7 days (flood paths with 2- or 3-byte hashes; a prefix any other key holds names nobody); offered: unscoped floods a visible neighbour passed on in packets it was not seen with in any copy, with room in the path after that neighbour (64 bytes); variant upToHop: seen passing on unscoped floods only up to hop (at most maxHop), none of the offered (at least minOffered) from that hop on, near (at least minNear, or fewer when it passed on at least minScoped scoped floods at any position) passed on, scoped (at least minScopedFar) scoped floods passed on from that far; variant noUnscoped: no unscoped flood seen, though offered (at least minOffered), scoped (at least minScoped) passed on; both: expect at least minExpect, the sum over the neighbours that supplied the unscoped offers (one passed on by several split evenly) of each one's part at each depth × the share of its own scoped floods at that depth or deeper the repeater took from it, named right after it (one where the repeater stood after it, not right after it, counts as not taken, one where it stood before it or level with it counts as neither, one with unscoped copies never as taken; fewer than minScopedFar of them: that part adds nothing); a holder of the last pass with the same variant and hop keeps it down to minExpectKeep (a changed hop or variant, an ambiguous hop, hiding, a restart or an expired last pass ends that); area: its kommune; hours: the whole hours of the window the store holds (under 23: no firewall badge; a server whose history load failed or is unknown shows none until it has heard for 23 hours); rules.firewall and firewallAt absent with nodeBadges.firewall.enabled false; firewallAt and every firewall badge also absent once the last pass started 75 minutes ago or more with no newer pass (#2093). Hidden and blacklisted repeaters never get a badge. Pre-encoded per build; no DB. 404 with DAGI off or nodeBadges.enabled false.", Tag: "analytics",
			Errors: []routeError{
				{Status: "404", Description: "DAGI is off (dagi.enabled false) or the badges are off (nodeBadges.enabled false)."},
			}},
		"GET /api/analytics/dagi-areas": {Summary: "Comparison of every DAGI area of one layer", Description: "#1002 M2: the Areas (DAGI) tab's comparison table, from the same background pass as GET /api/analytics/dagi-area (no per-request compute). {layer, param, generatedAt, windowFrom, windowTo, partialWindow, coveredHours, credit, totals: {nodes, unpositioned, outsideDenmark, observersUnpositioned}, population? (the population table's {credit, owner, referenceDate, license, licenseUrl, termsUrl, tables, tableLinks: [{id, period, url}] (the StatBank tables this layer's numbers come from: FOLK1A, or POSTNR1 for postnumre)}; show the credit with any population), rows: [row]}, where row is dagi-area's row: {code, name, outsideKommune?, group?, areaKm2, nodes, repeaters, activeRepeaters, rooms, companions, sensors, otherRoles, active, degraded, silent, new7d, observers, heard, relayed, avgHopsHeard, avgHopsRelayed, repeatersPer100Km2, observersPer100Km2, gaps?, observersListed, region? (kommune), staleRepeaterLastSeen?, nearestRepeaterKm?, nearestObserverKm?, population?}. Every area of the layer is a row, the empty ones too (kommune 99, landsdel 11, region 5, postnummer 605 with the three street-postcode groups as one row each, keyed by the group key), in /api/config/dagi's order (by code). activeRepeaters is how many of repeaters are active (the rest are degraded or silent). repeatersPer100Km2 is the active repeaters with a position in the area (not degraded or silent) divided by areaKm2 (DAGI land area) in units of 100 km², unrounded; observersPer100Km2 the same for observers; both null for Christiansø and for every postnummer row, the street-postcode groups included (most postnumre are under 20 km², so one repeater would give an extreme value); the counts stay. gaps lists no-nodes, no-repeater (no repeater with a position in the area, of any health: stale ones count), no-observer (no listed observer with a position in the area; silent ones count) and nothing-heard (nodes, but nothing heard or relayed in the area in 24 h); an empty area has no-nodes, no-repeater and no-observer; absent when none (#1034: one definition for these badges and the gap list). observersListed is the listed observers with a position in the area (what no-observer reads); observers stays the ones with an observation in 24 h. staleRepeaterLastSeen (RFC 3339) is the latest last-seen of the area's repeaters when none is active. nearestRepeaterKm (only with no-repeater) and nearestObserverKm (only with no-observer) are the great-circle km from the area's border (the embedded, simplified DAGI boundary) to the nearest visible repeater / listed visible observer that counts in another DAGI area; absent when there is none. population is Danmarks Statistik's population on 1 January (FOLK1A per kommune, POSTNR1 per postnummer, a street-postcode group summing its members; landsdel and region the sum of their kommuner), absent where the table has none. totals.observersUnpositioned is the listed, visible observers with no usable position: they count in no area, so an area can show no-observer while one runs there. Hidden identities are left out as in dagi-area. A DAGI selection, region, area and window do not apply.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "layer", Description: "The layer to compare.", Type: "string", Required: true, Enum: []string{"kommune", "landsdel", "region", "postnummer"}},
			},
			Errors: []routeError{
				{Status: "400", Description: "layer missing or not one of kommune, landsdel, region, postnummer."},
				{Status: "404", Description: "DAGI is off (dagi.enabled false, or the asset does not load)."},
			}},

		"GET /api/analytics/message-hash-scope": {Summary: "Messages by path hash size (1, 2, 3 bytes) and scope (#1045, #1522)", Description: "Channel messages (GRP_TXT) and direct messages (TXT_MSG) sent as flood, counted once per transmission (never per observation), for 24h, 7d and 30d in one answer. oneByte: the sender's path hash width is 1 byte (the Channels page's \"Sent with: 1-byte\"; a zero-hop flood encodes its width too). noScope: sent as plain FLOOD (route 1), the Channels page's \"no scope\"; a TRANSPORT_FLOOD counts as scoped even when its region name is unknown. both: oneByte and noScope. twoByte and threeByte: the other two widths, so oneByte + twoByte + threeByte + unknownHashSize = total; twoByteNoScope and threeByteNoScope: that width and noScope, like both for 1 byte (#1522). unknownHashSize: the width cannot be read from the stored frame (no path byte, reserved 4-byte width); unknownScope: the route type was not decoded. Neither is ever counted as a width or as noScope. total includes them and is the share denominator, except for both, twoByteNoScope and threeByteNoScope, whose denominator is their own width's count. A server older than #1522 answers without the four new fields. Direct-routed messages (routes 2/3) carry no scope by design and are left out; directRouted counts them. coveredDays is how much of each window the database holds of every kind of traffic, direct messages included; complete is false when that is less than the window. channelCoveredDays is the same for channel messages alone, which retention.channelDays can keep longer. A pause in the reception inside the covered part is not detected. One read-only query over the first_seen index for all three windows, cached 5 minutes. A stale result is answered at once with ageSeconds while one rebuild runs in the background (refreshing true); a failed rebuild keeps the last result and sets lastError, and no new build starts for 5 minutes after a failure. Before the first build finishes the answer is building true with no windows; retry later. Not filtered by region; no per-sender data.", Tag: "analytics", Response: schemaRef("MessageHashScopeResponse"),
			Errors: []routeError{{Status: "503", Description: "The first build failed and no earlier result exists."}}},
		"GET /api/regions/observed": {Summary: "Observed scoped relay positions", Description: "Bulk Regions map snapshot with selectable 1h, 24h or 7d window. Includes unpositioned scoped relays, current identity visibility filters, conservative retained-history coverage and explicit node/scope truncation flags. Reported positions are self-reported coordinates; neighbor estimates are excluded. Window bounds end at generatedAt, the shared relay snapshot time (normally refreshed every five minutes).", Tag: "analytics", Response: schemaRef("RegionsObservedResponse"),
			QueryParams: []paramMeta{{Name: "window", Description: "1h, 24h (default), or 7d", Type: "string"}},
			Errors:      []routeError{{Status: "400", Description: "Invalid window."}, {Status: "500", Description: "Current identity or node metadata could not be read."}, {Status: "503", Description: "Relay snapshot is unavailable or warming up."}}},
		"GET /api/config/theme":      {Summary: "Get theme configuration", Description: "Returns color maps, CSS variables, and theme defaults.", Tag: "config"},
		"GET /api/config/map":        {Summary: "Get map configuration", Tag: "config"},
		"GET /api/config/geo-filter": {Summary: "Get geo-filter configuration", Tag: "config"},
		"GET /api/map/dhm/wms": {Summary: "DHM overlay tile: hillshade, surface hillshade, contours, colour by elevation or raw heights (WMS proxy; hillshade exaggerated by default, terrain fallback)", Description: "Read-only proxy for one 256x256 EPSG:3857 tile of a Danmarks Hojdemodel overlay; the server adds its key (Datafordeleren's DHM WMS takes map.datafordeler.apiKey, wms/dhm_temp on Dataforsyningen takes map.dhm.token; #1065). layers=terrain, surface, contours, elevation or elevation-raw names the overlay, and the server maps it to the upstream layer; no upstream layer name is accepted (#734). elevation is not an upstream layer: the server renders it from one GetCoverage of the DTM on Datafordeleren's DHM WCS (wcs.datafordeler.dk, with map.datafordeler.apiKey; #1065 M2) (dhm_terraen) per tile, zoom 9-13, as a 256x256 paletted PNG coloured by height on a fixed ramp tuned to Danish land (stops 0-175 m, dhm.overlays[].legendM), transparent at 0 m (sea and outside Denmark) and nodata (#792, #860); its styles is the ramp id dhm.overlays[].style, so a new ramp is a new tile URL. elevation-raw is the same DTM raster, zoom 9-13, as raw heights for the browser to colour with any ramp (#1124): a lossless 256x256 RGBA PNG where an opaque pixel (alpha 255) holds the height in decimetres as a big-endian int16 in R and G (two's complement, B 0; rounded down to a decimetre, an exact negative half metre one decimetre lower (-4.5 m is -46 dm) so that floor((dm+5)/10) is the metre elevation colours; clamped to -3276.8 ... +3276.7 m; land below sea level keeps its negative height), and alpha 0 is no height (nodata, the 0 m sea and outside Denmark, exactly where elevation is transparent); its styles must be its encoding id dhm.overlays[].style (dm16-v1), its own cache entries, credited as derived data (data bearbejdet). terrain is the hillshade described below; surface is dhm_overflade_skyggekort from Datafordeleren's DHM WMS, zoom 7-19; contours is dhm_kurve_traditionel from the same WMS, zoom 14-19 (2.5 m contour lines). surface, contours, elevation and elevation-raw have no fallback: a failed tile is unavailable. layers=dhm_terraen_skyggekort, the #680 value, is an alias of terrain for one release. Accepts exactly service=WMS, request=GetMap, version=1.3.0, one layers value as above, styles= (or, for terrain and surface, the sea clip version dhm.overlays[].style, " + dhm.SeaClipVersion + ", #1123), format=image/png, transparent=true, width=256, height=256, crs=EPSG:3857 and a bbox that is one web-mercator tile at a zoom inside the overlay's range; anything else is 400. map.dhm.layer picks the terrain upstream: exaggerated (default; quickDHM_skyggekort_terraen_overdrevet from wms/dhm_temp, falling back per tile to dhm_terraen_skyggekort when it answers non-200, a wrong content type or an invalid PNG, or the connection fails; not on a timeout or a full upstream budget) or terrain (dhm_terraen_skyggekort from Datafordeleren's DHM WMS only); exaggerated without map.dhm.token is terrain. The X-CoreScope-Tile header says: hit / miss = the overlay's layer from the cache / from upstream; fallback = the exaggerated attempt failed and the terrain tile was fetched upstream; fallback-hit = the exaggerated attempt still went upstream and failed, and the terrain tile came from the cache; outside = outside DHM coverage, or (hillshades only, #1123) on the sea beyond Danish land plus 250 m, no upstream call; on a coast tile the hillshades are transparent beyond that line (#1123); unavailable = no tile (transparent, no-store); busy = refused without an upstream call because map tiles are already being fetched server-wide (transparent, no-store, not charged to the per-client budget; #744). Fallback tiles are browser-cached for 10 minutes, other tiles for 24 hours (#687). Tiles outside DHM coverage and upstream failures return a transparent PNG. 404 unless map.dhm is enabled and map.datafordeler.apiKey is set. (#680, #1065)", Tag: "config",
			QueryParams: dhmTileQueryParams(),
			Errors:      []routeError{{Status: "429", Description: "Per-client budget of tiles not in the server cache exceeded (map.dhm.tileRateLimitPerMin, default " + strconv.Itoa(dhmTileRateLimitDefault) + "/min; cached and outside-coverage tiles are not counted). Retry-After gives the seconds to wait."}}},
		"GET " + dhmOrthoRoute: {Summary: "Danish orthophoto tile (WMTS proxy)", Description: "Read-only proxy for one 256x256 EPSG:3857 JPEG tile of the GeoDanmark spring orthophoto (Ortofoto foraar) from Datafordeleren's WMTS GeoDanmarkOrto/orto_foraar_webm (#1065), layer orto_foraar_webm, tile matrix set DFD_GoogleMapsCompatible; the server adds map.datafordeler.apiKey as the apikey query parameter, like the DHM WMS overlays. z, x and y are plain decimal tile coordinates on the usual web-mercator grid at zoom 7-20 (or up to map.dhm.ortho.maxZoom); any other value, or any query string other than " + dhmOrthoClipQuery + " (the sea clip version in dhm.ortho.url, #1123), is 400. The X-CoreScope-Tile header says: hit / miss = from the cache / from upstream (image/jpeg, browser-cached for 24 hours; a coast tile whose white no-photo sea beyond Danish land plus 250 m was made transparent is image/png, #1123); outside = outside DHM coverage, or a tile of dhm.ortho.foreignMask (foreign land, and since #1123 the sea beyond Danish land plus 250 m, at every zoom), no upstream call; unavailable = no tile (upstream failure or a body that is not a complete 256x256 JPEG); busy = refused without an upstream call because map tiles are already being fetched server-wide (#744). outside, unavailable and busy return a transparent PNG; unavailable and busy are no-store, and busy is not charged to the per-client budget. Ortho tiles share the hillshade's per-client budget and server-wide upstream limits, and are cached apart from it for 7 days. 404 unless map.dhm is enabled, map.dhm.ortho.enabled and map.datafordeler.apiKey is set. (#728, #1065, #1123)", Tag: "config",
			Errors: []routeError{{Status: "429", Description: "Per-client budget of tiles not in the server cache exceeded; shared with GET /api/map/dhm/wms (map.dhm.tileRateLimitPerMin, default " + strconv.Itoa(dhmTileRateLimitDefault) + "/min; cached and outside-coverage tiles are not counted). Retry-After gives the seconds to wait."}}},
		"GET /api/terrain/profile": {Summary: "Terrain profile with line of sight and Fresnel zone (DHM, Denmark)", Description: "Elevation between two nodes or map points from the Danmarks Hojdemodel WCS on Datafordeleren (#1065 M2), sampled every 10-25 m (at most 3200 samples, at most 1024 returned; the worst points are always included, and data gaps stay visible: the edges of every gap while they fit, otherwise missing samples spread over all gaps, so neighbouring gaps can merge and no evenly spaced sample may be left), with the first Fresnel zone and earth curvature (k-factor). The terrain model (DTM) decides verdict.state: clear = the whole first Fresnel zone is clear; fresnel100 = obstructed, but at least 60 % of it is clear (the usual criterion holds); fresnel60 = line of sight clear, less than 60 %; blocked = the line of sight is obstructed; unknown = any sample lacks data. The surface model (DSM: trees, buildings) is assessed in verdict.surface for information only; a surface above the antenna at an endpoint makes verdict.surface.state blocked with verdict.surface.reason = antennaBelowSurface and verdict.surface.endpoint = A, B or both (both fields are absent otherwise; the antenna height is likely too low, e.g. a node on a roof); the worst point is then the worst interior obstruction of the line of sight if there is one, else that endpoint (the deeper one if both), with a null worstF1Fraction (the zone has no radius there); verdict.surface.state is also forced to unknown, with null clearance numbers, whenever coverage.state is not full, even though the DSM can be a separate, complete coverage from the DTM. Outside Denmark the profile is partial or none and the verdict unknown; a path entirely outside makes no upstream call. Antenna heights default by role (repeater 10 m, room 5 m, companion and sensor 2 m, map point 2 m) unless set in the request or in config radio.antennaHeightsM; assumed heights are flagged. The frequency is the request's, else config radio.defaultFreqMHz, else the most common observer radio frequency of the last 7 days, else the firmware default 869.618 MHz. Elevations are cached per path (24 h); antenna heights, k and frequency do not affect the cache, and X-CoreScope-Cache says hit, miss or none. With map.dhm.profile.buildings.enabled (off by default) a model=both answer also tells buildings from trees where the surface stands more than 2.5 m above the terrain, from GeoDanmark building footprints (GeoDanmark Vektor's bygning_current on Datafordeleren's WFS, asked with map.datafordeler.apiKey; #730, #1065 M5): classification.state is full (every such sample classified), partial (some are not, e.g. classification.truncated: a stretch had more buildings than one page) or unavailable (none: the footprint service failed, or coverage is not full); each such sample gets cls b (building) or v (trees or other) when classified; verdict.surface.cause says what stands where the surface verdict is decided (building, vegetation, or unknown when some of it is unclassified; absent for a clear or unknown surface, or where the terrain alone decides); and attribution then also credits the footprints. The verdicts themselves never change, the classification is fetched within the same request budget, and a failure leaves the answer 200, unclassified. When a link budget can be computed, link uses the operator's radio.sensitivityDbm (default -125 dBm) to calculate the margin in both directions; environment loss still defaults to 25 dB. 404 unless map.dhm is enabled with map.datafordeler.apiKey (#1065) and map.dhm.profile.enabled. (#681)", Tag: "config",
			QueryParams: []paramMeta{
				{Name: "a", Description: "endpoint A: a node's 64-hex public key or lat,lon in decimal degrees", Type: "string", Required: true},
				{Name: "b", Description: "endpoint B, as a", Type: "string", Required: true},
				{Name: "model", Description: "both (default: DTM and DSM) or dtm (terrain only, half the upstream calls)", Type: "string"},
				{Name: "ha", Description: "antenna height above ground at A, 0-100 m", Type: "number"},
				{Name: "hb", Description: "antenna height above ground at B, 0-100 m", Type: "number"},
				{Name: "k", Description: "effective earth factor, 0.5-10 (default config radio.kFactor or 4/3)", Type: "number"},
				{Name: "freq", Description: "frequency in MHz, 150-2500", Type: "number"},
			},
			Errors: []routeError{
				{Status: "400", Description: "Invalid or unknown parameter, identical endpoints, or path longer than map.dhm.profile.maxPathKm (default 80 km; no upstream call). A path that is too long answers {\"error\":\"path too long\",\"maxPathKm\":<limit>}."},
				{Status: "404", Description: "Profile disabled, or a public key that is unknown, hidden or has no position."},
				{Status: "429", Description: "Per-client budget of profiles not in the cache exceeded (map.dhm.profile.rateLimitPerMin, default 10/min). Retry-After gives the seconds to wait."},
				{Status: "502", Description: "The elevation service failed; no upstream detail is returned."},
				{Status: "503", Description: "map.dhm.profile.maxInFlight uncached profiles (default 4) are already being fetched, server-wide; no upstream call. Requests for a profile already being fetched share that fetch and take no slot; a refused request starts no fetch, so there is nothing to join. A refusal is not charged to the per-client budget. Retry-After gives the seconds to wait."},
				{Status: "504", Description: "The elevation service timed out (per raster, or 25 s for the whole profile)."},
			}},
		"GET " + coverageRoute: {Summary: "Predicted reach of a radio at a node or a map point (terrain-aware coverage)", Description: "The area within a radius where a receiver is predicted to hear a transmitter at the centre: free-space loss plus ITU-R P.526 Bullington diffraction over the terrain with the earth bulge, along one radial per 100 m raster pixel at the edge, sampled every map.coverage.resolutionM (default 30 m), with a receiver every 100 m. Terrain is the DHM terrain model (DTM) where DHM covers, and with map.dhm.profile.foreignFill.enabled Copernicus DEM GLO-30 elsewhere (a surface model); sources and attribution say which were used. The answer describes a raster of path loss in dB (raster.encoding loss-u8: one byte per pixel, row 0 north, value v is raster.lossBaseDb + v * raster.lossStepDb dB, raster.noData outside the radius or where the terrain has a gap) on Web Mercator bounds, fetched from raster.url. Power, antenna gains, cable loss and sensitivity are not parameters: the margin is power + gains - loss - cable loss - sensitivity - environment loss, which the browser computes from the loss with the operator's defaults (/api/config/client coverage.radio, and coverage.environmentLossDb for the buildings, trees and other clutter the terrain does not include: map.coverage.environmentLossDb, default 25 dB, #962) or the viewer's own. The receiver sensitivity defaults to -125 dBm unless set by the operator (radio.sensitivityDbm); a shared map link's rsens value still applies in the browser. The model is model=bullington (P.526 section 4.5.1) or model=delta (the complete method of section 4.5.2, delta-Bullington), default map.coverage.model (delta); params.model names it with its version. Results are cached per centre (snapped to 4 decimals), radius, antenna heights (0.5 m steps), frequency, k, model, resolution and sources (map.coverage.cacheEntries, default 32, 24 h); X-CoreScope-Cache says hit or miss. The transmitter height follows the terrain profile's rules (request, config radio.antennaHeightsM, owner height, cached surface estimate, role default; a map point 2 m); the receiver is 2 m unless hr is given. reach lists the nodes in reach (#941 M2): every repeater and room with a valid position inside the radius (not the centre node), evaluated point to point with the same model over the same elevation grid (no extra upstream call) and its own antenna height (config radio.antennaHeightsM, approved owner height, role default), lowest loss first, at most 1000 (omitted counts the rest), as {roles, budgetDb, counts: {good, marginal, weak, none}, nodes: [{pubkey, name, role, distanceKm, heightM, heightSource, lossDb}], omitted, noTerrain}. counts are at the operator's link budget budgetDb (config radio, without the environment loss); the margin of a node is the budget minus lossDb. A hidden identity (blacklists, hidden name prefixes, observer aliases) is never named and is in no count (counts, omitted, noTerrain): the response is the one it would be without that node, decided on every response, cached or not. reach is null when the node snapshot was not ready (that result is kept 5 minutes) or when node visibility could not be checked. 404 unless map.coverage.enabled with DHM active or the foreign fill on. (#941)", Tag: "config",
			QueryParams: []paramMeta{
				{Name: "at", Description: "the transmitter: a node's 64-hex public key or lat,lon in decimal degrees", Type: "string", Required: true},
				{Name: "ha", Description: "transmitter antenna height above ground, 0-100 m (default by the terrain profile's rules)", Type: "number"},
				{Name: "hr", Description: "receiver antenna height above ground, 0-100 m (default 2 m)", Type: "number"},
				{Name: "r", Description: "radius in km, from 1 to map.coverage.maxRadiusKm (default 40, or the maximum if lower)", Type: "number"},
				{Name: "freq", Description: "frequency in MHz, 150-2500 (default as the terrain profile: config, observers, firmware)", Type: "number"},
				{Name: "model", Description: "propagation model: bullington or delta (default map.coverage.model, delta)", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "Invalid or unknown parameter; a radius over map.coverage.maxRadiusKm ({\"error\":\"radius too large\",\"maxRadiusKm\":<limit>}); or a centre no terrain source covers ({\"error\":\"point not covered\"}). No upstream call."},
				{Status: "404", Description: "Predicted reach disabled, or a public key that is unknown, hidden or has no position."},
				{Status: "429", Description: "Per-client budget of computations not in the cache exceeded (map.coverage.rateLimitPerMin, default 2/min; hits are not counted). Retry-After gives the seconds to wait."},
				{Status: "502", Description: "The elevation service failed; no upstream detail is returned."},
				{Status: "503", Description: "map.coverage.maxInFlight computations (default 1) are already running server-wide, or the server-wide budget of DHM rasters (map.coverage.upstreamPerMin, default 240/min) cannot pay a cold computation; no upstream call, not charged to the per-client budget. Requests for a computation already running share it. Retry-After gives the seconds to wait."},
				{Status: "504", Description: "The elevation service timed out (10 s per raster, 30 s for the whole computation). Tiles that arrived are cached, so a retry is faster."},
			}},
		"GET " + coverageRasterRoute: {Summary: "Loss raster of a predicted reach", Description: "The raster GET /api/terrain/coverage described: width x height bytes, application/octet-stream, gzip Content-Encoding when the client accepts it. Served from the result cache only: a key that is not cached (or expired) is 404, and never causes a computation. (#941)", Tag: "config",
			QueryParams: []paramMeta{{Name: "key", Description: "the 32-hex key of a coverage response", Type: "string", Required: true}},
			Errors:      []routeError{{Status: "400", Description: "Missing, malformed or extra parameter."}, {Status: "404", Description: "Not cached, or predicted reach disabled."}}},
		"GET /api/terrain/profile.png": {Summary: "Share card of a terrain profile (1200x630 PNG, the og:image of /p)", Description: "The link-preview card of the same profile GET /api/terrain/profile computes: both endpoints (node names only for nodes that endpoint would serve; hidden, unknown and unpositioned nodes are the same 404), the chart, the verdict in the panel's words, the antenna heights and the DHM CC BY 4.0 credit. Same parameters, plus v, a cache-bust that is accepted and ignored. 404 unless map.dhm.profile.share.enabled. Cards are cached (map.dhm.profile.card.cacheEntries, default 64, bounded by bytes too, 24 h); a cached card is not charged. A card not in the cache is charged to the per-client budget (map.dhm.profile.rateLimitPerMin). When its elevations are not cached either, fetching them spends the server-wide share budget map.dhm.profile.share.upstreamPerMin (shareUpstreamPerMin, default 2/min, 0: never) and a maxInFlight slot, shared with GET /api/terrain/profile; a spent budget, an upstream failure or an upstream slower than 10 s gives a degraded card instead (200, no verdict, Cache-Control max-age=60). A complete card is Cache-Control public, max-age=86400, immutable. X-CoreScope-Card says hit, miss, degraded or refused. (#727)", Tag: "config",
			QueryParams: []paramMeta{
				{Name: "a", Description: "endpoint A: a node's 64-hex public key or lat,lon in decimal degrees", Type: "string", Required: true},
				{Name: "b", Description: "endpoint B, as a", Type: "string", Required: true},
				{Name: "model", Description: "both (default) or dtm", Type: "string"},
				{Name: "ha", Description: "antenna height above ground at A, 0-100 m", Type: "number"},
				{Name: "hb", Description: "antenna height above ground at B, 0-100 m", Type: "number"},
				{Name: "k", Description: "effective earth factor, 0.5-10", Type: "number"},
				{Name: "freq", Description: "frequency in MHz, 150-2500", Type: "number"},
				{Name: "v", Description: "preview cache-bust, at most 64 bytes; ignored", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "Invalid or unknown parameter, identical endpoints, or path longer than map.dhm.profile.maxPathKm; no upstream call."},
				{Status: "404", Description: "Sharing disabled, or a public key that is unknown, hidden or has no position."},
				{Status: "429", Description: "Per-client budget of cards not in the cache exceeded (map.dhm.profile.rateLimitPerMin). Retry-After gives the seconds to wait."},
				{Status: "503", Description: "map.dhm.profile.maxInFlight uncached profiles are already being fetched, or the server is drawing as many cards as it draws at once; nothing was done, and neither the per-client charge nor the share budget is spent. Retry-After gives the seconds to wait."},
			}},
		"GET /api/nodes/{pubkey}/card.png": {Summary: "Share card of a node (1200x630 PNG, the og:image of /p?node=)", Description: "The link-preview card of a repeater, room or sensor (#811): name and role, the configured area the node is in when it is in one, when it was last heard, for repeaters and rooms the relays in the last 24 h and 1 h and the seen airtime (a lower bound), the neighbour count, an as-of time and the site name. With the node's station photo (#1146 M2), the card draws it in a 360 px panel right of the clauses (a 1:1 centre crop of the thumbnail) and at most six clauses: the photo is the cover /api/nodes/{pubkey}/station names (coverPhotoId, the node's primary photo, #1304), so the card never shows a photo /station does not list, and it follows antennaClaims.photos and the station details switch. No position, map or packet content. An absent value drops its clause. The key is exactly 64 hex characters (no short prefixes; /p?node= takes a prefix of 8 or more hex characters that matches exactly one node, #1770, and names this URL with the node's full key). Hidden nodes (node or observer blacklist, hidden name prefixes), unknown and inactive nodes and companions are the same 404. The only query key is v, a cache-bust of at most 64 bytes that is accepted and ignored. Values come from the in-memory node, relay and neighbour snapshots, never from a per-request scan. Cards are cached (64 entries, 10 min) by the values they show and the photo's id; a cached card is not charged. A card whose photo cannot be read is drawn without it, not cached, and served as degraded with Cache-Control public, max-age=60, so a crawler does not keep it for the photo's URL. A card not in the cache is charged to the per-client budget map.dhm.profile.rateLimitPerMin and drawn in the render slots of the terrain share card. Cache-Control public, max-age=600. X-CoreScope-Card says hit, miss, degraded or refused. The card's theme and names setting are map.dhm.profile.card's. 404 unless share.nodes.enabled. (#811, #1146)", Tag: "nodes",
			QueryParams: []paramMeta{
				{Name: "v", Description: "preview cache-bust, at most 64 bytes; ignored", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "A key that is not exactly 64 hex characters, or a query key other than one v."},
				{Status: "404", Description: "Node sharing disabled, or a node that is unknown, hidden, inactive or a companion."},
				{Status: "429", Description: "Per-client budget of cards not in the cache exceeded (map.dhm.profile.rateLimitPerMin, shared with the terrain share card). Retry-After gives the seconds to wait."},
				{Status: "503", Description: "The server is drawing as many cards as it draws at once; nothing was done and the per-client charge is given back. Retry-After gives the seconds to wait."},
			}},
		"GET /api/masts": {Summary: "Antenna sites of one grid cell (Mastedatabasen, Denmark)", Description: "Existing antenna positions from Mastedatabasen (Digitaliseringsstyrelsen, CC0) inside one fixed 2 km x 2 km EPSG:25832 grid cell: cell E,N spans easting [E*2000, (E+1)*2000) and northing [N*2000, (N+1)*2000). Rows at identical coordinates are grouped into one site. Response: {cell: {e, n}, truncated, sites: [{lat, lon, street?, houseNumber?, postcode?, city?, stations[], entries: [{technology, bandMHz?, service?, commissioned?, interference}], interference, likelyMast}]}. interference is set when an entry is in the 700, 800 or 900 MHz band or is GSM-R; likelyMast is a heuristic (a broadcast technology), not a fact from the source. truncated is set when upstream returned its 500-row page limit, so the cell may be missing sites. Only published fields appear: no operator, height or structure type. The server fetches a cell from the Mastedatabasen WFS only when it is requested and not cached (7 days); it never prefetches or walks the grid. X-CoreScope-Cache says hit or miss; responses may be browser-cached for 24 hours. Stale-if-error (#872): when Mastedatabasen times out, fails to connect or answers 5xx, or the circuit breaker is open, a cell cached within map.masts.maxStaleDays (default 90) is answered 200 from that copy with X-CoreScope-Cache: stale, X-CoreScope-Masts-Stale: 1 and Cache-Control: no-store; an older cell gets the error below. At most map.masts.upstreamSlots (default 16) requests are open towards Mastedatabasen at once. 404 unless map.masts.enabled. (#724)", Tag: "config",
			QueryParams: []paramMeta{
				{Name: "cell", Description: "E,N grid cell indexes as plain decimal integers, E 219-462 and N 3017-3209 (the Danish extent); the only accepted key", Type: "string", Required: true},
			},
			Errors: []routeError{
				{Status: "400", Description: "Missing, malformed or out-of-extent cell, or any other query key; no upstream call and no charge."},
				{Status: "404", Description: "map.masts is not enabled."},
				{Status: "429", Description: "Per-client budget of cells not in the cache exceeded (map.masts.cellRateLimitPerMin, default 120/min; cached cells are not counted). Retry-After gives the seconds to wait."},
				{Status: "502", Description: "Mastedatabasen failed or returned something other than a well-formed feature collection; no upstream detail is returned and nothing is cached."},
				{Status: "503", Description: "map.masts.maxInFlight uncached cells (default 16) are already being fetched, server-wide; no upstream call and no charge. Requests for a cell already being fetched share that fetch. Retry-After gives the seconds to wait. With header X-CoreScope-Masts-Source: down and body error \"antenna data source unavailable\" it is the circuit breaker instead (#872): after map.masts.breakerFailures consecutive upstream timeouts, connection errors or 5xx (default 3) no uncached cell goes upstream for map.masts.breakerCooldownSec (default 300); Retry-After is the remaining cool-down. Cached cells are still served, and stale ones within map.masts.maxStaleDays are answered 200 instead; no charge."},
				{Status: "504", Description: "Mastedatabasen timed out."},
			}},
		"GET /api/terrain/heritage": {Summary: "Protected ancient monument at a map point (Denmark)", Description: "What the Slots- og Kulturstyrelsen register of protected ancient monuments (Fund og Fortidsminder) says about one point: the protection zone (layer fundogfortidsminder_areal_beskyttelse) holding it, or else the nearest one whose edge lies within map.heritage.radiusM (default 100 m). nearest carries the dataset's own anlaegstype (type), datering (dating), fred_status (status), frednr (protectionNumber) and systemnr (systemNumber), the distance to the zone's edge in whole metres (0 inside) and insideZone; it is null when no zone qualifies. zones lists every qualifying zone the same way, best first (inside zones by depth, then by distance), at most 5 of them, and is [] when none qualifies; zones[0] is nearest (#1033). count is the zones holding the point or within the radius, so count minus the length of zones is how many more there are; truncated means the area held more zones than one upstream page. Nothing from the request is echoed. The server asks the agency's public WFS for one fixed 250 m EPSG:25832 cell grown by the radius and computes the answer locally; cells are cached (default 168 h) and X-CoreScope-Cache says hit, miss or none (outside the layers' extent: answered empty with no upstream call). Credit: (c) Slots- og Kulturstyrelsen. 404 unless map.heritage.enabled. (#723 M2)", Tag: "config",
			QueryParams: []paramMeta{
				{Name: "lat", Description: "latitude in decimal degrees, plain decimal", Type: "number", Required: true},
				{Name: "lon", Description: "longitude in decimal degrees, plain decimal", Type: "number", Required: true},
			},
			Errors: []routeError{
				{Status: "400", Description: "Missing, repeated, malformed or unknown parameter (no upstream call)."},
				{Status: "404", Description: "map.heritage is not enabled."},
				{Status: "429", Description: "Per-client budget of lookups not in the cache exceeded (map.heritage.rateLimitPerMin, default 20/min). Retry-After gives the seconds to wait."},
				{Status: "502", Description: "The register's service failed or answered something unexpected; no upstream detail is returned."},
				{Status: "503", Description: "map.heritage.maxInFlight upstream lookups (default 4) are already running, server-wide; no upstream call, not charged to the per-client budget. Retry-After: 5."},
				{Status: "504", Description: "The register's service timed out (map.heritage.upstreamTimeoutMs)."},
			}},
		"GET /api/skraafoto/search": {Summary: "Oblique aerial photos of a map point (Skråfoto, Denmark)", Description: "The Skråfoto oblique aerial photos (Klimadatastyrelsen) of one point: at most one photo per direction, in the order north, east, south, west, nadir; a direction without a photo is absent. Response: {collection, year, years[], photos: [{id, collection, direction, datetime, viewerUrl, previewUrl?, frame?: {width, height}, point?: {x, y}, inFrame, path?: [{x, y}], beam?: {x, y}, approx}], credit: {attribution, owner, datasetName, datasetUrl, licenseName, licenseUrl}}. Of up to 5 candidates per direction the photo shown is the one whose image centre is nearest the point (#737 M3a). point is the point on the ground, projected with the photo's camera model into its preview (frame: the preview's size in pixels, x right and y down from the top-left corner); it may lie outside the frame, which inFrame says; frame and point are absent when the photo has no usable camera model. The ground height is the DHM terrain model at the point, fetched like a terrain profile's (map.dhm.profile limits); without it each photo's footprint height is used and approx is true. With path, path is the line of sight between the two antennas, 32 points where it is in the frame, and beam the line's point above the point (nearest it, at the line's height there), for a point within 25 m of the line: point is on the ground, the line at antenna height, so in an oblique photo they are apart (#839). The answers are cached by the point, the path and the antenna heights. years are the years offered, newest first (2017 is not); without year the newest is searched. viewerUrl opens the photo at full resolution in the official viewer; previewUrl is GET /api/skraafoto/preview. No upstream URL and no token is ever returned. The server asks the Dataforsyningen STAC API with the operator's map.dhm token, one fixed query per direction, for the point snapped to a 10 m EPSG:25832 grid; answers are cached 24 h and X-CoreScope-Cache says hit (no upstream, neither STAC nor DHM, was asked), miss or none (outside Denmark: answered empty with no upstream call). Credit: Klimadatastyrelsen, Skråfotos, CC BY 4.0. 404 unless map.skraafoto.enabled and map.dhm has a token. (#737 M1)", Tag: "config",
			QueryParams: []paramMeta{
				{Name: "lat", Description: "latitude in decimal degrees, plain decimal", Type: "number", Required: true},
				{Name: "lon", Description: "longitude in decimal degrees, plain decimal", Type: "number", Required: true},
				{Name: "year", Description: "the collection's year, one of years; 2019 or later", Type: "integer"},
				{Name: "path", Description: "a line of sight to project: latA,lonA,latB,lonB, plain decimals, at least 1 m and at most map.dhm.profile.maxPathKm (default 80 km) long (#737 M3a)", Type: "string"},
				{Name: "ha", Description: "antenna height above the ground at A in metres, 0–100; only with path; default the profile's point height", Type: "number"},
				{Name: "hb", Description: "antenna height above the ground at B in metres, 0–100; only with path; default the profile's point height", Type: "number"},
			},
			Errors: []routeError{
				{Status: "400", Description: "Missing, repeated, malformed or unknown parameter, ha or hb without path, a path out of bounds, or a year the API does not have (no upstream call once the year list is cached)."},
				{Status: "404", Description: "map.skraafoto is not enabled, or map.dhm has no token."},
				{Status: "429", Description: "Per-client budget of searches not in the cache exceeded (map.skraafoto.searchRateLimitPerMin, default 30/min). Retry-After gives the seconds to wait."},
				{Status: "502", Description: "The STAC API failed or answered something unexpected; no upstream detail is returned and nothing is cached."},
				{Status: "503", Description: "The server-wide budget of uncached searches and previews per UTC day is spent (map.skraafoto.dailyCap, default 2000; Retry-After: until 00:00 UTC), or map.skraafoto.maxInFlight upstream calls (default 8) are already running (Retry-After: 5). No upstream call, not charged to the per-client budget."},
				{Status: "504", Description: "The STAC API timed out."},
			}},
		"GET /api/skraafoto/preview/{collection}/{item}": {Summary: "Reduced preview of one Skråfoto photo (JPEG)", Description: "One photo of GET /api/skraafoto/search as an image/jpeg of at most 1024 px on the long edge. The server reads only the tiles of one overview of the photo's Cloud-Optimized GeoTIFF on the Skråfoto CDN, by HTTP range requests, and re-encodes them; the CDN is never sent the token. collection is skraafotos<year> (2019 or later) and item a photo id of that year; the only query string is a zoom's. A photo no search has cached is looked up in the STAC API first. Previews are cached 7 days (map.skraafoto.cacheMB, default 64), served with Cache-Control: public, max-age=604800, and X-CoreScope-Cache says hit or miss. With zoom=1, x and y (#737 M3b) the image is a crop of at most 1024 px on the long edge around point (x, y) of the preview (the pixels of the search's point and path), cut 1:1 from a finer overview: the smallest at least four times the preview's (IFD2 of a real photo, about 0.3 m/px against the preview's 1.1). Only the tiles under the crop are read, at most 9, within the preview's byte budget. Near the photo's border the crop is moved inside it, so the point is off centre. X-CoreScope-Skraafoto-Marker is the point in the crop's pixels (x,y) and X-CoreScope-Skraafoto-Crop the crop in the preview's pixels (x0,y0,x1,y1), both to two decimals. Crops are cached with the previews, by the photo, the overview and the crop's box, whose origin is snapped to half a tile, so nearby points share one; they count against the same budgets. Credit: Klimadatastyrelsen, Skråfotos, CC BY 4.0. 404 unless map.skraafoto.enabled and map.dhm has a token. (#737 M1, M3b)", Tag: "config",
			QueryParams: []paramMeta{
				{Name: "zoom", Description: "1: a zoomed crop around (x, y) instead of the preview (#737 M3b); only with x and y", Type: "string", Enum: []string{"1"}},
				{Name: "x", Description: "the point's x in the preview's pixels, a plain decimal 0–1024 inside the preview; only with zoom", Type: "number"},
				{Name: "y", Description: "the point's y in the preview's pixels, a plain decimal 0–1024 inside the preview; only with zoom", Type: "number"},
			},
			Errors: []routeError{
				{Status: "400", Description: "Malformed collection or photo id, a query string other than zoom=1&x=&y= with each once, or a zoom point outside the photo's preview (no upstream call once the photo's frame is cached)."},
				{Status: "404", Description: "map.skraafoto is not enabled, or the photo does not exist."},
				{Status: "429", Description: "Per-client budget of previews not in the cache exceeded (map.skraafoto.previewRateLimitPerMin, default 120/min). Retry-After gives the seconds to wait."},
				{Status: "502", Description: "The STAC API or the CDN failed, or the photo is not a COG the preview (or the crop) can read within its bounds; nothing is cached."},
				{Status: "503", Description: "The daily budget (map.skraafoto.dailyCap) is spent or map.skraafoto.maxInFlight upstream calls are running, as for the search."},
				{Status: "504", Description: "The STAC API or the CDN timed out."},
			}},

		// Admin / system
		"GET /api/health": {Summary: "Health check", Description: "Returns server health, uptime, and memory stats.", Tag: "admin"},
		"GET /api/stats":  {Summary: "Network statistics", Description: "Returns aggregate stats (node counts, packet counts, observer counts). Cached for 10s.", Tag: "admin"},
		"GET /api/perf": {Summary: "Performance statistics", Description: "Returns per-endpoint API request timing, slowQueryCount (all instrumented API requests >100ms since perf reset) and slowQueries (last 20 with actual HTTP status). SQLite walSizeMB is measured from the filesystem; walPages remains null because the read-only server never checkpoints the WAL. packetStore.inserts counts transmissions newly admitted by live ingestion since store startup, excluding startup loads and observation-only updates. mem=1 adds the store memory breakdown, a full store walk: one scan at a time per server plus a 5 s cooldown after it, otherwise 429 with Retry-After. accessLog (only while the access log is on, #1283) counts access-log lines written, dropped and lost, and failed file operations (writeErrors).", Tag: "admin",
			QueryParams: []paramMeta{{Name: "mem", Description: "1 = include memoryBreakdown (rate-limited, see description)", Type: "string"}}},
		"GET /api/mqtt/status": {Summary: "MQTT source status", Description: "Returns per-MQTT-source connection state and counters (lastConnectUnix, lastPacketUnix, packetsTotal, etc.). Broker URL credentials (user-info, query, fragment) are masked in broker and lastError, and in a name that is a raw broker URL. Sourced from the ingestor stats file; empty list when unavailable. stale is true when the file's sampleAt is older than the /api/perf/io freshness threshold (5s) or unreadable, i.e. the rows are frozen; sampleAgeSec gives its age. (#1043, #160)", Tag: "admin"},
		"GET /api/perf/ws-clients": {Summary: "WebSocket client history", Description: "Returns open WebSocket connection counts, oldest first. range accepts 24h (default), 7d or 30d; other values return 400. Samples are one minute for 24h, five minutes for 7d and fifteen minutes for 30d, with the last clients count and maximum peak in each bucket. gapBefore marks interrupted sampling; missing periods are not zero-filled. persistence.enabled and persistence.healthy indicate whether the separate history journal is saving successfully. At most 30 days are retained; history survives server/container replacement when its data directory is retained and writable. No packet database writes.", Tag: "admin",
			QueryParams: []paramMeta{{Name: "range", Description: "24h (default), 7d or 30d", Type: "string"}}},
		"POST /api/perf/reset": {Summary: "Reset performance stats", Tag: "admin", Auth: true},
		// "POST /api/admin/prune" removed in #1283 (ingestor owns prune).
		"GET /api/debug/affinity": {Summary: "Debug neighbor affinity scores", Tag: "admin", Auth: true},
		"GET /api/backup":         {Summary: "Download SQLite backup", Description: "Streams a consistent SQLite snapshot of the analyzer DB (VACUUM INTO). Response is application/octet-stream with attachment filename corescope-backup-<unix>.db.", Tag: "admin", Auth: true},

		// Packets
		"GET /api/packets": {Summary: "List packets", Description: "Returns decoded packets with filtering, sorting, and pagination. since and until go by when a packet was first heard, bounds not included: one first heard before since and heard again later is left out (#1692). Without groupByHash, a since/until window that reaches packets no longer in memory (never loaded, or evicted and not passed by afterId) is read from the database; if that fails, the in-memory answer carries partial: true (#1533). The database read stops after packetsSqlFallback.timeoutSeconds (default 8) with the same partial answer, and at most packetsSqlFallback.maxConcurrent (default 2) run at once: a further one waits up to 1 s, then gets 429 with Retry-After (#1697).", Tag: "packets",
			QueryParams: append([]paramMeta{
				{Name: "limit", Description: "Max packets to return", Type: "integer"},
				{Name: "offset", Description: "Rows to skip (default 0). Negative or unparseable values use 0. Past the end: an empty page.", Type: "integer"},
				{Name: "sort", Description: "Sort field", Type: "string"},
				{Name: "order", Description: "Sort order (asc/desc)", Type: "string"},
				{Name: "type", Description: "Filter by packet type", Type: "string"},
				{Name: "excludeTypes", Description: "Comma-separated numeric payload types 0-15 excluded before pagination and total counting (raw and grouped). At most 16 entries and 64 characters; duplicates collapse. Empty means no exclusions; NULL payload types remain. Intersects with type; exclusion wins on overlap. Invalid/repeated parameters or combination with nodes return 400; single node is supported.", Type: "string"},
				{Name: "observer", Description: "Filter by observer ID", Type: "string"},
				{Name: "timeRange", Description: "Time range filter (e.g. 1h, 24h, 7d)", Type: "string"},
				{Name: "search", Description: "Full-text search", Type: "string"},
				{Name: "groupByHash", Description: "Group duplicate packets by hash", Type: "boolean"},
				{Name: "maxObservations", Description: "With expand=observations: the most observations in one answer (#1502), clamped to listLimits.expandedObservationsMax (default 20000). The page ends before the packet that would pass it but always holds one packet; a cut answer carries truncated: true and nextOffset. Answers under the cap are unchanged. Not a positive integer is 400 on every branch; the nodes= list never expands, so it ignores a valid value.", Type: "integer"},
				{Name: "afterId", Description: "Keyset cursor (#1502): only transmissions with an id above it, applied before offset, limit and total. Unlike offset, eviction of the oldest packets cannot move it. Not a non-negative integer is 400; a value above 0 with nodes or groupByHash=true is 400.", Type: "integer"},
				{Name: "nodes", Description: "Comma-separated public keys or node names (multi-node filter; exact, case-sensitive match). Entries are trimmed, empty entries are dropped and duplicates collapse. At most 50 distinct entries, 100 comma-separated entries and 4096 characters (#335); over any bound is 400 before any lookup. An all-empty list returns no packets.", Type: "string"},
			}, dagiParamMetas("Only ADVERT packets whose sender is in it; an unknown code is ignored, as an unknown area is. With a DAGI filter the response carries dagi.unpositionedHidden.")...),
			Errors: []routeError{
				{Status: "400", Description: "Invalid filter: malformed or repeated excludeTypes, excludeTypes combined with nodes, a nodes list over its bounds (50 distinct entries, 100 comma-separated entries, 4096 characters; #335), a maxObservations that is not a positive integer, or an afterId that is not a non-negative integer or is combined with nodes or groupByHash (#1502)."},
				{Status: "429", Description: "Too many database fallbacks at once (packetsSqlFallback.maxConcurrent, #1697). Retry after the indicated delay.",
					Headers: map[string]openAPIHeader{"Retry-After": {
						Description: "Seconds to wait before retrying. Matches retryAfter in the JSON body.",
						Schema:      &openAPISchema{Type: "integer"},
					}}},
			}},
		"GET /api/packets/{id}":       {Summary: "Get packet detail", Description: "Each observation carries snr, rssi and score: the firmware's packet score, 0-1000, null when the observer's software sent none or sends a constant one (client_version starting with meshcore-dev/meshcore-ha, which reports 1000 for every packet; its snr and rssi are kept) (#1397; POST /api/packets/observations carries it too).", Tag: "packets"},
		"GET /api/packets/timestamps": {Summary: "Get packet timestamp ranges", Tag: "packets"},
		"GET /api/prefix/suggest": {Summary: "Suggest a free repeater key prefix near a place (#1808)", Description: "Free prefixes for a new repeater at a place: summary counts and up to count suggestions, drawn at random among the free prefixes of bytes bytes (nothing is reserved; two callers get different picks). For 2 and 3 bytes the first byte is one the fewest repeaters in reach or not judged hold: free when there is one (first_byte_free true, #1959). keep is returned first while it may stay (free, and its first byte no more shared than the best). Cache-Control: no-store. " + prefixAPIRouteRules, Tag: "nodes", Response: schemaRef("PrefixSuggestResponse"),
			QueryParams: []paramMeta{
				{Name: "at", Description: "A point: <lat>,<lon> in decimal degrees, rounded to 3 decimals (about 100 m) before any use. Exactly one of at, postnr, kommune or near.", Type: "string"},
				{Name: "postnr", Description: "A postnummer (4 digits): its DAGI label point; a street postcode uses its group's. 400 place_kind_unsupported with DAGI off.", Type: "string"},
				{Name: "kommune", Description: "A kommunekode (4 digits, e.g. 0751): its DAGI label point.", Type: "string"},
				{Name: "near", Description: "A repeater's 64-hex public key: distance from its position as the node list has it (unrounded, as in the Prefix Tool; only the echoed place is rounded), plus its heard neighbours within two hops. A hidden, blacklisted or unknown key is 404 node_unknown alike.", Type: "string"},
				{Name: "reach", Description: "Reach in whole km, 1 to the site limit (maxHopDist x 111.32 km, rule.reach_max_km); absent: prefixApi.defaultReachKm (50), never above the site limit.", Type: "string"},
				{Name: "bytes", Description: "Prefix size: 1, 2 (default) or 3 bytes.", Type: "integer", Enum: []string{"1", "2", "3"}},
				{Name: "count", Description: "How many suggestions, 0 to prefixApi.maxCount (10); default 5. 0 gives the summary only.", Type: "integer"},
				{Name: "keep", Description: "A shown prefix (hex) to return first while it may still stay.", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "code place_missing, place_ambiguous, bad_point (also 0,0), bad_place, bad_node, bad_reach, bad_bytes, bad_count, bad_prefix, private_key_refused (a value longer than a public key), bad_path (an unclean path such as //api/prefix/check: refused, never redirected) or place_kind_unsupported (postnr or kommune with DAGI off).", Schema: openAPIRef("PrefixApiError")},
				{Status: "404", Description: "code place_unknown (no such postnr or kommune), node_unknown (no such repeater; a hidden or blacklisted key answers exactly the same) or disabled (prefixApi.enabled false).", Schema: openAPIRef("PrefixApiError")},
				{Status: "429", Description: "code rate_limited: prefixApi.perMinute for this address or prefixApi.globalPerMinute for all callers used up.", Schema: openAPIRef("PrefixApiError"),
					Headers: map[string]openAPIHeader{"Retry-After": {Description: "Seconds to wait before retrying.", Schema: &openAPISchema{Type: "integer"}}}},
				{Status: "503", Description: "code not_ready: the node list is not loaded yet, or, with prefixApi.inactiveDays above 0, there is no usable read of the archive of inactive nodes (none has succeeded since the server started, or the last good one is retention.nodeDays old or older). Nothing is answered or cached without it. The archive is read on ingest (at most every 30 s) and, while there is no usable read, by the request itself at most once per retry delay (1 s doubling up to 30 s), so the answer recovers as soon as the archive can be read; a request never waits for a read already running. A database without inactive_nodes has an empty archive.", Schema: openAPIRef("PrefixApiError")},
			}},
		"GET /api/prefix/check": {Summary: "Check a repeater key prefix or public key near a place (#1808)", Description: "Is this prefix, or the prefixes of this public key, free at the place? One result per size: status free, taken (a repeater in reach holds it) or not_judged (held only by a repeater with no known distance, a hidden one, a row whose role or name cannot be read or a key the last archive read has no row for, or a reserved first byte: choose another); the holders in reach, outside (at most 20, nearest first; outside_total counts all) and not judged; nearest_same_km, the nearest listed holder at any distance; first_byte_free for 2 and 3 bytes. key= answers 1, 2 and 3 bytes and leaves that key out of its own holders (a hidden key is not left out: its prefixes are not_judged with empty holder lists, as for any prefix only a hidden repeater or an unnamed row holds, so the answer does show that a hidden repeater holds its 3-byte prefix). Cache-Control: private, max-age=60 (no shared cache keeps a holder list past a hide). " + prefixAPIRouteRules, Tag: "nodes", Response: schemaRef("PrefixCheckResponse"),
			QueryParams: []paramMeta{
				{Name: "at", Description: "A point: <lat>,<lon> in decimal degrees, rounded to 3 decimals (about 100 m) before any use. Exactly one of at, postnr, kommune or near.", Type: "string"},
				{Name: "postnr", Description: "A postnummer (4 digits): its DAGI label point; a street postcode uses its group's. 400 place_kind_unsupported with DAGI off.", Type: "string"},
				{Name: "kommune", Description: "A kommunekode (4 digits, e.g. 0751): its DAGI label point.", Type: "string"},
				{Name: "near", Description: "A repeater's 64-hex public key: distance from its position as the node list has it (unrounded, as in the Prefix Tool; only the echoed place is rounded), plus its heard neighbours within two hops. A hidden, blacklisted or unknown key is 404 node_unknown alike.", Type: "string"},
				{Name: "reach", Description: "Reach in whole km, 1 to the site limit (maxHopDist x 111.32 km, rule.reach_max_km); absent: prefixApi.defaultReachKm (50), never above the site limit.", Type: "string"},
				{Name: "prefix", Description: "2, 4 or 6 hex digits. Exactly one of prefix or key.", Type: "string"},
				{Name: "key", Description: "A 64-hex public key (never a private key).", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "code place_missing, place_ambiguous, bad_point (also 0,0), bad_place, bad_node, bad_reach, bad_bytes, bad_count, bad_prefix, private_key_refused (a value longer than a public key), bad_path (an unclean path such as //api/prefix/check: refused, never redirected) or place_kind_unsupported (postnr or kommune with DAGI off).", Schema: openAPIRef("PrefixApiError")},
				{Status: "404", Description: "code place_unknown (no such postnr or kommune), node_unknown (no such repeater; a hidden or blacklisted key answers exactly the same) or disabled (prefixApi.enabled false).", Schema: openAPIRef("PrefixApiError")},
				{Status: "429", Description: "code rate_limited: prefixApi.perMinute for this address or prefixApi.globalPerMinute for all callers used up.", Schema: openAPIRef("PrefixApiError"),
					Headers: map[string]openAPIHeader{"Retry-After": {Description: "Seconds to wait before retrying.", Schema: &openAPISchema{Type: "integer"}}}},
				{Status: "503", Description: "code not_ready: the node list is not loaded yet, or, with prefixApi.inactiveDays above 0, there is no usable read of the archive of inactive nodes (none has succeeded since the server started, or the last good one is retention.nodeDays old or older). Nothing is answered or cached without it. The archive is read on ingest (at most every 30 s) and, while there is no usable read, by the request itself at most once per retry delay (1 s doubling up to 30 s), so the answer recovers as soon as the archive can be read; a request never waits for a read already running. A database without inactive_nodes has an empty archive.", Schema: openAPIRef("PrefixApiError")},
			}},
		"POST /api/packets/observations": {Summary: "Get observations for several packets", Description: "Returns the stored observations for up to 200 content hashes in one call: {\"hashes\": [...]} in, {\"results\": {\"<hash>\": [...]}} out. More than 200 hashes is 400. The request body is capped at 65536 bytes before it is parsed (#334) — a larger body is 413 regardless of its shape or of whether it declares a Content-Length, and the byte cap leaves roughly 17x headroom over a full 200-hash request, so the 200-hash limit is what a client actually meets first.", Tag: "packets",
			Errors: []routeError{
				{Status: "413", Description: "Request body over 65536 bytes (#334). Enforced before parsing, on bytes received, so it also applies to a chunked request with no Content-Length."},
			}},

		// Decode
		"POST /api/decode": {Summary: "Decode a raw packet", Description: "Decodes a hex-encoded packet without storing it. The request body is capped at 4096 bytes before it is parsed (#334) — a larger body is 413 regardless of its shape or of whether it declares a Content-Length. The largest frame the decoder can accept (header + transport codes + MAX_PATH_SIZE path bytes + MAX_PACKET_PAYLOAD payload bytes) is a ~520-byte body, so the cap leaves roughly 7x headroom.", Tag: "packets",
			Errors: []routeError{
				{Status: "413", Description: "Request body over 4096 bytes (#334). Enforced before parsing, on bytes received, so it also applies to a chunked request with no Content-Length."},
			}},

		// Nodes
		"GET /api/nodes": {Summary: "List nodes", Description: "Returns all known mesh nodes with status and metadata. Repeater/room rows carry the issue #672 usefulness metrics (traffic_share_score, bridge_score, coverage_score, redundancy_score), the composite usefulness_score + usefulness_grade, and relay-activity counters. See the Node schema.", Tag: "nodes",
			Response: schemaRef("NodeListResponse"),
			QueryParams: append([]paramMeta{
				{Name: "role", Description: "Filter by node role", Type: "string"},
				{Name: "status", Description: "Filter by status (active/stale/offline)", Type: "string"},
				{Name: "geoFilter", Description: "Overrides the deployment's geo_filter node-list default for this one request: \"1\"/\"true\" excludes nodes outside the configured geo_filter (unless foreign_advert-tagged), \"0\"/\"false\" returns every node regardless. Any other value (including omitting it) uses the deployment default — geo_filter applies to the node list unless config.json sets geoFilterExemptNodeList=true.", Type: "string"},
				{Name: "hasScope", Description: "Issue #1862. \"true\" keeps only nodes that have ever transported at least one region-scoped (TRANSPORT_FLOOD/DIRECT) packet; \"false\" keeps only nodes that never have. Backed by the same relay-activity signal as the Scopes tab's \"Repeaters Never Relaying Any Scope\" section — pair with role=repeater to match its exact semantics.", Type: "string"},
				{Name: "hashRegion", Description: "Issue #1862. Comma-separated region scope name(s) (e.g. \"eu,be\"; leading \"#\" optional, case-insensitive) — keeps only nodes that have transported at least one of them. Combines with hasScope as AND, not OR.", Type: "string"},
			}, dagiParamMetas("Only nodes whose position is in it; an unknown code matches nothing, as an unknown area does. With a DAGI param the response carries dagi.unpositionedHidden: the visible nodes without a usable position, which no DAGI filter matches (the whole list, not narrowed by the other filters).")...)},
		"GET /api/nodes/search":         {Summary: "Search nodes", Description: "Search nodes by name or public key prefix.", Tag: "nodes", QueryParams: []paramMeta{{Name: "q", Description: "Search query", Type: "string", Required: true}}},
		"GET /api/nodes/bulk-health":    {Summary: "Bulk node health", Description: "Returns health status for up to limit nodes in one call, each with its Heard By lists (directObservers / relayObservers, see HeardDirectObserver) and stats.avgSnr over direct receptions only. Each query's answer is cached for cacheTTL.analyticsRF (an area answer, which ignores limit, once for every limit; at most 32 queries and 16 MiB in all); between one and two TTLs old it is served while a background walk refreshes it, and an answer two TTLs old or older is walked again before it is served, so no answer is more than two TTLs plus one walk old. Each node's current name and its own observer's name, the blacklists and hidden observers are applied on every request (#2043).", Tag: "nodes", Response: schemaRef("BulkHealthResponse")},
		"GET /api/nodes/network-status": {Summary: "Network status summary", Description: "Returns counts of active, stale, and offline nodes.", Tag: "nodes"},
		"GET /api/nodes/timeline":       {Summary: "Map time machine: when each node was first and last heard", Description: "#1038 M5, one bulk read for the map time machine. Columnar: {today (UTC day number), generatedAt, k, n, r, la, lo, f, l, x}, one array per field, entry i of each is node i, sorted by f then full key. k is the shortest key prefix (8+ hex) unique across nodes and inactive_nodes, which GET /api/nodes/{prefix} resolves (a node only in inactive_nodes to its inactive 404); n name; r role; la, lo position (4 decimals); f UTC day number of first_seen (first heard by MeshView, not installed); l UTC day number of last_seen (the field /api/nodes serves as last_heard); x 1 when the stored position (before rounding) is outside every Danish DAGI kommune by more than 0.5 km (foreign_advert only when DAGI is off or unavailable). Over nodes and inactive_nodes: a key in both is one entry with the earlier f and the later l. Nodes without a position (NULL or 0) or without any date, and hidden identities, are left out. Cached 5 minutes per visibility generation; about 92 KB gzipped at 5,100 nodes.", Tag: "nodes"},
		"GET /api/nodes/{pubkey}": {Summary: "Get node detail", Description: "Returns full detail for a single node by public key, or by a prefix of at least 8 hex characters (#772 short URL): the one nodes row whose key starts with it, else the one such inactive_nodes row (answered as that key's #199 404), 409 when two rows of the table searched match. For repeater/room nodes this includes the issue #672 usefulness axes + composite score/grade (see the Node schema). recentAdverts is the chronological list; with include=advertRoutes, recentAdvertsByRoute and advertCounts (#2073) split the node's adverts into flood / zero_hop / mixed, advertIntervals (#245) estimates the flood and zero-hop advert intervals, and the ADVERT rows of recentAdverts carry route_class. A 404 for a key with no nodes row (#199) is {error, inactive_node?, observer?}: inactive_node {public_key, name, role, last_seen, first_seen} is the inactive_nodes row when retention retired the node (no advert in retention.nodeDays; last_seen is the last advert), observer {id, name, last_seen} is the observers row when the key uploads as an observer. Both are omitted for an unknown key and for a blacklisted or hidden identity. replacement (#1340 M3, optional, NodeReplacementHint) is the replaced-hardware hint, on the 200 answer and with inactive_node on the 404. node.prefix_partners (#1787, repeaters only, absent when there is none): per prefix size (bytes 1 or 2) another repeater with the same first key bytes, both in the hash-collisions list for that size (#1807: role repeater, hash size known and at least the prefix size), that has a first-hop neighbour in common with the node or is its neighbour in the stored neighbour edges (as hash-collisions counts them, #1807), from the hash-collisions recompute's index: bytes, prefix, public_key, name, dist_km, common_neighbors, are_neighbors (null: unknown) and others (further partners); the one named has the most neighbours in common, then is the nearest. Hidden nodes and neighbours are neither named nor counted.", Tag: "nodes", Response: schemaRef("NodeDetailResponse"),
			QueryParams: []paramMeta{
				{Name: "include", Description: "Opt-in extras, comma-separated (the parameter may also repeat). advertRoutes (#2073): adds recentAdvertsByRoute, advertCounts, advertIntervals (#245) and route_class on the recentAdverts ADVERT rows. That costs a scan of all the node's ADVERT rows (cached per node for up to 30 s), so only the node page asks for it; without it the response has neither field and no route_class. Unknown values are ignored. Hidden identities never get the extras.", Type: "string"},
			}},
		"GET /api/nodes/{pubkey}/clock-skew": {Summary: "Get node clock skew", Description: "Per-node clock-skew analysis derived from ADVERT advert-timestamps vs observation times, calibrated per observer (see ClockSkewEngine). samples is the full per-advert time series in chronological order (sparkline data) by default. Fase 5.2b's sample_limit trims that array before it's sent to the client — it only reduces JSON serialization/payload/client-decoding cost, not the server-side computation or allocation that already produced the full samples slice. A node without clock data answers 404; with optional=1, as the node page asks (#1745), it answers 200 {noData: true} instead. A hidden node answers 404 either way.", Tag: "nodes",
			QueryParams: []paramMeta{
				{Name: "sample_limit", Description: "Trims samples to at most the N most-recent entries, chronological order preserved. Omitted, non-numeric, or negative: unchanged, every sample returned (legacy default). 0: samples is omitted from the response entirely. N at or above the current sample count: unchanged, every sample returned. sampleCount and every other field are unaffected regardless of sample_limit.", Type: "integer"},
				{Name: "optional", Description: "1 (#1745, the node page): a node without clock data answers 200 {noData: true} instead of 404. Any other value, or none: the 404."},
			}},
		"POST /api/my-mesh/summary": {Summary: "My Mesh summary", Description: "Body {keys: [pubkey, …]}: everything the My Mesh cards need, for up to accounts.maxMyNodes (200) distinct keys in one read-only request (#1303 M1), instead of one /api/nodes/{pubkey}/health call per card. Keys are 64 hex characters, any case; duplicates are collapsed and the answer keeps the request order. An unknown, blacklisted, hidden-prefix or otherwise hidden key answers exactly {key, found:false}. stats, activity24h and the Heard By counts are those of /health; heard.top lists at most 5 direct observers, hidden observers removed. advertIntervals is set for repeaters and rooms; at most 24 cold advert scans run per request and the rest answer pending:true (ask again). Same-origin JSON only.", Tag: "nodes", Response: schemaRef("MyMeshSummaryResponse"),
			Errors: []routeError{{Status: "403", Description: "Not a same-origin JSON request."}, {Status: "413", Description: "More distinct keys than accounts.maxMyNodes."}, {Status: "500", Description: "A visibility or node lookup failed; nothing unfiltered is returned."}}},
		"GET /api/nodes/{pubkey}/health":    {Summary: "Get node health", Description: "Health of one node: stats, recent packets, the rolling 24 h activity and its Heard By lists. directObservers received the node's own transmission; relayObservers saw only other evidence (see HeardDirectObserver). Both lists describe observed routing evidence, not radio range.", Tag: "nodes", Response: schemaRef("NodeHealthResponse")},
		"GET /api/nodes/{pubkey}/paths":     {Summary: "Get node routing paths", Tag: "nodes"},
		"GET /api/nodes/{pubkey}/analytics": {Summary: "Get node analytics", Description: "Per-node packet counts, timing, and RF stats. timeRange is the requested range; coverage describes the effective UTC retained-history interval, partial/loading status and reason (late_evicted_observations counts observations of evicted transmissions heard more than 1 h after their first_seen, which never move coverage.from). Rates and packet arrays use that interval; zero supported duration yields zero rates. This is not radio uptime.", Tag: "nodes"},
		"GET /api/nodes/{pubkey}/analytics/summary": {Summary: "Get node analytics summary", Description: "Light sibling of /analytics: requested timeRange, effective UTC retained-history coverage, and computedStats. No node object, clockSkew, or heavy display arrays. Shares coverage, packet membership and computed statistics with the full endpoint for the same pubkey/days/instant. Partial/loading/unknown history is explicit; rates use coverage.seconds, not the requested days. Zero supported duration yields zero rates. This is available store data, not measured radio uptime.", Tag: "nodes",
			QueryParams: []paramMeta{
				{Name: "days", Description: "Time window in days, 1-365. Default 7.", Type: "integer"},
			}},
		"GET /api/nodes/{pubkey}/hop_analytics": {Summary: "Get node hop-count analytics", Description: "Issue #1812. For each recent transmission that passed through this node as a relay, its hop-count AT THIS NODE — the node's own 0-based index within the packet's resolved relay path, i.e. the number MeshCore firmware compares against flood_max/flood_max_advert/flood_max_unscoped in allowPacketForward. Deliberately not the same number as /analytics' hopDistribution field, which is path length to whichever observer reported the packet (a different, unrelated distance). Only transmissions with a resolved relay path are included.", Tag: "nodes", Response: schemaRef("NodeHopAnalyticsResponse"),
			QueryParams: []paramMeta{
				{Name: "days", Description: "Time window in days, 1-365.", Type: "integer"},
			}},
		"GET /api/nodes/{pubkey}/scope-check":      {Summary: "Recommended scopes for where a node stands", Description: "#1035 M2. For a repeater or room with an advertised position in Denmark: the region scopes meshguide.dk recommends there (postal scopes only on Fyn and Sjælland, where meshguide has postnumre) and dk, next to the node's default scope and, when an observer reported it, its configured allow-list. defaultSource says where the default comes from: confirmed (the firmware reported it, defaultConfirmedAt; * = none set), advert (the newest flood advert, defaultAdvertAt: unscoped = none, a transport code this instance has no region name for = undecoded) or inferred (nodes.default_scope from an earlier named advert); absent when nothing is known. Information only, never a verdict on the node. applicable is false with notApplicable role (companion, sensor), position (no advertised position) or outside (not in a DAGI postnummer). Rules from the vendored meshguide.dk commit named in source; source.url is the page to link to (scopeCheck.meshguideUrl). 404 for an unknown, hidden or blacklisted node and while dagi.enabled is off.", Tag: "nodes"},
		"GET /api/nodes/{pubkey}/declared-regions": {Summary: "Declared-region reports for a node", Description: "Issue #126. The regions this repeater told mobile collectors it lets flood, one report per answer, newest reported_at first, at most 100 (truncated=true when older reports exist). Each report: collector (an opaque number valid only within this response; collector keys and positions are never served), regions ([] = the repeater answered and floods nothing, with empty=true), truncated (the app's hint), reported_at (collector clock), ingested_at (ingest clock), repeater_clock (the repeater's RTC seconds as reported, or null), has_position. Reports are the collectors' claims, not authoritative. 404 unless clientRegions.enabled; 400 for a key that is not 64 hex; 404 for a blacklisted or hidden node. See docs/client-regions.md.", Tag: "nodes"},
		"GET /api/nodes/{pubkey}/reach": {Summary: "Get per-node Reach", Description: "Observed directional links and direct observers from matching path observations in the requested window, not a measure of radio range. Requires a full 64-hex pubkey. Hidden or unknown targets return 404; hidden neighbours are omitted. The all-time neighbour count and rank come independently from the shared /api/reach-rank snapshot. At most 200,000 matching observations are selected. V3 alone retries newest first when the cap is exceeded, using only the second query's snapshot and truncation flag. Uncapped and V2 legacy scans remain unordered. Cached for 5 minutes per node and window, with visibility and rank applied on every serve. (#1418)", Tag: "nodes", Response: schemaRef("NodeReachResponse"),
			QueryParams: []paramMeta{{Name: "days", Description: "Lookback in days, default 7; clamped to 1-30. Non-numeric values use the default.", Type: "integer"}},
			Errors: []routeError{
				{Status: "400", Description: "The public key must have exactly 64 hexadecimal characters."},
				{Status: "404", Description: "The target is unknown or hidden."},
				{Status: "429", Description: "Too many concurrent cold Reach builds. Retry after the indicated delay.",
					Schema: openAPIRef("NodeReachBusy"),
					Headers: map[string]openAPIHeader{"Retry-After": {
						Description: "Seconds to wait before retrying. Matches retryAfter in the JSON body.",
						Schema:      &openAPISchema{Type: "integer"},
					}}},
				{Status: "500", Description: "Reach computation or live visibility failed. No partial report is cached."},
			}},
		"GET /api/reach-rank": {Summary: "Reach leaderboard", Description: "Nodes ranked by all-time neighbour count: distinct neighbours over valid neighbor_edges rows (both endpoints 64-hex pubkeys, not equal; within the ingestor's edge retention) — a historical count, not a measure of radio quality, range or traffic. Only nodes with a Reach page (node row, or named observer row) that are not blacklisted or hidden are ranked. Rank is competition ranking (1, 1, 3) with ties listed in pubkey order; a search or page never renumbers. Served from a shared snapshot (60s TTL, refreshed in the background) that also backs the Rank on /api/nodes/{pubkey}/reach; snapshot_at is when it was read.", Tag: "nodes",
			QueryParams: []paramMeta{
				{Name: "q", Description: "Case-insensitive substring of node name or pubkey (max 64 characters)", Type: "string"},
				{Name: "offset", Description: "Rows to skip within the (filtered) list; non-negative (default 0)", Type: "integer"},
				{Name: "limit", Description: "Rows per page (default 50; above 100 → 100; zero, negative or non-numeric → 50)", Type: "integer"},
			}},
		"GET /api/nodes/{pubkey}/requests":  {Summary: "Requests to a repeater, room server or sensor", Description: "Public totals per destination byte over repeaterRequestStats.windowDays (default 7, range 1-14). Returns prefix, windowDays, coverageHours (number of included UTC hour starts proven covered by the startup history or by live ingest since the startup poll cursors were read, whichever starts earlier, including the current hour; zero if none are proven), requests, logins (every ANON_REQ to the byte: the kind is encrypted, so failed logins and anonymous regions, owner or clock requests count too), responses, requestsPerDay, loginsPerDay, responsesPerDay, flood, direct, floodShare (0-1), relays, airtimeMsPerDay, percentile (percent of visible repeaters strictly below this count), ambiguous (including blacklisted, hidden, inactive or observer-only keys and keys with unreadable metadata), sharedPrefix (other visible current nodes), distinctRequesters, requesters and incomplete. Daily rates divide by the full configured window even when history is partial. The top 10 sender bytes each have prefix and requests. At listRequestersFromPerDay (default 100), with the window start proven covered and no REQ from the byte predating the candidate key's earliest login to that destination byte in the window, a visible identity can add requestsPerDay, floodShare, airtimeMsPerDay, pubkey, name, knownExit and matchedBy (login-prefix: probable, not authenticated). Multiple logged-in keys give sharedPrefix true and timing-eligible visible candidates together, with one count for the byte; if no candidate qualifies, only prefix and count are returned. A counter cap sets incomplete and suppresses names. receiver (#1769) splits requests into couldBeThisNode, probablyOtherNode and unknown, which add up to requests, plus incomplete: the last hop of a direct REQ path (2 or 3 bytes, naming exactly one known repeater or room server that is not blacklisted or hidden; never a flood path) is next to the receiver, so this node could be it when it is a resolved neighbour of that hop, and probably another node when a node in sharedPrefix is and this one, well known (3 visible neighbours, 20 sightings, first seen 7 days ago), is not. Every request without such a hop of its own is unknown. Evidence, not proof. Aggregates cached 30 s. Disabled, unknown, hidden or other roles return 404. Metadata errors return 503.", Tag: "nodes"},
		"GET /api/analytics/requests":       {Summary: "Who asks the most, and which prefixes are asked the most (#1548)", Description: "Network-wide tables from the counters of GET /api/nodes/{pubkey}/requests, over repeaterRequestStats.windowDays. Every row is a key prefix (one byte), never a proven node. Returns windowDays, coverageHours, incomplete, rowLimit (50), senders {total, rows} and receivers {total, rows}, most requests first. A sender row has prefix, requests, requestsPerDay, floodShare, airtimeMsPerDay, receivers (receiver prefixes asked), topReceivers (its five busiest: prefix, requests, nodes, nodeCount, ambiguous, and the pair's sender or senderCandidates) and name. Sender totals are summed over every pair, not over the ten senders each receiver keeps. A receiver row has prefix, requests, requestsPerDay, floodShare, airtimeMsPerDay, senders (distinct sender prefixes), topSender (prefix, requests, sender or senderCandidates), nodes (at most five current nodes with the prefix that are not blacklisted: pubkey, name, role, nameHidden), nodeCount, ambiguous (more than one key known, hidden, blacklisted, inactive and observer-only keys included) and probableReceiver (#2064): a guess from the routes, apart from the counts, of the node or the two or three nodes (nodes: entries shaped like those in the row's nodes, not limited to the five listed there) the most requests point to, and how many requests that is (requests, never the node's own count; incomplete when last hops hit the hourly cap). A request points to the keys with the receiver's byte that are resolved neighbours of its direct route's last 2/3-byte hop, when they are one to three and all listed and visible; otherwise it points nowhere, without saying why. Left out below 20 requests or 10 percent of the row; never in GET /api/nodes/{pubkey}/requests. Pair names follow the node page's naming rule exactly; a row's name is given only when every named pair names the same single key and those pairs hold at least repeaterRequestStats.nameMinSharePercent (default 50) percent of its worst-case total, exactly at the limit included (0 drops this condition). This total adds to the row's requests all requests without a retained pair at each receiver that heard its sender prefix. The reported counts do not change; receivers and requests in the name say for how much of the row it holds. Visibility is checked on every request; counters are cached 30 s. An incomplete answer does not by itself omit a sender row name; topReceivers keep their own pair names. A receiver row stays whoever holds the prefix. Keys on nodeBlacklist or observerBlacklist are never named or listed, but count for ambiguous. Unlike every other endpoint, a node hidden by hiddenNamePrefixes (its node, inactive or observer name) is named and listed here by the same rule, with nameHidden true on its entry, so nobody can hide the airtime they spend asking other people's nodes by renaming; its node page still answers 404. Region, area and time filters do not apply. 404 when request statistics are disabled; 503 on a metadata error.", Tag: "analytics"},
		"GET /api/nodes/{pubkey}/neighbors": {Summary: "Get node neighbors", Description: "Returns the queried node's first-hop neighbors with affinity scores and observation metadata (count, SNR, distance, observers). Ambiguous edges carry candidate pubkeys.", Tag: "nodes", Response: schemaRef("NodeNeighborsResponse")},

		// #1645 M1
		"GET /api/analytics/automatic-senders": {Summary: "Channel messages that arrive at a steady rhythm (#1645)", Description: "Off by default (automaticSenders.enabled); while off it answers exactly like an unknown API path (404 {error}). The #474 round-3 periodic rule runs in server memory on live GRP_TXT traffic: a message decrypted here with a sender name has the stream key of that sender name on its channel (#1794), whichever repeater relayed it first; any other message has the key of the channel hash byte, the route class and the first repeater prefix as heard (with its width), and heard directly (no path) is its own key. Each message has one key. Payload size is shown as typicalBytes but never splits a key. An entry is listed when the rule finds rule.minPulses well-spaced messages with a period in rule.minPeriodSec..rule.maxPeriodSec and a chance of at most rule.maxChance; since is the first message of that chain. It is running while the train is tracked and stops after three missed messages or 60 min of quiet (stoppedAt). A restart of the same key within automaticSenders.mergeGapHours joins the entry and counts a break. An entry leaves windowDays after its last message, or sooner when the store no longer holds its packets (coverageFrom). Entries come running first, then by lastSeen, newest first; at most maxEntries (default 500): a full list drops its oldest stopped entry, and when every entry is running new ones are refused and truncated is true. coverageReduced is true when a capacity limit (queue, normalizer, key table, dedup, reorder buffer) cut evidence within windowDays. warmingUp is true until the worker has rebuilt from the store after the startup load. A rebuild gives the same entries as the live run, except when an observer's clock runs further ahead than automaticSenders.limits.settle (default 30 s): an entry's `id` and `since` can then differ after a restart, and past limits.reorderDelay (default 60 s) it can count one message less. Excluded channels (rule.excludedHashes, default the hash of #wardriving) are never fed to the rule; a hash byte excludes every channel name with that hash. messages counts the chain that got the entry listed (since) and every message after it. senders, typicalBytes, samplePackets and channelName start at the detection: the chain's messages before it count in messages only, so an entry whose decrypted messages all fell in the chain has no channelName or senders yet. channelName is given only when a message of the entry was decrypted here, else only channelHash. firstHop is the raw prefix; on a sender's key, firstHop, routeClass and heardDirectly are those of the first repeater that relayed most of its messages since the detection first (a tie keeps the one shown; at most 16 repeaters are counted per entry), and each run shows its own; groupId (the id of the oldest entry of the same key) groups the runs of one key. firstHopNode names it only when exactly one known repeater has that prefix, no hidden key shares it, and that repeater is not hidden (nodeBlacklist, observerBlacklist, hiddenNamePrefixes, a hidden advert). senders are names from decrypted messages only, at most 3, never a hidden-prefix name or the name of a hidden node or blacklisted observer. samplePackets are the newest packet hashes still stored, at most 20. Visibility is applied on every request; the rest is cached 30 s. A steady rhythm is not proof of anything: weather and ping bots are listed too. #1804: replyRule, totals and senders add senders that answer commands (automaticSenders.replyBots, on with the section unless replyBots.enabled is false); see AutomaticSendersReplyRule for the rule. Group messages carry no sender key, so a sender is its exact decrypted name. Unreadable channels are only counted (totals.unreadableMessages): nothing can be found there. A row says what was measured, never what a sender is. Region, area and time filters do not apply. 503 on a metadata error.", Tag: "analytics", Response: schemaRef("AutomaticSendersResponse")},

		// Analytics
		"GET /api/analytics/rf": {Summary: "RF analytics", Description: "SNR/RSSI distributions and statistics.", Tag: "analytics"},
		"GET /api/analytics/topology": {Summary: "Network topology", Description: "Hop-count distribution and route analysis. Hops follow the firmware path limits (#1033): a path over 63 hops or 64 bytes of hashes (Packet::isValidPathLen) is left out, and a TRACE counts its completed hops (the SNR bytes in its header), not its planned route. perObserverReach[].rings[] carry nodeCount, the ring's size, and every node of the ring. With reach=shown (the form the Analytics page asks for) a ring's nodes are cut to its 8 most heard, the ones the page draws (nodes are sorted by count, then hop), after hidden nodes left it; nodeCount stays the ring's full size (#2043).", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "reach", Description: "shown: only the first 8 nodes of each perObserverReach ring (the ones the Analytics page draws). Anything else or omitted: every node (#2043). nodeCount is always the ring's full size.", Type: "string", Enum: []string{"shown"}},
			}},
		"GET /api/analytics/channels": {Summary: "Channel analytics", Description: "Message counts and activity per channel.", Tag: "analytics"},
		"GET /api/analytics/distance": {Summary: "Distance analytics", Description: "Geographic distance calculations between nodes.", Tag: "analytics"},
		"GET /api/analytics/hash-sizes": {Summary: "Hash size analysis", Description: "Distribution of hash prefix sizes across the network. The selected window bounds total, distribution, hourly and topHops by when each packet was first seen. Repeater and adopter statistics span all retained history. A node's hash size in distributionByRepeaters, multiByteNodes and oneByteNodes is the one its node badge shows (the node API's hash_size: its newest size-declaring advert, else the remembered size; a zero-hop direct advert with path byte 0x00 declares nothing), so an unknown width is in none of the lists (#1788). oneByteNodes: the nodes whose hash size is 1, under the same region and area filters as multiByteNodes; its repeaters are as many as distributionByRepeaters' 1-byte figure. oneBytePackets counts the node's own 1-byte adverts in the window, lastAdvert is its newest advert. Hidden identities are left out of multiByteNodes and oneByteNodes, not of distributionByRepeaters. multiByteCapability is the whole network's in every scope (region, area/DAGI or window): a node's capability, taken from the unscoped result (#2097).", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "window", Description: "Relative window: 1h, 24h/1d, 3d, 7d/1w or 30d (default: all retained data)", Type: "string"},
				{Name: "from", Description: "RFC3339 start. An explicit from or to takes precedence over window.", Type: "string"},
				{Name: "to", Description: "RFC3339 end. An explicit from or to takes precedence over window.", Type: "string"},
			}},
		"GET /api/analytics/hash-collisions": {Summary: "Hash collision detection", Description: "Identifies repeaters sharing hash prefixes, per path hash size (by_size 1, 2, 3). Each collision also carries its pairs (#1786): min_dist_km and closest_pair (the closest pair with a known distance, null without one), max_common_neighbors (the most first-hop neighbours a pair shares in the stored neighbour edges: the neighbor_edges rows the ingestor writes (sender and first repeater, observer and last repeater of a flood path, two repeaters next to each other in a path with 2- or 3-byte hashes), unambiguous and unguessed (not resolved), with count >= 5 and score >= 0.1; not the live /api/analytics/neighbor-graph or the node page's neighbours (#1807), so the numbers can differ; null when no pair has neighbour data), pairs (at most 5, best first: a, b, dist_km, common_neighbors, are_neighbors; null means unknown, never 0) and pair_count (all pairs). classification follows min_dist_km (local < 50 km, regional < 200 km, distant otherwise, incomplete without a distance); max_dist_km is still the two farthest members. collisions are ordered by max_common_neighbors, then min_dist_km. Hidden and blacklisted nodes are left out of the nodes, pairs, distances and neighbour counts.", Tag: "analytics"},
		"GET /api/analytics/subpaths":        {Summary: "Subpath analysis", Description: "Common routing subpaths through the mesh.", Tag: "analytics"},
		"GET /api/analytics/subpaths-bulk":   {Summary: "Bulk subpath analysis", Tag: "analytics"},
		"GET /api/analytics/subpath-detail":  {Summary: "Subpath detail", Tag: "analytics"},
		"GET /api/analytics/neighbor-graph":  {Summary: "Neighbor graph", Description: "Full neighbor affinity graph for visualization.", Tag: "analytics"},
		"GET /api/analytics/relay-airtime-share": {Summary: "Relay airtime share per payload type", Description: "Overview tab's Relay Airtime Share. Each distinct packet (deduplicated by content hash) scores LoRa Time-on-Air of its raw bytes × the number of distinct repeaters (and room servers) named in its resolved paths, under the assumed preset returned in preset (config analytics.loraPreset). That count is the resolved-path index of the transmission: the repeaters identified in the paths the observers heard and, for a packet sent along a known route, the repeaters still ahead in its path, heard or not; a hop prefix that fits several repeaters counts only when the neighbour graph leaves one candidate next to a neighbouring node in the path or to the observer; a hop no repeater can be named for is not counted. The originator's own TX is excluded. rows[] = {payload_type, type, route_class, count, count_pct, score, airtime_pct}, sorted by airtime_pct desc. type is the numeric payload type; payload_type is a display label and may change. ADVERT is split into up to four rows that all have type 4, classified from transmissions.route_mask (every raw route type observed for the content hash, independent of ingest order): route_class \"flood\" (only route 0/1 seen, label \"ADVERT (flood)\"), \"zero_hop\" (only route 2/3, label \"ADVERT (zero-hop)\"), \"mixed\" (the same payload was seen on both flood and zero-hop routes, e.g. a contact re-shared as a zero-hop advert; label \"ADVERT (mixed)\"; counted once, with all of its relays) and \"legacy\" (no usable route, label \"ADVERT\"; node detail's route_class calls the same bucket \"unknown\", one classifier). Rows whose route_mask is not backfilled yet fall back to the legacy first-inserted route_type; route_mask_backfill {status: pending|backfilling|complete, remaining} reports whether that fallback is still in use: complete only when no transmission lacks a mask and this server has read every backfilled mask (the server picks them up while running); remaining counts rows without a mask, or, once none are left, an upper bound on the transmissions this server has not re-read yet (null while it cannot be counted). route_class is null on every other row, so key rows by (type, route_class), never by type alone. Time-on-Air uses the frame of the first inserted observation, so its length (path bytes, transport codes) can still depend on ingest order. count_pct and airtime_pct are shares of total_count and total_score (nanoseconds). Payload Type Mix (/api/analytics/rf payloadTypes) is not split. groups (#1966, absent when analytics.airtimeGroups.enabled is false) puts every packet scored into exactly one group: {state: ok|counting|short, totalScore (== total_score), coveredHours, shortWindow, shortSpan, keys: [fetch_often, fetch, adverts_beyond, adverts, readable, wardriving, unknown, paths, other], totals[] (nanoseconds in keys order, adding up to totalScore), days[] {date (UTC), partial, total, scores[], apart}, daysLeftOut, apartPct, fetch {pairs, oftenPairs, perDay, flood, direct, senders, receivers}, adverts {nodes, nodesBeyond, perDay}, costs, hours}. fetch.flood and fetch.direct (#1977) are {packets, score, toaNs}: every REQ, RESPONSE and ANON_REQ by how it was sent, to the whole mesh (routes 0/1, or seen both ways by route_mask) or along a known route (2/3), so their packets add up to the fetching packets and their scores to fetch_often + fetch; toaNs is the time on air of one transmission of the part's average frame. Known-route packets are heard by few observers, so their score is too low. fetch.senders and fetch.receivers (#1977) are the ten first bytes that ask and are asked with the most airtime, [{prefix, requests (REQs), score (every fetching packet of its pairs)}], by score, then requests, then prefix; a byte shared with a hidden identity is listed like any other, as the request statistics list it. costs (#1977, Tools › What does a message cost?) is what one packet costs, from the same walk: {minMessages (50), scopes[] {kind: none|named|other, name (named only, from the server's hashRegions list), messages, repeaters, airtimeNs}, scopesUnder, advert, private, fetchFlood, fetchDirect, channelData}. repeaters and airtimeNs are {low, median, high} (25th, 50th, 75th percentile) of the distinct repeaters counted per packet and of its score, from fixed histograms: repeaters exact up to 254, airtimeNs the middle of a 0.25 s bucket up to 32 s, 1 s up to 160 s. scopes are readable channel messages (GRP_TXT the server read, #wardriving left out) sent by flood: none is route 1, or route 0 with transport code 0; named is a scope_name in the server's list; other is every other scoped message (a name the list does not hold, or none resolved); the most airtime first, each with at least minMessages messages; scopesUnder counts those with fewer. advert (spreading adverts), private (TXT_MSG sent by flood) and fetchFlood (fetching sent to the whole mesh) are null under minMessages. fetchDirect equals fetch.direct. channelData {minBytes, maxBytes, minNs, maxNs} is the calculated time on air of one transmission of a picture sent as channel data (144-161 bytes) under preset. hours (#1977) is {keys: [fetch, adverts, readable, unknown, rest], scores (24 rows, one per UTC hour of the day, nanoseconds in keys order), days (24: the UTC days that hold a scored packet in that hour)}: fetch is fetch_often + fetch, adverts is adverts_beyond + adverts, rest is wardriving + paths + other; scores[h][k] / days[h] is the group's airtime in that hour on a day with data; days apart are in neither; the client shifts the hours to its own offset. A day is apart (#1977) when it is in a stretch of consecutive UTC days apart from the newest one whose days together hold under apartPct (1) % of the busiest day's airtime, over every day that holds packets: days a few packets with old times make. The days chart, the period of Tools › What does a message cost? and the hours leave days apart out; their airtime stays in totals and days[]. coveredHours are the UTC hours in the window that hold at least one scored packet; averages run over coveredHours / 24 days. state is short under 24 covered hours: then no pair asks often, adverts_beyond is folded into adverts and days is empty; shortWindow says whether the window itself is shorter than a day; shortSpan (only when short) whether the time counted, from the window's start or the first packet held when later to the window's end, is under a day, so waiting adds hours (false: the packets fall in fewer than 24 hours of a longer time). days lists only UTC days that hold packets, the newest 31, oldest first; daysLeftOut counts the older ones (their airtime stays in totals); partial is a day not wholly inside the time counted. A pair is (asker byte, asked byte) from the frame and asks often at perDay REQs a day or more over coveredHours / 24 days; adverts_beyond is a node's spreading adverts beyond perDay in one UTC day, counted per node and day whatever the store's order; wardriving is GRP_TXT the server read in #wardriving, out of readable; hidden identities (the hidden snapshot's keys and the config's blacklists) are in no pair or node count. Cached in the RF analytics cache (60s default), per hidden set.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "window", Description: "Relative window: 1h, 24h/1d, 3d, 7d/1w or 30d (default: all loaded packets)", Type: "string"},
				{Name: "from", Description: "RFC3339 start; if from or to is given, window is ignored (an unparseable value leaves that bound open)", Type: "string"},
				{Name: "to", Description: "RFC3339 end; if from or to is given, window is ignored (an unparseable value leaves that bound open)", Type: "string"},
			}},
		"GET /api/analytics/advert-intervals": {Summary: "Mesh-wide estimated advert intervals", Description: "#245 M2: the flood and zero-hop advert intervals the nodes run with, estimated per node exactly as node detail's advertIntervals (include=advertRoutes) - the newest 20 flood and 20 zero-hop adverts, the same classifier and estimator, snapped to the firmware's settable values (flood.advert.interval whole hours 3-168, advert.interval even minutes 60-240 or the 2-minute new-install default). Counts only nodes in the node list with at least one ADVERT; hidden identities are left out. Distributions (buckets) hold medium and high confidence estimates; low confidence, irregular, too few and not observed are counted beside them. No zero-hop adverts means the zero-hop interval is 0 (off) or no observer hears the node directly, so it is reported as not observed. Computed once per analytics cycle by a background pass over the database (config analytics.recomputeIntervalSeconds.advertIntervals, #492 pauseWhenIdle applies to it); every request, filtered or not, is answered from that snapshot.", Tag: "analytics", Response: schemaRef("AdvertIntervalAnalyticsResponse"),
			QueryParams: append([]paramMeta{
				{Name: "region", Description: "Comma-separated region (IATA) codes: only nodes whose sampled adverts an observer in one of them heard.", Type: "string"},
				{Name: "area", Description: "Configured area key: only nodes whose position lies in the area (unknown key: 400).", Type: "string"},
			}, dagiParamMetas("Only nodes whose position is in it (unknown code: 400).")...)},
		"GET /api/analytics/advert-intervals/bucket": {Summary: "Nodes of one advert interval bucket", Description: "#896: the nodes one Flood or Zero-hop bucket of GET /api/analytics/advert-intervals counts, by the same rule (medium/high confidence estimates, keyed by interval_s and snapped) over the same snapshot rows and region/area filter. Served from the published analytics snapshot only: 503 before the first one, never a database scan. Identities the instance hides (node or observer blacklist, hidden-name prefix on the node, inactive-node or observer name, checked at serve time) are withheld: counted in withheld, never listed; nodes stays the histogram's count. Sorted by name case-insensitively, then name, then key. These are observed estimates, not confirmed firmware settings.", Tag: "analytics", Response: schemaRef("AdvertIntervalBucketResponse"),
			QueryParams: []paramMeta{
				{Name: "class", Description: "Route class of the distribution.", Type: "string", Required: true, Enum: []string{advertClassFlood, advertClassZeroHop}},
				{Name: "interval_s", Description: "The bucket's interval_s (a positive integer; unsnapped buckets can lie above 168 h).", Type: "integer", Required: true},
				{Name: "snapped", Description: "The bucket's snapped.", Type: "boolean", Required: true},
				{Name: "region", Description: "As GET /api/analytics/advert-intervals.", Type: "string"},
				{Name: "area", Description: "As GET /api/analytics/advert-intervals (unknown key: 400).", Type: "string"},
				{Name: "kommune", Description: "As GET /api/analytics/advert-intervals (unknown code: 400); likewise landsdel, dkregion and postnr.", Type: "string"},
				{Name: "offset", Description: "Visible members to skip (default 0).", Type: "integer"},
				{Name: "limit", Description: "Members per page: default 50, at most 200 (larger values are capped).", Type: "integer"},
				{Name: "snapshot", Description: "generated_at of the snapshot the client paged from; 409 when the published snapshot differs.", Type: "string"},
			},
			Errors: []routeError{
				{Status: "409", Description: "snapshot= is no longer the published snapshot; the body (AdvertIntervalBucketConflict) carries the current generated_at. Restart from offset 0."},
				{Status: "500", Description: "Identity metadata could not be read (fails closed, no list)."},
				{Status: "503", Description: "No analytics snapshot published yet (warming up); Retry-After gives the seconds to wait."},
			}},
		"GET /api/scope-audit": {Summary: "Declared versus observed forwarding scopes", Description: "Observer-confirmed scope declarations compared with collision-safe flood path evidence. Everything is observed behaviour, not confirmed configuration; missing observations are not proof of a configuration error. #1370 evidence policy (minEvidenceTransmissions, 2): a negative verdict needs that many distinct eligible transmissions (different packets: flood, heard in the window, not an observer TX report, with at least one path hop; several observations of one packet count once). notObserved lists a declared scope only when that many transmissions carried the scope and that many were credited to the repeater; otherwise the scope is in insufficientEvidence (neutral). wildcardContradiction needs that many distinct unscoped transmissions on a repeater without *. status is no-evidence (nothing credited), insufficient-evidence (fewer than the minimum credited), incomplete, findings or consistent. Unknown scopes, ambiguous hops, too little forwarding, and declarations older than seven days make evidence incomplete. Observer scope lists may be truncated without a completeness flag. #1455: each of the three supported windows is built in the background, one build at a time, at most once every 30 seconds after the last build finished; a request waits up to 5 seconds for a running build, or half a second when a finished report exists. The answer is the last finished report with ageSeconds (since generatedAt, its window end), refreshing (a newer report is being built) and refreshError (the last refresh after this report failed; the report is kept). Before the first report of a window exists the answer is 202 with window, status building, startedAt, elapsedSeconds and retryAfterSeconds (also the Retry-After header); a failed first build is a 500 that is not retried for 30 seconds. Identity visibility is applied live.", Tag: "analytics", QueryParams: []paramMeta{{Name: "window", Description: "Observation window: 1h, 24h (default), or 7d", Type: "string"}}},
		"GET /api/scope-check": {Summary: "Recommended scopes for where each repeater and room stands", Description: "#1035 M3, the Scope Audit Location view. Every repeater and room with an advertised position in Denmark (a DAGI postnummer), each row the same check GET /api/nodes/{pubkey}/scope-check answers (pubkey, applicable, recommendation, default, list, defaultConfirmedAt, listReportedAt) plus name and role: the scopes meshguide.dk recommends there next to the node's observed default scope and, when an observer reported it, its configured list. Information only, never a verdict on a node. Rows are sorted by postnummer, name and key; filtering and sorting are left to the client. summary counts the rows by neutral category (default recommended / in the list / recommended elsewhere / not a meshguide.dk scope / cannot be decoded / none; lists reported, without dk, with names that are not meshguide.dk scopes) and the repeaters and rooms not listed (outside: a position outside Denmark; unpositioned: none). Companions and sensors are never listed. Rules from the vendored meshguide.dk commit named in source; source.url is the page to link to (scopeCheck.meshguideUrl). One read-only build is cached 30 seconds (singleflight); identity visibility is applied live. Public unless scopeCheck.publicList is false, then 403 without the API key (X-API-Key). 404 while dagi.enabled is off.", Tag: "analytics"},
		"GET /api/scope-audit/transport": {Summary: "Observed scope transport by repeater", Description: "#414: every repeater or room seen forwarding flood traffic (TRANSPORT_FLOOD/FLOOD observations) in the window, including repeaters never asked for a declaration (declaration null, not the same as an empty declaration). With scope, each row reports carrier (distinct transmissions seen carrying it) and nonCarrier (forwarded without it) and an evidence label: carrier, not-seen-carrying, ambiguous (a hop prefix shared with another repeater carried the scope), incomplete (unknown scopes or frames without headers), low-evidence (fewer than minForwarded transmissions) or no-scope-traffic (nobody in the population was seen carrying it). Evidence is observation only, never a configuration verdict: quiet traffic and observer coverage explain absence. Uses the same collision-safe attribution and per-transmission deduplication as /api/scope-audit; repeaters seen only through ambiguous prefixes are not listed. region restricts the whole population (counts, rows and details) to observations heard by observers in those IATA regions. One read-only scan per window and region serves every scope; identity visibility is applied live. coverage.complete is false when the oldest stored observation is newer than the window start. #1469: scans are built in the background as for /api/scope-audit: one build per window and region at a time, at most once every 30 seconds after the last build finished; at most 8 scans are kept (the least recently used goes first) and at most 2 are built at once. A request waits up to 5 seconds for a running build, or half a second when a finished scan exists. The answer is the last finished scan with ageSeconds (since generatedAt), refreshing and refreshError. Before the first scan exists the answer is 202 with window, status building, startedAt, elapsedSeconds and retryAfterSeconds (also the Retry-After header), or status queued (no build could start because 2 are running; nothing was started, ask again after Retry-After); a failed first build is a 500 that is not retried for 30 seconds.", Tag: "analytics", QueryParams: []paramMeta{
			{Name: "window", Description: "Observation window: 1h, 24h (default), or 7d", Type: "string"},
			{Name: "scope", Description: "Region scope name, exact case, optional leading #; omitted lists forwarders without carrier evidence", Type: "string"},
			{Name: "region", Description: "Comma-separated observer IATA codes (at most 32); All or empty means every observer; every code must be listed by /api/config/regions (#1521: other codes are a 400, before any build starts); a listed code without observers matches nothing", Type: "string"},
		}},
		"GET /api/analytics/wardriving": {Summary: "Wardriving channel analytics", Description: "Activity/entry-point/coverage/signal/session analytics for the #wardriving channel (or another channel via ?channel=): message volume over time, top senders, path[0] entry-point hash-prefix tallies (resolve names via /api/resolve-hops), per-observer coverage minus the observerBlacklist, whose traffic the totals still count (not the sender's — MeshMapper's wardriving messages normally carry an anonymous session token, not live GPS; each observer's coordinates prefer its own real node position; an observer without one is placed at the postnummer its neighbours put it in (#1122 M3: approxPostnummer and approxNeighborCount, no lat/lon, same rules and estimatedPositions.observers switch as GET /api/observers); only when neither applies does it fall back to its configured IATA/region code's centroid, with positionSource (\"real\"/\"postnummer\"/\"iata\"/\"none\") marking which applies — #381), average SNR/RSSI over the same time buckets as the activity series, each sender's messages grouped into distinct sessions/runs (split on a 15-minute gap, each with an AirtimeMs field — LoRa Time-on-Air × distinct relaying repeaters, same formula as the Overview tab's Relay Airtime Share, omitted in DB-only mode), and any senders who explicitly shared their own position (some clients append plaintext \"<lat>,<lon>\" after the token — a deliberate choice by that sender, confirmed empirically, not something CoreScope infers). discovery (#1643, not tied to ?channel=) is passive wardriving: zero-hop CONTROL DISCOVER_REQ packets and the repeaters' direct DISCOVER_RESP answers in the window. requests counts each request tag once and answers each tag + repeater (key's first 8 bytes) once, however many observers heard them; a tag seen more than 10 minutes after its request (or, with no request heard, after its first answer) is a new use of the tag and counts again; timeSeries ({t, requests, answers}) uses the activity series' buckets; observers ({observerId, observerName, iata, requests}) are the observers that heard requests, minus the observerBlacklist (observerCount counts all of them, listed or not); repeaters ({pubkey, name, answers}) are the answering repeaters whose key matches exactly one node that is not hidden (hidden-name prefix, nodeBlacklist), repeaterCount counts all of them, listed or not, and unnamedAnswers counts the answers of every other key; both lists hold at most 100 entries. Requests that the same observer heard with the same type filter at a steady interval for at least fixedStationMinHours (3) are probable fixed stations. Up to 3 intervals are tried per observer and filter, the gap most other gaps agree with first; a request joins a run when it lies within 3% of a whole number of intervals after the run's last request, but at least 3 s (so for intervals under 100 s the tolerance is wider than 3%); a request off the beat is skipped, a silence of more than 12 intervals ends the run, and a run needs at least 10 requests and half of the ones expected over its length. Such requests are listed in fixedStations ({observerId, observerName, filter, requests, intervalSeconds, firstSeen, lastSeen}), counted in fixedStationRequests and left out of requests, answers, timeSeries and observers. fixedStationsChecked is false for the 1h window, which is too short to tell; then nothing is set apart. A request carries no name or key, so the section cannot say who is wardriving. Cached 30s per window+channel and visibility config; the discovery names are applied to the cached copy on each request.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "window", Description: "Time window: 1h, 24h (default), or 7d", Type: "string"},
				{Name: "channel", Description: "Channel name to analyze (default #wardriving)", Type: "string"},
			}},
		"GET /api/analytics/hop-depth": {Summary: "Network-wide hop-depth analytics", Description: "Answers three flood-containment questions in one pass over resolved relay paths, using the same 0-based per-node path-index hop count as /api/nodes/{pubkey}/hop_analytics (issue #1812), not the unrelated observer-distance hopDistribution field: (1) does scoped (TRANSPORT_FLOOD/TRANSPORT_DIRECT) traffic actually travel fewer hops network-wide than unscoped (plain FLOOD, non-advert) traffic, (2) which repeater/room nodes are relaying unscoped flood traffic that already traveled far (high hops, a stronger containment-problem signal) vs merely locally (low hops), and (3) is that containment trending better or worse over the window (timeSeries). Plain DIRECT traffic never undergoes flood propagation and is excluded throughout. Cached 30s per window.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "window", Description: "Time window: 1h, 24h (default), or 7d", Type: "string"},
			},
			Response: schemaRef("HopDepthAnalyticsResponse")},
		"GET /api/analytics/wardriving/sender-messages": {Summary: "Wardriving sender message drill-down", Description: "Individual #wardriving messages from one sender (drill-down behind Top Senders/Sessions): each message's entry-point path (path[0] first, resolve names via /api/resolve-hops), per-observer SNR/RSSI (observers on the observerBlacklist left out), and lat/lon when that message carried an explicit shared position. Pass since+until (RFC3339) to scope to one session's exact range; otherwise window covers the sender's whole activity in that period. Capped at 200 messages, most-recent-first. Not cached.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "sender", Description: "Sender display name to look up (required, exact match)", Type: "string"},
				{Name: "channel", Description: "Channel name (default #wardriving)", Type: "string"},
				{Name: "window", Description: "Time window when since/until aren't given: 1h, 24h (default), or 7d", Type: "string"},
				{Name: "since", Description: "RFC3339 start time — overrides window when paired with until", Type: "string"},
				{Name: "until", Description: "RFC3339 end time — overrides window when paired with since", Type: "string"},
			}},

		"GET /api/analytics/observer-comparison": {Summary: "Reference-to-many observer comparison", Description: "Descriptive packet-overlap comparison between one reference observer and one or more other observers (#122). Computed server-side from every eligible RX observation.timestamp in [window.start, window.end) -- not from a client-side packet-list sample, and not from transmissions.first_seen -- so a transmission re-observed inside the window counts even if first seen earlier. Each transmission_id counts once per observer regardless of how many paths/observations reached it; TX and any non-RX/unknown direction are excluded. rows[].referenceCoveragePct/otherCoveragePct are null (not 0) when their denominator is zero. No SNR/RSSI comparison and no health classification -- counts and percentages only. Bounded to observerComparisonMaxObservers (40) compared observers per request and cached 30s per (ref, hours, observer set).", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "ref", Description: "Reference observer id (required)", Type: "string"},
				{Name: "hours", Description: "Window size: 1, 6, or 24 (required)", Type: "integer"},
				{Name: "observers", Description: "Comma-separated ids of the other observers to compare against the reference (required, 1-40, must not include ref)", Type: "string"},
			}},

		// Channels
		"GET /api/known-channels": {Summary: "Suggested hashtag channels", Description: "The optional community catalogue of hashtag channels (#1323, knownChannelsUrl): {generatedAt?, license?, fetchedAt, source, entries: [{channel, description?, key?, region, regionName?}]}; an empty entries list when it is off or not fetched yet. With meshguideChatsPath set (#1326 M3), the hand-made rows of the operator's copy of meshguide.dk's chat list come first, in file order, as entries with source \"meshguide\", region \"dk\", place and scope (no key and no description of their own; a catalogue entry with the same name, any case, is left out and gives the row its description), and meshguide: {loadedAt, fileModifiedAt, rows, kept, generated, rejected, refused?, lastRefusal?, lastRefusalAt?} reports the file (lastRefusal is one of a fixed set of reasons, never a path or an error text; the details go to the server log; it stays after a later good load, and lastRefusalAt says when it happened, to compare with loadedAt). With DAGI on (M3b), each meshguide row also has national (scope dk: every area) or kommuner, landsdele and regions (DAGI codes, omitted when empty): a kommune when the row's scope polygon (meshguide regions.json as vendored for #1035) covers at least half of it or the row's position lies in it, a landsdel or region when the polygon covers at least half of it, measured on a 1 km grid built once per process. Each meshguide row also has usage (M3c, omitted before the first count): {messages, decoded, macVerified, days, since, lastHeard?, method}, the GRP_TXT transmissions in the in-memory store first seen in the last 7 days (days and since say less when the store holds less), counted once each: decoded when the ingestor decoded it under exactly that name, macVerified when the ingestor had no key for it and its 2-byte MAC verifies with the key derived from the public #name (owner decision 2 on #1326; only the MAC is compared, no text is decrypted, kept or served, and a shared channel hash byte alone never counts). method says which check gave the number: decoded, mac, decoded+mac or none. A 2-byte MAC matches by chance about once in 65,536 checks: with about 26 listed names that is roughly 1.6 false counts per million undecoded GRP_TXT, spread over the listed channels, plus about 1.5 per 100,000 messages of an unlisted channel that shares a listed one's hash byte; these are not filtered out. Counted by a background pass every 10 minutes and after each new file, holding the store's read lock only while it copies references; meshguide.usage {builtAt, days, since?, packets, passMs, lockMs, methods} describes the last pass. Channels hidden by a revoked proposal (hiddenChannels of GET /api/channels) are left out of that answer, compared without case, with their counts. With meshguideChatsPath unset the answer is the catalogue's alone, unchanged. Served from memory; the meshguide file is re-read in the background when it changes, never on a request.", Tag: "channels",
			QueryParams: []paramMeta{
				{Name: "region", Description: "Only entries of this ISO 3166-1 alpha-2 region, any case (meshguide rows are dk). Empty: every region.", Type: "string"},
				{Name: "area", Description: "Only meshguide rows for one DAGI area (#1326 M3b; read only with meshguideChatsPath set): kommune:<kommunekode>, postnr:<postnummer> (the kommuner it has land in), landsdel:<landsdel id> or dkregion:<regionskode>. Keeps the national rows, the rows of the area's kommuner and, for a landsdel or region, the rows that cover it; no catalogue entry. The answer then also carries areaName, the area's DAGI name (#1326 M4).", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "With meshguideChatsPath set: a malformed area, an unknown code, or DAGI off (dagi.enabled false) with area."},
			}},
		"GET /api/channels": {Summary: "List channels", Description: "Returns known mesh channels with message counts. approvedChannels ([{name, hash}]) lists the shared hashtag channels an administrator approved, even before they carry traffic; omitted when empty. A channel with stored messages whose shared-channel proposal is not approved (revoked, suggested again and pending, or that re-suggestion rejected) is left out of the list (#251), unless the ingestor also decrypts that name through its built-in/config list (rainbow table, hashChannels, channelKeys); only approving the proposal lists it again, with its history. hiddenChannels ([string], omitted when empty) names the channels left out, so the page does not re-create their rows from live packets; it only names channels that have stored messages (never an unreviewed suggestion), it is global and not filtered by region, and another open tab keeps the set it last loaded, also after a re-approval. The messages stay readable per channel (GET /api/channels/{hash}/messages) and nothing is deleted. Decided per channel with stored messages from a short-lived snapshot of the proposals table (10s, dropped early when an approve/revoke result is read), never a per-request query and without a row cap. When the ingestor's built-in names file is missing or unreadable nothing is hidden. GET /api/analytics/channels is not filtered and still counts these channels.", Tag: "channels"},
		"GET /api/channels/{hash}/messages": {Summary: "Get channel messages", Description: "Returns messages for a specific channel. The {hash} path parameter is the existing channel route key: the operator-assigned channel name for a decrypted channel, or \"enc_<HEX>\" for an undecryptable one — it is not the on-wire channel hash. The separate channelHashHex field on each message carries the actual one-byte hash taken from the packet (see the ChannelMessage schema).", Tag: "channels", Response: schemaRef("ChannelMessagesResponse"),
			QueryParams: []paramMeta{
				{Name: "limit", Description: "Max messages to return", Type: "integer"},
				{Name: "offset", Description: "Pagination offset", Type: "integer"},
				{Name: "region", Description: "Filter to transmissions observed by an observer in the given region code(s).", Type: "string"},
			}},

		// Shared channel proposals (internal/channelregistry). The server only
		// queues requests; the ingestor applies them. Timestamps are Unix ms.
		"GET /api/channel-proposals/config":               {Summary: "Channel suggestion availability", Description: "Returns {enabled}: whether public suggestions are open (requires channelProposals.enabled and a strong apiKey).", Tag: "channels"},
		"POST /api/channel-proposals":                     {Summary: "Suggest a public hashtag channel", Description: "Body {name}, exactly one JSON object without other fields. Only public hashtag channel names (at most 31 UTF-8 bytes including #, case preserved, no control, line-separator or invisible formatting characters) are accepted — never keys. Returns 202 {requestId}; 400 invalid body or name, 403 disabled, 429 rate limited, 503 queue full (both with Retry-After).", Tag: "channels"},
		"GET /api/channel-proposals/requests/{requestId}": {Summary: "Status of a suggestion or review request", Description: "Returns {status: queued|pending|approved|rejected|revoked|error, proposal: {id, name, status, createdAt, reviewedAt}, error, builtIn}. builtIn is true when the ingestor already decrypts the name through its built-in/config list. 404 when unknown or expired (24h).", Tag: "channels"},
		"GET /api/admin/channel-proposals":                {Summary: "List channel suggestions", Description: "Returns {proposals, enabled}, newest first, bounded. A proposal whose name the ingestor already decrypts through its built-in/config list (rainbow table, hashChannels, channelKeys) carries builtIn: true. A proposal whose name differs from another proposal's or a built-in name only by letter case carries nearDuplicateOf: [those names] — a hint, not a merge: hashtag keys are derived from the exact bytes of the name (sha256 of \"#name\"), so #HelloWorld and #helloworld are different channels and stay separate proposals. The hint also sees proposals outside the status filter. An approved proposal carries approvedBy: auto (the autoApprove policy) or admin (#616); it is omitted on other statuses and until the ingestor has added channel_proposals.approved_by, and for approvals from before that migration it is inferred (approved within 60s of the suggestion = auto). Optional status filter.", Tag: "admin", Auth: true, QueryParams: []paramMeta{{Name: "status", Description: "pending, approved, rejected or revoked", Type: "string"}}},
		"POST /api/admin/channel-proposals/{id}/approve":  {Summary: "Approve a channel suggestion", Description: "Queues the approval and returns 202 {requestId}. Approved channels are decrypted by the ingestor and listed for everyone.", Tag: "admin", Auth: true},
		"POST /api/admin/channel-proposals/{id}/reject":   {Summary: "Reject a channel suggestion", Description: "Queues the rejection and returns 202 {requestId}.", Tag: "admin", Auth: true},
		"POST /api/admin/channel-proposals/{id}/revoke":   {Summary: "Revoke an approved channel suggestion", Description: "Undoes a previous approval: the ingestor stops decrypting the channel and it drops out of GET /api/channels' approvedChannels. The channel also leaves GET /api/channels (#251) unless the ingestor still decrypts that name through its built-in/config list. Historical messages already decoded and stored are NOT deleted: they stay readable per channel (GET /api/channels/{hash}/messages), and the channel returns to the list, with its history, if the suggestion is approved again. Synchronous precondition check: 202 {requestId} only when the proposal is currently approved; 409 (no side effect, nothing queued) when it is not.", Tag: "admin", Auth: true},
		// Owner antenna-height claims (#789 M2a). The server only queues
		// claims and decisions; the ingestor stores them and proves claims at
		// advert ingest. Timestamps are Unix ms.
		"POST /api/nodes/{pubkey}/antenna-claims": {Summary: "Claim a node's antenna height", Description: "One JSON object without other fields, at most 1 KiB, carrying a height part, a station-details part (#898) or both. Height part: heightM (0-100 m in 0.1 m steps) or clear:true (clear always means: remove the height). Details part: details {antennaType: omni|yagi|panel|other, gainDbi: -5 to 20 dBi in 0.1 dBi steps, power: 1-3 of mains|solar|battery, installation: " + strings.Join(antennaclaim.Installations, "|") + ", installationNote, hardware, hardwareModel, txPowerDbm, cableLossDb, azimuthDeg, beamwidthDeg, batteryWh, solarW, contactPublic, contactAdmin}, at least one field, or clearDetails:true. photo:\"keep\" (#1017 M5, only with details) moves the node's station photos to this claim when it replaces the details in force; without it they are deleted then. hardware is a key of GET /api/hardware (#1017; retired keys are accepted, an unknown key is refused). hardwareModel is a short free-text model name, allowed only with hardware other: 1-32 letters, digits, single spaces or . _ - + / ( ) (no @ or #), at most 64 bytes, with no leading or trailing space. installationNote (#1150) is a short free-text note, allowed only with installation other: 1-32 letters, digits, single spaces or . _ - + / ( ), at most 64 bytes, with no leading or trailing space; like hardwareModel it is not flagged for review. #1017 M3: txPowerDbm is the TX power at the antenna port, after any amplifier (not the firmware's set tx value), -9 to 37 dBm in 0.1 dBm steps; cableLossDb is 0-20 dB in 0.1 dB steps; azimuthDeg (0-359, a whole number of degrees from true north, clockwise) is allowed only with antennaType yagi or panel, and beamwidthDeg (10-180 whole degrees, the horizontal -3 dB width) only with azimuthDeg; batteryWh (0.1-5000 Wh in 0.1 steps) only with power battery, and solarW (0.1-500 W in 0.1 steps, the panel) only with power solar. A value off its grid or range is refused, never rounded; none of these fields flags the claim for review (no EIRP check). Both contacts are optional, 1-32 letters, digits, single spaces or . _ - @ # + / with no leading or trailing space, and are refused, never rewritten; contactPublic is shown to everyone on GET /api/nodes/{pubkey}/station once approved; contactAdmin is admin only and never in a public response. A details part replaces all fifteen fields of the node's previous details. Open only when antennaClaims.enabled is set and a strong apiKey is configured (403 otherwise); setting details also needs antennaClaims.detailsEnabled (403), clearing them does not. Returns 202 {requestId, code, expiresAt, nameBudgetBytes, suggestedName}: put the 6-character code into the node's advert name as a whole space-separated word within the first nameBudgetBytes (23) bytes, appended after the name, and send an advert. A new advert with a valid signature from that public key proves the claim; the code is single-use and expires after 24 h. A proven claim that only clears takes effect at once; any other proven claim is approved by an administrator, or automatically unless it is flagged for review (a gain outside 0-15 dBi is flagged too; a hardwareModel is not flagged since #1018, 2026-12-03: only photos are reviewed): a claim that sets details with antennaClaims.autoApproveDetails (and detailsEnabled), any other with antennaClaims.autoApproveProven. A switch turned on later does not approve claims already proven. One approval decides the whole claim, and replaces only the parts it carries. Hidden, unknown and unpositioned nodes all answer the same 404. A bad body costs no budget.", Tag: "nodes",
			Errors: []routeError{
				{Status: "403", Description: "Owner claims are disabled, or the body sets details while antennaClaims.detailsEnabled is off."},
				{Status: "429", Description: "Global budget of antennaClaims.submissionsPerHour (default 20) exceeded; Retry-After gives the seconds to wait."},
				{Status: "503", Description: "The claim queue is full (antennaClaims.maxQueuedRequests); Retry-After is set. The budget is refunded."},
			}},
		"GET /api/hardware":                                            {Summary: "The station hardware catalogue", Description: "#1017: {version, source, entries: [{key, name, maker, group, mcu?, radio?, repeaterCapable, retired?, aliases?, kits?}]}, one entry per device of the official MeshCore flasher device list (source credits it) plus `other` (last). group is esp, nrf or other; mcu and radio come from the flasher name or the reviewed firmware variant. repeaterCapable marks the entries a claim offers; a retired entry left the flasher list and its key stays valid. aliases are the observer model strings that map to the key (GET /api/observers hardware). kits (#1302), only on entries whose variants ship a battery or a solar panel in the box: [{id, name, batteryWh?, solarW?, battery?: {cells, cellMah, cellV, cellVAssumed?, cellVSource}, source}], where batteryWh = cells × cellMah × cellV ÷ 1000 on the 0.1 grid and source is the vendor page; every value is one a claim can save. Built into the server; Cache-Control public, max-age=86400, and an ETag of the version (If-None-Match gives 304).", Tag: "config"},
		"GET /api/nodes/{pubkey}/station":                              {Summary: "A node's owner-confirmed station details", Description: "Returns {details, approvedAt, stale, photos, coverPhotoId}: the station details of the node's approved claim (#898): antennaType, gainDbi, power (canonical order mains, solar, battery), installation (one of " + strings.Join(antennaclaim.Installations, ", ") + "), installationNote (#1150: a short free-text note under installation other), hardware (a key of GET /api/hardware, #1017; left out when this server's catalogue does not know it), hardwareModel (a short free-text model name under hardware other), the #1017 M3 radio, direction and power fields txPowerDbm (at the antenna port), cableLossDb, azimuthDeg, beamwidthDeg (absent when the owner gave none; no default is filled in), batteryWh and solarW, and the owner's optional contactPublic, each absent when not given (a zero is a value). details is null when there are none, they were removed, station details are off (antennaClaims.detailsEnabled), or the node moved more than antennaClaims.staleMoveM metres from where they were proven (then stale is true). photos (#1017 M5) lists the approved photos of those details, {id, width, height, approvedAt, primary} in the owner's order (#1304: by position, then approval time), served at GET /api/nodes/{pubkey}/photo/{id}.jpg; absent while photos are off. The first is the node's primary photo and the only entry with primary: true. coverPhotoId (#1146) is the id of the primary photo, photos[0].id, the one the Map popup and the share card show; absent with no photos. On the upgrade to #1304 the newest approved photo of each node became its primary, so the cover did not change. The administrator contact is never returned. Served from a snapshot refreshed every 30 s; it does not need the terrain profile. Hidden, unknown and unpositioned nodes all answer the same 404.", Tag: "nodes"},
		"GET /api/antenna-claims/config":                               {Summary: "Antenna height claim availability", Description: "Returns {enabled, detailsEnabled, autoApproveDetails, photosEnabled, maxPendingPerNode, maxApprovedPerNode, pollInitialMs, pollBackoff, pollMaxMs, pollMaxAttempts, adminDefaultFilter, antennaHeights}: antennaHeights (#1734) says whether GET /api/nodes/{pubkey}/antenna answers (the terrain profile is on; off it is 503); whether owners can claim a node's antenna height (requires antennaClaims.enabled and a strong apiKey), the same gate as POST /api/nodes/{pubkey}/antenna-claims, whether they can also set station details (antennaClaims.detailsEnabled on top of that), whether a proven, unflagged claim that sets details is approved without an administrator (antennaClaims.autoApproveDetails with detailsEnabled, #1007), whether owners can add station photos (antennaClaims.photos.enabled, on by default, with detailsEnabled; #1017 M5), the per-node photo caps (antennaClaims.photos.maxPendingPerNode and maxApprovedPerNode, resolved; #1304 M3), and the operator's antennaClaims settings for the claim status polling (first delay, growth factor, cap per delay, number of checks) and the admin queue's first filter.", Tag: "nodes"},
		"GET /api/nodes/{pubkey}/antenna":                              {Summary: "A node's current antenna height", Description: "Returns {antennaM, antennaSource, assumed, estimatePending}: the antenna height a terrain profile uses for the node and its source, by the profile's precedence (operator-node, owner, dsm-estimate, operator-role, role-default). It never measures the surface: estimatePending is true while no surface estimate is cached, and a profile may then still raise a default to one. Hidden, unknown and unpositioned nodes all answer the same 404; 503 while the terrain profile is off.", Tag: "nodes"},
		"GET /api/antenna-claims/requests/{requestId}":                 {Summary: "Status of an antenna height claim", Description: "Returns {status: queued|pending|proven|approved|rejected|revoked|expired|superseded|error, expiresAt, error}. The request id is the capability; the code is never returned here. A claim whose node is hidden answers like an unknown one (404).", Tag: "nodes"},
		"GET /api/admin/check":                                         {Summary: "Is this the admin key?", Description: "#1033 E: {ok: true} when X-API-Key is this server's admin key (the customizer then shows its operator tabs: Branding, Home and GeoFilter). 401 for any other key, 403 without an apiKey configured or for a weak one. Reads and writes nothing; Cache-Control no-store.", Tag: "admin", Auth: true},
		"GET /api/admin/antenna-claims":                                {Summary: "List antenna height claims", Description: "Returns {claims, enabled, autoApprove, autoApproveDetails} (autoApprove is antennaClaims.autoApproveProven; autoApproveDetails is antennaClaims.autoApproveDetails with detailsEnabled), newest first, at most 1000. Each claim has id, pubkey, name, role, heightOp and detailsOp (set or clear; absent for a part the claim does not carry), heightM (set only when heightOp is set), details (station details, when detailsOp is set), heightInForce and detailsInForce (which parts of an approved claim are still served; a part a newer approved claim replaced is not), contactAdmin (admin only; never in a public response; listed for proven and approved claims only), status, needsReview (the height is more than antennaClaims.reviewDeltaM metres above the cached surface estimate + 2 m, or more than 2 m below the surface; or the gain is outside 0-15 dBi), createdAt, expiresAt, provenAt, proofHash, proofLat, proofLon, reviewedAt, approvedBy (auto, admin or owner), keepPhotos (#1017 M5: the claim keeps the node's photos when approved), movedM and stale (the node moved more than antennaClaims.staleMoveM metres from the proof position; its height is then not used). Codes are never listed. Claims of hidden nodes are left out. Optional status filter.", Tag: "admin", Auth: true, QueryParams: []paramMeta{{Name: "status", Description: "pending, proven, approved, rejected, revoked, expired or superseded", Type: "string"}}},
		"POST /api/admin/antenna-claims/{id}/approve":                  {Summary: "Approve a proven antenna height claim", Description: "Queues the approval of the whole claim and returns 202 {requestId}; 409 unless the claim is proven, or when an approved claim proven later already carries one of its parts. The approved height becomes the node's owner antenna height in terrain profiles (below the operator's per-node height, above the surface-model estimate) and the approved details the node's station details; each replaces only the same part of the node's previous claims (a replaced details part loses its contacts).", Tag: "admin", Auth: true},
		"POST /api/admin/antenna-claims/{id}/reject":                   {Summary: "Reject an antenna height claim", Description: "Queues the rejection of the whole claim and returns 202 {requestId}; 409 unless the claim is pending or proven. Its contacts and station photos are deleted.", Tag: "admin", Auth: true},
		"POST /api/antenna-claims/requests/{requestId}/photo":          {Summary: "Add a station photo to a claim (#1017 M5)", Description: "The body is the image itself, Content-Type image/jpeg or image/png (sniffed from its bytes too; anything else is 415), at most antennaClaims.photos.maxUploadMiB (default 8 MiB; 413). The request id of the claim is the capability: the claim must set station details and be proven, or approved with its details in force, and have been proven within antennaClaims.photos.uploadWindowDays (default 7) days (409 otherwise). The header is checked before any pixel is decoded: at most antennaClaims.photos.maxMegapixels (default 16 MP), 8192 px a side, and what the decoder would allocate at most 4 bytes per allowed pixel (413; a JPEG within the pixel caps whose form needs more, such as a large progressive or RGB-coded one, is told to save it as a baseline JPEG or smaller). The server re-encodes the photo as JPEG (at most 1600 px on the long edge, quality 80, and a 480 px thumbnail, together at most 1 MiB), turned upright from the EXIF orientation and with no metadata at all (no EXIF, XMP, GPS, ICC or comment), and stores nothing else. Returns 202 {photoId, status: queued, width, height}; poll GET /api/antenna-claims/photos/{photoId}. A photo sent this way is never approved automatically: an administrator reviews every one (also with antennaClaims.photos.autoApproveVerified on, which applies only to POST /api/account/nodes/{pubkey}/photo). A new photo never replaces one (#1304): a node holds up to antennaClaims.photos.maxPendingPerNode (default 5) photos waiting for review, each reviewed on its own, and one more is refused when the ingestor applies it (the status poll then reports: this node already has N photos waiting for review); antennaClaims.photos.maxPending (default 32) counts every node's, the node's own included. A photo still waiting after uploadWindowDays is deleted. At most two uploads are processed at once (503 with Retry-After beyond that); antennaClaims.photos.uploadsPerHourPerIP (default 10) per client (429), refunded when an upload is refused before it is decoded. 403 while photos are off (antennaClaims.photos.enabled, on by default, needs detailsEnabled). Hidden and unknown claims answer 404.", Tag: "nodes"},
		"GET /api/antenna-claims/photos/{photoId}":                     {Summary: "Status of a station photo upload", Description: "Returns {status: queued|pending|approved|error, error}. The photo id is the capability. A photo that was rejected or removed (an approved one at maxApprovedPerNode, a pending one after uploadWindowDays, one its owner removed (#1304), or with its claim), or whose node is hidden, answers 404.", Tag: "nodes"},
		"GET /api/nodes/{pubkey}/photo/{file}":                         {Summary: "An approved station photo", Description: "file is {photoId}.jpg; size is thumb (480 px) or full (1600 px, the default). Served as image/jpeg with Cache-Control: public, max-age=31536000, immutable (the URL changes with the photo) and an ETag; a photo auto-approved without review (#1304, antennaClaims.photos.autoApproveVerified) with public, max-age=86400 instead, so a removal leaves caches within a day. Only an approved photo of the node's approved, in-force station details, while photos are on and the node has not moved more than antennaClaims.staleMoveM metres from where its claim was proven; hidden, unknown, stale, pending, rejected and switched-off all answer the same 404. The ids are listed by GET /api/nodes/{pubkey}/station (photos). Never in OG tags, node cards, /api/nodes or exports.", Tag: "nodes", QueryParams: []paramMeta{{Name: "size", Description: "thumb or full (default)", Type: "string"}}},
		"GET /api/admin/antenna-claims/photos":                         {Summary: "List station photos", Description: "Returns {photos, enabled}, newest first, at most 1000: id, claimId, pubkey, name, role, status (pending or approved), claimStatus, servable (the claim's details are approved and in force, so approving the photo shows it), bytes (both files), width, height, createdAt, reviewedAt, and (#1304) position (the photo's place in its node's order, meaningful once approved), primary (true only on each node's first approved photo: the photo the owner list marks primary and /station names coverPhotoId, though /station shows no photo while the node is stale) and autoApproved (true on an approval nobody reviewed). Photos of hidden nodes are left out (GET .../photos/{photoId} and reject still take one by its id). With auto=1 (#1304 M4) only the auto-approved photos (antennaClaims.photos.autoApproveVerified), newest approval first: the recently auto-approved list, each taken down with the normal reject. Review checklist: reject anything showing people or faces, house numbers, number plates, screens, or text other than the equipment.", Tag: "admin", Auth: true, QueryParams: []paramMeta{{Name: "status", Description: "pending or approved", Type: "string"}, {Name: "auto", Description: "1: only auto-approved photos, newest approval first", Type: "string"}}},
		"GET /api/admin/antenna-claims/photos/{photoId}":               {Summary: "A station photo for review", Description: "The image itself (image/jpeg, no-store), pending or approved, for review, also of a hidden node; size is thumb or full (default). Fetch it with the X-API-Key header as a blob; the key never goes in a URL.", Tag: "admin", Auth: true, QueryParams: []paramMeta{{Name: "size", Description: "thumb or full (default)", Type: "string"}}},
		"POST /api/admin/antenna-claims/photos/{photoId}/approve":      {Summary: "Approve a station photo", Description: "Queues the approval and returns 202 {requestId}; 409 unless the photo is pending and its claim's details are approved and in force, 403 while photos are off, 404 when its node is hidden. The photo goes last in the node's order, or first when it was uploaded with make primary when approved (#1304). A node shows at most antennaClaims.photos.maxApprovedPerNode (default 8) photos: approving one more deletes the oldest approved photo that is not the node's primary (the first in the order); only with a cap of 1 does the primary make way.", Tag: "admin", Auth: true},
		"POST /api/admin/antenna-claims/nodes/{pubkey}/photos/approve": {Summary: "Approve the shown pending photos of a node", Description: "#1304: body {photoIds: [photoId…]} (1-10 distinct ids, exactly one JSON object): the pending photos of the node the review page showed. Queues one command that approves, in one transaction, those of them that are still pending photos of this node and whose claim's details are approved and in force, in upload order, each as POST .../photos/{photoId}/approve would: last in the order, or first when it was uploaded with make primary when approved, and at the cap the oldest approved photo that is not the primary is deleted. Any other pending photo of the node, such as one uploaded after the page was drawn, stays pending, and so does a photo of details still waiting for review. Returns 202 {requestId}; 400 for a malformed key or body, 403 while photos are off, 404 for a hidden node, 409 when none of the ids is a pending photo of the node any more or none of them can be shown yet.", Tag: "admin", Auth: true},
		"POST /api/admin/antenna-claims/photos/{photoId}/reject":       {Summary: "Reject a station photo", Description: "Queues the deletion of a pending or approved photo, row and files, and returns 202 {requestId}. Works while photos are off and for a hidden node's photo, so a photo can always be taken down.", Tag: "admin", Auth: true},
		"POST /api/admin/antenna-claims/{id}/revoke":                   {Summary: "Revoke an approved antenna height claim", Description: "Queues the revocation of the whole claim and returns 202 {requestId}; 409 unless the claim is approved. Its contacts and station photos are deleted and nothing older comes back: profiles fall back to the next antenna source and the node has no station details, within 30 s.", Tag: "admin", Auth: true},
		// Owner accounts (#1018 M1)
		"GET /api/account/config": {Summary: "Owner account availability", Description: "Returns {enabled, available, sessionDays, loginCodeMinutes, maxMyNodes, companionSignIn, signatureAdd, passkeys, adminConsole, sessionCookie, oneClickVerified, oneClickVerifiedWaitSeconds}. oneClickVerified (#1154): accounts are on and accounts.oneClickVerified.enabled (off by default), so the page offers the verified one-click link over Bluetooth/USB (the code put in the node's name through the admin CLI, an advert, the name restored); oneClickVerifiedWaitSeconds is how long the page waits for the advert to be heard before it restores the name (accounts.oneClickVerified.waitSeconds, 60 to 900, default 180; a value out of that range is the default), present whether the flow is on or not. sessionCookie (#1734): accounts are on and the request carried a session cookie, its presence only (never checked); false lets a signed-out page skip GET /api/account. adminConsole is present and true only when the admin console is on, so the node page's form can hand over to it (POST /api/account/console-handover). passkeys (#1170 M1) is present and true only with accounts.passkeys.enabled and a usable branding.publicBaseUrl. companionSignIn: the Bluetooth/USB signature sign-in is on (accounts.companionSignIn.enabled and a valid branding.publicBaseUrl, #1170). signatureAdd: adding a companion by its Bluetooth/USB signature is on (accounts open and a valid branding.publicBaseUrl). enabled: sign-in is open (accounts.enabled with a strong apiKey and a database); available: the ingestor has also created the session key, so a sign-in can complete now.", Tag: "account"},
		"POST /api/account/login": {Summary: "Start a sign-in with a companion", Description: "Body {pubkey}, at most 1 KiB. Same-origin JSON only: an Origin naming this site is required and a cross-site Sec-Fetch-Site is refused (403). Only a known companion (an ADV_TYPE_CHAT advert) may sign in; an unknown node, any other role, a blacklisted key and the key of a Scout (an observer that reports a downlink state, or did in the last 7 days) all answer the same 404, while a name hidden only by a hidden-name prefix may sign in. Returns 202 {requestId, code, redeemSecret, expiresAt, nameBudgetBytes, suggestedName}: put the 6-character code in the companion's name as a whole space-separated word within the first nameBudgetBytes bytes (31 without a shared position, 23 with one) and send a flood advert. The code is single-use, bound to that key and expires after accounts.loginCodeMinutes (15). Keep redeemSecret: only its holder can turn the proven sign-in into a session (POST /api/account/session). Bounded by a global accounts.loginsPerHour window (429) and accounts.loginsPerMinutePerIP behind webSocket.trustedProxies; 503 while the queue is full or the session key does not exist yet; 403 while sign-in is closed.", Tag: "account"},
		"POST /api/account/login/challenge": {Summary: "Get a challenge for the companion to sign (Bluetooth/USB sign-in, #1170 M2)", Description: "No body (any is ignored); same-origin only (an Origin naming this site, else 403). 404 unless accounts.companionSignIn.enabled (off by default), accounts are open and branding.publicBaseUrl is a valid URL. Returns 200 {challengeId, challenge, expiresAt}: challenge is ASCII text, one field per line: the fixed prefix CoreScope-login-v1, the host of branding.publicBaseUrl (never a request header), a 128-bit random nonce (the challengeId, 32 lower-case hex) and the expiry (Unix ms, 2 minutes). Have the companion sign its bytes (CMD_SIGN_START, CMD_SIGN_DATA, CMD_SIGN_FINISH; companion firmware v1.4.0 or newer) and send it to POST /api/account/login/signed before expiresAt. It can never be an advert's signed bytes, which start with the signer's 32-byte key. The challenge lives in the server's memory only, is single use and is forgotten on a restart. Charged to the same accounts.loginsPerHour and accounts.loginsPerMinutePerIP windows as a code (429); 503 while the session key does not exist yet or accounts.maxPendingLogins challenges are live.", Tag: "account", Response: schemaRef("AccountChallengeResponse"),
			Errors: []routeError{{Status: "403", Description: "Cross-site request."}, {Status: "429", Description: "Sign-in rate limit."}, {Status: "503", Description: "No session key yet, or the challenge table is full."}}},
		"POST /api/account/login/signed": {Summary: "Sign in with the companion's signature (#1170 M2)", Description: "Body AccountSignedLoginRequest {challengeId, pubkey, signature}, at most 1 KiB, Content-Type: application/json: the companion's key as its SELF_INFO reports it and the 128 lower-case hex characters of its ed25519 signature over the challenge's bytes. 404 unless accounts.companionSignIn.enabled and a valid branding.publicBaseUrl. The challenge is used up by this request whatever its outcome. Only a companion already on an account (proven once by the code in its name) and not blacklisted signs in: the server checks the challenge (issued, unexpired, unused, for this host), the signature, then the account, and sets the same session cookie as a code sign-in, naming that companion. Returns 200 AccountSessionResponse {identityPrefix, identityName, expiresAt}. The server writes nothing; at most once per companion per day it queues a signin-touch to the ingestor, which moves the account's last sign-in (accounts.inactiveMonths) and the companion's own (identities[].lastLoginAt of GET /api/account). A refusal queues nothing, and a signature never creates an account. Every refusal (an unknown, expired, used or other-host challenge, a malformed or wrong signature, a key on no account, a blacklisted key, the key of a Scout or of one in the last 7 days) is the same 401.", Tag: "account", Response: schemaRef("AccountSessionResponse"),
			Errors: []routeError{{Status: "401", Description: "The one refusal: not signed in."}, {Status: "403", Description: "Cross-site request."}, {Status: "503", Description: "No session key yet, or accounts are being upgraded."}}},
		"GET /api/account/login/{requestId}": {Summary: "Status of a sign-in", Description: "Returns {status: queued|pending|proven|expired|error, expiresAt, error}. The request id is the capability; the code, the account and the key are never returned.", Tag: "account"},
		"POST /api/account/session":          {Summary: "Redeem a proven sign-in", Description: "Body {requestId, redeemSecret}. Once only, within 10 minutes of the proof and only while no sign-out-everywhere has happened since the proof, sets the session cookie __Host-mv_session (HttpOnly, Secure, SameSite=Strict, Path=/) and returns {identityPrefix, identityName, expiresAt}: the first 8 hex characters of the companion key and its name, for the 'This is me' step. The session lasts accounts.sessionDays (30), is renewed on use once a day old, and never lasts past accounts.sessionMaxDays (90) after the proof. 401 for anything else, also when the companion's key became a Scout's since the code. Same-origin JSON only (403).", Tag: "account"},
		"DELETE /api/account/session":        {Summary: "Sign out in this browser", Description: "Clears the session cookie (204). A copy of the token stays valid until it expires; POST /api/account/sign-out-all ends them all. Same-origin only (403).", Tag: "account"},
		"GET /api/account":                   {Summary: "The signed-in account", Description: "Returns {displayName, showNamePublic (#1186: the display name is shown on the public owner list), identityPrefix, identityName (the companion this session signed in with), identities: [{id, prefix, label, name, addedAt, lastLoginAt, current, scout}] (#1129: every companion of the account, the key's first 8 hex characters only; scout: true when the key is a Scout's or was in the last 7 days, so it cannot sign in, absent otherwise), signedInAt, myNodes: [{pubkey, name, role, addedAt, scout}] (scout: true on a companion whose key is a Scout now, so a link code can link it; absent otherwise), sync: {favorites} (#342: the owner's Keep my favorites on my account switch, off by default), favorites: [pubkey] (#342: the account's favorites while the switch is on, oldest first, hidden nodes left out; empty while off), limits: {maxMyNodes, maxOwnersPerNode, maxNodesPerCode, maxLinkedNodes, objectionDays, maxIdentities, maxFavorites}, links: [{pubkey, name, role, linkId, tier, method, linkedAt, showPublic, showPublicConsent (the label of the opt-in: 0 \"N verified owners\", also every opt-in before #1114; 1 the public owner list), objectionOpen, coOwners: [{label, linkId, tier, linkedAt, canObject, myObjection}], powerHint (#1037 M3: {cutOff, hours} when every counted link of cutOff (3 or more) other repeaters went through this node in the window and its power source is not known, neither from a shown station nor from its own approved station that is withheld (#1705); only in the owner's own answer, absent otherwise), nameCarriesCode (#1154: true when the node's current name carries one of this account's own link codes for this node, pending and unexpired or proven, as a whole token, e.g. after a one-click run whose restore failed; another account's code never sets it and no code is returned; a proven code counts for about a day after it would have expired, then its record is removed; absent when false)}], notices: [{id, kind, pubkey, nodeName, tier, outcome, createdAt, read}], unreadNotices} for the session's own account (#1018 M2a: other owners are named only Co-owner A, B…); 401 without a valid session (and the cookie is cleared); with the request header X-Account-Optional: 1, as the page sends it (#1734), that answer is 200 {signedIn: false} instead (the cookie still cleared). The full companion key is never returned. Hidden nodes are left out of myNodes. With passkeys on (#1170) it also has passkeys: [{id, name, createdAt, lastUsedAt}] and limits.maxPasskeys (10); lastUsedAt is written at most once a day. With the gateway on and gateway.allowCompanions closing it to this account it also has gatewayClosed: true (absent otherwise). With the gateway on and open to it, an account gateway.siteAdminAccounts names has gatewaySiteAdmin: true (absent otherwise): the node page then offers Ping and Guest status on every repeater. successions: [{id, old, new, createdAt}] and successionCandidates: [node] (#1340: the account's own \"this new node replaces my old one\" records and the nodes it may name as the old one, its verified links; a node is {pubkey, name, role, lastSeen, hidden, gone}; one hidden by its name is named only while the account holds a verified link to it, a blacklisted one never: such a side is {}; a key no longer stored counts as hidden when the account's own My nodes entry for it has a hidden name).", Tag: "account"},
		"DELETE /api/account":                {Summary: "Delete the account", Description: "Queues the deletion of the account and its My nodes list; every session ends once the ingestor applies it (about 2 s) and this browser's cookie is cleared at once. Returns 202 {requestId}; GET /api/account/requests/{requestId} reports done or error. Never counted against the write windows; a repeat while the first is still queued returns the same requestId. Same-origin only (403); 401 without a session.", Tag: "account"},
		"POST /api/account/my-nodes":         {Summary: "Change the synced My nodes list", Description: "Body {op: set|add|remove, nodes: [{pubkey, name, addedAt}], pubkey}: set replaces the list (at most accounts.maxMyNodes, 200), add adds nodes[0], remove removes pubkey. Returns 202 {requestId}; GET /api/account/requests/{requestId} reports done or error. A command queued before a sign-out-everywhere or a delete is refused. Bounded by a global accounts.writesPerHour window and a per-account accounts.writesPerHourPerAccount window (429). Same-origin JSON only (403); 401 without a session.", Tag: "account"},
		"POST /api/account/profile":          {Summary: "Set the account's display name", Description: "Body {displayName, showNamePublic}: displayName 1-32 printable characters, or empty to clear it. showNamePublic (#1186, optional, off by default) shows the display name on the public owner list (GET /api/analytics/owners) in place of the node contact; it needs a display name (400 otherwise), absent keeps it, and clearing the name turns it off. Otherwise the display name is not shown publicly. Returns 202 {requestId}; once GET /api/account/requests/{requestId} reads done, the owner list is rebuilt. Same-origin JSON only (403); 401 without a session.", Tag: "account"},
		"POST /api/account/favorites":        {Summary: "Change the account's favorites", Description: "#342. Body {op: add|remove|add-all, pubkey, pubkeys}: add stars pubkey, remove clears it, add-all adds pubkeys (this browser's stars, at most accounts.maxFavorites, 200) to the account's list and removes nothing. Returns 202 {requestId}; GET /api/account/requests/{requestId} reports done or error: refused while Keep my favorites on my account is off, or when the list would pass accounts.maxFavorites (an add-all that does not fit is refused whole). For the same node the change the server received last wins. A command queued before a sign-out-everywhere or a delete is refused. Counted against the account write windows (429). Same-origin JSON only (403); 401 without a session.", Tag: "account"},
		"POST /api/account/sync":             {Summary: "Turn favorites on the account on or off", Description: "#342. Body {favorites: bool}: the account's Keep my favorites on my account switch, off by default. Off deletes the account's favorites on the server; the browser keeps its own copy. Returns 202 {requestId}; GET /api/account/requests/{requestId} reports done or error. Counted against the account write windows (429). Same-origin JSON only (403); 401 without a session.", Tag: "account"},
		"POST /api/account/sign-out-all":     {Summary: "Sign out everywhere", Description: "Queues a new session generation: every session of the account ends once the ingestor applies it (about 2 s); this browser's cookie is cleared at once. Returns 202 {requestId}; GET /api/account/requests/{requestId} reports done or error. Never counted against the write windows; a repeat while the first is still queued returns the same requestId. Same-origin only (403); 401 without a session.", Tag: "account"},
		"POST /api/account/console-handover": {Summary: "Hand the session over to the admin console", Description: "The node page's form, as a top-level navigation: form body node=<64 hex digits>, application/x-www-form-urlencoded, at most 256 bytes (400 otherwise). Only a navigation from a page of the main app itself is answered: Sec-Fetch-Site same-origin, Sec-Fetch-Mode navigate, Sec-Fetch-Dest document, no Sec-Purpose, and an Origin of this host; anything else, a script's fetch, a frame, a prefetch, another site or a client without Sec-Fetch headers, gets 403 and no redirect, with a short HTML page that says why (and, for Origin: null with every navigation header right, that the site's pages must not be served with Referrer-Policy: no-referrer). Answers 303 See Other with no body and no cookie: into the console, Location <console origin>/#handover=<one-time token>&node=<node>, so the browser follows it to another origin and no script on the page sees the token; or, when no hand-over can be made, back to /#/nodes/<node>?section=node-remote&console-error=<why>, where why is unavailable (no console), signed_out (no session; a stale session cookie is cleared), too_many (per account, 20 hand-overs at once, then one every 3 minutes: 20 an hour on average), busy (256 unexpired hand-overs outstanding, or the accounts are being upgraded) or failed. The token works once, within 60 s and before the server restarts, at the console's POST /api/console/session. It is bound to the account, its companion, the session generation and the proof time; the console's session is its own cookie and never signs in to the main app. Nothing is written.", Tag: "account"},
		// Several companions per account (#1129)
		"POST /api/account/identities":                     {Summary: "Get a code to add another companion", Description: "Body {pubkey}, at most 1 KiB; a session is required (401). Like POST /api/account/login, but bound to the signed-in account: returns 202 {requestId, code, expiresAt, nameBudgetBytes, suggestedName}; put the code in that companion's name and send a flood advert from it. Its next new, signature-valid companion advert with the code adds it. An unknown node, any other role and a blacklisted key answer the same 404; 409 when the companion is on this account already, the account has accounts.maxIdentities (5) companions, or its key is a Scout's (an observer that reports a downlink state, or did in the last 7 days: a Scout's key cannot sign in). Whether the key has its own account is decided only after the proof: then the add is refused (refusal taken), never merged. Charged to the account write windows (429). Same-origin JSON only (403).", Tag: "account"},
		"POST /api/account/identities/add/challenge":       {Summary: "Get a challenge for another companion to sign (Bluetooth/USB)", Description: "Body {pubkey}; a session is required. 404 without a valid branding.publicBaseUrl (#1172). Only a known companion (heard on air, not blacklisted) gets one: else the 404 of POST /api/account/identities; 409 when it is on this account already, the account is at accounts.maxIdentities, or its key is a Scout's (as POST /api/account/identities). Returns {challengeId, challenge, expiresAt}: the ASCII text the companion signs, one field per line: CoreScope-addid-v1, the public host (as the sign-in challenge), the companion's key, the nonce and the expiry. Never valid as a sign-in, nor a sign-in challenge here. Bound to this account and session, single use, 2 minutes. Charged to the account's write window.", Tag: "account", Response: schemaRef("AccountChallengeResponse")},
		"POST /api/account/identities/add/signed":          {Summary: "Send the companion's signature to add it", Description: "Body {challengeId, signature}. 404 without a valid branding.publicBaseUrl. The challenge is taken whatever the outcome; it must be this account's, under this session's generation, for this host, and the signature the companion's (401 otherwise); a companion blacklisted since the challenge answers 404, one whose key became a Scout's since the challenge 409. Returns 202 {requestId}; poll GET /api/account/identities/requests/{requestId}. The ingestor checks the signature again and refuses a companion that has another account (no merging).", Tag: "account"},
		"GET /api/account/identities/requests/{requestId}": {Summary: "Status of adding a companion", Description: "Returns {status: queued|pending|added|expired|refused|error, refusal: taken|mine|cap, error, expiresAt} for the session's own account; another account's request is 404. refused: the proof came, but the companion has its own account (taken), is on this account already (mine), or the account is full (cap).", Tag: "account"},
		"DELETE /api/account/identities/{identityId}":      {Summary: "Remove a companion", Description: "Removes one companion (the id from GET /api/account identities) and ends every session of the account once the ingestor applies it; this browser's cookie is cleared at once. Never charged to a write window, like sign out everywhere. 404 for a companion of another account; 409 for the account's only companion (delete the account instead). Returns 202 {requestId}.", Tag: "account"},
		"POST /api/account/identities/{identityId}/label":  {Summary: "Label a companion", Description: "Body {label}: 1-32 printable characters, or empty to clear it; shown to the account only. Returns 202 {requestId}; 404 for a companion of another account.", Tag: "account"},
		// Passkeys (#1170 M1): every route is 404 while accounts.passkeys.enabled is off
		"POST /api/account/passkeys/register/options": {Summary: "Start adding a passkey", Description: "Body {}; a session is required (401). Returns {challengeId, publicKey}: publicKey is the standard JSON form of PublicKeyCredentialCreationOptions (binary fields unpadded base64url) for the relying party branding.publicBaseUrl's host, with a resident key and user verification required, attestation none and the account's passkeys excluded. The challenge lives in the server's memory, works once and for 2 minutes; at most 3 per account (503 past it). 409 at 10 passkeys. Same-origin JSON only (403).", Tag: "account", Response: schemaRef("AccountPasskeyOptionsResponse"),
			Errors: []routeError{{Status: "401", Description: "Not signed in."}, {Status: "409", Description: "The account has 10 passkeys."}}},
		"POST /api/account/passkeys/register": {Summary: "Add a passkey", Description: "Body {challengeId, name (1-32 printable characters), credential (the PublicKeyCredential as JSON, binary fields unpadded base64url)}, at most 16 KiB; a session is required. The server verifies the registration (the relying party id byte for byte; the origin's scheme and host as branding.publicBaseUrl's, case-insensitive, a default port dropped, any path ignored; user verification) and queues it; returns 202 {requestId}, then GET /api/account/requests/{requestId} reports done or error. 400 for a registration that does not verify (the challenge is used up either way); 409 at 10 passkeys. Charged to the account write windows (429).", Tag: "account",
			Errors: []routeError{{Status: "401", Description: "Not signed in."}, {Status: "409", Description: "The account has 10 passkeys."}, {Status: "429", Description: "A write window is spent."}}},
		"DELETE /api/account/passkeys/credentials/{credentialId}": {Summary: "Remove a passkey", Description: "Removes one of the account's passkeys (the id from GET /api/account passkeys) and ends every session of the account once the ingestor applies it; this browser's cookie is cleared at once. Never charged to a write window, like sign out everywhere; a repeat while queued returns the same requestId. 404 for a passkey that is not this account's. Returns 202 {requestId}.", Tag: "account",
			Errors: []routeError{{Status: "401", Description: "Not signed in."}}},
		"POST /api/account/passkeys/login/options": {Summary: "Start a passkey sign-in", Description: "Body {}. Returns {challengeId, publicKey}: the JSON form of PublicKeyCredentialRequestOptions for a discoverable passkey (no user name), user verification required. Single use, 2 minutes, in memory only. Charged to accounts.loginsPerMinutePerIP and to an hourly window of accounts.loginsPerHour size of its own, never to the one code and companion sign-ins share (429); 503 while the session key does not exist yet or too many challenges are live. Same-origin JSON only (403).", Tag: "account", Response: schemaRef("AccountPasskeyOptionsResponse"),
			Errors: []routeError{{Status: "429", Description: "A sign-in window is spent."}}},
		"POST /api/account/passkeys/login": {Summary: "Sign in with a passkey", Description: "Body {challengeId, credential (the assertion as JSON, binary fields unpadded base64url)}, at most 16 KiB. On success sets the same session cookie as any sign-in and returns {identityPrefix, identityName, expiresAt}: the session names the account's oldest companion that is not blacklisted. A wrong origin or relying party, no user verification, an unknown, removed or replayed passkey, a counter that went back, a used or expired challenge and an account whose companions are all blacklisted answer the same 401. Writes nothing; the passkey's use is queued at most once a day.", Tag: "account",
			Errors: []routeError{{Status: "401", Description: "The passkey cannot sign in."}}},
		"GET /api/account/requests/{requestId}":      {Summary: "Status of an account change", Description: "Returns {status: queued|done|error, error, favoritesDeleted}. The request id is the capability. favoritesDeleted is present only on a done turn-off of Keep my favorites on my account (POST /api/account/sync), and only to a session of that account: the favorites the change deleted from the server, hidden nodes left out, so the browser that turned it off can keep them.", Tag: "account"},
		"GET /api/admin/region-scopes":               {Summary: "List region-scope decisions", Description: "Admin-only status of observed OTA region-scope names. config.json and hashRegionsPath remain the baseline; approved names form a persistent overlay.", Tag: "admin", Auth: true},
		"GET /api/admin/region-scopes/audit":         {Summary: "Recent region-scope decisions", Description: "Admin-only bounded audit trail of the latest 100 scope status changes.", Tag: "admin", Auth: true},
		"POST /api/admin/region-scopes/approve":      {Summary: "Approve an observed unknown region scope", Description: "Body {name}; queues a decision for the ingestor and returns 202 {requestId}. The scope matches packets received afterwards, and the ingestor then re-matches stored transmissions whose region is still unknown (#380, decode backfill): it only ever fills in an unknown scope, never rewrites one already matched, and abstains when two regions collide on the 16-bit code1. Progress is on /api/healthz under decode_backfill. At most " + fmt.Sprint(regions.MaxApprovedScopes) + " scopes can be approved at once, because every region adds one HMAC per scoped packet and raises the chance of an ambiguous 16-bit code1; at the limit the response is 409 and nothing is queued.", Tag: "admin", Auth: true},
		"POST /api/admin/region-scopes/reject":       {Summary: "Reject an observed unknown region scope", Description: "Body {name}; queues a rejection for the ingestor. No scope key is activated.", Tag: "admin", Auth: true},
		"POST /api/admin/region-scopes/revoke":       {Summary: "Revoke an approved region scope", Description: "Body {name}; queues revocation. The scope stops matching packets received afterwards. Stored packets keep the scope they were stored with. Names still configured in config.json or hashRegionsPath remain active.", Tag: "admin", Auth: true},
		"GET /api/admin/region-scopes/requests/{id}": {Summary: "Region-scope decision status", Description: "Returns queued, approved, rejected, revoked, or error from the ingestor-owned decision queue.", Tag: "admin", Auth: true},
		// Gateway downlink (docs/specs/gateway-downlink.md)
		"POST /api/gateway/tx":             {Summary: "Send a packet to an owned node through an observer", Description: "Body {observer, target, tx, own}: two 64-character public keys, a ready-made, browser-encrypted packet in hex, and own (optional). Only on when gateway.enabled and accounts are on (404 otherwise), and 404 to an account gateway.allowCompanions leaves out. The packet must pass the downlink rules (422 with reason bad_hex, bad_packet, type or route), and be addressed to target (422 target_mismatch). A CLI command (TXT_MSG) needs gateway.allowCli and a configured gateway.adminConsole (403 cli_disabled) and is taken only on the admin console's listener (403 cli_console_only here). The account needs an active verified link to target (403 not_verified_owner), target must be a repeater in nodes (422 target_not_repeater), the account needs an active verified link to the observer's node as well, whose key is the observer's (403 observer_not_owned: an observer, a Scout, sends only for the accounts that own it), the observer must have reported downlink on within gateway.observerFreshMinutes through one of gateway.sources (409 observer_unavailable), and the packet must never have been heard or sent before (409 seen_before). Bounded per account (gateway.accountPerHour, bursts of gateway.accountBurst), per flood login and per instance (429 rate_limited with Retry-After). A refusal is {error, reason}; a rate_limited one adds window, the limit behind it (account, cli, flood or instance). 503 while the queue is full. The 500s and the 503 this route writes itself come before anything is queued and carry queued: false with error; a 5xx without it may come from a proxy after the command was queued. Returns 202 {id}; the result arrives as a downlink_result WebSocket message {id, status, reason} carrying the latest status. Same-origin JSON only (403); 401 without a session. The admin console's listener serves this route too, with its own session (__Host-mv_console) and its exact origin (403 cross-origin request refused); there a CLI command also needs an observer whose status says cli: true (409 observer_no_cli), and counts against gateway.cliPerHour per account on top of the account limit (429 rate_limited). A packet with hops is taken only as one hop at 2-byte path hashes, along a route through observer that GET /api/gateway/routes/{pubkey} offers for target now, its cap of 40 aside (only the routes through that one observer are counted): the hop's bytes are the route's hops[0].prefix (422 hop_invalid otherwise, for any other shape too). With own true it is taken instead along the owner's own route: 2-byte path hashes, at most gateway.maxHops hops, each the prefix of exactly one repeater MeshView knows and shows with 2-byte paths confirmed and forwarding not known to be off, neither the target's nor the observer's prefix, none twice, and, with gateway.ownRouteNeedsEvidence, evidence for each link (422 hop_invalid with one message whatever the cause, so a hidden repeater reads as an unknown one). A packet without hops is not checked for a route. The checks run in this order: packet rules, cli_disabled, cli_console_only, target_mismatch, not_verified_owner, target_not_repeater, observer_not_owned, observer_unavailable, observer_no_cli, hop_invalid, seen_before, limits; a refused request is given back to every limit it was charged to. A site admin (an account gateway.siteAdminAccounts names) is not refused not_verified_owner or observer_not_owned on this listener for a REQ, ANON_REQ or PATH: it may ping any repeater and read its guest status through any observer that offers downlink, within the same limits, and the audit log marks such a send. Never for CLI, and not on the admin console's listener.", Tag: "account"},
		"GET /api/gateway/observers":       {Summary: "Observers that offer downlink", Description: "The observers on nodes the account owns (an active verified link, as POST /api/gateway/tx needs for the observer: the only ones that send for it), or every observer for a site admin (gateway.siteAdminAccounts) on the main listener, each not on a node it owns marked siteAdmin: true (left out otherwise; Ping and Guest status only, never telemetry), that reported a downlink state within gateway.observerFreshMinutes, empty for an account that owns none: {observers: [{id, name, iata, v, state, budget_ms, left_ms, at, usable, cli}], spacing_ms, own_scouts}, newest first; own_scouts is how many observers on nodes the account owns have ever reported a downlink state, fresh or not, blacklisted ones left out, so a page with an empty list can tell a quiet own Scout from none; spacing_ms is the least time between two commands to one observer (gateway.observerSpacingSeconds; a closer one is refused as observer_busy). usable is on, version 1, fresh and through a configured source; cli is whether its status said cli: true (its slot passes CLI replies; false while unknown). The admin console's listener serves this route too, with its own session. 404 while the gateway is off, and to an account gateway.allowCompanions leaves out; 401 without a session.", Tag: "account"},
		"POST /api/gateway/telemetry":      {Summary: "Turn background telemetry on or off for an owned repeater", Description: "Body {target, observer, on, hop, own, autoSwitch}, or {target, autoSwitch} alone: on (required but in the second) true collects the repeater's telemetry through observer with MeshView's key, every gateway.telemetry.intervalMinutes (backoffHours after backoffAfter unanswered requests), within telemetry's own budget (instancePerHour, observerPerHour; not the account's commands); false stops it, and observer is then ignored. Keys in any case. Only on when gateway.enabled, gateway.telemetry.enabled and accounts are on (404 otherwise). Turning it on answers 404 to an account gateway.allowCompanions leaves out; turning it off still works. The account needs an active verified link to target (403 not_verified_owner); to turn it on, target must also be a repeater in nodes (422 target_not_repeater), the account must own the observer's node by the same rule as POST /api/gateway/tx, or the observer is another owner's Scout (telemetry only; never through the site admin's list), and the observer must offer downlink by the same rules (409 observer_unavailable). Through another owner's Scout the pick runs when a verified owner of the Scout approved the repeater (while the Scout's share for others is 0 it is stored and stands still, reason shared_limit), and is otherwise a request to the Scout's owners (the repeater is stored and waits, see GET /api/gateway/scout-grants), unless refused: 403 sharing_off (gateway.telemetry.sharedScouts false), 403 observer_not_owned (the Scout has no verified owner), 403 not_approved or scout_closed (declined or stopped within the last 30 days), 409 observer_unavailable (a Scout the public pages hide), 409 request_limit (20 requests of the account already wait). What others' repeaters send through a Scout counts in its share for others: at most the Scout's own value (set by its owners, POST /api/gateway/scout-settings) or gateway.telemetry.sharedPerHour (default 10), never more than observerPerHour, of its requests an hour; the Scout owners' own repeaters go first. hop (optional, with on; ignored with off) asks the repeater through repeaters in between: the first 2 bytes of each one's key, 4 hex in any case, run together in order from the observer, one to four of them (400 otherwise); observer through hop must be one of the routes GET /api/gateway/routes/{pubkey} offers for target now, its cap of 40 aside (only the routes through that one observer are counted; 422 hop_invalid), unless own. own (optional, with on) makes observer through hop, or directly without hop, the owner's own route, kept by an automatic switch: taken when it has at most gateway.maxHops hops, each the prefix of exactly one repeater MeshView knows and shows with 2-byte paths confirmed and forwarding not known to be off, neither the target's nor the observer's prefix, none twice, and, with gateway.ownRouteNeedsEvidence, evidence for each link: the observer heard the first repeater directly as GET /api/gateway/hops/{pubkey} lists it in hears (or the target, by Heard By, as its heardTarget), and each next one hears the one before in the neighbour graph or a neighbour list (422 hop_invalid with one message whatever the cause, so a hidden repeater reads as an unknown one). Without hop the repeater is asked directly. autoSwitch (optional, with on; ignored with off; missing reads as false, so send it with each on): true lets MeshView move collecting by itself to another route GET /api/gateway/routes/{pubkey} offers for target, once backoffAfter requests in a row got no answer, at most once every gateway.telemetry.switchHours (default 24, 1 to 168) and not within switchHours of the owner's last on, which picks the route: the first route offered that is not the current one, through an observer whose node the account owns or a Scout whose owners approved the repeater (a switch never asks, and never takes a Scout whose share for others is 0). It never switches back just because the old route works again; the owner's own on clears the route switched from. {target, autoSwitch} without on changes only that choice, for a repeater already collected (refused not_enabled otherwise), keeping its route and counts, so it can change while the route is not offered or its observer is away; it needs a verified owner; false passes like turning off, and true, like on, answers 404 to an account gateway.allowCompanions leaves out. 30 changes an hour per account, bursts of 5 (429 rate_limited with Retry-After); 503 while the queue is full. Returns 202 {id, entry, reason}: entry (with on) runs or request, reason shared_limit for an approved pick that stands still; the ingestor checks the request again and applies it; poll GET /api/gateway/telemetry/{pubkey}?request={id} for applied (with reason awaiting_approval for a request, shared_limit for one that stands still), or refused with a reason (not_verified_owner, target_not_repeater, observer_not_owned, observer_unavailable, hop_invalid, expired, bad_request, not_enabled, gateway_closed, sharing_off, not_approved, scout_closed, request_limit). Same-origin JSON only (403); 401 without a session.", Tag: "account"},
		"GET /api/gateway/routes/{pubkey}": {Summary: "The routes to an owned node through observers that offer downlink", Description: "For a verified owner of the node, or a site admin (gateway.siteAdminAccounts) on the main listener (401 without a session, 403 not_verified_owner): {target, routes: [{observer, observerName, iata, leftMs, cli, snr, hops, access}]}, the ways MeshView can reach the node now, at most 40, never null. A route is an observer on a node the account owns (any observer for a site admin, marked siteAdmin: true when not on a node it owns), or, with for=telemetry, another owner's Scout background telemetry may use, that offers downlink now by the rules of POST /api/gateway/tx (routes through other observers are left out before the 40 are counted) and either heard the node's own transmissions (hops [], direct) or heard those of a repeater in between, the one entry of hops. hops is the repeaters in between in order from the observer, a list for one shape with any number of hops (never null); this call offers one at most. snr is the observer's mean SNR of what it heard (the node's on a direct route, the hop's otherwise), null when none was measured. A hop is {prefix, pubkey, name, evidence, snr, evidenceAt}: prefix the first 2 bytes of its key as the packets carry them (4 lower-case hex), evidence why it is thought to hear the node: neighbour_list (a telemetry neighbour list, the node's naming it or its naming the node) or neighbour_graph (an edge of the neighbour graph that is not ambiguous); snr and evidenceAt (Unix seconds) are the evidence's, null when it has none. A hop is any repeater MeshView knows alone by that prefix, with 2-byte paths confirmed, whose forwarding is not known to be off, that the node list does not hide; neither the node's prefix nor the observer's. Direct routes come first, strongest first; then routes through a hop, a neighbour list before the graph, then by SNR; at most 24 hops are looked at. Pass a route's observer and its hops' prefixes run together as hop to POST /api/gateway/telemetry. for=telemetry is the node page's background telemetry picker: for the node's own verified owner only (403 not_verified_owner for anyone else, a site admin too), on the main listener only (400 otherwise, and for any other value). Its routes are the account's own and other owners' Scouts, with no site admin's list at all (no route is marked siteAdmin), each with access; the account's own routes count first toward the 40, and routes through other owners' Scouts fill only the places left, so they never push an own route out. leftMs and cli (the observer's airtime left and whether it takes CLI commands, as GET /api/gateway/observers gives them) are left out on a route through another owner's Scout. access is what background telemetry may do through the route's observer, by ownership and approval, never by the site admin's list: own (a Scout on a node the account owns), granted (another owner's Scout whose verified owners approved the node; at a share for others of 0 it stands still, shared_limit) or ask (a pick asks the Scout's owners; offered whether or not the Scout has a verified owner, and while the account's open requests are full, so the pick says why). Another owner's Scout is left out when the public pages hide it, while sharing is off, and within 30 days of a decline or a stop. Without for=telemetry the call is unchanged: the account's own observers or a site admin's, never another owner's Scout, and no access; Ping and Guest status read it so, and GET /api/gateway/observers. The admin console's listener serves this route too, with its own session, without for. Like GET /api/gateway/observers it is 404 to an account gateway.allowCompanions leaves out. Never cached (no-store). 404 while gateway.enabled or accounts are off; 400 for a bad key.", Tag: "account", QueryParams: []paramMeta{{Name: "for", Description: "telemetry: the background telemetry picker's routes, for the node's own verified owner on the main listener: the account's own routes and other owners' Scouts, each with access, and no site admin's list. Left out: the routes as Ping, Guest status and the console read them, with no access.", Type: "string", Enum: []string{"telemetry"}}}},
		"GET /api/gateway/hops/{pubkey}":   {Summary: "What a picker of the owner's own route to an owned node needs", Description: "For a verified owner of the node, or a site admin (gateway.siteAdminAccounts) on the main listener (401 without a session, 403 not_verified_owner), in one call: {target, maxHops, needsEvidence, observers, repeaters, links}, every list never null. maxHops is gateway.maxHops, the most repeaters an own route may go through (POST /api/gateway/telemetry and POST /api/gateway/tx with own); at 0 repeaters and links are empty. needsEvidence is gateway.ownRouteNeedsEvidence: an own route is then taken only with evidence for each link. observers: each observer on a node the account owns (each one for a site admin, marked siteAdmin: true when not on a node it owns) that offers downlink now by the rules of POST /api/gateway/tx, {observer, observerName, iata, leftMs, cli, heardTarget, snr, hears}: heardTarget whether it heard the node directly (Heard By), snr that mean SNR (null when none was measured), hears the repeaters of the list it heard directly, read from its own receptions (a relayed advert counts under the one repeater its last hop names), as {prefix, snr}, strongest first, never one under its own prefix; gateway.ownRouteNeedsEvidence takes the first link of an own route the same way. repeaters: each repeater a route may go through, {prefix, pubkey, name, lat, lon, hearsTarget}, by prefix: exactly one repeater or room MeshView knows under the prefix, a repeater with 2-byte paths confirmed whose forwarding is not known to be off, that the node list does not hide, not under the node's prefix. hearsTarget is its evidence of hearing the node as GET /api/gateway/routes/{pubkey} takes it, {evidence, snr, evidenceAt}, null when there is none. links: {a, b, evidence, snr, evidenceAt} for two repeaters of the list (a before b) that hear each other, the strongest of an edge of the neighbour graph that is not ambiguous (neighbour_graph) and a telemetry neighbour list (neighbour_list); snr and evidenceAt (Unix seconds) are the evidence's, null when not known. Leaving out the observer's own prefix is the caller's: the server refuses it as a hop. The part that is the same for every node and every account is kept for 10 seconds; the account's observers are picked from it on each call. The admin console's listener serves this route too, with its own session. 404 to an account gateway.allowCompanions leaves out, and while gateway.enabled or accounts are off; 400 for a bad key. Never cached (no-store).", Tag: "account"},
		"GET /api/gateway/telemetry/{pubkey}": {Summary: "Background telemetry of a repeater", Description: "Public: anyone, signed in or not, gets {enabled, intervalMinutes, backedOff, schedule, lastOkAt, series, firmware, neighbours, clock, via} (the graphs are public). schedule is the instance's settings, the same for every repeater: {turnMinutes, sensorsHours, dailyHours, backoffAfter, backoffHours, observerPerHour, spacingSeconds, tickSeconds}: a turn (the status) every turnMinutes; after an answered turn the follow-ups one a tick, the sensors every sensorsHours (0 with gateway.telemetry.status off, when each turn asks the sensors) and the firmware, the neighbours and the clock every dailyHours; every backoffHours after backoffAfter unanswered requests in a row; through one observer at most observerPerHour commands an hour, spacingSeconds apart, the runner looking every tickSeconds. Everyone's schedule also has nextAt: when the next turn is due (the last turn plus intervalMinutes, an estimate; null before the first turn, while it is not collected, while its readings are not public and while the runner does not ask it: its account left out by gateway.allowCompanions, or no longer owning the node of the observer it is asked through). via is the observer the repeater is asked through now, {id, key, name, hops}, null while it is not opted in (also after an opt-out, whose readings stay public), and for everyone but the owner while it was never allowed through that observer (waiting on a request to the Scout's owners, or declined with no approval before): id is the observer's id as its observers row spells it, for GET /api/observers/{id} (\"\" when it has no row), key the stored key (64 hex, upper case) and name its name (\"\" when none). It is named whether or not the node list would hide that observer. hops is the repeaters in between in order from the observer, each {prefix, pubkey, name}, [] when the repeater is asked directly (never null): prefix the first 2 bytes of its key (4 lower-case hex), pubkey and name the one repeater MeshView knows by it (both \"\" when it knows none or more than one, or the node list hides it, on the owner's view too). intervalMinutes is how often the repeater is asked now: gateway.telemetry.intervalMinutes, or backoffHours once backoffAfter requests in a row got no answer (backedOff true) until it answers again. A repeater the admin hid (gateway.telemetry.adminCanHide) or the node list hides reads as one never collected (enabled false, series [], firmware, neighbours, clock and via null). An account with an active verified link to the repeater gets the full state instead: {key, grant, enabled, public, observer, enabledAt, lastTryAt, lastOkAt, lastFloodAt, pathAt, lastError, intervalMinutes, backedOff, paused, schedule, series, firmware, neighbours, clock, via, autoSwitch, switchedAt, switchedFrom}. paused says why the runner does not ask the repeater now, by the same rule as the opt-in (see POST /api/gateway/telemetry): observer_not_owned while it is opted in through an observer whose node the account no longer owns and no owner of that Scout approved it, sharing_off while telemetry through another owner's Scout is off on the instance, awaiting_approval while its request waits for the Scout's owners, not_approved after they declined, scout_closed after they stopped it, shared_limit while the Scout's share for others is 0; it is asked again once allowed (turning it off still works); else null. The owner's schedule adds unanswered (the requests in a row with no answer, the one in flight once its answer window is over) and followUps, in the order they are asked: [{kind: sensors|firmware|neighbours|clock, everyHours, lastAt, nextAt}], an empty list while not opted in; lastAt is when it was last asked, nextAt the estimate of the next (null until there is one and while the runner does not ask it; at or before now: on the next tick after an answered turn). The owner's nextAt, the follow-ups' included, is also null while the identity rule hides the repeater, which the runner skips. The times are estimates: a due request goes on the first tick at or after its time that the budget allows. key is MeshView's telemetry public key (\"\" until the ingestor made one) and grant the command that gives it read access on the repeater (setperm <key> 1); public is whether everyone sees the readings. autoSwitch is the owner's choice to have the route switched by itself (false while not opted in); switchedAt (Unix seconds) is when MeshView last did, null before the first and kept when the owner picks a route; switchedFrom is the route it switched from, shaped as via, until the owner picks a route again (null otherwise); its own is true when that route is the one the owner built (an own route), so going back picks it as an own route. observer to lastError are null while the repeater is not opted in; times are Unix seconds. series is the readings of the last 7 days, at most 5000 rows (the newest), as [{name, channel, points: [[unixSeconds, value], ...]}], oldest point first: the sensors' Cayenne LPP readings, and, when gateway.telemetry.status is on, the repeater's status each turn: its battery as the sensors' voltage on channel 1, and on channel 0 uptime_secs, noise_floor_dbm, last_rssi_dbm, last_snr_db, tx_queue and radio_error_flags (MeshCore's ERR_EVENT_* bits since the repeater started or its stats were cleared), and since the answer before, when the repeater did not restart in between: tx_air_pct, rx_air_pct and the per-hour rates recv_per_hour, sent_per_hour, recv_flood_per_hour, recv_direct_per_hour, sent_flood_per_hour, sent_direct_per_hour, flood_dups_per_hour, direct_dups_per_hour, recv_errors_per_hour (none for a counter that fell, or a duplicate count at its 65535 limit). Once a day (gateway.telemetry.dailyHours) after an answered turn the repeater is also asked for its firmware and its neighbours: firmware is {version, at}, the version it last reported and when, null until it first did; neighbours is its last neighbours answer, null until the first: {at, total, list: [{prefix, pubkey, name, heardAt, snr}]}, total the repeaters it hears directly in all and list the strongest 11 of them by SNR (dB), strongest first; prefix is the first 6 bytes of a neighbour's key in hex, pubkey and name the known node it names when exactly one has that prefix (else null), heardAt when the repeater last heard it. A neighbour the node list hides is left out of list. After them it is asked its clock with an anonymous request (ANON_REQ_TYPE_BASIC, the same as a ping): clock is {offsetSeconds, forwardingOff, at}, its last answer, null until the first: offsetSeconds its clock minus ours when the answer came (positive: ahead), forwardingOff whether it said its forwarding is off, at when. ?request={id} (an id POST /api/gateway/telemetry returned) is for the owner only (401 without a session, 403 not_verified_owner): it adds request {id, status, reason}: pending while queued, then applied or refused with a reason, or unknown. 404 while telemetry is off; 400 for a bad key or request id.", Tag: "account",
			QueryParams: []paramMeta{{Name: "request", Description: "A request id POST /api/gateway/telemetry returned (32 hex characters); owner only. Adds that request's result.", Type: "string"}}},
		"GET /api/gateway/scout-grants": {Summary: "A Scout owner's answers to telemetry through another owner's Scout", Description: "For a signed-in account (401 without a session): {scouts: [{observer, name, grantsBefore, grants: [{target, name, state, requestedAt, decidedAt, givenBefore, use}]}], request?}, the Scouts the account has an active verified link to that have grants, never null, with at most 500 grants in all. A repeater's owner may ask for background telemetry through a Scout another account owns; the pair (Scout, repeater) then waits as requested until a verified owner of the Scout decides. state is requested, approved, declined or stopped; requestedAt when it was last asked and decidedAt the last decision (Unix seconds, null before the first). givenBefore is true for an approval given by an account that is no current verified owner of the Scout, or was deleted; grantsBefore counts them per Scout. use is the repeater's use of the Scout over the last 24 h, the telemetry requests MeshView sent through it for an account that did not own the Scout: {count, airtimeMs, lastAt, kinds: [{kind, count, airtimeMs}]}, airtimeMs as the Scout reported it (0 for a request whose result has not come), lastAt when the last went out (Unix seconds), kinds by the packet's type as the log keeps it: request (status, sensors, firmware or neighbours), clock or path; null when the repeater sent nothing through the Scout in the 24 h. No account is named. Requests no repeater waits on any more, and repeaters the node list hides, are left out. ?request={id} (an id POST /api/gateway/scout-grants returned) adds request {id, status, reason}: pending, then applied or refused with a reason (observer_not_owned, grant_changed, expired, bad_request), or unknown. Never cached (no-store). 404 while background telemetry is off; 400 for a bad request id.", Tag: "account",
			QueryParams: []paramMeta{{Name: "request", Description: "A request id POST /api/gateway/scout-grants returned (32 hex characters). Adds that decision's result.", Type: "string"}}},
		"POST /api/gateway/scout-grants": {Summary: "A Scout owner approves, declines or stops telemetry through the Scout for a repeater", Description: "Body {observer, target, action}: observer the Scout's key and target the repeater's, in any case; action approve (from any state; approving an approved pair makes it this account's), decline (only what is requested) or stop (only what is approved). Any account with an active verified link to the Scout's node may decide (403 observer_not_owned); the pair must exist and be in a state the action fits (409 grant_changed). 60 decisions an hour per account, bursts of 20 (429 rate_limited with Retry-After); 503 while the queue is full. Returns 202 {id}: the ingestor checks the owner and the state again and applies it; poll GET /api/gateway/scout-grants?request={id}. Same-origin JSON only (403); 401 without a session; 400 for a bad body. 404 while background telemetry is off.", Tag: "account"},
		"GET /api/gateway/scout-settings": {Summary: "A Scout owner's share for others of the Scout's hourly telemetry requests", Description: "For a signed-in account (401 without a session): {defaultSharedPerHour, observerPerHour, sharing, scouts: [{observer, name, sharedPerHour, inForce}], request?}. defaultSharedPerHour is the operator's gateway.telemetry.sharedPerHour in force (at most observerPerHour), observerPerHour the hourly limit of telemetry requests through one Scout. sharing is gateway.telemetry.sharedScouts: while false the site runs no other owner's repeater through a Scout (sharing_off), though decisions and values are still taken. scouts is the Scouts (nodes with an observers row, or with grants once the settings table exists) the account has an active verified link to, at most 100, never null: observer the key (64 hex, upper case), name its observers row's (\"\" without one), sharedPerHour the Scout's own value (null for the default) and inForce the value the runner uses (the smaller of the own value, or the default, and observerPerHour). Others' approved repeaters may use at most inForce of the Scout's requests an hour; 0 makes them stand still (shared_limit) without changing the approvals. The value belongs to the Scout, not to an account: it stays when its owners change. ?request={id} (an id POST /api/gateway/scout-settings returned) adds request {id, status, reason}: pending, then applied or refused with a reason (observer_not_owned, expired, bad_request), or unknown. Never cached (no-store). 404 while background telemetry is off; 400 for a bad request id.", Tag: "account",
			QueryParams: []paramMeta{{Name: "request", Description: "A request id POST /api/gateway/scout-settings returned (32 hex characters). Adds that setting's result.", Type: "string"}}},
		"POST /api/gateway/scout-settings": {Summary: "A Scout owner sets the Scout's share for others of its hourly telemetry requests", Description: "Body {observer, sharedPerHour}: observer the Scout's key in any case, sharedPerHour 0 up to gateway.telemetry.observerPerHour, or null to go back to the operator's default (400 otherwise). Any account with an active verified link to the Scout's node may set it (403 observer_not_owned); with two owners the last write wins. Shares the 60 an hour per account, bursts of 20, of POST /api/gateway/scout-grants (429 rate_limited with Retry-After); 503 while the queue is full. Returns 202 {id}: the ingestor checks the owner and the range again and stores it; poll GET /api/gateway/scout-settings?request={id}. Same-origin JSON only (403); 401 without a session. 404 while background telemetry is off.", Tag: "account"},
		"GET /api/admin/gateway/telemetry": {Summary: "Admin: repeaters with background telemetry", Description: "X-API-Key required. {canHide, nodes: [{pubkey, name, enabled, lastOkAt, hidden}], request?}: the repeaters opted in now and those hidden earlier, by name, at most 1000. canHide is gateway.telemetry.adminCanHide. ?request={id} adds the result of a visibility change: pending, applied, refused with a reason (hiding_off, expired, bad_request), or unknown. 404 while telemetry is off.", Tag: "admin", Auth: true,
			QueryParams: []paramMeta{{Name: "request", Description: "A request id POST /api/admin/gateway/telemetry/{pubkey}/visibility returned (32 hex characters). Adds that change's result.", Type: "string"}}},
		"POST /api/admin/gateway/telemetry/{pubkey}/visibility": {Summary: "Admin: hide a repeater's telemetry graphs from the public, or show them again", Description: "X-API-Key required. Body {hidden}. hidden true needs gateway.telemetry.adminCanHide (403 hiding_off); false is always allowed, so switching the option off never locks a hide in. A hide stays when the owner opts out and in again; the owner still sees their own graphs. Returns 202 {id}; poll GET /api/admin/gateway/telemetry?request={id}. 404 while telemetry is off; 400 for a bad key or body; 503 while the queue is full.", Tag: "admin", Auth: true},
		"GET /api/admin/gateway/update":                         {Summary: "Admin: Scouts and their updates through MeshView", Description: "X-API-Key required. {ready, enabled, reason?, now, perScoutHours, confirmMinutes, noNewVersionMinutes, scouts: [{id, name, iata?, source, state, update, model, firmwareVersion, at, heardAt, askable, blocked?, nextAt?}], log: [{id, createdAt, askedBy, accountId?, observer, name, source, status, reason?, publishedAt, resultAt, startedAt, outcome?, outcomeAt, firmwareBefore?, firmwareAfter?, heardAt}], request?}. scouts: every observer with a downlink status within observerFreshMinutes, state off included, blacklisted ones left out, newest first, at most 500; model and firmwareVersion as the observer row stores them; at is its last live status with a downlink state and heardAt when it was last heard (Unix s); askable says whether the POST would queue now, otherwise blocked names the reason (observer_unavailable, observer_no_update, update_in_progress, or update_limit with nextAt). log: the newest 200 update rows, newest first; askedBy is operator, site_admin, account or nobody (a started that no request was waiting on); outcome is unconfirmed, updated, rolled_back, not_updated, no_new_version, failed or dropped. ready is false, with both lists empty, until the ingestor's update migration is in; enabled is false with reason gateway_disabled, updates_disabled or not_ready. ?request={id} adds a queued request's result: pending, published, publish_failed or refused with a reason, or unknown.", Tag: "admin", Auth: true},
		"POST /api/admin/gateway/update/{observer}":             {Summary: "Admin: ask one Scout to update its firmware through MeshView", Description: "X-API-Key required. No body. Queues an update message for the Scout {observer} (64 hex) through the source its last live status came through; its state need not be on. The ingestor checks it again, logs it and publishes it. Returns 202 {id}; poll GET /api/admin/gateway/update?request={id}, and read the log row with that id for the Scout's answer and the outcome. 403 gateway_disabled, or updates_disabled (gateway.updates.enabled); 503 not_ready until the ingestor's update migration is in; 409 observer_unavailable (no fresh status through a gateway source), observer_no_update or update_in_progress; 429 update_limit with Retry-After (one started update per Scout every gateway.updates.perScoutHours); 400 for a bad key; 503 with Retry-After while the queue is full.", Tag: "admin", Auth: true},
		"GET /api/gateway/update/{observer}":                    {Summary: "A site admin's view of one Scout's updates through MeshView", Description: "For an account gateway.siteAdminAccounts names, on the main listener only (the admin console's listener answers 404). 404 while the gateway is off and to an account gateway.allowCompanions leaves out; 401 without a session; 403 not_site_admin for every other account. {ready, enabled, reason?, now, perScoutHours, confirmMinutes, noNewVersionMinutes, scout, mine, request?}, opening as GET /api/admin/gateway/update does. scout is the Scout {observer} (64 hex, any case) as the operator's list has it, without its source: {id, name, iata?, state, update, model, firmwareVersion, at, heardAt, askable, blocked?, nextAt?}; null while it has no downlink status within observerFreshMinutes, is blacklisted, or ready is false. mine is what came of the account's own newest request for this Scout, from its update log row: {id, createdAt, status, reason?, publishedAt, resultAt, startedAt, outcome?, outcomeAt, firmwareBefore?, firmwareAfter?, heardAt}; null for none. No other row of the update log is served: the log stays the operator's. ?request={id} adds request {id, status, reason?} for one of the account's own requests for this Scout: pending while it waits, then the ingestor's answer (published, publish_failed or refused with a reason), or, once that is pruned, its log row's; unknown for any other id, whatever the queue holds. 400 for a bad key or request id.", Tag: "account"},
		"POST /api/gateway/update/{observer}":                   {Summary: "A site admin asks one Scout to update its firmware through MeshView", Description: "For an account gateway.siteAdminAccounts names, for any Scout, on the main listener only (the admin console's listener answers 404). The main session and the same-origin JSON write check of POST /api/gateway/tx (403 otherwise); 404 while the gateway is off and to an account gateway.allowCompanions leaves out; 401 without a session; 403 not_site_admin for every other account. No body is read. Past that, the checks of POST /api/admin/gateway/update/{observer}, in its order and with its reasons: 403 updates_disabled; 503 not_ready; 400 for a bad key; 409 observer_unavailable, observer_no_update or update_in_progress; 429 update_limit with Retry-After (the Scout's limit, whoever asked); 503 with Retry-After while the queue is full. Queues the account's request, marked as a site admin's, through the source the Scout's last live status came through; the ingestor checks the site admin list and gateway.allowCompanions again (not_site_admin, gateway_closed), logs it with the account and site_admin 1, and publishes it. Returns 202 {id}; poll GET /api/gateway/update/{observer}?request={id}. Past the session check, every 500 it writes and the 503 for a full queue carry queued: false: nothing was queued.", Tag: "account"},
		"GET /api/gateway/telemetry/{pubkey}/series": {Summary: "A repeater's background telemetry over a period", Description: "The Telemetry view's readings: {name, range, from, to, bucketSecs, firstAt, retentionDays, truncated, restarts, series}. Who sees them is GET /api/gateway/telemetry/{pubkey}'s rule: an account with an active verified link to the repeater always; everyone else, signed in or not, unless the admin hid the repeater (gateway.telemetry.adminCanHide) or the node list hides it. A repeater whose readings the caller may not see, and one with none kept, is 404, alike. After the owner turns telemetry off the readings stay public for the retention. range picks the period and how it is averaged: 24h and 7d give every reading (series[].points, [[unixSeconds, value], ...], bucketSecs 0); 30d six-hour averages (bucketSecs 21600); 90d, 180d, 365d and all daily averages (bucketSecs 86400), all at any length of history. An average is series[].buckets, [[start, mean, min, max, count], ...]: start a UTC bucket edge, mean rounded to 4 significant digits, min and max readings as stored. end (Unix seconds, default now) is the last second the period covers, kept within [firstAt, now]; an averaged period widens to whole buckets, from down and to up. all runs from firstAt's day to the end of today and ignores end. from is inclusive and to exclusive, both Unix seconds. firstAt is the oldest reading kept (null when none) and retentionDays how long readings are kept. The readings of 24h and 7d are at most 20000, the newest: truncated is true when older ones were left out (never for the averaged ranges). series, at most 64, by channel then name, has each reading with a value before to: {name, channel, latest, points or buckets}, latest the newest [unixSeconds, value] before to. uptime_secs is not a series: restarts lists the times in [from, to) the repeater started a run (a reading's time less its uptime, moved on by more than 120 s from the reading before's). radio_error_flags, a bit field, has its latest value only. The answer is never cached (no-store), so a hide shows on the next request. 404 while telemetry is off; 400 for a bad key, range or end.", Tag: "account",
			QueryParams: []paramMeta{
				{Name: "range", Description: "the period and its averaging", Type: "string", Required: true, Enum: []string{"24h", "7d", "30d", "90d", "180d", "365d", "all"}},
				{Name: "end", Description: "Unix seconds, the last second of the period; default now; ignored for all", Type: "integer"},
			}},
		"GET /api/gateway/telemetry/observer/{key}": {Summary: "The repeaters an observer is asked through for background telemetry", Description: "The observer page's Telemetry section: {repeaters: [{pubkey, name, lastOkAt, hops, intervalMinutes, backedOff, lastTryAt, nextAt}], schedule, lastHour, airtime}, the repeaters whose owners turned telemetry on through this observer and whose readings the public sees, by name, at most 200. A repeater never allowed through this observer is left out: one waiting on its owner's request to the Scout's owners, or declined with no approval before (see GET /api/gateway/scout-grants). pubkey is the repeater's key (lower-case hex), name its name (\"\" when the node list has none), lastOkAt when its last answer to a request sent through this observer came (Unix seconds; null before the first through it, also after the owner moved the repeater here or turned telemetry off and on again). hops is the repeaters in between in order from the observer, each {prefix, pubkey, name}, [] when it is asked directly (never null): prefix the first 2 bytes of its key as the packets carry them (4 lower-case hex), pubkey and name the one repeater MeshView knows by that prefix (both \"\" when it knows none or more than one, or the node list hides it). intervalMinutes is how often the repeater is asked now and backedOff whether that is the back-off, as on its node page; lastTryAt when MeshView last asked it and nextAt when its next turn is due (an estimate), both null before the first turn; nextAt also while the runner does not ask it. schedule is the instance's settings as GET /api/gateway/telemetry/{pubkey} gives them (without nextAt), the same on every answer. lastHour is the telemetry requests sent through this observer in the last hour as the runner's budget counts them against schedule.observerPerHour: all of them, those to repeaters the list leaves out included. A repeater the admin hid (gateway.telemetry.adminCanHide) or the node list hides is left out, and so is one whose owner turned telemetry off, whose readings stay public on its own page; the list says nothing of the repeaters it leaves out, by name or by number; only lastHour counts their requests too. airtime is MeshView's transmissions through the observer, for everyone: {dayMs, share}, dayMs the airtime of every request MeshView sent through it in the last 24 h (telemetry and the owners' commands alike) as the observer reported it for each (ms); share {pct, from, to, meshviewMs, scoutMs} is that airtime over one stretch against the observer's own transmit airtime over it (observer_metrics tx_air_secs): the stretch from its first sample after its last restart in the 24 h (from, Unix seconds) to its newest (to), meshviewMs MeshView's airtime sent in it and scoutMs the observer's own, pct the one as a percentage of the other (at most 100); share is null when the stretch is under 30 minutes or the newest sample is over 15 minutes old. airtime is null while the gateway's tables are missing. The observer itself is not checked: one the node list would hide lists its repeaters too. key is the observer's key, 64 hex in any case; an unknown key, and one with none to show, answer {repeaters: [], schedule, lastHour, airtime}. The answer is never cached (no-store). 404 while telemetry is off; 400 for a bad key.", Tag: "account"},
		// Node links (#1018 M2a)
		"POST /api/account/links":                                              {Summary: "Get one code to link repeaters, room servers and companion Scouts", Description: "Body {pubkeys: [...]}: 1 to accounts.maxNodesPerCode (20) distinct keys. Returns 202 {requestId, code, expiresAt, nodes: [{pubkey, name, role, nameBudgetBytes, suggestedName}]}: put the code in each node's name (set name <suggestedName>; a companion Scout's name is set in the app it is connected to) as a whole word within nameBudgetBytes (23 with a position, 31 without) and send an advert from each; each node is proven by its own new, signature-valid advert that is newer than the last one applied for it. The code lasts 24 hours. An unknown node, a node that is not a repeater, a room server or a companion that is a Scout now (an observer that reports a downlink state), and a hidden one all answer the same 404; 409 when the node has accounts.maxOwnersPerNode owners and none is self-reported, or the account already owns it. Bounded by accounts.linkCodesPerHourPerAccount and the account write windows (429). Same-origin JSON only (403); 401 without a session.", Tag: "account"},
		"POST /api/account/nodes/{pubkey}/station":                             {Summary: "Edit a linked node's station data", Description: "#1018 M2d. Body as POST /api/nodes/{pubkey}/antenna-claims (a height part {heightM} | {clear:true} and/or a details part {details} | {clearDetails:true}, with photo:\"keep\" to keep the node's photos), with no code and no advert: the account must have an active link to the node (verified or self-reported). Returns 202 {requestId, review?}; poll GET /api/account/requests/{requestId}. requestId is also the id of the edit's claim row, so an edit that sets details can take a station photo through POST /api/antenna-claims/requests/{requestId}/photo. The whole edit applies at once, contactPublic, a hardwareModel and an installationNote included (only station photos wait for the administrator); review is probation (for accounts.probationHours after joining a node that already had an owner) or objection (an open objection against the link), and then the whole edit waits. The last write wins by edit time. 403 when accounts or antenna claims are off (details: when station details are off); 404 for a node the account does not own, or a hidden, unknown or unpositioned node; 429 over the account write windows. Same-origin JSON only; 401 without a session.", Tag: "account"},
		"POST /api/account/nodes/{pubkey}/photo":                               {Summary: "Add a station photo as a verified owner (#1145)", Description: "The body is the image itself, exactly as POST /api/antenna-claims/requests/{requestId}/photo takes it (type, size and pixel checks, re-encode without metadata, the per-IP budget it shares with that route, the decode slots). No claim id and no upload window: the signed-in account must have an active verified link to the node, and the photo is added to the node's station details in force, whenever they were proven. ?primary=1 (#1304) marks the photo make primary when approved. Returns 202 {photoId, status: queued, width, height}; poll GET /api/antenna-claims/photos/{photoId}. An administrator reviews every photo, and the same caps apply. With antennaClaims.photos.autoApproveVerified on (#1304 M4, off by default) the ingestor instead approves the upload at once (status approved when polled, autoApproved in GET /api/account/nodes/{pubkey}/photos) unless the node or a companion of the account is in nodeBlacklist, the link is on probation or has an open objection, or maxApprovedPerNode photos of the node were auto-approved in the last 24 h; the 202 is answered before the ingestor decides. 403 while accounts or photos are off, cross-site, without a session, and for any account without an active verified link to the node (a self-reported link included), with the same body whatever the node; 404 for a hidden, unknown or unpositioned node the account is linked to; 409 while a claim that sets or clears the node's station details waits for the administrator (an owner's link edit under probation or an objection, this account's or a co-owner's, or an advert claim: its approval would replace the details in force and their photos; its author can add the photo to that edit through its claim-id route, anyone after the decision), and without station details in force. Same-origin only.", Tag: "account"},
		"GET /api/account/nodes/{pubkey}/photos":                               {Summary: "A verified owner's view of the node's photos", Description: "#1304: {photos: [{id, status: pending|approved, position, primary?, primaryOnApprove?, createdAt, approvedAt?, autoApproved?}], maxPendingPerNode, maxApprovedPerNode}: every photo of the node, the approved ones in the owner's order (the first is the primary, the node's cover: the coverPhotoId of /station, which shows no photo while the node is stale) and then the pending ones in upload order, with the operator's per-node caps. Pending photos are never in a public response; this list and the image route are the owner's only view of them. Cache-Control no-store." + ownerPhotoRoutes, Tag: "account"},
		"GET /api/account/nodes/{pubkey}/photos/{file}":                        {Summary: "A verified owner's own photo image", Description: "#1304: file is {photoId}.jpg of a pending or approved photo of this node; size is thumb or full (default). image/jpeg with Cache-Control private, no-store. Another node's photo, an unknown id or another size answers 404." + ownerPhotoRoutes, Tag: "account", QueryParams: []paramMeta{{Name: "size", Description: "thumb or full (default)", Type: "string"}}},
		"POST /api/account/nodes/{pubkey}/photos/order":                        {Summary: "Reorder a node's approved photos", Description: "#1304: body {order: [photoId…]}, the node's approved photos in the new order (1-10 distinct ids, exactly one JSON object); the first becomes the primary photo, the cover of the Map popup and the share card. Set primary is this order with that photo first. 400 for a malformed body, 409 when the ids are not exactly the node's approved photos. The change is written to the node's history (photoChanges)." + ownerPhotoRoutes + ownerPhotoWrites, Tag: "account"},
		"POST /api/account/nodes/{pubkey}/photos/{photoId}/primary-on-approve": {Summary: "Make a pending photo primary when approved", Description: "#1304: body {on: true|false} for a pending photo of this node: when an administrator approves it, it goes first in the order. 400 for a malformed id or body, 404 for a photo that is not this node's, 409 for an approved one." + ownerPhotoRoutes + ownerPhotoWrites, Tag: "account"},
		"DELETE /api/account/nodes/{pubkey}/photos/{photoId}":                  {Summary: "Remove a node's photo", Description: "#1304: deletes a pending or approved photo of this node, row and files, as an administrator's reject does; removing the primary makes the next photo the primary. 400 for a malformed id, 404 for a photo that is not this node's. The removal is written to the node's history (photoChanges). Also while photos are off (the 403 for photos off does not apply), so an owner can always take a photo down." + ownerPhotoRoutes + ownerPhotoWrites, Tag: "account"},
		"GET /api/account/nodes/{pubkey}/admin-keys":                           {Summary: "The account's admin keys and last access list for a linked node", Description: "Gateway phase 2, for the account page. 404 unless gateway.adminConsole is configured, gateway.allowCompanions does not leave the account out, and the account has an active verified link to pubkey; 401 without a session; 400 for a bad key. The reports come only from the admin console's own listener (POST /api/console/nodes/{pubkey}/admin-keys {key, status} and POST /api/console/nodes/{pubkey}/access-list {entries}: the answer's entries as hex, 7 bytes each; strict origin, the console's session, queued as account writes, 202 {requestId}; GET /api/console/requests/{id} for the outcome), which also serves this same read. The ingestor keeps at most gateway.adminKeysMax keys per account and node, the oldest removed one making room for a new key. Never cached.", Tag: "account", Response: schemaRef("AdminKeysResponse")},
		"GET /api/account/nodes/{pubkey}/history":                              {Summary: "Change log of a linked node's station data", Description: "#1018 M2d, the node's owners only. {pubkey, entries: [{at, by, mine?, via: link|advert, tier?, heightOp?, heightM?, detailsOp?, details?, status, inForce, requestId?}], review?, reviewUntil?}: the last 50 decided changes; requestId only on the account's own edit that sets details and waits for the administrator (the id its POST answered, for its claim-id photo upload), newest first (edit time, then request id). photoChanges (#1304) are the owners' photo order changes and removals, [{at, by, mine?, op: order|remove}], newest first, at most 50, labelled the same way. by is You, Co-owner A… (the owner card's order), A former owner, or Advert claim: other owners are never named. Never carries the administrator contact. 404 for a node the account does not own or a hidden node; 401 without a session.", Tag: "account"},
		"POST /api/account/admin-login-links":                                  {Summary: "Link a node after an admin login to it", Description: "Body {pubkey, perms, fwLevel}: the browser logged in to the repeater or room server as admin through the owner's companion (the one-click flow) and reports the login answer's permissions byte (admin role required) and firmware level; never the password. The server cannot check the login, so the node is linked self-reported (method admin_login), which never counts as a verified owner. Returns 202 {requestId}; poll GET /api/account/requests/{requestId}. An unknown, hidden or non-repeater/room node answers the same 404 as a code; 409 when the account already owns the node or it has accounts.maxOwnersPerNode owners. Shares accounts.linkCodesPerHourPerAccount with the codes, on top of the account write windows (429). Same-origin JSON only (403); 401 without a session.", Tag: "account"},
		"GET /api/account/links/requests/{requestId}":                          {Summary: "Status of a link code", Description: "Returns {status: queued|pending|error, error, expiresAt, nodes: [{pubkey, status: pending|linked|expired|refused, refusal: cap|rate, grantsBefore}]} for the session's own link code; another account gets 404. refused: the advert came, but the node had the maximum number of owners (cap) or had gained accounts.newOwnersPerNodePerDay owners in 24 hours (rate). grantsBefore (omitted at 0, and while background telemetry is off), on a linked node that is a Scout: how many repeaters its owners before approved for telemetry through it, by an account that is no current verified owner of it (or was deleted), as GET /api/gateway/scout-grants counts them. sharedPerHour (omitted unless set), on a linked node that is a Scout: the Scout's own value for others' share of its hourly requests, which follows the Scout to its new owners, when it differs from the default (see GET /api/gateway/scout-settings).", Tag: "account"},
		"DELETE /api/account/links/{pubkey}":                                   {Summary: "Leave a node", Description: "Ends the account's own link to the node; the other owners are told. No owner can remove another. Returns 202 {requestId}; 404 when the account does not own the node. Never counted against the write windows. Same-origin only (403); 401 without a session.", Tag: "account"},
		"POST /api/account/links/{pubkey}/visibility":                          {Summary: "Opt in to showing the link publicly", Description: "Body {showPublic: true|false, consent?: 0|1}. consent is the label the opt-in was given under (#1114): 0 or absent \"Show 'N verified owners' on the node page\", 1 \"Show me as an owner of this node publicly (owner list and the node page count)\"; an opt-out carries none (400 otherwise, and for any other value). Either opt-in counts the link in the node's public answer (GET /api/nodes/{pubkey}/owners) when the link is verified: it counts verified owners only, never who they are. Only consent 1 lists the link, and lets its node name the owner, in GET /api/analytics/owners. An owner of either tier may opt in; 404 unless the account owns the node (an active link). Returns 202 {requestId}.", Tag: "account"},
		"POST /api/account/successions":                                        {Summary: "Record that a new node replaces an old one", Description: "#1340 (owner part). Body {oldPubkey, newPubkey}: two different keys (400 otherwise). Only when the account holds an active verified link to both and neither is blacklisted; every other case (unknown, another account's, linked only self-reported, blacklisted) answers the same 404. Private to the account: nothing is shown publicly and no numbers are merged. Returns 202 {requestId}; GET /api/account/requests/{requestId} reports done or error: refused when a link no longer holds, when either key is blacklisted since, when either key already has a replacement recorded, when it would make a loop, or at accounts.maxSuccessions (50). Counted against the account write windows (429). Same-origin JSON only (403); 401 without a session.", Tag: "account"},
		"DELETE /api/account/successions/{id}":                                 {Summary: "Remove a replacement record", Description: "#1340. Removes one of the account's own records (the id from GET /api/account successions); 404 for any other id, 400 for a malformed one. Returns 202 {requestId}. Never counted against the write windows. Same-origin only (403); 401 without a session.", Tag: "account"},
		"POST /api/account/notices/read":                                       {Summary: "Mark notices read", Description: "Body {noticeId}: marks that notice and every older one read. Returns 202 {requestId}; 404 for a notice that is not the account's.", Tag: "account"},
		"POST /api/account/objections":                                         {Summary: "Object to a co-owner", Description: "Body {linkId, reason: not_an_owner|default_password|other, note}: the link is another owner's, active, at most accounts.objectionDays (30) old, and the account is a verified owner of the same node since before it. The note (at most 200 characters) goes to the administrator only. One open objection per owner and link, at most 10 open per account. Returns 202 {requestId}; 403 when the rule does not allow it.", Tag: "account"},
		"POST /api/account/objections/{id}/withdraw":                           {Summary: "Withdraw an objection", Description: "Withdraws the account's own open objection. Returns 202 {requestId}; 404 otherwise.", Tag: "account"},
		"GET /api/nodes/{pubkey}/owners":                                       {Summary: "Number of verified owners of a node", Description: "Public. Returns {verifiedOwners}: the node's active verified owners once at least one of them opted in, else 0. Self-reported owners are never counted; unknown and hidden nodes answer 0. Refreshed at most every 30 s.", Tag: "nodes"},
		"GET /api/admin/account-links":                                         {Summary: "List node owners", Description: "Returns {links, next}, newest first: each link with linkId, pubkey, nodeName, role, accountId, displayName, companionPubkeys (the full keys of every companion of the account, oldest first, #1129), tier (verified|self_reported), method, status, createdAt, endedAt, endedBy, proofHash, reportedPerms, reportedFw, showPublic and its open objections (id, byAccountId, byDisplayName, byCompanionPubkeys, reason, note, status, createdAt). Links of hidden nodes are left out, so a page can be shorter than limit; next is the before= cursor of the next page.", Tag: "admin", Auth: true, QueryParams: []paramMeta{{Name: "status", Description: "active (default), left, removed, evicted, upgraded or all", Type: "string"}, {Name: "tier", Description: "verified or self_reported", Type: "string"}, {Name: "pubkey", Description: "one node", Type: "string"}, {Name: "objection", Description: "open: only links with an open objection", Type: "string"}, {Name: "limit", Description: "1-500, default 100", Type: "integer"}, {Name: "before", Description: "the next cursor of the previous page", Type: "string"}}},
		"GET /api/admin/owner-analytics":                                       {Summary: "Owner summary for the administrator", Description: "#1114 M3, the Summary section of Tools → Node owners. Returns {enabled, totals (as GET /api/analytics/owners), openObjections: {count, rows: [{id, linkId, pubkey, nodeName, byAccountId, byDisplayName, reason, createdAt}]}, pendingPhotos: {count, nodes, rows: [{photoId, requestId, pubkey, nodeName, createdAt}]}, recentChanges: [{kind (linked|link_ended|station_edit), at, id, pubkey, nodeName, accountId, displayName, tier, method, status, endedBy, via (link|advert)}], trend: {reconstructDays, maxDays, points: [the GET /api/analytics/owners/trend point plus accounts, openObjections, pendingPhotos (null on a reconstructed day)]} (#1114 M4), generatedAt}. Each list has at most 50 rows, newest first; each count covers up to 5,000 rows. A station edit is any approved one, including one a newer edit superseded since; at is its edit time (proven_at). Hidden identities and unknown nodes are left out. Reads the cached owner analytics pass plus three bounded queries; never cached.", Tag: "admin", Auth: true},
		"POST /api/admin/account-links/{linkId}/remove":                        {Summary: "Remove a node owner", Description: "Queues the end of an active link (ended by the administrator); its open objections are upheld, and the owner, the objectors and the other owners are told. Returns 202 {requestId}; 404 unless the link is active.", Tag: "admin", Auth: true},
		"POST /api/admin/link-objections/{id}/decide":                          {Summary: "Decide an objection", Description: "Body {decision: upheld|dismissed}. Upheld removes the objected owner (as remove does); dismissed keeps them. The objector is told. Returns 202 {requestId}; 404 unless the objection is open.", Tag: "admin", Auth: true},

		// Observers
		"GET /api/observers": {Summary: "List observers", Description: "Returns all known packet observers/gateways. An observer with no position of its own and no IATA fix may carry an approximate postnummer placement (#1122): see the Observer schema. #1217: area and the DAGI params filter the list as they filter GET /api/nodes, by the observer's own node: an observer is kept when its node is in the scope, so one with no node position (no node row, or only an approximate placement) is left out while a scope is set. Several are ANDed. A request with scope params only is answered from the cached default list (X-Cache-Age-Seconds).", Tag: "observers", Response: schemaRef("ObserverListResponse"),
			QueryParams: append([]paramMeta{
				{Name: "area", Description: "Configured area key: only observers whose node lies in the area; an unknown key matches nothing, as on GET /api/nodes.", Type: "string"},
			}, dagiParamMetas("Only observers whose node position is in it; an unknown code matches nothing, as on GET /api/nodes.")...)},
		"GET /api/observers/approx-neighbors": {Summary: "The neighbours approximate observer placements rest on (#1197)", Description: "For up to 50 observers (ids, comma separated, any case; duplicates and empties ignored, ids past the 50th ignored), the positioned neighbours their approximate postnummer placement (#1122) was estimated from, strongest first, at most limit of them (1-20, default 20). Built at the placement rebuild (every neighbour-graph rebuild, 5 minutes by default) from the same contributors the estimate used: hidden neighbours and those beyond 30 km of the strongest are already left out. An id that is unknown, hidden, blacklisted or not placed is simply absent: those cases give the same body. Hidden rules are checked again at serve time (stored and current names); if any neighbour of an observer is hidden now, that observer is absent until the next rebuild. weightPct is over the full list (it sums to 100 over all neighbourCount neighbours, not over the limited ones). distanceKm is measured from the marker shown (approxLat/approxLon, the postnummer's label point), never from the raw estimate, which is not served anywhere. Nothing when estimatedPositions.observers is off. GET /api/observers carries none of this; GET /api/observers/{id} carries the full list as approxNeighbors.", Tag: "observers", Response: schemaRef("ObserverApproxNeighborsResponse"),
			QueryParams: []paramMeta{{Name: "ids", Description: "Observer ids, comma separated, at most 50 used", Type: "string"}, {Name: "limit", Description: "Neighbours per observer, 1-20 (default 20; out of range is clamped)", Type: "integer"}}},
		"GET /api/observers/{id}":           {Summary: "Get observer detail", Description: "One observer, with the same approximate postnummer placement fields as GET /api/observers (#1122). Its lat/lon are always null (see ObserverDetail).", Tag: "observers", Response: schemaRef("ObserverDetail")},
		"GET /api/observers/{id}/metrics":   {Summary: "Get observer metrics", Description: "Packet rates, uptime, and performance metrics.", Tag: "observers"},
		"GET /api/observers/{id}/analytics": {Summary: "Get observer analytics", Tag: "observers"},
		"GET /api/observers/{id}/relays": {Summary: "Repeaters an observer's traffic depends on (#951)", Description: "Per repeater on the observer's flood paths in the window: share (unique flood packets with at least one copy through it) and sole share (every copy the observer heard went through it). A repeater is a dependency when it is named, its sole share is at least rules.dependency_min_sole_share, at least rules.dependency_min_packets packets came in only through it, and they came from at least rules.dependency_min_sender_areas first relays. Share never decides that. Only flood observations are drawn, judged per observation; direct ones are counted in totals. A hop is named only when its 2- or 3-byte hash fits exactly one repeater or room; other hops are rows keyed \"?\" + the token and are never a dependency. A hidden repeater (or an unnamed prefix of a hidden key) is left out with its edges and counted in totals.withheld_hops; the other rows keep their numbers. An observer on the observer blacklist is 404. Cached for 5 minutes per observer and window.", Tag: "observers", Response: schemaRef("RelayGraphResponse"),
			QueryParams: []paramMeta{{Name: "hours", Description: "Window in hours, 1-168 (default 24; out of range is clamped, also to the store's retention)", Type: "integer"}}},
		"GET /api/nodes/{pubkey}/relays": {Summary: "Where a node's traffic goes (#951 M2)", Description: "The relays view of GET /api/observers/{id}/relays with the node as anchor (anchor.kind \"node\"): the newest window.max_packets (2,000) transmissions the node sent or relayed in the window, at most 250,000 observations, cut at a whole transmission (either cap sets totals.truncated). Sent by counts only the node's own adverts with a valid signature: no other packet carries its full key. On each flood copy only the hops after the node's own hash count (all of them for its adverts), so share is the fraction of its packets with a copy through a repeater after it and sole share the fraction whose every copy went on through it (\"only way out\"). A copy on which the node cannot be named (another route, or a 1-byte hash) is not the node's traffic and is not counted. layer is the median hop distance from the node (1 = the first repeater after it); edges run node -> first hop and hop -> next hop, with no edge to an observer. A packet's sender area is its first relay, the node itself when it is first. The dependency rule, hop naming and serve-time withholding of hidden repeaters are the observer view's. The key is exactly 64 hex characters (400 otherwise). A hidden node (node or observer blacklist, hidden name prefix) and an unknown node are 404, checked on every serve. Cached for 5 minutes per node and window; cold builds share Reach's limiter (429).", Tag: "nodes", Response: schemaRef("RelayGraphResponse"),
			QueryParams: []paramMeta{{Name: "hours", Description: "Window in hours, 1-168 (default 24; out of range is clamped, also to the store's retention)", Type: "integer"}}},
		"GET /api/observers/{id}/neighbors":                  {Summary: "Get an observer's direct (zero-hop) neighbors", Description: "Ground truth from the observer's own /neighbors firmware report (#1865) -- distinct from the packet-path-inferred neighbor graph. Empty `neighbors` (never null) and an empty `reportedAt` mean the observer has never sent a /neighbors report: opt-in firmware, unavailable on non-PSRAM hardware -- absence is normal, not a fault. Each entry's `scopes` is null unless the neighbor's OTA scope query responded (status=\"responded\"); `name`/`role` are null when the pubkey doesn't resolve to a known node. `seenViaPackets` cross-references the packet-path-inferred neighbor_edges graph: false means this firmware-confirmed neighbor has never had a resolved packet path between it and the observer, a diagnostic signal (possible coverage gap or packet loss), not itself a fault. `snr` and `heardSecsAgo` are the neighbor's readings in the same report (#633). A hidden identity (#1023: node or observer blacklist, hidden-name prefix, hidden advert) is never listed; `totalNeighbors` is the report's own total_neighbors minus the hidden listed entries, present only when above the listed count.", Tag: "observers", Response: schemaRef("ObserverNeighborsResp")},
		"GET /api/observers/{id}/neighbors/metrics":          {Summary: "Get the SNR history of every direct neighbor of one observer", Description: "One request for the observer page's SNR-trend column (#633 M3): for each neighbor in the observer's current /neighbors snapshot, the same points /api/observers/{id}/neighbors/{pubkey}/metrics serves for it, oldest first. A neighbor with no history in the window has an empty `points`; a former neighbor (no longer in the snapshot) is not served. A hidden identity (#1023: node or observer blacklist, hidden-name prefix, hidden advert) has no series. Bounded: at most the snapshot's neighbors (the ingestor stores at most 256), at most 500 points per series (the newest), and since never reaches back more than 90 days. A blacklisted observer is a 404; a since that is not RFC3339 is a 400.", Tag: "observers", QueryParams: []paramMeta{{Name: "since", Description: "RFC3339 lower bound (default: 30 days ago; clamped to 90 days ago)", Type: "string"}}, Response: schemaRef("ObserverNeighborSeriesResp")},
		"GET /api/observers/{id}/neighbors/{pubkey}/metrics": {Summary: "Get SNR history for one observer<->neighbor direct-RF link", Description: "Raw (unaggregated) history of the snr/heard_secs_ago fields the observer's own /neighbors report carries per neighbor -- report volume per pair is inherently low so, unlike /api/observers/{id}/metrics, there is no resolution/downsampling. Defaults to the last 30 days.", Tag: "observers", QueryParams: []paramMeta{{Name: "since", Description: "RFC3339 lower bound (default: 30 days ago)", Type: "string"}, {Name: "until", Description: "RFC3339 upper bound (default: none)", Type: "string"}}},
		"GET /api/observers/metrics/summary":                 {Summary: "Observer metrics summary", Description: "Aggregate metrics across all observers within window (noise floor, battery, sparkline). sparkline is the noise floor over the window in at most 280 points: the window is split into 140 time buckets (one per pixel of the RF Health line) and each gives its lowest and highest reading in the order they happened (one point for a bucket with one reading, none for a bucket without); null if the observer has no reading. Each row also carries tx_airtime_pct_1h / rx_airtime_pct_1h: the airtime share over the last hour regardless of window, null with under 30 minutes of samples since the last reboot or no sample in the last 15 minutes. duty_cycle_warn_pct is the configured warning threshold (dutyCycleWarnPct, default 10).", Tag: "observers", QueryParams: []paramMeta{{Name: "window", Description: "Lookback such as 1h, 24h, 7d (default 24h)", Type: "string"}, {Name: "region", Description: "IATA code to filter observers", Type: "string"}}},
		"GET /api/observers/{id}/daily":                      {Summary: "An observer's daily score summary", Description: "#1397 M5. {observerId, from, to, available, days: [{day, backfilled, observations, scored, snrCount, snrMedian, lowSnrCount, lowSnrScore1000, sf, marginMedian, thresholdCount, thresholdMedian, thresholdSpread}]}. The ingestor's daily per-observer summary (observer_daily), one entry per UTC day of [from, to] the observer reported in, oldest first; it outlives packet retention. from and to are YYYY-MM-DD, default the 90 days to yesterday, at most 731 days. observations is the day's count, scored those with the firmware's packet score, snrCount those with an SNR; snrMedian is their median SNR. lowSnrCount is those with a score and an SNR below 0 dB and lowSnrScore1000 those of them scored 1000: equal, on more than a few packets, means the observer's software fills in a constant score instead of the radio's. marginMedian is the median of SNR minus the firmware's SNR threshold at sf, the network SF the row was computed with (config analytics.loraPreset.sf). thresholdMedian is the median threshold the observer's radio scored with, inferred from score, SNR and frame length over the observations with 0 < score < 1000 and a length penalty above 0.05 (thresholdCount of them), and thresholdSpread its interquartile range, all in dB rounded to 0.01: about -10 for a radio scoring at SF8, -15 for one that scores as if at SF10 (LR11x0). A median is null without a sample. backfilled marks a day computed later from the retained packets rather than right after it closed. An observation counts on the UTC day the server received it, so a buffer an observer delivers late counts on the day it arrives. An SNR outside +-100 dB counts as missing. The id is matched in any case; an unknown observer has no days. A blacklisted observer is 404. available is false (days empty) until the ingestor has created the tables. 400 on a malformed or too long range.", Tag: "observers", QueryParams: []paramMeta{{Name: "from", Description: "First day, YYYY-MM-DD (default: 89 days before to)", Type: "string"}, {Name: "to", Description: "Last day, YYYY-MM-DD (default: yesterday, UTC)", Type: "string"}}},
		"GET /api/observers/daily":                           {Summary: "Every observer's daily score summary", Description: "#1397 M5. {from, to, available, observers: [{observerId, days: [...]}]}: GET /api/observers/{id}/daily's days for every observer with a row in [from, to], in observer id order. from and to default to the 30 days to yesterday, at most 92 days. Blacklisted observers are left out; inactive observers are kept, unlike on GET /api/observers. available is false (observers empty) until the ingestor has created the tables. 400 on a malformed or too long range.", Tag: "observers", QueryParams: []paramMeta{{Name: "from", Description: "First day, YYYY-MM-DD (default: 29 days before to)", Type: "string"}, {Name: "to", Description: "Last day, YYYY-MM-DD (default: yesterday, UTC)", Type: "string"}}},
		"GET /api/observers/neighbors": {Summary: "Every observer's reported direct neighbors, network-wide", Description: "Flattens /api/observers/{id}/neighbors across ALL observers into one list -- Tools > Observer Neighbors. Same per-entry semantics (scopes null unless the OTA scope query responded, seenViaPackets cross-references the packet-derived neighbor_edges graph, observer/neighbor name null when unresolved). Blacklisted observers (config.json observerBlacklist) are excluded. Empty list (not an error) when no observer has ever sent a /neighbors report. unknownScopes surfaces region-scope names that turned up in a reported neighbor scope list but aren't part of this deployment's configured hashRegions -- scopes the mesh is using that CoreScope doesn't know about yet.", Tag: "observers",
			Response: schemaRef("AllObserverNeighborsResponse")},
		"GET /api/analytics/new-nodes": {Summary: "Most recently first-seen nodes, network-wide", Description: "Tools > New Nodes. Newest first, each with its configured area(s) (same touched-areas matching View Path/Ping Scores' Area Activity draw from). Excludes nodes that also appear in inactive_nodes -- a node pruned for inactivity and later returning would otherwise get a freshly-INSERTed nodes.first_seen and misleadingly look brand new; that \"came back after being pruned\" case is its own distinct signal, not covered by this feed. Hidden identities are excluded, by the same rule as the node list: nodeBlacklist, observerBlacklist and hiddenNamePrefixes (read live, so a change applies to the next request). Empty list (not an error) when nothing qualifies.", Tag: "nodes",
			QueryParams: []paramMeta{{Name: "limit", Description: "Max entries to return (default 50)", Type: "integer"}},
			Response:    schemaRef("NewNodesResponse")},
		"GET /api/moments": {Summary: "Recent live moments (#881)", Description: "The newest moments first, from an in-memory ring of moments.historySize (default 50) entries. The same moments are broadcast on the WebSocket as {\"type\":\"moment\",\"data\":Moment}. Kinds: new_node (a repeater, room or sensor key seen for the first time in retained history: first_seen at most 10 min old and no inactive_nodes row), back_online (a repeater heard again after at least moments.backOnlineHours of silence, or returning from inactive_nodes), record_link (a new longest confident direct neighbor link inside the rolling moments.recordWindowHours, beating the previous record by max(0.5 km, 1 %)), busiest_repeater (the repeater with the most distinct non-advert relays in the last moments.busyWindowMinutes, at least moments.busyMinRelays). Detection runs on existing timers (node delta every 15 s, neighbor-graph swap every 60 s, relay recompute), never per packet; the first look after startup is a silent baseline. Rate limited per kind and globally (moments.maxPerMinute); a tick with more nodes of one kind than its cap allows becomes one moment with more = the rest. Companions never appear; node and observer blacklists and hidden-name prefixes are applied when a moment fires and again on every read; positions are advertised GPS only. An empty list (not an error) when moments are disabled (moments.enabled, default false).", Tag: "nodes",
			QueryParams: []paramMeta{{Name: "limit", Description: "Max moments to return (default and maximum moments.historySize)", Type: "integer"}},
			Response:    schemaRef("MomentsResponse")},
		"GET /api/analytics/node-changes": {Summary: "Recent node role/name/position changes and pruned-node returns", Description: "Tools > Node Changes, a durable audit log written by cmd/ingestor's UpsertNode as ADVERTs arrive (not a periodic snapshot diff, so nothing is missed between polls). changeType is \"role\", \"name\", \"position\" (>=1km move; GPS jitter under that is not logged), or \"resurrected\" (pubkey previously pruned to inactive_nodes for inactivity, now advertising again -- oldValue is its last_seen there before it returned). A field is only compared when both the old and new ADVERT values are present, since adverts routinely omit name/location. Each entry also carries the node's CURRENT role and foreign_advert (resolved live, not a historical snapshot) for the Tools page's role and All/Domestic/Foreign filters. Newest first. Hidden identities are excluded with the node list's rule (#1015): node-blacklisted and observer-blacklisted keys, and nodes whose current name starts with a hidden-name prefix; a name change whose old or new value is a hidden name is also left out. Empty list (not an error) when nothing has been logged yet.", Tag: "nodes",
			QueryParams: []paramMeta{{Name: "limit", Description: "Max entries to return (default 50)", Type: "integer"}},
			Response:    schemaRef("NodeChangesResponse")},
		"GET /api/wire": {Summary: "MeshView Wire news", Description: "Recent first-heard infrastructure nodes, returns, confirmed role changes and lifted conditions (LIFTED: an opening of the Propagation tab with two full UTC hours in a row lifted, once per opening and at most once in 24 hours, left out of a kommune view; it follows the tab's present judgement, so an opening can later leave when its links turn out to be persistent). The server checks current node visibility at every read, groups more than five visible events of one kind in a kommune and clock quarter, and returns at most 500 lines, oldest first among those returned. Disabled returns enabled=false and an empty events array.", Tag: "nodes",
			QueryParams: []paramMeta{
				{Name: "window", Description: "24h (default) or 7d.", Type: "string"},
				{Name: "kommune", Description: "Optional four-digit DAGI kommune code.", Type: "string"},
				{Name: "kinds", Description: "Comma-separated selection of new, back, role, lifted. Defaults to all four.", Type: "string"},
				{Name: "big", Description: "1 for big news only, 0 to include all news.", Type: "string"},
			}, Response: schemaRef("WireResponse"), Errors: []routeError{
				{Status: "400", Description: "Invalid filter or unavailable kommune filtering."},
				{Status: "500", Description: "History or current visibility could not be read."},
			}},
		"GET /api/analytics/network-digest": {Summary: "Rolling-window summary of New Nodes + Node Changes activity", Description: "Tools > Network Digest. \"What happened lately\" at a glance: new-node count, role/name changes, position moves, resurrections, and a ranked breakdown of new-node activity by area, all within the requested window (default 7d). Built on top of /api/analytics/new-nodes and /api/analytics/node-changes -- exact up to 500 rows fetched from each (see newNodesCapped/changesCapped on the response). areaBreakdown counts each new node toward its single most specific configured area (smallest bounding box on overlap), not every area its position happens to fall in -- an umbrella area covering a whole country/continent would otherwise \"win\" on virtually every window regardless of where the activity actually concentrated. #1042 M2 adds three sections, for the DAGI scope or nationally, which origin does not narrow: goneQuiet (repeaters and rooms listed, companions and sensors counted; nodes moved to inactive_nodes included), missingObservers (listed observers gone Offline inside the window) and busiestRepeaters (ranked by passedOn, the number of packets other repeaters passed on in the last 24 h, from the Areas (DAGI) pass).", Tag: "nodes",
			QueryParams: append([]paramMeta{
				{Name: "window", Description: "Time window, e.g. \"24h\", \"7d\", \"30d\" (default 7d)", Type: "string"},
				{Name: "origin", Description: "\"all\" (default), \"domestic\", or \"foreign\" -- same nodes.foreign_advert flag as Tools > New Nodes' toggle. Narrows every count (and areaBreakdown) to nodes/changes matching that origin; node_changes rows are matched via the node's current foreign_advert, since the audit log doesn't store its own snapshot of it.", Type: "string"},
			}, dagiParamMetas("Narrows every count (and areaBreakdown) to the nodes whose current position is in that area, ANDed with origin; nodes without a position are in no area (counted in unpositioned), and so are nodes no longer in the node list, whose changes count nationally only. At most one DAGI param; an unknown code, more than one param, or any code while DAGI is off (the message says so) or without a packet store: 400. The response then carries scope and unpositioned.")...),
			Response: schemaRef("NetworkDigest")},
		"GET /api/analytics/network-digest/card.png": {Summary: "Network Digest share card (1200x630 PNG)", Description: "The image of /p?digest= links. Uses the JSON Network Digest calculation for the current rolling 7 days and all origins; digest=dk is the unscoped digest, including its normal treatment of foreign and unpositioned nodes. Also accepts kommune:<code>, landsdel:<code> and region:<code>, with current DAGI membership. Shows the UTC date, new nodes, returns, repeaters that went quiet (when known) and, when available, the visible repeater with the most packets passed on (\"Most passed on: <name>\"). A capped count is a lower bound. Unknown or invalid scope: 404. One entry per scope: a digest under 60 s old is reused after removing identities hidden since it was built, and the newest image is kept for 10 minutes (6 MiB in all); HTTP responses are no-store. A request that has to build a digest or draw a card is charged once to the per-client limit map.dhm.profile.rateLimitPerMin (429 with Retry-After); digest work uses at most half of the share cards' render slots (503 with Retry-After, charge refunded). X-CoreScope-Card reports hit, miss or refused. 404 unless share.digest.enabled.", Tag: "nodes",
			QueryParams: []paramMeta{{Name: "digest", Description: "dk or one of kommune:<code>, landsdel:<code>, region:<code>", Type: "string", Required: true}, {Name: "v", Description: "Preview cache-bust, at most 64 bytes; ignored by the server", Type: "string"}}},

		// Misc
		"GET /api/resolve-hops":  {Summary: "Resolve hop path", Description: "Resolves hash prefixes in a hop path to node names. Returns affinity scores and best candidates.", Tag: "nodes", QueryParams: []paramMeta{{Name: "hops", Description: "Comma-separated hop hash prefixes", Type: "string", Required: true}}},
		"GET /api/traces/{hash}": {Summary: "Get packet traces", Description: "Returns all observer sightings for a packet hash.", Tag: "packets"},
		"GET /api/packets/{hash}/card.png": {Summary: "Share card of a packet (1200x630 PNG, the og:image of /p?packet=)", Description: "The link-preview card of one packet (#812): its firmware payload type, route type and deepest hop count, the observer that heard it first and how many observers heard it, the path as a schematic with no basemap (hop points and lines, observers, faint outlines of the touched areas), the spread, the farthest observer from the first, the estimated flood airtime (a lower bound), the first-heard time in UTC and the site name. Every payload type gets a card; nothing of the payload is shown (no message text, channel or sender), and only an advert names its origin. The path follows the ping-score path's visibility rule: a branch through a hidden node or observer is removed whole, a hidden first observation is dropped (the card then shows counts only), approximate positions are left out under an active visibility policy, and every count is computed from what is drawn. The hash is exactly 16 hex characters (no numeric ids). Unknown packets, packets no longer in the store or the database, and adverts from a hidden node are the same 404. The only query key is v, a cache-bust of at most 64 bytes that is accepted and ignored. Cards are cached (64 entries) by the values they show: 2 min while the packet was first heard less than 10 min ago, 24 h after that, with Cache-Control public, max-age to match; a cached card is not charged. A card not in the cache is charged to the per-client budget map.dhm.profile.rateLimitPerMin and drawn in the render slots shared with the other share cards. X-CoreScope-Card says hit, miss or refused. The card's theme and names setting are map.dhm.profile.card's. 404 unless share.packets.enabled. (#812)", Tag: "packets",
			QueryParams: []paramMeta{
				{Name: "v", Description: "preview cache-bust, at most 64 bytes; ignored", Type: "string"},
			},
			Errors: []routeError{
				{Status: "400", Description: "A hash that is not exactly 16 hex characters, or a query key other than one v."},
				{Status: "404", Description: "Packet sharing disabled, an unknown packet, a packet no longer stored, or an advert from a hidden node."},
				{Status: "429", Description: "Per-client budget of cards not in the cache exceeded (map.dhm.profile.rateLimitPerMin, shared with the other share cards). Retry-After gives the seconds to wait."},
				{Status: "503", Description: "The server is drawing as many cards as it draws at once; nothing was done and the per-client charge is given back. Retry-After gives the seconds to wait."},
			}},
		"GET /api/packets/{hash}/path": {Summary: "Get a packet's full geographic flood spread", Description: "Resolves EVERY distinct station that observed a packet to its own branch: hop count (from that station's deepest observation) plus, where resolvable, each relay's name/role/lat/lon in path order and the station's own position (self-advertised GPS when known, same as /api/observers, else its configured IATA code). A station heard more than once (later flood copies via longer routes) contributes only its deepest observation. Lat/lon are null for any hop or observer that has no known position -- callers should draw a gap, not guess. Also returns `first`: the single earliest-arriving observation across every station (usually 0 hops, close to the sender) -- an approximate origin landmark, distinct from branches[0] which is the deepest/farthest-traveled branch. Backs the Channels tab's ping-bot \"View path\" map link.", Tag: "packets",
			Response: schemaRef("PacketPathResponse")},
		"GET /api/iata-coords":       {Summary: "Get IATA airport coordinates", Description: "Returns lat/lon for known airport codes (used for observer positioning).", Tag: "config"},
		"GET /api/audio-lab/buckets": {Summary: "Audio lab frequency buckets", Description: "Returns frequency bucket data for audio analysis.", Tag: "analytics"},
		"GET /api/ping-scores": {Summary: "Ping-score highscore board", Description: "Global (not scoped by region/area) records and leaderboards derived from every ping-bot-triggering channel message ever seen: farthest reach, most hops, widest simultaneous spread, fastest full spread, and most airtime-efficient ping, plus which relay nodes and which observers appear most often. Computed from the same getPacketPath + LoRa-airtime-estimate logic behind /api/packets/{hash}/path and refreshed on a background interval, so it may lag the very latest ping by a few minutes. Fields are omitted (not zero) until at least one qualifying ping has been recorded.", Tag: "packets",
			Response: schemaRef("PingScoresResponse")},
		"GET /api/ping-scores/{hash}/path": {Summary: "Get a displayed ping record's saved path", Description: "Returns coherent live or archived path evidence for the current record slot. Archived capture time describes saved geometry, not necessarily the transmission time. Old expired observations cannot be reconstructed. Superseded slot/hash pairs return 404; invalid slots return 400. Current identity privacy rules apply to both sources; unavailable and initializing responses omit path.", Tag: "packets",
			QueryParams: []paramMeta{{Name: "record", Description: "allTime.<kind> or thisWeek.<kind>; kind is farthestPing, mostHopsPing, widestSpreadPing, fastestSpreadPing or mostEfficientPing", Type: "string", Required: true}},
			Response:    schemaRef("PingScorePathResponse")},
		"GET /api/analytics/areas": {Summary: "Per-configured-Area node density, cross-area bridge nodes, and position-fix coverage", Description: "Three breakdowns over the drawn-polygon Areas configured via the meshguide.dk sync, distinct from hashRegion scope adoption (see /api/analytics/scope-stats): (1) density, node count/active-degraded-silent health/role mix per area (multi-membership via AreaKeysForPoint, so a node in a sub-area also counts toward its parent region), (2) bridgeNodes, nodes whose packet-derived neighbor_edges reach into at least one OTHER area (single most-specific area via AreaKeyForPoint), ranked by how many other areas they reach -- distinct from the network-wide, area-unaware bridge_score betweenness centrality, (3) positionGaps, per area how many nodes have a real GPS fix vs. how many were only placeable via the same neighbor-centroid estimate View Path's approx markers use (nearestPositionedNeighbor, geo-sanity-filtered by Config.NeighborMaxEdgeKm so a stray MQTT-bridge observer↔last-hop edge hundreds of km away can't skew the estimate or inflate its spreadKm). estimatedNodes is the flat, network-wide list backing positionGaps' approximated counts, with actual estimated coordinates -- used by the Areas tab's \"View Estimated Nodes\" map view and Tools > Position-Fix Coverage Gaps. Hidden identities (nodeBlacklist, hiddenNamePrefixes) are left out of every count and list, the same rule /api/nodes applies, and contribute nothing as bridge neighbors or as estimate contributors (#1005). Returns an empty response if no Areas are configured. Cached 30s; a blacklist or hidden-prefix change invalidates the cache.", Tag: "analytics",
			Response: schemaRef("AreaAnalyticsResponse")},
		"GET /api/analytics/stations":     {Summary: "Station hardware breakdown and the power-cut view", Description: "#1017 M7, the Analytics Hardware and Power cut tabs. hardware.claims and hardware.observers are kept apart: claims counts the approved station claims by their hardware key (GET /api/hardware), observers the observers by the model they report. Each has total, byRole [{role, esp, nrf, other, unknown, total}] (unknown: no hardware given, or a model the catalogue does not match) and devices [{key, name, group, count}], most first. power has totals and byRole per class (independent: solar and battery; ridesThrough: mains and battery; batteryOnly; daylightOnly: solar without a battery; goesDown: mains only; unknown: no power sources given), total, and stations [{pubkey, name, role, class, batteryWh?, solarW?}] best class first, at most 1000 (truncated). Classes only: no runtime estimate. A claim counts only when GET /api/nodes/{pubkey}/station would serve it (station details on, approved, in force, a known positioned node that is not hidden, not stale); hidden and blacklisted observers are left out. Free-text models and contacts are never returned. Cached for 30 s and rebuilt early when the blacklist or hidden prefixes change.", Tag: "analytics"},
		"GET /api/analytics/owners/trend": {Summary: "Owner trends: links, owners, coverage and station edits per day", Description: "#1114 M4, the Trends section of the Analytics Owners tab. {enabled, reconstructDays (180), maxDays (730), points: [{day (UTC YYYY-MM-DD), source (snapshot|reconstructed), links, verifiedLinks, selfReportedLinks, manualLinks, adminLoginLinks, owners, linkedNodes, publicOwners, publicLinks, linkEdits, advertEdits, coverage: {activeRepeaters, ownedActiveRepeaters, activeRooms, ownedActiveRooms, verifiedActive, ownedNotActive}}], generatedAt}, oldest first, one point a day. A day with a daily snapshot (written once a day by the ingestor, kept for retention.ownerSnapshotDays, default 730 days) is that snapshot; a day of the last 180 without one is rebuilt from the link rows on the nodes visible now, with publicOwners, publicLinks and coverage null, and the station edits null before the last 30 days. Link numbers are the active links on visible nodes at the end of the day; an upgrade is one link. Aggregates only: no account, name or node. With accounts off: enabled false and no points. Part of the cached owner analytics pass (30 s): one bounded SELECT on the snapshot table's key.", Tag: "analytics"},
		"GET /api/analytics/owners": {Summary: "Owners and claimed nodes: totals, coverage, station data completeness and the public owner list", Description: "#1114 M1, the Analytics Owners tab. {enabled, totals: {owners, linkedNodes, links, publicOwners, publicLinks}, tiers: {verifiedLinks, selfReportedLinks, nodesWithVerified, nodesSelfReportedOnly}, methods: [{method, links}] (manual, the code in the name, and admin_login: both always, 0 included; the stored method values, as GET /api/account/links serves them), ownersPerNode: {one, two, threeToFive}, coverage: {overall, layers: [{layer, param, rows: [{code, name, ...}]}]}, completeness: {ownedNodes, withStation, hardware, antenna, height, txPower, power, directionalAntennas, direction, nodesWithPhotos, approvedPhotos, unownedWithStation}, activity: {last7d, last30d: {newLinks, linkEdits, advertEdits}}, owners: {total, named, anonymous, sort, offset, limit, rows: [{name, anonymous, nodeCount, nodes: [{pubkey, name, role, tier}]}]}, generatedAt}. Every count is over active links on visible nodes, opted in or not. The owner list has only the links whose owner opted in under the owner-list label (POST /api/account/links/{pubkey}/visibility with consent 1; an opt-in under the old \"N verified owners\" label does not count): one row per owner with such a node, its nodes those links (by name, then key); publicOwners and publicLinks count them. An owner's name (#1186) is the account's display name when the owner opted in to show it (POST /api/account/profile showNamePublic) and it is not empty; otherwise the public contact of the newest station claim with a non-empty public contact that the owner saved through a link on a node in their row, when GET /api/nodes/{pubkey}/station serves it; otherwise the row is anonymous (name empty). Turning the opt-in off removes the name once the write is applied. activity counts the approved station edits made in each window (by edit time; an edit since replaced by a newer one still counts), split by link and advert edits. The display names of owners who did not opt in, companion keys and account ids are never returned. Coverage counts the active repeaters and rooms (the Areas (DAGI) tab's rule) and how many have an owner (verifiedActive: a verified one), overall and per DAGI kommune, landsdel and region (every area, by code; layers is empty when DAGI is off). ownedNotActive is the owned repeaters and rooms that are degraded or silent. Completeness counts the owned repeaters and rooms by what the station endpoint serves; direction counts only yagi and panel antennas. A link proven again (an upgrade) is not a new link. Hidden identities (node and observer blacklist, hidden-name prefixes on stored, inactive and observer names) and unknown nodes are left out of every count and row. With accounts off: enabled false and every count 0. One cached pass every 30 s, rebuilt early when the blacklist or hidden prefixes change or the station snapshots are invalidated: an applied station edit, visibility change, leave, account deletion, administrator removal or objection decision invalidates them when its done is read (GET /api/account/requests/{requestId}), so a withdrawn opt-in leaves the list at once; a request only picks its page.", Tag: "analytics",
			QueryParams: []paramMeta{
				{Name: "sort", Description: "The owner list's order: nodes (most nodes first, then named before anonymous, then by name) or name (named owners by name, anonymous ones last). Any other value is nodes.", Type: "string", Enum: []string{"nodes", "name"}},
				{Name: "offset", Description: "The first owner of the page (0-based). Negative or invalid: 0. Past the end: no rows.", Type: "integer"},
				{Name: "limit", Description: "Owners per page, 1-200 (default 50).", Type: "integer"},
			},
			Response: schemaRef("OwnerAnalyticsResponse")},
		"GET /api/analytics/gps-sanity": {Summary: "Nodes whose self-reported GPS disagrees with their own RF neighbors", Description: "The neighbor-centroid technique nearestPositionedNeighbor uses to ESTIMATE a position for a node with no GPS, flipped around to sanity-check a node that DOES report one. For each node with a real (non-zero) GPS fix, takes its strongest neighbor_edges neighbor as an anchor, keeps whichever other positioned neighbors agree with the anchor within GPSSanityClusterTightKm (50km), and -- only if at least GPSSanityMinClusterSize (2) survive that filter -- compares the node's own position against their weighted centroid. Flags it when the distance exceeds GPSSanitySuspectKm (100km). Most nodes are skipped, not evaluated (no neighbor_edges, no positioned neighbor, or too scattered a neighbor set to trust), so evaluated is always well under totalRealGps. v1: doesn't weight by neighbor_edges' hash-prefix ambiguity mode (the confidence indicator public/nodes.js's Neighbors panel shows) since that breakdown only lives in the in-memory NeighborGraph, not the persisted table this reads. Not area-scoped -- works regardless of whether Areas are configured. Cached 30s.", Tag: "analytics",
			Response: schemaRef("GPSSanityResponse")},
	}
}

// schemaRef returns an OpenAPI $ref pointing at a named component schema.
func schemaRef(name string) map[string]interface{} {
	return map[string]interface{}{"$ref": "#/components/schemas/" + name}
}

// openAPISchema is a typed OpenAPI 3.0 schema object. It marshals to the
// same JSON as the map literals in componentSchemas; schemas added since
// #2073 use it instead of new untyped map literals (#1383).
type openAPISchema struct {
	Ref         string                    `json:"$ref,omitempty"`
	Type        string                    `json:"type,omitempty"`
	Format      string                    `json:"format,omitempty"`
	Description string                    `json:"description,omitempty"`
	Enum        []string                  `json:"enum,omitempty"`
	Nullable    bool                      `json:"nullable,omitempty"`
	Minimum     *int                      `json:"minimum,omitempty"`
	Items       *openAPISchema            `json:"items,omitempty"`
	Properties  map[string]*openAPISchema `json:"properties,omitempty"`
}

func openAPIRef(name string) *openAPISchema {
	return &openAPISchema{Ref: "#/components/schemas/" + name}
}

// nodeReachSchemas documents the actual NodeReachResponse wire shape (#1418).
func nodeReachSchemas() map[string]*openAPISchema {
	str := func(desc string) *openAPISchema { return &openAPISchema{Type: "string", Description: desc} }
	count := func(desc string) *openAPISchema { return &openAPISchema{Type: "integer", Description: desc} }
	value := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "number", Nullable: true, Description: desc}
	}
	return map[string]*openAPISchema{
		"NodeReachBusy": {Type: "object", Properties: map[string]*openAPISchema{
			"error":      str("Reason the report could not be computed now."),
			"retryAfter": count("Seconds to wait before retrying, also returned in the Retry-After header."),
		}},
		"NodeReachResponse": {Type: "object", Properties: map[string]*openAPISchema{
			"node": openAPIRef("NodeReachInfo"),
			"window": {Type: "object", Properties: map[string]*openAPISchema{
				"days":         count("Requested lookback in days, clamped to 1-30."),
				"since":        {Type: "string", Format: "date-time", Description: "Requested lower time bound in UTC, not the effective coverage start."},
				"truncated":    {Type: "boolean", Description: "True when an additional matching SQL row exists beyond the 200,000-row cap. Malformed rows still consume the cap. A V3 capped report selects the newest observations from its retry's read snapshot; V2 remains unordered."},
				"newest_first": {Type: "boolean", Description: "Optional true only for a truncated V3 report: the selected matching observations are newest first by timestamp, ties by descending observation ID. Absent for uncapped and V2 legacy reports; absence is not an ordering guarantee."},
			}},
			"reliable_tokens":  {Type: "array", Items: str("Unique uppercase hex hop prefix (1-3 bytes); an empty array means no reliable path attribution.")},
			"importance":       openAPIRef("NodeReachImportance"),
			"direct_observers": {Type: "array", Items: openAPIRef("NodeReachObserver")},
			"links":            {Type: "array", Items: openAPIRef("NodeReachLink")},
		}},
		"NodeReachInfo": {Type: "object", Properties: map[string]*openAPISchema{
			"pubkey": str("Node's 64-hex public key."), "name": str("Node's display name."), "role": str("Node role."),
			"lat": value("Latitude, null without GPS."), "lon": value("Longitude, null without GPS."),
			"first_seen": str("First seen in node metadata (ISO timestamp, or empty when unknown); unrelated to scan ordering."),
		}},
		"NodeReachImportance": {Type: "object", Properties: map[string]*openAPISchema{
			"neighbor_degree":     count("Historical number of distinct valid neighbours, including hidden neighbours."),
			"degree_rank":         count("Rank in /api/reach-rank, or 0 if not ranked."),
			"nodes_with_edges":    count("Total ranked visible population."),
			"rank_status":         {Type: "string", Enum: []string{"ranked", "unranked", "unavailable"}},
			"rank_snapshot_at":    str("Rank snapshot UTC RFC3339 timestamp, empty when unavailable."),
			"relay_observations":  count("Selected observations containing any reliable hop token of the target."),
			"bidirectional_links": count("Visible neighbours with evidence in both directions."),
			"direct_observers":    count("Number of visible observers in direct_observers."),
		}},
		"NodeReachObserver": {Type: "object", Properties: map[string]*openAPISchema{
			"pubkey": str("Observer public key."), "name": str("Observer display name."),
			"count":   count("Selected observations where the target is the last hop received by this observer."),
			"avg_snr": value("Mean of valid SNR observations, null when unavailable."),
			"lat":     value("Latitude, null without GPS."), "lon": value("Longitude, null without GPS."),
			"distance_km": value("Distance to target in km, null without GPS at either endpoint."),
		}},
		"NodeReachLink": {Type: "object", Properties: map[string]*openAPISchema{
			"pubkey": str("Neighbour public key."), "name": str("Neighbour display name."), "role": str("Neighbour role."),
			"lat": value("Latitude, null without GPS."), "lon": value("Longitude, null without GPS."),
			"we_hear": count("Evidence that the target hears this neighbour."), "they_hear": count("Evidence that the neighbour hears the target."),
			"bottleneck":  count("Smaller of we_hear and they_hear."),
			"bidir":       {Type: "boolean", Description: "Positive evidence in both directions."},
			"distance_km": value("Distance to target in km, null without GPS at either endpoint."),
		}},
	}
}

// openAPIResponse / openAPIMediaType are typed OpenAPI 3.0 response objects.
// They marshal to the same JSON as the map literals used for the shared 200
// response; routeMeta.Errors uses them instead of new untyped map literals
// (#1383).
type openAPIResponse struct {
	Description string                      `json:"description"`
	Content     map[string]openAPIMediaType `json:"content,omitempty"`
	Headers     map[string]openAPIHeader    `json:"headers,omitempty"`
}

type openAPIHeader struct {
	Description string         `json:"description"`
	Schema      *openAPISchema `json:"schema"`
}

type openAPIMediaType struct {
	Schema *openAPISchema `json:"schema,omitempty"`
}

// Most routes return the shared error body. A route can specify a richer response.
func (e routeError) response() openAPIResponse {
	schema := e.Schema
	if schema == nil {
		schema = openAPIRef("ApiError")
	}
	return openAPIResponse{
		Description: e.Description,
		Headers:     e.Headers,
		Content:     map[string]openAPIMediaType{"application/json": {Schema: schema}},
	}
}

// prefixAPISchemas documents the v1 Prefix API structs (#1808,
// prefix_routes.go); TestPrefixOpenAPISchemasMatchStructs1808 keeps the
// properties and the JSON tags in step.
func prefixAPISchemas() map[string]*openAPISchema {
	str := func(desc string) *openAPISchema { return &openAPISchema{Type: "string", Description: desc} }
	num := func(desc string) *openAPISchema { return &openAPISchema{Type: "integer", Description: desc} }
	km := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "number", Nullable: true, Description: desc}
	}
	flag := func(desc string) *openAPISchema { return &openAPISchema{Type: "boolean", Description: desc} }
	list := func(ref, desc string) *openAPISchema {
		return &openAPISchema{Type: "array", Description: desc, Items: openAPIRef(ref)}
	}
	obj := func(desc string, props map[string]*openAPISchema) *openAPISchema {
		return &openAPISchema{Type: "object", Description: desc, Properties: props}
	}
	return map[string]*openAPISchema{
		"PrefixApiError": obj("The Prefix API error body: ApiError plus a stable code.", map[string]*openAPISchema{
			"error": str("Human-readable reason; never echoes what was sent."),
			"code":  str("place_missing, place_ambiguous, bad_point, bad_place, bad_node, bad_reach, bad_bytes, bad_count, bad_prefix, private_key_refused, place_kind_unsupported, bad_path, place_unknown, node_unknown, disabled, rate_limited or not_ready."),
		}),
		"PrefixPlace": obj("The place the answer is for.", map[string]*openAPISchema{
			"kind": {Type: "string", Enum: []string{"point", "postnr", "kommune", "node"}},
			"code": str("postnr (a street postcode: its group's) or kommune code; absent otherwise."),
			"name": str("DAGI name, or the picked repeater's name; absent for a point."),
			"lat":  km("Latitude of the place, rounded to 3 decimals; near= measures from the repeater's unrounded position. Null for a picked repeater without a position."),
			"lon":  km("Longitude of the place, rounded as lat; null as lat."),
		}),
		"PrefixRule": obj("The rule applied.", map[string]*openAPISchema{
			"reach_km":      num("Reach in km."),
			"reach_max_km":  num("The site limit: maxHopDist x 111.32 km, rounded."),
			"neighbours":    flag("Heard neighbours within two hops counted (near= with a published neighbour graph)."),
			"inactive_days": num("Archived repeaters last seen this recently count (prefixApi.inactiveDays)."),
		}),
		"PrefixCounts": obj("Repeaters at this place; hidden and blacklisted ones are never counted.", map[string]*openAPISchema{
			"in_reach":   num("In reach."),
			"outside":    num("Known distance, beyond reach."),
			"not_judged": num("No known distance, not heard."),
		}),
		"PrefixFirstBytes": obj("First bytes (1-byte prefixes) at this place.", map[string]*openAPISchema{
			"free_here":            num("Usable first bytes no repeater in reach or not judged (hidden ones included) holds."),
			"held_only_not_judged": num("Usable first bytes no repeater in reach holds but one not judged does: free_here + this is the count by distance and neighbours alone."),
			"free_network":         num("Usable first bytes no repeater anywhere holds."),
			"usable":               num("254: 256 minus 00 and FF."),
		}),
		"PrefixFree": obj("Free prefixes of the asked size at this place.", map[string]*openAPISchema{
			"bytes":  num("Prefix size."),
			"free":   num("Usable prefixes neither taken nor not judged here."),
			"usable": num("256^bytes minus those with first byte 00 or FF."),
		}),
		"PrefixHolder": obj("A listed repeater holding the prefix.", map[string]*openAPISchema{
			"public_key": str("64-hex public key."),
			"name":       str("Its name."),
			"km":         km("Distance from the place, 1 decimal; null when not known."),
			"hops":       num("1 or 2: heard within that many hops of the picked repeater; absent otherwise."),
			"why":        {Type: "string", Enum: []string{"distance", "neighbours", "distance+neighbours", "picked", "outside", "no_position"}, Description: "Why it is in its group."},
		}),
		"PrefixSuggestion": obj("A free prefix.", map[string]*openAPISchema{
			"prefix":          str("Upper-case hex."),
			"first_byte_free": flag("No repeater in reach or not judged holds its first byte (always true for 1 byte)."),
			"nearest_same_km": km("The nearest listed repeater with the same prefix, at any distance; null for none."),
			"outside":         list("PrefixHolder", "Those holders, at most 5, nearest first; absent when none."),
		}),
		"PrefixSuggestResponse": obj("GET /api/prefix/suggest (v1).", map[string]*openAPISchema{
			"v":           num("1."),
			"place":       openAPIRef("PrefixPlace"),
			"rule":        openAPIRef("PrefixRule"),
			"counts":      openAPIRef("PrefixCounts"),
			"first_bytes": openAPIRef("PrefixFirstBytes"),
			"free":        openAPIRef("PrefixFree"),
			"suggestions": list("PrefixSuggestion", "At most count, in random order; keep first when it may stay; [] when none."),
		}),
		"PrefixCheckResult": obj("The verdict for one prefix size.", map[string]*openAPISchema{
			"bytes":           num("Prefix size."),
			"prefix":          str("Upper-case hex."),
			"status":          {Type: "string", Enum: []string{"free", "taken", "not_judged"}, Description: "taken: a repeater in reach holds it; not_judged: only a repeater with no known distance or a hidden one does, or the first byte is reserved; free otherwise."},
			"reserved":        flag("First byte 00 or FF: never free."),
			"first_byte_free": flag("No repeater in reach or not judged holds the first byte (for 1 byte: status is free)."),
			"nearest_same_km": km("The nearest listed holder at any distance; null for none."),
			"in_reach":        list("PrefixHolder", "Holders in reach, nearest first."),
			"outside":         list("PrefixHolder", "Holders beyond reach, at most 20, nearest first."),
			"outside_total":   num("All listed holders beyond reach."),
			"not_judged":      list("PrefixHolder", "Listed holders with no known distance (hidden ones are never listed)."),
		}),
		"PrefixCheckResponse": obj("GET /api/prefix/check (v1).", map[string]*openAPISchema{
			"v":       num("1."),
			"place":   openAPIRef("PrefixPlace"),
			"rule":    openAPIRef("PrefixRule"),
			"counts":  openAPIRef("PrefixCounts"),
			"results": list("PrefixCheckResult", "One for prefix=; three (1, 2 and 3 bytes) for key=."),
		}),
	}
}

// companionSignInSchemas documents the companion signature sign-in (#1170
// M2).
func companionSignInSchemas() map[string]*openAPISchema {
	str := func(desc string) *openAPISchema { return &openAPISchema{Type: "string", Description: desc} }
	ms := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "integer", Format: "int64", Description: desc}
	}
	return map[string]*openAPISchema{
		"AccountChallengeResponse": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"challengeId": str("The challenge's 128-bit nonce, 32 lower-case hex."),
				"challenge":   str("The ASCII text the companion signs, one field per line: the prefix (CoreScope-login-v1, or CoreScope-addid-v1 to add a companion), the public host, (to add: the companion's key,) the nonce and the expiry."),
				"expiresAt":   ms("Unix ms; the challenge works once, until then."),
			},
		},
		"AdminKeysResponse": {
			Type:        "object",
			Description: "The account's own reports for one node: for display, never seen by other accounts.",
			Properties: map[string]*openAPISchema{
				"keys":       {Type: "array", Items: openAPIRef("AdminKeyEntry"), Description: "The phase 2 admin keys the account's admin console reported (worked out from its admin passkeys), first reported first; [] when none."},
				"accessList": {Ref: "#/components/schemas/AccessListReport", Description: "The last access list an admin session of the account read from the node; null until one is reported."},
				"coOwners":   {Type: "boolean", Description: "Another account also owns the node: its admin keys show here as unknown entries."},
				"max":        {Type: "integer", Description: "gateway.adminKeysMax: the keys kept per account and node."},
			},
		},
		"AdminKeyEntry": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"key":        str("The phase 2 key, 64 lower-case hex."),
				"status":     str("pending, enrolled, removal_requested or removed (removed: a list read by the account no longer had it)."),
				"firstAt":    ms("Unix ms (the server's clock) when the key was first reported."),
				"reportedAt": ms("Unix ms when this status was reported."),
			},
		},
		"AccessListReport": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"readAt":  ms("Unix ms when the list was reported."),
				"entries": {Type: "array", Items: openAPIRef("AccessListEntry"), Description: "In the node's order."},
			},
		},
		"AccessListEntry": {
			Type:        "object",
			Description: "One entry of the node's access list, matched to the first key the server knows of with its prefix that explains no earlier entry: MeshView's telemetry key, then the account's companions, then the keys the account reported. A known key explains one entry only.",
			Properties: map[string]*openAPISchema{
				"prefix":           str("The key's first 6 bytes, 12 lower-case hex."),
				"perms":            {Type: "integer", Description: "The permissions byte (never 0)."},
				"admin":            {Type: "boolean", Description: "The admin role."},
				"known":            str("telemetry, companion, reported, or \"\" when no key the server knows of explains it."),
				"key":              str("The full key that explains it; omitted when none."),
				"status":           str("The reported key's status; omitted unless known is reported."),
				"backAfterRemoval": {Type: "boolean", Description: "A reported key that was reported removed before this list was read: a replayed enrollment after a reboot can bring a key back."},
			},
		},
		"AccountSignedLoginRequest": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"challengeId": str("From POST /api/account/login/challenge."),
				"pubkey":      str("The companion's key, 64 lower-case hex, as its SELF_INFO reports it."),
				"signature":   str("The companion's ed25519 signature over the challenge's bytes, 128 lower-case hex."),
			},
		},
		"AccountSessionResponse": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"identityPrefix": str("The first 8 hex characters of the companion that signed in."),
				"identityName":   str("Its advert name, when known."),
				"expiresAt":      ms("Unix ms; when this session token expires (it slides on use)."),
			},
		},
	}
}

// momentSchemas documents GET /api/moments and the {"type":"moment"}
// WebSocket frame (#881).
func momentSchemas() map[string]*openAPISchema {
	zero := 0
	num := func(desc string) *openAPISchema { return &openAPISchema{Type: "number", Description: desc} }
	return map[string]*openAPISchema{
		"MomentNode": {
			Type:        "object",
			Description: "A node in a moment. Never a companion.",
			Properties: map[string]*openAPISchema{
				"publicKey": {Type: "string"},
				"name":      {Type: "string", Description: "Omitted when the node has no name."},
				"role":      {Type: "string"},
				"lat":       num("Advertised latitude; omitted without GPS (never 0,0 or an estimate)."),
				"lon":       num("Advertised longitude; omitted without GPS."),
			},
		},
		"MomentLink": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"a":          openAPIRef("MomentNode"),
				"b":          openAPIRef("MomentNode"),
				"distanceKm": num("Great-circle distance between the advertised positions, 0.1 km."),
			},
		},
		"Moment": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"id":            {Type: "string", Description: "Unique per server run; clients deduplicate by it."},
				"kind":          {Type: "string", Enum: []string{MomentKindNewNode, MomentKindBackOnline, MomentKindRecordLink, MomentKindBusiest}},
				"at":            {Type: "string", Description: "RFC3339 time the moment was detected."},
				"node":          openAPIRef("MomentNode"),
				"link":          openAPIRef("MomentLink"),
				"silentHours":   num("back_online: hours of silence, 0.1 h."),
				"relays":        {Type: "integer", Minimum: &zero, Description: "busiest_repeater: distinct non-advert packets relayed in windowMinutes."},
				"windowMinutes": {Type: "integer", Minimum: &zero, Description: "busiest_repeater: the busy window."},
				"previousKm":    num("record_link: the record this link beat; omitted for the first record."),
				"more":          {Type: "integer", Minimum: &zero, Description: "Further nodes of the same kind folded into this moment by the per-kind cap; omitted when 0."},
			},
		},
		"MomentsResponse": {
			Type:       "object",
			Properties: map[string]*openAPISchema{"moments": {Type: "array", Items: openAPIRef("Moment"), Description: "Newest first."}},
		},
	}
}

func wireSchemas() map[string]*openAPISchema {
	return map[string]*openAPISchema{
		"WireResponse": {Type: "object", Properties: map[string]*openAPISchema{
			"enabled": {Type: "boolean"}, "dagi": {Type: "boolean"},
			"window":        {Type: "string", Enum: []string{"24h", "7d"}},
			"asOf":          {Type: "string", Format: "date-time"},
			"truncated":     {Type: "boolean", Description: "More than 500 visible, matching lines after grouping."},
			"liftedPending": {Type: "boolean", Description: "Present (true) while the Propagation history is still loading, so LIFTED cannot be judged yet; only when kinds includes lifted and no kommune is set. Clients keep the LIFTED lines they show."},
			"events":        {Type: "array", Items: openAPIRef("WireEvent")},
		}},
		"WireEvent": {Type: "object", Properties: map[string]*openAPISchema{
			"id":   {Type: "string", Description: "Stable event or group identity."},
			"kind": {Type: "string", Enum: []string{"new", "back", "role", "lifted"}},
			"at":   {Type: "string", Format: "date-time"}, "big": {Type: "boolean"},
			"kommune":   {Type: "string", Description: "Omitted when unpositioned or DAGI is off."},
			"count":     {Type: "integer", Description: "Present only on groups. Counts currently visible events."},
			"publicKey": {Type: "string", Description: "Present only on individual events."},
			"name":      {Type: "string", Description: "Current name when known, on individual events."},
			"role":      {Type: "string", Enum: []string{"repeater", "room", "sensor"}},
			"awayDays":  {Type: "integer", Description: "Complete days away, when known, on individual BACK events."},
			"links":     {Type: "integer", Description: "LIFTED only: distinct unusually long links of the opening, hidden nodes left out."},
			"since":     {Type: "string", Format: "date-time", Description: "LIFTED only: the opening's first hour (its popen on the Propagation tab)."},
		}},
	}
}

// networkDigestSchemas documents GET /api/analytics/network-digest (moved
// from untyped map literals in #1042, which added the DAGI scope).
func networkDigestSchemas() map[string]*openAPISchema {
	zero := 0
	str := func(desc string) *openAPISchema { return &openAPISchema{Type: "string", Description: desc} }
	count := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "integer", Minimum: &zero, Description: desc}
	}
	flag := func(desc string) *openAPISchema { return &openAPISchema{Type: "boolean", Description: desc} }
	return map[string]*openAPISchema{
		"AreaGrowth": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"label": str("The area's display label."),
				"count": {Type: "integer", Description: "New nodes in this area within the digest window."},
				"nodes": {Type: "array", Items: openAPIRef("AreaNodeRef"), Description: "Every new node counted toward this area, newest first."},
			},
		},
		"AreaNodeRef": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"publicKey": str("The node's public key."),
				"name":      str("Display name, when known."),
				"firstSeen": str("RFC3339 timestamp the node was first seen."),
			},
		},
		"DigestScope": {
			Type:        "object",
			Description: "The DAGI area a scoped digest is narrowed to (#1042).",
			Properties: map[string]*openAPISchema{
				"param": {Type: "string", Enum: dagiParams[:], Description: "The query param the area was asked by."},
				"code":  str("The area's filter code; a street postcode gives its group's code."),
				"name":  str("The area's name, as GET /api/config/dagi lists it."),
			},
		},
		"NetworkDigest": {
			Type:        "object",
			Description: "Rolling-window summary of New Nodes + Node Changes activity (Tools > Network Digest).",
			Properties: map[string]*openAPISchema{
				"window":           str("The requested window, e.g. \"7d\"."),
				"origin":           str("The requested origin filter: \"all\", \"domestic\", or \"foreign\"."),
				"since":            str("RFC3339 timestamp the window starts at."),
				"newNodes":         {Type: "integer", Description: "Nodes first seen within the window (same exclusions as /api/analytics/new-nodes)."},
				"roleChanges":      {Type: "integer"},
				"nameChanges":      {Type: "integer"},
				"positionMoves":    {Type: "integer"},
				"resurrections":    {Type: "integer"},
				"areaBreakdown":    {Type: "array", Items: openAPIRef("AreaGrowth"), Description: "Every configured area with at least one new node in the window, most active first (ties alphabetical). Omitted when no new node in the window has a known area."},
				"newNodesCapped":   flag("True when the underlying fetch hit its row cap (500) and the oldest fetched row is still inside the window -- newNodes is then a floor, not an exact total. The cap is network-wide, so under a scope this can be true even when the area itself was quiet. Omitted (false) otherwise."),
				"changesCapped":    flag("Same as newNodesCapped, for roleChanges/nameChanges/positionMoves/resurrections. Omitted (false) otherwise."),
				"scope":            openAPIRef("DigestScope"),
				"unpositioned":     count("With a scope only: the visible nodes without a usable position, which are in no area (as dagi.unpositionedHidden on /api/nodes)."),
				"goneQuiet":        openAPIRef("DigestGoneQuiet"),
				"missingObservers": openAPIRef("DigestMissingObservers"),
				"busiestRepeaters": openAPIRef("DigestBusiest"),
			},
		},
		"DigestQuietNode": {
			Type:        "object",
			Description: "A repeater or room that went silent in the window (#1042 M2).",
			Properties: map[string]*openAPISchema{
				"publicKey":   str("The node's public key."),
				"name":        str("Display name; omitted when unknown."),
				"role":        str("\"repeater\", \"room\" or \"room_server\"."),
				"lastSeen":    str("RFC3339 last_seen."),
				"silentSince": str("RFC3339: lastSeen plus the role's silent threshold (healthThresholds.infraSilentHours), when it crossed into silent."),
				"inactive":    flag("True when the node is no longer in the node list (moved to inactive_nodes); its area is its last advertised position. Omitted (false) otherwise."),
			},
		},
		"DigestGoneQuiet": {
			Type:        "object",
			Description: "Nodes whose health crossed into silent inside the window and that are still silent (observer credit counts as active, as on the Nodes page). Repeaters and rooms are listed; companions and sensors only counted; other roles neither. Includes nodes moved to inactive_nodes. Hidden identities are in no list and no count.",
			Properties: map[string]*openAPISchema{
				"nodes":          {Type: "array", Items: openAPIRef("DigestQuietNode"), Description: "Repeaters and rooms, newest silentSince first, at most 20."},
				"repeaters":      count("Repeaters that went quiet, listed or not."),
				"rooms":          count("Rooms that went quiet, listed or not."),
				"companions":     count("Companions that went quiet (not listed)."),
				"sensors":        count("Sensors that went quiet (not listed)."),
				"capped":         flag("True when more repeaters and rooms went quiet than nodes lists. Omitted (false) otherwise."),
				"inactiveCapped": flag("True when the inactive_nodes read hit its cap (500 rows): the counts can then be a floor. Omitted (false) otherwise."),
			},
		},
		"DigestMissingObserver": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"id":           str("The observer's key, lower case."),
				"name":         str("The observer's name; omitted when unknown."),
				"lastSeen":     str("RFC3339 time of its last report."),
				"missingSince": str("RFC3339: lastSeen plus healthThresholds.observerStaleMinutes and 30 s, when the Observers page shows it Offline."),
			},
		},
		"DigestMissingObservers": {
			Type:        "object",
			Description: "Listed observers whose last report crossed into Offline inside the window, placed by their node's position. Blacklisted observers and hidden identities (node blacklist, hidden name prefix on the node or the observer name) are left out.",
			Properties: map[string]*openAPISchema{
				"observers":     {Type: "array", Items: openAPIRef("DigestMissingObserver"), Description: "Newest missingSince first, at most 20."},
				"count":         count("Observers that went offline inside the window, listed or not."),
				"missingBefore": count("Listed observers already offline when the window started."),
				"gapList":       str("Hash route of the Areas (DAGI) gap list for missing observers, with the scope's DAGI param in a scoped digest (the tab opens on that area); omitted with DAGI off."),
			},
		},
		"DagiAreaRepeater": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"publicKey": str("The repeater's public key."),
				"name":      str("Display name."),
				"relayed":   count("Distinct transmissions in the same 24-hour traffic walk as passedOn. A resolved index entry or a named flood hop counts once, including adverts."),
				"passedOn":  count("#1782: packets of the last 24 h that another repeater passed on after it: on a flood copy the repeater is named (a 2- or 3-byte hash that fits one relay) and another hop follows it, named or not. Once per packet however many copies; an echo is no hop; a repeater twice in one path counts once; 1-byte paths, direct copies and bridge copies never count. What the list ranks by. A lower bound: only routes that reached an observer are seen. From the 15-minute traffic walk, so its 24 h may end up to 15 minutes before windowTo."),
			},
		},
		"DigestBusiest": {
			Type:        "object",
			Description: "Repeaters ranked by packets other repeaters passed on in the last 24 hours, regardless of the digest window. The top five for a scope match /api/analytics/dagi-area's busiestRepeaters for the same code. The national ranking considers every visible repeater, including those outside all areas. Absent with DAGI off.",
			Properties: map[string]*openAPISchema{
				"windowFrom":    str("RFC3339 start of the pass's window."),
				"windowTo":      str("RFC3339 end of the pass's window."),
				"partialWindow": flag("True when the store holds less than the 24 h."),
				"repeaters":     {Type: "array", Items: openAPIRef("DagiAreaRepeater"), Description: "Most passed on first, then most relayed, then name and key; at most 5; a repeater with passedOn 0 is not listed (#1782)."},
				"pending":       flag("#1782: true until the first traffic walk since the start has run (it runs once the startup load, hot-startup background fill included, has ended): there is no passed-on count yet and repeaters is empty. Omitted otherwise."),
			},
		},
	}
}

// propagationSchemas documents GET /api/analytics/propagation (#1111 M1).
func propagationSchemas() map[string]*openAPISchema {
	zero := 0
	num := func(desc string) *openAPISchema { return &openAPISchema{Type: "number", Description: desc} }
	count := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "integer", Minimum: &zero, Description: desc}
	}
	edges := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "array", Items: openAPIRef("PropagationEdge"), Description: desc}
	}
	return map[string]*openAPISchema{
		"PropagationRules": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"longHopKm":            num("Shortest long hop, km."),
				"maxKm":                num("Longer hops are dropped as implausible, km."),
				"minPrefixBytes":       count("Shorter hop prefixes never resolve."),
				"persistentMinDays":    count("Days seen within persistentWindowDays that make an edge persistent."),
				"persistentWindowDays": count("UTC days, today included."),
				"suspectNeighbourKm":   num("A relay neighbour closer than this can vouch against isolation, and a neighbour's far partner closer than this to one of the node's far partners makes it travel with the node (suspect rule), km."),
				"suspectMinHours":      count("Isolated hours a node needs, across all its long edges, before it and its edges can be suspect."),
				"suspectShare":         num("Share of a node's long-edge hours (as a non-observer end) that must be isolated for it to be suspect."),
				"edgeCap":              count("Edges kept in memory."),
				"liftedMinPackets":     count("An hour is lifted at uniquePackets >= this (X)."),
				"liftedMinHubEdges":    count("... and hubEdges >= this (Yh)."),
				"hubDrop":              count("Highest-degree nodes (degree >= 2) whose edges hubEdges leaves out."),
				"openingGapHours":      count("Runs of lifted hours separated by at most this many unlifted hours form one opening."),
				"maxHours":             count("The longest window served, hours: retention.packetDays (14 to 31 days; packetDays 0: 31) times 24 (#1258)."),
			},
		},
		"PropagationHour": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"hour":            {Type: "string", Description: "RFC3339 start of the UTC hour."},
				"uniquePackets":   count("Transmissions first seen this hour with at least one long hop."),
				"edges":           count("Distinct long edges heard this hour, without hidden identities' edges."),
				"persistentEdges": count("Of edges, those persistent now."),
				"maxKm":           num("Longest of those edges, 0.1 km, measured between the ends' positions now (#1456). Leaves out an edge whose ends are now more than rules.maxKm apart (still counted in edges); 0 without an edge within rules.maxKm."),
				"hubEdges":        count("Yh: edges of the hour that are neither persistent nor hidden, after dropping every edge that touches one of the hour's rules.hubDrop highest-degree nodes."),
				"lifted":          {Type: "boolean", Description: "uniquePackets >= rules.liftedMinPackets and hubEdges >= rules.liftedMinHubEdges."},
			},
		},
		"PropagationOpening": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"start":         {Type: "string", Description: "RFC3339 first lifted hour (clipped to the window)."},
				"end":           {Type: "string", Description: "RFC3339 last lifted hour, inclusive (clipped to the window)."},
				"hours":         count("Hours from start to end, merged gaps included."),
				"peakHour":      {Type: "string", Description: "RFC3339 hour with the most hubEdges (then the most uniquePackets, then the earliest). The search covers every hour of an opening, so a gap hour inside it (not itself lifted) can be the peak."},
				"peakPackets":   count("uniquePackets of the peak hour."),
				"peakHubEdges":  count("hubEdges of the peak hour."),
				"distinctEdges": count("Distinct non-persistent edges without a hidden identity heard from start to end."),
				"maxKm":         num("Longest of those edges, 0.1 km, measured between the ends' positions now (#1456). Leaves out an edge whose ends are now more than rules.maxKm apart (still counted in distinctEdges); 0 without an edge within rules.maxKm."),
			},
		},
		"PropagationEndpoint": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"publicKey": {Type: "string"},
				"name":      {Type: "string"},
				"role":      {Type: "string"},
				"lat":       num("Advertised latitude."),
				"lon":       num("Advertised longitude."),
				"observer":  {Type: "boolean", Description: "This end was the observer of a last hop -> observer reception."},
				"inactive":  {Type: "boolean", Description: "Present and true for an inactive repeater or room last heard within 60 days."},
			},
		},
		"PropagationLongestLink": {
			Type: "object", Nullable: true,
			Description: "Longest visible link heard in the requested hours or from/to range after the nodes filter, including persistent and suspect links. Independent of sort and all 50-row list limits. Leaves out a link whose ends are now more than rules.maxKm apart (#1456); it stays in the lists, so the first row of sort=km can be farther. Distance descending (before display rounding), packet count descending, then endpoint keys ascending. Null when no matching visible link is within rules.maxKm; provisional while history.loading is true.",
			Properties: map[string]*openAPISchema{
				"from": openAPIRef("PropagationEndpoint"),
				"to":   openAPIRef("PropagationEndpoint"),
				"km":   num("Distance between from and to as shown (the advertised positions now), 0.1 km. An end that moved since the link was heard keeps the link's counts, not its old distance (#1456)."),
			},
		},
		"PropagationEdge": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"from":          openAPIRef("PropagationEndpoint"),
				"to":            openAPIRef("PropagationEndpoint"),
				"km":            num("Great-circle distance between from and to as shown (the advertised positions now), 0.1 km. An end that moved since the link was heard keeps the link's hours, packets and verdicts, not its old distance (#1456)."),
				"packets":       count("Transmissions over this edge since it entered the edge map (each counted once)."),
				"firstSeen":     {Type: "string", Description: "RFC3339 first_seen of the first such transmission."},
				"lastSeen":      {Type: "string", Description: "RFC3339 first_seen of the newest such transmission."},
				"medianSnr":     {Type: "number", Nullable: true, Description: "Median SNR (dB, 1 dB bins) of last hop -> observer receptions; null without one."},
				"snrSamples":    count("Receptions behind medianSnr."),
				"daysSeen":      count("UTC days seen within the persistent window."),
				"hoursSeen":     count("UTC hours seen within the persistent window."),
				"isolatedHours": count("Of hoursSeen, hours in which an endpoint (not the observer end) was isolated: no relay neighbour under suspectNeighbourKm vouched for it."),
				"persistent":    {Type: "boolean"},
				"suspect":       {Type: "boolean"},
			},
		},
		"PropagationResponse": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"hours":           count("The window actually served."),
				"from":            {Type: "string", Description: "RFC3339 first hour of the window."},
				"to":              {Type: "string", Description: "RFC3339 last hour of the window, inclusive."},
				"indexFrom":       {Type: "string", Nullable: true, Description: "RFC3339 oldest hour the index holds data for (at most 768 hours back); null before any transmission was classified."},
				"generatedAt":     {Type: "string"},
				"rules":           openAPIRef("PropagationRules"),
				"buckets":         {Type: "array", Items: openAPIRef("PropagationHour"), Description: "One per hour of the window, oldest first."},
				"openings":        {Type: "array", Items: openAPIRef("PropagationOpening"), Description: "Opening periods in the window, oldest first."},
				"topEdges":        edges("Non-persistent edges heard in the window, most packets first, at most 50."),
				"persistentEdges": edges("Persistent edges heard in the window, at most 50."),
				"suspectEdges":    edges("Suspect edges heard in the window (also in topEdges or persistentEdges), at most 50."),
				"longestLink":     openAPIRef("PropagationLongestLink"),
				"withheldEdges":   count("Edges in the window not listed: a hidden identity at an end, or a key no longer in the node list."),
				"trackedEdges":    count("Edges in the edge map."),
				"evictedEdges":    count("Edges dropped by the edge cap since startup."),
				"judgement":       openAPIRef("PropagationJudgement"),
				"history":         openAPIRef("PropagationHistory"),
			},
		},
		"PropagationNowResponse": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"lifted":        {Type: "boolean", Description: "True only when state is lifted."},
				"state":         {Type: "string", Enum: []string{"lifted", "normal", "unknown"}, Description: "unknown until windowMinutes of live ingest are held, while ingest is stale, and while the history load that persistent edges are judged on still runs; the badge shows only for lifted."},
				"windowMinutes": count("Length of the sliding window, minutes."),
				"packets":       count("X: transmissions first seen in the window counted over a long edge that is neither persistent nor hidden."),
				"hubEdges":      count("Yh: distinct such edges after the hub collapse."),
				"thresholds":    openAPIRef("PropagationNowThresholds"),
				"evaluatedAt":   {Type: "string", Description: "RFC3339 time the answer was computed (it is cached for 60 seconds)."},
			},
		},
		"PropagationNowThresholds": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"minPackets":   count("lifted needs packets >= this (X)."),
				"minHubEdges":  count("... and hubEdges >= this (Yh)."),
				"hubDrop":      count("Highest-degree nodes (degree >= 2) whose edges hubEdges leaves out."),
				"slotMinutes":  count("The window slides in slots of this many minutes."),
				"staleMinutes": count("state is unknown when nothing was ingested for this many minutes."),
			},
		},
		"PropagationHistory": {
			Type:        "object",
			Description: "The walk that seeds the index from the database after a restart (#1258), over the days of rules.maxHours.",
			Properties: map[string]*openAPISchema{
				"loading":    {Type: "boolean", Description: "The walk is running: the days before the restart are not all in the index yet."},
				"daysLoaded": count("Whole days of the walk done; days once it has finished."),
				"days":       count("Days the walk covers; 0 when none ran."),
			},
		},
		"PropagationJudgement": {
			Type:        "object",
			Description: "Whether the suspect rule's judgement behind this response ran out of its work budget (#1228). The co-moving test has a fixed work budget per judgement; once it is spent, the nodes still to be judged are judged without it (every neighbour present vouches). Nodes, their edges and their relay neighbours are walked in key order, so the same data gives the same verdicts and truncatedEdges whatever order it was ingested in.",
			Properties: map[string]*openAPISchema{
				"workBudget":     count("Work units (one far-end point test or one far-end tree node) one judgement may spend."),
				"truncatedEdges": count("Edges of the 14 judged days with an endpoint judged without the co-moving test because the budget ran out; 0 when the judgement was complete."),
			},
		},
	}
}

// automaticSendersSchemas documents GET /api/analytics/automatic-senders
// (#1645).
func automaticSendersSchemas() map[string]*openAPISchema {
	str := func(desc string) *openAPISchema { return &openAPISchema{Type: "string", Description: desc} }
	integer := func(desc string) *openAPISchema { return &openAPISchema{Type: "integer", Description: desc} }
	boolean := func(desc string) *openAPISchema { return &openAPISchema{Type: "boolean", Description: desc} }
	return map[string]*openAPISchema{
		"AutomaticSendersResponse": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"warmingUp":       boolean("The startup load or the rebuild from the store is not finished; entries may be missing."),
				"coverageFrom":    str("RFC3339: the oldest data time the rule has seen, bounded by the store's oldest packet and windowDays; empty before any data."),
				"generatedAt":     str("RFC3339 time the cached part was built (cached 30 s)."),
				"truncated":       boolean("Every entry was running when a new one came, so it was refused (within windowDays)."),
				"coverageReduced": boolean("A capacity limit cut evidence within windowDays."),
				"rule":            openAPIRef("AutomaticSenderRule"),
				"entries":         {Type: "array", Items: openAPIRef("AutomaticSenderEntry"), Description: "Running first, then by lastSeen, newest first."},
				"replyRule":       openAPIRef("AutomaticSendersReplyRule"),
				"totals":          openAPIRef("AutomaticSendersTotals"),
				"senders":         {Type: "array", Items: openAPIRef("AutomaticSenderRow"), Description: "#1804: one row per exact sender name: a sender the reply rule lists (answers), a sender with a steady entry keyed by its name (steadyEntryIds), or both. Most messages first, then by name. Hidden and blacklisted names are left out. Empty while replyBots is off."},
			},
		},
		"AutomaticSendersReplyRule": {
			Type:        "object",
			Description: "#1804: the reply rule in force (automaticSenders.replyBots), for the help text. A sender answers commands when, within the last windowDays UTC days (today included), it sent at least minMessages readable messages, at least minCommandShare of them within maxDelaySec after a command from another sender in the same channel, from at least minAskers different senders. A command starts with a command prefix (and more), or its first word is a command word and it has at most 4 words, or (addressedByName, for one sender only) its first word is the start of that sender's name in letters and digits (3 or more). A command is never an answer. An answer is timed from the newest such command, never from the previous message.",
			Properties: map[string]*openAPISchema{
				"enabled":         boolean("replyBots.enabled; false: senders is empty and totals are zero."),
				"windowDays":      integer("Days the counts cover (automaticSenders.windowDays): UTC days, today included."),
				"maxDelaySec":     integer("Longest time from a command to its answer, seconds."),
				"minMessages":     integer("Messages a sender needs in the window."),
				"minCommandShare": {Type: "number", Description: "Share of its messages that must answer a command, 0-1."},
				"minAskers":       integer("Different senders whose commands it must answer."),
				"commandPrefixes": {Type: "array", Items: &openAPISchema{Type: "string"}, Description: "A first word that starts with one of these (and has more after it) is a command."},
				"commandWords":    {Type: "array", Items: &openAPISchema{Type: "string"}, Description: "Lower-case first words that make a message of at most 4 words a command."},
				"addressedByName": boolean("A first word that starts the answering sender's name is a command for that sender."),
			},
		},
		"AutomaticSendersTotals": {
			Type:        "object",
			Description: "#1804: channel messages in the window, each transmission once. Excluded channels (rule.excludedHashes) are not counted. listedMessages, listedAirtimeMs, listedRelayAirtimeMs, perDay.listed, perDay.listedRelayAirtimeMs and perHour count the rows shown only, summed per request, so a hidden sender is in none of them; its messages count among all readable messages like everyone else's.",
			Properties: map[string]*openAPISchema{
				"readableMessages":       integer("Messages decrypted with this site's keys."),
				"unreadableMessages":     integer("Messages this site cannot read: no sender, no text, nothing can be found there."),
				"listedMessages":         integer("Messages of the rows shown."),
				"readableAirtimeMs":      integer("Airtime of the readable messages, one transmission each (frame length and analytics.loraPreset), ms."),
				"listedAirtimeMs":        integer("Airtime of the rows shown, one transmission each, ms."),
				"readableRelayAirtimeMs": integer("#1804 M3: airtime of the readable messages with all repeats, ms, counted as AutomaticSenderRow.relayAirtimeMs (the sender's own transmission is not counted)."),
				"listedRelayAirtimeMs":   integer("#1804 M3: the same for the rows shown: the sum of their relayAirtimeMs."),
				"perDay":                 {Type: "array", Items: openAPIRef("AutomaticSendersDayTotal"), Description: "One per UTC day of the window, oldest first: the share of the rows shown over time. listed is the rows shown, all every readable message."},
				"perHour":                {Type: "array", Items: &openAPISchema{Type: "integer"}, Description: "24 counts: messages of the rows shown by UTC hour of day."},
			},
		},
		"AutomaticSenderRow": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"name":           str("Sender name as decrypted (text from the air), exact and case-sensitive: a renamed sender is a new row, and two nodes with one name are one."),
				"answers":        openAPIRef("AutomaticSenderAnswers"),
				"steadyEntryIds": {Type: "array", Items: &openAPISchema{Type: "string"}, Description: "IDs of entries keyed by this sender name (steady rhythm); omitted when none."},
				"messages":       integer("Readable messages in the window."),
				"airtimeMs":      integer("Their airtime, one transmission each, ms."),
				"relayAirtimeMs": integer("#1804 M3: their airtime with all repeats, ms: for each message, the LoRa time on air of its frame (analytics.loraPreset) multiplied by the number of different repeaters named in the resolved paths of the copies the observers heard, the score Relay Airtime Share and the Airtime tab use. The sender's own transmission is not counted (airtimeMs is that one). Like the Airtime tab's shares it can be too high or too low: a copy no observer heard is missing, a hop prefix that fits several repeaters counts only when the neighbour graph leaves one candidate next to a neighbouring node in the path or to the observer, a hop no repeater can be named for is not counted, and for a packet sent along a known route the repeaters still ahead in its path count, seen or not. A copy heard after the message was counted (limits.reorderDelay, default 60 s, after its first copy) adds its repeaters only at the next restart, which reads the final count."),
				"channels":       {Type: "array", Items: openAPIRef("AutomaticSenderChannel"), Description: "Its channels, most messages first, at most 8."},
				"perDay":         {Type: "array", Items: openAPIRef("AutomaticSenderDay"), Description: "One per UTC day of the window, oldest first: listed is this sender's messages, all every readable message."},
				"perHour":        {Type: "array", Items: &openAPISchema{Type: "integer"}, Description: "24 counts: its messages by UTC hour of day."},
				"lastSeen":       str("RFC3339: its newest message; empty when it has none in the window."),
				"samplePackets":  {Type: "array", Items: &openAPISchema{Type: "string"}, Description: "Its newest packet hashes still stored, at most 20."},
			},
		},
		"AutomaticSenderAnswers": {
			Type:        "object",
			Description: "Present when the reply rule lists the sender: what was measured. It says the sender answers commands, not what it is.",
			Properties: map[string]*openAPISchema{
				"askers":       integer("Different senders whose commands it answered, at most replyBots.limits.maxAskers; their names are never sent."),
				"askersCapped": boolean("More senders than askers: shown as askers+."),
				"commandShare": {Type: "number", Description: "Share of its messages that answered a command, 0-1."},
				"medianSec":    {Type: "number", Description: "Median time from command to answer, seconds, read from the 5 s histogram (0.1 s steps)."},
				"p90Sec":       {Type: "number", Description: "90th percentile of the same, seconds."},
				"histogram":    {Type: "array", Items: &openAPISchema{Type: "integer"}, Description: "Answers per 5 s bucket from 0 to maxDelaySec."},
				"starts":       {Type: "array", Items: openAPIRef("AutomaticSenderStart"), Description: "The commands it answered most, at most 5."},
			},
		},
		"AutomaticSenderChannel": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"hash":           str("Channel hash byte, upper-case hex."),
				"name":           str("Channel name as decrypted."),
				"messages":       integer("The sender's messages on it in the window."),
				"shareOfChannel": {Type: "number", Description: "Their share of the channel's readable messages in the window, 0-1."},
			},
		},
		"AutomaticSendersDayTotal": {
			Type:        "object",
			Description: "#1804 M3: one UTC day of the totals.",
			Properties: map[string]*openAPISchema{
				"date":                 str("UTC day, YYYY-MM-DD."),
				"listed":               integer("Messages of the rows shown."),
				"all":                  integer("Every readable message that day."),
				"listedRelayAirtimeMs": integer("Airtime with all repeats of the rows shown that day, ms (as AutomaticSenderRow.relayAirtimeMs)."),
				"allRelayAirtimeMs":    integer("Airtime with all repeats of every readable message that day, ms."),
			},
		},
		"AutomaticSenderDay": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"date":   str("UTC day, YYYY-MM-DD."),
				"listed": integer("Totals: messages of the rows shown; a row: its own messages."),
				"all":    integer("Every readable message that day."),
			},
		},
		"AutomaticSenderStart": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"command": str("The command token as sent, lower-cased, at most 16 bytes (\"/ping\", a command word), or \"@name\" when the command started with the start of the sender's name."),
				"count":   integer("Answers to it in the window."),
			},
		},
		"AutomaticSenderRule": {
			Type:        "object",
			Description: "The rule values in force, for the help text.",
			Properties: map[string]*openAPISchema{
				"minPeriodSec":   integer("Shortest period searched, seconds."),
				"maxPeriodSec":   integer("Longest period searched, seconds."),
				"minPulses":      integer("Messages a chain needs."),
				"maxChance":      {Type: "number", Description: "Largest chance a chain may have under the null model."},
				"excludedHashes": {Type: "array", Items: &openAPISchema{Type: "string"}, Description: "Excluded channel hash bytes, upper-case hex."},
			},
		},
		"AutomaticSenderEntry": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"id":            str("Stable ID: the detector's EventID of the entry's first episode."),
				"groupId":       str("The id of the oldest entry with the same stream key (#1794): entries with one groupId are runs of one sender (or one channel, route and first repeater) and form one row."),
				"channelHash":   str("Channel hash byte, upper-case hex."),
				"channelName":   str("Only when a message of this entry counted since the detection was decrypted with this site's key."),
				"heardDirectly": boolean("No path: no first repeater."),
				"routeClass":    {Type: "string", Enum: []string{"flood", "tflood", "direct", "tdirect", "mixed", "unknown"}, Description: "Route class of the entry's stream key, part of what keeps two senders apart. tflood and tdirect carry transport codes: the message is scoped to a region. mixed: its observations disagreed on the route type."},
				"firstHop":      str("First repeater prefix as heard, upper-case hex (1-3 bytes); omitted when heard directly."),
				"firstHopNode":  openAPIRef("AutomaticSenderNode"),
				"periodSec":     integer("Period, seconds."),
				"jitterSec":     {Type: "number", Description: "Median gap deviation from the period, seconds."},
				"messages":      integer("Messages counted while listed (the chain included)."),
				"typicalBytes":  integer("Most common payload size of the messages since the detection, bytes; 0 when unknown."),
				"since":         str("RFC3339: the first message of the chain."),
				"lastSeen":      str("RFC3339: the newest message."),
				"running":       boolean("The rhythm is still tracked."),
				"stoppedAt":     str("RFC3339, when stopped: three missed messages or 60 min of quiet."),
				"breaks":        integer("Restarts merged into this entry within mergeGapHours."),
				"senders":       {Type: "array", Items: openAPIRef("AutomaticSenderName"), Description: "Visible sender names from decrypted messages since the detection (the chain before it is not counted), at most 3."},
				"samplePackets": {Type: "array", Items: &openAPISchema{Type: "string"}, Description: "Newest packet hashes since the detection still stored, at most 20."},
			},
		},
		"AutomaticSenderNode": {
			Type:        "object",
			Description: "The one known, visible repeater with the first-hop prefix.",
			Properties:  map[string]*openAPISchema{"publicKey": str("Public key."), "name": str("Name.")},
		},
		"AutomaticSenderName": {
			Type:       "object",
			Properties: map[string]*openAPISchema{"name": str("Sender name as decrypted (text from the air)."), "messages": integer("Messages with this name.")},
		},
	}
}

// heardBySchemas documents the node health endpoints and their Heard By
// lists (#76).
func heardBySchemas() map[string]*openAPISchema {
	zero := 0
	str := func(desc string) *openAPISchema { return &openAPISchema{Type: "string", Description: desc} }
	num := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "number", Nullable: true, Description: desc}
	}
	canRelay := &openAPISchema{Type: "boolean", Description: "Node health only: false for an observer that reported repeat off (listener), true for repeat on; omitted when it never reported repeat."}
	stats := &openAPISchema{
		Type: "object",
		Properties: map[string]*openAPISchema{
			"totalTransmissions": {Type: "integer", Minimum: &zero},
			"totalObservations":  {Type: "integer", Minimum: &zero},
			"totalPackets":       {Type: "integer", Minimum: &zero, Description: "Same as totalTransmissions (backward compatibility)."},
			"packetsToday":       {Type: "integer", Minimum: &zero},
			"avgSnr":             num("Mean SNR (dB) over the node's direct receptions (HeardDirectObserver); null without one. Other copies carry the SNR of whichever node the observer heard."),
			"avgHops":            {Type: "integer", Description: "Node health only: rounded mean path length of the node's transmissions, counted as in GET /api/analytics/topology (firmware path limits, TRACE completed hops; #1033)."},
			"lastHeard":          {Type: "string", Nullable: true, Description: "Newest own ADVERT or unambiguous relay evidence (#64)."},
			"lastAdvert":         {Type: "string", Nullable: true, Description: "Newest own ADVERT: from the packet-store window, else the newest own ADVERT in the database (#848)."},
			"lastAdvertSource":   {Type: "string", Description: "Where lastAdvert came from: window (in-memory packet store) or db (database, outside the window). Omitted when lastAdvert is null (#848)."},
		},
	}
	direct := &openAPISchema{Type: "array", Items: openAPIRef("HeardDirectObserver"), Description: "Observers that received the node's own transmission, most direct receptions first."}
	relay := &openAPISchema{Type: "array", Items: openAPIRef("HeardRelayObserver"), Description: "Every other observer of the node's transmissions, most transmissions first."}
	return map[string]*openAPISchema{
		"HeardDirectObserver": {
			Type: "object",
			Description: "Heard By (#76), direct: at least one observation shows this observer received the node's own transmission on air. Observed routing evidence, not radio range. Only an ADVERT (signature not known invalid) can show it, with the observation's own route type (its frame header; else the transmission's route type, unknown when the transmission was heard on both flood and direct routes) and its own path: " +
				"a FLOOD or TRANSPORT_FLOOD path that is empty credits the advertiser, a non-empty one its last hop when that hop is the node's full key or a wire prefix unique among relay-capable nodes and the node is not a listener; " +
				"an empty DIRECT or TRANSPORT_DIRECT path (zero hop) credits the advertiser; a non-empty direct path is the remaining route and credits nobody. " +
				"An observer never counts as hearing its own upload. Hidden identities are left out.",
			Properties: map[string]*openAPISchema{
				"observer_id":   str(""),
				"observer_name": str(""),
				"packetCount":   {Type: "integer", Minimum: &zero, Description: "Direct receptions."},
				"avgSnr":        num("Mean SNR (dB) over the direct receptions: the node's signal at this observer."),
				"avgRssi":       num("Mean RSSI (dBm) over the direct receptions."),
				"can_relay":     canRelay,
			},
		},
		"HeardRelayObserver": {
			Type:        "object",
			Description: "Heard By (#76), relay: this observer saw the node's traffic, but no observation shows it received the node's own transmission (relayed copies, non-ADVERT traffic, direct routes, an ambiguous last hop). Its signal values describe another transmitter and are not reported. An empty directObservers list is missing evidence, not proof of missing coverage.",
			Properties: map[string]*openAPISchema{
				"observer_id":   str(""),
				"observer_name": str(""),
				"packetCount":   {Type: "integer", Minimum: &zero, Description: "The node's transmissions this observer saw (any copy)."},
				"can_relay":     canRelay,
			},
		},
		"NodeHealthResponse": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"node":            {Type: "object", Description: "The node row."},
				"stats":           stats,
				"directObservers": direct,
				"relayObservers":  relay,
				"recentPackets":   {Type: "array", Items: &openAPISchema{Type: "object"}, Description: "Newest 20 transmissions, observations stripped."},
				"activity24h":     {Type: "object", Description: "The rolling 24-hour window of the node's transmissions: 24 one-hour buckets, windowStart/windowEnd, coverageStart and complete, plus previous {windowStart, windowEnd, count, complete} — the equally long window before it, for a like-for-like comparison only (#304). A window is complete only when the in-memory history is proven to cover all of it; an incomplete window is a lower bound, never a quiet period."},
			},
		},
		"BulkHealthEntry": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"public_key":      str(""),
				"name":            {Type: "string", Nullable: true},
				"role":            {Type: "string", Nullable: true},
				"lat":             {Type: "number", Nullable: true},
				"lon":             {Type: "number", Nullable: true},
				"stats":           stats,
				"directObservers": direct,
				"relayObservers":  relay,
			},
		},
		"BulkHealthResponse": {Type: "array", Items: openAPIRef("BulkHealthEntry"), Description: "A bare array, not wrapped in an object."},
	}
}

// nodeReplacementSchemas documents the #1340 M3 replaced-hardware hint.
func nodeReplacementSchemas() map[string]*openAPISchema {
	return map[string]*openAPISchema{
		"NodeReplacementHint": {
			Type: "object",
			Description: "#1340 M3, optional: a likely hardware swap, never a confirmed one. replacedBy on the old key, replaces on the new key (a key in the middle of three in a row has both); the field is omitted when there is no hint. " +
				"Computed read-only over nodes and inactive_nodes: the same name (exact, trimmed) and role, both with a position, positions within 100 m, the new key first heard after the old key was last heard and within 24 h of it, the old key silent for at least 72 h (repeaters send a flood advert every 47 h by default) and sending on a timer (a repeater or room server, or a key that uploads as an observer, whose last upload also counts; never a plain companion), no timestamp of either key in the future, " +
				"and unique both ways (two possible keys on either side give no hint; a same-name key without a position or a usable time counts unless its known data rules it out). Hidden and blacklisted identities never appear on either side. Cached for 15 minutes per visibility generation.",
			Properties: map[string]*openAPISchema{
				"replacedBy": openAPIRef("NodeReplacementLink"),
				"replaces":   openAPIRef("NodeReplacementLink"),
			},
		},
		"NodeReplacementLink": {
			Type:        "object",
			Description: "The other key of a NodeReplacementHint.",
			Properties: map[string]*openAPISchema{
				"publicKey":    {Type: "string", Description: "The other key, lower case."},
				"name":         {Type: "string", Description: "Its name (the same name, trimmed)."},
				"oldLastSeen":  {Type: "string", Format: "date-time", Description: "RFC 3339 UTC: the old key's last heard (last_seen)."},
				"newFirstSeen": {Type: "string", Format: "date-time", Description: "RFC 3339 UTC: the new key's first heard (first_seen), the date of the swap."},
			},
		},
	}
}

// nodeAdvertRouteSchemas documents the #2073 node-detail advert route fields
// (port of upstream Kpa-clawbot/CoreScope#2073).
func nodeAdvertRouteSchemas() map[string]*openAPISchema {
	zero := 0
	count := &openAPISchema{Type: "integer", Minimum: &zero}
	list := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "array", Items: openAPIRef("NodeAdvert"), Description: desc}
	}
	return map[string]*openAPISchema{
		"NodeAdvertsByRoute": {
			Type:        "object",
			Description: "Node detail with include=advertRoutes only (#2073): the newest ADVERTs of the node per route class (see NodeAdvert.route_class), newest ingest first. The class is filtered before the per-class limit, so frequent zero-hop adverts cannot push rare flood adverts out; a mixed advert is listed only under mixed. Rows are the NodeAdvert shape without the observations array (observation_count and the best observation's observer/snr/rssi/path fields are kept); route_class is the class the row was listed under. Absent without include=advertRoutes and when the node's identity is hidden (node or observer blacklist, hidden-name prefix). Cached per node for up to 30 s (refreshed once the node has a newer transmission, at most every 5 s).",
			Properties: map[string]*openAPISchema{
				"limit":    {Type: "integer", Description: "Maximum rows per class (20)."},
				"flood":    list("Adverts seen only on flood routes (0/1)."),
				"zero_hop": list("Adverts seen only on zero-hop routes (2/3)."),
				"mixed":    list("Adverts seen on both flood and zero-hop routes."),
				"unknown":  list("Adverts with no usable route (Relay Airtime Share's legacy bucket); present only when the node has any."),
			},
		},
		"NodeAdvertCounts": {
			Type:        "object",
			Description: "Node detail with include=advertRoutes only (#2073): distinct ADVERTs (by content hash) per route class whose first_seen - when the advert was first heard, the axis flood_advert_count_7d also uses - lies in the last 24 hours / 7 days. Classified like NodeAdvert.route_class. Unlike Node.flood_advert_count_7d (route_type 1 only, unchanged external contract), 7d.flood also counts transport flood (route 0) and never counts a mixed advert. Rows whose first_seen cannot be parsed are skipped, as for flood_advert_count_7d. unknown is the bucket Relay Airtime Share calls legacy (same classifier, see NodeAdvert.route_class). Absent without include=advertRoutes and when the node's identity is hidden.",
			Properties: map[string]*openAPISchema{
				"24h":                 openAPIRef("AdvertRouteCounts"),
				"7d":                  openAPIRef("AdvertRouteCounts"),
				"truncated":           {Type: "boolean", Description: "true when the node had more adverts at or after the 7d date floor than the per-request row cap (50000); the counts then cover the newest rows only."},
				"route_mask_backfill": openAPIRef("RouteMaskBackfillStatus"),
			},
		},
		"AdvertRouteCounts": {
			Type:       "object",
			Properties: map[string]*openAPISchema{"flood": count, "zero_hop": count, "mixed": count, "unknown": count},
		},
		"NodeAdvertIntervals": {
			Type:        "object",
			Description: "Node detail with include=advertRoutes only (#245): the node's estimated flood and zero-hop advert intervals, from the gaps between the adverts listed in recentAdvertsByRoute.flood / .zero_hop (mixed and unknown adverts are not used). A gap uses the adverts' own (sender) timestamps when both are plausible - not ahead of first_seen by more than 10 min, positive, and within max(10 min, 10 %) of the first_seen gap - else first_seen. The interval must be seen directly in at least two gaps and a quarter of them, and be one the class's timer can run at (flood 3 h or more, zero-hop 2 min or 60 min or more, each less 10 %); gaps of 2-4x it count as missed adverts, shorter gaps (manual adverts, reboots) are dropped, longer gaps that are no multiple are irregular. When the newest 3 gaps that fit are all the same multiple k > 1 the interval was raised, and the estimate is redone on the adverts since the change. It is the median of gap/k over the gaps that fit k x the interval, snapped to the firmware's settable values: flood.advert.interval whole hours 3-168, advert.interval even minutes 60-240 or the 2-minute new-install default. No zero-hop adverts can mean the node's zero-hop interval is 0 (off) or that no observer hears it directly. Absent without include=advertRoutes and when the node's identity is hidden; cached with recentAdvertsByRoute.",
			Properties: map[string]*openAPISchema{
				"window":   {Type: "integer", Description: "Most adverts per class considered (the recentAdvertsByRoute limit, 20)."},
				"flood":    openAPIRef("AdvertIntervalEstimate"),
				"zero_hop": openAPIRef("AdvertIntervalEstimate"),
			},
		},
		"AdvertIntervalEstimate": {
			Type:        "object",
			Description: "One route class of NodeAdvertIntervals.",
			Properties: map[string]*openAPISchema{
				"interval_s":     {Type: "integer", Nullable: true, Description: "Estimated interval in seconds, snapped when snapped is true; null when confidence is none."},
				"raw_interval_s": {Type: "integer", Nullable: true, Description: "The median before snapping; null when confidence is none."},
				"snapped":        {Type: "boolean", Description: "true when the estimate is within 10 % of the firmware's settable range and interval_s is the nearest settable value."},
				"samples":        {Type: "integer", Minimum: &zero, Description: "Adverts used; after a raised interval, the adverts since the change."},
				"gaps_used":      {Type: "integer", Minimum: &zero, Description: "Gaps between the samples that fit 1-4x the interval."},
				"confidence":     {Type: "string", Enum: []string{advertConfidenceHigh, advertConfidenceMedium, advertConfidenceLow, advertConfidenceNone}, Description: "high: >= 6 fitting gaps and >= 75 % of the non-short gaps fit; medium: >= 3 and >= 50 %; low: fewer; none: under 3 adverts or no interval seen at least twice."},
				"status":         {Type: "string", Enum: []string{advertIntervalEstimated, advertIntervalNoneObserved, advertIntervalTooFew, advertIntervalIrregular}, Description: "estimated: interval_s is set; none_observed: no adverts of the class; too_few: under 3 adverts; irregular: enough adverts but no interval fits."},
				"last_advert":    {Type: "string", Nullable: true, Description: "RFC3339 first_seen of the newest advert in the class; null when there is none."},
			},
		},
		"RouteMaskBackfillStatus": {
			Type:        "object",
			Description: "The ingestor's transmissions.route_mask backfill (#89). Until complete, rows without a mask are classified by their first-inserted route_type, so route classes are provisional.",
			Properties: map[string]*openAPISchema{
				"status":    {Type: "string", Enum: []string{"pending", "backfilling", "complete"}},
				"remaining": {Type: "integer", Nullable: true, Description: "Rows still without a mask; null when it cannot be counted cheaply."},
			},
		},
	}
}

// advertIntervalAnalyticsSchemas documents GET /api/analytics/advert-intervals
// (#245 M2).
func advertIntervalAnalyticsSchemas() map[string]*openAPISchema {
	zero := 0
	count := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "integer", Minimum: &zero, Description: desc}
	}
	str := &openAPISchema{Type: "string"}
	summary := openAPIRef("AdvertIntervalClassSummary")
	groups := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "array", Items: openAPIRef("AdvertIntervalGroup"), Description: desc}
	}
	return map[string]*openAPISchema{
		"AdvertIntervalAnalyticsResponse": {
			Type:        "object",
			Description: "Mesh-wide estimated advert intervals (#245 M2), see GET /api/analytics/advert-intervals.",
			Properties: map[string]*openAPISchema{
				"window":            {Type: "integer", Description: "Most adverts per class and node estimated from (20, as node detail)."},
				"min_confidence":    {Type: "string", Enum: []string{advertConfidenceMedium}, Description: "Least confidence an estimate needs to be in buckets."},
				"nodes":             count("Nodes counted (after the region/area filter)."),
				"flood":             summary,
				"zero_hop":          summary,
				"by_role":           groups("Per normalized role (empty: unknown), largest first."),
				"by_region":         groups("Per region of the observers that heard the node's sampled adverts, largest first; a node heard in two regions counts in both, one heard by no observer with a region under \"unknown\"."),
				"regions_truncated": {Type: "boolean", Description: "true when by_region holds only the 50 largest regions."},
				"outliers":          {Type: "array", Items: openAPIRef("AdvertIntervalOutlier"), Description: "Most frequent first (median_gap_s ascending), at most 50."},
				"outliers_total":    count("All outlier rows before the limit."),
				"outliers_withheld": count("Outlier rows left out of outliers because the instance hides their identity (checked at serve time, including observer and inactive-node names); still counted in outliers_total (#896)."),
				"flood_re_arm":      openAPIRef("AdvertIntervalFloodReArm"),
				"scan":              openAPIRef("AdvertIntervalScanInfo"),
			},
		},
		"AdvertIntervalClassSummary": {
			Type:        "object",
			Description: "One route class: every counted node is in exactly one of estimated, low_confidence, irregular, too_few and not_observed (node detail's status and confidence).",
			Properties: map[string]*openAPISchema{
				"estimated":      count("Medium or high confidence estimates; these are in buckets."),
				"low_confidence": count("Estimates with low confidence."),
				"irregular":      count("Enough adverts, but no interval fits."),
				"too_few":        count("Fewer than 3 adverts."),
				"not_observed":   count("No adverts of the class. For zero-hop: off, or no observer in direct range."),
				"buckets":        {Type: "array", Items: openAPIRef("AdvertIntervalBucket"), Description: "By interval_s ascending."},
			},
		},
		"AdvertIntervalBucket": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"interval_s": {Type: "integer", Description: "The snapped firmware value, or an estimate outside the settable range rounded to the hour (flood) or minute (zero-hop)."},
				"snapped":    {Type: "boolean", Description: "false for estimates outside the settable range."},
				"nodes":      count(""),
			},
		},
		"AdvertIntervalGroup": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"key":      {Type: "string", Description: "Role, or region code (\"unknown\": no observer with a region)."},
				"nodes":    count(""),
				"flood":    summary,
				"zero_hop": summary,
			},
		},
		"AdvertIntervalOutlier": {
			Type:        "object",
			Description: "A node advertising more often than the class's shortest timer setting allows (median gap of its sampled adverts under 3 h flood or 60 min zero-hop, less 10 %: manual or scripted adverts, a reboot loop, other firmware), or with a zero-hop estimate at the 2-minute new-install default. One row per node and class.",
			Properties: map[string]*openAPISchema{
				"public_key":   str,
				"name":         str,
				"role":         str,
				"regions":      {Type: "array", Items: &openAPISchema{Type: "string"}},
				"class":        {Type: "string", Enum: []string{advertClassFlood, advertClassZeroHop}},
				"reason":       {Type: "string", Enum: []string{advertOutlierFloodFast, advertOutlierZeroHopFast, advertOutlierZeroHopDefault}},
				"median_gap_s": {Type: "integer", Description: "Median gap between the class's sampled adverts, in seconds."},
				"samples":      count("Adverts the class estimate used."),
				"interval_s":   {Type: "integer", Nullable: true, Description: "The class estimate (AdvertIntervalEstimate.interval_s)."},
			},
		},
		"AdvertIntervalFloodReArm": {
			Type:        "object",
			Description: "A flood advert re-arms the zero-hop timer (MeshCore examples/simple_repeater/MyMesh.cpp:1294-1306), which shapes the zero-hop reading (#247 review F7/N4). Both counts compare medium/high estimates only.",
			Properties: map[string]*openAPISchema{
				"zero_hop_paced_by_flood":   count("Zero-hop estimate equal to the flood interval (within 10 %): with zero-hop Z < flood F <= 2Z every zero-hop gap is F, so the setting is between F/2 and F."),
				"zero_hop_maybe_suppressed": count("Zero-hop not observed and flood interval at most 240 min: with advert.interval >= flood the zero-hop timer never fires."),
			},
		},
		"AdvertIntervalBucketResponse": {
			Type:        "object",
			Description: "The nodes of one distribution bucket (#896), see GET /api/analytics/advert-intervals/bucket.",
			Properties: map[string]*openAPISchema{
				"class":        {Type: "string", Enum: []string{advertClassFlood, advertClassZeroHop}},
				"interval_s":   {Type: "integer", Description: "The bucket's interval_s, as requested."},
				"snapped":      {Type: "boolean"},
				"generated_at": {Type: "string", Description: "scan.generated_at of the snapshot served; pass it as snapshot= for further pages."},
				"nodes":        count("The bucket's count in this snapshot and filter (the histogram's)."),
				"visible":      count("Listable members over all pages."),
				"withheld":     count("nodes - visible: hidden identities, never listed."),
				"offset":       count(""),
				"limit":        count("Page size served (default 50, at most 200)."),
				"members":      {Type: "array", Items: openAPIRef("AdvertIntervalBucketMember"), Description: "At most limit visible members from offset; [] past the end."},
			},
		},
		"AdvertIntervalBucketMember": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"public_key": str,
				"name":       str,
				"role":       str,
				"regions":    {Type: "array", Items: &openAPISchema{Type: "string"}},
				"interval_s": {Type: "integer", Description: "The node's own estimate; in an unsnapped bucket not rounded like the bucket."},
				"snapped":    {Type: "boolean"},
				"confidence": {Type: "string", Enum: []string{advertConfidenceHigh, advertConfidenceMedium}},
				"samples":    count("Adverts the estimate used."),
				"gaps_used":  count("Gaps between them that fit the interval."),
			},
		},
		"AdvertIntervalBucketConflict": {
			Type:        "object",
			Description: "409 of GET /api/analytics/advert-intervals/bucket.",
			Properties: map[string]*openAPISchema{
				"error":        str,
				"generated_at": {Type: "string", Description: "The published snapshot's generated_at."},
			},
		},
		"AdvertIntervalScanInfo": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"generated_at": {Type: "string", Description: "RFC3339 time of the pass the response comes from."},
				"rows":         count("ADVERT rows the pass read."),
				"truncated":    {Type: "boolean", Description: "true when the pass stopped at its row cap (1000000, newest first)."},
			},
		},
	}
}

// componentSchemas returns the reusable OpenAPI schemas surfaced under
// components/schemas. The Node schema documents the per-node usefulness
// metrics (issue #672) that the /api/nodes handlers attach to repeater/room
// rows — previously these were set on the wire but undocumented (issue
// #672 / E). Score axes are bounded [0,1]; usefulness_score is the weighted
// composite and usefulness_grade its A–F letter.
func componentSchemas() map[string]interface{} {
	score01 := func(desc string) map[string]interface{} {
		// "double" matches the Go float64 wire type (some linters flag "float").
		return map[string]interface{}{
			"type": "number", "format": "double", "minimum": 0, "maximum": 1,
			"description": desc,
		}
	}
	// prop is a plain typed property with a description.
	prop := func(typ, desc string) map[string]interface{} {
		return map[string]interface{}{"type": typ, "description": desc}
	}
	str := func(desc string) map[string]interface{} {
		m := map[string]interface{}{"type": "string"}
		if desc != "" {
			m["description"] = desc
		}
		return m
	}
	schemas := map[string]interface{}{
		"Node": map[string]interface{}{
			"type": "object",
			// additionalProperties:true — the node object carries more fields
			// than documented here (e.g. hash-size and multi-byte
			// enrichment); only the stable + #672 fields are spelled out. The
			// #672 usefulness fields are emitted only by a server that has
			// shipped issue #672 (PR #1762); on an older server they are
			// simply absent.
			"additionalProperties": true,
			"description":          "A mesh node. Repeater and room nodes additionally carry the issue #672 usefulness metrics and relay-activity fields below; those fields are absent on other roles. NOTE: coverage_score, redundancy_score and usefulness_grade ship only with the #672 4-axis scorer (PR #1762) and are absent on every build without it; until that lands usefulness_score is aliased to traffic_share_score. Only traffic_share_score and bridge_score ship today.",
			"properties": map[string]interface{}{
				"public_key":                  str("Node public key (hex)."),
				"name":                        str("Node display name (most recent advert name)."),
				"role":                        str("Node role (e.g. repeater, room, client, sensor)."),
				"foreign":                     &openAPISchema{Type: "boolean", Description: "Historical foreign_advert flag recorded at ingest."},
				"foreign_geo":                 &openAPISchema{Type: "boolean", Description: "Geographic classification of the stored position. Falls back to foreign for an unusable position or when no boundary is available."},
				"foreign_source":              &openAPISchema{Type: "string", Enum: []string{"dagi", "homeArea", "geofilter", "flag"}, Description: "First available source in priority order. DAGI includes the 0.5 km coast tolerance."},
				"lat":                         map[string]interface{}{"type": "number", "nullable": true},
				"lon":                         map[string]interface{}{"type": "number", "nullable": true},
				"estimated_lat":               map[string]interface{}{"type": "number", "nullable": true, "description": "Node detail endpoint only: an approximate position from the same neighbor-centroid estimate (geo-sanity-filtered via Config.NeighborMaxEdgeKm) that backs Position-Fix Coverage Gaps, View Path's approx markers, and Suspicious GPS Positions. Present whenever the node has a trustworthy neighbor cluster to estimate from, regardless of whether it also has a real (lat/lon) fix -- lets the detail page show both side by side to visually cross-check a node flagged by Suspicious GPS Positions."},
				"estimated_lon":               map[string]interface{}{"type": "number", "nullable": true, "description": "Paired with estimated_lat."},
				"estimated_contributor_count": map[string]interface{}{"type": "integer", "description": "Number of positioned neighbors the estimated_lat/estimated_lon centroid was averaged from. Present only alongside estimated_lat/estimated_lon."},
				"place":                       nodePlaceOpenAPISchema,
				"estimated_distance_km":       map[string]interface{}{"type": "number", "description": "Distance between the node's own reported lat/lon and estimated_lat/estimated_lon. Present only when the node has BOTH a real fix and an estimate -- absent when either is missing."},
				"default_scope":               map[string]interface{}{"type": "string", "nullable": true, "description": "The region this node floods to by default. null: no default_scope is currently known for this node (neither packet-inferred nor firmware-confirmed). \"\" is not produced by any current write path -- present only in databases written before the empty-scope guards existed (#1534). \"*\": the firmware's explicit \"no default region set\" sentinel. Any other value: a normalized \"#\"-prefixed region name, e.g. \"#dk\". The value may be packet-inferred (from an observed transport-scoped advert) or firmware-confirmed (see default_scope_confirmed_at) -- confirmed evidence, once set, can never be silently downgraded by a later inferred write, including when the confirmation exists on the node's row in the OTHER retention table (active vs. recently-pruned) rather than the one this response reflects."},
				"default_scope_confirmed_at":  map[string]interface{}{"type": "string", "nullable": true, "format": "date-time", "description": "RFC3339 UTC timestamp of the most recent observer /neighbors report that self-reported this node's default_scope (self.default_scope, added to the firmware 2026-07-29). Non-empty: default_scope is firmware-confirmed provenance for the row this response reflects, not a packet-inferred guess. null: no current confirmed provenance on this specific row -- default_scope, if present, is packet-inferred only; this does not by itself mean no confirmation exists anywhere for the node, since inferred writes are cross-table-protected against a confirmation held on the node's other retention-table row even when it is not the one exposed here. A database written before this validation existed may contain historical rows where this field is an empty string rather than null."},
				"configured_scope":            map[string]interface{}{"type": "string", "nullable": true, "description": "Last CONFIRMED region-scope membership list from an observer /neighbors report (#1865) -- concrete evidence, distinct from the inferred default_scope. null or absent: no confirmed configured-scope evidence exists for this node (older server without this column, or genuinely never observed -- these are indistinguishable to the client). \"\" (empty string) together with a non-null configured_scope_at: the observer successfully queried this node and it confirmed zero configured scopes -- a real, positive result, not a missing one. \"*\": the MeshCore protocol wildcard (responds to any scope) -- never rewritten to \"#*\". Any other value: a normalized, comma-separated, \"#\"-prefixed region list, e.g. \"#dk,#eu\". A /neighbors query timeout, or a neighbor absent from a later report, never clears a previously confirmed value -- only a newer report with a valid, accepted timestamp changes it."},
				"configured_scope_at":         map[string]interface{}{"type": "string", "format": "date-time", "nullable": true, "description": "RFC3339 UTC timestamp of the most recent /neighbors report accepted as configured_scope evidence. null/absent whenever configured_scope is null/absent. This is the time of the last ACCEPTED report, not a guarantee the node's live configuration still matches it -- the node may have been reconfigured since. For writes accepted going forward, a report with a missing or unparseable timestamp is rejected outright (neither field changes) rather than substituted with server receive-time -- but that is a contract for new writes, not a retroactive guarantee: a database written before this validation existed may still contain rows where this field is an empty string rather than null."},
				"ownerTier":                   &openAPISchema{Type: "string", Enum: []string{"verified", "self_reported"}, Description: "#1127 owner badge, on the node list and the node detail. verified: an active owner link proven by the node's own advert (the owner's code in its name); self_reported: only active links the owner reported by signing in to the node as admin through their companion (#1018 M2b), which the server cannot check. Absent when the node has no active owner link (ended links never count), with accounts off, and for a hidden identity (#1023). From a snapshot of the active links read with one indexed query every 30 s: no query per node."},
				"ownerSince":                  &openAPISchema{Type: "string", Format: "date-time", Description: "#1127: RFC3339 UTC creation time of the oldest active link of ownerTier's tier. Present exactly when ownerTier is."},
				"scout":                       &openAPISchema{Type: "boolean", Description: "Node detail with include=advertRoutes only: true on a companion whose key is a Scout now (an observer that reports a downlink state other than off: this answer needs no session, and a Scout whose owner turned downlink off is left out, as every observer list leaves it out), which a link code can link like a repeater; the node page then offers the claim link and the owner count. Absent otherwise, and without the gateway schema."},
				"ownerName":                   &openAPISchema{Type: "string", Description: "#1127, node detail only: the owner's public name, the contact text of the station claim GET /api/nodes/{pubkey}/station serves, when the account that saved it through a link has an active link on this node opted in to the public owner list (consent 1, #1114), and that link has the tier ownerTier shows: a verified badge never names a self-reported owner, nor the reverse. #1301: the name is that account's display name when it opted in to show it (show_name_public, #1186) and the name is not blank, with the contact then in ownerContact; otherwise it is the contact. Absent otherwise."},
				"ownerContact":                &openAPISchema{Type: "string", Description: "#1301, node detail only: the public contact of the station claim that names the owner, apart from ownerName, when ownerName is the owner's opted-in display name. Absent otherwise (without that opt-in the contact is ownerName itself)."},
				"last_seen":                   str("RFC3339 timestamp of the most recent observation."),
				"first_seen":                  str("RFC3339 timestamp of the first observation."),
				"advert_count":                map[string]interface{}{"type": "integer"},
				"flood_advert_count_7d":       map[string]interface{}{"type": "integer", "description": "Distinct FLOOD adverts originated in the last 7 days (zero-hop adverts excluded). Present on the node detail endpoint."},
				"battery_mv":                  map[string]interface{}{"type": "integer", "nullable": true},
				"temperature_c":               map[string]interface{}{"type": "number", "nullable": true},
				"relay_active":                prop("boolean", "Repeater/room only: relayed traffic within the active window."),
				"relay_count_1h":              prop("integer", "Repeater/room only: relay-hop appearances in the last hour."),
				"relay_count_24h":             prop("integer", "Repeater/room only: distinct non-advert relays in the last 24 hours."),
				"area_relay_24h": &openAPISchema{Type: "object", Description: "Repeater detail only, when the area pass is available (also with node badges off). Both values use the same 24-hour traffic walk as the Areas repeater list.", Properties: map[string]*openAPISchema{
					"relayed":  {Type: "integer", Description: "Distinct transmissions attributed by the resolved index or a named flood hop, including adverts."},
					"passedOn": {Type: "integer", Description: "Subset of relayed with another hop after this repeater on a flood copy. Excludes one-byte paths. Used for Key relay."},
				}},
				"unscoped_relay_count_24h":  prop("integer", "Repeater/room only: subset of relay_count_24h that were unscoped floods (route_type FLOOD). A well-configured repeater sets flood.max.unscoped 0, so a non-trivial count flags a base-config problem."),
				"est_airtime_pct_24h":       prop("number", "Repeater/room only (#697): estimated relay duty cycle over the last 24 hours, in percent. LoRa time-on-air of every packet the node relayed (adverts of other nodes included) at the configured loraPreset, divided by 24 h. A lower bound: only flood packets an observer heard with the node in the raw path count; its own adverts and direct-routed traffic do not. Checked against repeaters that report their own TX airtime it was 2-74% of the real figure, so a low value does not mean the node is under the duty-cycle limit."),
				"est_airtime_peak_pct":      prop("number", "Repeater/room only (#697): the same estimate for the node's busiest rolling hour in the last 24 hours, in percent of that hour. The 10% duty-cycle limit applies per hour; as a lower bound, a value at the limit means the node is over it."),
				"last_relayed":              str("Repeater/room only: RFC3339 time this node last appeared as a relay hop."),
				"transported_scopes":        map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "string"}, "description": "Repeater/room only: sorted, deduplicated region scopes this node has ever carried as a relay hop, while still resident in the in-memory index (NOT time-windowed -- can include scopes last carried weeks ago). Absent when empty."},
				"transported_scopes_recent": map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "string"}, "description": "Repeater/room only: subset of transported_scopes last carried within the relay-activity window (same window as relay_active) -- a live signal, not just ever-seen. Absent when empty."},
				"relay_window_hours":        prop("integer", "Repeater/room only, /api/nodes/{pubkey} detail endpoint only: width (hours) of the relay-activity window the relay_count_* values cover."),
				"traffic_share_score":       score01("#672 Traffic axis: share of non-advert traffic relayed through this repeater. Repeater/room only."),
				"bridge_score":              score01("#672 Bridge axis: normalized betweenness centrality (chokepoint importance). Repeater/room only."),
				"coverage_score":            score01("#672 Coverage axis: normalized harmonic reach centrality (how much of the mesh the node can reach). Repeater/room only."),
				"redundancy_score":          score01("#672 Redundancy axis: normalized articulation-point criticality — 1 means removing the node fragments the mesh, 0 means alternate paths exist. Repeater/room only."),
				"usefulness_score":          score01("#672 composite usefulness = 0.30·bridge + 0.25·coverage + 0.25·redundancy + 0.20·traffic. Until the 4-axis scorer ships (PR #1762) this is aliased to traffic_share_score. Repeater/room only."),
				"usefulness_grade": map[string]interface{}{
					"type": "string", "enum": []string{"A", "B", "C", "D", "F"},
					"description": "Letter grade derived from usefulness_score. Repeater/room only.",
				},
			},
		},
		"ChannelMessage": map[string]interface{}{
			"type": "object",
			// additionalProperties:true — the message object carries more
			// fields than are spelled out here (area/bot-reply annotations,
			// resolved path data). Only the stable contract fields are
			// documented.
			"additionalProperties": true,
			"description":          "A single channel message, aggregated across every observation of the same transmission.",
			"properties": map[string]interface{}{
				"sender": str("Display sender, split from the message text at its first \": \" separator. A heuristic label, never an identity: channel frames carry no sender field, so this is a substring of the message body and can be the body's first clause rather than a real name."),
				"text":   str("Message body with the sender prefix removed."),
				"timestamp": map[string]interface{}{
					"type": "string", "nullable": true,
					"description": "Existing observation/ingest-based display timestamp: the latest observation time recorded for this transmission (server-side), falling back to first-seen when no observation timestamp exists. It reflects when the message was observed, not when the sender stamped it, and it moves forward as further observations of the same transmission arrive. Unchanged by this schema.",
				},
				"sender_timestamp": map[string]interface{}{
					"type": "integer", "nullable": true,
					"description": "The sender's own embedded wire timestamp, read verbatim from the decrypted payload. The key is always present; its value is null when unavailable (the decoded packet carries no sender timestamp). Unchanged by this schema.",
				},
				"channelHashHex": map[string]interface{}{
					"type": "string", "pattern": "^[0-9A-F]{2}$",
					"description": "The two-digit uppercase hexadecimal representation of the actual one-byte channel hash carried by the packet, taken from the decoded payload. Always exactly two uppercase hex characters when present, including a leading zero (\"00\", \"03\", \"A7\", \"FF\") — \"00\" is a valid, meaningful present value, never an absence. Optional, and its absence does not mean every new message eventually gets it: the field stays absent whenever the wire byte was never available or could not be trusted, which includes (1) legacy records stored before this field existed, (2) malformed stored values, rejected rather than guessed, and (3) every message ingested through the Companion/MQTT bridge — permanently and by design, not merely legacy backlog, because that path delivers already-decrypted text and never observes the raw packet envelope. Absence always means \"unavailable\", never \"zero\". Non-secret — it is the first byte of the GRP_TXT/GRP_DATA payload envelope, sent unencrypted ahead of the encrypted body (it is not a field of every packet header), and no channel key or PSK is read or exposed to produce it. Never derived or reconstructed from the operator-assigned channel name, the {hash} route/path label, transmissions.channel_hash, or a channel key/PSK — only ever copied from the value the ingestor decoder read off the wire. COLLISION-PRONE: one byte is not a unique channel identity — distinct channels collide, so this field is an evidence component to be combined with other signals, never sufficient on its own to identify a channel. This validated contract covers GET /api/channels/{hash}/messages only. CoreScope's live WebSocket broadcast is a separate, unvalidated surface: it passes each packet's raw decoded_json through verbatim as decoded.payload, so a channelHashHex value observed there has not gone through this validator and must not be treated as equivalent REST evidence.",
				},
				"packetId":       map[string]interface{}{"type": "integer", "description": "CoreScope row id associated with this message, but its identity semantics are backend-dependent: which row it identifies (observation vs. transmission) varies by storage backend, a divergence that pre-dates and is unrelated to this schema addition. Must not be used as a cross-backend correlation key. Consumers that need to correlate the same packet across backends should use packetHash instead, which is stable regardless of backend."},
				"packetHash":     map[string]interface{}{"type": "string", "nullable": true, "description": "Transmission hash used for dedup."},
				"repeats":        map[string]interface{}{"type": "integer", "description": "Number of observations aggregated into this message."},
				"observerCount":  &openAPISchema{Type: "integer", Description: "#2057: the distinct observers (by key, else name) among the observations repeats counts, from the same read; a hidden or blacklisted observer counts as in repeats. Omitted when an observation has no observer, and by the in-memory fallback without a database. Channels shows it on picture messages (\"236× heard by 81 observers\")."},
				"airBytes":       &openAPISchema{Type: "integer", Description: "#2057: picture messages only (a channel-data picture, or channel text shaped like a picture text), while channelPictures.enabled is on: the length in bytes of the transmission's stored frame (its first stored observation, path included). The page shows its airtime from GET /api/config/client frameAirtimeMs."},
				"relayHashCount": &openAPISchema{Type: "integer", Description: "#2067: channel messages (GRP_TXT, GRP_DATA) sent by flood or transport flood, with minFrameBytes: the different hop hashes in the path_json of every observation this message aggregates, resolved or not, of the hash width in the frame's path byte, from the same read. Two different hashes of one width are two different repeaters, so it is a minimum. A hash only one observer saw that matches no repeater a visitor may see (hidden identities count as none) is left out; without the store's node list only hashes two observers saw count. At most 1,024 per message. Not the count of /api/analytics/airtime-costs (resolved repeaters, stored frame, no sender). Omitted for a direct route, a malformed frame, other types and the in-memory fallback."},
				"minFrameBytes":  &openAPISchema{Type: "integer", Description: "#2067: sent with relayHashCount: the stored frame's length without any path hash, the shortest frame any sending of this message has. Channels shows \"airtime at least\" (relayHashCount + 1, the sender) × GET /api/config/client frameAirtimeMs[minFrameBytes]."},
				"observers":      map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "string"}, "description": "Distinct observers that heard this transmission."},
				"hops":           map[string]interface{}{"type": "integer", "description": "Relay path length for the reported observation."},
				"snr":            map[string]interface{}{"type": "number", "nullable": true},
				"scope":          map[string]interface{}{"type": "string", "nullable": true},
			},
		},
		"ChannelMessagesResponse": map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"messages": map[string]interface{}{"type": "array", "items": schemaRef("ChannelMessage")},
				"total":    map[string]interface{}{"type": "integer", "description": "Total messages in the channel after region filtering, before pagination."},
			},
		},
		"NodeListResponse": map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"nodes":      map[string]interface{}{"type": "array", "items": schemaRef("Node")},
				"total":      map[string]interface{}{"type": "integer", "description": "Matching node count; under post-filtering, the count for the returned page."},
				"limit":      &openAPISchema{Type: "integer", Description: "Effective page size after applying the configured nodesMax cap."},
				"nextOffset": &openAPISchema{Type: "integer", Description: "Database offset for the next page, including rows skipped by post-filtering."},
				"counts":     map[string]interface{}{"type": "object", "additionalProperties": map[string]interface{}{"type": "integer"}, "description": "Per-role node counts."},
			},
		},
		"NodeDetailResponse": map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"node":                 schemaRef("Node"),
				"recentAdverts":        map[string]interface{}{"type": "array", "items": schemaRef("NodeAdvert"), "description": "Up to 20 most recent transmissions from this node (newest ingest first, #1345), all route classes together."},
				"recentAdvertsByRoute": openAPIRef("NodeAdvertsByRoute"),
				"advertCounts":         openAPIRef("NodeAdvertCounts"),
				"advertIntervals":      openAPIRef("NodeAdvertIntervals"),
				"replacement":          openAPIRef("NodeReplacementHint"),
				"telemetry":            &openAPISchema{Type: "boolean", Description: "With include=advertRoutes, while gateway telemetry is on: true when the public would see readings in the node's Telemetry view (#/nodes/{pubkey}/telemetry): readings are kept for it, the admin has not hidden them and the node list does not hide its identity. Omitted otherwise. Read fresh on every answer (one statement), never cached on the server."},
			},
		},
		"NodeAdvert": map[string]interface{}{
			"type":                 "object",
			"description":          "A recent transmission/advert from a node (the /api/packets transmission shape). Only the commonly-used fields are documented.",
			"additionalProperties": true,
			"properties": map[string]interface{}{
				"id":           map[string]interface{}{"type": "integer"},
				"hash":         str("Transmission content hash."),
				"payload_type": map[string]interface{}{"type": "integer", "description": "MeshCore payload type."},
				"first_seen":   str("RFC3339 time the transmission was first observed."),
				"from_pubkey":  str("Originating node public key."),
				"route_class":  &openAPISchema{Type: "string", Enum: []string{advertClassFlood, advertClassZeroHop, advertClassMixed, advertClassUnknown}, Description: "Node detail with include=advertRoutes, ADVERT rows only (absent on other payload types and without the opt-in): the advert's route class, classified like Relay Airtime Share's ADVERT rows. flood: only route 0/1 (transport flood/flood) seen for the content hash; zero_hop: only route 2/3 (a zero-hop advert is sent DIRECT with an empty path); mixed: both; unknown: no usable route - the same bucket Relay Airtime Share's route_class calls \"legacy\" (its historical plain ADVERT row); node detail names it for what it is, both come from one classifier. Omitted when the node's identity is hidden. From transmissions.route_mask, falling back to the first-inserted route_type while the mask is not backfilled (see advertCounts.route_mask_backfill)."},
			},
		},
		"CandidateEntry": map[string]interface{}{
			"type":        "object",
			"description": "A candidate pubkey offered when a neighbor edge is ambiguous.",
			"properties": map[string]interface{}{
				"pubkey": str("Candidate node public key (hex)."), "name": str("Candidate node display name."), "role": str("Candidate node role (e.g. repeater, room)."),
			},
		},
		"NeighborEntry": map[string]interface{}{
			"type":        "object",
			"description": "One neighbor of the queried node, with affinity score and observation metadata.",
			"properties": map[string]interface{}{
				"pubkey":         map[string]interface{}{"type": "string", "nullable": true, "description": "Resolved neighbor public key, or null when only a hop prefix is known."},
				"prefix":         str("Raw hop hash prefix that established this edge."),
				"name":           map[string]interface{}{"type": "string", "nullable": true},
				"role":           map[string]interface{}{"type": "string", "nullable": true},
				"count":          map[string]interface{}{"type": "integer", "description": "Total observations supporting this neighborship."},
				"score":          score01("Affinity score: count saturation × recency decay × observer-diversity confidence."),
				"counts_by_mode": map[string]interface{}{"type": "object", "additionalProperties": map[string]interface{}{"type": "integer"}, "description": "#1638: observation counts keyed by hash-prefix mode in bytes (1/2/3; 0 = legacy/unknown)."},
				"first_seen":     str(""),
				"last_seen":      str(""),
				"avg_snr":        map[string]interface{}{"type": "number", "nullable": true},
				"distance_km":    map[string]interface{}{"type": "number", "nullable": true},
				"observers":      map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "string"}},
				"ambiguous":      map[string]interface{}{"type": "boolean"},
				"unresolved":     map[string]interface{}{"type": "boolean"},
				"candidates":     map[string]interface{}{"type": "array", "items": schemaRef("CandidateEntry")},
			},
		},
		"NodeNeighborsResponse": map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"node":               str("The queried node's public key."),
				"neighbors":          map[string]interface{}{"type": "array", "items": schemaRef("NeighborEntry")},
				"total_observations": map[string]interface{}{"type": "integer"},
			},
		},
		"HopAnalyticsPacket": map[string]interface{}{
			"type":        "object",
			"description": "One transmission that passed through the queried node as a relay hop (issue #1812).",
			"properties": map[string]interface{}{
				"hash":      str("Packet hash."),
				"tsMs":      map[string]interface{}{"type": "integer", "description": "First-seen timestamp, Unix milliseconds."},
				"hops":      map[string]interface{}{"type": "integer", "description": "0-based index of the queried node within the packet's resolved relay path — the value MeshCore firmware compares against flood_max in allowPacketForward. NOT distance to the reporting observer."},
				"transport": map[string]interface{}{"type": "string", "enum": []string{"flood", "flood_advert", "flood_unscoped", "direct", "unknown"}, "description": "Which firmware flood.max* knob (if any) caps this packet's hop count."},
				"scoped":    map[string]interface{}{"type": "boolean", "description": "Whether the transmission carried a region scope (TRANSPORT_FLOOD/TRANSPORT_DIRECT)."},
			},
		},
		"NodeHopAnalyticsResponse": map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"packets": map[string]interface{}{"type": "array", "items": schemaRef("HopAnalyticsPacket")},
			},
		},
		"HopDepthBucket": map[string]interface{}{
			"type":        "object",
			"description": "How many relay-hop instances (network-wide) saw a given hop count.",
			"properties": map[string]interface{}{
				"hops":  map[string]interface{}{"type": "integer", "description": "0-based hop index."},
				"count": map[string]interface{}{"type": "integer"},
			},
		},
		"RepeaterUnscopedHopDepth": map[string]interface{}{
			"type":        "object",
			"description": "One repeater/room's hop-count profile across the unscoped (plain FLOOD, non-advert) traffic it has relayed.",
			"properties": map[string]interface{}{
				"publicKey":  str("Node's public key."),
				"name":       str("Node's display name, or its public key if unnamed."),
				"count":      map[string]interface{}{"type": "integer", "description": "Number of unscoped relay-hop instances at this node."},
				"minHops":    map[string]interface{}{"type": "integer"},
				"medianHops": map[string]interface{}{"type": "number"},
				"maxHops":    map[string]interface{}{"type": "integer"},
			},
		},
		"HopDepthTimePoint": map[string]interface{}{
			"type":        "object",
			"description": "One time bucket's scoped/unscoped median hop depth (5min/1h/6h buckets for 1h/24h/7d windows, same bucketing as ScopeStatsResponse.timeSeries).",
			"properties": map[string]interface{}{
				"t":                 str("Bucket start, RFC3339 UTC."),
				"scopedMedianHop":   map[string]interface{}{"type": "integer", "nullable": true, "description": "Median hop depth of scoped traffic in this bucket, or null if there was none (0 is a valid median, so absence isn't the same as zero)."},
				"unscopedMedianHop": map[string]interface{}{"type": "integer", "nullable": true, "description": "Median hop depth of unscoped traffic in this bucket, or null if there was none."},
			},
		},
		"HopDepthAnalyticsResponse": map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"window":             str("Time window this response covers: 1h, 24h, or 7d."),
				"scopedHopDepth":     map[string]interface{}{"type": "array", "items": schemaRef("HopDepthBucket"), "description": "Hop-depth histogram for scoped (TRANSPORT_FLOOD/TRANSPORT_DIRECT) traffic."},
				"unscopedHopDepth":   map[string]interface{}{"type": "array", "items": schemaRef("HopDepthBucket"), "description": "Hop-depth histogram for unscoped (plain FLOOD) traffic."},
				"unscopedByRepeater": map[string]interface{}{"type": "array", "items": schemaRef("RepeaterUnscopedHopDepth"), "description": "Per-repeater/room breakdown of unscoped hop depth, sorted by count descending."},
				"timeSeries":         map[string]interface{}{"type": "array", "items": schemaRef("HopDepthTimePoint"), "description": "Scoped/unscoped median hop depth over time within the window — is containment trending better or worse."},
			},
		},
		"PacketPathPoint": map[string]interface{}{
			"type":        "object",
			"description": "One hop's position along a packet's resolved relay path.",
			"properties": map[string]interface{}{
				"publicKey":           str("Node public key (hex)."),
				"name":                str("Node display name, or its public key if unnamed."),
				"role":                str("Node role (e.g. repeater, room), when known."),
				"lat":                 map[string]interface{}{"type": "number", "nullable": true, "description": "Null when this node has never advertised a GPS position and has no positioned neighbor either."},
				"lon":                 map[string]interface{}{"type": "number", "nullable": true},
				"approx":              map[string]interface{}{"type": "boolean", "description": "True when lat/lon are not this node's own position but a count-weighted centroid of its positioned neighbor_edges neighbors instead -- a last-resort stand-in, not a real fix."},
				"approxNeighborCount": map[string]interface{}{"type": "integer", "description": "Present only when approx=true. How many positioned neighbors fed the centroid -- a rough confidence signal, higher is more confident."},
				"approxSpreadKm":      map[string]interface{}{"type": "number", "nullable": true, "description": "Present only when approx=true and approxNeighborCount>1. Widest distance (km) between any two contributing neighbors -- larger means they disagree more about where 'nearby' is."},
			},
		},
		"PacketPathObserver": map[string]interface{}{
			"type":        "object",
			"description": "The station that produced a given branch's observation of a packet path, positioned from its own self-advertised GPS when known (same source as /api/observers), else its configured IATA code, else a weighted centroid of its positioned neighbors (see approx).",
			"properties": map[string]interface{}{
				"publicKey":           str("Observer's mesh pubkey, when it has one (some bridge-type observers publish under a device name instead -- see the name-match fallback in getPacketPath). Empty otherwise."),
				"name":                str("Observer display name."),
				"iata":                str("Observer's configured IATA airport code, when set."),
				"role":                str("Observer's own node role (e.g. repeater, room), when it's known as a mesh node itself -- not just an MQTT/API listener."),
				"lat":                 map[string]interface{}{"type": "number", "nullable": true},
				"lon":                 map[string]interface{}{"type": "number", "nullable": true},
				"approx":              map[string]interface{}{"type": "boolean", "description": "True when lat/lon are not this station's own position but a count-weighted centroid of its positioned neighbors instead -- a last-resort stand-in, not a real fix."},
				"approxNeighborCount": map[string]interface{}{"type": "integer", "description": "Present only when approx=true. See PacketPathPoint.approxNeighborCount."},
				"approxSpreadKm":      map[string]interface{}{"type": "number", "nullable": true, "description": "Present only when approx=true and approxNeighborCount>1. See PacketPathPoint.approxSpreadKm."},
				"positionSource":      map[string]interface{}{"type": "string", "enum": []string{"real", "iata", "none"}, "description": "Where lat/lon came from: \"real\" (own GPS, matched by pubkey or name), \"iata\" (the configured IATA code's centroid, only because no real position exists), or \"none\" (lat/lon are nil). Omitted when positioned via the approx neighbor-centroid estimate instead (#381)."},
			},
		},
		"PacketPathBranch": map[string]interface{}{
			"type":        "object",
			"description": "One station's own route to a packet: how far it traveled to reach them (from that observation's raw hop count, independent of how much of it resolved) and, where resolvable, each hop's position in path order.",
			"properties": map[string]interface{}{
				"hops":                map[string]interface{}{"type": "integer", "description": "Hop count for this station's deepest observation, taken from the raw path length -- present even when none of it resolved."},
				"points":              map[string]interface{}{"type": "array", "items": schemaRef("PacketPathPoint"), "description": "The resolvable portion of the relay path in hop order. Can be shorter than hops, or empty, when some/all hops never resolved."},
				"observer":            schemaRef("PacketPathObserver"),
				"snr":                 map[string]interface{}{"type": "number", "nullable": true, "description": "SNR of this station's deepest observation."},
				"secondsAfterFirst":   map[string]interface{}{"type": "number", "description": "Seconds after the earliest-arriving observation (see PacketPathResponse.first) this branch's own observation arrived. Zero for first itself. Omitted when either timestamp is unknown."},
				"distanceFromFirstKm": map[string]interface{}{"type": "number", "description": "Great-circle distance (km) between this branch's own observer and first's observer. Zero for first itself. Omitted when either position is unknown, or when either observer is positioned via approx (an estimate compounding another estimate isn't worth surfacing)."},
			},
		},
		"TouchedAreaShape": map[string]interface{}{
			"type":        "object",
			"description": "One configured area's display label plus its drawn boundary, for shading directly on the map. Exactly one of polygon or the latMin/latMax/lonMin/lonMax quartet is present, matching however the area itself was configured.",
			"properties": map[string]interface{}{
				"label":   str("The area's display label (e.g. \"Aarhus by\")."),
				"polygon": map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "number"}, "minItems": 2, "maxItems": 2}, "description": "Ordered [lat, lon] pairs tracing the area's drawn boundary. Present only when the area was configured with a polygon rather than a bounding box."},
				"latMin":  map[string]interface{}{"type": "number", "nullable": true, "description": "Present only when the area was configured as a bounding box rather than a polygon."},
				"latMax":  map[string]interface{}{"type": "number", "nullable": true},
				"lonMin":  map[string]interface{}{"type": "number", "nullable": true},
				"lonMax":  map[string]interface{}{"type": "number", "nullable": true},
			},
		},
		"PacketPathResponse": map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"hash":               str("The packet hash this path was resolved for."),
				"branches":           map[string]interface{}{"type": "array", "items": schemaRef("PacketPathBranch"), "description": "One branch per distinct station that observed the packet, each kept at that station's own deepest observation, sorted deepest-first -- shows the full flood spread, not just the single farthest route."},
				"first":              schemaRef("PacketPathBranch"),
				"touchedAreas":       map[string]interface{}{"type": "array", "items": schemaRef("TouchedAreaShape"), "description": "Every configured area any point or observer on the path falls in, deduped and alphabetized by label. Omitted when no areas are configured or none resolved."},
				"estimatedAirtimeMs": map[string]interface{}{"type": "number", "nullable": true, "description": "Estimated LoRa Time-on-Air (milliseconds) x distinct-relay-count for this packet's whole flood -- same formula as the Relay Airtime Share analytics metric (issue #1768), applied to a single packet. Assumes the configured/default LoRa PHY preset; relay count is inferred from the union of every hearing station's resolved relay path, not a literal per-retransmission log. Omitted when the in-memory store doesn't have this transmission (DB-only mode, or evicted)."},
				"airtimeRelayCount":  map[string]interface{}{"type": "integer", "description": "Distinct relay count behind estimatedAirtimeMs. Present only alongside it."},
			},
		},
		"ObserverListResponse": &openAPISchema{Type: "object", Properties: map[string]*openAPISchema{
			"observers":   {Type: "array", Items: openAPIRef("Observer")},
			"server_time": {Type: "string", Description: "RFC3339 UTC time the list was built."},
		}},
		"Observer": &openAPISchema{Type: "object", Description: "A packet observer/gateway, as GET /api/observers lists it. Only the position and neighbor-count fields are spelled out here; the row carries more (packet counts, firmware, clock and relay fields).", Properties: observerSchemaProperties(true)},
		"ObserverNeighborsResp": &openAPISchema{Type: "object", Description: "An observer's latest /neighbors snapshot (#633), hidden identities left out.", Properties: map[string]*openAPISchema{
			"neighbors":      {Type: "array", Items: openAPIRef("ObserverNeighbor")},
			"reportedAt":     {Type: "string", Description: "The report's own RFC3339 UTC timestamp; empty when the observer never reported."},
			"totalNeighbors": {Type: "integer", Description: "The firmware's total_neighbors (it lists at most 20) minus the hidden listed entries. Present only when above the number listed."},
		}},
		"RelayGraphResponse": &openAPISchema{Type: "object", Description: "Which repeaters an observer's traffic depends on (#951 M1), or where a node's traffic goes (M2).", Properties: map[string]*openAPISchema{
			"anchor": {Type: "object", Description: "Whose traffic it is.", Properties: map[string]*openAPISchema{
				"kind": {Type: "string", Enum: []string{"observer", "node"}},
				"id":   {Type: "string"},
				"name": {Type: "string"},
			}},
			"window": {Type: "object", Properties: map[string]*openAPISchema{
				"hours":       {Type: "integer"},
				"since":       {Type: "string", Format: "date-time"},
				"max_hours":   {Type: "integer", Description: "The longest window this server can answer: 168, or less when the store keeps fewer hours."},
				"max_packets": {Type: "integer", Description: "Node mode: the newest transmissions read (2,000); absent for an observer."},
			}},
			"totals": {Type: "object", Description: "Packets are unique flood packets: one heard several times counts once.", Properties: map[string]*openAPISchema{
				"packets":             {Type: "integer"},
				"observations":        {Type: "integer"},
				"flood_observations":  {Type: "integer"},
				"direct_observations": {Type: "integer", Description: "Counted, not drawn: a direct path says nothing about where a packet came from."},
				"direct_packets":      {Type: "integer", Description: "Unique packets heard only as direct copies, so left out; a packet with a counted flood copy is not one."},
				"zero_hop_packets":    {Type: "integer"},
				"hops":                {Type: "integer", Description: "Hop tokens on flood paths."},
				"unresolved_hops":     {Type: "integer", Description: "Of them, not named."},
				"one_byte_packets":    {Type: "integer", Description: "Packets with 1-byte hop hashes, which are never named."},
				"skipped_copies":      {Type: "integer", Description: "Node mode: flood copies left out because the node cannot be named on them (another route, a 1-byte hash, a shared prefix). Left out when 0."},
				"withheld_hops":       {Type: "integer", Description: "Hidden repeaters left out."},
				"withheld_dependency": {Type: "boolean", Description: "One of the withheld repeaters met the dependency rule."},
				"truncated":           {Type: "boolean", Description: "A cap cut the observations read, the rows or the edges."},
			}},
			"rules": {Type: "object", Properties: map[string]*openAPISchema{
				"dependency_min_sole_share":   {Type: "number"},
				"dependency_min_packets":      {Type: "integer"},
				"dependency_min_sender_areas": {Type: "integer"},
				"min_edge_count":              {Type: "integer"},
			}},
			"nodes": {Type: "array", Items: openAPIRef("RelayGraphNode"), Description: "By sole share, then share; at most 200; never null."},
			"edges": {Type: "array", Items: openAPIRef("RelayGraphEdge"), Description: "By count; at least min_edge_count; at most 300; never null."},
		}},
		"RelayGraphNode": &openAPISchema{Type: "object", Description: "A repeater, or an unnamed hop token, on the observer's flood paths.", Properties: map[string]*openAPISchema{
			"key":          {Type: "string", Description: "Lower-case public key, or \"?\" + the upper-case token when not named."},
			"prefix":       {Type: "string"},
			"name":         {Type: "string"},
			"role":         {Type: "string"},
			"lat":          {Type: "number", Nullable: true},
			"lon":          {Type: "number", Nullable: true},
			"resolved":     {Type: "boolean"},
			"layer":        {Type: "integer", Description: "Median hop distance from the anchor: 1 is the observer's neighbour, or the first repeater after the node."},
			"packets":      {Type: "integer"},
			"share":        {Type: "number"},
			"sole_packets": {Type: "integer"},
			"sole_share":   {Type: "number"},
			"sender_areas": {Type: "integer", Description: "Distinct first relays of its sole packets."},
			"dependency":   {Type: "boolean"},
			"kommune":      {Type: "object", Description: "The kommune its position is in (DAGI code and name); absent without a place.", Properties: map[string]*openAPISchema{"code": {Type: "string"}, "name": {Type: "string"}}},
		}},
		"RelayGraphEdge": &openAPISchema{Type: "object", Description: "Hop to next hop, last hop to the observer (to = anchor id), or the node to its first hop (from = anchor id).", Properties: map[string]*openAPISchema{
			"from":  {Type: "string"},
			"to":    {Type: "string"},
			"count": {Type: "integer", Description: "Observations that used it."},
		}},
		"ObserverNeighborSeriesResp": &openAPISchema{Type: "object", Description: "Every current, visible direct neighbor's SNR history (#633 M3).", Properties: map[string]*openAPISchema{
			"series": {Type: "array", Items: openAPIRef("ObserverNeighborSeries"), Description: "One entry per neighbor of the current snapshot, sorted by key; never null."},
		}},
		"ObserverNeighborSeries": &openAPISchema{Type: "object", Description: "One neighbor's SNR history.", Properties: map[string]*openAPISchema{
			"pubkey": {Type: "string", Description: "The neighbor's full public key (lower-case hex)."},
			"points": {Type: "array", Items: openAPIRef("NeighborMetricPoint"), Description: "Oldest first; empty, never null, when there is none in the window."},
		}},
		"NeighborMetricPoint": &openAPISchema{Type: "object", Description: "One /neighbors report's reading of a neighbor.", Properties: map[string]*openAPISchema{
			"timestamp":    {Type: "string", Description: "The report's RFC3339 UTC timestamp."},
			"snr":          {Type: "number", Nullable: true, Description: "SNR (dB); null when the report carried none."},
			"heardSecsAgo": {Type: "integer", Nullable: true, Description: "Seconds before the report the observer last heard the neighbor; null when unknown."},
		}},
		"ObserverNeighbor": &openAPISchema{Type: "object", Description: "One direct (zero-hop) neighbor from an observer's own /neighbors report.", Properties: map[string]*openAPISchema{
			"pubkey":         {Type: "string", Description: "The neighbor's full public key (lower-case hex)."},
			"name":           {Type: "string", Nullable: true, Description: "Node name; null when the key resolves to no known node."},
			"role":           {Type: "string", Nullable: true, Description: "Node role; null when unresolved."},
			"scopes":         {Type: "string", Nullable: true, Description: "Comma-separated region scopes; null unless the OTA scope query responded."},
			"status":         {Type: "string", Description: "The scope query's outcome as the firmware reports it: responded, timeout or send_failed."},
			"seenViaPackets": {Type: "boolean", Description: "Whether the packet-path neighbor graph also links the two."},
			"snr":            {Type: "number", Nullable: true, Description: "SNR (dB) of the neighbor in this report; null when the report carried none."},
			"heardSecsAgo":   {Type: "integer", Nullable: true, Description: "Seconds before reportedAt the observer last heard the neighbor; null when unknown (the firmware never sends 0 for unknown)."},
		}},
		"ObserverDetail": &openAPISchema{Type: "object", Description: "One packet observer/gateway, as GET /api/observers/{id} returns it. Unlike the list, its lat/lon are always null (only hasPosition says whether the observer has a position of its own); the approximate placement fields are the same. Only the position fields are spelled out here.", Properties: observerSchemaProperties(false)},
		"ObserverApproxNeighborsResponse": &openAPISchema{Type: "object", Description: "GET /api/observers/approx-neighbors (#1197).", Properties: map[string]*openAPISchema{
			"observers": {Type: "array", Items: openAPIRef("ObserverApproxNeighborSet"), Description: "One entry per requested id that is placed and served, in request order. Never null."},
		}},
		"ObserverApproxNeighborSet": &openAPISchema{Type: "object", Description: "The neighbours one approximate observer placement rests on (#1197).", Properties: map[string]*openAPISchema{
			"id":            {Type: "string", Description: "The observer id, lowercase."},
			"spreadKm":      {Type: "number", Description: "Widest distance (km, 0.1) between two of all the neighbours; 0 with one."},
			"neighborCount": {Type: "integer", Description: "How many neighbours the estimate rests on (the full list, as approxNeighborCount)."},
			"neighbors":     {Type: "array", Items: openAPIRef("ObserverApproxNeighbor"), Description: "The strongest limit neighbours, strongest first."},
		}},
		"ObserverApproxNeighbor": &openAPISchema{Type: "object", Description: "One neighbour an approximate observer placement rests on (#1197). Its position and count are public (GET /api/nodes/{pubkey}/neighbors).", Properties: map[string]*openAPISchema{
			"pubkey":     {Type: "string", Description: "The neighbour's public key."},
			"name":       {Type: "string", Description: "The neighbour's node name at the rebuild."},
			"count":      {Type: "integer", Description: "Packets heard between the observer and this neighbour (the neighbour-graph edge count), its weight in the estimate."},
			"weightPct":  {Type: "integer", Description: "Its share of the estimate's weight in whole per cent (largest remainder, so the full list sums to 100)."},
			"distanceKm": {Type: "number", Description: "Distance (km, 0.1) from the marker shown (approxLat/approxLon, the postnummer's label point), not from the raw estimate."},
			"lat":        {Type: "number", Description: "The neighbour's own public position."},
			"lon":        {Type: "number", Description: "Paired with lat."},
		}},
		"ObserverPostnummer": &openAPISchema{Type: "object", Description: "The postnummer an observer is approximately placed in (#1122). A block-sized street postcode is reported as its group (e.g. 1050 København K). Present only with positionSource.", Properties: map[string]*openAPISchema{
			"code": {Type: "string", Description: "Postnummer, e.g. \"8000\"."},
			"name": {Type: "string", Description: "Postnummer name (town), e.g. \"Aarhus C\"."},
		}},
		"PingScorePathResponse": &openAPISchema{Type: "object", Properties: map[string]*openAPISchema{
			"status":     {Type: "string", Enum: []string{"live", "archived", "unavailable", "initializing"}},
			"capturedAt": {Type: "string", Description: "UTC archive capture time, present for archived geometry."},
			"reason":     {Type: "string", Enum: []string{"raw_data_expired_before_capture", "no_coordinates", "privacy_filtered", "archive_too_large", "record_evidence_unavailable"}},
			"path":       openAPIRef("PacketPathResponse"),
		}},
		"PingScore": map[string]interface{}{
			"type":        "object",
			"description": "One ping's computed highscore-relevant stats, derived from the same getPacketPath + airtime-annotation logic behind /api/packets/{hash}/path.",
			"properties": map[string]interface{}{
				"hash":               str("The winning ping's hash; use /api/ping-scores/{hash}/path with its record slot for saved View Path evidence."),
				"sender":             str("Display name of whoever sent the ping, when resolvable from the channel message."),
				"channelHash":        str("Which channel the ping was sent on."),
				"timestamp":          str("RFC3339 timestamp the ping was first seen."),
				"stationCount":       map[string]interface{}{"type": "integer", "description": "Distinct stations that heard this ping."},
				"deepestHops":        map[string]interface{}{"type": "integer", "description": "Most relay hops any station's observation of this ping took."},
				"deepestNodePubkey":  str("Pubkey of the station behind deepestHops."),
				"deepestNodeName":    str("Name of the station behind deepestHops."),
				"farthestKm":         map[string]interface{}{"type": "number", "nullable": true, "description": "Farthest any hearing station was from whoever heard it first, in km. Omitted when no station on this ping's path has a known position."},
				"farthestNodePubkey": str("Pubkey of the station behind farthestKm."),
				"farthestNodeName":   str("Name of the station behind farthestKm."),
				"spreadSeconds":      map[string]interface{}{"type": "number", "nullable": true, "description": "How long the flood took to finish reaching every station it ever reached. Omitted when fewer than 2 stations heard it, or no station has timing data."},
				"airtimeMs":          map[string]interface{}{"type": "number", "nullable": true, "description": "Estimated LoRa Time-on-Air x distinct-relay-count for this ping's whole flood -- same estimate as /api/packets/{hash}/path's estimatedAirtimeMs."},
				"relayCount":         map[string]interface{}{"type": "integer", "description": "Distinct relay count behind airtimeMs. Present only alongside it."},
				"kmPerSecondAirtime": map[string]interface{}{"type": "number", "nullable": true, "description": "farthestKm / (airtimeMs/1000) -- geographic distance covered per second of estimated RF airtime spent relaying this ping. Only set when both farthestKm and airtimeMs (with relayCount>0) are available."},
			},
		},
		"WeeklyPingRecords": map[string]interface{}{
			"type":        "object",
			"description": "Mirrors PingScoresResponse's 5 all-time record slots, scoped to the trailing 7 days -- an achievable target that resets on its own, instead of a slot that locks in forever once someone sets a big all-time record.",
			"properties": map[string]interface{}{
				"farthestPing":      schemaRef("PingScore"),
				"mostHopsPing":      schemaRef("PingScore"),
				"widestSpreadPing":  schemaRef("PingScore"),
				"fastestSpreadPing": map[string]interface{}{"allOf": []interface{}{schemaRef("PingScore")}, "description": "Same >=2-station rule as the all-time fastestSpreadPing, applied within the 7-day window."},
				"mostEfficientPing": schemaRef("PingScore"),
			},
		},
		"PingLeaderboardEntry": map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"pubkey": str("The node/observer's pubkey."),
				"name":   str("Display name, falling back to the raw pubkey when unresolved."),
				"count":  map[string]interface{}{"type": "integer", "description": "How many distinct pings this entry earned credit for."},
			},
		},
		"PingScoresResponse": map[string]interface{}{
			"type":        "object",
			"description": "The ping-score highscore board: current records plus leaderboards, global (not scoped by region/area).",
			"properties": map[string]interface{}{
				"generatedAt":         str("RFC3339 timestamp this snapshot was computed."),
				"totalPings":          map[string]interface{}{"type": "integer", "description": "Total ping-bot-triggering messages ever seen, whether or not each one resolved to a usable score."},
				"farthestPing":        schemaRef("PingScore"),
				"mostHopsPing":        schemaRef("PingScore"),
				"widestSpreadPing":    schemaRef("PingScore"),
				"fastestSpreadPing":   map[string]interface{}{"allOf": []interface{}{schemaRef("PingScore")}, "description": "The fastest full spread among pings heard by at least 2 stations -- a lone station is trivially \"instant\" and is excluded so it can't win this record for nothing."},
				"mostEfficientPing":   schemaRef("PingScore"),
				"thisWeek":            map[string]interface{}{"allOf": []interface{}{schemaRef("WeeklyPingRecords")}, "description": "The same 5 records as above, scoped to the trailing 7 days instead of all-time. Omitted when no ping in the last 7 days resolved to a usable score."},
				"relayLeaderboard":    map[string]interface{}{"type": "array", "items": schemaRef("PingLeaderboardEntry"), "description": "Top nodes ranked by number of distinct pings they appeared as a relay hop in (deduped per ping first, so one busy ping's many branches can't over-credit a relay)."},
				"observerLeaderboard": map[string]interface{}{"type": "array", "items": schemaRef("PingLeaderboardEntry"), "description": "Top observers ranked by number of pings they were the first station to hear."},
				"senderLeaderboard":   map[string]interface{}{"type": "array", "items": schemaRef("PingLeaderboardEntry"), "description": "Top senders ranked by number of pings sent in the last 30 days (unlike the other leaderboards and records, which are all-time). Keyed by the sender display name from the channel message itself -- no resolved pubkey, so entries never carry one."},
			},
		},
		"AreaDensity": map[string]interface{}{
			"type":        "object",
			"description": "One configured area's node count, active/degraded/silent health breakdown, and role mix. Multi-membership: a node in a sub-area also counts toward its parent region.",
			"properties": map[string]interface{}{
				"areaKey":    str("The area's config key."),
				"label":      str("The area's display label."),
				"total":      map[string]interface{}{"type": "integer", "description": "Total nodes with a real GPS fix inside this area (or any of its sub-areas)."},
				"active":     map[string]interface{}{"type": "integer", "description": "Nodes heard within their role's active threshold."},
				"degraded":   map[string]interface{}{"type": "integer", "description": "Nodes heard within their role's degraded threshold but not active."},
				"silent":     map[string]interface{}{"type": "integer", "description": "Nodes not heard within either threshold."},
				"roleCounts": map[string]interface{}{"type": "object", "additionalProperties": map[string]interface{}{"type": "integer"}, "description": "Node count per role string."},
			},
		},
		"AreaBridgeNode": map[string]interface{}{
			"type":        "object",
			"description": "One node whose packet-derived neighbor_edges reach into at least one other configured area than its own -- distinct from the network-wide, area-unaware bridge_score betweenness centrality.",
			"properties": map[string]interface{}{
				"publicKey":      str("The node's pubkey."),
				"name":           str("Display name, falling back to the raw pubkey when unresolved."),
				"areaKey":        str("This node's own single most-specific area."),
				"label":          str("That area's display label."),
				"edgeCount":      map[string]interface{}{"type": "integer", "description": "Number of neighbor_edges reaching into a different area than this node's own."},
				"otherAreaCount": map[string]interface{}{"type": "integer", "description": "Number of distinct other areas reached."},
				"otherAreas":     map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "string"}, "description": "Display labels of every other area reached."},
			},
		},
		"AreaPositionGap": map[string]interface{}{
			"type":        "object",
			"description": "One configured area's position-fix coverage: nodes with a real GPS fix vs. nodes only placeable via nearestPositionedNeighbor's estimate.",
			"properties": map[string]interface{}{
				"areaKey":      str("The area's config key."),
				"label":        str("The area's display label."),
				"realFix":      map[string]interface{}{"type": "integer", "description": "Nodes in this area with an actual reported GPS position."},
				"approximated": map[string]interface{}{"type": "integer", "description": "Nodes with no GPS fix whose neighbor-centroid estimate landed in this area."},
			},
		},
		"EstimatedAreaNode": map[string]interface{}{
			"type":        "object",
			"description": "One node with no real GPS fix, plotted at its nearestPositionedNeighbor weighted-centroid estimate -- the same technique View Path's approximate markers use.",
			"properties": map[string]interface{}{
				"publicKey":        str("The node's pubkey."),
				"name":             str("Display name, falling back to the raw pubkey when unresolved."),
				"areaKey":          str("The area this estimated position falls inside."),
				"label":            str("That area's display label."),
				"lat":              map[string]interface{}{"type": "number", "description": "Estimated latitude (weighted centroid of positioned neighbors)."},
				"lon":              map[string]interface{}{"type": "number", "description": "Estimated longitude."},
				"contributorCount": map[string]interface{}{"type": "integer", "description": "How many positioned neighbors fed into the estimate."},
				"spreadKm":         map[string]interface{}{"type": "number", "description": "How spread out (km) those contributing neighbors were -- a rough confidence signal, wider spread means a less certain estimate."},
			},
		},
		"AreaAnalyticsResponse": map[string]interface{}{
			"type":        "object",
			"description": "Node density/health, cross-area bridge nodes, and position-fix coverage per configured Area. When estimatedPositions.enabled is false, returns estimatedPositionsEnabled:false and real density/bridgeNodes/unpositionedTotal only; positionGaps, estimatedNodes, and unpositionedNoNeighborFix are omitted because they were not evaluated.",
			"properties": map[string]interface{}{
				"estimatedPositionsEnabled": &openAPISchema{Type: "boolean", Description: "Present as false only when neighbor-derived position estimation is disabled by the operator."},
				"density":                   map[string]interface{}{"type": "array", "items": schemaRef("AreaDensity")},
				"bridgeNodes":               map[string]interface{}{"type": "array", "items": schemaRef("AreaBridgeNode"), "description": "Top cross-area bridge nodes, ranked by how many other areas they reach."},
				"positionGaps":              map[string]interface{}{"type": "array", "items": schemaRef("AreaPositionGap")},
				"unpositionedTotal":         map[string]interface{}{"type": "integer", "description": "Every node with no real GPS fix, regardless of area."},
				"unpositionedNoNeighborFix": map[string]interface{}{"type": "integer", "description": "The subset of unpositionedTotal that also has no positioned neighbor to estimate from -- can't be placed even approximately, so absent from every area's positionGaps.approximated."},
				"estimatedNodes":            map[string]interface{}{"type": "array", "items": schemaRef("EstimatedAreaNode"), "description": "Flat, network-wide list of every node behind positionGaps' approximated counts, with actual estimated coordinates for plotting on a map."},
			},
		},
		"SuspiciousGPSNode": map[string]interface{}{
			"type":        "object",
			"description": "One node whose self-reported lat/lon sits more than GPSSanitySuspectKm from the weighted centroid of its trusted RF-neighbor cluster.",
			"properties": map[string]interface{}{
				"publicKey":       str("The node's pubkey."),
				"name":            str("Display name, falling back to the raw pubkey when unresolved."),
				"lat":             map[string]interface{}{"type": "number", "description": "The node's own self-reported latitude."},
				"lon":             map[string]interface{}{"type": "number", "description": "The node's own self-reported longitude."},
				"clusterLat":      map[string]interface{}{"type": "number", "description": "Weighted-centroid latitude of the trusted neighbor cluster."},
				"clusterLon":      map[string]interface{}{"type": "number", "description": "Weighted-centroid longitude of the trusted neighbor cluster."},
				"distanceKm":      map[string]interface{}{"type": "number", "description": "Distance between the node's own position and its cluster centroid -- always > GPSSanitySuspectKm for a flagged node."},
				"clusterSpreadKm": map[string]interface{}{"type": "number", "description": "Max distance between any two cluster members -- a confidence signal, tighter is more trustworthy."},
				"clusterSize":     map[string]interface{}{"type": "integer", "description": "How many neighbors fed the cluster centroid."},
			},
		},
		"GPSSanityResponse": map[string]interface{}{
			"type":        "object",
			"description": "Nodes whose self-reported GPS disagrees with a trusted cluster of their own RF neighbors. When estimatedPositions.enabled is false, returns only estimatedPositionsEnabled:false; nodes, totalRealGps and evaluated are omitted, not reported as zero.",
			"properties": map[string]interface{}{
				"estimatedPositionsEnabled": &openAPISchema{Type: "boolean", Description: "Present as false only when neighbor-derived position estimation is disabled by the operator."},
				"nodes":                     map[string]interface{}{"type": "array", "items": schemaRef("SuspiciousGPSNode"), "description": "Flagged nodes, sorted worst (largest distanceKm) first."},
				"totalRealGps":              map[string]interface{}{"type": "integer", "description": "Every node with a real (non-zero) GPS fix -- the population this check ran over."},
				"evaluated":                 map[string]interface{}{"type": "integer", "description": "The subset of totalRealGps that had a trustworthy neighbor cluster to compare against."},
			},
		},
		"AllObserverNeighborsEntry": map[string]interface{}{
			"type":        "object",
			"description": "One observer's firmware-reported direct neighbor, flattened with which observer it came from.",
			"properties": map[string]interface{}{
				"observerId":     str("The reporting observer's ID."),
				"observerName":   map[string]interface{}{"type": "string", "nullable": true, "description": "Observer display name, null when unresolved."},
				"observerIata":   map[string]interface{}{"type": "string", "nullable": true, "description": "Observer's IATA region code, when set."},
				"neighborPubkey": str("The neighbor's pubkey."),
				"neighborName":   map[string]interface{}{"type": "string", "nullable": true, "description": "Neighbor display name, null when the pubkey doesn't resolve to a known node."},
				"neighborRole":   map[string]interface{}{"type": "string", "nullable": true},
				"scopes":         map[string]interface{}{"type": "string", "nullable": true, "description": "Null unless the neighbor's OTA scope query responded (status=\"responded\")."},
				"status":         str("The /neighbors report's status for this entry (e.g. \"responded\", \"timeout\")."),
				"seenViaPackets": map[string]interface{}{"type": "boolean", "description": "Cross-references the packet-path-inferred neighbor_edges graph -- false means this firmware-confirmed neighbor has never had a resolved packet path to the observer (possible coverage gap or packet loss, not necessarily a fault)."},
				"reportedAt":     str("RFC3339 timestamp of the /neighbors report this row came from."),
			},
		},
		"UnknownScopeEntry": map[string]interface{}{
			"type":        "object",
			"description": "A region-scope name seen in a reported neighbor scope list that isn't part of this deployment's configured hashRegions.",
			"properties": map[string]interface{}{
				"scope":    str("The scope name (e.g. \"#dk-storkbh\"), always #-prefixed."),
				"count":    map[string]interface{}{"type": "integer", "description": "Number of distinct neighbors (by display name, falling back to pubkey) that reported this scope."},
				"examples": map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "string"}, "description": "Up to 5 example neighbor display names/pubkeys that reported this scope."},
			},
		},
		"AllObserverNeighborsResponse": map[string]interface{}{
			"type":        "object",
			"description": "Every observer's reported direct neighbors, network-wide (Tools > Observer Neighbors). Empty (not an error) when no observer has ever sent a /neighbors report.",
			"properties": map[string]interface{}{
				"neighbors":     map[string]interface{}{"type": "array", "items": schemaRef("AllObserverNeighborsEntry")},
				"unknownScopes": map[string]interface{}{"type": "array", "items": schemaRef("UnknownScopeEntry"), "description": "Region-scope names observed in the wild that aren't part of this deployment's configured hashRegions, ranked by how many distinct neighbors reported them."},
			},
		},
		"NewNodeEntry": map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"publicKey": str("The node's full public key."),
				"name":      str("Display name, when known."),
				"role":      str("Node role (repeater/room/companion/sensor/etc), when known."),
				"lat":       map[string]interface{}{"type": "number", "nullable": true, "description": "Last known latitude, when known."},
				"lon":       map[string]interface{}{"type": "number", "nullable": true, "description": "Last known longitude, when known."},
				"firstSeen": str("RFC3339 timestamp this node was first ever seen."),
				"areas":     map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "string"}, "description": "Every configured area this node's position falls in, alphabetized. Omitted when the node has no known position or no areas are configured."},
				"foreign":   map[string]interface{}{"type": "boolean", "description": "True when this node's ADVERT GPS lay outside the configured geofilter polygon (#730, same flag the node list's \"foreign\" field uses)."},
			},
		},
		"NewNodesResponse": map[string]interface{}{
			"type":        "object",
			"description": "Most recently first-seen nodes, network-wide (Tools > New Nodes). Empty (not an error) when nothing qualifies.",
			"properties": map[string]interface{}{
				"newNodes": map[string]interface{}{"type": "array", "items": schemaRef("NewNodeEntry")},
			},
		},
		"NodeChangeEntry": map[string]interface{}{
			"type": "object",
			"properties": map[string]interface{}{
				"id":         map[string]interface{}{"type": "integer", "description": "node_changes row id."},
				"publicKey":  str("The node's full public key."),
				"name":       str("The node's CURRENT display name (resolved fresh), not a historical snapshot at the time of the change."),
				"role":       str("The node's CURRENT role (resolved fresh, same convention as name)."),
				"foreign":    map[string]interface{}{"type": "boolean", "description": "Mirrors nodes.foreign_advert for the node's CURRENT state -- same All/Domestic/Foreign vocabulary as /api/analytics/new-nodes."},
				"changeType": str("One of \"role\", \"name\", \"position\", or \"resurrected\"."),
				"oldValue":   str("For role/name: the previous raw value. For position: \"lat,lon\". For resurrected: the last_seen timestamp from inactive_nodes before the node returned."),
				"newValue":   str("For role/name: the new raw value. For position: \"lat,lon\". Empty for resurrected."),
				"detectedAt": str("RFC3339 timestamp this change was detected."),
				"distanceKm": map[string]interface{}{"type": "number", "nullable": true, "description": "Distance between old and new position. Only present when changeType is \"position\"."},
			},
		},
		"NodeChangesResponse": map[string]interface{}{
			"type":        "object",
			"description": "Recent node role/name/position changes and pruned-node returns (Tools > Node Changes). Empty (not an error) when nothing has been logged yet.",
			"properties": map[string]interface{}{
				"nodeChanges": map[string]interface{}{"type": "array", "items": schemaRef("NodeChangeEntry")},
			},
		},
	}
	schemas["ApiError"] = &openAPISchema{
		Type:        "object",
		Description: "The shared error body every /api/* error answer uses (#266): a single human-readable message. Status codes carry the machine-readable meaning, not this string.",
		Properties:  map[string]*openAPISchema{"error": {Type: "string"}},
	}
	for name, schema := range nodeAdvertRouteSchemas() {
		schemas[name] = schema
	}
	for name, schema := range nodeReplacementSchemas() {
		schemas[name] = schema
	}
	for name, schema := range nodeReachSchemas() {
		schemas[name] = schema
	}
	for name, schema := range advertIntervalAnalyticsSchemas() {
		schemas[name] = schema
	}
	for name, schema := range regionsObservedSchemas() {
		schemas[name] = schema
	}
	for name, schema := range messageHashScopeSchemas() {
		schemas[name] = schema
	}
	for name, schema := range companionSignInSchemas() {
		schemas[name] = schema
	}
	for name, schema := range momentSchemas() {
		schemas[name] = schema
	}
	for name, schema := range wireSchemas() {
		schemas[name] = schema
	}
	for name, schema := range networkDigestSchemas() {
		schemas[name] = schema
	}
	for name, schema := range propagationSchemas() {
		schemas[name] = schema
	}
	for name, schema := range automaticSendersSchemas() {
		schemas[name] = schema
	}
	for name, schema := range heardBySchemas() {
		schemas[name] = schema
	}
	for name, schema := range ownerAnalyticsSchemas() {
		schemas[name] = schema
	}
	for name, schema := range passkeySchemas() {
		schemas[name] = schema
	}
	for name, schema := range ownerTrendSchemas() {
		schemas[name] = schema
	}
	for name, schema := range myMeshSummarySchemas() {
		schemas[name] = schema
	}
	for name, schema := range prefixAPISchemas() {
		schemas[name] = schema
	}
	return schemas
}

// buildOpenAPISpec constructs an OpenAPI 3.0 spec by walking the mux router.
func buildOpenAPISpec(router *mux.Router, version string) map[string]interface{} {
	descriptions := routeDescriptions()

	// Collect routes from the router
	type routeInfo struct {
		path    string
		method  string
		authReq bool
	}
	var routes []routeInfo

	router.Walk(func(route *mux.Route, router *mux.Router, ancestors []*mux.Route) error {
		path, err := route.GetPathTemplate()
		if err != nil {
			return nil
		}
		if !strings.HasPrefix(path, "/api/") {
			return nil
		}
		// Skip the spec/docs endpoints themselves
		if path == "/api/spec" || path == "/api/docs" {
			return nil
		}
		methods, err := route.GetMethods()
		if err != nil {
			return nil
		}
		for _, m := range methods {
			routes = append(routes, routeInfo{path: path, method: m})
		}
		return nil
	})

	// Sort routes for deterministic output
	sort.Slice(routes, func(i, j int) bool {
		if routes[i].path != routes[j].path {
			return routes[i].path < routes[j].path
		}
		return routes[i].method < routes[j].method
	})

	// Build paths object
	paths := make(map[string]interface{})
	tagSet := make(map[string]bool)

	for _, ri := range routes {
		key := ri.method + " " + ri.path
		meta, hasMeta := descriptions[key]

		// Convert mux path params {name} to OpenAPI {name} (same format, convenient)
		openAPIPath := ri.path

		// Documented routes can declare a concrete 200 response schema;
		// everything else falls back to the generic object placeholder.
		respSchema := map[string]interface{}{"type": "object"}
		if hasMeta && meta.Response != nil {
			respSchema = meta.Response
		}

		responses := map[string]interface{}{
			"200": map[string]interface{}{
				"description": "Success",
				"content": map[string]interface{}{
					"application/json": map[string]interface{}{
						"schema": respSchema,
					},
				},
			},
		}
		if hasMeta {
			for _, e := range meta.Errors {
				responses[e.Status] = e.response()
			}
		}

		// Build operation
		op := map[string]interface{}{
			"summary": func() string {
				if hasMeta {
					return meta.Summary
				}
				return ri.path
			}(),
			"responses": responses,
		}

		if hasMeta {
			if meta.Description != "" {
				op["description"] = meta.Description
			}
			if meta.Tag != "" {
				op["tags"] = []string{meta.Tag}
				tagSet[meta.Tag] = true
			}
			if meta.Auth {
				op["security"] = []map[string]interface{}{
					{"ApiKeyAuth": []string{}},
				}
			}

			// Add query parameters
			if len(meta.QueryParams) > 0 {
				params := make([]interface{}, 0, len(meta.QueryParams))
				for _, qp := range meta.QueryParams {
					schema := map[string]interface{}{"type": qp.Type}
					if len(qp.Enum) > 0 {
						schema["enum"] = qp.Enum
					}
					p := map[string]interface{}{
						"name":     qp.Name,
						"in":       "query",
						"required": qp.Required,
						"schema":   schema,
					}
					if qp.Description != "" {
						p["description"] = qp.Description
					}
					params = append(params, p)
				}
				op["parameters"] = params
			}
		}

		// Extract path parameters from {name} patterns
		pathParams := extractPathParams(openAPIPath)
		if len(pathParams) > 0 {
			existing, _ := op["parameters"].([]interface{})
			for _, pp := range pathParams {
				existing = append(existing, map[string]interface{}{
					"name":     pp,
					"in":       "path",
					"required": true,
					"schema":   map[string]interface{}{"type": "string"},
				})
			}
			op["parameters"] = existing
		}

		// Add to paths
		methodLower := strings.ToLower(ri.method)
		if _, ok := paths[openAPIPath]; !ok {
			paths[openAPIPath] = make(map[string]interface{})
		}
		paths[openAPIPath].(map[string]interface{})[methodLower] = op
	}

	// Build tags array (sorted)
	tagOrder := []string{"account", "admin", "analytics", "channels", "config", "nodes", "observers", "packets"}
	tagDescriptions := map[string]string{
		"account":   "Owner accounts signed in with a companion (#1018)",
		"admin":     "Server administration and diagnostics",
		"analytics": "Network analytics and statistics",
		"channels":  "Mesh channel operations",
		"config":    "Server configuration",
		"nodes":     "Mesh node operations",
		"observers": "Packet observer/gateway operations",
		"packets":   "Packet capture and decoding",
	}
	var tags []interface{}
	for _, t := range tagOrder {
		if tagSet[t] {
			tags = append(tags, map[string]interface{}{
				"name":        t,
				"description": tagDescriptions[t],
			})
		}
	}

	spec := map[string]interface{}{
		"openapi": "3.0.3",
		"info": map[string]interface{}{
			"title":       "CoreScope API",
			"description": "MeshCore network analyzer — packet capture, node tracking, and mesh analytics. An unrecognized /api or /api/* path returns 404; a documented path called with an unsupported method returns 405 with an Allow header. Both are JSON (#233). POST /api/decode and POST /api/packets/observations cap their request body in bytes before parsing it and answer 413 with the ApiError body when it is over the cap (#334); the other body-taking endpoints bound their body on the JSON decoder instead, which is weaker and reports an over-cap body as 400 — docs/api-spec.md lists every cap, how it is enforced, and its status. HEAD is served on every GET path.",
			"version":     version,
			"license": map[string]interface{}{
				"name": "MIT",
			},
		},
		"paths": paths,
		"tags":  tags,
		"components": map[string]interface{}{
			"securitySchemes": map[string]interface{}{
				"ApiKeyAuth": map[string]interface{}{
					"type": "apiKey",
					"in":   "header",
					"name": "X-API-Key",
				},
			},
			"schemas": componentSchemas(),
		},
	}

	return spec
}

// extractPathParams returns parameter names from a mux-style path like /api/nodes/{pubkey}.
func extractPathParams(path string) []string {
	var params []string
	for {
		start := strings.Index(path, "{")
		if start == -1 {
			break
		}
		end := strings.Index(path[start:], "}")
		if end == -1 {
			break
		}
		params = append(params, path[start+1:start+end])
		path = path[start+end+1:]
	}
	return params
}

// handleOpenAPISpec serves the OpenAPI 3.0 spec as JSON.
// The router is injected via RegisterRoutes storing it on the Server.
func (s *Server) handleOpenAPISpec(w http.ResponseWriter, r *http.Request) {
	spec := buildOpenAPISpec(s.router, s.version)

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	if err := enc.Encode(spec); err != nil {
		http.Error(w, fmt.Sprintf("failed to encode spec: %v", err), http.StatusInternalServerError)
	}
}

// handleSwaggerUI serves a minimal Swagger UI page.
func (s *Server) handleSwaggerUI(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	fmt.Fprint(w, swaggerUIHTML)
}

// swaggerUIHTML pins swagger-ui-dist to an exact version and verifies it with
// Subresource Integrity. #442 additionally vendors the bytes into
// public/vendor/swagger-ui-dist/<version>/ (see tools/browser-deps-manifest.json
// and tools/fetch-browser-deps.sh) and serves them from there, so the browser
// makes no third-party request at all. The integrity attribute stays: it is
// cheap insurance against the file changing underneath the pin on disk. The
// digests are sha384 over the exact bytes of that version; openapi_sri_test.go
// holds the reviewed values and docs/browser-dependencies.md records how to
// recompute them when the pin moves.
const swaggerUIHTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>CoreScope API — Swagger UI</title>
  <link rel="stylesheet" href="/vendor/swagger-ui-dist/5.33.2/swagger-ui.css"
    integrity="sha384-Ov4/wv3j2bmct8cDc5X4ngJZohVPzEmc6uDPH8WeljUxO5vtoykvMEfbu9Vh6RaW"
    crossorigin="anonymous">
  <style>
    html { box-sizing: border-box; overflow-y: scroll; }
    *, *:before, *:after { box-sizing: inherit; }
    body { margin: 0; background: #fafafa; }
    .topbar { display: none; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="/vendor/swagger-ui-dist/5.33.2/swagger-ui-bundle.js"
    integrity="sha384-gNnUp++d7WqR9OKX4OMoUmV2w0JxEs1uu6NPXgcynGClIX5DOu6ol4Lp+lINyZcJ"
    crossorigin="anonymous"></script>
  <script>
    SwaggerUIBundle({
      url: '/api/spec',
      dom_id: '#swagger-ui',
      deepLinking: true,
      presets: [
        SwaggerUIBundle.presets.apis,
        SwaggerUIBundle.SwaggerUIStandalonePreset
      ],
      layout: 'BaseLayout'
    });
  </script>
</body>
</html>`

// observerSchemaProperties is the position part of the Observer (list) and
// ObserverDetail schemas: the #1122 approximate placement, and lat/lon,
// which only the list fills (the detail always returns them as null).
func observerSchemaProperties(withLatLon bool) map[string]*openAPISchema {
	p := map[string]*openAPISchema{
		"id":                  {Type: "string", Description: "Observer id (its mesh public key for most observers)."},
		"positionSource":      {Type: "string", Enum: []string{"postnummer"}, Description: "Present only for an approximate placement (#1122): the observer has no position of its own (an IATA code does not prevent it: a region code is far too coarse to be a position, #1122 M3), its own identity is not hidden (blacklisted or a hidden-name prefix), and a weighted centroid of its positioned neighbours (hidden neighbours left out, 30 km geo-sanity filter) lies in a Danish postnummer, or within 10 km of one. Absent otherwise. Turned off by estimatedPositions.observers=false; when that key is missing it follows estimatedPositions.enabled, and it does not depend on it when set (#1122: {enabled: false, observers: true} places observers only)."},
		"approxPostnummer":    openAPIRef("ObserverPostnummer"),
		"approxNeighborCount": {Type: "integer", Description: "How many positioned neighbours the estimate rests on (1 or more). Present only with positionSource."},
		"approxLat":           {Type: "number", Description: "The postnummer's label point (a point inside the code, not the estimate itself), rounded to 5 decimals, for drawing an approximate marker. Present only with positionSource. Not a position fix: distance and coverage features ignore it."},
		"approxLon":           {Type: "number", Description: "Paired with approxLat."},
		"postnummer":          {Type: "object", Description: "Present only with hasPosition (#1221): the Danish postnummer the observer's own GPS position is in ({code, name}; a block-sized street postcode as its group), or, for a position in a kommune but outside every postnummer, the nearest one; within 250 m of a kommune (a pier or a harbour; not on foreign land, #1504), the postnummer the DAGI filter lists a node there in: the nearest within 250 m that has land in that kommune, else none. Absent for any other position (at sea, Germany, Sweden, also just across the land border), for an observer whose identity is hidden (blacklisted or a hidden-name prefix), and when DAGI is off (dagi.enabled=false). The same postnummer layer as approxPostnummer, but of the real position, never of an estimate, and without its 10 km snap. Computed when the default list is cached (30 s); the detail reads that entry.", Properties: map[string]*openAPISchema{"code": {Type: "string", Description: "The postnummer (a street postcode group's key)."}, "name": {Type: "string", Description: "The town."}}},
		"role":                {Type: "string", Nullable: true, Enum: []string{"exitnode"}, Description: "#1247: \"exitnode\" for an observer that bridges the mesh to the internet, else null. Always sent. A label only: it grants no access and does not change how packets are trusted."},
		"role_source":         {Type: "string", Nullable: true, Enum: []string{"device", "rule"}, Description: "#1247: where role came from. \"device\": the observer sent role in its /status JSON; it wins over every rule, also when it withdrew the role with an empty string (role is then null), and a value other than exitnode is served as null. \"rule\": it never sent the key and its firmware or client_version starts with a firmwarePrefix of observerRoleRules (default meshmaster-agent; case-insensitive; as sent or after one leading meshcore/). Null otherwise. Always sent."},
		"hasPosition":         {Type: "boolean", Description: "True when the observer's own node holds a real position (#1182): set by its own adverts, not 0,0 (the firmware default for set lat/set lon), NaN or out of range. Always sent. An approximate placement (positionSource) never sets it; an IATA code does not either (a region, not a position)."},
	}
	if withLatLon {
		p["neighbors_count"] = &openAPISchema{Type: "integer", Description: "Neighbors listed in the observer's latest /neighbors report, hidden identities (#1023) not counted (#633). Absent when the observer never reported."}
		p["neighbors_total"] = &openAPISchema{Type: "integer", Description: "The report's own total_neighbors (the firmware lists at most 20) minus the hidden listed entries (#633). Present only when above neighbors_count."}
		p["lat"] = &openAPISchema{Type: "number", Nullable: true, Description: "The observer's own node position, null when it has none. Never the approximate placement."}
		p["lon"] = &openAPISchema{Type: "number", Nullable: true, Description: "Paired with lat."}
	} else {
		p["lat"] = &openAPISchema{Type: "number", Nullable: true, Description: "Always null here: the detail never returns a position, neither the observer's own nor the approximate placement. GET /api/observers carries the own position."}
		p["lon"] = &openAPISchema{Type: "number", Nullable: true, Description: "Always null here, as lat."}
		// #1197: the detail only, never the list.
		p["approxNeighbors"] = &openAPISchema{Type: "array", Items: openAPIRef("ObserverApproxNeighbor"), Description: "Present only with positionSource: every neighbour the placement rests on, strongest first (#1197; as GET /api/observers/approx-neighbors). Absent, with approxNeighborCount still set, when a neighbour has become hidden since the last rebuild: the whole list is withheld until the next one. Not on GET /api/observers."}
		p["approxSpreadKm"] = &openAPISchema{Type: "number", Description: "Present with approxNeighbors: the widest distance (km, 0.1) between two of the neighbours, 0 with one."}
	}
	return p
}

// nodePlaceOpenAPISchema is the node detail's place (#740 M1).
var nodePlaceOpenAPISchema = &openAPISchema{Type: "object", Description: "#740 M1, node detail only (not the node list): the Danish postnummer and kommune of the node's own lat/lon, from the per-node DAGI membership cache; the page shows \"8600 Silkeborg · Silkeborg Kommune\". It follows the DAGI filter's membership: the node is listed by ?kommune=<kommune.code> and, when postnummer is given, by ?postnr=<postnummer.code>. Absent with no position, 0/0 or an invalid one, in no kommune (abroad, also just across the land border, or at sea more than 250 m off the coast; a harbour or pier up to 250 m off the coast is in the nearest kommune and in the nearest postnummer within 250 m that has land in that kommune, else in none, #1504, and the filters list it there), when both lat and lon have at most one decimal, for a position only estimated from neighbours, with DAGI off, and while the cache is not built yet or predates the node's current position.", Properties: map[string]*openAPISchema{
	"postnummer": {Type: "object", Description: "The postnummer as the DAGI filter keys it (a street postcode's group key and name), the value #/nodes?postnr= takes. Absent for a position in a kommune but in no postnummer.", Properties: map[string]*openAPISchema{"code": {Type: "string"}, "name": {Type: "string"}}},
	"kommune":    {Type: "object", Description: "The kommune (DAGI kommunekode and name, e.g. 0740 Silkeborg). Always present in place.", Properties: map[string]*openAPISchema{"code": {Type: "string"}, "name": {Type: "string"}}},
}}
