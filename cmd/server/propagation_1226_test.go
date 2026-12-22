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
			snap := &propInactiveSnapshot{nodes: nodes[2000:], activeKeys: make(map[string]struct{}, 2000)}
			for _, node := range nodes[:2000] {
				snap.activeKeys[node.PublicKey] = struct{}{}
			}
			s.prop.inactive.Store(snap)
			b.ReportAllocs()
			for b.Loop() {
				s.prop.r = nil
				s.propResolverFor(nodes[:2000])
			}
		})
	}
}

func propSeedInactive1226(t *testing.T, db *DB, code string, last time.Time) {
	tlInsert(t, db, "inactive_nodes", propKey(code), "relay-"+code, "repeater", 57.0, 10.0, "", last.Format(time.RFC3339Nano), 0)
}

func TestPropagationInactiveExpiryLive1226(t *testing.T) {
	db := propInactiveDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	propSeedInactive1226(t, db, "bbcc", now.Add(-60*24*time.Hour))
	s := propHistStore(db, 48, 30, now)
	propHistTx(t, db, 1, 1, RouteFlood, now, `["A1B2","BBCC"]`)
	s.IngestNewFromDB(0, 100)
	old := s.GetPropagation(24)
	if old.LongestLink == nil {
		t.Fatal("valid cutoff relay missing")
	}
	s.propClock = func() time.Time { return now.Add(time.Second) }
	propHistTx(t, db, 2, 2, RouteFlood, now.Add(time.Second), `["A1B2","BBCC"]`)
	s.IngestNewFromDB(1, 100)
	resp := s.GetPropagation(24)
	var total int
	for _, b := range resp.Buckets {
		total += b.UniquePackets
	}
	if total != 1 || resp.LongestLink != nil {
		t.Errorf("packets=%d, wanted 1, withheld=%d visible=%v", total, resp.WithheldEdges, resp.LongestLink != nil)
	}
}

func TestPropagationInactiveBadRead1226(t *testing.T) {
	for _, which := range []string{"inactive", "active", "malformed-active-coordinate", "broken-inactive-row"} {
		t.Run(which, func(t *testing.T) {
			db := propInactiveDB(t)
			now := time.Now().UTC().Truncate(time.Second)
			s := propHistStore(db, 48, 30, now)
			path := `["A1B2","C3D4"]`
			if which == "inactive" || which == "broken-inactive-row" {
				propSeedInactive1226(t, db, "c3d4ff", now)
				if which == "inactive" {
					mustExecDB(t, db, "ALTER TABLE inactive_nodes RENAME COLUMN last_seen TO other_seen")
				} else {
					mustExecDB(t, db, "ALTER TABLE inactive_nodes RENAME TO saved")
					mustExecDB(t, db, `CREATE VIEW inactive_nodes AS SELECT public_key,name,role,lat,lon,json_extract('malformed','$.time') AS last_seen FROM saved`)
				}
			} else {
				propSeedInactive1226(t, db, "c3d4ff", now)
				tlInsert(t, db, "inactive_nodes", propKey("bbcc"), "Other", "repeater", 55.0, 10.0, "", now.Format(time.RFC3339), 0)
				path = `["BBCC","C3D4"]`
				if which == "active" {
					mustExecDB(t, db, "ALTER TABLE nodes RENAME COLUMN lat TO other_lat")
				} else {
					mustExecDB(t, db, "UPDATE nodes SET lat='broken' WHERE public_key LIKE 'c3d4%'")
				}
			}
			propHistTx(t, db, 1, 1, RouteFlood, now, path)
			s.IngestNewFromDB(0, 100)
			resp := s.GetPropagation(24)
			if resp.LongestLink != nil {
				t.Errorf("collision attributed: %s to %s", resp.LongestLink.From.PublicKey[:6], resp.LongestLink.To.PublicKey[:6])
			}
		})
	}
}

func TestPropagationInactiveOnly1226(t *testing.T) {
	db := propInactiveDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	mustExecDB(t, db, "DELETE FROM nodes")
	propSeedInactive1226(t, db, "bbcc", now)
	tlInsert(t, db, "inactive_nodes", propKey("aabb"), "Other", "repeater", 55.0, 10.0, "", now.Format(time.RFC3339), 0)
	propHistTx(t, db, 1, 1, RouteFlood, now, `["AABB","BBCC"]`)
	s := propHistStore(db, 48, 30, now)
	s.IngestNewFromDB(0, 100)
	link := s.GetPropagation(24).LongestLink
	if link == nil || !link.From.Inactive || !link.To.Inactive {
		t.Fatal("empty active roster should allow two eligible inactive endpoints")
	}
}

func TestPropagationInactiveBadDuplicate1226(t *testing.T) {
	db := propInactiveDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	tlInsert(t, db, "inactive_nodes", propKey("c3d4"), "Old name", "repeater", 57.0, 10.0, "", now.Add(-24*time.Hour).Format(time.RFC3339), 0)
	mustExecDB(t, db, "UPDATE nodes SET lat='broken', role='companion' WHERE public_key LIKE 'c3d4%'")
	s := propHistStore(db, 48, 30, now)
	propHistTx(t, db, 1, 1, RouteFlood, now, `["A1B2","C3D4"]`)
	s.IngestNewFromDB(0, 100)
	resp := s.GetPropagation(24)
	if resp.LongestLink != nil {
		t.Errorf("inactive row selected instead of the active companion row: %+v", resp.LongestLink.To)
	}
}

func TestPropagationInactiveReactivatedWithoutGPS1226(t *testing.T) {
	db := propInactiveDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	tlInsert(t, db, "inactive_nodes", propKey("bbcc"), "Old name", "repeater", 57.0, 10.0, "", now.Add(-24*time.Hour).Format(time.RFC3339), 0)
	s := propHistStore(db, 48, 30, now)
	propHistTx(t, db, 1, 1, RouteFlood, now, `["A1B2","BBCC"]`)
	s.IngestNewFromDB(0, 100)
	if s.GetPropagation(24).LongestLink == nil {
		t.Fatal("missing cold link")
	}
	mustExecDB(t, db, "INSERT INTO nodes (public_key,name,role,lat,lon) VALUES ('"+propKey("bbcc")+"','Current','companion',NULL,NULL)")
	s.InvalidateNodeCache()
	propHistTx(t, db, 2, 2, RouteFlood, now, `["A1B2","BBCC"]`)
	s.IngestNewFromDB(1, 100)
	resp := s.GetPropagation(24)
	if resp.LongestLink != nil {
		t.Errorf("old relay link now assigned to an active companion with no coordinates: %+v (%.1fkm)", resp.LongestLink.To, resp.LongestLink.Km)
	}
}

func TestPropagationInactiveFutureTransition1226(t *testing.T) {
	db := propInactiveDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	later := now.Add(time.Second)
	propSeedInactive1226(t, db, "bbcc", later)
	s := propHistStore(db, 48, 30, now)
	propHistTx(t, db, 1, 1, RouteFlood, now, `["A1B2","BBCC"]`)
	s.IngestNewFromDB(0, 100)
	if s.GetPropagation(24).LongestLink != nil {
		t.Fatal("future observation used early")
	}
	s.propClock = func() time.Time { return later }
	propHistTx(t, db, 2, 2, RouteFlood, later, `["A1B2","BBCC"]`)
	s.IngestNewFromDB(1, 100)
	if s.GetPropagation(24).LongestLink == nil {
		t.Fatal("still missing at the first valid instant")
	}
}

func TestPropagationInactiveRosterEmptied1226(t *testing.T) {
	db := propInactiveDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	s := propHistStore(db, 48, 30, now)
	propHistTx(t, db, 1, 1, RouteFlood, now, `["A1B2","C3D4"]`)
	s.IngestNewFromDB(0, 100)
	if s.GetPropagation(24).LongestLink == nil {
		t.Fatal("missing initial link")
	}
	mustExecDB(t, db, "DELETE FROM nodes")
	s.InvalidateNodeCache()
	propHistTx(t, db, 2, 2, RouteFlood, now, `["A1B2","C3D4"]`)
	s.IngestNewFromDB(1, 100)
	if s.GetPropagation(24).LongestLink != nil {
		t.Fatal("stale resolver after both rosters became empty")
	}
}

func TestPropagationInactiveRoleChange1226(t *testing.T) {
	nodes := propBaseNodes()
	s, r := propTestStore(nodes, nil)
	s.prop.addTx(r, propTx(1, RouteFlood, propTestNow, propObs("x", `["A1B2","C3D4"]`)))
	updated := propBaseNodes()
	updated[1].Role = "companion"
	s.propResolverLocked(updated)
	if s.GetPropagation(24).LongestLink != nil {
		t.Fatal("relay link now names a companion")
	}
	// The same companion remains a valid endpoint for its own observations.
	id := updated[1].PublicKey
	obs, ro := propTestStore(updated, []string{id})
	obs.prop.addTx(ro, propTx(1, RouteFlood, propTestNow, propObs(id, `["A1B2"]`)))
	if obs.GetPropagation(24).LongestLink == nil {
		t.Fatal("valid companion observer was withheld")
	}
}

func TestPropagationInactiveMovedCollision1226(t *testing.T) {
	for _, mode := range []string{"warmInactive", "failedRefresh", "freshBoth"} {
		t.Run(mode, func(t *testing.T) {
			db := propInactiveDB(t)
			now := time.Now().UTC().Truncate(time.Second)
			s := propHistStore(db, 48, 30, now)
			key := propKey("c3d4ff")
			mustExecDB(t, db, "INSERT INTO nodes (public_key,name,role) VALUES ('"+key+"','Other','companion')")
			path := `["A1B2","C3D4"]`
			propHistTx(t, db, 1, 1, RouteFlood, now, path)
			s.IngestNewFromDB(0, 100)
			if s.GetPropagation(24).LongestLink != nil {
				t.Fatal("missing initial collision veto")
			}
			mustExecDB(t, db, "INSERT INTO inactive_nodes (public_key,name,role) SELECT public_key,name,role FROM nodes WHERE public_key='"+key+"'")
			mustExecDB(t, db, "DELETE FROM nodes WHERE public_key='"+key+"'")
			// Simulate staggered cache ages. No intervening writes during either read.
			s.cacheMu.Lock()
			s.nodeCacheTime = time.Now().Add(-nodeCacheTTL)
			s.cacheMu.Unlock()
			if mode != "warmInactive" {
				snap := s.prop.inactive.Load()
				expired := *snap
				expired.readAt = time.Now().Add(-nodeCacheTTL)
				s.prop.inactive.Store(&expired)
			}
			if mode == "failedRefresh" {
				mustExecDB(t, db, "ALTER TABLE inactive_nodes RENAME COLUMN last_seen TO other_seen")
			}
			propHistTx(t, db, 2, 2, RouteFlood, now, path)
			s.IngestNewFromDB(1, 100)
			if resp := s.GetPropagation(24); resp.LongestLink != nil {
				t.Errorf("known collision lost when the key moved tables, got %.1fkm", resp.LongestLink.Km)
			}
			if mode == "failedRefresh" {
				mustExecDB(t, db, propRestoreRead1226)
				s.prop.inactiveRetryAt = time.Time{} // the scheduled retry is due
				propHistTx(t, db, 3, 3, RouteFlood, now, `["A1B2","F0F0"]`)
				s.IngestNewFromDB(2, 100)
				if s.GetPropagation(24).LongestLink == nil || s.prop.inactiveBackoff != 0 {
					t.Fatal("valid links missing or backoff not reset after a successful retry")
				}
			}
		})
	}
}

// A node moves back to active. Its archive record remains (normal ingestor behaviour).
func TestPropagationInactiveReturn1226(t *testing.T) {
	for _, mode := range []string{"warmActive", "warmMixedCase", "freshBoth"} {
		t.Run(mode, func(t *testing.T) {
			db := propInactiveDB(t)
			now := time.Now().UTC().Truncate(time.Second)
			s := propHistStore(db, 48, 30, now)
			key := propKey("bbcc")
			tlInsert(t, db, "inactive_nodes", key, "Former", "repeater", 57.0, 10.0, "", now.Add(-time.Hour).Format(time.RFC3339), 0)
			if mode != "freshBoth" {
				s.getCachedNodesAndPM()
			}
			if mode == "warmMixedCase" {
				key = strings.ToUpper(key)
			}
			mustExecDB(t, db, "INSERT INTO nodes (public_key,name,role,lat,lon) VALUES ('"+key+"','Current','companion',NULL,NULL)")
			propHistTx(t, db, 1, 1, RouteFlood, now, `["A1B2","BBCC"]`)
			s.IngestNewFromDB(0, 100)
			if resp := s.GetPropagation(24); resp.LongestLink != nil {
				t.Errorf("known active companion attributed to old relay, got %.1fkm", resp.LongestLink.Km)
			}
		})
	}
}
