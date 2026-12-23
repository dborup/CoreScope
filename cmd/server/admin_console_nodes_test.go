package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// The admin console's node list: the account's active verified
// links to repeaters, under the console's session only.

func (e *cliEnv) consoleNodes(mod ...func(*http.Request)) (int, ConsoleNodesResponse, string) {
	e.t.Helper()
	w := e.con.cReq("GET", "/api/console/nodes", "", mod...)
	var got ConsoleNodesResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		e.t.Fatalf("Cache-Control %q", cc)
	}
	return w.Code, got, w.Body.String()
}

func TestConsoleNodes_ListsTheAccountsVerifiedRepeaters(t *testing.T) {
	e := newCliEnv(t, nil)
	db := e.srv.db.conn
	other := strings.Repeat("7c", 16)
	if _, err := db.Exec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, other); err != nil {
		t.Fatal(err)
	}
	early := e.now.Add(-time.Hour)
	add := func(i int, pk, name, role, aid, tier string, at time.Time) {
		if name != "" {
			e.addNode(pk, name, role, false)
		}
		e.linkFixture(lnkID(20+i), aid, pk, tier, at)
	}
	add(1, pk789("2"), "Spaced role", " Repeater ", accAID, account.TierVerified, early) // listed, first
	add(2, pk789("3"), "Self-reported", "repeater", accAID, account.TierSelfReported, early)
	add(3, pk789("4"), "A room", "room", accAID, account.TierVerified, early)
	add(4, pk789("5"), "A companion", "companion", accAID, account.TierVerified, early)
	add(5, pk789("6"), "Someone else's", "repeater", other, account.TierVerified, early)
	add(6, pk789("7"), "", "", accAID, account.TierVerified, early) // never heard: no nodes row
	add(7, pk789("8"), "Left", "repeater", accAID, account.TierVerified, early)
	if _, err := db.Exec(`UPDATE account_node_links SET status = 'left', ended_at = 1 WHERE link_id = ?`, lnkID(27)); err != nil {
		t.Fatal(err)
	}
	code, got, body := e.consoleNodes(withNamedCookie(account.ConsoleCookieName, e.ctok))
	if code != http.StatusOK {
		t.Fatalf("nodes: %d %s", code, body)
	}
	// Oldest link first, then by key: the target (pk789("1")) and the
	// observer (B0…) were linked at the same moment.
	want := []ConsoleNode{{pk789("2"), "Spaced role"}, {e.target, "Hilltop"}, {strings.ToLower(gwTestObserver), "Bench observer"}}
	if len(got.Nodes) != len(want) {
		t.Fatalf("nodes %+v", got.Nodes)
	}
	for i := range want {
		if got.Nodes[i] != want[i] {
			t.Fatalf("node %d: %+v, want %+v", i, got.Nodes[i], want[i])
		}
	}
	if strings.Contains(body, accAID) || strings.Contains(body, other) {
		t.Fatal("the list carries an account id")
	}
}

func TestConsoleNodes_BoundedAndEmpty(t *testing.T) {
	e := newCliEnv(t, nil)
	e.svc.limits.MaxLinkedNodes = 1
	if _, got, _ := e.consoleNodes(withNamedCookie(account.ConsoleCookieName, e.ctok)); len(got.Nodes) != 1 || got.Nodes[0].PubKey != e.target {
		t.Fatalf("bounded: %+v", got.Nodes)
	}
	e.svc.limits.MaxLinkedNodes = 10
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'left', ended_at = 1`); err != nil {
		t.Fatal(err)
	}
	code, _, body := e.consoleNodes(withNamedCookie(account.ConsoleCookieName, e.ctok))
	if code != http.StatusOK || body != "{\"nodes\":[]}\n" {
		t.Fatalf("empty: %d %q", code, body)
	}
}

func TestConsoleNodes_NeedsTheConsolesSession(t *testing.T) {
	e := newCliEnv(t, nil)
	for name, mod := range map[string]func(*http.Request){
		"no cookie":         func(*http.Request) {},
		"main session":      withNamedCookie(account.CookieName, e.tok),
		"main as console's": withNamedCookie(account.ConsoleCookieName, e.tok),
		"garbage":           withNamedCookie(account.ConsoleCookieName, "x"),
	} {
		// Only the error: nothing after it, not even an empty list.
		if code, _, body := e.consoleNodes(mod); code != http.StatusUnauthorized || body != "{\"error\":\"not signed in to the admin console\"}\n" {
			t.Errorf("%s: %d %q", name, code, body)
		}
	}
	// The main listener has no such route.
	if w := e.req("GET", "/api/console/nodes", "", withCookie(e.tok)); w.Code == http.StatusOK || strings.Contains(w.Body.String(), "Hilltop") {
		t.Fatalf("main listener: %d", w.Code)
	}
	if w := e.con.cReq("POST", "/api/console/nodes", "{}", withNamedCookie(account.ConsoleCookieName, e.ctok)); w.Code != http.StatusNotFound {
		t.Fatalf("POST: %d", w.Code)
	}
}

// The node routes for the access check: the observers that heard the node directly,
// and an access list the console has just read, matched without storing.

func (e *cliEnv) consoleDirect(pk string, mod ...func(*http.Request)) (int, ConsoleDirectObserversResponse, string) {
	e.t.Helper()
	w := e.con.cReq("GET", "/api/console/nodes/"+pk+"/direct-observers", "",
		append([]func(*http.Request){withNamedCookie(account.ConsoleCookieName, e.ctok)}, mod...)...)
	var got ConsoleDirectObserversResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
	}
	return w.Code, got, w.Body.String()
}

func TestConsoleDirectObservers_TheNodesHeardByDirectList(t *testing.T) {
	e := newCliEnv(t, nil)
	e.srv.cfg.SetHiddenNamePrefixes([]string{"HIDE"})
	obs := strings.ToLower(gwTestObserver)
	hbIndex(e.srv.store, e.target,
		hbAdvert(e.target, RouteFlood,
			hbObs(obs, "Bench observer", `[]`, RouteFlood+1, 7, -80),
			hbObs("obs-far", "Far", `[]`, RouteFlood+1, -9, -120),
			hbObs("obs-hidden", "HIDE me", `[]`, RouteFlood+1, 12, -60),
			hbObs("obs-relay", "Relay", `["C3D4"]`, RouteFlood+1, 11, -50)),
		hbAdvert(e.target, RouteDirect, hbObs(obs, "Bench observer", `[]`, RouteDirect+1, 8, -78)))
	code, got, body := e.consoleDirect(e.target)
	if code != http.StatusOK {
		t.Fatalf("direct observers: %d %s", code, body)
	}
	if len(got.Observers) != 2 {
		t.Fatalf("observers %+v: want the bench observer and obs-far, not the hidden or relay one", got.Observers)
	}
	b, far := got.Observers[0], got.Observers[1]
	if b.ObserverID != obs || b.ObserverName != "Bench observer" || b.PacketCount != 2 || b.AvgSnr == nil || *b.AvgSnr != 7.5 {
		t.Fatalf("bench observer %+v", b)
	}
	if far.ObserverID != "obs-far" || far.PacketCount != 1 || far.AvgSnr == nil || *far.AvgSnr != -9 {
		t.Fatalf("far observer %+v", far)
	}
	// The same rows as the node's health, after its hidden filter.
	health, err := e.srv.store.GetNodeHealth(e.target, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	hidden, _ := e.srv.heardByHiddenFilter(context.Background(), nil)
	applyVisibleHeardBy(health, hidden)
	want, _ := json.Marshal(health["directObservers"])
	if have, _ := json.Marshal(got.Observers); string(have) != string(want) {
		t.Fatalf("direct observers %s, health %s", have, want)
	}

	// A node nothing heard: an empty list, not null.
	other := pk789("2")
	e.addNode(other, "Quiet", "repeater", true)
	e.linkFixture(lnkID(30), accAID, other, account.TierVerified, e.now)
	if code, _, body := e.consoleDirect(other); code != http.StatusOK || body != "{\"observers\":[]}\n" {
		t.Fatalf("quiet node: %d %q", code, body)
	}
}

func TestConsoleDirectObservers_OnlyTheAccountsVisibleNode(t *testing.T) {
	e := newCliEnv(t, nil)
	self, hidden, banned := pk789("3"), pk789("4"), pk789("6")
	e.addNode(self, "Self-reported", "repeater", true)
	e.linkFixture(lnkID(31), accAID, self, account.TierSelfReported, e.now)
	e.addNode(hidden, "HIDE hill", "repeater", true)
	e.linkFixture(lnkID(32), accAID, hidden, account.TierVerified, e.now)
	e.addNode(banned, "Banned", "repeater", true)
	e.linkFixture(lnkID(34), accAID, banned, account.TierVerified, e.now)
	e.srv.cfg.SetHiddenNamePrefixes([]string{"HIDE"})
	e.srv.cfg.SetNodeBlacklist([]string{banned})
	for name, pk := range map[string]string{"self-reported": self, "not linked": pk789("5"), "hidden": hidden, "blacklisted": banned} {
		if code, _, body := e.consoleDirect(pk); code != http.StatusNotFound || body != "{\"error\":\"Not found\"}\n" {
			t.Errorf("%s: %d %s", name, code, body)
		}
	}
	if code, _, _ := e.consoleDirect("abc"); code != http.StatusBadRequest {
		t.Errorf("a bad key: %d", code)
	}
	path := "/api/console/nodes/" + e.target + "/direct-observers"
	for name, w := range map[string]*httptest.ResponseRecorder{
		"no cookie":        e.con.cReq("GET", path, ""),
		"the main session": e.con.cReq("GET", path, "", withCookie(e.tok)),
	} {
		if w.Code != http.StatusUnauthorized || w.Body.String() != "{\"error\":\"not signed in to the admin console\"}\n" {
			t.Errorf("%s: %d %s", name, w.Code, w.Body.String())
		}
	}
	if w := e.req("GET", path, "", withNamedCookie(account.ConsoleCookieName, e.ctok)); w.Code != http.StatusNotFound {
		t.Errorf("main listener: %d", w.Code)
	}
	if w := e.con.cReq("POST", path, "{}", withNamedCookie(account.ConsoleCookieName, e.ctok)); w.Code != http.StatusNotFound {
		t.Errorf("POST: %d", w.Code)
	}
}

func (e *cliEnv) explain(pk, entries string, mod ...func(*http.Request)) (int, ConsoleExplainedAccessList, string) {
	e.t.Helper()
	w := e.akPost(pk, "explain-access-list", `{"entries":"`+entries+`"}`, mod...)
	var got ConsoleExplainedAccessList
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
	}
	return w.Code, got, w.Body.String()
}

func TestConsoleExplainAccessList_MatchesWithoutStoring(t *testing.T) {
	e := newCliEnv(t, nil)
	var companion string
	if err := e.srv.db.conn.QueryRow(`SELECT pubkey FROM account_identities WHERE account_id = ?`, accAID).Scan(&companion); err != nil {
		t.Fatal(err)
	}
	tele := strings.Repeat("7e", 32)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_telemetry_key (id, pubkey, created_at) VALUES (1, ?, 1)`, tele); err != nil {
		t.Fatal(err)
	}
	e.srv.db.hasGatewayTelemetryFlag.forceTrue()
	reported, removed := akServerKey("1"), akServerKey("2")
	e.akFixture(accAID, e.target, reported, account.KeyPending, 100, 200)
	e.akFixture(accAID, e.target, removed, account.KeyRemoved, 110, 300)
	const stored = "c0ffeec0ffee03"
	e.akList(accAID, e.target, stored, 400)
	entries := tele[:12] + "01" + companion[:12] + "03" + reported[:12] + "03" + removed[:12] + "03" + "abcdefabcdef03"
	before := e.akCount()
	code, got, body := e.explain(e.target, strings.ToUpper(entries))
	if code != http.StatusOK {
		t.Fatalf("explain: %d %s", code, body)
	}
	want := []AccessListEntry{
		{Prefix: tele[:12], Perms: 1, Known: KnownTelemetry, Key: tele},
		{Prefix: companion[:12], Perms: 3, Admin: true, Known: KnownCompanion, Key: companion},
		{Prefix: reported[:12], Perms: 3, Admin: true, Known: KnownReported, Key: reported, Status: account.KeyPending},
		{Prefix: removed[:12], Perms: 3, Admin: true, Known: KnownReported, Key: removed, Status: account.KeyRemoved, BackAfterRemoval: true},
		{Prefix: "abcdefabcdef", Perms: 3, Admin: true},
	}
	if got.CoOwners || len(got.Entries) != len(want) {
		t.Fatalf("explained %+v", got)
	}
	for i := range want {
		if got.Entries[i] != want[i] {
			t.Errorf("entry %d: %+v, want %+v", i, got.Entries[i], want[i])
		}
	}
	if e.akCount() != before {
		t.Fatal("explaining queued a report")
	}
	if _, keys := e.akGet(true, e.target); keys.AccessList == nil || keys.AccessList.ReadAt != 400 || len(keys.AccessList.Entries) != 1 || keys.AccessList.Entries[0].Prefix != stored[:12] {
		t.Fatalf("the stored list changed: %+v", keys.AccessList)
	}
	other := strings.Repeat("ab", 16)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, other); err != nil {
		t.Fatal(err)
	}
	e.linkFixture(lnkID(33), other, e.target, account.TierVerified, e.now)
	if _, got, _ := e.explain(e.target, entries); !got.CoOwners {
		t.Fatal("co-owner not flagged")
	}
}

func TestConsoleExplainAccessList_Refusals(t *testing.T) {
	e := newCliEnv(t, nil)
	ok := "abcdefabcdef03"
	for name, entries := range map[string]string{
		"empty":            "",
		"odd":              ok + "0",
		"not hex":          "zzcdefabcdef03",
		"permissions 0":    ok + "abcdefabcdef00",
		"no admin":         "abcdefabcdef01",
		"24 entries":       strings.Repeat(ok, 24),
		"part of an entry": ok[:12],
	} {
		if code, _, _ := e.explain(e.target, entries); code != http.StatusBadRequest {
			t.Errorf("%s: %d", name, code)
		}
	}
	if code, _, _ := e.explain(e.target, strings.Repeat(ok, 23)); code != http.StatusOK {
		t.Errorf("23 entries: %d", code)
	}
	self := pk789("3")
	e.addNode(self, "Self-reported", "repeater", true)
	e.linkFixture(lnkID(31), accAID, self, account.TierSelfReported, e.now)
	for name, pk := range map[string]string{"self-reported": self, "not linked": pk789("5")} {
		if code, _, body := e.explain(pk, ok); code != http.StatusNotFound || body != "{\"error\":\"Not found\"}\n" {
			t.Errorf("%s: %d %s", name, code, body)
		}
	}
	for name, body := range map[string]string{
		"data after the body": `{"entries":"` + ok + `"}{}`,
		"an unknown field":    `{"entries":"` + ok + `","x":1}`,
		"over the body limit": `{"entries":"` + ok + `"}` + strings.Repeat(" ", maxAccountBodyBytes),
	} {
		if w := e.akPost(e.target, "explain-access-list", body); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	for name, mod := range map[string]func(*http.Request){
		"another origin":  func(r *http.Request) { r.Header.Set("Origin", "http://127.0.0.1:3000") },
		"no fetch site":   func(r *http.Request) { r.Header.Del("Sec-Fetch-Site") },
		"same-site fetch": func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "same-site") },
		"not JSON":        func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") },
	} {
		if code, _, _ := e.explain(e.target, ok, mod); code != http.StatusForbidden {
			t.Errorf("%s: %d", name, code)
		}
	}
	path := "/api/console/nodes/" + e.target + "/explain-access-list"
	body := `{"entries":"` + ok + `"}`
	if w := e.con.cReq("POST", path, body); w.Code != http.StatusUnauthorized {
		t.Errorf("no cookie: %d", w.Code)
	}
	if w := e.con.cReq("GET", path, "", withNamedCookie(account.ConsoleCookieName, e.ctok)); w.Code != http.StatusNotFound {
		t.Errorf("GET: %d", w.Code)
	}
	if w := e.req("POST", path, body, withNamedCookie(account.ConsoleCookieName, e.ctok)); w.Code != http.StatusNotFound {
		t.Errorf("main listener: %d", w.Code)
	}
}
