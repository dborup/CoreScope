package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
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
	ts := time.Now().UTC().AddDate(0, 0, -40).Format(time.RFC3339)
	tx, err := store.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i < ?)
		INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json)
		SELECT 'AA', 'backlog-' || i, ?, 0, 1, 1, '{}' FROM c`, issue1253BacklogTx, ts); err != nil {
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

// TestOpenIngestDoesNotWaitForStartupPrune (#1253): with a large retention
// backlog, a packet that arrived during startup is stored while the startup
// prune is still running, not after it. On master the pass ran before the
// ingest buffer opened, so the packet was stored only once every aged row
// was gone (~35 min on a test instance with 185k rows to delete).
func TestOpenIngestDoesNotWaitForStartupPrune(t *testing.T) {
	store := openPruneStore(t, "issue1253-open.db")
	seedIssue1253Backlog(t, store)

	buf := NewIngestBuffer(16)
	buf.Start()
	t.Cleanup(buf.Stop)

	// Buffered before the gate opens, as a packet received during startup is.
	agedLeftWhenStored := make(chan int, 1)
	buf.Submit(func() {
		msg := newMockMsg("meshcore/SJC/obs1/packets", `{"raw":"0A00D69FD7A5A7475DB07337749AE61FA53A4788E976","origin":"obs1"}`)
		handleMessage(store, "test", MQTTSource{Name: "test"}, msg, nil, nil, &Config{})
		// Not countAgedTransmissions: t.Fatalf must not run on this goroutine.
		left := -1
		cutoff := time.Now().UTC().AddDate(0, 0, -30).Format(time.RFC3339)
		_ = store.db.QueryRow(`SELECT COUNT(*) FROM transmissions WHERE first_seen < ?`, cutoff).Scan(&left)
		agedLeftWhenStored <- left
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	doneCh := make(chan (<-chan struct{}), 1)
	opened := time.Now()
	go func() { doneCh <- openIngest(ctx, store, issue1253Config(), TableRetention{}, 0, buf) }()

	select {
	case left := <-agedLeftWhenStored:
		if left < 0 {
			t.Fatal("counting the aged transmissions failed")
		}
		if left == 0 {
			t.Fatalf("the packet was stored only after the startup prune had deleted the whole backlog (%d rows); it must not wait for it", issue1253BacklogTx)
		}
		t.Logf("packet stored %v after opening ingest, %d of %d aged transmissions still to prune", time.Since(opened), left, issue1253BacklogTx)
	case <-time.After(5 * time.Second):
		t.Fatal("the packet was not stored within 5 s of opening ingest")
	}

	var done <-chan struct{}
	select {
	case done = <-doneCh:
	case <-time.After(60 * time.Second):
		t.Fatal("openIngest did not return")
	}
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		t.Fatal("the startup prune did not finish")
	}
	t.Logf("startup prune of %d transmissions finished %v after opening ingest", issue1253BacklogTx, time.Since(opened))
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
	done := openIngest(ctx, store, issue1253Config(), TableRetention{}, 0, buf)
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
