package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1692 review F3: a since/until with a zone offset is the moment it names,
// not its clock digits read as UTC.
func TestPacketsWindowBoundWithOffset1692(t *testing.T) {
	for in, want := range map[string]string{
		"":                              "",
		"2026-12-25T10:00:00Z":          "2026-12-25T10:00:00Z",
		"2026-12-25T10:00:00.250Z":      "2026-12-25T10:00:00.250Z",
		"2026-12-25T12:00:00+02:00":     "2026-12-25T10:00:00Z",
		"2026-12-25T12:00:00.250+02:00": "2026-12-25T10:00:00.250Z",
		"2026-12-24T22:30:00-03:00":     "2026-12-25T01:30:00Z",
		"2026-12-25 12:00:00":           "2026-12-25 12:00:00",
		"1766656800":                    "1766656800",
	} {
		if got := utcWindowBound(in); got != want {
			t.Errorf("utcWindowBound(%q) = %q, want %q", in, got, want)
		}
	}

	store, base := setupWindowRule1692(t)
	srv := NewServer(store.db, &Config{Port: 3000}, NewHub())
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	get := func(since, until time.Time, layout string, zone *time.Location, extra string) string {
		t.Helper()
		target := fmt.Sprintf("/api/packets?limit=50&since=%s&until=%s%s",
			url.QueryEscape(since.In(zone).Format(layout)), url.QueryEscape(until.In(zone).Format(layout)), extra)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", target, nil))
		var r PacketResult
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &r) != nil {
			t.Fatalf("%s: %d %s", target, w.Code, w.Body.String())
		}
		return fmt.Sprint(window1692Hashes(&r))
	}
	until := base.Add(20 * time.Minute)
	ms := "2006-01-02T15:04:05.000Z07:00"
	want := get(base, until, ms, time.UTC, "")
	if want == "[]" {
		t.Fatal("precondition: the UTC window is empty")
	}
	for _, zone := range []*time.Location{time.FixedZone("", 2*3600), time.FixedZone("", -3*3600)} {
		for _, extra := range []string{"", "&groupByHash=true"} {
			if got := get(base, until, ms, zone, extra); got != want {
				t.Errorf("zone %s %q: got %s, want %s as in UTC", base.In(zone).Format("-07:00"), extra, got, want)
			}
		}
	}
}
