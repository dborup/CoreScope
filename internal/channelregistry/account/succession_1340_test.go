package account

import (
	"strings"
	"testing"
)

// #1340 owner M1 — "my new node replaces my old one": the shared rules of
// the two ops and the accounts.maxSuccessions limit.

const (
	sucOld = "0a" + "11223344556677889900aabbccddeeff00112233445566778899aabbccddee"
	sucNew = "0b" + "11223344556677889900aabbccddeeff00112233445566778899aabbccddee"
	sucID  = "5ec0000000000000000000000000c0de"
)

func sucCmd(op string) Command {
	return Command{RequestID: strings.Repeat("2", 16), Op: op, AccountID: testAID, Gen: 1}
}

func TestSuccession1340_ValidCommands(t *testing.T) {
	add := sucCmd(OpSuccessionAdd)
	add.OldPubKey, add.PubKey = sucOld, sucNew
	rm := sucCmd(OpSuccessionRemove)
	rm.SuccessionID = sucID
	for name, c := range map[string]Command{"add": add, "remove": rm} {
		if err := c.Validate(); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestSuccession1340_InvalidCommands(t *testing.T) {
	cases := map[string]func(*Command){
		"add without the old key":    func(c *Command) { c.Op, c.PubKey = OpSuccessionAdd, sucNew },
		"add without the new key":    func(c *Command) { c.Op, c.OldPubKey = OpSuccessionAdd, sucOld },
		"add of a node to itself":    func(c *Command) { c.Op, c.OldPubKey, c.PubKey = OpSuccessionAdd, sucOld, sucOld },
		"add with an upper-case key": func(c *Command) { c.Op, c.OldPubKey, c.PubKey = OpSuccessionAdd, strings.ToUpper(sucOld), sucNew },
		"add with a short key":       func(c *Command) { c.Op, c.OldPubKey, c.PubKey = OpSuccessionAdd, sucOld[:62], sucNew },
		"add with a public opt-in": func(c *Command) {
			on := true
			c.Op, c.OldPubKey, c.PubKey, c.ShowPublic = OpSuccessionAdd, sucOld, sucNew, &on
		},
		"add with an id":              func(c *Command) { c.Op, c.OldPubKey, c.PubKey, c.SuccessionID = OpSuccessionAdd, sucOld, sucNew, sucID },
		"remove without an id":        func(c *Command) { c.Op = OpSuccessionRemove },
		"remove with a bad id":        func(c *Command) { c.Op, c.SuccessionID = OpSuccessionRemove, "zz"+sucID[2:] },
		"remove with a key":           func(c *Command) { c.Op, c.SuccessionID, c.PubKey = OpSuccessionRemove, sucID, sucNew },
		"old key on another op":       func(c *Command) { c.Op, c.PubKey, c.OldPubKey = OpLeave, sucNew, sucOld },
		"id on another op":            func(c *Command) { c.Op, c.PubKey, c.SuccessionID = OpLeave, sucNew, sucID },
		"add without an account":      func(c *Command) { c.Op, c.OldPubKey, c.PubKey, c.AccountID = OpSuccessionAdd, sucOld, sucNew, "" },
		"remove without a generation": func(c *Command) { c.Op, c.SuccessionID, c.Gen = OpSuccessionRemove, sucID, 0 },
	}
	for name, mod := range cases {
		c := sucCmd("")
		mod(&c)
		if err := c.Validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// Adding is charged to the write windows; removing never is (plan §4: a
// stolen session must not keep the owner from undoing a wrong choice).
// Neither is a revocation or an administrator op; a signed-in account can
// send both.
func TestSuccession1340_Budget(t *testing.T) {
	if SkipsWriteBudget(OpSuccessionAdd) {
		t.Error("succession-add skips the write windows")
	}
	if !SkipsWriteBudget(OpSuccessionRemove) {
		t.Error("succession-remove is charged")
	}
	for _, op := range []string{OpSuccessionAdd, OpSuccessionRemove} {
		if IsRevocation(op) || IsAdminOp(op) {
			t.Errorf("%s is a revocation or an administrator op", op)
		}
		found := false
		for _, o := range AccountOps() {
			found = found || o == op
		}
		if !found {
			t.Errorf("AccountOps has no %s", op)
		}
	}
}

// accounts.maxSuccessions: 50 by default, at most 200 (plan §6).
func TestSuccession1340_Limit(t *testing.T) {
	if got := (*Config)(nil).Limits().MaxSuccessions; got != DefaultMaxSuccessions || DefaultMaxSuccessions != 50 {
		t.Errorf("default: %d", got)
	}
	for in, want := range map[int]int{0: 50, -1: 50, 1: 1, 200: 200, 201: 50} {
		if got := (&Config{MaxSuccessions: in}).Limits().MaxSuccessions; got != want {
			t.Errorf("maxSuccessions %d: %d, want %d", in, got, want)
		}
	}
	if HardMaxSuccessions != 200 {
		t.Errorf("hard cap %d", HardMaxSuccessions)
	}
}

// SuccessionShown is owner decision 2: a side of a succession is named to
// its own account unless it is on a blacklist; one hidden by its name only
// while the account holds an active verified link to it.
func TestSuccession1340_SideShown(t *testing.T) {
	for _, c := range []struct {
		blacklisted, nameHidden, linked, want bool
	}{
		{false, false, false, true},
		{false, false, true, true},
		{false, true, true, true},
		{false, true, false, false},
		{true, false, true, false},
		{true, true, true, false},
		{true, false, false, false},
	} {
		if got := SuccessionShown(c.blacklisted, c.nameHidden, c.linked); got != c.want {
			t.Errorf("blacklisted=%v nameHidden=%v linked=%v: %v", c.blacklisted, c.nameHidden, c.linked, got)
		}
	}
}

// SuccessionCycle: a new edge old→new closes a loop when new already leads
// to old by the account's recorded edges (each key has at most one
// successor per account).
func TestSuccession1340_Cycle(t *testing.T) {
	next := map[string]string{"a": "b", "b": "c"}
	for _, c := range []struct {
		old, new string
		want     bool
	}{
		{"c", "a", true},  // a→b→c, then c→a
		{"b", "a", true},  // a→b, then b→a
		{"c", "d", false}, // extends the chain
		{"x", "a", false}, // a new head
		{"d", "e", false},
	} {
		if got := SuccessionCycle(next, c.old, c.new); got != c.want {
			t.Errorf("%s→%s: %v", c.old, c.new, got)
		}
	}
	// A broken map (a loop already stored) still ends.
	if SuccessionCycle(map[string]string{"p": "q", "q": "p"}, "x", "p") {
		t.Error("a stored loop that does not reach old counted as one")
	}
}
