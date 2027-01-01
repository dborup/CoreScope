package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1023 M2: a hidden identity (node blacklist, observer blacklist, or a
// current name with a hidden-name prefix) that relayed or sent a packet
// that is still served must not appear in it: its full key in
// resolved_path becomes null, the same as a hop that did not resolve, and
// the path and resolve-hops endpoints do not name, key or position it.
// The packets themselves stay. M1's fixture (hidSetup, hidPK named
// 🚫HideMe at 55.6137/12.5338) is reused; TestRepeater (visPK) is the
// visible control hop.

const (
	visPK         = "aabbccdd11223344"                                                 // seedTestData's TestRepeater
	hopNoGPSPK    = "ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12" // visible, no position of its own
	hopRelayHash  = "b2d0000000000001"                                                 // GRP_TXT relayed by hidPK, then visPK
	hopSenderHash = "b2d0000000000002"                                                 // TXT_MSG sent by hidPK (srcHash c0)
	hopNoGPSHash  = "b2d0000000000003"                                                 // GRP_TXT relayed by hopNoGPSPK
)

func hopGrpJSON() string { return `{"type":"CHAN","channel":"#test","text":"hops 1023"}` }
func hopTxtJSON() string {
	return `{"type":"TXT_MSG","destHash":"aa","srcHash":"c0","mac":"1234","encryptedData":"ff00"}`
}

// hopObs adds an observation of txID by obs1 with the given path and
// resolved path, and returns its id.
func hopObs(t testing.TB, db *DB, txID int, path, resolved string, at time.Time) int {
	return hopObsBy(t, db, 1, txID, path, resolved, at)
}

func hopObsBy(t testing.TB, db *DB, observerIdx, txID int, path, resolved string, at time.Time) int {
	t.Helper()
	res, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp, resolved_path)
		VALUES (?, ?, 7.5, -95, ?, ?, ?)`, txID, observerIdx, path, at.Unix(), resolved)
	if err != nil {
		t.Fatalf("insert obs: %v", err)
	}
	id, _ := res.LastInsertId()
	return int(id)
}

func hopTx(t testing.TB, db *DB, hash string, pt int, decoded string, at time.Time) int {
	t.Helper()
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
		VALUES ('1500AABBCCDD', ?, ?, 1, ?, ?)`, hash, at.UTC().Format(time.RFC3339), pt, decoded)
	if err != nil {
		t.Fatalf("insert tx %s: %v", hash, err)
	}
	id, _ := res.LastInsertId()
	return int(id)
}

func hopRP(keys ...string) string {
	b, _ := json.Marshal(keys)
	return string(b)
}

// hopFixture is M1's fixture for mode plus the relayed and sent packets.
// Their observations are inserted before the store loads, so the store
// serves them from its LRU/SQL resolved paths.
func hopFixture(t *testing.T, mode string) *hidFixture {
	t.Helper()
	name := "🚫HideMe"
	if mode == "blacklist" || mode == "none" {
		name = "HideMe"
	}
	f := hidSetupWith(t, mode, name, func(db *DB) {
		now := time.Now()
		relay := hopTx(t, db, hopRelayHash, PayloadGRP_TXT, hopGrpJSON(), now.Add(-20*time.Minute))
		hopObs(t, db, relay, `["c0","aa"]`, hopRP(hidPK, visPK), now.Add(-20*time.Minute))
		sender := hopTx(t, db, hopSenderHash, PayloadTXT_MSG, hopTxtJSON(), now.Add(-10*time.Minute))
		hopObs(t, db, sender, `["c0"]`, hopRP(hidPK), now.Add(-10*time.Minute))
	})
	return f
}

// hidSetupWith is hidSetup with extra rows written before the store loads.
func hidSetupWith(t *testing.T, mode, nodeName string, seed func(db *DB)) *hidFixture {
	t.Helper()
	db := setupTestDB(t)
	seedTestData(t, db)
	if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
		VALUES (?, ?, 'repeater', 55.6137, 12.5338, ?, '2026-01-01T00:00:00Z', 3)`, hidPK, nodeName, time.Now().UTC().Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	seed(db)
	cfg := &Config{Port: 3000}
	switch mode {
	case "prefix":
		cfg.SetHiddenNamePrefixes([]string{"🚫"})
	case "blacklist":
		cfg.SetNodeBlacklist([]string{hidPK})
	case "obs-blacklist":
		// m3HidObsID: M3's hidden observer (absent from M2's fixtures),
		// so its observer role is checked under the observer blacklist.
		cfg.ObserverBlacklist = []string{strings.ToUpper(hidPK), m3HidObsID}
	}
	f := &hidFixture{ids: map[string]int{}, cfg: cfg}
	f.srv = NewServer(db, cfg, NewHub())
	f.store = NewPacketStore(db, nil)
	f.store.config = cfg
	if err := f.store.Load(); err != nil {
		t.Fatal(err)
	}
	if !f.store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes not ready")
	}
	f.srv.store = f.store
	f.router = mux.NewRouter()
	f.srv.RegisterRoutes(f.router)
	t.Cleanup(func() { db.Close() })
	t.Cleanup(f.srv.stopHopDepthRecomputer) // #2113: before the DB closes
	return f
}

var hopModes = []string{"prefix", "blacklist", "obs-blacklist"}

// hopRPOf reads a resolved_path value from a decoded response.
func hopRPOf(t *testing.T, v interface{}) []interface{} {
	t.Helper()
	rp, ok := v.([]interface{})
	if !ok {
		t.Fatalf("resolved_path = %#v, want a list", v)
	}
	return rp
}

// assertHopRedacted checks a served resolved_path: the hidden first hop is
// null and the visible control hop (when the path has one) is kept.
func assertHopRedacted(t *testing.T, label string, v interface{}, want ...interface{}) {
	t.Helper()
	rp := hopRPOf(t, v)
	if fmt.Sprintf("%v", rp) != fmt.Sprintf("%v", want) {
		t.Errorf("%s: resolved_path = %v, want %v", label, rp, want)
	}
}

func hopFind(t *testing.T, body []byte, hash string) map[string]interface{} {
	t.Helper()
	var res struct {
		Packets []map[string]interface{} `json:"packets"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		t.Fatalf("bad JSON: %v: %.300s", err, body)
	}
	for _, p := range res.Packets {
		if p["hash"] == hash {
			return p
		}
	}
	t.Fatalf("packet %s not served: %.400s", hash, body)
	return nil
}

func TestHiddenHops1023_PacketList(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			f := hopFixture(t, mode)
			for _, path := range []string{"/api/packets?limit=50", "/api/packets?limit=50&groupByHash=true"} {
				w := f.get(path)
				if w.Code != 200 {
					t.Fatalf("%s: %d", path, w.Code)
				}
				assertNoHiddenIdentity(t, path, w.Body.String())
				assertHopRedacted(t, path+" relay", hopFind(t, w.Body.Bytes(), hopRelayHash)["resolved_path"], nil, visPK)
				assertHopRedacted(t, path+" sender", hopFind(t, w.Body.Bytes(), hopSenderHash)["resolved_path"], nil)
			}
		})
	}
}

// The VCR (Live) and Packets with observations read the list with
// expand=observations: each observation's resolved_path is redacted too.
func TestHiddenHops1023_PacketListExpandVCR(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			f := hopFixture(t, mode)
			w := f.get("/api/packets?limit=50&expand=observations")
			assertNoHiddenIdentity(t, "expand", w.Body.String())
			p := hopFind(t, w.Body.Bytes(), hopRelayHash)
			assertHopRedacted(t, "expand top", p["resolved_path"], nil, visPK)
			obs, _ := p["observations"].([]interface{})
			if len(obs) == 0 {
				t.Fatalf("no observations: %v", p)
			}
			for _, o := range obs {
				assertHopRedacted(t, "expand obs", o.(map[string]interface{})["resolved_path"], nil, visPK)
			}
		})
	}
}

// The packet detail (Packets' detail pane, and Live's replay of it).
func TestHiddenHops1023_PacketDetail(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			f := hopFixture(t, mode)
			for _, hash := range []string{hopRelayHash, hopSenderHash} {
				w := f.get("/api/packets/" + hash)
				if w.Code != 200 {
					t.Fatalf("detail %s: %d (the packet must stay)", hash, w.Code)
				}
				assertNoHiddenIdentity(t, "detail "+hash, w.Body.String())
				var d struct {
					Packet       map[string]interface{}   `json:"packet"`
					Observations []map[string]interface{} `json:"observations"`
				}
				json.Unmarshal(w.Body.Bytes(), &d)
				want := []interface{}{nil, visPK}
				if hash == hopSenderHash {
					want = []interface{}{nil}
				}
				assertHopRedacted(t, "detail packet", d.Packet["resolved_path"], want...)
				for _, o := range d.Observations {
					assertHopRedacted(t, "detail obs", o["resolved_path"], want...)
				}
			}
		})
	}
}

// POST /api/packets/observations (enrichObsWithTx).
func TestHiddenHops1023_BatchObservations(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			f := hopFixture(t, mode)
			w := f.do("POST", "/api/packets/observations", `{"hashes":["`+hopRelayHash+`"]}`)
			if w.Code != 200 {
				t.Fatalf("observations: %d %s", w.Code, w.Body.String())
			}
			assertNoHiddenIdentity(t, "observations", w.Body.String())
			if !strings.Contains(w.Body.String(), visPK) {
				t.Fatalf("visible hop lost: %s", w.Body.String())
			}
		})
	}
}

// Observer analytics' recentPackets (enrichObsWithTx).
func TestHiddenHops1023_ObserverAnalytics(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			f := hopFixture(t, mode)
			w := f.get("/api/observers/obs1/analytics?days=7")
			if w.Code != 200 {
				t.Fatalf("observer analytics: %d %s", w.Code, w.Body.String())
			}
			assertNoHiddenIdentity(t, "observer analytics", w.Body.String())
			if !strings.Contains(w.Body.String(), visPK) {
				t.Fatalf("visible hop lost: %.400s", w.Body.String())
			}
		})
	}
}

// The WebSocket: a new transmission relayed by the hidden node, and a new
// observation of an existing transmission, are broadcast with the hidden
// hop null — in the frame's resolved_path and its nested packet.
func TestHiddenHops1023_WebSocket(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			f := hopFixture(t, mode)
			ws := newHidWS(f)
			now := time.Now()
			id := hopTx(t, f.srv.db, "b2d00000000000f1", PayloadGRP_TXT, hopGrpJSON(), now)
			hopObs(t, f.srv.db, id, `["c0","aa"]`, hopRP(hidPK, visPK), now)
			frames := ws.tick()
			hopObsBy(t, f.srv.db, 2, f.store.byHash[hopRelayHash].ID, `["c0","aa"]`, hopRP(hidPK, visPK), now)
			frames += ws.tick()
			assertNoHiddenIdentity(t, "ws", frames)
			n := 0
			for _, line := range strings.Split(strings.TrimSpace(frames), "\n") {
				var msg struct {
					Data map[string]interface{} `json:"data"`
				}
				if json.Unmarshal([]byte(line), &msg) != nil || msg.Data["resolved_path"] == nil {
					continue
				}
				n++
				assertHopRedacted(t, "ws frame", msg.Data["resolved_path"], nil, visPK)
				pkt, _ := msg.Data["packet"].(map[string]interface{})
				assertHopRedacted(t, "ws nested packet", pkt["resolved_path"], nil, visPK)
			}
			if n != 2 {
				t.Fatalf("want 2 frames with a resolved_path (new tx, new obs), got %d: %s", n, frames)
			}
		})
	}
}

// The SQL fallback of the grouped list (no store).
func TestHiddenHops1023_SQLFallbackGrouped(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			f := hopFixture(t, mode)
			f.srv.store = nil
			f.router = mux.NewRouter()
			f.srv.RegisterRoutes(f.router)
			w := f.get("/api/packets?limit=50&groupByHash=true")
			if w.Code != 200 {
				t.Fatalf("%d %s", w.Code, w.Body.String())
			}
			assertNoHiddenIdentity(t, "sql grouped", w.Body.String())
			assertHopRedacted(t, "sql grouped", hopFind(t, w.Body.Bytes(), hopRelayHash)["resolved_path"], nil, visPK)
		})
	}
}

// /api/packets/{hash}/path: the hidden hop is left out like a hop that did
// not resolve (the branch keeps its hop count), and a visible hop without
// a position of its own is not placed by the hidden neighbour's position.
func TestHiddenHops1023_PacketPath(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			f := hopFixture(t, mode)
			w := f.get("/api/packets/" + hopRelayHash + "/path")
			if w.Code != 200 {
				t.Fatalf("path: %d %s", w.Code, w.Body.String())
			}
			assertNoHiddenIdentity(t, "path", w.Body.String())
			var resp PacketPathResponse
			json.Unmarshal(w.Body.Bytes(), &resp)
			if len(resp.Branches) != 1 || resp.Branches[0].Hops != 2 {
				t.Fatalf("branches = %+v, want one of 2 hops", resp.Branches)
			}
			pts := resp.Branches[0].Points
			if len(pts) != 1 || pts[0].PublicKey != visPK {
				t.Fatalf("points = %+v, want only the visible hop", pts)
			}
		})
	}
}

func TestHiddenHops1023_PacketPathNoNeighbourPosition(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			name := "🚫HideMe"
			if mode != "prefix" {
				name = "HideMe"
			}
			f := hidSetupWith(t, mode, name, func(db *DB) {
				db.conn.Exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, 'NoGPS Relay', 'repeater')`, hopNoGPSPK)
				now := time.Now()
				id := hopTx(t, db, hopNoGPSHash, PayloadGRP_TXT, hopGrpJSON(), now)
				hopObs(t, db, id, `["ab"]`, hopRP(hopNoGPSPK), now)
			})
			// After the load: the store refuses neighbour edges without a graph.
			f.srv.db.conn.Exec(`INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, 40, '2026-01-01T00:00:00Z')`, hopNoGPSPK, hidPK)
			w := f.get("/api/packets/" + hopNoGPSHash + "/path")
			assertNoHiddenIdentity(t, "path estimate", w.Body.String())
			var resp PacketPathResponse
			json.Unmarshal(w.Body.Bytes(), &resp)
			if len(resp.Branches) != 1 || len(resp.Branches[0].Points) != 1 || resp.Branches[0].Points[0].PublicKey != hopNoGPSPK {
				t.Fatalf("want the visible no-GPS hop kept: %s", w.Body.String())
			}
			if p := resp.Branches[0].Points[0]; p.Lat != nil || p.Approx {
				t.Errorf("visible hop placed from its hidden neighbour: %+v", p)
			}
		})
	}
}

// resolve-hops: a hidden node is neither a candidate nor the bestCandidate
// (routes.go set BestCandidate to the affinity pick even after rejecting it
// as hidden), and its confidence tier is not reported.
func TestHiddenHops1023_ResolveHopsBestCandidate(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			const hidDD = "dd1aaaaaaa"
			srv, router := setupTestServer(t)
			name := "Node-D1"
			cfg := &Config{Port: 3000}
			switch mode {
			case "prefix":
				name = "🚫Node-D1"
				cfg.SetHiddenNamePrefixes([]string{"🚫"})
			case "blacklist":
				cfg.SetNodeBlacklist([]string{hidDD})
			case "obs-blacklist":
				cfg.ObserverBlacklist = []string{hidDD}
			}
			srv.cfg, srv.store.config = cfg, cfg
			srv.db.conn.Exec("INSERT OR IGNORE INTO nodes (public_key, name, lat, lon, role) VALUES (?, ?, ?, ?, ?)", hidDD, name, 55.6137, 12.5338, "repeater")
			srv.db.conn.Exec("INSERT OR IGNORE INTO nodes (public_key, name, lat, lon, role) VALUES (?, ?, ?, ?, ?)", "dd1bbbbbbb", "Node-D2", 38.0, -121.0, "repeater")
			srv.db.conn.Exec("INSERT OR IGNORE INTO nodes (public_key, name, lat, lon, role) VALUES (?, ?, ?, ?, ?)", "dd1ccccccc", "Node-D3", 39.0, -120.0, "repeater")
			srv.db.conn.Exec("INSERT OR IGNORE INTO nodes (public_key, name, lat, lon, role) VALUES (?, ?, ?, ?, ?)", "c0c0c0c0c0", "Context", 37.1, -122.1, "repeater")
			srv.store.InvalidateNodeCache()
			srv.store.rebuildHiddenIdentities()
			graph := NewNeighborGraph()
			for i := 0; i < 100; i++ {
				graph.upsertEdge("c0c0c0c0c0", hidDD, "dd1", "obs1", nil, time.Now())
			}
			graph.builtAt = time.Now()
			srv.neighborGraph.Store(graph)

			rr := httptest.NewRecorder()
			router.ServeHTTP(rr, httptest.NewRequest("GET", "/api/resolve-hops?hops=dd1&from_node=c0c0c0c0c0", nil))
			body := rr.Body.String()
			if strings.Contains(body, hidDD) || strings.Contains(body, "Node-D1") || strings.Contains(body, "55.6137") {
				t.Errorf("resolve-hops names the hidden node: %s", body)
			}
			var res ResolveHopsResponse
			json.Unmarshal(rr.Body.Bytes(), &res)
			hr := res.Resolved["dd1"]
			if hr == nil || len(hr.Candidates) != 2 || hr.BestCandidate != nil || hr.Confidence != "ambiguous" {
				t.Fatalf("want 2 visible candidates, no bestCandidate, ambiguous: %s", body)
			}
		})
	}
}

// Control: with nothing hidden the same requests still name the node, so
// the redaction tests above cannot pass vacuously.
func TestHiddenHops1023_NothingHiddenControl(t *testing.T) {
	f := hopFixture(t, "none")
	w := f.get("/api/packets?limit=50")
	assertHopRedacted(t, "control list", hopFind(t, w.Body.Bytes(), hopRelayHash)["resolved_path"], hidPK, visPK)
	w = f.get("/api/packets/" + hopRelayHash + "/path")
	if !strings.Contains(w.Body.String(), hidPK) {
		t.Fatalf("control path lost the hop: %s", w.Body.String())
	}
	ws := newHidWS(f)
	id := hopTx(t, f.srv.db, "b2d00000000000f2", PayloadGRP_TXT, hopGrpJSON(), time.Now())
	hopObs(t, f.srv.db, id, `["c0","aa"]`, hopRP(hidPK, visPK), time.Now())
	if frames := ws.tick(); !strings.Contains(frames, hidPK) {
		t.Fatalf("control ws lost the hop: %s", frames)
	}
}

// Hiding follows the identity's current state (owner decision, M1): renamed
// back, its hops are served again after the next rebuild.
func TestHiddenHops1023_RenameBack(t *testing.T) {
	f := hopFixture(t, "prefix")
	assertHopRedacted(t, "hidden", hopFind(t, f.get("/api/packets?limit=50").Body.Bytes(), hopRelayHash)["resolved_path"], nil, visPK)
	f.srv.db.conn.Exec(`UPDATE nodes SET name = 'HideMe' WHERE public_key = ?`, hidPK)
	f.store.rebuildHiddenIdentities()
	assertHopRedacted(t, "renamed back", hopFind(t, f.get("/api/packets?limit=50").Body.Bytes(), hopRelayHash)["resolved_path"], hidPK, visPK)
}

// redactPath never writes into the slice it is given: resolved paths come
// from the shared LRU.
func TestHiddenHops1023_RedactCopyOnWrite(t *testing.T) {
	h, v := hidPK, visPK
	rp := []*string{&h, &v}
	p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{pk: map[string]struct{}{hidPK: {}}}}
	out := p.redactPath(rp)
	if rp[0] == nil || *rp[0] != hidPK {
		t.Fatal("redactPath changed its input")
	}
	if out[0] != nil || out[1] == nil || *out[1] != visPK {
		t.Fatalf("redactPath = %v", out)
	}
	visible := []*string{&v}
	if got := p.redactPath(visible); &got[0] != &visible[0] {
		t.Error("a path with no hidden hop is copied")
	}
	var nilP *hiddenPredicate
	if got := nilP.redactPath(rp); &got[0] != &rp[0] {
		t.Error("a nil predicate copies")
	}
}

// A blacklist set after the snapshot was built is applied before the next
// rebuild: the live config is part of the rule.
func TestHiddenHops1023_BlacklistBeforeRebuild(t *testing.T) {
	f := hopFixture(t, "none")
	f.cfg.SetNodeBlacklist([]string{hidPK})
	w := f.get("/api/packets?limit=50")
	assertNoHiddenIdentity(t, "list", w.Body.String())
	assertHopRedacted(t, "list", hopFind(t, w.Body.Bytes(), hopRelayHash)["resolved_path"], nil, visPK)
}

// A hop key stored in upper case is the same identity.
func TestHiddenHops1023_UpperCaseHop(t *testing.T) {
	up, v := strings.ToUpper(hidPK), visPK
	p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{pk: map[string]struct{}{hidPK: {}}}}
	if out := p.redactPath([]*string{&up, &v}); out[0] != nil || out[1] == nil {
		t.Fatalf("redactPath(upper-case hidden key) = %v", out)
	}
}
