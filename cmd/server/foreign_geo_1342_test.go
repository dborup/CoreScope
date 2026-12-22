package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
)

type geoNode1342 struct {
	Key     string `json:"public_key"`
	Legacy  *bool  `json:"foreign"`
	Foreign *bool  `json:"foreign_geo"`
	Source  string `json:"foreign_source"`
}

func TestForeignGeoAPI1342(t *testing.T) {
	srv, router := setupTestServer(t)
	key := strings.Repeat("da", 32)
	mustExecDB(t, srv.db, "DELETE FROM nodes")
	if _, err := srv.db.conn.Exec(`INSERT INTO nodes (public_key,name,role,lat,lon,foreign_advert,advert_count) VALUES (?, 'Boundary', 'companion', 55.605,13.0038,0,1)`, key); err != nil {
		t.Fatal(err)
	}
	check := func(want bool, source string, flag bool) {
		t.Helper()
		for _, url := range []string{"/api/nodes?geoFilter=0", "/api/nodes/search?q=Boundary", "/api/nodes/" + key, "/api/nodes/" + key[:10]} {
			w := httptest.NewRecorder()
			router.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
			var response struct {
				Nodes []geoNode1342
				Node  geoNode1342
			}
			if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil || w.Code != 200 {
				t.Fatalf("%s %d %v %s", url, w.Code, err, w.Body)
			}
			n := response.Node
			if len(response.Nodes) == 1 {
				n = response.Nodes[0]
			}
			if n.Key != key || n.Legacy == nil || *n.Legacy != flag || n.Foreign == nil || *n.Foreign != want || n.Source != source {
				t.Errorf("%s: expected %t via %s and flag %t, got %s", url, want, source, flag, w.Body)
			}
		}
	}
	check(true, "dagi", false)
	mustExecDB(t, srv.db, "UPDATE nodes SET lat=55.1009,lon=14.7066,foreign_advert=1")
	check(false, "dagi", true)
	mustExecDB(t, srv.db, "UPDATE nodes SET lat=NULL")
	check(true, "flag", true)
	mustExecDB(t, srv.db, "UPDATE nodes SET foreign_advert=NULL")
	check(false, "flag", false)
}

func TestForeignGeoPlaces1342(t *testing.T) {
	srv, router := setupTestServer(t)
	mustExecDB(t, srv.db, "DELETE FROM nodes")
	cases := []struct {
		name     string
		lat, lon float64
		foreign  bool
	}{
		{"Bornholm", 55.1009, 14.7066, false}, {"Ærø", 54.8880, 10.4110, false}, {"Læsø", 57.253, 10.997, false}, {"Christiansø", 55.3203, 15.187, false},
		{"Padborg", 54.826, 9.362, false}, {"KronborgNear", 56.0400, 12.6260, false}, {"KronborgFar", 56.0400, 12.6320, true},
		{"Malmö", 55.605, 13.0038, true}, {"Helsingborg", 56.044, 12.69, true}, {"Halmstad", 56.6744, 12.8578, true}, {"Göteborg", 57.7089, 11.9746, true}, {"Oslo", 59.9139, 10.7522, true}, {"Flensburg", 54.7937, 9.447, true}, {"Sylt", 54.90, 8.32, true},
	}
	for i, c := range cases {
		if _, err := srv.db.conn.Exec(`INSERT INTO nodes (public_key,name,role,lat,lon,foreign_advert,advert_count) VALUES (?, ?, 'companion', ?, ?, ?,1)`, fmt.Sprintf("%064x", i+1), c.name, c.lat, c.lon, !c.foreign); err != nil {
			t.Fatal(err)
		}
	}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/nodes?geoFilter=0", nil))
	var response struct{ Nodes []geoNode1342 }
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil || w.Code != 200 || len(response.Nodes) != len(cases) {
		t.Fatalf("%d %v %s", w.Code, err, w.Body)
	}
	for _, n := range response.Nodes {
		var idx int
		if _, err := fmt.Sscanf(n.Key, "%x", &idx); err != nil || idx < 1 || idx > len(cases) {
			t.Fatal(n.Key)
		}
		c := cases[idx-1]
		if n.Foreign == nil || *n.Foreign != c.foreign || n.Source != "dagi" || n.Legacy == nil || *n.Legacy == c.foreign {
			t.Errorf("%s: expected geographic foreign=%t and opposite flag, got %+v", c.name, c.foreign, n)
		}
	}
}

// The same stored position is reused across routes. A runtime filter change
// must invalidate cached geographic answers even if the node has not moved.
func TestForeignGeoFallback1342(t *testing.T) {
	off := false
	cfg := &Config{Dagi: &DagiConfig{Enabled: &off}}
	cfg.applyListLimitsDefaults()
	g := newGrowth1038(t, cfg)
	pk := tlKey('a')
	g.node("nodes", pk, "Malmö", "repeater", 55.605, 13.0038, "2026-12-01T00:00:00Z", false)
	g.router.HandleFunc("/api/nodes", g.srv.handleNodes)
	check := func(source string, want bool) {
		t.Helper()
		w := httptest.NewRecorder()
		g.router.ServeHTTP(w, httptest.NewRequest("GET", "/api/nodes?geoFilter=0", nil))
		var rows struct{ Nodes []geoNode1342 }
		if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil || len(rows.Nodes) != 1 {
			t.Fatalf("node list: %v %s", err, w.Body)
		}
		n := rows.Nodes[0]
		if n.Source != source || n.Foreign == nil || *n.Foreign != want || n.Legacy == nil || *n.Legacy {
			t.Errorf("want %v via %s, got %s", want, source, w.Body)
		}
		// Keep the existing timeline and first-heard fields unchanged
		// in M1. Build both on a cold server with this boundary.
		legacy := newGrowth1038(t, cfg)
		legacy.node("nodes", pk, "Malmö", "repeater", 55.605, 13.0038, "2026-12-01T00:00:00Z", false)
		legacy.router.HandleFunc("/api/nodes/timeline", legacy.srv.handleNodeTimeline)
		resp, _ := tlGet(t, legacy.router)
		if e := tlEntries(t, resp); len(e) != 1 || e[0].Foreign {
			t.Errorf("%s timeline %+v", source, e)
		}
		if got := monthRoles(legacy.ok("").FirstHeardByMonth); !strings.Contains(got, "repeater 1/0") {
			t.Errorf("%s first heard %s", source, got)
		}
	}
	check("flag", false)
	lo, hi, left, right := 50., 60., 9., 12.
	g.srv.setGeoFilter(&GeoFilterConfig{LatMin: &lo, LatMax: &hi, LonMin: &left, LonMax: &right})
	check("geofilter", true)
	g.srv.setGeoFilter(nil)
	check("flag", false)
	cfg.HomeArea = "local"
	cfg.Areas = map[string]AreaEntry{"local": {Polygon: [][2]float64{{50, 9}, {60, 9}, {60, 12}, {50, 12}}}}
	g.srv.setGeoFilter(nil)
	check("homeArea", true)
}

func TestForeignGeoSchema1342(t *testing.T) {
	spec := fetchSpec(t)
	for _, path := range []string{"/api/analytics/growth", "/api/nodes/timeline"} {
		desc, _ := jsonObjectAt(spec, "paths", path, "get")["description"].(string)
		if !strings.Contains(desc, "foreign_advert") || strings.Contains(desc, "homeArea") || strings.Contains(desc, "geo_filter") {
			t.Errorf("%s must still describe the existing foreign split", path)
		}
	}
	props := jsonObjectAt(spec, "components", "schemas", "Node", "properties")
	for _, key := range []string{"foreign", "foreign_geo", "foreign_source"} {
		if props[key] == nil {
			t.Errorf("Node schema missing %s", key)
		}
	}
}

var foreignSink1342 int

func BenchmarkForeignGeo1342(b *testing.B) {
	idx, err := dagiDefault()
	if err != nil || idx == nil {
		b.Fatal(err)
	}
	type point struct {
		pk       string
		lat, lon float64
	}
	nodes := make([]point, 5000)
	for i := range nodes {
		nodes[i] = point{fmt.Sprintf("%064x", i+1), 54.5 + float64((i*307)%5000)/1000, 8 + float64((i*941)%5000)/500}
	}
	for _, mode := range []string{"direct", "cold", "warm", "oneMove"} {
		b.Run(mode, func(b *testing.B) {
			srv := &Server{cfg: &Config{}}
			cache := srv.foreignCache()
			for _, n := range nodes {
				cache.Lookup(n.pk, n.lat, n.lon, false)
			}
			b.ReportAllocs()
			for b.Loop() {
				if mode == "cold" {
					srv.foreignNodes = nil
					cache = srv.foreignCache()
				}
				if mode == "oneMove" {
					nodes[0].lon = 21 - nodes[0].lon
				}
				count := 0
				for _, n := range nodes {
					var value bool
					if mode == "direct" {
						value, _ = idx.isForeign(n.lat, n.lon)
					} else {
						value = cache.Lookup(n.pk, n.lat, n.lon, false).Foreign
					}
					if value {
						count++
					}
				}
				foreignSink1342 = count
			}
		})
	}
}
