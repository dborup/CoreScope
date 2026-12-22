package main

import (
	"context"
	"testing"
	"time"
)

// The server sends the browser every log row whose seq is above the last
// it sent. A prune that dropped the row with the highest seq would let the
// next row take a seq the server has already sent, and that row would never
// reach the browser. The prune keeps that row, whatever its age.
func TestGatewayPruneNeverLetsASeqComeAgain(t *testing.T) {
	r := newGwRig(t)
	old := r.clock.Add(-31 * 24 * time.Hour).Unix()
	recent := r.clock.Add(-29 * 24 * time.Hour).Unix()
	maxSeq := func() int { return r.count(`SELECT COALESCE(MAX(seq), 0) FROM gateway_log`) }

	// Every row is old: the newest stays, the rest go.
	seedSent(t, r.store, 3, gwAccount, gwObserver, old)
	before := maxSeq()
	r.runner.Prune(context.Background())
	if n := r.count(`SELECT COUNT(*) FROM gateway_log`); n != 1 {
		t.Fatalf("%d rows left, want only the newest", n)
	}
	if got := maxSeq(); got != before {
		t.Fatalf("max seq %d after the prune, want %d", got, before)
	}
	seedSent(t, r.store, 1, gwAccount, gwObserver, recent)
	if got := maxSeq(); got != before+1 {
		t.Fatalf("the next row has seq %d, want %d (above every seq before the prune)", got, before+1)
	}

	// The row changed last is old, rows changed before it are not (a status
	// change gives an old row the next seq): it stays too.
	seedSent(t, r.store, 1, gwAccount, gwObserver, old)
	before = maxSeq()
	r.runner.Prune(context.Background())
	if got := maxSeq(); got != before {
		t.Fatalf("max seq %d after the prune, want %d: the row changed last was pruned", got, before)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE created_at < ?`, r.clock.Add(-30*24*time.Hour).Unix()); n != 1 {
		t.Fatalf("%d old rows left, want only the one changed last", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log`); n != 2 {
		t.Fatalf("%d rows left, want the recent one and the one changed last", n)
	}
}
