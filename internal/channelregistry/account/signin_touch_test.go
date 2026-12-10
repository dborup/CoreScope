package account

import (
	"encoding/json"
	"strings"
	"testing"
)

// #1170 owner decision 2026-12-05: the sign-in touch carries the account
// and its session generation and, for a companion signature sign-in, the
// companion (#1170 R3); nothing else.
func TestSignInTouch1170_Command(t *testing.T) {
	c := Command{RequestID: strings.Repeat("3", 16), Op: OpSignInTouch, AccountID: strings.Repeat("a", IDLen), Gen: 1, CreatedAt: 1}
	if err := c.Validate(); err != nil {
		t.Fatalf("valid touch: %v", err)
	}
	raw, _ := json.Marshal(c)
	var back Command
	if err := json.Unmarshal(raw, &back); err != nil || back.Validate() != nil || back.Op != OpSignInTouch {
		t.Errorf("does not survive JSON: %s %v", raw, err)
	}
	for name, mut := range map[string]func(*Command){
		"no account":         func(c *Command) { c.AccountID = "" },
		"no gen":             func(c *Command) { c.Gen = 0 },
		"a node":             func(c *Command) { c.PubKey = strings.Repeat("ab", 32) },
		"a bad companion id": func(c *Command) { c.IdentityID = "nope" },
		"a credential":       func(c *Command) { c.CredentialID = pkCred },
		"a name":             func(c *Command) { s := "x"; c.DisplayName = &s },
	} {
		bad := c
		mut(&bad)
		if bad.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// #1170 R3: a companion signature sign-in names the companion, so the
	// ingestor can move its own last sign-in too.
	withID := c
	withID.IdentityID = "1d" + strings.Repeat("b", IDLen-2)
	if err := withID.Validate(); err != nil {
		t.Errorf("a touch naming a companion: %v", err)
	}
	raw, _ = json.Marshal(withID)
	back = Command{}
	if err := json.Unmarshal(raw, &back); err != nil || back.Validate() != nil || back.IdentityID != withID.IdentityID {
		t.Errorf("the companion does not survive JSON: %s %v", raw, err)
	}
	if SkipsWriteBudget(OpSignInTouch) || IsRevocation(OpSignInTouch) || IsAdminOp(OpSignInTouch) {
		t.Error("the touch is no owner request: it is never sent through the write path")
	}
}
