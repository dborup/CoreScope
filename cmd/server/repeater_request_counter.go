package main

import (
	"encoding/json"
	"math"
	"math/bits"
	"slices"
	"time"

	"github.com/meshcore-analyzer/configkey"
)

// #1335. The public rates and the naming threshold use the full configured
// window, even while the store has only part of that window in memory.
type RepeaterRequestStatsConfig struct {
	Enabled                  bool    `json:"enabled"`
	WindowDays               int     `json:"windowDays"`
	ListRequestersFromPerDay float64 `json:"listRequestersFromPerDay"`
	// #1765: the least share of a sender row's requests, in whole
	// percent, that the pairs naming it must account for. 0 is the
	// #1548 rule.
	NameMinSharePercent int `json:"nameMinSharePercent"`
}

func (c *Config) repeaterRequestStatsConfig() RepeaterRequestStatsConfig {
	if c == nil || c.RepeaterRequestStats == nil {
		return RepeaterRequestStatsConfig{Enabled: true, WindowDays: 7, ListRequestersFromPerDay: 100, NameMinSharePercent: 50}
	}
	return *c.RepeaterRequestStats
}

func readRepeaterRequestStatsConfig(keys *configkey.Doc, logf func(string, ...interface{})) *RepeaterRequestStatsConfig {
	const name = "repeaterRequestStats"
	raw := keys.Get(name)
	if raw == nil {
		return nil
	}
	var section map[string]json.RawMessage
	if kioskDecode(raw, &section) != nil {
		logf("[config] %s must be an object, using defaults", name)
		return nil
	}
	c := (*Config)(nil).repeaterRequestStatsConfig()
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
	if get("windowDays", &f, func() bool { return f == math.Trunc(f) && f >= 1 && f <= exitHintMaxWindowDays }) {
		c.WindowDays = int(f)
	}
	if get("listRequestersFromPerDay", &f, func() bool { return f >= 0 }) {
		c.ListRequestersFromPerDay = f
	}
	// Absent keeps the default; 0 is a value (the #1548 rule).
	if get("nameMinSharePercent", &f, func() bool { return f == math.Trunc(f) && f >= 0 && f <= 100 }) {
		c.NameMinSharePercent = int(f)
	}
	return &c
}

// requestCounts is the value of the existing #1282 (source,destination)
// map. The same value also accumulates a destination's exact totals, even
// if we run out of space to rank distinct pairs in this hour.
type requestCounts struct {
	requests, flood, direct, relays uint32
	airtime                         time.Duration
}

func (v *requestCounts) add(d requestCounts) {
	v.requests += d.requests
	v.flood += d.flood
	v.direct += d.direct
	v.relays += d.relays
	v.airtime += d.airtime
}

type destinationTotals struct {
	requestCounts
	logins, responses uint32
	sources           [4]uint64
	incomplete        bool
}

type requestLogin struct {
	dest   byte
	sender [32]byte
}

// #1481: first_seen comes from the ingestor's clock, the hour from the
// server's. A transmission stamped in the next hour, and at most
// requestClockTolerance ahead of the server's clock, counts in the
// server's current hour and leaves the window with it. One stamped
// further ahead is dropped, counted in outOfWindow, and withholds the
// destination's names while the server's next hour is in the window.
const (
	requestClockTolerance  = time.Minute
	requestMaxCarriedPairs = 256
)

type requestHour struct {
	totals       map[byte]*destinationTotals // at most 256
	logins       map[requestLogin]int64      // earliest login (unix nanos), at most exitHintMaxAnonSenders
	firstRequest map[uint16]int64            // earliest REQ (unix nanos), keys of req and carried; stats only
	// REQ pairs stamped in the next hour (#1481), at most
	// requestMaxCarriedPairs. Kept out of req, which the exit hint reads,
	// so the hint keeps refusing them. Allocated on first use.
	carried map[uint16]requestCounts
}

func (b *requestHour) reset() {
	clear(b.totals)
	clear(b.logins)
	clear(b.firstRequest)
	clear(b.carried)
}

func (b *requestHour) carriedPairs() map[uint16]requestCounts {
	if b.carried == nil {
		b.carried = make(map[uint16]requestCounts)
	}
	return b.carried
}

func (b *requestHour) destination(dest byte) *destinationTotals {
	if b.totals == nil {
		b.totals = make(map[byte]*destinationTotals)
	}
	if b.totals[dest] == nil {
		b.totals[dest] = &destinationTotals{}
	}
	return b.totals[dest]
}

// A self-upload also counts as a login here. Only the observer hint
// requires confirmation by another observer.
func (b *requestHour) record(dest byte, pt int, sender [32]byte, at int64) {
	v := b.destination(dest)
	if pt == PayloadRESPONSE {
		v.responses++
		return
	}
	v.logins++
	if b.logins == nil {
		b.logins = make(map[requestLogin]int64)
	}
	key := requestLogin{dest, sender}
	prev, seen := b.logins[key]
	if !seen && len(b.logins) >= exitHintMaxAnonSenders {
		v.incomplete = true // a missing login could hide a collision
		return
	}
	if !seen || at < prev {
		b.logins[key] = at
	}
}

// Only called for an admitted, first-counted REQ in the stats window.
// Sharing the hint's count map must not allocate a timestamp map when
// request stats are disabled or expand the cap on retained sender pairs.
func (b *requestHour) rememberFirstRequest(pair uint16, at int64) {
	if b.firstRequest == nil {
		b.firstRequest = make(map[uint16]int64)
	}
	if prev, seen := b.firstRequest[pair]; !seen || at < prev {
		b.firstRequest[pair] = at
	}
}

// Distinguish an uncounted transmission from one whose route is still
// unknown. A later observation may add route evidence only for the latter.
type requestRoute uint8

const (
	requestNotCounted requestRoute = iota
	requestUnknown
	requestDirect
	requestFlood

	// Set on a transmission counted in the hour before its stamp's
	// (#1481), so its later observations find the same bucket. It shares
	// route's byte, so StoreObs stays 168 bytes.
	requestCarried requestRoute = 1 << 7
)

// Firmware appends a hop on flood and removes one on direct. A direct
// path alone is a plan. Only the difference between observed direct path
// lengths is evidence of relays. Keep a running lower bound, even for
// observations added later, without rescanning earlier observations.
type requestPath struct {
	flood, short, long uint8 // plus one, leaving zero for no evidence
	route              requestRoute
}

func (p requestPath) kind() requestRoute { return p.route &^ requestCarried }
func (p requestPath) carried() bool      { return p.route&requestCarried != 0 }
func (p *requestPath) setKind(r requestRoute) {
	p.route = p.route&requestCarried | r
}

func (p *requestPath) observe(tx *StoreTx, o *StoreObs) {
	rt, ok := observationRouteType(o, tx)
	if !ok {
		return
	}
	n, valid := pathLenFast(o.PathJSON)
	var length uint8
	if valid && n <= 63 {
		length = uint8(n + 1)
	}
	switch rt {
	case RouteFlood, RouteTransportFlood:
		p.setKind(requestFlood)
		p.flood = max(p.flood, length, 1)
	case RouteDirect, RouteTransportDirect:
		if p.kind() != requestFlood {
			p.setKind(requestDirect)
		}
		if length > 0 {
			if p.short == 0 || length < p.short {
				p.short = length
			}
			p.long = max(p.long, length)
		}
	}
}

func (p requestPath) relays() uint32 {
	return uint32(max(p.flood, 1) - 1 + (p.long - p.short))
}

func (b *exitHintBucket) observeRequest(tx *StoreTx, i int, src, dest byte, value *requestCounts, full, carried bool, toa *relayToA) {
	var prev requestPath
	if i > 0 {
		prev = tx.Observations[i-1].requestPath
	}
	obs := tx.Observations[i]
	next := prev
	if i == 0 {
		next.route = requestUnknown
		if carried {
			next.route |= requestCarried
		}
	}
	next.observe(tx, obs)
	obs.requestPath = next
	if i > 0 && prev == next {
		return
	}

	total := b.destination(dest)
	total.sources[src>>6] |= 1 << (src & 63)
	total.incomplete = total.incomplete || full
	delta := requestCounts{relays: next.relays() - prev.relays()}
	if i == 0 {
		delta.requests = 1
	}
	// Count a mixed transmission once, under flood. A late flood replaces
	// a previous direct classification without increasing the count.
	if prev.route != next.route {
		switch next.kind() {
		case requestFlood:
			delta.flood = 1
			if prev.kind() == requestDirect {
				total.direct--
				if !full {
					value.direct--
				}
			}
		case requestDirect:
			delta.direct = 1
		}
	}
	if size := len(tx.RawHex) / 2; size > 0 {
		delta.airtime = toa.of(size) * time.Duration(delta.requests+delta.relays)
	}
	total.add(delta)
	value.add(delta)
}

const requesterLimit = 10

type rankedRequester struct {
	src byte
	requestCounts
	firstRequest int64
	timingKnown  bool
	keys         []requestCandidate
}

type requestCandidate struct {
	key        [32]byte
	firstLogin int64
}

type requestPairSummary struct {
	requestCounts
	firstRequest int64
	timingKnown  bool
}

type timedLogin struct {
	requestLogin
	at int64
}

type requestSummary struct {
	destinationTotals
	top []rankedRequester
}

func (v *destinationTotals) distinct() int {
	var n int
	for _, word := range v.sources {
		n += bits.OnesCount64(word)
	}
	return n
}

// #1548: one sender byte over all its pairs. A receiver keeps only its
// top requesterLimit senders, so a sender's total is summed here, from
// every pair, never from those lists.
type senderSummary struct {
	requestCounts
	receivers int
	// The sender's requestSenderReceivers busiest receivers, and the other
	// pairs that reach the naming rate and have a login to name them by.
	// src is the receiver here.
	top, keyed []rankedRequester
	keyedFull  bool
}

// Most requests first, then the lowest byte.
func rankedOrder(a, b rankedRequester) int {
	if a.requests != b.requests {
		return int(b.requests) - int(a.requests)
	}
	return int(a.src) - int(b.src)
}

// Keep the requestSenderReceivers busiest receivers in order. Any other
// pair is kept in keyed only if it reaches nameFrom requests, the least a
// name needs, and has a login to name it by; at most requestSenderKeyed
// of them, past which keyedFull withholds the row's name (F2: with a
// naming rate of 0 every pair would qualify).
func (v *senderSummary) rank(r rankedRequester, nameFrom uint32, logged func(dest byte) bool) {
	if i, _ := slices.BinarySearchFunc(v.top, r, rankedOrder); i < requestSenderReceivers {
		if v.top == nil {
			v.top = make([]rankedRequester, 0, requestSenderReceivers+1)
		}
		v.top = slices.Insert(v.top, i, r)
		if len(v.top) <= requestSenderReceivers {
			return
		}
		r = v.top[requestSenderReceivers]
		v.top = v.top[:requestSenderReceivers]
	}
	switch {
	case r.requests < nameFrom || !logged(r.src):
	case len(v.keyed) == requestSenderKeyed:
		v.keyedFull = true
	default:
		v.keyed = append(v.keyed, r)
	}
}

const (
	requestSenderReceivers = 5
	requestSenderKeyed     = 32
)

// Copy one hour at a time under the counter's lock. Never read a packet
// or hold the lock while sorting, querying metadata or encoding a response.
// nameFrom is the fewest requests a pair needs for a name (#1548).
func (c *exitHintCounter) requestWindow(now time.Time, nameFrom uint32) (*[256]requestSummary, *[256]senderSummary) {
	var result [256]requestSummary
	var senders [256]senderSummary
	pairs := make(map[uint16]requestPairSummary) // at most 256 × 256
	var logins []timedLogin
	type pair struct {
		k uint16
		v requestPairSummary
	}
	var buf []pair
	h := exitHintFloorHour(now.Unix())
	for i := range c.buckets {
		c.mu.Lock()
		b := &c.buckets[i]
		if b.used && b.hour <= h && b.hour > h-c.requestHours {
			for dest, v := range b.totals {
				sum := &result[dest]
				sum.add(v.requestCounts)
				sum.logins += v.logins
				sum.responses += v.responses
				sum.incomplete = sum.incomplete || v.incomplete
				for i, word := range v.sources {
					sum.sources[i] |= word
				}
			}
			for key, at := range b.logins {
				logins = append(logins, timedLogin{key, at})
			}
			for _, m := range [...]map[uint16]requestCounts{b.req, b.carried} {
				for k, v := range m {
					first, known := b.firstRequest[k]
					buf = append(buf, pair{k, requestPairSummary{v, first, known}})
				}
			}
		}
		c.mu.Unlock()
		for _, p := range buf {
			v, seen := pairs[p.k]
			if !seen {
				pairs[p.k] = p.v
				continue
			}
			v.add(p.v.requestCounts)
			if p.v.firstRequest < v.firstRequest {
				v.firstRequest = p.v.firstRequest
			}
			v.timingKnown = v.timingKnown && p.v.timingKnown
			pairs[p.k] = v
		}
		buf = buf[:0]
	}
	// Read after the buckets: a drop before any transmission counted there
	// is then always seen.
	c.mu.Lock()
	dropped := c.requestDropped
	c.mu.Unlock()
	for dest, hour := range dropped {
		if hour > h-c.requestHours {
			result[dest].incomplete = true
		}
	}
	// (sender byte, receiver) pairs with a login, keyed like pairs.
	var logged [1 << 16 / 64]uint64
	for _, login := range logins {
		k := uint16(login.sender[0])<<8 | uint16(login.dest)
		logged[k>>6] |= 1 << (k & 63)
	}
	for k, v := range pairs {
		sum := &result[byte(k)]
		sum.top = append(sum.top, rankedRequester{src: byte(k >> 8), requestCounts: v.requestCounts, firstRequest: v.firstRequest, timingKnown: v.timingKnown})
		from := &senders[byte(k>>8)]
		from.add(v.requestCounts)
		from.receivers++
		from.rank(rankedRequester{src: byte(k), requestCounts: v.requestCounts, firstRequest: v.firstRequest, timingKnown: v.timingKnown}, nameFrom, func(dest byte) bool {
			pk := k&0xff00 | uint16(dest)
			return logged[pk>>6]&(1<<(pk&63)) != 0
		})
	}
	for i := range result {
		sum := &result[i]
		slices.SortFunc(sum.top, rankedOrder)
		if len(sum.top) > requesterLimit {
			sum.top = slices.Clone(sum.top[:requesterLimit])
		}
	}
	for _, login := range logins {
		sum := &result[login.dest]
		for i := range sum.top {
			v := &sum.top[i]
			if v.src == login.sender[0] {
				if idx := slices.IndexFunc(v.keys, func(k requestCandidate) bool { return k.key == login.sender }); idx >= 0 {
					if login.at < v.keys[idx].firstLogin {
						v.keys[idx].firstLogin = login.at
					}
					break
				}
				if len(v.keys) == requesterLimit {
					sum.incomplete = true
					break
				}
				v.keys = append(v.keys, requestCandidate{login.sender, login.at})
				break
			}
		}
	}
	senderKeys(&senders, logins)
	return &result, &senders
}

// Attach the logins to each sender's kept pairs, not only to a
// receiver's top ten; every pair in keyed has at least one. One key
// more than requesterLimit marks a pair whose names are withheld, as too
// many keys withhold a receiver's names on the node page.
func senderKeys(senders *[256]senderSummary, logins []timedLogin) {
	kept := make(map[uint16]*rankedRequester)
	for i := range senders {
		for _, list := range [...][]rankedRequester{senders[i].top, senders[i].keyed} {
			for j := range list {
				kept[uint16(i)<<8|uint16(list[j].src)] = &list[j]
			}
		}
	}
	for _, login := range logins {
		v := kept[uint16(login.sender[0])<<8|uint16(login.dest)]
		if v == nil {
			continue
		}
		if j := slices.IndexFunc(v.keys, func(c requestCandidate) bool { return c.key == login.sender }); j >= 0 {
			if login.at < v.keys[j].firstLogin {
				v.keys[j].firstLogin = login.at
			}
		} else if len(v.keys) <= requesterLimit {
			v.keys = append(v.keys, requestCandidate{login.sender, login.at})
		}
	}
}
