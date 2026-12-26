package main

// #1002 M1 — the Areas (DAGI) overview: GET /api/analytics/dagi-area and the
// one-pass aggregate behind it (dagi_area_stats.go).

import (
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

func pk1002(n int) string { return fmt.Sprintf("%064x", 0xabcd0000+n) } // letters, so upper case differs

// The seeded nodes. Positions are checked against the lookup in
// TestDagiAreaSeedPlaces, so a failure below is about the aggregate.
type node1002 struct {
	n        int
	name     string
	role     string
	lat, lon interface{}
	lastSeen time.Duration // before now
	first    time.Duration // first_seen before now
}

const (
	n1002AarC     = 1  // repeater, 0751 / 8000, observer (upper-case ID in observations)
	n1002AarN     = 2  // repeater, 0751 / 8200, observer
	n1002AarComp  = 3  // companion, 0751, new (2 days)
	n1002AarRoom  = 4  // room, 0751, first seen 2 days ago but returning (inactive_nodes)
	n1002AarStale = 5  // repeater, 0751, degraded (30 h)
	n1002AarDead  = 6  // repeater, 0751, silent (100 h); its observer report credits it active
	n1002KbhK     = 7  // repeater, 0101, postnummer group 1050
	n1002FrbC     = 8  // sensor, 0147, postnummer group 1800
	n1002Sea      = 9  // positioned at sea: no kommune and no postnummer (#1032 clips postnumre to land), outside Denmark
	n1002HvSande  = 10 // repeater, 0760 / 6960
	n1002NoGPS    = 11 // unpositioned
	n1002Abroad   = 12 // Flensburg
	n1002Black    = 13 // blacklisted, 0751, observer + relay
	n1002Prefix   = 14 // hidden name prefix, 0751, observer + relay
	n1002ObsBlack = 15 // observer-blacklisted, 0751: counts as a node, attributes no traffic
	n1002ObsName  = 16 // visible node whose observer name is hidden, 0147: its observations attribute nothing
	n1002Chr      = 17 // Christiansø, 0411
	n1002BlackNo  = 18 // blacklisted, no position: not in the unpositioned count
	n1002BlackDE  = 19 // blacklisted, Flensburg: not in the outside-Denmark count
	n1002PrefSea  = 20 // hidden name prefix, at sea: not in the outside-Denmark count
)

var seed1002 = []node1002{
	{n1002AarC, "Aarhus C", "repeater", 56.1567, 10.2108, time.Minute, 400 * 24 * time.Hour},
	{n1002AarN, "Aarhus N", "repeater", 56.1800, 10.2000, time.Minute, 400 * 24 * time.Hour},
	{n1002AarComp, "Aarhus phone", "companion", 56.1600, 10.2000, 10 * time.Minute, 2 * 24 * time.Hour},
	{n1002AarRoom, "Aarhus room", "room", 56.1590, 10.2050, 10 * time.Minute, 2 * 24 * time.Hour},
	{n1002AarStale, "Aarhus stale", "repeater", 56.1550, 10.1950, 30 * time.Hour, 400 * 24 * time.Hour},
	{n1002AarDead, "Aarhus quiet", "repeater", 56.1580, 10.1990, 100 * time.Hour, 400 * 24 * time.Hour},
	{n1002KbhK, "Kbh K", "repeater", 55.6804, 12.5857, time.Minute, 400 * 24 * time.Hour},
	{n1002FrbC, "Frederiksberg C", "sensor", 55.68003, 12.54256, time.Minute, 400 * 24 * time.Hour},
	{n1002Sea, "Off Hvide Sande", "repeater", 56.0, 7.0, time.Minute, 400 * 24 * time.Hour},
	{n1002HvSande, "Hvide Sande", "repeater", 56.0045, 8.1294, time.Minute, 400 * 24 * time.Hour},
	{n1002NoGPS, "No GPS", "repeater", nil, nil, time.Minute, 400 * 24 * time.Hour},
	{n1002Abroad, "Flensburg", "repeater", 54.7833, 9.4333, time.Minute, 400 * 24 * time.Hour},
	{n1002Black, "Black", "repeater", 56.1570, 10.2100, time.Minute, 2 * 24 * time.Hour},
	{n1002Prefix, "zzHidden Aarhus", "repeater", 56.1575, 10.2110, time.Minute, 2 * 24 * time.Hour},
	{n1002ObsBlack, "Obs blacklisted", "repeater", 56.1565, 10.2090, time.Minute, 400 * 24 * time.Hour},
	{n1002ObsName, "Frb observer", "repeater", 55.6790, 12.5400, time.Minute, 400 * 24 * time.Hour},
	{n1002Chr, "Christiansø", "repeater", 55.3205, 15.1870, time.Minute, 400 * 24 * time.Hour},
	{n1002BlackNo, "Black no GPS", "repeater", nil, nil, time.Minute, 400 * 24 * time.Hour},
	{n1002BlackDE, "Black Flensburg", "repeater", 54.7840, 9.4340, time.Minute, 400 * 24 * time.Hour},
	{n1002PrefSea, "zzHidden sea", "repeater", 56.0010, 7.0010, time.Minute, 400 * 24 * time.Hour},
}

func cfg1002() *Config {
	return &Config{
		NodeBlacklist:      []string{pk1002(n1002Black), pk1002(n1002BlackNo), pk1002(n1002BlackDE)},
		HiddenNamePrefixes: []string{"zzHidden"},
		ObserverBlacklist:  []string{pk1002(n1002ObsBlack)},
	}
}

// world1002 is a store over the seeded nodes; transmissions are added with
// addTx1002.
type world1002 struct {
	t      *testing.T
	srv    *Server
	store  *PacketStore
	router *mux.Router
	now    time.Time
	nextID int
}

// seed hooks run on the database after the fixture rows, before the store
// loads (#1034: extra nodes and observers for one test).
func newWorld1002(t *testing.T, cfg *Config, seed ...func(t *testing.T, db *DB, now time.Time)) *world1002 {
	t.Helper()
	now := time.Now().UTC().Truncate(time.Second)
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	mustExec(t, db, `CREATE TABLE IF NOT EXISTS inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, last_seen TEXT)`)
	for _, n := range seed1002 {
		mustExec(t, db, `INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			pk1002(n.n), n.name, n.role, n.lat, n.lon, now.Add(-n.lastSeen).Format(time.RFC3339), now.Add(-n.first).Format(time.RFC3339))
	}
	mustExec(t, db, `INSERT INTO inactive_nodes (public_key, name, last_seen) VALUES (?, 'Aarhus room', '2025-01-01T00:00:00Z')`, pk1002(n1002AarRoom))
	// The quiet repeater is also an observer that reported a minute ago:
	// observer credit lifts it to active (classifyNodeHealth).
	mustExec(t, db, `INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, 'Aarhus quiet', 'AAR', ?, '2026-01-01T00:00:00Z')`,
		strings.ToUpper(pk1002(n1002AarDead)), now.Add(-time.Minute).Format(time.RFC3339))
	for _, f := range seed {
		f(t, db, now)
	}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	store.config = cfg
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes not ready")
	}
	store.oldestLoaded = ""
	store.dagiAreaNow = func() time.Time { return now } // the window's edges are exact
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return &world1002{t: t, srv: srv, store: store, router: router, now: now, nextID: 1}
}

// obs1002 is one observation: the observer node and its observer name.
type obs1002 struct {
	node int
	name string
}

// addTx adds a transmission at now-ago, heard by observers, with path hops
// and resolved relays (seed node numbers).
func (w *world1002) addTx(ago time.Duration, hops int, observers []obs1002, relays ...int) {
	w.t.Helper()
	id := w.nextID
	w.nextID++
	ts := w.now.Add(-ago).Format(time.RFC3339)
	path := make([]string, hops)
	for i := range path {
		path[i] = fmt.Sprintf("%02x", i+1)
	}
	pj, _ := json.Marshal(path)
	tx := &StoreTx{ID: id, Hash: fmt.Sprintf("%016x", id), FirstSeen: ts, LatestSeen: ts, PathJSON: string(pj)}
	for i, o := range observers {
		oid := pk1002(o.node)
		if o.node == n1002AarC {
			oid = strings.ToUpper(oid) // observer IDs arrive in any case
		}
		tx.Observations = append(tx.Observations, &StoreObs{ID: id*10 + i, TransmissionID: id, ObserverID: oid, ObserverName: o.name, Timestamp: ts})
	}
	var hashes []uint64
	for _, r := range relays {
		hashes = append(hashes, resolvedPubkeyHash(pk1002(r)))
	}
	s := w.store
	s.mu.Lock()
	// Keep s.packets sorted by FirstSeen, as the store does.
	i := len(s.packets)
	for i > 0 && s.packets[i-1].FirstSeen > ts {
		i--
	}
	s.packets = append(s.packets, nil)
	copy(s.packets[i+1:], s.packets[i:])
	s.packets[i] = tx
	s.byTxID[id] = tx
	if len(hashes) > 0 {
		s.resolvedPubkeyReverse[id] = hashes
	}
	s.mu.Unlock()
}

func (w *world1002) get(path string) *httptest.ResponseRecorder {
	return dagiGet(w.t, w.router, path)
}

func (w *world1002) overview(q string) DagiAreaOverviewResponse {
	w.t.Helper()
	var resp DagiAreaOverviewResponse
	dagiGetJSON(w.t, w.router, "/api/analytics/dagi-area?"+q, &resp)
	return resp
}

func obsNamed(n int) obs1002 { return obs1002{node: n, name: fmt.Sprintf("obs %d", n)} }

func TestDagiAreaSeedPlaces(t *testing.T) {
	idx := dagiTestIndex(t)
	want := map[int][2]string{ // node → kommune, postnummer ("" none)
		n1002AarC: {"0751", "8000"}, n1002AarN: {"0751", "8200"}, n1002KbhK: {"0101", ""}, n1002FrbC: {"0147", ""},
		n1002Sea: {"", ""}, n1002HvSande: {"0760", "6960"}, n1002Abroad: {"", ""}, n1002Chr: {"0411", ""},
		n1002ObsName: {"0147", ""},
	}
	for _, n := range seed1002 {
		w, ok := want[n.n]
		if !ok {
			continue
		}
		p := idx.place(idx.locate(n.lat.(float64), n.lon.(float64)))
		got := [2]string{}
		if p.Kommune != nil {
			got[0] = p.Kommune.Code
		}
		if p.Postnummer != nil && w[1] != "" {
			got[1] = p.Postnummer.Code
		}
		if got != w {
			t.Errorf("%s: kommune/postnummer %v, want %v", n.name, got, w)
		}
	}
	// The positions at sea and abroad are in no area of any layer.
	for _, n := range []int{n1002Sea, n1002PrefSea, n1002Abroad, n1002BlackDE} {
		sn := seed1002[n-1]
		p := idx.place(idx.locate(sn.lat.(float64), sn.lon.(float64)))
		if p.Kommune != nil || p.Postnummer != nil {
			t.Errorf("%s: kommune %v postnummer %v, want none", sn.name, p.Kommune, p.Postnummer)
		}
	}
}

// Nodes by role and by health, in every layer, from node positions.
func TestDagiAreaNodeCounts(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	ov := w.overview("kommune=0751")
	r := ov.Row
	// Aarhus: C, N, phone, room, stale, quiet, obs-blacklisted. Black and
	// zzHidden are left out.
	if r.Nodes != 7 || r.Repeaters != 5 || r.Companions != 1 || r.Rooms != 1 || r.Sensors != 0 || r.OtherRoles != 0 {
		t.Errorf("Aarhus roles: %+v", r)
	}
	if r.Active != 6 || r.Degraded != 1 || r.Silent != 0 {
		t.Errorf("Aarhus health active/degraded/silent = %d/%d/%d, want 6/1/0 (observer credit lifts the quiet one)", r.Active, r.Degraded, r.Silent)
	}
	if ov.Layer != "kommune" || ov.Param != "kommune" || r.Code != "0751" || r.Name != "Aarhus" {
		t.Errorf("identity: %s %s %s %s", ov.Layer, ov.Param, r.Code, r.Name)
	}
	if ov.Region == nil || ov.Region.Code != "1082" {
		t.Errorf("Aarhus region %+v, want 1082", ov.Region)
	}
	// Density counts the active repeaters only (owner, 2026-12-02): Aarhus
	// stale is degraded, so 4 of the 5; the row keeps the 5.
	if r.ActiveRepeaters != 4 {
		t.Errorf("Aarhus active repeaters %d, want 4 (stale is degraded)", r.ActiveRepeaters)
	}
	if r.AreaKm2 < 400 || r.AreaKm2 > 550 || r.RepeatersPer100Km2 == nil || math.Abs(*r.RepeatersPer100Km2-4/(r.AreaKm2/100)) > 1e-9 {
		t.Errorf("Aarhus area %v km², density %v, want 4 active / area", r.AreaKm2, r.RepeatersPer100Km2)
	}
	// A postnummer has counts and no density, the overview too.
	if p := w.overview("postnr=8200").Row; p.Repeaters != 1 || p.ActiveRepeaters != 1 || p.RepeatersPer100Km2 != nil || p.ObserversPer100Km2 != nil {
		t.Errorf("8200 %+v, want 1 repeater, 1 active, no density", p)
	}
	// Midtjylland: Aarhus 7 and Hvide Sande (Ringkøbing-Skjern); the node at
	// sea is in no kommune and so in no region.
	if got := w.overview("dkregion=1082").Row.Nodes; got != 8 {
		t.Errorf("Region Midtjylland nodes %d, want 8", got)
	}
	if got := w.overview("postnr=8000").Row.Nodes; got < 1 {
		t.Errorf("8000 nodes %d", got)
	}
	if got := w.overview("postnr=8200").Row.Nodes; got != 1 {
		t.Errorf("8200 nodes %d, want 1 (Aarhus N)", got)
	}
	// Sensors and rooms land in their own columns.
	if f := w.overview("kommune=0147").Row; f.Sensors != 1 || f.Nodes != 2 {
		t.Errorf("Frederiksberg %+v", f)
	}
}

// A street-postcode member selects its group and counts there; the sea node
// is in no postnummer (#1032); Christiansø counts in its region and landsdel and
// has no density.
func TestDagiAreaSemantics(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	g := w.overview("postnr=1051") // a member of the 1050 group
	if g.Row.Code != "1050" || !g.Row.Group || g.Row.Nodes != 1 {
		t.Errorf("1050 group via 1051: %+v", g.Row)
	}
	if got := w.overview("postnr=6960").Row.Nodes; got != 1 {
		t.Errorf("6960 nodes %d, want 1 (Hvide Sande): the node at sea is in no postnummer", got)
	}
	chr := w.overview("kommune=0411").Row
	if !chr.OutsideKommune || chr.Nodes != 1 || chr.RepeatersPer100Km2 != nil {
		t.Errorf("Christiansø %+v", chr)
	}
	if got := w.overview("dkregion=1084").Row.Nodes; got != 4 { // Kbh K, Frb C, Frb observer, Christiansø
		t.Errorf("Hovedstaden nodes %d, want 4", got)
	}
	tot := g.Totals
	// Visible: every seed node but Black, zzHidden, Black no GPS, Black
	// Flensburg and zzHidden sea. Outside Denmark: the visible sea node and
	// Flensburg only; the blacklisted node in Flensburg and the hidden-prefix
	// one at sea are left out (rules 1 and 5).
	if tot.Nodes != len(seed1002)-5 || tot.Unpositioned != 1 || tot.OutsideDenmark != 2 {
		t.Errorf("totals %+v, want nodes %d, unpositioned 1, outside 2", tot, len(seed1002)-5)
	}
}

func TestDagiAreaNewNodes(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	// The phone is new; the room was first seen 2 days ago but has an
	// inactive_nodes row (a returning key); Black and zzHidden are hidden.
	if got := w.overview("kommune=0751").Row.New7d; got != 1 {
		t.Errorf("Aarhus new7d %d, want 1", got)
	}
}

// Traffic: heard once per area however many of its observers heard it,
// relayed by resolved relay hops, average hops of each, hour buckets.
func TestDagiAreaTraffic(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	both := []obs1002{obsNamed(n1002AarC), obsNamed(n1002AarN)}
	w.addTx(23*time.Hour+59*time.Minute, 2, both, n1002AarC) // hour 0
	w.addTx(30*time.Minute, 4, both, n1002AarC, n1002AarN)   // hour 23
	w.addTx(0, 0, []obs1002{obsNamed(n1002AarN)}, n1002AarN) // now: hour 23, no path
	w.addTx(25*time.Hour, 3, both, n1002AarC)                // before the window
	// One second before the window: the binary search starts a second
	// early (a fractional FirstSeen sorts before the bound), so the parsed
	// time must leave it out.
	w.addTx(dagiAreaWindow+time.Second, 3, both, n1002AarC)
	w.addTx(time.Hour+30*time.Minute, 6, []obs1002{obsNamed(n1002KbhK)}, n1002AarN)
	w.passRelays()
	ov := w.overview("kommune=0751")
	r := ov.Row
	if r.Heard != 3 || r.Relayed != 4 {
		t.Errorf("Aarhus heard %d relayed %d, want 3 and 4", r.Heard, r.Relayed)
	}
	if r.Observers != 2 {
		t.Errorf("Aarhus observers %d, want 2 (the upper-case ID matches its node)", r.Observers)
	}
	if ov.HeardPerHour[0] != 1 || ov.HeardPerHour[23] != 2 || ov.HeardPerHour[22] != 0 {
		t.Errorf("heard per hour %v", ov.HeardPerHour)
	}
	if ov.RelayedPerHour[0] != 1 || ov.RelayedPerHour[23] != 2 || ov.RelayedPerHour[22] != 1 {
		t.Errorf("relayed per hour %v", ov.RelayedPerHour)
	}
	if r.AvgHopsHeard == nil || *r.AvgHopsHeard != 3 { // (2+4)/2: the path-less one is left out
		t.Errorf("avg hops heard %v, want 3", r.AvgHopsHeard)
	}
	if r.AvgHopsRelayed == nil || math.Abs(*r.AvgHopsRelayed-4) > 1e-9 { // (2+4+6)/3: the path-less one is left out
		t.Errorf("avg hops relayed %v, want 4", r.AvgHopsRelayed)
	}
	if got := w.overview("postnr=8000").Row.Heard; got != 2 { // only Aarhus C's observations
		t.Errorf("8000 heard %d, want 2", got)
	}
	if got := w.overview("dkregion=1082").Row.Heard; got != 3 {
		t.Errorf("Midtjylland heard %d, want 3 (deduped per area)", got)
	}
	kbh := w.overview("kommune=0101").Row
	if kbh.Heard != 1 || kbh.Relayed != 0 || kbh.Observers != 1 {
		t.Errorf("København %+v", kbh)
	}
	// Busiest: Aarhus N relayed 3 (30 min, now and the København one), C 2.
	b := ov.BusiestRepeaters
	if len(b) != 2 || b[0].Name != "Aarhus N" || b[0].Relayed != 3 || b[1].Name != "Aarhus C" || b[1].Relayed != 2 {
		t.Errorf("busiest %+v", b)
	}
	if ov.PartialWindow || math.Abs(ov.CoveredHours-24) > 1e-9 {
		t.Errorf("partial %v covered %v", ov.PartialWindow, ov.CoveredHours)
	}
}

func TestDagiAreaPartialWindow(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	w.store.oldestLoaded = w.now.Add(-6 * time.Hour).Format(time.RFC3339)
	ov := w.overview("kommune=0751")
	if !ov.PartialWindow || math.Abs(ov.CoveredHours-6) > 0.01 || ov.WindowFrom != w.store.oldestLoaded {
		t.Errorf("partial %v covered %v from %s", ov.PartialWindow, ov.CoveredHours, ov.WindowFrom)
	}
}

// Only five repeaters, most relayed first; companions are never listed.
func TestDagiAreaBusiestTopFive(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for i, n := range []int{n1002AarC, n1002AarN, n1002AarStale, n1002AarDead, n1002ObsBlack, n1002AarComp} {
		for k := 0; k <= i; k++ {
			w.addTx(time.Duration(k+1)*time.Minute, 1, nil, n)
		}
	}
	w.passRelays()
	b := w.overview("kommune=0751").BusiestRepeaters
	names := []string{}
	for _, r := range b {
		names = append(names, fmt.Sprintf("%s:%d", r.Name, r.Relayed))
	}
	// The obs-blacklisted node relayed 5 but is a hidden relay; the
	// companion relayed 6 but is no repeater.
	if got := strings.Join(names, ","); got != "Aarhus quiet:4,Aarhus stale:3,Aarhus N:2,Aarhus C:1" {
		t.Errorf("busiest %s", got)
	}
	// Six repeaters with traffic: the top five only.
	w2 := newWorld1002(t, &Config{})
	for i, n := range []int{n1002AarC, n1002AarN, n1002AarStale, n1002AarDead, n1002ObsBlack, n1002Black, n1002Prefix} {
		for k := 0; k <= i; k++ {
			w2.addTx(time.Duration(k+1)*time.Minute, 1, nil, n)
		}
	}
	w2.passRelays()
	if b := w2.overview("kommune=0751").BusiestRepeaters; len(b) != 5 || b[0].Name != "zzHidden Aarhus" || b[4].Name != "Aarhus stale" {
		t.Errorf("top five %+v", b)
	}
}

// Equal relay counts rank by name, then by key (dagiRepeaterLess).
func TestDagiAreaBusiestTieBreak(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for _, n := range []int{n1002AarStale, n1002AarN, n1002AarC} {
		w.addTx(time.Minute, 1, nil, n)
		w.addTx(2*time.Minute, 1, nil, n)
	}
	w.passRelays()
	names := []string{}
	for _, r := range w.overview("kommune=0751").BusiestRepeaters {
		names = append(names, r.Name)
	}
	if got := strings.Join(names, ","); got != "Aarhus C,Aarhus N,Aarhus stale" {
		t.Errorf("tie by name: %s", got)
	}
	a := DagiAreaRepeater{Name: "Same", PublicKey: "aa", Relayed: 2}
	b := DagiAreaRepeater{Name: "Same", PublicKey: "bb", Relayed: 2}
	if !dagiRepeaterLess(a, b) || dagiRepeaterLess(b, a) {
		t.Error("tie by name and count: the lower key ranks first")
	}
}

// Rules 1-3 of research §7.2: hidden identities are in no count and no
// list, and their observations and relay hops attribute nothing.
func TestDagiAreaHiddenIdentities(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	// Heard only by hidden observers in Aarhus: not Aarhus traffic.
	w.addTx(time.Hour, 2, []obs1002{obsNamed(n1002Black), obsNamed(n1002Prefix), obsNamed(n1002ObsBlack)}, n1002Black, n1002Prefix, n1002ObsBlack)
	// A visible Frederiksberg node whose observer name is hidden.
	w.addTx(time.Hour, 2, []obs1002{{node: n1002ObsName, name: "zzHidden observer"}})
	w.passRelays()
	r := w.overview("kommune=0751").Row
	if r.Heard != 0 || r.Relayed != 0 || r.Observers != 0 {
		t.Errorf("Aarhus heard %d relayed %d observers %d, want 0: only hidden identities", r.Heard, r.Relayed, r.Observers)
	}
	if b := w.overview("kommune=0751").BusiestRepeaters; len(b) != 0 {
		t.Errorf("busiest %+v, want none", b)
	}
	if f := w.overview("kommune=0147").Row; f.Heard != 0 || f.Observers != 0 || f.Nodes != 2 {
		t.Errorf("Frederiksberg %+v: the observer's hidden name attributes nothing, the node still counts", f)
	}
	// With nothing hidden, the same traffic counts.
	w2 := newWorld1002(t, &Config{})
	w2.addTx(time.Hour, 2, []obs1002{obsNamed(n1002Black)}, n1002Black)
	if r := w2.overview("kommune=0751").Row; r.Heard != 1 || r.Relayed != 1 || r.Observers != 1 || r.Nodes != 9 {
		t.Errorf("unhidden Aarhus %+v", r)
	}
}

// The privacy invariant: for every area of every layer, the area's node
// count is /api/nodes' total for the same DAGI param.
func TestDagiAreaNodesMatchNodeList(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	st := w.store.GetDagiAreaStats()
	checked, nonEmpty := 0, 0
	for si, sl := range st.table.slots {
		code := sl.key
		param := dagiParams[sl.layer]
		// A filtered /api/nodes total is the page it returns (handleNodes),
		// so ask for a page larger than any area here.
		var page struct {
			Total int               `json:"total"`
			Nodes []json.RawMessage `json:"nodes"`
		}
		dagiGetJSON(t, w.router, "/api/nodes?limit=500&"+param+"="+code, &page)
		row := st.row(int32(si))
		if page.Total != len(page.Nodes) || page.Total >= 500 {
			t.Fatalf("%s=%s: total %d for %d nodes", param, code, page.Total, len(page.Nodes))
		}
		if row.Nodes != page.Total {
			t.Errorf("%s=%s: area nodes %d, /api/nodes total %d", param, code, row.Nodes, page.Total)
		}
		checked++
		if row.Nodes > 0 {
			nonEmpty++
		}
	}
	if checked != 720 || nonEmpty < 15 {
		t.Errorf("checked %d areas, %d with nodes", checked, nonEmpty)
	}
}

// A blacklist or hidden-prefix change is never served from an older pass.
func TestDagiAreaGenerationRecompute(t *testing.T) {
	cfg := cfg1002()
	w := newWorld1002(t, cfg)
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	if w.store.recompDagiAreas == nil {
		t.Fatal("no dagi-areas recomputer with DAGI on")
	}
	if got := w.overview("kommune=0751").Row.Nodes; got != 7 {
		t.Fatalf("Aarhus nodes %d", got)
	}
	runs := w.store.recompDagiAreas.ComputeRuns()
	cfg.SetNodeBlacklist(append(append([]string{}, cfg.NodeBlacklist...), pk1002(n1002AarN)))
	if got := w.overview("kommune=0751").Row.Nodes; got != 6 {
		t.Errorf("after a blacklist change Aarhus nodes %d, want 6", got)
	}
	cfg.SetHiddenNamePrefixes([]string{"zzHidden", "Aarhus phone"})
	if got := w.overview("kommune=0751").Row.Nodes; got != 5 {
		t.Errorf("after a prefix change Aarhus nodes %d, want 5", got)
	}
	after := w.store.recompDagiAreas.ComputeRuns()
	w.overview("kommune=0751")
	if again := w.store.recompDagiAreas.ComputeRuns(); after-runs != 2 || again != after {
		t.Errorf("passes: %d for two changes, %d more for a repeat read", after-runs, again-after)
	}
}

// DAGI off: no recomputer, the endpoint is 404.
func TestDagiAreaOff(t *testing.T) {
	cfg := dagiOff()
	w := newWorld1002(t, cfg)
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	if w.store.recompDagiAreas != nil {
		t.Error("a dagi-areas recomputer with DAGI off")
	}
	if c := w.get("/api/analytics/dagi-area?kommune=0751").Code; c != 404 {
		t.Errorf("DAGI off: %d, want 404", c)
	}
}

func TestDagiAreaEndpointErrors(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for path, want := range map[string]string{
		"/api/analytics/dagi-area":                          "one DAGI area param is required",
		"/api/analytics/dagi-area?kommune=":                 "one DAGI area param is required",
		"/api/analytics/dagi-area?kommune=0751&postnr=8000": "one DAGI area param is required",
		"/api/analytics/dagi-area?kommune=9999":             "unknown kommune",
		"/api/analytics/dagi-area?postnr=0000":              "unknown postnr",
	} {
		rec := w.get(path)
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), want) {
			t.Errorf("%s: %d %s, want 400 %q", path, rec.Code, rec.Body.String(), want)
		}
	}
	// Region, area and window are ignored, not rejected.
	if rec := w.get("/api/analytics/dagi-area?kommune=0751&region=AAR&area=nope&window=1h"); rec.Code != 200 {
		t.Errorf("with region/area/window: %d %s", rec.Code, rec.Body.String())
	}
	// busiestRepeaters is a list even when empty; avgHops are null.
	body := w.get("/api/analytics/dagi-area?kommune=0860").Body.String()
	for _, s := range []string{`"busiestRepeaters":[]`, `"avgHopsHeard":null`, `"avgHopsRelayed":null`, `"credit":"`} {
		if !strings.Contains(body, s) {
			t.Errorf("empty area body lacks %s: %s", s, body)
		}
	}
}

/* ---------- perf (AGENTS.md rule 0) ---------- */

// perfWorld1002 is nodes across Denmark (60 % around 16 towns, 82.5 %
// repeaters, 9.5 % without a position, one in seven an observer) and txs
// transmissions over 24 h with 1-4 observers and 80 % of hops resolved,
// the research's synthetic shape (#1002 §5.1).
func perfWorld1002(tb testing.TB, nodes, txs int) *PacketStore {
	tb.Helper()
	towns := [][2]float64{{56.15, 10.2}, {55.68, 12.57}, {55.40, 10.39}, {57.05, 9.92}, {55.47, 8.45}, {55.71, 9.53}, {56.46, 10.04}, {55.86, 9.85},
		{56.36, 8.62}, {55.25, 9.49}, {56.04, 12.61}, {55.64, 12.08}, {55.33, 11.35}, {56.08, 8.25}, {57.46, 10.0}, {55.10, 14.70}}
	return perfWorldPlaced(tb, nodes, txs, func(r *rand.Rand) (float64, float64) {
		if r.Float64() < 0.6 {
			t := towns[r.Intn(len(towns))]
			return t[0] + r.NormFloat64()*0.05, t[1] + r.NormFloat64()*0.08
		}
		return 54.6 + r.Float64()*3.1, 8.1 + r.Float64()*4.5
	})
}

// perfWorldPlaced is perfWorld1002 with every positioned node placed by
// place (#1034: sparse and regional worlds).
func perfWorldPlaced(tb testing.TB, nodes, txs int, place func(r *rand.Rand) (float64, float64)) *PacketStore {
	tb.Helper()
	db := setupTestDB(tb)
	tb.Cleanup(func() { db.Close() })
	r := rand.New(rand.NewSource(1002))
	now := time.Now().UTC()
	tx, _ := db.conn.Begin()
	keys := make([]string, nodes)
	observers := []string{}
	for i := 0; i < nodes; i++ {
		keys[i] = fmt.Sprintf("%064x", 0xabc000000+i)
		var lat, lon interface{}
		switch {
		case i%20 < 2 && i%40 != 0: // 9.5 % or so without a position
		default:
			lat, lon = place(r)
		}
		role := "repeater"
		switch x := r.Float64(); {
		case x > 0.985:
			role = "sensor"
		case x > 0.94:
			role = "companion"
		case x > 0.825:
			role = "room"
		}
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			keys[i], "n"+keys[i][58:], role, lat, lon, now.Add(-time.Duration(r.Intn(96))*time.Hour).Format(time.RFC3339),
			now.Add(-time.Duration(r.Intn(400*24))*time.Hour).Format(time.RFC3339)); err != nil {
			tb.Fatal(err)
		}
		if i%7 == 0 {
			observers = append(observers, keys[i])
		}
	}
	tx.Commit()
	cfg := &Config{}
	store := NewPacketStore(db, nil)
	store.config = cfg
	for i := 0; i < txs; i++ {
		ts := now.Add(-dagiAreaWindow + time.Duration(i)*dagiAreaWindow/time.Duration(txs)).Format(time.RFC3339)
		hops := 1 + r.Intn(6)
		path := make([]string, hops)
		var hashes []uint64
		for h := range path {
			path[h] = "aa"
			if r.Float64() < 0.8 {
				hashes = append(hashes, resolvedPubkeyHash(keys[r.Intn(nodes)]))
			}
		}
		pj, _ := json.Marshal(path)
		t := &StoreTx{ID: i + 1, Hash: fmt.Sprintf("%016x", i+1), FirstSeen: ts, LatestSeen: ts, PathJSON: string(pj)}
		for o := 0; o < 1+r.Intn(4); o++ {
			t.Observations = append(t.Observations, &StoreObs{ID: (i+1)*10 + o, ObserverID: observers[r.Intn(len(observers))], Timestamp: ts})
		}
		txGetParsedPath(t)
		store.packets = append(store.packets, t)
		if len(hashes) > 0 {
			store.resolvedPubkeyReverse[t.ID] = hashes
		}
	}
	store.dagiAreaNow = func() time.Time { return now } // the window holds every transmission however slow the build
	store.dagiSnapshot()                                // the membership refresh is not part of the pass (it exists since #740 M2)
	return store
}

func benchmarkDagiAreaStats(b *testing.B, nodes, txs int) {
	store := perfWorld1002(b, nodes, txs)
	b.ReportAllocs()
	b.ResetTimer()
	var st *dagiAreaStats
	for i := 0; i < b.N; i++ {
		st = store.computeDagiAreaStats(store.dagiAreaClock())
	}
	b.ReportMetric(float64(st.lockHeld.Microseconds())/1000, "lock-ms")
	b.ReportMetric(float64(st.gapDistance.Microseconds())/1000, "gap-ms") // #1034
	b.ReportMetric(float64(st.distanceRows), "gap-pairs")
}

func BenchmarkDagiAreaStats2K5_70K(b *testing.B)  { benchmarkDagiAreaStats(b, 2500, 70000) }
func BenchmarkDagiAreaStats2K5_140K(b *testing.B) { benchmarkDagiAreaStats(b, 2500, 140000) }
func BenchmarkDagiAreaStats20K_560K(b *testing.B) { benchmarkDagiAreaStats(b, 20000, 560000) }

// TestDagiAreaStatsWithinBudget: one pass over every area at 2,500 nodes and
// 70K transmissions, best of five. Measured locally (arm64) ~25 ms; the
// budget catches an order-of-magnitude regression (a pass per area, a scan
// per observation), with room for -race.
func TestDagiAreaStatsWithinBudget(t *testing.T) {
	if testing.Short() {
		t.Skip("perf")
	}
	store := perfWorld1002(t, 2500, 70000)
	budget := 150 * time.Millisecond
	if raceBuild {
		budget *= 12
	}
	var best, lock time.Duration
	var st *dagiAreaStats
	for i := 0; i < 5; i++ {
		t0 := time.Now()
		st = store.computeDagiAreaStats(store.dagiAreaClock())
		if d := time.Since(t0); best == 0 || d < best {
			best, lock = d, st.lockHeld
		}
	}
	nonEmpty := 0
	for si := range st.rows {
		if st.rows[si].heard > 0 {
			nonEmpty++
		}
	}
	t.Logf("dagi-areas pass: %v (read lock %v) over %d transmissions, %d areas, %d heard something", best, lock, st.transmissions, len(st.rows), nonEmpty)
	if st.transmissions != 70000 || nonEmpty < 100 {
		t.Fatalf("the pass read %d transmissions, %d areas heard something", st.transmissions, nonEmpty)
	}
	if best > budget {
		t.Errorf("dagi-areas pass %v, budget %v", best, budget)
	}
}
