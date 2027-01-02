package main

// #1808 M1: GET /api/prefix/suggest and GET /api/prefix/check, the Prefix
// API other sites (and, from M2, the Prefix Tool) ask which repeater key
// prefix is free where a new repeater will stand. The rule is
// prefix_place.go's; this file is the contract: parameters, errors, the
// two limits and the response structs (v1: fields are only ever added).
//
// There is no field for a private key. Any near, key, prefix or keep value
// longer than a public key (64 hex digits) is refused, and the access log
// writes /api/prefix/* without its query string (access_log.go), so no
// point and nothing pasted is stored next to the caller's address.

import (
	"encoding/json"
	"math"
	"math/rand/v2"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meshcore-analyzer/configkey"
)

// PrefixAPIConfig is prefixApi in config.json. Read from the canonical
// keys only (readPrefixAPIConfig); an invalid value keeps its default.
type PrefixAPIConfig struct {
	Enabled bool `json:"enabled"`
	// PerMinute: requests per minute per client address (IPv6 per /64); 0
	// turns it off. Not enforced behind an untrusted local proxy
	// (webSocket.trustedProxies), where GlobalPerMinute still holds.
	PerMinute int `json:"perMinute"`
	// GlobalPerMinute: one budget for every caller together; 0 turns it off.
	GlobalPerMinute int `json:"globalPerMinute"`
	// DefaultReachKm: the reach without reach=, never above the site limit.
	DefaultReachKm int `json:"defaultReachKm"`
	// InactiveDays: archived repeaters last seen this recently count.
	InactiveDays int `json:"inactiveDays"`
	// MaxCount: the most suggestions one answer gives (at most 10).
	MaxCount int `json:"maxCount"`
}

const (
	prefixMaxCountLimit   = 10
	prefixMaxInactiveDays = 3650
	prefixDefaultCount    = 5
	// prefixMaxValueLen: the longest near/key/prefix/keep value taken. A
	// public key is 64 hex digits; a MeshCore private key is 128.
	prefixMaxValueLen = 64
)

func (c *Config) prefixAPIConfig() PrefixAPIConfig {
	if c != nil && c.PrefixAPI != nil {
		return *c.PrefixAPI
	}
	return PrefixAPIConfig{Enabled: true, PerMinute: 60, GlobalPerMinute: 1200, DefaultReachKm: 50, InactiveDays: 30, MaxCount: 10}
}

func readPrefixAPIConfig(keys *configkey.Doc, logf func(string, ...interface{})) *PrefixAPIConfig {
	const name = "prefixApi"
	raw := keys.Get(name)
	if raw == nil {
		return nil
	}
	var section map[string]json.RawMessage
	if kioskDecode(raw, &section) != nil {
		logf("[config] %s must be an object, using defaults", name)
		return nil
	}
	c := (*Config)(nil).prefixAPIConfig()
	get := func(key string, dst interface{}, valid func() bool) bool {
		raw := keys.Get(name, key)
		if raw == nil {
			return false
		}
		if kioskDecode(raw, dst) != nil || !valid() {
			logf("[config] invalid %s.%s, using default", name, key)
			return false
		}
		return true
	}
	var on bool
	if get("enabled", &on, func() bool { return true }) {
		c.Enabled = on
	}
	var f float64
	whole := func(lo, hi float64) func() bool {
		return func() bool { return f == math.Trunc(f) && f >= lo && f <= hi }
	}
	if get("perMinute", &f, whole(0, 1e6)) {
		c.PerMinute = int(f)
	}
	if get("globalPerMinute", &f, whole(0, 1e7)) {
		c.GlobalPerMinute = int(f)
	}
	if get("defaultReachKm", &f, whole(prefixReachMinKm, 2000)) {
		c.DefaultReachKm = int(f)
	}
	if get("inactiveDays", &f, whole(0, prefixMaxInactiveDays)) {
		c.InactiveDays = int(f)
	}
	if get("maxCount", &f, whole(1, prefixMaxCountLimit)) {
		c.MaxCount = int(f)
	}
	return &c
}

// --- The v1 response structs ---

type PrefixPlace struct {
	Kind string   `json:"kind"`           // point | postnr | kommune | node
	Code string   `json:"code,omitempty"` // postnr (a street postcode: its group's) or kommune code
	Name string   `json:"name,omitempty"` // DAGI name, or the node's name
	Lat  *float64 `json:"lat"`            // the point measured from, 3 decimals; null: a node without a position
	Lon  *float64 `json:"lon"`
}

type PrefixRule struct {
	ReachKm      int  `json:"reach_km"`
	ReachMaxKm   int  `json:"reach_max_km"`  // the site limit (maxHopDist)
	Neighbours   bool `json:"neighbours"`    // two hops in the neighbour graph counted (kind node only)
	InactiveDays int  `json:"inactive_days"` // archived repeaters seen this recently count
}

type PrefixCounts struct {
	InReach   int `json:"in_reach"`
	Outside   int `json:"outside"`
	NotJudged int `json:"not_judged"` // repeaters with no known distance (hidden ones are never counted)
}

type PrefixFirstBytes struct {
	FreeHere          int `json:"free_here"`
	HeldOnlyNotJudged int `json:"held_only_not_judged"`
	FreeNetwork       int `json:"free_network"`
	Usable            int `json:"usable"` // 254
}

type PrefixFree struct {
	Bytes  int `json:"bytes"`
	Free   int `json:"free"`
	Usable int `json:"usable"` // 256^bytes minus the 00/FF first bytes
}

type PrefixHolder struct {
	PublicKey string   `json:"public_key"`
	Name      string   `json:"name"`
	Km        *float64 `json:"km"`             // 1 decimal; null: no known distance
	Hops      *int     `json:"hops,omitempty"` // 1 | 2 when heard
	Why       string   `json:"why"`            // distance | neighbours | distance+neighbours | picked | outside | no_position
}

type PrefixSuggestion struct {
	Prefix        string         `json:"prefix"`
	FirstByteFree bool           `json:"first_byte_free"`
	NearestSameKm *float64       `json:"nearest_same_km"`   // nearest listed holder of the same prefix, any distance
	Outside       []PrefixHolder `json:"outside,omitempty"` // at most 5, nearest first
}

type PrefixSuggestResponse struct {
	V           int                `json:"v"`
	Place       PrefixPlace        `json:"place"`
	Rule        PrefixRule         `json:"rule"`
	Counts      PrefixCounts       `json:"counts"`
	FirstBytes  PrefixFirstBytes   `json:"first_bytes"`
	Free        PrefixFree         `json:"free"`
	Suggestions []PrefixSuggestion `json:"suggestions"`
}

type PrefixCheckResult struct {
	Bytes         int            `json:"bytes"`
	Prefix        string         `json:"prefix"`
	Status        string         `json:"status"`   // free | taken | not_judged
	Reserved      bool           `json:"reserved"` // first byte 00/FF: never free
	FirstByteFree bool           `json:"first_byte_free"`
	NearestSameKm *float64       `json:"nearest_same_km"`
	InReach       []PrefixHolder `json:"in_reach"`
	Outside       []PrefixHolder `json:"outside"` // at most 20, nearest first
	OutsideTotal  int            `json:"outside_total"`
	NotJudged     []PrefixHolder `json:"not_judged"`
}

type PrefixCheckResponse struct {
	V       int                 `json:"v"`
	Place   PrefixPlace         `json:"place"`
	Rule    PrefixRule          `json:"rule"`
	Counts  PrefixCounts        `json:"counts"`
	Results []PrefixCheckResult `json:"results"`
}

// PrefixAPIError is the error body: the shared ApiError message plus a
// stable machine-readable code.
type PrefixAPIError struct {
	Error string `json:"error"`
	Code  string `json:"code"`
}

// --- The service ---

// prefixAPI holds the limits, the current index and the answer cache.
type prefixAPI struct {
	cfg    PrefixAPIConfig
	perIP  *ipRateLimiter
	global *ipRateLimiter
	rng    func(n int) int

	mu    sync.Mutex
	ix    *prefixIndex
	ixKey prefixIndexKey
	gen   uint64
	cache *prefixLRU

	// kommuneLabel: each kommune's label point, worked out on first use;
	// at most one entry per kommune of the DAGI asset.
	kommuneMu    sync.Mutex
	kommuneLabel map[int32][2]float64
}

// prefixIndexKey is what the index is built from; any change rebuilds it.
type prefixIndexKey struct {
	nodes    *nodeInfo
	nNodes   int
	inactive *propInactiveSnapshot
	hidden   uint64 // hidden key epoch: not the snapshot, republished each poll
	vis      visibilityGen
	graph    *neighborGraphCacheEntry
	geo      *GeoFilterConfig
}

const prefixGlobalKey = "all"

func newPrefixAPI(cfg *Config) *prefixAPI {
	c := cfg.prefixAPIConfig()
	var trusted []string
	if cfg != nil {
		trusted = cfg.WSTrustedProxies()
	}
	return &prefixAPI{
		cfg:          c,
		perIP:        newIPRateLimiter("prefix-api", "prefixApi.perMinute", c.PerMinute, parseCIDRListQuiet(trusted), nil),
		global:       newKeyedRateLimiter(c.GlobalPerMinute, time.Minute),
		rng:          rand.IntN,
		cache:        newPrefixLRU(prefixCacheMax, prefixCacheMaxBytes),
		kommuneLabel: map[int32][2]float64{},
	}
}

// refuseUncleanPrefixPath answers 400 bad_path to a request whose path
// mux would clean to one under /api/prefix (//api/prefix/…, /api/./prefix/…,
// /api/prefix/../prefix/…). mux answers those with a 301 whose Location
// repeats the query, a pasted private key included, before the handler can
// refuse it (PR#2079 review F3). Every other path goes to next untouched,
// redirects included; a clean path costs one scan and no allocation.
func refuseUncleanPrefixPath(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if p := r.URL.Path; p != "" && p[0] == '/' && !isCleanPath(p) {
			if c := path.Clean(p); len(c) >= len(prefixAPIPath) && strings.EqualFold(c[:len(prefixAPIPath)], prefixAPIPath) {
				writePrefixError(w, http.StatusBadRequest, "bad_path", "send the clean path: /api/prefix/suggest or /api/prefix/check")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func writePrefixError(w http.ResponseWriter, status int, code, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(PrefixAPIError{Error: msg, Code: code})
}

type prefixErr struct {
	status    int
	code, msg string
}

func badPrefixReq(code, msg string) *prefixErr { return &prefixErr{http.StatusBadRequest, code, msg} }

// allow charges one request to the caller's address, then to the global
// budget; a refusal by the global budget gives the address its charge back.
func (p *prefixAPI) allow(w http.ResponseWriter, r *http.Request) bool {
	ok, wait := p.perIP.allow(r)
	if ok {
		if ok, wait = p.global.allowKey(prefixGlobalKey); !ok {
			p.perIP.refund(r)
		}
	}
	if !ok {
		setRetryAfter(w, wait)
		writePrefixError(w, http.StatusTooManyRequests, "rate_limited", "rate limit exceeded; retry after the Retry-After seconds")
	}
	return ok
}

// prefixIndexNow is the index over the current node snapshot, rebuilt
// when an input moved; ok=false while there is no complete snapshot: no
// node list, or with inactiveDays on no usable archive snapshot (a failed
// read with none before it, or the last good one nodeDays old or older:
// propInactiveUsable, checked here on every request and before the cache,
// since the pointer stays while nothing refreshes) even after reading the
// archive again. A legacy database without inactive_nodes has an empty
// snapshot, which is usable.
func (s *Server) prefixIndexNow() (*prefixIndex, uint64, bool) {
	p := s.prefix
	if s.store == nil {
		return nil, 0, false
	}
	nodes, pm, ok := s.store.getCachedNodesAndPMOK()
	if !ok {
		return nil, 0, false
	}
	key := prefixIndexKey{nNodes: len(nodes), hidden: s.hiddenKeyEpoch(),
		vis: currentVisibilityGen(s.cfg), graph: s.neighborGraphCache.ptr.Load()}
	if len(nodes) > 0 {
		key.nodes = &nodes[0]
	}
	if s.store.prop != nil {
		key.inactive = s.store.prop.inactive.Load()
	}
	if p.cfg.InactiveDays > 0 && !s.store.propInactiveUsable(key.inactive) {
		// No usable archive: read it now rather than wait for an ingested
		// packet (a failed read at startup, or a site that ingested nothing
		// for nodeDays). Only such a request reads, at most once per retry
		// delay (the refresh's backoff, at most nodeCacheTTL), and never
		// waits for a read already running.
		if s.store.prop == nil {
			return nil, 0, false
		}
		s.store.tryRefreshPropInactive()
		if key.inactive = s.store.prop.inactive.Load(); !s.store.propInactiveUsable(key.inactive) {
			return nil, 0, false
		}
	}
	s.cfgMu.RLock()
	key.geo = s.cfg.GeoFilter
	s.cfgMu.RUnlock()
	p.mu.Lock()
	if p.ix != nil && p.ixKey == key {
		ix, gen := p.ix, p.gen
		p.mu.Unlock()
		return ix, gen, true
	}
	p.mu.Unlock()
	// Built outside the lock: two requests may both build one (O(n), well
	// under a millisecond at 2,000 repeaters).
	ix := buildPrefixIndex(s.prefixIndexInput(nodes, pm.unreadRows(), key))
	if cur, _, _ := s.store.getCachedNodesAndPMOK(); len(cur) != key.nNodes || (len(cur) > 0 && &cur[0] != key.nodes) {
		// The snapshot moved during the build: answer this request from
		// its index, uncached (gen 0), and never store it over a newer one.
		return ix, 0, true
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ix == nil || p.ixKey != key {
		p.ix, p.ixKey = ix, key
		p.gen++
		p.cache.clear()
	}
	return p.ix, p.gen, true
}

// prefixIndexInput collects the repeaters the rule counts: the node
// snapshot's and the archived ones seen within inactiveDays, each hidden
// or not by the request predicate of aggregate views, and listed or not by
// the node list's geo_filter. A row whose metadata failed to scan (unread:
// the node snapshot's; the archive's own) keeps its key and role without
// a position, so a repeater blocks as not judged; a role that cannot be
// read blocks as not judged too, but is never named or placed. A row whose
// name cannot be read is hidden: it cannot be shown not to be a hidden
// repeater, so it blocks at every place and is never counted.
//
// A key the last good archive read saw in nodes that is in neither list
// now moved to the archive after that read, as its nodes row was then: it
// counts as that row archived (within inactiveDays). Its archive row in
// that read, if any, predates the move (a node that came back keeps its
// old row) and is not used. A key that read has no row for (a veto key a
// failed refresh added) is hidden until the next good read: nothing is
// known of it.
func (s *Server) prefixIndexInput(nodes []nodeInfo, unread []unreadNode, key prefixIndexKey) prefixIndexInput {
	hidden := s.hiddenIdentities()
	gf := s.getGeoFilter()
	applyGeo := gf != nil && !s.cfg.GeoFilterExemptNodeList
	in := prefixIndexInput{HasGraph: key.graph != nil}
	if key.graph != nil {
		in.Edges = key.graph.resp.Edges
	}
	if hidden != nil {
		in.IsHidden = hidden.hidesKey
	}
	seen := make(map[string]bool, len(nodes))
	// A key counts once, as the snapshot has it: an archived repeater row
	// of a key that is active now in another role is left out.
	add := func(n *nodeInfo) {
		k := strings.ToLower(n.PublicKey)
		if seen[k] {
			return
		}
		seen[k] = true
		if n.Role != "repeater" {
			return
		}
		src := prefixSource{Key: k, Name: n.Name, Lat: n.Lat, Lon: n.Lon,
			HasPos: n.HasGPS && isValidNodePosition(n.Lat, n.Lon), Hidden: hidden.hidesNode(n), Listed: true}
		if applyGeo && src.HasPos && !NodePassesGeoFilter(n.Lat, n.Lon, gf) {
			src.Listed = false
		}
		in.Repeaters = append(in.Repeaters, src)
	}
	addUnread := func(u *unreadNode) {
		k := strings.ToLower(u.PublicKey)
		if seen[k] {
			return
		}
		seen[k] = true
		if u.RoleOK && u.Role != "repeater" {
			return
		}
		src := prefixSource{Key: k, Listed: u.RoleOK,
			Hidden: !u.NameOK || hidden.hidesNode(&nodeInfo{PublicKey: u.PublicKey, Name: u.Name, Role: u.Role})}
		if u.RoleOK {
			src.Name = u.Name
		}
		in.Repeaters = append(in.Repeaters, src)
	}
	for i := range nodes {
		add(&nodes[i])
	}
	for i := range unread {
		addUnread(&unread[i])
	}
	days := s.prefix.cfg.InactiveDays
	if days <= 0 || key.inactive == nil {
		return in
	}
	inDays := func(seen time.Time) bool {
		// An unknown last-seen time does not yield its prefix (#1811).
		return seen.IsZero() || time.Since(seen) <= time.Duration(days)*24*time.Hour
	}
	var unreadArc map[string]*unreadNode
	if len(key.inactive.unread) > 0 {
		unreadArc = make(map[string]*unreadNode, len(key.inactive.unread))
		for i := range key.inactive.unread {
			u := &key.inactive.unread[i]
			unreadArc[strings.ToLower(u.PublicKey)] = u
		}
	}
	for i := range key.inactive.nodes {
		n := &key.inactive.nodes[i]
		k := strings.ToLower(n.PublicKey)
		if _, act := key.inactive.activeKeys[k]; act {
			// Active at the read: this row is older than that (below).
			continue
		}
		switch u := unreadArc[k]; {
		case u != nil && inDays(u.LastSeen):
			addUnread(u)
		case u == nil && inDays(n.LastSeen):
			add(n)
		}
	}
	// Active at the read and in neither list now: moved since the read, as
	// its row at the read. In nodes order, so the index is stable.
	for i := range key.inactive.active {
		if n := &key.inactive.active[i]; inDays(n.LastSeen) {
			add(n)
		} else {
			seen[strings.ToLower(n.PublicKey)] = true
		}
	}
	for i := range key.inactive.activeUnread {
		if u := &key.inactive.activeUnread[i]; inDays(u.LastSeen) {
			addUnread(u)
		} else {
			seen[strings.ToLower(u.PublicKey)] = true
		}
	}
	var unknown []string
	for k := range key.inactive.activeKeys {
		if !seen[k] {
			unknown = append(unknown, k)
		}
	}
	sort.Strings(unknown) // a stable index whatever the map's order
	for _, k := range unknown {
		addUnread(&unreadNode{PublicKey: k}) // nothing known: hidden
	}
	return in
}

var (
	prefixCoordRe = regexp.MustCompile(`^-?\d{1,3}(\.\d+)?$`)
	prefixReachRe = regexp.MustCompile(`^\d+(\.\d+)?$`)
	prefixCodeRe  = regexp.MustCompile(`^\d{4}$`)
	prefixHexRe   = regexp.MustCompile(`^[0-9A-Fa-f]*$`)
)

// prefixPlaceParams are the place parameters and the place kind of each.
var prefixPlaceParams = [...]struct{ param, kind string }{
	{"at", "point"}, {"postnr", "postnr"}, {"kommune", "kommune"}, {"near", "node"},
}

func round3(v float64) float64 { return math.Round(v*1000) / 1000 }

// prefixParams are a request's parameters, checked before the index.
type prefixParams struct {
	kind    string // point | postnr | kommune | node
	lat     float64
	lon     float64
	code    string
	node    string
	reachKm int
	bytes   int
	count   int
	keep    string
	prefix  string // check
	key     string // check
}

func (s *Server) parsePrefixParams(q url.Values, check bool) (prefixParams, *prefixErr) {
	var pp prefixParams
	for _, k := range []string{"near", "key", "prefix", "keep"} {
		for _, v := range q[k] {
			if len(v) > prefixMaxValueLen {
				return pp, badPrefixReq("private_key_refused",
					"a value longer than a public key (64 hex digits) is refused: never send a private key, send the 64-hex public key only")
			}
		}
	}
	places := 0
	for _, k := range prefixPlaceParams {
		if q.Get(k.param) != "" {
			places++
			pp.kind = k.kind
		}
	}
	switch {
	case places == 0:
		return pp, badPrefixReq("place_missing", "give one place: at=<lat>,<lon>, postnr=, kommune= or near=<public key>")
	case places > 1:
		return pp, badPrefixReq("place_ambiguous", "give exactly one place: at, postnr, kommune or near")
	}
	switch pp.kind {
	case "point":
		parts := strings.Split(q.Get("at"), ",")
		if len(parts) != 2 || !prefixCoordRe.MatchString(strings.TrimSpace(parts[0])) || !prefixCoordRe.MatchString(strings.TrimSpace(parts[1])) {
			return pp, badPrefixReq("bad_point", "at must be <lat>,<lon> in decimal degrees")
		}
		lat, _ := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
		lon, _ := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
		pp.lat, pp.lon = round3(lat), round3(lon)
		if !isValidNodePosition(pp.lat, pp.lon) {
			return pp, badPrefixReq("bad_point", "at is out of range or 0,0")
		}
	case "postnr", "kommune":
		pp.code = q.Get(pp.kind)
		if !prefixCodeRe.MatchString(pp.code) {
			return pp, badPrefixReq("bad_place", pp.kind+" must be 4 digits")
		}
	case "node":
		pp.node = strings.ToLower(q.Get("near"))
		if !isFullPubkey(pp.node) {
			return pp, badPrefixReq("bad_node", "near must be a 64-hex public key")
		}
	}
	site := prefixSiteReachKm(s.cfg.MaxHopDist)
	pp.reachKm = prefixDefaultReach(s.prefix.cfg.DefaultReachKm, s.cfg.MaxHopDist)
	if v := q.Get("reach"); v != "" {
		f, err := strconv.ParseFloat(v, 64)
		r := int(math.Round(f))
		if !prefixReachRe.MatchString(v) || err != nil || r < prefixReachMinKm || r > site {
			return pp, badPrefixReq("bad_reach", "reach must be whole km from 1 to "+strconv.Itoa(site))
		}
		pp.reachKm = r
	}
	if check {
		pfx, key := q.Get("prefix"), q.Get("key")
		switch {
		case (pfx == "") == (key == ""):
			return pp, badPrefixReq("bad_prefix", "give one of prefix (2, 4 or 6 hex digits) or key (a 64-hex public key)")
		case pfx != "":
			if _, _, ok := prefixParseHex(pfx); !ok {
				return pp, badPrefixReq("bad_prefix", "prefix must be 2, 4 or 6 hex digits")
			}
			pp.prefix = strings.ToUpper(pfx)
		default:
			if !isFullPubkey(key) {
				return pp, badPrefixReq("bad_prefix", "key must be a 64-hex public key")
			}
			pp.key = strings.ToLower(key)
		}
		return pp, nil
	}
	pp.bytes = 2
	if v := q.Get("bytes"); v != "" {
		if v != "1" && v != "2" && v != "3" {
			return pp, badPrefixReq("bad_bytes", "bytes must be 1, 2 or 3")
		}
		pp.bytes = int(v[0] - '0')
	}
	maxCount := s.prefix.cfg.MaxCount
	pp.count = min(prefixDefaultCount, maxCount)
	if v := q.Get("count"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 || n > maxCount || !allDigits(v) {
			return pp, badPrefixReq("bad_count", "count must be from 0 to "+strconv.Itoa(maxCount))
		}
		pp.count = n
	}
	if v := q.Get("keep"); v != "" {
		if !prefixHexRe.MatchString(v) {
			return pp, badPrefixReq("bad_prefix", "keep must be hex")
		}
		pp.keep = strings.ToUpper(v)
	}
	return pp, nil
}

// resolvePlace turns the place parameters into the answer's place and the
// rule's query.
func (s *Server) resolvePrefixPlace(pp prefixParams, ix *prefixIndex) (PrefixPlace, prefixQuery, *prefixErr) {
	q := prefixQuery{reachKm: float64(pp.reachKm), self: -1}
	// pt measures from lat,lon as given and echoes them rounded to 3
	// decimals. A point (at=) and a DAGI label are rounded before they get
	// here, so only near= is measured from more than it echoes: the Prefix
	// Tool measures from the picked node's own position, unrounded
	// (analytics.js activePlace), and so does this.
	pt := func(lat, lon float64) (*float64, *float64) {
		q.pos = &[2]float64{lat, lon}
		lat, lon = round3(lat), round3(lon)
		return &lat, &lon
	}
	var pl PrefixPlace
	switch pp.kind {
	case "point":
		pl.Kind = "point"
		pl.Lat, pl.Lon = pt(pp.lat, pp.lon)
	case "postnr", "kommune":
		idx := s.dagiIndex()
		if idx == nil {
			return pl, q, badPrefixReq("place_kind_unsupported", pp.kind+" needs DAGI, which is off on this site")
		}
		pl.Kind = pp.kind
		var lat, lon float64
		var ok bool
		if pp.kind == "postnr" {
			pl.Code, pl.Name, lat, lon, ok = idx.postnummerLabel(pp.code)
		} else {
			pl.Code, pl.Name, lat, lon, ok = s.prefix.kommuneLabelPoint(idx, pp.code)
		}
		if !ok {
			return pl, q, &prefixErr{http.StatusNotFound, "place_unknown", "no such " + pp.kind}
		}
		// Measured from the echoed point, so at=<that point> answers the same.
		pl.Lat, pl.Lon = pt(round3(lat), round3(lon))
	case "node":
		i, ok := ix.byKey[pp.node]
		if !ok {
			return pl, q, &prefixErr{http.StatusNotFound, "node_unknown", "no such repeater"}
		}
		r := &ix.pub[i]
		pl.Kind, pl.Name = "node", r.name
		if r.hasPos {
			pl.Lat, pl.Lon = pt(r.lat, r.lon)
		}
		q.self = i
		if ix.hasGraph {
			q.hops = prefixTwoHops(ix.adj, r.key)
		}
	}
	return pl, q, nil
}

// postnummerLabel is a postnummer's label point (a street postcode's
// group's), with the code and name to show.
func (idx *dagiIndex) postnummerLabel(code string) (key, name string, lat, lon float64, ok bool) {
	li := &idx.layers[DagiPostnummer]
	i, found := li.byCode[code]
	if !found {
		return "", "", 0, 0, false
	}
	if f := &li.features[i]; f.grouped {
		if rep, ok := li.groupRep[f.key]; ok {
			i = rep
		}
	}
	f := &li.features[i]
	return f.key, f.area.Name, f.label[1] * idx.quantum, f.label[0] * idx.quantum, true
}

// kommuneLabelPoint is a kommune's label point, computed on first use (the
// kommune layer has no prepared label; dagiLabelPoint is the postnummer
// rule) and kept: one entry per kommune at most.
func (p *prefixAPI) kommuneLabelPoint(idx *dagiIndex, code string) (key, name string, lat, lon float64, ok bool) {
	li := &idx.layers[DagiKommune]
	i, found := li.byCode[code]
	if !found {
		return "", "", 0, 0, false
	}
	f := &li.features[i]
	p.kommuneMu.Lock()
	pt, have := p.kommuneLabel[i]
	p.kommuneMu.Unlock()
	if !have {
		pt[0], pt[1] = dagiLabelPoint(f, idx.quantum)
		p.kommuneMu.Lock()
		if len(p.kommuneLabel) < len(li.features) {
			p.kommuneLabel[i] = pt
		}
		p.kommuneMu.Unlock()
	}
	return f.key, f.area.Name, pt[1] * idx.quantum, pt[0] * idx.quantum, true
}

// classifyCached is the place's classification, from the cache when the
// same place, reach and index generation was asked for before.
func (p *prefixAPI) classifyCached(ix *prefixIndex, gen uint64, q prefixQuery) *prefixClass {
	k := prefixCacheKey{gen: gen, reach: int(q.reachKm)}
	if q.pos != nil {
		k.hasPos = true
		k.lat, k.lon = int32(math.Round(q.pos[0]*1000)), int32(math.Round(q.pos[1]*1000))
	}
	if q.self >= 0 {
		k.node = ix.pub[q.self].key
	}
	if gen == 0 {
		return ix.classify(q) // an index not stored (prefixIndexNow)
	}
	if c, ok := p.cache.get(k); ok {
		return c
	}
	c := ix.classify(q)
	p.cache.put(k, c)
	return c
}

func (s *Server) handlePrefixSuggest(w http.ResponseWriter, r *http.Request) {
	s.servePrefix(w, r, false)
}

func (s *Server) handlePrefixCheck(w http.ResponseWriter, r *http.Request) {
	s.servePrefix(w, r, true)
}

func (s *Server) servePrefix(w http.ResponseWriter, r *http.Request, check bool) {
	p := s.prefix
	if p == nil || !p.cfg.Enabled {
		writePrefixError(w, http.StatusNotFound, "disabled", "the prefix API is off on this site")
		return
	}
	if !p.allow(w, r) {
		return
	}
	pp, perr := s.parsePrefixParams(r.URL.Query(), check)
	if perr != nil {
		writePrefixError(w, perr.status, perr.code, perr.msg)
		return
	}
	ix, gen, ok := s.prefixIndexNow()
	if !ok {
		writePrefixError(w, http.StatusServiceUnavailable, "not_ready", "the node list is not loaded yet; retry shortly")
		return
	}
	place, q, perr := s.resolvePrefixPlace(pp, ix)
	if perr != nil {
		writePrefixError(w, perr.status, perr.code, perr.msg)
		return
	}
	cls := p.classifyCached(ix, gen, q)
	rule := PrefixRule{ReachKm: pp.reachKm, ReachMaxKm: prefixSiteReachKm(s.cfg.MaxHopDist),
		Neighbours: place.Kind == "node" && ix.hasGraph, InactiveDays: p.cfg.InactiveDays}
	if check {
		resp := PrefixCheckResponse{V: prefixAPIVersion, Place: place, Rule: rule, Counts: cls.counts}
		if pp.key != "" {
			for b := 1; b <= 3; b++ {
				resp.Results = append(resp.Results, ix.check(q, strings.ToUpper(pp.key[:2*b]), b, pp.key))
			}
		} else {
			resp.Results = []PrefixCheckResult{ix.check(q, pp.prefix, len(pp.prefix)/2, "")}
		}
		// private: a shared cache would keep naming a repeater for up to a
		// minute after it is hidden; the caller's own cache may keep it.
		w.Header().Set("Cache-Control", "private, max-age=60")
		writeJSON(w, resp)
		return
	}
	sug, free := ix.suggest(q, cls, pp.bytes, pp.count, pp.keep, p.rng)
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, PrefixSuggestResponse{V: prefixAPIVersion, Place: place, Rule: rule, Counts: cls.counts,
		FirstBytes: cls.firstBytes, Free: free, Suggestions: sug})
}
