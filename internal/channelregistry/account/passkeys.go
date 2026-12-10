package account

// Passkeys (#1170 M1): sign in to an account with a WebAuthn passkey.
//
// A passkey belongs to the account, not to a companion. It is added only
// from a session that is already signed in (the account was made, and its
// companions added, by the on-air proof or a companion signature; that stays
// the only way in for a new account and the recovery for a lost passkey). The
// read-only server runs both ceremonies with go-webauthn and queues the
// writes here; the ingestor stores them. The server never writes, so a
// passkey sign-in is checked from reads alone and mints the same session
// token as any other sign-in.
//
// Stored per passkey (account_passkeys): the credential id, the COSE public
// key, the sign counter, the backup flags go-webauthn checks at sign-in, the
// account's user handle (a random id, never the account id or a key), the
// owner's name for it and when it was created and last used. Nothing else.
//
// Writes:
//   - OpPasskeyAdd stores a verified registration; at most MaxPasskeys per
//     account, checked by the server and again by the ingestor.
//   - OpPasskeyRemove removes one of the account's passkeys and ends every
//     session of the account (session_gen + 1), like removing a companion: a
//     passkey a stolen session added must not outlive that session. Never
//     charged to a write window (SkipsWriteBudget).
//   - OpPasskeyUsed records a sign-in: last_used_at and the sign counter
//     (never lowered). The server queues it at most once per credential per
//     PasskeyUseInterval, never once per sign-in. The account's last sign-in
//     (accounts.last_login_at, which keeps an account used only by passkey
//     from being pruned as inactive) is OpSignInTouch's (signin_touch.go).

import (
	"encoding/base64"
	"math"
	"time"
)

// Passkey operations.
const (
	OpPasskeyAdd    = "passkey-add"    // Passkey: store a verified registration
	OpPasskeyRemove = "passkey-remove" // CredentialID: remove it and end every session
	OpPasskeyUsed   = "passkey-used"   // CredentialID, SignCount: record a sign-in (at most daily)
)

const (
	// MaxPasskeys bounds one account's passkeys (server and ingestor).
	MaxPasskeys = 10
	// PasskeyUseInterval is how seldom a credential's use is written.
	PasskeyUseInterval = 24 * time.Hour
	// MinCredentialIDBytes and MaxCredentialIDBytes bound a credential id
	// (WebAuthn Level 3 §6.1: at least 16 bytes of entropy, at most 1023).
	MinCredentialIDBytes = 16
	MaxCredentialIDBytes = 1023
	// MaxPublicKeyBytes bounds a COSE public key (an RSA-4096 key is about
	// 550 bytes; EC2 and OKP keys under 100).
	MaxPublicKeyBytes = 2048
	// UserHandleLen is the hex length of the account's user handle.
	UserHandleLen = IDLen
)

// Passkey is one stored registration, as queued by OpPasskeyAdd.
// CredentialID and PublicKey are unpadded base64url.
type Passkey struct {
	CredentialID string `json:"credentialId"`
	PublicKey    string `json:"publicKey"`
	UserHandle   string `json:"userHandle"`
	SignCount    int64  `json:"signCount"`
	Flags        int    `json:"flags"` // go-webauthn CredentialFlags as a byte (UP, UV, BE, BS)
	Name         string `json:"name"`
}

// Valid checks a Passkey against the shared bounds.
func (p *Passkey) Valid() bool {
	return p != nil && ValidCredentialID(p.CredentialID) && validB64(p.PublicKey, 1, MaxPublicKeyBytes) &&
		ValidUserHandle(p.UserHandle) && validSignCount(p.SignCount) && p.Flags >= 0 && p.Flags <= 255 && ValidLabel(p.Name)
}

// ValidCredentialID accepts unpadded base64url of MinCredentialIDBytes to
// MaxCredentialIDBytes bytes.
func ValidCredentialID(s string) bool {
	return validB64(s, MinCredentialIDBytes, MaxCredentialIDBytes)
}

// ValidUserHandle accepts a user handle: UserHandleLen lowercase hex.
func ValidUserHandle(s string) bool { return len(s) == UserHandleLen && isLowerHex(s) }

// ValidPasskeyName accepts the owner's name for a passkey: the label rules.
func ValidPasskeyName(s string) bool { return ValidLabel(s) }

func validSignCount(n int64) bool { return n >= 0 && n <= math.MaxUint32 }

// validB64 accepts canonical unpadded base64url of min to max bytes.
func validB64(s string, min, max int) bool {
	if len(s) < base64.RawURLEncoding.EncodedLen(min) || len(s) > base64.RawURLEncoding.EncodedLen(max) {
		return false
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	return err == nil && len(b) >= min && len(b) <= max
}

// PasskeysConfig is accounts.passkeys.
type PasskeysConfig struct {
	// Enabled offers passkeys; off by default. Read from the exact key
	// accounts.passkeys.enabled only (ApplyGates). It needs accounts on and
	// branding.publicBaseUrl, whose host is the relying party id.
	Enabled *bool `json:"enabled,omitempty"`
}

// PasskeysRequested reports whether the operator switched passkeys on.
// Callers must additionally require accounts to be on.
func (c *Config) PasskeysRequested() bool {
	return c != nil && c.Passkeys != nil && c.Passkeys.Enabled != nil && *c.Passkeys.Enabled
}
