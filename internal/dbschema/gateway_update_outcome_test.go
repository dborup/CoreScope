package dbschema

import (
	"testing"
)

// gatewayUpdateOutcomeColumns are what became of an update the Scout
// answered started (contract §6, §9), in the order they are added: outcome
// last, so a server that reads them probes outcome.
var gatewayUpdateOutcomeColumns = []string{"firmware_before", "firmware_after", "outcome_at", "outcome"}

// A fresh database has the outcome's columns on the log.
func TestGatewaySchemaAddsTheUpdateOutcome(t *testing.T) {
	db := minimalDB(t)
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	for _, col := range gatewayUpdateOutcomeColumns {
		if has, err := TableHasColumn(db, "gateway_log", col); err != nil || !has {
			t.Fatalf("gateway_log.%s missing (%v)", col, err)
		}
	}
	// They come after started_at, outcome last of them (a later step's
	// columns may follow).
	rows, err := db.Query(`SELECT name FROM pragma_table_info('gateway_log') ORDER BY cid`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var names []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			t.Fatal(err)
		}
		names = append(names, n)
	}
	o := -1
	for i, n := range names {
		if n == "outcome" {
			o = i
		}
	}
	if o < 4 || names[o-4] != "started_at" {
		t.Fatalf("columns %v", names)
	}
}

// A log from before the outcome (started_at in, the outcome not yet) gets
// the columns on the next start, its rows kept, with no outcome; an older
// binary's insert, which names none of them, still works.
func TestGatewaySchemaAddsTheOutcomeToAnOlderLog(t *testing.T) {
	db := minimalDB(t)
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	for i := len(gatewayUpdateOutcomeColumns) - 1; i >= 0; i-- {
		if _, err := db.Exec(`ALTER TABLE gateway_log DROP COLUMN ` + gatewayUpdateOutcomeColumns[i]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route,
		payload_type, len, packet_hash, status, kind, started_at) VALUES ('u', 1, 1, '', 'O', '', 's', -1, -1, 0, '',
		'started', 'update', 5)`); err != nil {
		t.Fatal(err)
	}
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	var status string
	var started *int64
	var before, after, outcome *string
	var outcomeAt *int64
	if err := db.QueryRow(`SELECT status, started_at, firmware_before, firmware_after, outcome, outcome_at
		FROM gateway_log WHERE id = 'u'`).Scan(&status, &started, &before, &after, &outcome, &outcomeAt); err != nil {
		t.Fatal(err)
	}
	if status != "started" || started == nil || *started != 5 || before != nil || after != nil || outcome != nil || outcomeAt != nil {
		t.Fatalf("row after the migration: %s %v %v %v %v %v", status, started, before, after, outcome, outcomeAt)
	}
	// An older binary's insert names none of the new columns.
	if _, err := db.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route,
		payload_type, len, packet_hash, status, kind, site_admin, started_at) VALUES ('v', 2, 1, '', 'O', '', 's', -1,
		-1, 0, '', 'published', 'update', NULL, NULL)`); err != nil {
		t.Fatalf("an older binary's insert: %v", err)
	}
	// Running the migration again changes nothing.
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
}
