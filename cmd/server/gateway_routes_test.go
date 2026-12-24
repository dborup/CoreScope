package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
	"github.com/meshcore-analyzer/gateway/gatewaytest"
)

// Routes to a repeater: direct routes, routes through a
// repeater M with evidence, the checks of M, who may
// read them, and the opt-in with a hop that must be one of them.

// routesEnv is the telemetry test env with nodes.multibyte_sup, the target
// heard directly by the bench observer, and helpers for repeaters in
// between. Keys: target 1111…, observer B0B0…, M 3333…, M2 4444….
type routesEnv struct {
	*gwTelEnv
	obs string // the bench observer's id as Heard By spells it
}

func newRoutesEnv(t *testing.T) *routesEnv {
	t.Helper()
	e := &routesEnv{gwTelEnv: newGwTelEnv(t, nil), obs: strings.ToLower(gwTestObserver)}
	// Test fixture only: the ingestor adds this column in production.
	if _, err := e.srv.db.conn.Exec(`ALTER TABLE nodes ADD COLUMN multibyte_sup INTEGER NOT NULL DEFAULT 0`); err != nil &&
		!strings.Contains(err.Error(), "duplicate column") {
		t.Fatal(err)
	}
	e.srv.db.hasMultibyteSupColsFlag.forceTrue()
	e.srv.neighborGraph.Store(NewNeighborGraph())
	return e
}

// heard makes the bench observer (or id) hear pk's own advert directly at
// snr, indexed by node, id and observer as the store's ingest has it.
func (e *routesEnv) heard(pk string, snr float64, id ...string) {
	obs := e.obs
	if len(id) > 0 {
		obs = id[0]
	}
	e.index(hbAdvert(pk, RouteFlood, hbObs(obs, "Bench observer", `[]`, RouteFlood+1, snr, -90)), pk)
}

// index files tx as the store's ingest does: under each node of keys, its
// id, and each observation's observer.
func (e *routesEnv) index(tx *StoreTx, keys ...string) {
	for _, k := range keys {
		hbIndex(e.srv.store, k, tx)
	}
	s := e.srv.store
	s.mu.Lock()
	defer s.mu.Unlock()
	s.byTxID[tx.ID] = tx
	for _, o := range tx.Observations {
		o.TransmissionID = tx.ID
		s.addByObserver(o.ObserverID, o)
	}
}

// middle adds a repeater MeshView knows with 2-byte paths confirmed.
func (e *routesEnv) middle(pk, name string) {
	e.t.Helper()
	e.addNode(pk, name, "repeater", true)
	e.exec(`UPDATE nodes SET multibyte_sup = 2 WHERE public_key = ?`, pk)
}

func (e *routesEnv) exec(q string, args ...interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(q, args...); err != nil {
		e.t.Fatal(err)
	}
}

// listNames has repeater pk's telemetry neighbour list name the target,
// heard heardSecs before its answer at answerAt.
func (e *routesEnv) listNames(pk string, snr float64, heardSecs, answerAt int64) {
	e.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at, neighbours_answer_at) VALUES (?, ?, ?, 1, ?)`,
		pk, accAID, gwTestObserver, answerAt)
	e.exec(`INSERT INTO gateway_telemetry_neighbours (pubkey, prefix, heard_secs, snr) VALUES (?, ?, ?, ?)`, pk, e.target[:12], heardSecs, snr)
}

// edge adds a graph edge between the target and pk.
func (e *routesEnv) edge(pk string, snr float64, ambiguous bool) {
	g := e.srv.getNeighborGraph()
	g.upsertEdge(e.target, pk, pk[:4], e.obs, &snr, time.Unix(1_797_000_000, 0))
	if ambiguous {
		g.MarkAmbiguous(e.target, pk, true)
	}
}

func (e *routesEnv) routes(pk string, mod ...func(*http.Request)) (int, GatewayRoutesResponse, string) {
	e.t.Helper()
	w := e.req("GET", "/api/gateway/routes/"+pk, "", append([]func(*http.Request){withCookie(e.tok)}, mod...)...)
	var got GatewayRoutesResponse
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

func TestGatewayRoutes_DirectThenThroughAHop(t *testing.T) {
	e := newRoutesEnv(t)
	m, m2 := pk789("3"), pk789("4")
	e.heard(e.target, 4)
	e.middle(m, "Middle")
	e.middle(m2, "Graph middle")
	e.heard(m, 8)
	e.heard(m2, 9)
	e.listNames(m, 9.5, 60, 1_797_000_600)
	e.edge(m2, 3, false)
	code, got, body := e.routes(e.target)
	if code != http.StatusOK || got.Target != e.target || len(got.Routes) != 3 {
		t.Fatalf("%d %s", code, body)
	}
	d, viaList, viaGraph := got.Routes[0], got.Routes[1], got.Routes[2]
	if len(d.Hops) != 0 || d.Hops == nil || d.Observer != gwTestObserver || d.ObserverName != "Bench" || d.Snr == nil || *d.Snr != 4 {
		t.Fatalf("direct first: %+v", d)
	}
	if h := onlyHop(viaList.Hops); h == nil || h.Prefix != "3333" || h.Pubkey != m || h.Name != "Middle" || h.Evidence != gwEvidenceList ||
		h.Snr == nil || *h.Snr != 9.5 || h.EvidenceAt == nil || *h.EvidenceAt != 1_797_000_540 || viaList.Snr == nil || *viaList.Snr != 8 {
		t.Fatalf("through the list's M: %+v %+v", viaList, viaList.Hops)
	}
	if h := onlyHop(viaGraph.Hops); h == nil || h.Prefix != "4444" || h.Evidence != gwEvidenceGraph || h.Snr == nil || *h.Snr != 3 ||
		h.EvidenceAt == nil || *h.EvidenceAt != 1_797_000_000 {
		t.Fatalf("through the graph's M: %+v %+v", viaGraph, viaGraph.Hops)
	}
	// The target's own list naming M counts as well: M2 moves up to a list.
	e.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at, neighbours_answer_at) VALUES (?, ?, ?, 1, 1797000900)`,
		e.target, accAID, gwTestObserver)
	e.exec(`INSERT INTO gateway_telemetry_neighbours (pubkey, prefix, heard_secs, snr) VALUES (?, ?, 100, 11)`, e.target, m2[:12])
	_, got, _ = e.routes(e.target)
	if len(got.Routes) != 3 {
		t.Fatalf("routes %+v", got.Routes)
	}
	if h := onlyHop(got.Routes[1].Hops); h == nil || h.Pubkey != m2 || h.Evidence != gwEvidenceList || *h.Snr != 11 || *h.EvidenceAt != 1_797_000_800 {
		t.Fatalf("the target's own list: %+v", got.Routes)
	}
}

func TestGatewayRoutes_NoneIsAnEmptyList(t *testing.T) {
	e := newRoutesEnv(t)
	code, got, body := e.routes(e.target)
	if code != http.StatusOK || got.Routes == nil || len(got.Routes) != 0 || !strings.Contains(body, `"routes":[]`) {
		t.Fatalf("%d %s", code, body)
	}
}

// Every repeater that fails a check of M, or has no evidence, or is not
// heard by a usable Scout, is left out; one good M stays.
func TestGatewayRoutes_TheChecksOfM(t *testing.T) {
	e := newRoutesEnv(t)
	good := pk789("3")
	e.middle(good, "Good")
	e.heard(good, 5)
	e.listNames(good, 6, 10, 1_797_000_000)
	var blacklist []string
	bad := map[string]func(pk string){
		"not confirmed":  func(pk string) { e.exec(`UPDATE nodes SET multibyte_sup = 1 WHERE public_key = ?`, pk) },
		"a room":         func(pk string) { e.exec(`UPDATE nodes SET role = 'room' WHERE public_key = ?`, pk) },
		"forwarding off": func(pk string) { e.exec(`UPDATE gateway_telemetry_nodes SET forwarding_off = 1 WHERE pubkey = ?`, pk) },
		"a twin": func(pk string) {
			e.addNode(pk[:4]+strings.Repeat("0", 60), "Twin", "repeater", true)
		},
		"not heard by a Scout": func(string) {},
		"blacklisted":          func(pk string) { blacklist = append(blacklist, pk) },
	}
	c := byte('5')
	for name, mod := range bad {
		pk := pk789(string(c))
		c++
		e.middle(pk, name)
		if name == "not heard by a Scout" {
			e.heard(pk, 7, "obs-not-a-scout")
		} else {
			e.heard(pk, 7)
		}
		e.listNames(pk, 7, 10, 1_797_000_000)
		mod(pk)
	}
	e.srv.cfg.SetNodeBlacklist(blacklist)
	// The observer's own prefix and the target's.
	asObserver := "b0b0" + strings.Repeat("e", 60)
	asTarget := e.target[:4] + strings.Repeat("e", 60)
	for _, pk := range []string{asObserver, asTarget} {
		e.middle(pk, "Prefix")
		e.heard(pk, 7)
		e.listNames(pk, 7, 10, 1_797_000_000)
	}
	// An ambiguous graph edge is no evidence; no evidence at all neither.
	amb, none := pk789("d"), pk789("e")
	for _, pk := range []string{amb, none} {
		e.middle(pk, "No evidence")
		e.heard(pk, 7)
	}
	e.edge(amb, 7, true)
	// A key MeshView does not know, though a known repeater has its prefix:
	// HopKnown would pass the prefix, but the route would name a stranger.
	unknown := good[:4] + strings.Repeat("e", 60)
	e.heard(unknown, 7)
	e.edge(unknown, 7, false)
	_, got, body := e.routes(e.target)
	if len(got.Routes) != 1 || onlyHop(got.Routes[0].Hops) == nil || got.Routes[0].Hops[0].Pubkey != good {
		t.Fatalf("want only the route through Good: %s", body)
	}
}

// The routes call leaves out an M the identity rule hides, by the matrix
// the hops call, the own-route check and the ingestor's checks share
// (eachIdentityCase), and names it nowhere.
func TestGatewayRoutes_TheIdentityRule(t *testing.T) {
	e := newRoutesEnv(t)
	e.middle(gwIdentityKey, "")
	e.heard(gwIdentityKey, 5)
	e.listNames(gwIdentityKey, 6, 10, 1_797_000_000)
	e.eachIdentityCase(gwIdentityKey, func(c string, hidden bool) {
		code, got, body := e.routes(e.target)
		through := false
		for _, r := range got.Routes {
			for _, h := range r.Hops {
				through = through || h.Pubkey == gwIdentityKey
			}
		}
		named := strings.Contains(body, "abab") || strings.Contains(body, gatewaytest.IdentityNode)
		if code != http.StatusOK || through == hidden || named == hidden {
			t.Errorf("%s, hidden %v: %d, through it %v, named %v: %s", c, hidden, code, through, named, body)
		}
	})
}

// A known companion is no hop, even when one confirmed repeater shares its
// first 2 bytes: HopKnown would pass the prefix (about the repeater), the
// route would name the companion, and the packets would go through the
// repeater, which nothing shows hearing the target.
func TestGatewayRoutes_ACompanionIsNoHop(t *testing.T) {
	e := newRoutesEnv(t)
	twin := "c0c0" + strings.Repeat("1", 60)
	e.middle(twin, "Repeater twin")
	companion := "c0c0" + strings.Repeat("2", 60)
	e.addNode(companion, "Companion", "companion", true)
	e.exec(`UPDATE nodes SET multibyte_sup = 2 WHERE public_key = ?`, companion)
	e.heard(companion, 7)
	e.edge(companion, 7, false)
	if _, got, body := e.routes(e.target); len(got.Routes) != 0 {
		t.Fatalf("a companion offered as the hop: %s", body)
	}
	code, ref, _ := e.set(gwTelHopBody(e.target, gwTestObserver, "c0c0", true))
	if code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid {
		t.Fatalf("on through the companion's prefix: %d %+v", code, ref)
	}
	if n := len(e.telQueued()); n != 0 {
		t.Fatalf("%d telemetry requests queued", n)
	}
	// The same node as a repeater is offered: the role is what kept it out.
	e.exec(`DELETE FROM nodes WHERE public_key = ?`, twin)
	e.exec(`UPDATE nodes SET role = 'repeater' WHERE public_key = ?`, companion)
	if _, got, body := e.routes(e.target); len(got.Routes) != 1 || onlyHop(got.Routes[0].Hops) == nil || got.Routes[0].Hops[0].Pubkey != companion {
		t.Fatalf("as a repeater: %s", body)
	}
}

func TestGatewayRoutes_WhoMayRead(t *testing.T) {
	e := newRoutesEnv(t)
	e.heard(e.target, 4)
	if code, _, _ := e.routes(e.target, func(r *http.Request) { r.Header.Del("Cookie") }); code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", code)
	}
	other := pk789("2")
	e.addNode(other, "Someone else's", "repeater", true)
	if code, _, body := e.routes(other); code != http.StatusForbidden || !strings.Contains(body, gwReasonNotOwner) {
		t.Fatalf("not the owner: %d %s", code, body)
	}
	if code, _, _ := e.routes("xyz"); code != http.StatusBadRequest {
		t.Fatalf("bad key: %d", code)
	}
	if code, _, _ := e.routes(strings.ToUpper(e.target)); code != http.StatusOK {
		t.Fatalf("an upper-case key: %d", code)
	}
	e.allowOnly(pk789("b")) // not the account's companion, pk789("a")
	if code, _, _ := e.routes(e.target); code != http.StatusNotFound {
		t.Fatalf("left out by allowCompanions: %d", code)
	}
	// Turning telemetry on with a hop is closed alike.
	m := pk789("f")
	e.middle(m, "Middle")
	e.heard(m, 8)
	e.listNames(m, 9, 60, 1_797_000_000)
	if code, ref, _ := e.set(gwTelHopBody(e.target, gwTestObserver, "ffff", true)); code != http.StatusNotFound || ref.Reason != "" {
		t.Fatalf("on with a hop, left out: %d %+v", code, ref)
	}
	if n := len(e.telQueued()); n != 0 {
		t.Fatalf("%d telemetry requests queued", n)
	}
	e.allowOnly()
	e.g.enabled = false
	if code, _, _ := e.routes(e.target); code != http.StatusNotFound {
		t.Fatalf("gateway off: %d", code)
	}
}

func gwTelHopBody(target, observer, hop string, on bool) string {
	b, _ := json.Marshal(GatewayTelemetrySetRequest{Target: target, Observer: observer, On: &on, Hop: hop})
	return string(b)
}

// The opt-in with a hop is taken only when observer and hop are one of the
// routes offered now; the hop goes into the queued request.
func TestGatewayTelemetry_OnThroughAHop(t *testing.T) {
	e := newRoutesEnv(t)
	m := pk789("f")
	e.middle(m, "Middle")
	e.heard(m, 8)
	e.listNames(m, 9, 60, 1_797_000_000)
	code, ref, id := e.set(gwTelHopBody(e.target, gwTestObserver, "ffff", true))
	if code != http.StatusAccepted || id == "" {
		t.Fatalf("an offered route: %d %+v", code, ref)
	}
	if q := e.telQueued(); len(q) != 1 || q[0].Hop != "ffff" || q[0].Observer != gwTestObserver {
		t.Fatalf("queued %+v", q)
	}
	for name, hop := range map[string]string{"unknown": "abcd", "the target's own": "1111", "the observer's own": "b0b0"} {
		if code, ref, _ := e.set(gwTelHopBody(e.target, gwTestObserver, hop, true)); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid {
			t.Errorf("%s: %d %+v", name, code, ref)
		}
	}
	for _, hop := range []string{"fff", "fffff", "zzff"} {
		if code, _, _ := e.set(gwTelHopBody(e.target, gwTestObserver, hop, true)); code != http.StatusBadRequest {
			t.Errorf("hop %q: %d", hop, code)
		}
	}
	// Upper case is the same hop.
	code, ref, id = e.set(gwTelHopBody(e.target, gwTestObserver, "FFFF", true))
	if q, ok := e.queuedByID(id); code != http.StatusAccepted || !ok || q.Hop != "ffff" {
		t.Fatalf("upper case: %d %+v %+v", code, ref, q)
	}
	// Another usable observer that does not hear M is no route through M.
	other := strings.Repeat("C1", 32)
	e.setObserver(other, "on", 1, gwTestSource, e.clock)
	e.linkObserver(other, 20) // owned, so the route decides
	if code, ref, _ := e.set(gwTelHopBody(e.target, other, "ffff", true)); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid {
		t.Fatalf("an observer that does not hear M: %d %+v", code, ref)
	}
	// Turning off ignores a hop, as it ignores the observer.
	code, ref, id = e.set(gwTelHopBody(e.target, gwTestObserver, "ffff", false))
	if q, ok := e.queuedByID(id); code != http.StatusAccepted || !ok || q.On || q.Hop != "" || q.Observer != "" {
		t.Fatalf("off: %d %+v %+v", code, ref, q)
	}
}

// gwAlong is tx (a no-hop packet, path length 0x00) with path length
// pathLen and the path's hex in front of its payload.
func gwAlong(tx, pathLen, path string) string { return tx[:2] + pathLen + path + tx[4:] }

// A packet with hops is taken only along a route the routes
// call offers for this target through this observer now: one 2-byte hop M
// with its checks and evidence, as for the opt-in. Anything else with hops
// is refused, and nothing of it is queued.
func TestGatewayTx_AHopMustBeOffered(t *testing.T) {
	e := newRoutesEnv(t)
	m := pk789("f")
	e.middle(m, "Middle")
	e.heard(m, 8)
	e.listNames(m, 9, 60, 1_797_000_000)
	req := func() string { return gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, 0x11) }
	login := gwAlong(gwPacket(t, gateway.PayloadAnonReq, gateway.RouteDirect, 0x11), "41", "ffff")
	for name, tx := range map[string]string{"a REQ": gwAlong(req(), "41", "ffff"), "a login": login, "upper case": strings.ToUpper(gwAlong(req(), "41", "ffff"))} {
		if code, ref, _ := e.send(tx); code != http.StatusAccepted {
			t.Fatalf("%s along the offered route: %d %+v", name, code, ref)
		}
	}
	q := e.queued()
	hasLogin := false
	for _, r := range q {
		hasLogin = hasLogin || r.TX == strings.ToLower(login)
		if r.Observer != gwTestObserver || r.TX[2:8] != "41ffff" {
			t.Fatalf("queued %+v", r)
		}
	}
	if len(q) != 3 || !hasLogin {
		t.Fatalf("queued %+v", q)
	}
	for name, tx := range map[string]string{
		"an unknown hop":     gwAlong(req(), "41", "abcd"),
		"the target's own":   gwAlong(req(), "41", "1111"),
		"the observer's own": gwAlong(req(), "41", "b0b0"),
		"two hops":           gwAlong(req(), "42", "ffffabcd"),
		"M twice":            gwAlong(req(), "42", "ffffffff"),
		"a 1-byte hop":       gwAlong(req(), "01", "ff"),
		// Two 1-byte hops whose bytes spell M's prefix: the shape decides
		// before the bytes are compared.
		"two 1-byte hops spelling M": gwAlong(req(), "02", "ffff"),
		"a login, two 1-byte hops":   gwAlong(gwPacket(t, gateway.PayloadAnonReq, gateway.RouteDirect, 0x11), "02", "ffff"),
		"a 3-byte hop":               gwAlong(req(), "81", "ffffff"),
	} {
		if code, ref, _ := e.send(tx); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid || ref.Error == "" {
			t.Errorf("%s: %d %+v", name, code, ref)
		}
	}
	if n := len(e.queued()); n != 3 {
		t.Fatalf("%d queued after the refusals", n)
	}
	// Another usable observer that does not hear M is no route through M.
	other := strings.Repeat("C1", 32)
	e.setObserver(other, "on", 1, gwTestSource, e.clock)
	e.linkObserver(other, 20) // owned, so the route decides
	w := e.req("POST", "/api/gateway/tx", gwBody(other, e.target, gwAlong(req(), "41", "ffff")), withCookie(e.tok))
	if !strings.Contains(w.Body.String(), gwReasonHopInvalid) || w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("an observer that does not hear M: %d %s", w.Code, w.Body)
	}
	// Once M no longer passes its checks, the route is gone.
	e.exec(`UPDATE nodes SET multibyte_sup = 0 WHERE public_key = ?`, m)
	if code, ref, _ := e.send(gwAlong(req(), "41", "ffff")); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid {
		t.Fatalf("M without 2-byte paths: %d %+v", code, ref)
	}
	// No hops: as before.
	if code, ref, _ := e.send(gwTwoByte(t, req())); code != http.StatusAccepted {
		t.Fatalf("no hops: %d %+v", code, ref)
	}
	if n := len(e.queued()); n != 4 {
		t.Fatalf("%d queued", n)
	}
}

// A refused hop takes nothing from the account's window: a burst of
// refusals leaves the whole burst for packets that go.
func TestGatewayTx_ARefusedHopIsNotCharged(t *testing.T) {
	e := newRoutesEnv(t)
	for i := 0; i < gateway.DefaultAccountBurst+2; i++ {
		if code, ref, _ := e.send(gwAlong(gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, 0x11), "41", "abcd")); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonHopInvalid {
			t.Fatalf("refusal %d: %d %+v", i, code, ref)
		}
	}
	for i := 0; i < gateway.DefaultAccountBurst; i++ {
		if code, ref, _ := e.send(gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, 0x11)); code != http.StatusAccepted {
			t.Fatalf("send %d after the refusals: %d %+v", i, code, ref)
		}
	}
}

// queuedByID is the queued telemetry request with id.
func (e *routesEnv) queuedByID(id string) (gateway.TelemetryRequest, bool) {
	for _, q := range e.telQueued() {
		if q.RequestID == id {
			return q, true
		}
	}
	return gateway.TelemetryRequest{}, false
}

// The state names the hops on Via, in order from the observer: each one's
// prefix, and the one repeater MeshView knows by it. A route with no hops
// has an empty list, never null, so there is one shape.
func TestGatewayTelemetry_ViaNamesTheHops(t *testing.T) {
	e := newRoutesEnv(t)
	m, m2 := pk789("3"), pk789("4")
	e.middle(m, "Middle")
	e.middle(m2, "Second")
	e.seedKey(gwTelKey)
	e.seedNode(e.target, accAID, gwTestObserver, 1, nil, nil, nil, nil, nil)
	w := e.req("GET", "/api/gateway/telemetry/"+e.target, "")
	if !strings.Contains(w.Body.String(), `"hops":[]`) || strings.Contains(w.Body.String(), `"hop"`) {
		t.Fatalf("no hops, public: %s", w.Body)
	}
	_, got := e.get("/api/gateway/telemetry/" + e.target)
	if got.Via == nil || got.Via.Hops == nil || len(got.Via.Hops) != 0 {
		t.Fatalf("no hops: %+v", got.Via)
	}
	e.exec(`UPDATE gateway_telemetry_nodes SET hop = '3333' WHERE pubkey = ?`, e.target)
	_, got = e.get("/api/gateway/telemetry/" + e.target)
	if got.Via == nil || !sameHops(got.Via.Hops, GatewayTelemetryHop{Prefix: "3333", Pubkey: m, Name: "Middle"}) {
		t.Fatalf("via %+v", got.Via)
	}
	// A chain, as the ingestor stores it: each hop named, in order.
	e.exec(`UPDATE gateway_telemetry_nodes SET hop = '44443333' WHERE pubkey = ?`, e.target)
	_, got = e.get("/api/gateway/telemetry/" + e.target)
	if got.Via == nil || !sameHops(got.Via.Hops, GatewayTelemetryHop{Prefix: "4444", Pubkey: m2, Name: "Second"},
		GatewayTelemetryHop{Prefix: "3333", Pubkey: m, Name: "Middle"}) {
		t.Fatalf("chain %+v", got.Via)
	}
	// A hidden M keeps its prefix alone, on the owner's view and the public;
	// the other hop keeps its name.
	e.srv.cfg.SetNodeBlacklist([]string{m})
	_, got = e.get("/api/gateway/telemetry/" + e.target)
	if !sameHops(got.Via.Hops, GatewayTelemetryHop{Prefix: "4444", Pubkey: m2, Name: "Second"}, GatewayTelemetryHop{Prefix: "3333"}) {
		t.Fatalf("hidden hop, owner %+v", got.Via.Hops)
	}
	w = e.req("GET", "/api/gateway/telemetry/"+e.target, "")
	var pub GatewayTelemetryPublic
	if err := json.Unmarshal(w.Body.Bytes(), &pub); err != nil || pub.Via == nil ||
		!sameHops(pub.Via.Hops, GatewayTelemetryHop{Prefix: "4444", Pubkey: m2, Name: "Second"}, GatewayTelemetryHop{Prefix: "3333"}) {
		t.Fatalf("hidden hop, public %d %s", w.Code, w.Body)
	}
	e.srv.cfg.SetNodeBlacklist(nil)
	e.exec(`UPDATE gateway_telemetry_nodes SET hop = '3333' WHERE pubkey = ?`, e.target)
	w = e.req("GET", "/api/gateway/telemetry/"+e.target, "")
	if err := json.Unmarshal(w.Body.Bytes(), &pub); err != nil || pub.Via == nil || onlyHop(pub.Via.Hops) == nil || pub.Via.Hops[0].Name != "Middle" {
		t.Fatalf("public %d %s", w.Code, w.Body)
	}
	// A hop MeshView no longer knows keeps its prefix alone.
	e.exec(`DELETE FROM nodes WHERE public_key = ?`, m)
	_, got = e.get("/api/gateway/telemetry/" + e.target)
	if !sameHops(got.Via.Hops, GatewayTelemetryHop{Prefix: "3333"}) {
		t.Fatalf("unknown hop %+v", got.Via.Hops)
	}
	// A stored value no chain reads (the ingestor stores none) is one hop
	// that names no repeater, not none: the route is not shown as direct.
	e.exec(`UPDATE gateway_telemetry_nodes SET hop = '44443' WHERE pubkey = ?`, e.target)
	_, got = e.get("/api/gateway/telemetry/" + e.target)
	if !sameHops(got.Via.Hops, GatewayTelemetryHop{Prefix: "44443"}) {
		t.Fatalf("unreadable chain %+v", got.Via.Hops)
	}
}

// A route's chain is its hops' prefixes run together, in order, as the
// opt-in, the queue and the switch job spell it; "" for a direct route.
func TestGatewayRoute_Chain(t *testing.T) {
	two := GatewayRoute{Hops: []GatewayRouteHop{{Prefix: "3333"}, {Prefix: "4444"}}}
	if got := two.chain(); got != "33334444" {
		t.Fatalf("two hops: %q", got)
	}
	if got := (GatewayRoute{Hops: []GatewayRouteHop{}}).chain(); got != "" {
		t.Fatalf("direct: %q", got)
	}
}

// noHops is a route's hops when it has none: an empty list, sent as [].
var noHops = []GatewayTelemetryHop{}

// onlyHop is the one hop of a route with exactly one, else nil.
func onlyHop[H any](hops []H) *H {
	if len(hops) != 1 {
		return nil
	}
	return &hops[0]
}

// sameHops reports whether got is want, in order.
func sameHops(got []GatewayTelemetryHop, want ...GatewayTelemetryHop) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

// The reads the routes and the hop's name make use indexes: the
// neighbour lists by prefix, the nodes by their primary key.
func TestGatewayRoutes_QueryPlans(t *testing.T) {
	e := newRoutesEnv(t)
	plan := func(q string, args ...interface{}) string {
		t.Helper()
		rows, err := e.srv.db.conn.Query(`EXPLAIN QUERY PLAN `+q, args...)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var out []string
		for rows.Next() {
			var id, parent, nu int
			var detail string
			if err := rows.Scan(&id, &parent, &nu, &detail); err != nil {
				t.Fatal(err)
			}
			out = append(out, detail)
		}
		return strings.Join(out, " | ")
	}
	if p := plan(sqlRouteListsNaming, e.target[:12]); !strings.Contains(p, "idx_gateway_telemetry_neighbours_prefix") || strings.Contains(p, "SCAN g") {
		t.Errorf("lists naming the target: %s", p)
	}
	if p := plan(sqlRouteNodeNames, `["`+e.target+`"]`); !strings.Contains(p, "SEARCH n USING INDEX sqlite_autoindex_nodes_1") || strings.Contains(p, "SCAN n") {
		t.Errorf("repeater names: %s", p)
	}
	if p := plan(sqlGatewayTelemetryHop, "3333", "3333g"); !strings.Contains(p, "SEARCH nodes USING INDEX sqlite_autoindex_nodes_1") {
		t.Errorf("the hop's name: %s", p)
	}
}

// The observer page's list names the hops each repeater is asked through,
// in order: the one repeater with each prefix; the prefix alone when the
// node list hides it or two repeaters share it.
func TestGatewayTelemetryObserver_NamesTheHop(t *testing.T) {
	e := newRoutesEnv(t)
	m := pk789("3")
	e.middle(m, "Middle")
	e.scoutOptIn(e.target, gwTestObserver, nil)
	hopsOf := func() []GatewayTelemetryHop {
		t.Helper()
		w, got := e.scoutList(gwTestObserver)
		if w.Code != http.StatusOK || len(got.Repeaters) != 1 {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		return got.Repeaters[0].Hops
	}
	if h := hopsOf(); h == nil || len(h) != 0 {
		t.Fatalf("asked directly: %+v", h)
	}
	e.exec(`UPDATE gateway_telemetry_nodes SET hop = '3333' WHERE pubkey = ?`, e.target)
	if h := hopsOf(); !sameHops(h, GatewayTelemetryHop{Prefix: "3333", Pubkey: m, Name: "Middle"}) {
		t.Fatalf("hop %+v", h)
	}
	m2 := pk789("4")
	e.middle(m2, "Second")
	e.exec(`UPDATE gateway_telemetry_nodes SET hop = '33334444' WHERE pubkey = ?`, e.target)
	if h := hopsOf(); !sameHops(h, GatewayTelemetryHop{Prefix: "3333", Pubkey: m, Name: "Middle"}, GatewayTelemetryHop{Prefix: "4444", Pubkey: m2, Name: "Second"}) {
		t.Fatalf("chain %+v", h)
	}
	e.srv.cfg.SetNodeBlacklist([]string{m})
	if h := hopsOf(); !sameHops(h, GatewayTelemetryHop{Prefix: "3333"}, GatewayTelemetryHop{Prefix: "4444", Pubkey: m2, Name: "Second"}) {
		t.Fatalf("hidden hop %+v", h)
	}
	e.srv.cfg.SetNodeBlacklist(nil)
	e.exec(`UPDATE gateway_telemetry_nodes SET hop = '3333' WHERE pubkey = ?`, e.target)
	e.middle("3333"+strings.Repeat("0", 60), "Twin")
	if h := hopsOf(); !sameHops(h, GatewayTelemetryHop{Prefix: "3333"}) {
		t.Fatalf("two alike %+v", h)
	}
}

// At most gwRouteMax routes are answered, the strongest; at most
// gwRouteMaxHops repeaters are looked at as M, the strongest evidence.
func TestGatewayRoutes_Capped(t *testing.T) {
	e := newRoutesEnv(t)
	key := func(i int) string { return fmt.Sprintf("%02X", 0x10+i) + strings.Repeat("C", 62) }
	for i := 0; i < gwRouteMax+5; i++ {
		e.setObserver(key(i), "on", 1, gwTestSource, e.clock)
		e.linkObserver(key(i), 100+i) // the account's own, so offered
		e.heard(e.target, float64(i), strings.ToLower(key(i)))
	}
	_, got, body := e.routes(e.target)
	if len(got.Routes) != gwRouteMax || got.Routes[0].Snr == nil || *got.Routes[0].Snr != float64(gwRouteMax+4) ||
		*got.Routes[gwRouteMax-1].Snr != 5 {
		t.Fatalf("direct: %d routes %s", len(got.Routes), body)
	}

	e = newRoutesEnv(t)
	for i := 0; i < gwRouteMaxHops+6; i++ {
		m := fmt.Sprintf("%04x", 0x5000+i) + strings.Repeat("5", 60)
		e.middle(m, "M")
		e.heard(m, 1)
		e.listNames(m, float64(i), 10, 1_797_000_000)
	}
	_, got, body = e.routes(e.target)
	if len(got.Routes) != gwRouteMaxHops || *got.Routes[0].Hops[0].Snr != float64(gwRouteMaxHops+5) || *got.Routes[gwRouteMaxHops-1].Hops[0].Snr != 6 {
		t.Fatalf("through a hop: %d routes %s", len(got.Routes), body)
	}
}

// The admin console's listener serves the routes call with its own session,
// so its check can go through a repeater in between; the
// main session does not open it there.
func TestConsoleGatewayRoutes_TheConsolesOwnSession(t *testing.T) {
	e := newCliEnv(t, nil)
	hbIndex(e.srv.store, e.target, hbAdvert(e.target, RouteFlood, hbObs(strings.ToLower(gwTestObserver), "Bench observer", `[]`, RouteFlood+1, 4, -90)))
	con := withNamedCookie(account.ConsoleCookieName, e.ctok)
	get := func(pk string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
		t.Helper()
		return e.con.cReq("GET", "/api/gateway/routes/"+pk, "", mod...)
	}
	w := get(e.target, con)
	var got GatewayRoutesResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		t.Fatalf("console: %d %s", w.Code, w.Body.String())
	}
	if got.Target != e.target || len(got.Routes) != 1 || got.Routes[0].Observer != gwTestObserver || len(got.Routes[0].Hops) != 0 {
		t.Fatalf("console routes: %+v", got)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q", cc)
	}
	if w := get(strings.ToUpper(e.target), con); w.Code != http.StatusOK {
		t.Fatalf("an upper-case key: %d", w.Code)
	}
	if w := get(e.target); w.Code != http.StatusUnauthorized {
		t.Fatalf("no session: %d", w.Code)
	}
	if w := get(e.target, withCookie(e.tok)); w.Code != http.StatusUnauthorized {
		t.Fatalf("the main session on the console: %d", w.Code)
	}
	other := pk789("2")
	e.addNode(other, "Someone else's", "repeater", true)
	if w := get(other, con); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), gwReasonNotOwner) {
		t.Fatalf("not the owner: %d %s", w.Code, w.Body.String())
	}
	for _, bad := range []string{"xyz", e.target + "/x", ""} {
		if w := get(bad, con); w.Code != http.StatusBadRequest {
			t.Fatalf("bad key %q: %d", bad, w.Code)
		}
	}
	if w := e.con.cReq("POST", "/api/gateway/routes/"+e.target, "{}", con); w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d", w.Code)
	}
	if w := e.req("GET", "/api/gateway/routes/"+e.target, "", withCookie(e.tok)); w.Code != http.StatusOK {
		t.Fatalf("the main listener as before: %d", w.Code)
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

// The tx route's API text names hop_invalid, the shape it asks for, and
// where the check stands among the others, and the owner's
// own route with its limits.
func TestOpenAPI_GatewayTxNamesTheHopCheck(t *testing.T) {
	meta, ok := routeDescriptions()["POST /api/gateway/tx"]
	if !ok {
		t.Fatal("route not described")
	}
	d := meta.Description
	for _, want := range []string{"hop_invalid", "one hop at 2-byte path hashes", "GET /api/gateway/routes/{pubkey}", "hops[0].prefix",
		"observer_no_cli, hop_invalid, seen_before, limits", "{observer, target, tx, own}", "own true", "gateway.maxHops",
		"gateway.ownRouteNeedsEvidence", "a hidden repeater reads as an unknown one"} {
		if !strings.Contains(d, want) {
			t.Errorf("the description does not say %q", want)
		}
	}
}

// The telemetry opt-in's API text names a chain and the owner's own route
// with its limits.
func TestOpenAPI_GatewayTelemetryNamesTheOwnRoute(t *testing.T) {
	meta, ok := routeDescriptions()["POST /api/gateway/telemetry"]
	if !ok {
		t.Fatal("route not described")
	}
	d := meta.Description
	for _, want := range []string{"{target, observer, on, hop, own, autoSwitch}", "one to four of them", "unless own",
		"gateway.maxHops", "gateway.ownRouteNeedsEvidence", "a hidden repeater reads as an unknown one"} {
		if !strings.Contains(d, want) {
			t.Errorf("the description does not say %q", want)
		}
	}
}

// Perf proof (AGENTS.md rule 0) for the routes call at a public site's
// size: 2000 repeaters, 30K transmissions with 150K observations, and the
// worst case for the call, a target and gwRouteMaxHops+6 candidates for M
// that are each indexed under every transmission, so each of its
// DirectObservers reads walks all 150K. Run with -v for the numbers.
func TestGatewayRoutes_CostAtSiteSize(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("timing")
	}
	e := newRoutesEnv(t)
	keys := heardByBenchFill(t, e.srv.db, e.srv.store, 2000, 30000, 5)
	// The store indexes a transmission under a node once, by its ID: the
	// adverts below take IDs after the fixture's.
	if hbTxSeq < len(e.srv.store.packets) {
		hbTxSeq = len(e.srv.store.packets)
	}
	hub := func(pk string) {
		for _, tx := range e.srv.store.packets {
			e.srv.store.addToByNode(tx, pk)
		}
	}
	hub(e.target)
	e.heard(e.target, 4)
	hops := keys[1 : 1+gwRouteMaxHops+6]
	for i, m := range hops {
		e.exec(`UPDATE nodes SET multibyte_sup = 2 WHERE public_key = ?`, m)
		e.edge(m, float64(i), false)
		hub(m)
		e.heard(m, 8)
	}
	code, got, body := e.routes(e.target)
	if code != http.StatusOK || len(got.Routes) != 1+gwRouteMaxHops || onlyHop(got.Routes[1].Hops) == nil {
		t.Fatalf("%d: %d routes %.300s", code, len(got.Routes), body)
	}
	path := "/api/gateway/routes/" + e.target
	r := testing.Benchmark(func(b *testing.B) {
		for n := 0; n < b.N; n++ {
			if w := e.req("GET", path, "", withCookie(e.tok)); w.Code != http.StatusOK {
				b.Fatalf("status %d", w.Code)
			}
		}
	})
	per := time.Duration(r.NsPerOp())
	t.Logf("routes call, target and %d candidates over 150K observations each: %v/op, %d B/op, %d allocs/op (%d runs)",
		gwRouteMaxHops, per, r.AllocedBytesPerOp(), r.AllocsPerOp(), r.N)
	if per > 500*time.Millisecond {
		t.Fatalf("the routes call costs %v at a site's size", per)
	}
}
