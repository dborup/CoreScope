package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func propInactiveDB(t *testing.T) *DB {
	t.Helper()
	db := propSeedDB(t)
	mustExecDB(t, db, `CREATE TABLE inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL, last_seen TEXT, first_seen TEXT, foreign_advert INTEGER)`)
	return db
}

func TestPropagationInactive1226(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	cutoff := now.Add(-60 * 24 * time.Hour)
	for _, tc := range []struct {
		name, role string
		age        time.Time
		lat        any
		want       bool
	}{
		{"repeater", "repeater", cutoff, 57.0, true},
		{"room", "room", now, 57.0, true},
		{"legacyRoom", "room_server", now, 57.0, true},
		{"expired", "repeater", cutoff.Add(-time.Second), 57.0, false},
		{"future", "repeater", now.Add(time.Second), 57.0, false},
		{"missing", "repeater", time.Time{}, 57.0, false},
		{"noPosition", "room", now, nil, false},
		{"badPosition", "room", now, 120.0, false},
		{"companion", "companion", now, 57.0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := propInactiveDB(t)
			tlInsert(t, db, "inactive_nodes", propKey("bbcc"), "Retired", tc.role, tc.lat, 10.0, "", tc.age.Format(time.RFC3339), 0)
			propHistTx(t, db, 1, 1, RouteFlood, now.Add(-time.Hour), `["A1B2","BBCC"]`)
			s := propHistStore(db, 48, 30, now)
			if err := s.Load(); err != nil {
				t.Fatal(err)
			}
			resp := s.GetPropagation(24)
			edge := propEdgeOf(resp, resp.TopEdges, "a1b2", "bbcc")
			if (edge != nil) != tc.want || (resp.LongestLink != nil) != tc.want {
				t.Fatalf("links %+v longest %+v", resp.TopEdges, resp.LongestLink)
			}
			if !tc.want {
				return
			}
			data, err := json.Marshal(resp)
			if err != nil || strings.Count(string(data), `"inactive":true`) != 2 || strings.Contains(string(data), `"inactive":false`) {
				t.Fatalf("inactive field on list and longest only: %v %s", err, data)
			}
			nodes, _ := s.getCachedNodesAndPM()
			if len(nodes) != 5 {
				t.Fatalf("active list now has %d nodes", len(nodes))
			}
			if tc.name == "repeater" {
				s.propClock = func() time.Time { return now.Add(time.Second) }
				if got := s.GetPropagation(24); got.LongestLink != nil || len(got.TopEdges) > 0 {
					t.Fatal("expired endpoint still visible on idle network")
				}
			}
		})
	}
}

func TestPropagationInactiveUniqueness1226(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	for _, tc := range []struct {
		name, key string
		visible   bool
	}{
		{"missingTable", "", true},
		{"sameKeyActiveWins", strings.ToUpper(propKey("c3d4")), true},
		{"otherInactiveKey", propKey("c3d4ff"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var db *DB
			if tc.key == "" {
				db = propSeedDB(t)
			} else {
				db = propInactiveDB(t)
				tlInsert(t, db, "inactive_nodes", tc.key, "Excluded", "companion", "invalid", nil, "", "", 0)
				if tc.name == "sameKeyActiveWins" {
					mustExecDB(t, db, `UPDATE inactive_nodes SET role='repeater',lat=55.05,lon=10,last_seen=datetime('now','-1 day')`)
				}
			}
			propHistTx(t, db, 1, 1, RouteFlood, now.Add(-time.Hour), `["A1B2","C3D4"]`)
			s := propHistStore(db, 48, 30, now)
			if err := s.LoadChunked(1); err != nil {
				t.Fatal(err)
			}
			r := s.GetPropagation(24)
			if (r.LongestLink != nil) != tc.visible || (len(r.TopEdges) > 0) != tc.visible {
				t.Fatalf("unexpected links %+v", r.TopEdges)
			}
			b, _ := json.Marshal(r)
			if strings.Contains(string(b), "Excluded") || strings.Contains(string(b), `"inactive":`) {
				t.Fatal("active row lost precedence")
			}
		})
	}
}

func TestPropagationInactiveHistoryVisibility1226(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	db := propInactiveDB(t)
	tlInsert(t, db, "inactive_nodes", propKey("bbcc"), "Retired", "room", 57.0, 10.0, "", now.Format(time.RFC3339), 0)
	propHistTx(t, db, 1, 1, RouteFlood, now.Add(-100*time.Hour), `["A1B2","BBCC"]`)
	s := propHistStore(db, 24, 30, now)
	propHistStart(t, s)
	if s.GetPropagation(168).LongestLink == nil {
		t.Fatal("history did not use inactive endpoint")
	}
	for _, cfg := range []*Config{{NodeBlacklist: []string{propKey("bbcc")}}, {ObserverBlacklist: []string{propKey("bbcc")}}, {HiddenNamePrefixes: []string{"Retir"}}} {
		s.config = cfg
		resp := s.GetPropagation(168)
		b, _ := json.Marshal(resp)
		if strings.Contains(string(b), "Retired") || strings.Contains(string(b), propKey("bbcc")) || resp.WithheldEdges != 1 || resp.LongestLink != nil {
			t.Fatalf("hidden identity leaked: %s", b)
		}
	}
}

func TestPropagationInactiveRefresh1226(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	db := propInactiveDB(t)
	s := propHistStore(db, 48, 30, now)
	tlInsert(t, db, "inactive_nodes", propKey("bbcc"), "Relay", "repeater", 57.0, 10.0, "", now.Add(-time.Hour).Format(time.RFC3339), 0)
	propHistTx(t, db, 1, 1, RouteFlood, now, `["A1B2","BBCC"]`)
	s.IngestNewFromDB(0, 100)
	snap := s.prop.inactive.Load()
	if snap == nil || s.GetPropagation(24).LongestLink == nil {
		t.Fatal("cold live ingest missed the inactive endpoint")
	}
	tlInsert(t, db, "inactive_nodes", propKey("bbccff"), "Collision", "companion", nil, nil, "", "", 0)
	s.refreshPropInactive()
	if s.prop.inactive.Load() != snap {
		t.Fatal("reloaded inside cache TTL")
	}
	// Expire only this snapshot. The active slice is still warm.
	s.prop.inactive.Store(&propInactiveSnapshot{nodes: snap.nodes, readAt: time.Now().Add(-nodeCacheTTL)})
	propHistTx(t, db, 2, 2, RouteFlood, now, `["A1B2","BBCC"]`)
	s.IngestNewFromDB(1, 100)
	if s.prop.r.resolve("bbcc") >= 0 || s.prop.r.resolve("bbcc00") < 0 {
		t.Fatal("new collision did not invalidate just the shorter prefix")
	}
	resp := s.GetPropagation(24)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "bbcc"); e == nil || e.Packets != 1 {
		t.Fatal("ambiguous new packet was attributed")
	}
}

func BenchmarkPropagationResolver1226(b *testing.B) {
	for _, n := range []int{2000, 10000} {
		b.Run(fmt.Sprint(n), func(b *testing.B) {
			nodes := make([]nodeInfo, n)
			for i := range nodes {
				nodes[i] = propNode(fmt.Sprintf("%08x", uint32(i)*2654435761), "repeater", 55)
				nodes[i].LastSeen = propTestNow
			}
			s, _ := propTestStore(nodes[:2000], nil)
			s.prop.inactive.Store(&propInactiveSnapshot{nodes: nodes[2000:]})
			b.ReportAllocs()
			for b.Loop() {
				s.prop.r = nil
				s.propResolverFor(nodes[:2000])
			}
		})
	}
}
