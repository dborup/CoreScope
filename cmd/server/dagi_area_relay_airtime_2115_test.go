package main

// #2115: one rule for the seen relay airtime figure. The kommune's list
// names every visible repeater the node answers give at least the limit,
// with their figure; a count of the observers it may show is carried only
// when there is one, so a row says no more about observers than the node
// answers do.

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"
)

// specs2115 is the 1829 traffic plus repeater Amb B (by its 2-byte
// prefix) seen relaying a lot, but only by the observer-blacklisted
// observer: the node answers give it a figure, and no observer the page may
// show saw it.
func specs2115() []spec1829 {
	return append(specs1829(),
		spec1829{n: 400, ago: 5 * time.Hour, bytes: 255, route: RouteFlood, obs: []obs1829{{o1829Black, []string{"F6B0"}}}})
}

// airtimeRow2115 is one row of the raw answer: Observers is nil when the
// field is absent.
type airtimeRow2115 struct {
	PublicKey      string  `json:"publicKey"`
	Name           string  `json:"name"`
	SeenAirtimePct float64 `json:"seenAirtimePct"`
	Observers      *int    `json:"observers"`
}

func (w *world1002) airtimeRows2115(q string) map[string]airtimeRow2115 {
	w.t.Helper()
	var resp struct {
		RelayAirtime struct {
			Repeaters []airtimeRow2115 `json:"repeaters"`
		} `json:"relayAirtime"`
	}
	dagiGetJSON(w.t, w.router, "/api/analytics/dagi-area?"+q, &resp)
	out := map[string]airtimeRow2115{}
	for _, r := range resp.RelayAirtime.Repeaters {
		out[r.PublicKey] = r
	}
	return out
}

// nodeAirtime2115 is est_airtime_pct_24h as GET /api/nodes/{pk} gives it;
// ok false when the node answers 404 or carries no figure.
func (w *world1002) nodeAirtime2115(pk string) (float64, bool) {
	w.t.Helper()
	rec := w.get("/api/nodes/" + pk)
	if rec.Code != 200 {
		return 0, false
	}
	var resp struct {
		Node struct {
			Pct *float64 `json:"est_airtime_pct_24h"`
		} `json:"node"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		w.t.Fatalf("node %s: %v", pk, err)
	}
	if resp.Node.Pct == nil {
		return 0, false
	}
	return *resp.Node.Pct, true
}

// One rule for the figure: every repeater of the kommune's card list is in
// the airtime list exactly when its node answer gives at least the limit,
// with the node answer's figure. A repeater no observer the page may show
// saw relaying is listed without an observer count, so the list says no
// more about observers than the node answer does.
func TestDagiRelayAirtime2115ListAgreesWithNodeAnswer(t *testing.T) {
	w := newWorld1829(t, specs2115())
	rows := w.airtimeRows2115("kommune=0751")
	repeaters := w.areaNodes("layer=kommune&key=0751&kind=repeaters")
	if repeaters.Total == 0 {
		t.Fatal("no repeaters on the card")
	}
	checked := 0
	for _, r := range repeaters.Rows {
		pct, ok := w.nodeAirtime2115(r.PublicKey)
		row, listed := rows[r.PublicKey]
		switch {
		case ok && pct >= dagiRelayAirtimeMinPct && !listed:
			t.Errorf("%s: the node answer gives %.4f %%, the list leaves it out", r.Name, pct)
		case listed && (!ok || pct < dagiRelayAirtimeMinPct):
			t.Errorf("%s: listed with %.4f %%, the node answer gives %.4f (%v)", r.Name, row.SeenAirtimePct, pct, ok)
		case listed && math.Abs(row.SeenAirtimePct-pct) > 1e-9:
			t.Errorf("%s: listed with %.6f %%, the node answer gives %.6f", r.Name, row.SeenAirtimePct, pct)
		}
		if listed {
			checked++
		}
	}
	if checked < 4 {
		t.Errorf("%d repeaters listed; the test wants A, B, Amb A and Amb B", checked)
	}
	ambB, ok := rows[r1829AmbB]
	if !ok {
		t.Fatal("Amb B is not listed")
	}
	if ambB.Observers != nil {
		t.Errorf("Amb B, seen only by a blacklisted observer, carries an observer count %d", *ambB.Observers)
	}
	// The others keep their counts of observers the page may show (the
	// blacklisted one is never counted).
	for pk, want := range map[string]int{r1829A: 2, r1829B: 3, r1829AmbA: 1} {
		if got := rows[pk].Observers; got == nil || *got != want {
			t.Errorf("%s observers %v, want %d", rows[pk].Name, got, want)
		}
	}
}

// The same rule with nothing to show at all: a repeater whose figure no
// observer backs (none recorded) is listed without a count too, so a row
// without a count does not say why.
func TestDagiRelayAirtime2115NoObserverNoCount(t *testing.T) {
	w := newWorld1002(t, cfg1829(), seed1829)
	publish1829(w.store, map[string]RepeaterRelayInfo{
		r1829A: {EstAirtimePct24h: 3},
		r1829B: {EstAirtimePct24h: 1},
		r1829C: {EstAirtimePct24h: 2},
	}, map[string][]string{
		r1829A: {strings.ToLower(o1829Black)},
		r1829B: {strings.ToLower(o1829Black), strings.ToLower(o1829AarN)},
	})
	rows := w.airtimeRows2115("kommune=0751")
	if len(rows) != 3 {
		t.Fatalf("listed %v, want A, B and C", rows)
	}
	for pk, want := range map[string]int{r1829A: 0, r1829B: 1, r1829C: 0} {
		got := rows[pk].Observers
		if want == 0 && got != nil || want > 0 && (got == nil || *got != want) {
			t.Errorf("%s observers %v, want %d (0: absent)", rows[pk].Name, got, want)
		}
	}
	body := w.get("/api/analytics/dagi-area?kommune=0751").Body.String()
	block := body[strings.Index(body, `"relayAirtime"`):]
	block = block[:strings.Index(block, "]")]
	if strings.Contains(block, `"observers":0`) || strings.Count(block, `"observers":`) != 1 {
		t.Errorf("a zero observer count is served: %s", excerpt1829(body, "relayAirtime"))
	}
}
