package main

// #951 M1: GET /api/observers/{id}/relays?hours=24, M2: GET
// /api/nodes/{pubkey}/relays?hours=24, the store copies and the response
// cache. The aggregation is relay_graph.go.
//
// Cost per cache miss: one pass over the observer's whole byObserver slice
// under the store's read lock (pointers and a cached timestamp only; the
// window and relayMaxObs are applied while copying and in buildRelayGraph,
// so the pass is O(the observer's observations in the store), not bounded
// by the cap), then buildRelayGraph outside every lock. No ingest work, no SQL besides the
// observer row and no inactive-roster read. Results are cached per observer, window and blacklist
// generation for relayCacheTTL; hidden repeaters are removed on every
// serve, so a visibility change never waits for the TTL.

import (
	"context"
	"errors"
	"log"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/mux"
	"golang.org/x/sync/singleflight"
)

// The cache follows Reach's (node_reach.go).
const (
	relayCacheTTL = 5 * time.Minute
	relayCacheMax = 256
)

var errRelayNoResolver = errors.New("relays: node snapshot unavailable")

type relayCacheEntry struct {
	at   time.Time
	resp RelayGraphResponse // unfiltered
}

// relayState is the per-server cache of the relay view.
type relayState struct {
	mu    sync.Mutex
	cache map[string]relayCacheEntry
	sf    singleflight.Group
}

func (st *relayState) get(key string) (relayCacheEntry, bool) {
	st.mu.Lock()
	defer st.mu.Unlock()
	e, ok := st.cache[key]
	if !ok || time.Since(e.at) > relayCacheTTL {
		return relayCacheEntry{}, false
	}
	return e, true
}

// put stores e, first dropping expired entries and, at the cap, the oldest.
func (st *relayState) put(key string, e relayCacheEntry) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.cache == nil {
		st.cache = map[string]relayCacheEntry{}
	}
	if _, ok := st.cache[key]; !ok && len(st.cache) >= relayCacheMax {
		var oldest string
		var oldestAt time.Time
		for k, v := range st.cache {
			if time.Since(v.at) > relayCacheTTL {
				delete(st.cache, k)
			} else if oldest == "" || v.at.Before(oldestAt) {
				oldest, oldestAt = k, v.at
			}
		}
		if len(st.cache) >= relayCacheMax {
			delete(st.cache, oldest)
		}
	}
	st.cache[key] = e
}

// copyObserverRelayObs copies observer id's observations at or after since
// under the read lock: flood judged per observation, bridge TX copies
// skipped. It walks the observer's whole slice; relayMaxObs is applied
// later, outside the lock, by buildRelayGraph. known is false when the store holds no observation of id.
func (s *PacketStore) copyObserverRelayObs(id string, since time.Time) (out []relayObs, known bool) {
	s.mu.RLock()
	n := len(s.byObserver[id])
	s.mu.RUnlock()
	out = make([]relayObs, 0, n) // sized outside the lock
	sinceUnix := since.Unix()
	s.mu.RLock()
	defer s.mu.RUnlock()
	list, known := s.byObserver[id]
	for _, o := range list {
		if o.Direction == "tx" {
			continue
		}
		t, ok := o.ParsedTime()
		if !ok {
			continue
		}
		ts := t.Unix()
		if ts < sinceUnix {
			continue
		}
		var flood bool
		if o.wireRoute != 0 {
			rt := int(o.wireRoute) - 1
			flood = rt == RouteFlood || rt == RouteTransportFlood
		} else if tx := s.byTxID[o.TransmissionID]; tx != nil {
			flood = propIsFlood(tx, o)
		}
		out = append(out, relayObs{txID: o.TransmissionID, ts: ts, path: o.PathJSON, flood: flood})
	}
	return out, known
}

// relayResolver names the hops of the packets in memory, for the relay
// graphs and the area traffic walk. It is the propagation index's resolver
// except that archived nodes too old to have relayed those packets, and
// archived nodes that never relay, do not block the prefix of another node
// (#1811). Cached: a new one only when the node snapshot, hidden keys,
// visibility or the cutoff's day changed. It reads no SQL (the inactive
// roster is the one the ingest paths refreshed); nil without a usable node
// snapshot. The caller holds neither s.mu nor prop.mu.
func (s *PacketStore) relayResolver() *propResolver {
	ix := s.prop
	if ix == nil {
		return nil
	}
	nodes, pm, ok := s.getCachedNodesAndPMOK()
	if !ok {
		return nil
	}
	var oldest time.Time
	s.mu.RLock()
	if len(s.packets) > 0 { // sorted by FirstSeen
		oldest, _ = parseAnyRFC3339(s.packets[0].FirstSeen)
	}
	s.mu.RUnlock()
	ix.mu.Lock()
	defer ix.mu.Unlock()
	return s.propResolverYielding(pm.propNodes(nodes), propYieldCutoff(s.propNow(), oldest))
}

// observerRelayAnchor reports whether observer id is known (it has
// observations in the store or a row in the observers table) and its name.
func (s *Server) observerRelayAnchor(id string) (name string, known bool) {
	s.store.mu.RLock()
	_, known = s.store.byObserver[id]
	s.store.mu.RUnlock()
	if s.db != nil {
		if o, err := s.db.GetObserverByID(id); err == nil && o != nil {
			known = true
			if o.Name != nil {
				name = *o.Name
			}
		}
	}
	return name, known
}

// relayMaxHoursFor is the longest window the store can answer:
// relayMaxHours, clamped to its retention (at least 1 h).
func relayMaxHoursFor(retentionHours float64) int {
	m := relayMaxHours
	if retentionHours > 0 && float64(m) > retentionHours {
		m = int(retentionHours)
		if m < 1 {
			m = 1
		}
	}
	return m
}

// relayHours parses ?hours=: default relayDefaultHours, clamped to
// 1..relayMaxHoursFor(retention).
func relayHours(r *http.Request, retentionHours float64) int {
	h := relayDefaultHours
	if v := r.URL.Query().Get("hours"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			h = n
		}
	}
	if h < 1 {
		h = 1
	}
	if m := relayMaxHoursFor(retentionHours); h > m {
		h = m
	}
	return h
}

func (s *Server) handleObserverRelays(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]
	// A hidden observer is not found, as on the observer detail: the
	// observer role is hidden by the observer blacklist only (#1023).
	if s.cfg != nil && s.cfg.IsObserverBlacklisted(id) {
		writeError(w, 404, "Observer not found")
		return
	}
	if s.store == nil {
		writeError(w, 503, "Packet store unavailable")
		return
	}
	hours := relayHours(r, s.store.retentionHours)
	s.serveRelays(w, r, id, "obs:"+id+"|"+strconv.Itoa(hours), "Observer not found", s.observerRelayAnchor,
		func(name string) (relayCacheEntry, error) { return s.computeObserverRelays(id, name, hours) })
}

// handleNodeRelays is GET /api/nodes/{pubkey}/relays (#951 M2): where the
// node's traffic goes. A hidden node is not found, checked on every serve
// (its name can change while an answer is cached).
func (s *Server) handleNodeRelays(w http.ResponseWriter, r *http.Request) {
	pk := strings.ToLower(mux.Vars(r)["pubkey"])
	if !isHexPubkey(pk) {
		writeError(w, 400, "invalid pubkey: expected 64 hex chars")
		return
	}
	if hidden, err := s.isIdentityHidden(r.Context(), pk); err != nil {
		log.Printf("[relays] visibility check failed for %s: %v", pk, err)
		writeError(w, 500, "relays computation failed")
		return
	} else if hidden {
		writeError(w, 404, "Not found")
		return
	}
	if s.store == nil {
		writeError(w, 503, "Packet store unavailable")
		return
	}
	hours := relayHours(r, s.store.retentionHours)
	// "node:" and "obs:" keep a node's answer apart from any observer's,
	// whatever the observer's id (it may be the same key, or hold ":").
	s.serveRelays(w, r, pk, "node:"+pk+"|"+strconv.Itoa(hours), "Not found",
		func(string) (string, bool) { return s.nodeRelayAnchor(pk) },
		func(name string) (relayCacheEntry, error) { return s.computeNodeRelays(pk, name, hours) })
}

// serveRelays answers from the cache under key (plus the blacklist
// generation), else builds with compute once anchor says id is known, and
// filters hidden repeaters on every serve. notFound is the 404 text.
func (s *Server) serveRelays(w http.ResponseWriter, r *http.Request, id, key, notFound string,
	anchor func(id string) (name string, known bool), compute func(name string) (relayCacheEntry, error)) {
	var gen uint64
	if s.cfg != nil {
		gen = s.cfg.BlacklistGeneration()
	}
	key += "|g" + strconv.FormatUint(gen, 10)
	e, ok := s.relays.get(key)
	if !ok {
		// An unknown anchor is answered before the cold limiter and never
		// cached, so a new one is found at once and random ids take no
		// build slot.
		name, known := anchor(id)
		if !known {
			writeError(w, 404, notFound)
			return
		}
		v, err, _ := s.relays.sf.Do(key, func() (interface{}, error) {
			if e, ok := s.relays.get(key); ok {
				return e, nil
			}
			// Cold work shares Reach's limiter (#341): at most two cold
			// builds at a time, then 429.
			if err := s.reach.cold.acquire(r.Context()); err != nil {
				return nil, err
			}
			defer s.reach.cold.release()
			e, err := compute(name)
			if err != nil {
				return nil, err
			}
			s.relays.put(key, e)
			return e, nil
		})
		if err != nil {
			switch {
			case errors.Is(err, errReachColdBusy):
				writeReachColdBusy429(w)
			case errors.Is(err, errRelayNoResolver):
				w.Header().Set("Retry-After", "5")
				writeError(w, 503, "Relays not ready")
			case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
				// The singleflight leader's request went away while queued.
				w.Header().Set("Retry-After", "1")
				writeError(w, 503, "Relays not ready")
			default:
				log.Printf("[relays] %s: %v", key, err)
				writeError(w, 500, "relays computation failed")
			}
			return
		}
		e = v.(relayCacheEntry)
	}
	writeJSON(w, relayVisible(e.resp, s.relayHidden()))
}

// computeObserverRelays builds the unfiltered response for observer id.
func (s *Server) computeObserverRelays(id, name string, hours int) (relayCacheEntry, error) {
	now := time.Now().UTC()
	since := now.Add(-time.Duration(hours) * time.Hour)
	in, _ := s.store.copyObserverRelayObs(id, since)
	opt := s.relayOpts(id)
	opt.maxObs = relayMaxObs
	return s.relayEntry(RelayAnchor{Kind: "observer", ID: id, Name: name}, now, since, hours, in, opt, false)
}

// computeNodeRelays builds the unfiltered response for node pk: the newest
// relayNodeMaxPackets transmissions it sent or relayed, at most relayMaxObs
// observations, cut at a whole transmission (so no packet loses copies).
func (s *Server) computeNodeRelays(pk, name string, hours int) (relayCacheEntry, error) {
	now := time.Now().UTC()
	since := now.Add(-time.Duration(hours) * time.Hour)
	in, truncated := s.store.copyNodeRelayObs(pk, since, relayNodeMaxPackets, relayMaxObs)
	opt := s.relayOpts(pk)
	opt.fromAnchor = true
	e, err := s.relayEntry(RelayAnchor{Kind: "node", ID: pk, Name: name}, now, since, hours, in, opt, truncated)
	e.resp.Window.MaxPackets = relayNodeMaxPackets
	return e, err
}

// relayOpts are the options both modes share for anchor id.
func (s *Server) relayOpts(id string) relayGraphOpts {
	return relayGraphOpts{
		anchorID:     id,
		anchorKey:    strings.ToLower(id),
		minEdgeCount: relayMinEdgeCount,
		maxEdges:     relayMaxEdges,
		maxNodes:     relayMaxNodes,
		place: func(pk string, lat, lon float64) *DagiArea {
			if p := s.store.nodePlace(pk, lat, lon); p != nil {
				k := p.Kommune
				return &k
			}
			return nil
		},
	}
}

// relayEntry runs buildRelayGraph on in and wraps the result; truncated
// says the copy was already cut.
func (s *Server) relayEntry(anchor RelayAnchor, now, since time.Time, hours int, in []relayObs, opt relayGraphOpts, truncated bool) (relayCacheEntry, error) {
	res := s.store.relayResolver()
	if res == nil {
		return relayCacheEntry{}, errRelayNoResolver
	}
	g := buildRelayGraph(in, res, opt)
	g.Totals.Truncated = g.Totals.Truncated || truncated
	return relayCacheEntry{at: now, resp: RelayGraphResponse{
		Anchor: anchor,
		Window: RelayWindow{Hours: hours, Since: since.Format(time.RFC3339), MaxHours: relayMaxHoursFor(s.store.retentionHours)},
		Totals: g.Totals,
		Rules:  relayRules(),
		Nodes:  g.Nodes,
		Edges:  g.Edges,
	}}, nil
}

// nodeRelayAnchor reports whether node pk is known (a nodes row, or packets
// in the store's per-node index) and its name.
func (s *Server) nodeRelayAnchor(pk string) (name string, known bool) {
	s.store.mu.RLock()
	known = len(s.store.byNode[pk]) > 0
	s.store.mu.RUnlock()
	if s.db != nil {
		if n, err := s.db.GetNodeByPubkey(pk); err == nil && n != nil {
			known = true
			name, _ = n["name"].(string)
		}
	}
	return name, known
}

// relayNodeTxRef is a transmission of the node in the window, found in the
// first pass of copyNodeRelayObs.
type relayNodeTxRef struct {
	tx     *StoreTx
	latest string
	obs    int
}

// copyNodeRelayObs copies the observations of node pk's transmissions
// (byNode: the adverts it sent and the packets it relayed, #534) heard at
// or after since. Two passes under the read lock, the sort between them
// outside it: the first lists the transmissions last heard in the window
// (a string compare, one second early, as dagi_area_stats does); the
// newest maxTx of them are copied in the second, newest first, stopping
// after the transmission that reaches maxObs. Each observation's own time
// is checked, flood is judged per observation and bridge TX copies are
// skipped, as in copyObserverRelayObs. origin is a valid-signature advert
// by pk (advertOrigin): the only packets whose sender is known. truncated
// says a cap cut the list.
func (s *PacketStore) copyNodeRelayObs(pk string, since time.Time, maxTx, maxObs int) (out []relayObs, truncated bool) {
	s.mu.RLock()
	n := len(s.byNode[pk])
	s.mu.RUnlock()
	refs := make([]relayNodeTxRef, 0, n) // sized outside the lock
	bound := since.Add(-time.Second).UTC().Format(time.RFC3339)
	s.mu.RLock()
	for _, tx := range s.byNode[pk] {
		latest := tx.LatestSeen
		if latest == "" {
			latest = tx.FirstSeen
		}
		if latest >= bound {
			refs = append(refs, relayNodeTxRef{tx: tx, latest: latest, obs: tx.ObservationCount})
		}
	}
	s.mu.RUnlock()

	slices.SortFunc(refs, func(a, b relayNodeTxRef) int {
		if c := strings.Compare(b.latest, a.latest); c != 0 {
			return c
		}
		return b.tx.ID - a.tx.ID
	})
	if len(refs) > maxTx {
		refs, truncated = refs[:maxTx], true
	}
	size := 0
	for _, ref := range refs {
		size += ref.obs
	}
	out = make([]relayObs, 0, min(size, maxObs))

	sinceUnix := since.Unix()
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i, ref := range refs {
		if len(out) >= maxObs {
			truncated = truncated || i < len(refs)
			break
		}
		tx := ref.tx
		origin := false
		if who, ok := advertOrigin(tx); ok && strings.EqualFold(who, pk) {
			origin = true
		}
		for _, o := range tx.Observations {
			if o == nil || o.Direction == "tx" {
				continue
			}
			t, ok := o.ParsedTime()
			if !ok || t.Unix() < sinceUnix {
				continue
			}
			out = append(out, relayObs{txID: tx.ID, ts: t.Unix(), path: o.PathJSON, flood: propIsFlood(tx, o), origin: origin})
		}
	}
	return out, truncated
}

// relayHidden is the serve-time rule: the request's hidden predicate and
// every hidden key (DB snapshot and both blacklists); nil when nothing can
// be hidden.
func (s *Server) relayHidden() *relayHiddenRule {
	p := s.hiddenIdentities()
	if p == nil {
		return nil
	}
	set := map[string]struct{}{}
	if p.snap != nil {
		for k := range p.snap.pk {
			set[k] = struct{}{}
		}
	}
	if p.cfg != nil {
		hiddenConfigKeys(p.cfg, set)
	}
	keys := make([]string, 0, len(set))
	for k := range set {
		keys = append(keys, strings.ToLower(k))
	}
	return &relayHiddenRule{identity: p.hidesIdentity, keys: keys}
}
