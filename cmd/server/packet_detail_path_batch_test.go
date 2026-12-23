package main

import (
	"fmt"
	"reflect"
	"testing"
)

func TestPacketDetailBatchesObservationPaths(t *testing.T) {
	s := batch2224Store(t, true)
	s.config = &Config{}
	s.config.SetNodeBlacklist([]string{hidPK})
	tx := &StoreTx{ID: 1, Hash: "detail"}
	s.byTxID = map[int]*StoreTx{tx.ID: tx}
	s.byHash = map[string]*StoreTx{tx.Hash: tx}

	add := func(id int, path string, resolved any) {
		t.Helper()
		obs := &StoreObs{ID: id, TransmissionID: tx.ID, PathJSON: path}
		tx.Observations = append(tx.Observations, obs)
		if _, err := s.db.conn.Exec(`INSERT INTO observations VALUES (?, ?, ?, ?)`, id, tx.ID, path, resolved); err != nil {
			t.Fatal(err)
		}
	}
	add(-1, `["c0","aa","bb"]`, nil) // Longest, but unresolved until backfill.
	add(0, `["c0","aa"]`, " "+hopRP(hidPK, visPK))
	add(1, `["aa"]`, hopRP(visPK))
	for id := 2; id <= resolvedPathBatchSize+2; id++ {
		add(id, `["aa"]`, nil)
	}

	checkReads := func(t *testing.T, want int) {
		t.Helper()
		if got := len(bulkTestQueryLog()); got != want {
			t.Fatalf("got %d path queries, want %d", got, want)
		}
	}
	checkPath := func(t *testing.T, row map[string]any, want []*string) {
		t.Helper()
		got, present := row["resolved_path"]
		if (want == nil && present) || (want != nil && !reflect.DeepEqual(got, want)) {
			t.Errorf("observation %v resolved_path = %#v, want %#v", row["id"], got, want)
		}
	}
	checkObservations := func(t *testing.T, observations []map[string]any) {
		t.Helper()
		if len(observations) != len(tx.Observations) {
			t.Fatalf("got %d observations, want %d", len(observations), len(tx.Observations))
		}
		checkPath(t, observations[0], nil)
		checkPath(t, observations[1], []*string{nil, str2224(visPK)})
		checkPath(t, observations[2], []*string{str2224(visPK)})
		checkPath(t, observations[len(observations)-1], nil)
	}

	for _, test := range []struct {
		name   string
		detail func() map[string]any
	}{
		{"id", func() map[string]any { return s.GetTransmissionByID(tx.ID) }},
		{"hash", func() map[string]any { return s.GetPacketByHash(tx.Hash) }},
	} {
		t.Run(test.name, func(t *testing.T) {
			resetLRU(s)
			resetBulkTestQueryLog()
			detail := test.detail()
			checkReads(t, 4) // Two canonical lookups and two observation batches.
			checkPath(t, detail, []*string{nil, str2224(visPK)})
			observations, _ := detail["observations"].([]map[string]any)
			checkObservations(t, observations)
		})
	}
	resetLRU(s)
	resetBulkTestQueryLog()
	observations := s.GetObservationsForHash(tx.Hash)
	checkReads(t, 2)
	checkObservations(t, observations)

	// Missing paths were not cached. They can all be returned as soon as the
	// ingestor backfills them, including the canonical longest observation.
	if _, err := s.db.conn.Exec(`UPDATE observations SET resolved_path = ? WHERE resolved_path IS NULL`, hopRP(hidPK, visPK)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.conn.Exec(`UPDATE observations SET resolved_path = ? WHERE id = -1`, hopRP(hidPK, visPK, "cc33cc33")); err != nil {
		t.Fatal(err)
	}
	longestPath := []*string{nil, str2224(visPK), str2224("cc33cc33")}
	resetBulkTestQueryLog()
	observations = s.GetObservationsForHash(tx.Hash)
	checkReads(t, 2)
	checkPath(t, observations[0], longestPath)
	checkPath(t, observations[len(observations)-1], []*string{nil, str2224(visPK)})
	resetBulkTestQueryLog()
	checkPath(t, s.GetTransmissionByID(tx.ID), longestPath)
	checkPath(t, s.GetPacketByHash(tx.Hash), longestPath)
	checkPath(t, s.GetObservationsForHash(tx.Hash)[1], []*string{nil, str2224(visPK)})
	checkReads(t, 0)

	// Redaction is a property of the response, never of the cached path.
	s.config.SetNodeBlacklist(nil)
	checkPath(t, s.GetObservationsForHash(tx.Hash)[1], []*string{str2224(hidPK), str2224(visPK)})
	checkReads(t, 0)
}

// A run of observation jobs is batched from minBatchedObservationPaths on, and
// a canonical job after it keeps its own lookup.
func TestResolvedPathJobRuns(t *testing.T) {
	s := batch2224Store(t, true)
	const n = 8 // minBatchedObservationPaths, spelled out: changing it is a perf decision
	for id := 1; id <= 2*n; id++ {
		if _, err := s.db.conn.Exec(`INSERT INTO observations VALUES (?, 1, '["aa"]', ?)`, id, hopRP(visPK)); err != nil {
			t.Fatal(err)
		}
	}
	canonical := &StoreObs{ID: 2 * n, TransmissionID: 1, PathJSON: `["aa"]`}
	for _, test := range []struct {
		name          string
		before, after int // observation jobs around the canonical job
		batch         bool
		reads         int
	}{
		{"short run", n - 1, 0, true, n - 1 + 1},
		{"batched run", n, 0, true, 1 + 1},
		{"both sides", n, n - 1, true, 1 + 1 + n - 1},
		{"not opted in", n, 0, false, n + 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			resetLRU(s)
			got := make([][]*string, test.before+1+test.after)
			jobs := make([]resolvedPathJob, len(got))
			id := 0
			for i := range jobs {
				if i == test.before {
					jobs[i] = resolvedPathJob{forTx: true, txID: 1, observations: []*StoreObs{canonical}}
				} else {
					id++
					jobs[i] = resolvedPathJob{obsID: id}
				}
				jobs[i].set = func(rp []*string) { got[i] = rp }
			}
			resetBulkTestQueryLog()
			s.applyResolvedPathJobs(jobs, test.batch)
			if reads := len(bulkTestQueryLog()); reads != test.reads {
				t.Errorf("got %d path queries, want %d", reads, test.reads)
			}
			for i, rp := range got {
				if !reflect.DeepEqual(rp, []*string{str2224(visPK)}) {
					t.Errorf("job %d of %d: %#v", i, len(got), rp)
				}
			}
		})
	}
}

// Only the rows the LRU does not hold count towards a batch (#1560 review): a
// warm packet with a few unresolved rows, which are never cached, reads those
// by primary key.
func TestResolvedPathJobFewMisses(t *testing.T) {
	s := batch2224Store(t, true)
	const n, few = 20, 7 // one below minBatchedObservationPaths
	for id := 1; id <= n; id++ {
		if _, err := s.db.conn.Exec(`INSERT INTO observations VALUES (?, 1, '["aa"]', ?)`, id, hopRP(visPK)); err != nil {
			t.Fatal(err)
		}
	}
	read := func(want int) {
		t.Helper()
		got := make([][]*string, n)
		jobs := make([]resolvedPathJob, n)
		for i := range jobs {
			jobs[i] = resolvedPathJob{obsID: i + 1, set: func(rp []*string) { got[i] = rp }}
		}
		resetBulkTestQueryLog()
		s.applyResolvedPathJobs(jobs, true)
		if reads := len(bulkTestQueryLog()); reads != want {
			t.Errorf("got %d path queries, want %d", reads, want)
		}
		for i, rp := range got {
			if i >= few && !reflect.DeepEqual(rp, []*string{str2224(visPK)}) {
				t.Errorf("job %d: %#v", i, rp)
			}
		}
	}
	read(1)
	if _, err := s.db.conn.Exec(`UPDATE observations SET resolved_path = NULL WHERE id <= ?`, few); err != nil {
		t.Fatal(err)
	}
	resetLRU(s)
	read(1)   // cold: every row is a miss
	read(few) // warm: only the unresolved rows
}

// A warm packet reads its few uncached rows one by one, and those rows are
// redacted like the batched ones (#1584, #1560 review N3). The rows were
// unresolved when the LRU was warmed, so they are not cached; the ingestor
// then backfills them with a path through a hidden node. The query count
// shows which branch served them.
func TestPacketDetailRedactsFewBackfilledPaths(t *testing.T) {
	const n = 10 // one run of observation jobs, at least minBatchedObservationPaths
	for _, test := range []struct {
		misses, reads int
	}{
		{1, 1},
		{7, 7}, // the most rows read one by one
		{8, 1}, // the same cover for the batch query
	} {
		t.Run(fmt.Sprintf("%d misses", test.misses), func(t *testing.T) {
			s := batch2224Store(t, true)
			s.config = &Config{}
			s.config.SetNodeBlacklist([]string{hidPK})
			tx := &StoreTx{ID: 1, Hash: "warm"}
			s.byTxID = map[int]*StoreTx{tx.ID: tx}
			s.byHash = map[string]*StoreTx{tx.Hash: tx}
			for id := 1; id <= n; id++ {
				var resolved any
				if id > test.misses {
					resolved = hopRP(visPK)
				}
				tx.Observations = append(tx.Observations, &StoreObs{ID: id, TransmissionID: tx.ID, PathJSON: `["aa"]`})
				if _, err := s.db.conn.Exec(`INSERT INTO observations VALUES (?, ?, '["aa"]', ?)`, id, tx.ID, resolved); err != nil {
					t.Fatal(err)
				}
			}
			check := func(observations []map[string]any) {
				t.Helper()
				if len(observations) != n {
					t.Fatalf("got %d observations, want %d", len(observations), n)
				}
				for _, row := range observations {
					want := []*string{str2224(visPK)}
					if id, ok := row["id"].(int); !ok {
						t.Fatalf("observation id = %#v", row["id"])
					} else if id <= test.misses {
						want = []*string{nil, str2224(visPK)}
					}
					if got := row["resolved_path"]; !reflect.DeepEqual(got, want) {
						t.Errorf("observation %v resolved_path = %#v, want %#v", row["id"], got, want)
					}
				}
			}

			s.GetObservationsForHash(tx.Hash) // Warm the LRU; unresolved rows are not cached.
			if _, err := s.db.conn.Exec(`UPDATE observations SET resolved_path = ? WHERE resolved_path IS NULL`, hopRP(hidPK, visPK)); err != nil {
				t.Fatal(err)
			}
			resetBulkTestQueryLog()
			observations := s.GetObservationsForHash(tx.Hash)
			if got := len(bulkTestQueryLog()); got != test.reads {
				t.Fatalf("got %d path queries, want %d", got, test.reads)
			}
			check(observations)
			check(s.GetObservationsForHash(tx.Hash)) // Now cached: LRU hits are redacted too.
		})
	}
}
