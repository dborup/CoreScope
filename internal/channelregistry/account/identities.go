package account

// Several companions per account (#1129).
//
// An account has one to MaxIdentities companions (account_identities); any
// of them signs in to the same account. A companion is added only with a
// fresh proof from it, made while signed in to the account (owner decision
// 2, 2026-12-03): the code in its name and a new, signature-valid companion
// advert (OpIdentityAdd, the sign-in matcher), or its signature over a
// challenge with its own domain prefix bound to the public host
// (OpIdentityAddSigned, AddIDPrefix; #1170).
// A companion that already belongs to another account is refused, never
// merged (owner decision 1); the ingestor decides that only after the
// proof, so nobody learns whether a key they cannot prove has an account.
//
// Removing a companion (OpIdentityRemove) bumps session_gen, ending every
// session, and never removes the last one; like a revocation it is never
// charged to a write window. The session token names the identity that
// signed in (SessionClaims.IdentityID): a blacklisted or removed companion
// ends its own sessions, not the owner's other companions'.

import (
	"strconv"
	"strings"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// Identity operations.
const (
	OpIdentityAdd       = "identity-add"        // PubKey, Code: pending until the companion's advert proves it
	OpIdentityAddSigned = "identity-add-signed" // PubKey, Challenge, Signature: proven by the companion's signature
	OpIdentityRemove    = "identity-remove"     // IdentityID: remove it and end every session
	OpIdentityLabel     = "identity-label"      // IdentityID, Label ("" clears it)
)

// ProofKindIdentity is account_proofs.kind of an add-companion proof.
const ProofKindIdentity = "identity"

// Refusals of an add-companion proof, as stored in account_proofs.refusal.
const (
	// RefusalCap (links.go) also means the account has MaxIdentities
	// companions.
	RefusalTaken = "taken" // the companion belongs to another account
	RefusalMine  = "mine"  // the companion is on this account already
	// RefusalScout: the key is a Scout's, or was within ScoutSignInBlockDays
	// (scout.go). Only a text key: it is never stored, as the column's CHECK
	// predates it. The server answers it before a code; a code whose key
	// became a Scout's since expires, as a blacklisted key's does.
	RefusalScout = "scout"
)

// AddIDPrefix is the domain prefix of an add-companion challenge (#1170:
// versioned from #1129's "MVADDID1", which named no host): a sign-in
// signature (SignPrefix) never adds a companion, nor the reverse, and like
// a sign-in challenge it can never be an advert's signed bytes, which start
// with the signer's 32-byte key (signin.go).
const AddIDPrefix = "CoreScope-addid-v1\n"

const (
	// DefaultMaxIdentities is accounts.maxIdentities' default (#1129).
	DefaultMaxIdentities = 5
	// HardMaxIdentities bounds it.
	HardMaxIdentities = 20
)

// ValidLabel accepts a companion label: the display-name rules, so at most
// MaxDisplayNameRunes characters.
func ValidLabel(s string) bool { return ValidDisplayName(s) }

// ValidIdentityID accepts an identity id: IDLen lowercase hex.
func ValidIdentityID(s string) bool { return ValidAccountID(s) }

// AddIdentityChallengeMessage is the text a companion signs to be added:
// AddIDPrefix, the configured public host, its key, the nonce and the expiry
// (Unix ms), one per line.
func AddIdentityChallengeMessage(host, pubkey, nonce string, expiresAt int64) string {
	return AddIDPrefix + host + "\n" + pubkey + "\n" + nonce + "\n" + strconv.FormatInt(expiresAt, 10)
}

// MaxAddChallengeBytes bounds an add-companion challenge.
const MaxAddChallengeBytes = len(AddIDPrefix) + MaxSignHostLen + 1 + 64 + 1 + IDLen + 1 + 19

// NewAddIdentityChallenge returns a fresh nonce (128 bits) and the message
// to sign. host must pass ValidSignHost, pubkey antennaclaim.ValidPubKey.
func NewAddIdentityChallenge(host, pubkey string, expiresAt int64) (nonce, message string, err error) {
	if !ValidSignHost(host) || !antennaclaim.ValidPubKey(pubkey) {
		return "", "", ErrInvalidCommand
	}
	if nonce, err = NewID(); err != nil {
		return "", "", err
	}
	return nonce, AddIdentityChallengeMessage(host, pubkey, nonce, expiresAt), nil
}

// ParseAddIdentityChallenge splits a message AddIdentityChallengeMessage
// made; ok is false for anything else, a sign-in challenge included.
func ParseAddIdentityChallenge(msg string) (host, pubkey, nonce string, expiresAt int64, ok bool) {
	if len(msg) > MaxAddChallengeBytes {
		return "", "", "", 0, false
	}
	rest, found := strings.CutPrefix(msg, AddIDPrefix)
	if !found {
		return "", "", "", 0, false
	}
	parts := strings.Split(rest, "\n")
	if len(parts) != 4 || !ValidSignHost(parts[0]) || !antennaclaim.ValidPubKey(parts[1]) || !ValidAccountID(parts[2]) ||
		parts[3] == "" || parts[3][0] < '1' || parts[3][0] > '9' {
		return "", "", "", 0, false
	}
	exp, err := strconv.ParseInt(parts[3], 10, 64)
	if err != nil {
		return "", "", "", 0, false
	}
	return parts[0], parts[1], parts[2], exp, true
}

// VerifyAddIdentityChallenge reports whether sigHex is pubkey's ed25519
// signature over msg, and msg is an add-companion challenge naming pubkey.
// The caller checks the host and the expiry.
func VerifyAddIdentityChallenge(pubkey, msg, sigHex string) bool {
	_, pk, _, _, ok := ParseAddIdentityChallenge(msg)
	return ok && pk == pubkey && verifyEd25519(pubkey, msg, sigHex)
}

// IdentityRefusalText is the owner-facing text of a refusal.
func IdentityRefusalText(refusal string) string {
	switch refusal {
	case RefusalTaken:
		return "this companion already has its own account. Sign in with it and remove it from that account (or delete that account if it is its only companion), then add it here"
	case RefusalMine:
		return "this companion is on your account already"
	case RefusalCap:
		return "your account has the maximum number of companions. Remove one first"
	case RefusalScout:
		return "this companion runs as a Scout, or did in the last " + strconv.Itoa(ScoutSignInBlockDays) +
			" days. A Scout's key cannot sign in, so it cannot be added. Link the Scout as a node instead"
	}
	return ""
}
