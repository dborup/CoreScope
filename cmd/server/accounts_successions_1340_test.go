package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1340 owner M1 — "my new node replaces my old one", the read-only server
// side: the add is queued only when the account holds an active verified
// link to both keys and neither is blacklisted, else one identical 404
// (owner decisions 1 and 2); removing names the record by id, 404 unless
// it is the account's own, never charged; GET /api/account lists the
// records and the candidates for the old key, naming a node hidden by its
// name only while the account holds a verified link to it and a
// blacklisted node never; nothing changes for anyone else (decision 3).

func sucKey(i int) string   { return fmt.Sprintf("5c%062x", 0x1340+i) }
func sucRowID(i int) string { return fmt.Sprintf("%032x", 0x5ec00+i) }

// successionFixture writes a record as the ingestor would (test fixture).
func (e *acc1018Env) successionFixture(id, aid, old, new string) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_node_successions
		(succession_id, account_id, old_pubkey, new_pubkey, old_link_id, new_link_id, created_at) VALUES (?, ?, ?, ?, 'l1', 'l2', ?)`,
		id, aid, old, new, e.now.UnixMilli()); err != nil {
		e.t.Fatal(err)
	}
}

func (e *acc1018Env) countOpSuc(op string) int {
	n := 0
	for _, c := range e.allQueued() {
		if c.Op == op {
			n++
		}
	}
	return n
}

func sucBody(old, new string) string { return `{"oldPubkey":"` + old + `","newPubkey":"` + new + `"}` }

func TestSuccession1340_AddQueuedForTwoVerifiedLinks(t *testing.T) {
	e, tok := linksEnv(t, nil)
	old, new := sucKey(1), sucKey(2)
	e.addNode(old, "Mast-Old", "repeater", true)
	e.addNode(new, "Mast-New", "repeater", true)
	e.linkFixture(lnkID(1), accAID, old, account.TierVerified, e.now)
	e.linkFixture(lnkID(2), accAID, new, account.TierVerified, e.now)
	body := sucBody(old, strings.ToUpper(new))
	if w := e.req("POST", "/api/account/successions", body); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
	if w := e.req("POST", "/api/account/successions", body, withCookie(tok), func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site: %d", w.Code)
	}
	w := e.req("POST", "/api/account/successions", body, withCookie(tok))
	if w.Code != http.StatusAccepted {
		t.Fatalf("add: %d %s", w.Code, w.Body)
	}
	var got AccountAcceptedResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.RequestID == "" {
		t.Fatalf("body %s", w.Body)
	}
	c := e.lastQueued(account.OpSuccessionAdd)
	if c.OldPubKey != old || c.PubKey != new || c.AccountID != accAID || c.Gen != 1 || c.RequestID != got.RequestID {
		t.Fatalf("queued %+v", c)
	}
	for name, b := range map[string]string{
		"the same node twice": sucBody(old, old),
		"a bad key":           sucBody("zz", new),
		"no new key":          `{"oldPubkey":"` + old + `"}`,
		"an unknown field":    `{"oldPubkey":"` + old + `","newPubkey":"` + new + `","showPublic":true}`,
	} {
		if w := e.req("POST", "/api/account/successions", b, withCookie(tok)); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	if n := e.countOpSuc(account.OpSuccessionAdd); n != 1 {
		t.Fatalf("%d adds queued", n)
	}
}

// A node of another account, one linked only self-reported, one known but
// not linked, an unknown key and a key on either blacklist (even with a
// verified link) get one identical 404 on either side, and nothing is
// queued. A node hidden by its name with a verified link is allowed.
func TestSuccession1340_OneIdentical404(t *testing.T) {
	e, tok := linksEnv(t, nil)
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	mine, theirs, selfRep, unlinked, unknown, black, obsBlack, hidden := sucKey(1), sucKey(2), sucKey(3), sucKey(4), sucKey(5), sucKey(6), sucKey(7), sucKey(8)
	for _, pk := range []string{mine, theirs, selfRep, unlinked, black, obsBlack} {
		e.addNode(pk, "Node "+pk[60:], "repeater", true)
	}
	e.addNode(hidden, "🚫 Mast-Old", "repeater", true)
	e.linkFixture(lnkID(1), accAID, mine, account.TierVerified, e.now)
	e.linkFixture(lnkID(2), accOtherAID, theirs, account.TierVerified, e.now)
	e.linkFixture(lnkID(3), accAID, selfRep, account.TierSelfReported, e.now)
	e.linkFixture(lnkID(4), accAID, black, account.TierVerified, e.now)
	e.linkFixture(lnkID(5), accAID, obsBlack, account.TierVerified, e.now)
	e.linkFixture(lnkID(6), accAID, hidden, account.TierVerified, e.now)
	e.srv.cfg.SetNodeBlacklist([]string{black})
	e.srv.cfg.ObserverBlacklist = []string{obsBlack}
	e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	var first string
	for _, bad := range []string{theirs, selfRep, unlinked, unknown, black, obsBlack} {
		for side, body := range []string{sucBody(bad, mine), sucBody(mine, bad)} {
			w := e.req("POST", "/api/account/successions", body, withCookie(tok))
			if w.Code != http.StatusNotFound {
				t.Fatalf("%s… side %d: %d", bad[60:], side, w.Code)
			}
			if first == "" {
				first = w.Body.String()
			} else if w.Body.String() != first {
				t.Fatalf("%s… side %d: body %q differs from %q", bad[60:], side, w.Body, first)
			}
		}
	}
	if n := e.countOpSuc(account.OpSuccessionAdd); n != 0 {
		t.Fatalf("%d adds queued", n)
	}
	if w := e.req("POST", "/api/account/successions", sucBody(hidden, mine), withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("a hidden old node of the account's own: %d %s", w.Code, w.Body)
	}
}

// Removing names the record by its id: the account's own is queued, another
// account's and an unknown id get the same 404. It is never charged: with
// the write window spent, a remove still goes through, and two removes of
// different records are two commands.
func TestSuccession1340_RemoveOwnUncharged(t *testing.T) {
	e, tok := linksEnv(t, func(c *account.Config) { c.WritesPerHourPerAcct = 1 })
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	a, b, c, d := sucKey(1), sucKey(2), sucKey(3), sucKey(4)
	for _, pk := range []string{a, b, c, d} {
		e.addNode(pk, "N", "repeater", true)
		e.linkFixture(lnkID(len(pk)+int(pk[63])), accAID, pk, account.TierVerified, e.now)
	}
	e.successionFixture(sucRowID(1), accAID, a, b)
	e.successionFixture(sucRowID(2), accAID, c, d)
	e.successionFixture(sucRowID(3), accOtherAID, a, b)
	// Spend the window.
	if w := e.req("POST", "/api/account/my-nodes", `{"op":"remove","pubkey":"`+a+`"}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("spend: %d %s", w.Code, w.Body)
	}
	if w := e.req("POST", "/api/account/successions", sucBody(b, c), withCookie(tok)); w.Code != http.StatusTooManyRequests {
		t.Fatalf("an add past the window: %d", w.Code)
	}
	var notFound string
	for _, id := range []string{sucRowID(3), sucRowID(9)} {
		w := e.req("DELETE", "/api/account/successions/"+id, "", withCookie(tok))
		if w.Code != http.StatusNotFound {
			t.Fatalf("remove %s: %d", id, w.Code)
		}
		if notFound == "" {
			notFound = w.Body.String()
		} else if w.Body.String() != notFound {
			t.Fatalf("404 bodies differ: %q %q", notFound, w.Body)
		}
	}
	if w := e.req("DELETE", "/api/account/successions/not-an-id", "", withCookie(tok)); w.Code != http.StatusBadRequest {
		t.Fatalf("bad id: %d", w.Code)
	}
	for _, id := range []string{sucRowID(1), sucRowID(2)} {
		if w := e.req("DELETE", "/api/account/successions/"+id, "", withCookie(tok)); w.Code != http.StatusAccepted {
			t.Fatalf("remove own %s past the window: %d %s", id, w.Code, w.Body)
		}
	}
	got := map[string]bool{}
	for _, q := range e.allQueued() {
		if q.Op == account.OpSuccessionRemove {
			got[q.SuccessionID] = true
		}
	}
	if len(got) != 2 || !got[sucRowID(1)] || !got[sucRowID(2)] {
		t.Fatalf("queued removes %v", got)
	}
}

func readAccount1340(t *testing.T, e *acc1018Env, tok string) (AccountResponse, string) {
	t.Helper()
	w := e.req("GET", "/api/account", "", withCookie(tok))
	if w.Code != http.StatusOK {
		t.Fatalf("account: %d %s", w.Code, w.Body)
	}
	var resp AccountResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	return resp, w.Body.String()
}

// The account's records and candidates, under owner decision 2.
func TestSuccession1340_AccountListsRecordsAndCandidates(t *testing.T) {
	e, tok := linksEnv(t, nil)
	visOld, visNew, hidOld, hidNew, leftOld, leftNew, blackOld, blackNew, goneOld, goneNew, inactOld, inactNew, selfRep :=
		sucKey(1), sucKey(2), sucKey(3), sucKey(4), sucKey(5), sucKey(6), sucKey(7), sucKey(8), sucKey(9), sucKey(10), sucKey(11), sucKey(12), sucKey(13)
	e.addNode(visOld, "Mast-Old", "repeater", true)
	e.addNode(visNew, "Mast-New", "repeater", true)
	e.addNode(hidOld, "🚫 Hill-Old", "repeater", true)
	e.addNode(hidNew, "Hill-New", "room", true)
	e.addNode(leftOld, "🚫 Ridge-Left", "repeater", true)
	e.addNode(leftNew, "Ridge-New", "repeater", true)
	e.addNode(blackOld, "Black-Old", "repeater", true)
	e.addNode(blackNew, "Black-New", "repeater", true)
	e.addNode(goneNew, "Gone-New", "repeater", true)
	e.addNode(inactNew, "Inact-New", "repeater", true)
	e.addNode(selfRep, "Self-Rep", "repeater", true)
	// Test fixture: production schemas always have inactive_nodes (the
	// ingestor's MoveStaleNodes fills it).
	if _, err := e.srv.db.conn.Exec(`CREATE TABLE IF NOT EXISTS inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT,
		lat REAL, lon REAL, last_seen TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err := e.srv.db.conn.Exec(`INSERT INTO inactive_nodes (public_key, name, role, last_seen) VALUES (?, 'Inact-Old', 'repeater', '2026-12-01T10:00:00Z')`, inactOld); err != nil {
		t.Fatal(err)
	}
	for i, pk := range []string{visOld, visNew, hidOld, hidNew, leftNew, blackOld, blackNew, goneOld, goneNew, inactOld, inactNew} {
		e.linkFixture(lnkID(i+1), accAID, pk, account.TierVerified, e.now)
	}
	e.linkFixture(lnkID(20), accAID, selfRep, account.TierSelfReported, e.now)
	// leftOld: linked once, then left.
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, ended_at, ended_by)
		VALUES (?, ?, ?, 'verified', 'manual', 'left', 'ab', 1, 2, 'owner')`, lnkID(30), accAID, leftOld); err != nil {
		t.Fatal(err)
	}
	e.srv.cfg.SetNodeBlacklist([]string{blackOld})
	e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	pairs := [][2]string{{visOld, visNew}, {hidOld, hidNew}, {leftOld, leftNew}, {blackOld, blackNew}, {goneOld, goneNew}, {inactOld, inactNew}}
	for i, p := range pairs {
		e.successionFixture(sucRowID(i+1), accAID, p[0], p[1])
		e.now = e.now.Add(time.Second)
	}
	// Another account's record never reaches this one.
	e.successionFixture(sucRowID(9), accOtherAID, visNew, sucKey(40))
	resp, raw := readAccount1340(t, e, tok)
	if resp.Limits.MaxSuccessions != account.DefaultMaxSuccessions {
		t.Errorf("limit %d", resp.Limits.MaxSuccessions)
	}
	if len(resp.Successions) != len(pairs) {
		t.Fatalf("%d records: %s", len(resp.Successions), raw)
	}
	byID := map[string]AccountSuccession{}
	for _, s := range resp.Successions {
		byID[s.ID] = s
	}
	check := func(i int, side string, n AccountSuccessionNode, pk, name string, hidden, gone bool) {
		t.Helper()
		if n.PubKey != pk || n.Name != name || n.Hidden != hidden || n.Gone != gone {
			t.Errorf("record %d %s: %+v, want %s… %q hidden=%v gone=%v", i, side, n, pk[:min(len(pk), 6)], name, hidden, gone)
		}
	}
	s := byID[sucRowID(1)]
	check(1, "old", s.Old, visOld, "Mast-Old", false, false)
	check(1, "new", s.New, visNew, "Mast-New", false, false)
	if s.Old.Role != "repeater" || s.Old.LastSeen == "" {
		t.Errorf("record 1 old: %+v", s.Old)
	}
	s = byID[sucRowID(2)]
	check(2, "old", s.Old, hidOld, "🚫 Hill-Old", true, false) // hidden, verified: only this account sees it
	check(2, "new", s.New, hidNew, "Hill-New", false, false)
	s = byID[sucRowID(3)]
	check(3, "old", s.Old, "", "", false, false) // hidden, link left: "an earlier node"
	check(3, "new", s.New, leftNew, "Ridge-New", false, false)
	s = byID[sucRowID(4)]
	check(4, "old", s.Old, "", "", false, false) // blacklisted: never
	s = byID[sucRowID(5)]
	check(5, "old", s.Old, goneOld, "", false, true) // no longer stored
	s = byID[sucRowID(6)]
	check(6, "old", s.Old, inactOld, "Inact-Old", false, false)
	if s.Old.LastSeen != "2026-12-01T10:00:00Z" {
		t.Errorf("inactive last seen %q", s.Old.LastSeen)
	}
	// (The self-reported link is in links, as before #1340; it is only
	// never a candidate, checked below.)
	for _, leak := range []string{blackOld, "Black-Old", leftOld, "Ridge-Left", sucKey(40)} {
		if strings.Contains(raw, leak) {
			t.Errorf("the account answer carries %q", leak)
		}
	}
	// Candidates: every verified, unblacklisted link, hidden ones flagged.
	cand := map[string]AccountSuccessionNode{}
	for _, c := range resp.SuccessionCandidates {
		cand[c.PubKey] = c
	}
	for _, pk := range []string{visOld, visNew, hidOld, hidNew, leftNew, blackNew, goneOld, goneNew, inactOld, inactNew} {
		if _, ok := cand[pk]; !ok {
			t.Errorf("candidate %s… missing", pk[58:])
		}
	}
	if _, ok := cand[selfRep]; ok || len(cand) != 10 {
		t.Errorf("%d candidates", len(cand))
	}
	if !cand[hidOld].Hidden || cand[hidOld].Name != "🚫 Hill-Old" || cand[visOld].Hidden {
		t.Errorf("hidden flags: %+v %+v", cand[hidOld], cand[visOld])
	}
}

// An account without any record or link answers empty lists, never null.
func TestSuccession1340_EmptyListsAreArrays(t *testing.T) {
	e, tok := linksEnv(t, nil)
	_, raw := readAccount1340(t, e, tok)
	if !strings.Contains(raw, `"successions":[]`) || !strings.Contains(raw, `"successionCandidates":[]`) {
		t.Fatalf("empty lists: %s", raw)
	}
}

// A database from an ingestor before #1340 has no table: the account still
// reads (no records), and a remove is a 404, not a failure.
func TestSuccession1340_OlderDatabase(t *testing.T) {
	e, tok := linksEnv(t, nil)
	if _, err := e.srv.db.conn.Exec(`DROP TABLE account_node_successions`); err != nil {
		t.Fatal(err)
	}
	resp, raw := readAccount1340(t, e, tok)
	if resp.Successions == nil || len(resp.Successions) != 0 {
		t.Fatalf("records on an older database: %s", raw)
	}
	if w := e.req("DELETE", "/api/account/successions/"+sucRowID(1), "", withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("remove on an older database: %d %s", w.Code, w.Body)
	}
}

// Nothing is public in M1 (owner decision 3): every anonymous answer about
// the old and the new node is byte-identical with and without a record, and
// the old node's page stays a 404 for its owner too.
func TestSuccession1340_AnonymousAnswersUnchanged(t *testing.T) {
	old, new, hidden := sucKey(1), sucKey(2), sucKey(3)
	build := func(withRecord bool) (*acc1018Env, string) {
		e, tok := linksEnv(t, nil)
		// The two servers are seeded one after the other with times from the
		// clock: drop the seeded nodes and pin the account's own, or the
		// lists differ whenever a second passes between them.
		for _, q := range []string{
			`DELETE FROM nodes WHERE public_key IN ('aabbccdd11223344', 'eeff00112233aabb', '1122334455667788')`,
			`UPDATE nodes SET last_seen = '2026-12-30T10:00:00Z', first_seen = '2026-11-01T10:00:00Z'`,
		} {
			if _, err := e.srv.db.conn.Exec(q); err != nil {
				t.Fatal(err)
			}
		}
		for _, n := range []struct{ pk, name string }{{old, "Mast-Old"}, {new, "Mast-New"}, {hidden, "🚫 Hill-Old"}} {
			if _, err := e.srv.db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
				VALUES (?, ?, 'repeater', 56.1, 10.2, '2026-12-30T10:00:00Z', '2026-11-01T10:00:00Z', 3)`, n.pk, n.name); err != nil {
				t.Fatal(err)
			}
		}
		for i, pk := range []string{old, new, hidden} {
			e.linkFixture(lnkID(i+1), accAID, pk, account.TierVerified, e.now)
		}
		e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
		if withRecord {
			e.successionFixture(sucRowID(1), accAID, old, new)
			e.successionFixture(sucRowID(2), accAID, hidden, old)
		}
		return e, tok
	}
	without, tokWithout := build(false)
	with, tokWith := build(true)
	for _, path := range []string{
		"/api/nodes/" + old, "/api/nodes/" + new, "/api/nodes/" + hidden,
		"/api/nodes/" + old + "/owners", "/api/nodes/" + new + "/owners", "/api/nodes/" + hidden + "/owners",
		"/api/nodes?limit=50", "/api/nodes/search?q=Mast",
	} {
		a, b := without.req("GET", path, ""), with.req("GET", path, "")
		if (path == "/api/nodes/"+old || path == "/api/nodes/"+new) && (a.Code != http.StatusOK || !strings.Contains(a.Body.String(), "Mast-")) {
			t.Errorf("%s: %d, the comparison would be empty", path, a.Code)
		}
		if a.Code != b.Code || a.Body.String() != b.Body.String() {
			t.Errorf("%s differs: %d %q / %d %q", path, a.Code, a.Body, b.Code, b.Body)
		}
	}
	a := without.req("GET", "/api/nodes/"+hidden, "", withCookie(tokWithout))
	b := with.req("GET", "/api/nodes/"+hidden, "", withCookie(tokWith))
	if a.Code != http.StatusNotFound || b.Code != a.Code || a.Body.String() != b.Body.String() {
		t.Errorf("the owner's view of the hidden old node: %d %q / %d %q", a.Code, a.Body, b.Code, b.Body)
	}
}

// Review F4 (PR#2008): a node hidden only by the name its observer carries
// counts as hidden as well. While the account holds a verified link to it,
// it is named and marked hidden. After the account left it, the side is
// empty, with no key and no name.
func TestSuccession1340_HiddenByObserverName(t *testing.T) {
	e, tok := linksEnv(t, nil)
	verifiedOld, leftOld, newA, newB := sucKey(1), sucKey(2), sucKey(3), sucKey(4)
	for _, n := range []struct{ pk, name string }{{verifiedOld, "Plain-Verified"}, {leftOld, "Plain-Left"}, {newA, "New-A"}, {newB, "New-B"}} {
		e.addNode(n.pk, n.name, "repeater", true)
	}
	for _, pk := range []string{verifiedOld, leftOld} {
		if _, err := e.srv.db.conn.Exec(`INSERT INTO observers (id, name) VALUES (?, '🚫 Observer')`, strings.ToUpper(pk)); err != nil {
			t.Fatal(err)
		}
	}
	for i, pk := range []string{verifiedOld, newA, newB} {
		e.linkFixture(lnkID(i+1), accAID, pk, account.TierVerified, e.now)
	}
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, ended_at, ended_by)
		VALUES (?, ?, ?, 'verified', 'manual', 'left', 'ab', 1, 2, 'owner')`, lnkID(30), accAID, leftOld); err != nil {
		t.Fatal(err)
	}
	e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	e.successionFixture(sucRowID(1), accAID, verifiedOld, newA)
	e.successionFixture(sucRowID(2), accAID, leftOld, newB)
	resp, raw := readAccount1340(t, e, tok)
	byID := map[string]AccountSuccession{}
	for _, s := range resp.Successions {
		byID[s.ID] = s
	}
	if o := byID[sucRowID(1)].Old; o.PubKey != verifiedOld || o.Name != "Plain-Verified" || !o.Hidden {
		t.Errorf("verified, hidden by its observer's name: %+v", o)
	}
	if o := byID[sucRowID(2)].Old; o != (AccountSuccessionNode{}) {
		t.Errorf("left, hidden by its observer's name: %+v, want an empty side", o)
	}
	for _, leak := range []string{leftOld, "Plain-Left"} {
		if strings.Contains(raw, leak) {
			t.Errorf("the account answer carries %q", leak)
		}
	}
}

// Review F5 (PR#2008): a hidden node that the account left and that no
// table holds any more has lost its hidden name. The account's own My nodes
// list may still hold that name (name_hint). When it is hidden, the side is
// "an earlier node", with no key. When the account's data holds no hidden
// name, it cannot be known, and the key is still shown as no longer stored.
func TestSuccession1340_GoneHiddenByOwnNameHint(t *testing.T) {
	e, tok := linksEnv(t, nil)
	hintHidden, hintPlain, noHint, newA, newB, newC := sucKey(1), sucKey(2), sucKey(3), sucKey(4), sucKey(5), sucKey(6)
	for i, pk := range []string{newA, newB, newC} {
		e.addNode(pk, "New-"+string(rune('A'+i)), "repeater", true)
		e.linkFixture(lnkID(i+1), accAID, pk, account.TierVerified, e.now)
	}
	for i, pk := range []string{hintHidden, hintPlain, noHint} {
		if _, err := e.srv.db.conn.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, ended_at, ended_by)
			VALUES (?, ?, ?, 'verified', 'manual', 'left', 'ab', 1, 2, 'owner')`, lnkID(30+i), accAID, pk); err != nil {
			t.Fatal(err)
		}
	}
	for pk, hint := range map[string]string{hintHidden: "🚫 Mast-Old", hintPlain: "Mast-Plain"} {
		if _, err := e.srv.db.conn.Exec(`INSERT INTO account_my_nodes (account_id, pubkey, name_hint, added_at) VALUES (?, ?, ?, 1)`, accAID, pk, hint); err != nil {
			t.Fatal(err)
		}
	}
	// Another account's hidden hint for the same key says nothing about this account's.
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_my_nodes (account_id, pubkey, name_hint, added_at) VALUES (?, ?, '🚫 Theirs', 1)`, accOtherAID, noHint); err != nil {
		t.Fatal(err)
	}
	e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	e.successionFixture(sucRowID(1), accAID, hintHidden, newA)
	e.successionFixture(sucRowID(2), accAID, hintPlain, newB)
	e.successionFixture(sucRowID(3), accAID, noHint, newC)
	resp, raw := readAccount1340(t, e, tok)
	byID := map[string]AccountSuccession{}
	for _, s := range resp.Successions {
		byID[s.ID] = s
	}
	if o := byID[sucRowID(1)].Old; o != (AccountSuccessionNode{}) {
		t.Errorf("gone, left, the account's own hint hidden: %+v, want an empty side", o)
	}
	if strings.Contains(raw, hintHidden) {
		t.Errorf("the account answer carries the hidden key")
	}
	for i, pk := range map[int]string{2: hintPlain, 3: noHint} {
		if o := byID[sucRowID(i)].Old; o.PubKey != pk || !o.Gone || o.Hidden || o.Name != "" {
			t.Errorf("record %d, gone without a hidden hint of the account's own: %+v", i, o)
		}
	}
}
