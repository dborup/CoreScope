package main

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1018 M2d — station data through owner links, the writer side. A linked
// owner (verified or self-reported, owner decision 2026-12-02) edits the
// node's station data with no advert claim: every edit is a claim row with
// account_id, link_id and via = 'link'; the last write wins by created_at,
// then request_id; the whole edit, free text included, applies at once
// (owner decision 2026-12-03: only photos wait for the administrator); a new
// co-owner's probation and an open objection send the whole edit to review.

var probationOff = 0
var probationOn = 72

func stationRig(t *testing.T, probation *int) *linkRig {
	t.Helper()
	return newLinkRig(t, &account.Config{ProbationHours: probation})
}

func heightEdit(h float64) *antennaclaim.Edit { return &antennaclaim.Edit{HeightM: &h} }

func detailsEdit(d antennaclaim.StationDetails, admin string) *antennaclaim.Edit {
	return &antennaclaim.Edit{Details: &antennaclaim.DetailsInput{StationDetails: d, ContactAdmin: admin}}
}

// edit sends OpStationSet for node from aid with request id id (random
// when empty) and edit time at (the clock when 0).
func (r *linkRig) edit(aid string, node int, e *antennaclaim.Edit, id string, at int64) account.Result {
	r.t.Helper()
	if id == "" {
		id = r.id()
	}
	if at == 0 {
		at = r.clock.UnixMilli()
	}
	r.send(account.Command{RequestID: id, Op: account.OpStationSet, AccountID: aid, Gen: 1, PubKey: r.nodes[node].pk, Station: e, CreatedAt: at})
	res := r.res(id)
	r.clock = r.clock.Add(time.Second)
	return res
}

func (r *linkRig) mustEdit(aid string, node int, e *antennaclaim.Edit) string {
	r.t.Helper()
	id := r.id()
	if res := r.edit(aid, node, e, id, 0); res.Status != account.RequestDone {
		r.t.Fatalf("edit by %s: %+v", aid, res)
	}
	return id
}

type claimState struct {
	status, approvedBy, via, account, link string
	heightInForce, detailsInForce          bool
	contact                                string
}

func (r *linkRig) stationRow(id string) claimState {
	r.t.Helper()
	var c claimState
	var by, via, acc, link, contact sql.NullString
	if err := r.store.db.QueryRow(`SELECT status, approved_by, via, account_id, link_id, height_in_force, details_in_force, contact_public
		FROM node_antenna_claims WHERE request_id = ?`, id).Scan(&c.status, &by, &via, &acc, &link, &c.heightInForce, &c.detailsInForce, &contact); err != nil {
		r.t.Fatalf("claim %s: %v", id, err)
	}
	c.approvedBy, c.via, c.account, c.link, c.contact = by.String, via.String, acc.String, link.String, contact.String
	return c
}

// heightInForce is node i's height in force, or -1.
func (r *linkRig) heightInForce(i int) float64 {
	r.t.Helper()
	var h float64
	err := r.store.db.QueryRow(`SELECT height_m FROM node_antenna_claims WHERE pubkey = ? AND status = 'approved' AND height_in_force = 1`,
		r.nodes[i].pk).Scan(&h)
	if err == sql.ErrNoRows {
		return -1
	}
	if err != nil {
		r.t.Fatal(err)
	}
	return h
}

func (r *linkRig) detailsInForce(i int) (typ, contact string) {
	r.t.Helper()
	var t, c sql.NullString
	err := r.store.db.QueryRow(`SELECT antenna_type, contact_public FROM node_antenna_claims WHERE pubkey = ? AND status = 'approved' AND details_in_force = 1`,
		r.nodes[i].pk).Scan(&t, &c)
	if err != nil && err != sql.ErrNoRows {
		r.t.Fatal(err)
	}
	return t.String, c.String
}

// Two co-owners edit one after the other: the later edit is in force, and
// both rows stay, each naming its account and link.
func TestStation1018_LastWriteWinsAcrossCoOwners(t *testing.T) {
	r := stationRig(t, &probationOff)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	r.linked(b, 0)
	first := r.mustEdit(a, 0, heightEdit(10))
	if h := r.heightInForce(0); h != 10 {
		t.Fatalf("after a's edit: %v", h)
	}
	second := r.mustEdit(b, 0, heightEdit(12))
	if h := r.heightInForce(0); h != 12 {
		t.Fatalf("after b's edit: %v", h)
	}
	ca, cb := r.stationRow(first), r.stationRow(second)
	if ca.status != antennaclaim.StatusSuperseded || cb.status != antennaclaim.StatusApproved || cb.approvedBy != antennaclaim.ApprovedByAuto {
		t.Fatalf("rows %+v %+v", ca, cb)
	}
	if ca.via != account.ViaLink || ca.account != a || ca.link != r.linkID(a, 0) || cb.account != b || cb.link != r.linkID(b, 0) {
		t.Fatalf("who: %+v %+v", ca, cb)
	}
	if n := r.count(`SELECT COUNT(*) FROM node_antenna_claims WHERE pubkey = ? AND via = 'link'`, r.nodes[0].pk); n != 2 {
		t.Fatalf("%d link rows, want both edits kept", n)
	}
}

// An edit applied after a newer one (the queue's order is not the edit
// order) takes no part from it: last write wins by edit time.
func TestStation1018_AnOlderEditAppliedLaterLoses(t *testing.T) {
	r := stationRig(t, &probationOff)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	r.linked(b, 0)
	t0 := r.clock.UnixMilli()
	newer := r.id()
	if res := r.edit(b, 0, heightEdit(12), newer, t0+5000); res.Status != account.RequestDone {
		t.Fatal(res)
	}
	older := r.id()
	if res := r.edit(a, 0, &antennaclaim.Edit{HeightM: ptrF(10), Details: &antennaclaim.DetailsInput{StationDetails: antennaclaim.StationDetails{AntennaType: "yagi"}}}, older, t0); res.Status != account.RequestDone {
		t.Fatal(res)
	}
	if h := r.heightInForce(0); h != 12 {
		t.Fatalf("height %v, want the newer edit's 12", h)
	}
	// The older edit still takes the part the newer one did not carry.
	if typ, _ := r.detailsInForce(0); typ != "yagi" {
		t.Fatalf("details %q, want the older edit's, which nothing newer replaced", typ)
	}
	if c := r.stationRow(older); c.status != antennaclaim.StatusApproved || c.heightInForce || !c.detailsInForce {
		t.Fatalf("older edit %+v", c)
	}
	// One carrying only what a newer edit holds is superseded at once.
	oldest := r.id()
	if res := r.edit(a, 0, heightEdit(8), oldest, t0-1000); res.Status != account.RequestDone {
		t.Fatal(res)
	}
	if c := r.stationRow(oldest); c.status != antennaclaim.StatusSuperseded || c.heightInForce {
		t.Fatalf("oldest edit %+v", c)
	}
	if h := r.heightInForce(0); h != 12 {
		t.Fatalf("height %v", h)
	}
}

// The tie-break: two edits with the same edit time; the greater request id
// wins, whichever the ingestor applies first.
func TestStation1018_TieBreakByRequestID(t *testing.T) {
	for _, order := range []string{"low first", "high first"} {
		t.Run(order, func(t *testing.T) {
			r := stationRig(t, &probationOff)
			a, b := r.acct(1), r.acct(2)
			r.heard(0, advRepeater)
			r.linked(a, 0)
			r.linked(b, 0)
			at := r.clock.UnixMilli()
			low, high := strings.Repeat("1", 32), strings.Repeat("9", 32)
			if order == "low first" {
				r.edit(a, 0, heightEdit(10), low, at)
				r.edit(b, 0, heightEdit(12), high, at)
			} else {
				r.edit(b, 0, heightEdit(12), high, at)
				r.edit(a, 0, heightEdit(10), low, at)
			}
			if h := r.heightInForce(0); h != 12 {
				t.Fatalf("height %v, want the greater request id's 12", h)
			}
			if c := r.stationRow(low); c.status != antennaclaim.StatusSuperseded {
				t.Fatalf("low %+v", c)
			}
		})
	}
}

// Owner decision 2026-12-02: a self-reported owner (the one-click admin
// login) writes structured station data like a verified one: approved at
// once, by 'auto'.
func TestStation1018_SelfReportedStructuredFieldsAutoApproved(t *testing.T) {
	r := stationRig(t, nil)
	a := r.acct(1)
	r.heard(0, advRepeater)
	if res := r.adminLogin(a, 0); res.Status != account.RequestDone {
		t.Fatal(res)
	}
	gain, tx := 6.0, 22.0
	id := r.mustEdit(a, 0, &antennaclaim.Edit{HeightM: ptrF(18.5), Details: &antennaclaim.DetailsInput{StationDetails: antennaclaim.StationDetails{
		AntennaType: "omni", GainDBi: &gain, Hardware: "heltec-mesh-solar", TxPowerDbm: &tx, Power: []string{"mains"}, Installation: "mast"}}})
	c := r.stationRow(id)
	if c.status != antennaclaim.StatusApproved || c.approvedBy != antennaclaim.ApprovedByAuto || !c.heightInForce || !c.detailsInForce {
		t.Fatalf("self-reported edit %+v", c)
	}
	if h := r.heightInForce(0); h != 18.5 {
		t.Fatalf("height %v", h)
	}
	// The node page reads it: a position to serve it at.
	var lat sql.NullFloat64
	if err := r.store.db.QueryRow(`SELECT proof_lat FROM node_antenna_claims WHERE request_id = ?`, id).Scan(&lat); err != nil || !lat.Valid {
		t.Fatalf("no position on the row: %v %v", lat, err)
	}
}

// Probation: for probationHours after joining a node that already had an
// owner, a new co-owner's edits go to review whole, whatever the tier. The
// first owner is never on probation; after the window the new one is not.
func TestStation1018_ProbationForcesReview(t *testing.T) {
	for _, tier := range []string{account.TierVerified, account.TierSelfReported} {
		t.Run(tier, func(t *testing.T) {
			r := stationRig(t, &probationOn)
			a, b := r.acct(1), r.acct(2)
			r.heard(0, advRepeater)
			r.linked(a, 0)
			if tier == account.TierVerified {
				r.linked(b, 0)
			} else if res := r.adminLogin(b, 0); res.Status != account.RequestDone {
				t.Fatal(res)
			}
			r.mustEdit(a, 0, heightEdit(10))
			id := r.mustEdit(b, 0, heightEdit(30))
			if c := r.stationRow(id); c.status != antennaclaim.StatusProven || c.heightInForce || c.approvedBy != "" {
				t.Fatalf("on probation: %+v", c)
			}
			if h := r.heightInForce(0); h != 10 {
				t.Fatalf("height %v, want the first owner's 10 still", h)
			}
			if n := r.count(`SELECT needs_review FROM node_antenna_claims WHERE request_id = ?`, id); n != 1 {
				t.Fatal("not flagged for review")
			}
			// The administrator approves it through the claim queue.
			r.decide898(antennaclaim.OpApprove, id)
			if h := r.heightInForce(0); h != 30 {
				t.Fatalf("after approval: %v", h)
			}
			r.clock = r.clock.Add(time.Duration(probationOn) * time.Hour)
			later := r.mustEdit(b, 0, heightEdit(31))
			if c := r.stationRow(later); c.status != antennaclaim.StatusApproved {
				t.Fatalf("after probation: %+v", c)
			}
		})
	}
}

// The first owner of a node, and a co-owner who joined after every earlier
// owner had left, are not on probation. Probation is on here, or nothing
// would be tested: earlier links that had ended must not count (review
// PR#1095 F4).
func TestStation1018_NoProbationWithoutAnEarlierOwner(t *testing.T) {
	r := stationRig(t, &probationOn)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	if c := r.stationRow(r.mustEdit(a, 0, heightEdit(10))); c.status != antennaclaim.StatusApproved {
		t.Fatalf("first owner: %+v", c)
	}
	// A co-owner joining later puts the first owner on no probation.
	c3 := r.acct(3)
	r.linked(c3, 0)
	if c := r.stationRow(r.mustEdit(a, 0, heightEdit(10.5))); c.status != antennaclaim.StatusApproved {
		t.Fatalf("first owner after a co-owner joined: %+v", c)
	}
	r.cmd(account.Command{Op: account.OpLeave, AccountID: c3, PubKey: r.nodes[0].pk})
	r.cmd(account.Command{Op: account.OpLeave, AccountID: a, PubKey: r.nodes[0].pk})
	r.linked(b, 0)
	if c := r.stationRow(r.mustEdit(b, 0, heightEdit(11))); c.status != antennaclaim.StatusApproved {
		t.Fatalf("after the earlier owner left: %+v", c)
	}
}

// Probation counts from when the account joined the node, not from its
// newest link: proving a self-reported link by advert (the M2a upgrade)
// does not start it again (review PR#1095 F3), and does not end it early.
func TestStation1018_ProbationSurvivesUpgrade(t *testing.T) {
	r := stationRig(t, &probationOn)
	a, b, c := r.acct(1), r.acct(2), r.acct(3)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	if res := r.adminLogin(b, 0); res.Status != account.RequestDone {
		t.Fatal(res)
	}
	if res := r.adminLogin(c, 0); res.Status != account.RequestDone {
		t.Fatal(res)
	}
	// c upgrades inside the window: still on probation, until the window
	// from its first link ends.
	r.linked(c, 0)
	if st := r.stationRow(r.mustEdit(c, 0, heightEdit(9))); st.status != antennaclaim.StatusProven {
		t.Fatalf("upgraded inside the window: %+v", st)
	}
	// b upgrades long after its window: no new probation.
	r.clock = r.clock.Add(100 * time.Hour)
	r.linked(b, 0)
	if st := r.stationRow(r.mustEdit(b, 0, heightEdit(10))); st.status != antennaclaim.StatusApproved {
		t.Fatalf("upgraded after the window: %+v", st)
	}
	if st := r.stationRow(r.mustEdit(c, 0, heightEdit(11))); st.status != antennaclaim.StatusApproved {
		t.Fatalf("window from the first link over: %+v", st)
	}
	// c leaves and joins again later while a is still an owner: a real
	// re-join, so probation starts again from the new link. Only a link
	// ended at the very millisecond the next one was made (an upgrade)
	// continues the chain (review PR#1095 N3).
	r.cmd(account.Command{Op: account.OpLeave, AccountID: c, PubKey: r.nodes[0].pk})
	r.clock = r.clock.Add(time.Hour)
	r.linked(c, 0)
	if st := r.stationRow(r.mustEdit(c, 0, heightEdit(12))); st.status != antennaclaim.StatusProven {
		t.Fatalf("re-joined after leaving: %+v", st)
	}
}

// An open objection follows the objected owner's link when they prove it
// by advert (review PR#1095 F1): their edits still wait for review, and an
// administrator upholding the objection removes the new link.
func TestStation1018_ObjectionSurvivesUpgrade(t *testing.T) {
	r := stationRig(t, &probationOff)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	if res := r.adminLogin(b, 0); res.Status != account.RequestDone {
		t.Fatal(res)
	}
	if res := r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: r.linkID(b, 0), Reason: account.ObjectionDefaultPassword}); res.Status != account.RequestDone {
		t.Fatalf("objection: %+v", res)
	}
	obj := r.objection(a, r.linkID(b, 0))
	r.linked(b, 0) // the upgrade: a new verified link
	if st := r.stationRow(r.mustEdit(b, 0, heightEdit(30))); st.status != antennaclaim.StatusProven {
		t.Fatalf("after the upgrade, with the objection open: %+v", st)
	}
	if h := r.heightInForce(0); h != -1 {
		t.Fatalf("height in force %v", h)
	}
	if res := r.cmd(account.Command{Op: account.OpAdminObjectionDecide, ObjectionID: obj, Decision: account.ObjectionUpheld}); res.Status != account.RequestDone {
		t.Fatalf("uphold: %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE account_id = ? AND status = 'active'`, b); n != 0 {
		t.Fatalf("upholding left %d active links of the objected owner", n)
	}
}

// An open objection is about an account owning a node, so leaving and
// linking again does not escape it (review PR#1095 N2), whether the new
// link comes from a code proof at once or from an admin login after the
// day's cooldown: the next edit waits for review, and an uphold removes the
// new link.
func TestStation1018_ObjectionSurvivesLeaveAndRelink(t *testing.T) {
	for _, how := range []string{"code proof", "admin login"} {
		t.Run(how, func(t *testing.T) {
			r := stationRig(t, &probationOff)
			a, b := r.acct(1), r.acct(2)
			r.heard(0, advRepeater)
			r.linked(a, 0)
			if res := r.adminLogin(b, 0); res.Status != account.RequestDone {
				t.Fatal(res)
			}
			if res := r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: r.linkID(b, 0), Reason: account.ObjectionNotAnOwner}); res.Status != account.RequestDone {
				t.Fatalf("objection: %+v", res)
			}
			obj := r.objection(a, r.linkID(b, 0))
			if res := r.cmd(account.Command{Op: account.OpLeave, AccountID: b, PubKey: r.nodes[0].pk}); res.Status != account.RequestDone {
				t.Fatalf("leave: %+v", res)
			}
			if how == "code proof" {
				r.linked(b, 0)
			} else {
				r.clock = r.clock.Add(25 * time.Hour)
				if res := r.adminLogin(b, 0); res.Status != account.RequestDone {
					t.Fatalf("admin login again: %+v", res)
				}
			}
			newLink := r.linkID(b, 0)
			if n := r.count(`SELECT COUNT(*) FROM link_objections WHERE objection_id = ? AND link_id = ? AND status = 'open'`, obj, newLink); n != 1 {
				t.Fatalf("the open objection is not on the new link (%d)", n)
			}
			if st := r.stationRow(r.mustEdit(b, 0, heightEdit(30))); st.status != antennaclaim.StatusProven {
				t.Fatalf("relinked with the objection open: %+v", st)
			}
			if h := r.heightInForce(0); h != -1 {
				t.Fatalf("height in force %v", h)
			}
			if res := r.cmd(account.Command{Op: account.OpAdminObjectionDecide, ObjectionID: obj, Decision: account.ObjectionUpheld}); res.Status != account.RequestDone {
				t.Fatalf("uphold: %+v", res)
			}
			if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE account_id = ? AND status = 'active'`, b); n != 0 {
				t.Fatalf("upholding left %d active links of the objected owner", n)
			}
		})
	}
}

// An open objection against an owner's link sends their edits to review,
// verified or self-reported; once withdrawn, they apply again.
func TestStation1018_ObjectionForcesReview(t *testing.T) {
	for _, tier := range []string{account.TierVerified, account.TierSelfReported} {
		t.Run(tier, func(t *testing.T) {
			r := stationRig(t, &probationOff)
			a, b := r.acct(1), r.acct(2)
			r.heard(0, advRepeater)
			r.linked(a, 0)
			if tier == account.TierVerified {
				r.linked(b, 0)
			} else {
				r.adminLogin(b, 0)
			}
			if res := r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: r.linkID(b, 0), Reason: account.ObjectionNotAnOwner}); res.Status != account.RequestDone {
				t.Fatalf("objection: %+v", res)
			}
			obj := r.objection(a, r.linkID(b, 0))
			id := r.mustEdit(b, 0, heightEdit(30))
			if c := r.stationRow(id); c.status != antennaclaim.StatusProven {
				t.Fatalf("with an open objection: %+v", c)
			}
			if h := r.heightInForce(0); h != -1 {
				t.Fatalf("height in force %v", h)
			}
			if res := r.cmd(account.Command{Op: account.OpObjectionWithdraw, AccountID: a, ObjectionID: obj}); res.Status != account.RequestDone {
				t.Fatal(res)
			}
			if c := r.stationRow(r.mustEdit(b, 0, heightEdit(31))); c.status != antennaclaim.StatusApproved {
				t.Fatalf("after the withdrawal: %+v", c)
			}
		})
	}
}

// Owner decision 2026-12-03: nothing in an owner's station edit waits for
// the administrator except photos. An edit with a new public contact and a
// hardware model typed under "other" is one row, approved by 'auto' and in
// force at once, for both tiers; a new contact replacing one in force too.
// The admin contact stays admin-only, on that one row.
func TestStation1018_FreeTextApprovedWithTheEdit(t *testing.T) {
	for _, tier := range []string{account.TierVerified, account.TierSelfReported} {
		t.Run(tier, func(t *testing.T) {
			r := stationRig(t, nil)
			a := r.acct(1)
			r.heard(0, advRepeater)
			if tier == account.TierVerified {
				r.linked(a, 0)
			} else if res := r.adminLogin(a, 0); res.Status != account.RequestDone {
				t.Fatal(res)
			}
			pk := r.nodes[0].pk
			id := r.mustEdit(a, 0, detailsEdit(antennaclaim.StationDetails{AntennaType: "yagi", Hardware: "other", HardwareModel: "Homebrew 1", ContactPublic: "OZ1ABC"}, "ring me"))
			c := r.stationRow(id)
			if c.status != antennaclaim.StatusApproved || c.approvedBy != antennaclaim.ApprovedByAuto || !c.detailsInForce || c.contact != "OZ1ABC" || c.via != account.ViaLink || c.account != a {
				t.Fatalf("edit with free text %+v", c)
			}
			if n := r.count(`SELECT COUNT(*) FROM node_antenna_claims WHERE pubkey = ?`, pk); n != 1 {
				t.Fatalf("%d rows for one edit, want one", n)
			}
			if n := r.count(`SELECT COUNT(*) FROM node_antenna_claims WHERE pubkey = ? AND (status = 'proven' OR needs_review = 1)`, pk); n != 0 {
				t.Fatalf("%d rows wait for the administrator", n)
			}
			if typ, contact := r.detailsInForce(0); typ != "yagi" || contact != "OZ1ABC" {
				t.Fatalf("in force %q %q", typ, contact)
			}
			var model sql.NullString
			if err := r.store.db.QueryRow(`SELECT hardware_model FROM node_antenna_claims WHERE request_id = ?`, id).Scan(&model); err != nil || model.String != "Homebrew 1" {
				t.Fatalf("model %v %v", model, err)
			}
			if n := r.count(`SELECT COUNT(*) FROM node_claim_admin_contacts WHERE contact = 'ring me'`); n != 1 {
				t.Fatalf("admin contact on %d rows", n)
			}
			// A new contact replacing the one in force applies at once too.
			next := r.mustEdit(a, 0, detailsEdit(antennaclaim.StationDetails{AntennaType: "panel", ContactPublic: "OZ2XYZ"}, ""))
			if c := r.stationRow(next); c.status != antennaclaim.StatusApproved || !c.detailsInForce {
				t.Fatalf("new contact %+v", c)
			}
			if typ, contact := r.detailsInForce(0); typ != "panel" || contact != "OZ2XYZ" {
				t.Fatalf("after the new contact %q %q", typ, contact)
			}
			if n := r.count(`SELECT COUNT(*) FROM node_antenna_claims WHERE pubkey = ?`, pk); n != 2 {
				t.Fatalf("%d rows after two edits", n)
			}
		})
	}
}

// Probation and an open objection still send the whole edit, free text
// included, to review as one row: nothing of it is in force until the
// administrator approves it, and then all of it is.
func TestStation1018_FreeTextUnderReviewWaitsWhole(t *testing.T) {
	for _, why := range []string{"probation", "objection"} {
		t.Run(why, func(t *testing.T) {
			p := probationOff
			if why == "probation" {
				p = probationOn
			}
			r := stationRig(t, &p)
			a, b := r.acct(1), r.acct(2)
			r.heard(0, advRepeater)
			r.linked(a, 0)
			r.linked(b, 0)
			if why == "objection" {
				if res := r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: r.linkID(b, 0), Reason: account.ObjectionNotAnOwner}); res.Status != account.RequestDone {
					t.Fatalf("objection: %+v", res)
				}
			}
			pk := r.nodes[0].pk
			id := r.mustEdit(b, 0, detailsEdit(antennaclaim.StationDetails{AntennaType: "yagi", ContactPublic: "OZ1ABC"}, ""))
			if c := r.stationRow(id); c.status != antennaclaim.StatusProven || c.detailsInForce || c.contact != "OZ1ABC" || c.approvedBy != "" {
				t.Fatalf("under %s: %+v", why, c)
			}
			if n := r.count(`SELECT COUNT(*) FROM node_antenna_claims WHERE pubkey = ?`, pk); n != 1 {
				t.Fatalf("%d rows, want the whole edit as one", n)
			}
			if typ, contact := r.detailsInForce(0); typ != "" || contact != "" {
				t.Fatalf("in force before review %q %q", typ, contact)
			}
			r.decide898(antennaclaim.OpApprove, id)
			if typ, contact := r.detailsInForce(0); typ != "yagi" || contact != "OZ1ABC" {
				t.Fatalf("after approval %q %q", typ, contact)
			}
		})
	}
}

// Only an active owner of the node edits; a node without a position takes
// no values (only clears); a node's link edits per day are bounded; a
// replayed command adds nothing.
func TestStation1018_Refusals(t *testing.T) {
	r := stationRig(t, &probationOff)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.heard(1, advRepeater)
	r.linked(a, 0)
	if res := r.edit(b, 0, heightEdit(10), "", 0); res.Status != account.RequestError || res.Error != errNotAnOwner.Error() {
		t.Fatalf("not an owner: %+v", res)
	}
	if res := r.edit(a, 1, heightEdit(10), "", 0); res.Status != account.RequestError || res.Error != errNotAnOwner.Error() {
		t.Fatalf("another node: %+v", res)
	}
	if res := r.cmd(account.Command{Op: account.OpStationSet, AccountID: a, Gen: 2, PubKey: r.nodes[0].pk, Station: heightEdit(10)}); res.Error != errSessionEnded.Error() {
		t.Fatalf("old generation: %+v", res)
	}
	if _, err := r.store.db.Exec(`UPDATE nodes SET lat = NULL, lon = NULL WHERE public_key = ?`, r.nodes[0].pk); err != nil {
		t.Fatal(err)
	}
	if res := r.edit(a, 0, heightEdit(10), "", 0); res.Status != account.RequestError || res.Error != errNoPosition.Error() {
		t.Fatalf("no position: %+v", res)
	}
	if res := r.edit(a, 0, &antennaclaim.Edit{Clear: true}, "", 0); res.Status != account.RequestDone {
		t.Fatalf("a clear needs no position: %+v", res)
	}
	if _, err := r.store.db.Exec(`UPDATE nodes SET lat = ?, lon = ? WHERE public_key = ?`, claimLat, claimLon, r.nodes[0].pk); err != nil {
		t.Fatal(err)
	}
	// Replay: the same command applied twice is one row.
	cmd := account.Command{RequestID: strings.Repeat("e", 32), Op: account.OpStationSet, AccountID: a, Gen: 1, PubKey: r.nodes[0].pk,
		Station: heightEdit(15), CreatedAt: r.clock.UnixMilli()}
	for i := 0; i < 2; i++ {
		if _, err := r.store.applyAccountWrite(context.Background(), cmd, r.acc.limits, r.clock.UnixMilli()); err != nil {
			t.Fatalf("apply %d: %v", i, err)
		}
	}
	if n := r.count(`SELECT COUNT(*) FROM node_antenna_claims WHERE request_id = ?`, cmd.RequestID); n != 1 {
		t.Fatalf("%d rows after a replay", n)
	}
	// The per-node day bound, all owners together.
	for i := r.count(`SELECT COUNT(*) FROM node_antenna_claims WHERE pubkey = ? AND via = 'link'`, r.nodes[0].pk); i < account.MaxStationEditsPerNodePerDay; i++ {
		if _, err := r.store.db.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, height_m, height_op, code, status, created_at, expires_at, via, account_id, link_id)
			VALUES (?, ?, 1, 'set', '', 'superseded', ?, ?, 'link', ?, ?)`, fmt.Sprintf("%032x", 0xf00000+i), r.nodes[0].pk, r.clock.UnixMilli(), r.clock.UnixMilli(), a, r.linkID(a, 0)); err != nil {
			t.Fatal(err)
		}
	}
	if res := r.edit(a, 0, heightEdit(10), "", 0); res.Status != account.RequestError || res.Error != errTooManyEdits.Error() {
		t.Fatalf("over the day bound: %+v", res)
	}
	r.clock = r.clock.Add(25 * time.Hour)
	if res := r.edit(a, 0, heightEdit(10), "", 0); res.Status != account.RequestDone {
		t.Fatalf("next day: %+v", res)
	}
}

// A direct advert claim is unchanged: no via, no account, no link.
func TestStation1018_AdvertClaimUnchanged(t *testing.T) {
	r := stationRig(t, nil)
	r.claim("1111111111111111", 12, "7KX9QM")
	var via, acc sql.NullString
	if err := r.store.db.QueryRow(`SELECT via, account_id FROM node_antenna_claims WHERE request_id = '1111111111111111'`).Scan(&via, &acc); err != nil {
		t.Fatal(err)
	}
	if via.Valid || acc.Valid {
		t.Fatalf("advert claim via=%v account=%v", via, acc)
	}
}

func ptrF(f float64) *float64 { return &f }

// The default is off: a new co-owner's edit applies at once, with no
// probationHours in the config.
func TestStation1018_ProbationOffByDefault(t *testing.T) {
	r := stationRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	r.linked(b, 0)
	r.mustEdit(a, 0, heightEdit(10))
	id := r.mustEdit(b, 0, heightEdit(30))
	if c := r.stationRow(id); !c.heightInForce {
		t.Fatalf("default config held a co-owner's edit: %+v", c)
	}
	if h := r.heightInForce(0); h != 30 {
		t.Fatalf("height %v, want 30", h)
	}
}
