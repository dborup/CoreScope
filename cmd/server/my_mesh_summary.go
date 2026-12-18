package main

import (
	"context"
	"database/sql"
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
	// Lat and Lon are the node row's position, set only with HasPosition
	// (#1303 M4: the map panel and "Who hears me" distances need no other
	// request). The same values GET /api/nodes/{pubkey} shows.
	Lat *float64 `json:"lat,omitempty"`
	Lon *float64 `json:"lon,omitempty"`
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
// both lists, the direct receptions over every direct observer (the card's
// "Direct SNR · N receptions", which top alone undercounts past 5 rows) and
// the top direct observers (most packets first).
type MyMeshHeard struct {
	DirectCount      int                   `json:"directCount"`
	RelayCount       int                   `json:"relayCount"`
	DirectReceptions int                   `json:"directReceptions"`
	Top              []MyMeshHeardObserver `json:"top"`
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
// PowerSolar and PowerBattery say which power sources the station names, so
// the meter asks for solar watts and battery watt-hours only where they
// apply (#1306 decision 5; public/station-completeness.js).
// Stale: the node moved away from where the details were proven, so none of
// them is shown. Null when station details are off or the node has no
// position.
type MyMeshStation struct {
	Stale         bool `json:"stale"`
	Height        bool `json:"height"`
	Hardware      bool `json:"hardware"`
	Antenna       bool `json:"antenna"`
	Power         bool `json:"power"`
	PowerSolar    bool `json:"powerSolar"`
	PowerBattery  bool `json:"powerBattery"`
	BatteryWh     bool `json:"batteryWh"`
	SolarW        bool `json:"solarW"`
	Photo         bool `json:"photo"`
	PublicContact bool `json:"publicContact"`
}

// MyMeshBattery is the latest battery sample of a node that is also an
// observer (owner decision Q8): the newest observer_metrics row inside
// /battery's window (batteryStatusDays), judged by the same thresholds
// (batteryStatus). A node with no sample in the window has none, like
// /battery's "unknown"; the sticky observers.battery_mv is never used.
type MyMeshBattery struct {
	Mv     int    `json:"mv"`
	Status string `json:"status"` // ok | low | critical
	At     string `json:"at"`     // the sample's timestamp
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

// myMeshDays7Acc fills MyMeshDays7 from a node's cached timeline (see
// myMeshCoreEntry.windows).
type myMeshDays7Acc struct {
	start       time.Time
	startSecond string // start truncated to whole seconds, the string pre-filter
	coverage    time.Time
	counts      [7]int
	cur         int // the day of the transmission addParsed saw last; -1 none
	// snr is indexed by the node's Heard By row (one per observer,
	// first-seen order), so a sample costs no map lookup; windows names
	// the rows from the entry.
	snr []myMeshSnrDays
}

func newMyMeshDays7(now, coverage time.Time) myMeshDays7Acc {
	start := now.UTC().Add(-7 * 24 * time.Hour)
	return myMeshDays7Acc{start: start, startSecond: start.Format(nodeActivitySecondLayout), coverage: coverage, cur: -1}
}

// addParsed buckets one transmission by its first_seen (string and parsed,
// ok false when it did not parse); the pre-filter is NodeActivity24h.add's.
// cur is left at its day, or -1.
func (d *myMeshDays7Acc) addParsed(firstSeen string, when time.Time, ok bool) {
	d.cur = -1
	if firstSeen < d.startSecond || !ok || when.Before(d.start) {
		return
	}
	idx := int(when.Sub(d.start) / (24 * time.Hour))
	if idx >= len(d.counts) {
		return
	}
	d.counts[idx]++
	d.cur = idx
}

// addSNRAt books one direct SNR of Heard By row row on day day.
func (d *myMeshDays7Acc) addSNRAt(row, day int, snr float64) {
	for len(d.snr) <= row {
		d.snr = append(d.snr, myMeshSnrDays{})
	}
	d.snr[row].days[day].sum += snr
	d.snr[row].days[day].n++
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

// myMeshNodeCore is one node's in-memory part for one request.
type myMeshNodeCore struct {
	key        string
	hasPackets bool
	nodeHealthCore
	days7 myMeshDays7Acc
}

// myMeshSummaryPass answers each key from the per-node cache
// (my_mesh_summary_cache.go) or walks its byNode slice once, under a read
// lock per node: O(Σ transmissions of the keys + their relay candidates)
// integer work for the fingerprints, plus the walk of the keys that
// changed. No I/O under the lock; the windows are rebuilt outside it. keys
// are lowercase.
func (s *PacketStore) myMeshSummaryPass(keys []string, now time.Time, pm *prefixMap, canRelay func(id string) *bool) []myMeshNodeCore {
	lastKnown := s.LastKnownAdverts()
	s.mu.RLock()
	// One coverage for activity24h and every day of days7: the newest day
	// is activity24h's window, so the two can never disagree (#1331 F4).
	coverage := s.nodeActivityCoverageStartLocked(now)
	s.mu.RUnlock()
	var heard *heardByAccumulator
	var relaySeen map[int]struct{}
	out := make([]myMeshNodeCore, len(keys))
	for i, k := range keys {
		// One read-lock section per node: the nodes are independent, so
		// ingest can take the write lock between them and the longest hold
		// is one node's walk, not all 200 (see the benchmark).
		s.mu.RLock()
		fp := s.myMeshFingerprintLocked(k, pm, lastKnown)
		e := s.myMeshCores.get(k, fp)
		built := e == nil
		if built {
			if heard == nil {
				heard, relaySeen = newHeardByAccumulator("", pm), make(map[int]struct{})
			}
			e = s.buildMyMeshCoreLocked(k, fp, now, pm, heard, lastKnown, relaySeen)
		}
		s.mu.RUnlock()
		if built {
			s.myMeshCores.put(e)
		}
		c := &out[i]
		c.key, c.hasPackets = k, e.hasPackets
		var packetsToday int
		c.activity, packetsToday, c.days7 = e.windows(now, coverage)
		c.stats = e.stats
		c.stats.PacketsToday = packetsToday
		c.direct, c.relay = withCanRelay(e.direct, e.relay, canRelay)
	}
	return out
}

// ── DB reads (SELECT only) ────────────────────────────────────────────────

type myMeshNodeRow struct {
	name, role *string
	lat, lon   *float64
}

// myMeshQuery runs q with keys bound as ONE JSON array parameter, read in
// SQL as json_each(?) (an IN over it still uses the column's index). The
// statement text is the same for 1 or 200 keys: a "?,?,…" list of 200-400
// placeholders made SQLite's parser most of a warm request (5 ms of 10 on
// an M4). extra args follow the array.
func (db *DB) myMeshQuery(ctx context.Context, q string, keys []string, extra []interface{}, scan func(*sql.Rows) error) error {
	arr, err := json.Marshal(keys)
	if err != nil {
		return err
	}
	rows, err := db.conn.QueryContext(ctx, q, append([]interface{}{string(arr)}, extra...)...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := scan(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

// myMeshNodeRows reads the nodes rows of keys (lowercase, as stored).
func (db *DB) myMeshNodeRows(ctx context.Context, keys []string) (map[string]myMeshNodeRow, error) {
	out := make(map[string]myMeshNodeRow, len(keys))
	err := db.myMeshQuery(ctx, `SELECT public_key, name, role, lat, lon FROM nodes WHERE public_key IN (SELECT value FROM json_each(?))`, keys, nil,
		func(rows *sql.Rows) error {
			var pk string
			var r myMeshNodeRow
			if err := rows.Scan(&pk, &r.name, &r.role, &r.lat, &r.lon); err != nil {
				return err
			}
			out[strings.ToLower(pk)] = r
			return nil
		})
	return out, err
}

// myMeshLatestTxIDs is latestTransmissionIDForNode for many keys in one
// statement; a key with no transmission is absent (0). Each key is a
// correlated MAX(id) on idx_transmissions_from_pubkey, which SQLite answers
// from the last index entry (O(log n)). A GROUP BY over an IN list reads
// every row of every key instead: 19 ms for 200 keys x 500 rows.
func (db *DB) myMeshLatestTxIDs(ctx context.Context, keys []string) (map[string]int64, error) {
	out := make(map[string]int64, len(keys))
	err := db.myMeshQuery(ctx, `SELECT k.value, (SELECT MAX(id) FROM transmissions WHERE from_pubkey = k.value) FROM json_each(?) AS k`, keys, nil,
		func(rows *sql.Rows) error {
			var pk string
			var id sql.NullInt64
			if err := rows.Scan(&pk, &id); err != nil {
				return err
			}
			if id.Valid {
				out[pk] = id.Int64
			}
			return nil
		})
	return out, err
}

// myMeshBatterySample is the newest battery sample of one observer id.
type myMeshBatterySample struct {
	mv int
	at string
}

// myMeshObserverBattery is the newest battery sample at or after since of
// the observers whose id is one of keys, from observer_metrics (/battery's
// source). Observer ids are stored upper or lower case, so both forms are
// asked for: an exact IN keeps the (observer_id, timestamp) primary key
// usable, where /battery's LOWER(observer_id) reads the whole table. One
// grouped read; MAX(timestamp) picks the row the bare battery_mv
// comes from.
func (db *DB) myMeshObserverBattery(ctx context.Context, keys []string, since string) (map[string]myMeshBatterySample, error) {
	out := make(map[string]myMeshBatterySample)
	if !db.hasObserverMetrics() {
		return out, nil
	}
	ids := make([]string, 0, 2*len(keys))
	for _, k := range keys {
		ids = append(ids, k, strings.ToUpper(k))
	}
	err := db.myMeshQuery(ctx, `SELECT observer_id, MAX(timestamp), battery_mv FROM observer_metrics
		WHERE observer_id IN (SELECT value FROM json_each(?)) AND battery_mv IS NOT NULL AND timestamp >= ? GROUP BY observer_id`, ids, []interface{}{since},
		func(rows *sql.Rows) error {
			var id string
			var b myMeshBatterySample
			if err := rows.Scan(&id, &b.at, &b.mv); err != nil {
				return err
			}
			if pk := strings.ToLower(id); b.at > out[pk].at {
				out[pk] = b
			}
			return nil
		})
	return out, err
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
	err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxMyNodesBodyBytes), &body)
	var tooBig *http.MaxBytesError
	if errors.As(err, &tooBig) {
		writeError(w, http.StatusRequestEntityTooLarge, "more keys than accounts.maxMyNodes")
		return
	}
	if err != nil || body.Keys == nil {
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
		if e.HasPosition {
			lat, lon := *row.lat, *row.lon
			e.Lat, e.Lon = &lat, &lon
		}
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
	battery, err := s.db.myMeshObserverBattery(ctx, found, batteryWindowStart(now, batteryStatusDays))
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
		if b, ok := battery[e.Key]; ok {
			e.Battery = &MyMeshBattery{Mv: b.mv, Status: batteryStatus(s.cfg, b.mv), At: b.at}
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
	for _, o := range direct {
		h.DirectReceptions += o.PacketCount
	}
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
			scans++ // a failed scan spends its budget too: it did the I/O
		}
		if err != nil {
			// Pending, not "no intervals": a failed scan is retried on
			// the next request, like one that had no budget (#1331 N8).
			log.Printf("WARN nodeAdvertRoutes(%s): %v", e.Key, err)
			e.Pending = true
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
		out.Antenna = d.AntennaType != ""
		out.Power = len(d.Power) > 0
		for _, p := range d.Power {
			out.PowerSolar = out.PowerSolar || p == "solar"
			out.PowerBattery = out.PowerBattery || p == "battery"
		}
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
				"lat":                 {Type: "number", Description: "The node's latitude; present only when hasPosition is true (#1303 M4)."},
				"lon":                 {Type: "number", Description: "The node's longitude; present only when hasPosition is true (#1303 M4)."},
				"stats":               {Type: "object", Description: "The stats of GET /api/nodes/{pubkey}/health (lastHeard, lastAdvert, lastAdvertSource, avgSnr over the visible direct observers, avgHops, counts)."},
				"activity24h":         {Type: "object", Description: "The activity24h of GET /api/nodes/{pubkey}/health, built by the same code."},
				"days7":               openAPIRef("MyMeshDays7"),
				"heard":               openAPIRef("MyMeshHeard"),
				"advertIntervals":     {Type: "object", Nullable: true, Description: "Repeaters and rooms only: the advert intervals of health's include=advertIntervals; null otherwise, when hidden, or while pending."},
				"advertRouteBackfill": {Type: "object", Description: "With advertIntervals: the route_mask backfill status."},
				"pending":             boolean("This request had no cold-scan budget left for the node's advert intervals, or its scan failed; ask again later. Present only when true."),
				"clockSkew":           {Type: "object", Nullable: true, Description: "{severity, skewSec (the recent median), sampleCount} from the fleet clock-skew snapshot; null when the node has none.", Properties: map[string]*openAPISchema{"severity": str(""), "skewSec": {Type: "number"}, "sampleCount": count("")}},
				"station":             openAPIRef("MyMeshStation"),
				"battery":             {Type: "object", Nullable: true, Description: "Nodes that are also observers: the newest observer_metrics battery sample of the last 7 days (the window of /battery), {mv, status, at}, status ok, low or critical by the batteryThresholds; null without a sample in the window.", Properties: map[string]*openAPISchema{"mv": count(""), "status": {Type: "string", Enum: []string{"ok", "low", "critical"}}, "at": str("The sample's timestamp.")}},
			},
		},
		"MyMeshDays7": {
			Type:        "object",
			Description: "Seven rolling 24-hour days ending at generatedAt; the last one is activity24h's window, with the same coverage. An incomplete day is not covered by the in-memory history: its count is a lower bound, never a quiet day.",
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
				"directCount":      count("Observers that received the node's own transmission."),
				"relayCount":       count("Observers that saw only other evidence."),
				"directReceptions": count("Direct receptions summed over every direct observer (not only top)."),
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
				"stale": boolean(""), "height": boolean("An approved owner antenna height."), "hardware": boolean(""),
				"antenna": boolean("An antenna type is given (#1303 M5)."), "power": boolean("At least one power source is named."),
				"powerSolar": boolean("The power sources include solar (#1303 M5)."), "powerBattery": boolean("The power sources include battery (#1303 M5)."),
				"batteryWh": boolean(""), "solarW": boolean(""), "photo": boolean("An approved photo is shown."), "publicContact": boolean(""),
			},
		},
	}
}
