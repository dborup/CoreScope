package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
)

// Companion Scouts, the read-only server side (owner decisions 2026-12-31):
// a link code for a companion whose key is an observer that reports a
// downlink state; and a Scout's key never signs in (code, redeem or
// signature) and is never added as a companion while it is a Scout or
// within ScoutSignInBlockDays of its last downlink status. A session that
// exists is not ended, and the account page marks the companion. Every key
// here is a TEST key.

// scoutSchema adds the gateway's observer columns (a test fixture: the
// ingestor makes them) and latches the server's flags.
func (e *acc1018Env) scoutSchema() {
	e.t.Helper()
	if err := dbschema.EnsureGateway(e.srv.db.conn); err != nil {
		e.t.Fatal(err)
	}
	e.srv.db.detectSchema()
	if !e.srv.db.hasGateway() || !e.srv.db.hasGatewaySeen() {
		e.t.Fatalf("gateway %v seen %v after the migration", e.srv.db.hasGateway(), e.srv.db.hasGatewaySeen())
	}
}

// scoutRow writes pk's observer row (id spelt upper- or lower-case) with a
// downlink state of state ("" for none, as after a status without the
// object), its time at, and the last status with the object at seen (zero
// for NULL).
func (e *acc1018Env) scoutRow(pk string, upper bool, state string, at, seen time.Time) {
	e.t.Helper()
	id := strings.ToLower(pk)
	if upper {
		id = strings.ToUpper(pk)
	}
	var st, atS, seenS interface{}
	if state != "" {
		st, atS = state, at.Unix()
	}
	if !seen.IsZero() {
		seenS = seen.Unix()
	}
	if _, err := e.srv.db.conn.Exec(`INSERT OR REPLACE INTO observers (id, name, downlink_state, downlink_at, downlink_source, downlink_seen_at)
		VALUES (?, 'Scout', ?, ?, 'meshview', ?)`, id, st, atS, seenS); err != nil {
		e.t.Fatal(err)
	}
}

// A companion that is a Scout gets a link code like a repeater, with its
// observer id in either case; a plain companion is still the one 404, and
// an admin-login link to a companion Scout is refused (a companion has no
// admin login).
func TestCompanionScout_LinkCode(t *testing.T) {
	e, tok := linksEnv(t, nil)
	e.scoutSchema()
	upper, lower, plain := pk789("1"), pk789("2"), pk789("3")
	e.addNode(upper, "Pocket", "companion", false)
	e.addNode(lower, "Desk", "companion", false)
	e.addNode(plain, "Phone", "companion", false)
	e.scoutRow(upper, true, "ready", e.now, e.now)
	e.scoutRow(lower, false, "ready", e.now, e.now)
	for _, pk := range []string{upper, lower} {
		w := e.req("POST", "/api/account/links", `{"pubkeys":["`+pk+`"]}`, withCookie(tok))
		var got AccountLinkIssuedResponse
		json.Unmarshal(w.Body.Bytes(), &got)
		if w.Code != http.StatusAccepted || len(got.Nodes) != 1 || !strings.Contains(got.Nodes[0].SuggestedName, got.Code) {
			t.Fatalf("%s…: %d %s", pk[:4], w.Code, w.Body)
		}
	}
	if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+plain+`"]}`, withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("a plain companion: %d %s", w.Code, w.Body)
	}
	// A Scout that went quiet (no state now) is a plain companion again.
	e.scoutRow(lower, false, "", time.Time{}, e.now)
	if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+lower+`"]}`, withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("a Scout without a downlink state now: %d %s", w.Code, w.Body)
	}
	if w := e.req("POST", adminLoginPath, adminLoginBody(upper, account.PermACLAdmin), withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("an admin-login link to a companion Scout: %d %s", w.Code, w.Body)
	}
	if n := e.countOp(account.OpLinkAdminLogin); n != 0 {
		t.Fatalf("%d admin-login links queued", n)
	}
}

// Without the gateway schema no companion is a Scout: the one 404, as
// before.
func TestCompanionScout_NoGatewaySchema(t *testing.T) {
	e, tok := linksEnv(t, nil)
	if e.srv.db.hasGateway() {
		t.Skip("the test database has the gateway schema")
	}
	e.addNode(pk789("1"), "Pocket", "companion", false)
	if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+pk789("1")+`"]}`, withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}

// Owner decision (c): a code sign-in names a Scout's key as an unknown
// node (the one 404), while it reports a downlink state and, after it is
// turned off, until ScoutSignInBlockDays have passed since its last status;
// then it may sign in. A plain companion signs in as before.
func TestCompanionScout_CodeSignIn(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.LoginsPerMinutePerIP = 1000 }))
	e.scoutSchema()
	scout, plain := pk789("1"), pk789("2")
	e.addNode(scout, "Pocket", "companion", false)
	e.addNode(plain, "Phone", "companion", false)
	login := func(pk string) int {
		return e.req("POST", "/api/account/login", `{"pubkey":"`+pk+`"}`).Code
	}
	e.scoutRow(scout, true, "ready", e.now, e.now)
	if c := login(scout); c != http.StatusNotFound {
		t.Fatalf("a Scout's key: %d", c)
	}
	if c := login(plain); c != http.StatusAccepted {
		t.Fatalf("a plain companion: %d", c)
	}
	// Turned off an hour ago: still within the period.
	e.scoutRow(scout, true, "", time.Time{}, e.now.Add(-time.Hour))
	if c := login(scout); c != http.StatusNotFound {
		t.Fatalf("within the period after the downlink went off: %d", c)
	}
	// The last status exactly the period ago (the test clock is a whole
	// second): still blocked.
	e.scoutRow(scout, true, "", time.Time{}, e.now.Add(-account.ScoutSignInBlockDays*24*time.Hour))
	if c := login(scout); c != http.StatusNotFound {
		t.Fatalf("at the exact second the period ends: %d", c)
	}
	// The last status longer ago than the period: it may sign in.
	e.scoutRow(scout, true, "", time.Time{}, e.now.Add(-account.ScoutSignInBlockDays*24*time.Hour-time.Second))
	if c := login(scout); c != http.StatusAccepted {
		t.Fatalf("after the period: %d", c)
	}
	// A state that is old but never cleared (a Scout that went silent)
	// does not block either: only the time of the last status counts.
	old := e.now.Add(-account.ScoutSignInBlockDays*24*time.Hour - time.Hour)
	e.scoutRow(scout, true, "ready", old, old)
	if c := login(scout); c != http.StatusAccepted {
		t.Fatalf("an old, uncleared state: %d", c)
	}
}

// A database without downlink_seen_at yet: the sign-in rule reads
// downlink_at, the time of the state now.
func TestCompanionScout_CodeSignInWithoutSeenColumn(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	if err := dbschema.EnsureGateway(e.srv.db.conn); err != nil {
		t.Fatal(err)
	}
	if _, err := e.srv.db.conn.Exec(`ALTER TABLE observers DROP COLUMN downlink_seen_at`); err != nil {
		t.Fatal(err)
	}
	e.srv.db.detectSchema()
	if !e.srv.db.hasGateway() || e.srv.db.hasGatewaySeen() {
		t.Fatalf("gateway %v seen %v", e.srv.db.hasGateway(), e.srv.db.hasGatewaySeen())
	}
	scout := pk789("1")
	e.addNode(scout, "Pocket", "companion", false)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO observers (id, name, downlink_state, downlink_at, downlink_source) VALUES (?, 'Scout', 'ready', ?, 'meshview')`,
		strings.ToUpper(scout), e.now.Unix()); err != nil {
		t.Fatal(err)
	}
	if c := e.req("POST", "/api/account/login", `{"pubkey":"`+scout+`"}`).Code; c != http.StatusNotFound {
		t.Fatalf("a Scout's key: %d", c)
	}
}

// An ingestor older than downlink_seen_at, run again after a newer one
// made the column (a rollback), moves only downlink_at: the later of the
// two times counts, so a key whose state is fresh is blocked however old
// its downlink_seen_at is, at sign-in, at an add and on the account page.
func TestCompanionScout_FreshStateBeatsAStaleSeen(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.LoginsPerMinutePerIP = 1000 }))
	e.svc.companionSignIn = true
	e.scoutSchema()
	scout := pk789("b")
	e.addNode(scout, "Pocket", "companion", false)
	e.scoutRow(scout, true, "ready", e.now, e.now.Add(-30*24*time.Hour))
	if c := e.req("POST", "/api/account/login", `{"pubkey":"`+scout+`"}`).Code; c != http.StatusNotFound {
		t.Fatalf("code sign-in: %d", c)
	}
	tok := e.signedIn(pk789("a"))
	if w := e.req("POST", "/api/account/identities", `{"pubkey":"`+scout+`"}`, withCookie(tok)); w.Code != http.StatusConflict {
		t.Fatalf("add by code: %d %s", w.Code, w.Body)
	}
	// The account page, for a companion already on the account (it makes
	// its own node row).
	onPage := pk789("c")
	e.scoutRow(onPage, false, "ready", e.now, e.now.Add(-30*24*time.Hour))
	e.addCompanion1129(accAID, iid1129b, onPage, "Desk", e.now.UnixMilli()+1)
	_, acc, body := e.account1129(tok)
	if len(acc.Identities) != 2 {
		t.Fatalf("identities %+v", acc.Identities)
	}
	for _, id := range acc.Identities {
		if id.Scout != (id.Prefix == onPage[:8]) {
			t.Fatalf("identity %s… scout %v: %s", id.Prefix, id.Scout, body)
		}
	}
}

// A sign-in proven before the key became a Scout's is not redeemed: the
// same 401 as any other unusable sign-in.
func TestCompanionScout_Redeem(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.scoutSchema()
	pk := pk789("a")
	e.addNode(pk, "Anna T-Echo", "companion", false)
	e.proven("e000000000000001", pk, e.now)
	e.scoutRow(pk, true, "ready", e.now, e.now)
	w := e.redeem("e000000000000001", accSecret)
	if w.Code != http.StatusUnauthorized || sessionCookie(w) != nil {
		t.Fatalf("redeem by a Scout's key: %d %s", w.Code, w.Body)
	}
	if n := e.countOp(account.OpRedeem); n != 0 {
		t.Fatalf("%d redeems queued", n)
	}
}

// A signature sign-in by a Scout's key is the one 401, even with a good
// signature; the same companion signs in once the period is over.
func TestCompanionScout_SignedSignIn(t *testing.T) {
	e, pk, priv := newM2Env(t, nil)
	e.scoutSchema()
	e.scoutRow(pk, true, "ready", e.now, e.now)
	c := e.challenge()
	w := e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge))
	if w.Code != http.StatusUnauthorized || !strings.Contains(w.Body.String(), errSignatureRefused) || sessionCookie(w) != nil {
		t.Fatalf("a Scout's key: %d %q", w.Code, w.Body)
	}
	e.scoutRow(pk, true, "", time.Time{}, e.now.Add(-account.ScoutSignInBlockDays*24*time.Hour-time.Second))
	c = e.challenge()
	if w := e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge)); w.Code != http.StatusOK || sessionCookie(w) == nil {
		t.Fatalf("after the period: %d %s", w.Code, w.Body)
	}
}

// Adding a Scout's key as a companion is refused before a code or a
// challenge, with its reason; after the period it is issued.
func TestCompanionScout_AddRefused(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.svc.companionSignIn = true
	e.scoutSchema()
	tok := e.signedIn(pk789("a"))
	pk, _ := m2Key(41)
	e.addNode(pk, "Pocket", "companion", false)
	e.scoutRow(pk, true, "ready", e.now, e.now)
	want := account.IdentityRefusalText(account.RefusalScout)
	if w := e.req("POST", "/api/account/identities", `{"pubkey":"`+pk+`"}`, withCookie(tok)); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), want) {
		t.Fatalf("add by code: %d %s", w.Code, w.Body)
	}
	if w := e.req("POST", "/api/account/identities/add/challenge", `{"pubkey":"`+pk+`"}`, withCookie(tok)); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), want) {
		t.Fatalf("add challenge: %d %s", w.Code, w.Body)
	}
	if n := e.countOp(account.OpIdentityAdd); n != 0 {
		t.Fatalf("%d adds queued", n)
	}
	e.scoutRow(pk, true, "", time.Time{}, e.now.Add(-account.ScoutSignInBlockDays*24*time.Hour-time.Second))
	if w := e.req("POST", "/api/account/identities", `{"pubkey":"`+pk+`"}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("add by code after the period: %d %s", w.Code, w.Body)
	}
}

// A challenge issued before the key became a Scout's is refused when the
// signature comes back.
func TestCompanionScout_AddSignedSinceTheChallenge(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.svc.companionSignIn = true
	e.scoutSchema()
	tok := e.signedIn(pk789("a"))
	pk, priv := m2Key(41)
	e.addNode(pk, "Pocket", "companion", false)
	c := e.addChallenge1129(tok, pk)
	e.scoutRow(pk, true, "ready", e.now, e.now)
	if w := e.addSigned1129(tok, c, m2Sign(priv, c.Challenge)); w.Code != http.StatusConflict ||
		!strings.Contains(w.Body.String(), account.IdentityRefusalText(account.RefusalScout)) {
		t.Fatalf("signed add of a key that became a Scout's: %d %s", w.Code, w.Body)
	}
	if n := e.countOp(account.OpIdentityAddSigned); n != 0 {
		t.Fatalf("%d signed adds queued", n)
	}
}

// A session that exists is not ended when its companion's key becomes a
// Scout's (the rule applies when a session is made), and the account page
// marks that companion, and only it, as a Scout.
func TestCompanionScout_SessionStaysAndAccountPageWarns(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.scoutSchema()
	tok := e.signedIn(pk789("a"))
	e.addCompanion1129(accAID, iid1129b, pk789("b"), "Pocket", e.now.UnixMilli()+1)
	e.scoutRow(pk789("a"), false, "ready", e.now, e.now)
	code, acc, body := e.account1129(tok)
	if code != http.StatusOK {
		t.Fatalf("the session ended: %d %s", code, body)
	}
	if len(acc.Identities) != 2 {
		t.Fatalf("identities %+v", acc.Identities)
	}
	for _, id := range acc.Identities {
		if id.Scout != (id.Prefix == pk789("a")[:8]) {
			t.Fatalf("identity %s… scout %v", id.Prefix, id.Scout)
		}
	}
	if strings.Count(body, `"scout":true`) != 1 {
		t.Fatalf("body %s", body)
	}
}

// The point of the link: an account with a verified link to a companion
// Scout's node passes the gateway's observer check, as with a repeater
// Scout, and another account's link does not open it. The code comes from
// the endpoint; the proof is the ingestor's (its own tests), here a
// fixture row. The observer's id is upper-case, as newGwEnv stores it.
func TestCompanionScout_GatewayThroughALinkedCompanionScout(t *testing.T) {
	e := newGwEnv(t, nil)
	obs := strings.ToLower(gwTestObserver)
	e.addNode(obs, "Pocket", "companion", false)
	e.unlinkObserver()
	notOwned := func(how string) {
		t.Helper()
		if code, ref, _ := e.send(e.req1()); code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
			t.Fatalf("%s: %d %+v", how, code, ref)
		}
	}
	notOwned("not linked")
	if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+obs+`"]}`, withCookie(e.tok)); w.Code != http.StatusAccepted {
		t.Fatalf("a link code for the companion Scout: %d %s", w.Code, w.Body)
	}
	other := strings.Repeat("7b", 16)
	seedAccount1129(t, e.srv.db.conn, other, pk789("b"), nil, e.now.UnixMilli())
	e.linkFixture(lnkID(11), other, obs, account.TierVerified, e.now)
	notOwned("another account's link")
	e.linkFixture(lnkID(12), accAID, obs, account.TierVerified, e.now)
	if code, ref, _ := e.send(e.req1()); code != http.StatusAccepted {
		t.Fatalf("linked: %d %+v", code, ref)
	}
}
