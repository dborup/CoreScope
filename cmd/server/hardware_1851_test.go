package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// #1851 — GET /api/hardware serves the Seeed Studio MeshPager X2 like the
// other GUI-only devices: name, maker and the ESP32 family, not
// repeater-capable.
func TestHardware1851_CatalogueServesMeshPagerX2(t *testing.T) {
	_, router := setupTestServer(t)
	req := httptest.NewRequest("GET", "/api/hardware", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/hardware: %d", w.Code)
	}
	var resp HardwareCatalogueResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	for _, e := range resp.Entries {
		if e.Key != "seeed-meshpager-x2" {
			continue
		}
		if e.Name != "Seeed Studio MeshPager X2" || e.Maker != "Seeed Studio" || e.Group != hardware.GroupESP ||
			e.MCU != "" || e.Radio != "" || e.RepeaterCapable || e.Retired {
			t.Fatalf("served %+v", e)
		}
		return
	}
	t.Fatal("GET /api/hardware does not serve seeed-meshpager-x2")
}
