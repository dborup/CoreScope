package account

import (
	"encoding/json"
	"testing"
)

// #1186: a profile write may carry showNamePublic, the account-wide opt-in
// to show the display name on the public owner list. Opting in needs a
// name; no other op carries it.
func TestProfileShowNamePublic1186(t *testing.T) {
	name, empty := "Anna", ""
	on, off := true, false
	cmd := func(dn *string, show *bool) Command {
		return Command{RequestID: "0123456789abcdef", Op: OpProfileSet, AccountID: testAID, Gen: 1, DisplayName: dn, ShowNamePublic: show}
	}
	for desc, c := range map[string]Command{
		"name, opt in":         cmd(&name, &on),
		"name, opt out":        cmd(&name, &off),
		"clear name, opt out":  cmd(&empty, &off),
		"name, flag untouched": cmd(&name, nil),
	} {
		if err := c.Validate(); err != nil {
			t.Errorf("%s: %v", desc, err)
		}
	}
	for desc, c := range map[string]Command{
		"opt in without a name": cmd(&empty, &on),
		"flag without a name":   cmd(nil, &off),
		"flag on another op":    {RequestID: "0123456789abcdef", Op: OpSignOutAll, AccountID: testAID, Gen: 1, ShowNamePublic: &on},
	} {
		if err := c.Validate(); err == nil {
			t.Errorf("%s: accepted", desc)
		}
	}
	// The queue file carries it by name, and an old command without it
	// reads as "untouched".
	b, _ := json.Marshal(cmd(&name, &on))
	var back Command
	if err := json.Unmarshal(b, &back); err != nil || back.ShowNamePublic == nil || !*back.ShowNamePublic {
		t.Fatalf("round trip %s: %+v %v", b, back.ShowNamePublic, err)
	}
	var old Command
	if err := json.Unmarshal([]byte(`{"requestId":"0123456789abcdef","op":"profile-set","displayName":"Anna"}`), &old); err != nil || old.ShowNamePublic != nil {
		t.Fatalf("an old command: %+v %v", old.ShowNamePublic, err)
	}
}
