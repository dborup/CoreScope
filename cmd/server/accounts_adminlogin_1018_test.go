package main

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1018 M2b — the one-click link (owner decision 2026-12-02): the browser
// logged in to the node as admin through the owner's companion and asks to
// be linked. The server is read-only: it checks what it can (the session,
// the node, the cap, the account's link windows) and queues an
// OpLinkAdminLogin; the ingestor writes a self-reported link.

const adminLoginPath = "/api/account/admin-login-links"

func adminLoginBody(pk string, perms int) string {
	return `{"pubkey":"` + pk + `","perms":` + strconv.Itoa(perms) + `,"fwLevel":2}`
}

func TestLinks1018_AdminLoginQueued(t *testing.T) {
	e, tok := linksEnv(t, nil)
	hill := pk789("1")
	e.addNode(hill, "Hilltop", "repeater", true)
	body := adminLoginBody(strings.ToUpper(hill), 3)
	if w := e.req("POST", adminLoginPath, body); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
	if w := e.req("POST", adminLoginPath, body, withCookie(tok), func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site: %d", w.Code)
	}
	w := e.req("POST", adminLoginPath, body, withCookie(tok))
	if w.Code != http.StatusAccepted {
		t.Fatalf("admin login: %d %s", w.Code, w.Body)
	}
	var got AccountAcceptedResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.RequestID == "" {
		t.Fatalf("response %s", w.Body)
	}
	c := e.lastQueued(account.OpLinkAdminLogin)
	if c.PubKey != hill || c.Perms == nil || *c.Perms != 3 || c.FwLevel == nil || *c.FwLevel != 2 || c.AccountID != accAID || c.Gen != 1 ||
		c.RequestID != got.RequestID || c.Code != "" || len(c.PubKeys) != 0 {
		t.Fatalf("queued %+v", c)
	}
	// The write's status is the generic one.
	if w := e.req("GET", "/api/account/requests/"+got.RequestID, ""); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"queued"`) {
		t.Fatalf("status: %d %s", w.Code, w.Body)
	}
	for name, b := range map[string]string{
		"guest":         adminLoginBody(hill, 0),
		"read-write":    adminLoginBody(hill, 2),
		"no perms":      `{"pubkey":"` + hill + `"}`,
		"bad key":       adminLoginBody("zz", 3),
		"unknown field": `{"pubkey":"` + hill + `","perms":3,"password":"x"}`,
		"a list":        `{"pubkeys":["` + hill + `"],"perms":3}`,
	} {
		if w := e.req("POST", adminLoginPath, b, withCookie(tok)); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	if n := e.countOp(account.OpLinkAdminLogin); n != 1 {
		t.Fatalf("%d admin-login commands queued", n)
	}
}

// Hidden, unknown, companion and sensor nodes get the one 404 a code gets.
func TestLinks1018_AdminLoginSame404(t *testing.T) {
	e, tok := linksEnv(t, nil)
	black, comp, unknown := pk789("1"), pk789("2"), pk789("3")
	e.addNode(black, "Black", "repeater", true)
	e.addNode(comp, "Phone", "companion", false)
	e.srv.cfg.SetNodeBlacklist([]string{black})
	want := e.req("POST", "/api/account/links", `{"pubkeys":["`+unknown+`"]}`, withCookie(tok)).Body.String()
	for _, pk := range []string{black, comp, unknown} {
		if w := e.req("POST", adminLoginPath, adminLoginBody(pk, 3), withCookie(tok)); w.Code != http.StatusNotFound || w.Body.String() != want {
			t.Fatalf("%s…: %d %s", pk[:4], w.Code, w.Body)
		}
	}
	if n := e.countOp(account.OpLinkAdminLogin); n != 0 {
		t.Fatalf("%d queued", n)
	}
}

// An owner of either tier is told so; at the cap the login is refused even
// with a self-reported owner there (only a verified proof evicts one).
func TestLinks1018_AdminLoginConflicts(t *testing.T) {
	e, tok := linksEnv(t, func(c *account.Config) { c.MaxOwnersPerNode = 2 })
	verified, self, full := pk789("1"), pk789("2"), pk789("3")
	for _, pk := range []string{verified, self, full} {
		e.addNode(pk, "N", "room", false)
	}
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	third := strings.Repeat("7c", 16)
	e.srv.db.conn.Exec(`INSERT INTO accounts (account_id, identity_pubkey, created_at, last_login_at) VALUES (?, ?, 1, 1)`, third, pk789("9"))
	e.linkFixture(lnkID(1), accAID, verified, account.TierVerified, e.now)
	e.linkFixture(lnkID(2), accAID, self, account.TierSelfReported, e.now)
	e.linkFixture(lnkID(3), accOtherAID, full, account.TierVerified, e.now)
	e.linkFixture(lnkID(4), third, full, account.TierSelfReported, e.now)
	for pk, want := range map[string]string{verified: "already an owner", self: "already an owner", full: "maximum number of owners"} {
		if w := e.req("POST", adminLoginPath, adminLoginBody(pk, 3), withCookie(tok)); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), want) {
			t.Errorf("%s…: %d %s", pk[:4], w.Code, w.Body)
		}
	}
}

// One window with the link codes: an admin-login link spends it, a refused
// request does not.
func TestLinks1018_AdminLoginSharesTheLinkWindow(t *testing.T) {
	e, tok := linksEnv(t, func(c *account.Config) { c.LinkCodesPerHourPerAcct = 2 })
	a, b, c := pk789("1"), pk789("2"), pk789("3")
	for _, pk := range []string{a, b, c} {
		e.addNode(pk, "N", "repeater", true)
	}
	if w := e.req("POST", adminLoginPath, adminLoginBody(pk789("9"), 3), withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("unknown: %d", w.Code)
	}
	if w := e.req("POST", adminLoginPath, adminLoginBody(a, 3), withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("first: %d %s", w.Code, w.Body)
	}
	if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+b+`"]}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("a code: %d %s", w.Code, w.Body)
	}
	w := e.req("POST", adminLoginPath, adminLoginBody(c, 3), withCookie(tok))
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("third: %d", w.Code)
	}
	e.now = e.now.Add(time.Hour + time.Second)
	if w := e.req("POST", adminLoginPath, adminLoginBody(c, 3), withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("an hour later: %d", w.Code)
	}
}

func TestLinks1018_AdminLoginAccountsOff(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, nil)
	e.addNode(pk789("1"), "N", "repeater", true)
	if w := e.req("POST", adminLoginPath, adminLoginBody(pk789("1"), 3)); w.Code != http.StatusForbidden {
		t.Fatalf("accounts off: %d %s", w.Code, w.Body)
	}
}

// Review PR#1067 N1: a request the write window refuses after the link
// window was charged gets that charge back: with one link an hour, the
// next request links once the write window has room.
func TestLinks1018_AdminLoginRefundsTheLinkWindow(t *testing.T) {
	e, tok := linksEnv(t, func(c *account.Config) { c.LinkCodesPerHourPerAcct = 1; c.WritesPerHour = 1 })
	hill := pk789("1")
	e.addNode(hill, "Hilltop", "repeater", true)
	if w := e.req("POST", "/api/account/profile", `{"displayName":"Anna"}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("a write: %d %s", w.Code, w.Body)
	}
	if w := e.req("POST", adminLoginPath, adminLoginBody(hill, 3), withCookie(tok)); w.Code != http.StatusTooManyRequests {
		t.Fatalf("with the write window full: %d %s", w.Code, w.Body)
	}
	e.svc.limits.WritesPerHour = 100
	if w := e.req("POST", adminLoginPath, adminLoginBody(hill, 3), withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("once the write window has room: %d %s, want the link window refunded", w.Code, w.Body)
	}
	if n := e.countOp(account.OpLinkAdminLogin); n != 1 {
		t.Fatalf("%d queued", n)
	}
}
