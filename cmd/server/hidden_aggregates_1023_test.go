package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// #1023 M3: a hidden identity (node blacklist, observer blacklist, or a
// current name with a hidden-name prefix — M1/M2's shared hiddenPredicate)
// is named, keyed or positioned by no aggregate or analytics endpoint and
// no node-page section. One fixture seeds a hidden repeater (hidPK, the
// 🚫HideMe of M1/M2, at 55.6137/12.5338) that relays between visible
// nodes, is the neighbour of a visible room, sends adverts, collides on
// its one-byte prefix with a visible node and relays scoped traffic. Each
// route of the inventory is asserted per mode:
//   - "none" (the control): the route reaches the hidden identity, so a
//     clean body in the hiding modes is not vacuous;
//   - prefix / blacklist / obs-blacklist: the body holds none of hidNeedles
//     and still names the route's visible control node.

const (
	m3RoomPK    = "1122334455667788" // seedTestData's TestRoom
	m3CollidePK = "c0ab000000000001" // visible, shares the hidden node's first byte
)

// m3Fixture is M2's hidSetupWith plus the aggregate traffic described
// above. The visible nodes are moved next to the hidden one: the neighbour
// graph and the distance index drop edges longer than 500 km.
func m3Fixture(t *testing.T, mode string) *hidFixture {
	t.Helper()
	name := "🚫HideMe"
	if mode == "none" || mode == "blacklist" || mode == "obs-blacklist" {
		name = "HideMe"
	}
	f := hidSetupWith(t, mode, name, func(db *DB) {
		now := time.Now()
		exec := func(q string, args ...interface{}) {
			t.Helper()
			if _, err := db.conn.Exec(q, args...); err != nil {
				t.Fatalf("%s: %v", q, err)
			}
		}
		exec(`ALTER TABLE transmissions ADD COLUMN scope_name TEXT DEFAULT NULL`)
		exec(`ALTER TABLE nodes ADD COLUMN default_scope TEXT DEFAULT NULL`)
		db.hasScopeNameFlag.forceTrue() // before the store loads scope_name
		db.hasDefaultScopeFlag.forceTrue()
		exec(`UPDATE nodes SET lat = 55.70, lon = 12.40 WHERE public_key = ?`, visPK)
		exec(`UPDATE nodes SET lat = 55.52, lon = 12.65 WHERE public_key = ?`, m3RoomPK)
		exec(`UPDATE nodes SET default_scope = '#m3' WHERE public_key IN (?, ?)`, hidPK, visPK)
		exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
			VALUES (?, 'CollideVis', 'repeater', 55.40, 12.20, ?, '2026-01-01T00:00:00Z', 2)`, m3CollidePK, now.UTC().Format(time.RFC3339))
		tx := func(hash string, pt int, decoded, scope string, age time.Duration, path string, rp ...string) {
			at := now.Add(-age)
			id := hopTx(t, db, hash, pt, decoded, at)
			if scope != "" {
				exec(`UPDATE transmissions SET scope_name = ? WHERE id = ?`, scope, id)
			}
			hopObs(t, db, id, path, hopRP(rp...), at)
		}
		room := `{"type":"ADVERT","pubKey":"1122334455667788","name":"TestRoom","lat":55.52,"lon":12.65,"flags":{"type":3,"hasLocation":true,"hasName":true}}`
		for i := 0; i < 4; i++ {
			// a scoped flood relayed TestRepeater → hidden → TestRoom
			tx("c3d000000000000"+string(rune('1'+i)), PayloadGRP_TXT, hopGrpJSON(), "#m3", time.Duration(20+i)*time.Minute, `["aa","c0","11"]`, visPK, hidPK, m3RoomPK)
		}
		for i := 0; i < 2; i++ {
			// the visible control path TestRepeater → TestRoom
			tx("c3d000000000001"+string(rune('1'+i)), PayloadGRP_TXT, hopGrpJSON(), "#m3", time.Duration(40+i)*time.Minute, `["aa","11"]`, visPK, m3RoomPK)
		}
		for i := 0; i < 6; i++ {
			// TestRoom's adverts, first heard through the hidden repeater
			tx("c3d000000000002"+string(rune('0'+i)), PayloadADVERT, room, "", time.Duration(5+i)*time.Minute, `["c0"]`, hidPK)
		}
		// CollideVis's advert: collisions count nodes with a known hash size
		tx("c3d0000000000040", PayloadADVERT, `{"type":"ADVERT","pubKey":"`+m3CollidePK+`","name":"CollideVis","lat":55.40,"lon":12.20,"flags":{"type":2,"hasLocation":true,"hasName":true}}`, "", 50*time.Minute, `["aa"]`, visPK)
		for i := 0; i < 3; i++ {
			// the hidden node's own adverts (M1 serves none of them), sent
			// with 2-byte hashes (path byte 0x41), so it is a multi-byte node
			hash := "c3d000000000003" + string(rune('0'+i))
			tx(hash, PayloadADVERT, hidAdvertJSON(name), "", time.Duration(30+i)*time.Minute, `["aabb"]`, visPK)
			exec(`UPDATE transmissions SET raw_hex = '1141AABBCCDDEEFF' WHERE hash = ?`, hash)
		}
		// The same route with the c0 hop unresolved: grouped with the hidden
		// one once that is shown as its raw hop.
		unres := hopTx(t, db, "c3d0000000000060", PayloadGRP_TXT, hopGrpJSON(), now.Add(-45*time.Minute))
		hopObs(t, db, unres, `["aa","c0","11"]`, `["`+visPK+`",null,"`+m3RoomPK+`"]`, now.Add(-45*time.Minute))
	})
	// One area over the fixture, linked to its scope: scope stats then also
	// lists the nodes per area (scopeAdoptionByArea).
	lat0, lat1, lon0, lon1 := 55.3, 55.8, 12.1, 12.8
	f.cfg.Areas = map[string]AreaEntry{"M3": {Label: "M3 area", RegionScopes: []string{"m3"}, LatMin: &lat0, LatMax: &lat1, LonMin: &lon0, LonMax: &lon1}}
	f.store.ensureNeighborGraph()
	f.store.TriggerDistanceIndexBuild()
	for i := 0; i < 500 && !f.store.DistanceIndexBuilt(); i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if !f.store.DistanceIndexBuilt() {
		t.Fatal("distance index not built")
	}
	return f
}

// m3Route is one inventory entry. visible is a needle the response must
// keep in every mode (the route still works for visible nodes). target
// routes are node-page sections of the hidden node itself: hidden, they
// answer 404 like the node detail. skipModes lists modes in which the
// route deliberately follows another rule (see its note).
type m3Route struct {
	name, method, path, body string
	visible                  string
	target                   bool
	skipModes                map[string]string
}

// m3NodeLevel: the node's own sections follow its detail,
// /api/nodes/{pubkey}, which shows an observer-blacklisted node (the
// observer blacklist hides it as an observer and as a hop, not as a node).
var m3NodeLevel = map[string]string{"obs-blacklist": "follows /api/nodes/{pubkey}, which shows an observer-blacklisted node"}

func m3Routes() []m3Route {
	return []m3Route{
		// Node-page sections of a visible node.
		{name: "node paths (relay side)", path: "/api/nodes/" + visPK + "/paths", visible: "testroom"},
		{name: "node paths (room side)", path: "/api/nodes/" + m3RoomPK + "/paths", visible: "testrepeater"},
		{name: "node neighbours", path: "/api/nodes/" + m3RoomPK + "/neighbors", visible: "obs1"},
		{name: "node health", path: "/api/nodes/" + visPK + "/health", visible: "testrepeater"},
		// Node-page sections of the hidden node itself.
		{name: "hidden node clock-skew", path: "/api/nodes/" + hidPK + "/clock-skew", target: true, skipModes: m3NodeLevel},
		{name: "hidden node battery", path: "/api/nodes/" + hidPK + "/battery", target: true, skipModes: m3NodeLevel},
		// Aggregate and analytics endpoints.
		{name: "neighbour graph", path: "/api/analytics/neighbor-graph?min_count=1&min_score=0", visible: "testroom"},
		{name: "topology", path: "/api/analytics/topology", visible: "testrepeater"},
		{name: "distance", path: "/api/analytics/distance", visible: "testroom"},
		{name: "hash sizes", path: "/api/analytics/hash-sizes", visible: "testrepeater"},
		{name: "hash collisions", path: "/api/analytics/hash-collisions", visible: "collidevis"},
		{name: "hop depth (busiest unscoped relays)", path: "/api/analytics/hop-depth", visible: "testrepeater"},
		{name: "scope stats (repeaters, bridges, originating)", path: "/api/scope-stats", visible: "testrepeater"},
		{name: "fleet clock-skew", path: "/api/nodes/clock-skew", visible: "testrepeater"},
		{name: "path inspect", method: "POST", path: "/api/paths/inspect", body: `{"prefixes":["aa","c0","11"]}`, visible: "testrepeater"},
		{name: "subpaths", path: "/api/analytics/subpaths?minLen=2&maxLen=8", visible: "testrepeater"},
		{name: "subpaths bulk", path: "/api/analytics/subpaths-bulk?groups=2-2:50,3-3:30", visible: "testrepeater"},
		{name: "subpath detail", path: "/api/analytics/subpath-detail?hops=aa,c0", visible: "testrepeater"},
		{name: "resolve hops", path: "/api/resolve-hops?hops=c0,aa", visible: "testrepeater"},
		{name: "observer analytics", path: "/api/observers/obs1/analytics", visible: "obs1"},
		{name: "bulk health", path: "/api/nodes/bulk-health", visible: "testrepeater",
			skipModes: map[string]string{"obs-blacklist": "a node list: follows /api/nodes, which shows an observer-blacklisted node"}},
	}
}

func (f *hidFixture) m3Do(r m3Route) (int, string) {
	method := r.method
	if method == "" {
		method = "GET"
	}
	w := f.do(method, r.path, r.body)
	return w.Code, w.Body.String()
}

func TestHiddenAggregates1023_Routes(t *testing.T) {
	for _, mode := range []string{"none", "prefix", "blacklist", "obs-blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			for _, r := range m3Routes() {
				t.Run(r.name, func(t *testing.T) {
					if why, ok := r.skipModes[mode]; ok {
						t.Skip(why)
					}
					code, body := f.m3Do(r)
					low := strings.ToLower(body)
					if mode == "none" {
						// Control: the route reaches the hidden identity.
						if code != http.StatusOK {
							t.Fatalf("control: status %d: %.300s", code, body)
						}
						if !strings.Contains(low, hidPK) && !strings.Contains(low, "hideme") {
							t.Fatalf("control: the route does not reach the hidden identity: %.600s", body)
						}
					} else {
						if r.target {
							if code != http.StatusNotFound {
								t.Errorf("hidden target: status %d, want 404: %.300s", code, body)
							}
						} else if code != http.StatusOK {
							t.Fatalf("status %d: %.300s", code, body)
						}
						assertNoHiddenIdentity(t, r.path, body)
					}
					if r.visible != "" && !strings.Contains(low, r.visible) {
						t.Errorf("visible control %q missing: %.600s", r.visible, body)
					}
				})
			}
		})
	}
}

// The visible control's own node-page sections stay served.
func TestHiddenAggregates1023_VisibleTargetSections(t *testing.T) {
	f := m3Fixture(t, "prefix")
	for _, sfx := range []string{"/clock-skew", "/battery"} {
		if w := f.get("/api/nodes/" + visPK + sfx); w.Code != http.StatusOK {
			t.Errorf("%s: status %d: %.300s", sfx, w.Code, w.Body.String())
		}
	}
}

// An ambiguous neighbour keeps its visible candidates only. (In "none" the
// resolved hidden neighbour has the same prefix, so #698's dedup drops the
// ambiguous entry: the visible candidate is the control here.)
func TestHiddenAggregates1023_NeighbourCandidates(t *testing.T) {
	for _, mode := range []string{"prefix", "blacklist", "obs-blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			// An edge of TestRoom through "c0" that could not be resolved
			// between the hidden node and CollideVis.
			f.srv.getNeighborGraph().upsertEdgeWithCandidates(m3RoomPK, "c0", []nodeInfo{
				{PublicKey: hidPK, Name: "HideMe", Role: "repeater"},
				{PublicKey: m3CollidePK, Name: "CollideVis", Role: "repeater"},
			}, "obs1", nil, time.Now(), map[string]string{})
			body := f.get("/api/nodes/" + m3RoomPK + "/neighbors").Body.String()
			if !strings.Contains(body, m3CollidePK) {
				t.Fatalf("the ambiguous edge's visible candidate is missing: %.600s", body)
			}
			assertNoHiddenIdentity(t, "neighbours", body)
		})
	}
}

// Hiding follows the identity's current state: results served before it
// was hidden (warm caches) do not name it afterwards.
func TestHiddenAggregates1023_FollowsCurrentState(t *testing.T) {
	f := m3Fixture(t, "none")
	routes := m3Routes()
	for _, r := range routes {
		f.m3Do(r) // warm every cache with the node visible
	}
	f.cfg.SetNodeBlacklist([]string{hidPK})
	for _, r := range routes {
		t.Run(r.name, func(t *testing.T) {
			switch r.name {
			case "scope stats (repeaters, bridges, originating)":
				t.Skip("filtered where it is built; its 30 s per-window cache keeps the earlier answer until it expires")
			}
			_, body := f.m3Do(r)
			assertNoHiddenIdentity(t, r.path, body)
		})
	}
}

// A route through a hidden hop is grouped with the same route through an
// unresolved hop: both show the raw prefix, so they are one path.
func TestHiddenAggregates1023_NodePathsGrouping(t *testing.T) {
	for _, mode := range []string{"prefix", "blacklist", "obs-blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			var resp NodePathsResponse
			if err := json.Unmarshal(f.get("/api/nodes/"+visPK+"/paths").Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			var through []PathEntryResp
			for _, p := range resp.Paths {
				if len(p.Hops) == 3 && p.Hops[1].Prefix == "c0" {
					through = append(through, p)
				}
			}
			if len(through) != 1 || through[0].Count != 5 || through[0].Hops[1].Name != "c0" {
				t.Errorf("paths through c0 = %+v, want one group of 5 shown as the raw hop", through)
			}
		})
	}
}

// Scope stats: a hidden repeater is left out of the repeaters per region and
// of the bridges, also when only its name hides it (no snapshot yet: the
// shared predicate then applies the name rule on its own).
func TestHiddenAggregates1023_ScopeStatsRelayers(t *testing.T) {
	for _, mode := range []string{"prefix", "blacklist"} {
		t.Run(mode, func(t *testing.T) {
			srv, _ := setupTestServer(t)
			if _, err := srv.db.conn.Exec(`ALTER TABLE transmissions ADD COLUMN scope_name TEXT DEFAULT NULL`); err != nil {
				t.Fatal(err)
			}
			srv.db.hasScopeNameFlag.forceTrue()
			name := "HideMe"
			if mode == "prefix" {
				name = "🚫HideMe"
				srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
			} else {
				srv.cfg.SetNodeBlacklist([]string{hidPK})
			}
			for _, n := range [][2]string{{hidPK, name}, {visPK, "TestRepeater"}} {
				if _, err := srv.db.conn.Exec(`INSERT OR REPLACE INTO nodes (public_key, name, role) VALUES (?, ?, 'repeater')`, n[0], n[1]); err != nil {
					t.Fatal(err)
				}
			}
			pt, flood := 5, routeTypeFlood
			at := time.Now().UTC().Add(-5 * time.Minute).Format(time.RFC3339Nano)
			mk := func(id int, scope, hop string) *StoreTx {
				return &StoreTx{ID: id, Hash: "m3scope" + strconv.Itoa(id), FirstSeen: at, PayloadType: &pt, ScopeName: scope, RouteType: &flood, PathJSON: `["` + hop + `"]`}
			}
			srv.store = &PacketStore{
				config: srv.cfg, // as main.go wires it
				nodePM: buildPrefixMap([]nodeInfo{{PublicKey: hidPK, Name: name, Role: "repeater"}, {PublicKey: visPK, Name: "TestRepeater", Role: "repeater"}}),
				byPathHop: map[string][]*StoreTx{
					hidPK: {mk(1, "#m3", "c0"), mk(2, "#m3b", "c0")}, // a bridge of two regions
					visPK: {mk(3, "#m3", "aa"), mk(4, "#m3b", "aa")},
				},
			}
			w := httptest.NewRecorder()
			srv.handleScopeStats(w, httptest.NewRequest("GET", "/api/scope-stats?window=24h", nil))
			body := w.Body.String()
			if w.Code != http.StatusOK {
				t.Fatalf("status %d: %s", w.Code, body)
			}
			assertNoHiddenIdentity(t, "scope stats", body)
			var resp ScopeStatsResponse
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			if len(resp.RepeatersByRegion) != 2 || len(resp.BridgeRepeaters) != 1 || resp.BridgeRepeaters[0].PublicKey != visPK {
				t.Errorf("repeaters %+v, bridges %+v: want the visible repeater in both regions and as the bridge", resp.RepeatersByRegion, resp.BridgeRepeaters)
			}
		})
	}
}
