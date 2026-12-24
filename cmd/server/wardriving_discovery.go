package main

// Passive wardriving on the Wardriving tab (#1643).
//
// Wardriving apps have a passive mode besides the #wardriving channel
// message: a zero-hop CONTROL DISCOVER_REQ that nearby repeaters answer
// directly with a DISCOVER_RESP, which nobody forwards
// (firmware/examples/simple_repeater/MyMesh.cpp onControlDataRecv,
// firmware/docs/payloads.md "Control data"). A request carries a node type
// filter and a random 4-byte tag, no name and no key, so this section can
// count passive wardriving but never say who does it. An answer carries the
// same tag, the repeater's key (32 bytes, or its first 8 with prefix_only)
// and the SNR it heard the request with.
//
// Counting rules:
//   - a request counts once per tag and an answer once per tag + repeater
//     (the key's first 8 bytes), however many observers or rows carried it;
//   - requests at a steady interval heard by the same observer with the same
//     filter for at least fixedStationMinSpan are a probable fixed station:
//     listed apart and left out of the counts, together with the answers to
//     them. A window shorter than that span cannot tell, and says so.
//
// The DB part (getWardrivingDiscovery) is cached with the rest of the
// wardriving response. Naming is applied when the response is served
// (visibleDiscovery), so the hidden-node and blacklist rules follow the live
// state as the tab's other lists do, at O(list entries) per request.

import (
	"database/sql"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
)

const (
	// fixedStationMinSpan is how long a steady run must last before its
	// requests count as a probable fixed station.
	fixedStationMinSpan = 3 * time.Hour
	// fixedStationMinRequests is the fewest requests such a run must hold.
	fixedStationMinRequests = 6
	// fixedStationMaxMissed: a gap of up to this many intervals (requests
	// the observer missed) still continues a steady run.
	fixedStationMaxMissed = 3
	// fixedStationMinTolerance is the smallest allowed deviation of a gap
	// from the run's interval; otherwise 10 % of the interval.
	fixedStationMinTolerance = 10 * time.Second
	// wardrivingDiscoveryListCap bounds each list in the response.
	wardrivingDiscoveryListCap = 100
)

type WardrivingDiscoveryPoint struct {
	T        string `json:"t"`
	Requests int    `json:"requests"`
	Answers  int    `json:"answers"`
}

// WardrivingDiscoveryObserver is an observer that heard wardriving requests.
type WardrivingDiscoveryObserver struct {
	ObserverID   string `json:"observerId"`
	ObserverName string `json:"observerName"`
	IATA         string `json:"iata,omitempty"`
	Requests     int    `json:"requests"` // distinct requests (tags) it heard
	pubkey       string
}

// WardrivingDiscoveryRepeater is a repeater that answered wardriving
// requests, named only when its key matches exactly one visible node.
type WardrivingDiscoveryRepeater struct {
	Pubkey  string `json:"pubkey"`
	Name    string `json:"name"`
	Answers int    `json:"answers"`
}

// WardrivingFixedStation is one observer + filter whose requests came at a
// steady interval for hours: a probable fixed station, not wardriving.
type WardrivingFixedStation struct {
	ObserverID      string `json:"observerId"`
	ObserverName    string `json:"observerName"`
	Filter          int    `json:"filter"`
	Requests        int    `json:"requests"`
	IntervalSeconds int    `json:"intervalSeconds"`
	FirstSeen       string `json:"firstSeen"`
	LastSeen        string `json:"lastSeen"`
	pubkey          string
}

type WardrivingDiscovery struct {
	Requests      int                           `json:"requests"`
	Answers       int                           `json:"answers"`
	TimeSeries    []WardrivingDiscoveryPoint    `json:"timeSeries"`
	Observers     []WardrivingDiscoveryObserver `json:"observers"`
	ObserverCount int                           `json:"observerCount"`
	Repeaters     []WardrivingDiscoveryRepeater `json:"repeaters"`
	RepeaterCount int                           `json:"repeaterCount"`
	// UnnamedAnswers are answers whose key matches no node, more than one
	// node, or a hidden one.
	UnnamedAnswers int `json:"unnamedAnswers"`
	// FixedStationsChecked is false when the window is shorter than
	// fixedStationMinSpan: then nothing is set apart.
	FixedStationsChecked bool                     `json:"fixedStationsChecked"`
	FixedStations        []WardrivingFixedStation `json:"fixedStations"`
	FixedStationRequests int                      `json:"fixedStationRequests"`
	FixedStationMinHours int                      `json:"fixedStationMinHours"`

	allObservers []WardrivingDiscoveryObserver
	allRepeaters []discoveryRepeaterTally
	allFixed     []WardrivingFixedStation
}

// discoveryRepeaterTally is one answering key before naming: the node it
// resolves to (empty when none or several) and its answer count.
type discoveryRepeaterTally struct {
	pubkey  string
	name    string
	answers int
}

type discoveryObserverRef struct {
	id, pubkey, name, iata string
}

type discoveryRequest struct {
	at     time.Time
	bucket string
	filter int
	heard  []discoveryObserverRef
}

// getWardrivingDiscovery reads the window's discovery packets. bucketExpr
// is the activity chart's bucket over an unqualified first_seen.
func (db *DB) getWardrivingDiscovery(since, bucketExpr string, window time.Duration) (*WardrivingDiscovery, error) {
	requests, err := db.discoveryRequests(since, bucketExpr)
	if err != nil {
		return nil, err
	}
	d := &WardrivingDiscovery{
		TimeSeries:           []WardrivingDiscoveryPoint{},
		Observers:            []WardrivingDiscoveryObserver{},
		Repeaters:            []WardrivingDiscoveryRepeater{},
		FixedStations:        []WardrivingFixedStation{},
		FixedStationsChecked: window >= fixedStationMinSpan,
		FixedStationMinHours: int(fixedStationMinSpan / time.Hour),
	}
	fixedTags := map[uint32]bool{}
	if d.FixedStationsChecked {
		fixedTags, d.allFixed = findFixedStations(requests)
		d.FixedStationRequests = len(fixedTags)
	}

	buckets := map[string]*WardrivingDiscoveryPoint{}
	point := func(b string) *WardrivingDiscoveryPoint {
		p := buckets[b]
		if p == nil {
			p = &WardrivingDiscoveryPoint{T: b}
			buckets[b] = p
		}
		return p
	}
	observers := map[string]*WardrivingDiscoveryObserver{}
	for tag, r := range requests {
		if fixedTags[tag] {
			continue
		}
		d.Requests++
		point(r.bucket).Requests++
		for _, o := range r.heard {
			oc := observers[o.id]
			if oc == nil {
				name := o.name
				if name == "" {
					name = o.id
				}
				oc = &WardrivingDiscoveryObserver{ObserverID: o.id, ObserverName: name, IATA: o.iata, pubkey: o.pubkey}
				observers[o.id] = oc
			}
			oc.Requests++
		}
	}

	answers, err := db.discoveryAnswers(since, bucketExpr, fixedTags)
	if err != nil {
		return nil, err
	}
	perKey := map[string]int{}
	for _, a := range answers {
		d.Answers++
		point(a.bucket).Answers++
		perKey[a.key]++
	}
	d.allRepeaters, err = db.resolveDiscoveryKeys(perKey)
	if err != nil {
		return nil, err
	}

	for _, p := range buckets {
		d.TimeSeries = append(d.TimeSeries, *p)
	}
	sort.Slice(d.TimeSeries, func(i, j int) bool { return d.TimeSeries[i].T < d.TimeSeries[j].T })
	for _, o := range observers {
		d.allObservers = append(d.allObservers, *o)
	}
	sort.Slice(d.allObservers, func(i, j int) bool {
		a, b := d.allObservers[i], d.allObservers[j]
		if a.Requests != b.Requests {
			return a.Requests > b.Requests
		}
		return a.ObserverName < b.ObserverName
	})
	return d, nil
}

// discoveryRequests returns the window's requests by tag, each with the
// observers that heard it. A tag seen in several rows keeps its first row's
// time and filter and the union of observers.
func (db *DB) discoveryRequests(since, bucketExpr string) (map[uint32]*discoveryRequest, error) {
	obsJoin := `LEFT JOIN observers obs ON obs.id = o.observer_id`
	obsKey := `obs.id`
	if db.isV3() {
		obsJoin = `LEFT JOIN observers obs ON obs.rowid = o.observer_idx`
		obsKey = `obs.rowid`
	}
	q := fmt.Sprintf(`
		SELECT t.first_seen, %s,
			CAST(json_extract(t.decoded_json, '$.ctrlTag') AS INTEGER),
			COALESCE(json_extract(t.decoded_json, '$.ctrlFilter'), -1),
			CAST(%s AS TEXT), obs.id, obs.name, obs.iata
		FROM transmissions t
		LEFT JOIN observations o ON o.transmission_id = t.id
		%s
		WHERE t.payload_type = 11 AND t.first_seen >= ?
			AND json_extract(t.decoded_json, '$.ctrlSubtype') = 'DISCOVER_REQ'
			AND json_extract(t.decoded_json, '$.ctrlTag') IS NOT NULL
		ORDER BY t.first_seen`,
		strings.ReplaceAll(bucketExpr, "first_seen", "t.first_seen"), obsKey, obsJoin)
	rows, err := db.conn.Query(q, since)
	if err != nil {
		return nil, fmt.Errorf("wardriving discovery requests query: %w", err)
	}
	defer rows.Close()
	out := map[uint32]*discoveryRequest{}
	for rows.Next() {
		var firstSeen, bucket string
		var tag int64
		var filter int
		var obsID, obsPK, obsName, obsIATA sql.NullString
		if err := rows.Scan(&firstSeen, &bucket, &tag, &filter, &obsID, &obsPK, &obsName, &obsIATA); err != nil {
			continue
		}
		at, err := time.Parse(time.RFC3339Nano, firstSeen)
		if err != nil {
			continue
		}
		r := out[uint32(tag)]
		if r == nil {
			r = &discoveryRequest{at: at, bucket: bucket, filter: filter}
			out[uint32(tag)] = r
		}
		if obsID.Valid && obsID.String != "" {
			ref := discoveryObserverRef{id: obsID.String, pubkey: strings.ToLower(strings.TrimSpace(obsPK.String)), name: obsName.String, iata: obsIATA.String}
			dup := false
			for _, h := range r.heard {
				if h.id == ref.id {
					dup = true
					break
				}
			}
			if !dup {
				r.heard = append(r.heard, ref)
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving discovery requests iteration: %w", err)
	}
	return out, nil
}

type discoveryAnswer struct {
	bucket string
	key    string // the answering key's first 8 bytes, lower-case hex; "" when absent
}

// discoveryAnswers returns the window's answers, one per tag + repeater,
// leaving out answers to fixedTags.
func (db *DB) discoveryAnswers(since, bucketExpr string, fixedTags map[uint32]bool) ([]discoveryAnswer, error) {
	q := fmt.Sprintf(`
		SELECT id, %s,
			CAST(json_extract(decoded_json, '$.ctrlTag') AS INTEGER),
			COALESCE(json_extract(decoded_json, '$.ctrlPubKey'), '')
		FROM transmissions
		WHERE payload_type = 11 AND first_seen >= ?
			AND json_extract(decoded_json, '$.ctrlSubtype') = 'DISCOVER_RESP'
			AND json_extract(decoded_json, '$.ctrlTag') IS NOT NULL
		ORDER BY first_seen`, bucketExpr)
	rows, err := db.conn.Query(q, since)
	if err != nil {
		return nil, fmt.Errorf("wardriving discovery answers query: %w", err)
	}
	defer rows.Close()
	seen := map[string]bool{}
	var out []discoveryAnswer
	for rows.Next() {
		var id, tag int64
		var bucket, pubkey string
		if err := rows.Scan(&id, &bucket, &tag, &pubkey); err != nil {
			continue
		}
		if fixedTags[uint32(tag)] {
			continue
		}
		key := strings.ToLower(pubkey)
		if len(key) >= 16 {
			key = key[:16]
		} else {
			key = ""
		}
		dedupe := fmt.Sprintf("%d:%s", uint32(tag), key)
		if key == "" {
			dedupe = fmt.Sprintf("tx:%d", id) // no key: each row is its own answer
		}
		if seen[dedupe] {
			continue
		}
		seen[dedupe] = true
		out = append(out, discoveryAnswer{bucket: bucket, key: key})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving discovery answers iteration: %w", err)
	}
	return out, nil
}

// resolveDiscoveryKeys names each answering key (its first 8 bytes) by the
// one node whose key starts with it; a key with no or several matches stays
// unnamed. One query over the nodes table for all keys.
func (db *DB) resolveDiscoveryKeys(perKey map[string]int) ([]discoveryRepeaterTally, error) {
	type match struct {
		pubkey, name string
		n            int
	}
	matches := map[string]*match{}
	keys := make([]string, 0, len(perKey))
	for k := range perKey {
		if k != "" {
			keys = append(keys, k)
		}
	}
	const chunk = 500
	for start := 0; start < len(keys); start += chunk {
		end := start + chunk
		if end > len(keys) {
			end = len(keys)
		}
		part := keys[start:end]
		args := make([]interface{}, len(part))
		for i, k := range part {
			args[i] = k
		}
		rows, err := db.conn.Query(`SELECT LOWER(public_key), COALESCE(name, '') FROM nodes WHERE LOWER(substr(public_key, 1, 16)) IN (?`+strings.Repeat(",?", len(part)-1)+`)`, args...)
		if err != nil {
			return nil, fmt.Errorf("wardriving discovery node query: %w", err)
		}
		for rows.Next() {
			var pk, name string
			if rows.Scan(&pk, &name) != nil || len(pk) < 16 {
				continue
			}
			m := matches[pk[:16]]
			if m == nil {
				m = &match{}
				matches[pk[:16]] = m
			}
			m.n++
			m.pubkey, m.name = pk, name
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, fmt.Errorf("wardriving discovery node iteration: %w", err)
		}
	}
	out := make([]discoveryRepeaterTally, 0, len(perKey))
	for k, n := range perKey {
		t := discoveryRepeaterTally{answers: n}
		if m := matches[k]; k != "" && m != nil && m.n == 1 {
			t.pubkey, t.name = m.pubkey, m.name
		}
		out = append(out, t)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].answers != out[j].answers {
			return out[i].answers > out[j].answers
		}
		return out[i].pubkey < out[j].pubkey
	})
	return out, nil
}

// findFixedStations groups requests by observer + filter and returns the
// tags in steady runs (steadyRunMembers) and one row per group that has any.
func findFixedStations(requests map[uint32]*discoveryRequest) (map[uint32]bool, []WardrivingFixedStation) {
	type groupKey struct {
		obs    string
		filter int
	}
	type heardReq struct {
		at  time.Time
		tag uint32
	}
	groups := map[groupKey][]heardReq{}
	refs := map[string]discoveryObserverRef{}
	for tag, r := range requests {
		for _, o := range r.heard {
			k := groupKey{o.id, r.filter}
			groups[k] = append(groups[k], heardReq{r.at, tag})
			refs[o.id] = o
		}
	}
	fixed := map[uint32]bool{}
	var stations []WardrivingFixedStation
	for k, list := range groups {
		sort.Slice(list, func(i, j int) bool { return list[i].at.Before(list[j].at) })
		times := make([]time.Time, len(list))
		for i, h := range list {
			times[i] = h.at
		}
		in, interval := steadyRunMembers(times)
		var fs *WardrivingFixedStation
		for i, ok := range in {
			if !ok {
				continue
			}
			fixed[list[i].tag] = true
			if fs == nil {
				o := refs[k.obs]
				name := o.name
				if name == "" {
					name = o.id
				}
				fs = &WardrivingFixedStation{ObserverID: o.id, ObserverName: name, Filter: k.filter,
					IntervalSeconds: int(math.Round(interval.Seconds())), FirstSeen: list[i].at.UTC().Format(time.RFC3339), pubkey: o.pubkey}
			}
			fs.Requests++
			fs.LastSeen = list[i].at.UTC().Format(time.RFC3339)
		}
		if fs != nil {
			stations = append(stations, *fs)
		}
	}
	sort.Slice(stations, func(i, j int) bool {
		if stations[i].Requests != stations[j].Requests {
			return stations[i].Requests > stations[j].Requests
		}
		return stations[i].ObserverName < stations[j].ObserverName
	})
	return fixed, stations
}

// steadyRunMembers marks the times (sorted ascending) that lie in a steady
// run: consecutive gaps each within tolerance of the run's interval or a
// small multiple of it (missed requests), lasting at least
// fixedStationMinSpan with at least fixedStationMinRequests requests. It
// also returns the interval of the longest such run.
func steadyRunMembers(times []time.Time) ([]bool, time.Duration) {
	in := make([]bool, len(times))
	var best time.Duration
	var bestSpan time.Duration
	closeRun := func(start, end int, interval time.Duration) {
		if end-start+1 < fixedStationMinRequests {
			return
		}
		span := times[end].Sub(times[start])
		if span < fixedStationMinSpan {
			return
		}
		for i := start; i <= end; i++ {
			in[i] = true
		}
		if span > bestSpan {
			bestSpan, best = span, interval
		}
	}
	start := 0
	var interval time.Duration
	for i := 1; i < len(times); i++ {
		gap := times[i].Sub(times[i-1])
		if interval == 0 {
			if gap > 0 {
				interval = gap
			} else {
				start = i
			}
			continue
		}
		if steadyGap(gap, interval) {
			continue
		}
		closeRun(start, i-1, interval)
		start = i - 1
		interval = 0
		if gap > 0 {
			interval = gap
		} else {
			start = i
		}
	}
	if interval > 0 {
		closeRun(start, len(times)-1, interval)
	}
	return in, best
}

func steadyGap(gap, interval time.Duration) bool {
	k := math.Round(float64(gap) / float64(interval))
	if k < 1 || k > fixedStationMaxMissed {
		return false
	}
	tol := interval / 10
	if tol < fixedStationMinTolerance {
		tol = fixedStationMinTolerance
	}
	diff := gap - time.Duration(k)*interval
	return diff <= tol && diff >= -tol
}

// visibleDiscovery is the served copy of a cached discovery section: an
// observer on the observer blacklist is not listed, a repeater is named
// only when its node is not hidden (🚫 name prefix, node blacklist, hidden
// identity), and every list is cut to wardrivingDiscoveryListCap. Totals
// keep counting all traffic.
func visibleDiscovery(d *WardrivingDiscovery, hidden *hiddenPredicate, cfg *Config) *WardrivingDiscovery {
	if d == nil {
		return nil
	}
	out := *d
	obsHidden := func(pubkey string) bool { return cfg != nil && pubkey != "" && cfg.IsObserverBlacklisted(pubkey) }

	out.Observers = make([]WardrivingDiscoveryObserver, 0, minInt(len(d.allObservers), wardrivingDiscoveryListCap))
	out.ObserverCount = 0
	for _, o := range d.allObservers {
		if obsHidden(o.pubkey) {
			continue
		}
		out.ObserverCount++
		if len(out.Observers) < wardrivingDiscoveryListCap {
			out.Observers = append(out.Observers, o)
		}
	}

	out.Repeaters = make([]WardrivingDiscoveryRepeater, 0, minInt(len(d.allRepeaters), wardrivingDiscoveryListCap))
	out.RepeaterCount, out.UnnamedAnswers = 0, 0
	for _, r := range d.allRepeaters {
		if r.pubkey == "" || hidden.hidesIdentity(r.pubkey, r.name) {
			out.UnnamedAnswers += r.answers
			continue
		}
		out.RepeaterCount++
		if len(out.Repeaters) < wardrivingDiscoveryListCap {
			out.Repeaters = append(out.Repeaters, WardrivingDiscoveryRepeater{Pubkey: r.pubkey, Name: r.name, Answers: r.answers})
		}
	}

	out.FixedStations = make([]WardrivingFixedStation, 0, minInt(len(d.allFixed), wardrivingDiscoveryListCap))
	for _, f := range d.allFixed {
		if obsHidden(f.pubkey) || len(out.FixedStations) >= wardrivingDiscoveryListCap {
			continue
		}
		out.FixedStations = append(out.FixedStations, f)
	}
	return &out
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
