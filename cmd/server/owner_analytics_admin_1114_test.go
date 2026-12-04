package main

// #1114 M3 — GET /api/admin/owner-analytics: the administrator's owner
// summary. It is refused without the admin key. It reads M1's cached pass for
// the totals and for which nodes are visible, and adds the open objections,
// the pending photos with their counts, and the recent changes, all on
// visible nodes only and bounded. None of these fields reaches the public
// GET /api/analytics/owners.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

const ownerAdminPath1114 = "/api/admin/owner-analytics"

func (o *owners1114) adminGet(key string) (int, string, http.Header) {
	o.t.Helper()
	var hdr []string
	if key != "" {
		hdr = []string{"X-API-Key", key}
	}
	w := dagiGet(o.t, o.router, ownerAdminPath1114, hdr...)
	return w.Code, w.Body.String(), w.Header()
}

func (o *owners1114) admin() OwnerAdminSummaryResponse {
	o.t.Helper()
	code, body, _ := o.adminGet(claimAdminKey)
	if code != http.StatusOK {
		o.t.Fatalf("%s: %d %s", ownerAdminPath1114, code, body)
	}
	var resp OwnerAdminSummaryResponse
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		o.t.Fatal(err)
	}
	return resp
}

// objection writes an objection as the ingestor would.
func (o *owners1114) objection(id int, linkID string, byAcc int, status string, ago time.Duration) string {
	o.t.Helper()
	oid := fmt.Sprintf("%032x", 0x3114000+id)
	seedAccount1129(o.t, o.srv.db.conn, acc1114(byAcc), fmt.Sprintf("%064x", 0xfeed0000+byAcc), "ZZOBJECTOR", 1)
	mustExec(o.t, o.srv.db, `INSERT INTO link_objections (objection_id, link_id, by_account, reason, note, status, created_at)
		VALUES (?, ?, ?, 'default_password', 'ZZNOTE', ?, ?)`, oid, linkID, acc1114(byAcc), status, o.ms(ago))
	return oid
}

// adminFixture1114 is the M1 fixture plus objections and pending photos:
// two open objections on visible nodes, one on a hidden node, one decided;
// three pending photos on visible nodes (two nodes) and one on a hidden one.
func adminFixture1114(t *testing.T) *owners1114 {
	o := ownersFixture1114(t)
	o.objection(1, linkID1114(4), 1, account.ObjectionOpen, 2*time.Hour)       // B on AarC, by A
	o.objection(2, linkID1114(13), 20, account.ObjectionOpen, time.Hour)       // H on AarN, by a new account
	o.objection(3, linkID1114(8), 1, account.ObjectionOpen, time.Hour)         // on the hidden-name node
	o.objection(4, linkID1114(17), 2, account.ObjectionDismissed, time.Minute) // decided
	o.photo("c000000000000004", "b000000000000002", n1002KbhK, false)
	o.photo("c000000000000005", "b000000000000001", n1002AarC, false)
	o.photo("c000000000000006", "b000000000000009", n1002Black, false) // hidden
	mustExec(t, o.srv.db, `UPDATE node_claim_photos SET created_at = ? WHERE photo_id = 'c000000000000003'`, o.ms(3*time.Hour))
	mustExec(t, o.srv.db, `UPDATE node_claim_photos SET created_at = ? WHERE photo_id = 'c000000000000004'`, o.ms(time.Hour))
	mustExec(t, o.srv.db, `UPDATE node_claim_photos SET created_at = ? WHERE photo_id = 'c000000000000005'`, o.ms(2*time.Hour))
	return o
}

// Refused without the admin key, with a wrong one and with a weak one; the
// refusal carries none of the data and the answer is never cached.
func TestOwnerAdminSummary1114_RequiresAdminKey(t *testing.T) {
	o := adminFixture1114(t)
	for _, c := range []struct {
		key  string
		want int
	}{{"", http.StatusUnauthorized}, {"not-the-admin-key-at-all", http.StatusUnauthorized}} {
		code, body, _ := o.adminGet(c.key)
		if code != c.want {
			t.Errorf("key %q: %d, want %d", c.key, code, c.want)
		}
		for _, leak := range []string{"openObjections", "ZZOBJECTOR", "c000000000000003", "Aarhus"} {
			if strings.Contains(body, leak) {
				t.Errorf("key %q: the refusal contains %q", c.key, leak)
			}
		}
	}
	code, _, hdr := o.adminGet(claimAdminKey)
	if code != http.StatusOK || hdr.Get("Cache-Control") != "no-store" {
		t.Fatalf("with the key: %d, Cache-Control %q", code, hdr.Get("Cache-Control"))
	}
	o.srv.cfg.APIKey = "password"
	if code, _, _ := o.adminGet("password"); code != http.StatusForbidden {
		t.Fatalf("a weak key: %d, want 403", code)
	}
	o.srv.cfg.APIKey = ""
	if code, _, _ := o.adminGet(claimAdminKey); code != http.StatusForbidden {
		t.Fatalf("no key configured: %d, want 403", code)
	}
}

// The counts and rows on the fixture: hidden nodes and decided objections
// are left out; newest first.
func TestOwnerAdminSummary1114_CountsOnFixture(t *testing.T) {
	o := adminFixture1114(t)
	got := o.admin()
	if !got.Enabled {
		t.Fatal("not enabled")
	}
	if want := (OwnerTotals{Owners: 7, LinkedNodes: 7, Links: 10, PublicOwners: 5, PublicLinks: 6}); got.Totals != want {
		t.Errorf("totals %+v, want M1's %+v", got.Totals, want)
	}
	wantObj := OwnerAdminObjections{Count: 2, Rows: []OwnerAdminObjection{
		{ID: fmt.Sprintf("%032x", 0x3114000+2), LinkID: linkID1114(13), PubKey: pk1002(n1002AarN), NodeName: "Aarhus N",
			ByAccountID: acc1114(20), ByDisplayName: "ZZOBJECTOR", Reason: "default_password", CreatedAt: o.ms(time.Hour)},
		{ID: fmt.Sprintf("%032x", 0x3114000+1), LinkID: linkID1114(4), PubKey: pk1002(n1002AarC), NodeName: "Aarhus C",
			ByAccountID: acc1114(1), ByDisplayName: "ZZDISPLAY", Reason: "default_password", CreatedAt: o.ms(2 * time.Hour)},
	}}
	if !reflect.DeepEqual(got.OpenObjections, wantObj) {
		t.Errorf("objections\n got %+v\nwant %+v", got.OpenObjections, wantObj)
	}
	wantPh := OwnerAdminPendingPhotos{Count: 3, Nodes: 2, Rows: []OwnerAdminPendingPhoto{
		{PhotoID: "c000000000000004", RequestID: "b000000000000002", PubKey: pk1002(n1002KbhK), NodeName: "Kbh K", CreatedAt: o.ms(time.Hour)},
		{PhotoID: "c000000000000005", RequestID: "b000000000000001", PubKey: pk1002(n1002AarC), NodeName: "Aarhus C", CreatedAt: o.ms(2 * time.Hour)},
		{PhotoID: "c000000000000003", RequestID: "b000000000000001", PubKey: pk1002(n1002AarC), NodeName: "Aarhus C", CreatedAt: o.ms(3 * time.Hour)},
	}}
	if !reflect.DeepEqual(got.PendingPhotos, wantPh) {
		t.Errorf("pending photos\n got %+v\nwant %+v", got.PendingPhotos, wantPh)
	}

	// Recent changes: 13 links made and 3 ended on visible nodes, 9
	// approved station edits on visible nodes.
	kinds := map[string]int{}
	for _, c := range got.RecentChanges {
		kinds[c.Kind]++
	}
	if want := map[string]int{OwnerChangeLinked: 13, OwnerChangeLinkEnded: 3, OwnerChangeStationEdit: 9}; !reflect.DeepEqual(kinds, want) {
		t.Errorf("change kinds %v, want %v", kinds, want)
	}
	if !sort.SliceIsSorted(got.RecentChanges, func(i, j int) bool { return got.RecentChanges[i].At > got.RecentChanges[j].At }) {
		t.Error("the changes are not newest first")
	}
	// The newest: the two edits an hour ago (A's on Flensburg through a
	// link, an old advert row on Christiansø), the later request id first.
	wantTop := []OwnerAdminChange{
		{Kind: OwnerChangeStationEdit, At: o.ms(time.Hour), ID: "b000000000000008", PubKey: pk1002(n1002Chr), NodeName: "Christiansø", Via: "advert"},
		{Kind: OwnerChangeStationEdit, At: o.ms(time.Hour), ID: "b000000000000007", PubKey: pk1002(n1002Abroad), NodeName: "Flensburg", Via: "link",
			AccountID: acc1114(1), DisplayName: "ZZDISPLAY"},
	}
	if len(got.RecentChanges) < 2 || !reflect.DeepEqual(got.RecentChanges[:2], wantTop) {
		t.Errorf("newest changes\n got %+v\nwant %+v", got.RecentChanges[:2], wantTop)
	}
	var ended []string
	for _, c := range got.RecentChanges {
		if c.Kind == OwnerChangeLinkEnded {
			ended = append(ended, c.Status+"/"+c.EndedBy+"/"+c.NodeName)
		}
		if c.Kind == OwnerChangeLinked && (c.Status != "" || c.EndedBy != "") {
			t.Errorf("a new link carries its later end: %+v", c)
		}
		if c.Kind != OwnerChangeStationEdit && (c.AccountID == "" || c.Tier == "" || c.Method == "") {
			t.Errorf("a link change without its account, tier or method: %+v", c)
		}
	}
	if want := "upgraded//Aarhus N,left//Flensburg,removed//Kbh K"; strings.Join(ended, ",") != want {
		t.Errorf("ended %q, want %q", strings.Join(ended, ","), want)
	}

	_, body, _ := o.adminGet(claimAdminKey)
	for _, leak := range []string{pk1002(n1002Black), pk1002(n1002Prefix), pk1002(99), pk1002(n1114InactHid), pk1002(n1002ObsBlack),
		"c000000000000006", fmt.Sprintf("%032x", 0x3114000+3), fmt.Sprintf("%032x", 0x3114000+4), "ZZNOTE", "ZZADMINCONTACT", "Rejected"} {
		if strings.Contains(body, leak) {
			t.Errorf("the summary contains %q", leak)
		}
	}
}

// The lists are bounded: at most 50 rows each, with the full counts. The
// photo node count includes nodes whose photos are all beyond the cap.
func TestOwnerAdminSummary1114_Bounds(t *testing.T) {
	o := adminFixture1114(t)
	for i := 0; i < 60; i++ {
		o.link(link1114{id: 100 + i, acc: 100 + i, node: n1002AarN, tier: account.TierSelfReported, method: account.MethodAdminLogin,
			created: time.Duration(i+1) * time.Second})
		o.objection(100+i, linkID1114(1), 100+i, account.ObjectionOpen, time.Duration(i+1)*time.Second)
		o.photo(fmt.Sprintf("d%015x", i), "b000000000000003", n1002AarN, false)
		// Newer than the fixture's three, so Kbh K's and Aarhus C's only
		// pending photos are beyond the 50 listed rows (review F3).
		mustExec(t, o.srv.db, `UPDATE node_claim_photos SET created_at = ? WHERE photo_id = ?`, o.ms(time.Duration(i+1)*time.Second), fmt.Sprintf("d%015x", i))
	}
	got := o.admin()
	if len(got.RecentChanges) != ownerAdminListMax || got.RecentChanges[0].ID != linkID1114(100) {
		t.Errorf("%d changes, first %+v; want %d, the newest link first", len(got.RecentChanges), got.RecentChanges[0], ownerAdminListMax)
	}
	if got.OpenObjections.Count != 62 || len(got.OpenObjections.Rows) != ownerAdminListMax || got.OpenObjections.Rows[0].ByAccountID != acc1114(100) {
		t.Errorf("objections: count %d, %d rows", got.OpenObjections.Count, len(got.OpenObjections.Rows))
	}
	if got.PendingPhotos.Count != 63 || got.PendingPhotos.Nodes != 3 || len(got.PendingPhotos.Rows) != ownerAdminListMax {
		t.Errorf("photos: count %d, nodes %d, %d rows", got.PendingPhotos.Count, got.PendingPhotos.Nodes, len(got.PendingPhotos.Rows))
	}
	for _, ph := range got.PendingPhotos.Rows {
		if ph.PubKey != pk1002(n1002AarN) {
			t.Fatalf("a listed photo on %s; the 50 newest are all on Aarhus N, so nodes 3 must count beyond the cap", ph.NodeName)
		}
	}
}

// Review F2: a superseded station edit stays in the recent changes, at its
// edit time (proven_at), not at the time retireOthers retired it (its
// rewritten reviewed_at). The two claims it superseded on Christiansø
// (b…008 and b…050) are there too, and nothing moves to "now".
func TestOwnerAdminSummary1114_SupersededEditsStay(t *testing.T) {
	o := adminFixture1114(t)
	o.supersedeEdits()
	got := o.admin()
	at := map[string]int64{}
	for _, c := range got.RecentChanges {
		if c.Kind == OwnerChangeStationEdit {
			at[c.ID] = c.At
		}
		if c.At > o.ms(time.Minute) {
			t.Errorf("a change at its retire time: %+v", c)
		}
	}
	for id, ago := range map[string]time.Duration{
		"b000000000000040": 3 * time.Hour, "b000000000000041": 2 * time.Hour, "b000000000000042": time.Hour,
		"b000000000000050": 40 * 24 * time.Hour, "b000000000000051": time.Minute, "b000000000000008": time.Hour,
	} {
		if a, ok := at[id]; !ok || a != o.ms(ago) {
			t.Errorf("station edit %s at %d (listed %v), want %d", id, a, ok, o.ms(ago))
		}
	}
	if n := len(at); n != 9+5 {
		t.Errorf("%d station edits, want 14 (9 + 5 new)", n)
	}
}

// Review "CS-Testmachine1 PR#1118" R1: a station edit still waiting for
// review (status proven: an edit under probation or with an open objection,
// #1120) is not a saved change, so it stays out of the recent changes, even
// as the newest claim. The approved edit saved just before it is listed.
func TestOwnerAdminSummary1114_HeldEditNotInRecentChanges(t *testing.T) {
	o := adminFixture1114(t)
	o.claim("b000000000000060", n1002KbhK, 1, 2*time.Second, nil)
	o.claim("b000000000000061", n1002KbhK, 1, time.Second, func(r *claimRow898) {
		r.status, r.dIn = antennaclaim.StatusProven, false
	})
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET reviewed_at = NULL, approved_by = NULL WHERE request_id = 'b000000000000061'`)
	got := o.admin()
	listed := map[string]bool{}
	for _, c := range got.RecentChanges {
		listed[c.ID] = true
	}
	if listed["b000000000000061"] {
		t.Error("a held edit, still waiting for review, is listed as a saved change")
	}
	if !listed["b000000000000060"] {
		t.Error("the approved edit saved before it is missing")
	}
}

// No second pass: the summary reads M1's cached pass, so within the TTL its
// totals are the pass's even when the links changed, and a visibility
// change (which rebuilds the pass) takes the node out of every list.
func TestOwnerAdminSummary1114_ReusesThePass(t *testing.T) {
	o := adminFixture1114(t)
	pub, _ := o.owners("")
	mustExec(t, o.srv.db, `DELETE FROM account_node_links WHERE link_id = ?`, linkID1114(1))
	if got := o.admin(); got.Totals != pub.Totals {
		t.Fatalf("totals %+v, the cached pass has %+v", got.Totals, pub.Totals)
	}
	o.srv.cfg.SetNodeBlacklist(append(o.srv.cfg.NodeBlacklist, pk1002(n1002AarC)))
	got := o.admin()
	if got.Totals.Links != pub.Totals.Links-3 {
		t.Fatalf("the pass was not rebuilt: %+v", got.Totals)
	}
	b, _ := json.Marshal(got)
	if strings.Contains(string(b), pk1002(n1002AarC)) {
		t.Fatal("the newly hidden node is still in the summary")
	}
	if got.OpenObjections.Count != 1 || got.PendingPhotos.Count != 1 || got.PendingPhotos.Nodes != 1 {
		t.Fatalf("counts after hiding: %+v %+v", got.OpenObjections, got.PendingPhotos)
	}
}

// The public endpoint carries none of the admin-only data, for a request
// without a key and one with it.
func TestOwnerAdminSummary1114_NothingAdminInThePublicEndpoint(t *testing.T) {
	o := adminFixture1114(t)
	_, adminBody, _ := o.adminGet(claimAdminKey)
	adminOnly := []string{"openObjections", "pendingPhotos", "recentChanges", "c000000000000003", "c000000000000004",
		fmt.Sprintf("%032x", 0x3114000+1), "ZZOBJECTOR", "ZZDISPLAY", "default_password", acc1114(1), linkID1114(4)}
	for _, s := range adminOnly {
		if !strings.Contains(adminBody, s) {
			t.Fatalf("control: the admin summary lacks %q", s)
		}
	}
	for _, hdr := range [][]string{nil, {"X-API-Key", claimAdminKey}} {
		w := dagiGet(t, o.router, "/api/analytics/owners?limit=200", hdr...)
		if w.Code != http.StatusOK {
			t.Fatalf("public: %d", w.Code)
		}
		for _, s := range adminOnly {
			if strings.Contains(w.Body.String(), s) {
				t.Errorf("the public answer (headers %v) contains %q", hdr, s)
			}
		}
	}
	pub := map[string]bool{}
	for _, f := range reflect.VisibleFields(reflect.TypeOf(OwnerAnalyticsResponse{})) {
		pub[strings.Split(f.Tag.Get("json"), ",")[0]] = true
	}
	for _, f := range reflect.VisibleFields(reflect.TypeOf(OwnerAdminSummaryResponse{})) {
		if tag := strings.Split(f.Tag.Get("json"), ",")[0]; tag != "enabled" && tag != "totals" && tag != "generatedAt" && pub[tag] {
			t.Errorf("the public response has the admin field %q", tag)
		}
	}
}

// Accounts off: enabled false, empty lists, no nulls.
func TestOwnerAdminSummary1114_AccountsOff(t *testing.T) {
	o := newOwners1114(t, false)
	got := o.admin()
	want := OwnerAdminSummaryResponse{OpenObjections: OwnerAdminObjections{Rows: []OwnerAdminObjection{}},
		PendingPhotos: OwnerAdminPendingPhotos{Rows: []OwnerAdminPendingPhoto{}}, RecentChanges: []OwnerAdminChange{},
		Trend: AdminOwnerTrend{ReconstructDays: 180, MaxDays: 730, Points: []AdminOwnerTrendPoint{}}, GeneratedAt: got.GeneratedAt} // #1114 M4: an empty trend
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("accounts off: %+v", got)
	}
	if _, body, _ := o.adminGet(claimAdminKey); strings.Contains(body, "null") {
		t.Fatalf("a null in %s", body)
	}
}

// Named structs all the way down, and the route is documented as admin.
func TestOwnerAdminSummary1114_ShapeAndOpenAPI(t *testing.T) {
	seen := map[reflect.Type]bool{}
	var walk func(t2 reflect.Type, path string)
	walk = func(t2 reflect.Type, path string) {
		switch t2.Kind() {
		case reflect.Map, reflect.Interface:
			t.Errorf("%s is a %s", path, t2.Kind())
		case reflect.Slice, reflect.Array, reflect.Ptr:
			walk(t2.Elem(), path+"[]")
		case reflect.Struct:
			if t2.Name() == "" {
				t.Errorf("%s is an unnamed struct", path)
			}
			if seen[t2] {
				return
			}
			seen[t2] = true
			for i := 0; i < t2.NumField(); i++ {
				f := t2.Field(i)
				if strings.Split(f.Tag.Get("json"), ",")[0] == "" && !f.Anonymous {
					t.Errorf("%s.%s has no json tag", path, f.Name)
				}
				walk(f.Type, path+"."+f.Name)
			}
		}
	}
	walk(reflect.TypeOf(OwnerAdminSummaryResponse{}), "OwnerAdminSummaryResponse")
	m, ok := routeDescriptions()["GET "+ownerAdminPath1114]
	if !ok || !m.Auth || m.Tag != "admin" {
		t.Fatalf("route meta %+v", m)
	}
}
