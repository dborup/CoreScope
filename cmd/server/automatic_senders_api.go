package main

import (
	"maps"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

// GET /api/analytics/automatic-senders (#1645 M1).
//
// The answer is built in two steps. The base (entries from the worker's
// snapshot, sample packets still in the store, the first-hop candidates
// from the node roster) is cached for 30 s behind singleflight. Visibility
// is applied to a copy on every request, outside the cache: hidden nodes,
// nodeBlacklist, observerBlacklist and hiddenNamePrefixes decide which
// first-hop node and which sender names are shown.
//
// Messages counts the chain that got an entry listed and every message
// after it. Senders, TypicalBytes, SamplePackets and ChannelName start at
// the detection: the worker keeps a transmission's facts only while it is
// pending, and attributing the chain would need a per-key history of facts
// for every key not yet listed (up to limits.maxKeys x rule.historyLen).

type AutomaticSendersResponse struct {
	WarmingUp       bool                   `json:"warmingUp"`       // startup load not finished
	CoverageFrom    string                 `json:"coverageFrom"`    // oldest data time the rule has seen, RFC3339
	GeneratedAt     string                 `json:"generatedAt"`     // RFC3339
	Truncated       bool                   `json:"truncated"`       // entry cap reached, new entries refused
	CoverageReduced bool                   `json:"coverageReduced"` // a limit cut evidence
	Rule            AutomaticSenderRule    `json:"rule"`            // values in force, for the help text
	Entries         []AutomaticSenderEntry `json:"entries"`         // running first, then by lastSeen desc
}

type AutomaticSenderRule struct {
	MinPeriodSec   int      `json:"minPeriodSec"`
	MaxPeriodSec   int      `json:"maxPeriodSec"`
	MinPulses      int      `json:"minPulses"`
	MaxChance      float64  `json:"maxChance"`
	ExcludedHashes []string `json:"excludedHashes"` // hex bytes, e.g. "81"
}

type AutomaticSenderEntry struct {
	ID            string                `json:"id"`                     // EventID of its first episode
	GroupID       string                `json:"groupId"`                // id of the oldest entry of the same stream key: the tab's row (#1794)
	ChannelHash   string                `json:"channelHash"`            // hex, e.g. "7F"
	ChannelName   string                `json:"channelName,omitempty"`  // only if a message since the detection decrypted here
	HeardDirectly bool                  `json:"heardDirectly"`          // no path: no first repeater
	RouteClass    string                `json:"routeClass"`             // the stream key's route class: tflood/tdirect are scoped
	FirstHop      string                `json:"firstHop,omitempty"`     // prefix as heard, e.g. "68CE"
	FirstHopNode  *AutomaticSenderNode  `json:"firstHopNode,omitempty"` // unique and visible only
	PeriodSec     int                   `json:"periodSec"`
	JitterSec     float64               `json:"jitterSec"`
	Messages      int                   `json:"messages"`     // the chain included
	TypicalBytes  int                   `json:"typicalBytes"` // since the detection
	Since         string                `json:"since"`
	LastSeen      string                `json:"lastSeen"`
	Running       bool                  `json:"running"`
	StoppedAt     string                `json:"stoppedAt,omitempty"`
	Breaks        int                   `json:"breaks"`
	Senders       []AutomaticSenderName `json:"senders,omitempty"` // decrypted since the detection, visible, max 3
	SamplePackets []string              `json:"samplePackets"`     // newest hashes since the detection still stored, max 20
}

type AutomaticSenderNode struct {
	PublicKey string `json:"publicKey"`
	Name      string `json:"name"`
}

type AutomaticSenderName struct {
	Name     string `json:"name"`
	Messages int    `json:"messages"`
}

const (
	asCacheTTL         = 30 * time.Second
	asMaxSendersServed = 3
)

// asBase is the cached, visibility-free answer.
type asBase struct {
	resp       AutomaticSendersResponse
	senders    [][]AutomaticSenderName // per entry, up to asSnapshotSenders, before filtering
	candidates [][]nodeInfo            // per entry: repeaters whose key starts with the first hop
	builtAt    time.Time
}

type asCache struct {
	mu   sync.Mutex
	base *asBase
	sf   singleflight.Group
}

func asTime(ns int64) string {
	if ns == 0 {
		return ""
	}
	return time.Unix(0, ns).UTC().Format(time.RFC3339)
}

func (s *Server) handleAutomaticSenders(w http.ResponseWriter, r *http.Request) {
	a := (*automaticSenders)(nil)
	if s.store != nil {
		a = s.store.autoSenders
	}
	if a == nil {
		// Off: the same answer as an unknown API path.
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	base := s.automaticSendersBase(a)
	vis, err := s.asVisibility()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "node data unavailable")
		return
	}
	writeJSON(w, base.visible(vis))
}

// automaticSendersBase returns the cached base, rebuilding it once per TTL
// for all concurrent callers.
func (s *Server) automaticSendersBase(a *automaticSenders) *asBase {
	a.cache.mu.Lock()
	b := a.cache.base
	a.cache.mu.Unlock()
	if b != nil && time.Since(b.builtAt) < asCacheTTL {
		return b
	}
	v, _, _ := a.cache.sf.Do("base", func() (interface{}, error) {
		nb := s.buildAutomaticSendersBase(a.snap.Load())
		a.cache.mu.Lock()
		a.cache.base = nb
		a.cache.mu.Unlock()
		return nb, nil
	})
	return v.(*asBase)
}

func (s *Server) buildAutomaticSendersBase(snap *asSnapshot) *asBase {
	now := time.Now().UTC()
	b := &asBase{builtAt: now, resp: AutomaticSendersResponse{WarmingUp: snap.warmingUp, GeneratedAt: now.Format(time.RFC3339),
		Truncated: snap.truncated, CoverageReduced: snap.coverageReduced, Rule: snap.rule,
		Entries: make([]AutomaticSenderEntry, 0, len(snap.entries))}}
	if b.resp.Rule.ExcludedHashes == nil {
		b.resp.Rule.ExcludedHashes = []string{}
	}
	from := snap.coverageFrom
	// The store's oldest packet bounds what the page can link to: an entry
	// whose last pulse is older is gone, and sample hashes no longer stored
	// lose their link.
	var stored func(string) bool
	if st := s.store; st != nil {
		st.mu.RLock()
		if len(st.packets) > 0 {
			if t, ok := parseObsTimestamp(st.packets[0].FirstSeen); ok && t.UnixNano() > from {
				from = t.UnixNano()
			}
		}
		held := make(map[string]bool)
		for _, e := range snap.entries {
			for _, h := range e.Samples {
				if _, ok := st.byHash[h]; ok {
					held[h] = true
				}
			}
		}
		st.mu.RUnlock()
		stored = func(h string) bool { return held[h] }
	} else {
		stored = func(string) bool { return false }
	}
	b.resp.CoverageFrom = asTime(from)
	var pm *prefixMap
	if s.store != nil {
		_, pm = s.store.getCachedNodesAndPM()
	}
	for _, e := range snap.entries {
		if from != 0 && e.LastSeen < from {
			continue
		}
		out := asEntryOut(e)
		for _, h := range e.Samples {
			if stored(h) {
				out.SamplePackets = append(out.SamplePackets, h)
			}
		}
		var cands []nodeInfo
		if out.FirstHop != "" && pm != nil {
			for _, n := range pm.m[strings.ToLower(out.FirstHop)] {
				if n.Role == "repeater" {
					cands = append(cands, n)
				}
			}
		}
		b.resp.Entries = append(b.resp.Entries, out)
		b.senders = append(b.senders, e.Senders)
		b.candidates = append(b.candidates, cands)
	}
	return b
}

// asVisibilitySet is what one request may show.
type asVisibilitySet struct {
	cfg    *Config
	hidden map[string]struct{} // lower-case keys: both blacklists, hidden names, hidden adverts
	// names of hidden identities (nodes and blacklisted observers): a sender
	// name equal to one of them is never shown
	hiddenNames map[string]struct{}
	// upper-case hex prefixes (1-3 bytes) of hidden keys: a first hop that
	// one of them shares is ambiguous, so no node is named
	hiddenPrefixes map[string]struct{}
}

func (s *Server) asVisibility() (asVisibilitySet, error) {
	v := asVisibilitySet{cfg: s.cfg, hiddenNames: map[string]struct{}{}, hiddenPrefixes: map[string]struct{}{}}
	hidden, err := hiddenIdentityKeys(s.db, s.cfg)
	if err != nil {
		return v, err
	}
	if s.store != nil {
		if snap := s.store.hiddenSnap.Load(); snap != nil {
			maps.Copy(hidden, snap.pk)
		}
	}
	v.hidden = hidden
	for k := range hidden {
		for w := 1; w <= 3 && 2*w <= len(k); w++ {
			v.hiddenPrefixes[strings.ToUpper(k[:2*w])] = struct{}{}
		}
	}
	if s.store != nil && len(hidden) > 0 {
		nodes, _ := s.store.getCachedNodesAndPM()
		for _, n := range nodes {
			if _, ok := hidden[strings.ToLower(n.PublicKey)]; ok && n.Name != "" {
				v.hiddenNames[n.Name] = struct{}{}
			}
		}
	}
	if bl := s.cfg.obsBlacklistSet(); len(bl) > 0 && s.db != nil && s.db.conn != nil {
		rows, err := s.db.conn.Query(`SELECT id, COALESCE(name, '') FROM observers`)
		if err != nil {
			return v, err
		}
		defer rows.Close()
		for rows.Next() {
			var id, name string
			if err := rows.Scan(&id, &name); err != nil {
				return v, err
			}
			if bl[strings.ToLower(id)] && name != "" {
				v.hiddenNames[name] = struct{}{}
			}
		}
		if err := rows.Err(); err != nil {
			return v, err
		}
	}
	return v, nil
}

func (v asVisibilitySet) keyHidden(pk, name string) bool {
	if _, ok := v.hidden[strings.ToLower(pk)]; ok {
		return true
	}
	return identityHidden(v.cfg, pk, name)
}

func (v asVisibilitySet) nameHidden(name string) bool {
	if v.cfg != nil && v.cfg.IsNameHidden(name) {
		return true
	}
	_, ok := v.hiddenNames[name]
	return ok
}

// visible copies the base and applies v. The base is shared and never
// written.
func (b *asBase) visible(v asVisibilitySet) AutomaticSendersResponse {
	out := b.resp
	out.Entries = make([]AutomaticSenderEntry, len(b.resp.Entries))
	copy(out.Entries, b.resp.Entries)
	for i := range out.Entries {
		e := &out.Entries[i]
		if c := b.candidates[i]; len(c) == 1 && !v.keyHidden(c[0].PublicKey, c[0].Name) {
			if _, shared := v.hiddenPrefixes[e.FirstHop]; !shared {
				e.FirstHopNode = &AutomaticSenderNode{PublicKey: c[0].PublicKey, Name: c[0].Name}
			}
		}
		for _, n := range b.senders[i] {
			if len(e.Senders) == asMaxSendersServed {
				break
			}
			if n.Name != "" && !v.nameHidden(n.Name) {
				e.Senders = append(e.Senders, n)
			}
		}
	}
	return out
}

// asEntryOut is an entry's answer fields that come from the snapshot alone.
func asEntryOut(e asEntryView) AutomaticSenderEntry {
	out := AutomaticSenderEntry{ID: e.ID, GroupID: e.Group, ChannelHash: asHashHex(e.Channel), ChannelName: e.ChanName,
		HeardDirectly: e.Direct, RouteClass: e.Route.String(), FirstHop: e.hopHex(), PeriodSec: int(e.Period.Round(time.Second) / time.Second),
		JitterSec: e.Jitter.Seconds(), Messages: e.Messages, TypicalBytes: e.Typical, Since: asTime(e.Since),
		LastSeen: asTime(e.LastSeen), Running: e.Running, Breaks: e.Breaks, SamplePackets: []string{}}
	if !e.Running {
		out.StoppedAt = asTime(e.StoppedAt)
	}
	return out
}
