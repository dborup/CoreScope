package main

import (
	"database/sql"
	"fmt"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1186: the profile write sets accounts.show_name_public, the account-wide
// opt-in to show the display name on the public owner list. It starts off;
// a write without the flag keeps it; clearing the name turns it off, so a
// later name is never shown without a new opt-in.
func TestAccount1186_ProfileShowNamePublic(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(loginA)
	read := func() (string, int) {
		t.Helper()
		var dn sql.NullString
		var show int
		if err := r.store.db.QueryRow(`SELECT display_name, show_name_public FROM accounts WHERE account_id = ?`, aid).Scan(&dn, &show); err != nil {
			t.Fatal(err)
		}
		return dn.String, show
	}
	if _, show := read(); show != 0 {
		t.Fatalf("a new account is opted in: %d", show)
	}
	on, off := true, false
	step := 0
	profile := func(name string, flag *bool) {
		t.Helper()
		step++
		id := fmt.Sprintf("f0000000000011%02d", step)
		r.send(account.Command{RequestID: id, Op: account.OpProfileSet, AccountID: aid, Gen: 1, DisplayName: &name, ShowNamePublic: flag})
		if res := r.res(id); res.Status != account.RequestDone {
			t.Fatalf("profile %q %v: %+v", name, flag, res)
		}
	}
	for _, c := range []struct {
		name     string
		flag     *bool
		wantName string
		wantShow int
	}{
		{"Anna", &on, "Anna", 1},
		{"Anna B", nil, "Anna B", 1}, // a rename without the flag keeps it
		{"Anna B", &off, "Anna B", 0},
		{"Anna B", &on, "Anna B", 1},
		{"", nil, "", 0}, // clearing the name turns it off
		{"Bea", nil, "Bea", 0},
	} {
		profile(c.name, c.flag)
		if dn, show := read(); dn != c.wantName || show != c.wantShow {
			t.Fatalf("after %q %v: %q %d, want %q %d", c.name, c.flag, dn, show, c.wantName, c.wantShow)
		}
	}
}
