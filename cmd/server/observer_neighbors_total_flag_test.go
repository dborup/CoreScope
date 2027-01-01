package main

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/meshcore-analyzer/dbschema"
)

// #633 M0, #1208 review N1: observers.last_neighbors_total is a self-healing
// optional column on the server. A server that starts before the ingestor's
// Apply has added it passes its schema gate (it does not exit), reads the
// flag as false, and latches it on the next healer tick once the column
// exists, with no restart.
func TestNeighborsTotal633_OptionalColumnSelfHeals(t *testing.T) {
	path, rw := fixtureSchemaDB(t)
	if err := dbschema.Apply(rw, func(string, ...interface{}) {}); err != nil {
		t.Fatal(err)
	}
	// Everything migrated except this column: the ingestor of this release
	// has not run its Apply yet.
	if _, err := rw.Exec(`ALTER TABLE observers DROP COLUMN last_neighbors_total`); err != nil {
		t.Fatal(err)
	}

	conn, err := sql.Open("sqlite", "file:"+path+"?mode=ro&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	db := &DB{conn: conn, path: path}
	defer db.Close()
	db.detectSchema() // OpenDB's warm probe

	// State 1: no column. The start-up gate passes on its first attempt
	// and the flag stays false.
	clk := &fakeClock{now: time.Unix(0, 0)}
	var log logSink
	attempts, err := waitForDBSchema(context.Background(), db, testSchemaPolicy, clk, log.logf)
	if err != nil {
		t.Fatalf("schema gate without observers.last_neighbors_total: %v (the server must start, not exit)", err)
	}
	if attempts != 1 {
		t.Errorf("schema gate took %d attempts without the optional column, want 1 (no wait)", attempts)
	}
	if db.hasNeighborsTotal() {
		t.Fatal("hasNeighborsTotal() is true before the column exists")
	}

	// Transition: the ingestor's Apply adds the column.
	if err := dbschema.Apply(rw, func(string, ...interface{}) {}); err != nil {
		t.Fatal(err)
	}
	if db.hasNeighborsTotal() {
		t.Fatal("hasNeighborsTotal() must be a pure atomic read: only detectSchema may latch it")
	}

	// State 2: one healer tick later the flag is latched, for good.
	db.detectSchema()
	if !db.hasNeighborsTotal() {
		t.Fatal("detectSchema must latch observers.last_neighbors_total once it exists")
	}
	db.detectSchema()
	if !db.hasNeighborsTotal() {
		t.Fatal("the flag must stay latched")
	}
}

// The background healer keeps probing until the column exists: with every
// other flag already true it latches this one and then exits.
func TestHealSchemaFlagsLatchesNeighborsTotal633(t *testing.T) {
	base := setupTestDB(t)
	defer base.Close()
	if has, err := dbschema.TableHasColumn(base.conn, "observers", "last_neighbors_total"); err != nil {
		t.Fatal(err)
	} else if has {
		mustExecDB(t, base, `ALTER TABLE observers DROP COLUMN last_neighbors_total`)
	}
	// Fresh flags over the same connection: whatever setupTestDB latched,
	// this one starts false, as on a server that probed before the column.
	db := &DB{conn: base.conn, schemaHealerStop: make(chan struct{})}
	defer close(db.schemaHealerStop)
	for _, f := range []*schemaFlag{&db.isV3Flag, &db.hasResolvedPathFlag, &db.hasObsRawHexFlag, &db.hasScopeNameFlag,
		&db.hasDefaultScopeFlag, &db.hasConfiguredScopeFlag, &db.hasDefaultScopeConfirmedAtFlag,
		&db.hasMultibyteSupColsFlag, &db.hasLastSeenFlag, &db.hasRouteMaskFlag, &db.hasClientDeclaredRegionsFlag,
		&db.hasProposalApprovedByFlag, &db.hasObserverMetricsFlag, &db.hasObserverRoleFlag,
		&db.hasGatewayFlag, &db.hasGatewayTelemetryFlag, &db.hasGatewayCliFlag, &db.hasGatewayUpdateFlag, &db.hasGatewaySeenFlag,
		&db.hasGatewayGrantsFlag, &db.hasGatewaySharedFlag} {
		f.forceTrue()
	}
	done := make(chan struct{})
	go func() { db.healSchemaFlags(); close(done) }()

	// Not latched while the column is absent: the healer keeps ticking.
	select {
	case <-done:
		t.Fatal("healSchemaFlags exited while observers.last_neighbors_total is still absent")
	case <-time.After(2500 * time.Millisecond):
	}
	if db.hasNeighborsTotal() {
		t.Fatal("flag latched without the column")
	}

	mustExecDB(t, db, `ALTER TABLE observers ADD COLUMN last_neighbors_total INTEGER`)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("healSchemaFlags did not latch observers.last_neighbors_total within two ticks")
	}
	if !db.hasNeighborsTotal() {
		t.Fatal("the healer exited without latching the last_neighbors_total flag")
	}
}
