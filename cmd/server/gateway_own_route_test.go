package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/meshcore-analyzer/gateway"
	"github.com/meshcore-analyzer/gateway/gatewaytest"
)

// The owner's own route. A chain the owner sets, each hop
// passing the checks of M, the identity rule and gateway.maxHops, with no
// evidence needed unless gateway.ownRouteNeedsEvidence.

// ownEnv is a routes env with three repeaters MeshView can send through,
// m1 ("3333"), m2 ("4444") and m3 ("5555"), no evidence of any link, and
// gateway.maxHops at its most.
func ownEnv(t *testing.T) (e *routesEnv, m1, m2, m3 string) {
	t.Helper()
	e = newRoutesEnv(t)
	m1, m2, m3 = pk789("3"), pk789("4"), pk789("5")
	e.middle(m1, "First")
	e.middle(m2, "Second")
	e.middle(m3, "Third")
	e.g.limits.MaxHops = gateway.MaxRouteHops
	return e, m1, m2, m3
}

func gwOwnBody(target, observer, hop string, on bool) string {
	b, _ := json.Marshal(GatewayTelemetrySetRequest{Target: target, Observer: observer, On: &on, Hop: hop, Own: true})
	return string(b)
}

// An own route through a chain is taken with no evidence: the chain and
// own go into the queued request.
func TestGatewayTelemetry_OwnRouteAlongAChain(t *testing.T) {
	e, _, _, _ := ownEnv(t)
	code, ref, id := e.set(gwOwnBody(e.target, gwTestObserver, "33334444", true))
	q, ok := e.queuedByID(id)
	if code != http.StatusAccepted || !ok || q.Hop != "33334444" || !q.Own || !q.On || q.Observer != gwTestObserver || q.Validate() != nil {
		t.Fatalf("a chain of two: %d %+v %+v", code, ref, q)
	}
	// Four hops is the most, each one a repeater MeshView knows; upper case
	// is the same prefix, and the queue has it in lower case.
	if code, ref, _ := e.set(gwOwnBody(e.target, gwTestObserver, "555544443333DDDD", true)); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid {
		t.Fatalf("an unknown fourth hop: %d %+v", code, ref)
	}
	e.middle(pk789("d"), "Fourth")
	code, ref, id = e.set(gwOwnBody(e.target, gwTestObserver, "555544443333DDDD", true))
	if q, ok := e.queuedByID(id); code != http.StatusAccepted || !ok || q.Hop != "555544443333dddd" || !q.Own {
		t.Fatalf("four hops: %d %+v %+v", code, ref, q)
	}
	code, ref, id = e.set(gwOwnBody(e.target, gwTestObserver, "3333", true))
	if q, ok := e.queuedByID(id); code != http.StatusAccepted || !ok || q.Hop != "3333" || !q.Own {
		t.Fatalf("one hop, no evidence: %d %+v %+v", code, ref, q)
	}
	// An own route with no hops: own, direct.
	code, ref, id = e.set(gwOwnBody(e.target, gwTestObserver, "", true))
	if q, ok := e.queuedByID(id); code != http.StatusAccepted || !ok || q.Hop != "" || !q.Own {
		t.Fatalf("own, direct: %d %+v %+v", code, ref, q)
	}
	// Turning off ignores own, as it ignores the hop.
	code, ref, id = e.set(gwOwnBody(e.target, gwTestObserver, "3333", false))
	if q, ok := e.queuedByID(id); code != http.StatusAccepted || !ok || q.On || q.Own || q.Hop != "" {
		t.Fatalf("off: %d %+v %+v", code, ref, q)
	}
	// The same chain not marked own must be offered, and is not.
	if code, ref, _ := e.set(gwTelHopBody(e.target, gwTestObserver, "33334444", true)); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid {
		t.Fatalf("not own: %d %+v", code, ref)
	}
}

// Each refusal of an own route is hop_invalid with one answer, and nothing
// is queued. A hidden hop reads exactly as an unknown one, so no answer
// tells that MeshView knows it.
func TestGatewayTelemetry_OwnRouteRefusals(t *testing.T) {
	e, m1, _, _ := ownEnv(t)
	e.addNode(pk789("7"), "Pocket", "companion", true)
	e.addNode(pk789("8"), "Hall", "room", true)
	post := func(hop string) (int, string) {
		t.Helper()
		w := e.req("POST", "/api/gateway/telemetry", gwOwnBody(e.target, gwTestObserver, hop, true), withCookie(e.tok))
		return w.Code, w.Body.String()
	}
	code, unknown := post("33339c3e")
	if code != http.StatusUnprocessableEntity || unknown != `{"error":"`+gwOwnRouteRefused+`","reason":"`+gwReasonHopInvalid+`"}`+"\n" {
		t.Fatalf("an unknown hop: %d %s", code, unknown)
	}
	for name, hop := range map[string]string{
		"a hop twice":           "333344443333",
		"the target's prefix":   "33331111",
		"the observer's prefix": "b0b03333",
		"a companion's prefix":  "7777",
		"a room's prefix":       "8888",
	} {
		if code, body := post(hop); code != http.StatusUnprocessableEntity || body != unknown {
			t.Errorf("%s: %d %s", name, code, body)
		}
	}
	// The identity rule's matrix, on the second hop of a chain: the check
	// (gateway.RouteUsable, the ingestor's too) refuses the hidden one, and
	// the answer reads as for an unknown hop.
	e.middle(gwIdentityKey, "")
	e.eachIdentityCase(gwIdentityKey, func(c string, hidden bool) {
		usable, err := e.srv.ownRouteUsable(t.Context(), e.g, e.target, gwTestObserver, "4444abab")
		if err != nil || usable == hidden {
			t.Errorf("%s, hidden %v: usable %v (%v)", c, hidden, usable, err)
		}
		if !hidden {
			return
		}
		if code, body := post("4444abab"); code != http.StatusUnprocessableEntity || body != unknown {
			t.Errorf("hidden by %s: %d %s", c, code, body)
		}
	})
	// gateway.maxHops: a chain longer than the instance allows.
	e.g.limits.MaxHops = 1
	if code, body := post("33334444"); code != http.StatusUnprocessableEntity || body != unknown {
		t.Fatalf("over gateway.maxHops: %d %s", code, body)
	}
	e.g.limits.MaxHops = 0
	if code, body := post("3333"); code != http.StatusUnprocessableEntity || body != unknown {
		t.Fatalf("one hop at gateway.maxHops 0: %d %s", code, body)
	}
	if code, body := post(""); code != http.StatusAccepted {
		t.Fatalf("own, direct at gateway.maxHops 0: %d %s", code, body)
	}
	e.g.limits.MaxHops = gateway.MaxRouteHops
	// A hop that no longer passes the checks of M.
	e.exec(`UPDATE nodes SET multibyte_sup = 0 WHERE public_key = ?`, m1)
	if code, body := post("44443333"); code != http.StatusUnprocessableEntity || body != unknown {
		t.Fatalf("m1 without 2-byte paths: %d %s", code, body)
	}
	// Not a chain at all: 400, own or not.
	for _, hop := range []string{"333", "33334", "3333444455556666777", "zz33", "33334444555566667777"} {
		if code, _ := post(hop); code != http.StatusBadRequest {
			t.Errorf("own, hop %q: %d", hop, code)
		}
		if code, _, _ := e.set(gwTelHopBody(e.target, gwTestObserver, hop, true)); code != http.StatusBadRequest {
			t.Errorf("hop %q: %d", hop, code)
		}
	}
	if n := len(e.telQueued()); n != 1 {
		t.Fatalf("%d queued, not only the direct one", n)
	}
}

func onOff(on bool, v string) []string {
	if on {
		return []string{v}
	}
	return nil
}

// gwIdentityKey is the repeater eachIdentityCase hides in the tests of
// each path: its key has hex letters in both halves, so it spelled in
// lower, upper and mixed case is three different observer ids.
var gwIdentityKey = strings.Repeat("ab", 32)

// eachIdentityCase runs check for each case of the identity rule's matrix
// that the ingestor's tests share (gatewaytest.IdentityCases) on the
// repeater key: key gets the matrix's node name and the case's observer
// rows, then check runs with the case's rules on (hidden) and off. The
// rows go after each case.
func (e *routesEnv) eachIdentityCase(key string, check func(c string, hidden bool)) {
	e.t.Helper()
	if !gatewaytest.SpellingsDiffer(key) {
		e.t.Fatalf("%.8s: pick a key with hex letters in both halves", key)
	}
	e.exec(`UPDATE nodes SET name = ? WHERE public_key = ?`, gatewaytest.IdentityNode, key)
	for _, c := range gatewaytest.IdentityCases {
		for _, o := range c.Observers {
			e.exec(`INSERT INTO observers (id, name) VALUES (?, ?)`, o.ID.Spell(key), o.Name)
		}
		nodes, observers := c.Blacklists(key)
		e.setIdentityRules(nodes, observers, c.HiddenNamePrefixes)
		check(c.Name, true)
		e.setIdentityRules(nil, nil, nil)
		check(c.Name, false)
		e.exec(`DELETE FROM observers WHERE lower(id) = ?`, key)
	}
}

// setIdentityRules sets the identity rule's config as a load does, and
// refreshes the hidden-identity snapshot the routes call reads, as the
// poll does after a change (refreshHiddenIdentities; the env has no poll).
// The observer blacklist's set, which the config builds once, is built
// again from the new list.
func (e *routesEnv) setIdentityRules(nodes, observers, prefixes []string) {
	cfg := e.srv.cfg
	cfg.SetNodeBlacklist(nodes)
	cfg.ObserverBlacklist, cfg.obsBlacklistSetCached, cfg.obsBlacklistOnce = observers, nil, sync.Once{}
	cfg.SetHiddenNamePrefixes(prefixes)
	e.srv.store.rebuildHiddenIdentities()
}

// gateway.ownRouteNeedsEvidence: each link of an own route must have
// evidence: the observer heard the first hop directly, each hop and the
// next hear each other, and the last hop and the target do.
func TestGatewayTelemetry_OwnRouteNeedsEvidence(t *testing.T) {
	e, m1, m2, _ := ownEnv(t)
	e.g.cfg.OwnRouteNeedsEvidence = true
	refused := func(what, hop string) {
		t.Helper()
		if code, ref, _ := e.set(gwOwnBody(e.target, gwTestObserver, hop, true)); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid || ref.Error != gwOwnRouteRefused {
			t.Fatalf("%s: %d %+v", what, code, ref)
		}
	}
	taken := func(what, hop string) {
		t.Helper()
		if code, ref, id := e.set(gwOwnBody(e.target, gwTestObserver, hop, true)); code != http.StatusAccepted || id == "" {
			t.Fatalf("%s: %d %+v", what, code, ref)
		}
	}
	refused("no evidence", "33334444")
	e.heard(m1, 5)
	refused("the observer's link only", "33334444")
	e.srv.getNeighborGraph().upsertEdge(m1, m2, m2[:4], e.obs, nil, e.clock)
	refused("no link from the last hop to the target", "33334444")
	e.listNames(m2, 7, 60, 1_797_000_000)
	taken("each link with evidence", "33334444")
	// m1 to the target directly: no link between them.
	refused("one hop that does not hear the target", "3333")
	// An ambiguous edge is no evidence.
	e.srv.getNeighborGraph().MarkAmbiguous(m1, m2, true)
	refused("an ambiguous edge between the hops", "33334444")
	// Direct: the observer must have heard the target itself.
	refused("own, direct, not heard", "")
	e.heard(e.target, 4)
	taken("own, direct, heard", "")
	// Off: the same chain goes without it.
	e.g.cfg.OwnRouteNeedsEvidence = false
	taken("off", "33334444")
}

// A packet along an own route: marked own, with 2-byte hops passing the
// same checks; without own it must be offered, as before.
func TestGatewayTx_AlongAnOwnRoute(t *testing.T) {
	e, m1, _, _ := ownEnv(t)
	req := func() string { return gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, 0x11) }
	own := func(tx string) (int, GatewayRefusal) {
		t.Helper()
		b, _ := json.Marshal(GatewayTxRequest{Observer: gwTestObserver, Target: e.target, TX: tx, Own: true})
		w := e.req("POST", "/api/gateway/tx", string(b), withCookie(e.tok))
		var ref GatewayRefusal
		if w.Code != http.StatusAccepted {
			_ = json.Unmarshal(w.Body.Bytes(), &ref)
		}
		return w.Code, ref
	}
	two := gwAlong(req(), "42", "33334444")
	if code, ref := own(two); code != http.StatusAccepted {
		t.Fatalf("two hops: %d %+v", code, ref)
	}
	if q := e.queued(); len(q) != 1 || q[0].TX != two || q[0].Observer != gwTestObserver {
		t.Fatalf("queued %+v", q)
	}
	if code, ref, _ := e.send(gwAlong(req(), "42", "33334444")); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid || ref.Error == gwOwnRouteRefused {
		t.Fatalf("not own: %d %+v", code, ref)
	}
	for name, tx := range map[string]string{
		"an unknown hop":      gwAlong(req(), "42", "33339c3e"),
		"a hop twice":         gwAlong(req(), "42", "33333333"),
		"the target's prefix": gwAlong(req(), "42", "33331111"),
		"two 1-byte hops":     gwAlong(req(), "02", "3333"),
		"four 1-byte hops":    gwAlong(req(), "04", "33334444"),
		"a 3-byte hop":        gwAlong(req(), "81", "333344"),
		"five hops":           gwAlong(req(), "45", "33334444555533334444"),
	} {
		if code, ref := own(tx); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid || ref.Error != gwOwnRouteRefused {
			t.Errorf("%s: %d %+v", name, code, ref)
		}
	}
	e.srv.cfg.SetNodeBlacklist([]string{m1})
	if code, ref := own(gwAlong(req(), "42", "44443333")); code != http.StatusUnprocessableEntity || ref.Error != gwOwnRouteRefused {
		t.Fatalf("a hidden hop: %d %+v", code, ref)
	}
	e.srv.cfg.SetNodeBlacklist(nil)
	e.g.limits.MaxHops = 1
	if code, ref := own(gwAlong(req(), "42", "33334444")); code != http.StatusUnprocessableEntity || ref.Error != gwOwnRouteRefused {
		t.Fatalf("over gateway.maxHops: %d %+v", code, ref)
	}
	// No hops: own or not, as before.
	if code, ref := own(gwTwoByte(t, req())); code != http.StatusAccepted {
		t.Fatalf("own, no hops: %d %+v", code, ref)
	}
	if n := len(e.queued()); n != 2 {
		t.Fatalf("%d queued", n)
	}
}

// gateway.maxHops 0 is direct only: the routes call offers no route
// through a repeater in between, so neither an opt-in nor a packet goes
// through one that is not the owner's own.
func TestGatewayRoutes_MaxHopsZeroOffersNoHop(t *testing.T) {
	e := newRoutesEnv(t)
	m := pk789("f")
	e.heard(e.target, 4)
	e.middle(m, "Middle")
	e.heard(m, 8)
	e.listNames(m, 9, 60, 1_797_000_000)
	if _, got, _ := e.routes(e.target); len(got.Routes) != 2 || len(got.Routes[1].Hops) != 1 {
		t.Fatalf("at 1: %+v", got.Routes)
	}
	e.g.limits.MaxHops = 0
	if _, got, _ := e.routes(e.target); len(got.Routes) != 1 || len(got.Routes[0].Hops) != 0 {
		t.Fatalf("at 0: %+v", got.Routes)
	}
	if code, ref, _ := e.set(gwTelHopBody(e.target, gwTestObserver, "ffff", true)); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid {
		t.Fatalf("an opt-in at 0: %d %+v", code, ref)
	}
	if code, ref, _ := e.send(gwAlong(gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, 0x11), "41", "ffff")); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid {
		t.Fatalf("a packet at 0: %d %+v", code, ref)
	}
}
