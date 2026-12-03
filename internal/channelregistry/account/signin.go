package account

// Sign-in with a signed challenge (#1018 M1b, option C of the research).
//
// The companion signs arbitrary bytes with its own ed25519 key:
// CMD_SIGN_START, CMD_SIGN_DATA (appends, at most MAX_SIGN_DATA_LEN = 8 KiB)
// and CMD_SIGN_FINISH, which answers RESP_CODE_SIGNATURE with
// self_id.sign over the buffer (firmware
// examples/companion_radio/MyMesh.cpp:38-40,90-91,137,1732-1763;
// LocalIdentity::sign is ed25519_sign, src/Identity.cpp:151-153). The private
// key never leaves the radio; the browser only carries bytes and the
// signature.
//
// The signature is raw ed25519 over our bytes, so the challenge starts with
// a fixed domain prefix: a sign-in challenge can never be mistaken for an
// advert, whose signed bytes start with the signer's 32-byte key
// (src/Mesh.cpp, createAdvert), nor an advert for a sign-in. The message
// also names the companion's key, so a signature is bound to the key the
// server issued the challenge for.
//
// The server keeps each challenge in memory, single use and short-lived,
// verifies the signature itself (read-only, #1283) and queues OpLoginSigned;
// the ingestor checks the signature again (Validate) and stores the proven
// sign-in, which the browser redeems for a session exactly as an advert-
// proven one (POST /api/account/session).

import (
	"crypto/ed25519"
	"encoding/hex"
	"strconv"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

const (
	// OpLoginSigned is a sign-in the companion proved by signing a
	// challenge: it carries PubKey, RedeemHash, Challenge and Signature.
	OpLoginSigned = "login-signed"
	// SignPrefix is the domain prefix of every sign-in challenge.
	SignPrefix = "MVLOGIN1\n"
	// SignChallengeTTL is how long a challenge may be signed and sent back:
	// the browser is connected to the companion already, so seconds do.
	SignChallengeTTL = 2 * time.Minute
	// SignatureHexLen is a hex ed25519 signature (firmware SIGNATURE_SIZE
	// 64, src/MeshCore.h:11).
	SignatureHexLen = 2 * ed25519.SignatureSize
	// MaxSignChallengeBytes bounds a challenge, as its fixed shape makes
	// it (at most 126 bytes): one CMD_SIGN_DATA frame (MAX_FRAME_SIZE 176
	// less the command byte, src/helpers/BaseSerialInterface.h:5) holds it
	// whole.
	MaxSignChallengeBytes = 160
)

// SignChallengeMessage is the exact text the companion signs:
// SignPrefix, the companion key, the nonce and the expiry (Unix ms), one per
// line. ASCII only.
func SignChallengeMessage(pubkey, nonce string, expiresAt int64) string {
	return challengeMessage(SignPrefix, pubkey, nonce, expiresAt)
}

func challengeMessage(prefix, pubkey, nonce string, expiresAt int64) string {
	return prefix + pubkey + "\n" + nonce + "\n" + strconv.FormatInt(expiresAt, 10)
}

// NewSignChallenge returns a fresh random nonce and the message to sign.
func NewSignChallenge(pubkey string, expiresAt int64) (nonce, message string, err error) {
	if nonce, err = NewID(); err != nil {
		return "", "", err
	}
	return nonce, SignChallengeMessage(pubkey, nonce, expiresAt), nil
}

// ParseSignChallenge splits a message SignChallengeMessage made; ok is
// false for anything else.
func ParseSignChallenge(msg string) (pubkey, nonce string, expiresAt int64, ok bool) {
	return parseChallenge(SignPrefix, msg)
}

func parseChallenge(prefix, msg string) (pubkey, nonce string, expiresAt int64, ok bool) {
	rest, found := strings.CutPrefix(msg, prefix)
	if !found {
		return "", "", 0, false
	}
	parts := strings.Split(rest, "\n")
	if len(parts) != 3 || !antennaclaim.ValidPubKey(parts[0]) || !ValidAccountID(parts[1]) ||
		parts[2] == "" || parts[2][0] < '1' || parts[2][0] > '9' {
		return "", "", 0, false
	}
	exp, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return "", "", 0, false
	}
	return parts[0], parts[1], exp, true
}

// VerifySignedChallenge reports whether sigHex is pubkey's ed25519
// signature over msg, and msg is a sign-in challenge for pubkey.
func VerifySignedChallenge(pubkey, msg, sigHex string) bool {
	return verifyChallenge(SignPrefix, pubkey, msg, sigHex)
}

func verifyChallenge(prefix, pubkey, msg, sigHex string) bool {
	pk, _, _, ok := parseChallenge(prefix, msg)
	if !ok || pk != pubkey || len(sigHex) != SignatureHexLen || !isLowerHex(sigHex) {
		return false
	}
	pub, err := hex.DecodeString(pubkey)
	if err != nil {
		return false
	}
	sig, err := hex.DecodeString(sigHex)
	if err != nil {
		return false
	}
	return ed25519.Verify(ed25519.PublicKey(pub), []byte(msg), sig)
}
