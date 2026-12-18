package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// #1302 M2 — GET /api/hardware serves the kits of the SenseCAP Solar Node
// P1 (the battery and panel in the box) and on no other entry; the body is
// still marshalled once and the ETag still revalidates. The server only
// reads the embedded catalogue: nothing is written.
func TestHardware1302_CatalogueServesKits(t *testing.T) {
	_, router := setupTestServer(t)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/hardware", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/hardware: %d", w.Code)
	}
	var resp HardwareCatalogueResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	withKits := 0
	for _, e := range resp.Entries {
		if len(e.Kits) == 0 {
			continue
		}
		withKits++
		if e.Key != "seeed-sensecap-solar-p1" {
			t.Errorf("%s serves kits", e.Key)
			continue
		}
		pro := e.Kits[len(e.Kits)-1]
		if len(e.Kits) != 2 || e.Kits[0].ID != "p1" || pro.ID != "p1-pro" ||
			pro.BatteryWh == nil || *pro.BatteryWh != 48.2 || pro.SolarW == nil || *pro.SolarW != 5 {
			t.Errorf("P1 kits %+v", e.Kits)
		}
	}
	if withKits != 1 {
		t.Fatalf("%d entries serve kits, want the P1 only", withKits)
	}
	// An entry without kits has no "kits" key: one in the whole body.
	if n := bytes.Count(w.Body.Bytes(), []byte(`"kits":`)); n != 1 {
		t.Fatalf(`"kits": appears %d times in the body, want 1`, n)
	}
	tag := `"` + hardware.Version() + `"`
	req := httptest.NewRequest("GET", "/api/hardware", nil)
	req.Header.Set("If-None-Match", tag)
	w2 := httptest.NewRecorder()
	router.ServeHTTP(w2, req)
	if w2.Code != http.StatusNotModified || w2.Body.Len() != 0 {
		t.Fatalf("If-None-Match %s: %d, %d bytes", tag, w2.Code, w2.Body.Len())
	}
}

// The OpenAPI text documents the kits and where batteryWh comes from.
func TestOpenAPI1302_HardwareDescribesKits(t *testing.T) {
	d := routeDescriptions()["GET /api/hardware"].Description
	for _, want := range []string{"aliases?, kits?}", "kits (#1302)", "batteryWh = cells × cellMah × cellV ÷ 1000", "source is the vendor page"} {
		if !strings.Contains(d, want) {
			t.Errorf("GET /api/hardware description lacks %q", want)
		}
	}
}
