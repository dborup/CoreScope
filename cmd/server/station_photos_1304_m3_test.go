package main

// #1304 M3 — the browser reads the per-node photo caps from GET
// /api/antenna-claims/config (owner Q12: operator-only limits, no
// customizer), so the uploader stops queueing at maxPendingPerNode and the
// owner strip and admin queue warn at maxApprovedPerNode, with no number
// hard-coded in the page.

import (
	"net/http"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

func TestStationPhotos1304M3_ConfigCarriesPerNodeCaps(t *testing.T) {
	env := photosEnv(t, nil)
	cfg := decode[AntennaClaimConfigResponse](t, env.do("GET", "/api/antenna-claims/config", "", ""))
	if cfg.MaxPendingPerNode != antennaclaim.DefaultPhotoMaxPendingPerNode || cfg.MaxApprovedPerNode != antennaclaim.DefaultPhotoMaxApprovedPerNode {
		t.Fatalf("defaults: pending %d approved %d, want %d and %d", cfg.MaxPendingPerNode, cfg.MaxApprovedPerNode,
			antennaclaim.DefaultPhotoMaxPendingPerNode, antennaclaim.DefaultPhotoMaxApprovedPerNode)
	}

	env = photosEnv(t, func(c *antennaclaim.Config) {
		c.Photos = &antennaclaim.PhotoConfig{MaxPendingPerNode: 2, MaxApprovedPerNode: 4}
	})
	raw := env.do("GET", "/api/antenna-claims/config", "", "").Body.String()
	for _, want := range []string{`"maxPendingPerNode":2`, `"maxApprovedPerNode":4`} {
		if !strings.Contains(raw, want) {
			t.Errorf("config %s lacks %s", raw, want)
		}
	}
}

// #1304 M3 review F1: "Approve all for this node" names the pending photos
// the review page showed ({photoIds}), and only those are queued. A photo
// uploaded after the page was drawn is not in the command, so it stays
// pending; ids that are no longer pending photos of the node answer 409;
// a missing or malformed list is 400 and queues nothing.
func TestAdminPhotos1304M3_ApproveNodeShownIDs(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	path := "/api/admin/antenna-claims/nodes/" + m.mine + "/photos/approve"
	const later = "c0c0c0c0c0c0c0c0"
	// Uploaded after the page showed m2PhotoC.
	m.store(later, "c000000000000001", m.mine, antennaclaim.PhotoPending)
	for name, body := range map[string]string{
		"no body":       "",
		"no ids":        `{}`,
		"empty ids":     `{"photoIds":[]}`,
		"duplicate ids": `{"photoIds":["` + m2PhotoC + `","` + m2PhotoC + `"]}`,
		"bad id":        `{"photoIds":["../../etc/passwd"]}`,
		"two objects":   `{"photoIds":["` + m2PhotoC + `"]}{}`,
	} {
		if w := m.req("POST", path, body, adminKey); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	for name, id := range map[string]string{"approved": m2PhotoA, "another node's": m2PhotoE, "unknown": "abababababababab"} {
		w := m.req("POST", path, `{"photoIds":["`+id+`"]}`, adminKey)
		if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), antennaclaim.NoShownPhotoPendingRefusal) {
			t.Errorf("%s photo: %d %s", name, w.Code, w.Body)
		}
	}
	if n := len(m.claimQueued()); n != 0 {
		t.Fatalf("refusals queued: %d", n)
	}
	if w := m.req("POST", path, `{"photoIds":["`+m2PhotoC+`","`+m2PhotoA+`"]}`, adminKey); w.Code != http.StatusAccepted {
		t.Fatalf("approve the shown: %d %s", w.Code, w.Body)
	}
	cmds := m.claimQueued()
	if len(cmds) != 1 || cmds[0].Op != antennaclaim.OpPhotoApproveNode || strings.Join(cmds[0].PhotoIDs, ",") != m2PhotoC+","+m2PhotoA {
		t.Fatalf("queued %+v", cmds)
	}
	for _, id := range cmds[0].PhotoIDs {
		if id == later {
			t.Fatal("the photo uploaded after the page was drawn is in the command")
		}
	}
}
