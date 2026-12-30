package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1895: a repeater that is also an observer reports its own transmissions.
// Its MQTT bridge forwards what Dispatcher::logTx sends (firmware
// examples/simple_repeater/MyMesh.cpp logTx, bridge_pkt_src 0 by default),
// and logTx gets the packet as it went on air: Mesh::routeRecvPacket has
// already appended the repeater's own hash to a relayed flood packet's path
// (firmware src/Mesh.cpp). So the report (direction "tx") ends with the
// repeater itself. The ingestor leaves that hop null in resolved_path (an
// observer is never the last hop of a reception, path_resolver.go), and the
// report is usually not the display path, so the relay passes found the key
// confirmed but credited the transmission only through byPathHop/byNode.

var (
	own95R    = "a1b2" + strings.Repeat("11", 30) // the repeater that reports itself
	own95X    = "c3d4" + strings.Repeat("33", 30)
	own95E    = "e5e6" + strings.Repeat("55", 30)
	own95F    = "f6f7" + strings.Repeat("66", 30)
	own95Twin = "a1ff" + strings.Repeat("22", 30) // shares R's first byte
	own95B1   = "b7b1" + strings.Repeat("77", 30) // B1 and B2 share b7
	own95B2   = "b7b2" + strings.Repeat("78", 30)
	own95Hid  = "d8d9" + strings.Repeat("88", 30) // hidden by name prefix
	own95BL   = "9a9b" + strings.Repeat("99", 30) // blacklisted
	own95S    = "5c5d" + strings.Repeat("44", 30) // a companion, the senders
)

const own95Far = "OBS-FAR" // an observer that is no node

type own95Fixture struct {
	t      *testing.T
	db     *DB
	cfg    *Config
	now    time.Time
	obsIdx map[string]int
	seq    int
}

func newOwn95Fixture(t *testing.T, nodes ...[3]string) *own95Fixture {
	t.Helper()
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	f := &own95Fixture{t: t, db: db, cfg: &Config{Port: 3000}, now: time.Now().UTC(), obsIdx: map[string]int{}}
	seen := f.now.Format(time.RFC3339)
	for _, n := range nodes {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES (?, ?, ?, ?, ?, 1)`,
			n[0], n[1], n[2], seen, seen); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

// observer adds an observer (once) and returns its rowid, the
// observations.observer_idx the store joins on.
func (f *own95Fixture) observer(id string) int {
	if i, ok := f.obsIdx[id]; ok {
		return i
	}
	res, err := f.db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, ?, 'CPH', ?, ?)`,
		id, "Observer "+id, f.now.Format(time.RFC3339), f.now.Format(time.RFC3339))
	if err != nil {
		f.t.Fatal(err)
	}
	i, _ := res.LastInsertId()
	f.obsIdx[id] = int(i)
	return int(i)
}

// tx adds a transmission first heard ago before now; route is the header
// route type (1 flood, 2 direct).
func (f *own95Fixture) tx(pt, route int, decoded string, ago time.Duration) int {
	f.t.Helper()
	f.seq++
	res, err := f.db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES (?, ?, ?, ?, ?, ?)`,
		strings.Repeat("AB", 40), fmt.Sprintf("own95%04d", f.seq), f.now.Add(-ago).Format(time.RFC3339), route, pt, decoded)
	if err != nil {
		f.t.Fatal(err)
	}
	id, _ := res.LastInsertId()
	return int(id)
}

// obs adds an observation of txID by observer with direction dir, its raw
// path and resolved path ("" stores SQL NULL, as the ingestor does for a
// path it resolved to nothing).
func (f *own95Fixture) obs(txID int, observer, dir, path, resolved string, ago time.Duration) {
	f.t.Helper()
	rp := sql.NullString{String: resolved, Valid: resolved != ""}
	if _, err := f.db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp, resolved_path) VALUES (?, ?, ?, 7.5, -95, ?, ?, ?)`,
		txID, f.observer(observer), dir, path, f.now.Add(-ago).Unix(), rp); err != nil {
		f.t.Fatal(err)
	}
}

func (f *own95Fixture) load() *PacketStore {
	f.t.Helper()
	s := NewPacketStore(f.db, nil)
	s.config = f.cfg
	if err := s.Load(); err != nil {
		f.t.Fatal(err)
	}
	if !s.WaitIndexesReady(5 * time.Second) {
		f.t.Fatal("indexes not ready")
	}
	return s
}

func own95Grp(sender string) string {
	return `{"type":"GRP_TXT","channelHash":"11","srcPubKey":"` + sender + `"}`
}

func own95RP(keys ...string) string {
	parts := make([]string, len(keys))
	for i, k := range keys {
		parts[i] = "null"
		if k != "" {
			parts[i] = `"` + k + `"`
		}
	}
	return "[" + strings.Join(parts, ",") + "]"
}

// own95Relay is a relayed flood packet: OBS-FAR hears it on path far (the
// longest, so the display path) and R reports its own transmission on path
// own, R's own hop null as the ingestor stores it.
func (f *own95Fixture) own95Relay(ago time.Duration, far, farRP, own, ownRP string) int {
	id := f.tx(PayloadGRP_TXT, RouteFlood, own95Grp(own95S), ago)
	f.obs(id, own95Far, "rx", far, farRP, ago)
	if own != "" {
		f.obs(id, strings.ToUpper(own95R), "tx", own, ownRP, ago-time.Second)
	}
	return id
}

// both returns key's relay info from the per-node pass (node page) and the
// bulk pass (node list, Areas, Airtime).
func own95Both(s *PacketStore, key string) (node, bulk RepeaterRelayInfo) {
	return s.GetRepeaterRelayInfo(key, 24), s.computeRepeaterRelayInfoMap(24)[key]
}

// The issue's case: R relays six packets in the last 24 h. Only one of them
// has R in the display path; for the other five R's own transmit report is
// the only observation that names R. Both passes must count six.
func TestRelayOwnTxReportCountsRelay1895(t *testing.T) {
	f := newOwn95Fixture(t,
		[3]string{own95R, "Self Reporter", "repeater"}, [3]string{own95X, "X", "repeater"},
		[3]string{own95E, "E", "repeater"}, [3]string{own95F, "F", "repeater"},
		[3]string{own95S, "Sender", "companion"})
	for i := 0; i < 5; i++ {
		ago := time.Duration(i+1) * 37 * time.Minute
		f.own95Relay(ago, `["C3","E5","F6"]`, own95RP(own95X, own95E, own95F), `["C3","A1"]`, own95RP(own95X, ""))
	}
	// R in the display path too, and in its own report (all null: stored
	// NULL, re-resolved by the store): one relay, counted once.
	f.own95Relay(5*time.Hour, `["A1","E5","F6"]`, own95RP(own95R, own95E, own95F), `["A1"]`, "")
	s := f.load()

	node, bulk := own95Both(s, own95R)
	if node.RelayCount24h != 6 || bulk.RelayCount24h != 6 {
		t.Fatalf("relay_count_24h: node page %d, list %d; want 6 (5 seen only in R's own reports + 1 in the display path)", node.RelayCount24h, bulk.RelayCount24h)
	}
	if node.EstAirtimePct24h <= 0 || node.EstAirtimePct24h != bulk.EstAirtimePct24h {
		t.Fatalf("est_airtime_pct_24h: node page %v, list %v; want equal and > 0", node.EstAirtimePct24h, bulk.EstAirtimePct24h)
	}
	want := f.now.Add(-37 * time.Minute).Format(time.RFC3339)
	if node.LastRelayed != want || bulk.LastRelayed != want {
		t.Fatalf("last_relayed: node page %q, list %q; want %q (the newest own report)", node.LastRelayed, bulk.LastRelayed, want)
	}
	// R saw itself relay: the Areas card's observers of R include R.
	snap := s.computeRepeaterRelaySnapshot(24)
	if got := snap.relayObservers[own95R]; !reflect.DeepEqual(got, []string{own95R, strings.ToLower(own95Far)}) {
		t.Fatalf("relay observers of R = %v, want R and OBS-FAR", got)
	}
	// The other relays keep their counts.
	for _, k := range []string{own95X, own95E, own95F} {
		node, bulk := own95Both(s, k)
		want := map[string]int{own95X: 5, own95E: 6, own95F: 6}[k]
		if node.RelayCount24h != want || bulk.RelayCount24h != want {
			t.Errorf("%s: node page %d, list %d; want %d", k[:4], node.RelayCount24h, bulk.RelayCount24h, want)
		}
	}
}

// What R reports sending is not always a relay. A packet R originates goes
// out with an empty path (firmware Mesh::sendFlood sets the hop count to 0),
// a forwarded direct packet has R's own hash removed (removeSelfFromPath)
// and its route is direct, and a prefix R shares with another repeater names
// nobody. None of these may credit R, the twin or anyone else.
func TestRelayOwnTxReportOnlyCreditsRelays1895(t *testing.T) {
	f := newOwn95Fixture(t,
		[3]string{own95R, "Self Reporter", "repeater"}, [3]string{own95Twin, "Twin", "repeater"},
		[3]string{own95X, "X", "repeater"}, [3]string{own95E, "E", "repeater"},
		[3]string{own95S, "Sender", "companion"})
	selfID := strings.ToUpper(own95R)
	// R's own advert and an own non-advert packet: empty path.
	adv := f.tx(PayloadADVERT, RouteFlood, `{"type":"ADVERT","pubKey":"`+own95R+`"}`, 10*time.Minute)
	f.obs(adv, selfID, "tx", `[]`, "", 10*time.Minute)
	own := f.tx(PayloadTXT_MSG, RouteFlood, `{"type":"TXT_MSG","srcPubKey":"`+own95R+`"}`, 20*time.Minute)
	f.obs(own, selfID, "tx", `[]`, "", 20*time.Minute)
	// A direct packet R forwarded: the rest of the route, R removed.
	direct := f.tx(PayloadTXT_MSG, RouteDirect, `{"type":"TXT_MSG","srcPubKey":"`+own95S+`"}`, 30*time.Minute)
	f.obs(direct, selfID, "tx", `["E5"]`, own95RP(own95E), 30*time.Minute)
	f.obs(direct, selfID, "tx", `["E5","A1"]`, own95RP(own95E, ""), 31*time.Minute)
	// A relayed flood whose own hop is the shared 1-byte prefix a1.
	amb := f.tx(PayloadGRP_TXT, RouteFlood, own95Grp(own95S), 40*time.Minute)
	f.obs(amb, own95Far, "rx", `["C3","E5"]`, own95RP(own95X, own95E), 40*time.Minute)
	f.obs(amb, selfID, "tx", `["C3","A1"]`, own95RP(own95X, ""), 40*time.Minute)
	// A reception labelled rx whose last hop is R's prefix: not R's report.
	rx := f.tx(PayloadGRP_TXT, RouteFlood, own95Grp(own95S), 50*time.Minute)
	f.obs(rx, own95Far, "rx", `["C3D4","E5E6"]`, own95RP(own95X, own95E), 50*time.Minute)
	f.obs(rx, selfID, "rx", `["A1B2"]`, own95RP(""), 50*time.Minute)
	// The positive control: the same flood with R's unique 2-byte hash.
	ok := f.tx(PayloadGRP_TXT, RouteFlood, own95Grp(own95S), 60*time.Minute)
	f.obs(ok, own95Far, "rx", `["C3D4","E5E6"]`, own95RP(own95X, own95E), 60*time.Minute)
	f.obs(ok, selfID, "tx", `["C3D4","A1B2"]`, own95RP(own95X, ""), 60*time.Minute)
	s := f.load()

	node, bulk := own95Both(s, own95R)
	want := f.now.Add(-60 * time.Minute).Format(time.RFC3339)
	if node.RelayCount24h != 1 || bulk.RelayCount24h != 1 || node.LastRelayed != want || bulk.LastRelayed != want {
		t.Fatalf("R: node page %d at %q, list %d at %q; want only the unique-hash relay (1 at %q)",
			node.RelayCount24h, node.LastRelayed, bulk.RelayCount24h, bulk.LastRelayed, want)
	}
	if node.EstAirtimePct24h != bulk.EstAirtimePct24h {
		t.Fatalf("R airtime: node page %v, list %v", node.EstAirtimePct24h, bulk.EstAirtimePct24h)
	}
	// The airtime is the one relayed packet's: R's own advert and packets
	// are not relay airtime.
	one := airtimePct(own95ToA(s, 40), 24*time.Hour)
	if node.EstAirtimePct24h != one {
		t.Fatalf("R airtime %v, want one packet's %v", node.EstAirtimePct24h, one)
	}
	twinNode, twinBulk := own95Both(s, own95Twin)
	if twinNode.RelayCount24h != 0 || twinBulk.RelayCount24h != 0 || twinNode.LastRelayed != "" || twinBulk.LastRelayed != "" {
		t.Fatalf("twin credited: node page %+v, list %+v", twinNode, twinBulk)
	}
}

// own95ToA is one bytes-long packet's time-on-air at the store's preset.
func own95ToA(s *PacketStore, bytes int) time.Duration {
	toa := &relayToA{preset: s.resolveLoRaPreset()}
	return toa.of(bytes)
}

// The node page (per-node pass) and the node list (bulk pass) must agree
// on every node of a mixed store: display-path hops, own reports, resolved
// hops, raw-only hops, ambiguous prefixes, hidden and blacklisted relays
// that report themselves, and keys named twice in one packet. Checked on the
// store's two passes and on the two endpoints.
func TestRelayOwnTxReportListDetailParity1895(t *testing.T) {
	f := newOwn95Fixture(t,
		[3]string{own95R, "Self Reporter", "repeater"}, [3]string{own95X, "X", "repeater"},
		[3]string{own95E, "E", "repeater"}, [3]string{own95F, "F", "repeater"},
		[3]string{own95B1, "B1", "repeater"}, [3]string{own95B2, "B2", "repeater"},
		[3]string{own95Hid, "🚫Hidden", "repeater"}, [3]string{own95BL, "Blacklisted", "repeater"},
		[3]string{own95S, "Sender", "companion"})
	f.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	f.cfg.SetNodeBlacklist([]string{own95BL})
	hid, bl, r := strings.ToUpper(own95Hid), strings.ToUpper(own95BL), strings.ToUpper(own95R)
	for i := 0; i < 30; i++ {
		ago := time.Duration(i)*47*time.Minute + 3*time.Minute // spans 24 h and beyond
		id := f.tx(PayloadGRP_TXT, RouteFlood, own95Grp(own95S), ago)
		switch i % 6 {
		case 0: // R only in its own report
			f.obs(id, own95Far, "rx", `["C3","E5","F6"]`, own95RP(own95X, own95E, own95F), ago)
			f.obs(id, r, "tx", `["C3","A1"]`, own95RP(own95X, ""), ago)
		case 1: // R in the display path and in its own report: once
			f.obs(id, own95Far, "rx", `["A1","E5","F6"]`, own95RP(own95R, own95E, own95F), ago)
			f.obs(id, r, "tx", `["A1"]`, "", ago)
		case 2: // ambiguous b7 and unique b7b1; the hidden node reports itself
			f.obs(id, own95Far, "rx", `["B7","C3"]`, own95RP("", own95X), ago)
			f.obs(id, "obs-two", "rx", `["B7B1"]`, "", ago)
			f.obs(id, hid, "tx", `["C3","D8"]`, own95RP(own95X, ""), ago)
		case 3: // the blacklisted node reports itself; E twice in one path
			f.obs(id, own95Far, "rx", `["E5","F6","E5"]`, own95RP(own95E, own95F, ""), ago)
			f.obs(id, bl, "tx", `["E5","9A"]`, own95RP(own95E, ""), ago)
		case 4: // raw-only (no resolved path) non-display hop
			f.obs(id, own95Far, "rx", `["F6","C3","E5"]`, own95RP(own95F, own95X, own95E), ago)
			f.obs(id, "obs-two", "rx", `["A1"]`, "", ago)
		case 5: // direct route: no relay evidence
			f.obs(id, own95Far, "rx", `["E5"]`, own95RP(own95E), ago)
			f.obs(id, r, "tx", `[]`, "", ago)
		}
	}
	s := f.load()
	bulk := s.computeRepeaterRelayInfoMap(24)
	all := []string{own95R, own95X, own95E, own95F, own95B1, own95B2, own95Hid, own95BL, own95S}
	credited := 0
	for _, k := range all {
		node := s.GetRepeaterRelayInfo(k, 24)
		b := bulk[k]
		b.WindowHours = node.WindowHours
		if !reflect.DeepEqual(node, b) {
			t.Errorf("%s: node page %+v\nlist %+v", k[:4], node, b)
		}
		if node.RelayCount24h > 0 {
			credited++
		}
	}
	if credited < 6 {
		t.Fatalf("only %d nodes credited: the store proves little", credited)
	}
	if got := bulk[own95B2].RelayCount24h; got != 0 {
		t.Errorf("B2 credited %d times through the ambiguous b7", got)
	}
	for _, k := range []string{own95R, own95Hid, own95BL} {
		if bulk[k].RelayCount24h == 0 {
			t.Errorf("%s: its own reports are not counted", k[:4])
		}
	}

	// The endpoints: /api/nodes (bulk) against /api/nodes/{pk} (per node).
	srv := NewServer(f.db, f.cfg, NewHub())
	srv.store = s
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	get := func(path string) map[string]interface{} {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		var out map[string]interface{}
		if w.Code == 200 {
			if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
				t.Fatalf("%s: %v", path, err)
			}
		}
		return out
	}
	list := get("/api/nodes?limit=500")
	rows, _ := list["nodes"].([]interface{})
	listed := map[string]map[string]interface{}{}
	for _, row := range rows {
		n := row.(map[string]interface{})
		listed[n["public_key"].(string)] = n
	}
	fields := []string{"relay_count_1h", "relay_count_24h", "unscoped_relay_count_24h", "est_airtime_pct_24h", "est_airtime_peak_pct", "last_relayed", "relay_active", "transported_scopes"}
	for _, k := range all {
		detail := get("/api/nodes/" + k)
		row, inList := listed[k]
		if k == own95Hid || k == own95BL {
			if inList || detail != nil {
				t.Errorf("%s: hidden node listed (%v) or served (%v)", k[:4], inList, detail != nil)
			}
			continue
		}
		if !inList || detail == nil {
			t.Fatalf("%s: listed %v, served %v", k[:4], inList, detail != nil)
		}
		dn, _ := detail["node"].(map[string]interface{})
		if dn == nil {
			dn = detail
		}
		for _, field := range fields {
			if !reflect.DeepEqual(row[field], dn[field]) {
				t.Errorf("%s %s: list %v, node page %v", k[:4], field, row[field], dn[field])
			}
		}
	}
	if listed[own95R]["relay_count_24h"] == float64(0) {
		t.Errorf("R's relay_count_24h is 0 on /api/nodes")
	}
}

// The same relays ingested live: the store is up before the rows arrive,
// and R's own report comes in as a later observation of its transmission.
func TestRelayOwnTxReportCountsRelayLive1895(t *testing.T) {
	f := newOwn95Fixture(t,
		[3]string{own95R, "Self Reporter", "repeater"}, [3]string{own95X, "X", "repeater"},
		[3]string{own95E, "E", "repeater"}, [3]string{own95F, "F", "repeater"},
		[3]string{own95S, "Sender", "companion"})
	s := f.load()
	lastTx, lastObs := 0, 0
	for i := 0; i < 5; i++ {
		ago := time.Duration(i+1) * 37 * time.Minute
		id := f.tx(PayloadGRP_TXT, RouteFlood, own95Grp(own95S), ago)
		f.obs(id, own95Far, "rx", `["C3","E5","F6"]`, own95RP(own95X, own95E, own95F), ago)
		if _, m := s.IngestNewFromDB(lastTx, 100); m > lastTx {
			lastTx = m
		}
		_, lastObs = s.IngestNewObservations(lastObs, 500)
		f.obs(id, strings.ToUpper(own95R), "tx", `["C3","A1"]`, own95RP(own95X, ""), ago-time.Second)
		_, lastObs = s.IngestNewObservations(lastObs, 500)
	}
	node, bulk := own95Both(s, own95R)
	if node.RelayCount24h != 5 || bulk.RelayCount24h != 5 {
		t.Fatalf("relay_count_24h after live ingest: node page %d, list %d; want 5", node.RelayCount24h, bulk.RelayCount24h)
	}
	if x, _ := own95Both(s, own95X); x.RelayCount24h != 5 {
		t.Fatalf("X: %d, want 5", x.RelayCount24h)
	}
}
