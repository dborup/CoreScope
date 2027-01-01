package main

import (
	"testing"
	"time"

	"github.com/meshcore-analyzer/dbschema"
)

// #1247 M3 (review nit 1 of PR #1263): the schema-flag healer must keep
// ticking until observers.role_seen_at exists, and then latch
// hasObserverRoleFlag. Without the flag in the healer's list (mutant S7), a
// server started before the ingestor's migration stops healing once the
// other flags are true: observers read as "never reported" until a restart,
// so a device that withdrew its role is relabelled by the firmware rule.
func TestHealSchemaFlagsLatchesObserverRole1247(t *testing.T) {
	base := setupTestDB(t)
	defer base.Close()
	// role_seen_at is the probed column; drop both, as on a pre-#1247 DB.
	for _, col := range []string{"role_seen_at", "role"} {
		if has, err := dbschema.TableHasColumn(base.conn, "observers", col); err != nil {
			t.Fatal(err)
		} else if has {
			mustExecDB(t, base, `ALTER TABLE observers DROP COLUMN `+col)
		}
	}
	// Fresh flags over the same connection: this one starts false, as on a
	// server that probed before the migration; every other flag is true.
	db := &DB{conn: base.conn, schemaHealerStop: make(chan struct{})}
	defer close(db.schemaHealerStop)
	for _, f := range []*schemaFlag{&db.isV3Flag, &db.hasResolvedPathFlag, &db.hasObsRawHexFlag, &db.hasScopeNameFlag,
		&db.hasDefaultScopeFlag, &db.hasConfiguredScopeFlag, &db.hasDefaultScopeConfirmedAtFlag,
		&db.hasMultibyteSupColsFlag, &db.hasLastSeenFlag, &db.hasRouteMaskFlag, &db.hasClientDeclaredRegionsFlag,
		&db.hasProposalApprovedByFlag, &db.hasObserverMetricsFlag, &db.hasNeighborsTotalFlag,
		&db.hasGatewayFlag, &db.hasGatewayTelemetryFlag, &db.hasGatewayCliFlag, &db.hasGatewayUpdateFlag, &db.hasGatewaySeenFlag,
		&db.hasGatewayGrantsFlag, &db.hasGatewaySharedFlag} {
		f.forceTrue()
	}
	done := make(chan struct{})
	go func() { db.healSchemaFlags(); close(done) }()

	select {
	case <-done:
		t.Fatal("healer exited while observers.role_seen_at is absent")
	case <-time.After(2500 * time.Millisecond):
	}
	if db.hasObserverRole() {
		t.Fatal("flag latched without the columns")
	}

	mustExecDB(t, db, `ALTER TABLE observers ADD COLUMN role TEXT`)
	mustExecDB(t, db, `ALTER TABLE observers ADD COLUMN role_seen_at TEXT`)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("healSchemaFlags did not latch observers.role_seen_at within two ticks")
	}
	if !db.hasObserverRole() {
		t.Fatal("the healer exited without latching the observer role flag")
	}
}
