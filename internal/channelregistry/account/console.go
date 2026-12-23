package account

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"time"
)

// Admin console sign-in (gateway contract §10, D2c).
//
// The main app's node page asks for a hand-over by a top-level navigation,
// which the server redirects into the console with a token, single use and
// valid HandoverTTL, in the URL fragment. No script on the main
// app's page sees it, and no cookie is shared. The console takes the token
// from its URL and exchanges it for a console session of its own. The hand-over token and the console session
// are each signed with their own key, derived from the session key with a
// label; the main session keeps the session key itself. So each check
// expects exactly one kind: a main session never signs in to the console, a
// console session never to the main app, and a hand-over token works as
// neither.

// ConsoleCookieName is the console's own session cookie, host-only on the
// console's host name. The main session's cookie (CookieName) is host-only
// on the main app's, so it never reaches the console's host under it;
// each side reads and writes only its own anyway.
const ConsoleCookieName = "__Host-mv_console"

// HandoverTTL is how long a hand-over token lives.
const HandoverTTL = 60 * time.Second

// Key labels, versioned with the token formats.
const (
	consoleSessionLabel = "corescope admin console session v1"
	handoverLabel       = "corescope admin console hand-over v2" // v1 carried a nonce hash
)

// deriveKey is HKDF-Expand(PRK = key, info = label, L = 32), one block:
// HMAC-SHA256(key, label || 0x01). The session key is 32 random bytes, so
// it serves as the pseudorandom key without an extract step. nil for a
// short key.
func deriveKey(key []byte, label string) []byte {
	if len(key) < KeyLen {
		return nil
	}
	h := hmac.New(sha256.New, key[:KeyLen])
	h.Write([]byte(label))
	h.Write([]byte{1})
	return h.Sum(nil)
}

func consoleSessionKey(key []byte) []byte { return deriveKey(key, consoleSessionLabel) }
func handoverKey(key []byte) []byte       { return deriveKey(key, handoverLabel) }

// NewConsoleClaims returns the claims of a console session for the
// companion identityID, issued at nowMs from a main session proven at
// authAt and of generation gen. It lasts hours, never past authAt +
// l.SessionMax (the main session's hard cap), and is never renewed.
func NewConsoleClaims(accountID, identityID string, gen, authAt, nowMs int64, hours int, l Limits) (SessionClaims, error) {
	if hours < 1 {
		return SessionClaims{}, fmt.Errorf("%w: a console session needs at least an hour", ErrTokenInvalid)
	}
	if !ValidIdentityID(identityID) {
		return SessionClaims{}, fmt.Errorf("%w: a console session names its companion", ErrTokenInvalid)
	}
	exp := min(nowMs+(time.Duration(hours)*time.Hour).Milliseconds(), authAt+l.SessionMax.Milliseconds())
	if exp <= nowMs {
		return SessionClaims{}, fmt.Errorf("%w: past the hard cap", ErrTokenExpired)
	}
	return SessionClaims{V: TokenVersion, AccountID: accountID, IdentityID: identityID, Gen: gen, AuthAt: authAt, IssuedAt: nowMs, ExpiresAt: exp}, nil
}

// SignConsoleSession returns the console session token for c, under the key
// derived from the session key.
func SignConsoleSession(sessionKey []byte, c SessionClaims) (string, error) {
	k := consoleSessionKey(sessionKey)
	if k == nil {
		return "", ErrKeyTooShort
	}
	return signToken(k, c)
}

// VerifyConsoleSession checks a console session token as VerifySession
// checks a main one, under the console's derived key. The token must name
// its companion.
func VerifyConsoleSession(sessionKey []byte, tok string, nowMs, maxMs int64) (SessionClaims, error) {
	k := consoleSessionKey(sessionKey)
	if k == nil {
		return SessionClaims{}, ErrTokenInvalid
	}
	c, err := VerifySession(k, tok, nowMs, maxMs)
	if err != nil {
		return SessionClaims{}, err
	}
	if c.IdentityID == "" {
		return SessionClaims{}, ErrTokenInvalid
	}
	return c, nil
}

// HandoverClaims is a hand-over token's payload: the main session it came
// from (account, companion, generation, proof time) and the server boot
// that issued it.
type HandoverClaims struct {
	V          int    `json:"v"`
	ID         string `json:"id"` // 32 lowercase hex, the single-use mark
	AccountID  string `json:"aid"`
	IdentityID string `json:"iid"`
	Gen        int64  `json:"gen"`
	AuthAt     int64  `json:"auth"`
	Boot       string `json:"boot"` // the issuing server's boot id, 32 lowercase hex
	IssuedAt   int64  `json:"iat"`
	ExpiresAt  int64  `json:"exp"`
}

// SignHandover returns the hand-over token for c, under the key derived
// from the session key.
func SignHandover(sessionKey []byte, c HandoverClaims) (string, error) {
	k := handoverKey(sessionKey)
	if k == nil {
		return "", ErrKeyTooShort
	}
	return signToken(k, c)
}

// VerifyHandover checks a hand-over token's signature, shape and lifetime
// at nowMs. The caller checks the boot id, the single use and the account
// row.
func VerifyHandover(sessionKey []byte, tok string, nowMs int64) (HandoverClaims, error) {
	k := handoverKey(sessionKey)
	if k == nil {
		return HandoverClaims{}, ErrTokenInvalid
	}
	var c HandoverClaims
	if err := openToken(k, tok, &c); err != nil {
		return HandoverClaims{}, err
	}
	ttl := HandoverTTL.Milliseconds()
	if c.V != TokenVersion || !ValidAccountID(c.ID) || !ValidAccountID(c.AccountID) || !ValidIdentityID(c.IdentityID) ||
		!ValidAccountID(c.Boot) || c.Gen < 1 || c.AuthAt <= 0 || c.IssuedAt < c.AuthAt ||
		c.ExpiresAt <= c.IssuedAt || c.ExpiresAt-c.IssuedAt > ttl {
		return HandoverClaims{}, ErrTokenInvalid
	}
	if nowMs >= c.ExpiresAt {
		return HandoverClaims{}, ErrTokenExpired
	}
	return c, nil
}

// consoleAccountLabel versions ConsoleAccountHandle.
const consoleAccountLabel = "corescope admin console account v1"

// ConsoleAccountHandle is the admin console's name for an account in the
// browser's key store: hex of the first 16 bytes of
// SHA-256(label || 0x00 || account id). It keeps one account's keys apart
// from another's in a shared browser without putting the account id in
// the console page, which the main app does not show either.
func ConsoleAccountHandle(accountID string) string {
	h := sha256.New()
	h.Write([]byte(consoleAccountLabel))
	h.Write([]byte{0})
	h.Write([]byte(accountID))
	return hex.EncodeToString(h.Sum(nil)[:16])
}
