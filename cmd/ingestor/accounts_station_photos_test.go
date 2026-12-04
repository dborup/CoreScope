package main

import (
	"database/sql"
	"os"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// #1018 M2d with #1017 M5: an owner's details edit through a link replaces
// the details in force like an approved claim does, so the photos of the
// replaced row go with them unless the edit says photo "keep"; then they
// move to the edit's row. A dropped photo's files are removed after the
// account write commits.
func TestStation1018_LinkEditDropsOrKeepsPhotos(t *testing.T) {
	r := stationRig(t, &probationOff)
	a := r.acct(1)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	pk := r.nodes[0].pk
	photo := func(id, claim string) {
		t.Helper()
		if _, err := r.store.db.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at)
			VALUES (?, ?, ?, 'approved', ?, ?, 100, 10, 10, 1, 1)`, id, claim, pk, strings.Repeat("a", 64), strings.Repeat("b", 64)); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(r.store.photoStored(id), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	at := func(id string) (claim string, stored bool) {
		t.Helper()
		r.store.db.QueryRow(`SELECT request_id FROM node_claim_photos WHERE photo_id = ?`, id).Scan(&claim)
		_, err := os.Stat(r.store.photoStored(id))
		return claim, err == nil
	}
	omni := antennaclaim.StationDetails{AntennaType: "omni"}

	first := r.mustEdit(a, 0, detailsEdit(omni, ""))
	photo(photo1, first)
	// A details edit without keep: the photo row and its files are gone.
	second := r.mustEdit(a, 0, detailsEdit(antennaclaim.StationDetails{AntennaType: "yagi"}, ""))
	if c := r.stationRow(second); !c.detailsInForce {
		t.Fatalf("second edit not in force: %+v", c)
	}
	if claim, stored := at(photo1); claim != "" || stored {
		t.Fatalf("photo after a details edit without keep: claim %q, stored %v", claim, stored)
	}
	// With keep, the photo moves to the new row and its files stay.
	photo(photo2, second)
	keep := detailsEdit(omni, "")
	keep.Photo = antennaclaim.PhotoKeep
	third := r.mustEdit(a, 0, keep)
	if claim, stored := at(photo2); claim != third || !stored {
		t.Fatalf("photo after a details edit with keep: claim %q (want %q), stored %v", claim, third, stored)
	}
	// A height-only edit leaves the details, and their photo, alone.
	r.mustEdit(a, 0, heightEdit(12))
	if claim, stored := at(photo2); claim != third || !stored {
		t.Fatalf("photo after a height edit: claim %q, stored %v", claim, stored)
	}
}

// Review PR#1102 N1: a save with new free text (a public contact, a
// hardware model under "other") used to be split into an approved row and
// a held review row; the photo uploaded on the saved edit's id was deleted,
// files included, when the administrator approved the held row. Now the
// save is one approved row: the photo waits only for its own review, and
// once approved nothing the administrator still has to decide for the node
// takes it away, nor the free text with it.
func TestStation1018_PhotoAfterFreeTextSaveIsKept(t *testing.T) {
	for _, tc := range []struct {
		name string
		det  antennaclaim.StationDetails
	}{
		{"public contact", antennaclaim.StationDetails{AntennaType: "yagi", ContactPublic: "OZ1ABC"}},
		{"public contact and hardware model", antennaclaim.StationDetails{AntennaType: "yagi", ContactPublic: "OZ1ABC",
			Hardware: hardware.OtherKey, HardwareModel: "Mast Box 2 (1W)"}},
	} {
		t.Run(tc.name, func(t *testing.T) { photoAfterFreeTextSave(t, tc.det) })
	}
}

func photoAfterFreeTextSave(t *testing.T, det antennaclaim.StationDetails) {
	r := stationRig(t, nil)
	r.runner.photos = photoPolicy{on: true, limits: photosOn(nil).PhotoLimits()}
	a := r.acct(1)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	pk := r.nodes[0].pk
	id := r.mustEdit(a, 0, detailsEdit(det, ""))
	if res := r.uploadPhoto(photo1, id); res.Error != "" {
		t.Fatalf("upload: %+v", res)
	}
	// The edit is public at once; its photo is not, until it is reviewed.
	if p := r.photo(photo1); p.status != antennaclaim.PhotoPending || p.claim != id || !p.stored {
		t.Fatalf("after the upload: %+v", p)
	}
	if res := r.decidePhoto(antennaclaim.OpPhotoApprove, photo1); res.Error != "" {
		t.Fatalf("approve photo: %+v", res)
	}
	// Everything still waiting for the administrator on this node is
	// approved, as an administrator working through the queue would.
	rows, err := r.store.db.Query(`SELECT request_id FROM node_antenna_claims WHERE pubkey = ? AND status = 'proven'`, pk)
	if err != nil {
		t.Fatal(err)
	}
	var waiting []string
	for rows.Next() {
		var w string
		rows.Scan(&w)
		waiting = append(waiting, w)
	}
	rows.Close()
	for _, w := range waiting {
		r.decide898(antennaclaim.OpApprove, w)
	}
	if p := r.photo(photo1); p.status != antennaclaim.PhotoApproved || p.claim != id || !p.stored {
		t.Fatalf("photo after the queue was worked through (%d held rows approved): %+v", len(waiting), p)
	}
	if typ, contact := r.detailsInForce(0); typ != "yagi" || contact != det.ContactPublic {
		t.Fatalf("in force %q %q", typ, contact)
	}
	var hw, model sql.NullString
	if err := r.store.db.QueryRow(`SELECT hardware, hardware_model FROM node_antenna_claims WHERE pubkey = ? AND status = 'approved' AND details_in_force = 1`,
		pk).Scan(&hw, &model); err != nil {
		t.Fatal(err)
	}
	if hw.String != det.Hardware || model.String != det.HardwareModel {
		t.Fatalf("hardware in force %q %q, want %q %q", hw.String, model.String, det.Hardware, det.HardwareModel)
	}
}
