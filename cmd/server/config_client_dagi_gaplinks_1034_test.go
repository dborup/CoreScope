package main

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"reflect"
	"testing"
)

// #1034 M3: /api/config/client carries dagi.gapLinks as dagiGapLinks, so the
// Home recruiting card can decide whether to show without fetching the
// 29 KB /api/config/dagi (which Home leaves alone until the postnummer field
// is touched, #1039 M1). Present only when DAGI is on and a link is set.

func clientConfigGapLinks(t *testing.T, srv *Server) (*DagiGapLinks, bool) {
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
	raw, present := body["dagiGapLinks"]
	if !present {
		return nil, false
	}
	var links DagiGapLinks
	if err := json.Unmarshal(raw, &links); err != nil {
		t.Fatalf("dagiGapLinks is %s: %v", raw, err)
	}
	return &links, true
}

func TestConfigClientDagiGapLinks1034_AbsentByDefault(t *testing.T) {
	srv, _ := setupTestServer(t)
	srv.cfg.Dagi = nil
	if l, present := clientConfigGapLinks(t, srv); present {
		t.Fatalf("dagiGapLinks = %+v, want absent without dagi.gapLinks", l)
	}
}

func TestConfigClientDagiGapLinks1034_PresentWhenSet(t *testing.T) {
	srv, _ := setupTestServer(t)
	want := DagiGapLinks{ObserverGuideURL: "/observer/", HardwareURL: "https://example.org/hw"}
	srv.cfg.Dagi = &DagiConfig{GapLinks: &want}
	got, present := clientConfigGapLinks(t, srv)
	if !present || *got != want {
		t.Fatalf("dagiGapLinks = %+v (present %v), want %+v", got, present, want)
	}
	// The same links as /api/config/dagi serves.
	w := httptest.NewRecorder()
	srv.handleConfigDagi(w, httptest.NewRequest("GET", "/api/config/dagi", nil))
	var full DagiConfigResponse
	if err := json.Unmarshal(w.Body.Bytes(), &full); err != nil {
		t.Fatalf("decode /api/config/dagi: %v", err)
	}
	if full.GapLinks == nil || *full.GapLinks != *got {
		t.Fatalf("/api/config/dagi gapLinks = %+v, client config %+v", full.GapLinks, got)
	}
}

func TestConfigClientDagiGapLinks1034_AbsentWhenDagiOff(t *testing.T) {
	srv, _ := setupTestServer(t)
	off := false
	srv.cfg.Dagi = &DagiConfig{Enabled: &off, GapLinks: &DagiGapLinks{ObserverGuideURL: "/observer/"}}
	if l, present := clientConfigGapLinks(t, srv); present {
		t.Fatalf("dagiGapLinks = %+v, want absent with dagi.enabled false", l)
	}
}

func TestConfigClientDagiGapLinks1034_AbsentWhenAssetDoesNotLoad(t *testing.T) {
	srv, _ := setupTestServer(t)
	srv.cfg.Dagi = &DagiConfig{GapLinks: &DagiGapLinks{ObserverGuideURL: "/observer/"}}
	saved := dagiDefault
	dagiDefault = func() (*dagiIndex, error) { return nil, errors.New("asset broken (test)") }
	defer func() { dagiDefault = saved }()
	if l, present := clientConfigGapLinks(t, srv); present {
		t.Fatalf("dagiGapLinks = %+v, want absent when the DAGI asset does not load", l)
	}
}

// A named struct pointer, not an interface{} (#1383).
func TestConfigClientDagiGapLinks1034_FieldIsTyped(t *testing.T) {
	f, ok := reflect.TypeOf(ClientConfigResponse{}).FieldByName("DagiGapLinks")
	if !ok || f.Type != reflect.TypeOf(&DagiGapLinks{}) || f.Tag.Get("json") != "dagiGapLinks,omitempty" {
		t.Fatalf("ClientConfigResponse.DagiGapLinks must be *DagiGapLinks tagged json:\"dagiGapLinks,omitempty\", got %+v", f)
	}
}
