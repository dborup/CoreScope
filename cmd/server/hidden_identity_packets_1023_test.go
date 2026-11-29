package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1023 M1: a hidden identity's (nodeBlacklist, observerBlacklist, or a
// current name starting with a hidden-name prefix) ADVERT and ANON_REQ
// packets carry its full public key, and an advert also its name and
// position. None of the packet endpoints and not the WebSocket may serve
// them. Hiding follows the identity's current state: renamed back, its
// adverts are served again.

const (
	hidPK       = "c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11"
	hidHashOld  = "a1d0000000000001" // the plain-name advert from before the rename
	hidHashNew  = "a1d0000000000002" // the advert sent after the rename
	hidHashAnon = "a1d0000000000003" // an ANON_REQ carrying the full key
	visHash     = "abc123def4567890" // seedTestData's visible TestRepeater advert
)

// hidNeedles are what no response may contain while the identity is hidden:
// the key (also inside raw_hex), the name and the advertised position.
var hidNeedles = []string{hidPK, "hideme", "55.6137", "12.5338"}

func assertNoHiddenIdentity(t *testing.T, label, body string) {
	t.Helper()
	low := strings.ToLower(body)
	for _, n := range hidNeedles {
		if strings.Contains(low, n) {
			t.Errorf("%s: response contains %q: %.400s", label, n, body)
		}
	}
}

func hidAdvertJSON(name string) string {
	return fmt.Sprintf(`{"type":"ADVERT","pubKey":"%s","name":"%s","timestamp":1700000000,"lat":55.613701,"lon":12.533801,"flags":{"type":1,"hasLocation":true,"hasName":true}}`, hidPK, name)
}

func hidAnonJSON() string {
	return fmt.Sprintf(`{"type":"ANON_REQ","destHash":"aa","srcPubKey":"%s","mac":"1234","encryptedData":"ff00"}`, hidPK)
}

// insertHidTx inserts a transmission with one observation by obs1, as the
// ingestor writes it (the test schema's trigger fills from_pubkey for an
// ADVERT), and returns its id.
func insertHidTx(t testing.TB, db *DB, hash string, payloadType int, decoded string, at time.Time) int {
	t.Helper()
	raw := "1100" + strings.ToUpper(hidPK) + "0011223344"
	if !strings.Contains(decoded, hidPK) {
		raw = "1100AABBCCDD"
	}
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
		VALUES (?, ?, ?, 1, ?, ?)`, raw, hash, at.UTC().Format(time.RFC3339), payloadType, decoded)
	if err != nil {
		t.Fatalf("insert tx %s: %v", hash, err)
	}
	id, _ := res.LastInsertId()
	insertHidObs(t, db, int(id), at)
	return int(id)
}

func insertHidObs(t testing.TB, db *DB, txID int, at time.Time) {
	t.Helper()
	if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp, resolved_path)
		VALUES (?, 1, 9.5, -91, '["aa"]', ?, '["aabbccdd11223344"]')`, txID, at.Unix()); err != nil {
		t.Fatalf("insert obs: %v", err)
	}
}

type hidFixture struct {
	srv    *Server
	router *mux.Router
	store  *PacketStore
	cfg    *Config
	ids    map[string]int // hash → transmission id
}

// hidSetup is the fixture: seedTestData plus the identity hidPK with a
// nodes row named nodeName and the given transmissions. mode "prefix"
// configures the 🚫 prefix, "blacklist" blacklists hidPK, "none" hides
// nothing, "prefix-off" configures the prefix with nobody using it.
type hidTx struct {
	hash string
	pt   int
	json string
	age  time.Duration
}

func hidSetup(t *testing.T, mode, nodeName string, txs []hidTx) *hidFixture {
	t.Helper()
	db := setupTestDB(t)
	seedTestData(t, db)
	if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
		VALUES (?, ?, 'repeater', 55.6137, 12.5338, ?, '2026-01-01T00:00:00Z', 3)`, hidPK, nodeName, time.Now().UTC().Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	f := &hidFixture{ids: map[string]int{}}
	now := time.Now()
	for _, tx := range txs {
		f.ids[tx.hash] = insertHidTx(t, db, tx.hash, tx.pt, tx.json, now.Add(-tx.age))
	}
	cfg := &Config{Port: 3000}
	switch mode {
	case "prefix", "prefix-off":
		cfg.SetHiddenNamePrefixes([]string{"🚫"})
	case "blacklist":
		cfg.SetNodeBlacklist([]string{hidPK})
	}
	f.cfg = cfg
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
	return f
}

// hidFixtureFor is the standard fixture of a mode: in "prefix" the node was
// renamed to 🚫HideMe after its first advert; in "blacklist" it keeps its
// plain name and its key is blacklisted.
func hidFixtureFor(t *testing.T, mode string) *hidFixture {
	nodeName, newName := "🚫HideMe", "🚫HideMe"
	if mode == "blacklist" {
		nodeName, newName = "HideMe", "HideMe"
	}
	return hidSetup(t, mode, nodeName, []hidTx{
		{hidHashOld, 4, hidAdvertJSON("HideMe"), 3 * time.Hour},
		{hidHashNew, 4, hidAdvertJSON(newName), 2 * time.Hour},
		{hidHashAnon, 7, hidAnonJSON(), 90 * time.Minute},
	})
}

func (f *hidFixture) do(method, path, body string) *httptest.ResponseRecorder {
	var req *http.Request
	if body != "" {
		req = httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
	} else {
		req = httptest.NewRequest(method, path, nil)
	}
	w := httptest.NewRecorder()
	f.router.ServeHTTP(w, req)
	return w
}

func (f *hidFixture) get(path string) *httptest.ResponseRecorder { return f.do("GET", path, "") }

// hidWS is a hub client that records what the poller broadcasts.
type hidWS struct {
	hub    *Hub
	client *Client
	poller *Poller
	lastTx int
	lastOb int
}

func newHidWS(f *hidFixture) *hidWS {
	hub := NewHub()
	c := &Client{send: make(chan []byte, 256), release: func() {}}
	hub.Register(c)
	p := NewPoller(f.srv.db, hub, time.Hour)
	p.store = f.store
	p.cfg = f.cfg
	return &hidWS{hub: hub, client: c, poller: p, lastTx: f.store.MaxTransmissionID(), lastOb: f.store.MaxObservationID()}
}

// tick runs one poll and returns everything broadcast during it.
func (w *hidWS) tick() string {
	w.lastTx, w.lastOb = w.poller.pollStore(w.lastTx, w.lastOb)
	return w.drain()
}

func (w *hidWS) drain() string {
	var b strings.Builder
	for {
		select {
		case m := <-w.client.send:
			b.Write(m)
			b.WriteByte('\n')
		default:
			return b.String()
		}
	}
}

type hidCase struct {
	name, method, path, body string
	status                   int
	// mustContain proves the response is not vacuously clean: a visible
	// packet is still served.
	mustContain string
	check       func(t *testing.T, body string)
}

func hidEndpointCases(f *hidFixture) []hidCase {
	emptyTraces := func(t *testing.T, body string) {
		var r TraceResponse
		if err := json.Unmarshal([]byte(body), &r); err != nil {
			t.Fatalf("traces: %v", err)
		}
		if len(r.Traces) != 0 {
			t.Errorf("traces of a hidden advert served: %s", body)
		}
	}
	emptyResults := func(t *testing.T, body string) {
		var r struct {
			Results map[string][]json.RawMessage `json:"results"`
		}
		if err := json.Unmarshal([]byte(body), &r); err != nil {
			t.Fatalf("observations: %v", err)
		}
		for _, h := range []string{hidHashOld, hidHashNew, hidHashAnon} {
			if len(r.Results[h]) != 0 {
				t.Errorf("observations of hidden %s served", h)
			}
		}
		if len(r.Results[visHash]) == 0 {
			t.Errorf("observations of the visible advert missing")
		}
	}
	return []hidCase{
		{name: "list", method: "GET", path: "/api/packets?limit=200", status: 200, mustContain: visHash},
		{name: "list type=4", method: "GET", path: "/api/packets?type=4&limit=200", status: 200, mustContain: visHash},
		{name: "list expand", method: "GET", path: "/api/packets?limit=200&expand=observations", status: 200, mustContain: visHash},
		{name: "list asc", method: "GET", path: "/api/packets?limit=200&order=asc", status: 200, mustContain: visHash},
		{name: "list by hash", method: "GET", path: "/api/packets?hash=" + hidHashNew, status: 200},
		{name: "list by observer", method: "GET", path: "/api/packets?observer=obs1&limit=200", status: 200, mustContain: visHash},
		{name: "grouped", method: "GET", path: "/api/packets?groupByHash=true&limit=200", status: 200, mustContain: visHash},
		{name: "grouped type=4", method: "GET", path: "/api/packets?groupByHash=true&type=4&limit=200", status: 200, mustContain: visHash},
		{name: "node", method: "GET", path: "/api/packets?node=" + hidPK, status: 200},
		{name: "node + type", method: "GET", path: "/api/packets?type=4&node=" + hidPK, status: 200},
		{name: "nodes", method: "GET", path: "/api/packets?nodes=" + hidPK + ",aabbccdd11223344", status: 200, mustContain: visHash},
		{name: "detail new", method: "GET", path: "/api/packets/" + hidHashNew, status: 404},
		{name: "detail old", method: "GET", path: "/api/packets/" + hidHashOld, status: 404},
		{name: "detail anon", method: "GET", path: "/api/packets/" + hidHashAnon, status: 404},
		{name: "detail by id", method: "GET", path: "/api/packets/" + strconv.Itoa(f.ids[hidHashNew]), status: 404},
		{name: "observations", method: "POST", path: "/api/packets/observations",
			body:   `{"hashes":["` + hidHashOld + `","` + hidHashNew + `","` + hidHashAnon + `","` + visHash + `"]}`,
			status: 200, check: emptyResults},
		{name: "path new", method: "GET", path: "/api/packets/" + hidHashNew + "/path", status: 404},
		{name: "path anon", method: "GET", path: "/api/packets/" + hidHashAnon + "/path", status: 404},
		{name: "traces", method: "GET", path: "/api/traces/" + hidHashNew, status: 200, check: emptyTraces},
		{name: "node health", method: "GET", path: "/api/nodes/" + hidPK + "/health", status: 404},
		{name: "observer analytics", method: "GET", path: "/api/observers/obs1/analytics", status: 200, mustContain: visHash},
		{name: "audio-lab", method: "GET", path: "/api/audio-lab/buckets", status: 200, mustContain: visHash},
	}
}

func runHidCases(t *testing.T, f *hidFixture, cases []hidCase) {
	t.Helper()
	for _, c := range cases {
		w := f.do(c.method, c.path, c.body)
		if w.Code != c.status {
			t.Errorf("%s %s: status %d want %d: %.300s", c.name, c.path, w.Code, c.status, w.Body.String())
			continue
		}
		body := w.Body.String()
		assertNoHiddenIdentity(t, c.name, body)
		if c.mustContain != "" && !strings.Contains(body, c.mustContain) {
			t.Errorf("%s: visible packet %s missing: %.300s", c.name, c.mustContain, body)
		}
		if c.check != nil {
			c.check(t, body)
		}
	}
}

// TestHiddenIdentityPackets1023_Endpoints: with the identity hidden by its
// prefix or by the blacklist, no packet endpoint serves its key, name or
// position, also not through the advert it sent before the rename or its
// ANON_REQ; the visible advert of the same type is still served.
func TestHiddenIdentityPackets1023_Endpoints(t *testing.T) {
	for _, mode := range []string{"prefix", "blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := hidFixtureFor(t, mode)
			runHidCases(t, f, hidEndpointCases(f))
		})
	}
}

// TestHiddenIdentityPackets1023_WebSocket: a poll that ingests a hidden
// identity's advert, ANON_REQ and a new observation of its older advert,
// plus a visible advert, broadcasts only the visible one.
func TestHiddenIdentityPackets1023_WebSocket(t *testing.T) {
	for _, mode := range []string{"prefix", "blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := hidFixtureFor(t, mode)
			ws := newHidWS(f)
			name := "🚫HideMe"
			if mode == "blacklist" {
				name = "HideMe"
			}
			now := time.Now()
			insertHidTx(t, f.srv.db, "a1d0000000000011", 4, hidAdvertJSON(name), now)
			insertHidTx(t, f.srv.db, "a1d0000000000012", 7, hidAnonJSON(), now)
			// A new observation of the older hidden advert, by the other
			// observer so ingest does not dedupe it: an observation-only
			// broadcast.
			if _, err := f.srv.db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
				VALUES (?, 2, 7.5, -93, '["bb"]', ?)`, f.ids[hidHashOld], now.Unix()); err != nil {
				t.Fatal(err)
			}
			insertHidTx(t, f.srv.db, "b1d0000000000001", 4,
				`{"type":"ADVERT","pubKey":"aabbccdd11223344","name":"TestRepeater","lat":37.5,"lon":-122.0}`, now)
			got := ws.tick()
			assertNoHiddenIdentity(t, "ws", got)
			if !strings.Contains(got, "b1d0000000000001") {
				t.Errorf("visible advert not broadcast: %.300s", got)
			}
		})
	}
}

// TestHiddenIdentityPackets1023_FirstHiddenAdvert: the first 🚫 advert is
// hidden at once, before the ingestor has updated the nodes row, and so are
// the identity's earlier adverts; a rebuild in that window keeps it hidden.
func TestHiddenIdentityPackets1023_FirstHiddenAdvert(t *testing.T) {
	f := hidSetup(t, "prefix", "HideMe", []hidTx{{hidHashOld, 4, hidAdvertJSON("HideMe"), 3 * time.Hour}})
	if body := f.get("/api/packets?limit=200").Body.String(); !strings.Contains(body, hidHashOld) {
		t.Fatalf("setup: the visible identity's advert is not listed")
	}
	ws := newHidWS(f)
	insertHidTx(t, f.srv.db, hidHashNew, 4, hidAdvertJSON("🚫HideMe"), time.Now())
	assertNoHiddenIdentity(t, "ws", ws.tick())
	check := func(label string) {
		t.Helper()
		assertNoHiddenIdentity(t, label+" list", f.get("/api/packets?limit=200").Body.String())
		assertNoHiddenIdentity(t, label+" grouped", f.get("/api/packets?groupByHash=true&limit=200").Body.String())
		if w := f.get("/api/packets/" + hidHashNew); w.Code != 404 {
			t.Errorf("%s: detail of the 🚫 advert: %d", label, w.Code)
		}
		// The nodes row still has the plain name, so the node page is
		// served; its recent packets must not carry the adverts.
		w := f.get("/api/nodes/" + hidPK + "/health")
		var h struct {
			RecentPackets []map[string]interface{} `json:"recentPackets"`
		}
		json.Unmarshal(w.Body.Bytes(), &h)
		for _, p := range h.RecentPackets {
			if p["hash"] == hidHashNew || p["hash"] == hidHashOld {
				t.Errorf("%s: node health recentPackets serves %v", label, p["hash"])
			}
		}
	}
	check("after poll")
	// A TTL rebuild while the nodes row still lags: the newest advert's own
	// name keeps the identity hidden.
	f.store.hiddenNow = func() time.Time { return time.Now().Add(2 * hiddenIdentityTTL) }
	ws.tick()
	check("after rebuild")
}

// TestHiddenIdentityPackets1023_RenameBack: the owner's decision — hiding
// follows the current state. Renamed back, the node's adverts are served
// again, the 🚫-era advert included.
func TestHiddenIdentityPackets1023_RenameBack(t *testing.T) {
	f := hidFixtureFor(t, "prefix")
	ws := newHidWS(f)
	// The ingestor writes the plain advert and updates the row.
	if _, err := f.srv.db.conn.Exec(`UPDATE nodes SET name = 'HideMe' WHERE public_key = ?`, hidPK); err != nil {
		t.Fatal(err)
	}
	insertHidTx(t, f.srv.db, "a1d0000000000004", 4, hidAdvertJSON("HideMe"), time.Now())
	if got := ws.tick(); !strings.Contains(got, "a1d0000000000004") {
		t.Errorf("the renamed-back advert is not broadcast: %.300s", got)
	}
	body := f.get("/api/packets?limit=200").Body.String()
	for _, h := range []string{hidHashOld, hidHashNew, hidHashAnon, "a1d0000000000004"} {
		if !strings.Contains(body, h) {
			t.Errorf("renamed back: %s not listed", h)
		}
	}
	if w := f.get("/api/packets/" + hidHashNew); w.Code != 200 {
		t.Errorf("renamed back: the 🚫-era advert detail: %d", w.Code)
	}
}

// TestHiddenIdentityPackets1023_RenameBackTTL: a rename back that reaches
// the DB without a new advert in the store is picked up by the TTL rebuild.
func TestHiddenIdentityPackets1023_RenameBackTTL(t *testing.T) {
	f := hidSetup(t, "prefix", "🚫HideMe", []hidTx{{hidHashOld, 4, hidAdvertJSON("HideMe"), 3 * time.Hour}})
	ws := newHidWS(f)
	ws.tick()
	if w := f.get("/api/packets/" + hidHashOld); w.Code != 404 {
		t.Fatalf("setup: hidden advert served: %d", w.Code)
	}
	if _, err := f.srv.db.conn.Exec(`UPDATE nodes SET name = 'HideMe' WHERE public_key = ?`, hidPK); err != nil {
		t.Fatal(err)
	}
	ws.tick()
	if w := f.get("/api/packets/" + hidHashOld); w.Code != 404 {
		t.Errorf("before the TTL: rebuilt without a trigger (%d)", w.Code)
	}
	f.store.hiddenNow = func() time.Time { return time.Now().Add(2 * hiddenIdentityTTL) }
	ws.tick()
	if w := f.get("/api/packets/" + hidHashOld); w.Code != 200 {
		t.Errorf("after the TTL: renamed-back advert still hidden (%d)", w.Code)
	}
}

// TestHiddenIdentityPackets1023_GroupedCacheKey: the grouped list's 3 s
// cache is keyed by the visibility generations and the hidden set's epoch.
func TestHiddenIdentityPackets1023_GroupedCacheKey(t *testing.T) {
	plain := []hidTx{{hidHashOld, 4, hidAdvertJSON("HideMe"), 3 * time.Hour}}
	t.Run("generation", func(t *testing.T) {
		f := hidSetup(t, "none", "HideMe", plain)
		if body := f.get("/api/packets?groupByHash=true&limit=200").Body.String(); !strings.Contains(body, hidHashOld) {
			t.Fatal("setup: advert not listed")
		}
		f.cfg.SetNodeBlacklist([]string{hidPK})
		assertNoHiddenIdentity(t, "after blacklisting", f.get("/api/packets?groupByHash=true&limit=200").Body.String())
	})
	t.Run("epoch", func(t *testing.T) {
		f := hidSetup(t, "prefix-off", "HideMe", plain)
		if body := f.get("/api/packets?groupByHash=true&limit=200").Body.String(); !strings.Contains(body, hidHashOld) {
			t.Fatal("setup: advert not listed")
		}
		if _, err := f.srv.db.conn.Exec(`UPDATE nodes SET name = '🚫HideMe' WHERE public_key = ?`, hidPK); err != nil {
			t.Fatal(err)
		}
		f.store.rebuildHiddenIdentities()
		assertNoHiddenIdentity(t, "after the rebuild", f.get("/api/packets?groupByHash=true&limit=200").Body.String())
	})
}

// TestHiddenIdentityPackets1023_NothingHiddenUnchanged: with the prefix
// configured but nobody using it, every endpoint answers byte for byte what
// it answers with no hiding configured at all (the master behaviour).
func TestHiddenIdentityPackets1023_NothingHiddenUnchanged(t *testing.T) {
	f := hidSetup(t, "none", "HideMe", []hidTx{
		{hidHashOld, 4, hidAdvertJSON("HideMe"), 3 * time.Hour},
		{hidHashAnon, 7, hidAnonJSON(), 90 * time.Minute},
	})
	paths := []string{
		"/api/packets?limit=200", "/api/packets?limit=200&expand=observations", "/api/packets?type=4&limit=200",
		"/api/packets?node=" + hidPK, "/api/packets?nodes=" + hidPK, "/api/packets/" + hidHashOld,
		"/api/packets/" + hidHashAnon, "/api/packets/" + hidHashOld + "/path", "/api/traces/" + hidHashOld,
		"/api/audio-lab/buckets", "/api/packets?since=2000-01-01T00:00:00Z&limit=200",
	}
	collect := func() []string {
		var out []string
		for _, p := range paths {
			w := f.get(p)
			out = append(out, fmt.Sprintf("%d %s", w.Code, w.Body.String()))
		}
		w := f.do("POST", "/api/packets/observations", `{"hashes":["`+hidHashOld+`","`+hidHashAnon+`"]}`)
		return append(out, w.Body.String())
	}
	before := collect()
	f.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	f.store.rebuildHiddenIdentities()
	after := collect()
	for i := range before {
		if before[i] != after[i] {
			t.Errorf("%d: output changed with nothing hidden:\nbefore %.300s\nafter  %.300s", i, before[i], after[i])
		}
		if i < 7 && !strings.Contains(strings.ToLower(after[i]), hidPK) { // the list and detail answers
			t.Errorf("%d: the visible identity is missing: %.300s", i, after[i])
		}
	}
}

// TestHiddenIdentityPackets1023_SQLFallbacks: the SQL paths — no store, a
// window older than the store, the packet detail's DB fallback and the
// no-store WebSocket poller — apply the same rule.
func TestHiddenIdentityPackets1023_SQLFallbacks(t *testing.T) {
	for _, mode := range []string{"prefix", "blacklist"} {
		t.Run(mode+"/store window", func(t *testing.T) {
			f := hidFixtureFor(t, mode)
			for _, p := range []string{"/api/packets?since=2000-01-01T00:00:00Z&limit=200", "/api/packets?groupByHash=true&since=2000-01-01T00:00:00Z&limit=200"} {
				w := f.get(p)
				if w.Code != 200 || !strings.Contains(w.Body.String(), visHash) {
					t.Fatalf("%s: %d %.200s", p, w.Code, w.Body.String())
				}
				assertNoHiddenIdentity(t, p, w.Body.String())
			}
		})
		t.Run(mode+"/no store", func(t *testing.T) {
			f := hidFixtureFor(t, mode)
			f.srv.store = nil
			for _, c := range []hidCase{
				{name: "list", path: "/api/packets?limit=200", status: 200, mustContain: visHash},
				{name: "grouped", path: "/api/packets?groupByHash=true&limit=200", status: 200, mustContain: visHash},
				{name: "node", path: "/api/packets?node=" + hidPK, status: 200},
				{name: "nodes", path: "/api/packets?nodes=" + hidPK + ",aabbccdd11223344", status: 200, mustContain: visHash},
				{name: "detail", path: "/api/packets/" + hidHashNew, status: 404},
				{name: "detail anon", path: "/api/packets/" + hidHashAnon, status: 404},
				{name: "detail by id", path: "/api/packets/" + strconv.Itoa(f.ids[hidHashOld]), status: 404},
				{name: "path", path: "/api/packets/" + hidHashOld + "/path", status: 404},
			} {
				c.method = "GET"
				runHidCases(t, f, []hidCase{c})
			}
		})
		t.Run(mode+"/no-store poller", func(t *testing.T) {
			f := hidFixtureFor(t, mode)
			hub := NewHub()
			c := &Client{send: make(chan []byte, 64), release: func() {}}
			hub.Register(c)
			p := NewPoller(f.srv.db, hub, time.Hour)
			p.cfg = f.cfg
			name := "🚫HideMe"
			if mode == "blacklist" {
				name = "HideMe"
			}
			last := f.srv.db.GetMaxTransmissionID()
			insertHidTx(t, f.srv.db, "a1d0000000000021", 4, hidAdvertJSON(name), time.Now())
			insertHidTx(t, f.srv.db, "a1d0000000000022", 7, hidAnonJSON(), time.Now())
			insertHidTx(t, f.srv.db, "b1d0000000000002", 4, `{"type":"ADVERT","pubKey":"aabbccdd11223344","name":"TestRepeater"}`, time.Now())
			if got := p.pollDB(last); got <= last {
				t.Fatalf("cursor did not advance: %d", got)
			}
			ws := &hidWS{client: c}
			got := ws.drain()
			assertNoHiddenIdentity(t, "no-store ws", got)
			if !strings.Contains(got, "b1d0000000000002") {
				t.Errorf("visible advert not broadcast: %.200s", got)
			}
		})
	}
}

// TestHiddenIdentityPackets1023_RebuildTriggers: the set is built on load,
// rebuilt on a generation change, on the TTL and on a poll whose advert
// disagrees with it — once per poll however many do — and not otherwise.
func TestHiddenIdentityPackets1023_RebuildTriggers(t *testing.T) {
	f := hidFixtureFor(t, "prefix")
	if f.store.hiddenSnap.Load() == nil || f.store.hiddenRebuilds.Load() == 0 {
		t.Fatal("not built on load")
	}
	ws := newHidWS(f)
	ws.tick()
	n := f.store.hiddenRebuilds.Load()
	ws.tick()
	insertHidTx(t, f.srv.db, "a1d0000000000031", 4, hidAdvertJSON("🚫HideMe"), time.Now()) // agrees: hidden, in the set
	ws.tick()
	if got := f.store.hiddenRebuilds.Load(); got != n {
		t.Errorf("rebuilt %d times without a trigger", got-n)
	}
	other := strings.Repeat("d0", 32)
	third := strings.Repeat("e0", 32)
	insertHidTx(t, f.srv.db, "a1d0000000000032", 4, strings.ReplaceAll(hidAdvertJSON("🚫Two"), hidPK, other), time.Now())
	insertHidTx(t, f.srv.db, "a1d0000000000033", 4, strings.ReplaceAll(hidAdvertJSON("🚫Three"), hidPK, third), time.Now())
	ws.tick()
	if got := f.store.hiddenRebuilds.Load(); got != n+1 {
		t.Errorf("two disagreeing adverts in one poll: %d rebuilds, want 1", got-n)
	}
	if w := f.get("/api/packets/a1d0000000000032"); w.Code != 404 {
		t.Errorf("new 🚫 identity served: %d", w.Code)
	}
	f.cfg.SetNodeBlacklist([]string{strings.Repeat("f0", 32)})
	ws.tick()
	if got := f.store.hiddenRebuilds.Load(); got != n+2 {
		t.Errorf("generation change: %d rebuilds, want 1", got-n-1)
	}
	f.store.hiddenNow = func() time.Time { return time.Now().Add(2 * hiddenIdentityTTL) }
	ws.tick()
	if got := f.store.hiddenRebuilds.Load(); got != n+3 {
		t.Errorf("TTL: %d rebuilds, want 1", got-n-2)
	}
}

// TestHiddenIdentityPackets1023_UncoveredTransmissions: transmissions the
// set has not been rebuilt over yet (ingested, or merged by a background
// chunk) are checked on their own, failing closed.
func TestHiddenIdentityPackets1023_UncoveredTransmissions(t *testing.T) {
	f := hidFixtureFor(t, "blacklist")
	// A bulk merge publishes an older transmission the set does not cover.
	typ := 4
	tx := &StoreTx{ID: 1, Hash: "a1d00000000000ff", FirstSeen: "2026-01-01T00:00:00Z", PayloadType: &typ, DecodedJSON: hidAdvertJSON("HideMe")}
	f.store.mu.Lock()
	f.store.hiddenCoverGen++
	f.store.mu.Unlock()
	f.store.mu.RLock()
	p := f.store.hiddenPredicateLocked()
	f.store.mu.RUnlock()
	if !p.hidesTx(tx) {
		t.Error("an uncovered transmission of a blacklisted identity is not hidden")
	}
	vis := &StoreTx{ID: 2, PayloadType: &typ, DecodedJSON: `{"pubKey":"aabbccdd11223344","name":"TestRepeater"}`}
	if p.hidesTx(vis) {
		t.Error("a visible identity's uncovered advert is hidden")
	}
}

// TestHiddenIdentityPackets1023_IngestedBeforeRefresh: between a poll's
// ingest and the set's refresh, a new 🚫 advert is already hidden — by its
// own name, being newer than the set — on every endpoint, also the detail
// whose DB fallback knows nothing of it yet.
func TestHiddenIdentityPackets1023_IngestedBeforeRefresh(t *testing.T) {
	f := hidSetup(t, "prefix", "HideMe", []hidTx{{hidHashOld, 4, hidAdvertJSON("HideMe"), 3 * time.Hour}})
	last := f.store.MaxTransmissionID()
	insertHidTx(t, f.srv.db, hidHashNew, 4, hidAdvertJSON("🚫HideMe"), time.Now())
	f.store.IngestNewFromDB(last, 100)
	for _, c := range []hidCase{
		{name: "list", path: "/api/packets?limit=200", status: 200, mustContain: hidHashOld},
		{name: "grouped", path: "/api/packets?groupByHash=true&limit=200", status: 200, mustContain: hidHashOld},
		{name: "node", path: "/api/packets?node=" + hidPK, status: 200, mustContain: hidHashOld},
		{name: "path", path: "/api/packets/" + hidHashNew + "/path", status: 404},
		{name: "traces", path: "/api/traces/" + hidHashNew, status: 200},
	} {
		w := f.get(c.path)
		if w.Code != c.status {
			t.Errorf("%s: status %d want %d", c.name, w.Code, c.status)
		}
		if strings.Contains(w.Body.String(), hidHashNew) || strings.Contains(w.Body.String(), "🚫HideMe") {
			t.Errorf("%s: the new 🚫 advert is served: %.300s", c.name, w.Body.String())
		}
		if c.mustContain != "" && !strings.Contains(w.Body.String(), c.mustContain) {
			t.Errorf("%s: %s missing", c.name, c.mustContain)
		}
	}
	if w := f.get("/api/packets/" + hidHashNew); w.Code != 404 {
		t.Errorf("detail of the new 🚫 advert: %d %.200s", w.Code, w.Body.String())
	}
}

// TestHiddenIdentityPackets1023_BackgroundChunk: an older advert the
// background loader merges after the set was built is hidden at once,
// before any rebuild.
func TestHiddenIdentityPackets1023_BackgroundChunk(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	seedTestData(t, db)
	if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, '🚫HideMe', 'repeater')`, hidPK); err != nil {
		t.Fatal(err)
	}
	insertHidTx(t, db, hidHashOld, 4, hidAdvertJSON("HideMe"), time.Now().Add(-30*time.Hour))
	// A newer ID in the hot window, so the old advert's ID is below the
	// set's maxTxID: only the merge's coverage count can mark it uncovered.
	newer := insertHidTx(t, db, "b1d0000000000003", 5, `{"type":"CHAN","channel":"#test","text":"hot"}`, time.Now().Add(-5*time.Minute))
	cfg := &Config{}
	cfg.SetHiddenNamePrefixes([]string{"🚫"})
	store := NewPacketStore(db, &PacketStoreConfig{RetentionHours: 72, HotStartupHours: 1})
	store.config = cfg
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	loaded := func() bool {
		store.mu.RLock()
		defer store.mu.RUnlock()
		return store.byHash[hidHashOld] != nil
	}
	if loaded() {
		t.Fatal("setup: the old advert is in the hot window")
	}
	if snap := store.hiddenSnap.Load(); snap == nil || snap.maxTxID < newer {
		t.Fatal("setup: the set was not built over the hot window")
	}
	n := store.hiddenRebuilds.Load()
	store.loadBackgroundChunks()
	if !loaded() {
		t.Fatal("setup: the background loader did not merge the old advert")
	}
	if store.hiddenRebuilds.Load() != n {
		t.Fatal("setup: a rebuild ran")
	}
	if store.GetPacketByHash(hidHashOld) != nil {
		t.Error("the merged advert of a hidden identity is served")
	}
	for _, p := range store.QueryPackets(PacketQuery{Limit: 200}).Packets {
		if p["hash"] == hidHashOld {
			t.Error("the merged advert of a hidden identity is listed")
		}
	}
}

// TestHiddenIdentityPackets1023_ChunkedLoadKeysFirst: the chunked startup
// load serves its first chunk early, so the hidden keys are read before it.
func TestHiddenIdentityPackets1023_ChunkedLoadKeysFirst(t *testing.T) {
	f := hidFixtureFor(t, "prefix")
	store := NewPacketStore(f.srv.db, nil)
	store.config = f.cfg
	var during *hiddenIdentitySnapshot
	store.loadScannedRowHook = func() { during = store.hiddenSnap.Load() }
	if err := store.LoadChunked(2); err != nil {
		t.Fatal(err)
	}
	if during == nil {
		t.Fatal("no hidden-identity set while the first chunk loads")
	}
	if _, ok := during.pk[hidPK]; !ok {
		t.Error("the hidden key is not in the set while the first chunk loads")
	}
}

// TestHiddenTxIDSet: the bitset behind hiddenTx holds exactly its members —
// IDs can be zero or negative (the CI fixture has both) — and grows when a
// poll adds newer ones, without changing the set it was made from.
func TestHiddenTxIDSet(t *testing.T) {
	var empty txIDSet
	if empty.has(0) || empty.has(-5) || empty.n != 0 {
		t.Fatal("the empty set has members")
	}
	if e2 := empty.with(nil); !e2.equal(empty) || e2.n != 0 {
		t.Fatal("adding nothing changed the set")
	}
	a := empty.with([]int{-1000000, 0, 63, 64, 130})
	b := a.with([]int{5000, 130})
	for _, c := range []struct {
		set  txIDSet
		in   []int
		out  []int
		size int
	}{
		{a, []int{-1000000, 0, 63, 64, 130}, []int{-999999, 1, 62, 65, 129, 131, 5000}, 5},
		{b, []int{-1000000, 0, 63, 64, 130, 5000}, []int{1, 131, 4999, 5001, 1 << 40}, 6},
	} {
		for _, id := range c.in {
			if !c.set.has(id) {
				t.Errorf("member %d missing", id)
			}
		}
		for _, id := range c.out {
			if c.set.has(id) {
				t.Errorf("non-member %d present", id)
			}
		}
		if c.set.n != c.size {
			t.Errorf("size %d want %d", c.set.n, c.size)
		}
	}
	if a.has(5000) {
		t.Error("with changed the set it was made from")
	}
	if !b.equal(empty.with([]int{5000, 130, 64, 63, 0, -1000000})) || a.equal(b) {
		t.Error("equal does not compare members")
	}
	if empty.with([]int{1, 2}).equal(empty.with([]int{1, 3})) {
		t.Error("equal holds for two sets of one size with different members")
	}
}
