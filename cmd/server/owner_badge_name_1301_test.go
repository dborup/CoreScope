package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

// #1301 — the owner badge's "Owned by" is the display name of the account
// behind the badge's link when that account opted in to show it (#1186,
// accounts.show_name_public) and the name is not empty; the station
// claim's public contact is then a separate field (ownerContact). Without
// the opt-in the answer is unchanged: ownerName is the contact.

const claim1301 = "b000000000001301"

// badgeNameEnv1301 is one placed node with a verified link of accAID opted
// in to the public owner list, and approved station details saved through
// that link with contact as the public contact.
func badgeNameEnv1301(t *testing.T, contact string) (*acc1018Env, string) {
	t.Helper()
	e, pk, _ := badgeNameEnvTok1301(t, contact)
	return e, pk
}

// badgeNameEnvTok1301 is badgeNameEnv1301 with accAID's session cookie.
func badgeNameEnvTok1301(t *testing.T, contact string) (*acc1018Env, string, string) {
	t.Helper()
	e, tok := stationEnv(t, nil, detailsOn(nil))
	pk := pk789("1")
	e.addPlacedNode(pk, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, pk, account.TierVerified, e.now)
	mustExec(t, e.srv.db, `UPDATE account_node_links SET show_public = 1, show_public_consent = ? WHERE link_id = ?`, account.ConsentOwnerList, lnkID(1))
	insertClaimRow898(t, e.srv.db.conn, e.now, claimRow898{id: claim1301, pk: pk, status: antennaclaim.StatusApproved,
		detailsOp: "set", dIn: true, contactPublic: contact, contactAdmin: "ZZADMIN", lat: 55.6761, lon: 12.5683,
		reviewedAt: e.now.UnixMilli(), provenAt: e.now.UnixMilli()})
	mustExec(t, e.srv.db, `UPDATE node_antenna_claims SET via = 'link', account_id = ?, link_id = ? WHERE request_id = ?`, accAID, lnkID(1), claim1301)
	e.srv.antennaClaims().invalidateOwners()
	return e, pk, tok
}

// setName1301 sets an account's display name and opt-in as the ingestor
// would. Test fixture only: the server never writes accounts.
func (e *acc1018Env) setName1301(aid string, name interface{}, on bool) {
	e.t.Helper()
	mustExec(e.t, e.srv.db, `UPDATE accounts SET display_name = ?, show_name_public = ? WHERE account_id = ?`, name, on, aid)
}

// ownerFields1301 is the node detail's ownerName and ownerContact after a
// snapshot refresh; nil when absent.
func (e *acc1018Env) ownerFields1301(pk string) (name, contact interface{}) {
	e.t.Helper()
	e.refresh1127()
	n := e.nodeDetail1127(pk)
	return n[nodeFieldOwnerName], n[nodeFieldOwnerContact]
}

func TestOwnerBadge1301_OptedInDisplayNameNamesTheOwner(t *testing.T) {
	e, pk := badgeNameEnv1301(t, "Alice <b>")
	e.setName1301(accAID, "Anna <i>Owner</i>", true)
	if name, contact := e.ownerFields1301(pk); name != "Anna <i>Owner</i>" || contact != "Alice <b>" {
		t.Fatalf("opted in: ownerName %v ownerContact %v", name, contact)
	}
	// The list never carries either field.
	if n := e.nodeList1127()[pk]; n[nodeFieldOwnerName] != nil || n[nodeFieldOwnerContact] != nil {
		t.Fatalf("the list carries the name: %v %v", n[nodeFieldOwnerName], n[nodeFieldOwnerContact])
	}
}

// Without the opt-in the answer is the one before #1301: the contact is
// the name, and there is no separate contact field.
func TestOwnerBadge1301_WithoutOptInUnchanged(t *testing.T) {
	e, pk := badgeNameEnv1301(t, "Alice <b>")
	e.setName1301(accAID, "Anna", false)
	if name, contact := e.ownerFields1301(pk); name != "Alice <b>" || contact != nil {
		t.Fatalf("no opt-in: ownerName %v ownerContact %v", name, contact)
	}
}

// A blank display name is no name: the contact names the owner. A cleared
// name (NULL) turns the opt-in off in the ingestor (#1193); a row that
// still says 1 falls back all the same. (The schema refuses "".)
func TestOwnerBadge1301_EmptyDisplayNameFallsBackToContact(t *testing.T) {
	for label, dn := range map[string]interface{}{"blank": "   ", "NULL": nil} {
		t.Run(label, func(t *testing.T) {
			e, pk := badgeNameEnv1301(t, "Alice")
			e.setName1301(accAID, dn, true)
			if name, contact := e.ownerFields1301(pk); name != "Alice" || contact != nil {
				t.Fatalf("display name %q: ownerName %v ownerContact %v", dn, name, contact)
			}
		})
	}
}

// A claim without a public contact: the display name alone, no contact.
func TestOwnerBadge1301_DisplayNameWithoutContact(t *testing.T) {
	e, pk := badgeNameEnv1301(t, "")
	if name, contact := e.ownerFields1301(pk); name != nil || contact != nil {
		t.Fatalf("no contact, no opt-in: %v %v", name, contact)
	}
	e.setName1301(accAID, "Anna", true)
	if name, contact := e.ownerFields1301(pk); name != "Anna" || contact != nil {
		t.Fatalf("no contact, opted in: ownerName %v ownerContact %v", name, contact)
	}
}

// The gates of #1127 still hold: the display name of the claim's author
// names the owner only when its link is on the owner list under the
// owner-list label and has the badge's tier, and a co-owner's display name
// never names the author's node. A hidden identity carries neither field.
func TestOwnerBadge1301_GatesUnchanged(t *testing.T) {
	t.Run("not on the owner list", func(t *testing.T) {
		e, pk := badgeNameEnv1301(t, "Alice")
		e.setName1301(accAID, "Anna", true)
		mustExec(t, e.srv.db, `UPDATE account_node_links SET show_public = 0 WHERE link_id = ?`, lnkID(1))
		if name, contact := e.ownerFields1301(pk); name != nil || contact != nil {
			t.Fatalf("not listed: %v %v", name, contact)
		}
	})
	t.Run("another tier than the badge", func(t *testing.T) {
		e, pk := badgeNameEnv1301(t, "Alice")
		e.setName1301(accAID, "Anna", true)
		mustExec(t, e.srv.db, `UPDATE account_node_links SET tier = ?, method = 'admin_login', proof_hash = NULL WHERE link_id = ?`, account.TierSelfReported, lnkID(1))
		e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
		e.linkFixture(lnkID(2), accOtherAID, pk, account.TierVerified, e.now)
		e.setName1301(accOtherAID, "Bob", true)
		mustExec(t, e.srv.db, `UPDATE account_node_links SET show_public = 1, show_public_consent = ? WHERE link_id = ?`, account.ConsentOwnerList, lnkID(2))
		e.refresh1127()
		n := e.nodeDetail1127(pk)
		if tier, _ := badgeOf(n); tier != account.TierVerified {
			t.Fatalf("tier %q", tier)
		}
		if n[nodeFieldOwnerName] != nil || n[nodeFieldOwnerContact] != nil {
			t.Fatalf("a verified badge named a self-reported author or a co-owner: %v %v", n[nodeFieldOwnerName], n[nodeFieldOwnerContact])
		}
	})
	t.Run("a co-owner's display name", func(t *testing.T) {
		e, pk := badgeNameEnv1301(t, "Alice")
		e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
		e.linkFixture(lnkID(2), accOtherAID, pk, account.TierVerified, e.now)
		mustExec(t, e.srv.db, `UPDATE account_node_links SET show_public = 1, show_public_consent = ? WHERE link_id = ?`, account.ConsentOwnerList, lnkID(2))
		e.setName1301(accOtherAID, "Bob", true)
		if name, contact := e.ownerFields1301(pk); name != "Alice" || contact != nil {
			t.Fatalf("the author did not opt in, a listed co-owner did: ownerName %v ownerContact %v", name, contact)
		}
	})
	t.Run("hidden identity", func(t *testing.T) {
		e, pk := badgeNameEnv1301(t, "Alice")
		e.setName1301(accAID, "Anna", true)
		mustExec(t, e.srv.db, `INSERT INTO observers (id, name) VALUES (?, ?)`, pk, "🚫 Hidden obs")
		e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
		if name, contact := e.ownerFields1301(pk); name != nil || contact != nil {
			t.Fatalf("hidden identity: %v %v", name, contact)
		}
	})
}

// An accounts table from an ingestor older than #1186 (no show_name_public
// yet) keeps the badge and names by contact, as before.
func TestOwnerBadge1301_WithoutTheColumn(t *testing.T) {
	e, pk := badgeNameEnv1301(t, "Alice")
	e.setName1301(accAID, "Anna", true)
	// Test fixture only: the table as an older ingestor left it.
	mustExec(t, e.srv.db, `ALTER TABLE accounts DROP COLUMN show_name_public`)
	e.refresh1127()
	n := e.nodeDetail1127(pk)
	if tier, _ := badgeOf(n); tier != account.TierVerified || n[nodeFieldOwnerName] != "Alice" || n[nodeFieldOwnerContact] != nil {
		t.Fatalf("without the column: tier %q name %v contact %v", tier, n[nodeFieldOwnerName], n[nodeFieldOwnerContact])
	}
}

// Performance: the display names join the snapshot. One snapshot refresh
// reads them in one SELECT on accounts, whatever the number of nodes, and
// none while no link is on the owner list; the node list and every node
// detail within the TTL read none.
func TestOwnerBadge1301_DisplayNamesAreOneQueryPerSnapshot(t *testing.T) {
	e, _ := linksEnv(t, nil)
	registerCountingDriver()
	name := fmt.Sprintf("badge1301_%d", atomic.AddInt64(&countingDBNameCounter, 1))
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
	pks := make([]string, n)
	for i := 0; i < n; i++ {
		aid := fmt.Sprintf("%032x", 0x1301000+i)
		pks[i] = fmt.Sprintf("%064x", 0x1301000+i)
		e.addNode(pks[i], fmt.Sprintf("Named %02d", i), "repeater", true)
		if _, err := cdb.Exec(`INSERT INTO accounts (account_id, display_name, show_name_public, created_at, last_login_at) VALUES (?, ?, 1, 1, 1)`,
			aid, fmt.Sprintf("Owner %02d", i)); err != nil {
			t.Fatal(err)
		}
		if _, err := cdb.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, show_public, show_public_consent)
			VALUES (?, ?, ?, 'verified', 'manual', 'active', 'ab12cd34ef567890', ?, 0, ?)`, lnkID(100+i), aid, pks[i], e.now.UnixMilli(), account.ConsentOwnerList); err != nil {
			t.Fatal(err)
		}
	}
	e.svc.db = cdb
	nameQueries := func() int {
		c := 0
		for _, q := range bulkTestQueryLog() {
			if strings.Contains(q.sql, "show_name_public") {
				c++
			}
		}
		return c
	}
	resetBulkTestQueryLog()
	if snap := e.srv.ownerBadges(t.Context()); len(snap) != n {
		t.Fatalf("snapshot of %d nodes, want %d", len(snap), n)
	}
	if got := nameQueries(); got != 0 {
		t.Fatalf("with no link on the owner list the snapshot ran %d display-name queries, want 0", got)
	}
	if _, err := cdb.Exec(`UPDATE account_node_links SET show_public = 1`); err != nil {
		t.Fatal(err)
	}
	e.svc.ownerBadges.invalidate()
	resetBulkTestQueryLog()
	snap := e.srv.ownerBadges(t.Context())
	if got := nameQueries(); got != 1 {
		t.Fatalf("the snapshot read the display names in %d queries, want 1", got)
	}
	for i, pk := range pks {
		if got := snap[pk].shownNames[fmt.Sprintf("%032x", 0x1301000+i)]; got != fmt.Sprintf("Owner %02d", i) {
			t.Fatalf("node %d: shown name %q", i, got)
		}
	}
	resetBulkTestQueryLog()
	e.nodeList1127()
	for _, pk := range pks {
		e.nodeDetail1127(pk)
	}
	if got := nameQueries(); got != 0 {
		t.Fatalf("the list and %d details within the TTL ran %d display-name queries, want 0", n, got)
	}
}

// #1312 review N1: the badge falls back to the contact at once. A profile
// write that clears the display name or turns the opt-in off drops the
// badge snapshot when its "done" is read, so the next badge read, within
// the TTL, names the owner by contact.
func TestOwnerBadge1301_ProfileWriteFallsBackAtOnce(t *testing.T) {
	for label, c := range map[string]struct{ body, dn string }{
		"clear the name": {`{"displayName":""}`, ""},
		"opt out":        {`{"displayName":"Anna","showNamePublic":false}`, "Anna"},
	} {
		t.Run(label, func(t *testing.T) {
			e, pk, tok := badgeNameEnvTok1301(t, "Alice")
			e.setName1301(accAID, "Anna", true)
			if name, contact := e.ownerFields1301(pk); name != "Anna" || contact != "Alice" {
				t.Fatalf("opted in: ownerName %v ownerContact %v", name, contact)
			}
			w := e.req("POST", "/api/account/profile", c.body, withCookie(tok))
			if w.Code != http.StatusAccepted {
				t.Fatalf("profile: %d %s", w.Code, w.Body)
			}
			id := acceptedID(t, w.Body.String())
			// As the ingestor applies it (#1193: a cleared name is opted out).
			var dn interface{}
			if c.dn != "" {
				dn = c.dn
			}
			e.setName1301(accAID, dn, false)
			if err := e.svc.queue.CompleteValue(id, account.Result{RequestID: id, Status: account.RequestDone}); err != nil {
				t.Fatal(err)
			}
			if n := e.nodeDetail1127(pk); n[nodeFieldOwnerName] != "Anna" {
				t.Fatalf("rebuilt before the done was read: %v", n[nodeFieldOwnerName])
			}
			if w := e.req("GET", "/api/account/requests/"+id, ""); !strings.Contains(w.Body.String(), `"done"`) {
				t.Fatalf("status %s", w.Body)
			}
			if n := e.nodeDetail1127(pk); n[nodeFieldOwnerName] != "Alice" || n[nodeFieldOwnerContact] != nil {
				t.Fatalf("after the write was applied: ownerName %v ownerContact %v", n[nodeFieldOwnerName], n[nodeFieldOwnerContact])
			}
		})
	}
}

// #1312 review N2: a display name that is the contact (ignoring case and
// surrounding space) is not repeated as a "Contact:" line.
func TestOwnerBadge1301_ContactEqualToNameLeftOut(t *testing.T) {
	for _, contact := range []string{"Anna", " anna ", "ANNA"} {
		t.Run(contact, func(t *testing.T) {
			e, pk := badgeNameEnv1301(t, contact)
			e.setName1301(accAID, "Anna", true)
			if name, got := e.ownerFields1301(pk); name != "Anna" || got != nil {
				t.Fatalf("contact %q: ownerName %v ownerContact %v", contact, name, got)
			}
		})
	}
	e, pk := badgeNameEnv1301(t, "Anna B")
	e.setName1301(accAID, "Anna", true)
	if name, got := e.ownerFields1301(pk); name != "Anna" || got != "Anna B" {
		t.Fatalf("a different contact: ownerName %v ownerContact %v", name, got)
	}
}

// #1312 review N3: a failed read of the display names does not fail the
// badge refresh. The snapshot is built without names, so the badge stays
// and names the owner by contact (a name cleared meanwhile is not served
// from the older snapshot), and the failure is logged once per refresh.
func TestOwnerBadge1301_NamesReadFailureFallsBackToContact(t *testing.T) {
	e, pk := badgeNameEnv1301(t, "Alice")
	e.setName1301(accAID, "Anna", true)
	// A second listed node: one log line per refresh, not per node.
	e.addPlacedNode(pk789("2"), "Valley", true)
	e.linkFixture(lnkID(2), accAID, pk789("2"), account.TierVerified, e.now)
	mustExec(t, e.srv.db, `UPDATE account_node_links SET show_public = 1, show_public_consent = ? WHERE link_id = ?`, account.ConsentOwnerList, lnkID(2))
	if name, contact := e.ownerFields1301(pk); name != "Anna" || contact != "Alice" {
		t.Fatalf("opted in: ownerName %v ownerContact %v", name, contact)
	}
	// Test fixture only: a column the names read needs is gone, so that
	// read fails while the badge query still works.
	mustExec(t, e.srv.db, `ALTER TABLE accounts RENAME COLUMN display_name TO display_name_1301`)
	var n jsonObject
	out := captureLog(func() {
		e.refresh1127()
		n = e.nodeDetail1127(pk)
		e.nodeList1127()
		e.nodeDetail1127(pk)
	})
	if tier, _ := badgeOf(n); tier != account.TierVerified || n[nodeFieldOwnerName] != "Alice" || n[nodeFieldOwnerContact] != nil {
		t.Fatalf("names read failed: tier %q ownerName %v ownerContact %v", tier, n[nodeFieldOwnerName], n[nodeFieldOwnerContact])
	}
	if got := strings.Count(out, "reading the shown display names failed"); got != 1 {
		t.Fatalf("logged %d times in one refresh, want 1:\n%s", got, out)
	}
	if strings.Contains(out, "reading owner badges failed") {
		t.Fatalf("the badge refresh failed:\n%s", out)
	}
}
