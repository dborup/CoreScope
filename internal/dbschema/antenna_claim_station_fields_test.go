package dbschema

import (
	"fmt"
	"strings"
	"testing"
)

// #1017 M3 — the radio, direction and power columns of node_antenna_claims:
// ADD COLUMN in the ingestor's Apply (the server stays read-only, #1283),
// their CHECKs (every bound on both sides, every cross-field rule, so an
// insert that bypasses Go fails), old rows unchanged, idempotent, and
// AssertReady.

const stationFieldCols = "tx_power_dbm, cable_loss_db, azimuth_deg, beamwidth_deg, battery_wh, solar_w"

func TestAntennaClaimStationFields1017_MigrationKeepsOldRows(t *testing.T) {
	db := pre1017ClaimsDB(t)
	before := dumpClaims(t, db, pre1017Cols)
	var logs []string
	logf := Logger(func(f string, a ...interface{}) { logs = append(logs, fmt.Sprintf(f, a...)) })
	if err := Apply(db, logf); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if after := dumpClaims(t, db, pre1017Cols); fmt.Sprint(after) != fmt.Sprint(before) {
		t.Fatalf("old rows changed:\n%v\n→\n%v", before, after)
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM node_antenna_claims WHERE COALESCE(` + stationFieldCols + `) IS NOT NULL`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("new columns on old rows: %d (%v), want all NULL", n, err)
	}
	if countLogs(logs, "#1017 M3") != 1 {
		t.Fatalf("migration log lines: %v", logs)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady: %v", err)
	}
	snap := dumpClaims(t, db, pre1017Cols+", "+stationFieldCols)
	logs = nil
	if err := Apply(db, logf); err != nil {
		t.Fatal(err)
	}
	if countLogs(logs, "#1017 M3") != 0 {
		t.Fatalf("second Apply logged the migration: %v", logs)
	}
	if again := dumpClaims(t, db, pre1017Cols+", "+stationFieldCols); fmt.Sprint(again) != fmt.Sprint(snap) {
		t.Fatal("second Apply changed rows")
	}
	var recorded int
	if err := db.QueryRow(`SELECT COUNT(*) FROM _migrations WHERE name = ?`, AntennaClaimStationFieldsMigration).Scan(&recorded); err != nil || recorded != 1 {
		t.Fatalf("migration recorded %d times (%v)", recorded, err)
	}
	// The test-only entry point builds the same table.
	fresh := minimalDB(t)
	defer fresh.Close()
	if err := EnsureNodeAntennaClaims(fresh); err != nil {
		t.Fatal(err)
	}
	for _, c := range antennaClaimStationFieldColumns {
		if has, err := TableHasColumn(fresh, "node_antenna_claims", c.name); err != nil || !has {
			t.Fatalf("EnsureNodeAntennaClaims lacks %s (%v)", c.name, err)
		}
	}
}

// The CHECKs refuse what Go refuses, for an insert that bypasses Go: every
// bound on both sides of the edge, integers for the angles, and every
// cross-field rule (NULL-safe: a CHECK passes on NULL, so the rules use
// COALESCE). The 0.1 grids are Go's, as for the gain.
func TestAntennaClaimStationFields1017_Checks(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	ins := func(cols, vals string) error {
		_, err := db.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, ` + cols + `)
			VALUES (lower(hex(randomblob(8))), 'ab', '7KX9QM', 'approved', 1, 2, ` + vals + `)`)
		return err
	}
	const set = "details_op, "
	for name, tc := range map[string]struct {
		cols, vals string
		ok         bool
	}{
		"tx -9":                         {set + "tx_power_dbm", "'set', -9", true},
		"tx -9.1":                       {set + "tx_power_dbm", "'set', -9.1", false},
		"tx 37":                         {set + "tx_power_dbm", "'set', 37", true},
		"tx 37.1":                       {set + "tx_power_dbm", "'set', 37.1", false},
		"tx as text":                    {set + "tx_power_dbm", "'set', 'x'", false},
		"tx on a clear":                 {set + "tx_power_dbm", "'clear', 20", false},
		"tx without details":            {"height_m, height_op, tx_power_dbm", "3, 'set', 20", false},
		"cable 0":                       {set + "cable_loss_db", "'set', 0", true},
		"cable -0.1":                    {set + "cable_loss_db", "'set', -0.1", false},
		"cable 20":                      {set + "cable_loss_db", "'set', 20", true},
		"cable 20.1":                    {set + "cable_loss_db", "'set', 20.1", false},
		"cable on a clear":              {set + "cable_loss_db", "'clear', 1", false},
		"azimuth 0 on yagi":             {set + "antenna_type, azimuth_deg", "'set', 'yagi', 0", true},
		"azimuth 359 on panel":          {set + "antenna_type, azimuth_deg", "'set', 'panel', 359", true},
		"azimuth -1":                    {set + "antenna_type, azimuth_deg", "'set', 'yagi', -1", false},
		"azimuth 360":                   {set + "antenna_type, azimuth_deg", "'set', 'yagi', 360", false},
		"azimuth 12.5":                  {set + "antenna_type, azimuth_deg", "'set', 'yagi', 12.5", false},
		"azimuth as text":               {set + "antenna_type, azimuth_deg", "'set', 'yagi', 'x'", false},
		"azimuth on omni":               {set + "antenna_type, azimuth_deg", "'set', 'omni', 90", false},
		"azimuth on other":              {set + "antenna_type, azimuth_deg", "'set', 'other', 90", false},
		"azimuth without antenna type":  {set + "azimuth_deg", "'set', 90", false},
		"azimuth on a clear":            {set + "azimuth_deg", "'clear', 90", false},
		"beamwidth 10":                  {set + "antenna_type, azimuth_deg, beamwidth_deg", "'set', 'yagi', 90, 10", true},
		"beamwidth 9":                   {set + "antenna_type, azimuth_deg, beamwidth_deg", "'set', 'yagi', 90, 9", false},
		"beamwidth 180":                 {set + "antenna_type, azimuth_deg, beamwidth_deg", "'set', 'panel', 90, 180", true},
		"beamwidth 181":                 {set + "antenna_type, azimuth_deg, beamwidth_deg", "'set', 'panel', 90, 181", false},
		"beamwidth 60.5":                {set + "antenna_type, azimuth_deg, beamwidth_deg", "'set', 'panel', 90, 60.5", false},
		"beamwidth without azimuth":     {set + "antenna_type, beamwidth_deg", "'set', 'yagi', 60", false},
		"beamwidth on omni":             {set + "antenna_type, beamwidth_deg", "'set', 'omni', 60", false},
		"battery 0.1 with battery":      {set + "power_mask, battery_wh", "'set', 4, 0.1", true},
		"battery 5000 with all sources": {set + "power_mask, battery_wh", "'set', 7, 5000", true},
		"battery 0":                     {set + "power_mask, battery_wh", "'set', 4, 0", false},
		"battery 5000.1":                {set + "power_mask, battery_wh", "'set', 4, 5000.1", false},
		"battery with mains+solar":      {set + "power_mask, battery_wh", "'set', 3, 33.3", false},
		"battery without power":         {set + "battery_wh", "'set', 33.3", false},
		"battery as text":               {set + "power_mask, battery_wh", "'set', 4, 'x'", false},
		"solar 0.1 with solar":          {set + "power_mask, solar_w", "'set', 2, 0.1", true},
		"solar 500 with solar+battery":  {set + "power_mask, solar_w", "'set', 6, 500", true},
		"solar 0":                       {set + "power_mask, solar_w", "'set', 2, 0", false},
		"solar 500.1":                   {set + "power_mask, solar_w", "'set', 2, 500.1", false},
		"solar with mains+battery":      {set + "power_mask, solar_w", "'set', 5, 20", false},
		"solar without power":           {set + "solar_w", "'set', 20", false},
		"details set without them":      {set + "antenna_type", "'set', 'omni'", true},
	} {
		if err := ins(tc.cols, tc.vals); (err == nil) != tc.ok {
			t.Errorf("%s: err = %v, want ok=%v", name, err, tc.ok)
		}
	}
}

// AssertReady: a claims table without the M3 migration is the migration
// still to come (transient); a recorded migration with a column gone is
// permanent.
func TestAntennaClaimStationFields1017_AssertReady(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	// Roll the claims table back to its M1 form.
	mustExec(t, db, `DROP TABLE node_claim_admin_contacts`)
	mustExec(t, db, `DROP TABLE node_antenna_claims`)
	mustExec(t, db, `DELETE FROM _migrations WHERE name IN ('`+AntennaClaimPartsMigration+`', '`+AntennaClaimHardwareMigration+`', '`+AntennaClaimStationFieldsMigration+`')`)
	if err := ensureNodeAntennaClaimsTable(db); err != nil {
		t.Fatal(err)
	}
	if err := ensureAntennaClaimParts(db, func(string, ...interface{}) {}); err != nil {
		t.Fatal(err)
	}
	if err := ensureAntennaClaimHardware(db, func(string, ...interface{}) {}); err != nil {
		t.Fatal(err)
	}
	nr := notReady(t, AssertReady(db))
	if len(nr.Missing) != 1 || nr.Missing[0] != AntennaClaimStationFieldsItem || !nr.Transient() {
		t.Fatalf("M1 claims table: missing=%v transient=%v, want only %s, transient", nr.Missing, nr.Transient(), AntennaClaimStationFieldsItem)
	}
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("after Apply: %v", err)
	}
	mustExec(t, db, `ALTER TABLE node_antenna_claims DROP COLUMN solar_w`)
	nr = notReady(t, AssertReady(db))
	if !strings.Contains(strings.Join(nr.Missing, ","), "node_antenna_claims.solar_w") || nr.Transient() {
		t.Fatalf("recorded migration, column gone: missing=%v transient=%v, want permanent", nr.Missing, nr.Transient())
	}
}
