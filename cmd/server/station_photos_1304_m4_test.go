package main

// #1304 M4 — auto-approved photos, the read-only server side. The ingestor
// decides and marks an auto-approval (auto_approved = 1); the server:
//   - lists them for the administrator with GET
//     /api/admin/antenna-claims/photos?auto=1, newest approval first,
//     hidden nodes left out, and takes one down with the normal reject;
//   - serves an auto-approved photo publicly with a one-day cache instead
//     of the one-year immutable one (owner Q13), so a removed photo
//     leaves caches within a day;
//   - shows autoApproved in the owner's photo list, never in /station.

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// newAutoPhotoEnv is the M2 env with A (node mine, not the primary) and D
// (node theirs) auto-approved, A approved after D.
func newAutoPhotoEnv(t *testing.T) *photoMgmtEnv {
	t.Helper()
	m := newPhotoMgmtEnv(t, nil)
	m.exec(`UPDATE node_claim_photos SET auto_approved = 1, reviewed_at = ? WHERE photo_id = ?`, m.now.Add(10*time.Minute).UnixMilli(), m2PhotoA)
	m.exec(`UPDATE node_claim_photos SET auto_approved = 1, reviewed_at = ? WHERE photo_id = ?`, m.now.Add(5*time.Minute).UnixMilli(), m2PhotoD)
	return m
}

func adminPhotoList(t *testing.T, m *photoMgmtEnv, query string) (int, []AdminClaimPhoto) {
	t.Helper()
	w := m.req("GET", "/api/admin/antenna-claims/photos"+query, "", adminKey)
	var got AdminClaimPhotoListResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
	}
	return w.Code, got.Photos
}

func adminPhotoIDs(list []AdminClaimPhoto) string {
	var ids []string
	for _, p := range list {
		ids = append(ids, p.ID)
	}
	return strings.Join(ids, ",")
}

// ?auto=1 lists only the auto-approved photos, newest approval first, with
// or without status=approved; status=pending has none; any other auto
// value is 400; hidden nodes are left out; the key is required.
func TestAdminPhotos1304M4_AutoList(t *testing.T) {
	m := newAutoPhotoEnv(t)
	for _, q := range []string{"?auto=1", "?status=approved&auto=1"} {
		code, list := adminPhotoList(t, m, q)
		if code != http.StatusOK || adminPhotoIDs(list) != m2PhotoA+","+m2PhotoD {
			t.Fatalf("%s: %d %s, want A then D", q, code, adminPhotoIDs(list))
		}
		for _, p := range list {
			if !p.AutoApproved || p.Status != antennaclaim.PhotoApproved || p.ReviewedAt == nil {
				t.Fatalf("%s: %+v", q, p)
			}
		}
	}
	if code, list := adminPhotoList(t, m, "?status=pending&auto=1"); code != http.StatusOK || len(list) != 0 {
		t.Fatalf("pending and auto: %d %v", code, adminPhotoIDs(list))
	}
	for _, q := range []string{"?auto=0", "?auto=true", "?auto="} {
		code, _ := adminPhotoList(t, m, q)
		want := http.StatusBadRequest
		if q == "?auto=" {
			want = http.StatusOK // an empty value is no filter, like status
		}
		if code != want {
			t.Fatalf("%s: %d, want %d", q, code, want)
		}
	}
	// Without the filter the list is unchanged: all five, newest upload first.
	if code, list := adminPhotoList(t, m, ""); code != http.StatusOK || len(list) != 5 {
		t.Fatalf("unfiltered: %d %s", code, adminPhotoIDs(list))
	}
	if w := m.req("GET", "/api/admin/antenna-claims/photos?auto=1", ""); w.Code == http.StatusOK {
		t.Fatalf("without the key: %d", w.Code)
	}
	// A hidden node's auto-approved photo is left out.
	m.srv.cfg.SetNodeBlacklist([]string{m.mine})
	m.srv.claims.invalidateOwners()
	if code, list := adminPhotoList(t, m, "?auto=1"); code != http.StatusOK || adminPhotoIDs(list) != m2PhotoD {
		t.Fatalf("hidden: %d %s, want D only", code, adminPhotoIDs(list))
	}
	// Removal is the normal reject: one queued photo-reject.
	m.srv.cfg.SetNodeBlacklist(nil)
	if w := m.req("POST", "/api/admin/antenna-claims/photos/"+m2PhotoA+"/reject", "", adminKey); w.Code != http.StatusAccepted {
		t.Fatalf("reject: %d %s", w.Code, w.Body)
	}
	cmds := m.claimQueued()
	if len(cmds) != 1 || cmds[0].Op != antennaclaim.OpPhotoReject || cmds[0].PhotoID != m2PhotoA {
		t.Fatalf("queued %+v", cmds)
	}
}

// Q13: an auto-approved photo is served with a one-day cache, an
// administrator-approved one keeps the one-year immutable cache.
func TestStationPhotos1304M4_AutoCacheLifetime(t *testing.T) {
	m := newAutoPhotoEnv(t)
	for id, want := range map[string]string{m2PhotoA: "public, max-age=86400", m2PhotoB: photoCacheControl} {
		for _, size := range []string{"thumb", "full"} {
			w := m.req("GET", "/api/nodes/"+m.mine+"/photo/"+id+".jpg?size="+size, "")
			if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != want {
				t.Fatalf("%s %s: %d Cache-Control %q, want %q", id, size, w.Code, w.Header().Get("Cache-Control"), want)
			}
		}
	}
}

// The owner's list says autoApproved; the public /station never does, and
// an auto-approved photo is listed and can be the cover there like any.
func TestOwnerPhotos1304M4_AutoApprovedShown(t *testing.T) {
	m := newAutoPhotoEnv(t)
	w := m.req("GET", ownerPhotosPath(m.mine), "", withCookie(m.tok))
	var got AccountNodePhotosResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		t.Fatalf("owner list: %d %s", w.Code, w.Body)
	}
	auto := map[string]bool{}
	for _, p := range got.Photos {
		auto[p.ID] = p.AutoApproved
	}
	if !auto[m2PhotoA] || auto[m2PhotoB] || auto[m2PhotoC] {
		t.Fatalf("autoApproved %v", auto)
	}
	m.exec(`UPDATE node_claim_photos SET position = -5 WHERE photo_id = ?`, m2PhotoA)
	sw := m.req("GET", "/api/nodes/"+m.mine+"/station", "")
	var st struct {
		CoverPhotoID string `json:"coverPhotoId"`
	}
	if sw.Code != http.StatusOK || json.Unmarshal(sw.Body.Bytes(), &st) != nil || st.CoverPhotoID != m2PhotoA {
		t.Fatalf("station: %d %s, want cover A", sw.Code, sw.Body)
	}
	if strings.Contains(sw.Body.String(), "utoApproved") {
		t.Fatalf("/station exposes the auto flag: %s", sw.Body)
	}
}
