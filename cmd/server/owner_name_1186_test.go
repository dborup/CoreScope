package main

// #1186 — the owner list's names. The order (owner decision of 2026-12-05):
// the account's display name when the account opted in
// (accounts.show_name_public) and the name is not empty; otherwise the
// newest non-empty contact among the served link claims on the owner's
// shown nodes; otherwise anonymous. Display names of owners who did not
// opt in are never in the answer.

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// optInName1186 sets an account's display name and opt-in as the ingestor
// would. Test fixture only: the server never writes accounts.
func (o *owners1114) optInName1186(acc int, name interface{}, on bool) {
	o.t.Helper()
	mustExec(o.t, o.srv.db, `UPDATE accounts SET display_name = ?, show_name_public = ? WHERE account_id = ?`, name, on, acc1114(acc))
	o.claims.invalidateOwners()
}

// rowOf is the row listing node n, or nil.
func rowOf1186(resp OwnerAnalyticsResponse, n int) *PublicOwnerRow {
	for i := range resp.Owners.Rows {
		for _, nd := range resp.Owners.Rows[i].Nodes {
			if nd.PubKey == pk1002(n) {
				return &resp.Owners.Rows[i]
			}
		}
	}
	return nil
}

// Cause 1: an owner's newest claim without contact text no longer makes
// them anonymous; the newest claim that has one names them.
func TestOwnerName1186_EmptyNewestContactKeepsOlder(t *testing.T) {
	o := ownersFixture1114(t)
	// A's newest claim is KbhK's (Alpha2, a day ago); AarC's (Alpha) is
	// older. A saves KbhK again, now, without a contact.
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET details_in_force = 0 WHERE request_id = 'b000000000000002'`)
	o.claim("b000000000001861", n1002KbhK, 1, time.Minute, func(r *claimRow898) { r.antennaType = "omni" })
	got, body := o.owners("")
	a := rowOf1186(got, n1002KbhK)
	if a == nil || a.Anonymous || a.Name != "Alpha" || got.Owners.Named != 1 {
		t.Fatalf("A with an empty newest contact: %+v (named %d)", a, got.Owners.Named)
	}
	if strings.Contains(body, "Alpha2") {
		t.Fatal("the superseded contact still names A")
	}
	// A whitespace-only contact is empty too.
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET contact_public = '  ' WHERE request_id = 'b000000000001861'`)
	o.claims.invalidateOwners()
	if got, _ = o.owners(""); rowOf1186(got, n1002KbhK).Name != "Alpha" {
		t.Fatalf("a blank contact named A: %+v", rowOf1186(got, n1002KbhK))
	}
	// Without any contact on a shown node: anonymous.
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET contact_public = NULL WHERE request_id = 'b000000000000001'`)
	o.claims.invalidateOwners()
	if got, _ = o.owners(""); !rowOf1186(got, n1002KbhK).Anonymous || got.Owners.Named != 0 {
		t.Fatalf("A without any contact: %+v", rowOf1186(got, n1002KbhK))
	}
}

// The display name is shown only with the account's opt-in on, ahead of
// the contact; off, or with no name, the contact names the owner again.
// Display names of other accounts (every fixture account has ZZDISPLAY)
// never appear, also not of an opted-in owner who is not on the list.
func TestOwnerName1186_DisplayNameOptIn(t *testing.T) {
	o := ownersFixture1114(t)
	// Not opted in: the contact, never the display name.
	mustExec(t, o.srv.db, `UPDATE accounts SET display_name = 'Anna Owner' WHERE account_id = ?`, acc1114(1))
	o.claims.invalidateOwners()
	got, body := o.owners("")
	if a := rowOf1186(got, n1002KbhK); a.Name != "Alpha2" || strings.Contains(body, "Anna Owner") {
		t.Fatalf("without the opt-in A is %+v", a)
	}

	o.optInName1186(1, "Anna Owner", true)
	// B (2) is anonymous and opts in: named. H (8) opts in without a name:
	// still anonymous. C (3) has no shown node, D (4) only a hidden one, E
	// (5) only an unknown one: they opt in and are still not listed.
	o.optInName1186(2, "Bea Owner", true)
	o.optInName1186(8, nil, true)
	o.optInName1186(3, "Cee Unlisted", true)
	o.optInName1186(4, "Dee Hidden", true)
	o.optInName1186(5, "Eve Unknown", true)
	got, body = o.owners("?sort=name")
	if a := rowOf1186(got, n1002KbhK); a == nil || a.Name != "Anna Owner" || a.Anonymous {
		t.Fatalf("opted in, A is %+v", a)
	}
	if got.Owners.Rows[0].Name != "Anna Owner" || got.Owners.Rows[1].Name != "Bea Owner" || got.Owners.Named != 2 || got.Owners.Anonymous != 3 {
		t.Fatalf("by name: %+v", got.Owners)
	}
	if h := rowOf1186(got, n1002AarN); h == nil || !h.Anonymous {
		t.Fatalf("H opted in without a name: %+v", h)
	}
	for _, leak := range []string{"Alpha2", "ZZDISPLAY", "Cee Unlisted", "Dee Hidden", "Eve Unknown", acc1114(1)} {
		if strings.Contains(body, leak) {
			t.Errorf("the answer contains %q", leak)
		}
	}
	if got.Owners.Total != 5 {
		t.Fatalf("an opt-in changed who is listed: %d rows", got.Owners.Total)
	}

	// Opt-in off: back to the contact.
	o.optInName1186(1, "Anna Owner", false)
	got, body = o.owners("")
	if a := rowOf1186(got, n1002KbhK); a.Name != "Alpha2" || strings.Contains(body, "Anna Owner") {
		t.Fatalf("opted out, A is %+v", a)
	}
	// Withdrawn consent on every node takes the opted-in name off too.
	mustExec(t, o.srv.db, `UPDATE account_node_links SET show_public = 0 WHERE account_id = ?`, acc1114(2))
	o.claims.invalidateOwners()
	if _, body = o.owners(""); strings.Contains(body, "Bea Owner") {
		t.Fatal("a name is shown for an owner who left the list")
	}
}

// A database whose accounts table an ingestor older than #1186 made (no
// show_name_public yet) still serves the list, by contact; once the
// ingestor adds the column, the next pass uses it (no cached detection).
func TestOwnerName1186_WithoutTheColumn(t *testing.T) {
	o := ownersFixture1114(t)
	o.optInName1186(1, "Anna Owner", true)
	// Test fixture only: the table as an older ingestor left it.
	mustExec(t, o.srv.db, `ALTER TABLE accounts DROP COLUMN show_name_public`)
	o.claims.invalidateOwners()
	got, body := o.owners("")
	if a := rowOf1186(got, n1002KbhK); a == nil || a.Name != "Alpha2" || got.Owners.Total != 5 || strings.Contains(body, "Anna Owner") {
		t.Fatalf("without the column: %+v", got.Owners)
	}
	// The ingestor's self-healing ALTER, and its write of the opt-in.
	mustExec(t, o.srv.db, `ALTER TABLE accounts ADD COLUMN show_name_public INTEGER NOT NULL DEFAULT 0`)
	o.optInName1186(1, "Anna Owner", true)
	if got, _ = o.owners(""); rowOf1186(got, n1002KbhK).Name != "Anna Owner" {
		t.Fatalf("after the column came: %+v", rowOf1186(got, n1002KbhK))
	}
}

// The profile endpoint carries the opt-in to the ingestor; GET /api/account
// reads it back. Opting in needs a name.
func TestOwnerName1186_ProfileEndpoint(t *testing.T) {
	e, tok := linksEnv(t, nil)
	// Each write gets its own createdAt, so the queue keeps their order.
	e.svc.now = func() time.Time { e.now = e.now.Add(time.Millisecond); return e.now }
	post := func(body string) int {
		t.Helper()
		return e.req("POST", "/api/account/profile", body, withCookie(tok)).Code
	}
	if w := e.req("POST", "/api/account/profile", `{"displayName":"","showNamePublic":true}`, withCookie(tok)); w.Code != http.StatusBadRequest ||
		!strings.Contains(w.Body.String(), "set a display name") {
		t.Fatalf("opt in without a name: %d %s", w.Code, w.Body)
	}
	// A name of spaces only is no name: the same refusal, before the
	// generic name check (review PR#1193 nit 3).
	if w := e.req("POST", "/api/account/profile", `{"displayName":"  ","showNamePublic":true}`, withCookie(tok)); w.Code != http.StatusBadRequest ||
		!strings.Contains(w.Body.String(), "set a display name") {
		t.Fatalf("opt in with a blank name: %d %s", w.Code, w.Body)
	}
	if c := post(`{"displayName":"Anna","showNamePublic":true}`); c != http.StatusAccepted {
		t.Fatalf("opt in: %d", c)
	}
	if c := e.lastQueued(account.OpProfileSet); *c.DisplayName != "Anna" || c.ShowNamePublic == nil || !*c.ShowNamePublic {
		t.Fatalf("queued %+v", c)
	}
	if c := post(`{"displayName":"Anna B"}`); c != http.StatusAccepted {
		t.Fatalf("rename: %d", c)
	}
	if c := e.lastQueued(account.OpProfileSet); *c.DisplayName != "Anna B" || c.ShowNamePublic != nil {
		t.Fatalf("a rename without the flag queued %+v", c)
	}
	read := func() AccountResponse {
		t.Helper()
		var resp AccountResponse
		if w := e.req("GET", "/api/account", "", withCookie(tok)); w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &resp) != nil {
			t.Fatalf("account: %d %s", w.Code, w.Body)
		}
		return resp
	}
	if read().ShowNamePublic {
		t.Fatal("a new account reads as opted in")
	}
	mustExec(t, e.srv.db, `UPDATE accounts SET display_name = 'Anna', show_name_public = 1 WHERE account_id = ?`, accAID)
	if r := read(); !r.ShowNamePublic || r.DisplayName != "Anna" {
		t.Fatalf("opted in reads %+v", r)
	}
	// Test fixture only: an accounts table from before #1186.
	mustExec(t, e.srv.db, `ALTER TABLE accounts DROP COLUMN show_name_public`)
	if r := read(); r.ShowNamePublic {
		t.Fatal("without the column the account reads as opted in")
	}
}

// Turning the opt-in off takes the name off the list as a visibility change
// does: the applied write's done bumps the owner-analytics epoch once.
func TestOwnerName1186_OptOutLeavesAtOnce(t *testing.T) {
	e, tok := stationEnv(t, nil, detailsOn(nil))
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-time.Hour))
	mustExec(t, e.srv.db, `UPDATE account_node_links SET show_public = 1, show_public_consent = ?`, account.ConsentOwnerList)
	mustExec(t, e.srv.db, `UPDATE accounts SET display_name = 'Anna', show_name_public = 1 WHERE account_id = ?`, accAID)
	name := func() string {
		t.Helper()
		var resp OwnerAnalyticsResponse
		if w := e.req("GET", "/api/analytics/owners", ""); w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &resp) != nil {
			t.Fatalf("owners: %d %s", w.Code, w.Body)
		}
		if len(resp.Owners.Rows) != 1 {
			t.Fatalf("rows %+v", resp.Owners.Rows)
		}
		return resp.Owners.Rows[0].Name
	}
	if n := name(); n != "Anna" {
		t.Fatalf("opted in: %q", n)
	}
	w := e.req("POST", "/api/account/profile", `{"displayName":"Anna","showNamePublic":false}`, withCookie(tok))
	if w.Code != http.StatusAccepted {
		t.Fatalf("opt out: %d %s", w.Code, w.Body)
	}
	id := acceptedID(t, w.Body.String())
	mustExec(t, e.srv.db, `UPDATE accounts SET show_name_public = 0`)
	if err := e.svc.queue.CompleteValue(id, account.Result{RequestID: id, Status: account.RequestDone}); err != nil {
		t.Fatal(err)
	}
	if n := name(); n != "Anna" {
		t.Fatalf("rebuilt before the done was read: %q", n)
	}
	if w := e.req("GET", "/api/account/requests/"+id, ""); !strings.Contains(w.Body.String(), `"done"`) {
		t.Fatalf("status %s", w.Body)
	}
	if n := name(); n != "" {
		t.Fatalf("after the opt-out was applied: %q", n)
	}
}

// With most owners named, the owner list's sort lowers each name once, not
// on every comparison: the same order as lowering per comparison, and about
// one allocation per row instead of two per comparison.
func TestOwnerName1186_SortLowersEachNameOnce(t *testing.T) {
	rng := rand.New(rand.NewSource(1186))
	rows := make([]PublicOwnerRow, 2000)
	for i := range rows {
		name := ""
		if i%5 != 0 {
			name = fmt.Sprintf("Owner %c%d", 'A'+rune(rng.Intn(26)), rng.Intn(50))
		}
		rows[i] = PublicOwnerRow{Name: name, Anonymous: name == "", NodeCount: 1 + rng.Intn(4),
			Nodes: []PublicOwnerNode{{PubKey: fmt.Sprintf("%064x", rng.Int63())}}}
	}
	for _, by := range []string{OwnerSortNodes, OwnerSortName} {
		got := append([]PublicOwnerRow(nil), rows...)
		sortOwnerRows(got, by)
		want := append([]PublicOwnerRow(nil), rows...)
		sort.Slice(want, func(i, j int) bool {
			return ownerRowLess(want[i], want[j], strings.ToLower(want[i].Name), strings.ToLower(want[j].Name), by)
		})
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: sortOwnerRows differs from the comparison order", by)
		}
		buf := make([]PublicOwnerRow, len(rows))
		allocs := testing.AllocsPerRun(5, func() {
			copy(buf, rows)
			sortOwnerRows(buf, by)
		})
		if limit := float64(len(rows) + 10); allocs > limit {
			t.Fatalf("%s: %.0f allocations to sort %d rows, want at most %.0f", by, allocs, len(rows), limit)
		}
	}
}

// publicNameAfter: only a write that changes the public name changes it
// (review PR#1193 #2).
func TestOwnerName1186_PublicNameAfter(t *testing.T) {
	on, off := true, false
	for _, c := range []struct {
		now, name string
		flag      *bool
		want      string
	}{
		{"", "Anna", nil, ""},         // a rename without the opt-in
		{"", "Anna", &off, ""},        // the page sends the flag off
		{"", "Anna", &on, "Anna"},     // opt in
		{"Anna", "Anna", &on, "Anna"}, // saved again unchanged
		{"Anna", "Anna B", nil, "Anna B"},
		{"Anna", "Anna B", &on, "Anna B"},
		{"Anna", "Anna", &off, ""}, // opt out
		{"Anna", "", nil, ""},      // clearing the name turns it off
	} {
		if got := publicNameAfter(c.now, c.name, c.flag); got != c.want {
			t.Errorf("publicNameAfter(%q, %q, %v) = %q, want %q", c.now, c.name, c.flag, got, c.want)
		}
	}
}

// A profile write is remembered as an owner-list edit (its done drops the
// claim snapshots, the owner list, badges and counts) only when it changes
// the public name: the flag flips, or an opted-in account renames.
func TestOwnerName1186_OnlyPublicNameChangesDropTheList(t *testing.T) {
	e, tok := linksEnv(t, nil)
	e.svc.now = func() time.Time { e.now = e.now.Add(time.Millisecond); return e.now }
	for _, c := range []struct {
		name       string
		dbName     string
		dbShow     int
		body       string
		remembered bool
	}{
		{"rename without the opt-in", "Anna", 0, `{"displayName":"Anna B"}`, false},
		{"rename with the flag off", "Anna", 0, `{"displayName":"Anna B","showNamePublic":false}`, false},
		{"name a nameless account", "", 0, `{"displayName":"Anna"}`, false},
		{"clear a private name", "Anna", 0, `{"displayName":""}`, false},
		{"opt in", "Anna", 0, `{"displayName":"Anna","showNamePublic":true}`, true},
		{"opted in, saved unchanged", "Anna", 1, `{"displayName":"Anna","showNamePublic":true}`, false},
		{"opted in, rename", "Anna", 1, `{"displayName":"Anna B","showNamePublic":true}`, true},
		{"opted in, rename without the flag", "Anna", 1, `{"displayName":"Anna B"}`, true},
		{"opt out", "Anna", 1, `{"displayName":"Anna","showNamePublic":false}`, true},
		{"opted in, clear the name", "Anna", 1, `{"displayName":""}`, true},
	} {
		var dn interface{}
		if c.dbName != "" {
			dn = c.dbName
		}
		mustExec(t, e.srv.db, `UPDATE accounts SET display_name = ?, show_name_public = ? WHERE account_id = ?`, dn, c.dbShow, accAID)
		w := e.req("POST", "/api/account/profile", c.body, withCookie(tok))
		if w.Code != http.StatusAccepted {
			t.Fatalf("%s: %d %s", c.name, w.Code, w.Body)
		}
		if got := e.svc.takeOwnerEdit(acceptedID(t, w.Body.String())); got != c.remembered {
			t.Errorf("%s: remembered %v, want %v", c.name, got, c.remembered)
		}
	}
}

// End to end: an applied rename by an account that did not opt in leaves
// the built owner list as it is; an opted-in rename rebuilds it once.
func TestOwnerName1186_PrivateRenameKeepsTheList(t *testing.T) {
	e, tok := stationEnv(t, nil, detailsOn(nil))
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-time.Hour))
	mustExec(t, e.srv.db, `UPDATE account_node_links SET show_public = 1, show_public_consent = ?`, account.ConsentOwnerList)
	mustExec(t, e.srv.db, `UPDATE accounts SET display_name = 'Anna', show_name_public = 0 WHERE account_id = ?`, accAID)
	name := func() string {
		t.Helper()
		var resp OwnerAnalyticsResponse
		if w := e.req("GET", "/api/analytics/owners", ""); w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &resp) != nil {
			t.Fatalf("owners: %d %s", w.Code, w.Body)
		}
		if len(resp.Owners.Rows) != 1 {
			t.Fatalf("rows %+v", resp.Owners.Rows)
		}
		return resp.Owners.Rows[0].Name
	}
	apply := func(body, set string) {
		t.Helper()
		w := e.req("POST", "/api/account/profile", body, withCookie(tok))
		if w.Code != http.StatusAccepted {
			t.Fatalf("profile %s: %d %s", body, w.Code, w.Body)
		}
		id := acceptedID(t, w.Body.String())
		mustExec(t, e.srv.db, set)
		if err := e.svc.queue.CompleteValue(id, account.Result{RequestID: id, Status: account.RequestDone}); err != nil {
			t.Fatal(err)
		}
		if w := e.req("GET", "/api/account/requests/"+id, ""); !strings.Contains(w.Body.String(), `"done"`) {
			t.Fatalf("status %s", w.Body)
		}
	}
	if n := name(); n != "" {
		t.Fatalf("not opted in: %q", n)
	}
	// The private rename is applied; a stand-in opt-in written behind it
	// shows whether the list was rebuilt.
	apply(`{"displayName":"Anna B","showNamePublic":false}`, `UPDATE accounts SET display_name = 'Anna B', show_name_public = 1`)
	if n := name(); n != "" {
		t.Fatalf("a private rename rebuilt the owner list: %q", n)
	}
	// Opted in now: a rename rebuilds it.
	apply(`{"displayName":"Anna C"}`, `UPDATE accounts SET display_name = 'Anna C'`)
	if n := name(); n != "Anna C" {
		t.Fatalf("after an opted-in rename: %q", n)
	}
}
