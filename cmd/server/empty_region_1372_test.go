package main

import (
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"
)

func TestEmptyRegionResponses1372(t *testing.T) {
	for _, path := range []string{"/api/analytics/rf", "/api/analytics/channels", "/api/analytics/hash-sizes", "/api/analytics/hash-collisions", "/api/nodes/bulk-health", "/api/channels", "/api/packets"} {
		t.Run(path, func(t *testing.T) {
			srv, router := setupTestServer(t)
			mustExec583(t, srv.db, `INSERT INTO observers(id,name,iata) VALUES ('quiet1372','Quiet','QQQ')`)
			read := func(region string) interface{} {
				r := httptest.NewRecorder()
				router.ServeHTTP(r, httptest.NewRequest("GET", path+"?region="+region, nil))
				if r.Code != 200 {
					t.Fatalf("%s: %d %s", region, r.Code, r.Body.String())
				}
				var v interface{}
				if e := json.Unmarshal(r.Body.Bytes(), &v); e != nil {
					t.Fatal(e)
				}
				return v
			}
			empty, quiet, global := read("ZZZ"), read("QQQ"), read("")
			if !reflect.DeepEqual(empty, quiet) {
				t.Errorf("nonexistent region differs from populated-but-quiet region:\n%v\n%v", empty, quiet)
			}
			if reflect.DeepEqual(empty, global) {
				t.Errorf("empty selected region returned global response: %v", empty)
			}
			if path == "/api/nodes/bulk-health" {
				if got := empty.([]interface{}); len(got) != 0 {
					t.Errorf("empty region returned %d health rows", len(got))
				}
			} else {
				body := empty.(map[string]interface{})
				countKey := map[string]string{
					"/api/analytics/rf": "totalAllPackets", "/api/analytics/channels": "activeChannels",
					"/api/analytics/hash-sizes": "total", "/api/packets": "total",
				}[path]
				if countKey != "" && body[countKey] != float64(0) {
					t.Errorf("empty region %s=%v", countKey, body[countKey])
				}
				listKey := map[string]string{
					"/api/analytics/channels": "channels", "/api/analytics/hash-sizes": "multiByteNodes",
					"/api/channels": "channels", "/api/packets": "packets",
				}[path]
				if listKey != "" {
					if rows, ok := body[listKey].([]interface{}); !ok || len(rows) != 0 {
						t.Errorf("empty region %s has rows or lost array shape", listKey)
					}
				}
				// multiByteCapability is deliberately global reference metadata
				// even on regional responses; only the regional packet/node
				// counts and lists must be empty (#1372 does not change it).
			}
			for _, all := range []string{"All", "%20all%20", ",,"} {
				if got := read(all); !reflect.DeepEqual(got, global) {
					t.Errorf("%q is not unfiltered", all)
				}
			}
		})
	}
}

func TestRegionCacheMovement1372(t *testing.T) {
	srv, _ := setupTestServer(t)
	s := srv.store
	if len(s.resolveRegionObservers("SJC")) == 0 {
		t.Fatal("fixture")
	}
	mustExec583(t, srv.db, `UPDATE observers SET iata='NEW' WHERE id='obs1'`)
	s.regionObsMu.Lock()
	s.regionObsCacheTime = time.Now().Add(-time.Hour)
	s.regionObsMu.Unlock()
	if got := s.resolveRegionObservers("SJC"); got == nil || len(got) != 0 {
		t.Errorf("old region should be explicitly empty: %v", got)
	}
	if got := s.resolveRegionObservers(" new , ZZZ "); len(got) != 1 || !got["obs1"] {
		t.Errorf("mixed region %v", got)
	}
	mustExec583(t, srv.db, `DELETE FROM observers WHERE id='obs1'`)
	s.regionObsMu.Lock()
	s.regionObsCacheTime = time.Now().Add(-time.Hour)
	s.regionObsMu.Unlock()
	if got := s.resolveRegionObservers("NEW"); got == nil || len(got) != 0 {
		t.Errorf("last removed observer must not make region global: %v", got)
	}
}

func TestRegionLookupStatesAndRecovery1372(t *testing.T) {
	srv, _ := setupTestServer(t)
	s := srv.store
	for _, value := range []string{"", "All", " all , , "} {
		if got, err := s.resolveRegionObserversResult(value); got != nil || err != nil {
			t.Fatalf("unfiltered %q: %v %v", value, got, err)
		}
	}
	if got, err := s.resolveRegionObserversResult("ZZZ"); got == nil || len(got) != 0 || err != nil {
		t.Fatalf("successful empty: %v %v", got, err)
	}
	if got := s.resolveRegionObservers("All, sjc, ZZZ"); len(got) != 1 || !got["obs1"] {
		t.Fatalf("mixed All/valid/empty must preserve existing DB normalization: %v", got)
	}
	mustExec583(t, srv.db, `ALTER TABLE observers RENAME TO observers_unavailable`)
	if got, err := s.resolveRegionObserversResult("SFO"); got == nil || len(got) != 0 || err == nil {
		t.Fatalf("failed lookup must be empty with error, not unfiltered: %v %v", got, err)
	}
	if got := s.resolveRegionObservers("ERROR"); got == nil || len(got) != 0 {
		t.Fatalf("best-effort caller must fail closed: %v", got)
	}
	mustExec583(t, srv.db, `ALTER TABLE observers_unavailable RENAME TO observers`)
	if got, err := s.resolveRegionObserversResult("SFO"); err != nil || !got["obs2"] {
		t.Fatalf("failure poisoned mapping cache: %v %v", got, err)
	}
}

func TestEmptyRegionDatabaseFallback1372(t *testing.T) {
	for _, path := range []string{"/api/channels", "/api/packets"} {
		t.Run(path, func(t *testing.T) {
			srv, router := setupTestServer(t)
			srv.store = nil
			read := func(region string) interface{} {
				r := httptest.NewRecorder()
				router.ServeHTTP(r, httptest.NewRequest("GET", path+"?region="+region, nil))
				if r.Code != 200 {
					t.Fatalf("%s: %d %s", region, r.Code, r.Body.String())
				}
				var value interface{}
				if err := json.Unmarshal(r.Body.Bytes(), &value); err != nil {
					t.Fatal(err)
				}
				return value
			}
			if reflect.DeepEqual(read("ZZZ"), read("")) {
				t.Fatal("SQL fallback returned global data for empty region")
			}
			if !reflect.DeepEqual(read("All"), read("")) {
				t.Fatal("SQL All sentinel changed")
			}
			for _, region := range []string{"%20sjc%20,ZZZ", "All,SJC,ZZZ"} {
				if !reflect.DeepEqual(read(region), read("SJC")) {
					t.Fatalf("SQL mixed/normalized region %q differs from SJC", region)
				}
			}
		})
	}
}

// Derived analytics keep their existing TTL, even when best-effort resolution
// failed. The mapping failure itself is not cached; after derived TTL expiry,
// recovery must use the regional data, not a global or permanently empty set.
func TestRegionDerivedCacheFailureExpires1372(t *testing.T) {
	srv, _ := setupTestServer(t)
	s := srv.store
	mustExec583(t, srv.db, `ALTER TABLE observers RENAME TO observers_unavailable`)
	failed := s.GetAnalyticsRFWithWindow("SFO", "", TimeWindow{})
	if failed["totalAllPackets"] != 0 {
		t.Fatalf("failure broadened RF: %v", failed)
	}
	mustExec583(t, srv.db, `ALTER TABLE observers_unavailable RENAME TO observers`)
	if s.GetAnalyticsRFWithWindow("SFO", "", TimeWindow{})["totalAllPackets"] != 0 {
		t.Fatal("existing derived TTL unexpectedly bypassed")
	}
	s.cacheMu.Lock()
	for _, entry := range s.rfCache {
		entry.expiresAt = time.Now().Add(-time.Second)
	}
	s.cacheMu.Unlock()
	if got := s.GetAnalyticsRFWithWindow("SFO", "", TimeWindow{})["totalAllPackets"].(int); got == 0 {
		t.Fatal("lookup failure survived derived cache expiry")
	}
}

func TestEmptyRegionDagiIntersection1372(t *testing.T) {
	for _, mode := range []string{"memory", "database"} {
		t.Run(mode, func(t *testing.T) {
			_, router := newDagiServer(t, dagiSeedConfig(), mode)
			for _, scope := range []string{"area=AAR", "kommune=0751", "kommune=9999"} {
				var got dagiNodesPage
				dagiGetJSON(t, router, "/api/nodes?limit=100&"+scope+"&region=ZZZ", &got)
				if len(got.Nodes) != 0 {
					t.Errorf("empty region widened %s: %+v", scope, got)
				}
				// Packets combine observer-region and originator-area predicates.
				var packets map[string]interface{}
				dagiGetJSON(t, router, "/api/packets?limit=100&"+scope+"&region=ZZZ", &packets)
				if packets["total"] != float64(0) {
					t.Errorf("empty packet region widened %s: %+v", scope, packets)
				}
			}
		})
	}
}

func TestHashSizesAllAndCachedEmptyHome1372(t *testing.T) {
	srv, _ := setupTestServer(t)
	s := srv.store
	// Give the fixture real multi-byte adverts and explicit legacy direct
	// hearings, so #804 home attribution is exercised, not just packet counts.
	s.mu.Lock()
	for _, tx := range s.packets {
		if tx.PayloadType == nil || *tx.PayloadType != PayloadADVERT {
			continue
		}
		tx.RawHex = "1141aabbccdd"
		for _, obs := range tx.Observations {
			obs.advertEv = advertEvidence{}
			obs.PathJSON = "[]"
		}
	}
	s.mu.Unlock()
	global := s.GetAnalyticsHashSizes("", "", TimeWindow{})
	if len(global["multiByteNodes"].([]map[string]interface{})) == 0 {
		t.Fatal("fixture did not establish multi-byte home evidence")
	}
	for _, all := range []string{"All", " all , , "} {
		if got := s.GetAnalyticsHashSizes(all, "", TimeWindow{}); !reflect.DeepEqual(got, global) {
			t.Errorf("All changed home attribution or multi-byte nodes")
		}
	}
	if got := s.resolveRegionObservers("NEW"); got == nil || len(got) != 0 {
		t.Fatal("fixture NEW region must initially be empty")
	}
	mustExec583(t, srv.db, `UPDATE observers SET iata='NEW' WHERE id='obs1'`)
	obsIATA := s.observerIATAs()
	s.mu.RLock()
	homes := s.computeNodeHomeRegions(obsIATA)
	s.mu.RUnlock()
	newHome := false
	for _, home := range homes {
		newHome = newHome || home == "NEW"
	}
	if !newHome {
		t.Fatal("fixture did not establish NEW home evidence")
	}
	// The independently loaded home evidence must not override a resolved
	// empty set, including a cached empty result or failed membership lookup.
	if got := s.GetAnalyticsHashSizes("NEW", "", TimeWindow{}); got["total"] != 0 {
		t.Fatalf("home attribution bypassed explicitly empty membership: %v", got["total"])
	}
}
