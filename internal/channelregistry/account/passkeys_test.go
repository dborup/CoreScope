package account

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
)

var (
	pkCred   = base64.RawURLEncoding.EncodeToString([]byte("0123456789abcdef0123"))
	pkPub    = base64.RawURLEncoding.EncodeToString([]byte{0xa5, 0x01, 0x02, 0x03, 0x26})
	pkHandle = strings.Repeat("c", UserHandleLen)
)

// pkCmd is a valid command for a passkey op.
func pkCmd(op string) Command {
	c := Command{RequestID: strings.Repeat("2", 16), Op: op, AccountID: strings.Repeat("a", IDLen), Gen: 1, CreatedAt: 1}
	switch op {
	case OpPasskeyAdd:
		c.Passkey = &Passkey{CredentialID: pkCred, PublicKey: pkPub, UserHandle: pkHandle, SignCount: 3, Flags: 0x1d, Name: "Phone"}
	case OpPasskeyRemove:
		c.CredentialID = pkCred
	case OpPasskeyUsed:
		n := int64(7)
		c.CredentialID, c.SignCount = pkCred, &n
	}
	return c
}

func TestPasskeys1170_ValidCommands(t *testing.T) {
	for _, op := range []string{OpPasskeyAdd, OpPasskeyRemove, OpPasskeyUsed} {
		c := pkCmd(op)
		if err := c.Validate(); err != nil {
			t.Errorf("%s: %v", op, err)
		}
		// Round trip through the queue's JSON.
		raw, _ := json.Marshal(c)
		var back Command
		if err := json.Unmarshal(raw, &back); err != nil || back.Validate() != nil {
			t.Errorf("%s: does not survive JSON: %v", op, err)
		}
	}
	if !SkipsWriteBudget(OpPasskeyRemove) || SkipsWriteBudget(OpPasskeyAdd) || SkipsWriteBudget(OpPasskeyUsed) {
		t.Error("only removing a passkey skips the write windows")
	}
}

func TestPasskeys1170_InvalidCommands(t *testing.T) {
	bad := func(name string, c Command) {
		t.Helper()
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	mut := func(f func(p *Passkey)) Command {
		c := pkCmd(OpPasskeyAdd)
		p := *c.Passkey
		f(&p)
		c.Passkey = &p
		return c
	}
	c := pkCmd(OpPasskeyAdd)
	c.Passkey = nil
	bad("add without a passkey", c)
	c = pkCmd(OpPasskeyAdd)
	c.AccountID = ""
	bad("add without an account", c)
	c = pkCmd(OpPasskeyAdd)
	c.Gen = 0
	bad("add without a generation", c)
	bad("short credential id", mut(func(p *Passkey) { p.CredentialID = base64.RawURLEncoding.EncodeToString(make([]byte, 15)) }))
	bad("long credential id", mut(func(p *Passkey) { p.CredentialID = base64.RawURLEncoding.EncodeToString(make([]byte, 1024)) }))
	bad("padded credential id", mut(func(p *Passkey) { p.CredentialID = base64.URLEncoding.EncodeToString(make([]byte, 17)) }))
	bad("standard base64 credential id", mut(func(p *Passkey) { p.CredentialID = strings.Repeat("+/", 12) }))
	bad("empty public key", mut(func(p *Passkey) { p.PublicKey = "" }))
	bad("huge public key", mut(func(p *Passkey) { p.PublicKey = base64.RawURLEncoding.EncodeToString(make([]byte, 2049)) }))
	bad("uppercase user handle", mut(func(p *Passkey) { p.UserHandle = strings.Repeat("C", UserHandleLen) }))
	bad("short user handle", mut(func(p *Passkey) { p.UserHandle = "abc" }))
	bad("negative counter", mut(func(p *Passkey) { p.SignCount = -1 }))
	bad("counter past uint32", mut(func(p *Passkey) { p.SignCount = 1 << 32 }))
	bad("flags past a byte", mut(func(p *Passkey) { p.Flags = 256 }))
	bad("no name", mut(func(p *Passkey) { p.Name = "" }))
	bad("name too long", mut(func(p *Passkey) { p.Name = strings.Repeat("x", 33) }))
	bad("name with a control character", mut(func(p *Passkey) { p.Name = "a\nb" }))
	c = pkCmd(OpPasskeyAdd)
	c.CredentialID = pkCred
	bad("add with a loose credential id", c)
	c = pkCmd(OpPasskeyRemove)
	c.CredentialID = "not base64!"
	bad("remove with a bad id", c)
	c = pkCmd(OpPasskeyRemove)
	n := int64(1)
	c.SignCount = &n
	bad("remove with a counter", c)
	c = pkCmd(OpPasskeyUsed)
	c.SignCount = nil
	bad("used without a counter", c)
	c = pkCmd(OpPasskeyUsed)
	n = -5
	c.SignCount = &n
	bad("used with a negative counter", c)
	c = pkCmd(OpPasskeyUsed)
	c.PubKey = strings.Repeat("a", 64)
	bad("used with a public key", c)
}

// accounts.passkeys.enabled opens only by its exact spelling, and only the
// gate sets it.
func TestPasskeys1170_Gate(t *testing.T) {
	var nilCfg *Config
	if nilCfg.PasskeysRequested() || (&Config{}).PasskeysRequested() {
		t.Error("passkeys on without a config")
	}
	on := true
	c := &Config{Passkeys: &PasskeysConfig{Enabled: &on}}
	c.ApplyGates(func(path ...string) bool { return strings.Join(path, ".") == "accounts.enabled" })
	if c.PasskeysRequested() {
		t.Error("the gate did not decide accounts.passkeys.enabled")
	}
	c.ApplyGates(func(path ...string) bool { return true })
	if !c.PasskeysRequested() {
		t.Error("accounts.passkeys.enabled true is not on")
	}
}
