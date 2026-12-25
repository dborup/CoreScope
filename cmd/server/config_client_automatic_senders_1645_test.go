package main

import (
	"encoding/json"
	"net/http/httptest"
	"testing"
)

// #1645 M2: /api/config/client says whether Automatic senders is on, so
// the Analytics tab shows only then and the page never asks the endpoint
// while it is off. On means exactly what the endpoint needs: the store's
// worker exists (newAutomaticSenders returns nil while
// automaticSenders.enabled is false), so the flag and the 404 agree.

func clientConfigAutomaticSenders(t *testing.T, srv *Server) (bool, bool) {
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
	raw, present := body["automaticSenders"]
	if !present {
		return false, false
	}
	var on bool
	if err := json.Unmarshal(raw, &on); err != nil {
		t.Fatalf("automaticSenders is %s, want a bool", raw)
	}
	return on, true
}

func TestConfigClientAutomaticSenders1645_OffLeavesItOut(t *testing.T) {
	srv, _ := asServer(t, &Config{}, nil, nil)
	if on, present := clientConfigAutomaticSenders(t, srv); on || present {
		t.Fatalf("off: automaticSenders on=%v present=%v, want absent", on, present)
	}
	// No store at all (a server without packets) is off too.
	srv.store = nil
	if _, present := clientConfigAutomaticSenders(t, srv); present {
		t.Fatal("no store: automaticSenders present, want absent")
	}
}

func TestConfigClientAutomaticSenders1645_OnSaysSo(t *testing.T) {
	srv, r := asServer(t, &Config{}, &asSnapshot{}, nil)
	on, present := clientConfigAutomaticSenders(t, srv)
	if !on || !present {
		t.Fatalf("on: automaticSenders on=%v present=%v, want true", on, present)
	}
	// The flag and the endpoint agree.
	if code, _, _ := asGet(t, r, "/api/analytics/automatic-senders"); code != 200 {
		t.Fatalf("flag on but the endpoint answers %d", code)
	}
}
