package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/mux"
)

func summary2114Get(t *testing.T, router *mux.Router, url string) []byte {
	t.Helper()
	req := httptest.NewRequest("GET", url, nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("%s: status %d: %.300s", url, w.Code, w.Body.String())
	}
	return w.Body.Bytes()
}

// TestTopologySummary2114_SameNumbersAsWholeAnswer: ?view=summary carries
// exactly the four values Overview draws, equal to the whole answer's, with
// and without hidden nodes and windows, and nothing else; it stays small
// whatever the lists weigh.
func TestTopologySummary2114_SameNumbersAsWholeAnswer(t *testing.T) {
	for name, cfg := range map[string]*Config{
		"plain":  {Port: 3000},
		"hidden": {Port: 3000, HiddenNamePrefixes: []string{"Node 1"}},
	} {
		t.Run(name, func(t *testing.T) {
			_, router := reach2043Router(t, cfg)
			for _, q := range []string{"", "window=24h", "window=1h"} {
				sep := "?"
				if q != "" {
					q, sep = "?"+q, "&"
				}
				fullRaw := summary2114Get(t, router, "/api/analytics/topology"+q+sep+"reach=shown")
				sumRaw := summary2114Get(t, router, "/api/analytics/topology"+q+sep+"view=summary")
				var full, sum map[string]json.RawMessage
				if err := json.Unmarshal(fullRaw, &full); err != nil {
					t.Fatal(err)
				}
				if err := json.Unmarshal(sumRaw, &sum); err != nil {
					t.Fatal(err)
				}
				keys := []string{"uniqueNodes", "avgHops", "maxHops", "hopDistribution"}
				if len(sum) != len(keys) {
					t.Fatalf("%s: summary has %d fields, want %d: %s", q, len(sum), len(keys), sumRaw)
				}
				for _, k := range keys {
					if !bytes.Equal(sum[k], full[k]) {
						t.Fatalf("%s: %s summary %s, whole answer %s", q, k, sum[k], full[k])
					}
				}
				if len(sumRaw) > 4096 || len(sumRaw)*20 > len(fullRaw) {
					t.Fatalf("%s: summary %d bytes, whole answer %d", q, len(sumRaw), len(fullRaw))
				}
				t.Logf("%s: summary %d bytes, whole answer %d", q, len(sumRaw), len(fullRaw))
			}
		})
	}
}
