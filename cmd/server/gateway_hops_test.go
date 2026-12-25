package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
	"github.com/meshcore-analyzer/gateway/gatewaytest"
)

// GET /api/gateway/hops/{pubkey}, what the picker of the
// owner's own route needs, in one call.

// hops reads the hops call for pk, built anew (the base is kept for
// gwHopsCacheTTL).
func (e *routesEnv) hops(pk string, mod ...func(*http.Request)) (int, GatewayHopsResponse, string) {
	e.t.Helper()
	e.g.hops.base = nil
	w := e.req("GET", "/api/gateway/hops/"+pk, "", append([]func(*http.Request){withCookie(e.tok)}, mod...)...)
	var got GatewayHopsResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
	}
	if cc := w.Header().Get("Cache-Control"); w.Code != http.StatusNotFound && cc != "no-store" {
		e.t.Fatalf("Cache-Control %q", cc)
	}
	return w.Code, got, w.Body.String()
}

func prefixesOf(rs []GatewayHopRepeater) []string {
	out := []string{}
	for _, r := range rs {
		out = append(out, r.Prefix)
	}
	return out
}

// Each step of a route: the observer heard m1 directly, m1 and m2 hear
// each other (a graph edge), m2's list names the target; m3 has no
// evidence at all but may still be picked. The target is never a hop.
func TestGatewayHops_TheStepsOfARoute(t *testing.T) {
	e, m1, m2, m3 := ownEnv(t)
	e.exec(`UPDATE nodes SET multibyte_sup = 2 WHERE public_key = ?`, e.target)
	e.heard(m1, 5)
	e.srv.getNeighborGraph().upsertEdge(m1, m2, m2[:4], e.obs, f64(6), time.Unix(1_797_000_100, 0))
	e.listNames(m2, 7, 60, 1_797_000_000)
	code, got, body := e.hops(e.target)
	if code != http.StatusOK {
		t.Fatalf("%d %s", code, body)
	}
	if got.Target != e.target || got.MaxHops != gateway.MaxRouteHops || got.NeedsEvidence {
		t.Fatalf("head: %+v", got)
	}
	if len(got.Observers) != 1 {
		t.Fatalf("observers %+v", got.Observers)
	}
	o := got.Observers[0]
	if o.Observer != gwTestObserver || o.ObserverName != "Bench" || o.HeardTarget || o.Snr != nil ||
		!reflect.DeepEqual(o.Hears, []GatewayHopHeard{{Prefix: "3333", Snr: f64(5)}}) {
		t.Fatalf("observer %+v", o)
	}
	if p := prefixesOf(got.Repeaters); !reflect.DeepEqual(p, []string{"3333", "4444", "5555"}) {
		t.Fatalf("repeaters %v (the target's prefix is never one)", p)
	}
	r1, r2, r3 := got.Repeaters[0], got.Repeaters[1], got.Repeaters[2]
	if r1.Pubkey != m1 || r1.Name != "First" || r1.HearsTarget != nil || r1.Lat == nil || r1.Lon == nil || r3.Pubkey != m3 || r3.HearsTarget != nil {
		t.Fatalf("m1 %+v m3 %+v", r1, r3)
	}
	at := int64(1_797_000_000 - 60)
	if want := (&GatewayHopEvidence{Evidence: gwEvidenceList, Snr: f64(7), EvidenceAt: &at}); r2.Pubkey != m2 || !reflect.DeepEqual(r2.HearsTarget, want) {
		t.Fatalf("m2 %+v", r2)
	}
	edgeAt := int64(1_797_000_100)
	want := []GatewayHopLink{{A: "3333", B: "4444", GatewayHopEvidence: GatewayHopEvidence{Evidence: gwEvidenceGraph, Snr: f64(6), EvidenceAt: &edgeAt}}}
	if !reflect.DeepEqual(got.Links, want) {
		t.Fatalf("links %+v", got.Links)
	}
	// The links' evidence is flat in the JSON.
	if !strings.Contains(body, `"links":[{"a":"3333","b":"4444","evidence":"neighbour_graph","snr":6,"evidenceAt":1797000100}]`) {
		t.Fatalf("links JSON: %s", body)
	}
	// The observer hears the target directly too.
	e.heard(e.target, 4)
	if _, got, _ := e.hops(e.target); !got.Observers[0].HeardTarget || got.Observers[0].Snr == nil || *got.Observers[0].Snr != 4 ||
		!reflect.DeepEqual(got.Observers[0].Hears, []GatewayHopHeard{{Prefix: "3333", Snr: f64(5)}}) {
		t.Fatalf("heard the target, never a hop: %+v", got.Observers[0])
	}
	// A list is stronger evidence than an edge between the same two.
	e.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at, neighbours_answer_at) VALUES (?, ?, ?, 1, ?)`,
		m1, accAID, gwTestObserver, 1_797_000_500)
	e.exec(`INSERT INTO gateway_telemetry_neighbours (pubkey, prefix, heard_secs, snr) VALUES (?, ?, ?, ?)`, m1, m2[:12], 30, -2.5)
	// m2's list names m1 too, weaker: one link for the two.
	e.exec(`INSERT INTO gateway_telemetry_neighbours (pubkey, prefix, heard_secs, snr) VALUES (?, ?, ?, ?)`, m2, m1[:12], 30, -9)
	listAt := int64(1_797_000_500 - 30)
	want = []GatewayHopLink{{A: "3333", B: "4444", GatewayHopEvidence: GatewayHopEvidence{Evidence: gwEvidenceList, Snr: f64(-2.5), EvidenceAt: &listAt}}}
	if _, got, _ := e.hops(e.target); !reflect.DeepEqual(got.Links, want) {
		t.Fatalf("links with a list %+v", got.Links)
	}
	// An ambiguous edge is no evidence.
	e.exec(`DELETE FROM gateway_telemetry_neighbours WHERE pubkey = ? OR (pubkey = ? AND prefix = ?)`, m1, m2, m1[:12])
	e.srv.getNeighborGraph().MarkAmbiguous(m1, m2, true)
	if _, got, _ := e.hops(e.target); len(got.Links) != 0 {
		t.Fatalf("an ambiguous edge: %+v", got.Links)
	}
}

// Nothing to show is empty lists, never null; at gateway.maxHops 0 there
// are no repeaters or links, and the observers stay for an own direct route.
func TestGatewayHops_NoneIsAnEmptyList(t *testing.T) {
	e := newRoutesEnv(t)
	e.setObserver(gwTestObserver, "off", 1, gwTestSource, e.clock)
	code, _, body := e.hops(e.target)
	if code != http.StatusOK || !strings.Contains(body, `"observers":[],"repeaters":[],"links":[]`) {
		t.Fatalf("%d %s", code, body)
	}
	e, _, _, _ = ownEnv(t)
	e.g.limits.MaxHops = 0
	code, got, body := e.hops(e.target)
	if code != http.StatusOK || got.MaxHops != 0 || len(got.Observers) != 1 || !strings.Contains(body, `"hears":[]`) ||
		!strings.Contains(body, `"repeaters":[],"links":[]`) {
		t.Fatalf("at 0: %d %s", code, body)
	}
}

// The repeaters are exactly those gateway.HopKnown passes and the identity
// rule shows: one rule for the picker, the server's check and the
// ingestor's. A hidden repeater is in no list, so the answer tells nothing
// of it.
func TestGatewayHops_TheChecksOfM(t *testing.T) {
	e, m1, m2, m3 := ownEnv(t)
	e.g.cfg.OwnRouteNeedsEvidence = true
	e.addNode(pk789("7"), "Pocket", "companion", true)
	e.addNode(pk789("8"), "Hall", "room", true)
	twin := "5555" + strings.Repeat("0", 60)
	e.middle(twin, "Twin") // shares m3's prefix: neither is one
	e.middle(pk789("6"), "Off")
	e.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at, forwarding_off) VALUES (?, ?, ?, 1, 1)`,
		pk789("6"), accAID, gwTestObserver)
	// 2-byte paths not confirmed.
	e.addNode(pk789("9"), "Old", "repeater", true)
	// A room is never a hop, 2-byte paths or not.
	e.exec(`UPDATE nodes SET multibyte_sup = 2 WHERE public_key = ?`, pk789("8"))
	e.middle(pk789("c"), "Shares with a room")
	e.addNode("cccc"+strings.Repeat("0", 60), "Room", "room", true)
	e.addNode(pk789("e"), "Nowhere", "repeater", false)
	e.exec(`UPDATE nodes SET multibyte_sup = 2 WHERE public_key = ?`, pk789("e"))
	e.heard(m1, 5)
	e.heard(m2, 6)
	e.srv.getNeighborGraph().upsertEdge(m1, m2, m2[:4], e.obs, f64(6), e.clock)
	code, got, body := e.hops(e.target)
	if code != http.StatusOK || !got.NeedsEvidence {
		t.Fatalf("%d %s", code, body)
	}
	if p := prefixesOf(got.Repeaters); !reflect.DeepEqual(p, []string{"3333", "4444", "eeee"}) {
		t.Fatalf("repeaters %v", p)
	}
	if r := got.Repeaters[2]; r.Lat != nil || r.Lon != nil || got.Repeaters[0].Lat == nil {
		t.Fatalf("positions: %+v %+v", got.Repeaters[0], r)
	}
	for _, p := range []string{"3333", "4444", "5555", "6666", "7777", "8888", "9999", "cccc", "eeee", "1111"} {
		known, err := gateway.HopKnown(t.Context(), e.srv.db.conn, p)
		if err != nil {
			t.Fatal(err)
		}
		listed := false
		for _, r := range got.Repeaters {
			listed = listed || r.Prefix == p
		}
		if listed != (known && p != "1111") {
			t.Errorf("%s: listed %v, HopKnown %v", p, listed, known)
		}
	}
	_ = m3
	// The identity rule's matrix, on a repeater the graph links to m2: a
	// hidden one is in no list and no link, and its name is nowhere.
	e.middle(gwIdentityKey, "")
	e.srv.getNeighborGraph().upsertEdge(gwIdentityKey, m2, m2[:4], e.obs, f64(6), e.clock)
	e.eachIdentityCase(gwIdentityKey, func(c string, hidden bool) {
		code, got, body := e.hops(e.target)
		listed, linked := false, false
		for _, r := range got.Repeaters {
			listed = listed || r.Pubkey == gwIdentityKey
		}
		for _, l := range got.Links {
			linked = linked || l.A == "abab" || l.B == "abab"
		}
		named := strings.Contains(body, "abab") || strings.Contains(body, gatewaytest.IdentityNode)
		if code != http.StatusOK || listed == hidden || linked == hidden || named == hidden {
			t.Errorf("%s, hidden %v: %d, listed %v, linked %v, named %v: %s", c, hidden, code, listed, linked, named, body)
		}
	})
}

// A repeater that came back without a name is hidden by the name it had
// before, while it has none now, as the identity rule reads it everywhere
// else (hiddenNamesSQL, the inactive name): the hops call leaves it out and
// an own route through it is refused. A current name supersedes it, and a
// database without inactive_nodes hides by the current name alone.
func TestGatewayHops_AHiddenInactiveName(t *testing.T) {
	e, m1, _, _ := ownEnv(t)
	post := func() int {
		t.Helper()
		return e.req("POST", "/api/gateway/telemetry", gwOwnBody(e.target, gwTestObserver, "3333", true), withCookie(e.tok)).Code
	}
	listed := func() bool {
		t.Helper()
		code, got, body := e.hops(e.target)
		if code != http.StatusOK {
			t.Fatalf("%d %s", code, body)
		}
		return strings.Contains(strings.Join(prefixesOf(got.Repeaters), ","), "3333") || strings.Contains(body, m1)
	}
	e.srv.cfg.SetHiddenNamePrefixes([]string{"Secret"})
	e.exec(`DROP TABLE IF EXISTS inactive_nodes`)
	e.exec(`UPDATE nodes SET name = '' WHERE public_key = ?`, m1)
	if !listed() {
		t.Fatal("no inactive_nodes: m1 left out")
	}
	if code := post(); code != http.StatusAccepted {
		t.Fatalf("no inactive_nodes: own route %d", code)
	}
	e.exec(`CREATE TABLE inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT)`)
	e.exec(`INSERT INTO inactive_nodes (public_key, name, role) VALUES (?, 'Secret relay', 'repeater')`, m1)
	if listed() {
		t.Fatal("hidden by its inactive name: m1 listed")
	}
	if code := post(); code != http.StatusUnprocessableEntity {
		t.Fatalf("hidden by its inactive name: own route %d", code)
	}
	e.exec(`UPDATE nodes SET name = 'Plain' WHERE public_key = ?`, m1)
	if !listed() {
		t.Fatal("a current name: m1 left out")
	}
	if code := post(); code != http.StatusAccepted {
		t.Fatalf("a current name: own route %d", code)
	}
}

// An observer never hears a repeater under its own prefix as a first hop
// (gateway.HopClear), and an observer that does not offer downlink is not
// listed.
func TestGatewayHops_TheObserversFirstHop(t *testing.T) {
	e, m1, _, _ := ownEnv(t)
	own := strings.ToLower(gwTestObserver[:4]) + strings.Repeat("1", 60)
	e.middle(own, "Its own")
	e.heard(m1, 5)
	e.heard(own, 9)
	e.heard(pk789("4"), 7)
	other := strings.Repeat("C1", 32)
	e.setObserver(other, "on", 1, gwTestSource, e.clock)
	e.linkObserver(other, 20) // the account's own, so named
	e.heard(m1, 2, strings.ToLower(other))
	_, got, _ := e.hops(e.target)
	byID := map[string]GatewayHopObserver{}
	for _, o := range got.Observers {
		byID[o.Observer] = o
	}
	if b := byID[gwTestObserver]; !reflect.DeepEqual(b.Hears, []GatewayHopHeard{{Prefix: "4444", Snr: f64(7)}, {Prefix: "3333", Snr: f64(5)}}) {
		t.Fatalf("bench %+v", b.Hears)
	}
	if c, ok := byID[other]; !ok || !reflect.DeepEqual(c.Hears, []GatewayHopHeard{{Prefix: "3333", Snr: f64(2)}}) {
		t.Fatalf("other %+v", c)
	}
	if !reflect.DeepEqual(prefixesOf(got.Repeaters), []string{"3333", "4444", "5555", "b0b0"}) {
		t.Fatalf("repeaters %v", prefixesOf(got.Repeaters))
	}
	// An observer gone stale is not offered.
	e.setObserver(other, "on", 1, gwTestSource, e.clock.Add(-time.Hour))
	if _, got, _ := e.hops(e.target); len(got.Observers) != 1 {
		t.Fatalf("a stale observer: %+v", got.Observers)
	}
}

// The base is kept for gwHopsCacheTTL: a change shows after it, not
// before. The target's own part is read each call.
func TestGatewayHops_TheBaseIsKeptAWhile(t *testing.T) {
	e, _, _, _ := ownEnv(t)
	read := func() GatewayHopsResponse {
		t.Helper()
		w := e.req("GET", "/api/gateway/hops/"+e.target, "", withCookie(e.tok))
		var got GatewayHopsResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		return got
	}
	if n := len(read().Repeaters); n != 3 {
		t.Fatalf("%d repeaters", n)
	}
	e.middle(pk789("d"), "Fourth")
	e.heard(e.target, 4)
	got := read()
	if len(got.Repeaters) != 3 || !got.Observers[0].HeardTarget {
		t.Fatalf("within the time: %d repeaters, %+v", len(got.Repeaters), got.Observers[0])
	}
	e.clock = e.clock.Add(gwHopsCacheTTL)
	if n := len(read().Repeaters); n != 4 {
		t.Fatalf("after it: %d repeaters", n)
	}
	// gateway.maxHops changed: built again at once.
	e.g.limits.MaxHops = 0
	if n := len(read().Repeaters); n != 0 {
		t.Fatalf("maxHops 0: %d repeaters", n)
	}
}

// Who may read the hops: the verified owner, as for the routes call.
func TestGatewayHops_WhoMayRead(t *testing.T) {
	e := newRoutesEnv(t)
	if code, _, _ := e.hops(e.target, func(r *http.Request) { r.Header.Del("Cookie") }); code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", code)
	}
	other := pk789("2")
	e.addNode(other, "Someone else's", "repeater", true)
	if code, _, body := e.hops(other); code != http.StatusForbidden || !strings.Contains(body, gwReasonNotOwner) {
		t.Fatalf("not the owner: %d %s", code, body)
	}
	if code, _, _ := e.hops("xyz"); code != http.StatusBadRequest {
		t.Fatalf("bad key: %d", code)
	}
	if code, _, _ := e.hops(strings.ToUpper(e.target)); code != http.StatusOK {
		t.Fatalf("an upper-case key: %d", code)
	}
	e.allowOnly(pk789("b"))
	if code, _, _ := e.hops(e.target); code != http.StatusNotFound {
		t.Fatalf("left out by allowCompanions: %d", code)
	}
	e.allowOnly()
	e.g.enabled = false
	if code, _, _ := e.hops(e.target); code != http.StatusNotFound {
		t.Fatalf("gateway off: %d", code)
	}
}

// The console's own listener serves the hops call to its own session.
func TestConsoleGatewayHops_TheConsolesOwnSession(t *testing.T) {
	e := newCliEnv(t, nil)
	con := withNamedCookie(account.ConsoleCookieName, e.ctok)
	get := func(pk string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
		t.Helper()
		return e.con.cReq("GET", "/api/gateway/hops/"+pk, "", mod...)
	}
	w := get(e.target, con)
	var got GatewayHopsResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.Target != e.target || len(got.Observers) != 1 {
		t.Fatalf("console: %d %s", w.Code, w.Body.String())
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q", cc)
	}
	if w := get(e.target); w.Code != http.StatusUnauthorized {
		t.Fatalf("no session: %d", w.Code)
	}
	if w := get(e.target, withCookie(e.tok)); w.Code != http.StatusUnauthorized {
		t.Fatalf("the main session on the console: %d", w.Code)
	}
	other := pk789("2")
	e.addNode(other, "Someone else's", "repeater", true)
	if w := get(other, con); w.Code != http.StatusForbidden {
		t.Fatalf("not the owner: %d", w.Code)
	}
	for _, bad := range []string{"xyz", e.target + "/x", ""} {
		if w := get(bad, con); w.Code != http.StatusBadRequest {
			t.Fatalf("bad key %q: %d", bad, w.Code)
		}
	}
	if w := e.con.cReq("POST", "/api/gateway/hops/"+e.target, "{}", con); w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d", w.Code)
	}
	e.allowOnly(pk789("b"))
	if w := get(e.target, con); w.Code != http.StatusNotFound {
		t.Fatalf("left out by allowCompanions: %d", w.Code)
	}
	e.allowOnly()
	e.g.enabled = false
	if w := get(e.target, con); w.Code != http.StatusNotFound {
		t.Fatalf("gateway off: %d", w.Code)
	}
}

// DirectlyHeard reads each observer's own observations once and gives the
// same as DirectObservers node by node, SNR included: Heard By's rule, one
// rule.
func TestDirectlyHeard_SameAsDirectObservers(t *testing.T) {
	e := newRoutesEnv(t)
	keys := heardByBenchFill(t, e.srv.db, e.srv.store, 200, 3000, 5)
	e.srv.store.InvalidateNodeCache() // the prefix map with the fixture's nodes
	ownOnly := map[string]bool{}      // the pairs from adverts heard on no hops
	for _, tx := range e.srv.store.packets {
		origin, advert := advertOrigin(tx)
		for _, o := range tx.Observations {
			e.srv.store.addByObserver(o.ObserverID, o)
			if advert && o.PathJSON == "[]" {
				ownOnly[strings.ToUpper(o.ObserverID)+origin] = true
			}
		}
	}
	set := map[string]bool{}
	for _, k := range keys {
		set[k] = true
	}
	ids := []string{"obs01", "OBS02", "obs07", "obs49", "nobody"}
	got := e.srv.store.DirectlyHeard(ids, set)
	pairs := 0
	for _, k := range keys {
		for _, d := range e.srv.store.DirectObservers(k) {
			for _, id := range ids {
				if !strings.EqualFold(d.ObserverID, id) {
					continue
				}
				snr, ok := got[id][k]
				if !ok || !reflect.DeepEqual(snr, d.AvgSnr) {
					t.Fatalf("%s heard %s: DirectObservers %v, DirectlyHeard %v %v", id, k[:4], d.AvgSnr, ok, snr)
				}
				pairs++
			}
		}
	}
	n, own := 0, 0
	for id, m := range got {
		n += len(m)
		for k := range m {
			if ownOnly[strings.ToUpper(id)+k] {
				own++
			}
		}
	}
	if n != pairs || pairs == 0 {
		t.Fatalf("DirectlyHeard has %d pairs, DirectObservers %d", n, pairs)
	}
	// Relayed adverts count under the relay their last hop names.
	if own == n {
		t.Fatalf("all %d pairs are adverts heard on no hops: the relays were not read", n)
	}
	// A node never hears its own transmission, whatever the id's case.
	self := keys[3]
	e.heard(self, 3, self)
	for _, id := range []string{self, strings.ToUpper(self)} {
		if got := e.srv.store.DirectlyHeard([]string{id}, map[string]bool{self: true}); len(got) != 0 {
			t.Fatalf("heard itself as %s: %v", id[:4], got)
		}
	}
	// Only the keys asked for.
	if got := e.srv.store.DirectlyHeard(ids, map[string]bool{keys[0]: true}); len(got) > len(ids) {
		t.Fatalf("%v", got)
	}
	for _, m := range e.srv.store.DirectlyHeard(ids, map[string]bool{keys[0]: true}) {
		for k := range m {
			if k != keys[0] {
				t.Fatalf("a key not asked for: %s", k)
			}
		}
	}
}

// DirectlyHeard's rule, case by case, as Heard By has it: an advert counts
// under the relay its last hop names when it came by flood; a relayed
// packet that is not an advert, and an advert sent direct through a relay,
// do not count.
func TestDirectlyHeard_TheRule(t *testing.T) {
	e, m1, m2, _ := ownEnv(t)
	obs := func(path string, wire uint8, snr float64) *StoreObs {
		return hbObs(e.obs, "Bench observer", path, wire, snr, -90)
	}
	e.index(hbAdvert(m2, RouteFlood, obs(`["3333"]`, RouteFlood+1, 6)), m2, m1)
	e.index(hbAdvert(m2, RouteFlood, obs(`["4444","3333"]`, RouteFlood+1, 8)), m2, m1)
	e.index(hbTx(PayloadGRP_TXT, RouteFlood, `{"srcPubKey":"`+m2+`"}`, obs(`["3333"]`, RouteFlood+1, -20)), m2, m1)
	e.index(hbAdvert(m2, RouteDirect, obs(`["3333"]`, RouteDirect+1, -20)), m2, m1)
	e.srv.store.InvalidateNodeCache()
	got := e.srv.store.DirectlyHeard([]string{gwTestObserver}, map[string]bool{m1: true, m2: true})
	if want := map[string]map[string]*float64{gwTestObserver: {m1: f64(7)}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
	d := e.srv.store.DirectObservers(m1)
	if len(d) != 1 || !strings.EqualFold(d[0].ObserverID, gwTestObserver) || d[0].AvgSnr == nil || *d[0].AvgSnr != 7 {
		t.Fatalf("Heard By has %+v", d)
	}
	if d := e.srv.store.DirectObservers(m2); len(d) != 0 {
		t.Fatalf("Heard By has m2 heard directly: %+v", d)
	}
}

// The hops call and the check under gateway.ownRouteNeedsEvidence read
// the first link alike: a repeater in between by the observer's own
// receptions (DirectlyHeard, the answer's hears), so a relayed advert the
// store filed only under its advertiser still counts; the target by Heard
// By (DirectObservers, the answer's heardTarget).
func TestGatewayHops_TheFirstLinkAsTheServerTakesIt(t *testing.T) {
	e, m1, m2, _ := ownEnv(t)
	e.g.cfg.OwnRouteNeedsEvidence = true
	e.listNames(m1, 7, 60, 1_797_000_000)
	// m2's advert relayed last by m1, and by the target, filed under m2 only.
	e.index(hbAdvert(m2, RouteFlood, hbObs(e.obs, "Bench observer", `["3333"]`, RouteFlood+1, 6, -90)), m2)
	e.index(hbAdvert(m2, RouteFlood, hbObs(e.obs, "Bench observer", `["1111"]`, RouteFlood+1, 5, -90)), m2)
	e.srv.store.InvalidateNodeCache()
	code, got, body := e.hops(e.target)
	var o *GatewayHopObserver
	for i := range got.Observers {
		if strings.EqualFold(got.Observers[i].Observer, gwTestObserver) {
			o = &got.Observers[i]
		}
	}
	if code != http.StatusOK || o == nil {
		t.Fatalf("%d %s", code, body)
	}
	if len(o.Hears) != 1 || o.Hears[0].Prefix != "3333" || o.HeardTarget {
		t.Fatalf("the observer %+v", *o)
	}
	set := func(hop string) int {
		t.Helper()
		code, _, _ := e.set(gwOwnBody(e.target, gwTestObserver, hop, true))
		return code
	}
	if c := set("3333"); c != http.StatusAccepted {
		t.Fatalf("a first link the hops call offers: %d", c)
	}
	if c := set(""); c != http.StatusUnprocessableEntity {
		t.Fatalf("the target, not heard by Heard By: %d", c)
	}
}

// uniqueRelayKey names the one node a path token can be: a whole key, or
// the only node under a 1-, 2- or 3-byte prefix, in any case.
func TestUniqueRelayKey(t *testing.T) {
	a, b, c := "ab12"+strings.Repeat("0", 60), "ab34"+strings.Repeat("1", 60), "cd56"+strings.Repeat("2", 60)
	pm := buildPrefixMap([]nodeInfo{{PublicKey: a, Role: "repeater"}, {PublicKey: b, Role: "repeater"}, {PublicKey: c, Role: "repeater"}})
	for token, want := range map[string]string{
		strings.ToUpper(a): a, "AB12": a, "ab34": b, "ab12" + "00": a, "cd": c,
		"ab": "", "ab99": "", "ab1": "", "": "", "ab12" + strings.Repeat("0", 4): "",
	} {
		if got := uniqueRelayKey(pm, token); got != want {
			t.Errorf("%q: %q, want %q", token, got, want)
		}
	}
	if got := uniqueRelayKey(nil, "ab12"); got != "" {
		t.Errorf("no prefix map: %q", got)
	}
}

// The OpenAPI text names the answer's shape and the rules it follows.
func TestOpenAPI_GatewayHopsNamesTheShape(t *testing.T) {
	meta, ok := routeDescriptions()["GET /api/gateway/hops/{pubkey}"]
	if !ok {
		t.Fatal("route not described")
	}
	for _, want := range []string{"{target, maxHops, needsEvidence, observers, repeaters, links}", "never null",
		"{observer, observerName, iata, leftMs, cli, heardTarget, snr, hears}", "{prefix, pubkey, name, lat, lon, hearsTarget}",
		"{a, b, evidence, snr, evidenceAt}", "gateway.maxHops", "gateway.ownRouteNeedsEvidence", "not_verified_owner",
		"gateway.allowCompanions", "admin console's listener", "no-store"} {
		if !strings.Contains(meta.Description, want) {
			t.Errorf("the description does not say %q", want)
		}
	}
}

// The repeaters' read uses the nodes' primary key for each prefix count,
// inactive_nodes' for the inactive name, and for the observer names the
// ingestor's index on observers' ids in any case, which the gateway
// migration the env runs makes: one search per repeater, never a scan of
// observers.
func TestGatewayHops_QueryPlan(t *testing.T) {
	e := newRoutesEnv(t)
	planOf := func(query string) string {
		t.Helper()
		rows, err := e.srv.db.conn.Query(`EXPLAIN QUERY PLAN `+query, gateway.HopHexLen)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var plan []string
		for rows.Next() {
			var id, parent, nu int
			var detail string
			if err := rows.Scan(&id, &parent, &nu, &detail); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, detail)
		}
		return strings.Join(plan, " | ")
	}
	e.exec(`CREATE TABLE IF NOT EXISTS inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT)`)
	for name, query := range map[string]string{"with inactive_nodes": sqlHopRepeaters, "without": sqlHopRepeatersNoInactive} {
		p := planOf(query)
		if !strings.Contains(p, "SEARCH p USING INDEX sqlite_autoindex_nodes_1") || strings.Contains(p, "SCAN p") {
			t.Errorf("%s, the prefix count: %s", name, p)
		}
		if strings.Contains(p, "SCAN i") {
			t.Errorf("%s, the inactive name: %s", name, p)
		}
		if !strings.Contains(p, "SEARCH o USING INDEX "+dbschema.ObserverIDNocaseIndex) || strings.Contains(p, "SCAN o") {
			t.Errorf("%s, the observer names: %s", name, p)
		}
	}
	if p := planOf(sqlHopRepeaters); !strings.Contains(p, "SEARCH i USING INDEX sqlite_autoindex_inactive_nodes_1") {
		t.Errorf("the inactive name by its key: %s", p)
	}
}

// Perf proof (AGENTS.md rule 0) for the hops call at a public site's size:
// 2000 repeaters that all pass the checks of M, 30K transmissions with
// 150K observations, 6 observers that offer downlink, and 6000 graph edges
// among the repeaters. The base is built once per gwHopsCacheTTL; the
// target's part each call. Run with -v for the numbers.
func TestGatewayHops_CostAtSiteSize(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("timing")
	}
	e := newRoutesEnv(t)
	keys := heardByBenchFill(t, e.srv.db, e.srv.store, 2000, 30000, 5)
	e.srv.store.InvalidateNodeCache()
	for _, tx := range e.srv.store.packets {
		for _, o := range tx.Observations {
			e.srv.store.addByObserver(o.ObserverID, o)
		}
	}
	e.exec(`UPDATE nodes SET multibyte_sup = 2 WHERE public_key != ?`, e.target)
	// Five of the fixture's observers offer downlink, besides the env's own.
	for i := 0; i < 5; i++ {
		e.setObserver(fmt.Sprintf("obs%02d", i), "on", 1, gwTestSource, e.clock)
	}
	g := e.srv.getNeighborGraph()
	for i := 0; i < 6000; i++ {
		a, b := keys[i%2000], keys[(i%2000+1+i/2000*17)%2000]
		g.upsertEdge(a, b, b[:4], e.obs, f64(float64(i%20-10)), time.Unix(1_797_000_000, 0))
	}
	e.heard(e.target, 4)
	// The fixture's observers have ids, not keys, so no account can link
	// them: the answer is read with all six as the account's own. The timed
	// calls below go through the route, which names the bench observer
	// only; the base they build, the cost, is the same.
	owned := map[string]bool{e.obs: true}
	for i := 0; i < 5; i++ {
		owned[fmt.Sprintf("obs%02d", i)] = true
	}
	e.g.hops.base = nil
	got, err := e.srv.gatewayHops(context.Background(), e.g, e.target, gatewayScouts{own: owned}, e.clock)
	if err != nil || len(got.Repeaters) < 1900 || len(got.Links) < 5000 || len(got.Observers) != 6 || len(got.Observers[1].Hears) == 0 {
		t.Fatalf("%v: %d repeaters, %d links, %d observers", err, len(got.Repeaters), len(got.Links), len(got.Observers))
	}
	body, _ := json.Marshal(got) // its size, for the log
	path := "/api/gateway/hops/" + e.target
	cold := testing.Benchmark(func(b *testing.B) {
		for n := 0; n < b.N; n++ {
			e.g.hops.base = nil
			if w := e.req("GET", path, "", withCookie(e.tok)); w.Code != http.StatusOK {
				b.Fatalf("status %d", w.Code)
			}
		}
	})
	warm := testing.Benchmark(func(b *testing.B) {
		for n := 0; n < b.N; n++ {
			if w := e.req("GET", path, "", withCookie(e.tok)); w.Code != http.StatusOK {
				b.Fatalf("status %d", w.Code)
			}
		}
	})
	// The check under gateway.ownRouteNeedsEvidence reads an own route's
	// first link from the observer's own receptions on each POST
	// (ownRouteEvidence), the busiest observer of the fixture here.
	obs, first := got.Observers[1].Observer, got.Observers[1].Hears[0].Prefix
	var firstKey string
	for _, r := range got.Repeaters {
		if r.Prefix == first {
			firstKey = r.Pubkey
		}
	}
	link := testing.Benchmark(func(b *testing.B) {
		for n := 0; n < b.N; n++ {
			if !e.srv.observerHeard(obs, firstKey, false) {
				b.Fatal("the first link not heard")
			}
		}
	})
	l := time.Duration(link.NsPerOp())
	t.Logf("the first link of an own route (gateway.ownRouteNeedsEvidence): %v/op, %d B/op", l, link.AllocedBytesPerOp())
	if l > 50*time.Millisecond {
		t.Fatalf("the first link of an own route costs %v at a site's size", l)
	}
	c, w := time.Duration(cold.NsPerOp()), time.Duration(warm.NsPerOp())
	t.Logf("hops call, %d repeaters, %d links, %d observers over 150K observations: built %v/op (%d B/op), kept %v/op (%d B/op), %d bytes of JSON",
		len(got.Repeaters), len(got.Links), len(got.Observers), c, cold.AllocedBytesPerOp(), w, warm.AllocedBytesPerOp(), len(body))
	if c > time.Second || w > 200*time.Millisecond {
		t.Fatalf("the hops call costs %v built, %v kept, at a site's size", c, w)
	}
}
