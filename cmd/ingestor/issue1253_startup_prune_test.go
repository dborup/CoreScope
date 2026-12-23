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

// issue1253LastPruneHold returns how many writer transactions the
// "prune_packets" component has recorded and the hold of the latest one.
// timedWriterTx records that hold under writerMu, from after the lock to the
// unlock, so it includes BEGIN and COMMIT, unlike the hold pruneBatches
// measures inside its callback to size the yield.
func issue1253LastPruneHold() (count int64, hold time.Duration) {
	c := writerStatsAgg.get("prune_packets")
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.holdMs) > 0 {
		hold = time.Duration(c.holdMs[len(c.holdMs)-1] * float64(time.Millisecond))
	}
	return c.count, hold
}

// TestIssue1253IngestThroughputDuringStartupPass (#1253, #1423, #1510)
// checks the startup pass against ingest on the same writer without
// comparing two msg/s samples, which disagree when the runner gets busier
// between them. It queues 2,000 distinct packets at the first commit and
// requires:
//   - that the prune held the writer at most 38 % of the time while ingest
//     had work (issue1253MaxPruneShare). Without the yield it holds nearly
//     all of it. Both numbers come from the same intervals: the sum of the
//     prune's actual writer holds (BEGIN to COMMIT, as the writer stats
//     record them) and the wall time between the hooks of the batches
//     committed while messages were queued. The hook's own time, including
//     its waits for progress, is left out. A slower runner stretches both,
//     and a stalled consumer only adds time the prune did not hold;
//   - that every queued job ran exactly once: none twice by the end of the
//     pass, and each once after the queue is drained. At full speed a lost
//     job fails as soon as ingest goes idle short of 2,000;
//   - that ingest really gets the writer while the prune yields: at full
//     speed at least issue1253MinPerBatch messages per batch. A prune that
//     waits long enough but keeps the writer through the wait starves
//     ingest to one message per batch, and its writer share does not show it.
//
// It asks for no more messages than that (#1510): how many are stored
// depends on how slow ingest is next to the prune on the runner, not on the
// prune. The "slow ingest" run keeps it that way.
//
// issue1253MaxPruneShare is the most writer time the startup pass may hold
// while ingest has work. pruneYieldRatio 5 measures 15-17 %, ratio 2 29-33 %.
// A prune that takes half the writer measures 45-50 % here: a one-hold yield
// (ratio 1), or a hold 5x longer than the one the yield is sized on. With one
// Go worker, ratio 1 measures 41-42 %. A limit of exactly 50 % would pass
// those by chance, so the limit sits between ratio 2 and ratio 1.
const issue1253MaxPruneShare = 0.38

// issue1253SlowIngestPerBatch is how many messages the "slow ingest" run
// lets the consumer complete per committed prune batch until the pass ends
// (#1510). A CI runner stored 18.6 per batch while the prune held the writer
// 19 % of the time; 10 is a runner twice as slow, independent of how fast
// this machine is.
const issue1253SlowIngestPerBatch = 10

// issue1253MinPerBatch is the fewest messages per prune batch the "full
// speed" run accepts. The hook itself waits for one, so a starved ingest
// gets exactly one. The slowest runner seen stored 18.6 (#1510).
const issue1253MinPerBatch = 3

func TestIssue1253IngestThroughputDuringStartupPass(t *testing.T) {
	if testing.Short() {
		t.Skip("throughput measurement")
	}
	t.Run("full speed", func(t *testing.T) { issue1253ThroughputPass(t, 0) })
	t.Run("slow ingest", func(t *testing.T) { issue1253ThroughputPass(t, issue1253SlowIngestPerBatch) })
}

// issue1253ThroughputBacklog is the backlog of the throughput runs: 20 prune
// batches, enough intervals to measure the share. Under -race the pure-Go
// SQLite driver makes one interval take about 15 s (#1510), so a longer pass
// costs minutes and tests nothing more.
const issue1253ThroughputBacklog = 20 * pruneBatchTransmissions

// issue1253ThroughputPass runs the startup pass over
// issue1253ThroughputBacklog aged transmissions against 2,000 queued
// messages. With perBatch > 0 a message
// waits for a token, and every committed batch hands out perBatch of them,
// until the pass ends; the consumer counts as busy while it waits, so the
// prune still yields.
func issue1253ThroughputPass(t *testing.T, perBatch int) {
	store := openPruneStore(t, "issue1253-throughput.db")
	seedIssue1253BacklogN(t, store, issue1253ThroughputBacklog)
	const msgs = 2000
	const fullBatches = issue1253ThroughputBacklog / pruneBatchTransmissions
	// stallLimit bounds a wait for one completion, during the pass and
	// during the drain after it, and twice it a wait for one prune batch.
	// It is far above the 8 s consumer pause #1423 requires to pass.
	const stallLimit = time.Minute
	// idleConfirm is how long the queue must stay empty, with no completion,
	// before a missing message counts as a lost job. It covers the moment
	// between the consumer taking a job and marking itself running.
	const idleConfirm = 50 * time.Millisecond
	buf := NewIngestBuffer(msgs)
	buf.Start()
	tokens, opened := make(chan struct{}, msgs), make(chan struct{})
	var openOnce sync.Once
	open := func() { openOnce.Do(func() { close(opened) }) }
	t.Cleanup(open)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var stored, committed atomic.Int64 // committed: prune batches, for the bound on the pass
	runs := make([]atomic.Int32, msgs) // runs[i]: how often job i ran
	progress := make(chan struct{}, 1)
	var batches, busyBatches int
	var sawBusy bool
	during := int64(-1)
	var abort string // set by the hook when it stops the pass; read after openIngest returns
	var pruneHold, window time.Duration
	var lastExit time.Time
	lastCount, _ := issue1253LastPruneHold()
	stop := func(format string, args ...any) {
		during = stored.Load()
		abort = fmt.Sprintf(format, args...)
		cancel()
	}
	pruneBatchCommittedHook = func() {
		entry := time.Now()
		defer func() { lastExit = time.Now() }()
		batches++
		committed.Add(1)
		count, hold := issue1253LastPruneHold()
		if count != lastCount+1 {
			t.Errorf("batch %d: the writer stats recorded %d prune transactions since the previous batch, want 1", batches, count-lastCount)
		}
		lastCount = count
		if batches == 1 {
			// A single Go worker can run several jobs while waking this
			// hook. Also check that the real yield consulted the busy
			// probe installed by openIngest. Only the prune uses it here.
			if probe := store.ingestBusy; probe != nil {
				store.ingestBusy = func() bool {
					busy := probe()
					sawBusy = sawBusy || busy
					return busy
				}
			}
			for i := range msgs {
				buf.Submit(func() {
					if perBatch > 0 {
						select {
						case <-tokens:
						case <-opened:
						}
					}
					handleMessage(store, "test", MQTTSource{Name: "test"}, issue1253Packet(i), nil, nil, &Config{})
					runs[i].Add(1)
					stored.Add(1)
					// Only the first completion since the previous hook needs
					// to wake the prune. Never block the consumer.
					select {
					case progress <- struct{}{}:
					default:
					}
				})
			}
		}
		for range perBatch {
			tokens <- struct{}{} // never blocks: about 20 hooks hand out far fewer than msgs
		}

		n := stored.Load()
		if batches == fullBatches {
			during = n // the runner decides the number (#1510); only a floor is checked
		}
		if batches >= fullBatches || n >= msgs {
			return // a job that ran twice fails on runs below
		}
		if batches > 1 {
			// Messages were queued from the previous hook to this one, so
			// the whole interval counts: this batch's hold lies inside it.
			busyBatches++
			pruneHold += hold
			window += entry.Sub(lastExit)
		}
		// Start after the first completed job. If the consumer later stalls,
		// don't spend the remaining batches waiting for it to be scheduled.
		// One completion releases the hook.
		deadline := time.NewTimer(stallLimit)
		defer deadline.Stop()
		poll := time.NewTicker(idleConfirm)
		defer poll.Stop()
		idleAt := int64(-1)
		for {
			select {
			case <-progress:
				return
			case <-deadline.C:
				stop("no ingest progress for %v at prune batch %d: stored %d of %d messages", stallLimit, batches, stored.Load(), msgs)
				return
			case <-poll.C:
				// Busy first: once the consumer is idle, every job it ran
				// has counted itself.
				idle := !buf.Busy()
				n := stored.Load()
				if !idle || n != idleAt {
					idleAt = -1
					if idle {
						idleAt = n
					}
					continue
				}
				stop("ingest went idle with %d of %d messages stored at prune batch %d: a queued job was lost", n, msgs, batches)
				return
			}
		}
	}
	t.Cleanup(func() { pruneBatchCommittedHook = nil })

	// The bound is on progress, not on the total (#1510): a batch interval
	// takes ~60 ms here and ~15 s under -race. The hook waits stallLimit at
	// most for ingest, so a pass that commits no batch for twice that is
	// stuck.
	done := openIngest(ctx, store, issue1253Config(), TableRetention{}, 0, buf, nil)
	for seen, ended := int64(0), false; !ended; {
		select {
		case <-done:
			ended = true
		case <-time.After(2 * stallLimit):
			if n := committed.Load(); n != seen {
				seen = n
				continue
			}
			// Stop the pass first, so it does not run on into the next
			// subtest's hook. It stops at the next batch boundary.
			cancel()
			open()
			select {
			case <-done:
			case <-time.After(2 * stallLimit):
			}
			buf.Stop()
			t.Fatalf("the startup pass committed no batch for %v after batch %d: stored %d of %d messages", 2*stallLimit, seen, stored.Load(), msgs)
		}
	}
	// The consumer may still be working through the queue, but no job may
	// have run twice yet.
	_, twiceAtEnd, firstAtEnd := issue1253JobRuns(runs)
	open()
	// Stop drains the queue. Even a failed yield must not leave the
	// consumer writing to a closed DB, and a stuck consumer must fail here
	// rather than at the package timeout. The bound is on progress, not on
	// the total: a slow runner may have most messages left after the pass.
	buf.Stop()
	stall := time.NewTimer(stallLimit)
	defer stall.Stop()
	for drained := false; !drained; {
		select {
		case <-buf.Done():
			drained = true
		case <-progress:
			stall.Reset(stallLimit)
		case <-stall.C:
			msg := fmt.Sprintf("the ingest consumer completed no message for %v after the pass: stored %d of %d messages", stallLimit, stored.Load(), msgs)
			if abort != "" {
				msg += "; " + abort
			}
			t.Fatal(msg)
		}
	}
	if abort != "" {
		t.Fatal(abort)
	}

	share := 0.0
	if window > 0 {
		share = float64(pruneHold) / float64(window)
	}
	t.Logf("%d messages by full batch %d; %d batches committed while ingest was busy, the prune held the writer %v of %v (%.0f %%)",
		during, fullBatches, busyBatches, pruneHold.Round(time.Millisecond), window.Round(time.Millisecond), 100*share)
	if twiceAtEnd > 0 {
		t.Errorf("%d queued jobs had run more than once by the end of the pass (first: job %d); every job must run once", twiceAtEnd, firstAtEnd)
	}
	if lost, twice, first := issue1253JobRuns(runs); lost > 0 || twice > 0 {
		t.Errorf("after the queue drained, %d queued jobs never ran and %d ran more than once (first: job %d); every job must run once", lost, twice, first)
	}
	if !sawBusy {
		t.Error("the prune never checked for busy ingest between batches")
	}
	if busyBatches == 0 {
		t.Error("the pass committed no batch while ingest was saturated; it must keep draining")
	} else if share > issue1253MaxPruneShare {
		t.Errorf("the prune held the writer %v of %v (%.0f %%) across %d batches while ingest had work; want <= %.0f %% (pruneYieldRatio %d aims at about 1/6)",
			pruneHold.Round(time.Millisecond), window.Round(time.Millisecond), 100*share, busyBatches, 100*issue1253MaxPruneShare, pruneYieldRatio)
	}
	if perBatch == 0 && during < issue1253MinPerBatch*fullBatches {
		t.Errorf("ingest stored %d messages by full batch %d, want at least %d: about one per batch means the writer is not free while the prune yields", during, fullBatches, issue1253MinPerBatch*fullBatches)
	}
	if left := countAgedTransmissions(t, store); left != 0 {
		t.Errorf("%d aged transmissions left after the pass, want 0", left)
	}
	if n := countRows(t, store, "transmissions"); n != msgs {
		t.Errorf("transmissions after the pass = %d, want %d (every message stored)", n, msgs)
	}
}

// issue1253JobRuns counts the jobs that never ran and those that ran more
// than once, and returns the first job that ran more than once, or else the
// first that never ran (-1 if every job ran once).
func issue1253JobRuns(runs []atomic.Int32) (lost, twice, first int) {
	first, firstLost := -1, -1
	for i := range runs {
		switch n := runs[i].Load(); {
		case n == 0:
			lost++
			if firstLost < 0 {
				firstLost = i
			}
		case n > 1:
			twice++
			if first < 0 {
				first = i
			}
		}
	}
	if first < 0 {
		first = firstLost
	}
	return lost, twice, first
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
	// Even if the configured ratio changes, the yield must leave ingest
	// at least half the writer time: one hold or more for every hold taken.
	if d, want := time.Since(start), max(hold, time.Duration(pruneYieldRatio)*hold); d < want {
		t.Errorf("busy yield waited %v, want >= %v (at least 50%% writer time for ingest)", d, want)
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
