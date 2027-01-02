package main

import (
	"encoding/hex"
	"errors"
	"maps"
	"math"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gorilla/mux"
)

// GET /api/nodes/{pubkey}/requests. Counts belong to bytes. Neither a
// second possible receiver nor a second login duplicates a count.
type RepeaterRequestStats struct {
	Prefix          string  `json:"prefix"`
	WindowDays      int     `json:"windowDays"`
	CoverageHours   int     `json:"coverageHours"`
	Requests        uint32  `json:"requests"`
	Logins          uint32  `json:"logins"`
	Responses       uint32  `json:"responses"`
	LoginsPerDay    float64 `json:"loginsPerDay"`
	ResponsesPerDay float64 `json:"responsesPerDay"`
	Flood           uint32  `json:"flood"`
	Direct          uint32  `json:"direct"`
	Relays          uint32  `json:"relays"`
	RequestRates
	Percentile         float64       `json:"percentile"`
	Ambiguous          bool          `json:"ambiguous"`
	SharedPrefix       []RequestPeer `json:"sharedPrefix"`
	DistinctRequesters int           `json:"distinctRequesters"`
	Requesters         []Requester   `json:"requesters"`
	Incomplete         bool          `json:"incomplete"`
	// #1769: what the routes say about which node was asked.
	Receiver RequestReceiverEvidence `json:"receiver"`
}

type RequestPeer struct {
	Pubkey string `json:"pubkey"`
	Name   string `json:"name"`
	Role   string `json:"role"`
	// Shown although hiddenNamePrefixes hides it: only in
	// GET /api/analytics/requests (#1548), never on a node page.
	NameHidden bool `json:"nameHidden,omitempty"`
}

type RequestRates struct {
	RequestsPerDay  float64 `json:"requestsPerDay"`
	FloodShare      float64 `json:"floodShare"`
	AirtimeMsPerDay float64 `json:"airtimeMsPerDay"`
}

func (v requestCounts) rates(days float64) *RequestRates {
	return &RequestRates{
		RequestsPerDay:  float64(v.requests) / days,
		FloodShare:      float64(v.flood) / float64(max(v.requests, 1)),
		AirtimeMsPerDay: float64(v.airtime) / float64(time.Millisecond) / days,
	}
}

type RequesterIdentity struct {
	Pubkey    string `json:"pubkey"`
	Name      string `json:"name"`
	KnownExit bool   `json:"knownExit"`
	MatchedBy string `json:"matchedBy"` // probable association, never authenticated sender identity
	// As RequestPeer.NameHidden: only in GET /api/analytics/requests.
	NameHidden bool `json:"nameHidden,omitempty"`
}

type Requester struct {
	Prefix   string `json:"prefix"`
	Requests uint32 `json:"requests"`
	*RequestRates
	*RequesterIdentity
	SharedPrefix bool                `json:"sharedPrefix,omitempty"`
	Candidates   []RequesterIdentity `json:"candidates,omitempty"`
}

// One immutable snapshot for all destinations. The identity guard is
// deliberately outside the cache so a rename or blacklist takes effect
// on the next request.
type requestSnapshot struct {
	at            time.Time
	coverageHours int
	totals        *[256]requestSummary
	senders       *[256]senderSummary
	nodes         map[string]RequestPeer
	peers         [256][]string
	repeaters     [256]int
	unlisted      [256]bool
	exits         map[string]bool
	// #1769: the window's resolved last hops, and the first_seen of the
	// nodes a ruling out can concern (requestFirstSeen).
	hopFacts  map[uint32]requestHopFact
	firstSeen map[string]int64
	// #2064: per receiver byte, the last hops that point to one to three
	// nodes; visibility is applied per request (probableReceivers).
	guesses *[256][]requestGuessRoute
}

// Request counters outlive packet-store evictions. Use the #509 verified
// startup edge, rather than the moving in-memory retention floor or the
// presence of sparse hourly buckets, or the time the startup poll cursors
// were read, whichever is earlier: live ingest feeds every later
// transmission, so coverage also grows after a start that proved nothing
// (#1458). Count included UTC hours whose start is covered; the current
// hour is still in progress. Zero means no complete bucket start is proven.
// Read the proof before aggregating the ring so a concurrent background
// load cannot certify a snapshot taken before it.
func (s *PacketStore) requestCoverageHours(now time.Time, hours int64) int {
	// A transmission written just before the cursors can carry a stamp up
	// to requestClockTolerance later (#1481).
	var from time.Time
	if c := s.pollStart.Load(); c != nil {
		from = c.at.Add(requestClockTolerance)
	}
	s.mu.RLock()
	verified := s.loaded && s.backgroundLoadDone.Load() && !s.backgroundLoadFailed.Load()
	if edge := s.retainedHistoryFrom; verified && !edge.IsZero() && (from.IsZero() || edge.Before(from)) {
		from = edge
	}
	s.mu.RUnlock()
	if from.IsZero() || from.After(now) {
		return 0
	}
	first := exitHintFloorHour(from.Unix())
	if from.After(time.Unix(first*3600, 0)) {
		first++ // a partially loaded boundary hour does not prove its start
	}
	covered := exitHintFloorHour(now.Unix()) - first + 1
	if covered > hours {
		covered = hours
	}
	if covered < 0 {
		covered = 0
	}
	return int(covered)
}

// Include valid keys even if a bad metadata field kept a node out of the
// roster. Like inactive and observer-only keys, they can make a receiver
// byte ambiguous but cannot supply a public name or become a target.
func (p *requestSnapshot) markUnlisted(db *DB) error {
	hasInactive, err := db.hasInactiveNodes()
	if err != nil {
		return err
	}
	q := `SELECT public_key FROM nodes WHERE length(public_key)=64
	      UNION ALL SELECT id FROM observers WHERE length(id)=64`
	if hasInactive {
		q += " UNION ALL SELECT public_key FROM inactive_nodes WHERE length(public_key)=64"
	}
	rows, err := db.conn.Query(q)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err != nil {
			return err
		}
		if _, active := p.nodes[strings.ToLower(pk)]; active {
			continue
		}
		if k, ok := exitHintKey(pk); ok {
			p.unlisted[k[0]] = true
		}
	}
	return rows.Err()
}

// Blacklists and new hidden adverts can contain keys that have never
// appeared in a node or observer row. Check these on every cache hit.
func (p *requestSnapshot) ambiguous(pk string, dest byte, hidden map[string]struct{}) bool {
	if len(p.peers[dest]) > 1 || p.unlisted[dest] {
		return true
	}
	for other := range hidden {
		if other != pk && strings.HasPrefix(other, pk[:2]) && isHexPubkey(other) {
			return true
		}
	}
	return false
}

func (s *Server) requestSnapshot() (*requestSnapshot, error) {
	c := s.store.exitHint
	cached := func() *requestSnapshot {
		if p := c.requests.Load(); p != nil && c.now().Sub(p.at) < 30*time.Second {
			return p
		}
		return nil
	}
	if p := cached(); p != nil {
		return p, nil
	}
	v, err, _ := c.sf.Do("requests", func() (interface{}, error) {
		if p := cached(); p != nil {
			return p, nil
		}
		nodes, pm, ok := s.store.getCachedNodesAndPMOK()
		if !ok {
			return nil, errors.New("node snapshot unavailable")
		}
		observers, err := s.db.GetListedObservers(s.cfg.IsObserverBlacklisted)
		if err != nil {
			return nil, err
		}
		p := &requestSnapshot{at: c.now(), nodes: make(map[string]RequestPeer, len(nodes)), exits: make(map[string]bool)}
		p.coverageHours = s.store.requestCoverageHours(p.at, c.requestHours)
		cfg := s.cfg.repeaterRequestStatsConfig()
		// Floor errs toward keeping a pair; the rule decides the name.
		nameFrom := math.Floor(cfg.ListRequestersFromPerDay * float64(cfg.WindowDays))
		if nameFrom > math.MaxUint32 {
			nameFrom = math.MaxUint32
		}
		p.totals, p.senders = c.requestWindow(p.at, uint32(nameFrom))
		for _, n := range nodes {
			key, ok := exitHintKey(n.PublicKey)
			if !ok {
				continue
			}
			pk := strings.ToLower(n.PublicKey)
			if _, exists := p.nodes[pk]; exists {
				continue
			}
			p.nodes[pk] = RequestPeer{Pubkey: pk, Name: n.Name, Role: normalizeRole(n.Role)}
			if p.nodes[pk].Role == "repeater" {
				p.repeaters[key[0]]++
			}
			p.peers[key[0]] = append(p.peers[key[0]], pk)
		}
		if err := p.markUnlisted(s.db); err != nil {
			return nil, err
		}
		// The published graph only (nil before its first build): never wait
		// for a build here.
		p.hopFacts = requestHopFacts(p.totals, pm, s.neighborGraph.Load())
		p.guesses = requestGuessRoutes(p.totals, p.hopFacts)
		p.requestFirstSeen(nodes)
		for _, keys := range p.peers {
			slices.Sort(keys)
		}
		hintCfg, snap := s.cfg.exitNodeHintConfig(), c.snapshot()
		for i := range observers {
			o := &observers[i]
			pk := strings.ToLower(o.ID)
			resp := ObserverResp{ID: o.ID}
			applyObserverRole(&resp, o, s.cfg)
			applyObserverRoleHint(&resp, p.nodes[pk].Role, hintCfg, snap)
			if resp.Role != nil || resp.RoleHint != nil {
				p.exits[pk] = true
			}
		}
		c.requests.Store(p)
		return p, nil
	})
	if err != nil {
		return nil, err
	}
	return v.(*requestSnapshot), nil
}

// A warm query visits the 256 byte counts and any currently hidden
// keys, instead of scanning the whole node roster again.
func (p *requestSnapshot) percentile(requests uint32, hidden map[string]struct{}) float64 {
	counts := p.repeaters
	for pk := range hidden {
		if p.nodes[pk].Role == "repeater" {
			k, _ := exitHintKey(pk)
			counts[k[0]]--
		}
	}
	var lower, total int
	for prefix, n := range counts {
		total += n
		if p.totals[prefix].requests < requests {
			lower += n
		}
	}
	if total == 0 {
		return 0
	}
	return 100 * float64(lower) / float64(total)
}

// requestVisibility is who a request answer may name or list. It is
// built per request, outside the 30 s cache, so a blacklist, hidden advert
// or rename takes effect on the next request.
type requestVisibility struct {
	p      *requestSnapshot
	cfg    *Config
	hidden map[string]struct{} // blacklisted keys and keys with a hidden name
	// The two blacklists, read once per request (lower-case keys).
	nodeBlacklist, observerBlacklist map[string]bool
	// showNameHidden is the #1548 exception, used only by
	// GET /api/analytics/requests: a node hidden by hiddenNamePrefixes is
	// shown there, because nobody should hide the airtime they spend on
	// other people's nodes by renaming a node. The blacklists still hide.
	showNameHidden bool
}

func (v requestVisibility) blacklisted(pk string) bool {
	return v.nodeBlacklist[pk] || v.observerBlacklist[pk]
}

// nameHidden: hidden by its name (node, inactive or observer name, or its
// newest advert), not by a blacklist.
func (v requestVisibility) nameHidden(pk string) bool {
	if v.blacklisted(pk) {
		return false
	}
	_, hidden := v.hidden[pk]
	return hidden || v.cfg.IsNameHidden(v.p.nodes[pk].Name)
}

func (v requestVisibility) visible(pk string) bool {
	if v.blacklisted(pk) {
		return false
	}
	return v.showNameHidden || !v.nameHidden(pk)
}

// peer is the roster entry of a visible key, marked if its name hides it.
func (v requestVisibility) peer(pk string) RequestPeer {
	n := v.p.nodes[pk]
	n.NameHidden = v.nameHidden(pk)
	return n
}

// requestView is the snapshot plus the visibility of this request.
func (s *Server) requestView(showNameHidden bool) (*requestSnapshot, requestVisibility, error) {
	p, err := s.requestSnapshot()
	if err != nil {
		return nil, requestVisibility{}, err
	}
	hidden, err := hiddenIdentityKeys(s.db, s.cfg)
	if err != nil {
		return nil, requestVisibility{}, err
	}
	// Include the store's newest hidden advert even before the DB name
	// catches up. Read the already published keys without scanning packets.
	if snap := s.store.hiddenSnap.Load(); snap != nil {
		maps.Copy(hidden, snap.pk)
	}
	return p, requestVisibility{p: p, cfg: s.cfg, hidden: hidden, nodeBlacklist: s.cfg.blacklistSet(), observerBlacklist: s.cfg.obsBlacklistSet(), showNameHidden: showNameHidden}, nil
}

// requesterNames is the #1335 naming rule for one (sender, receiver)
// pair, used by the node page and by #1548. A name needs the whole window
// counted, nothing missing at the receiver, at least
// listRequestersFromPerDay for the pair, and a login before its first
// request by a visible, named node. One login key gives the identity;
// several give candidates, of which any that pass are listed.
func (p *requestSnapshot) requesterNames(rank rankedRequester, incomplete bool, cfg RepeaterRequestStatsConfig, vis requestVisibility) (*RequesterIdentity, []RequesterIdentity) {
	days := float64(cfg.WindowDays)
	if incomplete || p.coverageHours != cfg.WindowDays*24 || !rank.timingKnown || float64(rank.requests)/days < cfg.ListRequestersFromPerDay {
		return nil, nil
	}
	var candidates []RequesterIdentity
	for _, k := range rank.keys {
		if rank.firstRequest < k.firstLogin {
			continue // a request before this login could belong to an older session
		}
		id := hex.EncodeToString(k.key[:])
		n, known := p.nodes[id]
		if !known || n.Name == "" || !vis.visible(id) {
			continue
		}
		candidates = append(candidates, RequesterIdentity{Pubkey: id, Name: n.Name, KnownExit: p.exits[id], MatchedBy: "login-prefix", NameHidden: vis.nameHidden(id)})
	}
	if len(rank.keys) == 1 && len(candidates) == 1 {
		return &candidates[0], nil
	}
	slices.SortFunc(candidates, func(a, b RequesterIdentity) int { return strings.Compare(a.Pubkey, b.Pubkey) })
	return nil, candidates
}

func (s *Server) handleNodeRequests(w http.ResponseWriter, r *http.Request) {
	pk := strings.ToLower(mux.Vars(r)["pubkey"])
	key, ok := exitHintKey(pk)
	cfg := s.cfg.repeaterRequestStatsConfig()
	if !ok || !cfg.Enabled || s.store == nil || s.store.exitHint == nil || s.store.exitHint.requestHours == 0 || s.db == nil {
		writeError(w, 404, "not found")
		return
	}
	p, vis, err := s.requestView(false)
	if err != nil {
		writeError(w, 503, "node data unavailable")
		return
	}
	hidden, visible := vis.hidden, vis.visible
	switch p.nodes[pk].Role {
	case "repeater", "room", "room_server", "sensor":
		if !visible(pk) {
			writeError(w, 404, "not found")
			return
		}
	default:
		writeError(w, 404, "not found")
		return
	}
	v := &p.totals[key[0]]
	days := float64(cfg.WindowDays)
	out := RepeaterRequestStats{
		Prefix: pk[:2], WindowDays: cfg.WindowDays, CoverageHours: p.coverageHours, Requests: v.requests, Logins: v.logins, Responses: v.responses,
		LoginsPerDay: float64(v.logins) / days, ResponsesPerDay: float64(v.responses) / days,
		Flood: v.flood, Direct: v.direct, Relays: v.relays, RequestRates: *v.rates(days),
		Ambiguous: p.ambiguous(pk, key[0], hidden), SharedPrefix: []RequestPeer{},
		DistinctRequesters: v.distinct(), Requesters: make([]Requester, 0, len(v.top)), Incomplete: v.incomplete,
	}
	others := make([]string, 0, len(p.peers[key[0]]))
	for _, other := range p.peers[key[0]] {
		if other != pk && visible(other) {
			out.SharedPrefix = append(out.SharedPrefix, p.nodes[other])
			others = append(others, other)
		}
	}
	out.Receiver = p.receiverEvidence(pk, v, others, vis, s.neighborGraph.Load())
	out.Percentile = p.percentile(v.requests, hidden)
	for _, rank := range v.top {
		row := Requester{Prefix: hex.EncodeToString([]byte{rank.src}), Requests: rank.requests}
		row.RequesterIdentity, row.Candidates = p.requesterNames(rank, v.incomplete, cfg, vis)
		if row.RequesterIdentity != nil || row.Candidates != nil {
			row.RequestRates = rank.rates(days)
			row.SharedPrefix = row.Candidates != nil
		}
		out.Requesters = append(out.Requesters, row)
	}
	writeJSON(w, out)
}
