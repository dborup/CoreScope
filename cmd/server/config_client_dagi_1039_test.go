package main

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"reflect"
	"testing"
)

// #1039 M1: /api/config/client says whether DAGI is on, so Home can hide
// its "Find your area" block without fetching the 29 KB /api/config/dagi.
// On means what every DAGI endpoint needs: dagi.enabled (missing: on) and
// an embedded asset that loads (Server.dagiIndex).

func clientConfigDagi(t *testing.T, srv *Server) (bool, bool) {
	t.Helper()
	w := httptest.NewRecorder()
	srv.handleConfigClient(w, httptest.NewRequest("GET", "/api/config/client", nil))
	if w.Code != 200 {
		t.Fatalf("status %d", w.Code)
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	raw, present := body["dagi"]
	if !present {
		return false, false
	}
	var on bool
	if err := json.Unmarshal(raw, &on); err != nil {
		t.Fatalf("dagi is %s, want a bool", raw)
	}
	return on, true
}

func TestConfigClientDagi1039_OnByDefault(t *testing.T) {
	srv, _ := setupTestServer(t)
	srv.cfg.Dagi = nil
	on, present := clientConfigDagi(t, srv)
	if !present || !on {
		t.Fatalf("dagi = %v (present %v), want true", on, present)
	}
}

func TestConfigClientDagi1039_OffWhenDisabled(t *testing.T) {
	srv, _ := setupTestServer(t)
	off := false
	srv.cfg.Dagi = &DagiConfig{Enabled: &off}
	on, present := clientConfigDagi(t, srv)
	if !present || on {
		t.Fatalf("dagi = %v (present %v), want false and present", on, present)
	}
}

func TestConfigClientDagi1039_OffWhenAssetDoesNotLoad(t *testing.T) {
	srv, _ := setupTestServer(t)
	srv.cfg.Dagi = nil
	saved := dagiDefault
	dagiDefault = func() (*dagiIndex, error) { return nil, errors.New("asset broken (test)") }
	defer func() { dagiDefault = saved }()
	on, present := clientConfigDagi(t, srv)
	if !present || on {
		t.Fatalf("dagi = %v (present %v), want false when the asset does not load", on, present)
	}
}

// A named bool, not an interface{} (#1383).
func TestConfigClientDagi1039_FieldIsBool(t *testing.T) {
	f, ok := reflect.TypeOf(ClientConfigResponse{}).FieldByName("Dagi")
	if !ok || f.Type.Kind() != reflect.Bool || f.Tag.Get("json") != "dagi" {
		t.Fatalf("ClientConfigResponse.Dagi must be a bool tagged json:\"dagi\", got %+v", f)
	}
}
