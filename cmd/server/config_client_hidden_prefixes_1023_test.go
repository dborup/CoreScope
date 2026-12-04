package main

import (
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"testing"
)

// #1023 M4: /api/config/client publishes the hidden-name prefixes the server
// enforces, so the Nodes page can drop a cached node when a WebSocket advert
// renames it into hiding. The list must be exactly IsNameHidden's (an empty
// entry is skipped there, a whitespace-only one is not), and [] when hiding
// by name is off -- never null, so the client needs no undefined guard.
func TestConfigClientHiddenNamePrefixes(t *testing.T) {
	cases := []struct {
		name string
		set  []string
		want []string
	}{
		{"default marker", []string{"🚫"}, []string{"🚫"}},
		{"empty entries skipped, whitespace kept as enforced", []string{"", "🚫", " ", "X-"}, []string{"🚫", " ", "X-"}},
		{"off", []string{}, []string{}},
		{"unset", nil, []string{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, router := setupTestServer(t)
			if tc.set != nil {
				srv.cfg.SetHiddenNamePrefixes(tc.set)
			}
			w := httptest.NewRecorder()
			router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
			if w.Code != 200 {
				t.Fatalf("status %d", w.Code)
			}
			var body struct {
				HiddenNamePrefixes *[]string `json:"hiddenNamePrefixes"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode: %v", err)
			}
			if body.HiddenNamePrefixes == nil {
				t.Fatalf("hiddenNamePrefixes missing or null in %s", w.Body.String())
			}
			if got := *body.HiddenNamePrefixes; !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("hiddenNamePrefixes = %q, want %q", got, tc.want)
			}
			for _, p := range tc.want {
				if !srv.cfg.IsNameHidden(p + "node") {
					t.Fatalf("published prefix %q is not one IsNameHidden enforces", p)
				}
			}
		})
	}
}
