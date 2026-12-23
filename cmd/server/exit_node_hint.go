package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"math/bits"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meshcore-analyzer/configkey"
	"golang.org/x/sync/singleflight"
)

// #1282 M1a: a "behaves like an exit node" hint for observers, from
// sustained session REQ traffic. It is a hint, never the role itself:
// precedence is device-reported role > operator firmware rule > this hint
// (resolveObserverRole decides the first two).
//
// The rule (the "Revised rule" on #1282), over a rolling window of
// windowDays wall-clock days:
//
//	R1 the observer's own node role is in roles (an unknown role is not a
//	   candidate);
//	R2 at least minLoginsHeardByOthers ANON_REQs carry the observer's full
//	   key (srcPubKey, legacy ephemeralPubKey) and were heard by another
//	   observer: their dest bytes are the session destinations;
//	R3 session REQs per day present >= minSessionReqPerDay;
//	R4 session REQs in >= minActiveHours distinct UTC hours of the day;
//	R5 ANON_REQs per day present >= minAnonReqPerDay (optional);
//	R6 median gap between those ANON_REQs <= maxMedianAnonGapSec (optional).
//
// A session REQ is a REQ whose 1-byte src hash is the observer id's first
// byte and whose 1-byte dest hash is a session destination. Q3, as narrowed
// by the owner (2026-12-15), applies to logins only: an ANON_REQ counts,
// and its dest byte becomes a session destination, only once an observer
// whose id is not its sender key heard it. That is the anchor against
// self-promotion. A REQ counts once per transmission whoever heard it, the
// candidate's own uploads included; it only counts as a session REQ
// against a destination such a login established.
//
// Counting happens at ingest in exitHintCounter.observe, called after each
// non-duplicate addObservation (Load, LoadChunked, the background chunk
// merge, IngestNewFromDB, IngestNewObservations). Nothing is written to the DB
// (#1283). The counter follows the wall clock, not the packet store, so a
// memory-driven packet eviction leaves it alone; it serves the hours it
// was fed as coverageHours (Q8).

const (
	exitHintDefaultWindowDays          = 7
	exitHintMaxWindowDays              = 14 // bounds the ring: at most 336 buckets
	exitHintDefaultMinLogins           = 1
	exitHintDefaultMinSessionReqPerDay = 160 // owner decision on #1282, 2026-12-15
	exitHintDefaultMinActiveHours      = 20
	exitHintSnapshotTTL                = 60 * time.Second

	// Per-bucket caps. A new key beyond a cap is dropped and counted in
	// exitHintCounter.dropped, visible in /api/perf.
	exitHintMaxReqPairs    = 2048 // (src byte, dest byte) pairs
	exitHintMaxAnonSenders = 512
	exitHintMaxAnonTimes   = 2048
	exitHintMaxPresent     = 4096 // observers
)

// exitHintKnownRoles are the node roles the roles member may name.
var exitHintKnownRoles = []string{"companion", "repeater", "room", "sensor"}

// ExitNodeHintConfig is config.json exitNodeHint, resolved: every member
// set, a nil threshold is a condition that is off. It is also the
// /api/config/client block, so the browser reads the server's values and
// never a copy of them.
type ExitNodeHintConfig struct {
	Enabled                bool     `json:"enabled"`
	WindowDays             int      `json:"windowDays"`
	Roles                  []string `json:"roles"`
	MinLoginsHeardByOthers *int     `json:"minLoginsHeardByOthers"`
	MinSessionReqPerDay    *float64 `json:"minSessionReqPerDay"`
	MinActiveHours         *int     `json:"minActiveHours"`
	MinAnonReqPerDay       *float64 `json:"minAnonReqPerDay"`
	MaxMedianAnonGapSec    *float64 `json:"maxMedianAnonGapSec"`
}

func defaultExitNodeHintConfig() ExitNodeHintConfig {
	logins, hours := exitHintDefaultMinLogins, exitHintDefaultMinActiveHours
	perDay := float64(exitHintDefaultMinSessionReqPerDay)
	return ExitNodeHintConfig{
		Enabled:                true,
		WindowDays:             exitHintDefaultWindowDays,
		Roles:                  []string{"companion"},
		MinLoginsHeardByOthers: &logins,
		MinSessionReqPerDay:    &perDay,
		MinActiveHours:         &hours,
	}
}

// readExitNodeHintConfig reads exitNodeHint by canonical keys (#884). nil
// when the section is absent or not an object: the defaults apply and
// exitNodeHintSet is false. An unusable member keeps its default (Q6), and
// every problem goes into one warning.
func readExitNodeHintConfig(keys *configkey.Doc, logf func(string, ...interface{})) *ExitNodeHintConfig {
	raw := keys.Get("exitNodeHint")
	if raw == nil {
		return nil
	}
	var section map[string]json.RawMessage
	if kioskDecode(raw, &section) != nil {
		logf("[config] exitNodeHint: the section is not an object; using the defaults")
		return nil
	}
	c := defaultExitNodeHintConfig()
	var problems []string
	get := func(name string) json.RawMessage { return keys.Get("exitNodeHint", name) }

	if v := get("enabled"); v != nil {
		var b bool
		if json.Unmarshal(v, &b) != nil || string(v) == "null" {
			problems = append(problems, "enabled is not true or false")
		} else {
			c.Enabled = b
		}
	}
	if v := get("windowDays"); v != nil {
		var f float64
		if kioskDecode(v, &f) != nil || f != math.Trunc(f) || f < 1 || f > exitHintMaxWindowDays {
			problems = append(problems, fmt.Sprintf("windowDays is not a whole number in 1-%d", exitHintMaxWindowDays))
		} else {
			c.WindowDays = int(f)
		}
	}
	if v := get("roles"); v != nil {
		var list []string
		ok := kioskDecode(v, &list) == nil && len(list) > 0
		var roles []string
		for _, r := range list {
			r = strings.ToLower(strings.TrimSpace(r))
			if !kioskOneOf(r, exitHintKnownRoles) {
				ok = false
				break
			}
			roles = append(roles, r)
		}
		if !ok {
			problems = append(problems, "roles is not a non-empty list of "+strings.Join(exitHintKnownRoles, ", "))
		} else {
			c.Roles = roles
		}
	}
	// threshold reads a nullable number >= 0 (whole and at most max when
	// whole is set) into *dst; JSON null switches the condition off.
	threshold := func(name string, whole bool, max float64, set func(*float64)) {
		v := get(name)
		if v == nil {
			return
		}
		if string(v) == "null" {
			set(nil)
			return
		}
		var f float64
		if json.Unmarshal(v, &f) != nil || f < 0 || f > max || (whole && f != math.Trunc(f)) {
			kind := "a number >= 0"
			if whole {
				kind = "a whole number >= 0"
			}
			if max < math.MaxInt32 {
				kind = fmt.Sprintf("a whole number in 0-%d", int(max))
			}
			problems = append(problems, fmt.Sprintf("%s is not %s or null", name, kind))
			return
		}
		set(&f)
	}
	intSet := func(dst **int) func(*float64) {
		return func(f *float64) {
			if f == nil {
				*dst = nil
				return
			}
			n := int(*f)
			*dst = &n
		}
	}
	floatSet := func(dst **float64) func(*float64) { return func(f *float64) { *dst = f } }
	threshold("minLoginsHeardByOthers", true, math.MaxInt32, intSet(&c.MinLoginsHeardByOthers))
	threshold("minSessionReqPerDay", false, math.MaxInt32, floatSet(&c.MinSessionReqPerDay))
	threshold("minActiveHours", true, 24, intSet(&c.MinActiveHours))
	threshold("minAnonReqPerDay", false, math.MaxInt32, floatSet(&c.MinAnonReqPerDay))
	threshold("maxMedianAnonGapSec", false, math.MaxInt32, floatSet(&c.MaxMedianAnonGapSec))

	if len(problems) > 0 {
		logf("[config] exitNodeHint: %s; using the default for each of these", strings.Join(problems, "; "))
	}
	return &c
}

// exitNodeHintConfig is the resolved section, or the defaults.
func (c *Config) exitNodeHintConfig() ExitNodeHintConfig {
	if c == nil || c.ExitNodeHint == nil {
		return defaultExitNodeHintConfig()
	}
	return *c.ExitNodeHint
}

// exitNodeHintSet is whether config.json has a usable exitNodeHint section
// (an object), for the customizer to tell set values from defaults.
func (c *Config) exitNodeHintSet() bool {
	return c != nil && c.ExitNodeHint != nil
}

// ExitNodeHintChecks is each condition's result: nil when the condition is
// off (its threshold is null).
type ExitNodeHintChecks struct {
	LoginsHeardByOthers *bool `json:"loginsHeardByOthers"`
	SessionReqPerDay    *bool `json:"sessionReqPerDay"`
	ActiveHours         *bool `json:"activeHours"`
	AnonReqPerDay       *bool `json:"anonReqPerDay"`
	MedianAnonGapSec    *bool `json:"medianAnonGapSec"`
}

// ExitNodeHintBasis is what the hint rests on, served for every observer
// that passes R1 while the hint is enabled, flagged or not, so thresholds
// can be tuned against it. Rates and days are rounded to one decimal, and
// the checks compare the rounded values, so a client re-evaluating the
// served basis gets the same answer. daysPresent has two decimals.
type ExitNodeHintBasis struct {
	NodeRole            string              `json:"nodeRole"`
	SessionReqPerDay    float64             `json:"sessionReqPerDay"`
	ActiveHours         int                 `json:"activeHours"`
	AnonReqPerDay       float64             `json:"anonReqPerDay"`
	LoginsHeardByOthers int                 `json:"loginsHeardByOthers"`
	SessionDestinations int                 `json:"sessionDestinations"`
	MedianAnonGapSec    *float64            `json:"medianAnonGapSec"`
	DaysPresent         float64             `json:"daysPresent"`
	CoverageHours       int                 `json:"coverageHours"`
	Checks              ExitNodeHintChecks  `json:"checks"`
	Flagged             bool                `json:"flagged"`
	SuppressedBy        *ObserverRoleSource `json:"suppressedBy"`
}

// ExitNodeHintPerfStats is the counter's /api/perf block.
type ExitNodeHintPerfStats struct {
	WindowHours    int     `json:"windowHours"`
	Buckets        int     `json:"buckets"` // hours in the window the counter was fed
	ReqPairs       int     `json:"reqPairs"`
	AnonSenders    int     `json:"anonSenders"`
	AnonTimes      int     `json:"anonTimes"`
	Present        int     `json:"present"`
	Entries        int     `json:"entries"` // the four above together
	Dropped        int64   `json:"dropped"` // new keys refused at a per-bucket cap
	OutOfWindow    int64   `json:"outOfWindow"`
	Evaluations    int64   `json:"evaluations"`
	LastEvaluateMs float64 `json:"lastEvaluateMs"`
}

// exitHintAnonCell is one sender key's ANON_REQs heard by another observer
// in one hour.
type exitHintAnonCell struct {
	count uint32
	dests [4]uint64 // bitmap of dest bytes
	times []int64   // unix seconds of each counted ANON_REQ (capped per bucket)
}

// exitHintBucket is one UTC hour of the ring.
type exitHintBucket struct {
	hour        int64 // unix hour this bucket holds; valid when used
	used        bool
	req         map[uint16]requestCounts // src byte << 8 | dest byte → REQs
	requestHour                          // #1335 destination totals and login ties
	anon        map[[32]byte]*exitHintAnonCell
	anonTimes   int
	present     map[string]struct{} // observers that uploaded an observation
}

func (b *exitHintBucket) reset(hour int64) {
	b.hour, b.used, b.anonTimes = hour, true, 0
	b.requestHour.reset()
	if b.req == nil {
		b.req = make(map[uint16]requestCounts)
		b.anon = make(map[[32]byte]*exitHintAnonCell)
		b.present = make(map[string]struct{})
		return
	}
	clear(b.req)
	clear(b.anon)
	clear(b.present)
}

// exitHintCounter is the ring of windowDays × 24 hour buckets, indexed by
// unix hour mod its length. Each bucket keeps its own hour, so out-of-order
// feeds (background chunks beside live ingest) land in the right one, and a
// bucket that falls out of the window is reset when its slot is reused.
type exitHintCounter struct {
	mu                      sync.Mutex
	buckets                 []exitHintBucket
	hintHours, requestHours int64
	toa                     relayToA
	requests                atomic.Pointer[requestSnapshot]
	dropped                 int64
	outOfWindow             int64
	requestDropped          [256]int64       // per destination, withhold names while this hour is in the window (#1481)
	latestNow               int64            // the latest server time observe has seen, unix nanos (#1509)
	now                     func() time.Time // a test seam

	ttl         time.Duration
	snap        atomic.Pointer[exitHintSnapshot]
	sf          singleflight.Group
	evaluations atomic.Int64
	lastEvalNs  atomic.Int64
}

// newExitHintCounter is the hint in isolation.
func newExitHintCounter(cfg ExitNodeHintConfig) *exitHintCounter {
	return newTrafficCounter(&Config{ExitNodeHint: &cfg, RepeaterRequestStats: &RepeaterRequestStatsConfig{}})
}

// Both consumers use the same classification, feed sites and hourly
// buckets. Size the ring for the longer window and filter each read.
func newTrafficCounter(cfg *Config) *exitHintCounter {
	hours := func(on bool, days int) int64 {
		if !on {
			return 0
		}
		if days < 1 || days > exitHintMaxWindowDays {
			days = exitHintDefaultWindowDays
		}
		return int64(days) * 24
	}
	hint, req := cfg.exitNodeHintConfig(), cfg.repeaterRequestStatsConfig()
	h, r := hours(hint.Enabled, hint.WindowDays), hours(req.Enabled, req.WindowDays)
	if h == 0 && r == 0 {
		return nil
	}
	return &exitHintCounter{
		buckets: make([]exitHintBucket, max(h, r)), hintHours: h, requestHours: r,
		toa: relayToA{preset: resolveLoRaPresetConfig(cfg, nil)},
		now: time.Now, ttl: exitHintSnapshotTTL,
	}
}

// exitHintHour returns the unix hour of a stored timestamp. The common
// "YYYY-MM-DDTHH…Z" form is read without time.Parse.
func exitHintHour(ts string) (int64, bool) {
	if len(ts) >= 14 && ts[len(ts)-1] == 'Z' && ts[4] == '-' && ts[7] == '-' && ts[10] == 'T' {
		y, ok1 := exitHintDigits(ts[0:4])
		mo, ok2 := exitHintDigits(ts[5:7])
		d, ok3 := exitHintDigits(ts[8:10])
		h, ok4 := exitHintDigits(ts[11:13])
		if ok1 && ok2 && ok3 && ok4 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h < 24 {
			return time.Date(y, time.Month(mo), d, h, 0, 0, 0, time.UTC).Unix() / 3600, true
		}
	}
	t, ok := parseObsTimestamp(ts)
	if !ok {
		return 0, false
	}
	return exitHintFloorHour(t.Unix()), true
}

func exitHintFloorHour(sec int64) int64 {
	h := sec / 3600
	if sec < 0 && sec%3600 != 0 {
		h--
	}
	return h
}

func exitHintDigits(s string) (int, bool) {
	n := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		n = n*10 + int(c-'0')
	}
	return n, true
}

// exitHintByte reads a 2-hex-digit hash field of a decoded payload.
func exitHintByte(decoded map[string]interface{}, key string) (byte, bool) {
	s, _ := decoded[key].(string)
	if len(s) < 2 {
		return 0, false
	}
	hi, lo := exitHintNibble(s[0]), exitHintNibble(s[1])
	if hi < 0 || lo < 0 {
		return 0, false
	}
	return byte(hi<<4 | lo), true
}

func exitHintNibble(c byte) int {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0')
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10
	}
	return -1
}

// exitHintKey decodes a 64-hex-digit public key.
func exitHintKey(s string) ([32]byte, bool) {
	var k [32]byte
	if len(s) != 64 {
		return k, false
	}
	if _, err := hex.Decode(k[:], []byte(s)); err != nil {
		return k, false
	}
	return k, true
}

// bucketLocked returns the bucket for unix hour h, reset when its slot
// held an older hour, or nil when h is outside the window. c.mu is held.
func (c *exitHintCounter) bucketLocked(h, nowH int64) *exitHintBucket {
	n := int64(len(c.buckets))
	if h > nowH || h <= nowH-n {
		c.outOfWindow++
		return nil
	}
	b := &c.buckets[h%n]
	switch {
	case !b.used || b.hour < h:
		b.reset(h)
	case b.hour > h:
		c.outOfWindow++
		return nil
	}
	return b
}

// observe feeds tx.Observations[i], just appended; the observations before
// it are the ones the transmission already had. O(1) per observation: one
// presence insert, and for an ANON_REQ (the payload type is checked first)
// a short scan of the earlier observations that stops at the first one
// heard by another observer.
func (c *exitHintCounter) observe(tx *StoreTx, i int) {
	if c == nil || i < 0 || i >= len(tx.Observations) {
		return
	}
	obs := tx.Observations[i]
	pt := -1
	if tx.PayloadType != nil {
		pt = *tx.PayloadType
	}

	// Classify the transmission before taking the lock.
	var (
		valid, countAnon bool
		src, dest        byte
		sender           [32]byte
	)
	switch pt {
	case PayloadREQ:
		d := tx.ParsedDecoded()
		var ok bool
		src, ok = exitHintByte(d, "srcHash")
		dest, valid = exitHintByte(d, "destHash")
		valid = valid && ok && (i == 0 || c.requestHours != 0)
	case PayloadANON_REQ:
		d := tx.ParsedDecoded()
		key, _ := d["srcPubKey"].(string)
		if key == "" {
			key, _ = d["ephemeralPubKey"].(string)
		}
		var ok bool
		sender, ok = exitHintKey(key)
		dest, valid = exitHintByte(d, "destHash")
		countAnon = c.hintHours != 0 && ok && valid && exitHintHeardByOther(obs, key) &&
			!exitHintAnyHeardByOther(tx.Observations[:i], key)
		valid = countAnon || (i == 0 && c.requestHours != 0 && ok && valid)
	case PayloadRESPONSE:
		if i == 0 && c.requestHours != 0 {
			dest, valid = exitHintByte(tx.ParsedDecoded(), "srcHash")
		}
	}
	var txHour, txSec, txNanos int64
	if valid {
		t, ok := parseObsTimestamp(tx.FirstSeen)
		valid = ok
		txSec = t.Unix()
		txHour = exitHintFloorHour(txSec)
		if i == 0 && c.requestHours != 0 {
			txNanos = t.UnixNano()
		}
	}
	var obsHour int64
	var obsOK bool
	if c.hintHours != 0 && obs.ObserverID != "" {
		obsHour, obsOK = exitHintHour(obs.Timestamp)
	}
	if !valid && !obsOK {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	nowH := exitHintFloorHour(now.Unix())
	behind := now.UnixNano() < c.latestNow
	c.latestNow = max(c.latestNow, now.UnixNano())
	if obsOK {
		if obsHour <= nowH-c.hintHours || obsHour > nowH {
			c.outOfWindow++
		} else if b := c.bucketLocked(obsHour, nowH); b != nil {
			if _, ok := b.present[obs.ObserverID]; !ok {
				if len(b.present) >= exitHintMaxPresent {
					c.dropped++
				} else {
					b.present[obs.ObserverID] = struct{}{}
				}
			}
		}
	}
	if !valid {
		return
	}
	hint := c.hintHours > 0 && (pt == PayloadREQ && i == 0 || countAnon)
	refused := false
	if hint && (txHour <= nowH-c.hintHours || txHour > nowH) {
		c.outOfWindow++
		hint, refused = false, true
	}
	// #1481: the hint keeps its rule. Request stats take a transmission
	// stamped up to requestClockTolerance into the next hour in the
	// current one; later observations follow the first.
	var carried bool
	if c.requestHours != 0 && i == 0 {
		carried = txHour == nowH+1 && txNanos-now.UnixNano() <= int64(requestClockTolerance)
	} else if c.requestHours != 0 && pt == PayloadREQ {
		carried = tx.Observations[i-1].requestPath.carried()
	}
	statsHour := txHour
	if carried {
		statsHour--
	}
	stats := statsHour > nowH-c.requestHours && statsHour <= nowH && (pt == PayloadREQ || i == 0)
	if c.requestHours != 0 && i == 0 && !stats {
		if !hint && !refused {
			c.outOfWindow++
		}
		// Withhold dest's names while the hour is in the window. Skew of an
		// hour or more drops every stamp, so the next hour is enough, and
		// one bogus stamp far ahead cannot withhold names for longer.
		if statsHour > nowH {
			c.requestDropped[dest] = max(c.requestDropped[dest], nowH+1)
		}
	}
	// #1509: the server's clock went back. Stamps from before and after
	// the step can be out of order, so withhold dest's names while this
	// transmission's hour is in the window.
	if behind && stats && i == 0 {
		c.requestDropped[dest] = max(c.requestDropped[dest], statsHour)
	}
	if !hint && !stats {
		return
	}
	// A stats hour finds its slot taken by a later hour only after the
	// clock went back, which the marker above already covers.
	b := c.bucketLocked(statsHour, nowH)
	if b == nil {
		return
	}
	if pt == PayloadREQ {
		// If the first observation was outside the stats window, later
		// evidence must not create a zero-count row or update another REQ.
		if i > 0 && tx.Observations[i-1].requestPath.kind() == requestNotCounted {
			return
		}
		k := uint16(src)<<8 | uint16(dest)
		pairs, limit := b.req, exitHintMaxReqPairs
		if carried {
			pairs, limit = b.carriedPairs(), requestMaxCarriedPairs
		}
		value, seen := pairs[k]
		full := !seen && len(pairs) >= limit
		if stats {
			b.observeRequest(tx, i, src, dest, &value, full, carried, &c.toa)
			if i == 0 && !full {
				b.rememberFirstRequest(k, txNanos)
			}
		} else {
			value.requests++
		}
		if !full {
			pairs[k] = value
		} else if hint {
			c.dropped++
		}
		return
	}
	if stats {
		b.requestHour.record(dest, pt, sender, txNanos)
	}
	if !hint {
		return
	}
	cell := b.anon[sender]
	if cell == nil {
		if len(b.anon) >= exitHintMaxAnonSenders {
			c.dropped++
			return
		}
		cell = &exitHintAnonCell{}
		b.anon[sender] = cell
	}
	cell.count++
	cell.dests[dest>>6] |= 1 << (dest & 63)
	if b.anonTimes >= exitHintMaxAnonTimes {
		c.dropped++
		return
	}
	cell.times = append(cell.times, txSec)
	b.anonTimes++
}

func exitHintHeardByOther(o *StoreObs, sender string) bool {
	return o.ObserverID != "" && !strings.EqualFold(o.ObserverID, sender)
}

func exitHintAnyHeardByOther(obs []*StoreObs, sender string) bool {
	for _, o := range obs {
		if exitHintHeardByOther(o, sender) {
			return true
		}
	}
	return false
}

// exitHintMeasure is one observer's raw measurements over the window.
type exitHintMeasure struct {
	sessionReq   int64
	activeHours  int
	logins       int64
	sessionDests int
	medianGap    *float64
	hoursPresent int
}

// exitHintSnapshot is an immutable evaluation, keyed by lower-case
// observer id.
type exitHintSnapshot struct {
	at            time.Time
	coverageHours int
	byObserver    map[string]exitHintMeasure
}

// snapshot returns the cached evaluation, rebuilding it at most once per
// TTL (one builder, singleflight). Never called under s.mu.
func (c *exitHintCounter) snapshot() *exitHintSnapshot {
	if c == nil || c.hintHours == 0 {
		return nil
	}
	if p := c.snap.Load(); p != nil && c.now().Sub(p.at) < c.ttl {
		return p
	}
	v, _, _ := c.sf.Do("eval", func() (interface{}, error) {
		if p := c.snap.Load(); p != nil && c.now().Sub(p.at) < c.ttl {
			return p, nil
		}
		p := c.evaluate()
		c.snap.Store(p)
		return p, nil
	})
	return v.(*exitHintSnapshot)
}

// copyWindow copies the in-window buckets, so evaluation runs
// without the counter's lock.
func (c *exitHintCounter) copyWindow() ([]exitHintBucket, time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	nowH := exitHintFloorHour(now.Unix())
	n := c.hintHours
	out := make([]exitHintBucket, 0, len(c.buckets))
	for i := range c.buckets {
		b := &c.buckets[i]
		if !b.used || b.hour > nowH || b.hour <= nowH-n {
			continue
		}
		cp := exitHintBucket{hour: b.hour, used: true, req: maps.Clone(b.req), present: maps.Clone(b.present),
			anon: make(map[[32]byte]*exitHintAnonCell, len(b.anon))}
		for k, cell := range b.anon {
			cp.anon[k] = &exitHintAnonCell{count: cell.count, dests: cell.dests, times: append([]int64(nil), cell.times...)}
		}
		out = append(out, cp)
	}
	return out, now
}

// evaluate measures every observer present in the window. Cost: per
// observer, buckets × session destinations map lookups, plus a sort of its
// ANON_REQ times.
func (c *exitHintCounter) evaluate() *exitHintSnapshot {
	start := time.Now()
	buckets, now := c.copyWindow()
	snap := &exitHintSnapshot{at: now, coverageHours: len(buckets), byObserver: make(map[string]exitHintMeasure)}

	// Hours present per observer (lower-case id, one count per bucket).
	hours := make(map[string]int)
	seen := make(map[string]int) // id → index+1 of the last bucket it was counted in
	for bi := range buckets {
		for id := range buckets[bi].present {
			lid := strings.ToLower(id)
			if seen[lid] == bi+1 {
				continue
			}
			seen[lid] = bi + 1
			hours[lid]++
		}
	}
	for lid, hp := range hours {
		m := exitHintMeasure{hoursPresent: hp}
		var own byte
		if len(lid) >= 2 {
			if hi, lo := exitHintNibble(lid[0]), exitHintNibble(lid[1]); hi >= 0 && lo >= 0 {
				own = byte(hi<<4 | lo)
			}
		}
		key, keyOK := exitHintKey(lid)
		var dests [4]uint64
		var times []int64
		if keyOK {
			for bi := range buckets {
				if cell := buckets[bi].anon[key]; cell != nil {
					m.logins += int64(cell.count)
					for w := range dests {
						dests[w] |= cell.dests[w]
					}
					times = append(times, cell.times...)
				}
			}
		}
		for w := range dests {
			m.sessionDests += bits.OnesCount64(dests[w])
		}
		if m.sessionDests > 0 {
			var hourOfDay uint32
			for bi := range buckets {
				var n int64
				for w := range dests {
					for word := dests[w]; word != 0; word &= word - 1 {
						d := byte(w*64 + bits.TrailingZeros64(word))
						n += int64(buckets[bi].req[uint16(own)<<8|uint16(d)].requests)
					}
				}
				if n > 0 {
					m.sessionReq += n
					hourOfDay |= 1 << uint(((buckets[bi].hour%24)+24)%24)
				}
			}
			m.activeHours = bits.OnesCount32(hourOfDay)
		}
		m.medianGap = exitHintMedianGap(times)
		snap.byObserver[lid] = m
	}
	c.evaluations.Add(1)
	c.lastEvalNs.Store(int64(time.Since(start)))
	return snap
}

// exitHintMedianGap is the median gap in seconds between the sorted times,
// nil with fewer than two.
func exitHintMedianGap(times []int64) *float64 {
	if len(times) < 2 {
		return nil
	}
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	gaps := make([]int64, len(times)-1)
	for i := 1; i < len(times); i++ {
		gaps[i-1] = times[i] - times[i-1]
	}
	sort.Slice(gaps, func(i, j int) bool { return gaps[i] < gaps[j] })
	var med float64
	if n := len(gaps); n%2 == 1 {
		med = float64(gaps[n/2])
	} else {
		med = float64(gaps[n/2-1]+gaps[n/2]) / 2
	}
	med = exitHintRound1(med)
	return &med
}

func exitHintRound1(f float64) float64 { return math.Round(f*10) / 10 }

// stats is the /api/perf block. O(buckets) under the counter's lock.
func (c *exitHintCounter) stats() *ExitNodeHintPerfStats {
	if c == nil || c.hintHours == 0 {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	nowH := exitHintFloorHour(c.now().Unix())
	n := c.hintHours
	st := &ExitNodeHintPerfStats{WindowHours: int(n), Dropped: c.dropped, OutOfWindow: c.outOfWindow}
	for i := range c.buckets {
		b := &c.buckets[i]
		if !b.used || b.hour > nowH || b.hour <= nowH-n {
			continue
		}
		st.Buckets++
		st.ReqPairs += len(b.req)
		st.AnonSenders += len(b.anon)
		st.AnonTimes += b.anonTimes
		st.Present += len(b.present)
	}
	st.Entries = st.ReqPairs + st.AnonSenders + st.AnonTimes + st.Present
	st.Evaluations = c.evaluations.Load()
	st.LastEvaluateMs = math.Round(float64(c.lastEvalNs.Load())/1e4) / 100
	return st
}

// exitHintBool returns &b.
func exitHintBool(b bool) *bool { return &b }

// applyObserverRoleHint sets role_hint and role_hint_basis, after
// applyObserverRole. nodeRole is the observer's own node role (the nodes
// table). The basis is served for every observer whose role is in roles
// while the hint is enabled; role_hint is "exitnode" only when every
// enabled check passed and neither the device nor a rule gave a role.
func applyObserverRoleHint(resp *ObserverResp, nodeRole interface{}, cfg ExitNodeHintConfig, snap *exitHintSnapshot) {
	resp.RoleHint, resp.RoleHintBasis = nil, nil
	if !cfg.Enabled || snap == nil {
		return
	}
	role, _ := nodeRole.(string)
	role = strings.ToLower(strings.TrimSpace(role))
	if role == "" || !kioskOneOf(role, cfg.Roles) {
		return // Q4: an unknown role is not a candidate
	}
	m := snap.byObserver[strings.ToLower(resp.ID)]
	days := float64(max(m.hoursPresent, 1)) / 24
	b := &ExitNodeHintBasis{
		NodeRole:            role,
		SessionReqPerDay:    exitHintRound1(float64(m.sessionReq) / days),
		ActiveHours:         m.activeHours,
		AnonReqPerDay:       exitHintRound1(float64(m.logins) / days),
		LoginsHeardByOthers: int(m.logins),
		SessionDestinations: m.sessionDests,
		MedianAnonGapSec:    m.medianGap,
		DaysPresent:         math.Round(days*100) / 100, // two decimals: one hour is 0.04, not 0
		CoverageHours:       snap.coverageHours,
	}
	ch := &b.Checks
	if t := cfg.MinLoginsHeardByOthers; t != nil {
		ch.LoginsHeardByOthers = exitHintBool(b.LoginsHeardByOthers >= *t)
	}
	if t := cfg.MinSessionReqPerDay; t != nil {
		ch.SessionReqPerDay = exitHintBool(b.SessionReqPerDay >= *t)
	}
	if t := cfg.MinActiveHours; t != nil {
		ch.ActiveHours = exitHintBool(b.ActiveHours >= *t)
	}
	if t := cfg.MinAnonReqPerDay; t != nil {
		ch.AnonReqPerDay = exitHintBool(b.AnonReqPerDay >= *t)
	}
	if t := cfg.MaxMedianAnonGapSec; t != nil {
		ch.MedianAnonGapSec = exitHintBool(b.MedianAnonGapSec != nil && *b.MedianAnonGapSec <= *t)
	}
	b.Flagged = true
	for _, p := range []*bool{ch.LoginsHeardByOthers, ch.SessionReqPerDay, ch.ActiveHours, ch.AnonReqPerDay, ch.MedianAnonGapSec} {
		if p != nil && !*p {
			b.Flagged = false
		}
	}
	if resp.RoleSource != nil {
		src := *resp.RoleSource
		b.SuppressedBy = &src // Q2: any device role key, or a rule role
	} else if b.Flagged {
		hint := ObserverRoleExitNode
		resp.RoleHint = &hint
	}
	resp.RoleHintBasis = b
}

// exitHintSnapshot is the store's current evaluation, nil when the hint is
// off or there is no store.
func (s *Server) exitHintSnapshot() *exitHintSnapshot {
	if s.store == nil {
		return nil
	}
	return s.store.exitHint.snapshot()
}

// exitHintPerfStats is the /api/perf exitNodeHint block.
func (s *Server) exitHintPerfStats() *ExitNodeHintPerfStats {
	if s.store == nil {
		return nil
	}
	return s.store.exitHint.stats()
}
