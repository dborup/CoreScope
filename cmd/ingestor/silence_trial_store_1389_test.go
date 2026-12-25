package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

// #1389 M1: the trial log in the database. Only the ingestor writes it; the
// schema is additive (four new tables, created when the trial is on); old
// entries are pruned; it survives a restart; an admin's verdict reaches it
// through the server's command queue.

type stRunFix struct {
	t   *testing.T
	s   *Store
	r   *silenceTrialRunner
	now time.Time
	// onHeard, when set, is called for each repeater the scene hears,
	// as the ingest path notes its observer.
	onHeard func(pk string, at time.Time)
}

func newSTRunFix(t *testing.T, mod func(*silencetrial.Settings)) *stRunFix {
	t.Helper()
	s := newTestStore(t)
	f := &stRunFix{t: t, s: s, now: stBase}
	f.r = newSilenceTrialRunner(s, stSettings(mod), ownertrend.Visibility{})
	f.r.now = func() time.Time { return f.now }
	if err := f.r.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *stRunFix) exec(q string, args ...any) {
	f.t.Helper()
	if _, err := f.s.db.Exec(q, args...); err != nil {
		f.t.Fatalf("%s: %v", q, err)
	}
}

// repeater upserts a nodes row as the ingestor's advert and relay writes do.
func (f *stRunFix) repeater(pk string, dLatKm float64, last time.Time) {
	f.exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, ?, ?, ?)
		ON CONFLICT(public_key) DO UPDATE SET last_seen = excluded.last_seen`,
		pk, "DK_7400_"+pk, stLat+dLatKm*stKm, stLon, last.UTC().Format(time.RFC3339), stBase.Format(time.RFC3339))
}

// scene runs the runner a minute at a time to minute end: aaaa and bbbb (one
// site) and cccc (a second site) stop at minute 100, dddd keeps talking, and
// 17 far controls keep the guard quiet.
func (f *stRunFix) scene(from, end int, stop map[string]int) {
	f.t.Helper()
	keys := map[string]float64{"aaaa": 0, "bbbb": 0.1, "cccc": 1.5, "dddd": -2}
	for i := 0; i < 17; i++ {
		keys[fmt.Sprintf("ctrl%02d", i)] = 60 + float64(i)*10
	}
	for m := from; m <= end; m++ {
		f.now = stBase.Add(time.Duration(m) * time.Minute)
		if m%5 == 0 {
			for pk, d := range keys {
				if at, ok := stop[pk]; ok && m > at {
					continue
				}
				f.repeater(pk, d, f.now)
				if f.onHeard != nil {
					f.onHeard(pk, f.now)
				}
			}
		}
		f.r.RunOnce(context.Background())
	}
}

var stStop = map[string]int{"aaaa": 100, "bbbb": 100, "cccc": 100}

func (f *stRunFix) count(q string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.s.db.QueryRow(q, args...).Scan(&n); err != nil {
		f.t.Fatalf("%s: %v", q, err)
	}
	return n
}

func TestSilenceTrialWritesAnEntryWithItsNodes1389(t *testing.T) {
	f := newSTRunFix(t, nil)
	// The group meets the rule at 146 and is logged when the window is
	// over, at 166.
	f.scene(0, 165, stStop)
	if n := f.count(`SELECT COUNT(*) FROM silence_groups`); n != 0 {
		t.Fatalf("a pending group was written: %d rows", n)
	}
	f.scene(166, 170, stStop)
	var id, opened, since, repeaters, sites, still int64
	var kind, state, verdict string
	err := f.s.db.QueryRow(`SELECT id, kind, state, opened_at, since, repeaters, sites, still_heard, verdict FROM silence_groups`).
		Scan(&id, &kind, &state, &opened, &since, &repeaters, &sites, &still, &verdict)
	if err != nil {
		t.Fatal(err)
	}
	if kind != silencetrial.KindGroup || state != silencetrial.StateOpen || repeaters != 3 || sites != 2 || still != 1 || verdict != "" {
		t.Fatalf("row = %s %s repeaters %d sites %d still %d verdict %q", kind, state, repeaters, sites, still, verdict)
	}
	if since != stBase.Add(100*time.Minute).UnixMilli() {
		t.Fatalf("since = %d", since)
	}
	if n := f.count(`SELECT COUNT(*) FROM silence_group_nodes WHERE group_id = ? AND kind = 'silent' AND lat <> 0 AND normal_gap_sec = 300`, id); n != 3 {
		t.Fatalf("silent member rows = %d, want 3", n)
	}
	if n := f.count(`SELECT COUNT(*) FROM silence_group_nodes WHERE group_id = ? AND kind = 'heard' AND public_key = 'dddd'`, id); n != 1 {
		t.Fatal("the neighbour still heard must be logged")
	}
	var sensors, overdue, wide, warming int
	var settings string
	if err := f.s.db.QueryRow(`SELECT sensors, overdue, network_wide, warming_up, settings FROM silence_trial_status WHERE id = 1`).
		Scan(&sensors, &overdue, &wide, &warming, &settings); err != nil {
		t.Fatal(err)
	}
	if sensors != 21 || overdue != 3 || wide != 0 || warming != 0 {
		t.Fatalf("status = sensors %d overdue %d wide %d warming %d", sensors, overdue, wide, warming)
	}
	var got silencetrial.Settings
	if err := json.Unmarshal([]byte(settings), &got); err != nil || got != stSettings(nil) {
		t.Fatalf("status settings = %s (%v)", settings, err)
	}

	// aaaa is heard again at minute 175 (its next 5-min beat): the entry ends.
	f.scene(171, 190, map[string]int{"bbbb": 100, "cccc": 100})
	var ended sql.NullInt64
	var reason sql.NullString
	if err := f.s.db.QueryRow(`SELECT state, ended_at, end_reason FROM silence_groups WHERE id = ?`, id).Scan(&state, &ended, &reason); err != nil {
		t.Fatal(err)
	}
	if state != silencetrial.StateEnded || reason.String != silencetrial.EndHeardAgain || ended.Int64 != stBase.Add(175*time.Minute).UnixMilli() {
		t.Fatalf("after aaaa was heard: %s %v %v", state, ended, reason)
	}
}

func TestSilenceTrialSurvivesARestart1389(t *testing.T) {
	f := newSTRunFix(t, nil)
	f.scene(0, 170, stStop)
	if f.count(`SELECT COUNT(*) FROM silence_groups WHERE state = 'open'`) != 1 {
		t.Fatal("want one open entry before the restart")
	}
	// A new runner on the same database is the ingestor after a restart.
	f.now = f.now.Add(time.Minute)
	r2 := newSilenceTrialRunner(f.s, stSettings(nil), ownertrend.Visibility{})
	r2.now = func() time.Time { return f.now }
	if err := r2.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	var state, reason string
	if err := f.s.db.QueryRow(`SELECT state, end_reason FROM silence_groups`).Scan(&state, &reason); err != nil {
		t.Fatal(err)
	}
	if state != silencetrial.StateEnded || reason != silencetrial.EndRestart {
		t.Fatalf("an entry open at the restart = %s %s, want ended as restart", state, reason)
	}
	if f.count(`SELECT COUNT(*) FROM silence_group_nodes`) != 4 {
		t.Fatal("the entry's nodes must survive the restart")
	}
	// The new detector warms up: the standing silence opens nothing yet.
	f.r = r2
	f.scene(172, 190, stStop)
	if n := f.count(`SELECT COUNT(*) FROM silence_groups`); n != 1 {
		t.Fatalf("entries after the restart = %d, want the one from before", n)
	}
	var warming int
	if err := f.s.db.QueryRow(`SELECT warming_up FROM silence_trial_status`).Scan(&warming); err != nil || warming != 1 {
		t.Fatalf("status warming_up = %d (%v)", warming, err)
	}
}

func TestSilenceTrialPrunesOldEntries1389(t *testing.T) {
	f := newSTRunFix(t, func(s *silencetrial.Settings) { s.RetentionDays = 30 })
	old := stBase.AddDate(0, 0, -31).UnixMilli()
	recent := stBase.AddDate(0, 0, -29).UnixMilli()
	for i, at := range []int64{old, old, recent} {
		f.exec(`INSERT INTO silence_groups (kind, state, opened_at, since, ended_at, end_reason, repeaters) VALUES ('group', 'ended', ?, ?, ?, 'heard-again', 3)`, at, at, at)
		f.exec(`INSERT INTO silence_group_nodes (group_id, kind, public_key, lat, lon, last_heard, normal_gap_sec) VALUES (?, 'silent', 'aaaa', 1, 1, 0, 300)`, i+1)
	}
	f.exec(`INSERT INTO silence_groups (kind, state, opened_at, since, repeaters) VALUES ('group', 'open', ?, ?, 3)`, old, old)
	if err := f.r.prune(context.Background()); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT COUNT(*) FROM silence_groups`); n != 2 {
		t.Fatalf("entries after pruning = %d, want the recent one and the open one", n)
	}
	if n := f.count(`SELECT COUNT(*) FROM silence_group_nodes`); n != 1 {
		t.Fatalf("nodes after pruning = %d, want only the recent entry's", n)
	}
}

func TestSilenceTrialEntryCapPrunesTheOldest1389(t *testing.T) {
	f := newSTRunFix(t, nil)
	old := silenceMaxEntries
	silenceMaxEntries = 5
	t.Cleanup(func() { silenceMaxEntries = old })
	for i := 0; i < 8; i++ {
		at := stBase.Add(time.Duration(i) * time.Minute).UnixMilli()
		f.exec(`INSERT INTO silence_groups (kind, state, opened_at, since, ended_at, repeaters) VALUES ('group', 'ended', ?, ?, ?, 3)`, at, at, at)
	}
	if err := f.r.prune(context.Background()); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT COUNT(*) FROM silence_groups`); n != 5 {
		t.Fatalf("entries = %d, cap 5", n)
	}
	if n := f.count(`SELECT MIN(id) FROM silence_groups`); n != 4 {
		t.Fatalf("oldest kept = %d, want 4", n)
	}
}

func TestSilenceTrialAppliesQueuedVerdicts1389(t *testing.T) {
	f := newSTRunFix(t, nil)
	f.exec(`INSERT INTO silence_groups (kind, state, opened_at, since, repeaters) VALUES ('group', 'ended', 1, 1, 3)`)
	q := channelregistry.NewQueue(silencetrial.QueueDir(f.s.path))
	enq := func(c silencetrial.VerdictCommand) {
		if err := q.EnqueueValue(c.RequestID, c, silencetrial.MaxQueued); err != nil {
			t.Fatal(err)
		}
	}
	at := f.now.UnixMilli()
	enq(silencetrial.VerdictCommand{RequestID: "aaaaaaaaaaaaaaa1", GroupID: 1, Verdict: silencetrial.VerdictFalseAlarm, CreatedAt: at})
	enq(silencetrial.VerdictCommand{RequestID: "aaaaaaaaaaaaaaa2", GroupID: 1, Verdict: silencetrial.VerdictRealCut, CreatedAt: at + 1})
	enq(silencetrial.VerdictCommand{RequestID: "aaaaaaaaaaaaaaa3", GroupID: 99, Verdict: silencetrial.VerdictRealCut, CreatedAt: at + 2})
	enq(silencetrial.VerdictCommand{RequestID: "aaaaaaaaaaaaaaa4", GroupID: 1, Verdict: "power-cut", CreatedAt: at + 3})
	f.r.drainVerdicts(context.Background())
	var verdict string
	var verdictAt int64
	if err := f.s.db.QueryRow(`SELECT verdict, verdict_at FROM silence_groups WHERE id = 1`).Scan(&verdict, &verdictAt); err != nil {
		t.Fatal(err)
	}
	if verdict != silencetrial.VerdictRealCut || verdictAt != at {
		t.Fatalf("verdict = %q at %d: the later command must win", verdict, verdictAt)
	}
	for id, want := range map[string]string{"aaaaaaaaaaaaaaa2": "applied", "aaaaaaaaaaaaaaa3": "error", "aaaaaaaaaaaaaaa4": "error"} {
		var res silencetrial.VerdictResult
		if queued, err := q.LookupValue(id, &res); err != nil || queued || res.Status != want {
			t.Errorf("%s: result %+v queued %v err %v, want %s", id, res, queued, err, want)
		}
	}
	if pending, _ := q.PendingValues(); len(pending) != 0 {
		t.Fatalf("%d commands left in the queue", len(pending))
	}
	// Clearing: the empty verdict is "not scored".
	enq(silencetrial.VerdictCommand{RequestID: "aaaaaaaaaaaaaaa5", GroupID: 1, Verdict: silencetrial.VerdictNone, CreatedAt: at + 4})
	f.r.drainVerdicts(context.Background())
	if err := f.s.db.QueryRow(`SELECT verdict FROM silence_groups WHERE id = 1`).Scan(&verdict); err != nil || verdict != "" {
		t.Fatalf("cleared verdict = %q (%v)", verdict, err)
	}
}

func TestSilenceTrialSchemaIsCreatedOnlyWhenOn1389(t *testing.T) {
	s := newTestStore(t)
	tables := func() int {
		var n int
		if err := s.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name LIKE 'silence_%'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if tables() != 0 {
		t.Fatal("a fresh ingestor database must not carry the trial tables")
	}
	// Off: the start-up retention pass does nothing and creates nothing.
	if err := pruneSilenceTrialAtStart(context.Background(), s, silencetrial.Defaults(), stBase); err != nil {
		t.Fatal(err)
	}
	if tables() != 0 {
		t.Fatal("the trial tables appeared while the trial is off")
	}
	r := newSilenceTrialRunner(s, stSettings(nil), ownertrend.Visibility{})
	if err := r.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	if tables() != 4 {
		t.Fatalf("trial tables = %d, want 4", tables())
	}
	// Additive: Init again (the next start) keeps every row.
	if _, err := s.db.Exec(`INSERT INTO silence_groups (kind, state, opened_at, since, ended_at, repeaters, verdict) VALUES ('group', 'ended', ?, ?, ?, 3, 'real-cut')`,
		stBase.UnixMilli(), stBase.UnixMilli(), stBase.UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if err := r.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	var verdict string
	if err := s.db.QueryRow(`SELECT verdict FROM silence_groups`).Scan(&verdict); err != nil || verdict != "real-cut" {
		t.Fatalf("a second Init lost the row: %q %v", verdict, err)
	}
	// Off again after a trial: the start-up pass still prunes old entries.
	if err := pruneSilenceTrialAtStart(context.Background(), s, silencetrial.Defaults(), stBase.AddDate(0, 0, 91)); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM silence_groups`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("entries after the off-state prune = %d (%v)", n, err)
	}
}

func TestSilenceTrialDeltaQueryUsesTheIndex1389(t *testing.T) {
	s := newTestStore(t)
	q, args := silenceNodesQuery(stBase, false)
	rows, err := s.db.Query(`EXPLAIN QUERY PLAN `+q, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	joined := strings.Join(plan, " | ")
	if !strings.Contains(joined, "idx_nodes_last_seen") || strings.Contains(joined, "SCAN nodes") {
		t.Fatalf("the delta read must be index range scans, plan: %s", joined)
	}
}

func TestSilenceTrialDeltaReadsBothTimestampFormats1389(t *testing.T) {
	s := newTestStore(t)
	since := stBase
	for pk, seen := range map[string]string{
		"rfc-after":  since.Add(time.Minute).Format(time.RFC3339),
		"sql-after":  since.Add(time.Minute).Format("2006-01-02 15:04:05"),
		"rfc-before": since.Add(-time.Minute).Format(time.RFC3339),
		"sql-before": since.Add(-time.Minute).Format("2006-01-02 15:04:05"),
	} {
		if _, err := s.db.Exec(`INSERT INTO nodes (public_key, role, lat, lon, last_seen) VALUES (?, 'repeater', 1, 1, ?)`, pk, seen); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := readSilenceNodes(context.Background(), s.db, since, false)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, r := range rows {
		got[r.PubKey] = true
	}
	if len(got) != 2 || !got["rfc-after"] || !got["sql-after"] {
		t.Fatalf("delta = %v, want the two rows after since", got)
	}
}

func TestSilenceTrialConfigThresholdsAreNormalized1389(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(`{"silenceGroups":{"enabled":true,"radiusKm":2,"minRepeaters":1,"retentionDays":60}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	log.SetOutput(&buf)
	cfg, err := LoadConfig(path)
	log.SetOutput(os.Stderr)
	if err != nil {
		t.Fatal(err)
	}
	got := cfg.SilenceTrialSettings()
	want := silencetrial.Defaults()
	want.Enabled, want.RadiusKm, want.MinRepeaters, want.RetentionDays = true, 2, 2, 60
	if got != want {
		t.Fatalf("settings = %+v, want %+v", got, want)
	}
	if !strings.Contains(buf.String(), "silenceGroups.minRepeaters") {
		t.Fatalf("the clamped value must be logged: %s", buf.String())
	}
}

func TestSilenceTrialRunnerStartsAndStops1389(t *testing.T) {
	s := newTestStore(t)
	cfg := &Config{SilenceGroups: &silencetrial.Settings{}}
	stop := startSilenceTrial(cfg, s) // off: retention only, no tables
	stop()
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'silence%'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("off: %d trial objects (%v)", n, err)
	}
	r := newSilenceTrialRunner(s, stSettings(nil), ownertrend.Visibility{})
	if err := r.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	stop = r.Start(5 * time.Millisecond)
	deadline := time.Now().Add(10 * time.Second)
	for {
		if err := s.db.QueryRow(`SELECT COUNT(*) FROM silence_trial_status WHERE warming_up = 1`).Scan(&n); err == nil && n == 1 {
			break
		}
		if time.Now().After(deadline) {
			stop()
			t.Fatal("the running trial never wrote its status")
		}
		time.Sleep(5 * time.Millisecond)
	}
	stop()
	stop2 := r.Start(time.Hour) // a stopped runner starts again cleanly
	stop2()
}

// Review F3: a tick whose write fails is retried on the next tick, opens
// and ends alike.
func TestSilenceTrialRetriesAFailedWrite1389(t *testing.T) {
	f := newSTRunFix(t, nil)
	f.scene(0, 165, stStop)
	f.exec(`ALTER TABLE silence_groups RENAME TO silence_groups_away`)
	f.scene(166, 170, stStop) // the group is logged while the table is away
	f.exec(`ALTER TABLE silence_groups_away RENAME TO silence_groups`)
	if n := f.count(`SELECT COUNT(*) FROM silence_groups`); n != 0 {
		t.Fatalf("rows = %d before the retry", n)
	}
	f.scene(171, 171, stStop)
	if n := f.count(`SELECT COUNT(*) FROM silence_groups WHERE state = 'open' AND repeaters = 3`); n != 1 {
		t.Fatalf("the failed open was not retried: %d rows", n)
	}
	if n := f.count(`SELECT COUNT(*) FROM silence_group_nodes`); n != 4 {
		t.Fatalf("nodes = %d after the retry", n)
	}
	// An end that fails is retried too, together with an open in the same tick.
	f.exec(`ALTER TABLE silence_groups RENAME TO silence_groups_away`)
	f.scene(172, 175, map[string]int{"bbbb": 100, "cccc": 100}) // aaaa heard at 175
	f.exec(`ALTER TABLE silence_groups_away RENAME TO silence_groups`)
	f.scene(176, 176, map[string]int{"bbbb": 100, "cccc": 100})
	var state, reason string
	if err := f.s.db.QueryRow(`SELECT state, end_reason FROM silence_groups`).Scan(&state, &reason); err != nil || state != "ended" || reason != "heard-again" {
		t.Fatalf("after the retry: %s %s %v", state, reason, err)
	}
}

// Fix round F1: the trial's writes never reach the writer-lock timings the
// ingestor publishes (the stats file's writer_perf, served by the server's
// public /api/perf/write-sources): not while it runs, not for a verdict,
// and not for the prune of an earlier trial's log with the trial off. The
// other components keep being recorded.
func TestSilenceTrialWritesAreNotInWriterPerf1389(t *testing.T) {
	ResetWriterStatsForTest()
	t.Cleanup(ResetWriterStatsForTest)
	f := newSTRunFix(t, nil)
	f.scene(0, 170, map[string]int{"aaaa": 100, "bbbb": 100, "cccc": 100})
	if f.count(`SELECT COUNT(*) FROM silence_groups`) == 0 {
		t.Fatal("the scene must write an entry, or this test proves nothing")
	}
	if _, err := f.r.applyVerdict(context.Background(), silencetrial.VerdictCommand{GroupID: 1, Verdict: silencetrial.VerdictRealCut}, f.now); err != nil {
		t.Fatal(err)
	}
	if err := pruneSilenceTrialAtStart(context.Background(), f.s, silencetrial.Defaults(), f.now); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.WriterExec("mqtt_handler", `UPDATE nodes SET name = name WHERE 0`); err != nil {
		t.Fatal(err)
	}
	snap := f.s.WriterStatsSnapshot()
	b, _ := json.Marshal(IngestorStatsSnapshot{WriterPerf: snap})
	if strings.Contains(strings.ToLower(string(b)), "silence") {
		t.Fatalf("the published writer stats name the trial: %s", b)
	}
	if _, ok := snap["mqtt_handler"]; !ok {
		t.Fatalf("the other components must still be recorded: %s", b)
	}
}
