package main

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

// #1018 M2d — station data through owner links, the read-only server side:
// POST /api/account/nodes/{pubkey}/station queues OpStationSet for an owner
// of either tier; GET /api/account/nodes/{pubkey}/history is the change log,
// owners only, never with the administrator contact.

func stationPath(pk string) string { return "/api/account/nodes/" + pk + "/station" }
func historyPath(pk string) string { return "/api/account/nodes/" + pk + "/history" }

// addPlacedNode adds a node the in-memory store knows at once (the claim's
// position check reads it).
func (e *acc1018Env) addPlacedNode(pk, name string, withPos bool) {
	e.t.Helper()
	e.addNode(pk, name, "repeater", withPos)
	if e.srv.store != nil {
		e.srv.store.InvalidateNodeCache()
	}
}

// stationEnv is linksEnv with antenna claims (and station details) on.
func stationEnv(t *testing.T, mod func(*account.Config), cc *antennaclaim.Config) (*acc1018Env, string) {
	t.Helper()
	e, tok := linksEnv(t, mod)
	e.srv.cfg.AntennaClaims = cc
	// Test fixture only: the ingestor creates and writes the claim tables.
	if err := dbschema.EnsureNodeAntennaClaims(e.srv.db.conn); err != nil {
		t.Fatal(err)
	}
	svc := newAntennaClaimService(e.srv.cfg, e.srv.db.conn, filepath.Join(t.TempDir(), antennaclaim.QueueDirName))
	svc.now = func() time.Time { return e.now }
	e.srv.claims = svc
	return e, tok
}

func TestStation1018_EditQueuedForAnOwner(t *testing.T) {
	for _, tier := range []string{account.TierVerified, account.TierSelfReported} {
		t.Run(tier, func(t *testing.T) {
			e, tok := stationEnv(t, nil, detailsOn(nil))
			hill := pk789("1")
			e.addPlacedNode(hill, "Hilltop", true)
			e.linkFixture(lnkID(1), accAID, hill, tier, e.now.Add(-time.Hour))
			body := `{"heightM":18.5,"details":{"antennaType":"omni","gainDbi":6,"hardware":"heltec-mesh-solar","txPowerDbm":22,"contactAdmin":"ring me"}}`
			w := e.req("POST", stationPath(hill), body, withCookie(tok))
			if w.Code != http.StatusAccepted {
				t.Fatalf("edit: %d %s", w.Code, w.Body)
			}
			var got AccountStationResponse
			if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.RequestID == "" || got.Review != "" {
				t.Fatalf("response %s", w.Body)
			}
			c := e.lastQueued(account.OpStationSet)
			if c.PubKey != hill || c.AccountID != accAID || c.Gen != 1 || c.RequestID != got.RequestID || c.Station == nil ||
				*c.Station.HeightM != 18.5 || c.Station.Details.AntennaType != "omni" || c.Station.Details.ContactAdmin != "ring me" ||
				c.Code != "" || c.CreatedAt != e.now.UnixMilli() {
				t.Fatalf("queued %+v", c)
			}
		})
	}
}

// Everything the claim route refuses, this route refuses the same way; a
// node the account does not own answers the claim's one 404.
func TestStation1018_EditRefusals(t *testing.T) {
	e, tok := stationEnv(t, nil, detailsOn(nil))
	mine, theirs, hidden, nopos := pk789("1"), pk789("2"), pk789("3"), pk789("4")
	e.addPlacedNode(mine, "Mine", true)
	e.addPlacedNode(theirs, "Theirs", true)
	e.addPlacedNode(hidden, "Hidden", true)
	e.addPlacedNode(nopos, "Nowhere", false)
	e.linkFixture(lnkID(1), accAID, mine, account.TierVerified, e.now)
	e.linkFixture(lnkID(2), accAID, hidden, account.TierVerified, e.now)
	e.linkFixture(lnkID(3), accAID, nopos, account.TierVerified, e.now)
	e.srv.cfg.SetNodeBlacklist([]string{hidden})
	ok := `{"heightM":10}`
	if w := e.req("POST", stationPath(mine), ok); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
	if w := e.req("POST", stationPath(mine), ok, withCookie(tok), func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site: %d", w.Code)
	}
	want := e.req("POST", stationPath(pk789("9")), ok, withCookie(tok))
	if want.Code != http.StatusNotFound {
		t.Fatalf("unknown node: %d", want.Code)
	}
	for _, pk := range []string{theirs, hidden, nopos} {
		if w := e.req("POST", stationPath(pk), ok, withCookie(tok)); w.Code != http.StatusNotFound || w.Body.String() != want.Body.String() {
			t.Errorf("%s…: %d %s", pk[:4], w.Code, w.Body)
		}
	}
	for name, b := range map[string]string{
		"no part":       `{}`,
		"both":          `{"heightM":10,"clear":true}`,
		"too high":      `{"heightM":100.5}`,
		"bad details":   `{"details":{"antennaType":"dish"}}`,
		"unknown field": `{"heightM":10,"code":"7KX9QM"}`,
		"not json":      `height`,
	} {
		if w := e.req("POST", stationPath(mine), b, withCookie(tok)); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	if n := e.countOp(account.OpStationSet); n != 0 {
		t.Fatalf("%d queued", n)
	}
}

// A clear-only edit needs no position: an owner withdraws their data from
// a node that no longer reports one (review PR#1095 F5). A hidden node
// still answers 404, and a set still needs the position.
func TestStation1018_ClearOnlyWithoutPosition(t *testing.T) {
	e, tok := stationEnv(t, nil, detailsOn(nil))
	nopos, hidden := pk789("4"), pk789("3")
	e.addPlacedNode(nopos, "Nowhere", false)
	e.addPlacedNode(hidden, "Hidden", false)
	e.linkFixture(lnkID(1), accAID, nopos, account.TierVerified, e.now)
	e.linkFixture(lnkID(2), accAID, hidden, account.TierSelfReported, e.now)
	e.srv.cfg.SetNodeBlacklist([]string{hidden})
	for _, b := range []string{`{"clear":true}`, `{"clearDetails":true}`, `{"clear":true,"clearDetails":true}`} {
		if w := e.req("POST", stationPath(nopos), b, withCookie(tok)); w.Code != http.StatusAccepted {
			t.Fatalf("clear %s: %d %s", b, w.Code, w.Body)
		}
		if c := e.lastQueued(account.OpStationSet); c.PubKey != nopos || c.Station == nil || !c.Station.ClearOnly() {
			t.Fatalf("queued %+v", c)
		}
		if w := e.req("POST", stationPath(hidden), b, withCookie(tok)); w.Code != http.StatusNotFound {
			t.Fatalf("hidden, clear %s: %d", b, w.Code)
		}
	}
	if w := e.req("POST", stationPath(nopos), `{"heightM":10,"clearDetails":true}`, withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("a set without a position: %d %s", w.Code, w.Body)
	}
	if n := e.countOp(account.OpStationSet); n != 3 {
		t.Fatalf("%d queued, want 3", n)
	}
}

// The site's switches: accounts and antenna claims on, station details for
// a details part.
func TestStation1018_EditSwitches(t *testing.T) {
	hill := pk789("1")
	setup := func(cc *antennaclaim.Config) (*acc1018Env, string) {
		e, tok := stationEnv(t, nil, cc)
		e.addPlacedNode(hill, "Hilltop", true)
		e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now)
		return e, tok
	}
	e, tok := setup(nil)
	if w := e.req("POST", stationPath(hill), `{"heightM":10}`, withCookie(tok)); w.Code != http.StatusForbidden {
		t.Fatalf("claims off: %d", w.Code)
	}
	e, tok = setup(claimsOn(nil))
	if w := e.req("POST", stationPath(hill), `{"details":{"antennaType":"omni"}}`, withCookie(tok)); w.Code != http.StatusForbidden {
		t.Fatalf("details off: %d", w.Code)
	}
	if w := e.req("POST", stationPath(hill), `{"heightM":10}`, withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("a height with details off: %d %s", w.Code, w.Body)
	}
	off := newAcc1018Env(t, accountAdminKey, nil)
	off.addNode(hill, "N", "repeater", true)
	if w := off.req("POST", stationPath(hill), `{"heightM":10}`); w.Code != http.StatusForbidden {
		t.Fatalf("accounts off: %d", w.Code)
	}
}

// The answer says why the edit will wait: probation (a new co-owner of a
// node that had an owner, within probationHours) or an open objection.
func TestStation1018_EditSaysWhyItWaits(t *testing.T) {
	// Probation is off by default; an operator turns it on with probationHours.
	e, tok := stationEnv(t, func(c *account.Config) { on := 72; c.ProbationHours = &on }, detailsOn(nil))
	hill, solo := pk789("1"), pk789("2")
	e.addPlacedNode(hill, "Hilltop", true)
	e.addPlacedNode(solo, "Solo", true)
	e.linkFixture(lnkID(1), accOtherAID, hill, account.TierVerified, e.now.Add(-48*time.Hour))
	e.linkFixture(lnkID(2), accAID, hill, account.TierSelfReported, e.now.Add(-time.Hour))
	e.linkFixture(lnkID(3), accAID, solo, account.TierSelfReported, e.now.Add(-time.Hour))
	review := func(pk string) string {
		t.Helper()
		w := e.req("POST", stationPath(pk), `{"heightM":10}`, withCookie(tok))
		if w.Code != http.StatusAccepted {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		var got AccountStationResponse
		json.Unmarshal(w.Body.Bytes(), &got)
		return got.Review
	}
	if r := review(hill); r != ReviewProbation {
		t.Fatalf("new co-owner: %q", r)
	}
	if r := review(solo); r != "" {
		t.Fatalf("first owner: %q", r)
	}
	h := e.history(tok, hill)
	if h.Review != ReviewProbation || h.ReviewUntil == nil || *h.ReviewUntil != e.now.Add(-time.Hour).Add(72*time.Hour).UnixMilli() {
		t.Fatalf("history review %q %v", h.Review, h.ReviewUntil)
	}
	// An upgrade does not start probation again: it ends where the first
	// link's window ends (review PR#1095 F3).
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'upgraded', ended_at = ?, ended_by = 'upgrade' WHERE link_id = ?`,
		e.now.UnixMilli(), lnkID(2)); err != nil {
		t.Fatal(err)
	}
	e.linkFixture(lnkID(4), accAID, hill, account.TierVerified, e.now)
	if r := review(hill); r != ReviewProbation {
		t.Fatalf("upgraded inside the window: %q", r)
	}
	if h := e.history(tok, hill); h.ReviewUntil == nil || *h.ReviewUntil != e.now.Add(-time.Hour).Add(72*time.Hour).UnixMilli() {
		t.Fatalf("after the upgrade, review until %v", h.ReviewUntil)
	}
	e.now = e.now.Add(72 * time.Hour)
	if r := review(hill); r != "" {
		t.Fatalf("after probation: %q", r)
	}
	if _, err := e.srv.db.conn.Exec(`INSERT INTO link_objections (objection_id, link_id, by_account, reason, status, created_at)
		VALUES (?, ?, ?, 'not_an_owner', 'open', ?)`, lnkID(9), lnkID(3), accOtherAID, e.now.UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if r := review(solo); r != ReviewObjection {
		t.Fatalf("objected: %q", r)
	}
	// The default (probationHours unset) is off, and so is an explicit 0.
	for name, mod := range map[string]func(*account.Config){
		"default": nil,
		"zero":    func(c *account.Config) { zero := 0; c.ProbationHours = &zero },
	} {
		e2, tok2 := stationEnv(t, mod, detailsOn(nil))
		e2.addPlacedNode(hill, "Hilltop", true)
		e2.linkFixture(lnkID(1), accOtherAID, hill, account.TierVerified, e2.now.Add(-48*time.Hour))
		e2.linkFixture(lnkID(2), accAID, hill, account.TierVerified, e2.now.Add(-time.Hour))
		if w := e2.req("POST", stationPath(hill), `{"heightM":10}`, withCookie(tok2)); !strings.Contains(w.Body.String(), `"requestId"`) || strings.Contains(w.Body.String(), "review") {
			t.Fatalf("probation off (%s): %s", name, w.Body)
		}
	}
}

// histRow is a claim row fixture for the change log.
type histRow struct {
	id, status, via, acc, link string
	at                         int64
	height                     float64
	inForce                    bool
	contactPublic, admin       string
}

func (e *acc1018Env) histFixture(pk string, r histRow) {
	e.t.Helper()
	var via, acc, link interface{}
	if r.via != "" {
		via = r.via
	}
	if r.acc != "" {
		acc, link = r.acc, r.link
	}
	detailsOp, typ, contact := interface{}(nil), interface{}(nil), interface{}(nil)
	if r.contactPublic != "" {
		detailsOp, typ, contact = "set", "omni", r.contactPublic
	}
	if _, err := e.srv.db.conn.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, height_m, height_op, details_op, antenna_type, contact_public,
		code, status, created_at, expires_at, proven_at, height_in_force, via, account_id, link_id)
		VALUES (?, ?, ?, 'set', ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)`, r.id, pk, r.height, detailsOp, typ, contact, r.status, r.at, r.at, r.at,
		r.inForce, via, acc, link); err != nil {
		e.t.Fatal(err)
	}
	if r.admin != "" {
		if _, err := e.srv.db.conn.Exec(`INSERT INTO node_claim_admin_contacts (request_id, contact) VALUES (?, ?)`, r.id, r.admin); err != nil {
			e.t.Fatal(err)
		}
	}
}

func (e *acc1018Env) history(tok, pk string) AccountStationHistoryResponse {
	e.t.Helper()
	w := e.req("GET", historyPath(pk), "", withCookie(tok))
	if w.Code != http.StatusOK {
		e.t.Fatalf("history: %d %s", w.Code, w.Body)
	}
	var h AccountStationHistoryResponse
	if err := json.Unmarshal(w.Body.Bytes(), &h); err != nil {
		e.t.Fatal(err)
	}
	return h
}

// The change log lists both co-owners' edits, newest first with the
// request id breaking a tie, labels the other owners as the owner card does,
// shows an advert claim and a former owner, leaves out pending and expired
// rows, and never carries the administrator contact.
func TestStation1018_HistoryListsBothCoOwners(t *testing.T) {
	e, tok := stationEnv(t, nil, detailsOn(nil))
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	third := strings.Repeat("7c", 16)
	seedAccount1129(e.t, e.srv.db.conn, third, pk789("9"), nil, 1)
	t0 := e.now.Add(-10 * time.Hour)
	e.linkFixture(lnkID(1), accOtherAID, hill, account.TierVerified, t0)
	e.linkFixture(lnkID(2), accAID, hill, account.TierSelfReported, t0.Add(-time.Hour)) // the viewer joined first: the labels skip them
	e.linkFixture(lnkID(3), third, hill, account.TierVerified, t0.Add(2*time.Hour))
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'left', ended_at = ? WHERE link_id = ?`, e.now.UnixMilli(), lnkID(3)); err != nil {
		t.Fatal(err)
	}
	ms := e.now.UnixMilli()
	e.histFixture(hill, histRow{id: "a000000000000001", status: "approved", at: ms - 5000, height: 7})
	e.histFixture(hill, histRow{id: "a000000000000002", status: "superseded", via: "link", acc: accOtherAID, link: lnkID(1), at: ms - 4000, height: 10, admin: "ZZADMINSECRET1"})
	e.histFixture(hill, histRow{id: "a000000000000003", status: "superseded", via: "link", acc: accAID, link: lnkID(2), at: ms - 3000, height: 11})
	e.histFixture(hill, histRow{id: "a000000000000005", status: "approved", via: "link", acc: accAID, link: lnkID(2), at: ms - 2000, height: 12, inForce: true, admin: "ZZADMINSECRET2"})
	e.histFixture(hill, histRow{id: "a000000000000004", status: "superseded", via: "link", acc: third, link: lnkID(3), at: ms - 2000, height: 9})
	e.histFixture(hill, histRow{id: "a000000000000006", status: "proven", via: "link", acc: accOtherAID, link: lnkID(1), at: ms - 1000, height: 13, contactPublic: "OZ1ABC", admin: "ZZADMINSECRET3"})
	e.histFixture(hill, histRow{id: "a000000000000009", status: "proven", via: "link", acc: accAID, link: lnkID(2), at: ms - 500, height: 14, contactPublic: "OZ9MINE"})
	e.histFixture(hill, histRow{id: "a000000000000007", status: "pending", at: ms, height: 99, admin: "ZZADMINSECRET4"})
	e.histFixture(hill, histRow{id: "a000000000000008", status: "expired", at: ms, height: 98})
	w := e.req("GET", historyPath(hill), "", withCookie(tok))
	if w.Code != http.StatusOK {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	body := w.Body.String()
	// "OZ1ABC" is a co-owner's public contact still waiting for review.
	// Only the viewer's own details edit that waits for review carries its
	// request id, a000000000000009 (#1145, review PR#1148 G1).
	for _, leak := range []string{"ZZADMIN", "contactAdmin", accOtherAID, third, lnkID(1), lnkID(3), "a000000000000001", "a000000000000002",
		"a000000000000003", "a000000000000004", "a000000000000005", "a000000000000006", "a000000000000007", "a000000000000008", "OZ1ABC"} {
		if strings.Contains(body, leak) {
			t.Fatalf("history carries %q: %s", leak, body)
		}
	}
	h := e.history(tok, hill)
	type got struct {
		by      string
		h       float64
		status  string
		inForce bool
		via     string
		tier    string
	}
	var list []got
	for _, x := range h.Entries {
		list = append(list, got{x.By, *x.HeightM, x.Status, x.InForce, x.Via, x.Tier})
	}
	want := []got{
		{"You", 14, "proven", false, "link", "self_reported"},
		{"Co-owner A", 13, "proven", false, "link", "verified"},
		{"You", 12, "approved", true, "link", "self_reported"},
		{"A former owner", 9, "superseded", false, "link", "verified"},
		{"You", 11, "superseded", false, "link", "self_reported"},
		{"Co-owner A", 10, "superseded", false, "link", "verified"},
		{"Advert claim", 7, "approved", false, "advert", ""},
	}
	if !reflect.DeepEqual(list, want) {
		t.Fatalf("history\n got %+v\nwant %+v", list, want)
	}
	if !h.Entries[2].Mine || h.Entries[1].Mine || h.Entries[1].Details == nil || h.Entries[1].Details.ContactPublic != "" {
		t.Fatalf("entries %+v", h.Entries[:3])
	}
	// The author sees their own contact while it waits.
	if !h.Entries[0].Mine || h.Entries[0].Details == nil || h.Entries[0].Details.ContactPublic != "OZ9MINE" || h.Entries[0].RequestID != "a000000000000009" {
		t.Fatalf("own entry %+v", h.Entries[0])
	}
}

// Only the node's owners read it; another account and a hidden node get
// 404, a signed-out browser 401.
func TestStation1018_HistoryOwnersOnly(t *testing.T) {
	e, tok := stationEnv(t, nil, detailsOn(nil))
	mine, theirs := pk789("1"), pk789("2")
	e.addPlacedNode(mine, "Mine", true)
	e.addPlacedNode(theirs, "Theirs", true)
	e.linkFixture(lnkID(1), accAID, mine, account.TierVerified, e.now)
	e.linkFixture(lnkID(2), accOtherAID, theirs, account.TierVerified, e.now)
	if w := e.req("GET", historyPath(mine), ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
	if w := e.req("GET", historyPath(theirs), "", withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("not an owner: %d", w.Code)
	}
	if w := e.req("GET", historyPath("zz"), "", withCookie(tok)); w.Code != http.StatusBadRequest {
		t.Fatalf("bad key: %d", w.Code)
	}
	e.srv.cfg.SetNodeBlacklist([]string{mine})
	if w := e.req("GET", historyPath(mine), "", withCookie(tok)); w.Code != http.StatusNotFound {
		t.Fatalf("hidden: %d", w.Code)
	}
}

// Reflection: no type of the two routes can carry the administrator
// contact, nor an account id or a link id of another owner.
func TestStation1018_HistoryTypesHaveNoAdminContact(t *testing.T) {
	for _, v := range []interface{}{AccountStationHistoryResponse{}, AccountStationResponse{}} {
		requestIDs := 0
		for _, tag := range jsonTags(reflect.TypeOf(v), map[reflect.Type]bool{}) {
			switch strings.ToLower(tag) {
			case "contactadmin", "accountid", "linkid", "requestid":
				if tag == "requestId" {
					requestIDs++
					continue
				}
				t.Errorf("%T can carry %s", v, tag)
			}
		}
		// requestId only where it is meant: the edit's own id in
		// AccountStationResponse, and in the change log only
		// AccountStationHistoryEntry.RequestID, given on the viewer's own
		// held details edit (#1145, review PR#1148 G1 and round-3 N1:
		// TestOwnerPhoto1145_HistoryGivesTheHeldEditsID). One each; any
		// other requestId in either route fails.
		if requestIDs != 1 {
			t.Errorf("%T carries %d requestId fields, want exactly 1", v, requestIDs)
		}
	}
	if f, ok := reflect.TypeOf(AccountStationHistoryEntry{}).FieldByName("RequestID"); !ok || f.Tag.Get("json") != "requestId,omitempty" {
		t.Error("the change log's one requestId is not AccountStationHistoryEntry.RequestID (omitempty)")
	}
	if f, ok := reflect.TypeOf(AccountStationResponse{}).FieldByName("RequestID"); !ok || strings.Split(f.Tag.Get("json"), ",")[0] != "requestId" {
		t.Error("the station answer's one requestId is not AccountStationResponse.RequestID")
	}
	// The walk must see what it is looking for.
	found := false
	for _, tag := range jsonTags(reflect.TypeOf(antennaclaim.DetailsInput{}), map[reflect.Type]bool{}) {
		found = found || tag == "contactAdmin"
	}
	if !found {
		t.Fatal("the walk misses DetailsInput.contactAdmin")
	}
}

// Once the ingestor applied an edit, the first "done" the owner's page
// reads drops the 30 s claim snapshots: the node page shows the new station
// data at once. Only a station edit's "done" does, and only once.
func TestStation1018_DoneShowsTheEditAtOnce(t *testing.T) {
	e, tok := stationEnv(t, nil, detailsOn(nil))
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now)
	station := func() *antennaclaim.StationDetails {
		t.Helper()
		w := e.req("GET", "/api/nodes/"+hill+"/station", "")
		var r NodeStationResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &r) != nil {
			t.Fatalf("station: %d %s", w.Code, w.Body)
		}
		return r.Details
	}
	if d := station(); d != nil {
		t.Fatalf("before: %+v", d)
	}
	w := e.req("POST", stationPath(hill), `{"details":{"antennaType":"yagi"}}`, withCookie(tok))
	var got AccountStationResponse
	if w.Code != http.StatusAccepted || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		t.Fatalf("edit: %d %s", w.Code, w.Body)
	}
	// What the ingestor writes for it.
	if _, err := e.srv.db.conn.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, details_op, antenna_type, code, status, created_at, expires_at,
		proven_at, proof_lat, proof_lon, reviewed_at, approved_by, details_in_force, via, account_id, link_id)
		VALUES (?, ?, 'set', 'yagi', '', 'approved', ?, ?, ?, 55.6761, 12.5683, ?, 'auto', 1, 'link', ?, ?)`,
		got.RequestID, hill, e.now.UnixMilli(), e.now.UnixMilli(), e.now.UnixMilli(), e.now.UnixMilli(), accAID, lnkID(1)); err != nil {
		t.Fatal(err)
	}
	if d := station(); d != nil {
		t.Fatalf("the snapshot is still the old one until done is read: %+v", d)
	}
	if err := e.svc.queue.CompleteValue(got.RequestID, account.Result{RequestID: got.RequestID, Status: account.RequestDone}); err != nil {
		t.Fatal(err)
	}
	if w := e.req("GET", "/api/account/requests/"+got.RequestID, ""); !strings.Contains(w.Body.String(), `"done"`) {
		t.Fatalf("status %s", w.Body)
	}
	if d := station(); d == nil || d.AntennaType != "yagi" {
		t.Fatalf("after done: %+v", d)
	}
	if e.svc.takeOwnerEdit(got.RequestID) {
		t.Fatal("the edit is remembered after its done was read")
	}
}
