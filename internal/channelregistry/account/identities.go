package account

// Several companions per account (#1129).
//
// An account has one to MaxIdentities companions (account_identities); any
// of them signs in to the same account. A companion is added only with a
// fresh proof from it, made while signed in to the account (owner decision
// 2, 2026-12-03): the code in its name and a new, signature-valid companion
// advert (OpIdentityAdd, the sign-in matcher), or its signature over a
// challenge with its own domain prefix (OpIdentityAddSigned, AddIDPrefix).
// A companion that already belongs to another account is refused, never
// merged (owner decision 1); the ingestor decides that only after the
// proof, so nobody learns whether a key they cannot prove has an account.
//
// Removing a companion (OpIdentityRemove) bumps session_gen, ending every
// session, and never removes the last one; like a revocation it is never
// charged to a write window. The session token names the identity that
// signed in (SessionClaims.IdentityID): a blacklisted or removed companion
// ends its own sessions, not the owner's other companions'.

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
)

// AddIDPrefix is the domain prefix of an add-companion challenge: a
// sign-in signature (SignPrefix) never adds a companion, nor the reverse.
const AddIDPrefix = "MVADDID1\n"

const (
	// DefaultMaxIdentities is accounts.maxIdentities' default (#1129).
	DefaultMaxIdentities = 5
	// HardMaxIdentities bounds it.
	HardMaxIdentities = 20
	// MaxLabelRunes caps a companion's label.
	MaxLabelRunes = 32
)

// ValidLabel accepts a companion label: the display-name rules.
func ValidLabel(s string) bool { return ValidDisplayName(s) }

// ValidIdentityID accepts an identity id: IDLen lowercase hex.
func ValidIdentityID(s string) bool { return ValidAccountID(s) }

// AddIdentityChallengeMessage is the text a companion signs to be added:
// AddIDPrefix, its key, the nonce and the expiry (Unix ms), one per line.
func AddIdentityChallengeMessage(pubkey, nonce string, expiresAt int64) string {
	return challengeMessage(AddIDPrefix, pubkey, nonce, expiresAt)
}

// NewAddIdentityChallenge returns a fresh nonce and the message to sign.
func NewAddIdentityChallenge(pubkey string, expiresAt int64) (nonce, message string, err error) {
	if nonce, err = NewID(); err != nil {
		return "", "", err
	}
	return nonce, AddIdentityChallengeMessage(pubkey, nonce, expiresAt), nil
}

// ParseAddIdentityChallenge splits a message AddIdentityChallengeMessage
// made; ok is false for anything else, a sign-in challenge included.
func ParseAddIdentityChallenge(msg string) (pubkey, nonce string, expiresAt int64, ok bool) {
	return parseChallenge(AddIDPrefix, msg)
}

// VerifyAddIdentityChallenge reports whether sigHex is pubkey's ed25519
// signature over msg, and msg is an add-companion challenge for pubkey.
func VerifyAddIdentityChallenge(pubkey, msg, sigHex string) bool {
	return verifyChallenge(AddIDPrefix, pubkey, msg, sigHex)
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
	}
	return ""
}
