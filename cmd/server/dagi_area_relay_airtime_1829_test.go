package main

// #1829 M2: Analytics › Areas (DAGI), the card of a kommune lists its
// repeaters' seen relay airtime ("Seen relay airtime, at least"): the
// repeater relay pass's 24 h estimate (EstAirtimePct24h, the formula of the
// Airtime tab and Relay Airtime Share), the observers that saw each one
// relay, and a repeater-observer's own reported transmit airtime.

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/lora"
)

// The repeaters of these tests: Aarhus positions, distinct wire prefixes.
var (
	r1829A     = strings.Repeat("a1", 32)        // relays a lot, also an observer that reports its airtime
	r1829B     = strings.Repeat("b2", 32)        // relays the most
	r1829C     = strings.Repeat("c3", 32)        // relays little in the window, much outside it and on direct routes
	r1829Hid   = strings.Repeat("d4", 32)        // hidden name prefix
	r1829Black = strings.Repeat("e5", 32)        // blacklisted
	r1829AmbA  = "f6" + strings.Repeat("a0", 31) // shares the 1-byte prefix f6 with AmbB
	r1829AmbB  = "f6" + strings.Repeat("b0", 31)
)

// The observers: Aarhus C (upper-case IDs, as addTx), Aarhus N, Kbh K, an
// observer-blacklisted one, and repeater A.
var (
	o1829AarC  = strings.ToUpper(pk1002(n1002AarC))
	o1829AarN  = pk1002(n1002AarN)
	o1829Kbh   = pk1002(n1002KbhK)
	o1829Black = pk1002(n1002ObsBlack)
	o1829A     = strings.ToUpper(r1829A)
)

// The share repeater A reports for itself (observer_metrics tx_air_secs).
const reported1829Pct = 3.0

func cfg1829() *Config {
	c := cfg1002()
	c.NodeBlacklist = append(c.NodeBlacklist, r1829Black)
	return c
}

// seed1829 adds the repeaters, repeater A as a listed observer, and A's
// cumulative transmit counter every 5 minutes over the last 24 h, rising
// at reported1829Pct.
func seed1829(t *testing.T, db *DB, now time.Time) {
	for i, r := range []struct{ pk, name string }{
		{r1829A, "Relay A"}, {r1829B, "Relay B"}, {r1829C, "Relay C"}, {r1829Hid, "zzHidden relay"},
		{r1829Black, "Black relay"}, {r1829AmbA, "Amb A"}, {r1829AmbB, "Amb B"},
	} {
		mustExec(t, db, `INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, ?, ?, '2025-01-01T00:00:00Z')`,
			r.pk, r.name, 56.150+float64(i)*0.002, 10.200, now.Add(-time.Minute).Format(time.RFC3339))
	}
	mustExec(t, db, `INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, 'Relay A obs', 'AAR', ?, '2026-01-01T00:00:00Z')`,
		o1829A, now.Add(-time.Minute).Format(time.RFC3339))
	const step = 5 * time.Minute
	secs := 1000
	for at := now.Add(-23*time.Hour - 55*time.Minute); !at.After(now.Add(-time.Minute)); at = at.Add(step) {
		mustExec(t, db, `INSERT INTO observer_metrics (observer_id, timestamp, tx_air_secs) VALUES (?, ?, ?)`, o1829A, at.Format(time.RFC3339), secs)
		secs += int(step.Seconds() * reported1829Pct / 100)
	}
}

// obs1829 is one observation: its observer and its own path.
type obs1829 struct {
	observer string
	path     []string
}

// spec1829 is one group of identical transmissions: what the direct count
// reads, and what addRelayTx1829 puts into the store.
type spec1829 struct {
	n     int           // transmissions
	ago   time.Duration // the first one's age; each next one a minute younger
	bytes int
	route int
	obs   []obs1829
}

// addRelayTx1829 adds one transmission the way ingest leaves it: the
// longest observed path is the display path, every observed hop is in the
// path-hop index (live resolved-path indexing does this for the resolvable
// ones).
func (w *world1002) addRelayTx1829(ago time.Duration, bytes, route int, obs []obs1829) {
	w.t.Helper()
	id := w.nextID
	w.nextID++
	ts := w.now.Add(-ago).Format(time.RFC3339)
	pt, rt := PayloadGRP_TXT, route
	tx := &StoreTx{ID: id, Hash: fmt.Sprintf("1829%012x", id), FirstSeen: ts, LatestSeen: ts, RawHex: strings.Repeat("00", bytes),
		PayloadType: &pt, RouteType: &rt}
	var display []string
	for _, o := range obs {
		if len(o.path) > len(display) {
			display = o.path
		}
	}
	pj, _ := json.Marshal(display)
	tx.PathJSON = string(pj)
	for i, o := range obs {
		opj, _ := json.Marshal(o.path)
		tx.Observations = append(tx.Observations, &StoreObs{ID: id*10 + i, TransmissionID: id, ObserverID: o.observer, ObserverName: "obs", Timestamp: ts, PathJSON: string(opj)})
	}
	s := w.store
	s.mu.Lock()
	i := len(s.packets)
	for i > 0 && s.packets[i-1].FirstSeen > ts {
		i--
	}
	s.packets = append(s.packets, nil)
	copy(s.packets[i+1:], s.packets[i:])
	s.packets[i] = tx
	s.byTxID[id] = tx
	indexed := map[string]bool{}
	for _, o := range obs {
		for _, hop := range o.path {
			k := strings.ToLower(hop)
			if !indexed[k] {
				indexed[k] = true
				s.byPathHop[k] = append(s.byPathHop[k], tx)
			}
		}
	}
	s.mu.Unlock()
}

// specs1829 is the traffic of the main world. Max-size frames (255 bytes)
// so that a few hundred transmissions reach the 0.5 % list limit.
func specs1829() []spec1829 {
	return []spec1829{
		// A then B; Aarhus C sees both (the display path), Aarhus N only A.
		{n: 400, ago: 20 * time.Hour, bytes: 255, route: RouteFlood, obs: []obs1829{{o1829AarC, []string{"A1", "B2"}}, {o1829AarN, []string{"a1"}}}},
		// B: Kbh K, the blacklisted observer, repeater A, and Aarhus C twice
		// (counted once).
		{n: 250, ago: 12 * time.Hour, bytes: 255, route: RouteFlood, obs: []obs1829{{o1829Kbh, []string{"B2"}}, {o1829Black, []string{"B2"}}, {o1829A, []string{"B2"}}, {o1829AarC, []string{"B2"}}, {o1829AarC, []string{"B2"}}}},
		// C in the window: far below the limit.
		{n: 20, ago: 6 * time.Hour, bytes: 255, route: RouteFlood, obs: []obs1829{{o1829AarC, []string{"C3"}}}},
		// C outside the window, and on a direct route (a planned path, no
		// relay evidence): either alone would list C, and add its observer.
		{n: 400, ago: 25*time.Hour + 400*time.Minute, bytes: 255, route: RouteFlood, obs: []obs1829{{o1829Kbh, []string{"C3"}}}},
		{n: 320, ago: 8 * time.Hour, bytes: 255, route: RouteDirect, obs: []obs1829{{o1829AarN, []string{"C3"}}}},
		// The ambiguous 1-byte f6: credited to nobody. Its 2-byte f6a0 is A's.
		{n: 400, ago: 10 * time.Hour, bytes: 255, route: RouteFlood, obs: []obs1829{{o1829AarC, []string{"F6"}}}},
		{n: 350, ago: 9 * time.Hour, bytes: 255, route: RouteFlood, obs: []obs1829{{o1829AarN, []string{"F6A0"}}}},
		// The hidden and the blacklisted repeater.
		{n: 400, ago: 7 * time.Hour, bytes: 255, route: RouteFlood, obs: []obs1829{{o1829AarC, []string{"D4", "E5"}}}},
	}
}

func newWorld1829(t *testing.T, specs []spec1829) *world1002 {
	t.Helper()
	w := newWorld1002(t, cfg1829(), seed1829)
	for _, sp := range specs {
		for i := 0; i < sp.n; i++ {
			w.addRelayTx1829(sp.ago-time.Duration(i)*time.Minute, sp.bytes, sp.route, sp.obs)
		}
	}
	return w
}

// direct1829 is one repeater's row counted straight from the specs.
type direct1829 struct {
	pk        string
	pct       float64
	observers int
}

// directCount1829 counts seen relay airtime per repeater from the specs
// alone, with none of the server's code: a flood observation's hop names a
// repeater when it is that repeater's prefix and no other node's (f6 is
// both Amb A's and Amb B's); the 24 h before now; each transmission once
// per repeater (time on air × 1); a visible observer once per repeater.
// Hidden and blacklisted repeaters, and the blacklisted observer, are left
// out.
func directCount1829(t *testing.T, w *world1002, specs []spec1829) []direct1829 {
	unique := map[string]string{"a1": r1829A, "b2": r1829B, "c3": r1829C, "f6a0": r1829AmbA, "f6b0": r1829AmbB, "d4": r1829Hid, "e5": r1829Black}
	visible := map[string]bool{r1829A: true, r1829B: true, r1829C: true, r1829AmbA: true, r1829AmbB: true}
	hiddenObserver := map[string]bool{strings.ToLower(o1829Black): true}
	preset := w.store.resolveLoRaPreset()
	airtime := map[string]time.Duration{}
	observers := map[string]map[string]bool{}
	for _, sp := range specs {
		toa := lora.TimeOnAir(sp.bytes, preset)
		for i := 0; i < sp.n; i++ {
			age := sp.ago - time.Duration(i)*time.Minute
			if sp.route != RouteFlood || age >= 24*time.Hour {
				continue
			}
			credited := map[string]bool{}
			for _, o := range sp.obs {
				for _, hop := range o.path {
					pk := unique[strings.ToLower(hop)]
					if pk == "" || !visible[pk] {
						continue
					}
					if !credited[pk] {
						credited[pk] = true
						airtime[pk] += toa
					}
					if id := strings.ToLower(o.observer); !hiddenObserver[id] {
						if observers[pk] == nil {
							observers[pk] = map[string]bool{}
						}
						observers[pk][id] = true
					}
				}
			}
		}
	}
	var out []direct1829
	for pk, d := range airtime {
		pct := math.Round(float64(d)/float64(24*time.Hour)*100*1e4) / 1e4
		if pct >= 0.5 {
			out = append(out, direct1829{pk: pk, pct: pct, observers: len(observers[pk])})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].pct > out[j].pct })
	return out
}

// The list on the card equals the direct count: the same repeaters, order,
// airtime and observer counts. C (below the limit in the window), the
// hidden and the blacklisted repeater and Amb B (only the ambiguous f6)
// are not in it.
func TestDagiRelayAirtime1829MatchesDirectCount(t *testing.T) {
	specs := specs1829()
	w := newWorld1829(t, specs)
	want := directCount1829(t, w, specs)
	if len(want) != 3 || want[0].pk != r1829B || want[1].pk != r1829A || want[2].pk != r1829AmbA {
		t.Fatalf("the specs do not give B, A, Amb A: %+v", want)
	}
	ov := w.overview("kommune=0751")
	if ov.RelayAirtime == nil {
		t.Fatal("no relayAirtime on a kommune")
	}
	got := ov.RelayAirtime.Repeaters
	if len(got) != len(want) {
		t.Fatalf("%d repeaters %+v, want %d %+v", len(got), got, len(want), want)
	}
	for i := range want {
		g := got[i]
		if g.PublicKey != want[i].pk || g.SeenAirtimePct != want[i].pct || g.Observers != want[i].observers {
			t.Errorf("row %d = %s %.4f%% %d observers, want %s %.4f%% %d", i, g.PublicKey[:4], g.SeenAirtimePct, g.Observers,
				want[i].pk[:4], want[i].pct, want[i].observers)
		}
	}
	if got[0].Name != "Relay B" {
		t.Errorf("name %q", got[0].Name)
	}
	if ov.RelayAirtime.MinPct != 0.5 || ov.RelayAirtime.WindowHours != 24 {
		t.Errorf("limit %v, window %v h, want 0.5 and 24", ov.RelayAirtime.MinPct, ov.RelayAirtime.WindowHours)
	}
	if _, err := time.Parse(time.RFC3339, ov.RelayAirtime.WindowTo); err != nil {
		t.Errorf("windowTo %q: %v", ov.RelayAirtime.WindowTo, err)
	}
	// The same figure as the node list's (one formula, one pass).
	info := w.store.GetRepeaterRelayInfoMap(24)
	for _, g := range got {
		if info[g.PublicKey].EstAirtimePct24h != g.SeenAirtimePct {
			t.Errorf("%s: card %.4f, est_airtime_pct_24h %.4f", g.Name, g.SeenAirtimePct, info[g.PublicKey].EstAirtimePct24h)
		}
	}
}

// The relay pass records, per key, the observers whose own flood path
// named it in the airtime window: a display-path observer each, an
// observer once however often it saw it, never one of a direct route or
// from outside the window. The pass records every observer; the area
// card leaves the hidden ones out.
func TestRelayPassObservers1829(t *testing.T) {
	w := newWorld1829(t, specs1829())
	snap := w.store.computeRepeaterRelaySnapshot(24)
	low := func(ids ...string) []string {
		out := make([]string, len(ids))
		for i, id := range ids {
			out[i] = strings.ToLower(id)
		}
		sort.Strings(out)
		return out
	}
	cases := []struct {
		pk   string
		want []string
	}{
		{r1829A, low(o1829AarC, o1829AarN)},
		{r1829B, low(o1829AarC, o1829Kbh, o1829Black, o1829A)},
		{r1829C, low(o1829AarC)}, // the in-window flood packets only
		{r1829AmbA, low(o1829AarN)},
		{r1829AmbB, nil},
	}
	for _, c := range cases {
		if got := snap.relayObservers[c.pk]; !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s observers %v, want %v", c.pk[:4], got, c.want)
		}
	}
}

// A repeater's own advert is not something it relayed: a path that names
// its sender (a neighbour with the same short prefix does that) adds
// neither airtime nor an observer, also where nobody else saw it relay.
func TestRelayPassOwnAdvertAddsNoObserver1829(t *testing.T) {
	w := newWorld1829(t, specs1829())
	before := w.store.computeRepeaterRelaySnapshot(24)
	w.addRelayTx1829(time.Hour, 120, RouteFlood, []obs1829{{o1829Kbh, []string{"A1", "C3"}}})
	advert := w.store.byTxID[w.nextID-1]
	pt := PayloadADVERT
	advert.PayloadType, advert.DecodedJSON = &pt, `{"pubKey":"`+r1829A+`"}`
	after := w.store.computeRepeaterRelaySnapshot(24)
	if got, want := after.relayObservers[r1829A], before.relayObservers[r1829A]; !reflect.DeepEqual(got, want) {
		t.Errorf("the sender's observers %v, want %v", got, want)
	}
	if got, want := after.info[r1829A].EstAirtimePct24h, before.info[r1829A].EstAirtimePct24h; got != want {
		t.Errorf("the sender's airtime %.4f, want %.4f", got, want)
	}
	// The same advert counts for C, which did relay it.
	if got := after.relayObservers[r1829C]; len(got) != len(before.relayObservers[r1829C])+1 {
		t.Errorf("the relay's observers %v, want one more than %v", got, before.relayObservers[r1829C])
	}
}

// Fewer than three observers is what the card marks: A has two, Amb A one,
// B three (the blacklisted observer is not counted).
func TestDagiRelayAirtime1829ObserverCounts(t *testing.T) {
	w := newWorld1829(t, specs1829())
	got := map[string]int{}
	for _, r := range w.overview("kommune=0751").RelayAirtime.Repeaters {
		got[r.PublicKey] = r.Observers
	}
	if got[r1829B] != 3 || got[r1829A] != 2 || got[r1829AmbA] != 1 {
		t.Errorf("observers B %d, A %d, Amb A %d; want 3, 2, 1", got[r1829B], got[r1829A], got[r1829AmbA])
	}
}

// A repeater that is itself an observer carries the transmit airtime it
// reports (its observer_metrics counter over the last 24 h), beside the
// seen figure; the others carry none.
func TestDagiRelayAirtime1829ObserverReport(t *testing.T) {
	w := newWorld1829(t, specs1829())
	for _, r := range w.overview("kommune=0751").RelayAirtime.Repeaters {
		switch r.PublicKey {
		case r1829A:
			if r.ReportedTxAirtimePct == nil || *r.ReportedTxAirtimePct != reported1829Pct {
				t.Errorf("A reported %v, want %v", r.ReportedTxAirtimePct, reported1829Pct)
			}
			if r.ReportedHours == nil || *r.ReportedHours < 23.5 || *r.ReportedHours > 24 {
				t.Errorf("A reported over %v h, want the 24 h it has samples for", r.ReportedHours)
			}
		default:
			if r.ReportedTxAirtimePct != nil || r.ReportedHours != nil {
				t.Errorf("%s is no observer, reported %v over %v h", r.Name, r.ReportedTxAirtimePct, r.ReportedHours)
			}
		}
	}
}

// An observer whose identity is hidden (here by its listed name) reports
// nothing on the card, though the repeater stays listed by its seen figure.
func TestDagiRelayAirtime1829HiddenObserverReportsNothing(t *testing.T) {
	specs := specs1829()
	w := newWorld1002(t, cfg1829(), seed1829, func(t *testing.T, db *DB, now time.Time) {
		mustExec(t, db, `UPDATE observers SET name = 'zzHidden obs' WHERE id = ?`, o1829A)
	})
	for _, sp := range specs {
		for i := 0; i < sp.n; i++ {
			w.addRelayTx1829(sp.ago-time.Duration(i)*time.Minute, sp.bytes, sp.route, sp.obs)
		}
	}
	listed := false
	for _, r := range w.overview("kommune=0751").RelayAirtime.Repeaters {
		if r.PublicKey == r1829A {
			listed = true
			if r.ReportedTxAirtimePct != nil {
				t.Errorf("hidden observer's report shown: %v", *r.ReportedTxAirtimePct)
			}
		}
		if r.PublicKey == r1829B && r.Observers != 2 {
			t.Errorf("B observers %d, want 2 (A's observer identity is hidden)", r.Observers)
		}
	}
	if !listed {
		t.Error("A left out; only its observer identity is hidden")
	}
}

// Hidden and blacklisted repeaters are in no list and no count, also when
// their seen airtime is the highest, and a hidden one is not hinted at by
// the number of rows.
func TestDagiRelayAirtime1829HiddenLeftOut(t *testing.T) {
	w := newWorld1829(t, specs1829())
	body := w.get("/api/analytics/dagi-area?kommune=0751").Body.String()
	for _, k := range []string{r1829Hid, r1829Black, "zzHidden relay", "Black relay"} {
		if strings.Contains(strings.ToLower(body), strings.ToLower(k)) {
			t.Errorf("answer names %q", k)
		}
	}
	// Their seen airtime is far above the limit: only visibility keeps
	// them out.
	info := w.store.GetRepeaterRelayInfoMap(24)
	if info[r1829Hid].EstAirtimePct24h < 0.5 {
		t.Fatalf("the hidden repeater's seen airtime %.4f is under the limit; the test proves nothing", info[r1829Hid].EstAirtimePct24h)
	}
	if n := len(w.overview("kommune=0751").RelayAirtime.Repeaters); n != 3 {
		t.Errorf("%d rows, want 3", n)
	}
}

// Limits: a repeater at 0.5 % is listed, one just under it is not; equal
// airtime is ordered by name, then key. Fed through the published relay
// pass, as the recomputer leaves it.
func TestDagiRelayAirtime1829Limits(t *testing.T) {
	w := newWorld1002(t, cfg1829(), seed1829)
	publish1829(w.store, map[string]RepeaterRelayInfo{
		r1829A:    {EstAirtimePct24h: 0.5},
		r1829B:    {EstAirtimePct24h: 0.4999},
		r1829C:    {EstAirtimePct24h: 2},
		r1829AmbA: {EstAirtimePct24h: 2},
		r1829Hid:  {EstAirtimePct24h: 9},
	}, map[string][]string{
		r1829A:    {strings.ToLower(o1829AarC)},
		r1829B:    {strings.ToLower(o1829AarC)},
		r1829C:    {strings.ToLower(o1829AarC), strings.ToLower(o1829AarN)},
		r1829AmbA: {strings.ToLower(o1829AarC), strings.ToLower(o1829AarN), o1829Kbh},
		r1829Hid:  {strings.ToLower(o1829AarC)},
	})
	got := w.overview("kommune=0751").RelayAirtime.Repeaters
	var names []string
	for _, r := range got {
		names = append(names, r.Name)
	}
	if want := []string{"Amb A", "Relay C", "Relay A"}; !reflect.DeepEqual(names, want) {
		t.Errorf("listed %v, want %v", names, want)
	}
	if len(got) == 3 && (got[0].Observers != 3 || got[1].Observers != 2 || got[2].Observers != 1) {
		t.Errorf("observers %d, %d, %d, want 3, 2, 1", got[0].Observers, got[1].Observers, got[2].Observers)
	}
}

// A repeater seen relaying only by hidden observers is left out: listed
// with no observer, it would hint that a hidden one is near it.
func TestDagiRelayAirtime1829OnlyHiddenObserversLeftOut(t *testing.T) {
	w := newWorld1002(t, cfg1829(), seed1829)
	publish1829(w.store, map[string]RepeaterRelayInfo{
		r1829A: {EstAirtimePct24h: 3},
		r1829B: {EstAirtimePct24h: 1},
		r1829C: {EstAirtimePct24h: 2},
	}, map[string][]string{
		r1829A: {strings.ToLower(o1829Black)},
		r1829B: {strings.ToLower(o1829Black), strings.ToLower(o1829AarN)},
	})
	got := w.overview("kommune=0751").RelayAirtime.Repeaters
	if len(got) != 1 || got[0].PublicKey != r1829B || got[0].Observers != 1 {
		t.Errorf("listed %+v, want only B with one observer", got)
	}
}

// No relay data at all: the kommune has the block with an empty list
// ([] in JSON, not null); other layers have no block.
func TestDagiRelayAirtime1829NoData(t *testing.T) {
	w := newWorld1002(t, cfg1829(), seed1829)
	body := w.get("/api/analytics/dagi-area?kommune=0751").Body.String()
	if !strings.Contains(body, `"relayAirtime":{`) || !strings.Contains(body, `"repeaters":[]`) {
		t.Errorf("kommune without relay data: %s", excerpt1829(body, "relayAirtime"))
	}
	for _, q := range []string{"postnr=8000", "dkregion=1082"} {
		if ov := w.overview(q); ov.RelayAirtime != nil {
			t.Errorf("%s has relayAirtime %+v; only a kommune's card lists it", q, ov.RelayAirtime)
		}
	}
}

// A kommune with no repeater at all (Odense: no node in the fixture) has
// the block and an empty list, also with traffic elsewhere.
func TestDagiRelayAirtime1829AreaWithoutRepeaters(t *testing.T) {
	w := newWorld1829(t, specs1829())
	ov := w.overview("kommune=0461")
	if ov.Row.Repeaters != 0 {
		t.Fatalf("Odense has %d repeaters in the fixture", ov.Row.Repeaters)
	}
	if ov.RelayAirtime == nil || ov.RelayAirtime.Repeaters == nil || len(ov.RelayAirtime.Repeaters) != 0 {
		t.Errorf("Odense relayAirtime %+v, want an empty list", ov.RelayAirtime)
	}
}

// publish1829 stands in for the recomputer: a relay pass published with
// these figures.
func publish1829(s *PacketStore, info map[string]RepeaterRelayInfo, observers map[string][]string) {
	snap := &repeaterRelaySnapshot{info: info, relayObservers: observers, generatedAt: time.Now().UTC()}
	s.repeaterEnrichMu.Lock()
	s.repeaterRelayCache = info
	s.repeaterRelaySnapshot = snap
	s.repeaterEnrichMu.Unlock()
}

func excerpt1829(body, key string) string {
	i := strings.Index(body, key)
	if i < 0 {
		return "(no " + key + ")"
	}
	end := i + 200
	if end > len(body) {
		end = len(body)
	}
	return body[i:end]
}

// BenchmarkDagiAreaStats2K5_140KRelayAirtime1829 is the DAGI pass of
// BenchmarkDagiAreaStats2K5_140KPassedOn with a published relay pass that
// lists every node (1 % seen airtime, three observers): the worst case
// for the lists. Compare with BenchmarkDagiAreaStats2K5_140KPassedOn.
func BenchmarkDagiAreaStats2K5_140KRelayAirtime1829(b *testing.B) {
	store := perfWorld1002(b, 2500, 140000)
	nodes, _ := store.getCachedNodesAndPM()
	byPK := make(map[string]nodeAreaRelay, len(nodes))
	info := make(map[string]RepeaterRelayInfo, len(nodes))
	seen := make(map[string][]string, len(nodes))
	for i := range nodes {
		pk := strings.ToLower(nodes[i].PublicKey)
		byPK[pk] = nodeAreaRelay{Relayed: i%500 + 1, PassedOn: int32(i%500 + 1)}
		info[pk] = RepeaterRelayInfo{EstAirtimePct24h: 1 + float64(i%100)/100}
		seen[pk] = []string{strings.ToLower(nodes[(i+1)%len(nodes)].PublicKey), strings.ToLower(nodes[(i+2)%len(nodes)].PublicKey), strings.ToLower(nodes[(i+3)%len(nodes)].PublicKey)}
	}
	store.passedOn.Store(&passedOnCounts{byPK: byPK})
	publish1829(store, info, seen)
	b.ReportAllocs()
	b.ResetTimer()
	var st *dagiAreaStats
	for i := 0; i < b.N; i++ {
		st = store.computeDagiAreaStats(store.dagiAreaClock())
	}
	listed := 0
	for si := range st.rows {
		listed += len(st.rows[si].relayAirtime)
	}
	if listed == 0 {
		b.Fatal("no repeater listed")
	}
	b.ReportMetric(float64(listed), "listed")
}
