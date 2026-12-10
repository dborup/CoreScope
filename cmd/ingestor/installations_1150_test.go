package main

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

// #1150 — the ingestor writes the new installations and the note, by both
// paths that insert a claim row (an advert claim and a link edit), and its
// start-up migration is idempotent.

func storedInstallation(t *testing.T, db *sql.DB, id string) (inst, note string) {
	t.Helper()
	var i, n sql.NullString
	if err := db.QueryRow(`SELECT installation, installation_note FROM node_antenna_claims WHERE request_id = ?`, id).Scan(&i, &n); err != nil {
		t.Fatalf("claim %s: %v", id, err)
	}
	return i.String, n.String
}

func TestInstallations1150_LinkEditRoundTrip(t *testing.T) {
	r := stationRig(t, nil)
	a := r.acct(1)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	attic := r.mustEdit(a, 0, detailsEdit(antennaclaim.StationDetails{Installation: "attic"}, ""))
	if inst, note := storedInstallation(t, r.store.db, attic); inst != "attic" || note != "" {
		t.Fatalf("attic edit stored %q %q", inst, note)
	}
	if c := r.stationRow(attic); c.status != antennaclaim.StatusApproved || !c.detailsInForce {
		t.Fatalf("attic edit %+v, want approved in force", c)
	}
	other := r.mustEdit(a, 0, detailsEdit(antennaclaim.StationDetails{Installation: "other", InstallationNote: "Grain silo"}, ""))
	if inst, note := storedInstallation(t, r.store.db, other); inst != "other" || note != "Grain silo" {
		t.Fatalf("other edit stored %q %q", inst, note)
	}
	// Auto-approved like hardwareModel: no review of its own.
	if c := r.stationRow(other); c.status != antennaclaim.StatusApproved || c.approvedBy != antennaclaim.ApprovedByAuto || !c.detailsInForce {
		t.Fatalf("other edit %+v, want auto-approved in force", c)
	}
	// A note under another installation is refused before any write.
	id := r.id()
	if res := r.edit(a, 0, detailsEdit(antennaclaim.StationDetails{Installation: "mast", InstallationNote: "x"}, ""), id, 0); res.Status == account.RequestDone {
		t.Fatalf("note under mast accepted: %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM node_antenna_claims WHERE request_id = ?`, id); n != 0 {
		t.Fatalf("refused edit wrote %d rows", n)
	}
}

func TestInstallations1150_AdvertClaimRoundTrip(t *testing.T) {
	r := newClaimRig(t, &antennaclaim.Config{DetailsEnabled: true, AutoApproveDetails: true})
	res := r.claim898(claimA, claimCode, func(c *antennaclaim.Command) {
		c.Details = &antennaclaim.DetailsInput{StationDetails: antennaclaim.StationDetails{Installation: "other", InstallationNote: "Water tower 2"}}
	})
	if res.Status != antennaclaim.StatusPending {
		t.Fatalf("claim: %+v", res)
	}
	r.prove898(claimCode, true)
	if p := r.parts898(claimA); p.status != antennaclaim.StatusApproved || !p.dIn {
		t.Fatalf("advert claim with a note: %+v, want auto-approved in force", p)
	}
	if inst, note := storedInstallation(t, r.store.db, claimA); inst != "other" || note != "Water tower 2" {
		t.Fatalf("stored %q %q", inst, note)
	}
}

// Apply runs at every start: twice on the same file is a no-op, and the
// store opens on a database the first run migrated.
func TestInstallations1150_ApplyIdempotent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "i.db")
	s, err := OpenStoreWithInterval(path, 300)
	if err != nil {
		t.Fatal(err)
	}
	var ddl1 string
	s.db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'node_antenna_claims'`).Scan(&ddl1)
	if err := dbschema.Apply(s.db, nil); err != nil {
		t.Fatalf("second Apply: %v", err)
	}
	var ddl2 string
	s.db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'node_antenna_claims'`).Scan(&ddl2)
	if ddl1 != ddl2 || ddl1 == "" {
		t.Fatal("second Apply changed the claims DDL")
	}
	if err := dbschema.AssertReady(s.db); err != nil {
		t.Fatalf("AssertReady: %v", err)
	}
	s.Close()
	s2, err := OpenStoreWithInterval(path, 300)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer s2.Close()
	if err := s2.db.PingContext(context.Background()); err != nil {
		t.Fatal(err)
	}
}
