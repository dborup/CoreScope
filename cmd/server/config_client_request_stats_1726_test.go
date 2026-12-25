package main

import (
	"encoding/json"
	"net/http/httptest"
	"testing"
)

// #1726: /api/config/client says whether request statistics are on
// (repeaterRequestStats.enabled, default on), so the pages show no
// Requests tab and ask no /requests endpoint when they are off.

func clientConfigRequestStats(t *testing.T, srv *Server) (bool, bool) {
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
	raw, present := body["requestStats"]
	if !present {
		return false, false
	}
	var on bool
	if err := json.Unmarshal(raw, &on); err != nil {
		t.Fatalf("requestStats is %s: %v", raw, err)
	}
	return on, true
}

func TestConfigClientRequestStats1726(t *testing.T) {
	cases := []struct {
		name string
		cfg  *RepeaterRequestStatsConfig
		want bool
	}{
		{"default on", nil, true},
		{"enabled", &RepeaterRequestStatsConfig{Enabled: true, WindowDays: 7}, true},
		{"disabled", &RepeaterRequestStatsConfig{Enabled: false, WindowDays: 7}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			srv, _ := setupTestServer(t)
			srv.cfg.RepeaterRequestStats = c.cfg
			on, present := clientConfigRequestStats(t, srv)
			if !present || on != c.want {
				t.Fatalf("requestStats = %v (present %v), want %v", on, present, c.want)
			}
		})
	}
}
