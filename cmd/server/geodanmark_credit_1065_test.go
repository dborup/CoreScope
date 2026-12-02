package main

import (
	"encoding/json"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// Issue #1065 M6 review: the Skærmkort credit links GeoDanmark's handle to
// its terms page, as the orthophoto credit does since M4. The browser builds
// that credit itself, so /api/config/client always carries the handle and
// the page, from the one definition in internal/dhm; no key or config needed.
func TestGeoDanmarkCreditSourceInClientConfig1065(t *testing.T) {
	for _, doc := range []string{`{}`, `{"map": {"tiles": {"providers": {` + datafordelerOn + `}}}}`} {
		body, _ := clientConfigFor(t, doc)
		var got struct {
			GeoDanmark *struct {
				SourceName string `json:"sourceName"`
				SourceURL  string `json:"sourceUrl"`
			} `json:"geoDanmark"`
		}
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatal(err)
		}
		g := got.GeoDanmark
		if g == nil || g.SourceName != dhm.GeoDanmarkHandle || g.SourceURL != dhm.GeoDanmarkTermsURL {
			t.Fatalf("%s: geoDanmark = %+v, want %q linked to %q", doc, g, dhm.GeoDanmarkHandle, dhm.GeoDanmarkTermsURL)
		}
	}
}
