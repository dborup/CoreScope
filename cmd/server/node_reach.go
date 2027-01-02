package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/mux"
	"golang.org/x/sync/singleflight"
)

// reachScanRowLimit hard-caps the windowed observation scan so a hot relay node
// with weeks of traffic can't pull an unbounded result set into memory. The LIKE
// filter is unavoidably a text scan of path_json over the timestamp-narrowed
// window — an indexed path-token column would need an ingestor-side schema
// migration (the server is read-only by invariant), so it's a follow-up.
// var (not const) so tests can lower the cap to exercise the truncation path
// without inserting 200k rows.
var reachScanRowLimit = 200000

// pathRow is one observation fed to attributeDirections. path tokens are
// uppercase hex hop prefixes (as stored in observations.path_json). SNR is a
// value + validity flag (not *float64) to avoid a heap escape per row.
type pathRow struct {
	observerPK  string // lowercase pubkey of the observer (may be "")
	fromPubkey  string // lowercase originator pubkey (may be "")
	payloadType int
	path        []string
	snr         float64
	snrValid    bool
}

type obsAgg struct {
	count  int
	snrSum float64
	snrN   int
}

type dirCounts struct {
	we    map[string]int
	they  map[string]int
	obs   map[string]obsAgg // value map — no per-observer heap alloc
	relay int
}

// attributeDirections walks each path and attributes directional evidence for
// the target node (identified by any token in ourTokens). resolve maps a hop
// token → a unique relay pubkey ("" when ambiguous/unknown → skipped). ourPK is
// the target's own pubkey (lowercase) so self-edges are ignored.
func attributeDirections(rows []pathRow, ourTokens map[string]bool, ourPK string, resolve func(string) string) dirCounts {
	// Size hint: a small constant covers typical neighbour fan-out (dozens)
	// without over-allocating ~12.5k buckets on a 100k-row scan. Independent
	// r2 #4: the old `len(rows)/8+1` was ~250× too large for relays with
	// modest fan-out.
	const hint = 64
	d := dirCounts{
		we:   make(map[string]int, hint),
		they: make(map[string]int, hint),
		obs:  make(map[string]obsAgg, hint),
	}
	for _, r := range rows {
		n := len(r.path)
		if n == 0 {
			continue
		}
		hit := false
		for i, tok := range r.path {
			if !ourTokens[tok] {
				continue
			}
			hit = true
			// predecessor → we heard it
			if i > 0 {
				if pk := resolve(r.path[i-1]); pk != "" && pk != ourPK {
					d.we[pk]++
				}
			} else if r.payloadType == PayloadADVERT && r.fromPubkey != "" && r.fromPubkey != ourPK {
				d.we[r.fromPubkey]++
			}
			// successor → it heard us; or if we're the last hop, the observer did
			if i < n-1 {
				if pk := resolve(r.path[i+1]); pk != "" && pk != ourPK {
					d.they[pk]++
				}
			} else if r.observerPK != "" && r.observerPK != ourPK {
				d.they[r.observerPK]++
				a := d.obs[r.observerPK] // value copy; read-modify-write
				a.count++
				if r.snrValid {
					a.snrSum += r.snr
					a.snrN++
				}
				d.obs[r.observerPK] = a
			}
		}
		if hit {
			d.relay++
		}
	}
	return d
}

// reliableTokens returns the uppercase hex prefixes (1, 2, 3 byte) of pubkey
// that are UNIQUE among relay-capable nodes in pm AND resolve to pubkey itself.
// 1-byte prefixes almost always collide and are then excluded. The self-check matters
// for non-relay targets (companion/sensor): pm only holds path-capable roles, so
// a companion's prefix could otherwise be "unique" while pointing at an unrelated
// relay — which would then credit that relay's traffic to the companion.
func reliableTokens(pubkey string, pm *prefixMap) map[string]bool {
	out := map[string]bool{}
	lpk := strings.ToLower(pubkey)
	for _, l := range []int{2, 4, 6} { // hex chars = 1,2,3 bytes
		if len(lpk) < l {
			continue
		}
		p := lpk[:l]
		if pm != nil && len(pm.m[p]) == 1 && strings.EqualFold(pm.m[p][0].PublicKey, pubkey) {
			out[strings.ToUpper(p)] = true
		}
	}
	return out
}

// uniqueResolve returns the single relay pubkey (lowercase) for a hop token, or
// "" when the token resolves to zero or multiple candidates (conservative).
// Callers should memoize across a request (see newResolver) so the per-hop
// ToLower + map lookup runs once per distinct token, not once per row.
func uniqueResolve(pm *prefixMap, token string) string {
	if pm == nil {
		return ""
	}
	cands := pm.m[strings.ToLower(token)]
	if len(cands) == 1 {
		return strings.ToLower(cands[0].PublicKey)
	}
	return ""
}

// parsePathTokens extracts the quoted hex hop tokens from a path_json array
// (e.g. `["AA","01FA","BB"]`) in a single pass, uppercased. Avoids the
// json.Unmarshal reflection + per-row interface allocations on the hot scan
// path. Tokens slice into pj (no copy) except where ToUpper must rewrite a
// lowercase hop; path_json holds only hex strings, so there are no escapes to
// worry about. Returns nil for an empty/degenerate array.
func parsePathTokens(pj string) []string {
	out := make([]string, 0, 8) // paths are short (a handful of hops)
	i := 0
	for {
		q1 := strings.IndexByte(pj[i:], '"')
		if q1 < 0 {
			break
		}
		q1 += i
		rel := strings.IndexByte(pj[q1+1:], '"')
		if rel < 0 {
			break
		}
		q2 := q1 + 1 + rel
		out = append(out, strings.ToUpper(pj[q1+1:q2]))
		i = q2 + 1
	}
	return out
}

// newResolver returns a memoized hop-token → pubkey resolver. Paths reuse the
// same hop tokens across thousands of rows, so caching collapses the repeated
// ToLower + prefix-map lookups to once per distinct token.
func newResolver(pm *prefixMap) func(string) string {
	cache := make(map[string]string)
	return func(tok string) string {
		if pk, ok := cache[tok]; ok {
			return pk
		}
		pk := uniqueResolve(pm, tok)
		cache[tok] = pk
		return pk
	}
}

type NodeReachInfo struct {
	Pubkey    string   `json:"pubkey"`
	Name      string   `json:"name"`
	Role      string   `json:"role"`
	Lat       *float64 `json:"lat"`
	Lon       *float64 `json:"lon"`
	FirstSeen string   `json:"first_seen"`
}
type NodeReachWindow struct {
	Days        int    `json:"days"`
	Since       string `json:"since"`
	Truncated   bool   `json:"truncated"`
	NewestFirst bool   `json:"newest_first,omitempty"` // true only for a truncated V3 newest-first selection
}

// NodeReachImportance: NeighborDegree / DegreeRank / NodesWithEdges come from
// the shared degree snapshot (see reach_rank.go) and match /api/reach-rank for
// the same RankSnapshotAt. DegreeRank is 0 unless RankStatus is "ranked";
// NodesWithEdges is the ranked (visible) population.
type NodeReachImportance struct {
	NeighborDegree     int    `json:"neighbor_degree"`
	DegreeRank         int    `json:"degree_rank"`
	NodesWithEdges     int    `json:"nodes_with_edges"`
	RankStatus         string `json:"rank_status"`      // "ranked" | "unranked" | "unavailable"
	RankSnapshotAt     string `json:"rank_snapshot_at"` // RFC3339 UTC; "" when unavailable
	RelayObservations  int    `json:"relay_observations"`
	BidirectionalLinks int    `json:"bidirectional_links"`
	DirectObservers    int    `json:"direct_observers"`
}
type NodeReachObserver struct {
	Pubkey     string   `json:"pubkey"`
	Name       string   `json:"name"`
	Count      int      `json:"count"`
	AvgSNR     *float64 `json:"avg_snr"`
	Lat        *float64 `json:"lat"`
	Lon        *float64 `json:"lon"`
	DistanceKm *float64 `json:"distance_km"`
}
type NodeReachLink struct {
	Pubkey     string   `json:"pubkey"`
	Name       string   `json:"name"`
	Role       string   `json:"role"`
	Lat        *float64 `json:"lat"`
	Lon        *float64 `json:"lon"`
	WeHear     int      `json:"we_hear"`
	TheyHear   int      `json:"they_hear"`
	Bottleneck int      `json:"bottleneck"`
	Bidir      bool     `json:"bidir"`
	DistanceKm *float64 `json:"distance_km"`
}
type NodeReachResponse struct {
	Node            NodeReachInfo       `json:"node"`
	Window          NodeReachWindow     `json:"window"`
	ReliableTokens  []string            `json:"reliable_tokens"`
	Importance      NodeReachImportance `json:"importance"`
	DirectObservers []NodeReachObserver `json:"direct_observers"`
	Links           []NodeReachLink     `json:"links"`
}

func fptr(v float64) *float64 { return &v }

// gpsPtrs returns (lat,lon) pointers, nil when the node has no GPS.
func gpsPtrs(info nodeInfo) (*float64, *float64) {
	if !info.HasGPS {
		return nil, nil
	}
	return fptr(info.Lat), fptr(info.Lon)
}

// clampDays bounds the lookback window to [1,30]; default callers pass 7.
func clampDays(d int) int {
	if d < 1 {
		return 1
	}
	if d > 30 {
		return 30
	}
	return d
}

// --- bounded TTL cache. perf is gated by the time window; this just avoids
// recompute under dashboard polling. Keyed "pubkey|days". ---
//
// reachCacheMax bounds entry count; an entry holds the report plus its
// marshalled JSON. A typical node needs a few KB; a hub with hundreds of links
// and direct observers can reach a few hundred KB (≈195 KB of JSON for 300
// links + 100 observers), so the cap bounds the worst case at tens of MB while
// keeping the bookkeeping trivial (an entry cap rather than a byte budget).
const (
	reachCacheTTL = 5 * time.Minute
	reachCacheMax = 256
)

// reachCacheEntry keeps the computed report (resp, unfiltered, no rank
// applied) and the body last served for it. Visibility and rank are both
// applied on every serve, not at compute time, so a cached report never
// outlives a blacklist, hidden-prefix, rename or rank-view change:
//   - hiddenKey records which identities the served body's links/observers
//     omit (visibleReach) — see identity_visibility.go and #1181.
//   - viewID records which reachRankView (reach_rank.go) the served body's
//     rank fields were applied from.
//
// raw is only re-marshalled when either one moved on from what it was last
// computed under (reachBody).
type reachCacheEntry struct {
	at        time.Time
	resp      NodeReachResponse
	raw       []byte
	hiddenKey string
	viewID    uint64
	found     bool // false only for the "node not found" result, which is never cached
}

// reachState bundles per-server reach caches. Was a set of package-level
// globals — moved onto *Server so two Server instances (tests, future
// per-listener) don't share observable state (Independent r2 #2).
type reachState struct {
	cacheMu sync.RWMutex
	cache   map[string]reachCacheEntry
	// sf dedups concurrent cold-cache requests for the same key so N
	// simultaneous callers run the scan + attribution once, not N times.
	sf singleflight.Group

	// cold bounds how many *distinct* cold keys may scan the database at the
	// same time, so a burst of different nodes/windows cannot occupy the
	// whole read pool and starve unrelated endpoints (#341). sf covers one
	// key; this covers the set of them. Zero value is ready to use.
	cold reachColdLimiter

	// lastSeenBlacklistGen is the BlacklistGeneration() value that the cache
	// was last reconciled with. When the live generation moves past this
	// value, the cache is purged wholesale on the next request to prevent
	// prior-gen entries from accumulating until their TTL expires (#1629
	// round-2, adversarial #5).
	lastSeenBlacklistGen atomic.Uint64

	// degreeMu guards the shared degree snapshot, the last rebuild failure
	// and the ranked view built from the snapshot (reach_rank.go). degreeSF
	// collapses concurrent rebuilds into one set of DB queries; viewBuildMu
	// serialises view rebuilds so a burst after a change builds one view.
	degreeMu      sync.Mutex
	degreeSnap    *degreeSnapshot
	degreeFailAt  time.Time
	degreeFailErr error
	degreeSF      singleflight.Group
	rankView      *reachRankView
	rankViewSeq   uint64
	viewBuildMu   sync.Mutex

	// inactiveNodesTable caches a positive inactive_nodes probe for the
	// visibility name lookup (identity_visibility.go).
	inactiveNodesTable atomic.Bool
}

// reachCacheGet returns the cached entry for key. Its raw slice and resp
// slices are shared (not copied) and treated as immutable — raw is only ever
// handed to w.Write — so callers MUST NOT mutate them.
func (s *Server) reachCacheGet(key string) (reachCacheEntry, bool) {
	s.reach.cacheMu.RLock()
	defer s.reach.cacheMu.RUnlock()
	e, ok := s.reach.cache[key]
	if !ok || time.Since(e.at) > reachCacheTTL {
		return reachCacheEntry{}, false
	}
	return e, true
}

// reachCacheLen returns the current entry count in the reach response cache.
// Test helper — exposes the size without leaking the internal mutex/map.
func (s *Server) reachCacheLen() int {
	s.reach.cacheMu.RLock()
	defer s.reach.cacheMu.RUnlock()
	return len(s.reach.cache)
}

// reachPurgeIfBlacklistGenChanged drops every cached entry when the live
// blacklist generation has advanced past the cache's last-seen value. CAS
// gates the purge so concurrent callers only do the work once per gen bump
// (#1629 round-2, adversarial #5).
func (s *Server) reachPurgeIfBlacklistGenChanged(gen uint64) {
	seen := s.reach.lastSeenBlacklistGen.Load()
	if gen == seen {
		return
	}
	// CAS gates the actual purge to a single winner on a given gen bump.
	if !s.reach.lastSeenBlacklistGen.CompareAndSwap(seen, gen) {
		// Another goroutine already advanced (and purged). Done.
		return
	}
	s.reach.cacheMu.Lock()
	s.reach.cache = nil
	s.reach.cacheMu.Unlock()
}

// isHexPubkey reports whether s is a full 64-char lowercase-hex public key.
// The handler lowercases input first, so we only accept [0-9a-f].
func isHexPubkey(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func (s *Server) reachCachePut(key string, e reachCacheEntry) {
	s.reach.cacheMu.Lock()
	defer s.reach.cacheMu.Unlock()
	if s.reach.cache == nil {
		s.reach.cache = map[string]reachCacheEntry{}
	}
	if _, exists := s.reach.cache[key]; !exists && len(s.reach.cache) >= reachCacheMax {
		s.evictReachLocked()
	}
	s.reach.cache[key] = e
}

// reachCacheSetBody stores a re-marshalled body for the entry computed at at,
// keeping its original TTL; a no-op if the entry was replaced or evicted.
func (s *Server) reachCacheSetBody(key string, at time.Time, raw []byte, hiddenKey string, viewID uint64) {
	s.reach.cacheMu.Lock()
	defer s.reach.cacheMu.Unlock()
	if e, ok := s.reach.cache[key]; ok && e.at.Equal(at) {
		e.raw, e.hiddenKey, e.viewID = raw, hiddenKey, viewID
		s.reach.cache[key] = e
	}
}

// visibleReach applies visibility to a report on every serve, cached or not,
// so no visibility change waits for the cache TTL. One live-name lookup covers
// the target and every listed identity; each is checked with identityHidden
// against its live names and the name recorded in the report. targetHidden
// reports that the target itself is hidden now (the caller must 404).
// Otherwise every hidden identity is removed from links and direct_observers
// and the counts derived from those lists are recomputed; hiddenKey lists the
// removed pubkeys (sorted, comma-joined; "" when none, in which case resp is
// returned as is, without copying). Rank fields (NeighborDegree and friends)
// are untouched here — they are counts over every valid edge, including
// hidden neighbours (see reach_rank.go); applyReachRank sets them separately.
func (s *Server) visibleReach(ctx context.Context, resp NodeReachResponse) (out NodeReachResponse, hiddenKey string, targetHidden bool, err error) {
	var live map[string][]string // hiding names by pubkey; nil without prefixes
	if len(s.cfg.EnforcedHiddenNamePrefixes()) > 0 {
		pks := make([]string, 0, 1+len(resp.Links)+len(resp.DirectObservers))
		pks = append(pks, resp.Node.Pubkey)
		for _, l := range resp.Links {
			pks = append(pks, l.Pubkey)
		}
		for _, o := range resp.DirectObservers {
			pks = append(pks, o.Pubkey)
		}
		if live, err = s.hiddenIdentityNames(ctx, pks); err != nil {
			return NodeReachResponse{}, "", false, err
		}
	}
	// Report pubkeys are lower-case (the handler, resolver and scan all
	// normalise them), matching the keys of live.
	hidden := func(pk, recorded string) bool {
		if identityHidden(s.cfg, pk, recorded) {
			return true
		}
		return live != nil && identityHidden(s.cfg, pk, live[pk]...)
	}
	if hidden(resp.Node.Pubkey, resp.Node.Name) {
		return NodeReachResponse{}, "", true, nil
	}
	var removed []string
	for _, l := range resp.Links {
		if hidden(l.Pubkey, l.Name) {
			removed = append(removed, l.Pubkey)
		}
	}
	for _, o := range resp.DirectObservers {
		if hidden(o.Pubkey, o.Name) {
			removed = append(removed, o.Pubkey)
		}
	}
	if len(removed) == 0 {
		return resp, "", false, nil
	}
	drop := make(map[string]bool, len(removed))
	for _, pk := range removed {
		drop[pk] = true
	}
	links := make([]NodeReachLink, 0, len(resp.Links))
	bidir := 0
	for _, l := range resp.Links {
		if !drop[l.Pubkey] {
			if l.Bidir {
				bidir++
			}
			links = append(links, l)
		}
	}
	obs := make([]NodeReachObserver, 0, len(resp.DirectObservers))
	for _, o := range resp.DirectObservers {
		if !drop[o.Pubkey] {
			obs = append(obs, o)
		}
	}
	keys := make([]string, 0, len(drop))
	for pk := range drop {
		keys = append(keys, pk)
	}
	sort.Strings(keys)
	out = resp // Node, Window, ReliableTokens, Importance are the target's own
	out.Links, out.DirectObservers = links, obs
	out.Importance.BidirectionalLinks, out.Importance.DirectObservers = bidir, len(obs)
	return out, strings.Join(keys, ","), false, nil
}

// currentReachRankView is the rank view for a Reach response, or nil when no
// snapshot can be read — the report then renders with rank_status
// "unavailable" instead of failing (applyReachRank handles a nil view).
func (s *Server) currentReachRankView(ctx context.Context) *reachRankView {
	v, err := s.reachRankView(ctx)
	if err != nil {
		return nil
	}
	return v
}

// reachBody returns e's body with visibility and the current rank view v both
// applied now, re-marshalling (and refreshing the cached body) only when the
// set of hidden identities or the rank view changed since raw was last
// marshalled. targetHidden means the caller must answer 404 instead — a
// target that was visible when e was computed can still be hidden by a rename
// or a blacklist/prefix change since.
func (s *Server) reachBody(ctx context.Context, key string, e reachCacheEntry, v *reachRankView) (raw []byte, targetHidden bool, err error) {
	vis, hiddenKey, targetHidden, err := s.visibleReach(ctx, e.resp)
	if err != nil || targetHidden {
		return nil, targetHidden, err
	}
	viewID := v.viewID()
	if e.raw != nil && hiddenKey == e.hiddenKey && viewID == e.viewID {
		return e.raw, false, nil
	}
	applyReachRank(&vis.Importance, vis.Node.Pubkey, v)
	raw, err = json.Marshal(vis)
	if err != nil {
		return nil, false, err
	}
	s.reachCacheSetBody(key, e.at, raw, hiddenKey, viewID)
	return raw, false, nil
}

// evictReachLocked drops expired entries first; if still at the cap it evicts
// the single oldest entry. Avoids the full-map wipe that thrashed every cached
// key once the cap was reached. Caller holds s.reach.cacheMu (write).
func (s *Server) evictReachLocked() {
	now := time.Now()
	for k, e := range s.reach.cache {
		if now.Sub(e.at) > reachCacheTTL {
			delete(s.reach.cache, k)
		}
	}
	if len(s.reach.cache) < reachCacheMax {
		return
	}
	var oldestKey string
	var oldestAt time.Time
	first := true
	for k, e := range s.reach.cache {
		if first || e.at.Before(oldestAt) {
			oldestKey, oldestAt, first = k, e.at, false
		}
	}
	if !first {
		delete(s.reach.cache, oldestKey)
	}
}

func (s *Server) handleNodeReach(w http.ResponseWriter, r *http.Request) {
	pubkey := strings.ToLower(mux.Vars(r)["pubkey"])
	// Reject malformed pubkeys up front (cheap defense against cache-key
	// pollution + wasted work on bogus IDs).
	if !isHexPubkey(pubkey) {
		writeError(w, 400, "invalid pubkey: expected 64 hex chars")
		return
	}
	// Hidden identities 404 so callers learn nothing about them (#1181):
	// blacklisted / observer-blacklisted pubkeys here, hidden node or
	// observer names (live) on every serve — see visibleReach.
	if identityHidden(s.cfg, pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	days := 7
	if v := r.URL.Query().Get("days"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			days = n
		}
	}
	days = clampDays(days)

	// cacheKey includes the blacklist generation so any mutation via
	// SetNodeBlacklist invalidates all prior reach cache entries on the
	// next request (#1629). Without the generation suffix a node added
	// to the blacklist post-warm would keep being served the cached
	// non-blacklisted response until the TTL expires.
	var gen uint64
	if s.cfg != nil {
		gen = s.cfg.BlacklistGeneration()
	}
	// Purge prior-gen entries wholesale when the generation advances so a
	// steady stream of operator blacklist edits cannot leak cache entries
	// up to the TTL. Cheap: one map reset under the cache mutex, only when
	// the gen actually moved (#1629 round-2, adversarial #5).
	s.reachPurgeIfBlacklistGenChanged(gen)
	cacheKey := pubkey + "|" + strconv.Itoa(days) + "|g" + strconv.FormatUint(gen, 10)
	if e, ok := s.reachCacheGet(cacheKey); ok {
		s.writeReachEntry(w, r, cacheKey, e)
		return
	}

	// Cache miss: check the target's live names before the expensive scan.
	// A failed name lookup fails closed.
	if hidden, err := s.isIdentityHidden(r.Context(), pubkey); err != nil {
		log.Printf("[reach] visibility check failed for %s: %v", pubkey, err)
		writeError(w, 500, "reach computation failed")
		return
	} else if hidden {
		writeError(w, 404, "Not found")
		return
	}

	// singleflight: collapse a thundering herd on a cold key to one scan. The
	// shared computation uses the triggering request's context; a disconnect
	// there can cancel the in-flight scan for all waiters (acceptable — the
	// next request recomputes).
	v, err, _ := s.reach.sf.Do(cacheKey, func() (interface{}, error) {
		if e, ok := s.reachCacheGet(cacheKey); ok {
			return e, nil
		}
		// Only now is the work known to be genuinely cold (cache rechecked
		// inside the singleflight slot), so this is where the cross-key cold
		// build limit is taken — never on a warm hit, and once per coalesced
		// herd rather than once per waiter (#341). The deferred release
		// covers every exit: success, compute error, marshal error, a
		// cancelled request and a panic alike.
		if aErr := s.reach.cold.acquire(r.Context()); aErr != nil {
			return nil, aErr
		}
		defer s.reach.cold.release()
		resp, ok, cErr := s.computeNodeReach(r.Context(), pubkey, days)
		if cErr != nil {
			// Real backend failure (e.g. DB scan exploded) — propagate so the
			// caller renders 500 instead of the misleading empty-reach
			// response. Do NOT cache. (#1631)
			return nil, cErr
		}
		if !ok {
			return reachCacheEntry{}, nil
		}
		// Marshal the visible, ranked body once here so the waiters sharing
		// this result reuse it (each still re-checks visibility and rank in
		// reachBody on later serves).
		e := reachCacheEntry{at: time.Now(), resp: resp, found: true}
		vis, hiddenKey, targetHidden, vErr := s.visibleReach(r.Context(), resp)
		if vErr != nil {
			return nil, vErr
		}
		if !targetHidden { // else leave raw nil; writeReachEntry re-checks and 404s
			view := s.currentReachRankView(r.Context())
			applyReachRank(&vis.Importance, pubkey, view)
			raw, mErr := json.Marshal(vis)
			if mErr != nil {
				log.Printf("[reach] marshal failed for %s: %v", cacheKey, mErr)
				return nil, mErr
			}
			e.raw, e.hiddenKey, e.viewID = raw, hiddenKey, view.viewID()
		}
		s.reachCachePut(cacheKey, e)
		return e, nil
	})
	if err != nil {
		// Shed cold work rather than queue it behind a saturated limiter:
		// 429 + Retry-After, nothing cached, next request recomputes (#341).
		if errors.Is(err, errReachColdBusy) {
			writeReachColdBusy429(w)
			return
		}
		writeError(w, 500, "reach computation failed")
		return
	}
	e, _ := v.(reachCacheEntry)
	if !e.found {
		writeError(w, 404, "Not found")
		return
	}
	s.writeReachEntry(w, r, cacheKey, e)
}

// writeReachEntry writes a found entry's body with visibility and the current
// rank view both applied now: 404 when the target itself became hidden. A
// failed live-name lookup fails closed (500), never serving unfiltered data.
func (s *Server) writeReachEntry(w http.ResponseWriter, r *http.Request, key string, e reachCacheEntry) {
	raw, targetHidden, err := s.reachBody(r.Context(), key, e, s.currentReachRankView(r.Context()))
	if err != nil {
		log.Printf("[reach] serving %s failed: %v", key, err)
		writeError(w, 500, "reach computation failed")
		return
	}
	if targetHidden {
		writeError(w, 404, "Not found")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write(raw)
}

// computeNodeReach does the read-only scan + assembly. ok=false → 404
// (target node not present / inputs unavailable). A non-nil error signals a
// real backend failure (e.g. DB scan exploded) — caller should render 500,
// not 404 (issue #1631).
func (s *Server) computeNodeReach(ctx context.Context, pubkey string, days int) (NodeReachResponse, bool, error) {
	if s.store == nil || s.db == nil || s.db.conn == nil {
		return NodeReachResponse{}, false, nil
	}
	// An incomplete lookup table (interrupted node-cache load, or an
	// interrupted observers enrichment) is a backend failure, not a node
	// with no neighbours: returning it as ok would cache a report with
	// missing links or blanked observer names for the full response TTL,
	// outliving the DB's recovery (#593 round-2 review F2/F3).
	nodeMap, mapOK := s.buildNodeInfoMapOK()
	if !mapOK {
		return NodeReachResponse{}, false, errors.New("reach: node lookup table incomplete (interrupted read)")
	}
	self, found := nodeMap[pubkey]
	if !found {
		return NodeReachResponse{}, false, nil
	}
	_, pm, pmOK := s.store.getCachedNodesAndPMOK()
	if !pmOK {
		return NodeReachResponse{}, false, errors.New("reach: node snapshot unavailable (interrupted read)")
	}
	tokens := reliableTokens(pubkey, pm)

	since := time.Now().UTC().Add(-time.Duration(days) * 24 * time.Hour)
	window := NodeReachWindow{Days: days, Since: since.Format(time.RFC3339)}

	var d dirCounts
	if len(tokens) > 0 {
		rows, selection, err := s.scanReachRows(ctx, tokens, since.Unix())
		if err != nil {
			return NodeReachResponse{}, false, err
		}
		window.Truncated = selection.truncated
		window.NewestFirst = selection.newestFirst
		d = attributeDirections(rows, tokens, pubkey, newResolver(pm))
	} else {
		d = dirCounts{we: map[string]int{}, they: map[string]int{}, obs: map[string]obsAgg{}}
	}

	// importance: the all-time neighbour degree + rank are NOT computed here —
	// the handler applies them from the shared rank view (applyReachRank) at
	// serve time, so a cached report always carries the leaderboard's rank.

	// node first_seen comes from nodeInfo (buildNodeInfoMap folds it in via a
	// single bulk SELECT). Missing → empty string (the node may be
	// observer-only or pre-first_seen-schema).
	firstSeen := self.FirstSeen

	// assemble links
	links := make([]NodeReachLink, 0, len(d.we)+len(d.they))
	bidir := 0
	seen := make(map[string]bool, len(d.we)+len(d.they))
	for pk := range d.we {
		seen[pk] = true
	}
	for pk := range d.they {
		seen[pk] = true
	}
	for pk := range seen {
		we, they := d.we[pk], d.they[pk]
		info := nodeMap[pk]
		lat, lon := gpsPtrs(info)
		var dist *float64
		if self.HasGPS && info.HasGPS {
			dist = fptr(haversineKm(self.Lat, self.Lon, info.Lat, info.Lon))
		}
		b := we > 0 && they > 0
		if b {
			bidir++
		}
		links = append(links, NodeReachLink{
			Pubkey: pk, Name: info.Name, Role: info.Role, Lat: lat, Lon: lon,
			WeHear: we, TheyHear: they, Bottleneck: min(we, they), Bidir: b, DistanceKm: dist,
		})
	}
	sort.Slice(links, func(i, j int) bool {
		if links[i].Bidir != links[j].Bidir {
			return links[i].Bidir
		}
		if links[i].Bottleneck != links[j].Bottleneck {
			return links[i].Bottleneck > links[j].Bottleneck
		}
		return links[i].WeHear+links[i].TheyHear > links[j].WeHear+links[j].TheyHear
	})

	// direct observers
	directObs := make([]NodeReachObserver, 0, len(d.obs))
	for pk, a := range d.obs {
		info := nodeMap[pk]
		lat, lon := gpsPtrs(info)
		var avg, dist *float64
		if a.snrN > 0 {
			avg = fptr(a.snrSum / float64(a.snrN))
		}
		if self.HasGPS && info.HasGPS {
			dist = fptr(haversineKm(self.Lat, self.Lon, info.Lat, info.Lon))
		}
		directObs = append(directObs, NodeReachObserver{
			Pubkey: pk, Name: info.Name, Count: a.count, AvgSNR: avg, Lat: lat, Lon: lon, DistanceKm: dist,
		})
	}
	sort.Slice(directObs, func(i, j int) bool { return directObs[i].Count > directObs[j].Count })

	toks := make([]string, 0, len(tokens))
	for t := range tokens {
		toks = append(toks, t)
	}
	sort.Strings(toks)

	selfLat, selfLon := gpsPtrs(self)
	return NodeReachResponse{
		Node: NodeReachInfo{Pubkey: pubkey, Name: self.Name, Role: self.Role,
			Lat: selfLat, Lon: selfLon, FirstSeen: firstSeen},
		Window:         window,
		ReliableTokens: toks,
		Importance: NodeReachImportance{
			RelayObservations: d.relay, BidirectionalLinks: bidir, DirectObservers: len(directObs),
		},
		DirectObservers: directObs,
		Links:           links,
	}, true, nil
}

// reachScanSelection carries the actual provenance of the final result.
// The live DB's schema flag may be healed while a V2 scan is in flight;
// its later value is not evidence that the scan used newest-first ordering.
type reachScanSelection struct {
	truncated   bool
	newestFirst bool
}

// scanReachRows reads windowed observations whose path contains any reliable
// token, with the originator + observer + snr needed for attribution. Observer
// id and originator pubkey are lowercased in SQL (not per row), the path slice
// is uppercased in place (no second allocation), and the result is hard-capped
// at reachScanRowLimit. The metadata describes whether another matching row
// exists and whether a truncated selection came from the ordered retry.
//
// For V3, keep the existing unordered scan unless it actually hits the cap.
// Only then repeat the bounded query newest first; the first scan is solely
// the trigger, never evidence to mix into the retry. Each query has its own
// SQLite read snapshot, so the retry's rows AND truncation flag are final
// (retention may even make the retry uncapped).
//
// The first scan must stay unordered: SQLite steps to the next rowid without a
// new b-tree search only in ascending order, so always reading newest first
// makes ordinary requests 19-38 % slower on data inserted in time order. The
// price is paid by capped requests: about 2x the time when matches are spread
// evenly, 4x in the worst layout measured, and more the closer they are packed
// in the old end of the window, because the retry must walk past the quiet
// recent part first (never more than one walk of the window). V2's mixed legacy timestamp
// formats keep the existing unordered selection rather than sorting the
// whole window by a normalized expression. (#1418)
//
// Returns a non-nil error if the underlying QueryContext or rows.Err() fails;
// callers MUST treat that as a 500 (issue #1631 — previously the error was
// swallowed, surfacing a transient DB failure as a misleading 404 / empty
// reach to operators).
func (s *Server) scanReachRows(ctx context.Context, tokens map[string]bool, sinceEpoch int64) ([]pathRow, reachScanSelection, error) {
	if len(tokens) == 0 {
		return nil, reachScanSelection{}, nil // defensive: an empty LIKE chain would render `AND ()` (SQL error)
	}
	// #2114: a window the packet store covers selects its rows there.
	if rows, sel, ok := s.reachRowsFromMemory(ctx, tokens, sinceEpoch); ok {
		return rows, sel, nil
	}
	reachDBScans.Add(1)
	v3 := s.db.isV3()
	rows, truncated, err := s.scanReachRowsOnce(ctx, tokens, sinceEpoch, v3, false, nil)
	if err != nil || !truncated || !v3 {
		if err != nil {
			return nil, reachScanSelection{}, err
		}
		return sortedPathRows(rows), reachScanSelection{truncated: truncated}, nil
	}
	// The first query has closed its Rows. Release its path references and
	// reuse the capped slice for the retry, without an extra retained result
	// or attribution pass. A retry failure must never serve the old rows.
	clear(rows)
	rows, truncated, err = s.scanReachRowsOnce(ctx, tokens, sinceEpoch, v3, true, rows[:0])
	if err != nil {
		return nil, reachScanSelection{}, err
	}
	return sortedPathRows(rows), reachScanSelection{truncated: truncated, newestFirst: truncated}, nil
}

// reachLikeClause is the scan's path test: one o.path_json LIKE '%"TOK"%' per
// token, ORed, with its arguments. Tokens are sorted so the SQL text is
// byte-stable across requests with the same token set, which preserves the
// driver's prepared-statement cache and keeps query plans reproducible
// (Independent r2 #3). The memory selection (#2114) reads with the same test.
func reachLikeClause(tokens map[string]bool) (string, []interface{}) {
	toks := make([]string, 0, len(tokens))
	for tok := range tokens {
		toks = append(toks, tok)
	}
	sort.Strings(toks)
	likes := make([]string, 0, len(toks))
	args := make([]interface{}, 0, len(toks))
	for _, tok := range toks {
		likes = append(likes, "o.path_json LIKE ?")
		args = append(args, "%\""+tok+"\"%")
	}
	return strings.Join(likes, " OR "), args
}

// scanReachRowsOnce runs one bounded scan. Rows carry their observation id:
// scanReachRows hands them to attribution in id order, as the memory
// selection does (#2114), so both add the SNRs in the same order.
func (s *Server) scanReachRowsOnce(ctx context.Context, tokens map[string]bool, sinceEpoch int64, v3, newestFirst bool, out []reachIDRow) ([]reachIDRow, bool, error) {
	like, likeArgs := reachLikeClause(tokens)
	args := append([]interface{}{sinceEpoch}, likeArgs...)
	observerID, observerJoin := "o.observer_id", ""
	if v3 {
		observerID, observerJoin = "obs.id", "LEFT JOIN observers obs ON obs.rowid = o.observer_idx"
	}
	// #1371: the SNR as measured (observation_signal.go), in SQL so the
	// scan reads one signal column.
	q := `SELECT o.id, LOWER(COALESCE(` + observerID + `,'')), LOWER(COALESCE(t.from_pubkey,'')), COALESCE(t.payload_type,0), o.path_json, ` + measuredSNRSQL("o.") + `
	      FROM observations o
	      JOIN transmissions t ON t.id = o.transmission_id
	      ` + observerJoin + `
	      WHERE ` + observationEpochSQLForSchema(v3) + ` >= ? AND (` + like + `)`
	if newestFirst {
		// V3's integer timestamp index supports the reverse walk, with the
		// INTEGER PRIMARY KEY (rowid) as the deterministic timestamp tie break.
		q += ` ORDER BY o.timestamp DESC, o.id DESC`
	}
	q += `
	      LIMIT ?`
	args = append(args, reachScanRowLimit+1)
	rows, err := s.db.conn.QueryContext(ctx, q, args...)
	if err != nil {
		log.Printf("[reach] scan query failed: %v", err)
		return nil, false, err
	}
	defer rows.Close()
	// Modest preallocation: most nodes return far fewer than the cap, so seed a
	// reasonable capacity rather than reserving reachScanRowLimit up front.
	if out == nil {
		out = make([]reachIDRow, 0, 2048)
	}
	var skipped int // malformed/empty rows discarded — surfaced below so ingest bugs aren't silent
	truncated := false
	for scanned := 0; rows.Next(); scanned++ {
		// Count SQL matches before decoding. A discarded row still used
		// part of the budget. The extra row is never attributed.
		if scanned == reachScanRowLimit {
			truncated = true
			break
		}
		var id int
		var oid, fpk, pj string
		var pt int
		var snr sql.NullFloat64
		if err := rows.Scan(&id, &oid, &fpk, &pt, &pj, &snr); err != nil {
			skipped++
			continue
		}
		path := parsePathTokens(pj)
		if len(path) == 0 {
			skipped++
			continue
		}
		pr := reachIDRow{id: id, pathRow: pathRow{observerPK: oid, fromPubkey: fpk, payloadType: pt, path: path}}
		if snr.Valid {
			pr.snr = snr.Float64
			pr.snrValid = true
		}
		out = append(out, pr)
	}
	if skipped > 0 {
		log.Printf("[reach] scan discarded %d malformed/empty rows (kept %d)", skipped, len(out))
	}
	if err := rows.Err(); err != nil {
		log.Printf("[reach] scan rows iteration failed: %v", err)
		return nil, false, err
	}
	return out, truncated, nil
}
