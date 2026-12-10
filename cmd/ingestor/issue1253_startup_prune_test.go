package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// issue1253BacklogTx is the startup retention backlog of these tests: 100
// prune batches (pruneBatchTransmissions = 250), so the pass is long next
// to one ingest write, and a cancel after a few batches leaves most of it.
const issue1253BacklogTx = 25000

// seedIssue1253Backlog inserts issue1253BacklogTx transmissions 40 days old,
// with two observations each, in one transaction.
func seedIssue1253Backlog(t *testing.T, store *Store) {
	t.Helper()
	seedIssue1253BacklogN(t, store, issue1253BacklogTx)
}

// seedIssue1253BacklogN is seedIssue1253Backlog with n transmissions.
func seedIssue1253BacklogN(t *testing.T, store *Store, n int) {
	t.Helper()
	ts := time.Now().UTC().AddDate(0, 0, -40).Format(time.RFC3339)
	tx, err := store.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i < ?)
		INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json)
		SELECT 'AA', 'backlog-' || i, ?, 0, 1, 1, '{}' FROM c`, n, ts); err != nil {
		t.Fatalf("seed transmissions: %v", err)
	}
	for obs := 0; obs < 2; obs++ {
		if _, err := tx.Exec(`INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp)
			SELECT id, ?, 'rx', 1.0, -100, 0, '[]', ? FROM transmissions`, obs, time.Now().Unix()); err != nil {
			t.Fatalf("seed observations: %v", err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func countAgedTransmissions(t *testing.T, store *Store) int {
	t.Helper()
	var n int
	cutoff := time.Now().UTC().AddDate(0, 0, -30).Format(time.RFC3339)
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM transmissions WHERE first_seen < ?`, cutoff).Scan(&n); err != nil {
		t.Fatalf("count aged: %v", err)
	}
	return n
}

func issue1253Config() *Config {
	return &Config{Retention: &RetentionConfig{PacketDays: 30}}
}

// TestStartupPruneStopsOnCancel (#1253): a shutdown during the background
// startup pass stops it at the next batch boundary, without a panic, and
// the batches it committed stay deleted after the store is reopened.
func TestStartupPruneStopsOnCancel(t *testing.T) {
	path := filepath.Join(t.TempDir(), "issue1253-cancel.db")
	store, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	seedIssue1253Backlog(t, store)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var batches atomic.Int32
	pruneBatchCommittedHook = func() {
		if batches.Add(1) == 3 {
			cancel()
		}
	}
	t.Cleanup(func() { pruneBatchCommittedHook = nil })

	buf := NewIngestBuffer(16)
	buf.Start()
	t.Cleanup(buf.Stop)
	done := openIngest(ctx, store, issue1253Config(), TableRetention{}, 0, buf, nil)
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("the startup prune did not stop after its context was cancelled")
	}

	if got := batches.Load(); got != 3 {
		t.Errorf("committed batches = %d, want 3 (the pass must stop at the first batch boundary after the cancel)", got)
	}
	want := issue1253BacklogTx - 3*pruneBatchTransmissions
	if n := countAgedTransmissions(t, store); n != want {
		t.Errorf("aged transmissions after cancel = %d, want %d", n, want)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if n := countAgedTransmissions(t, reopened); n != want {
		t.Errorf("aged transmissions after reopen = %d, want %d (committed batches must stay deleted)", n, want)
	}
	if n := countRows(t, reopened, "observations"); n != 2*want {
		t.Errorf("observations after reopen = %d, want %d", n, 2*want)
	}
}

// TestMain_StopsStartupPruneBeforeClosing (#1253): main opens ingest through
// openIngest, and on shutdown cancels the background startup pass and waits
// for it (one batch at most) before disconnecting MQTT and closing the store,
// so store.Close() never races a prune transaction.
func TestMain_StopsStartupPruneBeforeClosing(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	open := strings.Index(s, "startupRetentionDone := openIngest(startupRetentionCtx,")
	shutdown := strings.Index(s, `log.Println("Shutting down...")`)
	cancel := strings.LastIndex(s, "stopStartupRetention()")
	wait := strings.Index(s, "<-startupRetentionDone")
	disconnect := strings.LastIndex(s, "c.Disconnect(5000)")
	if open < 0 || shutdown < 0 || cancel < 0 || wait < 0 || disconnect < 0 {
		t.Fatalf("markers not found: open=%d shutdown=%d cancel=%d wait=%d disconnect=%d", open, shutdown, cancel, wait, disconnect)
	}
	if !(open < shutdown && shutdown < cancel && cancel < wait && wait < disconnect) {
		t.Errorf("shutdown must cancel the startup prune and wait for it before disconnecting MQTT clients")
	}
	// #215 migration and route_mask backfill start from openIngest's
	// afterPass, not next to the pass (PR #1260 review, finding 5).
	call := s[open:]
	call = call[:strings.Index(call, "\n\t})\n")]
	for _, start := range []string{"store.StartRouteMaskBackfill(routeMaskCtx)", "store.StartContentHashMigration(contentHashCtx)"} {
		if !strings.Contains(call, start) || strings.Count(s, start) != 1 {
			t.Errorf("%s must run only in openIngest's afterPass, after the startup retention pass", start)
		}
	}
	// The incremental vacuum runs at the end of the pass, not before it
	// frees anything (finding 4).
	if strings.Contains(s[:open], "store.RunIncrementalVacuum(") {
		t.Error("main runs an incremental vacuum before the startup retention pass")
	}
}

// TestStartupPruneStopsOnCancelWithChannelDays (#1253): the same cancel on
// the retention.channelDays path (#296). The packet prune stops at the batch
// boundary and keeps its start as the floor, so the next pass starts at the
// bottom again and deletes what the cancelled one left.
func TestStartupPruneStopsOnCancelWithChannelDays(t *testing.T) {
	store := openPruneStore(t, "issue1253-cancel-channel.db")
	seedIssue1253Backlog(t, store)
	cfg := &Config{Retention: &RetentionConfig{PacketDays: 30, ChannelDays: 60}}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var batches atomic.Int32
	pruneBatchCommittedHook = func() {
		if batches.Add(1) == 3 {
			cancel()
		}
	}
	t.Cleanup(func() { pruneBatchCommittedHook = nil })

	r := runTransmissionRetention(ctx, store, cfg, "startup")
	if r.Packets != 3*pruneBatchTransmissions || r.ChannelMessages != 0 {
		t.Fatalf("cancelled pass = %+v, want %d packets and 0 channel messages", r, 3*pruneBatchTransmissions)
	}
	if store.packetPruneFloor != "" {
		t.Errorf("packetPruneFloor = %q after a cancelled pass, want its start (\"\")", store.packetPruneFloor)
	}
	want := issue1253BacklogTx - 3*pruneBatchTransmissions
	if n := countAgedTransmissions(t, store); n != want {
		t.Errorf("aged transmissions after cancel = %d, want %d", n, want)
	}

	pruneBatchCommittedHook = nil
	r = runTransmissionRetention(context.Background(), store, cfg, "daily")
	if r.Packets != int64(want) {
		t.Errorf("next pass deleted %d packets, want the %d the cancelled pass left", r.Packets, want)
	}
	if n := countAgedTransmissions(t, store); n != 0 {
		t.Errorf("aged transmissions after the next pass = %d, want 0", n)
	}
}

// issue1253Packet returns an MQTT packet message whose raw TXT_MSG differs
// by i, so every i is a new transmission with its own content hash.
func issue1253Packet(i int) *mockMessage {
	raw := fmt.Sprintf("0A00D69FD7A5A7475DB07337749AE61FA53A47%08X", i)
	return newMockMsg("meshcore/SJC/obs1/packets", `{"raw":"`+raw+`","origin":"obs1"}`)
}

// issue1253Hold is a pruneBatchCommittedHook that parks the pass after its
// first committed batch until release is called (idempotent; cleanup calls
// it too). parked is closed when it parks. The hook runs after WriterTx has
// released the writer, so ingest is free while the pass is parked.
func issue1253Hold(t *testing.T) (parked chan struct{}, release func()) {
	t.Helper()
	parked, released := make(chan struct{}), make(chan struct{})
	var once, releaseOnce sync.Once
	pruneBatchCommittedHook = func() {
		once.Do(func() {
			close(parked)
			<-released
		})
	}
	release = func() { releaseOnce.Do(func() { close(released) }) }
	t.Cleanup(func() {
		release()
		pruneBatchCommittedHook = nil
	})
	return parked, release
}

// TestOpenIngestDoesNotWaitForStartupPrune (#1253): with a retention
// backlog, a packet that arrived during startup is stored while the startup
// pass is held mid-pass, not after it. On master the pass ran before the
// ingest buffer opened, so the packet was stored only once every aged row was
// gone (~35 min on a test instance with 185k rows to delete).
//
// Deterministic: the pass is parked by a hook after its first batch, so no
// prune work competes with the packet. The only time bound guards against a
// hang in the red case (the packet is never stored while the pass is
// parked); it starts after the store is set up and its async migrations are
// done.
func TestOpenIngestDoesNotWaitForStartupPrune(t *testing.T) {
	store := openPruneStore(t, "issue1253-open.db")
	const backlog = 4 * pruneBatchTransmissions
	seedIssue1253BacklogN(t, store, backlog)
	store.WaitForAsyncMigrations()
	parked, release := issue1253Hold(t)

	buf := NewIngestBuffer(16)
	buf.Start()
	t.Cleanup(buf.Stop)

	// Buffered before the gate opens, as a packet received during startup is.
	stored := make(chan struct{})
	buf.Submit(func() {
		handleMessage(store, "test", MQTTSource{Name: "test"}, issue1253Packet(1), nil, nil, &Config{})
		close(stored)
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	doneCh := make(chan (<-chan struct{}), 1)
	go func() { doneCh <- openIngest(ctx, store, issue1253Config(), TableRetention{}, 0, buf, nil) }()

	select {
	case <-parked:
	case <-time.After(time.Minute):
		t.Fatal("the startup pass never committed a batch")
	}
	select {
	case <-stored:
	case <-time.After(time.Minute):
		t.Fatal("the packet was not stored while the startup pass was held after its first batch; ingest must not wait for the pass")
	}
	if left := countAgedTransmissions(t, store); left != backlog-pruneBatchTransmissions {
		t.Fatalf("aged transmissions while the pass is held = %d, want %d (one batch deleted)", left, backlog-pruneBatchTransmissions)
	}
	if n := countRows(t, store, "transmissions"); n != backlog-pruneBatchTransmissions+1 {
		t.Fatalf("transmissions while the pass is held = %d, want %d (the backlog left + the ingested packet)", n, backlog-pruneBatchTransmissions+1)
	}

	release()
	<-<-doneCh
	if n := countAgedTransmissions(t, store); n != 0 {
		t.Errorf("%d aged transmissions left after the startup pass, want 0", n)
	}
	if n := countRows(t, store, "transmissions"); n != 1 {
		t.Errorf("transmissions = %d after the pass, want 1 (the ingested packet)", n)
	}
	if n := countRows(t, store, "observations"); n != 1 {
		t.Errorf("observations = %d after the pass, want 1 (the ingested packet's)", n)
	}
}

// issue1253Ingest submits n distinct packets (starting at first) to buf at
// once and returns the messages per second stored until the last is stored
// or stop is closed, whichever is first, and whether all n were stored.
func issue1253Ingest(store *Store, buf *IngestBuffer, first, n int, stop <-chan struct{}) (rate float64, all bool) {
	var stored atomic.Int64
	allStored := make(chan struct{})
	start := time.Now()
	for i := 0; i < n; i++ {
		msg := issue1253Packet(first + i)
		buf.Submit(func() {
			handleMessage(store, "test", MQTTSource{Name: "test"}, msg, nil, nil, &Config{})
			if stored.Add(1) == int64(n) {
				close(allStored)
			}
		})
	}
	select {
	case <-allStored:
		all = true
	case <-stop:
	}
	return float64(stored.Load()) / time.Since(start).Seconds(), all
}

// TestIssue1253IngestThroughputDuringStartupPass (PR #1260 review, finding
// 1): ingest keeps most of its throughput while the startup pass runs, not
// one writer call per prune batch. Before the yield, a 25k-row pass cut
// handleMessage from 313 to 4.1 msg/s. It measures, on the same store and
// backlog:
//   - baseline: ingest with no pass running;
//   - during: the messages stored while the pass runs, per second, until
//     all are stored or the pass ends (without the yield the pass hogs the
//     writer and ends first);
//   - drain: the pass's rate with ingest saturated and, after the last
//     message, with ingest idle until the pass ends.
//
// The ratio bound is looser than the ~80 % pruneYieldRatio aims at, so a
// loaded machine does not flake it.
func TestIssue1253IngestThroughputDuringStartupPass(t *testing.T) {
	if testing.Short() {
		t.Skip("throughput measurement")
	}
	store := openPruneStore(t, "issue1253-throughput.db")
	seedIssue1253Backlog(t, store)
	store.WaitForAsyncMigrations()
	const msgs = 2000

	base := NewIngestBuffer(msgs + 1)
	base.Start()
	base.Ready()
	issue1253Ingest(store, base, 0, 30, nil) // warm-up
	baseline, _ := issue1253Ingest(store, base, 100, msgs, nil)
	base.Stop()
	<-base.Done()

	var batches atomic.Int64
	firstBatch := make(chan struct{})
	var once sync.Once
	pruneBatchCommittedHook = func() {
		batches.Add(1)
		once.Do(func() { close(firstBatch) })
	}
	t.Cleanup(func() { pruneBatchCommittedHook = nil })

	buf := NewIngestBuffer(msgs + 1)
	buf.Start()
	t.Cleanup(buf.Stop)
	done := openIngest(context.Background(), store, issue1253Config(), TableRetention{}, 0, buf, nil)
	<-firstBatch

	b0, t0 := batches.Load(), time.Now()
	during, all := issue1253Ingest(store, buf, 10000, msgs, done)
	b1, t1 := batches.Load(), time.Now()
	ratio := during / baseline
	if !all {
		t.Fatalf("the startup pass (%d rows) ended before %d messages were stored: ingest ran at %.0f msg/s during it, %.0f %% of the %.0f msg/s baseline; the prune must yield the writer to ingest",
			issue1253BacklogTx, msgs, during, 100*ratio, baseline)
	}
	left := countAgedTransmissions(t, store)
	<-done
	t2 := time.Now()
	if n, want := countRows(t, store, "transmissions"), 30+2*msgs; n != want {
		t.Errorf("transmissions after the pass = %d, want %d (every message stored, every aged row deleted)", n, want)
	}

	drainBusy := float64((b1-b0)*pruneBatchTransmissions) / t1.Sub(t0).Seconds()
	drainIdle := float64(left) / t2.Sub(t1).Seconds()
	t.Logf("ingest: baseline %.0f msg/s, during the pass %.0f msg/s (%.0f %%); drain: %.0f tx/s with ingest saturated, %.0f tx/s with ingest idle (%d rows in %v)",
		baseline, during, 100*ratio, drainBusy, drainIdle, left, t2.Sub(t1).Round(time.Millisecond))
	if ratio < 0.5 {
		t.Errorf("ingest during the startup pass = %.0f msg/s, %.0f %% of the %.0f msg/s baseline; want >= 50 %% (target ~80 %%)", during, 100*ratio, baseline)
	}
	if b1 == b0 {
		t.Errorf("the pass committed no batch while ingest was saturated; it must keep draining")
	}
}

// TestYieldToIngestReturnsAtOnceWhenIdle (#1253): with ingest idle the prune
// does not wait, and without an ingest probe (daily passes in tests, tools)
// it never asks.
func TestYieldToIngestReturnsAtOnceWhenIdle(t *testing.T) {
	s := &Store{}
	s.yieldToIngest(context.Background(), time.Hour) // nil probe: no wait
	var calls int
	s.ingestBusy = func() bool { calls++; return false }
	start := time.Now()
	s.yieldToIngest(context.Background(), time.Hour)
	if calls != 1 {
		t.Errorf("busy probe called %d times, want 1", calls)
	}
	if d := time.Since(start); d > 10*time.Second {
		t.Errorf("idle yield waited %v", d)
	}
}

// TestYieldToIngestWaitsWhileBusyUpToRatio (#1253): while ingest is busy the
// prune waits pruneYieldRatio times the batch hold, and no longer; it stops
// as soon as ingest is idle.
func TestYieldToIngestWaitsWhileBusyUpToRatio(t *testing.T) {
	s := &Store{ingestBusy: func() bool { return true }}
	hold := 5 * time.Millisecond
	start := time.Now()
	s.yieldToIngest(context.Background(), hold)
	if d, want := time.Since(start), time.Duration(pruneYieldRatio)*hold; d < want {
		t.Errorf("busy yield waited %v, want >= %v (pruneYieldRatio x hold)", d, want)
	}

	var calls atomic.Int32
	s.ingestBusy = func() bool { return calls.Add(1) < 3 }
	s.yieldToIngest(context.Background(), time.Hour)
	if got := calls.Load(); got != 3 {
		t.Errorf("busy probe called %d times, want 3 (the yield must end when ingest goes idle)", got)
	}
}

// TestYieldToIngestStopsOnCancel (#1253): shutdown is not held up by a yield.
func TestYieldToIngestStopsOnCancel(t *testing.T) {
	s := &Store{ingestBusy: func() bool { return true }}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	s.yieldToIngest(ctx, time.Hour) // returns; a hang fails on the test timeout
}

// TestIngestBufferBusy (#1253): Busy is true while a job is queued, and
// while one runs with nothing queued behind it; false once the consumer is
// idle.
func TestIngestBufferBusy(t *testing.T) {
	buf := NewIngestBuffer(4)
	buf.Start()
	t.Cleanup(buf.Stop)
	if buf.Busy() {
		t.Fatal("Busy on an empty buffer")
	}
	running, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
	buf.Submit(func() { close(running); <-release; close(finished) })
	if !buf.Busy() {
		t.Fatal("Busy = false with a job queued")
	}
	buf.Ready()
	<-running
	if buf.Pending() != 0 {
		t.Fatalf("Pending = %d while the only job runs", buf.Pending())
	}
	if !buf.Busy() {
		t.Fatal("Busy = false while a job runs with nothing queued")
	}
	close(release)
	<-finished
	for buf.Busy() { // the consumer clears running just after the job returns
		runtime.Gosched()
	}
}

// TestStartupRetentionRunsDependentStepsAfterThePrune (PR #1260 review,
// finding 3): the steps that depend on the transmission prune run after it,
// in order, and afterPass (#215 migration, route_mask backfill; finding 5)
// only once they are all done.
//   - The route_mask_changes orphan prune runs: an orphan row is gone (M3).
//   - The table retention runs after the transmission prune: an observer
//     referenced only by aged observations is purged in the same pass (M4,
//     and table retention before the transmission prune).
//   - The step order is pinned by startupRetentionStepHook (M5: the orphan
//     prune before the transmission prune deletes nothing more or less, so
//     only the order shows it).
func TestStartupRetentionRunsDependentStepsAfterThePrune(t *testing.T) {
	store := openPruneStore(t, "issue1253-steps.db")
	const backlog = 2 * pruneBatchTransmissions
	seedIssue1253BacklogN(t, store, backlog)
	rowid := staleObserver(t, store, "obs-aged-only")
	// Every aged observation now points at the stale observer, and nothing else does.
	mustExecPrune(t, store, `DELETE FROM observations WHERE observer_idx = 1`)
	mustExecPrune(t, store, `UPDATE observations SET observer_idx = ? WHERE observer_idx = 0`, rowid)
	mustExecPrune(t, store, `INSERT INTO route_mask_changes (transmission_id, route_mask, created_at) VALUES (999999999, 1, 0)`)
	store.WaitForAsyncMigrations()

	var steps []string
	var stepsMu sync.Mutex
	startupRetentionStepHook = func(step string) {
		stepsMu.Lock()
		steps = append(steps, step)
		stepsMu.Unlock()
	}
	t.Cleanup(func() { startupRetentionStepHook = nil })

	agedAtAfterPass := -1
	afterPass := func() {
		stepsMu.Lock()
		steps = append(steps, "afterPass")
		stepsMu.Unlock()
		var n int
		cutoff := time.Now().UTC().AddDate(0, 0, -30).Format(time.RFC3339)
		_ = store.db.QueryRow(`SELECT COUNT(*) FROM transmissions WHERE first_seen < ?`, cutoff).Scan(&n)
		agedAtAfterPass = n
	}

	buf := NewIngestBuffer(4)
	buf.Start()
	t.Cleanup(buf.Stop)
	<-openIngest(context.Background(), store, issue1253Config(), TableRetention{ObserverPurgeDays: 30}, 0, buf, afterPass)

	want := []string{"transmissions", "route_mask_orphans", "table_retention", "vacuum", "afterPass"}
	if strings.Join(steps, ",") != strings.Join(want, ",") {
		t.Errorf("startup steps = %v, want %v", steps, want)
	}
	if agedAtAfterPass != 0 {
		t.Errorf("afterPass ran with %d aged transmissions left, want 0 (it must follow the prune)", agedAtAfterPass)
	}
	if n := countRows(t, store, "route_mask_changes"); n != 0 {
		t.Errorf("route_mask_changes = %d after the pass, want 0 (the orphan prune must run)", n)
	}
	if observerExists(t, store, "obs-aged-only") {
		t.Error("an observer referenced only by aged observations survived the startup pass; table retention must run after the transmission prune")
	}
}

// TestStartupRetentionCancelledSkipsAfterPass (#1253, finding 5): a pass
// stopped by shutdown runs neither the remaining steps nor afterPass, so the
// #215 migration and the route_mask backfill never start next to an
// unfinished prune.
func TestStartupRetentionCancelledSkipsAfterPass(t *testing.T) {
	store := openPruneStore(t, "issue1253-cancel-after.db")
	seedIssue1253BacklogN(t, store, 4*pruneBatchTransmissions)
	store.WaitForAsyncMigrations()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	pruneBatchCommittedHook = func() { cancel() }
	t.Cleanup(func() { pruneBatchCommittedHook = nil })
	var steps []string
	startupRetentionStepHook = func(step string) { steps = append(steps, step) }
	t.Cleanup(func() { startupRetentionStepHook = nil })

	var after atomic.Bool
	buf := NewIngestBuffer(4)
	buf.Start()
	t.Cleanup(buf.Stop)
	<-openIngest(ctx, store, issue1253Config(), TableRetention{}, 0, buf, func() { after.Store(true) })
	if after.Load() {
		t.Error("afterPass ran after a cancelled pass")
	}
	if strings.Join(steps, ",") != "transmissions" {
		t.Errorf("steps of a cancelled pass = %v, want [transmissions]", steps)
	}
}

// TestPruneOrphanRouteMaskChangesStopsOnCancel (#1253, finding 6): the
// orphan prune checks ctx before each batch.
func TestPruneOrphanRouteMaskChangesStopsOnCancel(t *testing.T) {
	store := openPruneStore(t, "issue1253-orphan-cancel.db")
	mustExecPrune(t, store, `INSERT INTO route_mask_changes (transmission_id, route_mask, created_at) VALUES (999999999, 1, 0)`)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := store.PruneOrphanRouteMaskChangesCtx(ctx); !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v, want context.Canceled", err)
	}
	if n := countRows(t, store, "route_mask_changes"); n != 1 {
		t.Errorf("route_mask_changes = %d after a cancelled prune, want 1 (nothing deleted)", n)
	}
}

// TestRunTableRetentionStopsOnCancel (#1253, finding 6): table retention
// does not start a table after shutdown.
func TestRunTableRetentionStopsOnCancel(t *testing.T) {
	store := openPruneStore(t, "issue1253-table-cancel.db")
	staleObserver(t, store, "obs-cancel")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	runTableRetention(ctx, store, TableRetention{ObserverPurgeDays: 30}, "test")
	if !observerExists(t, store, "obs-cancel") {
		t.Error("table retention purged an observer after its context was cancelled")
	}
}

func mustExecPrune(t *testing.T, store *Store, q string, args ...any) {
	t.Helper()
	if _, err := store.db.Exec(q, args...); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
}
