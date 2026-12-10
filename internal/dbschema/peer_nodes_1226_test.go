package dbschema

import "testing"

// #1226 M3a: peer_nodes holds node lists fetched from peer CoreScope
// instances. Apply creates it once (idempotent, recorded in _migrations);
// AssertReady never requires it, so a server that starts first keeps running.
func TestApplyCreatesPeerNodesTable1226(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	for i := 0; i < 2; i++ {
		if err := Apply(db, nil); err != nil {
			t.Fatalf("Apply run %d: %v", i+1, err)
		}
	}
	for _, col := range []string{"source", "public_key", "name", "role", "lat", "lon", "last_seen", "fetched_at"} {
		if has, err := TableHasColumn(db, "peer_nodes", col); err != nil || !has {
			t.Fatalf("peer_nodes.%s missing (err=%v)", col, err)
		}
	}
	if has, err := TableHasColumn(db, "peer_node_fetches", "attempted_at"); err != nil || !has {
		t.Fatalf("peer_node_fetches.attempted_at missing (err=%v)", err)
	}
	var marker string
	if err := db.QueryRow(`SELECT name FROM _migrations WHERE name = ?`, PeerNodesMigration).Scan(&marker); err != nil {
		t.Fatalf("migration marker %q not recorded: %v", PeerNodesMigration, err)
	}
	// (source, public_key) is the key: a duplicate within a source fails.
	ins := `INSERT INTO peer_nodes (source, public_key, role, fetched_at) VALUES (?, ?, 'repeater', '2026-12-09T00:00:00Z')`
	if _, err := db.Exec(ins, "a", "k"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ins, "b", "k"); err != nil {
		t.Fatalf("same key under another source: %v", err)
	}
	if _, err := db.Exec(ins, "a", "k"); err == nil {
		t.Fatal("duplicate (source, public_key) accepted")
	}
}

func TestAssertReady_PeerNodesOptional1226(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DROP TABLE peer_nodes`); err != nil {
		t.Fatal(err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady must not require peer_nodes: %v", err)
	}
}
