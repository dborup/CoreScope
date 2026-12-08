package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #633 M3: GET /api/observers/{id}/neighbors/metrics, every current visible
// neighbour's SNR history in one request instead of one per-link request
// per row.

// nb633Series is the bulk response as a client decodes it.
type nb633Series struct {
	Series []struct {
		Pubkey string            `json:"pubkey"`
		Points []json.RawMessage `json:"points"`
	} `json:"series"`
}

func nb633SeriesByKey(t *testing.T, s nb633Series) map[string][]json.RawMessage {
	t.Helper()
	out := map[string][]json.RawMessage{}
	for _, e := range s.Series {
		if _, dup := out[e.Pubkey]; dup {
			t.Errorf("series %s served twice", e.Pubkey)
		}
		out[e.Pubkey] = e.Points
	}
	return out
}

func nb633Ago(d time.Duration) string { return time.Now().UTC().Add(-d).Format(time.RFC3339) }

// Every visible neighbour of the current snapshot has exactly the series
// the per-link endpoint serves for it, with the default window and with an
// explicit since; a former neighbour (history, no snapshot row) is not
// served; a neighbour with no history has an empty series, not null.
func TestObserverNeighborSeries633_MatchesPerLink(t *testing.T) {
	s, r := setupTestServer(t)
	const former = "a633000000000000000000000000000000000000000000000000000000000009"
	day := 24 * time.Hour
	nb633Report(t, s.db, "obs1", nb633Ago(time.Hour), 5, visPK, nb633VisA, nb633VisB)
	nb633Metric(t, s.db, "obs1", visPK, nb633Ago(40*day), 1.0, 10) // outside the default 30 days
	nb633Metric(t, s.db, "obs1", visPK, nb633Ago(20*day), 2.5, 20)
	nb633Metric(t, s.db, "obs1", visPK, nb633Ago(2*day), -3.75, nil)
	nb633Metric(t, s.db, "obs1", visPK, nb633Ago(time.Hour), 4.0, 30)
	nb633Metric(t, s.db, "obs1", nb633VisA, nb633Ago(time.Hour), 1.5, nil)
	nb633Metric(t, s.db, "obs1", former, nb633Ago(3*day), 9.0, 5)
	nb633Metric(t, s.db, "obs2", visPK, nb633Ago(time.Hour), 8.0, 1) // another observer's link

	for _, since := range []string{"", nb633Ago(45 * day), nb633Ago(10 * day)} {
		t.Run("since="+since, func(t *testing.T) {
			q := ""
			if since != "" {
				q = "?since=" + url.QueryEscape(since)
			}
			var bulk nb633Series
			body := nb633Get(t, r, "/api/observers/obs1/neighbors/metrics"+q, &bulk)
			got := nb633SeriesByKey(t, bulk)
			if len(got) != 3 {
				t.Fatalf("%d series, want 3 (the snapshot): %s", len(got), body)
			}
			if strings.Contains(body, former) {
				t.Errorf("a former neighbour (not in the snapshot) is served: %s", body)
			}
			for _, k := range []string{visPK, nb633VisA, nb633VisB} {
				var link struct {
					Metrics []json.RawMessage `json:"metrics"`
				}
				nb633Get(t, r, "/api/observers/obs1/neighbors/"+k+"/metrics"+q, &link)
				pts, ok := got[k]
				if !ok {
					t.Errorf("%s: no series", k)
					continue
				}
				a, _ := json.Marshal(pts)
				b, _ := json.Marshal(link.Metrics)
				if string(a) != string(b) {
					t.Errorf("%s: bulk %s != per-link %s", k, a, b)
				}
			}
			if !strings.Contains(body, `"points":[]`) {
				t.Errorf("a neighbour with no history must have an empty points array: %s", body)
			}
		})
	}
	// The default window drops the 40-day point; 45 days keeps it.
	var d, w nb633Series
	nb633Get(t, r, "/api/observers/obs1/neighbors/metrics", &d)
	nb633Get(t, r, "/api/observers/obs1/neighbors/metrics?since="+url.QueryEscape(nb633Ago(45*day)), &w)
	if n, m := len(nb633SeriesByKey(t, d)[visPK]), len(nb633SeriesByKey(t, w)[visPK]); n != 3 || m != 4 {
		t.Errorf("visPK points: default %d (want 3), 45 days %d (want 4)", n, m)
	}
}

// A hidden neighbour of each kind is not in the series, and the visible
// ones are.
func TestObserverNeighborSeries633_HiddenKinds(t *testing.T) {
	for _, mode := range []string{"none", "prefix", "blacklist", "obs-blacklist", "advert"} {
		t.Run(mode, func(t *testing.T) {
			f := nb633HiddenFixture(t, mode)
			var bulk nb633Series
			body := nb633Get(t, f.router, "/api/observers/obs1/neighbors/metrics", &bulk)
			got := nb633SeriesByKey(t, bulk)
			_, hidden := got[hidPK]
			if want := mode != "none"; hidden == want {
				t.Errorf("hidden neighbour served = %v, want %v: %s", hidden, !want, body)
			}
			if mode != "none" && strings.Contains(strings.ToLower(body), hidPK[:12]) {
				t.Errorf("body carries the hidden key: %s", body)
			}
			for _, k := range []string{visPK, nb633VisA} {
				if len(got[k]) != 1 {
					t.Errorf("%s: %d points, want 1", k, len(got[k]))
				}
			}
		})
	}
}

// Renamed to a hidden name and not yet rebuilt into the snapshot: the
// name-aware predicate already drops it, as on /neighbors.
func TestObserverNeighborSeries633_HiddenByNameBeforeRebuild(t *testing.T) {
	f := nb633HiddenFixtureNoAdvert(t)
	if _, err := f.srv.db.conn.Exec(`UPDATE nodes SET name = '🚫HideMe' WHERE public_key = ?`, hidPK); err != nil {
		t.Fatal(err)
	}
	var bulk nb633Series
	body := nb633Get(t, f.router, "/api/observers/obs1/neighbors/metrics", &bulk)
	if _, ok := nb633SeriesByKey(t, bulk)[hidPK]; ok {
		t.Errorf("hidden-by-name neighbour served: %s", body)
	}
	if len(bulk.Series) != 2 {
		t.Errorf("%d series, want 2", len(bulk.Series))
	}
}

// A never-reporting observer has an empty list (not null, not an error);
// a blacklisted observer answers 404 like its other neighbour endpoints;
// a malformed since is a 400.
func TestObserverNeighborSeries633_EmptyBlacklistBadSince(t *testing.T) {
	s, r := setupTestServer(t)
	var bulk nb633Series
	if body := nb633Get(t, r, "/api/observers/obs2/neighbors/metrics", &bulk); strings.TrimSpace(body) != `{"series":[]}` {
		t.Errorf("never-reported body = %s, want {\"series\":[]}", body)
	}

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers/obs1/neighbors/metrics?since=yesterday", nil))
	if w.Code != http.StatusBadRequest {
		t.Errorf("since=yesterday: status %d, want 400", w.Code)
	}

	bl := mux.NewRouter()
	NewServer(s.db, &Config{Port: 3000, ObserverBlacklist: []string{"obs1"}}, NewHub()).RegisterRoutes(bl)
	w = httptest.NewRecorder()
	bl.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers/OBS1/neighbors/metrics", nil))
	if w.Code != http.StatusNotFound {
		t.Errorf("blacklisted observer: status %d, want 404", w.Code)
	}
}

// The window never reaches further back than neighborSeriesMaxDays, and a
// series keeps at most neighborSeriesMaxPoints points, the newest, still
// oldest first.
func TestObserverNeighborSeries633_Bounds(t *testing.T) {
	s, r := setupTestServer(t)
	day := 24 * time.Hour
	nb633Report(t, s.db, "obs1", nb633Ago(time.Hour), -1, visPK, nb633VisA)
	nb633Metric(t, s.db, "obs1", visPK, nb633Ago(time.Duration(neighborSeriesMaxDays+10)*day), 1.0, 1)
	for i := 5; i >= 1; i-- {
		nb633Metric(t, s.db, "obs1", nb633VisA, nb633Ago(time.Duration(i)*day), float64(i), i)
	}

	var bulk nb633Series
	nb633Get(t, r, "/api/observers/obs1/neighbors/metrics?since="+url.QueryEscape(nb633Ago(1000*day)), &bulk)
	if n := len(nb633SeriesByKey(t, bulk)[visPK]); n != 0 {
		t.Errorf("a point older than %d days is served (%d points)", neighborSeriesMaxDays, n)
	}

	old := neighborSeriesMaxPoints
	neighborSeriesMaxPoints = 2
	t.Cleanup(func() { neighborSeriesMaxPoints = old })
	nb633Get(t, r, "/api/observers/obs1/neighbors/metrics", &bulk)
	pts := nb633SeriesByKey(t, bulk)[nb633VisA]
	var snrs []float64
	for _, p := range pts {
		var v struct {
			SNR float64 `json:"snr"`
		}
		_ = json.Unmarshal(p, &v)
		snrs = append(snrs, v.SNR)
	}
	if fmt.Sprint(snrs) != "[2 1]" {
		t.Errorf("capped series SNRs = %v, want the newest two oldest first, [2 1]", snrs)
	}
}

// The openapi spec documents the endpoint and its named response.
func TestObserverNeighborSeries633_OpenAPI(t *testing.T) {
	spec := fetchSpec(t)
	schemas := asMap(t, asMap(t, spec["components"], "components")["schemas"], "schemas")
	resp := asMap(t, asMap(t, schemas["ObserverNeighborSeriesResp"], "ObserverNeighborSeriesResp")["properties"], "properties")
	if _, ok := resp["series"]; !ok {
		t.Error("ObserverNeighborSeriesResp.properties.series missing")
	}
	ser := asMap(t, asMap(t, schemas["ObserverNeighborSeries"], "ObserverNeighborSeries")["properties"], "properties")
	for _, k := range []string{"pubkey", "points"} {
		if _, ok := ser[k]; !ok {
			t.Errorf("ObserverNeighborSeries.properties.%s missing", k)
		}
	}
	paths := asMap(t, spec["paths"], "paths")
	get := asMap(t, asMap(t, paths["/api/observers/{id}/neighbors/metrics"], "path")["get"], "get")
	if b, _ := json.Marshal(get); !strings.Contains(string(b), "#/components/schemas/ObserverNeighborSeriesResp") || !strings.Contains(string(b), `"since"`) {
		t.Errorf("/api/observers/{id}/neighbors/metrics: no response ref or since param: %s", b)
	}
}

// BenchmarkObserverNeighborSeries633 is the plan's perf table at scale:
// 2,000 observers x 20 neighbours x 30 daily reports (1.2 M metrics rows).
// "bulk" is the page's one request (M3); "per-link-x20" is the 20 requests
// it replaces.
func BenchmarkObserverNeighborSeries633(b *testing.B) {
	const observers, neighbours, days = 2000, 20, 30
	db := setupTestDB(b)
	defer db.Close()
	tx, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	snap, _ := tx.Prepare(`INSERT INTO observer_neighbors (observer_id, neighbor_pubkey, scopes, status, reported_at) VALUES (?, ?, '', 'responded', ?)`)
	met, _ := tx.Prepare(`INSERT INTO observer_neighbor_metrics (observer_id, neighbor_pubkey, timestamp, snr, heard_secs_ago) VALUES (?, ?, ?, ?, ?)`)
	now := time.Now().UTC().Truncate(time.Hour)
	key := func(o, n int) string { return fmt.Sprintf("%032x%032x", o, n) }
	for o := 0; o < observers; o++ {
		id := fmt.Sprintf("obs%04d", o)
		for n := 0; n < neighbours; n++ {
			if _, err := snap.Exec(id, key(o, n), now.Format(time.RFC3339)); err != nil {
				b.Fatal(err)
			}
			for d := 0; d < days; d++ {
				if _, err := met.Exec(id, key(o, n), now.Add(-time.Duration(d)*24*time.Hour).Format(time.RFC3339), float64(n%15)-5, sql.NullInt64{Int64: int64(d), Valid: d%3 != 0}); err != nil {
					b.Fatal(err)
				}
			}
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	if _, err := db.conn.Exec(`ANALYZE`); err != nil {
		b.Fatal(err)
	}
	srv := NewServer(db, &Config{Port: 3000}, NewHub())
	r := mux.NewRouter()
	srv.RegisterRoutes(r)
	get := func(b *testing.B, path string) {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != http.StatusOK {
			b.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
	}
	const target = 1234
	b.Run("bulk", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			get(b, fmt.Sprintf("/api/observers/obs%04d/neighbors/metrics", target))
		}
	})
	b.Run("per-link-x20", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			for n := 0; n < neighbours; n++ {
				get(b, fmt.Sprintf("/api/observers/obs%04d/neighbors/%s/metrics", target, key(target, n)))
			}
		}
	})
}
