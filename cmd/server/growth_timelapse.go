package main

// #1038 M6 — the network-growth timelapse: GET
// /api/analytics/growth/timelapse.gif (internal/timelapse), the map time
// machine (M5) as an animated GIF for a Facebook post or a newsletter: a
// 1080×1080 frame per week or month from the first first-heard node to
// today, the outline of Denmark or of the scope's area, a dot per node
// active in the step in its role colour, the nodes first heard in it larger
// and brighter, the step and "N active · M new" in the header, the site
// name and "first heard by MeshView" in the footer. 150 ms per frame, the
// last held for 3 s, looping.
//
// Properties, each pinned by growth_timelapse_1038_test.go:
//   - Off unless share.growth.enabled (the growth card's switch): then 404.
//   - Query keys: scope (all, region:<regionskode> or area:<kommunekode>,
//     the Growth tab's, parseGrowthScope), step (day, week or month),
//     foreign (1: draw foreign nodes too), and since #1460 role (node types,
//     the Growth tab's role list: repeater, companion, room, sensor) and
//     range (30d, 90d, 1y or all, the Growth tab's), each read only when
//     given once. Unknown or crafted values fall back to the defaults (the
//     whole network, week, foreign off, every node type, the whole
//     history); unknown keys are ignored. The values are normalised (the
//     node types in a fixed order, duplicates and observers dropped, all
//     four no filter), so one picture has one cache key and one file name.
//     Nothing from the request is echoed: the download name is built from
//     the parsed values. foreign
//     counts only for the whole network: a scope keeps the nodes inside its
//     Danish area, never foreign, so with a scope foreign=1 is the same GIF
//     and is read as off (one cache entry, one flight, one file name; PR
//     #1442 review F4).
//   - The nodes are the time machine's (node_timeline.go,
//     nodeTimelineEntries): nodes ∪ inactive_nodes, hidden identities and
//     nodes without a position left out, foreign by the shared
//     dagi.IsForeign rule. A scope keeps the nodes the growth series place
//     in it (idx.locate, memberKey) and draws its own outline; the whole
//     network draws every DAGI region (Denmark's bounding box without DAGI).
//     A node whose stored dates the GIF cannot draw (before 1970 or after
//     timelapse.MaxDay) is left out rather than failing the render. With a
//     node-type filter only those types are drawn and counted (a node of no
//     known role is left out then); the header names the choice.
//   - Milestones (#1460): the validated growth.events list (growth_events.go,
//     read once: the server never reloads its config), by UTC day, label
//     only, never the link. Their dates and labels are part of the cache
//     key (timelapseEventsKey).
//   - Read-only (#1283): two reads of the node tables per render, no write.
//   - Cost (AGENTS.md rule 0): a render reads the two node tables (a few
//     thousand rows, as the time machine) and draws O(n + frames) frames
//     (internal/timelapse's file comment). It is cached per (scope, step,
//     foreign, node types, range, milestones, UTC day, visibility), at most
//     timelapseCacheEntries GIFs and timelapseCacheBytes, so
//     a share link is rendered once a day; a blacklist, hidden-prefix or
//     hidden-advert change is a new key. A miss is charged to the share
//     cards' per-IP limiter and drawn in the GIF's own render slot
//     (timelapseRenderSlots, a dhm.Admission apart from the cards': a miss
//     costs many times a card, and must never leave the cards without a
//     slot) through a singleflight that runs on when its caller leaves, so
//     the work is cached. timelapseRenderTimeout ends the read and the
//     render (the renderer checks before each frame) and frees the slot;
//     the slot taken or a render out of time is a 503 with the charge
//     refunded. One render at a time bounds the memory a render holds. A
//     GIF over timelapse.MaxBytes is a 500 in plain text, never a cut-off
//     file, and is not cached (#1460). The worst case the plan names, 104
//     day frames of 3,000 nodes with foreign on, is about 0.8 MB.
//
// Customizer later (AGENTS.md rule 8): none for now. The frame delay and
// the step stay fixed (#1038 M6 plan); the colours are the theme's.

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"log"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/channelregistry/netgrowth"
	"github.com/meshcore-analyzer/dhm"
	"github.com/meshcore-analyzer/timelapse"
)

const (
	// timelapseCacheEntries bounds the cache (LRU): a few scopes and both
	// steps of one day.
	timelapseCacheEntries = 16
	// timelapseCacheBytes holds half the entries at the size budget; a
	// typical GIF is well under it (timelapse.MaxBytes).
	timelapseCacheBytes = timelapseCacheEntries / 2 * timelapse.MaxBytes
	// The key holds the UTC day, so a day is the longest an entry can be
	// right; the TTL lets yesterday's entries go.
	timelapseCacheTTL = 24 * time.Hour
	// timelapseCacheControl is the share cards': a browser or proxy keeps a
	// GIF no longer than a card, so a node hidden since leaves both together.
	timelapseCacheControl = growthCardCacheControl
	// timelapseRenderSlots is the GIF's own render slots, apart from the
	// share cards' (PR #1442 review F1): one GIF render at a time.
	timelapseRenderSlots = 1
)

// timelapseRenderTimeout bounds a render that runs on after its caller
// left (about a second at 3,000 nodes on a slow VM); a var for tests.
var timelapseRenderTimeout = 60 * time.Second

// growthTimelapse is the timelapse's state, part of the growth cards'
// (initGrowthCards): the same switch, site and limiter, its own render slot.
type growthTimelapse struct {
	pal    timelapse.Palette
	cache  *dhm.Cache[timelapseKey]
	flight dhm.Flight[[]byte]
	admit  *dhm.Admission
	render func(context.Context, timelapse.Input, timelapse.Options) ([]byte, error)
	// milestones and eventsKey are growth.events', read once (#1460).
	milestones []timelapse.Milestone
	eventsKey  uint64
}

// timelapseKey is one GIF's identity: what it shows and on which UTC day,
// under which visibility.
type timelapseKey struct {
	Scope    string
	Step     timelapse.Step
	Foreign  bool
	Roles    uint8  // timelapseRequest.roles
	Range    int    // days, 0 the whole history
	Events   uint64 // timelapseEventsKey of the milestones
	Day      int
	Vis      visibilityGen
	KeyEpoch uint64
}

func (k timelapseKey) String() string {
	return fmt.Sprintf("%s|%d|%t|%d|%d|%x|%d|%d|%d|%d", k.Scope, k.Step, k.Foreign, k.Roles, k.Range, k.Events, k.Day, k.Vis.blacklist, k.Vis.hiddenPrefixes, k.KeyEpoch)
}

// timelapseEventsKey is the milestones' part of the cache key: their dates
// and labels, what the GIF draws (not their links, which it never does).
func timelapseEventsKey(events []GrowthEvent) uint64 {
	h := fnv.New64a()
	for _, e := range events {
		h.Write([]byte(e.Date))
		h.Write([]byte{0})
		h.Write([]byte(e.Label))
		h.Write([]byte{0})
	}
	return h.Sum64()
}

// timelapseMilestones is the validated growth.events list (readGrowthConfig:
// dates are calendar days, labels checked) as the GIF's milestones.
func timelapseMilestones(events []GrowthEvent) []timelapse.Milestone {
	var out []timelapse.Milestone
	for _, e := range events {
		d, err := time.Parse(time.DateOnly, e.Date)
		if err != nil {
			continue
		}
		out = append(out, timelapse.Milestone{Day: timelineDay(d), Label: e.Label})
	}
	return out
}

// newGrowthTimelapse is the timelapse's state for the card look: the area
// card's palette keys and the role colours (nodeColors), read once like
// the cards' palettes.
func (s *Server) newGrowthTimelapse(look cardSettings) *growthTimelapse {
	theme := LoadTheme(".")
	light, dark := cardThemeSections(s.cfg, theme)
	roles := map[string]string{}
	putStrings(roles, s.cfg.NodeColors)
	putStrings(roles, theme.NodeColors)
	pal, bad := timelapse.ResolveTheme(light, dark, roles, look.dark)
	for _, k := range bad {
		log.Printf("[share] growth timelapse: theme colour %q is not a colour the GIF can read; using the default", k)
	}
	return &growthTimelapse{
		pal:        pal,
		cache:      dhm.NewCache[timelapseKey](timelapseCacheEntries, timelapseCacheBytes, timelapseCacheTTL),
		admit:      dhm.NewAdmission(timelapseRenderSlots),
		render:     timelapse.Render,
		milestones: timelapseMilestones(s.cfg.Growth.Events),
		eventsKey:  timelapseEventsKey(s.cfg.Growth.Events),
	}
}

// timelapseRequest is one parsed request.
type timelapseRequest struct {
	kind, id  string // netgrowth scope kind and DAGI code ("" for all)
	step      timelapse.Step
	foreign   bool
	roles     uint8 // bit i: timelapse.NodeRoles[i]; 0 is every role
	rangeDays int   // 30, 90 or 365; 0 is the whole history
}

// timelapseRanges are the Growth tab's ranges (analytics-growth.js RANGES),
// "all" being the default.
var timelapseRanges = map[string]int{"30d": 30, "90d": 90, "1y": 365}

// timelapseAllRoles is every node type: no filter, stored as 0.
const timelapseAllRoles = 1<<4 - 1

// parseTimelapseRoles reads a role list ("repeater,room"): the node types
// it names, in any order and with repeats; anything else, observers
// included (no node type), is dropped. None or all four is 0, no filter.
func parseTimelapseRoles(v string) uint8 {
	var m uint8
	for _, p := range strings.Split(v, ",") {
		for i, r := range timelapse.NodeRoles {
			if p == r {
				m |= 1 << i
			}
		}
	}
	if m == timelapseAllRoles {
		return 0
	}
	return m
}

// roleNames is the node types of the filter in the fixed order, nil for
// every type.
func (q timelapseRequest) roleNames() []string {
	var out []string
	for i, r := range timelapse.NodeRoles {
		if q.roles&(1<<i) != 0 {
			out = append(out, r)
		}
	}
	return out
}

// keeps reports whether the filter draws a node of netgrowth role r ("" for
// no known role: drawn only without a filter).
func (q timelapseRequest) keeps(r string) bool {
	if q.roles == 0 {
		return true
	}
	for i, name := range timelapse.NodeRoles {
		if r == name {
			return q.roles&(1<<i) != 0
		}
	}
	return false
}

// scopeParam is the scope as a query value, "" for every node.
func (q timelapseRequest) scopeParam() string {
	if q.kind == netgrowth.ScopeAll {
		return ""
	}
	return q.kind + ":" + q.id
}

// fileName is the download's name, from parsed values only.
func (q timelapseRequest) fileName() string {
	n := "network-growth"
	if q.kind != netgrowth.ScopeAll {
		n += "-" + q.kind + "-" + q.id
	}
	for _, r := range q.roleNames() {
		n += "-" + r
	}
	for name, days := range timelapseRanges {
		if days == q.rangeDays {
			n += "-" + name
		}
	}
	switch q.step {
	case timelapse.Month:
		n += "-month"
	case timelapse.Day:
		n += "-day"
	default:
		n += "-week"
	}
	if q.foreign {
		n += "-foreign"
	}
	return n + ".gif"
}

// parseTimelapseRequest reads the query; anything it does not recognise
// is the default (the plan: crafted values fall back).
func parseTimelapseRequest(q url.Values, idx *dagiIndex) timelapseRequest {
	req := timelapseRequest{kind: netgrowth.ScopeAll, step: timelapse.Week}
	one := func(k string) string {
		if vs := q[k]; len(vs) == 1 && len(vs[0]) <= 64 {
			return vs[0]
		}
		return ""
	}
	if kind, id, err := parseGrowthScope(one("scope"), idx); err == nil {
		req.kind, req.id = kind, id
	}
	switch one("step") {
	case "month":
		req.step = timelapse.Month
	case "day":
		req.step = timelapse.Day
	}
	req.roles = parseTimelapseRoles(one("role"))
	req.rangeDays = timelapseRanges[one("range")]
	// A scope's nodes are inside a Danish area, so never foreign: with a
	// scope, foreign=1 is the same GIF and the same request.
	req.foreign = one("foreign") == "1" && req.kind == netgrowth.ScopeAll
	return req
}

// timelapseLand is the outline the GIF draws: the scope's DAGI feature,
// or every region for the whole network; nil without DAGI.
func timelapseLand(idx *dagiIndex, req timelapseRequest) []areacard.Ring {
	if idx == nil {
		return nil
	}
	switch req.kind {
	case netgrowth.ScopeRegion, netgrowth.ScopeArea:
		li := &idx.layers[timelapseLayer(req.kind)]
		return dagiCardRings(li.features[li.byCode[req.id]].rings)
	}
	var out []areacard.Ring
	for i := range idx.layers[DagiRegion].features {
		out = append(out, dagiCardRings(idx.layers[DagiRegion].features[i].rings)...)
	}
	return out
}

// timelapseLayer is the DAGI layer of a scope kind (parseGrowthScope's).
func timelapseLayer(kind string) DagiLayer {
	if kind == netgrowth.ScopeRegion {
		return DagiRegion
	}
	return DagiKommune
}

// timelapseInput reads the time machine's nodes and keeps the request's:
// in its scope, foreign only when asked for.
func (s *Server) timelapseInput(ctx context.Context, idx *dagiIndex, req timelapseRequest, now time.Time) (timelapse.Input, error) {
	current, inactive, err := s.readNodeTimelineTables(ctx)
	if err != nil {
		return timelapse.Input{}, err
	}
	entries := s.nodeTimelineEntries(current, inactive)
	in := timelapse.Input{
		Scope: growthScopeName(idx, req.kind, req.id),
		Step:  req.step,
		Today: timelineDay(now),
		Land:  timelapseLand(idx, req),
		Nodes: make([]timelapse.Node, 0, len(entries)),
		Roles: req.roleNames(),
		Range: req.rangeDays,
	}
	for i := range entries {
		e := &entries[i]
		if e.Foreign && !req.foreign || !req.keeps(netgrowth.Role(e.Role)) {
			continue
		}
		// A stored date the GIF cannot draw (a zero-time first_seen is a day
		// before 1970) leaves the node out; the renderer would refuse the
		// whole input, and every GIF the node is in would fail.
		if e.First < 0 || e.Last > timelapse.MaxDay {
			continue
		}
		if req.kind != netgrowth.ScopeAll {
			// parseGrowthScope accepted the code, so idx is not nil.
			if key, ok := idx.memberKey(idx.locate(e.Lat, e.Lon), timelapseLayer(req.kind)); !ok || key != req.id {
				continue
			}
		}
		in.Nodes = append(in.Nodes, timelapse.Node{
			Pos:   areacard.Point{Lon: int32(math.Round(e.Lon * areacard.Q)), Lat: int32(math.Round(e.Lat * areacard.Q))},
			Role:  netgrowth.Role(e.Role),
			First: e.First,
			Last:  e.Last,
		})
	}
	return in, nil
}

// handleGrowthTimelapse is GET /api/analytics/growth/timelapse.gif.
func (s *Server) handleGrowthTimelapse(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	c := s.growthCards
	if c == nil || c.timelapse == nil {
		refuseCard(w, http.StatusNotFound, "not found")
		return
	}
	t := c.timelapse
	idx := s.dagiIndex()
	req := parseTimelapseRequest(r.URL.Query(), idx)
	now := growthNow()
	key := timelapseKey{Scope: req.scopeParam(), Step: req.step, Foreign: req.foreign, Roles: req.roles, Range: req.rangeDays,
		Events: t.eventsKey, Day: timelineDay(now), Vis: currentVisibilityGen(s.cfg), KeyEpoch: s.hiddenKeyEpoch()}
	if b, ok := t.cache.Get(key, c.now()); ok {
		writeTimelapse(w, b, "hit", req)
		return
	}
	if ok, retry := c.limiter.allow(r); !ok {
		markCardRefused(w)
		writeRateLimited(w, retry)
		return
	}
	// The work runs on the flight's context, which only its timeout ends (a
	// held call outlives its callers): the read and the render stop there
	// and give the GIF's render slot back (never the cards': review F1). The worker logs its own failure, so a
	// render that fails after every caller left is logged too.
	b, _, err := t.flight.DoAdmittedHeld(r.Context(), key.String(), timelapseRenderTimeout, t.admit, func(ctx context.Context) ([]byte, error) {
		out, err := s.renderTimelapse(ctx, t, idx, req, now, c.site)
		if err != nil {
			log.Printf("[share] growth timelapse: %v", err)
			return nil, err
		}
		t.cache.Put(key, out, c.now())
		return out, nil
	})
	switch {
	case err == nil:
		writeTimelapse(w, b, "miss", req)
	case r.Context().Err() != nil:
	case isTerrainBusy(err), errors.Is(err, context.DeadlineExceeded):
		// The GIF's slot taken, or a render that ran out of time: busy, not
		// broken.
		c.limiter.refund(r)
		setRetryAfter(w, terrainBusyRetry)
		refuseCard(w, http.StatusServiceUnavailable, "card renders busy")
	case errors.Is(err, timelapse.ErrTooBig):
		// Over the size budget (#1460): a clean refusal, not a cut-off GIF;
		// nothing was cached.
		refuseCard(w, http.StatusInternalServerError, "timelapse over its size budget")
	default:
		refuseCard(w, http.StatusInternalServerError, "internal error")
	}
}

// renderTimelapse reads the nodes and draws the GIF of req, both on ctx.
func (s *Server) renderTimelapse(ctx context.Context, t *growthTimelapse, idx *dagiIndex, req timelapseRequest, now time.Time, site string) ([]byte, error) {
	in, err := s.timelapseInput(ctx, idx, req, now)
	if err != nil {
		return nil, err
	}
	in.Milestones = t.milestones
	return t.render(ctx, in, timelapse.Options{Palette: &t.pal, Site: site})
}

// writeTimelapse writes a GIF; X-CoreScope-Card says hit or miss, as the
// cards' header does.
func writeTimelapse(w http.ResponseWriter, b []byte, state string, req timelapseRequest) {
	h := w.Header()
	h.Set("Content-Type", "image/gif")
	h.Set("Content-Disposition", `inline; filename="`+req.fileName()+`"`)
	h.Set("Content-Length", fmt.Sprint(len(b)))
	h.Set("X-CoreScope-Card", state)
	h.Set("Cache-Control", timelapseCacheControl)
	w.Write(b)
}
