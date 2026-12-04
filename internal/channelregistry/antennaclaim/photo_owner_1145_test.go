package antennaclaim

import (
	"strings"
	"testing"
)

// #1145: an owner's upload carries the account and its session generation;
// only a photo submit may, and both come together.
func TestPhotoOwner1145_CommandValidate(t *testing.T) {
	const photo = "0123456789abcdef"
	const claim = "aaaaaaaaaaaaaaaa"
	aid := strings.Repeat("9a", 16)
	owner := Command{RequestID: photo, Op: OpPhotoSubmit, PhotoID: photo, ClaimID: claim, Photo: validPhotoFiles(), AccountID: aid, AccountGen: 3}
	if err := owner.Validate(); err != nil {
		t.Fatalf("owner submit refused: %v", err)
	}
	for name, mod := range map[string]func(c *Command){
		"account without generation": func(c *Command) { c.AccountGen = 0 },
		"generation without account": func(c *Command) { c.AccountID = "" },
		"negative generation":        func(c *Command) { c.AccountGen = -1 },
		"account id not hex":         func(c *Command) { c.AccountID = strings.Repeat("zz", 16) },
		"account id too short":       func(c *Command) { c.AccountID = "abc" },
		"account on an approve":      func(c *Command) { c.Op, c.RequestID, c.ClaimID, c.Photo = OpPhotoApprove, "bbbbbbbbbbbbbbbb", "", nil },
		"account on a reject":        func(c *Command) { c.Op, c.RequestID, c.ClaimID, c.Photo = OpPhotoReject, "bbbbbbbbbbbbbbbb", "", nil },
	} {
		c := owner
		mod(&c)
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	claimCmd := Command{RequestID: claim, Op: OpClaim, PubKey: strings.Repeat("a", 64), Code: "7KX9QM", AccountID: aid, AccountGen: 1}
	h := 10.0
	claimCmd.HeightM = &h
	if claimCmd.Validate() == nil {
		t.Error("account on a claim: accepted")
	}
}

// PhotoOwnerUploadSQL keeps the details-in-force rule of PhotoServableSQL
// and asks for an active verified link of the account with that session
// generation, and no upload window.
func TestPhotoOwner1145_SQLShape(t *testing.T) {
	for _, want := range []string{PhotoServableSQL, "l.tier = 'verified'", "l.status = 'active'", "a.session_gen = ?", "l.account_id = ?",
		"NOT EXISTS(SELECT 1 FROM node_antenna_claims h WHERE h.pubkey = node_antenna_claims.pubkey AND " + ownerDetailsHeldWhere} {
		if !strings.Contains(PhotoOwnerUploadSQL, want) {
			t.Errorf("PhotoOwnerUploadSQL lacks %q", want)
		}
	}
	if strings.Contains(PhotoOwnerUploadSQL, "proven_at") {
		t.Error("PhotoOwnerUploadSQL has a time window")
	}
	// Any claim that sets or clears details and waits blocks, a link edit
	// or an advert claim (owner decisions 2026-12-04 and 2026-12-05).
	if strings.Contains(ownerDetailsHeldWhere, "via") || strings.Contains(ownerDetailsHeldWhere, "account_id") {
		t.Errorf("the held rule is narrowed by who made the claim: %s", ownerDetailsHeldWhere)
	}
	if !strings.Contains(OwnerDetailsHeldSQL, ownerDetailsHeldWhere) {
		t.Error("the server's pre-check is not the shared rule")
	}
}
