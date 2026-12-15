package main

// #1038 M1 — the daily network snapshot. After each UTC day closes the
// ingestor writes network_daily: per day, scope (every node, a DAGI region,
// a DAGI kommune), role and foreign flag, how many identities were heard
// that day (active) and how many were heard for the first time (new_heard).
// The server only reads it (GET /api/analytics/growth). The plan and the
// owner decisions are in #1038.
//
// What counts (owner decision 1: "active" is heard at all, last_heard
// semantics):
//   - a node is heard on day D when an observation of D carries its own
//     ADVERT (transmissions.from_pubkey, set for adverts only), or names it
//     as a relay hop: a flood path of a hop-bearing payload (hopsTransmitted,
//     the rule of the relay last_seen touch) whose hop prefix resolves to
//     exactly one relay (resolvePath, unique prefixes only, #897). That is
//     the server's LastHeard: own advert or unambiguous relay evidence;
//   - an observer is heard on D when it reported an observation of D;
//   - a node's role, position and foreign flag are its nodes row's, or its
//     inactive_nodes row's when it has aged out of nodes, so a node heard on
//     a backfilled day still counts after it went silent;
//   - new_heard is the identities whose first_seen falls on D, the earliest
//     of the nodes and the inactive_nodes rows: a node that returns after
//     being pruned gets a fresh nodes.first_seen, and only the older row
//     says when it was first heard (the New Nodes rule, #1166). Observers
//     by observers.first_seen;
//   - region and area are the DAGI region and kommune of the node's position
//     (internal/dagi, the lookup the server's DAGI filter uses): the nodes
//     row's, else the inactive_nodes row's (netgrowth.Node). An observer
//     is placed by its node row, as the server places observers. Unplaced
//     identities count only in scope all;
//   - foreign is where the node is (dagi.IsForeign, the rule of the map
//     time machine, #1038 M5): a position in no Danish kommune and more than
//     dagi.DanishCoastKm (0.5 km) from one. foreign_advert (#730), the ingest
//     flag set when an advert fell outside the geofilter, which older and
//     in-filter foreign nodes never carry, decides only for a node without a
//     real position, or when DAGI does not load;
//   - hidden identities (nodeBlacklist, observerBlacklist, hiddenNamePrefixes
//     over the node, inactive and observer names: ownertrend.Visibility, the
//     owner snapshot's rule) are in no count, and so are roles other than
//     repeater, companion, room, sensor and observer.
//
// When: at start-up and then hourly, every UTC day that has closed, lies
// fully inside the packet retention (retention.packetDays; without one, from
// the oldest observation, at most networkDailyMaxDays back) and has no
// network_daily_days row is computed from the retained packets and written.
// On the first run that is the backfill; after it, it is the day that just
// closed. A day computed later than the day after it closed (the backfill,
// or a day the ingestor was down for) is marked backfilled, since its
// directory (names, roles, positions, the prefix index) is today's, not that
// day's. A day without any observation is left unwritten: no data, rather
// than a day of zeros. The process remembers such a day
// (Store.networkDailyEmpty) and does not scan it again on later hourly runs;
// a restart scans it once more. The pause between days follows only a
// written day, so a run over many empty days does not sleep through them.
//
// Cost (TestNetworkDailyBenchmark1038 measures it): the node directory is
// read once per run (nodes, inactive_nodes, observers; bounded) and every
// node with a position is located once. A day reads its observations in
// 24 hourly range scans over idx_observations_timestamp, on the shared
// connection without writerMu, and resolves each distinct path once. The
// write is one WriterTx per day: a range delete of the day and about 1-2K
// small inserts, so the write lock is held for milliseconds; the backfill
// pauses between days.
//
// Config for the customizer later (AGENTS.md rule 8): none yet; the
// backfill cap (networkDailyMaxDays) and the pause are constants.

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/netgrowth"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dagi"
)

const networkDailyComponent = "network-daily"

// networkDailyMaxDays bounds how far back a run computes days when packet
// retention is off.
const networkDailyMaxDays = 400

// networkDailyMaxRows bounds each read of the identity directory.
const networkDailyMaxRows = 500000

// networkDailyPause is the pause between two days of one run, so a backfill
// leaves the shared connection to ingest. A variable for tests.
var networkDailyPause = 200 * time.Millisecond

// networkDailyConfig is what the snapshot needs from config.json.
type networkDailyConfig struct {
	vis        ownertrend.Visibility
	packetDays int
	places     *dagi.Places // nil: scope all only
}

// newNetworkDailyConfig reads it from the ingestor's config. A DAGI asset
// that does not load leaves the regions and areas out and is logged.
func newNetworkDailyConfig(cfg *Config) networkDailyConfig {
	nc := networkDailyConfig{
		vis:        ownertrend.NewVisibility(cfg.NodeBlacklist, cfg.ObserverBlacklist, cfg.HiddenNamePrefixes),
		packetDays: cfg.PacketDaysOrZero(),
	}
	if p, err := dagi.DefaultPlaces(); err != nil {
		log.Printf("[%s] DAGI places do not load, regions and areas are left out: %v", networkDailyComponent, err)
	} else {
		nc.places = p
	}
	return nc
}

// ndIdentity is one visible identity the snapshot counts.
type ndIdentity struct {
	role            string // one of netgrowth.Roles
	foreign         bool
	kommune, region string // DAGI codes; empty when unplaced
	firstDay        int64  // UTC midnight (ms) of its first_seen; netgrowth.NoDay when unknown
}

// ndDirectory is the visible identities of one run.
type ndDirectory struct {
	nodes     map[string]*ndIdentity // lower-case pubkey → node with a counted role
	observers map[int64]*ndIdentity  // observers.rowid → observer
}

// loadNetworkDirectory reads nodes, inactive_nodes and observers once and
// keeps the visible identities with a counted role.
func (s *Store) loadNetworkDirectory(ctx context.Context, nc networkDailyConfig) (*ndDirectory, error) {
	raw := netgrowth.Directory{}
	for _, t := range []struct {
		table   string
		current bool
	}{{"inactive_nodes", false}, {"nodes", true}} {
		rows, err := s.db.QueryContext(ctx, `SELECT lower(public_key), COALESCE(name, ''), COALESCE(role, ''), lat, lon,
			COALESCE(first_seen, ''), COALESCE(foreign_advert, 0) != 0 FROM `+t.table+` LIMIT ?`, networkDailyMaxRows)
		if err != nil {
			return nil, fmt.Errorf("network daily %s: %w", t.table, err)
		}
		for rows.Next() {
			r := netgrowth.Row{Current: t.current}
			var lat, lon sql.NullFloat64
			if err := rows.Scan(&r.Key, &r.Name, &r.Role, &lat, &lon, &r.FirstSeen, &r.Foreign); err != nil {
				rows.Close()
				return nil, err
			}
			r.Lat, r.Lon, r.HasPos = lat.Float64, lon.Float64, lat.Valid && lon.Valid
			raw.Add(r)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}

	type rawObserver struct {
		rowid     int64
		key, name string
		first     int64
	}
	var observers []rawObserver
	observerNames := map[string][]string{}
	rows, err := s.db.QueryContext(ctx, `SELECT rowid, lower(trim(id)), COALESCE(name, ''), COALESCE(first_seen, '') FROM observers LIMIT ?`, networkDailyMaxRows)
	if err != nil {
		return nil, fmt.Errorf("network daily observers: %w", err)
	}
	for rows.Next() {
		var o rawObserver
		var first string
		if err := rows.Scan(&o.rowid, &o.key, &o.name, &first); err != nil {
			rows.Close()
			return nil, err
		}
		o.first = netgrowth.NoDay
		if ms, ok := ownertrend.ParseSeen(first); ok {
			o.first = ownertrend.DayStart(ms)
		}
		observers = append(observers, o)
		if o.name != "" {
			observerNames[o.key] = append(observerNames[o.key], o.name)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// hidden applies the visibility rule to key with every name that can
	// hide it: its node names (netgrowth.Node.Names) and its observers'.
	hidden := func(key string, n *netgrowth.Node) bool {
		names := observerNames[key]
		if n != nil {
			names = append(append([]string(nil), names...), n.Names()...)
		}
		return nc.vis.Hidden(key, names...)
	}
	place := func(n *netgrowth.Node) (string, string) {
		if nc.places == nil || n == nil || !n.HasPos {
			return "", ""
		}
		p, ok := nc.places.Locate(n.Lat, n.Lon)
		if !ok {
			return "", ""
		}
		return p.Kommune, p.Region
	}

	var isForeign func(lat, lon float64) (bool, bool)
	if nc.places != nil {
		isForeign = nc.places.IsForeign
	}
	dir := &ndDirectory{nodes: make(map[string]*ndIdentity, len(raw)), observers: make(map[int64]*ndIdentity, len(observers))}
	for pk, n := range raw {
		if n.Role == "" || hidden(pk, n) {
			continue
		}
		id := &ndIdentity{role: n.Role, foreign: n.ForeignBy(isForeign), firstDay: n.FirstDay}
		id.kommune, id.region = place(n)
		dir.nodes[pk] = id
	}
	for _, o := range observers {
		n := raw[o.key]
		if hidden(o.key, n) {
			continue
		}
		id := &ndIdentity{role: "observer", firstDay: o.first}
		if n != nil {
			id.foreign = n.ForeignBy(isForeign)
			id.kommune, id.region = place(n)
		}
		dir.observers[o.rowid] = id
	}
	return dir, nil
}

// ndHeard is what one day's observations say.
type ndHeard struct {
	nodes        map[string]struct{} // lower-case pubkeys heard
	observers    map[int64]struct{}  // observers.rowid that reported
	observations int
	maxRead      time.Duration // longest hourly read (it holds the shared connection)
}

// scanNetworkDay reads the observations of the day starting at dayStart
// (UTC midnight, ms) in hourly range scans and collects who was heard.
func (s *Store) scanNetworkDay(ctx context.Context, dayStart int64, idx prefixIndex) (ndHeard, error) {
	h := ndHeard{nodes: map[string]struct{}{}, observers: map[int64]struct{}{}}
	paths := map[string]struct{}{} // flood paths already resolved this day
	first := dayStart / 1000
	for hour := int64(0); hour < 24; hour++ {
		if err := ctx.Err(); err != nil {
			return h, err
		}
		readStart := time.Now()
		rows, err := s.db.QueryContext(ctx, `SELECT o.observer_idx, COALESCE(o.path_json, ''), COALESCE(substr(o.raw_hex, 1, 2), ''),
				COALESCE(t.route_type, -1), t.route_mask, COALESCE(t.payload_type, -1), COALESCE(t.from_pubkey, '')
			FROM observations o JOIN transmissions t ON t.id = o.transmission_id
			WHERE o.timestamp >= ? AND o.timestamp < ?`, first+hour*3600, first+(hour+1)*3600)
		if err != nil {
			return h, fmt.Errorf("network daily observations: %w", err)
		}
		for rows.Next() {
			var observer sql.NullInt64
			var pathJSON, header, from string
			var txRoute, payloadType int
			var mask sql.NullInt64
			if err := rows.Scan(&observer, &pathJSON, &header, &txRoute, &mask, &payloadType, &from); err != nil {
				rows.Close()
				return h, err
			}
			h.observations++
			if observer.Valid {
				h.observers[observer.Int64] = struct{}{}
			}
			if payloadType == payloadADVERT && from != "" {
				h.nodes[strings.ToLower(from)] = struct{}{}
			}
			if pathJSON == "" || pathJSON == "[]" || !hopsTransmitted(payloadType, observationRouteType(header, txRoute, mask)) {
				continue
			}
			if _, done := paths[pathJSON]; done {
				continue
			}
			paths[pathJSON] = struct{}{}
			for _, pk := range resolvedPubkeys(resolvePath(parsePathArray(pathJSON), idx)) {
				h.nodes[pk] = struct{}{}
			}
		}
		rows.Close()
		h.maxRead = max(h.maxRead, time.Since(readStart))
		if err := rows.Err(); err != nil {
			return h, err
		}
	}
	return h, nil
}

// ndKey is one network_daily row's key within a day.
type ndKey struct {
	kind, id, role string
	foreign        bool
}

// ndCounts is one row's counts.
type ndCounts struct{ active, newHeard int }

// countNetworkDay turns a day's heard sets and the directory into rows.
func countNetworkDay(dir *ndDirectory, heard ndHeard, dayStart int64) map[ndKey]*ndCounts {
	out := map[ndKey]*ndCounts{}
	add := func(id *ndIdentity, active bool) {
		for _, k := range []ndKey{
			{netgrowth.ScopeAll, "", id.role, id.foreign},
			{netgrowth.ScopeRegion, id.region, id.role, id.foreign},
			{netgrowth.ScopeArea, id.kommune, id.role, id.foreign},
		} {
			if k.kind != netgrowth.ScopeAll && k.id == "" {
				continue
			}
			c := out[k]
			if c == nil {
				c = &ndCounts{}
				out[k] = c
			}
			if active {
				c.active++
			} else {
				c.newHeard++
			}
		}
	}
	for pk := range heard.nodes {
		if id := dir.nodes[pk]; id != nil {
			add(id, true)
		}
	}
	for rowid := range heard.observers {
		if id := dir.observers[rowid]; id != nil {
			add(id, true)
		}
	}
	for _, id := range dir.nodes {
		if id.firstDay == dayStart {
			add(id, false)
		}
	}
	for _, id := range dir.observers {
		if id.firstDay == dayStart {
			add(id, false)
		}
	}
	return out
}

// writeNetworkDay replaces the rows of day and records the day, in one
// transaction, and returns how long it held the writer.
func (s *Store) writeNetworkDay(day string, rows map[ndKey]*ndCounts, takenAt int64, backfilled bool) (time.Duration, error) {
	var start time.Time
	err := s.WriterTx(networkDailyComponent, func(tx *sql.Tx) error {
		start = time.Now()
		if _, err := tx.Exec(`DELETE FROM network_daily WHERE day = ?`, day); err != nil {
			return err
		}
		stmt, err := tx.Prepare(`INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign, active, new_heard) VALUES (?, ?, ?, ?, ?, ?, ?)`)
		if err != nil {
			return err
		}
		defer stmt.Close()
		for k, c := range rows {
			if _, err := stmt.Exec(day, k.kind, k.id, k.role, k.foreign, c.active, c.newHeard); err != nil {
				return err
			}
		}
		_, err = tx.Exec(`INSERT INTO network_daily_days (day, taken_at, backfilled) VALUES (?, ?, ?)
			ON CONFLICT(day) DO UPDATE SET taken_at = excluded.taken_at, backfilled = excluded.backfilled`, day, takenAt, backfilled)
		return err
	})
	return time.Since(start), err
}

// NetworkDailyResult reports one run.
type NetworkDailyResult struct {
	Days       int           // days written
	Backfilled int           // of them, marked backfilled
	Empty      int           // days without an observation, left unwritten
	KnownEmpty int           // days an earlier run of this process found empty, not scanned
	Rows       int           // rows written
	MaxHold    time.Duration // longest write transaction
	MaxRead    time.Duration // longest hourly observation read
}

// networkDailyWindow is the oldest day a run at nowMs considers (UTC
// midnight, ms), and false when there is nothing to consider.
func (s *Store) networkDailyWindow(ctx context.Context, nowMs int64, nc networkDailyConfig) (int64, bool, error) {
	yesterday := ownertrend.DayStart(nowMs) - ownertrend.DayMs
	oldest := yesterday - (networkDailyMaxDays-1)*ownertrend.DayMs
	if nc.packetDays > 0 {
		// The first day the retention has not cut into.
		oldest = max(oldest, ownertrend.DayStart(nowMs-int64(nc.packetDays)*ownertrend.DayMs)+ownertrend.DayMs)
	} else {
		var minTs sql.NullInt64
		if err := s.db.QueryRowContext(ctx, `SELECT MIN(timestamp) FROM observations`).Scan(&minTs); err != nil {
			return 0, false, err
		}
		if !minTs.Valid {
			return 0, false, nil
		}
		oldest = max(oldest, ownertrend.DayStart(minTs.Int64*1000))
	}
	return oldest, oldest <= yesterday, nil
}

// RunNetworkDaily writes every closed day of the window that has no
// network_daily_days row, the newest first.
func (s *Store) RunNetworkDaily(ctx context.Context, now time.Time, nc networkDailyConfig) (NetworkDailyResult, error) {
	var res NetworkDailyResult
	nowMs := now.UnixMilli()
	yesterday := ownertrend.DayStart(nowMs) - ownertrend.DayMs
	oldest, ok, err := s.networkDailyWindow(ctx, nowMs, nc)
	if err != nil || !ok {
		return res, err
	}
	done := map[string]bool{}
	rows, err := s.db.QueryContext(ctx, `SELECT day FROM network_daily_days WHERE day >= ?`, ownertrend.DayKey(oldest))
	if err != nil {
		return res, fmt.Errorf("network daily days: %w", err)
	}
	for rows.Next() {
		var d string
		if err := rows.Scan(&d); err != nil {
			rows.Close()
			return res, err
		}
		done[d] = true
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return res, err
	}
	empty := s.networkDailyEmptyDays(ownertrend.DayKey(oldest))
	var todo []int64
	for d := yesterday; d >= oldest; d -= ownertrend.DayMs {
		key := ownertrend.DayKey(d)
		if done[key] {
			continue
		}
		if _, known := empty[key]; known {
			res.KnownEmpty++
			continue
		}
		todo = append(todo, d)
	}
	if len(todo) == 0 {
		return res, nil
	}

	dir, err := s.loadNetworkDirectory(ctx, nc)
	if err != nil {
		return res, err
	}
	idx := s.prefixIdx.load()
	if idx == nil {
		if idx, err = buildPrefixIndex(s.db); err != nil {
			return res, fmt.Errorf("network daily prefix index: %w", err)
		}
	}
	wrote := false
	for _, d := range todo {
		if wrote {
			// The last day held the writer: leave the connection to ingest.
			select {
			case <-ctx.Done():
				return res, ctx.Err()
			case <-time.After(networkDailyPause):
			}
		}
		wrote = false
		heard, err := s.scanNetworkDay(ctx, d, idx)
		if err != nil {
			return res, err
		}
		res.MaxRead = max(res.MaxRead, heard.maxRead)
		if heard.observations == 0 {
			res.Empty++
			s.markNetworkDailyEmpty(ownertrend.DayKey(d))
			continue
		}
		counts := countNetworkDay(dir, heard, d)
		backfilled := d < yesterday
		hold, err := s.writeNetworkDay(ownertrend.DayKey(d), counts, now.UnixMilli(), backfilled)
		if err != nil {
			return res, fmt.Errorf("network daily write %s: %w", ownertrend.DayKey(d), err)
		}
		wrote = true
		res.Days++
		res.Rows += len(counts)
		if backfilled {
			res.Backfilled++
		}
		res.MaxHold = max(res.MaxHold, hold)
	}
	return res, nil
}

// networkDailyEmptyDays drops the remembered empty days before oldest (a
// day key), so the set never outgrows the window, and returns a copy of the
// rest.
func (s *Store) networkDailyEmptyDays(oldest string) map[string]struct{} {
	s.networkDailyEmptyMu.Lock()
	defer s.networkDailyEmptyMu.Unlock()
	out := make(map[string]struct{}, len(s.networkDailyEmpty))
	for d := range s.networkDailyEmpty {
		if d < oldest {
			delete(s.networkDailyEmpty, d)
			continue
		}
		out[d] = struct{}{}
	}
	return out
}

// markNetworkDailyEmpty remembers a closed day without observations.
func (s *Store) markNetworkDailyEmpty(day string) {
	s.networkDailyEmptyMu.Lock()
	defer s.networkDailyEmptyMu.Unlock()
	if s.networkDailyEmpty == nil {
		s.networkDailyEmpty = map[string]struct{}{}
	}
	s.networkDailyEmpty[day] = struct{}{}
}

// StartNetworkDaily runs the snapshot once after after is closed (the
// startup retention pass), then every interval. The returned stop function
// cancels a run in progress and waits for it.
func (s *Store) StartNetworkDaily(nc networkDailyConfig, interval time.Duration, after <-chan struct{}) func() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[%s] panic recovered: %v", networkDailyComponent, r)
			}
		}()
		select {
		case <-ctx.Done():
			return
		case <-after:
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			start := time.Now()
			res, err := s.RunNetworkDaily(ctx, start, nc)
			if err != nil && ctx.Err() == nil {
				log.Printf("[%s] error: %v", networkDailyComponent, err)
			} else if res.Days > 0 {
				log.Printf("[%s] %d day(s) written (%d backfilled, %d rows), %d without observations, max write hold %s, max read %s, in %s",
					networkDailyComponent, res.Days, res.Backfilled, res.Rows, res.Empty, res.MaxHold.Round(time.Microsecond),
					res.MaxRead.Round(time.Microsecond), time.Since(start).Round(time.Millisecond))
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}
