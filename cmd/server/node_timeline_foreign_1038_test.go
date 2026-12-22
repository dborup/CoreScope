package main

import (
	"fmt"
	"math"
	"math/rand"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/netgrowth"
	"github.com/meshcore-analyzer/dagi"
	"github.com/meshcore-analyzer/geofilter"
)

// #1038: the time machine's foreign flag is dagi.IsForeign on the stored
// position, the rule the growth series and the ingestor's daily snapshot
// split with. Checked against the ingestor's own binding
// (dagi.Places.IsForeign) on coast and border points, and on points 1e-7°
// (about 1 cm) either side of the 0.5 km line on parallels off Kronborg,
// Copenhagen, Ærø, Bornholm, Christiansø and across the German land border.
// The ingest flag is set the wrong way round and must not decide.
func TestNodeTimelineAgreesWithIsForeign1038(t *testing.T) {
	places, err := dagi.DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	_, router, db := timelineServer(t, nil)
	type point struct {
		name     string
		lat, lon float64
	}
	points := []point{
		{"Skagen", 57.7210, 10.5880}, {"Hirtshals", 57.5900, 9.9650}, {"Thyborøn", 56.6990, 8.2110},
		{"Blåvand", 55.5580, 8.0820}, {"Rømø", 55.1330, 8.4900}, {"Højer", 54.9620, 8.6880},
		{"Rudbøl", 54.9340, 8.8590}, {"Padborg", 54.8260, 9.3620}, {"Kruså", 54.8530, 9.4040},
		{"Kollund", 54.8410, 9.4720}, {"Kegnæs", 54.8520, 9.9900}, {"Gedser", 54.5750, 11.9280},
		{"Rødby", 54.6560, 11.3460}, {"Dueodde", 54.9930, 15.0760}, {"Christiansø", 55.3203, 15.1870},
		{"off Christiansø", 55.3140, 15.1860}, {"Helsingør", 56.0360, 12.6130}, {"Dragør", 55.5930, 12.6750},
		{"Saltholm", 55.6380, 12.7600}, {"Peberholm", 55.6020, 12.7470}, {"Anholt", 56.7100, 11.5700},
		{"Hesselø", 56.1970, 11.7100}, {"Sylt", 54.9000, 8.3200}, {"Süderlügum", 54.8740, 8.9110},
		{"Harrislee", 54.7980, 9.3880}, {"Flensburg", 54.7937, 9.4470}, {"Glücksburg", 54.8340, 9.5490},
		{"Puttgarden", 54.5010, 11.2260}, {"Helsingborg", 56.0440, 12.6900}, {"Ven", 55.9080, 12.6930},
		{"Malmö", 55.6050, 13.0038}, {"mid-Kattegat", 56.9000, 11.3000}, {"Baltic", 54.6000, 11.5000},
	}
	// Bisect each parallel (or meridian, across the land border) between a
	// Danish and a foreign end by the ingestor's binding, and take the
	// points just either side of where it turns.
	for _, c := range []struct {
		name               string
		lat, lonIn, lonOut float64 // a parallel; lat NaN for a meridian
		lon, latIn, latOut float64
	}{
		{name: "Kronborg", lat: 56.04, lonIn: 12.6260, lonOut: 12.6900},
		{name: "Copenhagen", lat: 55.70, lonIn: 12.60, lonOut: 12.80},
		{name: "Ærø", lat: 54.85, lonIn: 10.50, lonOut: 10.60},
		{name: "Bornholm", lat: 55.10, lonIn: 15.00, lonOut: 15.20},
		{name: "Christiansø", lat: 55.3203, lonIn: 15.1870, lonOut: 15.2200},
		{name: "Padborg–Harrislee", lat: math.NaN(), lon: 9.37, latIn: 54.83, latOut: 54.79},
	} {
		at := func(m float64) (float64, float64) {
			if math.IsNaN(c.lat) {
				return m, c.lon
			}
			return c.lat, m
		}
		in, out := c.lonIn, c.lonOut
		if math.IsNaN(c.lat) {
			in, out = c.latIn, c.latOut
		}
		if f, _ := places.IsForeign(at(in)); f {
			t.Fatalf("%s: the Danish end is foreign", c.name)
		}
		if f, _ := places.IsForeign(at(out)); !f {
			t.Fatalf("%s: the foreign end is Danish", c.name)
		}
		for i := 0; i < 60; i++ {
			m := (in + out) / 2
			if f, _ := places.IsForeign(at(m)); f {
				out = m
			} else {
				in = m
			}
		}
		step := math.Copysign(1e-7, out-in)
		for j, m := range []float64{in - step, in, out, out + step} {
			lat, lon := at(m)
			points = append(points, point{fmt.Sprintf("%s line %d", c.name, j), lat, lon})
		}
	}

	want := map[string]bool{}
	foreignN := 0
	for i, p := range points {
		foreign, decided := places.IsForeign(p.lat, p.lon)
		if !decided {
			t.Fatalf("%s: undecided", p.name)
		}
		want[p.name] = foreign
		if foreign {
			foreignN++
		}
		flag := 1
		if foreign {
			flag = 0
		}
		table := "nodes"
		if i%2 == 1 {
			table = "inactive_nodes"
		}
		tlInsert(t, db, table, fmt.Sprintf("%064x", i+1), p.name, "repeater", p.lat, p.lon, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", flag)
	}
	if foreignN < 15 || len(points)-foreignN < 15 {
		t.Fatalf("a one-sided set: %d foreign of %d", foreignN, len(points))
	}
	resp, _ := tlGet(t, router)
	got := map[string]bool{}
	for _, e := range tlEntries(t, resp) {
		got[e.Name] = e.Foreign
	}
	for _, p := range points {
		g, ok := got[p.name]
		if !ok {
			t.Errorf("%s missing", p.name)
		} else if g != want[p.name] {
			t.Errorf("%s (%v, %v): timeline foreign %v, IsForeign %v", p.name, p.lat, p.lon, g, want[p.name])
		}
	}
}

// #1338 review P1: a stored position out of range (|lat| > 90 or |lon| >
// 180; the decoder rejects them, so only a legacy or hand-edited row has
// one) is no position, in the time machine and the growth fold alike: the
// other row's position is used, else the time machine leaves the node out
// and the growth series fall back to the ingest flag. Before, the time
// machine called such a node foreign while the growth series took the flag.
func TestNodeTimelineAndGrowthOutOfRangePosition1038(t *testing.T) {
	g := newGrowth1038(t, nil)
	const cphLat, cphLon, malmoLat, malmoLon = 55.6761, 12.5683, 55.6050, 13.0038
	current := func(pk string, lat, lon float64, first string, flag bool) {
		t.Helper()
		mustExec(t, g.srv.db, `INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, foreign_advert) VALUES (?, ?, 'repeater', ?, ?, ?, ?, ?)`,
			pk, "N-"+pk, lat, lon, first, first, flag)
	}
	current("ff01", 95, cphLon, "2026-09-01T00:00:00Z", true) // inactive in Copenhagen: Danish
	g.node("inactive_nodes", "ff01", "N-ff01", "repeater", cphLat, cphLon, "2026-09-01T00:00:00Z", true)
	current("ff02", cphLat, 200, "2026-10-01T00:00:00Z", false) // inactive in Malmö: foreign
	g.node("inactive_nodes", "ff02", "N-ff02", "repeater", malmoLat, malmoLon, "2026-10-01T00:00:00Z", false)
	current("ff03", -91, cphLon, "2026-11-01T00:00:00Z", true)                                          // no position: the flag
	g.node("inactive_nodes", "ff04", "N-ff04", "repeater", cphLat, -181, "2026-11-01T00:00:00Z", false) // no position: the flag

	if got, want := monthRoles(g.ok("?role=repeater").FirstHeardByMonth), "2026-09: repeater 1/0\n2026-10: repeater 0/1\n2026-11: repeater 1/1\n2026-12: repeater 0/0\n"; got != want {
		t.Errorf("growth:\n%swant:\n%s", got, want)
	}

	resp, err := g.srv.buildNodeTimeline(time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	type entry struct {
		lat, lon float64
		foreign  bool
	}
	got := map[string]entry{}
	for i, k := range resp.Keys {
		got[k] = entry{resp.Lats[i], resp.Lons[i], resp.Foreign[i] == 1}
	}
	want := map[string]entry{"ff01": {cphLat, cphLon, false}, "ff02": {malmoLat, malmoLon, true}}
	if len(got) != len(want) {
		t.Errorf("timeline entries %v, want %v", got, want)
	}
	for k, w := range want {
		if got[k] != w {
			t.Errorf("timeline %s: %+v, want %+v", k, got[k], w)
		}
	}
}

// Every position the node tables accept (netgrowth.HasPosition) is one
// the shared rule decides: no row with a position falls back to the flag
// in one binary and not in the other.
func TestHasPositionIsDecided1038(t *testing.T) {
	places, err := dagi.DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	vals := []float64{0, 1e-9, -1e-9, 12.5683, -12.5, 55.6761, 89.999999, 90, 90.000001, -90, -90.000001,
		179.999999, 180, 180.000001, -180, -180.000001, 1e300, math.NaN(), math.Inf(1), math.Inf(-1)}
	for _, lat := range vals {
		for _, lon := range vals {
			has := netgrowth.HasPosition(lat, lon)
			inRange := math.Abs(lat) <= 90 && math.Abs(lon) <= 180
			if has != (lat != 0 && lon != 0 && inRange) {
				t.Errorf("HasPosition(%v, %v) = %v", lat, lon, has)
			}
			if !has {
				continue
			}
			if !dagi.ValidPosition(lat, lon) {
				t.Errorf("(%v, %v): HasPosition but not ValidPosition", lat, lon)
			}
			if _, decided := places.IsForeign(lat, lon); !decided {
				t.Errorf("(%v, %v): HasPosition but undecided", lat, lon)
			}
		}
	}
}

// The build's foreign pass over 5,100 positions spread as in
// TestNodeTimelineSize5K (54.5–59.5 N, 8–18 E). Before the shared rule, the
// local find-then-nearest took about 0.46 ms on an M2 Pro; the PR body has
// the before and after numbers.
func BenchmarkNodeTimelineForeign5K(b *testing.B) {
	idx, err := dagiDefault()
	if err != nil || idx == nil {
		b.Fatal(err)
	}
	rnd := rand.New(rand.NewSource(1038))
	entries := make([]nodeTimelineEntry, 5100)
	for i := range entries {
		entries[i].Key = fmt.Sprintf("%064x", i)
		entries[i].Lat, entries[i].Lon = 54.5+rnd.Float64()*5, 8+rnd.Float64()*10
	}
	b.ResetTimer()
	for n := 0; n < b.N; n++ {
		timelineForeign(geofilter.NewForeignCache(geofilter.ForeignRule{DAGI: idx.isForeign}), entries)
	}
}
