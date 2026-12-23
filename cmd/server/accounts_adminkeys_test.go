package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// Admin keys and access lists (gateway phase 2, contract §11 step
// 5), the server side: the reports come only through the admin console's
// listener, under its session and strict write check, for a node the
// account has an active verified link to, and are queued as account
// writes; both listeners read them back for the account's own node, each
// list entry matched to one key the server knows of.

func akServerKey(c string) string { return strings.Repeat(c, 64) }

// akPost posts body to the console's node route what for pk, with the
// console's session.
func (e *cliEnv) akPost(pk, what, body string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
	return e.con.cReq("POST", "/api/console/nodes/"+pk+"/"+what, body,
		append([]func(*http.Request){withNamedCookie(account.ConsoleCookieName, e.ctok)}, mod...)...)
}

func (e *cliEnv) akCount() int {
	n := 0
	for _, c := range e.acc1018Env.allQueued() {
		if c.Op == account.OpAdminKeyReport || c.Op == account.OpAccessListReport {
			n++
		}
	}
	return n
}

func TestAdminKeys_ConsoleQueuesReports(t *testing.T) {
	e := newCliEnv(t, nil)
	key := akServerKey("d")
	w := e.akPost(strings.ToUpper(e.target), "admin-keys", `{"key":"`+strings.ToUpper(key)+`","status":"enrolled"}`)
	if w.Code != http.StatusAccepted {
		t.Fatalf("key report: %d %s", w.Code, w.Body.String())
	}
	var got AccountAcceptedResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.RequestID == "" {
		t.Fatalf("body %s", w.Body.String())
	}
	c := e.lastQueued(account.OpAdminKeyReport)
	if c.RequestID != got.RequestID || c.AccountID != accAID || c.Gen < 1 || c.PubKey != e.target || c.AdminKey != key ||
		c.KeyStatus != account.KeyEnrolled || c.CreatedAt != e.now.UnixMilli() {
		t.Fatalf("queued %+v", c)
	}
	if w := e.akPost(e.target, "access-list", `{"entries":"AABBCCDDEEFF03"}`); w.Code != http.StatusAccepted {
		t.Fatalf("list report: %d %s", w.Code, w.Body.String())
	}
	if c := e.lastQueued(account.OpAccessListReport); c.PubKey != e.target || c.AccessList != "aabbccddeeff03" || c.AccountID != accAID {
		t.Fatalf("queued %+v", c)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q", cc)
	}
}

func TestAdminKeys_ReportsOnlyThroughTheConsole(t *testing.T) {
	e := newCliEnv(t, nil)
	keyBody := `{"key":"` + akServerKey("d") + `","status":"pending"}`
	listBody := `{"entries":"aabbccddeeff03"}`
	// The main listener has no report routes.
	for _, path := range []string{"/api/account/nodes/" + e.target + "/admin-keys", "/api/console/nodes/" + e.target + "/admin-keys"} {
		if w := e.req("POST", path, keyBody, withCookie(e.tok)); w.Code != http.StatusNotFound && w.Code != http.StatusMethodNotAllowed {
			t.Errorf("main listener %s: %d", path, w.Code)
		}
	}
	for _, what := range []string{"admin-keys", "access-list"} {
		body := keyBody
		if what == "access-list" {
			body = listBody
		}
		path := "/api/console/nodes/" + e.target + "/" + what
		for name, code := range map[string]int{
			"no cookie":         e.con.cReq("POST", path, body).Code,
			"the main session":  e.con.cReq("POST", path, body, withCookie(e.tok)).Code,
			"a hand-over token": e.con.cReq("POST", path, body, withNamedCookie(account.ConsoleCookieName, "x.y")).Code,
		} {
			if code != http.StatusUnauthorized {
				t.Errorf("%s %s: %d", what, name, code)
			}
		}
		for name, mod := range map[string]func(*http.Request){
			"no Sec-Fetch-Site": func(r *http.Request) { r.Header.Del("Sec-Fetch-Site") },
			"same-site":         func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "same-site") },
			"the main origin":   func(r *http.Request) { r.Header.Set("Origin", "https://scope.example") },
			"not JSON":          func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") },
		} {
			if w := e.akPost(e.target, what, body, mod); w.Code != http.StatusForbidden {
				t.Errorf("%s %s: %d", what, name, w.Code)
			}
		}
	}
	if n := e.akCount(); n != 0 {
		t.Fatalf("queued %d", n)
	}
}

func TestAdminKeys_ReportsNeedAVerifiedLinkAndAValidBody(t *testing.T) {
	e := newCliEnv(t, nil)
	self, stranger := pk789("3"), pk789("4")
	e.addNode(self, "Self-reported", "repeater", true)
	e.addNode(stranger, "Not ours", "repeater", true)
	e.linkFixture(lnkID(3), accAID, self, account.TierSelfReported, e.now)
	keyBody := `{"key":"` + akServerKey("d") + `","status":"pending"}`
	for name, pk := range map[string]string{"a self-reported link": self, "no link": stranger} {
		for _, what := range []string{"admin-keys", "access-list"} {
			body := keyBody
			if what == "access-list" {
				body = `{"entries":"aabbccddeeff03"}`
			}
			if w := e.akPost(pk, what, body); w.Code != http.StatusNotFound {
				t.Errorf("%s, %s: %d", name, what, w.Code)
			}
		}
	}
	if w := e.akPost("abc", "admin-keys", keyBody); w.Code != http.StatusBadRequest {
		t.Errorf("a bad node key: %d", w.Code)
	}
	for name, body := range map[string]string{
		"an unknown status": `{"key":"` + akServerKey("d") + `","status":"locked"}`,
		"no status":         `{"key":"` + akServerKey("d") + `"}`,
		"a short key":       `{"key":"` + akServerKey("d")[:62] + `","status":"pending"}`,
		"not hex":           `{"key":"` + akServerKey("g") + `","status":"pending"}`,
		"an unknown field":  `{"key":"` + akServerKey("d") + `","status":"pending","perms":3}`,
		"two objects":       keyBody + keyBody,
		"a body over 1 KiB": `{"key":"` + akServerKey("d") + `","status":"pending","x":"` + strings.Repeat("a", 1024) + `"}`,
	} {
		if w := e.akPost(e.target, "admin-keys", body); w.Code != http.StatusBadRequest {
			t.Errorf("key %s: %d", name, w.Code)
		}
	}
	for name, entries := range map[string]string{
		"empty":         "",
		"half an entry": "aabbccddeeff0",
		"no admin":      "11223344556601",
		"permissions 0": "aabbccddeeff03" + "11223344556600",
		"24 entries":    strings.Repeat("aabbccddeeff03", 24),
	} {
		if w := e.akPost(e.target, "access-list", `{"entries":"`+entries+`"}`); w.Code != http.StatusBadRequest {
			t.Errorf("list %s: %d", name, w.Code)
		}
	}
	if w := e.akPost(e.target, "nodes", keyBody); w.Code != http.StatusNotFound {
		t.Errorf("an unknown node route: %d", w.Code)
	}
	if w := e.akPost(e.target, "admin-keys/x", keyBody); w.Code != http.StatusNotFound {
		t.Errorf("a deeper path: %d", w.Code)
	}
	if n := e.akCount(); n != 0 {
		t.Fatalf("queued %d", n)
	}
}

func TestAdminKeys_ReportsAreChargedToTheAccount(t *testing.T) {
	e := newCliEnv(t, nil)
	e.svc.acctWrites = newKeyedRateLimiter(2, 3600e9)
	keyBody := `{"key":"` + akServerKey("d") + `","status":"pending"}`
	for i := 0; i < 2; i++ {
		if w := e.akPost(e.target, "admin-keys", keyBody); w.Code != http.StatusAccepted {
			t.Fatalf("report %d: %d", i, w.Code)
		}
	}
	if w := e.akPost(e.target, "access-list", `{"entries":"aabbccddeeff03"}`); w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("over the account's window: %d", w.Code)
	}
}

// akFixture writes, as the ingestor would, a reported key.
func (e *cliEnv) akFixture(aid, pk, key, status string, first, reported int64) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_admin_keys (account_id, pubkey, admin_key, status, first_at, reported_at, request_id)
		VALUES (?, ?, ?, ?, ?, ?, 'r')`, aid, pk, key, status, first, reported); err != nil {
		e.t.Fatal(err)
	}
}

func (e *cliEnv) akList(aid, pk, entries string, readAt int64) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_access_lists (account_id, pubkey, entries, read_at, request_id) VALUES (?, ?, ?, ?, 'r')`,
		aid, pk, entries, readAt); err != nil {
		e.t.Fatal(err)
	}
}

func (e *cliEnv) akGet(console bool, pk string) (int, AdminKeysResponse) {
	e.t.Helper()
	var w *httptest.ResponseRecorder
	if console {
		w = e.con.cReq("GET", "/api/console/nodes/"+pk+"/admin-keys", "", withNamedCookie(account.ConsoleCookieName, e.ctok))
	} else {
		w = e.req("GET", "/api/account/nodes/"+pk+"/admin-keys", "", withCookie(e.tok))
	}
	var got AdminKeysResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
		if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
			e.t.Fatalf("Cache-Control %q", cc)
		}
	}
	return w.Code, got
}

func TestAdminKeys_ReadMatchesTheList(t *testing.T) {
	e := newCliEnv(t, func(c *gateway.Config) { c.AdminKeysMax = 5 })
	var companion string
	if err := e.srv.db.conn.QueryRow(`SELECT pubkey FROM account_identities WHERE account_id = ?`, accAID).Scan(&companion); err != nil {
		t.Fatal(err)
	}
	tele := strings.Repeat("7e", 32)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_telemetry_key (id, pubkey, created_at) VALUES (1, ?, 1)`, tele); err != nil {
		t.Fatal(err)
	}
	e.srv.db.hasGatewayTelemetryFlag.forceTrue()
	enrolled, back, gone := akServerKey("1"), akServerKey("2"), akServerKey("3")
	e.akFixture(accAID, e.target, enrolled, account.KeyEnrolled, 100, 200)
	e.akFixture(accAID, e.target, back, account.KeyRemoved, 110, 400) // removed before the list
	e.akFixture(accAID, e.target, gone, account.KeyRemoved, 120, 600) // removed after the list
	other := strings.Repeat("ab", 16)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, other); err != nil {
		t.Fatal(err)
	}
	e.akFixture(other, e.target, akServerKey("9"), account.KeyEnrolled, 1, 1)
	e.akList(other, e.target, "99999999999903", 1)
	entries := strings.Join([]string{
		tele[:12] + "01",      // MeshView's telemetry key, a guest
		companion[:12] + "03", // the account's companion
		enrolled[:12] + "03",
		back[:12] + "03",
		gone[:12] + "03",
		enrolled[:12] + "03",  // a second key under the enrolled key's prefix
		"c0ffeec0ffee" + "03", // nobody the server knows
		"99999999999903",      // the other account's key: unknown here
	}, "")
	e.akList(accAID, e.target, entries, 500)
	want := []AccessListEntry{
		{Prefix: tele[:12], Perms: 1, Known: KnownTelemetry, Key: tele},
		{Prefix: companion[:12], Perms: 3, Admin: true, Known: KnownCompanion, Key: companion},
		{Prefix: enrolled[:12], Perms: 3, Admin: true, Known: KnownReported, Key: enrolled, Status: account.KeyEnrolled},
		{Prefix: back[:12], Perms: 3, Admin: true, Known: KnownReported, Key: back, Status: account.KeyRemoved, BackAfterRemoval: true},
		{Prefix: gone[:12], Perms: 3, Admin: true, Known: KnownReported, Key: gone, Status: account.KeyRemoved},
		{Prefix: enrolled[:12], Perms: 3, Admin: true},
		{Prefix: "c0ffeec0ffee", Perms: 3, Admin: true},
		{Prefix: "999999999999", Perms: 3, Admin: true},
	}
	for _, console := range []bool{true, false} {
		code, got := e.akGet(console, e.target)
		if code != http.StatusOK {
			t.Fatalf("console %v: %d", console, code)
		}
		if got.Max != 5 || got.CoOwners || len(got.Keys) != 3 || got.AccessList == nil || got.AccessList.ReadAt != 500 {
			t.Fatalf("console %v: %+v", console, got)
		}
		for i, k := range []AdminKeyEntry{{enrolled, account.KeyEnrolled, 100, 200}, {back, account.KeyRemoved, 110, 400}, {gone, account.KeyRemoved, 120, 600}} {
			if got.Keys[i] != k {
				t.Errorf("console %v key %d: %+v, want %+v", console, i, got.Keys[i], k)
			}
		}
		if len(got.AccessList.Entries) != len(want) {
			t.Fatalf("console %v: %d entries", console, len(got.AccessList.Entries))
		}
		for i := range want {
			if got.AccessList.Entries[i] != want[i] {
				t.Errorf("console %v entry %d: %+v, want %+v", console, i, got.AccessList.Entries[i], want[i])
			}
		}
	}
	// A co-owner is named only as a fact.
	e.linkFixture(lnkID(5), other, e.target, account.TierVerified, e.now)
	if _, got := e.akGet(true, e.target); !got.CoOwners {
		t.Fatal("co-owner not flagged")
	}
}

func TestAdminKeys_ReadOnlyForTheAccountsOwnNode(t *testing.T) {
	e := newCliEnv(t, nil)
	if code, got := e.akGet(true, e.target); code != http.StatusOK || got.Keys == nil || len(got.Keys) != 0 || got.AccessList != nil || got.Max != gateway.DefaultAdminKeysMax {
		t.Fatalf("nothing reported yet: %d %+v", code, got)
	}
	self := pk789("3")
	e.addNode(self, "Self-reported", "repeater", true)
	e.linkFixture(lnkID(3), accAID, self, account.TierSelfReported, e.now)
	for _, console := range []bool{true, false} {
		for name, pk := range map[string]string{"self-reported": self, "not linked": pk789("4")} {
			if code, _ := e.akGet(console, pk); code != http.StatusNotFound {
				t.Errorf("console %v, %s: %d", console, name, code)
			}
		}
		if code, _ := e.akGet(console, "abc"); code != http.StatusBadRequest {
			t.Errorf("console %v, a bad key: %d", console, code)
		}
	}
	path := "/api/console/nodes/" + e.target + "/admin-keys"
	for name, w := range map[string]*httptest.ResponseRecorder{
		"console, no cookie":        e.con.cReq("GET", path, ""),
		"console, the main session": e.con.cReq("GET", path, "", withCookie(e.tok)),
		"main, no cookie":           e.req("GET", "/api/account/nodes/"+e.target+"/admin-keys", ""),
		"main, the console session": e.req("GET", "/api/account/nodes/"+e.target+"/admin-keys", "", withNamedCookie(account.ConsoleCookieName, e.ctok)),
	} {
		if w.Code != http.StatusUnauthorized || strings.Contains(w.Body.String(), "keys") {
			t.Errorf("%s: %d %s", name, w.Code, w.Body.String())
		}
	}
}

func TestAdminKeys_MainReadNeedsAConsole(t *testing.T) {
	e := newGwEnv(t, nil)
	if w := e.req("GET", "/api/account/nodes/"+e.target+"/admin-keys", "", withCookie(e.tok)); w.Code != http.StatusNotFound {
		t.Fatalf("no console: %d", w.Code)
	}
}

func TestAdminKeys_ConsoleRequestStatus(t *testing.T) {
	e := newCliEnv(t, nil)
	w := e.akPost(e.target, "admin-keys", `{"key":"`+akServerKey("d")+`","status":"pending"}`)
	var got AccountAcceptedResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	status := func(id string, mod ...func(*http.Request)) (int, AccountRequestStatusResponse) {
		w := e.con.cReq("GET", "/api/console/requests/"+id, "", mod...)
		var st AccountRequestStatusResponse
		json.Unmarshal(w.Body.Bytes(), &st)
		return w.Code, st
	}
	session := withNamedCookie(account.ConsoleCookieName, e.ctok)
	if code, st := status(got.RequestID, session); code != http.StatusOK || st.Status != account.RequestQueued {
		t.Fatalf("queued: %d %+v", code, st)
	}
	if err := e.svc.queue.CompleteValue(got.RequestID, account.Result{RequestID: got.RequestID, Status: account.RequestError, Error: "full", CompletedAt: 1}); err != nil {
		t.Fatal(err)
	}
	if code, st := status(got.RequestID, session); code != http.StatusOK || st.Status != account.RequestError || st.Error != "full" {
		t.Fatalf("refused: %d %+v", code, st)
	}
	if code, _ := status(got.RequestID); code != http.StatusUnauthorized {
		t.Fatalf("without the console's session: %d", code)
	}
	if code, _ := status("xyz", session); code != http.StatusBadRequest {
		t.Fatalf("a bad id: %d", code)
	}
	if w := e.con.cReq("POST", "/api/console/requests/"+got.RequestID, "", session); w.Code != http.StatusNotFound {
		t.Fatalf("POST: %d", w.Code)
	}
}

func TestConsoleNodeRoute(t *testing.T) {
	for path, want := range map[string][3]string{
		"/api/console/nodes/AB/admin-keys":   {"ab", "admin-keys", "true"},
		"/api/console/nodes/ab/access-list":  {"ab", "access-list", "true"},
		"/api/console/nodes/ab":              {"", "", "false"},
		"/api/console/nodes/ab/admin-keys/x": {"", "", "false"},
		"/api/console/node/ab/admin-keys":    {"", "", "false"},
	} {
		pk, what, ok := consoleNodeRoute(path)
		if ok != (want[2] == "true") || (ok && (pk != want[0] || what != want[1])) {
			t.Errorf("%s: %q %q %v", path, pk, what, ok)
		}
	}
}

// The keys the server checked itself (MeshView's telemetry key, the
// account's companions) explain an entry before a key the account only
// reported, and a known key explains one entry only.
func TestExplainAccessListOrder(t *testing.T) {
	tele, comp := strings.Repeat("7e", 32), strings.Repeat("c1", 32)
	lookalike := comp[:12] + strings.Repeat("0", 52) // reported, the companion's prefix
	known := []knownKey{
		{key: tele, known: KnownTelemetry},
		{key: comp, known: KnownCompanion},
		{key: lookalike, known: KnownReported, report: &AdminKeyEntry{Key: lookalike, Status: account.KeyEnrolled, ReportedAt: 1}},
	}
	list := []account.AccessEntry{{Prefix: comp[:12], Perms: 3}, {Prefix: comp[:12], Perms: 3}, {Prefix: comp[:12], Perms: 3}}
	got := explainAccessList(list, known, 10)
	if got[0].Known != KnownCompanion || got[0].Key != comp || got[1].Known != KnownReported || got[1].Key != lookalike ||
		got[2].Known != "" || got[2].Key != "" || got[1].BackAfterRemoval {
		t.Fatalf("%+v", got)
	}
}
