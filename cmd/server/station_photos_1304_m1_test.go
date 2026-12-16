package main

// #1304 M1 — the public read shape of several photos per node: /station
// lists photos[] in the owner's order (node_claim_photos.position, then
// approval time, then id: antennaclaim.PhotoOrderSQL), marks the first as
// primary, and coverPhotoId names it. The Map popup and the share card
// follow coverPhotoId, so they show the primary. After the ingestor's
// antenna_claim_photos_v2 migration an upgraded site keeps its cover (owner
// Q5: the newest approved photo becomes the primary).

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

const photoIDThird = "1111111111111111"

// setPosition does what an owner's order (M2) or a primary-on-approve
// approval leaves: a new position for photo id.
func setPosition(t *testing.T, e *claim789Env, id string, pos int) {
	t.Helper()
	if _, err := e.srv.db.conn.Exec(`UPDATE node_claim_photos SET position = ? WHERE photo_id = ?`, pos, id); err != nil {
		t.Fatal(err)
	}
	e.svc.invalidateOwners()
}

// threeApproved stores three approved photos a minute apart, placed as the
// ingestor places them (each last): photoIDOther, photoIDThird, photoIDTest.
func threeApproved(t *testing.T, e *claim789Env, pk string) {
	t.Helper()
	e.approvedStation(t, photoClaim, pk)
	for _, id := range []string{photoIDOther, photoIDThird, photoIDTest} {
		e.storePhoto(t, id, photoClaim, pk, antennaclaim.PhotoApproved)
		e.now = e.now.Add(time.Minute)
	}
}

func photoIDs(list []antennaclaim.StationPhoto) string {
	var ids []string
	for _, p := range list {
		ids = append(ids, p.ID)
	}
	return strings.Join(ids, ",")
}

// A newly approved photo goes last, so the first approved stays the cover:
// approving more photos never changes what the popup and the card show.
func TestStationPhotos1304M1_NewApprovalsDoNotStealTheCover(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	threeApproved(t, env, pk)
	st := env.station(t, pk)
	if got := photoIDs(st.Photos); got != photoIDOther+","+photoIDThird+","+photoIDTest {
		t.Fatalf("/station photos: %s", got)
	}
	if st.CoverPhotoID != photoIDOther {
		t.Fatalf("coverPhotoId %q, want the first in the order %s", st.CoverPhotoID, photoIDOther)
	}
}

// photos[] follows position, not approval time or id; exactly one entry
// is primary, the first, and coverPhotoId is photos[0].id.
func TestStationPhotos1304M1_OrderAndSinglePrimary(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	threeApproved(t, env, pk)
	setPosition(t, env, photoIDTest, -1) // newest, made primary
	setPosition(t, env, photoIDOther, 7) // oldest, moved last
	st := env.station(t, pk)
	if got := photoIDs(st.Photos); got != photoIDTest+","+photoIDThird+","+photoIDOther {
		t.Fatalf("/station photos: %s", got)
	}
	if st.CoverPhotoID != st.Photos[0].ID {
		t.Fatalf("coverPhotoId %q, photos[0] %q", st.CoverPhotoID, st.Photos[0].ID)
	}
	for i, p := range st.Photos {
		if p.Primary != (i == 0) {
			t.Errorf("photos[%d] %s primary=%v", i, p.ID, p.Primary)
		}
	}
	raw := env.do("GET", "/api/nodes/"+pk+"/station", "", "").Body.String()
	if n := strings.Count(raw, `"primary":true`); n != 1 {
		t.Fatalf("%d primary entries in %s", n, raw)
	}
	if strings.Contains(raw, `"primary":false`) {
		t.Fatalf("primary:false is sent, want it omitted: %s", raw)
	}
	// Equal positions: approval time, then id.
	setPosition(t, env, photoIDTest, 0)
	setPosition(t, env, photoIDOther, 0)
	setPosition(t, env, photoIDThird, 0)
	if got := photoIDs(env.station(t, pk).Photos); got != photoIDOther+","+photoIDThird+","+photoIDTest {
		t.Fatalf("ties by approval time: %s", got)
	}
}

// coverPhoto is the first of the ordered list; the snapshot marks it.
func TestStationPhotos1304M1_CoverIsFirst(t *testing.T) {
	list := []antennaclaim.StationPhoto{{ID: "b", ApprovedAt: 30, Primary: true}, {ID: "a", ApprovedAt: 50}, {ID: "c", ApprovedAt: 10}}
	if c := coverPhoto(list); c == nil || c.ID != "b" {
		t.Fatalf("cover %+v, want the first, b", c)
	}
	if coverPhoto(nil) != nil {
		t.Fatal("cover of no photos")
	}
}

// Rejecting the primary makes the next photo the cover, with no repair.
func TestStationPhotos1304M1_RejectedPrimaryPromotesNext(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	threeApproved(t, env, pk)
	rejectPhoto(t, env, photoIDOther)
	st := env.station(t, pk)
	if st.CoverPhotoID != photoIDThird || len(st.Photos) != 2 || !st.Photos[0].Primary {
		t.Fatalf("after rejecting the primary: cover %q photos %+v", st.CoverPhotoID, st.Photos)
	}
}

// The share card draws the primary, and a new primary changes v.
func TestStationPhotos1304M1_ShareCardDrawsThePrimary(t *testing.T) {
	e := newPhotoCardEnv(t, nil)
	pk := e.twoPhotoNode(t) // the newer (300×200) is primary
	ns := e.share(t, pk)
	if ns.photoID != photoIDNewer {
		t.Fatalf("card photo %q, want the primary %s", ns.photoID, photoIDNewer)
	}
	v0 := e.ns.c.version(ns.in, ns.photoID)
	setPosition(t, e.claim789Env, photoIDOther, -5) // the owner stars the older one
	ns = e.share(t, pk)
	if ns.photoID != photoIDOther {
		t.Fatalf("card photo %q after the change, want %s", ns.photoID, photoIDOther)
	}
	if e.ns.c.version(ns.in, ns.photoID) == v0 {
		t.Fatal("v did not change with the primary")
	}
	if st := e.station(t, pk); st.CoverPhotoID != ns.photoID {
		t.Fatalf("/station cover %q, card %q", st.CoverPhotoID, ns.photoID)
	}
	if status, _ := e.card(t, pk); status != 200 {
		t.Fatalf("card: %d", status)
	}
	if got := sizeOf(e.lastDrawn(t)); got.X != 320 || got.Y != 240 {
		t.Fatalf("drew a %v photo, want the new primary's 320×240", got)
	}
}

// Q5 end to end: a site upgraded from before #1304 (no position column,
// cover = newest approved) runs the ingestor's migration; /station then
// names the same cover, now as photos[0] and primary.
func TestStationPhotos1304M1_MigrationKeepsTheCover(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	threeApproved(t, env, pk)
	conn := env.srv.db.conn
	var oldCover string
	if err := conn.QueryRow(`SELECT photo_id FROM node_claim_photos WHERE pubkey = ? AND status = 'approved'
		ORDER BY reviewed_at DESC, photo_id DESC LIMIT 1`, pk).Scan(&oldCover); err != nil {
		t.Fatal(err)
	}
	if oldCover != photoIDTest {
		t.Fatalf("fixture: newest approved %s", oldCover)
	}
	// Back to the #1017 M5 table, as before the upgrade.
	for _, c := range []string{"auto_approved", "primary_on_approve", "position"} {
		mustExecConn(t, conn, `ALTER TABLE node_claim_photos DROP COLUMN `+c)
	}
	mustExecConn(t, conn, `DELETE FROM _migrations WHERE name = '`+dbschema.AntennaClaimPhotosV2Migration+`'`)
	if err := dbschema.AssertReady(conn); err == nil || !strings.Contains(err.Error(), dbschema.AntennaClaimPhotosV2Item) {
		t.Fatalf("AssertReady before the ingestor migrated: %v", err)
	}
	// The ingestor's start-up migration (dbschema, writer side).
	if err := dbschema.EnsureNodeAntennaClaims(conn); err != nil {
		t.Fatal(err)
	}
	env.svc.invalidateOwners()
	st := env.station(t, pk)
	if st.CoverPhotoID != oldCover || len(st.Photos) != 3 || st.Photos[0].ID != oldCover || !st.Photos[0].Primary {
		t.Fatalf("after the migration: cover %q photos %+v, want %s first and primary", st.CoverPhotoID, st.Photos, oldCover)
	}
	if got := photoIDs(st.Photos); got != photoIDTest+","+photoIDOther+","+photoIDThird {
		t.Fatalf("the others in approval order: %s", got)
	}
}

func mustExecConn(t *testing.T, db *sql.DB, q string) {
	t.Helper()
	if _, err := db.Exec(q); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
}

// BenchmarkReadApprovedPhotos1304 is the perf proof for the ORDER BY change
// (AGENTS rule 0): one snapshot read of 2,000 nodes × 8 approved photos.
func BenchmarkReadApprovedPhotos1304(b *testing.B) {
	conn, err := sql.Open("sqlite", filepath.Join(b.TempDir(), "bench.db"))
	if err != nil {
		b.Fatal(err)
	}
	defer conn.Close()
	if err := dbschema.EnsureNodeAntennaClaims(conn); err != nil {
		b.Fatal(err)
	}
	svc := &antennaClaimService{db: conn}
	tx, err := conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	sha := strings.Repeat("a", 64)
	for n := 0; n < 2000; n++ {
		pk := fmt.Sprintf("%064x", n+1)
		claim := fmt.Sprintf("%016x", 0xc000000+n)
		if _, err := tx.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at,
			details_op, details_in_force, installation, proof_lat, proof_lon, reviewed_at, approved_by)
			VALUES (?, ?, '7KX9QM', 'approved', 1, 2, 'set', 1, 'mast', 55.5, 12.5, 3, 'admin')`, claim, pk); err != nil {
			b.Fatal(err)
		}
		for i := 0; i < 8; i++ {
			if _, err := tx.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at, position)
				VALUES (?, ?, ?, 'approved', ?, ?, 100, 160, 120, 1, ?, ?)`,
				fmt.Sprintf("%012x%04x", n, i), claim, pk, sha, sha, 1000+i*7%8, (i*5)%8); err != nil {
				b.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	ctx := context.Background()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		m, err := svc.readApprovedPhotos(ctx)
		if err != nil || len(m) != 2000 {
			b.Fatalf("%d nodes (%v)", len(m), err)
		}
	}
}
