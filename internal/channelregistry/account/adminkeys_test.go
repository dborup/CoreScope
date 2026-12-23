package account

import (
	"strings"
	"testing"
)

// Admin keys and access lists: the shared rules both the server
// and the ingestor run.

func TestAdminKeys_ValidCommands(t *testing.T) {
	for _, st := range []string{KeyPending, KeyEnrolled, KeyRemovalRequested, KeyRemoved} {
		c := lnkCmd(OpAdminKeyReport)
		c.KeyStatus = st
		if err := c.Validate(); err != nil {
			t.Errorf("%s: %v", st, err)
		}
	}
	for name, list := range map[string]string{
		"one admin":                 "aabbccddeeff03",
		"admin with high bits":      "aabbccddeeff83",
		"a guest and an admin":      "11223344556601" + "aabbccddeeff03",
		"a repeated prefix":         "aabbccddeeff03" + "aabbccddeeff03",
		"the most a packet carries": strings.Repeat("aabbccddeeff03", MaxAccessListEntries),
	} {
		c := lnkCmd(OpAccessListReport)
		c.AccessList = list
		if err := c.Validate(); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, op := range []string{OpAdminKeyReport, OpAccessListReport} {
		found := false
		for _, o := range AccountOps() {
			found = found || o == op
		}
		if !found || IsAdminOp(op) || SkipsWriteBudget(op) || IsRevocation(op) {
			t.Errorf("%s: an account op, charged like any other write", op)
		}
	}
}

func TestAdminKeys_InvalidCommands(t *testing.T) {
	bad := func(name string, c Command) {
		t.Helper()
		if c.Validate() == nil {
			t.Errorf("%s: accepted %+v", name, c)
		}
	}
	key := func(mod func(*Command)) Command {
		c := lnkCmd(OpAdminKeyReport)
		mod(&c)
		return c
	}
	bad("no node", key(func(c *Command) { c.PubKey = "" }))
	bad("no key", key(func(c *Command) { c.AdminKey = "" }))
	bad("short key", key(func(c *Command) { c.AdminKey = lnkPK2[:62] }))
	bad("upper-case key", key(func(c *Command) { c.AdminKey = strings.ToUpper(lnkPK2) }))
	bad("no status", key(func(c *Command) { c.KeyStatus = "" }))
	bad("unknown status", key(func(c *Command) { c.KeyStatus = "Removed" }))
	bad("phase 1 status", key(func(c *Command) { c.KeyStatus = "locked" }))
	bad("with a list", key(func(c *Command) { c.AccessList = "aabbccddeeff03" }))
	bad("with permissions", key(func(c *Command) { p := 3; c.Perms = &p }))
	bad("no account", key(func(c *Command) { c.AccountID, c.Gen = "", 0 }))
	list := func(l string) Command {
		c := lnkCmd(OpAccessListReport)
		c.AccessList = l
		return c
	}
	bad("empty list", list(""))
	bad("half an entry", list("aabbccddeeff0"))
	bad("an entry and a byte", list("aabbccddeeff0301"))
	bad("one entry too many", list(strings.Repeat("aabbccddeeff03", MaxAccessListEntries+1)))
	bad("upper-case hex", list("AABBCCDDEEFF03"))
	bad("not hex", list("aabbccddeefg03"))
	bad("permissions 0", list("aabbccddeeff03"+"11223344556600"))
	bad("no admin", list("11223344556601"+"aabbccddeeff02"))
	c := list("aabbccddeeff03")
	c.AdminKey = lnkPK2
	bad("list with a key", c)
	c = list("aabbccddeeff03")
	c.PubKey = ""
	bad("list without a node", c)
}

func TestParseAccessList(t *testing.T) {
	got, ok := ParseAccessList("aabbccddeeff83" + "11223344556601" + "aabbccddeeff03")
	if !ok || len(got) != 3 {
		t.Fatalf("%v %v", got, ok)
	}
	want := []AccessEntry{{"aabbccddeeff", 0x83}, {"112233445566", 1}, {"aabbccddeeff", 3}}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("entry %d: %+v, want %+v", i, got[i], want[i])
		}
	}
	if !ValidKeyStatus(KeyRemoved) || ValidKeyStatus("") || ValidKeyStatus("REMOVED") {
		t.Error("ValidKeyStatus")
	}
}
