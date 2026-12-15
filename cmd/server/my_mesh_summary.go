package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dhm"
)

// POST /api/my-mesh/summary (#1303 M1): everything the My Mesh cards need for
// up to accounts.maxMyNodes nodes in one read-only request, instead of one
// /api/nodes/{pk}/health call per card. Cost per request:
//   - one hidden-name lookup and one IN read of the node rows (chunked);
//   - the observer relay sets read once, not once per node;
//   - one pass over the requested nodes' byNode slices (a read lock per
//     node), filling 24 h, 7 d, SNR and Heard By together
//     (nodeHealthCoreLocked, shared with GetNodeHealth so the two cannot
//     drift);
//   - the Heard By visibility filter, the clock-skew snapshot, station
//     snapshots and one observer battery read, outside the lock;
//   - advert intervals from the lean intervals cache, then the route cache,
//     with at most myMeshColdAdvertScans cold scans per request (Q7).
// The server stays read-only (#1283): SELECTs only.

// myMeshColdAdvertScans caps the advert-route scans one summary may run
// (owner decision Q7, the old My Mesh page size): the rest answer pending and
// fill on a later request. Hardcoded for now, like the route cache's TTLs.
const myMeshColdAdvertScans = 24

// myMeshTopObservers is how many direct observers each entry lists.
const myMeshTopObservers = 5

// myMeshINChunk keeps every IN list well under SQLite's variable limit.
const myMeshINChunk = 500

// MyMeshSummaryRequest is the POST body: the My nodes public keys.
type MyMeshSummaryRequest struct {
	Keys []string `json:"keys"`
}

// MyMeshSummaryResponse has one entry per distinct requested key, in request
// order.
type MyMeshSummaryResponse struct {
	Nodes       []MyMeshNodeSummary `json:"nodes"`
	GeneratedAt string              `json:"generatedAt"`
}

// MyMeshNodeSummary is one node. An unknown or hidden key marshals as
// exactly {"key":…,"found":false} (see MarshalJSON), so the endpoint cannot
// tell a hidden node from one that does not exist.
type MyMeshNodeSummary struct {
	Key         string  `json:"key"`
	Found       bool    `json:"found"`
	Name        *string `json:"name"`
	Role        *string `json:"role"`
	HasPosition bool    `json:"hasPosition"`
	// Stats is GetNodeHealth's stats (lastHeard, lastAdvert and its source,
	// avgSnr over visible direct observers, avgHops): what
	// MyMeshActivity.statusEvidence, snr and hops read.
	Stats       *NodeHealthStats `json:"stats"`
	Activity24h *NodeActivity24h `json:"activity24h"`
	Days7       *MyMeshDays7     `json:"days7"`
	Heard       *MyMeshHeard     `json:"heard"`
	// AdvertIntervals is set for repeaters and rooms only (advertTimerRole),
	// as health's include=advertIntervals. Pending is true when this request
	// had no cold-scan budget left for the node; ask again later.
	AdvertIntervals     *NodeAdvertIntervals     `json:"advertIntervals"`
	AdvertRouteBackfill *RouteMaskBackfillStatus `json:"advertRouteBackfill,omitempty"`
	Pending             bool                     `json:"pending,omitempty"`
	ClockSkew           *MyMeshClockSkew         `json:"clockSkew"`
	Station             *MyMeshStation           `json:"station"`
	Battery             *MyMeshBattery           `json:"battery"`
}

// myMeshMissing is the whole JSON of a key that is unknown or hidden.
type myMeshMissing struct {
	Key   string `json:"key"`
	Found bool   `json:"found"`
}

// MarshalJSON writes a not-found entry as myMeshMissing, whatever else the
// struct holds.
func (n MyMeshNodeSummary) MarshalJSON() ([]byte, error) {
	if !n.Found {
		return json.Marshal(myMeshMissing{Key: n.Key})
	}
	type plain MyMeshNodeSummary
	return json.Marshal(plain(n))
}

// MyMeshDays7 is seven rolling 24-hour days ending at generatedAt; the last
// day is activity24h's window. A day the in-memory history does not cover is
// incomplete: its count is a lower bound, never a quiet day (#304).
type MyMeshDays7 struct {
	Days          [7]MyMeshDay `json:"days"`
	CoverageStart *string      `json:"coverageStart"`
}

// MyMeshDay is one day: its transmissions and the mean SNR of its direct
// receptions by visible observers (the Heard By rule, #76).
type MyMeshDay struct {
	Start    string   `json:"start"`
	End      string   `json:"end"`
	Count    int      `json:"count"`
	SnrMean  *float64 `json:"snrMean"`
	SnrN     int      `json:"snrN"`
	Complete bool     `json:"complete"`
}

// MyMeshHeard is the node's Heard By, hidden observers removed: the counts of
// both lists and the top direct observers (most packets first).
type MyMeshHeard struct {
	DirectCount int                   `json:"directCount"`
	RelayCount  int                   `json:"relayCount"`
	Top         []MyMeshHeardObserver `json:"top"`
}

// MyMeshHeardObserver is one direct observer. LastHeard is the first_seen of
// the newest transmission it received directly.
type MyMeshHeardObserver struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	SNR       *float64 `json:"snr"`
	Count     int      `json:"count"`
	LastHeard *string  `json:"lastHeard"`
	CanRelay  *bool    `json:"canRelay,omitempty"`
}

// MyMeshClockSkew is the node's entry in the fleet clock-skew snapshot (the
// Nodes page's scale). SkewSec is the recent median, which drives severity.
type MyMeshClockSkew struct {
	Severity    SkewSeverity `json:"severity"`
	SkewSec     float64      `json:"skewSec"`
	SampleCount int          `json:"sampleCount"`
}

// MyMeshStation is the completeness input of the owner station (#1303 M5):
// presence flags of what /station shows, never a value and never a contact.
// Stale: the node moved away from where the details were proven, so none of
// them is shown. Null when station details are off or the node has no
// position.
type MyMeshStation struct {
	Stale         bool `json:"stale"`
	Height        bool `json:"height"`
	Hardware      bool `json:"hardware"`
	Power         bool `json:"power"`
	BatteryWh     bool `json:"batteryWh"`
	SolarW        bool `json:"solarW"`
	Photo         bool `json:"photo"`
	PublicContact bool `json:"publicContact"`
}

// MyMeshBattery is the latest battery report of a node that is also an
// observer (owner decision Q8), judged by the /battery thresholds.
type MyMeshBattery struct {
	Mv     int    `json:"mv"`
	Status string `json:"status"` // ok | low | critical
}

// ── the in-memory pass ────────────────────────────────────────────────────

// myMeshSnrDays is one observer's direct SNR per day of one node.
type myMeshSnrDays struct {
	id, name string
	days     [7]struct {
		sum float64
		n   int
	}
}

// myMeshDays7Acc fills MyMeshDays7 during nodeHealthCoreLocked's walk.
type myMeshDays7Acc struct {
	start       time.Time
	startSecond string // start truncated to whole seconds, the string pre-filter
	coverage    time.Time
	counts      [7]int
	cur         int // the day of the transmission being walked; -1 none
	// snr is indexed by the Heard By accumulator's row (one per observer,
	// first-seen order), so a sample costs no map lookup; bindRows names
	// the rows before the accumulator is reset for the next node.
	snr []myMeshSnrDays
}

func newMyMeshDays7(now, coverage time.Time) myMeshDays7Acc {
	start := now.UTC().Add(-7 * 24 * time.Hour)
	return myMeshDays7Acc{start: start, startSecond: start.Format(nodeActivitySecondLayout), coverage: coverage, cur: -1}
}

// add buckets tx by first_seen; the pre-filter is NodeActivity24h.add's.
func (d *myMeshDays7Acc) add(tx *StoreTx) {
	d.cur = -1
	if tx == nil || tx.FirstSeen < d.startSecond {
		return
	}
	when, err := time.Parse(time.RFC3339Nano, tx.FirstSeen)
	if err != nil || when.Before(d.start) {
		return
	}
	idx := int(when.Sub(d.start) / (24 * time.Hour))
	if idx >= len(d.counts) {
		return
	}
	d.counts[idx]++
	d.cur = idx
}

// addSNR is heardByAccumulator.onDirectSNR for the transmission add saw last.
func (d *myMeshDays7Acc) addSNR(row int, snr float64) {
	if d.cur < 0 {
		return
	}
	for len(d.snr) <= row {
		d.snr = append(d.snr, myMeshSnrDays{})
	}
	d.snr[row].days[d.cur].sum += snr
	d.snr[row].days[d.cur].n++
}

// bindRows names the SNR rows from the accumulator that filled them.
func (d *myMeshDays7Acc) bindRows(heard *heardByAccumulator) {
	for i := range d.snr {
		d.snr[i].id, d.snr[i].name = heard.rowIdentity(i)
	}
}

// result is the response part; hidden (may be nil) drops an observer's SNR.
func (d *myMeshDays7Acc) result(hidden func(id, name string) bool) MyMeshDays7 {
	var out MyMeshDays7
	if !d.coverage.IsZero() {
		iso := d.coverage.UTC().Format(time.RFC3339Nano)
		out.CoverageStart = &iso
	}
	var sums [7]float64
	var ns [7]int
	for i := range d.snr {
		o := &d.snr[i]
		if hidden != nil && hidden(o.id, o.name) {
			continue
		}
		for i := range o.days {
			sums[i] += o.days[i].sum
			ns[i] += o.days[i].n
		}
	}
	for i := range out.Days {
		dayStart := d.start.Add(time.Duration(i) * 24 * time.Hour)
		out.Days[i] = MyMeshDay{
			Start:    dayStart.Format(time.RFC3339Nano),
			End:      dayStart.Add(24 * time.Hour).Format(time.RFC3339Nano),
			Count:    d.counts[i],
			SnrMean:  meanOrNil(sums[i], ns[i]),
			SnrN:     ns[i],
			Complete: !d.coverage.IsZero() && !d.coverage.After(dayStart),
		}
	}
	return out
}

// myMeshNodeCore is one node's in-memory part.
type myMeshNodeCore struct {
	key        string
	hasPackets bool
	nodeHealthCore
	days7 myMeshDays7Acc
}

// myMeshSummaryPass walks each key's byNode slice once, under a read lock
// per node. O(Σ transmissions of the keys + their relay candidates); no I/O
// under the lock. keys are lowercase.
func (s *PacketStore) myMeshSummaryPass(keys []string, now time.Time, pm *prefixMap, canRelay func(id string) *bool) []myMeshNodeCore {
	lastKnown := s.LastKnownAdverts()
	s.mu.RLock()
	coverage := s.retainedHistoryCoverageStartLocked(now)
	s.mu.RUnlock()
	heard := newHeardByAccumulator("", pm)
	relaySeen := make(map[int]struct{})
	out := make([]myMeshNodeCore, len(keys))
	for i, k := range keys {
		c := &out[i]
		c.key = k
		c.days7 = newMyMeshDays7(now, coverage)
		heard.onDirectSNR = c.days7.addSNR
		// One read-lock section per node: the nodes are independent, so
		// ingest can take the write lock between them and the longest hold
		// is one node's walk, not all 200 (see the benchmark).
		s.mu.RLock()
		c.hasPackets = len(s.byNode[k]) > 0
		c.nodeHealthCore = s.nodeHealthCoreLocked(k, k, now, pm, heard, lastKnown, relaySeen, canRelay, c.days7.add)
		s.mu.RUnlock()
		c.days7.bindRows(heard)
	}
	return out
}

// ── DB reads (SELECT only) ────────────────────────────────────────────────

type myMeshNodeRow struct {
	name, role *string
	lat, lon   *float64
}

// myMeshINArgs runs fn for each chunk of keys with a "?,?,…" list.
func myMeshINArgs(keys []string, fn func(placeholders string, args []interface{}) error) error {
	for lo := 0; lo < len(keys); lo += myMeshINChunk {
		hi := min(lo+myMeshINChunk, len(keys))
		args := make([]interface{}, 0, hi-lo)
		for _, k := range keys[lo:hi] {
			args = append(args, k)
		}
		if err := fn(strings.TrimSuffix(strings.Repeat("?,", hi-lo), ","), args); err != nil {
			return err
		}
	}
	return nil
}

// myMeshNodeRows reads the nodes rows of keys (lowercase, as stored).
func (db *DB) myMeshNodeRows(ctx context.Context, keys []string) (map[string]myMeshNodeRow, error) {
	out := make(map[string]myMeshNodeRow, len(keys))
	err := myMeshINArgs(keys, func(ph string, args []interface{}) error {
		rows, err := db.conn.QueryContext(ctx, `SELECT public_key, name, role, lat, lon FROM nodes WHERE public_key IN (`+ph+`)`, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var pk string
			var r myMeshNodeRow
			if err := rows.Scan(&pk, &r.name, &r.role, &r.lat, &r.lon); err != nil {
				return err
			}
			out[strings.ToLower(pk)] = r
		}
		return rows.Err()
	})
	return out, err
}

// myMeshLatestTxIDs is latestTransmissionIDForNode for many keys, one
// grouped index read per chunk; a key with no transmission is absent (0).
func (db *DB) myMeshLatestTxIDs(ctx context.Context, keys []string) (map[string]int64, error) {
	out := make(map[string]int64, len(keys))
	err := myMeshINArgs(keys, func(ph string, args []interface{}) error {
		rows, err := db.conn.QueryContext(ctx, `SELECT from_pubkey, MAX(id) FROM transmissions WHERE from_pubkey IN (`+ph+`) GROUP BY from_pubkey`, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var pk string
			var id int64
			if err := rows.Scan(&pk, &id); err != nil {
				return err
			}
			out[pk] = id
		}
		return rows.Err()
	})
	return out, err
}

// myMeshObserverBattery is the current battery_mv of the observers whose id
// is one of keys (any case), the newest report per key.
func (db *DB) myMeshObserverBattery(ctx context.Context, keys []string) (map[string]int, error) {
	out := make(map[string]int)
	err := myMeshINArgs(keys, func(ph string, args []interface{}) error {
		rows, err := db.conn.QueryContext(ctx, `SELECT LOWER(id), battery_mv FROM observers
			WHERE LOWER(id) IN (`+ph+`) AND battery_mv IS NOT NULL ORDER BY last_seen`, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var pk string
			var mv int
			if err := rows.Scan(&pk, &mv); err != nil {
				return err
			}
			out[pk] = mv
		}
		return rows.Err()
	})
	return out, err
}

// batteryStatus is /battery's status of a voltage.
func batteryStatus(cfg *Config, mv int) string {
	switch {
	case mv < cfg.CriticalBatteryMv():
		return "critical"
	case mv < cfg.LowBatteryMv():
		return "low"
	}
	return "ok"
}

// ── the handler ───────────────────────────────────────────────────────────

var errMyMeshTooMany = errors.New("too many keys")

// myMeshKeys validates and dedupes the requested keys: lowercase, request
// order, first occurrence wins.
func myMeshKeys(raw []string, max int) ([]string, error) {
	seen := make(map[string]bool, len(raw))
	keys := make([]string, 0, len(raw))
	for _, k := range raw {
		k = strings.ToLower(k)
		if !antennaclaim.ValidPubKey(k) {
			return nil, errors.New("invalid public key")
		}
		if !seen[k] {
			seen[k] = true
			keys = append(keys, k)
			if len(keys) > max {
				return nil, errMyMeshTooMany
			}
		}
	}
	return keys, nil
}

func (s *Server) handleMyMeshSummary(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	if !sameOriginWrite(r, true, a.trusted) {
		writeError(w, http.StatusForbidden, "same-origin JSON only")
		return
	}
	var body MyMeshSummaryRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxMyNodesBodyBytes), &body); err != nil || body.Keys == nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	keys, err := myMeshKeys(body.Keys, a.limits.MaxMyNodes)
	if errors.Is(err, errMyMeshTooMany) {
		writeError(w, http.StatusRequestEntityTooLarge, "more keys than accounts.maxMyNodes")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	resp, err := s.myMeshSummary(r.Context(), keys, time.Now().UTC())
	if err != nil {
		log.Printf("WARN my-mesh summary: %v", err)
		writeError(w, http.StatusInternalServerError, "summary lookup failed")
		return
	}
	writeJSON(w, resp)
}

// myMeshSummary builds the response for validated keys. Visibility lookups
// fail closed (an error, never an unfiltered answer).
func (s *Server) myMeshSummary(ctx context.Context, keys []string, now time.Time) (MyMeshSummaryResponse, error) {
	resp := MyMeshSummaryResponse{Nodes: make([]MyMeshNodeSummary, len(keys)), GeneratedAt: now.Format(time.RFC3339Nano)}
	for i, k := range keys {
		resp.Nodes[i].Key = k
	}
	if len(keys) == 0 || s.store == nil || s.db == nil || s.db.conn == nil {
		return resp, nil
	}
	names, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return resp, err
	}
	rows, err := s.db.myMeshNodeRows(ctx, keys)
	if err != nil {
		return resp, err
	}
	// Hidden identities never reach the pass: they stay {key, found:false}.
	visible := make([]int, 0, len(keys))
	visibleKeys := make([]string, 0, len(keys))
	for i, k := range keys {
		row := rows[k]
		rowName := ""
		if row.name != nil {
			rowName = *row.name
		}
		if identityHidden(s.cfg, k, names[k]...) || s.cfg.IsNameHidden(rowName) {
			continue
		}
		visible = append(visible, i)
		visibleKeys = append(visibleKeys, k)
	}

	_, pm := s.store.getCachedNodesAndPM()
	cores := s.store.myMeshSummaryPass(visibleKeys, now, pm, s.store.observerCanRelay())

	var ids []string
	for i := range cores {
		ids = heardByIDs(ids, cores[i].direct, cores[i].relay)
	}
	hiddenObs, err := s.heardByHiddenFilter(ctx, ids)
	if err != nil {
		return resp, err
	}

	var timerKeys, found []string
	for ci := range cores {
		c := &cores[ci]
		row, inDB := rows[c.key]
		if !inDB && !c.hasPackets {
			continue // unknown, like health's 404
		}
		e := &resp.Nodes[visible[ci]]
		e.Found = true
		found = append(found, c.key)
		e.Name, e.Role = row.name, row.role
		if !inDB { // health's stub for a node seen only in packets
			unknownName, unknownRole := "Unknown", "unknown"
			e.Name, e.Role = &unknownName, &unknownRole
		}
		e.HasPosition = row.lat != nil && row.lon != nil && isValidNodePosition(*row.lat, *row.lon)
		direct, relay := visibleHeardBy(c.direct, c.relay, hiddenObs)
		stats := statsOverVisible(c.stats, len(c.direct), direct)
		e.Stats, e.Activity24h = &stats, &c.activity
		days := c.days7.result(hiddenObs)
		e.Days7 = &days
		e.Heard = myMeshHeardOf(direct, relay)
		if e.Role != nil && advertTimerRole(*e.Role) {
			timerKeys = append(timerKeys, c.key)
		}
	}
	if err := s.myMeshAdvertIntervals(ctx, resp.Nodes, timerKeys, now); err != nil {
		return resp, err
	}
	battery, err := s.db.myMeshObserverBattery(ctx, found)
	if err != nil {
		return resp, err
	}
	skew := s.myMeshClockSkew(found)
	for i := range resp.Nodes {
		e := &resp.Nodes[i]
		if !e.Found {
			continue
		}
		e.ClockSkew = skew[e.Key]
		if mv, ok := battery[e.Key]; ok {
			e.Battery = &MyMeshBattery{Mv: mv, Status: batteryStatus(s.cfg, mv)}
		}
		if e.HasPosition {
			row := rows[e.Key]
			e.Station = s.myMeshStation(ctx, e.Key, dhm.LatLon{Lat: *row.lat, Lon: *row.lon})
		}
	}
	return resp, nil
}

func myMeshHeardOf(direct []HeardDirectObserver, relay []HeardRelayObserver) *MyMeshHeard {
	h := &MyMeshHeard{DirectCount: len(direct), RelayCount: len(relay), Top: make([]MyMeshHeardObserver, 0, min(len(direct), myMeshTopObservers))}
	for _, o := range direct[:min(len(direct), myMeshTopObservers)] {
		h.Top = append(h.Top, MyMeshHeardObserver{ID: o.ObserverID, Name: o.ObserverName, SNR: o.AvgSnr, Count: o.PacketCount,
			LastHeard: timestampPointer(o.lastHeard), CanRelay: o.CanRelay})
	}
	return h
}

// myMeshAdvertIntervals fills advertIntervals for the timer-role keys (all
// visible, see myMeshSummary) through the route cache; cold scans stop at
// myMeshColdAdvertScans and the rest are marked pending.
func (s *Server) myMeshAdvertIntervals(ctx context.Context, nodes []MyMeshNodeSummary, timerKeys []string, now time.Time) error {
	if len(timerKeys) == 0 {
		return nil
	}
	latest, err := s.db.myMeshLatestTxIDs(ctx, timerKeys)
	if err != nil {
		return err
	}
	want := make(map[string]bool, len(timerKeys))
	for _, k := range timerKeys {
		want[k] = true
	}
	backfill := s.db.routeMaskBackfillStatus()
	scans := 0
	for i := range nodes {
		e := &nodes[i]
		if !want[e.Key] {
			continue
		}
		if intervals, ok := s.advertRoutes.getIntervals(e.Key, latest[e.Key], now); ok {
			e.AdvertIntervals, e.AdvertRouteBackfill = &intervals, &backfill
			continue
		}
		res, ok, scanned, err := s.nodeAdvertRoutesAt(e.Key, latest[e.Key], now, scans < myMeshColdAdvertScans)
		if scanned {
			scans++
		}
		if err != nil {
			log.Printf("WARN nodeAdvertRoutes(%s): %v", e.Key, err)
			continue
		}
		if !ok {
			e.Pending = true
			continue
		}
		intervals := res.intervals
		e.AdvertIntervals, e.AdvertRouteBackfill = &intervals, &backfill
	}
	return nil
}

// myMeshClockSkew picks keys out of the fleet clock-skew snapshot, the one
// /api/nodes/clock-skew serves.
func (s *Server) myMeshClockSkew(keys []string) map[string]*MyMeshClockSkew {
	out := make(map[string]*MyMeshClockSkew, len(keys))
	if len(keys) == 0 {
		return out
	}
	want := make(map[string]bool, len(keys))
	for _, k := range keys {
		want[k] = true
	}
	for _, cs := range s.store.GetFleetClockSkew("") {
		if k := strings.ToLower(cs.Pubkey); want[k] {
			out[k] = &MyMeshClockSkew{Severity: cs.Severity, SkewSec: cs.RecentMedianSkewSec, SampleCount: cs.SampleCount}
		}
	}
	return out
}

// myMeshStation is the station completeness of a visible, positioned node,
// from the station, height and photo snapshots; nil with details off.
func (s *Server) myMeshStation(ctx context.Context, pk string, pt dhm.LatLon) *MyMeshStation {
	c := s.antennaClaims()
	if c == nil || c.db == nil || !c.detailsEnabled {
		return nil
	}
	st, stale, ok := c.shownStation(ctx, pk, pt)
	if stale {
		return &MyMeshStation{Stale: true}
	}
	out := &MyMeshStation{Height: c.ownerHeightAt(ctx, pk, pt) != nil}
	if ok {
		d := st.details
		out.Hardware = d.Hardware != ""
		out.Power = len(d.Power) > 0
		out.BatteryWh = d.BatteryWh != nil
		out.SolarW = d.SolarW != nil
		out.PublicContact = strings.TrimSpace(d.ContactPublic) != ""
		out.Photo = len(c.shownPhotos(ctx, pk, pt).list) > 0
	}
	return out
}

// myMeshSummarySchemas documents POST /api/my-mesh/summary (#1303 M1).
func myMeshSummarySchemas() map[string]*openAPISchema {
	zero := 0
	str := func(desc string) *openAPISchema { return &openAPISchema{Type: "string", Description: desc} }
	nstr := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "string", Nullable: true, Description: desc}
	}
	boolean := func(desc string) *openAPISchema { return &openAPISchema{Type: "boolean", Description: desc} }
	count := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "integer", Minimum: &zero, Description: desc}
	}
	return map[string]*openAPISchema{
		"MyMeshSummaryResponse": {
			Type: "object",
			Properties: map[string]*openAPISchema{
				"nodes":       {Type: "array", Items: openAPIRef("MyMeshNodeSummary"), Description: "One entry per distinct requested key, in request order."},
				"generatedAt": str("When the summary was built (RFC 3339); the end of every rolling window."),
			},
		},
		"MyMeshNodeSummary": {
			Type:        "object",
			Description: "One node. When found is false the entry is exactly {key, found} and nothing else: unknown and hidden keys look the same.",
			Properties: map[string]*openAPISchema{
				"key":                 str("The requested key, lower case."),
				"found":               boolean("False for an unknown or hidden key."),
				"name":                nstr(""),
				"role":                nstr(""),
				"hasPosition":         boolean("The node row has a valid position."),
				"stats":               {Type: "object", Description: "The stats of GET /api/nodes/{pubkey}/health (lastHeard, lastAdvert, lastAdvertSource, avgSnr over the visible direct observers, avgHops, counts)."},
				"activity24h":         {Type: "object", Description: "The activity24h of GET /api/nodes/{pubkey}/health, built by the same code."},
				"days7":               openAPIRef("MyMeshDays7"),
				"heard":               openAPIRef("MyMeshHeard"),
				"advertIntervals":     {Type: "object", Nullable: true, Description: "Repeaters and rooms only: the advert intervals of health's include=advertIntervals; null otherwise, when hidden, or while pending."},
				"advertRouteBackfill": {Type: "object", Description: "With advertIntervals: the route_mask backfill status."},
				"pending":             boolean("This request had no cold-scan budget left for the node's advert intervals; present only when true."),
				"clockSkew":           {Type: "object", Nullable: true, Description: "{severity, skewSec (the recent median), sampleCount} from the fleet clock-skew snapshot; null when the node has none.", Properties: map[string]*openAPISchema{"severity": str(""), "skewSec": {Type: "number"}, "sampleCount": count("")}},
				"station":             openAPIRef("MyMeshStation"),
				"battery":             {Type: "object", Nullable: true, Description: "Nodes that are also observers: {mv, status} with status ok, low or critical by the batteryThresholds; null otherwise.", Properties: map[string]*openAPISchema{"mv": count(""), "status": {Type: "string", Enum: []string{"ok", "low", "critical"}}}},
			},
		},
		"MyMeshDays7": {
			Type:        "object",
			Description: "Seven rolling 24-hour days ending at generatedAt; the last one is activity24h's window. An incomplete day is not covered by the in-memory history: its count is a lower bound, never a quiet day.",
			Properties: map[string]*openAPISchema{
				"coverageStart": nstr("Where the proven in-memory history starts; null when unproven."),
				"days": {Type: "array", Items: &openAPISchema{Type: "object", Properties: map[string]*openAPISchema{
					"start": str(""), "end": str(""), "count": count("Transmissions of the node that day."),
					"snrMean":  {Type: "number", Nullable: true, Description: "Mean SNR of the day's direct receptions by visible observers; null without any."},
					"snrN":     count("Receptions in snrMean."),
					"complete": boolean(""),
				}}},
			},
		},
		"MyMeshHeard": {
			Type:        "object",
			Description: "Heard By (#76) with hidden observers removed.",
			Properties: map[string]*openAPISchema{
				"directCount": count("Observers that received the node's own transmission."),
				"relayCount":  count("Observers that saw only other evidence."),
				"top": {Type: "array", Description: "At most 5 direct observers, most packets first.", Items: &openAPISchema{Type: "object", Properties: map[string]*openAPISchema{
					"id": str(""), "name": str(""), "snr": {Type: "number", Nullable: true}, "count": count(""),
					"lastHeard": nstr("first_seen of the newest transmission it received directly."),
					"canRelay":  boolean("Omitted when the observer never reported repeat."),
				}}},
			},
		},
		"MyMeshStation": {
			Type:        "object",
			Nullable:    true,
			Description: "Presence flags of the approved owner station as /station shows it, never values or contacts; null with station details off or without a position. stale: the node moved away from where the details were proven, so none is shown.",
			Properties: map[string]*openAPISchema{
				"stale": boolean(""), "height": boolean("An approved owner antenna height."), "hardware": boolean(""), "power": boolean(""),
				"batteryWh": boolean(""), "solarW": boolean(""), "photo": boolean("An approved photo is shown."), "publicContact": boolean(""),
			},
		},
	}
}
