package main

// #1230 — Areas (DAGI): a card count's nodes, GET
// /api/analytics/dagi-area/nodes?layer=&key=&kind= (dagi_area_nodes.go).
// The list and the card count come from one predicate per kind on the same
// published pass, so len(list) == count by construction; these tests pin
// it for every kind and every area.

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const (
	n1230Silent  = 101 // companion, Aarhus, silent (no observer credit)
	n1230New7d   = 102 // companion, Aarhus, first seen exactly 7 days ago: new
	n1230Old7d   = 103 // companion, Aarhus, first seen 7 days and 1 s ago: not new
	n1230Other   = 104 // role "gateway", Aarhus: other roles
	n1230Bulk    = 200 // 200..: extra Aarhus companions for the cap test
	n1230BulkMax = 40
)

// seed1230 adds the #1230 nodes to the #1002 world.
func seed1230(bulk int) func(t *testing.T, db *DB, now time.Time) {
	return func(t *testing.T, db *DB, now time.Time) {
		add := func(n int, name, role string, lastSeen, first time.Duration) {
			mustExec(t, db, `INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				pk1002(n), name, role, 56.1561, 10.2031, now.Add(-lastSeen).Format(time.RFC3339), now.Add(-first).Format(time.RFC3339))
		}
		add(n1230Silent, "Aarhus silent", "companion", 2000*time.Hour, 400*24*time.Hour)
		add(n1230New7d, "Aarhus new edge", "companion", time.Minute, dagiAreaNewAge)
		add(n1230Old7d, "Aarhus old edge", "companion", time.Minute, dagiAreaNewAge+time.Second)
		add(n1230Other, "Aarhus gateway", "gateway", time.Minute, 400*24*time.Hour)
		for i := 0; i < bulk; i++ {
			add(n1230Bulk+i, fmt.Sprintf("Aarhus bulk %02d", i), "companion", time.Minute, 400*24*time.Hour)
		}
	}
}

// traffic1230 makes every observer kind show up: visible observers in
// Aarhus and Frederiksberg, hidden ones (blacklisted node, hidden prefix,
// observer blacklist, hidden observer name) that must attribute nothing.
func traffic1230(w *world1002) {
	w.addTx(time.Hour, 2, []obs1002{obsNamed(n1002AarC), obsNamed(n1002Black), obsNamed(n1002Prefix), obsNamed(n1002ObsBlack)}, n1002AarC)
	w.addTx(30*time.Minute, 1, []obs1002{obsNamed(n1002AarN), {node: n1002ObsName, name: "zzHidden observer"}, obsNamed(n1002FrbC)})
	w.addTx(10*time.Minute, 0, []obs1002{obsNamed(n1002AarC)})
	w.addTx(30*time.Hour, 0, []obs1002{obsNamed(n1002AarStale)}) // before the window
}

func cfg1230() *Config { return cfg1002() }

func (w *world1002) areaNodes(q string) DagiAreaNodesResponse {
	w.t.Helper()
	var resp DagiAreaNodesResponse
	dagiGetJSON(w.t, w.router, "/api/analytics/dagi-area/nodes?"+q, &resp)
	return resp
}

// kindCount is a kind's number on the card (public/analytics-dagi-areas.js
// statCards): what the list's length must equal.
func kindCount1230(r DagiAreaRow, kind string) int {
	switch kind {
	case "nodes":
		return r.Nodes
	case "repeaters":
		return r.Repeaters
	case "inactive-repeaters":
		return r.Repeaters - r.ActiveRepeaters
	case "rooms":
		return r.Rooms
	case "companions":
		return r.Companions
	case "sensors":
		return r.Sensors
	case "other":
		return r.OtherRoles
	case "active":
		return r.Active
	case "quiet":
		return r.Degraded + r.Silent
	case "new":
		return r.New7d
	case "observers":
		return r.Observers
	}
	panic("kind " + kind)
}

var kinds1230 = []string{"nodes", "repeaters", "inactive-repeaters", "rooms", "companions", "sensors", "other", "active", "quiet", "new", "observers"}

// The parity test: for every kind and every area of every layer that has a
// node, the list's length and total equal the card's count, read from the
// same published pass (the recomputer runs; the clock ticks per pass, so a
// pass per request would show in generatedAt).
func TestDagiAreaNodesParity1230(t *testing.T) {
	w := newWorld1002(t, cfg1230(), seed1230(0))
	traffic1230(w)
	var tick atomic.Int64
	w.store.dagiAreaNow = func() time.Time { return w.now.Add(time.Duration(tick.Add(1)) * time.Second) }
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	nonzero := map[string]bool{}
	areas := 0
	for _, layer := range []string{"kommune", "landsdel", "region", "postnummer"} {
		cmp := w.comparison(layer)
		for _, row := range cmp.Rows {
			if row.Nodes == 0 {
				continue
			}
			areas++
			for _, kind := range kinds1230 {
				got := w.areaNodes("layer=" + layer + "&key=" + row.Code + "&kind=" + kind)
				want := kindCount1230(row, kind)
				if got.GeneratedAt != cmp.GeneratedAt {
					t.Fatalf("%s %s %s: list from pass %s, card from %s", layer, row.Code, kind, got.GeneratedAt, cmp.GeneratedAt)
				}
				if len(got.Rows) != want || got.Total != want || got.Truncated {
					t.Errorf("%s %s (%s) %s: %d rows, total %d, truncated %v; the card says %d", layer, row.Code, row.Name, kind, len(got.Rows), got.Total, got.Truncated, want)
				}
				if want > 0 {
					nonzero[kind] = true
				}
				if got.Layer != layer || got.Code != row.Code || got.Kind != kind || got.Name != row.Name {
					t.Errorf("identity %+v", got)
				}
				for i := 1; i < len(got.Rows); i++ {
					a, b := got.Rows[i-1], got.Rows[i]
					if a.Name > b.Name || (a.Name == b.Name && a.PublicKey > b.PublicKey) {
						t.Errorf("%s %s %s: not by name at %d: %q, %q", layer, row.Code, kind, i, a.Name, b.Name)
					}
				}
			}
		}
	}
	if areas < 8 {
		t.Errorf("only %d areas with nodes", areas)
	}
	for _, kind := range kinds1230 {
		if !nonzero[kind] {
			t.Errorf("kind %s is 0 in every area: the parity is vacuous", kind)
		}
	}
}

// Quiet rows carry classifyNodeHealth's state, the one the card splits
// into degraded and silent.
func TestDagiAreaNodesQuietState1230(t *testing.T) {
	w := newWorld1002(t, cfg1230(), seed1230(0))
	ov := w.overview("kommune=0751")
	got := w.areaNodes("layer=kommune&key=0751&kind=quiet")
	states := map[string]string{}
	deg, sil := 0, 0
	for _, r := range got.Rows {
		states[r.PublicKey] = r.State
		switch r.State {
		case "degraded":
			deg++
		case "silent":
			sil++
		default:
			t.Errorf("%s: state %q", r.Name, r.State)
		}
	}
	if states[pk1002(n1002AarStale)] != "degraded" || states[pk1002(n1230Silent)] != "silent" {
		t.Errorf("states %v: want Aarhus stale degraded, Aarhus silent silent", states)
	}
	if _, ok := states[pk1002(n1002AarDead)]; ok {
		t.Error("Aarhus quiet is active by observer credit, not quiet")
	}
	if deg != ov.Row.Degraded || sil != ov.Row.Silent {
		t.Errorf("degraded/silent %d/%d, card %d/%d", deg, sil, ov.Row.Degraded, ov.Row.Silent)
	}
	// Only quiet rows carry a state.
	for _, r := range w.areaNodes("layer=kommune&key=0751&kind=nodes").Rows {
		if r.State != "" {
			t.Errorf("nodes row %s has state %q", r.Name, r.State)
		}
	}
	// Rows carry the node's last heard and role.
	for _, r := range got.Rows {
		if r.PublicKey == pk1002(n1002AarStale) && (r.Role != "repeater" || r.LastHeard != w.now.Add(-30*time.Hour).Format(time.RFC3339)) {
			t.Errorf("stale row %+v", r)
		}
	}
}

// The New window's edge: first seen exactly 7 days ago is new, a second
// earlier is not, in the list and the count alike.
func TestDagiAreaNodesNewEdge1230(t *testing.T) {
	w := newWorld1002(t, cfg1230(), seed1230(0))
	got := w.areaNodes("layer=kommune&key=0751&kind=new")
	in := map[string]bool{}
	for _, r := range got.Rows {
		in[r.PublicKey] = true
	}
	if !in[pk1002(n1230New7d)] || in[pk1002(n1230Old7d)] {
		t.Errorf("new: edge %v, a second past %v; want true, false", in[pk1002(n1230New7d)], in[pk1002(n1230Old7d)])
	}
	// The returning room and the old nodes are not new; the phone is.
	if in[pk1002(n1002AarRoom)] || in[pk1002(n1002AarC)] || !in[pk1002(n1002AarComp)] {
		t.Errorf("new set %v", in)
	}
	if ov := w.overview("kommune=0751"); ov.Row.New7d != len(got.Rows) {
		t.Errorf("card new %d, list %d", ov.Row.New7d, len(got.Rows))
	}
}

// Hidden nodes (#1023) and hidden observers are in no list, as in no count.
func TestDagiAreaNodesHidden1230(t *testing.T) {
	w := newWorld1002(t, cfg1230(), seed1230(0))
	traffic1230(w)
	hiddenNode := []string{pk1002(n1002Black), pk1002(n1002Prefix), pk1002(n1002BlackNo), pk1002(n1002BlackDE), pk1002(n1002PrefSea)}
	for _, q := range []string{"layer=kommune&key=0751", "layer=kommune&key=0147", "layer=region&key=1082", "layer=region&key=1084", "layer=postnummer&key=8000"} {
		for _, kind := range kinds1230 {
			for _, r := range w.areaNodes(q + "&kind=" + kind).Rows {
				for _, h := range hiddenNode {
					if strings.EqualFold(r.PublicKey, h) || strings.EqualFold(r.ObserverID, h) {
						t.Errorf("%s %s lists hidden %s", q, kind, r.Name)
					}
				}
				if strings.HasPrefix(r.Name, "zzHidden") || strings.HasPrefix(r.ObserverName, "zzHidden") {
					t.Errorf("%s %s lists a hidden name %+v", q, kind, r)
				}
				if kind == "observers" && (r.PublicKey == pk1002(n1002ObsBlack) || r.PublicKey == pk1002(n1002ObsName)) {
					t.Errorf("%s: hidden observer %s listed", q, r.Name)
				}
			}
		}
	}
	// The observer-blacklisted node is still a node; it is no observer.
	nodes := w.areaNodes("layer=kommune&key=0751&kind=nodes")
	found := false
	for _, r := range nodes.Rows {
		found = found || r.PublicKey == pk1002(n1002ObsBlack)
	}
	if !found {
		t.Error("the observer-blacklisted node is a visible node; it must be listed under Nodes")
	}
	obs := w.areaNodes("layer=kommune&key=0751&kind=observers")
	ids := map[string]string{}
	for _, r := range obs.Rows {
		ids[r.PublicKey] = r.ObserverID
		if r.LastObservation == "" {
			t.Errorf("observer %s without a last observation", r.Name)
		}
	}
	if len(obs.Rows) != 2 || ids[pk1002(n1002AarC)] != strings.ToUpper(pk1002(n1002AarC)) || ids[pk1002(n1002AarN)] == "" {
		t.Errorf("Aarhus observers %v, want C (its raw upper-case ID) and N", ids)
	}
	for _, r := range obs.Rows {
		if r.PublicKey == pk1002(n1002AarC) && r.LastObservation != w.now.Add(-10*time.Minute).Format(time.RFC3339) {
			t.Errorf("Aarhus C last observation %s, want the 10 min one", r.LastObservation)
		}
	}
	if fr := w.areaNodes("layer=kommune&key=0147&kind=observers"); len(fr.Rows) != 1 || fr.Rows[0].PublicKey != pk1002(n1002FrbC) {
		t.Errorf("Frederiksberg observers %+v, want only Frederiksberg C (the other's observer name is hidden)", fr.Rows)
	}
}

// An unknown or missing layer, key or kind is 400, and nothing from the
// request is echoed; DAGI off is 404.
func TestDagiAreaNodesBadRequest1230(t *testing.T) {
	w := newWorld1002(t, cfg1230())
	const evil = "zz<b>evil1230"
	for _, q := range []string{
		"layer=" + evil + "&key=0751&kind=nodes",
		"layer=kommune&key=" + evil + "&kind=nodes",
		"layer=kommune&key=0751&kind=" + evil,
		"layer=kommune&key=9999&kind=nodes",
		"layer=postnummer&key=0751&kind=nodes",
		"key=0751&kind=nodes",
		"layer=kommune&kind=nodes",
		"layer=kommune&key=0751",
		"layer=Kommune&key=0751&kind=nodes",
		"layer=kommune&key=0751&kind=Nodes",
		"layer=kommune&key=0751&kind=degraded",
	} {
		rec := w.get("/api/analytics/dagi-area/nodes?" + q)
		if rec.Code != 400 {
			t.Errorf("%s: %d, want 400", q, rec.Code)
		}
		if body := rec.Body.String(); strings.Contains(body, "evil1230") || strings.Contains(body, "9999") {
			t.Errorf("%s: echoed %s", q, body)
		}
	}
	// A street-postcode member code is its group's area, as on the card.
	if rec := w.get("/api/analytics/dagi-area/nodes?layer=postnummer&key=1050&kind=nodes"); rec.Code != 200 {
		t.Errorf("group key: %d", rec.Code)
	}
	off := newWorld1002(t, dagiOff())
	if c := off.get("/api/analytics/dagi-area/nodes?layer=kommune&key=0751&kind=nodes").Code; c != 404 {
		t.Errorf("DAGI off: %d, want 404", c)
	}
}

// The cap: at most dagiAreaListCap rows, the first ones by name, with the
// total and truncated.
func TestDagiAreaNodesCap1230(t *testing.T) {
	if dagiAreaListCap != 500 {
		t.Errorf("cap %d, want 500 (#1230)", dagiAreaListCap)
	}
	w := newWorld1002(t, cfg1230(), seed1230(n1230BulkMax))
	defer func(c int) { dagiAreaListCap = c }(dagiAreaListCap)
	full := w.areaNodes("layer=kommune&key=0751&kind=companions")
	if full.Truncated || full.Total != len(full.Rows) || full.Total < n1230BulkMax+4 {
		t.Fatalf("uncapped: %d rows, total %d, truncated %v", len(full.Rows), full.Total, full.Truncated)
	}
	dagiAreaListCap = 7
	got := w.areaNodes("layer=kommune&key=0751&kind=companions")
	if len(got.Rows) != 7 || got.Total != full.Total || !got.Truncated || got.Limit != 7 {
		t.Errorf("capped: %d rows, total %d (want %d), truncated %v, limit %d", len(got.Rows), got.Total, full.Total, got.Truncated, got.Limit)
	}
	for i := range got.Rows {
		if got.Rows[i].PublicKey != full.Rows[i].PublicKey {
			t.Errorf("row %d is %s, want the first by name %s", i, got.Rows[i].Name, full.Rows[i].Name)
		}
	}
	dagiAreaListCap = full.Total
	if got := w.areaNodes("layer=kommune&key=0751&kind=companions"); got.Truncated || len(got.Rows) != full.Total {
		t.Errorf("exactly at the cap: %d rows, truncated %v", len(got.Rows), got.Truncated)
	}
}

// The response is a named struct: its JSON keys are the documented ones.
func TestDagiAreaNodesShape1230(t *testing.T) {
	w := newWorld1002(t, cfg1230(), seed1230(0))
	traffic1230(w)
	var raw map[string]json.RawMessage
	dagiGetJSON(t, w.router, "/api/analytics/dagi-area/nodes?layer=kommune&key=0751&kind=observers", &raw)
	for _, k := range []string{"layer", "param", "code", "name", "kind", "generatedAt", "windowFrom", "windowTo", "total", "truncated", "limit", "rows"} {
		if _, ok := raw[k]; !ok {
			t.Errorf("missing %q in %v", k, raw)
		}
	}
	var empty DagiAreaNodesResponse
	dagiGetJSON(t, w.router, "/api/analytics/dagi-area/nodes?layer=kommune&key=0860&kind=nodes", &empty)
	if empty.Rows == nil || len(empty.Rows) != 0 || empty.Total != 0 {
		t.Errorf("an empty area: %+v, want rows []", empty)
	}
}

// Perf: a list at the research's 2,500 nodes / 70K transmissions is
// O(members of the area): the largest area's every kind, best of five.
func TestDagiAreaNodesPerf1230(t *testing.T) {
	if testing.Short() {
		t.Skip("perf")
	}
	store := perfWorld1002(t, 2500, 70000)
	st := store.computeDagiAreaStats(store.dagiAreaClock())
	bigL, bigKey, most := DagiLayer(0), "", -1
	for si := range st.table.slots {
		if c := st.rows[si].nodes; c > most {
			most, bigL, bigKey = c, st.table.slots[si].layer, st.table.slots[si].key
		}
	}
	var best time.Duration
	for i := 0; i < 5; i++ {
		t0 := time.Now()
		for k := range dagiAreaKinds {
			if _, ok := st.areaNodes(bigL, bigKey, k); !ok {
				t.Fatal("no slot")
			}
		}
		if d := time.Since(t0); i == 0 || d < best {
			best = d
		}
	}
	t.Logf("#1230 every kind of %s %s (%d nodes): %v", bigL, bigKey, most, best)
	if best > 20*time.Millisecond {
		t.Errorf("every kind of the largest area took %v, budget 20ms", best)
	}
}
