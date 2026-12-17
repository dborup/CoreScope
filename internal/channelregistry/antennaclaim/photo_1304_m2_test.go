package antennaclaim

import (
	"fmt"
	"strings"
	"testing"
)

// #1304 M2 — the photo management ops in the claim queue: a verified
// owner's order, "make primary when approved" and remove (each with the
// account, its session generation and the node), and the administrator's
// approve-all for one node (no account). Validate is the shared gate; the
// ingestor runs it again on every file.

func TestPhoto1304M2_CommandValidate(t *testing.T) {
	const photo, other = "0123456789abcdef", "fedcba9876543210"
	pk := strings.Repeat("a", 64)
	aid := strings.Repeat("9a", 16)
	ok := map[string]Command{
		"order":                   {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoOrder, PubKey: pk, PhotoIDs: []string{other, photo}, AccountID: aid, AccountGen: 2},
		"primary-on-approve on":   {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoPrimaryOnApprove, PubKey: pk, PhotoID: photo, PrimaryOnApprove: true, AccountID: aid, AccountGen: 1},
		"primary-on-approve off":  {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoPrimaryOnApprove, PubKey: pk, PhotoID: photo, AccountID: aid, AccountGen: 1},
		"remove":                  {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoRemove, PubKey: pk, PhotoID: photo, AccountID: aid, AccountGen: 1},
		"approve all of one node": {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoApproveNode, PubKey: pk, PhotoIDs: []string{photo, other}},
	}
	for name, c := range ok {
		if err := c.Validate(); err != nil {
			t.Errorf("%s refused: %v", name, err)
		}
	}
	tenIDs := func(n int) []string {
		var ids []string
		for i := 0; i < n; i++ {
			ids = append(ids, fmt.Sprintf("%016x", 0xa0+i))
		}
		return ids
	}
	if c := ok["order"]; true {
		c.PhotoIDs = tenIDs(MaxPhotoMaxApprovedPerNode)
		if err := c.Validate(); err != nil {
			t.Errorf("order of %d refused: %v", MaxPhotoMaxApprovedPerNode, err)
		}
	}
	// #1304 M3 review F1: approve-all carries the shown pending photos, at
	// most the pending bound.
	if c := ok["approve all of one node"]; true {
		c.PhotoIDs = tenIDs(MaxPhotoMaxPendingPerNode)
		if err := c.Validate(); err != nil {
			t.Errorf("approve all of %d refused: %v", MaxPhotoMaxPendingPerNode, err)
		}
	}
	for name, tc := range map[string]struct {
		base string
		mod  func(c *Command)
	}{
		"order without account":         {"order", func(c *Command) { c.AccountID, c.AccountGen = "", 0 }},
		"order without generation":      {"order", func(c *Command) { c.AccountGen = 0 }},
		"order without node":            {"order", func(c *Command) { c.PubKey = "" }},
		"order with a bad node":         {"order", func(c *Command) { c.PubKey = strings.Repeat("A", 64) }},
		"order empty":                   {"order", func(c *Command) { c.PhotoIDs = nil }},
		"order with a duplicate":        {"order", func(c *Command) { c.PhotoIDs = []string{photo, other, photo} }},
		"order with a bad id":           {"order", func(c *Command) { c.PhotoIDs = []string{photo, "../../etc/passwd"} }},
		"order over the bound":          {"order", func(c *Command) { c.PhotoIDs = tenIDs(MaxPhotoMaxApprovedPerNode + 1) }},
		"order with a single photo id":  {"order", func(c *Command) { c.PhotoID = photo }},
		"order with primary flag":       {"order", func(c *Command) { c.PrimaryOnApprove = true }},
		"primary without account":       {"primary-on-approve on", func(c *Command) { c.AccountID, c.AccountGen = "", 0 }},
		"primary without photo":         {"primary-on-approve on", func(c *Command) { c.PhotoID = "" }},
		"primary without node":          {"primary-on-approve on", func(c *Command) { c.PubKey = "" }},
		"primary with an order":         {"primary-on-approve on", func(c *Command) { c.PhotoIDs = []string{photo} }},
		"remove without account":        {"remove", func(c *Command) { c.AccountID, c.AccountGen = "", 0 }},
		"remove without photo":          {"remove", func(c *Command) { c.PhotoID = "" }},
		"remove with a bad photo":       {"remove", func(c *Command) { c.PhotoID = "0123456789ABCDEF" }},
		"remove without node":           {"remove", func(c *Command) { c.PubKey = "" }},
		"remove with primary flag":      {"remove", func(c *Command) { c.PrimaryOnApprove = true }},
		"approve all with an account":   {"approve all of one node", func(c *Command) { c.AccountID, c.AccountGen = aid, 1 }},
		"approve all without node":      {"approve all of one node", func(c *Command) { c.PubKey = "" }},
		"approve all with a photo":      {"approve all of one node", func(c *Command) { c.PhotoID = photo }},
		"approve all without ids":       {"approve all of one node", func(c *Command) { c.PhotoIDs = nil }},
		"approve all with a duplicate":  {"approve all of one node", func(c *Command) { c.PhotoIDs = []string{photo, photo} }},
		"approve all with a bad id":     {"approve all of one node", func(c *Command) { c.PhotoIDs = []string{"../../etc/passwd"} }},
		"approve all over the bound":    {"approve all of one node", func(c *Command) { c.PhotoIDs = tenIDs(MaxPhotoMaxPendingPerNode + 1) }},
		"approve all with primary flag": {"approve all of one node", func(c *Command) { c.PrimaryOnApprove = true }},
	} {
		c := ok[tc.base]
		c.PhotoIDs = append([]string(nil), c.PhotoIDs...)
		tc.mod(&c)
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// The older photo ops take none of the new fields.
	for name, c := range map[string]Command{
		"approve with an order": {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoApprove, PhotoID: photo, PhotoIDs: []string{photo}},
		"reject with an order":  {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoReject, PhotoID: photo, PhotoIDs: []string{photo}},
		"submit with an order": {RequestID: photo, Op: OpPhotoSubmit, PhotoID: photo, ClaimID: "aaaaaaaaaaaaaaaa", Photo: validPhotoFiles(),
			PhotoIDs: []string{photo}},
	} {
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// PhotoOwnerLinkSQL is the owner part of PhotoOwnerUploadSQL for the
// management ops: an active verified link of the account, at that session
// generation, to the node. It names the link, for the change log.
func TestPhoto1304M2_OwnerLinkSQLShape(t *testing.T) {
	for _, want := range []string{"SELECT l.link_id", "l.account_id = ?", "a.session_gen = ?", "l.pubkey = ?", photoOwnerLinkWhere} {
		if !strings.Contains(PhotoOwnerLinkSQL, want) {
			t.Errorf("PhotoOwnerLinkSQL lacks %q", want)
		}
	}
	for _, want := range []string{"l.status = 'active'", "l.tier = 'verified'"} {
		if !strings.Contains(photoOwnerLinkWhere, want) {
			t.Errorf("the owner rule lacks %q", want)
		}
	}
	// One rule for the upload and the management ops.
	if !strings.Contains(PhotoOwnerUploadSQL, photoOwnerLinkWhere) {
		t.Error("PhotoOwnerUploadSQL does not share the owner rule")
	}
}

// The owner ops are exactly order, primary-on-approve and remove.
func TestPhoto1304M2_PhotoOwnerOp(t *testing.T) {
	for _, op := range []string{OpPhotoOrder, OpPhotoPrimaryOnApprove, OpPhotoRemove} {
		if !PhotoOwnerOp(op) {
			t.Errorf("%s is not an owner op", op)
		}
	}
	for _, op := range []string{OpPhotoSubmit, OpPhotoApprove, OpPhotoReject, OpPhotoApproveNode, OpClaim, OpApprove, ""} {
		if PhotoOwnerOp(op) {
			t.Errorf("%q is an owner op", op)
		}
	}
}

// PhotoOrderMatches is the one rule for an order's set, shared by the
// server's 409 and the ingestor's refusal: exactly the approved photos,
// each once, in any order.
func TestPhoto1304M2_PhotoOrderMatches(t *testing.T) {
	approved := []string{"a", "b", "c"}
	for name, tc := range map[string]struct {
		order []string
		want  bool
	}{
		"same order":  {[]string{"a", "b", "c"}, true},
		"new order":   {[]string{"c", "a", "b"}, true},
		"missing one": {[]string{"a", "b"}, false},
		"extra one":   {[]string{"a", "b", "c", "d"}, false},
		"swapped in":  {[]string{"a", "b", "d"}, false},
		"repeated":    {[]string{"a", "a", "b"}, false},
		"empty":       {nil, false},
	} {
		if got := PhotoOrderMatches(tc.order, approved); got != tc.want {
			t.Errorf("%s: %v, want %v", name, got, tc.want)
		}
	}
	// The set of a node with one photo, in a repeated-id disguise.
	if PhotoOrderMatches([]string{"a", "a"}, []string{"a", "b"}) {
		t.Error("a repeated id stands in for a missing one")
	}
}
