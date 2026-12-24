package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// The pages offer only the account's own Scouts: the observer list, the
// routes and the hops calls name only observers whose node the account has
// an active verified link to, as only those can send for it (§9).

// unownedObservers adds C1 (not linked), C2 (linked, self-reported), C3
// (another account's) and C4 (linked, removed), all offering downlink now.
func (e *gwEnv) unownedObservers() []string {
	e.t.Helper()
	ids := []string{strings.Repeat("C1", 32), strings.Repeat("C2", 32), strings.Repeat("C3", 32), strings.Repeat("C4", 32)}
	for _, id := range ids {
		e.setObserver(id, gateway.StateOn, 1, gwTestSource, e.clock)
	}
	e.linkFixture(lnkID(40), accAID, strings.ToLower(ids[1]), account.TierSelfReported, e.now)
	other := strings.Repeat("7b", 16)
	seedAccount1129(e.t, e.srv.db.conn, other, pk789("b"), nil, e.now.UnixMilli())
	e.linkFixture(lnkID(41), other, strings.ToLower(ids[2]), account.TierVerified, e.now)
	e.linkFixture(lnkID(42), accAID, strings.ToLower(ids[3]), account.TierVerified, e.now)
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'removed', ended_at = ? WHERE link_id = ?`, e.now.UnixMilli(), lnkID(42)); err != nil {
		e.t.Fatal(err)
	}
	return ids
}

func observerIDs(body []byte) []string {
	var got GatewayObserversResponse
	if err := json.Unmarshal(body, &got); err != nil {
		return []string{"unreadable: " + err.Error()}
	}
	ids := []string{}
	for _, o := range got.Observers {
		ids = append(ids, o.ID)
	}
	return ids
}

func TestGatewayObservers_OnlyOwnScouts(t *testing.T) {
	e := newGwEnv(t, nil)
	ids := e.unownedObservers()
	w := e.req("GET", "/api/gateway/observers", "", withCookie(e.tok))
	if got := observerIDs(w.Body.Bytes()); w.Code != http.StatusOK || len(got) != 1 || got[0] != gwTestObserver {
		t.Fatalf("own only: %d %v", w.Code, got)
	}
	// Linked: listed.
	e.linkObserver(ids[0], 43)
	w = e.req("GET", "/api/gateway/observers", "", withCookie(e.tok))
	if got := observerIDs(w.Body.Bytes()); len(got) != 2 {
		t.Fatalf("linked C1: %v", got)
	}
	// No Scout of its own: an empty list, not a refusal.
	e.unlinkObserver()
	if _, err := e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE link_id = ?`, lnkID(43)); err != nil {
		t.Fatal(err)
	}
	w = e.req("GET", "/api/gateway/observers", "", withCookie(e.tok))
	if got := observerIDs(w.Body.Bytes()); w.Code != http.StatusOK || len(got) != 0 || !strings.Contains(w.Body.String(), `"observers":[]`) {
		t.Fatalf("none of its own: %d %s", w.Code, w.Body)
	}
}

func ownScouts(t *testing.T, body []byte) (int, int) {
	t.Helper()
	var got GatewayObserversResponse
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("%v: %s", err, body)
	}
	return len(got.Observers), got.OwnScouts
}

// own_scouts counts the account's own Scouts that have ever reported a
// downlink state, quiet ones too, so a page with an empty list can tell a
// Scout that is linked but silent from no Scout at all.
func TestGatewayObservers_OwnScoutsCountsQuietOnes(t *testing.T) {
	e := newGwEnv(t, nil)
	ids := e.unownedObservers()
	get := func() (int, int) {
		t.Helper()
		w := e.req("GET", "/api/gateway/observers", "", withCookie(e.tok))
		if w.Code != http.StatusOK {
			t.Fatalf("status %d", w.Code)
		}
		return ownScouts(t, w.Body.Bytes())
	}
	// The bench observer only: the others are not the account's (C1 not
	// linked, C2 self-reported, C3 another account's, C4 removed).
	if n, own := get(); n != 1 || own != 1 {
		t.Fatalf("bench: %d listed, own_scouts %d", n, own)
	}
	// Quiet past gateway.observerFreshMinutes: not listed, still counted.
	e.setObserver(gwTestObserver, gateway.StateOn, 1, gwTestSource, e.clock.Add(-2*e.g.limits.ObserverFresh))
	if n, own := get(); n != 0 || own != 1 {
		t.Fatalf("quiet: %d listed, own_scouts %d", n, own)
	}
	// A second one of its own, offering downlink: listed, both counted.
	e.linkObserver(ids[0], 43)
	if n, own := get(); n != 1 || own != 2 {
		t.Fatalf("C1 linked: %d listed, own_scouts %d", n, own)
	}
	// A blacklisted one is neither listed nor counted.
	e.g.blacklisted = func(id string) bool { return strings.EqualFold(id, ids[0]) }
	if n, own := get(); n != 0 || own != 1 {
		t.Fatalf("C1 blacklisted: %d listed, own_scouts %d", n, own)
	}
	// Unlinked, none; and an owned observer that never reported downlink
	// (a plain observer, no Scout) is not counted either.
	e.g.blacklisted = nil
	e.unlinkObserver()
	if _, err := e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE link_id = ?`, lnkID(43)); err != nil {
		t.Fatal(err)
	}
	plain := strings.Repeat("C6", 32)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, 'Plain', 'XXX')`, plain); err != nil {
		t.Fatal(err)
	}
	e.linkObserver(plain, 44)
	if n, own := get(); n != 0 || own != 0 {
		t.Fatalf("unlinked, a plain observer owned: %d listed, own_scouts %d", n, own)
	}
	if !strings.Contains(string(e.req("GET", "/api/gateway/observers", "", withCookie(e.tok)).Body.Bytes()), `"own_scouts":0`) {
		t.Fatal("own_scouts left out at 0")
	}
}

// The console's listener lists the same: its own Scouts only.
func TestConsoleGatewayObservers_OnlyOwnScouts(t *testing.T) {
	e := newCliEnv(t, nil)
	e.unownedObservers()
	w := e.con.cReq("GET", "/api/gateway/observers", "", withNamedCookie(account.ConsoleCookieName, e.ctok))
	if got := observerIDs(w.Body.Bytes()); w.Code != http.StatusOK || len(got) != 1 || got[0] != gwTestObserver {
		t.Fatalf("console: %d %v", w.Code, got)
	}
}

// The routes call offers only routes through the account's own Scouts,
// and filters them before its cap: routes through other observers never
// crowd an own one out.
func TestGatewayRoutes_OnlyOwnScouts(t *testing.T) {
	e := newRoutesEnv(t)
	ids := e.unownedObservers()
	e.heard(e.target, 4)
	for i, id := range ids {
		e.heard(e.target, float64(10+i), strings.ToLower(id))
	}
	if _, got, body := e.routes(e.target); len(got.Routes) != 1 || got.Routes[0].Observer != gwTestObserver {
		t.Fatalf("own only: %s", body)
	}
	e.linkObserver(ids[0], 43)
	if _, got, body := e.routes(e.target); len(got.Routes) != 2 || got.Routes[0].Observer != ids[0] {
		t.Fatalf("linked C1: %s", body)
	}

	e = newRoutesEnv(t)
	key := func(i int) string { return fmt.Sprintf("%02X", 0x10+i) + strings.Repeat("C", 62) }
	for i := 0; i < gwRouteMax+5; i++ {
		e.setObserver(key(i), gateway.StateOn, 1, gwTestSource, e.clock)
		e.heard(e.target, float64(i), strings.ToLower(key(i)))
	}
	// Only the three weakest are the account's.
	for i := 0; i < 3; i++ {
		e.linkObserver(key(i), 50+i)
	}
	_, got, body := e.routes(e.target)
	if len(got.Routes) != 3 {
		t.Fatalf("the cap: %d routes %s", len(got.Routes), body)
	}
	for _, r := range got.Routes {
		if r.Observer != key(0) && r.Observer != key(1) && r.Observer != key(2) {
			t.Fatalf("the cap: route through %s", r.Observer[:4])
		}
	}
}

// The hops call names only the account's own Scouts as first links.
func TestGatewayHops_OnlyOwnScouts(t *testing.T) {
	e := newRoutesEnv(t)
	ids := e.unownedObservers()
	_, got, body := e.hops(e.target)
	if len(got.Observers) != 1 || got.Observers[0].Observer != gwTestObserver {
		t.Fatalf("own only: %s", body)
	}
	e.linkObserver(ids[0], 43)
	if _, got, body := e.hops(e.target); len(got.Observers) != 2 {
		t.Fatalf("linked C1: %s", body)
	}
	// The base is kept and shared, filtered after it: unlinked, the bench
	// observer leaves the next answer from the same base.
	e.unlinkObserver()
	w := e.req("GET", "/api/gateway/hops/"+e.target, "", withCookie(e.tok))
	var again GatewayHopsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &again); err != nil || len(again.Observers) != 1 || again.Observers[0].Observer != ids[0] {
		t.Fatalf("bench unlinked: %s", w.Body)
	}
}
