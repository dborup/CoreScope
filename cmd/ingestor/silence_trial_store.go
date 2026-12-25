package main

// #1389 M1 — the hidden trial log of likely power cuts: the runner and the
// database. The detector itself is silence_trial.go.
//
// Tables (created only when silenceGroups.enabled is on, all IF NOT EXISTS,
// so the change is additive and an existing database keeps every row):
//   - silence_groups: one row per entry (a group, or a network-wide trip):
//     when it opened, since when its members were silent, when and why it
//     ended, the counts, and the admin's verdict (real-cut, false-alarm or
//     empty for not scored);
//   - silence_group_nodes: per entry its silent members and the sensors
//     still heard nearby, with name, position, last heard and normal gap;
//   - silence_group_node_observers: per silent member the observers that
//     last heard it, and when (at most silenceHeardByMax; review F4, for
//     M2 to tell an observer outage from a cut);
//   - silence_trial_status: one row, what the detector saw in its last tick
//     and the settings it ran with.
//
// The server reads them for an admin only (GET /api/admin/silence-groups)
// and queues verdicts as command files (silencetrial.QueueDir), which this
// runner applies; the server never writes the database (#1283).
//
// Retention: entries that ended more than retentionDays ago are deleted with
// their nodes, at start (also when the trial is off again, so a finished
// trial does not stay forever) and hourly; at most silenceMaxEntries are
// kept. An entry still open at start belongs to the previous process and is
// ended as "restart".
//
// Cost: one indexed delta read and, only when something opened or ended or
// the status changed, one small WriterTx per minute; the write lock is held
// for well under a millisecond.

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

// silenceTrialComponent names the trial's writes and log lines. Its
// writer-lock timings are never published (unlistedWriterComponents).
const silenceTrialComponent = silencetrial.WriterComponent

const (
	// silenceTickInterval is the runner's cadence. last_seen moves in
	// 5-min steps and the shortest silence that counts is minutes long.
	silenceTickInterval = time.Minute
	// silenceDeltaOverlap: each delta read goes this far back before the
	// previous one, so a row ingested late (a buffered broker, a busy
	// writer) is still seen. Rows read twice are harmless.
	silenceDeltaOverlap = 10 * time.Minute
	// silencePruneEvery is how often old entries are pruned.
	silencePruneEvery = time.Hour
	// silenceQueueResultTTL and silenceQueueMaxResults bound the verdict
	// queue's result files.
	silenceQueueResultTTL  = time.Hour
	silenceQueueMaxResults = 1024
	// silenceMaxRows bounds one node read.
	silenceMaxRows = 500000
)

// silenceMaxEntries caps the log whatever the retention. A var for tests.
var silenceMaxEntries = 10000

const silenceTrialSchema = `
CREATE TABLE IF NOT EXISTS silence_groups (
	id          INTEGER PRIMARY KEY AUTOINCREMENT,
	kind        TEXT    NOT NULL,
	state       TEXT    NOT NULL,
	opened_at   INTEGER NOT NULL,
	since       INTEGER NOT NULL,
	ended_at    INTEGER,
	end_reason  TEXT,
	repeaters   INTEGER NOT NULL,
	sites       INTEGER NOT NULL DEFAULT 0,
	still_heard INTEGER NOT NULL DEFAULT 0,
	spread_sec  INTEGER NOT NULL DEFAULT 0,
	verdict     TEXT    NOT NULL DEFAULT '',
	verdict_at  INTEGER,
	explanation TEXT
);
CREATE INDEX IF NOT EXISTS idx_silence_groups_opened_at ON silence_groups(opened_at);
CREATE TABLE IF NOT EXISTS silence_group_nodes (
	group_id       INTEGER NOT NULL,
	kind           TEXT    NOT NULL,
	public_key     TEXT    NOT NULL,
	name           TEXT    NOT NULL DEFAULT '',
	lat            REAL    NOT NULL,
	lon            REAL    NOT NULL,
	last_heard     INTEGER NOT NULL,
	normal_gap_sec INTEGER NOT NULL,
	PRIMARY KEY (group_id, public_key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS silence_group_node_observers (
	group_id    INTEGER NOT NULL,
	public_key  TEXT    NOT NULL,
	observer_id TEXT    NOT NULL,
	last_heard  INTEGER NOT NULL,
	PRIMARY KEY (group_id, public_key, observer_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS silence_trial_status (
	id           INTEGER PRIMARY KEY CHECK (id = 1),
	started_at   INTEGER NOT NULL,
	updated_at   INTEGER NOT NULL,
	sensors      INTEGER NOT NULL,
	overdue      INTEGER NOT NULL,
	network_wide INTEGER NOT NULL,
	warming_up   INTEGER NOT NULL,
	settings     TEXT    NOT NULL
);`

// silenceNodeKind values of silence_group_nodes.kind.
const (
	silenceNodeSilent = "silent"
	silenceNodeHeard  = "heard"
)

// silenceTrialRunner drives the detector once a minute.
type silenceTrialRunner struct {
	store    *Store
	set      silencetrial.Settings
	vis      ownertrend.Visibility
	queue    *channelregistry.Queue
	now      func() time.Time
	det      *silenceDetector
	started  time.Time
	settings string // set as JSON, for the status row

	// pendingOpen and pendingEnd are a failed write's entries, retried
	// with the next tick's (at most silenceMaxPending each).
	pendingOpen []*silenceEntry
	pendingEnd  []silenceEnd

	seeded     bool
	lastRead   time.Time
	lastPrune  time.Time
	lastStatus silenceStatus
	wroteOnce  bool
}

func newSilenceTrialRunner(store *Store, set silencetrial.Settings, vis ownertrend.Visibility) *silenceTrialRunner {
	b, _ := json.Marshal(set)
	return &silenceTrialRunner{store: store, set: set, vis: vis, now: time.Now, settings: string(b),
		queue: channelregistry.NewQueue(silencetrial.QueueDir(store.path))}
}

// Init creates the tables, ends the entries the previous process left open
// and prunes. The detector starts warming up now.
func (r *silenceTrialRunner) Init(ctx context.Context) error {
	now := r.now()
	r.started = now
	r.det = newSilenceDetector(r.set, r.vis, now)
	r.det.heardBy = r.store.enableSilenceHeardBy().lookup
	r.seeded, r.wroteOnce = false, false
	err := r.store.WriterTx(silenceTrialComponent, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, silenceTrialSchema); err != nil {
			return err
		}
		if err := addSilenceExplanationColumn(ctx, tx); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `UPDATE silence_groups SET state = ?, ended_at = ?, end_reason = ? WHERE state = ?`,
			silencetrial.StateEnded, now.UnixMilli(), silencetrial.EndRestart, silencetrial.StateOpen)
		return err
	})
	if err != nil {
		return fmt.Errorf("silence trial schema: %w", err)
	}
	return r.prune(ctx)
}

// addSilenceExplanationColumn gives a log an M1 build created the M2
// column; its rows keep NULL, "not checked". Additive.
func addSilenceExplanationColumn(ctx context.Context, tx *sql.Tx) error {
	var n int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM pragma_table_info('silence_groups') WHERE name = 'explanation'`).Scan(&n); err != nil {
		return err
	}
	if n > 0 {
		return nil
	}
	_, err := tx.ExecContext(ctx, `ALTER TABLE silence_groups ADD COLUMN explanation TEXT`)
	return err
}

// RunOnce is one tick: verdicts, the delta, the detector, the write.
func (r *silenceTrialRunner) RunOnce(ctx context.Context) {
	r.drainVerdicts(ctx)
	now := r.now()
	since := r.lastRead.Add(-silenceDeltaOverlap)
	rows, err := readSilenceNodes(ctx, r.store.db, since, !r.seeded)
	if err != nil {
		log.Printf("[%s] node read failed: %v", silenceTrialComponent, err)
		return
	}
	r.seeded, r.lastRead = true, now
	res := r.det.tick(rows, now)
	r.explain(ctx, r.unexplained(res.Opened), now)
	if err := r.write(ctx, res, now); err != nil {
		log.Printf("[%s] write failed: %v", silenceTrialComponent, err)
	}
	for _, e := range res.Opened {
		log.Printf("[%s] %s entry %d opened: %d repeaters at %d sites, %d still heard", silenceTrialComponent, e.Kind, e.ID, e.Repeaters, e.Sites, e.StillHeard)
	}
	if now.Sub(r.lastPrune) >= silencePruneEvery {
		if err := r.prune(ctx); err != nil {
			log.Printf("[%s] prune failed: %v", silenceTrialComponent, err)
		}
	}
}

// explain works out the explanation of each entry opened at now (M2,
// silence_explain.go). The observers are read once, and only when a group
// opened. When they cannot be read the groups keep none (NULL, not
// checked) and are still logged.
func (r *silenceTrialRunner) explain(ctx context.Context, opened []*silenceEntry, now time.Time) {
	var obs map[string]silenceObserverState
	read, failed := false, false
	for _, e := range opened {
		if e.Kind == silencetrial.KindGroup && !read {
			read = true
			var err error
			if obs, err = readSilenceObservers(ctx, r.store.db); err != nil {
				log.Printf("[%s] observer read failed, entries logged unexplained: %v", silenceTrialComponent, err)
				failed = true
			}
		}
		if e.Kind == silencetrial.KindGroup && failed {
			continue
		}
		x := explainSilenceEntry(e, obs, r.set, now)
		e.Explanation = &x
	}
}

// unexplained is the entries of this tick and those a failed write left
// without an explanation (their observers could not be read then either;
// review F3), which are explained again before they are retried.
func (r *silenceTrialRunner) unexplained(opened []*silenceEntry) []*silenceEntry {
	var out []*silenceEntry
	for _, e := range r.pendingOpen {
		if e.Explanation == nil {
			out = append(out, e)
		}
	}
	return append(out, opened...)
}

// write stores one tick, with any entries an earlier failed write left, in
// one transaction. Entry ids are set only after the commit; a failed write
// keeps its entries for the next tick.
func (r *silenceTrialRunner) write(ctx context.Context, res silenceTick, now time.Time) error {
	opens := append(append([]*silenceEntry(nil), r.pendingOpen...), res.Opened...)
	ends := append(append([]silenceEnd(nil), r.pendingEnd...), res.Ended...)
	statusChanged := !r.wroteOnce || res.Status != r.lastStatus
	if len(opens) == 0 && len(ends) == 0 && !statusChanged {
		return nil
	}
	ids := make(map[*silenceEntry]int64, len(opens))
	err := r.store.WriterTx(silenceTrialComponent, func(tx *sql.Tx) error {
		for _, e := range opens {
			var explanation any // NULL: not checked
			if e.Explanation != nil {
				b, err := json.Marshal(e.Explanation)
				if err != nil {
					return err
				}
				explanation = string(b)
			}
			out, err := tx.ExecContext(ctx, `INSERT INTO silence_groups (kind, state, opened_at, since, repeaters, sites, still_heard, spread_sec, explanation)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, e.Kind, silencetrial.StateOpen, e.OpenedAt.UnixMilli(), e.Since.UnixMilli(),
				e.Repeaters, e.Sites, e.StillHeard, e.SpreadSec, explanation)
			if err != nil {
				return err
			}
			id, err := out.LastInsertId()
			if err != nil {
				return err
			}
			ids[e] = id
			for _, set := range []struct {
				kind  string
				nodes []silenceEntryNode
			}{{silenceNodeSilent, e.Members}, {silenceNodeHeard, e.Heard}} {
				for _, n := range set.nodes {
					if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO silence_group_nodes (group_id, kind, public_key, name, lat, lon, last_heard, normal_gap_sec)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, id, set.kind, n.PubKey, n.Name, n.Lat, n.Lon, n.LastHeard.UnixMilli(), n.NormalGapSec); err != nil {
						return err
					}
					for _, o := range n.HeardBy {
						if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO silence_group_node_observers (group_id, public_key, observer_id, last_heard)
							VALUES (?, ?, ?, ?)`, id, n.PubKey, o.Observer, o.At); err != nil {
							return err
						}
					}
				}
			}
		}
		for _, end := range ends {
			id := end.Entry.ID
			if id == 0 {
				id = ids[end.Entry]
			}
			if id == 0 { // never opened in the database (cannot happen: its open is pending)
				continue
			}
			if _, err := tx.ExecContext(ctx, `UPDATE silence_groups SET state = ?, ended_at = ?, end_reason = ? WHERE id = ? AND state = ?`,
				silencetrial.StateEnded, end.At.UnixMilli(), end.Reason, id, silencetrial.StateOpen); err != nil {
				return err
			}
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO silence_trial_status (id, started_at, updated_at, sensors, overdue, network_wide, warming_up, settings)
			VALUES (1, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET started_at = excluded.started_at, updated_at = excluded.updated_at, sensors = excluded.sensors,
				overdue = excluded.overdue, network_wide = excluded.network_wide, warming_up = excluded.warming_up, settings = excluded.settings`,
			r.started.UnixMilli(), now.UnixMilli(), res.Status.Sensors, res.Status.Overdue,
			boolInt(res.Status.NetworkWide), boolInt(res.Status.WarmingUp), r.settings)
		return err
	})
	if err != nil {
		r.pendingOpen, r.pendingEnd = silenceCap(opens), silenceCapEnds(ends)
		return err
	}
	for e, id := range ids {
		e.ID = id
	}
	r.pendingOpen, r.pendingEnd = nil, nil
	r.lastStatus, r.wroteOnce = res.Status, true
	return nil
}

// silenceMaxPending bounds the entries kept for a retry while the database
// refuses writes; the oldest are dropped first.
const silenceMaxPending = 1000

func silenceCap(es []*silenceEntry) []*silenceEntry {
	if len(es) > silenceMaxPending {
		log.Printf("[%s] dropping %d unwritten entries", silenceTrialComponent, len(es)-silenceMaxPending)
		es = es[len(es)-silenceMaxPending:]
	}
	return es
}

func silenceCapEnds(es []silenceEnd) []silenceEnd {
	if len(es) > silenceMaxPending {
		es = es[len(es)-silenceMaxPending:]
	}
	return es
}

// prune deletes the entries that ended before the retention and keeps at
// most silenceMaxEntries. Open entries are never deleted.
func (r *silenceTrialRunner) prune(ctx context.Context) error {
	now := r.now()
	r.lastPrune = now
	return pruneSilenceTrial(ctx, r.store, r.set.RetentionDays, now, true)
}

// pruneSilenceTrial deletes the old entries with their nodes and, when the
// table exists (a log written before review F4 has none), their observers.
func pruneSilenceTrial(ctx context.Context, s *Store, retentionDays int, now time.Time, observers bool) error {
	cutoff := now.AddDate(0, 0, -retentionDays).UnixMilli()
	return s.WriterTx(silenceTrialComponent, func(tx *sql.Tx) error {
		old := `SELECT id FROM silence_groups WHERE state = 'ended' AND opened_at < ?
			UNION SELECT id FROM silence_groups WHERE state = 'ended' AND id NOT IN (
				SELECT id FROM silence_groups ORDER BY opened_at DESC, id DESC LIMIT ?)`
		if observers {
			if _, err := tx.ExecContext(ctx, `DELETE FROM silence_group_node_observers WHERE group_id IN (`+old+`)`, cutoff, silenceMaxEntries); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM silence_group_nodes WHERE group_id IN (`+old+`)`, cutoff, silenceMaxEntries); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM silence_groups WHERE id IN (`+old+`)`, cutoff, silenceMaxEntries)
		return err
	})
}

// pruneSilenceTrialAtStart applies the retention to a log left by an earlier
// trial when the trial is off now. It creates nothing.
func pruneSilenceTrialAtStart(ctx context.Context, s *Store, set silencetrial.Settings, now time.Time) error {
	var n, obs int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(name = 'silence_group_node_observers'), 0) FROM sqlite_master
		WHERE type = 'table' AND name IN ('silence_groups', 'silence_group_nodes', 'silence_group_node_observers')`).Scan(&n, &obs); err != nil {
		return err
	}
	if n-obs < 2 {
		return nil
	}
	return pruneSilenceTrial(ctx, s, set.RetentionDays, now, obs == 1)
}

// drainVerdicts applies the verdict commands the server queued, oldest
// first, so a later verdict on the same entry wins.
func (r *silenceTrialRunner) drainVerdicts(ctx context.Context) {
	cmds, err := r.queue.PendingValues()
	if err != nil {
		log.Printf("[%s] verdict queue read failed: %v", silenceTrialComponent, err)
		return
	}
	for _, rc := range cmds {
		if rc.Err != nil {
			_ = r.queue.Discard(rc.Path)
			continue
		}
		now := r.now()
		res := silencetrial.VerdictResult{RequestID: rc.RequestID, Status: "applied", CompletedAt: now.UnixMilli()}
		var cmd silencetrial.VerdictCommand
		if err := json.Unmarshal(rc.Data, &cmd); err != nil || cmd.Validate() != nil || cmd.RequestID != rc.RequestID {
			res.Status, res.Error = "error", "invalid verdict"
		} else if n, err := r.applyVerdict(ctx, cmd, now); err != nil {
			log.Printf("[%s] verdict failed: %v", silenceTrialComponent, err)
			res.Status, res.Error = "error", "could not save verdict"
		} else if n == 0 {
			res.Status, res.Error = "error", "unknown entry"
		}
		if err := r.queue.CompleteValue(rc.RequestID, res); err != nil {
			log.Printf("[%s] verdict result failed: %v", silenceTrialComponent, err)
		}
	}
	if _, err := r.queue.Prune(r.now(), silenceQueueResultTTL, silenceQueueMaxResults); err != nil {
		log.Printf("[%s] verdict queue prune failed: %v", silenceTrialComponent, err)
	}
}

func (r *silenceTrialRunner) applyVerdict(ctx context.Context, cmd silencetrial.VerdictCommand, now time.Time) (int64, error) {
	var n int64
	err := r.store.WriterTx(silenceTrialComponent, func(tx *sql.Tx) error {
		var at any = now.UnixMilli()
		if cmd.Verdict == silencetrial.VerdictNone {
			at = nil
		}
		out, err := tx.ExecContext(ctx, `UPDATE silence_groups SET verdict = ?, verdict_at = ? WHERE id = ?`, cmd.Verdict, at, cmd.GroupID)
		if err != nil {
			return err
		}
		n, err = out.RowsAffected()
		return err
	})
	return n, err
}

// silenceNodesQuery is the node read: every row (full) or the rows whose
// last_seen is after since. last_seen holds RFC3339 (what this process
// writes) and SQLite's "2006-01-02 15:04:05" from older rows, which do not
// compare as strings ('T' > ' '); the two branches are the server's moments
// delta (momentNodesQuery) and are both range scans of idx_nodes_last_seen.
func silenceNodesQuery(since time.Time, full bool) (string, []any) {
	q := `SELECT public_key, COALESCE(name, ''), COALESCE(role, ''), lat, lon, COALESCE(last_seen, '') FROM nodes`
	if full {
		return q + ` LIMIT ?`, []any{silenceMaxRows}
	}
	s := since.UTC()
	return q + ` WHERE last_seen > ? OR (last_seen > ? AND last_seen < ?) LIMIT ?`,
		[]any{s.Format("2006-01-02T15:04:05"), s.Format("2006-01-02 15:04:05"), s.Format("2006-01-02") + "!", silenceMaxRows}
}

func readSilenceNodes(ctx context.Context, db *sql.DB, since time.Time, full bool) ([]silenceNodeRow, error) {
	q, args := silenceNodesQuery(since, full)
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []silenceNodeRow
	for rows.Next() {
		var r silenceNodeRow
		var lat, lon sql.NullFloat64
		if err := rows.Scan(&r.PubKey, &r.Name, &r.Role, &lat, &lon, &r.LastSeen); err != nil {
			return nil, err
		}
		r.HasPos = lat.Valid && lon.Valid
		r.Lat, r.Lon = lat.Float64, lon.Float64
		out = append(out, r)
	}
	return out, rows.Err()
}

// Start runs a tick every interval until the returned stop is called.
func (r *silenceTrialRunner) Start(interval time.Duration) func() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(interval)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				r.RunOnce(ctx)
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}

// startSilenceTrial is main's wiring: the runner when the trial is on, and
// otherwise only the retention of an earlier trial's log.
func startSilenceTrial(cfg *Config, store *Store) func() {
	set := cfg.SilenceTrialSettings()
	if !set.Enabled {
		if err := pruneSilenceTrialAtStart(context.Background(), store, set, time.Now()); err != nil {
			log.Printf("[%s] prune of an earlier trial failed: %v", silenceTrialComponent, err)
		}
		return func() {}
	}
	r := newSilenceTrialRunner(store, set, ownertrend.NewVisibility(cfg.NodeBlacklist, cfg.ObserverBlacklist, cfg.HiddenNamePrefixes))
	if err := r.Init(context.Background()); err != nil {
		log.Printf("[%s] not started: %v", silenceTrialComponent, err)
		return func() {}
	}
	log.Printf("[%s] trial log on: watching repeaters, warm-up %d min", silenceTrialComponent, set.WarmupMinutes)
	return r.Start(silenceTickInterval)
}
