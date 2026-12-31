package account

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1018 M2a — linking repeaters and room servers to accounts: the shared
// command rules and limits.

var (
	lnkAID  = strings.Repeat("ab", 16)
	lnkPK   = strings.Repeat("c1", 32)
	lnkPK2  = strings.Repeat("c2", 32)
	lnkLink = strings.Repeat("d4", 16)
	lnkObj  = strings.Repeat("e5", 16)
	lnkNote = strings.Repeat("n", 16)
)

func lnkCmd(op string) Command {
	c := Command{RequestID: strings.Repeat("1", 16), Op: op, AccountID: lnkAID, Gen: 1, CreatedAt: 1}
	switch op {
	case OpLink:
		c.Code, c.PubKeys = "3HQ7ZB", []string{lnkPK, lnkPK2}
	case OpLeave:
		c.PubKey = lnkPK
	case OpLinkAdminLogin:
		perms, fw := PermACLAdmin, 2
		c.PubKey, c.Perms, c.FwLevel = lnkPK, &perms, &fw
	case OpLinkVisibility:
		on := true
		c.PubKey, c.ShowPublic = lnkPK, &on
	case OpNoticesRead:
		c.NoticeID = lnkLink
	case OpObject:
		c.LinkID, c.Reason = lnkLink, ObjectionNotAnOwner
	case OpObjectionWithdraw:
		c.ObjectionID = lnkObj
	case OpStationSet:
		h := 12.5
		c.PubKey, c.Station = lnkPK, &antennaclaim.Edit{HeightM: &h}
	case OpAdminKeyReport:
		c.PubKey, c.AdminKey, c.KeyStatus = lnkPK, lnkPK2, KeyPending
	case OpAccessListReport:
		c.PubKey, c.AccessList = lnkPK, "aabbccddeeff03"
	case OpSuccessionAdd:
		c.OldPubKey, c.PubKey = lnkPK, lnkPK2
	case OpSuccessionRemove:
		c.SuccessionID = lnkLink
	case OpAdminLinkRemove:
		c.AccountID, c.Gen, c.LinkID = "", 0, lnkLink
	case OpAdminObjectionDecide:
		c.AccountID, c.Gen, c.ObjectionID, c.Decision = "", 0, lnkObj, ObjectionUpheld
	}
	return c
}

func TestLinks1018_ValidCommands(t *testing.T) {
	for _, op := range []string{OpLink, OpLeave, OpLinkAdminLogin, OpLinkVisibility, OpNoticesRead, OpObject, OpObjectionWithdraw,
		OpAdminLinkRemove, OpAdminObjectionDecide} {
		if err := lnkCmd(op).Validate(); err != nil {
			t.Errorf("%s: %v", op, err)
		}
	}
	c := lnkCmd(OpObject)
	c.Note = &lnkNote
	if err := c.Validate(); err != nil {
		t.Errorf("object with a note: %v", err)
	}
	// #1114: an opt-in under the owner-list label.
	c = lnkCmd(OpLinkVisibility)
	c.Consent = ConsentOwnerList
	if err := c.Validate(); err != nil {
		t.Errorf("visibility under the owner-list label: %v", err)
	}
	// The firmware level is optional: a node may not report one.
	c = lnkCmd(OpLinkAdminLogin)
	c.FwLevel = nil
	if err := c.Validate(); err != nil {
		t.Errorf("admin-login link without a firmware level: %v", err)
	}
	// Admin is the role bits; the higher bits are other ACL flags.
	c = lnkCmd(OpLinkAdminLogin)
	perms := 0x80 | PermACLAdmin
	c.Perms = &perms
	if err := c.Validate(); err != nil {
		t.Errorf("admin-login link with other ACL bits: %v", err)
	}
}

// #1018 M2b (owner decision 2026-12-02): an admin login to the node is the
// proof of the one-click link. The command carries the login answer's
// permissions, which must be the admin role, and nothing a code link has.
func TestLinks1018_AdminLoginLinkCommand(t *testing.T) {
	bad := func(name string, c Command) {
		t.Helper()
		if c.Validate() == nil {
			t.Errorf("%s: accepted %+v", name, c)
		}
	}
	for _, role := range []int{0, 1, 2} { // guest, read-only, read-write (src/helpers/ClientACL.h)
		c := lnkCmd(OpLinkAdminLogin)
		p := role
		c.Perms = &p
		bad(fmt.Sprintf("role %d", role), c)
	}
	for _, v := range []int{-1, 256} {
		c := lnkCmd(OpLinkAdminLogin)
		p := v
		c.Perms = &p
		bad(fmt.Sprintf("perms %d", v), c)
		c = lnkCmd(OpLinkAdminLogin)
		c.FwLevel = &p
		bad(fmt.Sprintf("fw level %d", v), c)
	}
	c := lnkCmd(OpLinkAdminLogin)
	c.Perms = nil
	bad("no permissions", c)
	c = lnkCmd(OpLinkAdminLogin)
	c.PubKey = "zz"
	bad("bad key", c)
	c = lnkCmd(OpLinkAdminLogin)
	c.Code = "3HQ7ZB"
	bad("with a code", c)
	c = lnkCmd(OpLinkAdminLogin)
	c.PubKeys = []string{lnkPK}
	bad("with a node list", c)
	c = lnkCmd(OpLinkAdminLogin)
	c.AccountID = ""
	bad("without an account", c)
	// Only this op carries a login answer.
	perms := PermACLAdmin
	c = lnkCmd(OpLeave)
	c.Perms = &perms
	bad("leave with permissions", c)
	c = lnkCmd(OpLink)
	c.FwLevel = &perms
	bad("code link with a firmware level", c)
	if !AdminPerms(3) || !AdminPerms(0x83) || AdminPerms(2) || AdminPerms(0) || AdminPerms(-1) || AdminPerms(0x103) {
		t.Error("AdminPerms")
	}
	found := false
	for _, op := range AccountOps() {
		found = found || op == OpLinkAdminLogin
	}
	if !found || IsAdminOp(OpLinkAdminLogin) || SkipsWriteBudget(OpLinkAdminLogin) {
		t.Error("an account op, charged like any other write")
	}
}

func TestLinks1018_InvalidCommands(t *testing.T) {
	bad := func(name string, c Command) {
		t.Helper()
		if c.Validate() == nil {
			t.Errorf("%s: accepted %+v", name, c)
		}
	}
	c := lnkCmd(OpLink)
	c.PubKeys = nil
	bad("link without nodes", c)
	c = lnkCmd(OpLink)
	c.PubKeys = []string{lnkPK, lnkPK}
	bad("link with a duplicate", c)
	c = lnkCmd(OpLink)
	c.PubKeys = make([]string, HardMaxNodesPerCode+1)
	for i := range c.PubKeys {
		c.PubKeys[i] = strings.Repeat("0", 60) + string("0123456789abcdef"[i%16]) + string("0123456789abcdef"[i/16%16]) + "aa"
	}
	bad("link over the hard cap", c)
	c = lnkCmd(OpLink)
	c.Code = "abc"
	bad("link with a bad code", c)
	c = lnkCmd(OpLink)
	c.PubKeys = []string{strings.ToUpper(lnkPK)}
	bad("link with an upper-case key", c)
	c = lnkCmd(OpLink)
	c.Gen = 0
	bad("link without a generation", c)
	c = lnkCmd(OpLink)
	c.RedeemHash = strings.Repeat("a", 64)
	bad("link with a redeem hash", c)

	c = lnkCmd(OpLeave)
	c.PubKey = ""
	bad("leave without a node", c)
	c = lnkCmd(OpLinkVisibility)
	c.ShowPublic = nil
	bad("visibility without a value", c)
	// #1114: the consent label is ConsentNodeCount or ConsentOwnerList, and
	// an opt-out carries none.
	c = lnkCmd(OpLinkVisibility)
	c.Consent = ConsentOwnerList + 1
	bad("visibility under an unknown label", c)
	c = lnkCmd(OpLinkVisibility)
	c.Consent = -1
	bad("visibility under a negative label", c)
	off := false
	c = lnkCmd(OpLinkVisibility)
	c.ShowPublic, c.Consent = &off, ConsentOwnerList
	bad("an opt-out with a consent label", c)
	c = lnkCmd(OpLeave)
	c.Consent = ConsentOwnerList
	bad("leave with a consent label", c)
	c = lnkCmd(OpNoticesRead)
	c.NoticeID = "x"
	bad("notices-read with a bad id", c)

	c = lnkCmd(OpObject)
	c.Reason = "spite"
	bad("object with an unknown reason", c)
	long := strings.Repeat("x", MaxObjectionNoteRunes+1)
	c = lnkCmd(OpObject)
	c.Note = &long
	bad("object with a long note", c)
	ctl := "a\x07b"
	c = lnkCmd(OpObject)
	c.Note = &ctl
	bad("object with a control character", c)
	c = lnkCmd(OpObject)
	c.LinkID = ""
	bad("object without a link", c)

	c = lnkCmd(OpAdminLinkRemove)
	c.AccountID, c.Gen = lnkAID, 1
	bad("admin remove from an account", c)
	c = lnkCmd(OpAdminObjectionDecide)
	c.Decision = ObjectionWithdrawn
	bad("admin decide: withdrawn", c)
	c = lnkCmd(OpAdminObjectionDecide)
	c.Decision = ""
	bad("admin decide without a decision", c)
}

// No owner can remove another owner (owner decision 2026-11-29, rule 3):
// of the ops an account can send, only OpObject names another owner's link,
// and it only asks the administrator. OpLeave names a node, never a link, so
// it can only end the sender's own link. Checked by reflection over every
// field Command has, so a field added later is covered too.
func TestLinks1018_NoAccountOpNamesAnotherOwnersLink(t *testing.T) {
	typ := reflect.TypeOf(Command{})
	for _, op := range AccountOps() {
		base := lnkCmd(op)
		if op == OpLogin || op == OpRedeem || strings.HasPrefix(op, "my-node") || op == OpProfileSet || op == OpSignOutAll || op == OpDelete || op == OpSignInTouch {
			base = m1Valid(op)
		}
		if strings.HasPrefix(op, "identity-") {
			base = idCmd(op)
		}
		if strings.HasPrefix(op, "passkey-") {
			base = pkCmd(op)
		}
		if err := base.Validate(); err != nil {
			t.Fatalf("%s: the base command is invalid: %v", op, err)
		}
		withLink := base
		withLink.LinkID = lnkLink
		if (withLink.Validate() == nil) != (op == OpObject) {
			t.Errorf("%s: a link id is accepted=%v, want only for %s", op, withLink.Validate() == nil, OpObject)
		}
		for i := 0; i < typ.NumField(); i++ {
			f := typ.Field(i)
			if f.Name == "LinkID" || f.Name == "ObjectionID" {
				continue
			}
			if strings.Contains(strings.ToLower(f.Name), "link") && f.Name != "PubKeys" {
				t.Errorf("Command.%s: a new field naming a link needs a rule here", f.Name)
			}
		}
	}
	for _, op := range AccountOps() {
		if op == OpAdminLinkRemove || op == OpAdminObjectionDecide {
			t.Errorf("%s is an account op: only the administrator removes another owner", op)
		}
	}
	if !IsAdminOp(OpAdminLinkRemove) || !IsAdminOp(OpAdminObjectionDecide) || IsAdminOp(OpLeave) {
		t.Error("IsAdminOp")
	}
}

// m1Valid is a valid M1 command for op.
func m1Valid(op string) Command {
	c := Command{RequestID: strings.Repeat("1", 16), Op: op, AccountID: lnkAID, Gen: 1, CreatedAt: 1}
	switch op {
	case OpLogin:
		c.AccountID, c.Gen, c.PubKey, c.Code, c.RedeemHash = "", 0, lnkPK, "3HQ7ZB", strings.Repeat("a", 64)
	case OpRedeem:
		c.ProofID = strings.Repeat("2", 16)
	case OpMyNodeAdd:
		c.Nodes = []MyNode{{PubKey: lnkPK}}
	case OpMyNodeRemove:
		c.PubKey = lnkPK
	case OpProfileSet:
		s := ""
		c.DisplayName = &s
	}
	return c
}

// The fields M2a added are refused on every M1 op, as an unknown field
// would be: nothing an M1 command carries changes.
func TestLinks1018_M1OpsRefuseTheNewFields(t *testing.T) {
	on := true
	set := []func(*Command){
		func(c *Command) { c.PubKeys = []string{lnkPK} },
		func(c *Command) { c.LinkID = lnkLink },
		func(c *Command) { c.ObjectionID = lnkObj },
		func(c *Command) { c.NoticeID = lnkLink },
		func(c *Command) { c.Reason = ObjectionOther },
		func(c *Command) { c.Note = &lnkNote },
		func(c *Command) { c.ShowPublic = &on },
		func(c *Command) { c.Decision = ObjectionUpheld },
	}
	for _, op := range []string{OpLogin, OpMyNodesSet, OpMyNodeAdd, OpMyNodeRemove, OpProfileSet, OpSignOutAll, OpDelete, OpRedeem} {
		if err := m1Valid(op).Validate(); err != nil {
			t.Fatalf("%s: %v", op, err)
		}
		for i, f := range set {
			c := m1Valid(op)
			f(&c)
			if c.Validate() == nil {
				t.Errorf("%s accepted new field %d", op, i)
			}
		}
	}
}

// Leaving is never charged to a write budget, like a revocation: a stolen
// session cannot lock an owner in. Marking notices read is charged: free,
// one account could fill the queue with it.
func TestLinks1018_SkipsWriteBudget(t *testing.T) {
	for op, want := range map[string]bool{
		OpSignOutAll: true, OpDelete: true, OpLeave: true,
		OpNoticesRead: false, OpLink: false, OpObject: false, OpLinkVisibility: false, OpObjectionWithdraw: false, OpMyNodeAdd: false,
	} {
		if got := SkipsWriteBudget(op); got != want {
			t.Errorf("SkipsWriteBudget(%s) = %v, want %v", op, got, want)
		}
	}
}

func TestLinks1018_LimitsDefaultsAndBounds(t *testing.T) {
	l := (*Config)(nil).Limits()
	if l.MaxOwnersPerNode != 5 || l.ObjectionWindow != 30*24*time.Hour || l.MaxNodesPerCode != 20 ||
		l.MaxLinkedNodes != 200 || l.LinkCodesPerHourPerAcct != 30 || l.NewOwnersPerNodePerDay != 3 ||
		l.LinkTTL != 24*time.Hour || l.MaxPendingLinksPerAcct != 20 || l.MaxPendingLinksPerNode != 4 {
		t.Fatalf("defaults %+v", l)
	}
	c := &Config{MaxOwnersPerNode: 2, ObjectionDays: 7, MaxNodesPerCode: 3, MaxLinkedNodes: 9, LinkCodesPerHourPerAcct: 4, NewOwnersPerNodePerDay: 1}
	l = c.Limits()
	if l.MaxOwnersPerNode != 2 || l.ObjectionWindow != 7*24*time.Hour || l.MaxNodesPerCode != 3 || l.MaxLinkedNodes != 9 ||
		l.LinkCodesPerHourPerAcct != 4 || l.NewOwnersPerNodePerDay != 1 || l.MaxPendingLinksPerAcct != 3 {
		t.Fatalf("configured %+v", l)
	}
	c = &Config{MaxOwnersPerNode: HardMaxOwnersPerNode + 1, ObjectionDays: MaxObjectionDays + 1, MaxNodesPerCode: HardMaxNodesPerCode + 1, MaxLinkedNodes: -1}
	l = c.Limits()
	if l.MaxOwnersPerNode != 5 || l.ObjectionWindow != 30*24*time.Hour || l.MaxNodesPerCode != 20 || l.MaxLinkedNodes != 200 {
		t.Fatalf("out of range %+v", l)
	}
}

// CanObject offers Object to a verified owner who linked before the other
// owner, until the window has passed, inclusive at its end (review PR#1062
// N4: a window one day too long survived this package's own tests).
func TestLinks1018_CanObjectBoundaries(t *testing.T) {
	const day = int64(24 * time.Hour / time.Millisecond)
	window := 30 * day
	mine, theirs := int64(1_000_000), int64(2_000_000)
	for _, tc := range []struct {
		name  string
		tier  string
		mine  int64
		now   int64
		allow bool
	}{
		{"at once", TierVerified, mine, theirs, true},
		{"the window's last millisecond", TierVerified, mine, theirs + window, true},
		{"one millisecond past it", TierVerified, mine, theirs + window + 1, false},
		{"one day past it", TierVerified, mine, theirs + window + day, false},
		{"self-reported", TierSelfReported, mine, theirs, false},
		{"linked at the same moment", TierVerified, theirs, theirs, false},
		{"linked after the other owner", TierVerified, theirs + 1, theirs + 1, false},
	} {
		if got := CanObject(tc.tier, tc.mine, theirs, tc.now, window); got != tc.allow {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.allow)
		}
	}
}
