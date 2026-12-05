package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

// #1127 M1 — the owner badge: ownerTier / ownerSince on the node detail and
// the bulk node list, ownerName on the detail. Tiers, ended links, hidden
// identities, accounts off, the owner-list consent, and one query for the
// whole list.

func (e *acc1018Env) nodeDetail1127(pk string) jsonObject {
	e.t.Helper()
	w := e.req("GET", "/api/nodes/"+pk, "")
	var got struct {
		Node jsonObject `json:"node"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		e.t.Fatalf("detail %s: %d %s", pk[:4], w.Code, w.Body)
	}
	return got.Node
}

func (e *acc1018Env) nodeList1127() map[string]jsonObject {
	e.t.Helper()
	w := e.req("GET", "/api/nodes?limit=500", "")
	var got struct {
		Nodes []jsonObject `json:"nodes"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		e.t.Fatalf("list: %d %s", w.Code, w.Body)
	}
	out := map[string]jsonObject{}
	for _, n := range got.Nodes {
		pk, _ := n["public_key"].(string)
		out[pk] = n
	}
	return out
}

func (e *acc1018Env) refresh1127() { e.now = e.now.Add(ownerHeightsTTL + time.Second) }

func badgeOf(n jsonObject) (tier, since string) {
	tier, _ = n[nodeFieldOwnerTier].(string)
	since, _ = n[nodeFieldOwnerSince].(string)
	return
}

func TestOwnerBadge1127_Tiers(t *testing.T) {
	e, _ := linksEnv(t, nil)
	e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	ver, self, mixed, none := pk789("1"), pk789("2"), pk789("3"), pk789("4")
	for _, pk := range []string{ver, self, mixed, none} {
		e.addNode(pk, "Node "+pk[:1], "repeater", true)
	}
	t0 := e.now.Add(-72 * time.Hour)
	e.linkFixture(lnkID(1), accAID, ver, account.TierVerified, t0)
	e.linkFixture(lnkID(2), accAID, self, account.TierSelfReported, t0)
	// A self-reported link older than the verified one: the tier is verified
	// and the date the verified link's.
	e.linkFixture(lnkID(3), accAID, mixed, account.TierSelfReported, t0)
	e.linkFixture(lnkID(4), accOtherAID, mixed, account.TierVerified, t0.Add(24*time.Hour))

	want := map[string][2]string{
		ver:   {account.TierVerified, t0.UTC().Format(time.RFC3339)},
		self:  {account.TierSelfReported, t0.UTC().Format(time.RFC3339)},
		mixed: {account.TierVerified, t0.Add(24 * time.Hour).UTC().Format(time.RFC3339)},
		none:  {"", ""},
	}
	list := e.nodeList1127()
	for pk, w := range want {
		for where, n := range map[string]jsonObject{"detail": e.nodeDetail1127(pk), "list": list[pk]} {
			if n == nil {
				t.Fatalf("%s: node %s missing", where, pk[:4])
			}
			tier, since := badgeOf(n)
			if tier != w[0] || since != w[1] {
				t.Errorf("%s %s: tier %q since %q, want %q %q", where, pk[:4], tier, since, w[0], w[1])
			}
			if _, has := n[nodeFieldOwnerTier]; has != (w[0] != "") {
				t.Errorf("%s %s: ownerTier present=%v", where, pk[:4], has)
			}
		}
	}
	// A self-reported node never reads as verified, in either answer.
	if tier, _ := badgeOf(list[self]); tier == account.TierVerified {
		t.Fatal("a self-reported link shown as verified")
	}
}

func TestOwnerBadge1127_EndedLinksDoNotCount(t *testing.T) {
	e, _ := linksEnv(t, nil)
	pk := pk789("1")
	e.addNode(pk, "Hilltop", "repeater", true)
	e.linkFixture(lnkID(1), accAID, pk, account.TierVerified, e.now)
	if tier, _ := badgeOf(e.nodeDetail1127(pk)); tier != account.TierVerified {
		t.Fatalf("active: %q", tier)
	}
	for _, status := range []string{account.LinkLeft, account.LinkRemoved, account.LinkEvicted, account.LinkUpgraded} {
		mustExec(t, e.srv.db, `UPDATE account_node_links SET status = ?, ended_at = ? WHERE link_id = ?`, status, e.now.UnixMilli(), lnkID(1))
		e.refresh1127()
		if n := e.nodeDetail1127(pk); n[nodeFieldOwnerTier] != nil || n[nodeFieldOwnerSince] != nil {
			t.Fatalf("%s link: %v %v", status, n[nodeFieldOwnerTier], n[nodeFieldOwnerSince])
		}
		if n := e.nodeList1127()[pk]; n[nodeFieldOwnerTier] != nil {
			t.Fatalf("%s link in the list: %v", status, n[nodeFieldOwnerTier])
		}
	}
}

// A hidden identity never exposes its tier: an observer of the same key
// under a hidden name (#1023) leaves the node listed, without the badge;
// the observer blacklist does the same.
func TestOwnerBadge1127_HiddenNodesNeverExposeIt(t *testing.T) {
	e, _ := linksEnv(t, nil)
	pk, other := pk789("1"), pk789("2")
	e.addNode(pk, "Hilltop", "repeater", true)
	e.addNode(other, "Valley", "repeater", true)
	e.linkFixture(lnkID(1), accAID, pk, account.TierVerified, e.now)
	e.linkFixture(lnkID(2), accAID, other, account.TierSelfReported, e.now)
	mustExec(t, e.srv.db, `INSERT INTO observers (id, name) VALUES (?, ?)`, pk, "🚫 Hidden obs")
	e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	e.refresh1127()
	if n := e.nodeDetail1127(pk); n[nodeFieldOwnerTier] != nil || n[nodeFieldOwnerSince] != nil {
		t.Fatalf("hidden identity detail: %v", n[nodeFieldOwnerTier])
	}
	list := e.nodeList1127()
	if n := list[pk]; n == nil || n[nodeFieldOwnerTier] != nil {
		t.Fatalf("hidden identity in the list: %v", n)
	}
	if tier, _ := badgeOf(list[other]); tier != account.TierSelfReported {
		t.Fatalf("a visible node lost its badge: %q", tier)
	}
	e.srv.cfg.ObserverBlacklist = []string{other}
	if n := e.nodeDetail1127(other); n[nodeFieldOwnerTier] != nil {
		t.Fatalf("observer-blacklisted key: %v", n[nodeFieldOwnerTier])
	}
	if n := e.nodeList1127()[other]; n != nil && n[nodeFieldOwnerTier] != nil {
		t.Fatalf("observer-blacklisted key in the list: %v", n[nodeFieldOwnerTier])
	}
}

func TestOwnerBadge1127_AccountsOff(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, nil)
	seedAccount1129(e.t, e.srv.db.conn, accAID, pk789("a"), nil, 1)
	pk := pk789("1")
	e.addNode(pk, "Hilltop", "repeater", true)
	e.linkFixture(lnkID(1), accAID, pk, account.TierVerified, e.now)
	if n := e.nodeDetail1127(pk); n[nodeFieldOwnerTier] != nil {
		t.Fatalf("accounts off: %v", n[nodeFieldOwnerTier])
	}
	if n := e.nodeList1127()[pk]; n[nodeFieldOwnerTier] != nil {
		t.Fatalf("accounts off, list: %v", n[nodeFieldOwnerTier])
	}
}

// The owner name: only from the served station claim's public contact, only
// when its author's link on the node is opted in under the owner-list
// label; never on the list.
func TestOwnerBadge1127_OwnerNameNeedsOwnerListConsent(t *testing.T) {
	e, _ := stationEnv(t, nil, detailsOn(nil))
	pk := pk789("1")
	e.addPlacedNode(pk, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, pk, account.TierVerified, e.now)
	insertClaimRow898(t, e.srv.db.conn, e.now, claimRow898{id: "b000000000001127", pk: pk, status: antennaclaim.StatusApproved,
		detailsOp: "set", dIn: true, contactPublic: "Alice <b>", contactAdmin: "ZZADMIN", lat: 55.6761, lon: 12.5683,
		reviewedAt: e.now.UnixMilli(), provenAt: e.now.UnixMilli()})
	mustExec(t, e.srv.db, `UPDATE node_antenna_claims SET via = 'link', account_id = ?, link_id = ? WHERE request_id = ?`, accAID, lnkID(1), "b000000000001127")
	e.srv.antennaClaims().invalidateOwners()
	name := func() interface{} { e.refresh1127(); return e.nodeDetail1127(pk)[nodeFieldOwnerName] }
	if v := name(); v != nil {
		t.Fatalf("no opt-in: %v", v)
	}
	mustExec(t, e.srv.db, `UPDATE account_node_links SET show_public = 1, show_public_consent = ? WHERE link_id = ?`, account.ConsentNodeCount, lnkID(1))
	if v := name(); v != nil {
		t.Fatalf("an opt-in under the old count label: %v", v)
	}
	mustExec(t, e.srv.db, `UPDATE account_node_links SET show_public_consent = ? WHERE link_id = ?`, account.ConsentOwnerList, lnkID(1))
	if v := name(); v != "Alice <b>" {
		t.Fatalf("owner-list opt-in: %v", v)
	}
	if n := e.nodeList1127()[pk]; n[nodeFieldOwnerName] != nil {
		t.Fatalf("the list carries the name: %v", n[nodeFieldOwnerName])
	}
	// A claim another account saved never names this owner.
	mustExec(t, e.srv.db, `UPDATE node_antenna_claims SET account_id = ? WHERE request_id = ?`, accOtherAID, "b000000000001127")
	e.srv.antennaClaims().invalidateOwners()
	if v := name(); v != nil {
		t.Fatalf("another account's claim: %v", v)
	}
}

// One query for the whole list: the bulk path reads the snapshot once (one
// indexed SELECT on the account DB), whatever the page size, and a second
// list within the TTL reads nothing.
func TestOwnerBadge1127_BulkListIsOneQuery(t *testing.T) {
	e, _ := linksEnv(t, nil)
	registerCountingDriver()
	name := fmt.Sprintf("badge1127_%d", atomic.AddInt64(&countingDBNameCounter, 1))
	cdb, err := sql.Open("sqlite-counting-ping-score-bulk", "file:"+name+"?mode=memory&cache=shared")
	if err != nil {
		t.Fatal(err)
	}
	cdb.SetMaxOpenConns(1)
	t.Cleanup(func() { cdb.Close() })
	if err := dbschema.EnsureAccounts(cdb); err != nil {
		t.Fatal(err)
	}
	if _, err := cdb.Exec(`CREATE TABLE nodes (public_key TEXT PRIMARY KEY, name TEXT)`); err != nil {
		t.Fatal(err)
	}
	const n = 40
	for i := 0; i < n; i++ {
		pk := fmt.Sprintf("%064x", 0x1127000+i)
		e.addNode(pk, fmt.Sprintf("Badge %02d", i), "repeater", true)
		tier, method, hash := account.TierVerified, "manual", interface{}("ab12cd34ef567890")
		if i%2 == 1 {
			tier, method, hash = account.TierSelfReported, "admin_login", nil
		}
		if _, err := cdb.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
			VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`, lnkID(100+i), accAID, pk, tier, method, hash, e.now.UnixMilli()); err != nil {
			t.Fatal(err)
		}
	}
	e.svc.db = cdb
	linkQueries := func() int {
		c := 0
		for _, q := range bulkTestQueryLog() {
			if strings.Contains(q.sql, "account_node_links") {
				c++
			}
		}
		return c
	}
	resetBulkTestQueryLog()
	list := e.nodeList1127()
	badged := 0
	for _, node := range list {
		if node[nodeFieldOwnerTier] != nil {
			badged++
		}
	}
	if badged != n {
		t.Fatalf("badged %d nodes, want %d", badged, n)
	}
	if got := linkQueries(); got != 1 {
		t.Fatalf("the list ran %d link queries, want 1", got)
	}
	resetBulkTestQueryLog()
	e.nodeList1127()
	if got := linkQueries(); got != 0 {
		t.Fatalf("a second list within the TTL ran %d link queries, want 0", got)
	}
}

// The query readOwnerBadges runs (ownerBadgesSQL, with the column queryLinks
// substitutes) uses the partial index over active links.
func TestOwnerBadge1127_QueryUsesActiveLinksIndex(t *testing.T) {
	e, _ := linksEnv(t, nil)
	rows, err := e.srv.db.conn.Query(`EXPLAIN QUERY PLAN `+withLinkConsentCol(ownerBadgesSQL), maxOwnerHeights, account.ConsentOwnerList)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	plan := ""
	for rows.Next() {
		var id, parent, notused int
		var detail string
		rows.Scan(&id, &parent, &notused, &detail)
		plan += detail + "\n"
	}
	if !strings.Contains(plan, "idx_links_node_active") {
		t.Fatalf("plan does not use idx_links_node_active:\n%s", plan)
	}
}

// Owner decision 2026-12-05 on the #1166 review: the badge names only a
// listed owner whose own link has the tier the badge shows.
func TestOwnerBadge1127_OwnerNameOnlyAtTheShownTier(t *testing.T) {
	const claimID = "b000000000011272"
	cases := []struct {
		name string
		// links: account -> tier, listed
		authorTier   string // the claim author's (accOtherAID's) link tier
		authorListed bool
		otherTier    string // accAID's link tier ("" = none)
		otherListed  bool
		wantTier     string
		wantName     bool
	}{
		{"verified not listed + self-reported listed author: verified, no name", account.TierSelfReported, true, account.TierVerified, false, account.TierVerified, false},
		{"verified listed author: verified, named", account.TierVerified, true, "", false, account.TierVerified, true},
		{"verified listed author beside a self-reported owner: named", account.TierVerified, true, account.TierSelfReported, true, account.TierVerified, true},
		{"self-reported listed author alone: self-reported, named", account.TierSelfReported, true, "", false, account.TierSelfReported, true},
		{"self-reported listed author, a listed verified co-owner: verified, no name", account.TierSelfReported, true, account.TierVerified, true, account.TierVerified, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e, _ := stationEnv(t, nil, detailsOn(nil))
			e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
			pk := pk789("1")
			e.addPlacedNode(pk, "Hilltop", true)
			listed := func(id string, on bool) {
				if on {
					mustExec(t, e.srv.db, `UPDATE account_node_links SET show_public = 1, show_public_consent = ? WHERE link_id = ?`, account.ConsentOwnerList, id)
				}
			}
			e.linkFixture(lnkID(1), accOtherAID, pk, c.authorTier, e.now)
			listed(lnkID(1), c.authorListed)
			if c.otherTier != "" {
				e.linkFixture(lnkID(2), accAID, pk, c.otherTier, e.now)
				listed(lnkID(2), c.otherListed)
			}
			insertClaimRow898(t, e.srv.db.conn, e.now, claimRow898{id: claimID, pk: pk, status: antennaclaim.StatusApproved,
				detailsOp: "set", dIn: true, contactPublic: "Bea", contactAdmin: "ZZADMIN", lat: 55.6761, lon: 12.5683,
				reviewedAt: e.now.UnixMilli(), provenAt: e.now.UnixMilli()})
			mustExec(t, e.srv.db, `UPDATE node_antenna_claims SET via = 'link', account_id = ?, link_id = ? WHERE request_id = ?`, accOtherAID, lnkID(1), claimID)
			e.srv.antennaClaims().invalidateOwners()
			e.refresh1127()
			n := e.nodeDetail1127(pk)
			if tier, _ := badgeOf(n); tier != c.wantTier {
				t.Fatalf("tier %q, want %q", tier, c.wantTier)
			}
			if got := n[nodeFieldOwnerName]; (got == "Bea") != c.wantName || (!c.wantName && got != nil) {
				t.Fatalf("ownerName %v, want named=%v", got, c.wantName)
			}
		})
	}
}
