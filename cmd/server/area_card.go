package main

// #1030 M2 — the DAGI area share card: GET /api/dagi/{layer}/{code}/card.png
// (internal/areacard), the og:image of /p?kommune=, /p?landsdel=,
// /p?dkregion= and (M4) /p?postnr= (area_share.go). A street-postcode
// group's card draws every member, under the group's filter key.
//
// Properties, each pinned by area_card_test.go:
//   - Off unless share.areas.enabled and DAGI loads: then the card route is
//     404 and /p is M1's plain document.
//   - The route is the layer by its asset name (kommune, landsdel, region,
//     postnummer),
//     the code (1-8 digits) and v only, at most once and 64 bytes, which is
//     accepted and ignored. Grammar errors are 400; an unknown code and an
//     unknown layer are 404. Nothing from
//     the request is echoed.
//   - The card draws the area from the in-memory DAGI asset over Danish
//     land (the five DAGI regions) and the neighbouring land
//     (internal/areacard's embedded Natural Earth asset, public domain), a
//     Denmark locator inset, and the DAGI credit in the footer.
//   - Counts come from the published #1002 area snapshot through
//     publishedDagiAreaStats: one atomic load and one slot read. It never
//     starts a pass (a crawler must not be able to trigger one) and serves
//     nothing from a snapshot older than the current blacklist or
//     hidden-prefix generation; without a usable snapshot the counts are
//     dropped (the node card's rule), never drawn as zeros. Hidden
//     identities are in no count: the pass leaves them out.
//   - v is a content hash of everything the card draws: the renderer
//     version, palette, site, basemap, area, name, kind, credit and every
//     count. The card cache is keyed by it, so changed counts are a new URL
//     (Facebook caches images by URL) and never a stale cache hit.
//   - No DB, no packet-store lock, no upstream call: the page and the card
//     read the DAGI index, the published snapshot and the cache. A miss is
//     charged to the shared per-IP limiter and drawn in the shared render
//     slots (dhm.Admission) through a singleflight; slots full is a 503
//     with the charge refunded. The universe is bounded: 99 + 11 + 5 + 605
//     cards (605 postnummer filter keys) per change of counts.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/dhm"
)

const (
	// areaCardRendererVersion is part of every v: bump it when the area
	// card draws differently, so no crawler keeps a stale card.
	areaCardRendererVersion = "1030m2.1"
	// areaCardCacheEntries bounds the card cache (as the node card's);
	// a region card is up to ~140 KiB, so the byte bound per entry is
	// areacard's size bound (192 KiB), not cardBytesPerEntry.
	areaCardCacheEntries  = 64
	areaCardBytesPerEntry = 192 << 10
	// Counts move with the analytics cycle; the TTL and Cache-Control are
	// the node card's.
	areaCardCacheTTL     = 10 * time.Minute
	areaCardCacheControl = "public, max-age=600"
)

// areaCards is the area card's state, built by initAreaCards.
type areaCards struct {
	look  cardSettings // map.dhm.profile.card, published as share.card
	pal   areacard.Palette
	palFP string
	site  string // set by registerShareRoutes, before the server serves

	cache   *dhm.Cache[areaCardKey]
	flight  dhm.Flight[[]byte]
	admit   *dhm.Admission
	limiter *ipRateLimiter
	render  func(areacard.AreaCardInput, areacard.Options) ([]byte, error)
	now     func() time.Time

	// The basemap is built from the DAGI index on first use (the index
	// itself loads lazily); baseFP is its fingerprint, for v.
	baseOnce sync.Once
	base     *areacard.Basemap
	baseFP   string
}

// areaCardKey is a card's identity: the area and what the card shows.
type areaCardKey struct {
	Layer DagiLayer
	Code  string
	V     string
}

func (k areaCardKey) String() string { return k.Layer.String() + "|" + k.Code + "|" + k.V }

// initAreaCards sets s.areaCards from the config: nil unless
// share.areas.enabled. The per-IP limiter and the render slots are the
// other cards' (sharedCardBudget); call it again after replacing those.
func (s *Server) initAreaCards() {
	s.areaCards = nil
	if s.cfg == nil || !s.cfg.Share.Areas.Enabled {
		return
	}
	set := s.cardSettingsFor()
	c := &areaCards{
		look:   set.card,
		cache:  dhm.NewCache[areaCardKey](areaCardCacheEntries, areaCardCacheEntries*areaCardBytesPerEntry, areaCardCacheTTL),
		render: areacard.Render,
		now:    time.Now,
	}
	c.limiter, c.admit = s.sharedCardBudget(set)
	c.pal, c.palFP = s.areaCardPalette(set.card, "area card")
	s.areaCards = c
}

// cardSettingsFor is the card look and budget settings every share card
// reads: the terrain profiler's when it exists, else map.dhm.profile's.
func (s *Server) cardSettingsFor() terrainSettings {
	if s.terrain != nil {
		return s.terrain.set
	}
	return resolveTerrainSettings(s.cfg.DHM.Profile, log.Printf)
}

// sharedCardBudget is the per-IP limiter and the render slots of the cards
// built before: the terrain card's, else the node, packet or area card's,
// so every card type draws from one budget; a new pair only for the first.
func (s *Server) sharedCardBudget(set terrainSettings) (*ipRateLimiter, *dhm.Admission) {
	switch {
	case s.terrain != nil && s.terrain.card != nil:
		return s.terrain.limiter, s.terrain.card.admit
	case s.nodeCards != nil:
		return s.nodeCards.limiter, s.nodeCards.admit
	case s.packetCards != nil:
		return s.packetCards.limiter, s.packetCards.admit
	case s.areaCards != nil:
		return s.areaCards.limiter, s.areaCards.admit
	case s.growthCards != nil:
		return s.growthCards.limiter, s.growthCards.admit
	}
	return newIPRateLimiter("share", "map.dhm.profile.rateLimitPerMin", set.rateLimitPerMin, parseCIDRListQuiet(s.cfg.WSTrustedProxies()), log.Printf),
		dhm.NewAdmission(cardRenderSlots())
}

// areaCardPalette is the area card's palette (the growth card's too,
// #1038 M4) from theme.json and the card look, read once like the other
// cards' palettes and the og: tags, and its fingerprint for v. who names
// the card in the log line of a colour it cannot read.
func (s *Server) areaCardPalette(look cardSettings, who string) (areacard.Palette, string) {
	light, dark := cardThemeSections(s.cfg, LoadTheme("."))
	pal, bad := areacard.ResolveTheme(light, dark, look.dark)
	for _, k := range bad {
		log.Printf("[share] %s: theme colour %q is not a colour the card can read; using the default", who, k)
	}
	sum := sha256.Sum256([]byte(fmt.Sprintf("%+v", pal)))
	return pal, hex.EncodeToString(sum[:8])
}

// basemap is the land behind the cards, built once from idx's regions.
// nil (the card draws the sea only) if it cannot be built.
func (c *areaCards) basemap(idx *dagiIndex) *areacard.Basemap {
	c.baseOnce.Do(func() {
		var dk []areacard.Ring
		for i := range idx.layers[DagiRegion].features {
			dk = append(dk, dagiCardRings(idx.layers[DagiRegion].features[i].rings)...)
		}
		b, err := areacard.NewBasemap(dk)
		if err != nil {
			log.Printf("[share] area card: no basemap: %v", err)
			c.baseFP = "none"
			return
		}
		c.base, c.baseFP = b, b.Fingerprint()
	})
	return c.base
}

// dagiCardRings turns the asset's rings ([lon0, lat0, dlon, dlat, ...] in
// quantum degrees, 1e-5) into the card's Q-unit rings.
func dagiCardRings(rings [][]int64) []areacard.Ring {
	out := make([]areacard.Ring, 0, len(rings))
	for _, r := range rings {
		if len(r) < 2 {
			continue
		}
		x, y := r[0], r[1]
		ring := make(areacard.Ring, 0, len(r)/2)
		ring = append(ring, areacard.Point{Lon: int32(x), Lat: int32(y)})
		for i := 2; i+1 < len(r); i += 2 {
			x, y = x+r[i], y+r[i+1]
			ring = append(ring, areacard.Point{Lon: int32(x), Lat: int32(y)})
		}
		out = append(out, ring)
	}
	return out
}

// ── Counts ─────────────────────────────────────────────────────────────────

// publishedDagiAreaStats is the #1002 recomputer's published snapshot,
// never computed here: nil without a recomputer, before the first pass,
// and when the snapshot predates the current blacklist or hidden-prefix
// generation (its counts could include a node hidden since). Peek, not
// Load: a paused recomputer is not woken either.
func (s *PacketStore) publishedDagiAreaStats() *dagiAreaStats {
	rc := s.recomputer(&s.recompDagiAreas)
	if rc == nil {
		return nil
	}
	st, _ := rc.Peek().(*dagiAreaStats)
	if st == nil || st.blacklistGen != s.config.BlacklistGeneration() || st.prefixGen != s.config.HiddenNamePrefixesGeneration() {
		return nil
	}
	return st
}

// cardCounts are the card's counts for the area key of layer l.
func (st *dagiAreaStats) cardCounts(l DagiLayer, key string) (areacard.Counts, bool) {
	si, ok := st.table.slotOf[l][key]
	if !ok {
		return areacard.Counts{}, false
	}
	c := &st.rows[si]
	return areacard.Counts{
		Repeaters:   areacard.Count{Active: c.activeRepeaters, Total: c.repeaters},
		Companions:  areacard.Count{Active: c.activeCompanions, Total: c.companions},
		RoomServers: areacard.Count{Active: c.activeRooms, Total: c.rooms},
		Sensors:     areacard.Count{Active: c.activeSensors, Total: c.sensors},
		Observers:   areacard.Count{Active: c.observers, Total: c.observersTotal},
	}, true
}

// areaCounts are the counts of one area from the published snapshot, nil
// without one (or for an index the snapshot was not built from).
func (s *Server) areaCounts(idx *dagiIndex, l DagiLayer, key string) *areacard.Counts {
	if s.store == nil {
		return nil
	}
	st := s.store.publishedDagiAreaStats()
	if st == nil || st.idx != idx {
		return nil
	}
	c, ok := st.cardCounts(l, key)
	if !ok {
		return nil
	}
	return &c
}

// ── The card's input, its text and v ──────────────────────────────────────

// areaShare is one previewed area: its feature and what the card draws.
type areaShare struct {
	layer DagiLayer
	key   string
	kind  string // the description's first clause
	in    areacard.AreaCardInput
}

// resolveArea looks a parsed area up in the DAGI index; found is false for
// an unknown code. It fills the names and the credit; the counts and the
// rings are the caller's to add.
func resolveArea(idx *dagiIndex, a sharedArea) (areaShare, bool) {
	if a.layer < 0 || a.layer >= dagiLayerCount {
		return areaShare{}, false
	}
	li := &idx.layers[a.layer]
	i, ok := li.byCode[a.code]
	if !ok {
		return areaShare{}, false
	}
	f := &li.features[i]
	kind := areaShareKind(idx, a.layer, f)
	return areaShare{layer: a.layer, key: f.key, kind: kind, in: areacard.AreaCardInput{
		Layer:  areaShareLayerLabel[a.layer],
		Name:   areaShareName(idx, a.layer, f),
		Kind:   strings.TrimSuffix(kind, ", Denmark"),
		Credit: idx.credit,
	}}, true
}

// resolveAreaShare is resolveArea with the counts from the published
// snapshot and, with rings, the geometry (the card route; the page needs
// none): every feature under the area's filter key, so a street-postcode
// group's card draws all its members.
func (s *Server) resolveAreaShare(idx *dagiIndex, a sharedArea, rings bool) (areaShare, bool) {
	as, ok := resolveArea(idx, a)
	if !ok {
		return areaShare{}, false
	}
	as.in.Counts = s.areaCounts(idx, as.layer, as.key)
	if rings {
		li := &idx.layers[as.layer]
		for _, i := range li.members(as.key) {
			as.in.Rings = append(as.in.Rings, dagiCardRings(li.features[i].rings)...)
		}
	}
	return as, true
}

// areaShareLayerLabel is the card's top line per layer.
var areaShareLayerLabel = [dagiLayerCount]string{DagiKommune: "Kommune", DagiLandsdel: "Landsdel", DagiRegion: "Region", DagiPostnummer: "Postnummer"}

// areaCountsClause is the counts as the card draws them, in one sentence:
// "Active / total: 12 / 18 repeaters, 30 / 41 companions, …".
func areaCountsClause(c areacard.Counts) string {
	rows := areacard.Rows(c)
	parts := make([]string, len(rows))
	for i, r := range rows {
		parts[i] = r.Value + " " + strings.ToLower(r.Label)
	}
	return areacard.CountsHeading + ": " + strings.Join(parts, ", ")
}

// version is v: a short hash of everything the card draws. It changes
// exactly when a drawn value, the palette, the basemap, the site or the
// renderer change.
func (c *areaCards) version(l DagiLayer, key string, in areacard.AreaCardInput) string {
	h := sha256.New()
	fmt.Fprintf(h, "%s|%s|%s|%q\n", areaCardRendererVersion, c.palFP, c.baseFP, c.site)
	fmt.Fprintf(h, "%s|%q|%q|%q|%q|%q\n", l, key, in.Layer, in.Name, in.Kind, in.Credit)
	if in.Counts != nil {
		for _, r := range areacard.Rows(*in.Counts) {
			fmt.Fprintf(h, "%q|%d|%d\n", r.Label, r.Active, r.Total)
		}
	} else {
		fmt.Fprint(h, "no counts\n")
	}
	return hex.EncodeToString(h.Sum(nil))[:12]
}

// areaCardPath is the card's path and query, from parsed values only.
func areaCardPath(l DagiLayer, key, v string) string {
	return "/api/dagi/" + l.String() + "/" + key + "/card.png?v=" + v
}

// ── Requests ───────────────────────────────────────────────────────────────

// handleAreaCard is GET /api/dagi/{layer}/{code}/card.png.
func (s *Server) handleAreaCard(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	c := s.areaCards
	idx := s.areaShareIndex()
	if c == nil || idx == nil {
		refuseCard(w, http.StatusNotFound, "not found")
		return
	}
	vars := mux.Vars(r)
	if !isAreaCode(vars["code"]) || !nodeCardQueryOK(r.URL.Query()) {
		refuseCard(w, http.StatusBadRequest, "bad request")
		return
	}
	layer, ok := areaCardLayer(vars["layer"])
	if !ok {
		refuseCard(w, http.StatusNotFound, "not found")
		return
	}
	as, found := s.resolveAreaShare(idx, sharedArea{layer: layer, code: vars["code"]}, true)
	if !found {
		refuseCard(w, http.StatusNotFound, "not found")
		return
	}
	opt := areacard.Options{Palette: &c.pal, Site: c.site, Base: c.basemap(idx)}
	key := areaCardKey{Layer: as.layer, Code: as.key, V: c.version(as.layer, as.key, as.in)}
	if b, ok := c.cache.Get(key, c.now()); ok {
		writeCardAs(w, b, "hit", areaCardCacheControl)
		return
	}
	if ok, retry := c.limiter.allow(r); !ok {
		markCardRefused(w)
		writeRateLimited(w, retry)
		return
	}
	b, _, err := c.flight.DoAdmitted(r.Context(), key.String(), 0, c.admit, func(context.Context) ([]byte, error) {
		out, err := c.render(as.in, opt)
		if err == nil {
			c.cache.Put(key, out, c.now())
		}
		return out, err
	})
	switch {
	case err == nil:
		writeCardAs(w, b, "miss", areaCardCacheControl)
	case r.Context().Err() != nil:
	case isTerrainBusy(err):
		c.limiter.refund(r)
		setRetryAfter(w, terrainBusyRetry)
		refuseCard(w, http.StatusServiceUnavailable, "card renders busy")
	default:
		refuseCard(w, http.StatusInternalServerError, "internal error")
	}
}

// areaCardLayer is the layer a card path names, by its asset name.
func areaCardLayer(name string) (DagiLayer, bool) {
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		if dagiLayerNames[l] == name {
			return l, true
		}
	}
	return 0, false
}

// areaCardAlt is the card's text alternative: "Map of Lemvig Kommune.
// Active / total: …. <credit>".
func areaCardAlt(in areacard.AreaCardInput) string {
	parts := []string{}
	if in.Counts != nil {
		parts = append(parts, areaCountsClause(*in.Counts))
	}
	parts = append(parts, in.Credit)
	return joinWithin("Map of "+in.Name+". ", parts, ". ", ogImageAltMaxRunes)
}
