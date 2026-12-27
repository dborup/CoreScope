package main

import (
	"strings"
	"testing"
	"time"
)

func TestNodeRelayTotals1824(t *testing.T) {
	cfg := cfg1002()
	w := poWorld(t, cfg)
	for i := 0; i < 2; i++ {
		w.addTx(time.Minute, 2, nil, n1002AarN, n1002AarC)
	}
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	w.overview("kommune=0751")
	read := func(n int) string {
		t.Helper()
		r := w.get("/api/nodes/" + pk1002(n))
		if r.Code != 200 {
			t.Fatalf("node %d: %s", n, r.Body)
		}
		return r.Body.String()
	}
	if strings.Contains(read(n1002AarN), "area_relay_24h") {
		t.Fatal("pending pass shown")
	}
	walk := poWalk(t, trTx(RouteFlood, trPath("aa01", "bb02", "cc03")), trTx(RouteFlood, `["aa","bb","cc"]`))
	w.publishPassedOn(map[int]int32{n1002AarN: poCount(walk, "bb02"), n1002AarC: poCount(walk, "cc03")})
	ov := w.overview("kommune=0751")
	if len(ov.BusiestRepeaters) != 1 || ov.BusiestRepeaters[0].PassedOn != 1 || ov.BusiestRepeaters[0].Relayed != 2 {
		t.Fatalf("area: %+v", ov.BusiestRepeaters)
	}
	runs := w.store.recompDagiAreas.ComputeRuns()
	for n, want := range map[int]string{n1002AarN: `"area_relay_24h":{"relayed":2,"passedOn":1}`, n1002AarC: `"area_relay_24h":{"relayed":2,"passedOn":0}`} {
		if !strings.Contains(read(n), want) {
			t.Errorf("node %d missing %s", n, want)
		}
	}
	for _, n := range []int{n1002AarRoom, n1002ObsBlack, n1002AarComp} {
		if strings.Contains(read(n), "area_relay_24h") {
			t.Errorf("unexpected totals for %d", n)
		}
	}
	cfg.SetNodeBlacklist([]string{pk1002(n1002AarN)})
	if strings.Contains(read(n1002AarC), "area_relay_24h") {
		t.Error("served stale pass")
	}
	if w.store.recompDagiAreas.ComputeRuns() != runs {
		t.Error("node read rebuilt the pass")
	}
}
