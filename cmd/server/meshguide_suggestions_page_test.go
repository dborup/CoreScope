package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/mux"
)

// #1326 M4: what the Channels page needs from the server for its
// suggestions.

// clientConfigSuggestions is /api/config/client's channelSuggestions and
// whether the key is there at all.
func clientConfigSuggestions(t *testing.T, srv *Server) (bool, bool) {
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
	raw, present := body["channelSuggestions"]
	if !present {
		return false, false
	}
	var on bool
	if err := json.Unmarshal(raw, &on); err != nil {
		t.Fatalf("channelSuggestions is %s, want a bool", raw)
	}
	return on, true
}

// With meshguideChatsPath unset the client config is as before (no key),
// so the page makes no /api/known-channels request it did not make before.
// With it set, the page is told, before any request of its own.
func TestConfigClientChannelSuggestions(t *testing.T) {
	srv, _ := setupTestServer(t)
	if on, present := clientConfigSuggestions(t, srv); present || on {
		t.Fatalf("off: channelSuggestions = %v (present %v), want absent", on, present)
	}
	srv.meshguide = newMeshguideServed(parseMeshguideFixture(t))
	if on, present := clientConfigSuggestions(t, srv); !present || !on {
		t.Fatalf("on: channelSuggestions = %v (present %v), want true", on, present)
	}
}

// knownChannelsAreaName is the areaName of /api/known-channels?area=…
// (empty when the key is absent).
func knownChannelsAreaName(t *testing.T, srv *Server, query string) string {
	t.Helper()
	r := mux.NewRouter()
	r.HandleFunc("/api/known-channels", srv.handleKnownChannels).Methods("GET")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/known-channels"+query, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("%s: status %d: %s", query, w.Code, w.Body)
	}
	var body struct {
		AreaName *string `json:"areaName"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.AreaName == nil {
		return ""
	}
	if *body.AreaName == "" {
		t.Fatalf("%s: areaName present but empty", query)
	}
	return *body.AreaName
}

// The "Suggested for Roskilde" title of ?suggest= needs the area's name;
// the page would otherwise fetch the 29 KB /api/config/dagi for it.
func TestKnownChannelsAreaName(t *testing.T) {
	srv := areaServer(t)
	idx := testDagiIndex(t)
	for _, c := range []struct{ q, want string }{
		{"", ""},
		{"?area=kommune:" + dagiCodeByName(t, idx, DagiKommune, "Roskilde"), "Roskilde"},
		{"?area=postnr:4000", "Roskilde"},
		{"?area=landsdel:" + dagiCodeByName(t, idx, DagiLandsdel, "Fyn"), "Fyn"},
		{"?area=dkregion:" + dagiCodeByName(t, idx, DagiRegion, "Region Sjælland"), "Region Sjælland"},
	} {
		if got := knownChannelsAreaName(t, srv, c.q); got != c.want {
			t.Errorf("%q: areaName %q, want %q", c.q, got, c.want)
		}
	}
}
