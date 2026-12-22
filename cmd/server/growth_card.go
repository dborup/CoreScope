package main

// #1038 M4 — the network-growth share card: GET
// /api/analytics/growth/{month}/card.png (internal/growthcard), the og:image
// of /p?growth=<YYYY-MM>, a link to the Analytics Growth tab. For a
// newsletter or a Facebook post: "November 2026: 338 new nodes".
//
// Properties, each pinned by growth_card_1038_test.go:
//   - Off unless share.growth.enabled: then the card route is 404 and /p
//     with growth is the plain site document with 200.
//   - The month is YYYY-MM (UTC), from the first month with a first-heard
//     node up to the current one (drawn "so far"). A month that is not
//     YYYY-MM is 400; a month before the history, after the current one or
//     more than growthMaxMonths back is 404. The optional scope is the growth
//     endpoint's rule (parseGrowthScope): all, region:<code> or area:<code>.
//     A malformed scope is 400, an unknown code 404. The Growth tab shares
//     the whole network only until #1038 M3 adds its area selector; the
//     card already takes the scope. Nothing from the request is echoed.
//   - The numbers are #1038 M1's, through computeGrowth, read-only (#1283),
//     for the Growth tab's own request (its cached answer, one per scope):
//     the month's first-heard counts per node role, the new nodes of up to
//     eleven months before it (a short history has fewer bars, never
//     padded with zeros), and the nodes heard on the month's newest
//     snapshotted day (dropped when the month has none, or is older than
//     the growthMaxDays window, never drawn as zero). Every count is
//     domestic: foreign nodes are hidden, as the
//     Growth view hides them by default (owner decision 2). Hidden
//     identities are in no count (M1's rule).
//   - v is a content hash of everything the card draws: the renderer
//     version, palette, site, scope and every number. The card cache is
//     keyed by it, so changed counts are a new URL (Facebook caches images
//     by URL) and never a stale cache hit.
//   - Cost: the page and the card read the numbers through computeGrowth,
//     which is cached until the next snapshot (one generation probe per
//     request, as the API; a crawler can cause nothing the public
//     /api/analytics/growth cannot). A card miss is charged to the shared
//     per-IP limiter and drawn in the shared render slots (dhm.Admission)
//     through a singleflight, about 8 ms; slots full is a 503 with the
//     charge refunded. The cache holds growthCardCacheEntries cards of at
//     most growthcard.MaxCardBytes for growthCardCacheTTL.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/cardkit"
	"github.com/meshcore-analyzer/channelregistry/netgrowth"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dhm"
	"github.com/meshcore-analyzer/growthcard"
)

const (
	// growthCardRendererVersion is part of every v: bump it when the card
	// draws differently, so no crawler keeps a stale card.
	growthCardRendererVersion = "1038m4.1"
	growthCardCacheEntries    = 64
	// The numbers move with the daily snapshot; the TTL and Cache-Control
	// are the area card's.
	growthCardCacheTTL     = 10 * time.Minute
	growthCardCacheControl = "public, max-age=600"
	// growthShareScopeAll is the scope's name on the card for every node.
	growthShareScopeAll = "Denmark"
)

// growthCards is the growth card's state, built by initGrowthCards.
type growthCards struct {
	look  cardSettings
	pal   areacard.Palette
	palFP string
	site  string // set by registerShareRoutes, before the server serves

	cache   *dhm.Cache[growthCardKey]
	flight  dhm.Flight[[]byte]
	admit   *dhm.Admission
	limiter *ipRateLimiter
	render  func(growthcard.GrowthCardInput, growthcard.Options) ([]byte, error)
	now     func() time.Time

	// timelapse is the timelapse GIF's state (#1038 M6,
	// growth_timelapse.go), under the same switch.
	timelapse *growthTimelapse
}

// growthCardKey is a card's identity: the scope, the month and what the
// card shows.
type growthCardKey struct {
	Scope, Month, V string
}

func (k growthCardKey) String() string { return k.Scope + "|" + k.Month + "|" + k.V }

// initGrowthCards sets s.growthCards (and the timelapse GIF's state, #1038
// M6) from the config: nil unless share.growth.enabled. The limiter and the
// render slots are the other cards' (sharedCardBudget), the palette the area
// card's; the GIF has its own render slot (growth_timelapse.go).
func (s *Server) initGrowthCards() {
	s.growthCards = nil
	if s.cfg == nil || !s.cfg.Share.Growth.Enabled {
		return
	}
	set := s.cardSettingsFor()
	c := &growthCards{
		look:   set.card,
		cache:  dhm.NewCache[growthCardKey](growthCardCacheEntries, growthCardCacheEntries*growthcard.MaxCardBytes, growthCardCacheTTL),
		render: growthcard.Render,
		now:    time.Now,
	}
	c.limiter, c.admit = s.sharedCardBudget(set)
	c.pal, c.palFP = s.areaCardPalette(set.card, "growth card")
	c.timelapse = s.newGrowthTimelapse(set.card)
	s.growthCards = c
}

// ── Requests and their numbers ─────────────────────────────────────────────

// growthShareError is a refused growth share request: the status it is
// answered with.
type growthShareError struct{ status int }

func (e growthShareError) Error() string { return http.StatusText(e.status) }

var (
	errGrowthShareBad     = growthShareError{http.StatusBadRequest}
	errGrowthShareUnknown = growthShareError{http.StatusNotFound}
)

// growthShareStatus is the status of a refused request: its own, or 500.
func growthShareStatus(err error) int {
	var ge growthShareError
	if errors.As(err, &ge) {
		return ge.status
	}
	return http.StatusInternalServerError
}

// sharedGrowth is one parsed growth link or card request.
type sharedGrowth struct {
	month    string
	kind, id string // netgrowth scope kind and DAGI code ("" for all)
}

// scopeParam is the scope as a query value, "" for every node.
func (g sharedGrowth) scopeParam() string {
	if g.kind == netgrowth.ScopeAll {
		return ""
	}
	return g.kind + ":" + g.id
}

// query is the link's query: growth=<month>[&scope=<scope>], from parsed
// values only.
func (g sharedGrowth) query() string {
	q := "growth=" + g.month
	if sc := g.scopeParam(); sc != "" {
		q += "&scope=" + url.QueryEscape(sc)
	}
	return q
}

// parseSharedGrowth is the /p?growth= grammar: growth once (any value, the
// month rule is checkGrowthMonth's), scope at most once, v at most once and
// at most 64 bytes (ignored), the click-tracking keys ignored; anything else
// is refused. The card route takes the same keys without growth (the month
// is in its path), so withMonth is false there.
func parseSharedGrowth(q url.Values, withMonth bool, idx *dagiIndex) (sharedGrowth, error) {
	var g sharedGrowth
	scope := ""
	for k, vs := range q {
		if isShareTrackingParam(k) && withMonth {
			continue
		}
		if len(vs) != 1 || len(vs[0]) > 64 {
			return g, errGrowthShareBad
		}
		switch {
		case k == "v":
		case k == "scope":
			scope = vs[0]
		case k == "growth" && withMonth:
			g.month = vs[0]
		default:
			return g, errGrowthShareBad
		}
	}
	if withMonth && g.month == "" {
		return g, errGrowthShareBad
	}
	if _, ok := q["scope"]; ok && scope == "" {
		return g, errGrowthShareBad
	}
	kind, id, err := parseGrowthScope(scope, idx)
	switch {
	case errors.Is(err, errGrowthScopeUnknown):
		return g, errGrowthShareUnknown
	case err != nil:
		return g, errGrowthShareBad
	}
	g.kind, g.id = kind, id
	return g, nil
}

// checkGrowthMonth: month is YYYY-MM, at most growthMaxMonths back and not
// after now's month. It returns now's month too.
func checkGrowthMonth(month string, now time.Time) (string, error) {
	t, err := time.Parse("2006-01", month)
	if err != nil || len(month) != 7 {
		return "", errGrowthShareBad
	}
	cur := now.UTC()
	curMonth := cur.Format("2006-01")
	oldest := time.Date(cur.Year(), cur.Month(), 1, 0, 0, 0, 0, time.UTC).AddDate(0, -(growthMaxMonths - 1), 0)
	if month > curMonth || t.Before(oldest) {
		return "", errGrowthShareUnknown
	}
	return curMonth, nil
}

// growthScopeName is the scope as the card names it.
func growthScopeName(idx *dagiIndex, kind, id string) string {
	l := DagiKommune
	switch kind {
	case netgrowth.ScopeAll:
		return growthShareScopeAll
	case netgrowth.ScopeRegion:
		l = DagiRegion
	}
	if idx == nil {
		return ""
	}
	li := &idx.layers[l]
	i, ok := li.byCode[id]
	if !ok {
		return ""
	}
	return areaShareName(idx, l, &li.features[i])
}

// growthCardInput reads the numbers of g at now (M1's growth answer for
// the month) into the card's input.
func (s *Server) growthCardInput(ctx context.Context, idx *dagiIndex, g sharedGrowth, now time.Time) (growthcard.GrowthCardInput, error) {
	curMonth, err := checkGrowthMonth(g.month, now)
	if err != nil {
		return growthcard.GrowthCardInput{}, err
	}
	// The Growth tab's own request (public/analytics-growth.js
	// requestPath): growthMaxDays days ending yesterday, every role. The
	// card shares its cached answer, one per scope, so no month adds an
	// entry to the growth cache (a crawler walking months cannot fill it).
	// A month older than that window has no active line.
	to := ownertrend.DayStart(now.UnixMilli()) - ownertrend.DayMs
	req := growthRequest{kind: g.kind, id: g.id, from: ownertrend.DayKey(to - (growthMaxDays-1)*ownertrend.DayMs), to: ownertrend.DayKey(to)}
	resp, err := s.computeGrowth(ctx, req, now)
	if err != nil {
		return growthcard.GrowthCardInput{}, err
	}
	at := -1
	for i, m := range resp.FirstHeardByMonth {
		if m.Month == g.month {
			at = i
			break
		}
	}
	if at < 0 {
		return growthcard.GrowthCardInput{}, errGrowthShareUnknown // before the history
	}
	in := growthcard.GrowthCardInput{Scope: growthScopeName(idx, g.kind, g.id), Month: g.month, Partial: g.month == curMonth}
	// The validated event list is bounded and sorted by date. A card has room
	// for one caption; show the first event that has happened in its month.
	today := now.UTC().Format(time.DateOnly)
	for _, event := range s.cfg.Growth.Events {
		if strings.HasPrefix(event.Date, g.month+"-") && event.Date <= today {
			in.Milestone = growthcard.DayShort(event.Date) + " · " + event.Label
			break
		}
	}
	for _, rm := range resp.FirstHeardByMonth[at].Roles {
		switch rm.Role {
		case "repeater":
			in.New.Repeaters = rm.Domestic
		case "companion":
			in.New.Companions = rm.Domestic
		case "room":
			in.New.RoomServers = rm.Domestic
		case "sensor":
			in.New.Sensors = rm.Domestic
		}
	}
	for _, m := range resp.FirstHeardByMonth[max(0, at-growthcard.MaxTrend+1) : at+1] {
		n := 0
		for _, rm := range m.Roles {
			n += rm.Domestic
		}
		in.Trend = append(in.Trend, growthcard.Bar{Month: m.Month, New: n})
	}
	nodeRole := make(map[string]bool, len(netgrowth.NodeRoles))
	for _, r := range netgrowth.NodeRoles {
		nodeRole[r] = true
	}
	for i := len(resp.Days) - 1; i >= 0; i-- {
		d := resp.Days[i]
		if !strings.HasPrefix(d.Day, g.month+"-") {
			continue
		}
		a := &growthcard.ActiveDay{Day: d.Day}
		for _, rd := range d.Roles {
			if nodeRole[rd.Role] {
				a.Nodes += rd.Active
			}
		}
		in.Active = a
		break
	}
	return in, nil
}

// version is v: a short hash of everything the card draws.
func (c *growthCards) version(g sharedGrowth, in growthcard.GrowthCardInput) string {
	h := sha256.New()
	fmt.Fprintf(h, "%s|%s|%q\n", growthCardRendererVersion, c.palFP, c.site)
	fmt.Fprintf(h, "%q|%q|%q|%t|%+v\n", g.scopeParam(), in.Scope, in.Month, in.Partial, in.New)
	if in.Milestone != "" {
		fmt.Fprintf(h, "milestone %q\n", in.Milestone)
	}
	if in.Active != nil {
		fmt.Fprintf(h, "%q|%d\n", in.Active.Day, in.Active.Nodes)
	} else {
		fmt.Fprint(h, "no active\n")
	}
	for _, b := range in.Trend {
		fmt.Fprintf(h, "%q|%d\n", b.Month, b.New)
	}
	return hex.EncodeToString(h.Sum(nil))[:12]
}

// growthCardPath is the card's path and query, from parsed values only.
func growthCardPath(g sharedGrowth, v string) string {
	p := "/api/analytics/growth/" + g.month + "/card.png?"
	if sc := g.scopeParam(); sc != "" {
		p += "scope=" + url.QueryEscape(sc) + "&"
	}
	return p + "v=" + v
}

// handleGrowthCard is GET /api/analytics/growth/{month}/card.png.
func (s *Server) handleGrowthCard(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	c := s.growthCards
	if c == nil {
		refuseCard(w, http.StatusNotFound, "not found")
		return
	}
	idx := s.dagiIndex()
	g, err := parseSharedGrowth(r.URL.Query(), false, idx)
	if err == nil {
		g.month = mux.Vars(r)["month"]
	}
	var in growthcard.GrowthCardInput
	if err == nil {
		in, err = s.growthCardInput(r.Context(), idx, g, growthNow())
	}
	if err != nil {
		code := growthShareStatus(err)
		refuseCard(w, code, strings.ToLower(http.StatusText(code)))
		return
	}
	key := growthCardKey{Scope: g.scopeParam(), Month: g.month, V: c.version(g, in)}
	if b, ok := c.cache.Get(key, c.now()); ok {
		writeCardAs(w, b, "hit", growthCardCacheControl)
		return
	}
	if ok, retry := c.limiter.allow(r); !ok {
		markCardRefused(w)
		writeRateLimited(w, retry)
		return
	}
	opt := growthcard.Options{Palette: &c.pal, Site: c.site}
	b, _, err := c.flight.DoAdmitted(r.Context(), key.String(), 0, c.admit, func(context.Context) ([]byte, error) {
		out, err := c.render(in, opt)
		if err == nil {
			c.cache.Put(key, out, c.now())
		}
		return out, err
	})
	switch {
	case err == nil:
		writeCardAs(w, b, "miss", growthCardCacheControl)
	case r.Context().Err() != nil:
	case isTerrainBusy(err):
		c.limiter.refund(r)
		setRetryAfter(w, terrainBusyRetry)
		refuseCard(w, http.StatusServiceUnavailable, "card renders busy")
	default:
		refuseCard(w, http.StatusInternalServerError, "internal error")
	}
}

// ── The link preview ───────────────────────────────────────────────────────

// handleShareGrowth is /p with a growth key.
func (s *Server) handleShareGrowth(doc *indexDoc, w http.ResponseWriter, r *http.Request) {
	c := s.growthCards
	if c == nil {
		doc.serveSite(w, r, http.StatusOK)
		return
	}
	idx := s.dagiIndex()
	g, err := parseSharedGrowth(r.URL.Query(), true, idx)
	var in growthcard.GrowthCardInput
	if err == nil {
		in, err = s.growthCardInput(r.Context(), idx, g, growthNow())
	}
	if err != nil {
		doc.serveSite(w, r, growthShareStatus(err))
		return
	}
	pg := growthPage(g, in, doc.og.siteText)
	pg.Image = growthCardPath(g, c.version(g, in))
	pg.ImageAlt = growthCardAlt(in)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Write(doc.og.renderProfile(doc.profile, r, pg))
}

// growthNewClause is "338 new nodes first heard by MeshView" ("so far" for
// the current month): the card's big number in words.
func growthNewClause(in growthcard.GrowthCardInput) string {
	s := cardkit.FmtCount(in.New.Total()) + " " + growthcard.NewLabel + " " + growthcard.FirstHeard
	if in.Partial {
		s += " " + growthcard.SoFar
	}
	return s
}

// growthRowsClause is the rows as the card draws them: "266 repeaters, 66
// companions, 6 room servers".
func growthRowsClause(in growthcard.GrowthCardInput) string {
	rows := growthcard.Rows(in.New)
	parts := make([]string, len(rows))
	for i, r := range rows {
		parts[i] = cardkit.FmtCount(r.Value) + " " + strings.ToLower(r.Label)
	}
	return strings.Join(parts, ", ")
}

// growthActiveClause is "1,234 nodes heard on 30 Nov", "" without one.
func growthActiveClause(in growthcard.GrowthCardInput) string {
	if in.Active == nil {
		return ""
	}
	return cardkit.FmtCount(in.Active.Nodes) + " nodes heard on " + growthcard.DayShort(in.Active.Day)
}

// growthPage is the preview text of a growth link, unescaped (renderProfile
// escapes it): the scope and month in the title, the card's numbers in
// the description with the caveats last (dropped first when it is long).
func growthPage(g sharedGrowth, in growthcard.GrowthCardInput, site string) ogPage {
	parts := []string{growthNewClause(in) + ": " + growthRowsClause(in)}
	if in.Milestone != "" {
		parts = append(parts, in.Milestone)
	}
	if a := growthActiveClause(in); a != "" {
		parts = append(parts, a)
	}
	parts = append(parts, "Foreign nodes not counted", "More observers also mean more nodes heard")
	return ogPage{
		Title:       "Network growth in " + in.Scope + ", " + growthcard.MonthName(in.Month) + " on " + site,
		Description: joinWithin("", parts, " · ", ogDescriptionMaxRunes),
		Path:        sharePath + "?" + g.query(),
	}
}

// growthCardAlt is the card's text alternative.
func growthCardAlt(in growthcard.GrowthCardInput) string {
	parts := []string{growthNewClause(in) + ": " + growthRowsClause(in)}
	if in.Milestone != "" {
		parts = append(parts, in.Milestone)
	}
	if a := growthActiveClause(in); a != "" {
		parts = append(parts, a)
	}
	parts = append(parts, fmt.Sprintf("Bar chart of the new nodes per month, %s to %s", growthcard.MonthName(in.Trend[0].Month), growthcard.MonthName(in.Month)))
	return joinWithin("Network growth in "+in.Scope+", "+growthcard.MonthName(in.Month)+". ", parts, ". ", ogImageAltMaxRunes)
}
