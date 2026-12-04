package main

// #1146 M1 — shownPhotos (D3): the one place that says which approved
// photos /station lists and which of them is the node's cover photo, the
// newest approved (owner decision 4). The Map popup shows the cover photo
// (coverPhotoId); the share card (M2) will draw the same one.

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dhm"
)

// photoIDNewer sorts before photoIDTest's sibling photoIDOther, so neither
// the id order nor the list's first entry can pass for "newest".
const photoIDNewer = "00000000000000aa"

func stationPt() dhm.LatLon { return dhm.LatLon{Lat: est789Lat, Lon: est789Lon} }

// twoApproved stores photoIDOther first and photoIDNewer a minute later.
func twoApproved(t *testing.T, e *claim789Env, pk string) {
	t.Helper()
	e.approvedStation(t, photoClaim, pk)
	e.storePhoto(t, photoIDOther, photoClaim, pk, antennaclaim.PhotoApproved)
	e.now = e.now.Add(time.Minute)
	e.storePhoto(t, photoIDNewer, photoClaim, pk, antennaclaim.PhotoApproved)
}

// rejectPhoto does what the ingestor does on a reject: the row goes.
func rejectPhoto(t *testing.T, e *claim789Env, id string) {
	t.Helper()
	if _, err := e.srv.db.conn.Exec(`DELETE FROM node_claim_photos WHERE photo_id = ?`, id); err != nil {
		t.Fatal(err)
	}
	e.svc.invalidateOwners()
}

func TestStationPhotos1146_CoverIsTheNewestApproved(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	twoApproved(t, env, pk)

	shown := env.svc.shownPhotos(context.Background(), pk, stationPt())
	if len(shown.list) != 2 || shown.list[0].ID != photoIDOther || shown.list[1].ID != photoIDNewer {
		t.Fatalf("shownPhotos list: %+v (approval order, oldest first)", shown.list)
	}
	if shown.cover == nil || shown.cover.ID != photoIDNewer {
		t.Fatalf("cover: %+v, want the newest approved %s", shown.cover, photoIDNewer)
	}
	// /station: the list order is unchanged and names the same cover (D3).
	st := env.station(t, pk)
	if len(st.Photos) != 2 || st.Photos[0].ID != photoIDOther || st.Photos[1].ID != photoIDNewer {
		t.Fatalf("/station photos: %+v", st.Photos)
	}
	if st.CoverPhotoID != shown.cover.ID {
		t.Fatalf("/station coverPhotoId %q, shownPhotos %q", st.CoverPhotoID, shown.cover.ID)
	}
}

// The newest is by approval time, not by list position: an older approval
// that sorts last by any other rule is not chosen.
func TestStationPhotos1146_NewestByApprovalTime(t *testing.T) {
	list := []antennaclaim.StationPhoto{{ID: "b", ApprovedAt: 30}, {ID: "a", ApprovedAt: 50}, {ID: "c", ApprovedAt: 10}}
	if c := coverPhoto(list); c == nil || c.ID != "a" {
		t.Fatalf("cover %+v, want a (approvedAt 50)", c)
	}
	// Equal times: the later in the list (the snapshot's photo_id tie-break).
	tie := []antennaclaim.StationPhoto{{ID: "a", ApprovedAt: 5}, {ID: "b", ApprovedAt: 5}}
	if c := coverPhoto(tie); c == nil || c.ID != "b" {
		t.Fatalf("tie: %+v, want b", c)
	}
	if coverPhoto(nil) != nil {
		t.Fatal("cover of no photos")
	}
}

// A rejected cover photo drops out with the snapshot; the next newest takes
// its place, and with none left the field is gone.
func TestStationPhotos1146_RejectedCoverFallsBack(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	twoApproved(t, env, pk)
	rejectPhoto(t, env, photoIDNewer)
	if st := env.station(t, pk); st.CoverPhotoID != photoIDOther || len(st.Photos) != 1 {
		t.Fatalf("after reject: cover %q photos %+v", st.CoverPhotoID, st.Photos)
	}
	rejectPhoto(t, env, photoIDOther)
	raw := env.do("GET", "/api/nodes/"+pk+"/station", "", "").Body.String()
	if strings.Contains(raw, "coverPhotoId") || strings.Contains(raw, "photos") {
		t.Fatalf("no photos left, body: %s", raw)
	}
}

// Every gate that empties the list also empties the cover: photos off,
// details off, stale.
func TestStationPhotos1146_GatesEmptyTheCover(t *testing.T) {
	no := false
	for name, tc := range map[string]struct {
		mod  func(*antennaclaim.Config)
		move bool
	}{
		"photos off":  {mod: func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{Enabled: &no} }},
		"details off": {mod: func(c *antennaclaim.Config) { c.DetailsEnabled = false }},
		"stale":       {move: true},
	} {
		env := photosEnv(t, tc.mod)
		pk := pk789("a")
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		twoApproved(t, env, pk)
		if tc.move {
			env.move(t, pk, est789Lat+60/111320.0, est789Lon)
		}
		pt := stationPt()
		if tc.move {
			pt.Lat += 60 / 111320.0
		}
		if s := env.svc.shownPhotos(context.Background(), pk, pt); len(s.list) != 0 || s.cover != nil {
			t.Errorf("%s: shownPhotos %+v", name, s)
		}
		if raw := env.do("GET", "/api/nodes/"+pk+"/station", "", "").Body.String(); strings.Contains(raw, "coverPhotoId") {
			t.Errorf("%s: body %s", name, raw)
		}
	}
}

// A hidden node (#1023) with approved photos answers /station and both photo
// sizes with the 404 of an unknown node: no photo, no cover.
func TestStationPhotos1146_HiddenNodeNoPhoto(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	twoApproved(t, env, pk)
	if st := env.station(t, pk); st.CoverPhotoID == "" {
		t.Fatal("visible node: no cover, the hidden case proves nothing")
	}
	env.srv.cfg.SetHiddenNamePrefixes([]string{"Roo"})
	unknown := env.do("GET", "/api/nodes/"+pk789("b")+"/station", "", "")
	for _, p := range []string{"/api/nodes/" + pk + "/station", photoURL(pk, photoIDNewer, "thumb"), photoURL(pk, photoIDNewer, "")} {
		w := env.do("GET", p, "", "")
		if w.Code != http.StatusNotFound || w.Body.String() != unknown.Body.String() {
			t.Errorf("%s: %d %s, want the unknown node's 404 %s", p, w.Code, w.Body, unknown.Body)
		}
	}
}
