package main

import (
	"fmt"
	"reflect"
	"testing"
	"time"
)

func TestHashSizesWindowFiltersPacketsWithDagi(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	old, recent := now.Add(-2*time.Hour), now.Add(-10*time.Minute)
	seed := func(t *testing.T, db *DB) {
		t.Helper()
		seedDagiRows(t, db, now)
		for i, packet := range []struct {
			node, observer int
			pathByte, hop  string
			at             time.Time
		}{
			{0, 1, "41", "2222", old},      // Aarhus C, heard in AAR
			{1, 1, "81", "111111", recent}, // Aarhus N, heard in AAR
			{1, 2, "81", "333333", recent}, // Aarhus N, heard in CPH
			{4, 1, "01", "AA", recent},     // Odense via a hidden node, heard in AAR
		} {
			n := dagiSeedNodes[packet.node]
			decoded := fmt.Sprintf(`{"type":"ADVERT","pubKey":%q,"name":%q}`, n.pk, n.name)
			dagiSeedFrame(t, db, 100+i, "11"+packet.pathByte+packet.hop+"00", fmt.Sprintf(`[%q]`, packet.hop), decoded, PayloadADVERT, n.pk, packet.observer, packet.at)
		}
	}
	srv, router := newDagiServerSeeded(t, dagiSeedConfig(), "memory", seed)
	global := srv.store.GetAnalyticsHashSizes("", "", TimeWindow{})
	rc := newAnalyticsRecomputer("hash-sizes-test", time.Minute, func() interface{} {
		return global
	})
	rc.pauseWhenIdle = true
	rc.runOnce()
	srv.store.analyticsRecomputerMu.Lock()
	srv.store.recompHashSizes = rc
	srv.store.analyticsRecomputerMu.Unlock()

	type hashSizesResponse struct {
		Total                   int
		Distribution            map[string]int
		DistributionByRepeaters map[string]int
		Hourly                  []struct {
			Hour      string
			ThreeByte int `json:"3"`
		}
		TopHops []struct {
			Hex    string
			Name   *string
			Pubkey *string
		}
		MultiByteNodes []struct {
			Pubkey string
		}
		MultiByteCapability []MultiByteCapEntry
	}
	load := func(q string) hashSizesResponse {
		t.Helper()
		var got hashSizesResponse
		dagiGetJSON(t, router, "/api/analytics/hash-sizes"+q, &got)
		return got
	}
	scope := "?region=AAR&kommune=0751"
	all := load(scope)
	win := load(scope + "&window=1h")
	if all.Total != 2 || win.Total != 1 || !reflect.DeepEqual(win.Distribution, map[string]int{"1": 0, "2": 0, "3": 1}) {
		t.Errorf("scoped all/windowed totals = %d/%d, windowed distribution = %v", all.Total, win.Total, win.Distribution)
	}
	if len(win.TopHops) != 1 || win.TopHops[0].Hex != "111111" {
		t.Errorf("scoped windowed top hops = %v, want [111111]", win.TopHops)
	}
	if len(win.Hourly) != 1 || win.Hourly[0].Hour != recent.Format("2006-01-02T15") || win.Hourly[0].ThreeByte != 1 {
		t.Errorf("scoped windowed hourly buckets = %v", win.Hourly)
	}
	// Aarhus N's direct advert gives it a CPH home for the node statistics.
	// Aarhus C is an AAR adopter even though its multi-byte advert is old.
	if len(all.MultiByteNodes) != 1 || all.MultiByteNodes[0].Pubkey != dagiSeedNodes[0].pk ||
		!reflect.DeepEqual(all.MultiByteNodes, win.MultiByteNodes) || all.DistributionByRepeaters["2"] != 1 ||
		!reflect.DeepEqual(all.DistributionByRepeaters, win.DistributionByRepeaters) ||
		len(all.MultiByteCapability) == 0 || !reflect.DeepEqual(all.MultiByteCapability, win.MultiByteCapability) {
		t.Error("window changed the scoped node or repeater statistics")
	}
	if got := load(scope + "&area=AARC&window=1h"); got.Total != 0 || len(got.MultiByteNodes) != 1 || got.MultiByteNodes[0].Pubkey != dagiSeedNodes[0].pk {
		t.Errorf("area plus kommune: total=%d nodes=%v, want no recent packets and the Aarhus C adopter", got.Total, got.MultiByteNodes)
	}
	if got := load(scope + "&window=1h&from=" + old.Add(-time.Minute).Format(time.RFC3339) + "&to=" + old.Add(time.Minute).Format(time.RFC3339)); got.Total != 1 || len(got.TopHops) != 1 || got.TopHops[0].Hex != "2222" {
		t.Errorf("absolute range should override the relative window and select the older hop: total=%d hops=%v", got.Total, got.TopHops)
	}
	if got := load(scope + "&window=24h"); got.Total != all.Total {
		t.Errorf("24h returned %d scoped packets, want %d", got.Total, all.Total)
	}
	unscoped := load("?window=1h")
	if unscoped.Total != 3 {
		t.Errorf("unscoped 1h returned %d packets, want 3 without the old snapshot packet", unscoped.Total)
	}
	hiddenHop := false
	for _, hop := range unscoped.TopHops {
		if hop.Hex == "AA" {
			hiddenHop = true
			if hop.Name != nil || hop.Pubkey != nil {
				t.Error("windowed top hops exposed a hidden identity")
			}
		}
	}
	if !hiddenHop {
		t.Error("windowed top hops omitted the hidden node's anonymized count")
	}
	for _, q := range []string{"", "?window=1h"} {
		res := dagiGet(t, router, "/api/analytics/hash-sizes"+q)
		if gotSnapshot := res.Header().Get(analyticsSnapshotHeader) != ""; gotSnapshot != (q == "") {
			t.Errorf("%q: snapshot header present=%t, want %t", q, gotSnapshot, q == "")
		}
	}
}
