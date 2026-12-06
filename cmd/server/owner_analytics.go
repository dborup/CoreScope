package main

// #1114 M1 — GET /api/analytics/owners: owners and claimed nodes. It serves
// the totals, the tier and method breakdown, the coverage of active
// repeaters and rooms (overall and per DAGI kommune / landsdel / region),
// the station data completeness, recent activity, and the public owner
// list, one page at a time.
//
// The owner decisions of 2026-12-03 on #1114 and on the #1115 review:
//   - The opt-in gates the owner list, per link, and only an opt-in given
//     under the owner-list label counts (show_public = 1 and
//     show_public_consent = account.ConsentOwnerList). Opt-ins given under
//     the old "Show 'N verified owners'" label do not: the list starts
//     empty. The aggregates count every active link, opted in or not.
//   - An owner's public name (#1186, owner decision of 2026-12-05): the
//     account's display name when the account opted in to show it
//     (accounts.show_name_public, account-wide) and it is not empty;
//     otherwise the contact text of the newest in-force station claim with
//     a non-empty contact that the account itself saved through a link on
//     a node the owner opted in to show, when GET /api/nodes/{pk}/station
//     serves it; otherwise none, an anonymous row of its own. The display
//     names of accounts that did not opt in, companion keys and account
//     ids are never in the answer.
//   - "Active" is the Areas (DAGI) tab's rule (classifyNodeHealthAt).
//     Owned repeaters and rooms that are degraded or silent are a separate
//     number.
//   - Completeness counts owned visible repeaters and rooms. Station data
//     on unowned ones is one extra count. Direction counts only for
//     directional antennas (yagi, panel).
//   - The method breakdown is the code in the name (manual) and the admin
//     login only (decision update of 2026-12-03, replacing answer 10). The
//     browser method can no longer be created; a legacy browser row still
//     counts as a link, in no method.
//   - The owner list has every owner, paginated.
//
// Hidden identities (#1023) are left out of every number and row: a node
// counts only when it is a known node that identityHidden does not hide,
// checked with its stored name and the names one hiddenIdentityNames call
// returns (inactive and observer names too). That is the rule the station
// endpoint and the #1017 M7 pass apply. It is stricter than the node list's
// nodeListHidden, so a node that only the observer blacklist or an
// observer's name hides is in the Areas tab's counts but not in these.
//
// Cost: one pass every ownerAnalyticsTTL. It runs three bounded SELECTs (the
// active and recent links, the display names of the accounts that opted in
// to show them (#1186), and the station edits of the last 30 days), reads
// the claim, height and photo snapshots the station endpoints already cache,
// the observer roster, the cached node list and the DAGI membership
// snapshot, and makes one hidden-name lookup. It never walks the
// transmissions and takes no store lock. The pass is rebuilt early when the
// blacklist or hidden prefixes change or invalidateOwners runs. A request
// is a cached struct and a slice of the precomputed owner order.
// Read-only: nothing is written.
//
// Config for the customizer later (AGENTS.md rule 8): the TTL, the 7 / 30
// day windows, the owners-per-node buckets and the page size.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net/http"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dhm"
)

const (
	ownerAnalyticsTTL = 30 * time.Second
	// ownerActivityShort and ownerActivityLong are the activity windows.
	ownerActivityShort = 7 * 24 * time.Hour
	ownerActivityLong  = 30 * 24 * time.Hour
	// ownerListDefaultLimit and ownerListMaxLimit bound a page of owners.
	ownerListDefaultLimit = 50
	ownerListMaxLimit     = 200
	// maxOwnerAnalyticsRows bounds each SELECT of the pass. The caps keep
	// real data far below it: at most 5 active owners per node.
	maxOwnerAnalyticsRows = 200000
)

// The owner list orders.
const (
	OwnerSortNodes = "nodes" // most nodes first (the default)
	OwnerSortName  = "name"  // by public name, anonymous owners last
)

// ownerMethods is the method breakdown's order, each at 0 too: the code in
// the name (stored as manual) and the admin login.
var ownerMethods = []string{account.MethodManual, account.MethodAdminLogin}

// OwnerAnalyticsResponse is GET /api/analytics/owners.
type OwnerAnalyticsResponse struct {
	// Enabled is false when owner accounts are off; every count is 0 then.
	Enabled       bool                `json:"enabled"`
	Totals        OwnerTotals         `json:"totals"`
	Tiers         OwnerTierCounts     `json:"tiers"`
	Methods       []OwnerMethodCount  `json:"methods"`
	OwnersPerNode OwnersPerNodeCounts `json:"ownersPerNode"`
	Coverage      OwnerCoverage       `json:"coverage"`
	Completeness  StationCompleteness `json:"completeness"`
	Activity      OwnerActivity       `json:"activity"`
	Owners        OwnerListPage       `json:"owners"`
	GeneratedAt   string              `json:"generatedAt"`
}

// OwnerTotals counts active links on visible nodes.
type OwnerTotals struct {
	Owners       int `json:"owners"`       // accounts with at least one link
	LinkedNodes  int `json:"linkedNodes"`  // distinct nodes with at least one owner
	Links        int `json:"links"`        // links
	PublicOwners int `json:"publicOwners"` // owners with at least one link opted in to the list: the list's rows
	PublicLinks  int `json:"publicLinks"`  // links opted in to the owner list (consent account.ConsentOwnerList)
}

// OwnerTierCounts is the proof bar: links by tier, and nodes by their best
// owner's tier.
type OwnerTierCounts struct {
	VerifiedLinks         int `json:"verifiedLinks"`
	SelfReportedLinks     int `json:"selfReportedLinks"`
	NodesWithVerified     int `json:"nodesWithVerified"`     // at least one verified owner
	NodesSelfReportedOnly int `json:"nodesSelfReportedOnly"` // self-reported owners only
}

// OwnerMethodCount is how many links one method made.
type OwnerMethodCount struct {
	Method string `json:"method"` // manual (the code in the name) | admin_login
	Links  int    `json:"links"`
}

// OwnersPerNodeCounts is how common co-ownership is: linked nodes by their
// number of owners.
type OwnersPerNodeCounts struct {
	One         int `json:"one"`
	Two         int `json:"two"`
	ThreeToFive int `json:"threeToFive"`
}

// OwnerCoverage is the share of active repeaters and rooms with an owner.
type OwnerCoverage struct {
	Overall OwnerCoverageCounts `json:"overall"`
	// Layers are kommune, landsdel and region, every area of each (empty
	// ones too) by code. Empty when DAGI is off.
	Layers []OwnerCoverageLayer `json:"layers"`
}

// OwnerCoverageCounts is one area's (or the whole network's) coverage.
type OwnerCoverageCounts struct {
	ActiveRepeaters      int `json:"activeRepeaters"`
	OwnedActiveRepeaters int `json:"ownedActiveRepeaters"`
	ActiveRooms          int `json:"activeRooms"`
	OwnedActiveRooms     int `json:"ownedActiveRooms"`
	// VerifiedActive is the active repeaters and rooms with a verified owner.
	VerifiedActive int `json:"verifiedActive"`
	// OwnedNotActive is the owned repeaters and rooms that are degraded or
	// silent: not in the coverage numerator.
	OwnedNotActive int `json:"ownedNotActive"`
}

// OwnerCoverageLayer is one DAGI layer's areas.
type OwnerCoverageLayer struct {
	Layer string             `json:"layer"` // the asset layer name
	Param string             `json:"param"` // its node filter param (kommune, landsdel, dkregion)
	Rows  []OwnerCoverageRow `json:"rows"`
}

// OwnerCoverageRow is one area.
type OwnerCoverageRow struct {
	Code string `json:"code"`
	Name string `json:"name"`
	OwnerCoverageCounts
}

// StationCompleteness is how complete the station data of owned repeaters
// and rooms is, counting what GET /api/nodes/{pk}/station would serve.
type StationCompleteness struct {
	OwnedNodes  int `json:"ownedNodes"`  // the denominator: owned visible repeaters and rooms
	WithStation int `json:"withStation"` // station details or an owner height
	Hardware    int `json:"hardware"`
	Antenna     int `json:"antenna"`
	Height      int `json:"height"`
	TxPower     int `json:"txPower"`
	Power       int `json:"power"`
	// Direction is the directional antennas (yagi, panel) with an azimuth,
	// of DirectionalAntennas.
	DirectionalAntennas int `json:"directionalAntennas"`
	Direction           int `json:"direction"`
	NodesWithPhotos     int `json:"nodesWithPhotos"`
	ApprovedPhotos      int `json:"approvedPhotos"`
	// UnownedWithStation is the visible repeaters and rooms without an owner
	// that have station data (advert claims, or a link that ended).
	UnownedWithStation int `json:"unownedWithStation"`
}

// OwnerActivity is the recent activity on visible nodes.
type OwnerActivity struct {
	Last7d  OwnerActivityWindow `json:"last7d"`
	Last30d OwnerActivityWindow `json:"last30d"`
}

// OwnerActivityWindow is one window's counts. A link proven again (an
// upgrade from self-reported to verified) is not a new link.
type OwnerActivityWindow struct {
	NewLinks    int `json:"newLinks"`
	LinkEdits   int `json:"linkEdits"`   // approved station edits made in the window by an owner through a link
	AdvertEdits int `json:"advertEdits"` // approved station edits made in the window by a code in the node's name
}

// OwnerListPage is one page of the public owner list.
type OwnerListPage struct {
	Total     int              `json:"total"` // every listed owner
	Named     int              `json:"named"`
	Anonymous int              `json:"anonymous"`
	Sort      string           `json:"sort"`
	Offset    int              `json:"offset"`
	Limit     int              `json:"limit"`
	Rows      []PublicOwnerRow `json:"rows"`
}

// PublicOwnerRow is one owner and the nodes they opted in to show. Name is
// empty for an anonymous owner.
type PublicOwnerRow struct {
	Name      string            `json:"name"`
	Anonymous bool              `json:"anonymous"`
	NodeCount int               `json:"nodeCount"`
	Nodes     []PublicOwnerNode `json:"nodes"`
}

// PublicOwnerNode is one opted-in node of an owner.
type PublicOwnerNode struct {
	PubKey string `json:"pubkey"`
	Name   string `json:"name"`
	Role   string `json:"role"`
	Tier   string `json:"tier"` // the owner's link: verified | self_reported
}

// ownerAnalyticsPass is one cached pass: the answer without its page, and
// the owner list in both orders.
type ownerAnalyticsPass struct {
	base   OwnerAnalyticsResponse
	byNode []PublicOwnerRow
	byName []PublicOwnerRow
	// trend and adminTrend are the daily trends (#1114 M4).
	trend      OwnerTrendResponse
	adminTrend AdminOwnerTrend
	// names is the visible nodes whose hidden names this pass looked up, by
	// key, with their names: the admin summary's rows (#1114 M3) show only
	// these. Never serialised.
	names map[string]string
}

// page is the answer with the requested page of owners. It copies the
// response struct; the rows are shared and never changed.
func (p *ownerAnalyticsPass) page(sortBy string, offset, limit int) OwnerAnalyticsResponse {
	resp := p.base
	rows := p.byNode
	if sortBy == OwnerSortName {
		rows = p.byName
	} else {
		sortBy = OwnerSortNodes
	}
	resp.Owners.Sort, resp.Owners.Offset, resp.Owners.Limit = sortBy, offset, limit
	if offset > len(rows) {
		offset = len(rows)
	}
	end := offset + limit
	if end > len(rows) {
		end = len(rows)
	}
	resp.Owners.Rows = rows[offset:end:end]
	return resp
}

// ownerAnalyticsKey is what a cached pass was built under.
type ownerAnalyticsKey struct {
	gen   visibilityGen
	epoch uint64
}

// flight is the singleflight key of a build under k.
func (k ownerAnalyticsKey) flight() string {
	return "owners|" + strconv.FormatUint(k.gen.blacklist, 10) + "|" + strconv.FormatUint(k.gen.hiddenPrefixes, 10) + "|" + strconv.FormatUint(k.epoch, 10)
}

// GET /api/analytics/owners?sort=nodes|name&offset=&limit=
func (s *Server) handleOwnerAnalytics(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	offset, _ := strconv.Atoi(q.Get("offset"))
	if offset < 0 {
		offset = 0
	}
	limit := clampLimit(q.Get("limit"), ownerListDefaultLimit, ownerListMaxLimit)
	p, err := s.ownerAnalytics(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "owner analytics unavailable")
		return
	}
	writeJSON(w, p.page(q.Get("sort"), offset, limit))
}

// ownerAnalytics is the cached pass, rebuilt when it is older than the TTL,
// the visibility rules changed or the claim snapshots were invalidated.
// Concurrent misses share one build (singleflight): a TTL expiry under load
// runs one pass, not one per request. The build runs on a context detached
// from the first caller's, so its cancelled request cannot fail the others;
// it is bounded by its own SELECT limits.
func (s *Server) ownerAnalytics(ctx context.Context) (*ownerAnalyticsPass, error) {
	key := s.currentOwnerAnalyticsKey()
	if p := s.cachedOwnerAnalytics(key); p != nil {
		return p, nil
	}
	// The flight is keyed on the cache key: a request after a visibility or
	// epoch change (e.g. a withdrawn opt-in, #1114 M2 review F1) never joins
	// a build that read the DB under the old key.
	ch := s.ownerAnalyticsFlight.DoChan(key.flight(), func() (_ interface{}, err error) {
		// singleflight re-panics a panicking build on its own goroutine,
		// out of net/http's reach: recover it into an error (a 500).
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[owners] analytics pass panicked: %v\n%s", r, debug.Stack())
				err = fmt.Errorf("%w: %v", errOwnerPassPanicked, r)
			}
		}()
		// A build that finished while this one waited for the flight.
		if p := s.cachedOwnerAnalytics(key); p != nil {
			return p, nil
		}
		if ownerAnalyticsBuildHook != nil {
			ownerAnalyticsBuildHook()
		}
		p, err := s.buildOwnerAnalytics(context.WithoutCancel(ctx), time.Now())
		if err != nil {
			return nil, err
		}
		// A pass whose key changed during the build is never served from the
		// cache, so it does not evict the pass of the newer key.
		if key == s.currentOwnerAnalyticsKey() {
			s.ownerAnalyticsMu.Lock()
			s.ownerAnalyticsCache, s.ownerAnalyticsAt, s.ownerAnalyticsKey = p, time.Now(), key
			s.ownerAnalyticsMu.Unlock()
		}
		return p, nil
	})
	select {
	case res := <-ch:
		if res.Err != nil {
			return nil, res.Err
		}
		return res.Val.(*ownerAnalyticsPass), nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// currentOwnerAnalyticsKey is the key a pass built now is valid under.
func (s *Server) currentOwnerAnalyticsKey() ownerAnalyticsKey {
	return ownerAnalyticsKey{gen: currentVisibilityGen(s.cfg), epoch: s.antennaClaims().epoch.Load()}
}

// errOwnerPassPanicked wraps the error of a panicking build. The flight has
// already logged the panic with its stack, so callers do not log it again.
var errOwnerPassPanicked = errors.New("owners pass panicked")

// ownerAnalyticsBuildHook runs before each build: a test seam, nil in
// production.
var ownerAnalyticsBuildHook func()

// cachedOwnerAnalytics is the cached pass when it was built under key and is
// younger than the TTL.
func (s *Server) cachedOwnerAnalytics(key ownerAnalyticsKey) *ownerAnalyticsPass {
	s.ownerAnalyticsMu.Lock()
	defer s.ownerAnalyticsMu.Unlock()
	if p := s.ownerAnalyticsCache; p != nil && s.ownerAnalyticsKey == key && time.Since(s.ownerAnalyticsAt) < ownerAnalyticsTTL {
		return p
	}
	return nil
}

// ownerLink is one row of the links SELECT.
type ownerLink struct {
	accountID, pubkey, tier, method, status string
	created, ended                          int64 // ended: 0 while active
	// public: opted in to the public owner list, under its label
	// (account.ConsentOwnerList). An opt-in under the old "N verified
	// owners" label is not.
	public bool
}

// readOwnerLinks reads the active links, every link created or upgraded
// within the long activity window, and every link that ended since
// trendSince, the start of the trend's reconstruction (#1114 M4): each link
// active at the end of a reconstructed day. A missing table (an ingestor
// older than #1018) is none. The ingestor keeps ended links
// LinkHistoryRetentionDays, so the rows are bounded by the link caps.
func (s *Server) readOwnerLinks(ctx context.Context, db *sql.DB, since, trendSince int64) ([]ownerLink, error) {
	rows, err := queryLinks(ctx, db, `SELECT l.account_id, l.pubkey, l.tier, l.method, l.status, l.created_at, COALESCE(l.ended_at, 0),
		l.show_public = 1 AND `+linkConsentCol+` >= ?3
		FROM account_node_links l
		WHERE l.status = 'active' OR l.created_at >= ?1 OR (l.status = 'upgraded' AND l.ended_at >= ?1) OR l.ended_at >= ?4
		LIMIT ?2`, since, maxOwnerAnalyticsRows, account.ConsentOwnerList, trendSince)
	if isMissingAccountTable(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ownerLink
	for rows.Next() {
		var l ownerLink
		if err := rows.Scan(&l.accountID, &l.pubkey, &l.tier, &l.method, &l.status, &l.created, &l.ended, &l.public); err != nil {
			return nil, err
		}
		l.pubkey = strings.ToLower(l.pubkey)
		out = append(out, l)
	}
	return out, rows.Err()
}

// readShownOwnerNames is the display names the accounts opted in to show on
// the public owner list (#1186), by account id: one SELECT of the opted-in
// accounts only, so no other display name is read. A table from an
// ingestor older than #1186 (no show_name_public yet: it adds it at
// start-up) has none; the column is looked for again on every pass.
func readShownOwnerNames(ctx context.Context, db *sql.DB) (map[string]string, error) {
	rows, err := db.QueryContext(ctx, `SELECT account_id, display_name FROM accounts
		WHERE show_name_public = 1 AND display_name IS NOT NULL LIMIT ?`, maxOwnerAnalyticsRows)
	if isMissingAccountTable(err) || (err != nil && strings.Contains(err.Error(), "no such column: show_name_public")) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, err
		}
		if name = strings.TrimSpace(name); name != "" {
			out[id] = name
		}
	}
	return out, rows.Err()
}

// ownerEdit is one approved station edit.
type ownerEdit struct {
	pubkey string
	link   bool  // through a link; otherwise an advert claim
	at     int64 // when the edit was made: proven_at (created_at on a row without one)
}

// readOwnerEdits reads the station edits made within the long window that
// were approved: still approved, or superseded since by a newer edit. Only
// an approved claim is ever superseded (the ingestor's putInForce and
// putInForceByEditTime), and superseding rewrites reviewed_at, so a
// superseded claim keeps no approval time: every edit counts at its edit
// time, proven_at, which nothing rewrites (a link edit's proven_at is its
// created_at; an advert claim's is the advert that proved it). The
// ingestor prunes a superseded claim RetentionDays (30 by default) after it
// was superseded, so a window up to that long sees all of them.
func readOwnerEdits(ctx context.Context, db *sql.DB, since int64) ([]ownerEdit, error) {
	rows, err := db.QueryContext(ctx, `SELECT pubkey, COALESCE(via, '') = 'link', COALESCE(proven_at, created_at) FROM node_antenna_claims
		WHERE status IN ('approved', 'superseded') AND COALESCE(proven_at, created_at) >= ? LIMIT ?`, since, maxOwnerAnalyticsRows)
	if isMissingClaimsTable(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ownerEdit
	for rows.Next() {
		var e ownerEdit
		if err := rows.Scan(&e.pubkey, &e.link, &e.at); err != nil {
			return nil, err
		}
		e.pubkey = strings.ToLower(e.pubkey)
		out = append(out, e)
	}
	return out, rows.Err()
}

// ownerOf is one account during a pass.
type ownerOf struct {
	public []PublicOwnerNode
	// The name's claim: the newest served in-force claim with a non-empty
	// contact that this account saved through a link, on a node it opted
	// in to show in the list.
	name        string
	nameAt      int64
	nameRequest string
}

// ownedNode is one linked visible node during a pass.
type ownedNode struct {
	owners   int
	verified bool
}

// buildOwnerAnalytics runs one pass at now. A failed read, including the
// hidden-name lookup, fails the whole pass (closed): a hidden node is never
// counted.
func (s *Server) buildOwnerAnalytics(ctx context.Context, now time.Time) (*ownerAnalyticsPass, error) {
	p := &ownerAnalyticsPass{base: OwnerAnalyticsResponse{
		Methods:     make([]OwnerMethodCount, len(ownerMethods)),
		Coverage:    OwnerCoverage{Layers: []OwnerCoverageLayer{}},
		Owners:      OwnerListPage{Rows: []PublicOwnerRow{}},
		GeneratedAt: now.UTC().Format(time.RFC3339),
	}, byNode: []PublicOwnerRow{}, byName: []PublicOwnerRow{}}
	p.trend, p.adminTrend = emptyOwnerTrend(now)
	for i, m := range ownerMethods {
		p.base.Methods[i].Method = m
	}
	a := s.accountsSvc()
	if !a.enabled || a.db == nil {
		return p, nil
	}
	p.base.Enabled = true
	nowMs := now.UnixMilli()
	since := now.Add(-ownerActivityLong).UnixMilli()

	trendSince := ownertrend.DayStart(nowMs) - ownerTrendReconstructDays*ownertrend.DayMs
	links, err := s.readOwnerLinks(ctx, a.db, since, trendSince)
	if err != nil {
		return nil, err
	}
	shownNames, err := readShownOwnerNames(ctx, a.db)
	if err != nil {
		return nil, err
	}
	c := s.antennaClaims()
	var (
		stations map[string]ownerStation
		heights  map[string]ownerHeight
		edits    []ownerEdit
	)
	if c.db != nil && c.enabled {
		if c.detailsEnabled {
			stations = c.ownerStations(ctx)
		}
		heights = c.ownerHeights(ctx)
		if edits, err = readOwnerEdits(ctx, c.db, since); err != nil {
			return nil, err
		}
	}
	var obs ObserverReports
	if s.db != nil {
		listed, err := s.db.GetListedObservers(s.cfg.IsObserverBlacklisted)
		if err != nil {
			return nil, err
		}
		obs = observerReportsOf(listed)
	}

	// Visibility: one hidden-name lookup for every key the pass reads.
	keySet := map[string]bool{}
	for i := range links {
		keySet[links[i].pubkey] = true
	}
	for pk := range stations {
		keySet[pk] = true
	}
	for pk := range heights {
		keySet[pk] = true
	}
	for i := range edits {
		keySet[edits[i].pubkey] = true
	}
	var nodes []nodeInfo
	if s.store != nil {
		nodes, _ = s.store.getCachedNodesAndPM()
	}
	keys := make([]string, 0, len(keySet))
	for pk := range keySet {
		keys = append(keys, pk)
	}
	// The coverage counts every repeater and room, so their keys are
	// looked up too.
	for i := range nodes {
		if isRepeaterOrRoom(nodes[i].Role) {
			keys = append(keys, strings.ToLower(nodes[i].PublicKey))
		}
	}
	hiddenNames, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return nil, err
	}
	visible := make(map[string]*nodeInfo, len(nodes))
	for i := range nodes {
		n := &nodes[i]
		pk := strings.ToLower(n.PublicKey)
		if identityHidden(s.cfg, pk, n.Name) || identityHidden(s.cfg, pk, hiddenNames[pk]...) {
			continue
		}
		visible[pk] = n
	}
	p.names = make(map[string]string, len(keys))
	for _, pk := range keys {
		if n := visible[pk]; n != nil {
			p.names[pk] = n.Name
		}
	}
	positioned := func(n *nodeInfo) bool { return n.HasGPS && isValidNodePosition(n.Lat, n.Lon) }
	// served is the station details GET /api/nodes/{pk}/station serves.
	served := func(pk string) (ownerStation, bool) {
		st, ok := stations[pk]
		n := visible[pk]
		if !ok || n == nil || !positioned(n) || st.staleAt(c, dhm.LatLon{Lat: n.Lat, Lon: n.Lon}) {
			return ownerStation{}, false
		}
		return st, true
	}

	// Links: the aggregates count every active link; the list only the
	// opted-in ones.
	owners := map[string]*ownerOf{}
	owned := map[string]*ownedNode{}
	upgradedAt := map[string]bool{} // account|pubkey|ended of each upgrade
	for i := range links {
		if l := &links[i]; l.status == account.LinkUpgraded {
			upgradedAt[l.accountID+"|"+l.pubkey+"|"+strconv.FormatInt(l.ended, 10)] = true
		}
	}
	shortSince := now.Add(-ownerActivityShort).UnixMilli()
	methodIdx := map[string]int{}
	for i, m := range ownerMethods {
		methodIdx[m] = i
	}
	for i := range links {
		l := &links[i]
		n := visible[l.pubkey]
		if n == nil {
			continue
		}
		// Activity: a link created in the window, unless it replaced the
		// same account's link on the same node (an upgrade).
		if l.created >= since && !upgradedAt[l.accountID+"|"+l.pubkey+"|"+strconv.FormatInt(l.created, 10)] {
			p.base.Activity.Last30d.NewLinks++
			if l.created >= shortSince {
				p.base.Activity.Last7d.NewLinks++
			}
		}
		if l.status != account.LinkActive {
			continue
		}
		t := &p.base.Totals
		t.Links++
		if l.tier == account.TierVerified {
			p.base.Tiers.VerifiedLinks++
		} else {
			p.base.Tiers.SelfReportedLinks++
		}
		if mi, ok := methodIdx[l.method]; ok {
			p.base.Methods[mi].Links++
		}
		o := owners[l.accountID]
		if o == nil {
			o = &ownerOf{}
			owners[l.accountID] = o
		}
		on := owned[l.pubkey]
		if on == nil {
			on = &ownedNode{}
			owned[l.pubkey] = on
		}
		on.owners++
		on.verified = on.verified || l.tier == account.TierVerified
		if !l.public {
			continue
		}
		t.PublicLinks++
		o.public = append(o.public, PublicOwnerNode{PubKey: l.pubkey, Name: n.Name, Role: normalizeRole(n.Role), Tier: l.tier})
		// The contact name: the newest served claim with a contact that
		// this account saved through a link on a node it opted in to show.
		if st, ok := served(l.pubkey); ok && st.via == "link" && st.accountID == l.accountID && strings.TrimSpace(st.details.ContactPublic) != "" &&
			(o.name == "" || st.approvedAt > o.nameAt || (st.approvedAt == o.nameAt && st.requestID > o.nameRequest)) {
			o.name, o.nameAt, o.nameRequest = st.details.ContactPublic, st.approvedAt, st.requestID
		}
	}
	p.base.Totals.Owners = len(owners)
	p.base.Totals.LinkedNodes = len(owned)
	for _, on := range owned {
		switch {
		case on.owners >= 3:
			p.base.OwnersPerNode.ThreeToFive++
		case on.owners == 2:
			p.base.OwnersPerNode.Two++
		default:
			p.base.OwnersPerNode.One++
		}
		if on.verified {
			p.base.Tiers.NodesWithVerified++
		} else {
			p.base.Tiers.NodesSelfReportedOnly++
		}
	}

	// Activity: approved station edits made on visible nodes.
	for i := range edits {
		e := &edits[i]
		if visible[e.pubkey] == nil {
			continue
		}
		for _, win := range []struct {
			w     *OwnerActivityWindow
			since int64
		}{{&p.base.Activity.Last30d, since}, {&p.base.Activity.Last7d, shortSince}} {
			if e.at < win.since {
				continue
			}
			if e.link {
				win.w.LinkEdits++
			} else {
				win.w.AdvertEdits++
			}
		}
	}

	// Coverage and completeness: one pass over the visible repeaters and
	// rooms.
	th := s.cfg.GetHealthThresholds()
	var snap *dagiMembershipSnapshot
	var table *dagiAreaSlots
	if s.store != nil {
		if snap = s.store.dagiSnapshot(); snap != nil && snap.idx != nil {
			table = dagiAreaSlotsFor(snap.idx)
		}
	}
	var areaCounts []OwnerCoverageCounts
	if table != nil {
		areaCounts = make([]OwnerCoverageCounts, len(table.slots))
	}
	comp := &p.base.Completeness
	for pk, n := range visible {
		role := normalizeRole(n.Role)
		if !isRepeaterOrRoom(role) {
			continue
		}
		on := owned[pk]
		active := classifyNodeHealthAt(role, pk, n.LastSeen.UnixMilli(), !n.LastSeen.IsZero(), nowMs, th, obs) == "active"
		add := func(cc *OwnerCoverageCounts) {
			switch {
			case !active:
				if on != nil {
					cc.OwnedNotActive++
				}
				return
			case role == "repeater":
				cc.ActiveRepeaters++
				if on != nil {
					cc.OwnedActiveRepeaters++
				}
			default:
				cc.ActiveRooms++
				if on != nil {
					cc.OwnedActiveRooms++
				}
			}
			if on != nil && on.verified {
				cc.VerifiedActive++
			}
		}
		add(&p.base.Coverage.Overall)
		if snap != nil {
			// The DAGI pass's key: the stored one.
			if pl, ok := snap.nodes[n.PublicKey]; ok {
				for l := DagiKommune; l <= DagiRegion; l++ {
					if fi := pl.at[l]; fi >= 0 {
						if si, ok := table.slotOf[l][snap.idx.layers[l].features[fi].key]; ok {
							add(&areaCounts[si])
						}
					}
				}
			}
		}

		st, hasDetails := served(pk)
		hasHeight := false
		if h, ok := heights[pk]; ok && positioned(n) {
			hasHeight = !c.limits.Stale(dhm.GroundDistance(dhm.LatLon{Lat: n.Lat, Lon: n.Lon}, dhm.LatLon{Lat: h.lat, Lon: h.lon}))
		}
		if on == nil {
			if hasDetails || hasHeight {
				comp.UnownedWithStation++
			}
			continue
		}
		comp.OwnedNodes++
		if hasDetails || hasHeight {
			comp.WithStation++
		}
		if hasHeight {
			comp.Height++
		}
		if !hasDetails {
			continue
		}
		d := &st.details
		if d.Hardware != "" {
			comp.Hardware++
		}
		if d.AntennaType != "" {
			comp.Antenna++
		}
		if d.TxPowerDbm != nil {
			comp.TxPower++
		}
		if len(d.Power) > 0 {
			comp.Power++
		}
		if antennaclaim.Directional(d.AntennaType) {
			comp.DirectionalAntennas++
			if d.AzimuthDeg != nil {
				comp.Direction++
			}
		}
		if ph := c.nodePhotos(ctx, pk, dhm.LatLon{Lat: n.Lat, Lon: n.Lon}); len(ph) > 0 {
			comp.NodesWithPhotos++
			comp.ApprovedPhotos += len(ph)
		}
	}
	if table != nil {
		for l := DagiKommune; l <= DagiRegion; l++ {
			layer := OwnerCoverageLayer{Layer: l.String(), Param: dagiParams[l], Rows: make([]OwnerCoverageRow, 0, len(table.byLayer[l]))}
			for _, si := range table.byLayer[l] {
				sl := &table.slots[si]
				layer.Rows = append(layer.Rows, OwnerCoverageRow{Code: sl.key, Name: sl.name, OwnerCoverageCounts: areaCounts[si]})
			}
			p.base.Coverage.Layers = append(p.base.Coverage.Layers, layer)
		}
	}

	// The trends (#1114 M4): the links and edits on visible nodes.
	trendLinks := make([]ownertrend.Link, 0, len(links))
	for i := range links {
		if l := &links[i]; visible[l.pubkey] != nil {
			trendLinks = append(trendLinks, ownertrend.Link{AccountID: l.accountID, PubKey: l.pubkey, Tier: l.tier, Method: l.method, Created: l.created, Ended: l.ended})
		}
	}
	trendEdits := make([]ownerEdit, 0, len(edits))
	for i := range edits {
		if visible[edits[i].pubkey] != nil {
			trendEdits = append(trendEdits, edits[i])
		}
	}
	if p.trend, p.adminTrend, err = buildOwnerTrend(ctx, a.db, trendLinks, trendEdits, since, now); err != nil {
		return nil, err
	}

	// The owner list: one row per owner with an opted-in visible node.
	for id, o := range owners {
		if len(o.public) == 0 {
			continue
		}
		sort.Slice(o.public, func(i, j int) bool {
			a, b := o.public[i], o.public[j]
			if a.Name != b.Name {
				return a.Name < b.Name
			}
			return a.PubKey < b.PubKey
		})
		// The display name the account opted in to show, ahead of the
		// contact (#1186).
		name := shownNames[id]
		if name == "" {
			name = o.name
		}
		row := PublicOwnerRow{Name: name, Anonymous: name == "", NodeCount: len(o.public), Nodes: o.public}
		if row.Anonymous {
			p.base.Owners.Anonymous++
		} else {
			p.base.Owners.Named++
		}
		p.byNode = append(p.byNode, row)
	}
	p.base.Totals.PublicOwners = len(p.byNode)
	p.base.Owners.Total = len(p.byNode)
	p.byName = append([]PublicOwnerRow(nil), p.byNode...)
	sortOwnerRows(p.byNode, OwnerSortNodes)
	sortOwnerRows(p.byName, OwnerSortName)
	return p, nil
}

// isRepeaterOrRoom reports whether a role counts in the coverage and the
// completeness.
func isRepeaterOrRoom(role string) bool {
	switch normalizeRole(role) {
	case "repeater", "room", "room_server":
		return true
	}
	return false
}

// sortOwnerRows orders rows by ownerRowLess. Each name is lowered once, not
// per comparison: with most owners named (#1186), lowering in the
// comparison allocated twice per compare.
func sortOwnerRows(rows []PublicOwnerRow, by string) {
	s := ownerRowSorter{rows: rows, lower: make([]string, len(rows)), by: by}
	for i := range rows {
		s.lower[i] = strings.ToLower(rows[i].Name)
	}
	sort.Sort(s)
}

// ownerRowSorter sorts rows with their lowered names alongside.
type ownerRowSorter struct {
	rows  []PublicOwnerRow
	lower []string
	by    string
}

func (s ownerRowSorter) Len() int { return len(s.rows) }
func (s ownerRowSorter) Swap(i, j int) {
	s.rows[i], s.rows[j] = s.rows[j], s.rows[i]
	s.lower[i], s.lower[j] = s.lower[j], s.lower[i]
}
func (s ownerRowSorter) Less(i, j int) bool {
	return ownerRowLess(s.rows[i], s.rows[j], s.lower[i], s.lower[j], s.by)
}

// ownerRowLess orders the owner list; la and lb are a's and b's names
// lowered. By nodes: most nodes first, then named before anonymous, then
// by name. By name: named first by name (case-insensitive), anonymous
// last, then most nodes. Both end with the rows' node keys, so equal rows
// are identical and the order is fixed.
func ownerRowLess(a, b PublicOwnerRow, la, lb, by string) bool {
	nameCmp := func() int {
		if a.Anonymous != b.Anonymous {
			if b.Anonymous {
				return -1
			}
			return 1
		}
		if la != lb {
			if la < lb {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Name, b.Name)
	}
	if by == OwnerSortName {
		if c := nameCmp(); c != 0 {
			return c < 0
		}
		if a.NodeCount != b.NodeCount {
			return a.NodeCount > b.NodeCount
		}
	} else {
		if a.NodeCount != b.NodeCount {
			return a.NodeCount > b.NodeCount
		}
		if c := nameCmp(); c != 0 {
			return c < 0
		}
	}
	for i := 0; i < len(a.Nodes) && i < len(b.Nodes); i++ {
		if a.Nodes[i].PubKey != b.Nodes[i].PubKey {
			return a.Nodes[i].PubKey < b.Nodes[i].PubKey
		}
	}
	return len(a.Nodes) < len(b.Nodes)
}

// ownerAnalyticsSchemas documents GET /api/analytics/owners (OpenAPI).
func ownerAnalyticsSchemas() map[string]*openAPISchema {
	counts := func(desc string, names ...string) *openAPISchema {
		props := make(map[string]*openAPISchema, len(names))
		for _, n := range names {
			props[n] = &openAPISchema{Type: "integer"}
		}
		return &openAPISchema{Type: "object", Description: desc, Properties: props}
	}
	coverageCounts := []string{"activeRepeaters", "ownedActiveRepeaters", "activeRooms", "ownedActiveRooms", "verifiedActive", "ownedNotActive"}
	row := counts("One area: its code and name, then the coverage counts.", coverageCounts...)
	row.Properties["code"] = &openAPISchema{Type: "string"}
	row.Properties["name"] = &openAPISchema{Type: "string"}
	window := counts("One activity window.", "newLinks", "linkEdits", "advertEdits")
	return map[string]*openAPISchema{
		"OwnerAnalyticsResponse": {
			Type:        "object",
			Description: "GET /api/analytics/owners (#1114 M1). Counts are over active links on visible nodes.",
			Properties: map[string]*openAPISchema{
				"enabled": {Type: "boolean", Description: "False when owner accounts are off; every count is 0 then."},
				"totals":  counts("", "owners", "linkedNodes", "links", "publicOwners", "publicLinks"),
				"tiers":   counts("", "verifiedLinks", "selfReportedLinks", "nodesWithVerified", "nodesSelfReportedOnly"),
				"methods": {Type: "array", Description: "manual (the code in the name) and admin_login, in that order, 0 included.", Items: &openAPISchema{Type: "object",
					Properties: map[string]*openAPISchema{"method": {Type: "string", Enum: ownerMethods}, "links": {Type: "integer"}}}},
				"ownersPerNode": counts("Linked nodes by their number of owners.", "one", "two", "threeToFive"),
				"coverage": {Type: "object", Properties: map[string]*openAPISchema{
					"overall": counts("The whole network.", coverageCounts...),
					"layers": {Type: "array", Description: "kommune, landsdel, region; empty when DAGI is off.", Items: &openAPISchema{Type: "object",
						Properties: map[string]*openAPISchema{"layer": {Type: "string"}, "param": {Type: "string"}, "rows": {Type: "array", Items: row}}}},
				}},
				"completeness": counts("Owned repeaters and rooms by the station data the station endpoint serves.",
					"ownedNodes", "withStation", "hardware", "antenna", "height", "txPower", "power", "directionalAntennas", "direction",
					"nodesWithPhotos", "approvedPhotos", "unownedWithStation"),
				"activity": {Type: "object", Properties: map[string]*openAPISchema{"last7d": window, "last30d": window}},
				"owners": {Type: "object", Description: "One page of the public owner list.", Properties: map[string]*openAPISchema{
					"total": {Type: "integer"}, "named": {Type: "integer"}, "anonymous": {Type: "integer"},
					"sort": {Type: "string", Enum: []string{OwnerSortNodes, OwnerSortName}}, "offset": {Type: "integer"}, "limit": {Type: "integer"},
					"rows": {Type: "array", Items: openAPIRef("PublicOwnerRow")},
				}},
				"generatedAt": {Type: "string"},
			},
		},
		"PublicOwnerRow": {
			Type:        "object",
			Description: "One owner and the nodes they opted in to show. name is empty for an anonymous owner.",
			Properties: map[string]*openAPISchema{
				"name": {Type: "string"}, "anonymous": {Type: "boolean"}, "nodeCount": {Type: "integer"},
				"nodes": {Type: "array", Items: &openAPISchema{Type: "object", Properties: map[string]*openAPISchema{
					"pubkey": {Type: "string"}, "name": {Type: "string"}, "role": {Type: "string"},
					"tier": {Type: "string", Enum: []string{account.TierVerified, account.TierSelfReported}},
				}}},
			},
		},
	}
}
