package dbschema

import (
	"strings"
	"testing"
)

// #633 M0: observers.last_neighbors_total is owned by Apply (the ingestor is
// its only writer). It is optional for the server (#1208 review N1): the
// server detects it through a self-healing schema flag, so AssertReady must
// not require it, or a server that starts before the ingestor's Apply exits.
func TestObserversLastNeighborsTotal_AppliedNotAsserted(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()

	if err := Apply(db, nil); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	has, err := TableHasColumn(db, "observers", "last_neighbors_total")
	if err != nil {
		t.Fatal(err)
	}
	if !has {
		t.Fatal("after Apply: observers.last_neighbors_total missing")
	}
	// Idempotent: a second Apply must not try to add it again.
	if err := Apply(db, nil); err != nil {
		t.Fatalf("second Apply: %v", err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady after Apply: %v", err)
	}

	// A DB that has everything else but not this column is still ready.
	if _, err := db.Exec(`ALTER TABLE observers DROP COLUMN last_neighbors_total`); err != nil {
		t.Fatalf("drop column: %v", err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady without observers.last_neighbors_total = %v, want ready (optional column)", err)
	}
}

// #633 (owner decision on the #1209 review F1): the server counts the
// snapshot rows of hidden neighbour keys with `neighbor_pubkey IN (…)`. The
// primary key starts with observer_id, so without this index that is a full
// scan. Apply adds it on every run, also to a database that recorded
// observer_neighbors_v1 before the index existed.
func TestObserverNeighborsPubkeyIndex(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()

	var logs []string
	logf := func(f string, a ...interface{}) { logs = append(logs, f) }
	hasIndex := func() bool {
		t.Helper()
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name = 'observer_neighbors'`, ObserverNeighborsPubkeyIndex).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n == 1
	}
	created := func() int {
		n := 0
		for _, l := range logs {
			if strings.Contains(l, "on observer_neighbors(neighbor_pubkey)") {
				n++
			}
		}
		return n
	}

	if err := Apply(db, logf); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if !hasIndex() {
		t.Fatalf("after Apply: %s missing", ObserverNeighborsPubkeyIndex)
	}
	if created() != 1 {
		t.Fatalf("first Apply logged the index %d times, want 1", created())
	}

	// The count's query uses it instead of scanning the table.
	rows, err := db.Query(`EXPLAIN QUERY PLAN SELECT observer_id, COUNT(*) FROM observer_neighbors WHERE neighbor_pubkey IN (?, ?) GROUP BY observer_id`, "aa", "bb")
	if err != nil {
		t.Fatal(err)
	}
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	rows.Close()
	if !strings.Contains(strings.Join(plan, "\n"), ObserverNeighborsPubkeyIndex) {
		t.Fatalf("query plan does not use %s:\n%s", ObserverNeighborsPubkeyIndex, strings.Join(plan, "\n"))
	}

	// Idempotent: a second Apply neither fails nor logs a new index.
	logs = nil
	if err := Apply(db, logf); err != nil {
		t.Fatalf("second Apply: %v", err)
	}
	if created() != 0 {
		t.Fatalf("second Apply logged the index again: %v", logs)
	}

	// A database from before the index (observer_neighbors_v1 recorded,
	// index absent) gets it on the next Apply.
	if _, err := db.Exec(`DROP INDEX ` + ObserverNeighborsPubkeyIndex); err != nil {
		t.Fatal(err)
	}
	if err := Apply(db, logf); err != nil {
		t.Fatalf("Apply after drop: %v", err)
	}
	if !hasIndex() {
		t.Fatalf("Apply on a database with observer_neighbors_v1 recorded did not add %s", ObserverNeighborsPubkeyIndex)
	}
}
