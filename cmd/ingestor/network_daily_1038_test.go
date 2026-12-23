package main

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/netgrowth"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dagi"
)

// #1038 M1: the daily network snapshot (network_daily.go).

// Positions with known DAGI places (internal/dagi's own test pins them).
var (
	ndAalborg = [2]float64{57.048, 9.919}  // kommune 0851, region 1081
	ndOdense  = [2]float64{55.396, 10.388} // kommune 0461, region 1083
	ndHamburg = [2]float64{53.551, 9.994}  // no DAGI place
	ndNoPos   = [2]float64{0, 0}           // the "no position" sentinel
	ndNow     = mustTime("2026-12-15T00:30:00Z")
)

func mustTime(s string) time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return t
}

// ndKey64 is a 64-hex pubkey starting with prefix (two hex chars a hop).
func ndKey64(prefix string) string {
	return prefix + strings.Repeat("0", 64-len(prefix))
}

type ndFixture struct {
	t   *testing.T
	s   *Store
	seq int
}

func newNDFixture(t *testing.T) *ndFixture {
	t.Helper()
	networkDailyPause = 0
	t.Cleanup(func() { networkDailyPause = 200 * time.Millisecond })
	return &ndFixture{t: t, s: newTestStore(t)}
}

func (f *ndFixture) exec(q string, args ...any) sql.Result {
	f.t.Helper()
	res, err := f.s.db.Exec(q, args...)
	if err != nil {
		f.t.Fatalf("%s: %v", q, err)
	}
	return res
}

// node adds a nodes row (table "nodes") or an inactive_nodes row.
func (f *ndFixture) node(table, pk, name, role string, pos [2]float64, firstSeen string, foreign bool) {
	f.t.Helper()
	var lat, lon any
	if pos != ndNoPos {
		lat, lon = pos[0], pos[1]
	}
	f.exec(`INSERT INTO `+table+` (public_key, name, role, lat, lon, last_seen, first_seen, foreign_advert) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		pk, name, role, lat, lon, firstSeen, firstSeen, foreign)
}

// observer adds an observers row and returns its rowid.
func (f *ndFixture) observer(id, name, firstSeen string) int64 {
	f.t.Helper()
	res := f.exec(`INSERT INTO observers (id, name, first_seen, last_seen) VALUES (?, ?, ?, ?)`, id, name, firstSeen, firstSeen)
	rowid, _ := res.LastInsertId()
	return rowid
}

// obs adds one transmission with one observation at at (RFC 3339).
// payloadType 4 with from is an own ADVERT; path is the hop list.
func (f *ndFixture) obs(at string, observer int64, routeType, payloadType int, from string, path ...string) {
	f.t.Helper()
	f.seq++
	pathJSON := "[]"
	if len(path) > 0 {
		pathJSON = `["` + strings.Join(path, `","`) + `"]`
	}
	var fromArg any
	if from != "" {
		fromArg = from
	}
	res := f.exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, from_pubkey) VALUES ('00', ?, ?, ?, ?, ?)`,
		fmt.Sprintf("h%06d", f.seq), at, routeType, payloadType, fromArg)
	txID, _ := res.LastInsertId()
	var obsArg any
	if observer > 0 {
		obsArg = observer
	}
	f.exec(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp) VALUES (?, ?, ?, ?)`,
		txID, obsArg, pathJSON, mustTime(at).Unix())
}

func (f *ndFixture) config(nodeBlacklist, observerBlacklist, hiddenPrefixes []string, packetDays int) networkDailyConfig {
	f.t.Helper()
	places, err := dagi.DefaultPlaces()
	if err != nil {
		f.t.Fatal(err)
	}
	return networkDailyConfig{
		vis:        ownertrend.NewVisibility(nodeBlacklist, observerBlacklist, hiddenPrefixes),
		packetDays: packetDays,
		places:     places,
	}
}

func (f *ndFixture) run(now time.Time, nc networkDailyConfig) DailyRunResult {
	f.t.Helper()
	res, err := f.s.RunNetworkDaily(context.Background(), now, nc)
	if err != nil {
		f.t.Fatalf("RunNetworkDaily: %v", err)
	}
	return res
}

// rows is network_daily as "day kind id role f" → "active/new".
func (f *ndFixture) rows() map[string]string {
	f.t.Helper()
	rs, err := f.s.db.Query(`SELECT day, scope_kind, scope_id, role, is_foreign, active, new_heard FROM network_daily`)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rs.Close()
	out := map[string]string{}
	for rs.Next() {
		var day, kind, id, role string
		var foreign, active, newHeard int
		if err := rs.Scan(&day, &kind, &id, &role, &foreign, &active, &newHeard); err != nil {
			f.t.Fatal(err)
		}
		out[fmt.Sprintf("%s %s %s %s %d", day, kind, id, role, foreign)] = fmt.Sprintf("%d/%d", active, newHeard)
	}
	return out
}

// days is network_daily_days as day → backfilled.
func (f *ndFixture) days() map[string]bool {
	f.t.Helper()
	rs, err := f.s.db.Query(`SELECT day, backfilled FROM network_daily_days`)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rs.Close()
	out := map[string]bool{}
	for rs.Next() {
		var day string
		var b bool
		if err := rs.Scan(&day, &b); err != nil {
			f.t.Fatal(err)
		}
		out[day] = b
	}
	return out
}

// wantRows compares the rows of one day (prefix "day ") with want, which
// lists "kind id role f" → "active/new".
func wantRows(t *testing.T, got map[string]string, day string, want map[string]string) {
	t.Helper()
	var diff []string
	for k, v := range want {
		if g := got[day+" "+k]; g != v {
			diff = append(diff, fmt.Sprintf("%s: got %q, want %q", k, g, v))
		}
	}
	for k, v := range got {
		if strings.HasPrefix(k, day+" ") {
			if _, ok := want[strings.TrimPrefix(k, day+" ")]; !ok {
				diff = append(diff, fmt.Sprintf("%s: unexpected row %q", strings.TrimPrefix(k, day+" "), v))
			}
		}
	}
	sort.Strings(diff)
	if len(diff) > 0 {
		t.Errorf("day %s:\n  %s", day, strings.Join(diff, "\n  "))
	}
}

// Snapshot counting, regions and areas: own adverts and unique flood relay
// hops count, ambiguous and direct-route hops do not, an observer counts
// by its reports and is placed by its node, and every node is counted in
// scope all, its region and its kommune.
func TestNetworkDailySnapshotCounts1038(t *testing.T) {
	f := newNDFixture(t)
	const D = "2026-12-14"
	r1, r2 := ndKey64("aa"), ndKey64("bb")
	amb1, amb2 := ndKey64("cc11"), ndKey64("cc22")
	direct := ndKey64("dd")
	c1, s1, room := ndKey64("e1"), ndKey64("e2"), ndKey64("e3")
	f.node("nodes", r1, "R1", "repeater", ndAalborg, "2026-01-01T00:00:00Z", false)
	f.node("nodes", r2, "R2", "repeater", ndOdense, "2026-01-01T00:00:00Z", false)
	f.node("nodes", amb1, "Amb1", "repeater", ndOdense, "2026-01-01T00:00:00Z", false)
	f.node("nodes", amb2, "Amb2", "repeater", ndOdense, "2026-01-01T00:00:00Z", false)
	f.node("nodes", direct, "Direct", "repeater", ndOdense, "2026-01-01T00:00:00Z", false)
	f.node("nodes", c1, "C1", "companion", ndAalborg, "2026-01-01T00:00:00Z", false)
	f.node("nodes", s1, "S1", "sensor", ndNoPos, "2026-01-01T00:00:00Z", false)
	f.node("nodes", room, "Room", "room_server", ndOdense, "2026-01-01T00:00:00Z", false)
	o1 := f.observer(strings.ToUpper(r1), "R1 observer", "2026-01-01T00:00:00Z")

	f.obs(D+"T08:00:00Z", o1, 1, 4, r1)               // R1's own advert
	f.obs(D+"T09:00:00Z", o1, 1, 4, c1)               // C1's own advert
	f.obs(D+"T10:00:00Z", o1, 1, 4, s1)               // S1's own advert, no position
	f.obs(D+"T11:00:00Z", o1, 1, 5, "", "bb")         // R2 as a unique flood hop
	f.obs(D+"T12:00:00Z", o1, 1, 5, "", "cc")         // ambiguous prefix: nobody
	f.obs(D+"T13:00:00Z", o1, 2, 5, "", "dd")         // direct route: hops still to come
	f.obs(D+"T14:00:00Z", o1, 1, 4, room, "bb", "e3") // room's own advert; its own hop
	f.obs(D+"T15:00:00Z", 0, 1, 2, "", "aa")          // R1 again, as a hop, no observer

	res := f.run(ndNow, f.config(nil, nil, nil, 0))
	if res.Days != 1 || res.Backfilled != 0 {
		t.Fatalf("result %+v, want 1 day, not backfilled", res)
	}
	wantRows(t, f.rows(), D, map[string]string{
		"all  repeater 0":         "2/0",
		"region 1081 repeater 0":  "1/0",
		"region 1083 repeater 0":  "1/0",
		"area 0851 repeater 0":    "1/0",
		"area 0461 repeater 0":    "1/0",
		"all  companion 0":        "1/0",
		"region 1081 companion 0": "1/0",
		"area 0851 companion 0":   "1/0",
		"all  sensor 0":           "1/0",
		"all  room 0":             "1/0",
		"region 1083 room 0":      "1/0",
		"area 0461 room 0":        "1/0",
		"all  observer 0":         "1/0",
		"region 1081 observer 0":  "1/0",
		"area 0851 observer 0":    "1/0",
	})
	if d := f.days(); len(d) != 1 || d[D] {
		t.Fatalf("days = %v, want only %s, not backfilled", d, D)
	}
}

// A day is the UTC calendar day: an observation at 23:59:59 belongs to it,
// one at 00:00:00 of the next day does not, and today is never written.
// first_seen follows the same boundaries.
func TestNetworkDailyUTCDayBoundaries1038(t *testing.T) {
	f := newNDFixture(t)
	a, b, c, d := ndKey64("a1"), ndKey64("a2"), ndKey64("a3"), ndKey64("a4")
	f.node("nodes", a, "A", "repeater", ndAalborg, "2026-12-13T23:59:59Z", false)
	f.node("nodes", b, "B", "repeater", ndAalborg, "2026-12-14T00:00:00Z", false)
	f.node("nodes", c, "C", "repeater", ndAalborg, "2026-12-14 23:59:59", false) // the other stored format
	f.node("nodes", d, "D", "repeater", ndAalborg, "2026-12-15T00:00:00Z", false)
	f.obs("2026-12-13T23:59:59Z", 0, 1, 4, a)
	f.obs("2026-12-14T00:00:00Z", 0, 1, 4, b)
	f.obs("2026-12-14T23:59:59Z", 0, 1, 4, c)
	f.obs("2026-12-15T00:00:00Z", 0, 1, 4, d)

	f.run(ndNow, f.config(nil, nil, nil, 0))
	got := f.rows()
	wantRows(t, got, "2026-12-13", map[string]string{
		"all  repeater 0": "1/1", "region 1081 repeater 0": "1/1", "area 0851 repeater 0": "1/1",
	})
	wantRows(t, got, "2026-12-14", map[string]string{
		"all  repeater 0": "2/2", "region 1081 repeater 0": "2/2", "area 0851 repeater 0": "2/2",
	})
	wantRows(t, got, "2026-12-15", map[string]string{})
	if days := f.days(); len(days) != 2 {
		t.Fatalf("days = %v, want 2026-12-13 and 2026-12-14", days)
	}

	// Just before midnight the 14th is still today.
	g := newNDFixture(t)
	g.node("nodes", b, "B", "repeater", ndAalborg, "2026-12-14T00:00:00Z", false)
	g.obs("2026-12-14T00:00:00Z", 0, 1, 4, b)
	if res := g.run(mustTime("2026-12-14T23:59:59Z"), g.config(nil, nil, nil, 0)); res.Days != 0 {
		t.Fatalf("a day that has not closed was written: %+v", res)
	}
}

// A second run writes nothing, and rewriting a day replaces its rows
// instead of leaving the old ones next to the new ones.
func TestNetworkDailyIdempotentRerun1038(t *testing.T) {
	f := newNDFixture(t)
	r1 := ndKey64("aa")
	f.node("nodes", r1, "R1", "repeater", ndAalborg, "2026-12-14T08:00:00Z", false)
	f.obs("2026-12-14T08:00:00Z", 0, 1, 4, r1)
	nc := f.config(nil, nil, nil, 0)
	f.run(ndNow, nc)
	first := f.rows()
	if res := f.run(ndNow, nc); res.Days != 0 {
		t.Fatalf("second run wrote %+v", res)
	}
	if res := f.run(ndNow.Add(30*time.Minute), nc); res.Days != 0 {
		t.Fatalf("a later run the same day wrote %+v", res)
	}
	if got := f.rows(); fmt.Sprint(got) != fmt.Sprint(first) {
		t.Fatalf("rows changed: %v, then %v", first, got)
	}

	// The write is a replace: a smaller row set leaves no stale row.
	two := map[ndKey]*ndCounts{
		{"all", "", "repeater", false}:  {active: 3},
		{"all", "", "companion", false}: {active: 1},
	}
	one := map[ndKey]*ndCounts{{"all", "", "repeater", false}: {active: 5}}
	for _, rows := range []map[ndKey]*ndCounts{two, two, one} {
		if _, err := f.s.writeNetworkDay("2026-12-10", rows, 1, true); err != nil {
			t.Fatal(err)
		}
	}
	wantRows(t, f.rows(), "2026-12-10", map[string]string{"all  repeater 0": "5/0"})
}

// The first run backfills every closed day fully inside packet retention
// that has observations, marked backfilled, and the day that just closed
// unmarked; a day the retention cut into, an empty day and today are not
// written. The next day's run writes only that day.
func TestNetworkDailyBackfill1038(t *testing.T) {
	f := newNDFixture(t)
	r1 := ndKey64("aa")
	f.node("nodes", r1, "R1", "repeater", ndAalborg, "2026-12-08T12:00:00Z", false)
	for _, at := range []string{"2026-12-08T12:00:00Z", "2026-12-10T12:00:00Z", "2026-12-12T12:00:00Z", "2026-12-14T12:00:00Z", "2026-12-15T00:10:00Z"} {
		f.obs(at, 0, 1, 4, r1)
	}
	nc := f.config(nil, nil, nil, 7) // retention cuts into 2026-12-08
	res := f.run(ndNow, nc)
	if res.Days != 3 || res.Backfilled != 2 || res.Empty != 3 {
		t.Fatalf("first run %+v, want 3 days (2 backfilled) and 3 empty", res)
	}
	if got, want := fmt.Sprint(f.days()), fmt.Sprint(map[string]bool{"2026-12-10": true, "2026-12-12": true, "2026-12-14": false}); got != want {
		t.Fatalf("days = %s, want %s", got, want)
	}
	for _, d := range []string{"2026-12-10", "2026-12-12", "2026-12-14"} {
		if got := f.rows()[d+" all  repeater 0"]; got != "1/0" {
			t.Errorf("%s: all repeater = %q, want 1/0", d, got)
		}
	}

	res = f.run(mustTime("2026-12-16T00:30:00Z"), nc)
	if res.Days != 1 || res.Backfilled != 0 {
		t.Fatalf("next day's run %+v, want only 2026-12-15", res)
	}
	if d := f.days(); len(d) != 4 || d["2026-12-15"] {
		t.Fatalf("days = %v, want 2026-12-15 added, not backfilled", d)
	}
}

// Nodes that aged out into inactive_nodes still count on the days they were
// heard, with their role and place, and new_heard is the earliest
// first_seen of the two tables: a returning node is not new again.
func TestNetworkDailyInactiveNodes1038(t *testing.T) {
	f := newNDFixture(t)
	gone, back, newGone := ndKey64("b1"), ndKey64("b2"), ndKey64("b3")
	f.node("inactive_nodes", gone, "Gone", "repeater", ndOdense, "2026-09-01T00:00:00Z", false)
	f.node("inactive_nodes", back, "Back", "companion", ndOdense, "2026-10-01T00:00:00Z", false)
	f.node("nodes", back, "Back", "companion", ndAalborg, "2026-12-14T09:00:00Z", false)
	f.node("inactive_nodes", newGone, "NewGone", "sensor", ndOdense, "2026-12-14T07:00:00Z", false)
	f.obs("2026-12-14T08:00:00Z", 0, 1, 4, gone)
	f.obs("2026-12-14T09:00:00Z", 0, 1, 4, back)

	f.run(ndNow, f.config(nil, nil, nil, 0))
	wantRows(t, f.rows(), "2026-12-14", map[string]string{
		"all  repeater 0": "1/0", "region 1083 repeater 0": "1/0", "area 0461 repeater 0": "1/0",
		// The returning node is placed by its current row (Aalborg) and is
		// not new: inactive_nodes first heard it on 2026-10-01.
		"all  companion 0": "1/0", "region 1081 companion 0": "1/0", "area 0851 companion 0": "1/0",
		"all  sensor 0": "0/1", "region 1083 sensor 0": "0/1", "area 0461 sensor 0": "0/1",
	})
}

// Blacklisted keys, observer-blacklisted keys and hidden names (node,
// inactive name while the node has none, observer name) are in no count.
func TestNetworkDailyHiddenExcluded1038(t *testing.T) {
	f := newNDFixture(t)
	visible := ndKey64("c1")
	black, obsBlack := ndKey64("c2"), ndKey64("c3")
	hiddenName, hiddenInactive, hiddenObsName := ndKey64("c4"), ndKey64("c5"), ndKey64("c6")
	for _, n := range []struct{ pk, name string }{
		{visible, "Visible"}, {black, "Black"}, {obsBlack, "ObsBlack"}, {hiddenName, "zzPrivate"}, {hiddenObsName, "Fine"},
	} {
		f.node("nodes", n.pk, n.name, "repeater", ndAalborg, "2026-12-14T01:00:00Z", false)
	}
	f.node("inactive_nodes", hiddenInactive, "zzOld", "repeater", ndAalborg, "2026-12-14T01:00:00Z", false)
	f.node("nodes", hiddenInactive, "", "repeater", ndAalborg, "2026-12-14T01:00:00Z", false)
	f.observer(hiddenObsName, "zzHome", "2026-01-01T00:00:00Z")
	blackObserver := f.observer(ndKey64("f1"), "Blacklisted observer", "2026-12-14T01:00:00Z")
	okObserver := f.observer(ndKey64("f2"), "Observer", "2026-01-01T00:00:00Z")
	for _, pk := range []string{visible, black, obsBlack, hiddenName, hiddenInactive, hiddenObsName} {
		f.obs("2026-12-14T08:00:00Z", okObserver, 1, 4, pk)
	}
	f.obs("2026-12-14T09:00:00Z", blackObserver, 1, 4, visible)

	f.run(ndNow, f.config([]string{strings.ToUpper(black)}, []string{obsBlack, ndKey64("f1")}, []string{"zz"}, 0))
	wantRows(t, f.rows(), "2026-12-14", map[string]string{
		"all  repeater 0": "1/1", "region 1081 repeater 0": "1/1", "area 0851 repeater 0": "1/1",
		"all  observer 0": "1/0",
	})
}

// The foreign flag splits every scope; a foreign node abroad has no region
// or area, one with a Danish position has both.
func TestNetworkDailyForeignSplit1038(t *testing.T) {
	f := newNDFixture(t)
	home, abroad, flagged := ndKey64("d1"), ndKey64("d2"), ndKey64("d3")
	f.node("nodes", home, "Home", "repeater", ndAalborg, "2026-01-01T00:00:00Z", false)
	f.node("nodes", abroad, "Abroad", "repeater", ndHamburg, "2026-01-01T00:00:00Z", true)
	// Flagged by the ingest geofilter, but in Aalborg: domestic by position.
	f.node("nodes", flagged, "Flagged", "repeater", ndAalborg, "2026-12-14T00:00:01Z", true)
	for _, pk := range []string{home, abroad, flagged} {
		f.obs("2026-12-14T08:00:00Z", 0, 1, 4, pk)
	}
	f.run(ndNow, f.config(nil, nil, nil, 0))
	wantRows(t, f.rows(), "2026-12-14", map[string]string{
		"all  repeater 0": "2/1", "region 1081 repeater 0": "2/1", "area 0851 repeater 0": "2/1",
		"all  repeater 1": "1/0",
	})
}

// #1038: foreign is where the node is, the rule of the map time machine
// (#1339, dagi.IsForeign): a position in no Danish kommune and more
// than 0.5 km from one. The ingest flag is set the wrong way round on
// purpose and must not decide; it decides only for a node without a
// position. An observer takes its node's position.
func TestNetworkDailyForeignByPosition1038(t *testing.T) {
	f := newNDFixture(t)
	points := []struct {
		name     string
		lat, lon float64
		foreign  bool
	}{
		{"Copenhagen", 55.6761, 12.5683, false},
		{"Rønne, Bornholm", 55.1009, 14.7066, false},
		{"Christiansø", 55.3203, 15.1870, false},
		{"Byrum, Læsø", 57.2530, 10.9970, false},
		{"Padborg, at the German border", 54.8260, 9.3620, false},
		{"Øresund, 250 m off Kronborg", 56.0400, 12.6260, false},
		{"Øresund, 1 km off Kronborg", 56.0400, 12.6320, true},
		{"Helsingborg harbour", 56.0440, 12.6900, true},
		{"Malmö", 55.6050, 13.0038, true},
		{"Stockholm", 59.3000, 18.0000, true},
		{"Oslo", 59.9139, 10.7522, true},
		{"Harrislee, at the Danish border", 54.7980, 9.3880, true},
		{"Flensburg", 54.7937, 9.4470, true},
		{"Sylt", 54.9000, 8.3200, true},
	}
	var domestic, foreign int
	for i, p := range points {
		pk := ndKey64(fmt.Sprintf("e%x", i))
		table := "nodes"
		if i%3 == 2 {
			table = "inactive_nodes"
		}
		f.node(table, pk, p.name, "repeater", [2]float64{p.lat, p.lon}, "2026-01-01T00:00:00Z", !p.foreign)
		f.obs("2026-12-14T08:00:00Z", 0, 1, 4, pk)
		if p.foreign {
			foreign++
		} else {
			domestic++
		}
	}
	// Without a position the flag decides.
	noPosFlagged, noPosPlain := ndKey64("f1"), ndKey64("f2")
	f.node("nodes", noPosFlagged, "NoPosFlagged", "companion", ndNoPos, "2026-01-01T00:00:00Z", true)
	f.node("nodes", noPosPlain, "NoPosPlain", "companion", ndNoPos, "2026-01-01T00:00:00Z", false)
	f.obs("2026-12-14T08:00:00Z", 0, 1, 4, noPosFlagged)
	f.obs("2026-12-14T08:00:00Z", 0, 1, 4, noPosPlain)
	// An observer whose node is in Malmö, its node flag saying domestic.
	obsNode := ndKey64("f3")
	f.node("nodes", obsNode, "Malmö observer", "repeater", [2]float64{55.6050, 13.0038}, "2026-01-01T00:00:00Z", false)
	f.obs("2026-12-14T09:00:00Z", f.observer(obsNode, "Malmö observer", "2026-01-01T00:00:00Z"), 1, 4, obsNode)

	f.run(ndNow, f.config(nil, nil, nil, 0))
	got := f.rows()
	if g, w := got["2026-12-14 all  repeater 0"], fmt.Sprintf("%d/0", domestic); g != w {
		t.Errorf("domestic repeaters %q, want %q", g, w)
	}
	if g, w := got["2026-12-14 all  repeater 1"], fmt.Sprintf("%d/0", foreign+1); g != w {
		t.Errorf("foreign repeaters %q, want %q (with the Malmö observer's node)", g, w)
	}
	if g := got["2026-12-14 all  companion 1"]; g != "1/0" {
		t.Errorf("foreign companions without a position %q, want 1/0 (the flag)", g)
	}
	if g := got["2026-12-14 all  companion 0"]; g != "1/0" {
		t.Errorf("domestic companions without a position %q, want 1/0 (the flag)", g)
	}
	if g := got["2026-12-14 all  observer 1"]; g != "1/0" {
		t.Errorf("foreign observers %q, want 1/0 (placed by its node)", g)
	}
	// The point 250 m off Kronborg is in Helsingør by the coast rule
	// (dagi.Coast, #1504), as on the server's filters.
	if g := got["2026-12-14 region 1084 repeater 0"]; g != "4/0" {
		t.Errorf("Hovedstaden (Copenhagen, Bornholm, Christiansø, off Kronborg) %q, want 4/0", g)
	}
	// Each point alone, so a miss names the place.
	nc := f.config(nil, nil, nil, 0)
	for _, p := range points {
		if got, decided := nc.places.IsForeign(p.lat, p.lon); !decided || got != p.foreign {
			t.Errorf("%s (%v, %v): foreign %v (decided %v), want %v", p.name, p.lat, p.lon, got, decided, p.foreign)
		}
	}
}

// Without DAGI there is no position rule, and the flag decides.
func TestNetworkDailyForeignFlagWithoutPlaces1038(t *testing.T) {
	f := newNDFixture(t)
	flagged, plain := ndKey64("d1"), ndKey64("d2")
	f.node("nodes", flagged, "Flagged", "repeater", ndAalborg, "2026-01-01T00:00:00Z", true)
	f.node("nodes", plain, "Plain", "repeater", ndHamburg, "2026-01-01T00:00:00Z", false)
	f.obs("2026-12-14T08:00:00Z", 0, 1, 4, flagged)
	f.obs("2026-12-14T08:00:00Z", 0, 1, 4, plain)
	nc := f.config(nil, nil, nil, 0)
	nc.places = nil
	f.run(ndNow, nc)
	wantRows(t, f.rows(), "2026-12-14", map[string]string{"all  repeater 0": "1/0", "all  repeater 1": "1/0"})
}

// #1038 F3: a closed day without observations is scanned once per process.
// The next hourly run skips it (KnownEmpty) and loads nothing when no other
// day is left; the set is pruned to the window; and no pause follows an
// empty day (the pause here is an hour: one wrong pause hits the deadline).
func TestNetworkDailyEmptyDaysRemembered1038(t *testing.T) {
	f := newNDFixture(t)
	r1 := ndKey64("aa")
	f.node("nodes", r1, "R1", "repeater", ndAalborg, "2026-12-08T12:00:00Z", false)
	f.obs("2026-12-09T12:00:00Z", 0, 1, 4, r1) // the oldest day of the window
	networkDailyPause = time.Hour
	nc := f.config(nil, nil, nil, 7) // window 2026-12-09 .. 2026-12-14

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	res, err := f.s.RunNetworkDaily(ctx, ndNow, nc)
	if err != nil {
		t.Fatalf("first run: %v (a pause after an empty day?)", err)
	}
	if res.Days != 1 || res.Empty != 5 || res.KnownEmpty != 0 {
		t.Fatalf("first run %+v, want 1 day and 5 empty", res)
	}

	res, err = f.s.RunNetworkDaily(ctx, ndNow.Add(time.Hour), nc)
	if err != nil {
		t.Fatal(err)
	}
	if res.Days != 0 || res.Empty != 0 || res.KnownEmpty != 5 {
		t.Fatalf("hourly rerun %+v, want the 5 empty days skipped, none scanned", res)
	}

	// A week later the old empty days leave the window and the set.
	later := ndNow.Add(7 * 24 * time.Hour)
	if _, err := f.s.RunNetworkDaily(ctx, later, nc); err != nil {
		t.Fatal(err)
	}
	oldest, _, err := f.s.networkDailyWindow(ctx, later.UnixMilli(), nc)
	if err != nil {
		t.Fatal(err)
	}
	for d := range f.s.networkDailyEmpty.since("") {
		if d < ownertrend.DayKey(oldest) {
			t.Errorf("empty day %s kept, older than the window (%s)", d, ownertrend.DayKey(oldest))
		}
	}
	if n := len(f.s.networkDailyEmpty.since("")); n != 6 {
		t.Errorf("%d empty days remembered, want the new window's 6", n)
	}
}

// Without the DAGI places only scope all is written.
func TestNetworkDailyWithoutPlaces1038(t *testing.T) {
	f := newNDFixture(t)
	r1 := ndKey64("aa")
	f.node("nodes", r1, "R1", "repeater", ndAalborg, "2026-01-01T00:00:00Z", false)
	f.obs("2026-12-14T08:00:00Z", 0, 1, 4, r1)
	nc := f.config(nil, nil, nil, 0)
	nc.places = nil
	f.run(ndNow, nc)
	wantRows(t, f.rows(), "2026-12-14", map[string]string{"all  repeater 0": "1/0"})
}

// The table's CHECKs (dbschema.EnsureNetworkDaily) accept every role and
// scope netgrowth names, so no row the job builds can be refused.
func TestNetworkDailySchemaAcceptsRoles1038(t *testing.T) {
	f := newNDFixture(t)
	rows := map[ndKey]*ndCounts{}
	for _, role := range netgrowth.Roles {
		for _, k := range []ndKey{{netgrowth.ScopeAll, "", role, false}, {netgrowth.ScopeRegion, "1081", role, true}, {netgrowth.ScopeArea, "0851", role, false}} {
			rows[k] = &ndCounts{active: 1, newHeard: 1}
		}
	}
	if _, err := f.s.writeNetworkDay("2026-12-14", rows, 1, false); err != nil {
		t.Fatal(err)
	}
	if got := len(f.rows()); got != len(rows) {
		t.Fatalf("%d rows stored, want %d", got, len(rows))
	}
}

// #1038 N1: a node in both tables whose nodes row has no position (NULL,
// half NULL or a 0 coordinate, the map's rule) is placed and split by its
// inactive_nodes row's position, as the map's time machine (#1339) and the
// server's first-heard series do; the flag decides only when neither row
// has one. The flags are set the wrong way round on purpose.
func TestNetworkDailyReturningNodeTakesInactivePosition1038(t *testing.T) {
	f := newNDFixture(t)
	cph, malmo := [2]float64{55.6761, 12.5683}, [2]float64{55.6050, 13.0038}
	current := func(pk string, lat, lon any, flag bool) {
		t.Helper()
		f.exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, foreign_advert) VALUES (?, ?, 'repeater', ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)`,
			pk, "N-"+pk[:4], lat, lon, flag)
	}
	keys := []string{ndKey64("e1"), ndKey64("e2"), ndKey64("e3"), ndKey64("e4"), ndKey64("e5")}
	current(keys[0], nil, nil, false) // NULL; inactive in Malmö
	f.node("inactive_nodes", keys[0], "N-e1", "repeater", malmo, "2026-01-01T00:00:00Z", false)
	current(keys[1], 0.0, 0.0, true) // 0/0; inactive in Copenhagen
	f.node("inactive_nodes", keys[1], "N-e2", "repeater", cph, "2026-01-01T00:00:00Z", true)
	current(keys[2], nil, cph[1], true) // NULL lat; inactive in Copenhagen
	f.node("inactive_nodes", keys[2], "N-e3", "repeater", cph, "2026-01-01T00:00:00Z", true)
	current(keys[3], 0.0, cph[1], false) // lat 0, no inactive row: the flag
	current(keys[4], cph[0], nil, true)  // NULL lon, no inactive row: the flag
	for _, pk := range keys {
		f.obs("2026-12-14T08:00:00Z", 0, 1, 4, pk)
	}
	f.run(ndNow, f.config(nil, nil, nil, 0))
	wantRows(t, f.rows(), "2026-12-14", map[string]string{
		"all  repeater 0": "3/0", "all  repeater 1": "2/0",
		"region 1084 repeater 0": "2/0", "area 0101 repeater 0": "2/0",
	})
}
