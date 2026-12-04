package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// #1033 E: GET /api/admin/check tells the customizer whether the key the
// visitor typed is this server's admin key. It answers through
// requireAPIKey only: 200 {"ok":true} for the key, 401 for another key, 403
// without a key configured or for a weak one. It reads and writes nothing.
func TestAdminCheck1033(t *testing.T) {
	const strong = "a-strong-admin-key-for-1033"
	srv, router := setupTestServer(t)
	get := func(key string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", "/api/admin/check", nil)
		if key != "" {
			req.Header.Set("X-API-Key", key)
		}
		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)
		return rr
	}

	srv.cfg.APIKey = strong
	rr := get(strong)
	if rr.Code != http.StatusOK {
		t.Fatalf("the admin key: got %d, want 200 (%s)", rr.Code, rr.Body.String())
	}
	var body AdminCheckResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &body); err != nil || !body.OK {
		t.Fatalf("the admin key: body %q (err %v), want {\"ok\":true}", rr.Body.String(), err)
	}
	if cc := rr.Header().Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control %q, want no-store", cc)
	}
	for _, key := range []string{"", "another-strong-key-1033"} {
		if rr := get(key); rr.Code != http.StatusUnauthorized {
			t.Errorf("key %q: got %d, want 401", key, rr.Code)
		}
	}

	srv.cfg.APIKey = ""
	if rr := get(strong); rr.Code != http.StatusForbidden {
		t.Errorf("no key configured: got %d, want 403", rr.Code)
	}
	srv.cfg.APIKey = "password"
	if rr := get("password"); rr.Code != http.StatusForbidden {
		t.Errorf("a weak key: got %d, want 403", rr.Code)
	}

	// The check is a read: POST is not a route.
	srv.cfg.APIKey = strong
	req := httptest.NewRequest("POST", "/api/admin/check", nil)
	req.Header.Set("X-API-Key", strong)
	rr = httptest.NewRecorder()
	router.ServeHTTP(rr, req)
	if rr.Code == http.StatusOK {
		t.Errorf("POST /api/admin/check answered 200")
	}

	meta, ok := routeDescriptions()["GET /api/admin/check"]
	if !ok || !meta.Auth {
		t.Errorf("GET /api/admin/check must be documented with Auth: %+v", meta)
	}
}
