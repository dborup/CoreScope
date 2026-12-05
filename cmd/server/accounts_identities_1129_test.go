package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// seedAccount1129 writes account aid with companion pk as its only
// identity, as the ingestor would (a test fixture; #1129 moved the key from
// accounts.identity_pubkey to account_identities). dn is the display name or
// nil. Repeating it for the same account is a no-op.
func seedAccount1129(t testing.TB, c *sql.DB, aid, pk string, dn interface{}, ms int64) {
	t.Helper()
	if _, err := c.Exec(`INSERT OR IGNORE INTO accounts (account_id, display_name, created_at, last_login_at) VALUES (?, ?, ?, ?)`,
		aid, dn, ms, ms); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Exec(`INSERT OR IGNORE INTO account_identities (identity_id, account_id, pubkey, added_at, last_login_at) VALUES (?, ?, ?, ?, ?)`,
		identityIDOf(aid), aid, pk, ms, ms); err != nil {
		t.Fatal(err)
	}
}

// identityIDOf is the fixture identity id of account aid's first companion.
func identityIDOf(aid string) string { return "1d" + aid[2:] }

// #1129 — several companions per account, the read-only server side: the
// session names the companion that signed in, a blacklisted or removed
// companion ends its own sessions only, the add flows refuse what the
// account may know and queue the rest, removal is budget-free and ends
// every session, and no public response lists an account's companions.

// addCompanion1129 writes companion pk (identity iid) to account aid, as the
// ingestor does after a proof, and a companion node for it.
func (e *acc1018Env) addCompanion1129(aid, iid, pk, name string, addedAt int64) {
	e.t.Helper()
	e.addNode(pk, name, "companion", false)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES (?, ?, ?, ?)`,
		iid, aid, pk, addedAt); err != nil {
		e.t.Fatal(err)
	}
}

// signInWith redeems a sign-in companion pk proved for account accAID
// (proof id), returning the session token.
func (e *acc1018Env) signInWith(id, pk string) string {
	e.t.Helper()
	ms := e.now.UnixMilli()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, redeem_hash, status, created_at, expires_at, proven_at, proven_gen)
		VALUES (?, 'login', ?, ?, '3HQ7ZB', ?, 'proven', ?, ?, ?, (SELECT session_gen FROM accounts WHERE account_id = ?))`,
		id, accAID, pk, account.HashRedeemSecret(accSecret), ms, ms+15*60000, ms, accAID); err != nil {
		e.t.Fatal(err)
	}
	w := e.redeem(id, accSecret)
	c := sessionCookie(w)
	if w.Code != http.StatusOK || c == nil {
		e.t.Fatalf("redeem with %s…: %d %s", pk[:8], w.Code, w.Body)
	}
	return c.Value
}

func (e *acc1018Env) account1129(tok string) (int, AccountResponse, string) {
	e.t.Helper()
	w := e.req("GET", "/api/account", "", withCookie(tok))
	var acc AccountResponse
	json.Unmarshal(w.Body.Bytes(), &acc)
	return w.Code, acc, w.Body.String()
}

var (
	iid1129b = strings.Repeat("b2", 16)
	iid1129c = strings.Repeat("c3", 16)
)

// A second companion signs in to the same account; the account page lists
// both by label and 8 hex characters, marks this session's, and never
// carries a full key.
func TestAccounts1129_SecondCompanionSession(t *testing.T) {
	pk1, pk2 := pk789("a"), pk789("b")
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok1 := e.signedIn(pk1)
	e.addCompanion1129(accAID, iid1129b, pk2, "Bo Pocket", e.now.UnixMilli()+1)
	e.srv.db.conn.Exec(`UPDATE account_identities SET label = 'Pocket' WHERE identity_id = ?`, iid1129b)
	tok2 := e.signInWith("e000000000000002", pk2)

	code, acc, body := e.account1129(tok2)
	if code != http.StatusOK || acc.IdentityPrefix != pk2[:8] || acc.IdentityName != "Bo Pocket" || len(acc.Identities) != 2 ||
		acc.Limits.MaxIdentities != 5 {
		t.Fatalf("account as companion 2: %d %s", code, body)
	}
	first, second := acc.Identities[0], acc.Identities[1]
	if first.ID != identityIDOf(accAID) || first.Prefix != pk1[:8] || first.Current || first.Name != "Anna T-Echo" ||
		second.ID != iid1129b || second.Prefix != pk2[:8] || !second.Current || second.Label != "Pocket" || second.LastLoginAt != nil {
		t.Fatalf("identities %+v", acc.Identities)
	}
	if strings.Contains(body, pk1) || strings.Contains(body, pk2) {
		t.Fatal("GET /api/account carries a full companion key")
	}
	if code, acc, _ := e.account1129(tok1); code != http.StatusOK || acc.IdentityPrefix != pk1[:8] || !acc.Identities[0].Current {
		t.Fatalf("account as companion 1: %d %+v", code, acc)
	}
	// The token names its companion by the random id, never the key.
	claims, err := account.VerifySession(accKey, tok2, e.now.UnixMilli(), e.svc.limits.SessionMax.Milliseconds())
	if err != nil || claims.IdentityID != iid1129b {
		t.Fatalf("claims %+v %v", claims, err)
	}
}

// The rule to keep: a blacklisted key never grants access, and
// blacklisting one companion does not lock the owner out of the others.
func TestAccounts1129_BlacklistedCompanionOnly(t *testing.T) {
	pk1, pk2, pk3 := pk789("a"), pk789("b"), pk789("c")
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok1 := e.signedIn(pk1)
	e.addCompanion1129(accAID, iid1129b, pk2, "Pocket", e.now.UnixMilli()+1)
	tok2 := e.signInWith("e000000000000002", pk2)
	e.addNode(pk3, "Spare", "companion", false)
	e.srv.cfg.SetNodeBlacklist([]string{pk2, pk3})

	if code, _, _ := e.account1129(tok2); code != http.StatusUnauthorized {
		t.Fatalf("the blacklisted companion's session: %d", code)
	}
	if code, acc, _ := e.account1129(tok1); code != http.StatusOK || acc.IdentityPrefix != pk1[:8] {
		t.Fatalf("the other companion's session: %d", code)
	}
	// It cannot sign in again, by code or a waiting proof (by signature:
	// TestAccounts1170M2_RefusalsAreIdentical).
	if w := e.req("POST", "/api/account/login", `{"pubkey":"`+pk2+`"}`); w.Code != http.StatusNotFound {
		t.Fatalf("code sign-in: %d", w.Code)
	}
	ms := e.now.UnixMilli()
	e.srv.db.conn.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, redeem_hash, status, created_at, expires_at, proven_at, proven_gen)
		VALUES ('e000000000000003', 'login', ?, ?, 'X', ?, 'proven', ?, ?, ?, 1)`, accAID, pk2, account.HashRedeemSecret(accSecret), ms, ms+60000, ms)
	if w := e.redeem("e000000000000003", accSecret); w.Code != http.StatusUnauthorized {
		t.Fatalf("redeem: %d", w.Code)
	}
	// Nor can a blacklisted companion be added, by either proof.
	for _, path := range []string{"/api/account/identities", "/api/account/identities/add/challenge"} {
		if w := e.req("POST", path, `{"pubkey":"`+pk3+`"}`, withCookie(tok1)); w.Code != http.StatusNotFound {
			t.Fatalf("%s with a blacklisted companion: %d", path, w.Code)
		}
	}
	// A token from before #1129 (no identity claim) is its account's first
	// companion's: it lives while that one is not blacklisted.
	legacy, _ := account.NewClaims(accAID, "", 1, ms, ms, e.svc.limits)
	tokLegacy, _ := account.SignSession(accKey, legacy)
	if code, acc, _ := e.account1129(tokLegacy); code != http.StatusOK || acc.IdentityPrefix != pk1[:8] || !acc.Identities[0].Current {
		t.Fatalf("a pre-#1129 token: %d %+v", code, acc)
	}
	e.srv.cfg.SetNodeBlacklist([]string{pk1})
	if code, _, _ := e.account1129(tokLegacy); code != http.StatusUnauthorized {
		t.Fatalf("a pre-#1129 token of a blacklisted first companion: %d", code)
	}
	if code, _, _ := e.account1129(tok2); code != http.StatusOK {
		t.Fatalf("companion 2 after only companion 1 is blacklisted: %d", code)
	}
}

// A removed companion's session ends even before the generation moves.
func TestAccounts1129_RemovedCompanionSessionEnds(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok1 := e.signedIn(pk789("a"))
	e.addCompanion1129(accAID, iid1129b, pk789("b"), "Pocket", e.now.UnixMilli()+1)
	tok2 := e.signInWith("e000000000000002", pk789("b"))
	e.srv.db.conn.Exec(`DELETE FROM account_identities WHERE identity_id = ?`, iid1129b)
	if code, _, _ := e.account1129(tok2); code != http.StatusUnauthorized {
		t.Fatalf("a removed companion's session: %d", code)
	}
	if code, _, _ := e.account1129(tok1); code != http.StatusOK {
		t.Fatalf("the remaining companion's session: %d", code)
	}
}

// countingRowQuerier counts the statements the session check runs.
type countingRowQuerier struct {
	q rowQuerier
	n int
}

func (c *countingRowQuerier) QueryRowContext(ctx context.Context, q string, args ...interface{}) *sql.Row {
	c.n++
	return c.q.QueryRowContext(ctx, q, args...)
}

// The session check stays one statement per request, whichever companion
// signed in and with or without the identity claim.
func TestAccounts1129_SessionCheckIsOneQuery(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.signedIn(pk789("a"))
	e.addCompanion1129(accAID, iid1129b, pk789("b"), "Pocket", e.now.UnixMilli()+1)
	for _, tc := range []struct{ iid, wantPK string }{{iid1129b, pk789("b")}, {"", pk789("a")}, {identityIDOf(accAID), pk789("a")}} {
		c := &countingRowQuerier{q: e.srv.db.conn}
		gen, _, iid, pk, err := readSessionRow(context.Background(), c, account.SessionClaims{AccountID: accAID, IdentityID: tc.iid})
		if err != nil || c.n != 1 || gen != 1 || pk != tc.wantPK || iid == "" {
			t.Fatalf("claim %q: %d statements, pk %s… iid %q err %v", tc.iid, c.n, pk[:8], iid, err)
		}
	}
	c := &countingRowQuerier{q: e.srv.db.conn}
	if _, _, iid, _, err := readSessionRow(context.Background(), c, account.SessionClaims{AccountID: accAID, IdentityID: iid1129c}); err != nil || iid != "" || c.n != 1 {
		t.Fatalf("an unknown identity: iid %q err %v (%d statements)", iid, err, c.n)
	}
}

// The deploy order: a server whose ingestor has not created
// account_identities yet answers 503 and keeps the cookie.
func TestAccounts1129_BeforeTheMigrationKeepsTheCookie(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok := e.signedIn(pk789("a"))
	if _, err := e.srv.db.conn.Exec(`DROP TABLE account_identities`); err != nil {
		t.Fatal(err)
	}
	w := e.req("GET", "/api/account", "", withCookie(tok))
	if w.Code != http.StatusServiceUnavailable || sessionCookie(w) != nil {
		t.Fatalf("%d, cookie %+v: want 503 and the cookie kept", w.Code, sessionCookie(w))
	}
}

// Adding by code: only what the account may know is refused before the
// proof; another account's companion is queued like any other.
func TestAccounts1129_AddByCode(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.MaxIdentities = 3 }))
	tok := e.signedIn(pk789("a"))
	e.addCompanion1129(accAID, iid1129b, pk789("b"), "Pocket", e.now.UnixMilli()+1)
	e.addNode(pk789("c"), "Work T-Deck", "companion", false)
	e.addNode(pk789("d"), "Other's", "companion", false)
	seedAccount1129(t, e.srv.db.conn, strings.Repeat("7e", 16), pk789("d"), nil, 1)
	e.addNode(pk789("e"), "Hilltop", "repeater", false)

	add := func(pk string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
		return e.req("POST", "/api/account/identities", `{"pubkey":"`+pk+`"}`, append([]func(*http.Request){withCookie(tok)}, mod...)...)
	}
	w := add(pk789("c"))
	var issued AccountIdentityIssuedResponse
	json.Unmarshal(w.Body.Bytes(), &issued)
	if w.Code != http.StatusAccepted || issued.Code == "" || issued.RequestID == "" || !strings.Contains(issued.SuggestedName, issued.Code) ||
		issued.NameBudgetBytes != 31 {
		t.Fatalf("add: %d %s", w.Code, w.Body)
	}
	q := e.queued()
	if len(q) != 1 || q[0].Op != account.OpIdentityAdd || q[0].AccountID != accAID || q[0].Gen != 1 || q[0].PubKey != pk789("c") || q[0].Code != issued.Code {
		t.Fatalf("queued %+v", q)
	}
	// Another account's companion looks the same here: the ingestor
	// refuses it after the proof.
	if w := add(pk789("d")); w.Code != http.StatusAccepted {
		t.Fatalf("another account's companion: %d %s", w.Code, w.Body)
	}
	for name, tc := range map[string]struct {
		pk   string
		want int
	}{
		"unknown":       {pk789("f"), http.StatusNotFound},
		"repeater":      {pk789("e"), http.StatusNotFound},
		"already mine":  {pk789("b"), http.StatusConflict},
		"bad key":       {"xyz", http.StatusBadRequest},
		"own first one": {pk789("a"), http.StatusConflict},
	} {
		if w := add(tc.pk); w.Code != tc.want {
			t.Errorf("%s: %d %s, want %d", name, w.Code, w.Body, tc.want)
		}
	}
	if w := e.req("POST", "/api/account/identities", `{"pubkey":"`+pk789("c")+`"}`); w.Code != http.StatusUnauthorized {
		t.Fatalf("no session: %d", w.Code)
	}
	if w := add(pk789("c"), func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site: %d", w.Code)
	}
	// The cap counts the account's companions.
	e.addCompanion1129(accAID, iid1129c, pk789("9"), "Third", e.now.UnixMilli()+2)
	if w := add(pk789("c")); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "maximum number of companions") {
		t.Fatalf("at the cap: %d %s", w.Code, w.Body)
	}
}

// Adding by signature (kept by the owner decision of 2026-12-05): the
// challenge has its own prefix, names the companion and the public host
// (#1170), and is bound to the account and session; a sign-in challenge
// never adds, nor the reverse. Only a known companion (heard on air, not
// blacklisted) gets a challenge.
func TestAccounts1129_AddBySignature(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.svc.companionSignIn = true
	tok := e.signedIn(pk789("a"))
	pk, priv := m2Key(41)
	unheard, _ := m2Key(43)
	if w := e.req("POST", "/api/account/identities/add/challenge", `{"pubkey":"`+unheard+`"}`, withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("a companion never heard on air got an add challenge: %d", w.Code)
	}
	e.addNode(pk, "Work T-Deck", "companion", false)

	challenge := func() AccountChallengeResponse {
		t.Helper()
		w := e.req("POST", "/api/account/identities/add/challenge", `{"pubkey":"`+pk+`"}`, withCookie(tok))
		var c AccountChallengeResponse
		json.Unmarshal(w.Body.Bytes(), &c)
		if w.Code != http.StatusOK || !strings.HasPrefix(c.Challenge, account.AddIDPrefix) {
			t.Fatalf("challenge: %d %s", w.Code, w.Body)
		}
		return c
	}
	signed := func(c AccountChallengeResponse, sig string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
		return e.req("POST", "/api/account/identities/add/signed", `{"challengeId":"`+c.ChallengeID+`","signature":"`+sig+`"}`, mod...)
	}
	c := challenge()
	if host, gotPK, nonce, exp, ok := account.ParseAddIdentityChallenge(c.Challenge); !ok || host != "scope.example" || gotPK != pk ||
		nonce != c.ChallengeID || exp != e.now.Add(account.SignChallengeTTL).UnixMilli() {
		t.Fatalf("add challenge %q", c.Challenge)
	}
	// Answered through another host name, it is refused (and used up).
	if w := signed(c, m2Sign(priv, c.Challenge), withCookie(tok), func(r *http.Request) {
		r.Host = "other.example"
		r.Header.Set("Origin", "https://other.example")
	}); w.Code != http.StatusUnauthorized {
		t.Fatalf("another host: %d", w.Code)
	}
	c = challenge()
	w := signed(c, m2Sign(priv, c.Challenge), withCookie(tok))
	if w.Code != http.StatusAccepted {
		t.Fatalf("signed: %d %s", w.Code, w.Body)
	}
	q := e.queued()
	if len(q) != 1 || q[0].Op != account.OpIdentityAddSigned || q[0].AccountID != accAID || q[0].Gen != 1 || q[0].PubKey != pk || q[0].Challenge != c.Challenge {
		t.Fatalf("queued %+v", q)
	}
	// Single use.
	if w := signed(c, m2Sign(priv, c.Challenge), withCookie(tok)); w.Code != http.StatusUnauthorized {
		t.Fatalf("reused: %d", w.Code)
	}
	// Another key's signature, or no session, is refused.
	_, other := m2Key(42)
	c = challenge()
	if w := signed(c, m2Sign(other, c.Challenge), withCookie(tok)); w.Code != http.StatusUnauthorized {
		t.Fatalf("another key: %d", w.Code)
	}
	c = challenge()
	if w := signed(c, m2Sign(priv, c.Challenge)); w.Code != http.StatusUnauthorized {
		t.Fatalf("no session: %d", w.Code)
	}
	// A sign-in challenge never adds a companion…
	login := e.challenge()
	if w := signed(AccountChallengeResponse{ChallengeID: login.ChallengeID}, m2Sign(priv, login.Challenge), withCookie(tok)); w.Code != http.StatusUnauthorized {
		t.Fatalf("a sign-in challenge added a companion: %d", w.Code)
	}
	// …and an add challenge never signs in.
	c = challenge()
	if w := e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge)); w.Code != http.StatusUnauthorized {
		t.Fatalf("an add challenge signed in: %d", w.Code)
	}
	if n := len(e.queued()); n != 1 {
		t.Fatalf("%d commands queued, want only the first add", n)
	}
}

func TestAccounts1129_AddStatusIsTheAccountsOwn(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok := e.signedIn(pk789("a"))
	other := strings.Repeat("7e", 16)
	seedAccount1129(t, e.srv.db.conn, other, pk789("d"), nil, 1)
	ms := e.now.UnixMilli()
	for _, row := range []struct {
		id, aid, status string
		refusal         interface{}
	}{
		{"a100000000000001", accAID, "pending", nil},
		{"a100000000000002", accAID, "proven", nil},
		{"a100000000000003", accAID, "proven", account.RefusalTaken},
		{"a100000000000004", other, "proven", nil},
	} {
		var proven interface{}
		if row.status == "proven" {
			proven = ms
		}
		if _, err := e.srv.db.conn.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, proven_at, refusal)
			VALUES (?, 'identity', ?, ?, 'X', ?, ?, ?, ?, ?)`, row.id, row.aid, pk789("c"), row.status, ms, ms+60000, proven, row.refusal); err != nil {
			t.Fatal(err)
		}
	}
	get := func(id string) (int, AccountIdentityStatusResponse) {
		w := e.req("GET", "/api/account/identities/requests/"+id, "", withCookie(tok))
		var st AccountIdentityStatusResponse
		json.Unmarshal(w.Body.Bytes(), &st)
		return w.Code, st
	}
	if c, st := get("a100000000000001"); c != 200 || st.Status != "pending" {
		t.Fatalf("pending: %d %+v", c, st)
	}
	if c, st := get("a100000000000002"); c != 200 || st.Status != "added" {
		t.Fatalf("added: %d %+v", c, st)
	}
	if c, st := get("a100000000000003"); c != 200 || st.Status != "refused" || st.Refusal != "taken" || !strings.Contains(st.Error, "own account") {
		t.Fatalf("refused: %d %+v", c, st)
	}
	if c, _ := get("a100000000000004"); c != http.StatusNotFound {
		t.Fatalf("another account's add: %d", c)
	}
	e.now = e.now.Add(2 * time.Minute)
	if _, st := get("a100000000000001"); st.Status != "expired" {
		t.Fatalf("a pending code past its expiry: %+v", st)
	}
}

// Removing a companion: budget-free (a stolen session cannot stop it),
// this browser's cookie goes at once, never the last companion, never
// another account's.
func TestAccounts1129_RemoveAndLabel(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.WritesPerHourPerAcct = 1 }))
	tok := e.signedIn(pk789("a"))
	e.addCompanion1129(accAID, iid1129b, pk789("b"), "Pocket", e.now.UnixMilli()+1)
	other := strings.Repeat("7e", 16)
	seedAccount1129(t, e.srv.db.conn, other, pk789("d"), nil, 1)

	if w := e.req("POST", "/api/account/identities/"+iid1129b+"/label", `{"label":"Pocket T-Echo"}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("label: %d %s", w.Code, w.Body)
	}
	// The one write of the window is spent; a label is charged, a removal not.
	if w := e.req("POST", "/api/account/identities/"+iid1129b+"/label", `{"label":"x"}`, withCookie(tok)); w.Code != http.StatusTooManyRequests {
		t.Fatalf("a second label past the window: %d", w.Code)
	}
	long := strings.Repeat("x", 33)
	if w := e.req("POST", "/api/account/identities/"+iid1129b+"/label", `{"label":"`+long+`"}`, withCookie(tok)); w.Code != http.StatusBadRequest {
		t.Fatalf("a long label: %d", w.Code)
	}
	if w := e.req("DELETE", "/api/account/identities/"+identityIDOf(other), "", withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("another account's companion: %d", w.Code)
	}
	if w := e.req("DELETE", "/api/account/identities/nothex", "", withCookie(tok)); w.Code != http.StatusBadRequest {
		t.Fatalf("a bad id: %d", w.Code)
	}
	w := e.req("DELETE", "/api/account/identities/"+iid1129b, "", withCookie(tok))
	if c := sessionCookie(w); w.Code != http.StatusAccepted || c == nil || c.MaxAge >= 0 {
		t.Fatalf("remove: %d, cookie %+v: want 202 and this browser signed out", w.Code, c)
	}
	var rm []account.Command
	for _, c := range e.queued() {
		if c.Op == account.OpIdentityRemove {
			rm = append(rm, c)
		}
	}
	if len(rm) != 1 || rm[0].IdentityID != iid1129b || rm[0].AccountID != accAID || rm[0].Gen != 1 {
		t.Fatalf("queued removal %+v", rm)
	}
	// While queued, a repeat answers with the same request.
	w2 := e.req("DELETE", "/api/account/identities/"+iid1129b, "", withCookie(tok))
	if w2.Code != http.StatusAccepted || w2.Body.String() != w.Body.String() {
		t.Fatalf("repeat: %d %s vs %s", w2.Code, w2.Body, w.Body)
	}
	// The last companion stays.
	e.srv.db.conn.Exec(`DELETE FROM account_identities WHERE identity_id = ?`, iid1129b)
	if w := e.req("DELETE", "/api/account/identities/"+identityIDOf(accAID), "", withCookie(tok)); w.Code != http.StatusConflict {
		t.Fatalf("the last companion: %d %s", w.Code, w.Body)
	}
}

// Review finding: add challenges share the in-memory table with the sign-in
// challenges. One account holds at most maxAddChallengesPerAccount live ones
// and all adds together a quarter of the table, so adds can never lock out
// the Bluetooth/USB sign-in.
func TestAccounts1129_AddChallengesNeverCrowdOutSignIns(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok := e.signedIn(pk789("a"))
	pk, _ := m2Key(41)
	e.addNode(pk, "Work T-Deck", "companion", false)
	add := func() int {
		return e.req("POST", "/api/account/identities/add/challenge", `{"pubkey":"`+pk+`"}`, withCookie(tok)).Code
	}
	for i := 0; i < maxAddChallengesPerAccount; i++ {
		if c := add(); c != http.StatusOK {
			t.Fatalf("add challenge %d: %d", i+1, c)
		}
	}
	if c := add(); c != http.StatusTooManyRequests {
		t.Fatalf("add challenge over the account's share: %d, want 429", c)
	}
	e.svc.companionSignIn = true
	e.challenge() // a sign-in challenge is still issued (fails the test otherwise)
	e.now = e.now.Add(account.SignChallengeTTL + time.Second)
	if c := add(); c != http.StatusOK {
		t.Fatalf("after the challenges expired: %d", c)
	}

	// All accounts together: a quarter of the table.
	small := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.MaxPendingLogins = 8; c.LoginsPerMinutePerIP = 100 }))
	tok = small.signedIn(pk789("a"))
	small.addNode(pk, "Work T-Deck", "companion", false)
	addSmall := func() int {
		return small.req("POST", "/api/account/identities/add/challenge", `{"pubkey":"`+pk+`"}`, withCookie(tok)).Code
	}
	for i := 0; i < 2; i++ {
		if c := addSmall(); c != http.StatusOK {
			t.Fatalf("small table, add %d: %d", i+1, c)
		}
	}
	if c := addSmall(); c != http.StatusTooManyRequests {
		t.Fatalf("adds over a quarter of the table: %d, want 429", c)
	}
	small.svc.companionSignIn = true
	for i := 0; i < 6; i++ {
		small.challenge() // the other three quarters stay for sign-ins
	}
}

// Review finding: while the operator has accounts off, no companion is added.
func TestAccounts1129_NoAddWhileDisabled(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok := e.signedIn(pk789("a"))
	e.srv.accountsSvc().enabled = false
	for _, p := range []struct{ path, body string }{
		{"/api/account/identities", `{"pubkey":"` + pk789("b") + `"}`},
		{"/api/account/identities/add/challenge", `{"pubkey":"` + pk789("b") + `"}`},
		{"/api/account/identities/add/signed", `{"challengeId":"` + strings.Repeat("c1", 16) + `","signature":"` + strings.Repeat("ab", 64) + `"}`},
	} {
		if w := e.req("POST", p.path, p.body, withCookie(tok)); w.Code != http.StatusForbidden {
			t.Errorf("%s while disabled: %d %s", p.path, w.Code, w.Body)
		}
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d commands queued while disabled", n)
	}
}

// The bindings that make "a proof for account A never adds the key to
// account B" true (review M1 of #1129). Each test fails when its check is
// deleted: handleAccountIdentitySigned's c.accountID and c.gen comparisons,
// and sessionRowSQL's i.account_id = a.account_id.

// addChallenge1129 asks for an add challenge for companion pk as tok.
func (e *acc1018Env) addChallenge1129(tok, pk string) AccountChallengeResponse {
	e.t.Helper()
	w := e.req("POST", "/api/account/identities/add/challenge", `{"pubkey":"`+pk+`"}`, withCookie(tok))
	var c AccountChallengeResponse
	json.Unmarshal(w.Body.Bytes(), &c)
	if w.Code != http.StatusOK || c.ChallengeID == "" {
		e.t.Fatalf("add challenge: %d %s", w.Code, w.Body)
	}
	return c
}

func (e *acc1018Env) addSigned1129(tok string, c AccountChallengeResponse, sig string) *httptest.ResponseRecorder {
	return e.req("POST", "/api/account/identities/add/signed", `{"challengeId":"`+c.ChallengeID+`","signature":"`+sig+`"}`, withCookie(tok))
}

// Account A's add challenge, signed by the companion, never adds it to
// account B, even with B's own valid session.
func TestAccounts1129_AddChallengeOfAnotherAccount(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tokA := e.signedIn(pk789("a"))
	tokB := e.signedInAs(pk789("b"), accOtherAID, "e000000000000002")
	pk, priv := m2Key(43)
	e.addNode(pk, "Work T-Deck", "companion", false)

	c := e.addChallenge1129(tokA, pk)
	if w := e.addSigned1129(tokB, c, m2Sign(priv, c.Challenge)); w.Code != http.StatusUnauthorized {
		t.Fatalf("account B used account A's add challenge: %d %s", w.Code, w.Body)
	}
	if q := e.queued(); len(q) != 0 {
		t.Fatalf("queued %+v", q)
	}
}

// An add challenge issued before a sign-out everywhere (the generation
// moved) is refused for a session of the new generation.
func TestAccounts1129_AddChallengeOfAnOldGeneration(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok := e.signedIn(pk789("a"))
	pk, priv := m2Key(44)
	e.addNode(pk, "Work T-Deck", "companion", false)

	c := e.addChallenge1129(tok, pk)
	if _, err := e.srv.db.conn.Exec(`UPDATE accounts SET session_gen = session_gen + 1 WHERE account_id = ?`, accAID); err != nil {
		t.Fatal(err)
	}
	tokNew := e.signInWith("e000000000000002", pk789("a"))
	if code, _, _ := e.account1129(tokNew); code != http.StatusOK {
		t.Fatalf("the new generation's session: %d", code)
	}
	if w := e.addSigned1129(tokNew, c, m2Sign(priv, c.Challenge)); w.Code != http.StatusUnauthorized {
		t.Fatalf("an add challenge of the old generation: %d %s", w.Code, w.Body)
	}
	if q := e.queued(); len(q) != 0 {
		t.Fatalf("queued %+v", q)
	}
}

// A session token of account B that names a companion of account A (a
// signed token the server never issues, so defence in depth behind the
// HMAC) is refused: the companion is joined to the token's account only.
func TestAccounts1129_SessionIdentityOfAnotherAccount(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.signedIn(pk789("a"))
	tokB := e.signedInAs(pk789("b"), accOtherAID, "e000000000000002")
	if code, _, _ := e.account1129(tokB); code != http.StatusOK {
		t.Fatalf("account B's own session: %d", code)
	}
	ms := e.now.UnixMilli()
	claims, err := account.NewClaims(accOtherAID, identityIDOf(accAID), 1, ms, ms, e.svc.limits)
	if err != nil {
		t.Fatal(err)
	}
	forged, err := account.SignSession(accKey, claims)
	if err != nil {
		t.Fatal(err)
	}
	if code, acc, body := e.account1129(forged); code != http.StatusUnauthorized || acc.IdentityPrefix != "" {
		t.Fatalf("B's token naming A's companion: %d %s", code, body)
	}
}

// Review L2 of #1129, server side: a companion blacklisted between its add
// challenge and the signed answer is refused like an unknown node, and
// nothing is queued (the ingestor checks once more when it adds).
func TestAccounts1129_BlacklistedSinceTheChallenge(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok := e.signedIn(pk789("a"))
	pk, priv := m2Key(45)
	e.addNode(pk, "Work T-Deck", "companion", false)

	c := e.addChallenge1129(tok, pk)
	e.srv.cfg.SetNodeBlacklist([]string{pk})
	if w := e.addSigned1129(tok, c, m2Sign(priv, c.Challenge)); w.Code != http.StatusNotFound {
		t.Fatalf("signed add of a key blacklisted since the challenge: %d %s", w.Code, w.Body)
	}
	if q := e.queued(); len(q) != 0 {
		t.Fatalf("queued %+v", q)
	}
}
