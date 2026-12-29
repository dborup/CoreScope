package main

import (
	"strings"
	"testing"
	"time"
)

func TestNodeRelayTotals1824(t *testing.T) {
	cfg := cfg1002()
	w := poWorld(t, cfg)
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
	w.store.passedOn.Store(&passedOnCounts{byPK: map[string]nodeAreaRelay{
		pk1002(n1002AarN): {Relayed: 2, PassedOn: 1},
		pk1002(n1002AarC): {Relayed: 2},
	}})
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

// #1824: The walk can name a hop the reverse index lacks. Even when
// indexed, the packet can age out by the time the area pass runs.
func TestNodeRelayTotalsSameWalk1824(t *testing.T) {
	for _, tc := range []struct {
		name    string
		age     time.Duration
		indexed bool
	}{
		{"missing index entry", time.Minute, false},
		{"expired between builds", dagiAreaWindow - time.Minute, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, router := newAreaLinksServer(t, dagiSeedConfig())
			s := srv.store
			now := time.Now().UTC()
			s.dagiAreaNow = func() time.Time { return now.Add(5 * time.Minute) }
			path := trPath("1111", "2222")
			pk := pkDagi("1")
			s.mu.Lock()
			s.packets = []*StoreTx{{ID: 101, FirstSeen: now.Add(-tc.age).Format(time.RFC3339),
				Observations: trTx(RouteFlood, path, path).observations}}
			if tc.indexed {
				s.addToResolvedPubkeyIndex(101, []string{pk})
			}
			s.mu.Unlock()
			if srv.recomputeAreaTraffic() != areaTrafficBuilt {
				t.Fatal("no traffic walk")
			}
			stop := s.StartAnalyticsRecomputers(time.Hour)
			defer stop()
			var ov DagiAreaOverviewResponse
			dagiGetJSON(t, router, "/api/analytics/dagi-area?kommune=0751", &ov)
			if len(ov.BusiestRepeaters) != 1 || ov.BusiestRepeaters[0].PublicKey != pk ||
				ov.BusiestRepeaters[0].PassedOn != 1 || ov.BusiestRepeaters[0].Relayed != 1 {
				t.Errorf("area = %+v, want 1 passed on of 1 relayed", ov.BusiestRepeaters)
			}
			var resp struct {
				Node struct {
					Totals nodeAreaRelay `json:"area_relay_24h"`
				} `json:"node"`
			}
			dagiGetJSON(t, router, "/api/nodes/"+pk, &resp)
			if resp.Node.Totals.PassedOn != 1 || resp.Node.Totals.Relayed != 1 {
				t.Errorf("node = %+v, want 1 passed on of 1 relayed", resp.Node.Totals)
			}
		})
	}
}

// A named one-byte path contributes only to relayed. A two-byte path
// counts once even when both sources and several copies name the relay.
func TestRelayEvidenceUnion1824(t *testing.T) {
	s := NewPacketStore(nil, nil)
	a, b := propKey("aa01"), propKey("bb02")
	from := time.Now().UTC().Truncate(time.Second).Add(-dagiAreaWindow)
	add := func(age time.Duration, paths []string, indexed ...string) {
		id := len(s.packets) + 1
		s.packets = append(s.packets, &StoreTx{ID: id, FirstSeen: from.Add(age).Format(time.RFC3339),
			Observations: trTx(RouteFlood, paths...).observations})
		s.addToResolvedPubkeyIndex(id, indexed)
	}
	s.mu.Lock()
	add(-time.Second, []string{trPath("aa01", "bb02")}, a, b) // outside the window
	add(0, []string{trPath("aa01"), trPath("aa01", "aa01", "bb02")}, strings.ToUpper(a))
	add(time.Second, nil) // skipped in the store copy
	add(2*time.Second, []string{trPath("aa", "bb")}, a, b)
	add(3*time.Second, []string{trPath("bb02")}) // walk only, last hop
	add(4*time.Second, nil, b)                   // index only
	s.mu.Unlock()
	txs, recent, relays := s.copyAreaTrafficTxs(from)
	s.mu.Lock()
	s.addToResolvedPubkeyIndex(5, []string{a}) // after the snapshot
	s.removeFromResolvedPubkeyIndex(4)
	s.mu.Unlock()
	in := trInput(t, trNodes(), txs)
	in.recent, in.relays, in.passedFrom = recent, relays, from
	got := buildAreaTraffic(in).passedOn.byPK
	if len(got) != 2 || got[a] != (nodeAreaRelay{Relayed: 2, PassedOn: 1}) || got[b] != (nodeAreaRelay{Relayed: 4}) {
		t.Errorf("totals = %+v, want aa01 1 of 2 and bb02 0 of 4", got)
	}
}

// #1852: the node page's relay numbers are measurements, not badges, so
// nodeBadges.enabled false keeps them; only the badges themselves go.
func TestNodeRelayTotalsStayWithBadgesOff1852(t *testing.T) {
	cfg := cfg1002()
	off := false
	cfg.NodeBadges = &NodeBadgesConfig{Enabled: &off}
	w := poWorld(t, cfg)
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	w.store.passedOn.Store(&passedOnCounts{byPK: map[string]nodeAreaRelay{
		pk1002(n1002AarN): {Relayed: 2, PassedOn: 1},
	}})
	w.overview("kommune=0751")
	r := w.get("/api/nodes/" + pk1002(n1002AarN))
	if r.Code != 200 {
		t.Fatalf("node: %s", r.Body)
	}
	if want := `"area_relay_24h":{"relayed":2,"passedOn":1}`; !strings.Contains(r.Body.String(), want) {
		t.Errorf("badges off: node lacks %s", want)
	}
	if r := w.get("/api/analytics/node-badges"); r.Code != 404 {
		t.Errorf("badges off: node-badges answered %d, want 404", r.Code)
	}
}

// #1863: a repeater the site hides by its key while its node page is
// served shows no relay totals. Aarhus C's node name is visible, so the
// area pass (identityHidden over the node name) keeps its totals and the
// node page serves it; its observer name is hidden, which hides its key
// (the hidden-identity snapshot, #1023 M1). nodeAreaRelay's hidesIdentity
// is what keeps its totals off the page.
func TestNodeRelayTotalsHiddenIdentity1863(t *testing.T) {
	cfg := cfg1002()
	w := newWorld1002(t, cfg, seedM2, func(t *testing.T, db *DB, now time.Time) {
		mustExec(t, db, `UPDATE observers SET name = 'zzHidden obs' WHERE id = ?`, pk1002(n1002AarC))
	})
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	w.store.passedOn.Store(&passedOnCounts{byPK: map[string]nodeAreaRelay{
		pk1002(n1002AarN): {Relayed: 2, PassedOn: 1},
		pk1002(n1002AarC): {Relayed: 3, PassedOn: 2},
	}})
	w.overview("kommune=0751")
	read := func(n int) string {
		t.Helper()
		r := w.get("/api/nodes/" + pk1002(n))
		if r.Code != 200 {
			t.Fatalf("node %d: %d %s", n, r.Code, r.Body)
		}
		return r.Body.String()
	}
	if want := `"area_relay_24h":{"relayed":2,"passedOn":1}`; !strings.Contains(read(n1002AarN), want) {
		t.Fatalf("the pass is not published: Aarhus N lacks %s", want)
	}
	if body := read(n1002AarC); strings.Contains(body, "area_relay_24h") {
		t.Errorf("a repeater with a hidden key shows relay totals: %s", body)
	}
}
