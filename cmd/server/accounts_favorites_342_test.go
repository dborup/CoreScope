package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #342 M2 — favorites follow the account, the read-only server side: the
// two write routes go through the shared account write path (CSRF, session,
// write windows, queue) and never write SQL; GET /api/account serves the
// switch and, while it is on, the account's favorites without hidden nodes;
// nobody else's answer carries them; an older ingestor's database (no
// table, no column) reads as switched off.

func favCount342(t *testing.T, e *acc1018Env) int {
	t.Helper()
	var n int
	if err := e.srv.db.conn.QueryRow(`SELECT COUNT(*) FROM account_favorites`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestFavorites342_WriteRoutes(t *testing.T) {
	pk := pk789("a")
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.MaxFavorites = 2 }))
	tok := e.signedIn(pk)
	e.svc.now = func() time.Time { e.now = e.now.Add(time.Millisecond); return e.now }
	n1, n2, n3 := pk789("b"), pk789("c"), pk789("d")

	for name, tc := range map[string]struct {
		path, body string
		want       int
	}{
		"malformed":                {"/api/account/favorites", `{"op":`, http.StatusBadRequest},
		"unknown op":               {"/api/account/favorites", `{"op":"set","pubkeys":["` + n1 + `"]}`, http.StatusBadRequest},
		"bad key":                  {"/api/account/favorites", `{"op":"add","pubkey":"zz"}`, http.StatusBadRequest},
		"add with a list":          {"/api/account/favorites", `{"op":"add","pubkey":"` + n1 + `","pubkeys":["` + n2 + `"]}`, http.StatusBadRequest},
		"empty add-all":            {"/api/account/favorites", `{"op":"add-all","pubkeys":[]}`, http.StatusBadRequest},
		"add-all past the cap":     {"/api/account/favorites", `{"op":"add-all","pubkeys":["` + n1 + `","` + n2 + `","` + n3 + `"]}`, http.StatusBadRequest},
		"add-all with a duplicate": {"/api/account/favorites", `{"op":"add-all","pubkeys":["` + n1 + `","` + n1 + `"]}`, http.StatusBadRequest},
		"unknown field":            {"/api/account/favorites", `{"op":"add","pubkey":"` + n1 + `","name":"x"}`, http.StatusBadRequest},
		"sync without the switch":  {"/api/account/sync", `{}`, http.StatusBadRequest},
		"sync with a string":       {"/api/account/sync", `{"favorites":"yes"}`, http.StatusBadRequest},
	} {
		if w := e.req("POST", tc.path, tc.body, withCookie(tok)); w.Code != tc.want {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	if q := e.queued(); len(q) != 0 {
		t.Fatalf("a refused request was queued: %+v", q)
	}

	for _, body := range []struct{ path, body string }{
		{"/api/account/sync", `{"favorites":true}`},
		{"/api/account/favorites", `{"op":"add","pubkey":"` + strings.ToUpper(n1) + `"}`},
		{"/api/account/favorites", `{"op":"remove","pubkey":"` + n1 + `"}`},
		{"/api/account/favorites", `{"op":"add-all","pubkeys":["` + n2 + `","` + strings.ToUpper(n3) + `"]}`},
		{"/api/account/sync", `{"favorites":false}`},
	} {
		w := e.req("POST", body.path, body.body, withCookie(tok))
		var acc AccountAcceptedResponse
		if json.Unmarshal(w.Body.Bytes(), &acc); w.Code != http.StatusAccepted || acc.RequestID == "" {
			t.Fatalf("%s %s: %d %s", body.path, body.body, w.Code, w.Body)
		}
	}
	cmds := e.queued()
	if len(cmds) != 5 {
		t.Fatalf("%d commands", len(cmds))
	}
	for _, c := range cmds {
		if c.AccountID != accAID || c.Gen != 1 || c.Validate() != nil {
			t.Fatalf("command without the session's account and generation: %+v", c)
		}
	}
	if c := cmds[0]; c.Op != account.OpSyncSet || !*c.SyncFavorites {
		t.Errorf("sync on: %+v", c)
	}
	if c := cmds[1]; c.Op != account.OpFavoriteAdd || c.PubKey != n1 {
		t.Errorf("add: %+v", c)
	}
	if c := cmds[2]; c.Op != account.OpFavoriteRemove || c.PubKey != n1 {
		t.Errorf("remove: %+v", c)
	}
	if c := cmds[3]; c.Op != account.OpFavoritesAdd || len(c.PubKeys) != 2 || c.PubKeys[1] != n3 {
		t.Errorf("add-all: %+v", c)
	}
	if c := cmds[4]; c.Op != account.OpSyncSet || *c.SyncFavorites {
		t.Errorf("sync off: %+v", c)
	}
	// The server only queues: it wrote nothing (the ingestor applies them).
	if n := favCount342(t, e); n != 0 {
		t.Fatalf("the server wrote %d favorites", n)
	}
}

func TestFavorites342_WriteGuards(t *testing.T) {
	pk := pk789("a")
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.WritesPerHourPerAcct = 2 }))
	tok := e.signedIn(pk)
	add := `{"op":"add","pubkey":"` + pk789("b") + `"}`
	if w := e.req("POST", "/api/account/favorites", add); w.Code != http.StatusUnauthorized {
		t.Errorf("without a session: %d", w.Code)
	}
	if w := e.req("POST", "/api/account/sync", `{"favorites":true}`); w.Code != http.StatusUnauthorized {
		t.Errorf("sync without a session: %d", w.Code)
	}
	noOrigin := func(r *http.Request) { r.Header.Del("Origin") }
	crossSite := func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }
	asForm := func(r *http.Request) { r.Header.Set("Content-Type", "application/x-www-form-urlencoded") }
	for name, mod := range map[string]func(*http.Request){"no Origin": noOrigin, "cross-site": crossSite, "form": asForm} {
		if w := e.req("POST", "/api/account/favorites", add, withCookie(tok), mod); w.Code != http.StatusForbidden {
			t.Errorf("favorites, %s: %d", name, w.Code)
		}
		if w := e.req("POST", "/api/account/sync", `{"favorites":true}`, withCookie(tok), mod); w.Code != http.StatusForbidden {
			t.Errorf("sync, %s: %d", name, w.Code)
		}
	}
	// The per-account write window is the one every account write shares.
	e.req("POST", "/api/account/sync", `{"favorites":true}`, withCookie(tok))
	e.req("POST", "/api/account/favorites", add, withCookie(tok))
	if w := e.req("POST", "/api/account/favorites", add, withCookie(tok)); w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Errorf("past the write window: %d", w.Code)
	}
	if w := e.req("POST", "/api/account/my-nodes", `{"op":"add","nodes":[{"pubkey":"`+pk789("c")+`"}]}`, withCookie(tok)); w.Code != http.StatusTooManyRequests {
		t.Errorf("favorites did not count against the shared window: %d", w.Code)
	}
}

// With accounts off the routes answer as every other account write does.
func TestFavorites342_AccountsOff(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, nil)
	for _, p := range []string{"/api/account/favorites", "/api/account/sync"} {
		want := e.req("POST", "/api/account/my-nodes", `{"op":"add","nodes":[]}`).Code
		if w := e.req("POST", p, `{"favorites":true}`); w.Code != want {
			t.Errorf("%s with accounts off: %d, my-nodes answers %d", p, w.Code, want)
		}
	}
}

func TestFavorites342_ServedToTheAccountOnly(t *testing.T) {
	pk := pk789("a")
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.MaxFavorites = 50 }))
	tok := e.signedIn(pk)
	shown, hidden, unknown := pk789("b"), pk789("c"), pk789("d")
	e.addNode(shown, "Roof", "repeater", true)
	e.addNode(hidden, "Secret", "repeater", true)

	// Off (the default): no favorites, the switch off, the limit given.
	var acc AccountResponse
	w := e.req("GET", "/api/account", "", withCookie(tok))
	if err := json.Unmarshal(w.Body.Bytes(), &acc); err != nil {
		t.Fatal(err)
	}
	if acc.Sync.Favorites || acc.Favorites == nil || len(acc.Favorites) != 0 || acc.Limits.MaxFavorites != 50 {
		t.Fatalf("off: %s", w.Body)
	}
	if !strings.Contains(w.Body.String(), `"favorites":[]`) || !strings.Contains(w.Body.String(), `"sync":{"favorites":false}`) {
		t.Fatalf("off, wire shape: %s", w.Body)
	}

	// On, as the ingestor writes it (test fixture: the server never
	// writes these tables).
	c := e.srv.db.conn
	c.Exec(`UPDATE accounts SET sync_favorites = 1 WHERE account_id = ?`, accAID)
	for i, k := range []string{unknown, hidden, shown} {
		if _, err := c.Exec(`INSERT INTO account_favorites (account_id, pubkey, added_at) VALUES (?, ?, ?)`, accAID, k, i+1); err != nil {
			t.Fatal(err)
		}
	}
	e.srv.cfg.SetNodeBlacklist([]string{hidden})
	acc = AccountResponse{}
	json.Unmarshal(e.req("GET", "/api/account", "", withCookie(tok)).Body.Bytes(), &acc)
	if !acc.Sync.Favorites || len(acc.Favorites) != 2 || acc.Favorites[0] != unknown || acc.Favorites[1] != shown {
		t.Fatalf("on: sync=%v favorites=%v", acc.Sync.Favorites, acc.Favorites)
	}

	// Another account signed in on the same server sees none of them.
	otherTok := otherAccount342(t, e)
	w = e.req("GET", "/api/account", "", withCookie(otherTok))
	if w.Code != http.StatusOK || strings.Contains(w.Body.String(), shown) || strings.Contains(w.Body.String(), unknown) {
		t.Fatalf("another account's answer: %d %s", w.Code, w.Body)
	}
	// Signed out: nothing.
	if w := e.req("GET", "/api/account", ""); w.Code != http.StatusUnauthorized || strings.Contains(w.Body.String(), shown) {
		t.Fatalf("signed out: %d %s", w.Code, w.Body)
	}
}

// otherAccount342 signs in a second account, with favorites on, on e's
// server and returns its session token.
func otherAccount342(t *testing.T, e *acc1018Env) string {
	t.Helper()
	c := e.srv.db.conn
	other := strings.Repeat("7b", 16)
	otherPK := pk789("e")
	seedAccount1129(t, c, other, otherPK, nil, e.now.UnixMilli())
	c.Exec(`UPDATE accounts SET sync_favorites = 1 WHERE account_id = ?`, other)
	claims, err := account.NewClaims(other, identityIDOf(other), 1, e.now.UnixMilli(), e.now.UnixMilli(), e.svc.limits)
	if err != nil {
		t.Fatal(err)
	}
	tok, err := account.SignSession(accKey, claims)
	if err != nil {
		t.Fatal(err)
	}
	e.addNode(otherPK, "Bo", "companion", false)
	return tok
}

// Review F1: the status of a done "turn off" carries the favorites it
// deleted, so the browser that turned it off keeps them all, but only to a
// session of that account and without the nodes the operator hides. Any
// other request status carries none.
func TestFavorites342_StatusCarriesTheDeletedKeysToTheAccountOnly(t *testing.T) {
	pk := pk789("a")
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok := e.signedIn(pk)
	shown, hidden, unknown := pk789("b"), pk789("c"), pk789("d")
	e.addNode(shown, "Roof", "repeater", true)
	e.addNode(hidden, "Secret", "repeater", true)
	e.srv.cfg.SetNodeBlacklist([]string{hidden})
	otherTok := otherAccount342(t, e)

	const offID, doneID = "fd00000000000001", "fd00000000000002"
	complete := func(id string, res account.Result) {
		res.RequestID = id
		if err := e.svc.queue.CompleteValue(id, res); err != nil {
			t.Fatal(err)
		}
	}
	complete(offID, account.Result{Status: account.RequestDone, CompletedAt: 1,
		FavoritesOff: &account.FavoritesOff{AccountID: accAID, Deleted: []string{unknown, hidden, shown}}})
	complete(doneID, account.Result{Status: account.RequestDone, CompletedAt: 1})
	status := func(id string, opts ...func(*http.Request)) (AccountRequestStatusResponse, string) {
		t.Helper()
		w := e.req("GET", "/api/account/requests/"+id, "", opts...)
		var st AccountRequestStatusResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &st) != nil {
			t.Fatalf("status %s: %d %s", id, w.Code, w.Body)
		}
		return st, w.Body.String()
	}

	st, _ := status(offID, withCookie(tok))
	if st.Status != account.RequestDone || len(st.FavoritesDeleted) != 2 || st.FavoritesDeleted[0] != unknown || st.FavoritesDeleted[1] != shown {
		t.Fatalf("the account's own status: %+v", st)
	}
	for name, opts := range map[string][]func(*http.Request){
		"signed out":      nil,
		"another account": {withCookie(otherTok)},
	} {
		st, body := status(offID, opts...)
		if st.Status != account.RequestDone || strings.Contains(body, "favoritesDeleted") || strings.Contains(body, shown) || strings.Contains(body, unknown) {
			t.Errorf("%s: %s", name, body)
		}
	}
	if _, body := status(doneID, withCookie(tok)); strings.Contains(body, "favoritesDeleted") {
		t.Errorf("another write's status: %s", body)
	}
}

// Review F4 (GM8): an "Add all" of a full list fits the favorites body cap,
// not the 1 KiB cap of the other account writes; a body past the cap is
// refused and nothing is queued.
func TestFavorites342_AddAllBodyCap(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) {
		c.MaxFavorites = account.HardMaxFavorites
		c.WritesPerHourPerAcct = 1000
	}))
	tok := e.signedIn(pk789("a"))
	addAll := func(n int, pad string) string {
		keys := make([]string, n)
		for i := range keys {
			keys[i] = `"` + fmt.Sprintf("%064x", i+1) + `"`
		}
		return `{"op":"add-all","pubkeys":[` + strings.Join(keys, ",") + `]` + pad + `}`
	}
	for _, n := range []int{account.DefaultMaxFavorites, account.HardMaxFavorites} {
		body := addAll(n, "")
		w := e.req("POST", "/api/account/favorites", body, withCookie(tok))
		if w.Code != http.StatusAccepted {
			t.Fatalf("add-all of %d keys (%d bytes): %d %s", n, len(body), w.Code, w.Body)
		}
	}
	q := e.queued()
	sizes := map[int]bool{}
	for _, c := range q {
		sizes[len(c.PubKeys)] = true
	}
	if len(q) != 2 || !sizes[account.DefaultMaxFavorites] || !sizes[account.HardMaxFavorites] {
		t.Fatalf("queued: %d %v", len(q), sizes)
	}
	big := addAll(1, strings.Repeat(" ", maxFavoritesBodyBytes))
	if w := e.req("POST", "/api/account/favorites", big, withCookie(tok)); w.Code != http.StatusBadRequest {
		t.Fatalf("a body past the cap: %d", w.Code)
	}
	if q := e.queued(); len(q) != 2 {
		t.Fatalf("a body past the cap was queued: %d", len(q))
	}
}

// The favorites are read by readAccount alone: no other server code names
// the table, so no other answer can carry an account's favorites.
func TestFavorites342_TableReadOnlyForTheAccountItself(t *testing.T) {
	files, _ := filepath.Glob("*.go")
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		n := strings.Count(string(b), "account_favorites")
		if f == "accounts_favorites.go" {
			if n != 1 {
				t.Errorf("%s names account_favorites %d times, want once (readAccountFavorites)", f, n)
			}
			continue
		}
		if n != 0 {
			t.Errorf("%s reads account_favorites", f)
		}
	}
	b, _ := os.ReadFile("accounts.go")
	if strings.Count(string(b), "readAccountFavorites(") != 1 {
		t.Error("readAccountFavorites is called outside readAccount")
	}
}

// A database an ingestor older than #342 made has neither the table nor
// the column: the account reads as switched off.
func TestFavorites342_OlderIngestorDatabase(t *testing.T) {
	pk := pk789("a")
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok := e.signedIn(pk)
	c := e.srv.db.conn
	if _, err := c.Exec(`DROP TABLE account_favorites`); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Exec(`ALTER TABLE accounts DROP COLUMN sync_favorites`); err != nil {
		t.Fatal(err)
	}
	w := e.req("GET", "/api/account", "", withCookie(tok))
	var acc AccountResponse
	json.Unmarshal(w.Body.Bytes(), &acc)
	if w.Code != http.StatusOK || acc.Sync.Favorites || acc.Favorites == nil || len(acc.Favorites) != 0 {
		t.Fatalf("older database: %d %s", w.Code, w.Body)
	}
	// The column without the table (never made by any version, but cheap
	// to survive): still off and empty.
	c.Exec(`ALTER TABLE accounts ADD COLUMN sync_favorites INTEGER NOT NULL DEFAULT 1`)
	w = e.req("GET", "/api/account", "", withCookie(tok))
	acc = AccountResponse{}
	json.Unmarshal(w.Body.Bytes(), &acc)
	if w.Code != http.StatusOK || len(acc.Favorites) != 0 {
		t.Fatalf("no table: %d %s", w.Code, w.Body)
	}
}
