package main

// #1607: the committed E2E fixture (test-fixtures/e2e-fixture.db) must be a
// database the current ingestor can write to. The ingestor creates
// idx_observations_dedup only together with the observations table, so a
// fixture whose observations table predates the index never gets it, and
// every observation insert fails with "ON CONFLICT clause does not match any
// PRIMARY KEY or UNIQUE constraint" (logged as non-fatal, the row is lost).
//
// These tests compare the fixture, after the ingestor has opened it and run
// all its migrations, with a database the ingestor creates from nothing. A
// table, column or index the fresh database has and the fixture does not is
// one the ingestor cannot add to an existing database by itself, so the
// fixture (or scripts/capture-fixture.sh, which makes it) must carry it.

import (
	"database/sql"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

const (
	e2eFixturePath     = "../../test-fixtures/e2e-fixture.db"
	captureFixturePath = "../../scripts/capture-fixture.sh"
)

// dbShape is the part of a schema an ingestor write depends on: the tables,
// their column names and the indexes with their definitions.
type dbShape struct {
	tables  map[string]bool
	columns map[string]bool   // "table.column"
	indexes map[string]string // "table.index" → normalised CREATE INDEX
}

var (
	reIfNotExists = regexp.MustCompile(`(?i)\s+IF\s+NOT\s+EXISTS`)
	reSpaces      = regexp.MustCompile(`\s+`)
)

func normaliseIndexSQL(s string) string {
	s = reIfNotExists.ReplaceAllString(s, "")
	return strings.TrimSpace(reSpaces.ReplaceAllString(s, " "))
}

func readShape(t *testing.T, path string) dbShape {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer db.Close()
	sh := dbShape{tables: map[string]bool{}, columns: map[string]bool{}, indexes: map[string]string{}}
	rows, err := db.Query(`SELECT type, name, tbl_name, COALESCE(sql, '') FROM sqlite_master
		WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%'`)
	if err != nil {
		t.Fatalf("read sqlite_master of %s: %v", path, err)
	}
	var tables []string
	for rows.Next() {
		var typ, name, tbl, def string
		if err := rows.Scan(&typ, &name, &tbl, &def); err != nil {
			t.Fatal(err)
		}
		if typ == "table" {
			sh.tables[name] = true
			tables = append(tables, name)
		} else {
			sh.indexes[tbl+"."+name] = normaliseIndexSQL(def)
		}
	}
	rows.Close()
	for _, tbl := range tables {
		cols, err := db.Query(`SELECT name FROM pragma_table_info(?)`, tbl)
		if err != nil {
			t.Fatalf("table_info(%s): %v", tbl, err)
		}
		for cols.Next() {
			var c string
			if err := cols.Scan(&c); err != nil {
				t.Fatal(err)
			}
			sh.columns[tbl+"."+c] = true
		}
		cols.Close()
		for k, v := range constraintIndexes(t, db, tbl) {
			sh.indexes[k] = v
		}
	}
	return sh
}

// constraintIndexes returns the indexes SQLite makes for a table's inline
// UNIQUE and non-integer PRIMARY KEY constraints (sqlite_autoindex_*, which
// sqlite_master lists without SQL). The ingestor's ON CONFLICT targets such
// as transmissions(hash) and nodes(public_key) depend on them. They are keyed
// by their columns, because their names only number them.
func constraintIndexes(t *testing.T, db *sql.DB, tbl string) map[string]string {
	t.Helper()
	rows, err := db.Query(`SELECT name FROM pragma_index_list(?) WHERE origin IN ('u', 'pk')`, tbl)
	if err != nil {
		t.Fatalf("index_list(%s): %v", tbl, err)
	}
	var names []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			t.Fatal(err)
		}
		names = append(names, n)
	}
	rows.Close()
	out := map[string]string{}
	for _, n := range names {
		var cols string
		if err := db.QueryRow(`SELECT group_concat(name, ', ') FROM
			(SELECT name FROM pragma_index_info(?) ORDER BY seqno)`, n).Scan(&cols); err != nil {
			t.Fatalf("index_info(%s): %v", n, err)
		}
		def := "UNIQUE constraint ON " + tbl + "(" + cols + ")"
		out[tbl+"."+def] = def
	}
	return out
}

// missingFrom lists what want has and got lacks, or defines differently.
func missingFrom(want, got dbShape) []string {
	var out []string
	for k := range want.tables {
		if !got.tables[k] {
			out = append(out, "table "+k)
		}
	}
	for k := range want.columns {
		if !got.columns[k] {
			out = append(out, "column "+k)
		}
	}
	for k, def := range want.indexes {
		g, ok := got.indexes[k]
		switch {
		case !ok:
			out = append(out, "index "+k+" ("+def+")")
		case g != def:
			out = append(out, fmt.Sprintf("index %s defined as %q, want %q", k, g, def))
		}
	}
	sort.Strings(out)
	return out
}

func copyFixture(t *testing.T) string {
	t.Helper()
	src, err := os.Open(e2eFixturePath)
	if err != nil {
		t.Fatalf("the committed E2E fixture is required: %v", err)
	}
	defer src.Close()
	dst := filepath.Join(t.TempDir(), "e2e-fixture-copy.db")
	out, err := os.Create(dst)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(out, src); err != nil {
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
	return dst
}

// openedByIngestor opens path with the ingestor's own start-up (schema,
// dbschema.Apply, async migrations), waits for it to finish and closes it.
func openedByIngestor(t *testing.T, path string) dbShape {
	t.Helper()
	s, err := OpenStore(path)
	if err != nil {
		t.Fatalf("OpenStore(%s): %v", path, err)
	}
	s.WaitForAsyncMigrations()
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	return readShape(t, path)
}

func freshIngestorShape(t *testing.T) dbShape {
	t.Helper()
	return openedByIngestor(t, filepath.Join(t.TempDir(), "fresh.db"))
}

func TestE2EFixtureSchemaMatchesIngestor_1607(t *testing.T) {
	want := freshIngestorShape(t)
	got := openedByIngestor(t, copyFixture(t))
	if missing := missingFrom(want, got); len(missing) > 0 {
		t.Fatalf("test-fixtures/e2e-fixture.db, after the ingestor's migrations, lacks what a database the ingestor creates has:\n  %s",
			strings.Join(missing, "\n  "))
	}
}

func TestE2EFixtureHasNoDuplicateObservations_1607(t *testing.T) {
	db, err := sql.Open("sqlite", "file:"+copyFixture(t)+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(`SELECT group_concat(id) FROM observations
		GROUP BY transmission_id, observer_idx, COALESCE(path_json, '') HAVING COUNT(*) > 1`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var dups []string
	for rows.Next() {
		var ids string
		if err := rows.Scan(&ids); err != nil {
			t.Fatal(err)
		}
		dups = append(dups, "observations "+ids)
	}
	if len(dups) > 0 {
		t.Fatalf("the fixture holds observations a real database cannot (same transmission, observer and path): %s",
			strings.Join(dups, "; "))
	}
}

func countObservations(t *testing.T, db *sql.DB, hash string) int {
	t.Helper()
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM observations o JOIN transmissions t ON t.id = o.transmission_id
		WHERE t.hash = ?`, hash).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestE2EFixtureTakesObservationFromIngestor_1607(t *testing.T) {
	s, err := OpenStore(copyFixture(t))
	if err != nil {
		t.Fatalf("OpenStore on the fixture: %v", err)
	}
	defer s.Close()
	s.WaitForAsyncMigrations()

	// The MQTT handler registers the observer before its packets, so the
	// observation carries an observer_idx (a NULL one never conflicts).
	if err := s.UpsertObserver("OBS1607", "Observer 1607", "TST", nil); err != nil {
		t.Fatalf("UpsertObserver: %v", err)
	}
	snr := 7.5
	pkt := &PacketData{
		Hash: "f1607a0b0c0d0e0f", RawHex: "1100", PayloadType: PayloadADVERT, RouteType: RouteFlood,
		ObserverID: "OBS1607", Timestamp: "2026-05-20T12:00:00Z", PathJSON: "[]", SNR: &snr,
		DecodedJSON: `{"type":"ADVERT"}`,
	}
	if _, err := s.InsertTransmission(pkt); err != nil {
		t.Fatalf("InsertTransmission: %v", err)
	}
	if n := countObservations(t, s.db, pkt.Hash); n != 1 {
		t.Fatalf("observations for the ingested packet = %d, want 1 (the insert failed on the fixture's schema)", n)
	}
	// A redelivery of the same observation is merged, as on a real database.
	if _, err := s.InsertTransmission(pkt); err != nil {
		t.Fatalf("InsertTransmission (redelivery): %v", err)
	}
	if n := countObservations(t, s.db, pkt.Hash); n != 1 {
		t.Fatalf("observations after a redelivery = %d, want 1", n)
	}
}

// captureSchemaSQL returns the schema scripts/capture-fixture.sh feeds to
// sqlite3 (the <<'SQL' heredoc), so the test runs without the network.
func captureSchemaSQL(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(captureFixturePath)
	if err != nil {
		t.Fatalf("read %s: %v", captureFixturePath, err)
	}
	m := regexp.MustCompile(`(?s)<<'SQL'\n(.*?)\nSQL\n`).FindSubmatch(b)
	if m == nil {
		t.Fatalf("%s: no <<'SQL' schema heredoc found", captureFixturePath)
	}
	return string(m[1])
}

func TestCaptureFixtureSchemaMatchesIngestor_1607(t *testing.T) {
	path := filepath.Join(t.TempDir(), "captured.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(captureSchemaSQL(t)); err != nil {
		t.Fatalf("capture-fixture.sh schema does not run: %v", err)
	}
	db.Close()

	want := freshIngestorShape(t)
	got := openedByIngestor(t, path)
	if missing := missingFrom(want, got); len(missing) > 0 {
		t.Fatalf("a fixture made by scripts/capture-fixture.sh, after the ingestor's migrations, lacks:\n  %s",
			strings.Join(missing, "\n  "))
	}
}
