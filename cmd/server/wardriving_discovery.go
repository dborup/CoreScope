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
//   - a tag seen more than discoveryTagReuse after its request is a new use
//     of the tag: a new request, or a new answer when no request was heard
//     near it;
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
	// fixedStationMinRequests is the fewest on-beat requests such a run must
	// hold. With 6, a few percent of purely random series of 50-100
	// requests a day passed; 10 keeps that near zero.
	fixedStationMinRequests = 10
	// fixedStationMinHeard is the share of the expected requests (span /
	// interval + 1) that a run must hold.
	fixedStationMinHeard = 0.5
	// fixedStationMaxSilence: a silence of more than this many intervals
	// ends a run. Shorter silences are requests the observer missed.
	fixedStationMaxSilence = 12
	// fixedStationTolerancePct is how far, in percent of the interval, a
	// request may lie from the beat; at least fixedStationMinTolerance.
	fixedStationTolerancePct = 3
	fixedStationMinTolerance = 3 * time.Second
	// fixedStationMinGap: shorter gaps are left out when the interval is
	// chosen (bursts, the same request heard twice).
	fixedStationMinGap = 20 * time.Second
	// fixedStationCandidates is how many intervals are tried per observer
	// and filter, most agreed-on first, so the many gaps of a car that the
	// same observer heard with the same filter cannot take the only try
	// (TestFixedStationCarOutnumbersStation). A car heard all through the
	// station's run, at that observer and filter, can still break the run:
	// a car request on the station's beat cannot be told apart by timing.
	fixedStationCandidates = 3
	// fixedStationOpenRuns bounds the runs followed at the same time for
	// one interval: off-beat requests start runs of their own.
	fixedStationOpenRuns = 64
	// discoveryTagReuse: a row of a tag more than this after the tag's
	// request (or, with no request heard, its first answer) is a new use of
	// the tag. The firmware waits 60 s for answers
	// (simple_repeater MyMesh.cpp pending_discover_until), and an app
	// draws a new random tag per request, so this only splits real reuse.
	discoveryTagReuse = 10 * time.Minute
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

// discoveryRequest is one use of a tag: its first row's time, bucket and
// filter, and every observer that heard it.
type discoveryRequest struct {
	at     time.Time
	bucket string
	filter int
	heard  []discoveryObserverRef
	fixed  bool // in a probable fixed station's steady run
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
	if d.FixedStationsChecked {
		d.FixedStationRequests, d.allFixed = findFixedStations(requests)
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
	for _, uses := range requests {
		for _, r := range uses {
			if r.fixed {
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
	}

	answers, err := db.discoveryAnswers(since, bucketExpr, requests)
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

// discoveryRequestsSQL is the requests query. bucketExpr is over an
// unqualified first_seen.
func discoveryRequestsSQL(bucketExpr string, v3 bool) string {
	obsJoin := `LEFT JOIN observers obs ON obs.id = o.observer_id`
	obsKey := `obs.id`
	if v3 {
		obsJoin = `LEFT JOIN observers obs ON obs.rowid = o.observer_idx`
		obsKey = `obs.rowid`
	}
	return fmt.Sprintf(`
		SELECT t.first_seen, %s,
			CAST(json_extract(t.decoded_json, '$.ctrlTag') AS INTEGER),
			COALESCE(json_extract(t.decoded_json, '$.ctrlFilter'), -1),
			CAST(%s AS TEXT), obs.id, obs.name, obs.iata
		FROM transmissions t
		LEFT JOIN observations o ON o.transmission_id = t.id
		%s
		WHERE t.payload_type = 11 AND +t.first_seen >= ?
			AND json_extract(t.decoded_json, '$.ctrlSubtype') = 'DISCOVER_REQ'
			AND json_extract(t.decoded_json, '$.ctrlTag') IS NOT NULL
		ORDER BY +t.first_seen`,
		strings.ReplaceAll(bucketExpr, "first_seen", "t.first_seen"), obsKey, obsJoin)
}

// discoveryAnswersSQL is the answers query. bucketExpr is over an
// unqualified first_seen.
func discoveryAnswersSQL(bucketExpr string) string {
	return fmt.Sprintf(`
		SELECT id, first_seen, %s,
			CAST(json_extract(decoded_json, '$.ctrlTag') AS INTEGER),
			COALESCE(json_extract(decoded_json, '$.ctrlPubKey'), '')
		FROM transmissions
		WHERE payload_type = 11 AND +first_seen >= ?
			AND json_extract(decoded_json, '$.ctrlSubtype') = 'DISCOVER_RESP'
			AND json_extract(decoded_json, '$.ctrlTag') IS NOT NULL
		ORDER BY +first_seen`, bucketExpr)
}

// discoveryRequests returns the window's requests by tag, one entry per use
// of the tag in time order, each with the observers that heard it. Rows of
// a tag within discoveryTagReuse of its use's first row join that use,
// which keeps the first row's time and filter and the union of observers.
func (db *DB) discoveryRequests(since, bucketExpr string) (map[uint32][]*discoveryRequest, error) {
	rows, err := db.conn.Query(discoveryRequestsSQL(bucketExpr, db.isV3()), since)
	if err != nil {
		return nil, fmt.Errorf("wardriving discovery requests query: %w", err)
	}
	defer rows.Close()
	out := map[uint32][]*discoveryRequest{}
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
		uses := out[uint32(tag)]
		var r *discoveryRequest
		if n := len(uses); n > 0 && at.Sub(uses[n-1].at) <= discoveryTagReuse {
			r = uses[n-1] // rows come in time order
		} else {
			r = &discoveryRequest{at: at, bucket: bucket, filter: filter}
			out[uint32(tag)] = append(uses, r)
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

// nearestUse is the use of a tag whose request lies closest to at, within
// discoveryTagReuse; nil when none does. uses is in time order, so the
// closest is one of the two around at (the earlier one when both are as
// close): a binary search, also for one tag with many uses and answers.
func nearestUse(uses []*discoveryRequest, at time.Time) *discoveryRequest {
	next := sort.Search(len(uses), func(i int) bool { return !uses[i].at.Before(at) })
	var best *discoveryRequest
	bestD := discoveryTagReuse
	if next > 0 && at.Sub(uses[next-1].at) <= bestD {
		best, bestD = uses[next-1], at.Sub(uses[next-1].at)
	}
	if next < len(uses) {
		if d := uses[next].at.Sub(at); d < bestD || (best == nil && d == bestD) {
			best = uses[next]
		}
	}
	return best
}

// discoveryAnswers returns the window's answers, one per use of a tag +
// repeater, leaving out answers to requests in a fixed station's run. An
// answer belongs to the use of its tag whose request is nearest within
// discoveryTagReuse; with none, answers of the same tag + repeater within
// discoveryTagReuse of the first are one answer.
func (db *DB) discoveryAnswers(since, bucketExpr string, requests map[uint32][]*discoveryRequest) ([]discoveryAnswer, error) {
	rows, err := db.conn.Query(discoveryAnswersSQL(bucketExpr), since)
	if err != nil {
		return nil, fmt.Errorf("wardriving discovery answers query: %w", err)
	}
	defer rows.Close()
	type answerKey struct {
		use *discoveryRequest // nil: no request heard near the answer
		tag uint32
		key string
	}
	seen := map[answerKey]time.Time{} // first answer of each; for use == nil the time matters
	var out []discoveryAnswer
	for rows.Next() {
		var id, tag int64
		var firstSeen, bucket, pubkey string
		if err := rows.Scan(&id, &firstSeen, &bucket, &tag, &pubkey); err != nil {
			continue
		}
		at, err := time.Parse(time.RFC3339Nano, firstSeen)
		if err != nil {
			continue
		}
		use := nearestUse(requests[uint32(tag)], at)
		if use != nil && use.fixed {
			continue
		}
		key := strings.ToLower(pubkey)
		if len(key) < 16 {
			// No key: each row is its own answer.
			out = append(out, discoveryAnswer{bucket: bucket})
			continue
		}
		key = key[:16]
		k := answerKey{use: use, tag: uint32(tag), key: key}
		if first, dup := seen[k]; dup && (use != nil || at.Sub(first) <= discoveryTagReuse) {
			continue
		}
		seen[k] = at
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

// findFixedStations groups requests by observer + filter, marks the ones in
// steady runs (steadyRunMembers) as fixed, and returns how many it marked
// and one row per group that has any.
func findFixedStations(requests map[uint32][]*discoveryRequest) (int, []WardrivingFixedStation) {
	type groupKey struct {
		obs    string
		filter int
	}
	groups := map[groupKey][]*discoveryRequest{}
	refs := map[string]discoveryObserverRef{}
	for _, uses := range requests {
		for _, r := range uses {
			for _, o := range r.heard {
				k := groupKey{o.id, r.filter}
				groups[k] = append(groups[k], r)
				refs[o.id] = o
			}
		}
	}
	fixed := 0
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
			if !list[i].fixed {
				list[i].fixed = true
				fixed++
			}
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
// run and returns the interval of the longest run. Up to
// fixedStationCandidates intervals are tried (intervalCandidates); for each,
// markSteadyRuns follows the runs among the requests not yet marked.
// Work is O(n log n + n * fixedStationOpenRuns * fixedStationCandidates).
func steadyRunMembers(times []time.Time) ([]bool, time.Duration) {
	in := make([]bool, len(times))
	if len(times) < fixedStationMinRequests {
		return in, 0
	}
	var best, bestSpan time.Duration
	for _, interval := range intervalCandidates(times) {
		if span := markSteadyRuns(times, in, interval); span > bestSpan {
			best, bestSpan = interval, span
		}
	}
	return in, best
}

func fixedStationTolerance(interval time.Duration) time.Duration {
	tol := interval * fixedStationTolerancePct / 100
	if tol < fixedStationMinTolerance {
		tol = fixedStationMinTolerance
	}
	return tol
}

// intervalCandidates returns the gaps that most other gaps agree with
// (within fixedStationTolerance), most agreed-on first. Each is the mean of
// the gaps within twice the tolerance, so jitter on both sides of the true
// interval does not pull it to one side. Gaps under fixedStationMinGap are
// left out. The gaps are sorted and two windows slide over them: their ends
// only move forward, because the tolerance grows with the gap.
func intervalCandidates(times []time.Time) []time.Duration {
	gaps := make([]time.Duration, 0, len(times)-1)
	for i := 1; i < len(times); i++ {
		if g := times[i].Sub(times[i-1]); g >= fixedStationMinGap {
			gaps = append(gaps, g)
		}
	}
	sort.Slice(gaps, func(i, j int) bool { return gaps[i] < gaps[j] })
	type cand struct {
		count    int
		interval time.Duration
	}
	cands := make([]cand, len(gaps))
	lo, hi := 0, 0   // gaps[lo:hi] agree with g: the count
	wlo, whi := 0, 0 // gaps[wlo:whi] within twice the tolerance: the mean
	var sum time.Duration
	for i, g := range gaps {
		tol := fixedStationTolerance(g)
		for hi < len(gaps) && gaps[hi] <= g+tol {
			hi++
		}
		for gaps[lo] < g-tol {
			lo++
		}
		for whi < len(gaps) && gaps[whi] <= g+2*tol {
			sum += gaps[whi]
			whi++
		}
		for gaps[wlo] < g-2*tol {
			sum -= gaps[wlo]
			wlo++
		}
		cands[i] = cand{hi - lo, sum / time.Duration(whi-wlo)}
	}
	sort.SliceStable(cands, func(i, j int) bool { return cands[i].count > cands[j].count })
	var out []time.Duration
	for _, c := range cands {
		if len(out) == fixedStationCandidates || c.count < 2 {
			break
		}
		near := false
		for _, o := range out {
			d := c.interval - o
			if d < 0 {
				d = -d
			}
			if d <= fixedStationTolerance(o) {
				near = true
				break
			}
		}
		if !near {
			out = append(out, c.interval)
		}
	}
	return out
}

// markSteadyRuns follows runs at one interval through the times not yet
// marked in in. A request joins the longest open run whose beat it fits (a
// whole number of intervals after the run's last request, within the
// tolerance), so a short run started by a stray request cannot take
// requests away from an established one; closeness to the beat breaks
// ties. A request that fits no run starts one of its own, so a request
// off the beat is skipped and does not end a run; a silence of more than
// fixedStationMaxSilence intervals does. A run counts when it lasts
// fixedStationMinSpan, holds fixedStationMinRequests requests and at least
// fixedStationMinHeard of the requests expected over its span; its members
// are then marked. It returns the longest counted span.
func markSteadyRuns(times []time.Time, in []bool, interval time.Duration) time.Duration {
	type run struct{ members []int }
	tol := fixedStationTolerance(interval)
	// onBeat reports how far d lies from a whole number (>= 1) of intervals.
	onBeat := func(d time.Duration) (time.Duration, bool) {
		k := time.Duration(math.Round(float64(d) / float64(interval)))
		if k < 1 {
			return 0, false
		}
		dev := d - k*interval
		if dev < 0 {
			dev = -dev
		}
		return dev, dev <= tol
	}
	maxSilence := interval * fixedStationMaxSilence
	var open []*run
	var bestSpan time.Duration
	closeRun := func(r *run) {
		m := r.members
		if len(m) < fixedStationMinRequests {
			return
		}
		span := times[m[len(m)-1]].Sub(times[m[0]])
		if span < fixedStationMinSpan {
			return
		}
		expected := float64(span)/float64(interval) + 1
		if float64(len(m)) < fixedStationMinHeard*expected {
			return
		}
		for _, i := range m {
			in[i] = true
		}
		if span > bestSpan {
			bestSpan = span
		}
	}
	for i, t := range times {
		if in[i] {
			continue
		}
		var fit *run
		var fitDev time.Duration
		kept := open[:0]
		for _, r := range open {
			n := len(r.members)
			d := t.Sub(times[r.members[n-1]])
			if d > maxSilence {
				closeRun(r)
				continue
			}
			kept = append(kept, r)
			if dev, ok := onBeat(d); ok && (fit == nil || n > len(fit.members) || (n == len(fit.members) && dev < fitDev)) {
				fit, fitDev = r, dev
			}
		}
		open = kept
		if fit != nil {
			fit.members = append(fit.members, i)
			continue
		}
		if len(open) == fixedStationOpenRuns {
			// Drop the run with the fewest requests: a stray one.
			drop := 0
			for j, r := range open {
				if len(r.members) < len(open[drop].members) {
					drop = j
				}
			}
			closeRun(open[drop])
			open = append(open[:drop], open[drop+1:]...)
		}
		open = append(open, &run{members: []int{i}})
	}
	for _, r := range open {
		closeRun(r)
	}
	return bestSpan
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
