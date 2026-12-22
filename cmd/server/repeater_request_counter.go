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
}

func (c *Config) repeaterRequestStatsConfig() RepeaterRequestStatsConfig {
	if c == nil || c.RepeaterRequestStats == nil {
		return RepeaterRequestStatsConfig{Enabled: true, WindowDays: 7, ListRequestersFromPerDay: 100}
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

type requestHour struct {
	totals       map[byte]*destinationTotals // at most 256
	logins       map[requestLogin]int64      // earliest login (unix nanos), at most exitHintMaxAnonSenders
	firstRequest map[uint16]int64            // earliest REQ (unix nanos), same cap as req; stats only
}

func (b *requestHour) reset() {
	clear(b.totals)
	clear(b.logins)
	clear(b.firstRequest)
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
)

// Firmware appends a hop on flood and removes one on direct. A direct
// path alone is a plan. Only the difference between observed direct path
// lengths is evidence of relays. Keep a running lower bound, even for
// observations added later, without rescanning earlier observations.
type requestPath struct {
	flood, short, long uint8 // plus one, leaving zero for no evidence
	route              requestRoute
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
		p.route = requestFlood
		p.flood = max(p.flood, length, 1)
	case RouteDirect, RouteTransportDirect:
		if p.route != requestFlood {
			p.route = requestDirect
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

func (b *exitHintBucket) observeRequest(tx *StoreTx, i int, src, dest byte, value *requestCounts, full bool, toa *relayToA) {
	var prev requestPath
	if i > 0 {
		prev = tx.Observations[i-1].requestPath
	}
	obs := tx.Observations[i]
	next := prev
	if i == 0 {
		next.route = requestUnknown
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
		switch next.route {
		case requestFlood:
			delta.flood = 1
			if prev.route == requestDirect {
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

// Copy one hour at a time under the counter's lock. Never read a packet
// or hold the lock while sorting, querying metadata or encoding a response.
func (c *exitHintCounter) requestWindow(now time.Time) *[256]requestSummary {
	var result [256]requestSummary
	pairs := make(map[uint16]requestPairSummary) // at most 256 × 256
	type timedLogin struct {
		requestLogin
		at int64
	}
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
			for k, v := range b.req {
				first, known := b.firstRequest[k]
				buf = append(buf, pair{k, requestPairSummary{v, first, known}})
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
	for k, v := range pairs {
		sum := &result[byte(k)]
		sum.top = append(sum.top, rankedRequester{src: byte(k >> 8), requestCounts: v.requestCounts, firstRequest: v.firstRequest, timingKnown: v.timingKnown})
	}
	for i := range result {
		sum := &result[i]
		slices.SortFunc(sum.top, func(a, b rankedRequester) int {
			if a.requests != b.requests {
				return int(b.requests) - int(a.requests)
			}
			return int(a.src) - int(b.src)
		})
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
	return &result
}
