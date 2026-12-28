package dbschema

import (
	"strings"
	"testing"
)

// Updates through MeshView (Scout, contract §9): an update message has a
// log row of its own (kind 'update'). started_at is when the Scout
// answered started, for the per-Scout limit, and a partial index keeps
// the runner's two reads of a Scout's update rows to those rows.
func TestGatewaySchemaAddsTheUpdateLog(t *testing.T) {
	db := minimalDB(t)
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	if has, err := TableHasColumn(db, "gateway_log", "started_at"); err != nil || !has {
		t.Fatalf("gateway_log.started_at missing (%v)", err)
	}
	var def string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_gateway_log_update'`).Scan(&def); err != nil {
		t.Fatalf("idx_gateway_log_update missing: %v", err)
	}
	if want := `CREATE INDEX idx_gateway_log_update ON gateway_log(observer) WHERE kind = 'update'`; strings.Join(strings.Fields(def), " ") != want {
		t.Fatalf("index %q, want %q", def, want)
	}
}

// A log table from before gets the column on the next start, its rows
// kept, with no start time.
func TestGatewaySchemaAddsStartedAtToAnOlderLog(t *testing.T) {
	db := minimalDB(t)
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DROP INDEX idx_gateway_log_update`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`ALTER TABLE gateway_log DROP COLUMN started_at`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route,
		payload_type, len, packet_hash, status) VALUES ('a', 1, 1, 'x', 'O', 't', 's', 2, 0, 22, 'h', 'sent')`); err != nil {
		t.Fatal(err)
	}
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	var status string
	var started *int64
	if err := db.QueryRow(`SELECT status, started_at FROM gateway_log WHERE id = 'a'`).Scan(&status, &started); err != nil {
		t.Fatal(err)
	}
	if status != "sent" || started != nil {
		t.Fatalf("status %q started_at %v after the migration", status, started)
	}
}
