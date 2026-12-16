package main

// #1304 M3 — the browser reads the per-node photo caps from GET
// /api/antenna-claims/config (owner Q12: operator-only limits, no
// customizer), so the uploader stops queueing at maxPendingPerNode and the
// owner strip and admin queue warn at maxApprovedPerNode, with no number
// hard-coded in the page.

import (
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
