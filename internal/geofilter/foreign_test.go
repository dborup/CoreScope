package geofilter

import (
	"math"
	"strconv"
	"testing"
)

func TestForeignRule1342(t *testing.T) {
	minLat, maxLat, minLon, maxLon := 50., 60., 9., 16.
	box := &Config{LatMin: &minLat, LatMax: &maxLat, LonMin: &minLon, LonMax: &maxLon}
	home := &Config{Polygon: [][2]float64{{50, 9}, {60, 9}, {60, 12}, {50, 12}}}
	rule := ForeignRule{DAGI: func(lat, lon float64) (bool, bool) { return false, true }, Home: home, Filter: box}
	check := func(want Classification) {
		t.Helper()
		if got := rule.Classify(55, 13, true); got != want {
			t.Errorf("got %+v want %+v", got, want)
		}
	}
	check(Classification{false, "dagi"})
	rule.DAGI = func(lat, lon float64) (bool, bool) { return false, false }
	check(Classification{true, "homeArea"})
	rule.DAGI = nil
	check(Classification{true, "homeArea"})
	rule.Home = &Config{LatMin: &minLat}
	check(Classification{false, "geofilter"})
	for _, p := range [][2]float64{{0, 0}, {55, 0}, {0, 10}, {54, -181}, {91, 45}, {math.NaN(), 7}, {56, math.Inf(1)}} {
		if got := rule.Classify(p[0], p[1], true); got != (Classification{true, "flag"}) {
			t.Errorf("%v: %+v", p, got)
		}
	}
	rule.Filter = nil
	check(Classification{true, "flag"})
}

func TestForeignCache1342(t *testing.T) {
	lookups := 0
	c := NewForeignCache(ForeignRule{DAGI: func(lat, lon float64) (bool, bool) {
		lookups++
		return lon > 12, true
	}})
	if !c.Lookup("a", 55, 13, false).Foreign || !c.Lookup("a", 55, 13, true).Foreign || lookups != 1 {
		t.Fatal("position not reused")
	}
	if c.Lookup("a", 55, 10, true).Foreign || lookups != 2 {
		t.Fatal("move not detected")
	}
	if c.Lookup("a", 0, 0, false).Foreign || !c.Lookup("a", 0, 0, true).Foreign || lookups != 2 {
		t.Fatal("cached an obsolete flag")
	}
	if c.Lookup("b", 55, 10, false).Foreign || lookups != 3 {
		t.Fatal("missed distinct identity")
	}
}

func TestForeignCacheCapacity1342(t *testing.T) {
	lookups := 0
	c := NewForeignCache(ForeignRule{DAGI: func(lat, lon float64) (bool, bool) {
		lookups++
		return lon > 12, true
	}})
	for i := 0; i < 500000; i++ {
		c.Lookup(strconv.Itoa(i), 55, 10, false)
	}
	if !c.Lookup("0", 55, 13, false).Foreign || c.Lookup("1", 55, 10, false).Foreign || lookups != 500001 {
		t.Errorf("a move at capacity invalidated unrelated entries: %d lookups", lookups)
	}
	if len(c.nodes) != 500000 {
		t.Fatalf("moving an existing key removed a neighbor: %d keys", len(c.nodes))
	}
	c.Lookup("new", 55, 13, false)
	if len(c.nodes) != 500000 || !c.nodes["new"].result.Foreign {
		t.Fatal("inserting one new identity should replace exactly one entry at capacity")
	}
}
