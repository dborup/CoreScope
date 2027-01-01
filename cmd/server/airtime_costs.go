package main

import (
	"sort"

	"github.com/meshcore-analyzer/lora"
)

// airtime_costs.go — issue #1977 part 2: what one message costs, for
// Tools › What does a message cost? (public/message-cost.js). It rides on
// the groups' pass (airtime_groups.go) inside Relay Airtime Share's walk:
// no second walk over the store, the same cache, the same switch
// (analytics.airtimeGroups.enabled).
//
// For each kind of packet that people send and that spreads, the median and
// the middle half of two numbers per packet: the repeaters identified in its
// paths (distinctRelayCount, as the walk's score counts them, zero
// included) and its airtime (the walk's score: time on air times those
// repeaters). The kinds:
//
//	scopes      readable channel messages (the groups' readable: GRP_TXT
//	            the server read, #wardriving left out) sent by flood, by
//	            scope: none (route 1, or route 0 with transport code 0, as
//	            the firewall badge reads it), each scope in the server's own
//	            list (Config.EffectiveHashRegions, the names the ingestor
//	            derives its keys from), and other: every other scoped
//	            message together (a name the list does not hold, such as an
//	            admin-approved one, or no name resolved)
//	advert      adverts that spread (the groups' adverts and adverts_beyond)
//	private     TXT_MSG sent by flood (route 0 or 1)
//	fetchFlood  REQ, RESPONSE and ANON_REQ sent to the whole mesh
//	            (fetchFlood, as part 1's route split)
//
// A kind or a scope is in the answer only from airtimeCostsMinMessages
// packets in the window. They are sums of many packets: a hidden node's
// messages are in them as they are in the walk's totals, and no figure is
// about one node. fetchDirect is part 1's direct route part (packets and
// the time on air of its average frame): observers hear few of those, so
// the page estimates instead of measuring. channelData is the time on air
// of one transmission of a picture sent as channel data, a frame of
// airtimeCostsPictureMin to Max bytes, under the walk's preset: calculated.
//
// Memory: one fixed histogram pair per kind and scope, 256 uint32 buckets
// for repeaters (one each; 255 and more together) and 512 for airtime
// (exactly zero; then 31.25 ms up to 2 s, 0.25 s up to 32 s and 1 s up to
// 358 s; more together): 3 KiB. A scope's pair is made on its first
// readable message, so there are at most len(list) + 2 scope pairs plus
// three kind pairs (9 KiB, in the pass): a mesh with 30 scopes in use adds
// 99 KiB a pass, a list of 1,100 names every one of them in use 3.3 MiB.
// The list's name → index map is built with the pass, before the lock:
// about 24 bytes a name. A quartile is its bucket's lower edge for
// repeaters (exact up to 254) and its middle for airtime (exact at zero,
// within 16 ms up to 2 s, 0.125 s up to 32 s, 0.5 s up to 358 s). A
// quartile in a top bucket is that bucket's lower edge, RepeatersCap or
// AirtimeCapNs: the page says "or more" (#1977, PR#1991 review F1, F5).
//
// Cost in the walk: per readable flood message its scope (a header nibble,
// one compare with the last message's scope name, a map lookup when it
// differs) and two increments; per spreading advert, flood private message
// and flood fetching packet, two increments.

const (
	airtimeCostsMinMessages = 50
	costBuckets             = 512
	costRelayBuckets        = 256
	// Airtime buckets: 0 holds exactly zero (no repeater identified); then
	// costTinyBuckets of costTinyStep from 0, costFineBuckets of
	// costFineStep from costFineFrom, and costCoarseStep to the top.
	costTinyBuckets = 64
	costTinyStep    = int64(31_250_000)
	costFineFrom    = costTinyStep * costTinyBuckets // 2 s
	costFineBuckets = 120
	costFineStep    = int64(250e6)
	costCoarseFrom  = costFineFrom + costFineStep*costFineBuckets // 32 s
	costCoarseStep  = int64(1e9)
	costFirstFine   = 1 + costTinyBuckets
	costFirstCoarse = costFirstFine + costFineBuckets
	// A picture sent as channel data (IM3, IM4): its frame, in bytes.
	airtimeCostsPictureMin = 144
	airtimeCostsPictureMax = 161
)

// AirtimeCosts is the groups' "costs" field (#1977).
type AirtimeCosts struct {
	MinMessages int `json:"minMessages"`
	// Scopes are the readable channel messages by scope, the most airtime
	// first, each with at least MinMessages messages.
	Scopes []AirtimeScopeCost `json:"scopes"`
	// ScopesUnder counts the scopes (no scope and other included) with
	// readable messages, but fewer than MinMessages.
	ScopesUnder int              `json:"scopesUnder"`
	Advert      *AirtimeCost     `json:"advert"`
	Private     *AirtimeCost     `json:"private"`
	FetchFlood  *AirtimeCost     `json:"fetchFlood"`
	FetchDirect AirtimeRoutePart `json:"fetchDirect"`
	ChannelData AirtimePicture   `json:"channelData"`
	// RepeatersCap and AirtimeCapNs: a quartile at or above them is the
	// top bucket's, which holds everything from there up: "or more".
	RepeatersCap int64 `json:"repeatersCap"`
	AirtimeCapNs int64 `json:"airtimeCapNs"`
}

// AirtimeScopeCost is one scope. Kind is none (no scope), named (Name, from
// the server's list) or other (every scoped message the list does not name).
type AirtimeScopeCost struct {
	Kind string `json:"kind"`
	Name string `json:"name,omitempty"`
	AirtimeCost
}

// AirtimeCost is the median and middle half of one kind's packets.
type AirtimeCost struct {
	Messages  int              `json:"messages"`
	Repeaters AirtimeQuartiles `json:"repeaters"`
	AirtimeNs AirtimeQuartiles `json:"airtimeNs"`
}

// AirtimeQuartiles: Low and High are the 25th and 75th percentile.
type AirtimeQuartiles struct {
	Low    int64 `json:"low"`
	Median int64 `json:"median"`
	High   int64 `json:"high"`
}

// AirtimePicture is the time on air of one transmission of a picture.
type AirtimePicture struct {
	MinBytes int   `json:"minBytes"`
	MaxBytes int   `json:"maxBytes"`
	MinNs    int64 `json:"minNs"`
	MaxNs    int64 `json:"maxNs"`
}

// costAirtimeBucket is the airtime bucket of a score.
func costAirtimeBucket(ns int64) int {
	switch {
	case ns <= 0:
		return 0
	case ns < costFineFrom:
		return 1 + int(ns/costTinyStep)
	case ns < costCoarseFrom:
		return costFirstFine + int((ns-costFineFrom)/costFineStep)
	}
	return min(costFirstCoarse+int((ns-costCoarseFrom)/costCoarseStep), costBuckets-1)
}

// costBucketLow is an airtime bucket's lower edge, and step its width.
func costBucketLow(b int) (low, step int64) {
	switch {
	case b <= 0:
		return 0, 0
	case b < costFirstFine:
		return int64(b-1) * costTinyStep, costTinyStep
	case b < costFirstCoarse:
		return costFineFrom + int64(b-costFirstFine)*costFineStep, costFineStep
	}
	return costCoarseFrom + int64(b-costFirstCoarse)*costCoarseStep, costCoarseStep
}

// costAirtimeCap is the top bucket's lower edge: it holds everything above.
var costAirtimeCap, _ = costBucketLow(costBuckets - 1)

// costBucketValue is what a quartile in airtime bucket b reports: zero for
// zero, the top bucket's lower edge (costAirtimeCap, "or more"), else the
// bucket's middle.
func costBucketValue(b int) int64 {
	low, step := costBucketLow(b)
	if b <= 0 || b >= costBuckets-1 {
		return low
	}
	return low + step/2
}

// costHist is one kind's or scope's histograms.
type costHist struct {
	n       int
	relays  [costRelayBuckets]uint32
	airtime [costBuckets]uint32
}

func (h *costHist) add(relays int, score int64) {
	h.n++
	h.relays[max(0, min(relays, costRelayBuckets-1))]++
	h.airtime[costAirtimeBucket(score)]++
}

// costQuantile is the bucket that holds the k-th packet (0-based).
func costQuantile(b []uint32, k int) int {
	seen := 0
	for i, c := range b {
		seen += int(c)
		if seen > k {
			return i
		}
	}
	return len(b) - 1
}

func (h *costHist) cost() AirtimeCost {
	k := func(q int) int { return (h.n - 1) * q / 4 }
	r := func(q int) int64 { return int64(costQuantile(h.relays[:], k(q))) }
	a := func(q int) int64 { return costBucketValue(costQuantile(h.airtime[:], k(q))) }
	return AirtimeCost{
		Messages:  h.n,
		Repeaters: AirtimeQuartiles{Low: r(1), Median: r(2), High: r(3)},
		AirtimeNs: AirtimeQuartiles{Low: a(1), Median: a(2), High: a(3)},
	}
}

// costOf is a kind's cost, or nil under the minimum.
func costOf(h *costHist) *AirtimeCost {
	if h.n < airtimeCostsMinMessages {
		return nil
	}
	c := h.cost()
	return &c
}

const (
	costScopeNone  = 0
	costScopeOther = 1
	costScopeFirst = 2 // the list's names start here
)

// costsPass is the groups' part for #1977.
type costsPass struct {
	names   []string       // the server's list; names[i] is scope i+costScopeFirst
	nameIdx map[string]int // name → scope, built before the lock
	scopes  []*costHist    // scope → histogram, nil until its first message
	curName string         // the last scoped message's name and scope
	curIdx  int

	advert, private, fetchFlood costHist
}

func (c *costsPass) init(conf *Config) {
	c.names = conf.EffectiveHashRegions()
	c.nameIdx = make(map[string]int, len(c.names))
	for i, n := range c.names {
		c.nameIdx[n] = i + costScopeFirst
	}
	c.scopes = make([]*costHist, len(c.names)+costScopeFirst)
	c.curIdx = -1
}

// scopeOf is a channel message's scope, or -1 when it was not sent by
// flood.
func (c *costsPass) scopeOf(tx *StoreTx) int {
	if len(tx.RawHex) < 2 {
		return -1
	}
	v := hexNibble[tx.RawHex[1]]
	switch {
	case v > 15:
		return -1
	case v&3 == RouteFlood:
		return costScopeNone
	case v&3 != RouteTransportFlood:
		return -1
	}
	if len(tx.RawHex) >= 6 {
		if code, ok := hexWord(tx.RawHex[2:6]); ok && code == 0 {
			return costScopeNone
		}
	}
	name := tx.ScopeName
	if c.curIdx < 0 || name != c.curName {
		idx, ok := c.nameIdx[name]
		if !ok {
			idx = costScopeOther
		}
		c.curName, c.curIdx = name, idx
	}
	return c.curIdx
}

// channel counts one readable channel message.
func (c *costsPass) channel(tx *StoreTx, relays int, score int64) {
	i := c.scopeOf(tx)
	if i < 0 {
		return
	}
	h := c.scopes[i]
	if h == nil {
		h = new(costHist)
		c.scopes[i] = h
	}
	h.add(relays, score)
}

// result builds the costs field; fetchDirect is the pass's direct part.
func (c *costsPass) result(fetchDirect AirtimeRoutePart, preset lora.Preset) *AirtimeCosts {
	out := &AirtimeCosts{
		MinMessages:  airtimeCostsMinMessages,
		Scopes:       []AirtimeScopeCost{},
		Advert:       costOf(&c.advert),
		Private:      costOf(&c.private),
		FetchFlood:   costOf(&c.fetchFlood),
		FetchDirect:  fetchDirect,
		RepeatersCap: costRelayBuckets - 1,
		AirtimeCapNs: costAirtimeCap,
		ChannelData: AirtimePicture{
			MinBytes: airtimeCostsPictureMin, MaxBytes: airtimeCostsPictureMax,
			MinNs: int64(lora.TimeOnAir(airtimeCostsPictureMin, preset)),
			MaxNs: int64(lora.TimeOnAir(airtimeCostsPictureMax, preset)),
		},
	}
	for i, h := range c.scopes {
		if h == nil {
			continue
		}
		if h.n < airtimeCostsMinMessages {
			out.ScopesUnder++
			continue
		}
		s := AirtimeScopeCost{Kind: "named", AirtimeCost: h.cost()}
		switch i {
		case costScopeNone:
			s.Kind = "none"
		case costScopeOther:
			s.Kind = "other"
		default:
			s.Name = c.names[i-costScopeFirst]
		}
		out.Scopes = append(out.Scopes, s)
	}
	sort.SliceStable(out.Scopes, func(a, b int) bool {
		x, y := out.Scopes[a], out.Scopes[b]
		if x.AirtimeNs.Median != y.AirtimeNs.Median {
			return x.AirtimeNs.Median > y.AirtimeNs.Median
		}
		return x.Messages > y.Messages
	})
	return out
}
