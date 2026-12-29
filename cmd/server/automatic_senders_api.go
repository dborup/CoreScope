package main

import (
	"maps"
	"net/http"
	"slices"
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
	// #1804: senders that answer commands, and one row per sender name for
	// both kinds (answers and/or a steady entry keyed by that sender)
	ReplyRule AutomaticSendersReplyRule `json:"replyRule"` // values in force, for the help text
	Totals    AutomaticSendersTotals    `json:"totals"`    // the window's channel messages
	Senders   []AutomaticSenderRow      `json:"senders"`   // most messages first
}

type AutomaticSendersReplyRule struct {
	Enabled         bool     `json:"enabled"`    // replyBots.enabled: false means senders and totals are empty
	WindowDays      int      `json:"windowDays"` // the window the counts cover, days (UTC, today included)
	MaxDelaySec     int      `json:"maxDelaySec"`
	MinMessages     int      `json:"minMessages"`
	MinCommandShare float64  `json:"minCommandShare"`
	MinAskers       int      `json:"minAskers"`
	CommandPrefixes []string `json:"commandPrefixes"`
	CommandWords    []string `json:"commandWords"`
	AddressedByName bool     `json:"addressedByName"`
}

type AutomaticSendersTotals struct {
	ReadableMessages   int   `json:"readableMessages"`
	UnreadableMessages int   `json:"unreadableMessages"`
	ListedMessages     int   `json:"listedMessages"` // rows shown only
	ReadableAirtimeMs  int64 `json:"readableAirtimeMs"`
	ListedAirtimeMs    int64 `json:"listedAirtimeMs"` // rows shown only
	// #1804 M3: airtime with repeats, as AutomaticSenderRow.RelayAirtimeMs
	ReadableRelayAirtimeMs int64                      `json:"readableRelayAirtimeMs"`
	ListedRelayAirtimeMs   int64                      `json:"listedRelayAirtimeMs"` // rows shown only: the sum of their relayAirtimeMs
	PerDay                 []AutomaticSendersDayTotal `json:"perDay"`               // rows shown vs all readable, per UTC day
	PerHour                [24]int                    `json:"perHour"`              // messages of the rows shown, per UTC hour
}

// AutomaticSendersDayTotal is one UTC day of the totals: the share of the
// rows shown over time (#1804 M3).
type AutomaticSendersDayTotal struct {
	Date                 string `json:"date"`
	Listed               int    `json:"listed"` // messages of the rows shown
	All                  int    `json:"all"`    // every readable message
	ListedRelayAirtimeMs int64  `json:"listedRelayAirtimeMs"`
	AllRelayAirtimeMs    int64  `json:"allRelayAirtimeMs"`
}

type AutomaticSenderRow struct {
	Name      string                  `json:"name"`
	Answers   *AutomaticSenderAnswers `json:"answers,omitempty"`        // set when the reply rule lists it
	SteadyIDs []string                `json:"steadyEntryIds,omitempty"` // entries keyed by this sender name
	Messages  int                     `json:"messages"`
	AirtimeMs int64                   `json:"airtimeMs"` // one transmission each
	// RelayAirtimeMs (#1804 M3): relayAirtime summed over its messages,
	// the LoRa time on air of each message × its distinct repeaters, as
	// Relay Airtime Share counts them; its own transmission is not counted
	RelayAirtimeMs int64                    `json:"relayAirtimeMs"`
	Channels       []AutomaticSenderChannel `json:"channels"` // max 8
	PerDay         []AutomaticSenderDay     `json:"perDay"`   // listed: this sender's messages
	PerHour        [24]int                  `json:"perHour"`
	LastSeen       string                   `json:"lastSeen"`
	SamplePackets  []string                 `json:"samplePackets"` // max 20, still stored
	// dayRelayNs is RelayAirtimeMs per day of PerDay, in ns: summed into
	// the totals' days for the rows shown, never served on its own
	dayRelayNs []int64
}

type AutomaticSenderAnswers struct {
	Askers       int                    `json:"askers"` // capped at replyBots.limits.maxAskers; askersCapped says so
	AskersCapped bool                   `json:"askersCapped"`
	CommandShare float64                `json:"commandShare"`
	MedianSec    float64                `json:"medianSec"`
	P90Sec       float64                `json:"p90Sec"`
	Histogram    []int                  `json:"histogram"` // 5 s buckets up to maxDelaySec
	Starts       []AutomaticSenderStart `json:"starts"`    // max 5
}

type AutomaticSenderChannel struct {
	Hash           string  `json:"hash"`
	Name           string  `json:"name"`
	Messages       int     `json:"messages"`
	ShareOfChannel float64 `json:"shareOfChannel"`
}

type AutomaticSenderDay struct {
	Date   string `json:"date"`
	Listed int    `json:"listed"`
	All    int    `json:"all"`
}

type AutomaticSenderStart struct {
	Command string `json:"command"`
	Count   int    `json:"count"`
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
	// rows before filtering (#1804); resp.Senders is nil in the base
	rows []AutomaticSenderRow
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
		Entries: make([]AutomaticSenderEntry, 0, len(snap.entries)), ReplyRule: snap.replyRule}}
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
		if snap.replies != nil {
			for _, r := range snap.replies.rows {
				for _, h := range r.SamplePackets {
					if _, ok := st.byHash[h]; ok {
						held[h] = true
					}
				}
			}
		}
		st.mu.RUnlock()
		stored = func(h string) bool { return held[h] }
	} else {
		stored = func(string) bool { return false }
	}
	b.resp.CoverageFrom = asTime(from)
	steady := make(map[string][]string)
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
		if e.Origin != "" {
			steady[e.Origin] = append(steady[e.Origin], e.ID)
		}
	}
	b.buildRows(snap.replies, steady, from, stored)
	return b
}

// buildRows copies the snapshot's rows (#1804): a row keeps only sample
// hashes still stored, gets the IDs of the entries listed above that are
// keyed by its sender, and is dropped when it is neither listed by the
// reply rule nor has such an entry, or when its last message is older than
// the store.
func (b *asBase) buildRows(rs *rbSnapshot, steady map[string][]string, from int64, stored func(string) bool) {
	b.resp.Totals = AutomaticSendersTotals{PerDay: []AutomaticSendersDayTotal{}}
	if rs == nil {
		return
	}
	t := &b.resp.Totals
	t.ReadableAirtimeMs = rs.readAirUs / 1000
	t.PerDay = make([]AutomaticSendersDayTotal, len(rs.days))
	var relay int64
	for k, d := range rs.days {
		t.PerDay[k] = AutomaticSendersDayTotal{Date: rbDate(d), All: rs.readable[k], AllRelayAirtimeMs: rs.readRelayNs[k] / int64(time.Millisecond)}
		t.ReadableMessages += rs.readable[k]
		t.UnreadableMessages += rs.unreadable[k]
		relay += rs.readRelayNs[k]
	}
	t.ReadableRelayAirtimeMs = relay / int64(time.Millisecond)
	b.rows = make([]AutomaticSenderRow, 0, len(rs.rows))
	for i, r := range rs.rows {
		ids := steady[r.Name]
		if r.Answers == nil && len(ids) == 0 || from != 0 && rs.lastSeen[i] != 0 && rs.lastSeen[i] < from {
			continue
		}
		r.SteadyIDs = ids
		samples := make([]string, 0, len(r.SamplePackets))
		for _, h := range r.SamplePackets {
			if stored(h) {
				samples = append(samples, h)
			}
		}
		r.SamplePackets = samples
		b.rows = append(b.rows, r)
	}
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
// written. Every listed part of the totals is summed here from the rows
// shown, so a hidden row is in none of them: the answer is the one in
// which that sender was never listed, whose messages count among all
// readable messages like everyone else's (#1804 M3).
func (b *asBase) visible(v asVisibilitySet) AutomaticSendersResponse {
	out := b.resp
	out.Senders = make([]AutomaticSenderRow, 0, len(b.rows))
	out.Totals.PerDay = slices.Clone(b.resp.Totals.PerDay)
	dayRelay := make([]int64, len(out.Totals.PerDay))
	for _, r := range b.rows {
		if v.nameHidden(r.Name) {
			continue
		}
		out.Senders = append(out.Senders, r)
		out.Totals.ListedMessages += r.Messages
		out.Totals.ListedAirtimeMs += r.AirtimeMs
		out.Totals.ListedRelayAirtimeMs += r.RelayAirtimeMs
		for k := range out.Totals.PerDay {
			if k < len(r.PerDay) {
				out.Totals.PerDay[k].Listed += r.PerDay[k].Listed
			}
			if k < len(r.dayRelayNs) {
				dayRelay[k] += r.dayRelayNs[k]
			}
		}
		for h, n := range r.PerHour {
			out.Totals.PerHour[h] += n
		}
	}
	for k, ns := range dayRelay {
		out.Totals.PerDay[k].ListedRelayAirtimeMs = ns / int64(time.Millisecond)
	}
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
