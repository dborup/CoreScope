package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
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
	// GPS sanity: two visible neighbours far from the hidden node and from
	// the visible control GpsOddVis, which claims a position next to it.
	m3GpsAnchorA = "e1a0000000000001"
	m3GpsAnchorB = "e1a0000000000002"
	m3GpsOddPK   = "e1a0000000000003"
	// A hidden node that is also an observer (a 🚫 repeater with an MQTT
	// uplink): hidden in its node role only, public as an observer (owner
	// decision on #1023, 2026-12-03). Its observer id is the upper-case key,
	// as MQTT observers report it.
	m3HidObsPK = "d0bb5e77d0bb5e77d0bb5e77d0bb5e77d0bb5e77d0bb5e77d0bb5e77d0bb5e77"
)

var m3HidObsID = strings.ToUpper(m3HidObsPK)

// m3Fixture is M2's hidSetupWith plus the aggregate traffic described
// above. The visible nodes are moved next to the hidden one: the neighbour
// graph and the distance index drop edges longer than 500 km.
func m3Fixture(t *testing.T, mode string) *hidFixture {
	t.Helper()
	name, obsName := "🚫HideMe", "🚫ObsHide"
	if mode == "none" || mode == "blacklist" || mode == "obs-blacklist" {
		name, obsName = "HideMe", "ObsHide"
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

		// GPS sanity (Tools → Suspicious GPS Positions): the hidden node and
		// the visible GpsOddVis both claim a position ~230 km from the two
		// RF neighbours they share, so both are flagged.
		ts := now.UTC().Format(time.RFC3339)
		for _, n := range []struct {
			pk, name string
			lat, lon float64
		}{{m3GpsAnchorA, "GpsAnchorA", 57.00, 10.00}, {m3GpsAnchorB, "GpsAnchorB", 57.05, 10.05}, {m3GpsOddPK, "GpsOddVis", 55.65, 12.45}} {
			exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
				VALUES (?, ?, 'repeater', ?, ?, ?, '2026-01-01T00:00:00Z', 1)`, n.pk, n.name, n.lat, n.lon, ts)
		}
		// Observer neighbours (observer page and Tools → Observer Neighbors):
		// obs1 reports the hidden node and TestRepeater as direct neighbours,
		// with a link history for each.
		for _, pk := range []string{hidPK, visPK} {
			exec(`INSERT INTO observer_neighbors (observer_id, neighbor_pubkey, scopes, status, reported_at) VALUES ('obs1', ?, '#m3', 'active', ?)`, pk, ts)
			exec(`INSERT INTO observer_neighbor_metrics (observer_id, neighbor_pubkey, timestamp, snr, heard_secs_ago) VALUES ('obs1', ?, ?, 7.5, 30)`, pk, ts)
		}
		// Ping scores (Tools → Ping Scores): a ping relayed TestRepeater →
		// hidden, heard by obs1, so the hidden node is on the relay board.
		exec(`CREATE TABLE IF NOT EXISTS ping_triggers (tx_id INTEGER PRIMARY KEY, hash TEXT NOT NULL, channel_hash TEXT, sender TEXT, first_seen TEXT NOT NULL)`)
		ping := hopTx(t, db, "c3d0000000000070", PayloadGRP_TXT, hopGrpJSON(), now.Add(-15*time.Minute))
		hopObs(t, db, ping, `["aa","c0"]`, hopRP(visPK, hidPK), now.Add(-15*time.Minute))
		exec(`INSERT INTO ping_triggers (tx_id, hash, channel_hash, sender, first_seen) VALUES (?, 'c3d0000000000070', '#m3', 'Alice', ?)`, ping, now.Add(-15*time.Minute).UTC().Format(time.RFC3339))

		// The hidden observer (m3HidObsPK): a node row, an observer row
		// (observer_idx 3), a hop TestRepeater → it heard by obs1, a packet
		// only it heard (Topology lists a packet's first observer), a
		// neighbour report of its own (TestRepeater) and a report of it by obs1.
		exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
			VALUES (?, ?, 'repeater', 55.4411, 12.3322, ?, '2026-01-01T00:00:00Z', 1)`, m3HidObsPK, obsName, ts)
		exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count) VALUES (?, ?, 'CPH', ?, '2026-01-01T00:00:00Z', 10)`, m3HidObsID, obsName, ts)
		for i := 0; i < 3; i++ {
			at := now.Add(-time.Duration(25+i) * time.Minute)
			id := hopTx(t, db, "c3d000000000008"+string(rune('0'+i)), PayloadGRP_TXT, hopGrpJSON(), at)
			hopObs(t, db, id, `["aa","d0"]`, hopRP(visPK, m3HidObsPK), at)
		}
		heard := hopTx(t, db, "c3d0000000000090", PayloadGRP_TXT, hopGrpJSON(), now.Add(-35*time.Minute))
		hopObsBy(t, db, 3, heard, `["aa"]`, hopRP(visPK), now.Add(-35*time.Minute))
		exec(`INSERT INTO observer_neighbors (observer_id, neighbor_pubkey, scopes, status, reported_at) VALUES (?, ?, '#m3', 'active', ?)`, m3HidObsID, visPK, ts)
		exec(`INSERT INTO observer_neighbors (observer_id, neighbor_pubkey, scopes, status, reported_at) VALUES ('obs1', ?, '#m3', 'active', ?)`, m3HidObsPK, ts)
	})
	if mode == "blacklist" {
		f.cfg.SetNodeBlacklist([]string{hidPK, m3HidObsPK})
	}
	f.srv.pingScores.Store(f.srv.computeAllPingScores())
	// GPS sanity reads the persisted neighbor_edges, written after the
	// store loads (#1643: the store refuses rows it did not load a graph for).
	for _, e := range [][2]string{{hidPK, m3GpsAnchorA}, {hidPK, m3GpsAnchorB}, {m3GpsOddPK, m3GpsAnchorA}, {m3GpsOddPK, m3GpsAnchorB}} {
		if _, err := f.srv.db.conn.Exec(`INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, 5, ?)`, e[0], e[1], time.Now().UTC().Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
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
		{name: "gps sanity", path: "/api/analytics/gps-sanity", visible: "gpsoddvis"},
		{name: "observer neighbours (one observer)", path: "/api/observers/obs1/neighbors", visible: visPK},
		{name: "observer neighbours (all)", path: "/api/observers/neighbors", visible: visPK},
		{name: "ping scores (relay board)", path: "/api/ping-scores", visible: visPK},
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
			}, "obs1", nil, time.Now(), map[string]string{}, 0)
			// An ambiguous edge through "c0ff" whose candidates are all the
			// hidden node (the key twice, as two rows in different case would
			// give it): with them removed the entry has none and is unresolved.
			f.srv.getNeighborGraph().upsertEdgeWithCandidates(m3RoomPK, "c0ff", []nodeInfo{
				{PublicKey: hidPK, Name: "HideMe", Role: "repeater"},
				{PublicKey: strings.ToUpper(hidPK), Name: "HideMe", Role: "repeater"},
			}, "obs1", nil, time.Now(), map[string]string{}, 0)
			body := f.get("/api/nodes/" + m3RoomPK + "/neighbors").Body.String()
			if !strings.Contains(body, m3CollidePK) {
				t.Fatalf("the ambiguous edge's visible candidate is missing: %.600s", body)
			}
			assertNoHiddenIdentity(t, "neighbours", body)
			var resp NeighborResponse
			if err := json.Unmarshal([]byte(body), &resp); err != nil {
				t.Fatal(err)
			}
			// A hidden neighbour is left out with its count: the total is
			// the sum of the neighbours served.
			sum := 0
			var only *NeighborEntry
			for i, n := range resp.Neighbors {
				sum += n.Count
				if n.Prefix == "c0ff" {
					only = &resp.Neighbors[i]
				}
			}
			if resp.TotalObservations != sum {
				t.Errorf("total_observations = %d, want %d (the served neighbours' counts)", resp.TotalObservations, sum)
			}
			if only == nil || !only.Unresolved || len(only.Candidates) != 0 {
				t.Errorf("c0ff entry = %+v, want unresolved with no candidates", only)
			}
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
				db:     sampleScopeSupport(t, nil, "#m3", "#m3b"),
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

// A hidden neighbour's link history (the Direct Neighbors sparkline)
// answers exactly like a link that was never reported, so the answer does
// not tell that the key is hidden; the visible neighbour's stays served.
func TestHiddenAggregates1023_ObserverNeighbourLinkHistory(t *testing.T) {
	for _, mode := range []string{"none", "prefix", "blacklist", "obs-blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			link := func(pk string) string {
				w := f.get("/api/observers/obs1/neighbors/" + pk + "/metrics")
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d: %s", pk, w.Code, w.Body.String())
				}
				return w.Body.String()
			}
			never := link("e1a00000000000ff")
			if vis := link(visPK); !strings.Contains(vis, "7.5") {
				t.Errorf("visible link history lost: %s", vis)
			}
			hid := link(hidPK)
			if mode == "none" {
				if !strings.Contains(hid, "7.5") {
					t.Fatalf("control: the hidden link history is not served: %s", hid)
				}
				return
			}
			if hid != never {
				t.Errorf("hidden link history = %s, want the never-reported answer %s", hid, never)
			}
		})
	}
}

// m3ObserverModeKept reports whether the hidden observer (m3HidObsPK) keeps
// its observer role in mode: the 🚫 prefix and the node blacklist hide it as
// a node only; the observer blacklist (which lists m3HidObsID in
// obs-blacklist mode) removes the observer (owner decision on #1023,
// 2026-12-03).
func m3ObserverModeKept(mode string) bool { return mode != "obs-blacklist" }

// m3ObsName is the hidden observer's name in mode (m3Fixture's obsName).
func m3ObsName(mode string) string {
	if mode == "prefix" {
		return "🚫ObsHide"
	}
	return "ObsHide"
}

// The ping-score record stations are the observers that heard the branch
// ("via …", "heard by …"), so they follow the observer-role rule. With real
// computeAllPingScores: the hidden observer hears the fixture ping first and
// three hops deep, deeper than obs1, so it is the Most Hops station and on
// the observer board. A 🚫-named or
// node-blacklisted node keeps it (as on master); the observer blacklist
// blanks it and keeps the record's numbers. The observer board in the same
// response agrees in every mode, the node-blacklist one included.
func TestHiddenAggregates1023_PingScoreRecords(t *testing.T) {
	for _, mode := range []string{"none", "prefix", "blacklist", "obs-blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			var ping int
			if err := f.srv.db.conn.QueryRow(`SELECT id FROM transmissions WHERE hash = 'c3d0000000000070'`).Scan(&ping); err != nil {
				t.Fatal(err)
			}
			// a minute before obs1, so it is also the first to hear it (the
			// observer board ranks first hearers)
			at := time.Now().Add(-16 * time.Minute)
			hopObsBy(t, f.srv.db, 3, ping, `["aa","c0","11"]`, hopRP(visPK, hidPK, m3RoomPK), at)
			f.srv.pingScores.Store(f.srv.computeAllPingScores())

			body := f.get("/api/ping-scores").Body.String()
			if mode != "none" {
				assertNoHiddenIdentity(t, "ping scores", body)
			}
			var got PingScoresSnapshot
			if err := json.Unmarshal([]byte(body), &got); err != nil {
				t.Fatal(err)
			}
			kept := m3ObserverModeKept(mode)
			for slot, rec := range map[string]*PingScore{"all-time": got.MostHopsPing, "weekly": weeklyMostHops(&got)} {
				if rec == nil || rec.DeepestHops != 3 {
					t.Fatalf("%s most hops = %+v, want the 3-hop record", slot, rec)
				}
				station := strings.EqualFold(rec.DeepestPubkey, m3HidObsPK) && rec.DeepestName == m3ObsName(mode)
				blank := rec.DeepestPubkey == "" && rec.DeepestName == ""
				if kept && !station || !kept && !blank {
					t.Errorf("%s most hops station = %q/%q, want the hidden observer kept = %v", slot, rec.DeepestPubkey, rec.DeepestName, kept)
				}
			}
			onBoard := false
			for _, e := range got.ObserverLeaderboard {
				if strings.EqualFold(e.Pubkey, m3HidObsPK) {
					onBoard = true
				}
			}
			if onBoard != kept {
				t.Errorf("observer board lists the hidden observer = %v, want %v: %+v", onBoard, kept, got.ObserverLeaderboard)
			}
			if !kept && strings.Contains(strings.ToLower(body), m3HidObsPK) {
				t.Errorf("observer-blacklisted: the response still keys the observer: %.400s", body)
			}
		})
	}
}

func weeklyMostHops(s *PingScoresSnapshot) *PingScore {
	if s.ThisWeek == nil {
		return nil
	}
	return s.ThisWeek.MostHopsPing
}

// The observer blacklist does remove an observer from the observer board;
// the shared snapshot keeps it.
func TestHiddenAggregates1023_PingObserverBoardBlacklist(t *testing.T) {
	f := m3Fixture(t, "obs-blacklist")
	snap := &PingScoresSnapshot{TotalPings: 1,
		ObserverLeaderboard: []PingLeaderboardEntry{{Pubkey: strings.ToUpper(hidPK), Name: "HideMe", Count: 2}, {Pubkey: "obs1", Name: "Observer One", Count: 1}}}
	f.srv.pingScores.Store(snap)
	body := f.get("/api/ping-scores").Body.String()
	assertNoHiddenIdentity(t, "ping scores", body)
	var got PingScoresSnapshot
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.ObserverLeaderboard) != 1 || got.ObserverLeaderboard[0].Pubkey != "obs1" {
		t.Errorf("observer board = %+v, want only obs1", got.ObserverLeaderboard)
	}
	if len(snap.ObserverLeaderboard) != 2 {
		t.Error("the shared snapshot was written")
	}
}

// GPS sanity: a hidden node is left out of the positioned set the check
// runs over, not only out of the flagged list. In the control the two
// anchors are flagged too, and their cluster centre is the average of the
// hidden node and GpsOddVis, so a visible row would carry the hidden
// position; hidden, each anchor has one positioned neighbour left and is
// not evaluated.
func TestHiddenAggregates1023_GPSSanityPositionedSet(t *testing.T) {
	for _, mode := range []string{"none", "prefix", "blacklist", "obs-blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			var resp GPSSanityResponse
			if err := json.Unmarshal(f.get("/api/analytics/gps-sanity").Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			want := 1 // GpsOddVis
			if mode == "none" {
				want = 4 // and the hidden node and both anchors
			}
			if resp.Evaluated != want || len(resp.Nodes) != want {
				t.Errorf("evaluated %d, flagged %d (%+v), want %d each", resp.Evaluated, len(resp.Nodes), resp.Nodes, want)
			}
		})
	}
}

// A cached GPS-sanity answer built while a node was still visible (the
// hidden set moves on an advert, not only on a config change) does not
// name it once it is hidden: the cache hit is filtered too.
func TestHiddenAggregates1023_GPSSanityCacheHit(t *testing.T) {
	f := m3Fixture(t, "prefix")
	f.srv.gpsSanityMu.Lock()
	f.srv.gpsSanityCache = &GPSSanityResponse{Nodes: []SuspiciousGPSNode{
		{PublicKey: hidPK, Name: "🚫HideMe", Lat: 55.6137, Lon: 12.5338},
		{PublicKey: m3GpsOddPK, Name: "GpsOddVis", Lat: 55.65, Lon: 12.45},
	}, Evaluated: 2}
	f.srv.gpsSanityCachedAt = time.Now()
	f.srv.gpsSanityGen = currentVisibilityGen(f.cfg)
	f.srv.gpsSanityMu.Unlock()
	body := f.get("/api/analytics/gps-sanity").Body.String()
	assertNoHiddenIdentity(t, "gps sanity (cache hit)", body)
	if !strings.Contains(body, m3GpsOddPK) {
		t.Errorf("the visible flagged node is missing: %s", body)
	}
	if n := len(f.srv.gpsSanityCache.Nodes); n != 2 {
		t.Errorf("the shared cached answer was written: %d nodes", n)
	}
}

// The record slots one at a time, with nothing else hidden in the snapshot:
// the hidden observer (a real observer key) as the deepest or the farthest
// station, only in an all-time record or only in a weekly one. Kept key and
// name alike under the 🚫 prefix and the node blacklist; blanked key and
// name alike under the observer blacklist, the rest of the record kept. The
// shared snapshot is never written.
func TestHiddenAggregates1023_PingScoreRecordSlots(t *testing.T) {
	km := 230.0
	for _, mode := range []string{"prefix", "blacklist", "obs-blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			name := m3ObsName(mode)
			farObs := func() *PingScore {
				return &PingScore{Hash: "c3d0000000000070", DeepestHops: 2, DeepestPubkey: "obs1", DeepestName: "Observer One",
					FarthestKm: &km, FarthestPubkey: m3HidObsID, FarthestName: name}
			}
			deepObs := func() *PingScore {
				return &PingScore{Hash: "c3d0000000000072", DeepestHops: 3, DeepestPubkey: m3HidObsID, DeepestName: name,
					FarthestKm: &km, FarthestPubkey: "obs1", FarthestName: "Observer One"}
			}
			clean := func() *PingScore {
				return &PingScore{Hash: "c3d0000000000071", DeepestHops: 1, DeepestPubkey: "obs1", DeepestName: "Observer One"}
			}
			board := []PingLeaderboardEntry{{Pubkey: "obs1", Name: "Observer One", Count: 1}}
			allTime := func(s *PingScoresSnapshot) *PingScore { return s.FarthestPing }
			weekly := func(s *PingScoresSnapshot) *PingScore {
				if s.ThisWeek == nil {
					return nil
				}
				return s.ThisWeek.FarthestPing
			}
			for _, tc := range []struct {
				name     string
				snap     *PingScoresSnapshot
				want     func() *PingScore
				got      func(*PingScoresSnapshot) *PingScore
				farthest bool // the observer is the farthest (else the deepest) station
			}{
				{"farthest, all-time only", &PingScoresSnapshot{TotalPings: 1, FarthestPing: farObs(), ThisWeek: &WeeklyPingRecords{FarthestPing: clean()}, ObserverLeaderboard: board}, farObs, allTime, true},
				{"farthest, weekly only", &PingScoresSnapshot{TotalPings: 1, FarthestPing: clean(), ThisWeek: &WeeklyPingRecords{FarthestPing: farObs()}, ObserverLeaderboard: board}, farObs, weekly, true},
				{"deepest, all-time only", &PingScoresSnapshot{TotalPings: 1, FarthestPing: deepObs(), ThisWeek: &WeeklyPingRecords{FarthestPing: clean()}, ObserverLeaderboard: board}, deepObs, allTime, false},
				{"deepest, weekly only", &PingScoresSnapshot{TotalPings: 1, FarthestPing: clean(), ThisWeek: &WeeklyPingRecords{FarthestPing: deepObs()}, ObserverLeaderboard: board}, deepObs, weekly, false},
			} {
				t.Run(tc.name, func(t *testing.T) {
					f.srv.pingScores.Store(tc.snap)
					body := f.get("/api/ping-scores").Body.String()
					assertNoHiddenIdentity(t, "ping scores", body)
					var got PingScoresSnapshot
					if err := json.Unmarshal([]byte(body), &got); err != nil {
						t.Fatal(err)
					}
					rec := tc.got(&got)
					if rec == nil {
						t.Fatal("record missing")
					}
					want := tc.want()
					if !m3ObserverModeKept(mode) {
						if tc.farthest {
							want.FarthestPubkey, want.FarthestName = "", ""
						} else {
							want.DeepestPubkey, want.DeepestName = "", ""
						}
					}
					if rec.DeepestPubkey != want.DeepestPubkey || rec.DeepestName != want.DeepestName ||
						rec.FarthestPubkey != want.FarthestPubkey || rec.FarthestName != want.FarthestName ||
						rec.DeepestHops != want.DeepestHops || rec.FarthestKm == nil || *rec.FarthestKm != km {
						t.Errorf("record = %+v, want %+v", rec, want)
					}
					if src := tc.got(tc.snap); !reflect.DeepEqual(src, tc.want()) {
						t.Errorf("the shared snapshot was written: %+v", src)
					}
				})
			}
		})
	}
}

// The cached GPS-sanity answer follows a hiding-config change within its
// TTL: blacklisting the node reruns the check without it at once. Filtering
// the cached hit is not enough: it would drop the hidden node's row but keep
// the two anchors, flagged only because of it (their cluster centre is the
// average of the hidden node and GpsOddVis).
func TestHiddenAggregates1023_GPSSanityConfigChange(t *testing.T) {
	f := m3Fixture(t, "none")
	get := func() GPSSanityResponse {
		var resp GPSSanityResponse
		if err := json.Unmarshal(f.get("/api/analytics/gps-sanity").Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		return resp
	}
	if r := get(); r.Evaluated != 4 || len(r.Nodes) != 4 {
		t.Fatalf("control: evaluated %d, flagged %d, want 4 each", r.Evaluated, len(r.Nodes))
	}
	f.cfg.SetNodeBlacklist([]string{hidPK})
	if r := get(); r.Evaluated != 1 || len(r.Nodes) != 1 || r.Nodes[0].PublicKey != m3GpsOddPK {
		t.Errorf("after blacklisting within the TTL: evaluated %d, flagged %+v, want GpsOddVis only (the cached pass was reused)", r.Evaluated, r.Nodes)
	}
}
