// Package ownertrend is the shared arithmetic of the #1114 M4 owner trends.
// The ingestor writes one owner_daily_snapshots row a day with it (M4b), and
// the server rebuilds the days before the first snapshot from the link rows
// with it (M4), so a day reads the same either way.
//
// Everything here is pure: no database, no clock, no config file. The
// callers read the rows and pass them in.
//
// A day is a UTC calendar day. The link numbers of day D are the links
// active at the end of D: created before the next midnight and not ended
// before it (Link.ActiveAt). A link that ended exactly at midnight counts on
// the day before. An upgrade (a self-reported link replaced by the same
// account's verified one at one instant) therefore counts once on every day.
//
// The coverage rules mirror the server's #1114 M1 pass: the Areas (DAGI)
// tab's "active" (cmd/server classifyNodeHealthAt) and the hidden-identity
// rule (cmd/server identityHidden). cmd/server tests that they agree.
package ownertrend

import (
	"sort"
	"strings"
	"time"
)

// DayMs is one day in milliseconds.
const DayMs int64 = 24 * 60 * 60 * 1000

// DayLayout is the day key format: the UTC date.
const DayLayout = "2006-01-02"

// DayStart is the UTC midnight that starts the day of ms.
func DayStart(ms int64) int64 {
	return floorDiv(ms, DayMs) * DayMs
}

// DayKey is the day of ms (UTC), as DayLayout.
func DayKey(ms int64) string {
	return time.UnixMilli(DayStart(ms)).UTC().Format(DayLayout)
}

// ParseDay is the UTC midnight that starts day; ok is false for anything
// that is not a DayLayout date.
func ParseDay(day string) (int64, bool) {
	t, err := time.Parse(DayLayout, day)
	if err != nil || t.Format(DayLayout) != day {
		return 0, false
	}
	return t.UnixMilli(), true
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if a%b != 0 && (a < 0) != (b < 0) {
		q--
	}
	return q
}

// Link is one account_node_links row: Ended is 0 while it is active.
type Link struct {
	AccountID, PubKey, Tier, Method string
	Created, Ended                  int64
}

// ActiveAt reports whether l is active at the end of the instant before t:
// created before t and not ended before it.
func (l Link) ActiveAt(t int64) bool {
	return l.Created < t && (l.Ended == 0 || l.Ended >= t)
}

// The tiers and methods the counts split by (the account package's values).
const (
	TierVerified     = "verified"
	MethodManual     = "manual"
	MethodAdminLogin = "admin_login"
)

// LinkCounts is the link numbers at one instant.
type LinkCounts struct {
	Links        int
	Verified     int
	SelfReported int // every link that is not verified
	Manual       int // the code in the name
	AdminLogin   int
	Owners       int // distinct accounts
	LinkedNodes  int // distinct nodes
}

func (c *LinkCounts) add(l *Link, d int) {
	c.Links += d
	if l.Tier == TierVerified {
		c.Verified += d
	} else {
		c.SelfReported += d
	}
	switch l.Method {
	case MethodManual:
		c.Manual += d
	case MethodAdminLogin:
		c.AdminLogin += d
	}
}

// At counts the links active at the end of the instant before t
// (Link.ActiveAt). The caller has dropped the links of hidden nodes.
func At(links []Link, t int64) LinkCounts {
	var c LinkCounts
	owners := map[string]bool{}
	nodes := map[string]bool{}
	for i := range links {
		l := &links[i]
		if !l.ActiveAt(t) {
			continue
		}
		c.add(l, 1)
		owners[l.AccountID] = true
		nodes[l.PubKey] = true
	}
	c.Owners, c.LinkedNodes = len(owners), len(nodes)
	return c
}

// Daily is At at the end of each of days UTC days from first (a UTC
// midnight): point i is At(links, first+(i+1)*DayMs). It sweeps each link's
// span of days once instead of counting every day, so it is
// O(links·log links + days).
func Daily(links []Link, first int64, days int) []LinkCounts {
	if days <= 0 {
		return nil
	}
	diff := make([]LinkCounts, days+1)
	owners := make([]int, days+1)
	nodes := make([]int, days+1)
	type span struct{ from, to int }
	byAccount := map[string][]span{}
	byNode := map[string][]span{}
	for i := range links {
		l := &links[i]
		from, to := daySpan(l, first, days)
		if from >= to {
			continue
		}
		diff[from].add(l, 1)
		diff[to].add(l, -1)
		byAccount[l.AccountID] = append(byAccount[l.AccountID], span{from, to})
		byNode[l.PubKey] = append(byNode[l.PubKey], span{from, to})
	}
	// Distinct accounts and nodes: the union of each one's spans.
	union := func(by map[string][]span, d []int) {
		for _, ss := range by {
			sort.Slice(ss, func(i, j int) bool { return ss[i].from < ss[j].from })
			cur := ss[0]
			for _, s := range ss[1:] {
				if s.from <= cur.to {
					if s.to > cur.to {
						cur.to = s.to
					}
					continue
				}
				d[cur.from]++
				d[cur.to]--
				cur = s
			}
			d[cur.from]++
			d[cur.to]--
		}
	}
	union(byAccount, owners)
	union(byNode, nodes)
	out := make([]LinkCounts, days)
	var run LinkCounts
	o, n := 0, 0
	for i := 0; i < days; i++ {
		run.Links += diff[i].Links
		run.Verified += diff[i].Verified
		run.SelfReported += diff[i].SelfReported
		run.Manual += diff[i].Manual
		run.AdminLogin += diff[i].AdminLogin
		o += owners[i]
		n += nodes[i]
		out[i] = run
		out[i].Owners, out[i].LinkedNodes = o, n
	}
	return out
}

// daySpan is the days [from, to) of the window whose end l is active at:
// day i ends at first+(i+1)*DayMs.
func daySpan(l *Link, first int64, days int) (int, int) {
	clamp := func(v int64) int {
		if v < 0 {
			return 0
		}
		if v > int64(days) {
			return days
		}
		return int(v)
	}
	// Day i counts l when first+(i+1)*DayMs > Created, so from the day
	// Created falls in.
	from := clamp(floorDiv(l.Created-first, DayMs))
	to := days
	if l.Ended != 0 {
		// ... and while first+(i+1)*DayMs <= Ended.
		to = clamp(floorDiv(l.Ended-first, DayMs))
	}
	return from, to
}

// Thresholds is the health thresholds in milliseconds (config.json
// healthThresholds, with the server's defaults applied).
type Thresholds struct {
	InfraDegradedMs, InfraSilentMs int64
	NodeDegradedMs, NodeSilentMs   int64
	ObserverOnlineMs               int64
}

// ThresholdConfig is config.json healthThresholds: hours, and minutes for
// the observers. A value of 0 or less keeps the default.
type ThresholdConfig struct {
	InfraDegradedHours    float64 `json:"infraDegradedHours"`
	InfraSilentHours      float64 `json:"infraSilentHours"`
	NodeDegradedHours     float64 `json:"nodeDegradedHours"`
	NodeSilentHours       float64 `json:"nodeSilentHours"`
	ObserverOnlineMinutes int     `json:"observerOnlineMinutes"`
}

// Resolve applies the server's defaults (GetHealthThresholds): infra 24 h
// degraded and 72 h silent, others 1 h and 24 h, observers online for an
// hour. c may be nil.
func (c *ThresholdConfig) Resolve() Thresholds {
	const hourMs, minMs = 3600000, 60000
	h := ThresholdConfig{InfraDegradedHours: 24, InfraSilentHours: 72, NodeDegradedHours: 1, NodeSilentHours: 24}
	if c != nil {
		if c.InfraDegradedHours > 0 {
			h.InfraDegradedHours = c.InfraDegradedHours
		}
		if c.InfraSilentHours > 0 {
			h.InfraSilentHours = c.InfraSilentHours
		}
		if c.NodeDegradedHours > 0 {
			h.NodeDegradedHours = c.NodeDegradedHours
		}
		if c.NodeSilentHours > 0 {
			h.NodeSilentHours = c.NodeSilentHours
		}
		if c.ObserverOnlineMinutes > 0 {
			h.ObserverOnlineMinutes = c.ObserverOnlineMinutes
		}
	}
	// int conversions as the server's GetHealthMs and ToClientMs do.
	return Thresholds{
		InfraDegradedMs:  int64(int(h.InfraDegradedHours * hourMs)),
		InfraSilentMs:    int64(int(h.InfraSilentHours * hourMs)),
		NodeDegradedMs:   int64(int(h.NodeDegradedHours * hourMs)),
		NodeSilentMs:     int64(int(h.NodeSilentHours * hourMs)),
		ObserverOnlineMs: int64(h.ObserverOnlineMinutes) * minMs,
	}
}

// The observer report tolerances of the server (observer_credit.go) and
// public/roles.js.
const (
	observerReportToleranceMs = 30000
	observerFutureToleranceMs = 30000
)

// NormalizeRole is the server's normalizeRole: lower case, trimmed,
// "unknown" when empty.
func NormalizeRole(r string) string {
	r = strings.ToLower(strings.TrimSpace(r))
	if r == "" {
		return "unknown"
	}
	return r
}

// IsRepeaterOrRoom reports whether a role counts in the coverage.
func IsRepeaterOrRoom(role string) bool {
	switch NormalizeRole(role) {
	case "repeater", "room", "room_server":
		return true
	}
	return false
}

// ObserverKey is an observer id as a full lower-case key; ok is false for
// anything else, which can earn no credit.
func ObserverKey(id string) (string, bool) {
	k := strings.ToLower(strings.TrimSpace(id))
	if len(k) != 64 {
		return "", false
	}
	for i := 0; i < len(k); i++ {
		c := k[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return "", false
		}
	}
	return k, true
}

// ParseSeen parses a nodes / observers last_seen in the two formats the
// database holds (RFC 3339 and "2006-01-02 15:04:05").
func ParseSeen(s string) (int64, bool) {
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.UnixMilli(), true
	}
	if t, err := time.Parse("2006-01-02 15:04:05", s); err == nil {
		return t.UnixMilli(), true
	}
	return 0, false
}

// Health is "active", "degraded" or "silent": the node's own last_seen
// (known false: none) against its role's thresholds, lifted to active by a
// recent report of the observer with the same key. role is normalised; as
// on the server, only "repeater" and "room" take the infra thresholds.
// observers is the listed observers' last reports by ObserverKey.
func Health(role, pubkey string, lastSeenMs int64, known bool, nowMs int64, th Thresholds, observers map[string]int64) string {
	age := int64(1<<63 - 1)
	if known {
		age = nowMs - lastSeenMs
	}
	degraded, silent := th.NodeDegradedMs, th.NodeSilentMs
	if role == "repeater" || role == "room" {
		degraded, silent = th.InfraDegradedMs, th.InfraSilentMs
	}
	if age < degraded || observerCredit(pubkey, nowMs, th, observers) {
		return "active"
	}
	if age < silent {
		return "degraded"
	}
	return "silent"
}

func observerCredit(pubkey string, nowMs int64, th Thresholds, observers map[string]int64) bool {
	k, ok := ObserverKey(pubkey)
	if !ok {
		return false
	}
	at, found := observers[k]
	if !found || at > nowMs+observerFutureToleranceMs {
		return false
	}
	online := th.ObserverOnlineMs
	if online <= 0 {
		online = 3600000
	}
	return nowMs-at < online+observerReportToleranceMs
}

// Visibility is the hidden-identity rule (#1023, #1181): an identity is
// hidden when it is node- or observer-blacklisted, or when one of its names
// starts with a hidden-name prefix.
type Visibility struct {
	nodes, observers map[string]bool
	prefixes         []string
}

// NewVisibility builds the rule from config.json nodeBlacklist,
// observerBlacklist and hiddenNamePrefixes, normalised as the server does:
// keys trimmed and lower-cased, empty prefixes ignored.
func NewVisibility(nodeBlacklist, observerBlacklist, hiddenPrefixes []string) Visibility {
	set := func(keys []string) map[string]bool {
		m := map[string]bool{}
		for _, k := range keys {
			if k = strings.ToLower(strings.TrimSpace(k)); k != "" {
				m[k] = true
			}
		}
		return m
	}
	v := Visibility{nodes: set(nodeBlacklist), observers: set(observerBlacklist)}
	for _, p := range hiddenPrefixes {
		if p != "" {
			v.prefixes = append(v.prefixes, p)
		}
	}
	return v
}

// Prefixes is the enforced hidden-name prefixes.
func (v Visibility) Prefixes() []string { return v.prefixes }

// ObserverBlacklisted reports whether id is on the observer blacklist.
func (v Visibility) ObserverBlacklisted(id string) bool {
	return v.observers[strings.ToLower(strings.TrimSpace(id))]
}

// Hidden reports whether the identity pubkey with the given names is hidden.
func (v Visibility) Hidden(pubkey string, names ...string) bool {
	k := strings.ToLower(strings.TrimSpace(pubkey))
	if v.nodes[k] || v.observers[k] {
		return true
	}
	for _, n := range names {
		for _, p := range v.prefixes {
			if strings.HasPrefix(n, p) {
				return true
			}
		}
	}
	return false
}

// Node is one visible node for the coverage.
type Node struct {
	PubKey     string // lower case
	Role       string
	LastSeenMs int64
	Known      bool // LastSeenMs is set
}

// Coverage is the #1114 M1 coverage counts of the whole network.
type Coverage struct {
	ActiveRepeaters      int
	OwnedActiveRepeaters int
	ActiveRooms          int
	OwnedActiveRooms     int
	VerifiedActive       int // active repeaters and rooms with a verified owner
	OwnedNotActive       int // owned repeaters and rooms that are degraded or silent
}

// Ownership is one node's owners: whether it has one, and a verified one.
type Ownership struct{ Owned, Verified bool }

// CoverageOf counts the visible repeaters and rooms in nodes at nowMs, as
// the server's M1 pass counts its overall coverage. owned is by lower-case
// key.
func CoverageOf(nodes []Node, owned map[string]Ownership, nowMs int64, th Thresholds, observers map[string]int64) Coverage {
	var c Coverage
	for i := range nodes {
		n := &nodes[i]
		role := NormalizeRole(n.Role)
		if !IsRepeaterOrRoom(role) {
			continue
		}
		o := owned[n.PubKey]
		if Health(role, n.PubKey, n.LastSeenMs, n.Known, nowMs, th, observers) != "active" {
			if o.Owned {
				c.OwnedNotActive++
			}
			continue
		}
		if role == "repeater" {
			c.ActiveRepeaters++
			if o.Owned {
				c.OwnedActiveRepeaters++
			}
		} else {
			c.ActiveRooms++
			if o.Owned {
				c.OwnedActiveRooms++
			}
		}
		if o.Owned && o.Verified {
			c.VerifiedActive++
		}
	}
	return c
}
