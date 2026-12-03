package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1018 M2a — node links, the read-only server side: issuing one code for
// several repeaters and rooms (hidden, unknown and companion nodes refused
// with one identical 404), the cap and the owner check before a code, the
// per-account code window, the link status scoped to its account, the
// account's links with an anonymous co-owner roster and notices, leave
// (never budget-blocked), visibility, notices read, objections, the public
// opt-in "N verified owners", and the administrator's list and decisions.

const linkSecondCompanion = "b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

func (e *acc1018Env) linkFixture(id, aid, pk, tier string, created time.Time) {
	e.t.Helper()
	var hash interface{} = "ab12cd34ef567890"
	method := "manual"
	if tier == account.TierSelfReported {
		hash, method = nil, "admin_login"
	}
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`, id, aid, pk, tier, method, hash, created.UnixMilli()); err != nil {
		e.t.Fatal(err)
	}
}

func lnkID(i int) string { return fmt.Sprintf("%032x", 0x11100+i) }

func (e *acc1018Env) lastQueued(op string) account.Command {
	e.t.Helper()
	var out account.Command
	found := false
	for _, c := range e.allQueued() {
		if c.Op == op {
			out, found = c, true
		}
	}
	if !found {
		e.t.Fatalf("no %s queued", op)
	}
	return out
}

func linksEnv(t *testing.T, mod func(*account.Config)) (*acc1018Env, string) {
	t.Helper()
	e := newAcc1018Env(t, accountAdminKey, accountsOn(mod))
	return e, e.signedIn(pk789("a"))
}

func TestLinks1018_IssueOneCodeForSeveralNodes(t *testing.T) {
	e, tok := linksEnv(t, nil)
	hill, club := pk789("1"), pk789("2")
	e.addNode(hill, "Hilltop", "repeater", true)
	e.addNode(club, "Club room", "room", false)
	body := `{"pubkeys":["` + hill + `","` + strings.ToUpper(club) + `"]}`
	if w := e.req("POST", "/api/account/links", body); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
	if w := e.req("POST", "/api/account/links", body, withCookie(tok), func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site: %d", w.Code)
	}
	w := e.req("POST", "/api/account/links", body, withCookie(tok))
	if w.Code != http.StatusAccepted {
		t.Fatalf("issue: %d %s", w.Code, w.Body)
	}
	var got AccountLinkIssuedResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.RequestID == "" || len(got.Code) != 6 || len(got.Nodes) != 2 {
		t.Fatalf("response %+v", got)
	}
	if n := got.Nodes[0]; n.PubKey != hill || n.NameBudgetBytes != 23 || n.SuggestedName != "Hilltop "+got.Code {
		t.Fatalf("node with a position %+v", n)
	}
	if n := got.Nodes[1]; n.PubKey != club || n.NameBudgetBytes != 31 || !strings.HasSuffix(n.SuggestedName, " "+got.Code) {
		t.Fatalf("node without a position %+v", n)
	}
	if got.ExpiresAt != e.now.Add(24*time.Hour).UnixMilli() {
		t.Fatalf("expires %d", got.ExpiresAt)
	}
	c := e.lastQueued(account.OpLink)
	if c.Code != got.Code || len(c.PubKeys) != 2 || c.PubKeys[1] != club || c.AccountID != accAID || c.Gen != 1 || c.RequestID != got.RequestID {
		t.Fatalf("queued %+v", c)
	}
	for name, b := range map[string]string{
		"empty":     `{"pubkeys":[]}`,
		"duplicate": `{"pubkeys":["` + hill + `","` + hill + `"]}`,
		"bad key":   `{"pubkeys":["zz"]}`,
		"unknown":   `{"pubkeys":["` + hill + `"],"x":1}`,
	} {
		if w := e.req("POST", "/api/account/links", b, withCookie(tok)); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
}

func TestLinks1018_MaxNodesPerCode(t *testing.T) {
	e, tok := linksEnv(t, func(c *account.Config) { c.MaxNodesPerCode = 2 })
	var keys []string
	for i := 1; i <= 3; i++ {
		pk := pk789(fmt.Sprint(i))
		e.addNode(pk, "N", "repeater", true)
		keys = append(keys, `"`+pk+`"`)
	}
	if w := e.req("POST", "/api/account/links", `{"pubkeys":[`+strings.Join(keys, ",")+`]}`, withCookie(tok)); w.Code != http.StatusBadRequest {
		t.Fatalf("3 nodes over a limit of 2: %d", w.Code)
	}
	if w := e.req("POST", "/api/account/links", `{"pubkeys":[`+strings.Join(keys[:2], ",")+`]}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("2 nodes: %d", w.Code)
	}
}

// A blacklisted node, a node hidden by its name, a companion, a sensor and
// an unknown node get one identical 404, so the answer tells none apart.
func TestLinks1018_HiddenAndUnknownNodesAreOneIdentical404(t *testing.T) {
	e, tok := linksEnv(t, nil)
	black, named, comp, sensor, unknown := pk789("1"), pk789("2"), pk789("3"), pk789("4"), pk789("5")
	e.addNode(black, "Black", "repeater", true)
	e.addNode(named, "🚫 Secret", "repeater", true)
	e.addNode(comp, "Phone", "companion", false)
	e.addNode(sensor, "Weather", "sensor", true)
	e.srv.cfg.SetNodeBlacklist([]string{black})
	e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	var first string
	for _, pk := range []string{black, named, comp, sensor, unknown} {
		w := e.req("POST", "/api/account/links", `{"pubkeys":["`+pk+`"]}`, withCookie(tok))
		if w.Code != http.StatusNotFound {
			t.Fatalf("%s…: %d", pk[:4], w.Code)
		}
		if first == "" {
			first = w.Body.String()
		} else if w.Body.String() != first {
			t.Fatalf("%s…: body %q differs from %q", pk[:4], w.Body, first)
		}
	}
	if n := e.countOp(account.OpLink); n != 0 {
		t.Fatalf("%d link commands queued", n)
	}
}

// Before a code: a node at the cap with no self-reported link of another
// account to give way is refused (409), as is a node the account already
// verifiably owns; at the cap with one, the code is issued.
func TestLinks1018_CapAndOwnerCheckedBeforeACode(t *testing.T) {
	e, tok := linksEnv(t, func(c *account.Config) { c.MaxOwnersPerNode = 2 })
	full, mine, evictable := pk789("1"), pk789("2"), pk789("3")
	for _, pk := range []string{full, mine, evictable} {
		e.addNode(pk, "N", "repeater", true)
	}
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	third := strings.Repeat("7c", 16)
	e.srv.db.conn.Exec(`INSERT INTO accounts (account_id, identity_pubkey, created_at, last_login_at) VALUES (?, ?, 1, 1)`, third, pk789("9"))
	e.linkFixture(lnkID(1), accOtherAID, full, account.TierVerified, e.now)
	e.linkFixture(lnkID(2), third, full, account.TierVerified, e.now)
	e.linkFixture(lnkID(3), accAID, mine, account.TierVerified, e.now)
	e.linkFixture(lnkID(4), accOtherAID, evictable, account.TierVerified, e.now)
	e.linkFixture(lnkID(5), third, evictable, account.TierSelfReported, e.now)
	if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+full+`"]}`, withCookie(tok)); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "maximum number of owners") {
		t.Fatalf("full: %d %s", w.Code, w.Body)
	}
	if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+mine+`"]}`, withCookie(tok)); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "already a verified owner") {
		t.Fatalf("mine: %d %s", w.Code, w.Body)
	}
	if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+evictable+`"]}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("a self-reported link gives way: %d %s", w.Code, w.Body)
	}
}

// linkCodesPerHourPerAccount: the next code is 429 with Retry-After, and a
// refused request (a 404) is not charged.
func TestLinks1018_LinkCodesPerHourPerAccount(t *testing.T) {
	e, tok := linksEnv(t, func(c *account.Config) { c.LinkCodesPerHourPerAcct = 2 })
	pk := pk789("1")
	e.addNode(pk, "Hilltop", "repeater", true)
	if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+pk789("9")+`"]}`, withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("unknown: %d", w.Code)
	}
	for i := 0; i < 2; i++ {
		if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+pk+`"]}`, withCookie(tok)); w.Code != http.StatusAccepted {
			t.Fatalf("code %d: %d %s", i, w.Code, w.Body)
		}
	}
	w := e.req("POST", "/api/account/links", `{"pubkeys":["`+pk+`"]}`, withCookie(tok))
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("third: %d", w.Code)
	}
	e.now = e.now.Add(time.Hour + time.Second)
	if w := e.req("POST", "/api/account/links", `{"pubkeys":["`+pk+`"]}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("an hour later: %d", w.Code)
	}
}

// The link status: per node pending, linked, expired or refused; only for
// the account that asked.
func TestLinks1018_LinkStatus(t *testing.T) {
	e, tok := linksEnv(t, nil)
	other := e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	batch := "f00000000000aaaa"
	ms := e.now.UnixMilli()
	rows := []struct{ pk, status, refusal string }{
		{pk789("1"), "pending", ""}, {pk789("2"), "proven", ""}, {pk789("3"), "proven", "cap"}, {pk789("4"), "proven", "rate"}, {pk789("5"), "pending", ""},
	}
	for i, r := range rows {
		exp := ms + 3600000
		if i == 4 {
			exp = ms - 1 // ran out, not swept yet
		}
		var provenAt, ref interface{}
		if r.status == "proven" {
			provenAt = ms
		}
		if r.refusal != "" {
			ref = r.refusal
		}
		if _, err := e.srv.db.conn.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, proven_at, batch_id, refusal)
			VALUES (?, 'link', ?, ?, '7KX9QM', ?, ?, ?, ?, ?, ?)`, fmt.Sprintf("%016x", i+1), accAID, r.pk, r.status, ms, exp, provenAt, batch, ref); err != nil {
			t.Fatal(err)
		}
	}
	w := e.req("GET", "/api/account/links/requests/"+batch, "", withCookie(tok))
	var got AccountLinkStatusResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		t.Fatalf("status: %d %s", w.Code, w.Body)
	}
	want := []string{"pending", "linked", "refused", "refused", "expired"}
	if got.Status != "pending" || len(got.Nodes) != 5 {
		t.Fatalf("%+v", got)
	}
	for i, n := range got.Nodes {
		if n.PubKey != rows[i].pk || n.Status != want[i] || n.Refusal != rows[i].refusal {
			t.Errorf("node %d: %+v, want %s", i, n, want[i])
		}
	}
	if w := e.req("GET", "/api/account/links/requests/"+batch, "", withCookie(other)); w.Code != http.StatusNotFound {
		t.Fatalf("another account read it: %d", w.Code)
	}
	if w := e.req("GET", "/api/account/links/requests/"+batch, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
}

// GET /api/account lists the account's links with an anonymous roster: the
// other owners are "Co-owner A, B" by the order they joined, never their
// account, key or display name; Object shows only where the rule allows.
// Hidden nodes are left out.
func TestLinks1018_AccountLinksAndRoster(t *testing.T) {
	e, tok := linksEnv(t, func(c *account.Config) { c.ObjectionDays = 2 })
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	e.srv.db.conn.Exec(`UPDATE accounts SET display_name = 'Secret Bo' WHERE account_id = ?`, accOtherAID)
	third := strings.Repeat("7c", 16)
	e.srv.db.conn.Exec(`INSERT INTO accounts (account_id, identity_pubkey, created_at, last_login_at) VALUES (?, ?, 1, 1)`, third, pk789("9"))
	hill, hidden := pk789("1"), pk789("2")
	e.addNode(hill, "Hilltop", "repeater", true)
	e.addNode(hidden, "Hidden", "repeater", true)
	e.srv.cfg.SetNodeBlacklist([]string{hidden})
	t0 := e.now.Add(-24 * time.Hour)
	e.linkFixture(lnkID(1), third, hill, account.TierVerified, t0.Add(-time.Hour)) // before me: I cannot object
	e.linkFixture(lnkID(2), accAID, hill, account.TierVerified, t0)
	e.linkFixture(lnkID(3), accOtherAID, hill, account.TierVerified, t0.Add(time.Hour)) // after me: I can
	e.linkFixture(lnkID(4), accAID, hidden, account.TierVerified, t0)
	e.srv.db.conn.Exec(`INSERT INTO link_objections (objection_id, link_id, by_account, reason, status, created_at) VALUES (?, ?, ?, 'other', 'open', ?)`,
		lnkID(90), lnkID(2), third, e.now.UnixMilli())
	e.srv.db.conn.Exec(`INSERT INTO account_notices (notice_id, account_id, kind, pubkey, link_id, tier, created_at) VALUES (?, ?, 'co_owner_added', ?, ?, 'verified', ?)`,
		lnkID(80), accAID, hill, lnkID(3), t0.Add(time.Hour).UnixMilli())
	e.srv.db.conn.Exec(`INSERT INTO account_notices (notice_id, account_id, kind, pubkey, created_at, read_at) VALUES (?, ?, 'co_owner_left', ?, ?, ?)`,
		lnkID(81), accAID, hill, t0.UnixMilli(), t0.UnixMilli())
	w := e.req("GET", "/api/account", "", withCookie(tok))
	var acc AccountResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &acc) != nil {
		t.Fatalf("account: %d %s", w.Code, w.Body)
	}
	if len(acc.Links) != 1 {
		t.Fatalf("links %+v (the hidden node must be left out)", acc.Links)
	}
	l := acc.Links[0]
	if l.PubKey != hill || l.Name != "Hilltop" || l.Tier != account.TierVerified || l.LinkID != lnkID(2) || !l.ObjectionOpen || len(l.CoOwners) != 2 {
		t.Fatalf("link %+v", l)
	}
	a, b := l.CoOwners[0], l.CoOwners[1]
	if a.Label != "Co-owner A" || a.LinkID != lnkID(1) || a.CanObject || b.Label != "Co-owner B" || b.LinkID != lnkID(3) || !b.CanObject {
		t.Fatalf("roster %+v", l.CoOwners)
	}
	if acc.UnreadNotices != 1 || len(acc.Notices) != 2 || acc.Notices[0].ID != lnkID(80) || acc.Notices[0].NodeName != "Hilltop" || acc.Notices[0].Read {
		t.Fatalf("notices %+v unread %d", acc.Notices, acc.UnreadNotices)
	}
	body := w.Body.String()
	for _, leak := range []string{accOtherAID, third, linkSecondCompanion, pk789("9"), "Secret Bo"} {
		if strings.Contains(body, leak) {
			t.Errorf("GET /api/account leaks %q", leak)
		}
	}
	if acc.Limits.MaxOwnersPerNode != 5 || acc.Limits.MaxNodesPerCode != 20 || acc.Limits.ObjectionDays != 2 {
		t.Fatalf("limits %+v", acc.Limits)
	}
	// Past the window nobody can object.
	e.now = t0.Add(time.Hour + 48*time.Hour + time.Millisecond)
	w = e.req("GET", "/api/account", "", withCookie(tok))
	json.Unmarshal(w.Body.Bytes(), &acc)
	if len(acc.Links) == 1 && len(acc.Links[0].CoOwners) == 2 && acc.Links[0].CoOwners[1].CanObject {
		t.Fatal("Object offered after the window")
	}
}

// Leaving is never charged to a write budget, and only an owner can leave.
func TestLinks1018_LeaveNeverWaitsOnABudget(t *testing.T) {
	e, tok := linksEnv(t, func(c *account.Config) { c.WritesPerHour = 1 })
	hill := pk789("1")
	e.addNode(hill, "Hilltop", "repeater", true)
	if w := e.req("POST", "/api/account/profile", `{"displayName":"Anna"}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("profile: %d", w.Code)
	}
	if w := e.req("DELETE", "/api/account/links/"+hill, "", withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("not an owner: %d", w.Code)
	}
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now)
	w := e.req("DELETE", "/api/account/links/"+strings.ToUpper(hill), "", withCookie(tok))
	if w.Code != http.StatusAccepted {
		t.Fatalf("leave with the budget spent: %d %s", w.Code, w.Body)
	}
	if c := e.lastQueued(account.OpLeave); c.PubKey != hill || c.AccountID != accAID || c.LinkID != "" {
		t.Fatalf("queued %+v", c)
	}
	if w := e.req("DELETE", "/api/account/links/"+hill, "", withCookie(tok), func(r *http.Request) { r.Header.Del("Origin") }); w.Code != http.StatusForbidden {
		t.Fatalf("without Origin: %d", w.Code)
	}
}

// Notices leave out a hidden node by the same rule as the links: a
// blacklisted key or a name with a hidden-name prefix (review PR#1062 F3:
// only the blacklist was checked, so a notice about a node hidden by its name
// was still served, with that name). Neither counts as unread.
func TestLinks1018_NoticesLeaveOutHiddenNodes(t *testing.T) {
	e, tok := linksEnv(t, nil)
	hill, named, black := pk789("1"), pk789("2"), pk789("3")
	e.addNode(hill, "Hilltop", "repeater", true)
	e.addNode(named, "🚫 Secret ridge", "repeater", true)
	e.addNode(black, "Blackened", "repeater", true)
	e.srv.cfg.SetNodeBlacklist([]string{black})
	e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	for i, pk := range []string{hill, named, black} {
		if _, err := e.srv.db.conn.Exec(`INSERT INTO account_notices (notice_id, account_id, kind, pubkey, created_at) VALUES (?, ?, 'co_owner_left', ?, ?)`,
			lnkID(80+i), accAID, pk, e.now.Add(time.Duration(i)*time.Minute).UnixMilli()); err != nil {
			t.Fatal(err)
		}
	}
	w := e.req("GET", "/api/account", "", withCookie(tok))
	var acc AccountResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &acc) != nil {
		t.Fatalf("account: %d %s", w.Code, w.Body)
	}
	if len(acc.Notices) != 1 || acc.Notices[0].PubKey != hill || acc.UnreadNotices != 1 {
		t.Fatalf("notices %+v unread %d, want only Hilltop's", acc.Notices, acc.UnreadNotices)
	}
	for _, leak := range []string{named, "Secret ridge", black, "Blackened"} {
		if strings.Contains(w.Body.String(), leak) {
			t.Fatalf("the answer names a hidden node: %q", leak)
		}
	}
}

func TestLinks1018_VisibilityAndNoticesRead(t *testing.T) {
	e, tok := linksEnv(t, nil)
	hill := pk789("1")
	e.addNode(hill, "Hilltop", "repeater", true)
	if w := e.req("POST", "/api/account/links/"+hill+"/visibility", `{"showPublic":true}`, withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("not an owner: %d", w.Code)
	}
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now)
	if w := e.req("POST", "/api/account/links/"+hill+"/visibility", `{}`, withCookie(tok)); w.Code != http.StatusBadRequest {
		t.Fatalf("no value: %d", w.Code)
	}
	if w := e.req("POST", "/api/account/links/"+hill+"/visibility", `{"showPublic":true}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("visibility: %d %s", w.Code, w.Body)
	}
	if c := e.lastQueued(account.OpLinkVisibility); c.PubKey != hill || c.ShowPublic == nil || !*c.ShowPublic {
		t.Fatalf("queued %+v", c)
	}
	// #1114 owner decision 1: a self-reported owner opts in too.
	club := pk789("2")
	e.addNode(club, "Club", "repeater", true)
	e.linkFixture(lnkID(2), accAID, club, account.TierSelfReported, e.now)
	if w := e.req("POST", "/api/account/links/"+club+"/visibility", `{"showPublic":false}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("self-reported visibility: %d %s", w.Code, w.Body)
	}
	found := false
	for _, c := range e.allQueued() {
		if c.Op == account.OpLinkVisibility && c.PubKey == club {
			found = c.ShowPublic != nil && !*c.ShowPublic
		}
	}
	if !found {
		t.Fatal("the self-reported owner's opt-out was not queued")
	}
	if w := e.req("POST", "/api/account/notices/read", `{"noticeId":"`+lnkID(80)+`"}`, withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("an unknown notice: %d", w.Code)
	}
	e.srv.db.conn.Exec(`INSERT INTO account_notices (notice_id, account_id, kind, pubkey, created_at) VALUES (?, ?, 'co_owner_left', ?, 1)`, lnkID(80), accAID, hill)
	if w := e.req("POST", "/api/account/notices/read", `{"noticeId":"`+lnkID(80)+`"}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("notices read: %d", w.Code)
	}
	if c := e.lastQueued(account.OpNoticesRead); c.NoticeID != lnkID(80) {
		t.Fatalf("queued %+v", c)
	}
}

// Objections: the same rule as the ingestor (account.ObjectableLinkSQL),
// checked before queueing; withdraw only one's own open objection.
func TestLinks1018_Objections(t *testing.T) {
	e, tok := linksEnv(t, func(c *account.Config) { c.ObjectionDays = 1 })
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	hill := pk789("1")
	e.addNode(hill, "Hilltop", "repeater", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-time.Hour))
	e.linkFixture(lnkID(2), accOtherAID, hill, account.TierVerified, e.now)
	for name, tc := range map[string]struct {
		body string
		want int
	}{
		"own link":     {`{"linkId":"` + lnkID(1) + `","reason":"other"}`, http.StatusForbidden},
		"unknown link": {`{"linkId":"` + lnkID(7) + `","reason":"other"}`, http.StatusForbidden},
		"bad reason":   {`{"linkId":"` + lnkID(2) + `","reason":"spite"}`, http.StatusBadRequest},
		"long note":    {`{"linkId":"` + lnkID(2) + `","reason":"other","note":"` + strings.Repeat("x", 201) + `"}`, http.StatusBadRequest},
		"ok with note": {`{"linkId":"` + lnkID(2) + `","reason":"default_password","note":"I run this one"}`, http.StatusAccepted},
		"ok, no note":  {`{"linkId":"` + lnkID(2) + `","reason":"not_an_owner"}`, http.StatusAccepted},
	} {
		if w := e.req("POST", "/api/account/objections", tc.body, withCookie(tok)); w.Code != tc.want {
			t.Errorf("%s: %d %s, want %d", name, w.Code, w.Body, tc.want)
		}
	}
	c := e.lastQueued(account.OpObject)
	if c.LinkID != lnkID(2) || c.AccountID != accAID {
		t.Fatalf("queued %+v", c)
	}
	if w := e.req("POST", "/api/account/objections/"+lnkID(50)+"/withdraw", "", withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("withdraw unknown: %d", w.Code)
	}
	e.srv.db.conn.Exec(`INSERT INTO link_objections (objection_id, link_id, by_account, reason, status, created_at) VALUES (?, ?, ?, 'other', 'open', 1)`,
		lnkID(50), lnkID(2), accAID)
	if w := e.req("POST", "/api/account/objections/"+lnkID(50)+"/withdraw", "", withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("withdraw: %d %s", w.Code, w.Body)
	}
	// The window: past it the server refuses before queueing.
	e.now = e.now.Add(24*time.Hour + time.Millisecond)
	if w := e.req("POST", "/api/account/objections", `{"linkId":"`+lnkID(2)+`","reason":"other"}`, withCookie(tok)); w.Code != http.StatusForbidden {
		t.Fatalf("after the window: %d", w.Code)
	}
}

// A second objection to the same owner (a second tap on a page that has not
// re-read yet), or one past the account's cap of open objections, is refused
// by the server with 409 before anything is queued or charged (review
// PR#1062 F2); before, it was queued and only the ingestor refused it.
func TestLinks1018_RepeatObjectionRefusedBeforeQueueing(t *testing.T) {
	e, tok := linksEnv(t, nil)
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	hill := pk789("1")
	e.addNode(hill, "Hilltop", "repeater", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-time.Hour))
	e.linkFixture(lnkID(2), accOtherAID, hill, account.TierVerified, e.now)
	queuedObjections := func() int {
		n := 0
		for _, c := range e.allQueued() {
			if c.Op == account.OpObject {
				n++
			}
		}
		return n
	}
	object := func() int {
		return e.req("POST", "/api/account/objections", `{"linkId":"`+lnkID(2)+`","reason":"other"}`, withCookie(tok)).Code
	}
	if _, err := e.srv.db.conn.Exec(`INSERT INTO link_objections (objection_id, link_id, by_account, reason, status, created_at)
		VALUES (?, ?, ?, 'other', 'open', 1)`, lnkID(50), lnkID(2), accAID); err != nil {
		t.Fatal(err)
	}
	if code := object(); code != http.StatusConflict {
		t.Fatalf("a second objection to the same owner: %d, want 409", code)
	}
	if n := queuedObjections(); n != 0 {
		t.Fatalf("the repeat was queued %d times", n)
	}
	// Decided objections do not count: withdrawn, the owner may object again.
	e.srv.db.conn.Exec(`UPDATE link_objections SET status = 'withdrawn' WHERE objection_id = ?`, lnkID(50))
	if code := object(); code != http.StatusAccepted {
		t.Fatalf("after the first was withdrawn: %d, want 202", code)
	}
	// At the cap of open objections (to other links), a new one is refused.
	for i := 0; i < account.MaxOpenObjectionsPerAccount; i++ {
		if _, err := e.srv.db.conn.Exec(`INSERT INTO link_objections (objection_id, link_id, by_account, reason, status, created_at)
			VALUES (?, ?, ?, 'other', 'open', 1)`, lnkID(60+i), lnkID(30+i), accAID); err != nil {
			t.Fatal(err)
		}
	}
	if code := object(); code != http.StatusConflict {
		t.Fatalf("at the cap of open objections: %d, want 409", code)
	}
	if n := queuedObjections(); n != 1 {
		t.Fatalf("queued %d objections, want only the one accepted", n)
	}
}

// Public: "N verified owners" only once an owner opted in; self-reported
// links never count; hidden nodes and accounts off say 0.
func TestLinks1018_PublicVerifiedOwners(t *testing.T) {
	e, _ := linksEnv(t, nil)
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	third := strings.Repeat("7c", 16)
	e.srv.db.conn.Exec(`INSERT INTO accounts (account_id, identity_pubkey, created_at, last_login_at) VALUES (?, ?, 1, 1)`, third, pk789("9"))
	hill, hidden := pk789("1"), pk789("2")
	e.addNode(hill, "Hilltop", "repeater", true)
	e.addNode(hidden, "🚫 Hidden", "repeater", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now)
	e.linkFixture(lnkID(2), accOtherAID, hill, account.TierVerified, e.now)
	e.linkFixture(lnkID(3), third, hill, account.TierSelfReported, e.now)
	e.linkFixture(lnkID(4), accAID, hidden, account.TierVerified, e.now)
	owners := func(pk string) int {
		t.Helper()
		w := e.req("GET", "/api/nodes/"+pk+"/owners", "")
		var got NodeOwnersResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("owners %s: %d %s", pk[:4], w.Code, w.Body)
		}
		return got.VerifiedOwners
	}
	if n := owners(hill); n != 0 {
		t.Fatalf("no opt-in: %d", n)
	}
	e.srv.db.conn.Exec(`UPDATE account_node_links SET show_public = 1 WHERE link_id IN (?, ?)`, lnkID(1), lnkID(4))
	e.now = e.now.Add(ownerHeightsTTL + time.Second) // the snapshot refreshes
	if n := owners(hill); n != 2 {
		t.Fatalf("opted in: %d, want the 2 verified owners", n)
	}
	e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	if n := owners(hidden); n != 0 {
		t.Fatalf("a hidden node: %d", n)
	}
	e.srv.cfg.SetNodeBlacklist([]string{hill})
	if n := owners(hill); n != 0 {
		t.Fatalf("a blacklisted node: %d", n)
	}
	if n := owners(pk789("8")); n != 0 {
		t.Fatalf("an unknown node: %d", n)
	}
	off := newAcc1018Env(t, accountAdminKey, nil)
	off.srv.db.conn.Exec(`INSERT INTO accounts (account_id, identity_pubkey, created_at, last_login_at) VALUES (?, ?, 1, 1)`, accAID, pk789("a"))
	off.linkFixture(lnkID(1), accAID, hill, account.TierVerified, off.now)
	off.srv.db.conn.Exec(`UPDATE account_node_links SET show_public = 1`)
	var got NodeOwnersResponse
	json.Unmarshal(off.req("GET", "/api/nodes/"+hill+"/owners", "").Body.Bytes(), &got)
	if got.VerifiedOwners != 0 {
		t.Fatalf("accounts off: %d", got.VerifiedOwners)
	}
}

// The administrator's view: behind the API key; each link with the account
// id, display name and full companion key, the proof hash and the open
// objections with their notes; filters and a cursor.
func TestLinks1018_AdminList(t *testing.T) {
	e, _ := linksEnv(t, nil)
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	e.srv.db.conn.Exec(`UPDATE accounts SET display_name = 'Bo' WHERE account_id = ?`, accOtherAID)
	hill, club, hidden := pk789("1"), pk789("2"), pk789("3")
	e.addNode(hill, "Hilltop", "repeater", true)
	e.addNode(club, "Club", "room", true)
	e.addNode(hidden, "Hidden", "repeater", true)
	e.srv.cfg.SetNodeBlacklist([]string{hidden})
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-3*time.Hour))
	e.linkFixture(lnkID(2), accOtherAID, hill, account.TierVerified, e.now.Add(-2*time.Hour))
	e.linkFixture(lnkID(3), accOtherAID, club, account.TierSelfReported, e.now.Add(-time.Hour))
	e.linkFixture(lnkID(4), accOtherAID, hidden, account.TierVerified, e.now)
	e.srv.db.conn.Exec(`INSERT INTO link_objections (objection_id, link_id, by_account, reason, note, status, created_at) VALUES (?, ?, ?, 'default_password', 'my node', 'open', 5)`,
		lnkID(50), lnkID(2), accAID)
	admin := func(path string, key bool) (int, AdminAccountLinksResponse) {
		t.Helper()
		var mod []func(*http.Request)
		if key {
			mod = append(mod, func(r *http.Request) { r.Header.Set("X-API-Key", accountAdminKey) })
		}
		w := e.req("GET", path, "", mod...)
		var got AdminAccountLinksResponse
		json.Unmarshal(w.Body.Bytes(), &got)
		return w.Code, got
	}
	if code, _ := admin("/api/admin/account-links", false); code != http.StatusUnauthorized {
		t.Fatalf("no key: %d", code)
	}
	code, got := admin("/api/admin/account-links", true)
	if code != http.StatusOK || len(got.Links) != 3 {
		t.Fatalf("list: %d %+v", code, got)
	}
	newest := got.Links[0]
	if newest.LinkID != lnkID(3) || newest.Tier != account.TierSelfReported || newest.CompanionPubKey != linkSecondCompanion ||
		newest.AccountID != accOtherAID || newest.DisplayName != "Bo" || newest.NodeName != "Club" {
		t.Fatalf("newest %+v", newest)
	}
	contested := got.Links[1]
	if contested.LinkID != lnkID(2) || contested.ProofHash == "" || len(contested.Objections) != 1 ||
		contested.Objections[0].Note != "my node" || contested.Objections[0].ByAccountID != accAID || contested.Objections[0].ByCompanionPubKey != pk789("a") {
		t.Fatalf("contested %+v", contested)
	}
	if _, got := admin("/api/admin/account-links?objection=open", true); len(got.Links) != 1 || got.Links[0].LinkID != lnkID(2) {
		t.Fatalf("objection=open: %+v", got.Links)
	}
	if _, got := admin("/api/admin/account-links?tier=self_reported", true); len(got.Links) != 1 || got.Links[0].LinkID != lnkID(3) {
		t.Fatalf("tier: %+v", got.Links)
	}
	if _, got := admin("/api/admin/account-links?pubkey="+hill, true); len(got.Links) != 2 {
		t.Fatalf("pubkey: %+v", got.Links)
	}
	// Pages of 2, newest first. A page can hold fewer when a hidden node's
	// link is left out of it; the cursor still covers every link once.
	var seen []string
	next := ""
	for i := 0; i < 4; i++ {
		path := "/api/admin/account-links?limit=2"
		if next != "" {
			path += "&before=" + next
		}
		_, page := admin(path, true)
		if len(page.Links) > 2 {
			t.Fatalf("page %d: %d links", i, len(page.Links))
		}
		for _, l := range page.Links {
			seen = append(seen, l.LinkID)
		}
		if next = page.Next; next == "" {
			break
		}
	}
	if strings.Join(seen, ",") != lnkID(3)+","+lnkID(2)+","+lnkID(1) || next != "" {
		t.Fatalf("paged %v, next %q", seen, next)
	}
	if code, _ := admin("/api/admin/account-links?status=nope", true); code != http.StatusBadRequest {
		t.Fatalf("bad status: %d", code)
	}
}

func TestLinks1018_AdminDecisions(t *testing.T) {
	e, _ := linksEnv(t, nil)
	hill := pk789("1")
	e.addNode(hill, "Hilltop", "repeater", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now)
	e.srv.db.conn.Exec(`INSERT INTO link_objections (objection_id, link_id, by_account, reason, status, created_at) VALUES (?, ?, ?, 'other', 'open', 5)`,
		lnkID(50), lnkID(1), accAID)
	key := func(r *http.Request) { r.Header.Set("X-API-Key", accountAdminKey) }
	if w := e.req("POST", "/api/admin/account-links/"+lnkID(1)+"/remove", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("no key: %d", w.Code)
	}
	if w := e.req("POST", "/api/admin/account-links/"+lnkID(9)+"/remove", "", key); w.Code != http.StatusNotFound {
		t.Fatalf("unknown link: %d", w.Code)
	}
	if w := e.req("POST", "/api/admin/account-links/"+lnkID(1)+"/remove", "", key); w.Code != http.StatusAccepted {
		t.Fatalf("remove: %d %s", w.Code, w.Body)
	}
	if c := e.lastQueued(account.OpAdminLinkRemove); c.LinkID != lnkID(1) || c.AccountID != "" {
		t.Fatalf("queued %+v", c)
	}
	if w := e.req("POST", "/api/admin/link-objections/"+lnkID(50)+"/decide", `{"decision":"withdrawn"}`, key); w.Code != http.StatusBadRequest {
		t.Fatalf("bad decision: %d", w.Code)
	}
	if w := e.req("POST", "/api/admin/link-objections/"+lnkID(51)+"/decide", `{"decision":"upheld"}`, key); w.Code != http.StatusNotFound {
		t.Fatalf("unknown objection: %d", w.Code)
	}
	if w := e.req("POST", "/api/admin/link-objections/"+lnkID(50)+"/decide", `{"decision":"dismissed"}`, key); w.Code != http.StatusAccepted {
		t.Fatalf("decide: %d %s", w.Code, w.Body)
	}
	if c := e.lastQueued(account.OpAdminObjectionDecide); c.ObjectionID != lnkID(50) || c.Decision != account.ObjectionDismissed {
		t.Fatalf("queued %+v", c)
	}
}

// No account-facing response type carries another owner's identity: no
// field for an account id other than the link ids, a companion key, a
// display name of another account, or an admin contact. Reflection over
// every type the account routes serve, so a field added later is checked.
func TestLinks1018_AccountResponsesCarryNoOtherOwnerIdentity(t *testing.T) {
	forbidden := []string{"accountid", "companion", "identitypubkey", "displayname", "contactadmin", "note", "byaccount"}
	allowedDisplayName := map[string]bool{"AccountResponse.DisplayName": true}
	var walk func(t reflect.Type, path string, seen map[reflect.Type]bool)
	walk = func(typ reflect.Type, path string, seen map[reflect.Type]bool) {
		for typ.Kind() == reflect.Ptr || typ.Kind() == reflect.Slice {
			typ = typ.Elem()
		}
		if typ.Kind() != reflect.Struct || seen[typ] {
			return
		}
		seen[typ] = true
		for i := 0; i < typ.NumField(); i++ {
			f := typ.Field(i)
			key := typ.Name() + "." + f.Name
			low := strings.ToLower(f.Name)
			for _, bad := range forbidden {
				if strings.Contains(low, bad) && !allowedDisplayName[key] {
					t.Errorf("%s%s: an account response must not carry %q", path, key, bad)
				}
			}
			walk(f.Type, path+typ.Name()+".", seen)
		}
	}
	for _, v := range []interface{}{AccountResponse{}, AccountLinkIssuedResponse{}, AccountLinkStatusResponse{}, NodeOwnersResponse{}} {
		walk(reflect.TypeOf(v), "", map[reflect.Type]bool{})
	}
	if reflect.TypeOf(NodeOwnersResponse{}).NumField() != 1 {
		t.Error("the public owners answer must carry the count only")
	}
}

// At its cap, the link-owner memory drops its oldest half, not everything: a
// page still polling a recent code keeps its status (review PR#1062 N1).
func TestLinks1018_LinkOwnerMemoryDropsTheOldestHalf(t *testing.T) {
	e, _ := linksEnv(t, func(c *account.Config) { c.MaxQueuedRequests = 2 })
	a := e.srv.accountsSvc()
	limit := a.linkOwnerCap()
	if limit != 8 {
		t.Fatalf("cap %d, want 4 × 2", limit)
	}
	id := func(i int) string { return fmt.Sprintf("%016x", 0xa000+i) }
	for i := 0; i <= limit; i++ { // one past the cap
		a.rememberLinkOwner(id(i), accAID)
	}
	if len(a.linkOwners) > limit || len(a.linkOwners) != len(a.linkOwnerOrder) {
		t.Fatalf("%d owners, %d in order, cap %d", len(a.linkOwners), len(a.linkOwnerOrder), limit)
	}
	for i := 0; i <= limit; i++ {
		kept := i >= limit-limit/2
		if got := a.ownQueuedCommand(id(i), accAID); got != kept {
			t.Errorf("id %d: kept %v, want %v", i, got, kept)
		}
	}
	// Remembering an id again keeps one entry for it.
	a.rememberLinkOwner(id(limit), accAID)
	if len(a.linkOwners) != len(a.linkOwnerOrder) {
		t.Fatalf("a repeat id added a second entry: %d vs %d", len(a.linkOwners), len(a.linkOwnerOrder))
	}
}

// #1114 (owner decision N1 on the #1115 review): the opt-in carries the
// label it was given under. consent 1 is the owner-list label; 0 or absent
// the old "N verified owners" one; an opt-out carries none, and any other
// value is refused before queueing. GET /api/account serves the stored
// label, and 0 on a table from before the column (an ingestor older than
// #1114 adds it at start-up).
func TestLinks1114_VisibilityConsent(t *testing.T) {
	e, tok := linksEnv(t, nil)
	hill := pk789("1")
	e.addNode(hill, "Hilltop", "repeater", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now)
	for _, c := range []struct {
		body    string
		code    int
		consent int
	}{
		{`{"showPublic":true,"consent":1}`, http.StatusAccepted, account.ConsentOwnerList},
		{`{"showPublic":true,"consent":0}`, http.StatusAccepted, account.ConsentNodeCount},
		{`{"showPublic":true}`, http.StatusAccepted, account.ConsentNodeCount},
		{`{"showPublic":false}`, http.StatusAccepted, account.ConsentNodeCount},
		{`{"showPublic":false,"consent":1}`, http.StatusBadRequest, 0},
		{`{"showPublic":true,"consent":2}`, http.StatusBadRequest, 0},
		{`{"showPublic":true,"consent":-1}`, http.StatusBadRequest, 0},
		{`{"showPublic":true,"consent":"1"}`, http.StatusBadRequest, 0},
	} {
		before := len(e.allQueued())
		w := e.req("POST", "/api/account/links/"+hill+"/visibility", c.body, withCookie(tok))
		if w.Code != c.code {
			t.Fatalf("%s: %d %s, want %d", c.body, w.Code, w.Body, c.code)
		}
		if c.code != http.StatusAccepted {
			if len(e.allQueued()) != before {
				t.Fatalf("%s: a refused request was queued", c.body)
			}
			continue
		}
		var res struct {
			RequestID string `json:"requestId"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil || res.RequestID == "" {
			t.Fatalf("%s: %s", c.body, w.Body)
		}
		found := false
		for _, q := range e.allQueued() {
			if q.RequestID == res.RequestID {
				found = true
				if q.Op != account.OpLinkVisibility || q.Consent != c.consent || q.Validate() != nil {
					t.Fatalf("%s: queued %+v, want consent %d", c.body, q, c.consent)
				}
			}
		}
		if !found {
			t.Fatalf("%s: request %s not queued", c.body, res.RequestID)
		}
	}
	consentOf := func() int {
		t.Helper()
		var acc AccountResponse
		w := e.req("GET", "/api/account", "", withCookie(tok))
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &acc) != nil || len(acc.Links) != 1 {
			t.Fatalf("account: %d %s", w.Code, w.Body)
		}
		if !strings.Contains(w.Body.String(), `"showPublicConsent":`) {
			t.Fatalf("no showPublicConsent in %s", w.Body)
		}
		return acc.Links[0].ShowPublicConsent
	}
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET show_public = 1, show_public_consent = 1 WHERE link_id = ?`, lnkID(1)); err != nil {
		t.Fatal(err)
	}
	if got := consentOf(); got != account.ConsentOwnerList {
		t.Fatalf("showPublicConsent %d, want %d", got, account.ConsentOwnerList)
	}
	// Test fixture only: the table as an ingestor older than #1114 left it.
	if _, err := e.srv.db.conn.Exec(`ALTER TABLE account_node_links DROP COLUMN show_public_consent`); err != nil {
		t.Fatal(err)
	}
	if got := consentOf(); got != account.ConsentNodeCount {
		t.Fatalf("without the column: showPublicConsent %d, want 0", got)
	}
}
