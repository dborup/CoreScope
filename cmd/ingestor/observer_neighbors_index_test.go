package main

import (
	"testing"

	"github.com/meshcore-analyzer/dbschema"
)

// #633 (owner decision on the #1209 review F1): the ingestor owns the schema,
// so its OpenStore adds the index on observer_neighbors(neighbor_pubkey) that
// the read-only server's neighbour count relies on. A new database gets it,
// and so does an existing one that recorded observer_neighbors_v1 before the
// index existed. The ingestor's own snapshot replace keeps working with it.
func TestObserverNeighborsPubkeyIndex_OpenStore(t *testing.T) {
	path := tempDBPath(t)
	hasIndex := func(s *Store) bool {
		t.Helper()
		var n int
		if err := s.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name = 'observer_neighbors'`,
			dbschema.ObserverNeighborsPubkeyIndex).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n == 1
	}

	s, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	if !hasIndex(s) {
		s.Close()
		t.Fatalf("new DB: OpenStore did not create %s", dbschema.ObserverNeighborsPubkeyIndex)
	}
	// An older database: the table and its migration marker exist, the
	// index does not.
	if _, err := s.db.Exec(`DROP INDEX ` + dbschema.ObserverNeighborsPubkeyIndex); err != nil {
		s.Close()
		t.Fatal(err)
	}
	s.Close()

	s, err = OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if !hasIndex(s) {
		t.Fatalf("existing DB: OpenStore did not add %s", dbschema.ObserverNeighborsPubkeyIndex)
	}

	const obs = "obs633idx"
	if err := s.UpsertObserver(obs, "Obs", "AAA", nil); err != nil {
		t.Fatal(err)
	}
	at := "2026-12-07T09:00:00Z"
	if err := s.TouchObserverNeighborsReport(obs, at); err != nil {
		t.Fatal(err)
	}
	entries := []ObserverNeighborEntry{{Pubkey: neighborsTotalKey(1), Status: "responded"}, {Pubkey: neighborsTotalKey(2), Status: "timeout"}}
	if err := s.ReplaceObserverNeighbors(obs, entries, at, nil); err != nil {
		t.Fatalf("ReplaceObserverNeighbors with the index: %v", err)
	}
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM observer_neighbors INDEXED BY `+dbschema.ObserverNeighborsPubkeyIndex+` WHERE neighbor_pubkey = ?`, neighborsTotalKey(2)).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("rows found through the index = %d, want 1", n)
	}
}
