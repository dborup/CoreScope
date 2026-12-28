package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// #1745: the node page asks GET /api/nodes/{pk}/clock-skew for every node,
// and a node without clock data answered 404, a console error on an
// ordinary page. The page now asks with ?optional=1: no data is then 200
// {"noData":true}. Every other caller (no optional=1) keeps the 404.

func TestNodeClockSkewOptional1745_NoDataIs200NoData(t *testing.T) {
	_, router, _ := setupClockSkewSampleLimitFixture(t)
	for _, q := range []string{"optional=1", "optional=1&sample_limit=0", "sample_limit=5&optional=1"} {
		req := httptest.NewRequest("GET", "/api/nodes/does-not-exist/clock-skew?"+q, nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: status = %d, want 200", q, w.Code)
		}
		if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Errorf("%s: Content-Type = %q", q, ct)
		}
		if got := strings.TrimSpace(w.Body.String()); got != `{"noData":true}` {
			t.Errorf("%s: body = %s, want {\"noData\":true}", q, got)
		}
	}
}

// Every other caller keeps today's 404 and text: no optional, or a value
// other than "1".
func TestNodeClockSkewOptional1745_OtherCallersKeep404(t *testing.T) {
	_, router, _ := setupClockSkewSampleLimitFixture(t)
	for _, q := range []string{"", "?optional=0", "?optional=true", "?optional=", "?sample_limit=5"} {
		req := httptest.NewRequest("GET", "/api/nodes/does-not-exist/clock-skew"+q, nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != http.StatusNotFound {
			t.Fatalf("%q: status = %d, want 404", q, w.Code)
		}
		var body map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("%q: invalid JSON: %v", q, err)
		}
		if body["error"] != "No clock skew data for this node" {
			t.Errorf("%q: error = %q", q, body["error"])
		}
	}
}

// A node with data answers the same with or without optional=1.
func TestNodeClockSkewOptional1745_DataUnchanged(t *testing.T) {
	_, router, _ := setupClockSkewSampleLimitFixture(t)
	get := func(q string) string {
		req := httptest.NewRequest("GET", "/api/nodes/"+clockSkewSampleLimitTestPK+"/clock-skew"+q, nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("%q: status = %d, want 200", q, w.Code)
		}
		return w.Body.String()
	}
	plain, opt := get(""), get("?optional=1")
	if plain != opt {
		t.Errorf("optional=1 changed a node with data:\n plain %s\n opt   %s", plain, opt)
	}
	var cs NodeClockSkew
	if err := json.Unmarshal([]byte(opt), &cs); err != nil || cs.Severity == "" {
		t.Errorf("want a clock-skew answer with severity, got %s (%v)", opt, err)
	}
	if strings.Contains(opt, "noData") {
		t.Errorf("a node with data must not say noData: %s", opt)
	}
	if get("?sample_limit=1") != get("?optional=1&sample_limit=1") {
		t.Error("optional=1 changed sample_limit's answer")
	}
}

// A hidden or blacklisted node answers like its detail (404), also with
// optional=1: the page never asks for one, and the opt-in must not tell a
// hidden node from a node without clock data.
func TestNodeClockSkewOptional1745_HiddenKeeps404(t *testing.T) {
	srv, router, _ := setupClockSkewSampleLimitFixture(t)
	srv.cfg.SetNodeBlacklist([]string{clockSkewSampleLimitTestPK})
	for _, pk := range []string{clockSkewSampleLimitTestPK} {
		req := httptest.NewRequest("GET", "/api/nodes/"+pk+"/clock-skew?optional=1", nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != http.StatusNotFound {
			t.Fatalf("blacklisted %s with optional=1: status = %d, want 404", pk, w.Code)
		}
		if strings.Contains(w.Body.String(), "noData") {
			t.Errorf("blacklisted: body says noData: %s", w.Body.String())
		}
	}
}

// The API reference names the opt-in.
func TestNodeClockSkewOptional1745_OpenAPI(t *testing.T) {
	d := routeDescriptions()["GET /api/nodes/{pubkey}/clock-skew"].Description
	if !strings.Contains(d, "optional=1") || !strings.Contains(d, "noData") {
		t.Errorf("the description does not name optional=1 and noData: %s", d)
	}
}
