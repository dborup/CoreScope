package account

import (
	"encoding/json"
	"strings"
	"testing"
)

// #342 M2 — favorites follow the account: the shared rules for the four new
// ops and the accounts.maxFavorites limit.

func favCmd(op string) Command {
	return Command{RequestID: strings.Repeat("1", 16), Op: op, AccountID: testAID, Gen: 1}
}

func favKey(i int) string {
	const hex = "0123456789abcdef"
	return strings.Repeat(string(hex[i%16]), 62) + string(hex[(i/16)%16]) + string(hex[(i/256)%16])
}

func TestFavorites342_ValidCommands(t *testing.T) {
	on, off := true, false
	add := favCmd(OpFavoriteAdd)
	add.PubKey = testPK
	rm := favCmd(OpFavoriteRemove)
	rm.PubKey = testPK
	all := favCmd(OpFavoritesAdd)
	all.PubKeys = []string{testPK, strings.Repeat("ef", 32)}
	syncOn := favCmd(OpSyncSet)
	syncOn.SyncFavorites = &on
	syncOff := favCmd(OpSyncSet)
	syncOff.SyncFavorites = &off
	for name, c := range map[string]Command{"add": add, "remove": rm, "add-all": all, "sync on": syncOn, "sync off": syncOff} {
		if err := c.Validate(); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestFavorites342_InvalidCommands(t *testing.T) {
	on := true
	full := make([]string, HardMaxFavorites+1)
	for i := range full {
		full[i] = favKey(i)
	}
	cases := map[string]func(*Command){
		"add without a key":          func(c *Command) { c.Op = OpFavoriteAdd },
		"add with an upper-case key": func(c *Command) { c.Op, c.PubKey = OpFavoriteAdd, strings.ToUpper(testPK) },
		"add with a short key":       func(c *Command) { c.Op, c.PubKey = OpFavoriteAdd, testPK[:62] },
		"add with a list":            func(c *Command) { c.Op, c.PubKey, c.PubKeys = OpFavoriteAdd, testPK, []string{testPK} },
		"remove without a key":       func(c *Command) { c.Op = OpFavoriteRemove },
		"add-all empty":              func(c *Command) { c.Op = OpFavoritesAdd },
		"add-all with a duplicate":   func(c *Command) { c.Op, c.PubKeys = OpFavoritesAdd, []string{testPK, testPK} },
		"add-all with a bad key":     func(c *Command) { c.Op, c.PubKeys = OpFavoritesAdd, []string{testPK, "zz"} },
		"add-all past the hard cap":  func(c *Command) { c.Op, c.PubKeys = OpFavoritesAdd, full },
		"add-all with a name list": func(c *Command) {
			c.Op, c.PubKeys, c.Nodes = OpFavoritesAdd, []string{testPK}, []MyNode{{PubKey: testPK}}
		},
		"sync without the switch":  func(c *Command) { c.Op = OpSyncSet },
		"sync with a key":          func(c *Command) { c.Op, c.SyncFavorites, c.PubKey = OpSyncSet, &on, testPK },
		"switch on another op":     func(c *Command) { c.Op, c.PubKey, c.SyncFavorites = OpFavoriteAdd, testPK, &on },
		"add without an account":   func(c *Command) { c.Op, c.PubKey, c.AccountID = OpFavoriteAdd, testPK, "" },
		"add without a generation": func(c *Command) { c.Op, c.PubKey, c.Gen = OpFavoriteAdd, testPK, 0 },
	}
	for name, mod := range cases {
		c := favCmd("")
		mod(&c)
		if err := c.Validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// Favorites are ordinary account writes: charged to the write windows,
// never a revocation, never an administrator op.
func TestFavorites342_ChargedLikeAnyWrite(t *testing.T) {
	for _, op := range []string{OpFavoriteAdd, OpFavoriteRemove, OpFavoritesAdd, OpSyncSet} {
		if SkipsWriteBudget(op) || IsRevocation(op) || IsAdminOp(op) {
			t.Errorf("%s skips the write windows", op)
		}
	}
}

func TestFavorites342_Limit(t *testing.T) {
	if l := (*Config)(nil).Limits(); l.MaxFavorites != DefaultMaxFavorites || DefaultMaxFavorites != 200 {
		t.Fatalf("default %d", l.MaxFavorites)
	}
	for v, want := range map[int]int{50: 50, HardMaxFavorites: HardMaxFavorites, HardMaxFavorites + 1: DefaultMaxFavorites, -1: DefaultMaxFavorites} {
		if got := (&Config{MaxFavorites: v}).Limits().MaxFavorites; got != want {
			t.Errorf("maxFavorites %d: %d, want %d", v, got, want)
		}
	}
	var c Config
	if err := json.Unmarshal([]byte(`{"maxFavorites": 30}`), &c); err != nil || c.Limits().MaxFavorites != 30 {
		t.Fatalf("accounts.maxFavorites not read: %+v %v", c, err)
	}
}

// The switch travels as syncFavorites and only on sync-set; a queued file
// from before #342 has none.
func TestFavorites342_CommandJSON(t *testing.T) {
	on := true
	c := favCmd(OpSyncSet)
	c.SyncFavorites = &on
	b, _ := json.Marshal(c)
	if !strings.Contains(string(b), `"syncFavorites":true`) {
		t.Fatalf("%s", b)
	}
	b, _ = json.Marshal(favCmd(OpSignOutAll))
	if strings.Contains(string(b), "syncFavorites") {
		t.Fatalf("an older op carries the switch: %s", b)
	}
}
