package account

// Companion signature sign-in (#1170 M2, replacing #1018 M1b).
//
// The companion signs arbitrary bytes with its own ed25519 key:
// CMD_SIGN_START, CMD_SIGN_DATA (appends, at most MAX_SIGN_DATA_LEN = 8 KiB)
// and CMD_SIGN_FINISH, which answers RESP_CODE_SIGNATURE with
// self_id.sign over the buffer (firmware
// examples/companion_radio/MyMesh.cpp, CMD_SIGN_START..CMD_SIGN_FINISH;
// LocalIdentity::sign is ed25519_sign over the bytes as given, no prefix and
// no hash, src/Identity.cpp). The commands first shipped in companion
// firmware v1.4.0 (2025-03-19); an older companion answers RESP_CODE_ERR.
// The private key never leaves the radio; the browser only carries bytes and
// the signature.
//
// Owner decision (2026-12-05): this is a sign-in only. A companion that is
// already on an account (proven once by the code in its name, heard on air)
// and not blacklisted may sign in with it; it never creates an account nor
// adds a companion. The server checks everything itself and mints the
// session directly: no command, no write (#1283).
//
// The challenge is ASCII text, one field per line:
//
//	CoreScope-login-v1
//	<host>        the configured public host (branding.publicBaseUrl)
//	<nonce>       128 random bits, 32 lowercase hex
//	<expiry>      Unix ms
//
// The companion signs whatever it is given, so the binding to our host and
// the expiry are what keep a signature from being replayed elsewhere; the
// server additionally keeps each challenge single use.
//
// Why it can never be taken for a MeshCore signature: the only other thing a
// companion signs is its advert, whose signed bytes are
// pub_key(32) || timestamp(4) || app_data (src/Mesh.cpp, createAdvert). For
// a login signature to also verify as an advert, the first 32 bytes of the
// challenge would have to be the signer's own public key; they are the
// ASCII text "CoreScope-login-v1\n" and the start of the host, and no
// key can be chosen to equal fixed bytes. The reverse holds as well: an
// advert's bytes start with a key, never with our prefix, so ParseChallenge
// refuses them (ParseSignChallenge). The prefix is versioned (v1) and differs from #1018 M1b's
// "MVLOGIN1" and #1129's "MVADDID1": those messages named the key and no
// host, so a signature over one of them never verifies as a v1 challenge.

import (
	"crypto/ed25519"
	"encoding/hex"
	"strconv"
	"strings"
	"time"
)

const (
	// SignPrefix is the domain prefix of every sign-in challenge.
	SignPrefix = "CoreScope-login-v1\n"
	// SignChallengeTTL is how long a challenge may be signed and sent back:
	// the browser is connected to the companion already, so seconds do.
	SignChallengeTTL = 2 * time.Minute
	// SignatureHexLen is a hex ed25519 signature (firmware SIGNATURE_SIZE
	// 64, src/MeshCore.h).
	SignatureHexLen = 2 * ed25519.SignatureSize
	// MaxSignHostLen bounds the host line (a DNS name is at most 253
	// characters; a port adds 6).
	MaxSignHostLen = 260
	// MaxSignChallengeBytes bounds a challenge: the prefix, the host, the
	// nonce and the expiry with their newlines. Far under the firmware's
	// MAX_SIGN_DATA_LEN (8 KiB); the browser sends it in CMD_SIGN_DATA
	// chunks of at most one frame (MAX_FRAME_SIZE 176).
	MaxSignChallengeBytes = len(SignPrefix) + MaxSignHostLen + 1 + IDLen + 1 + 19
)

// ValidSignHost accepts a host line: 1 to MaxSignHostLen printable ASCII
// characters with no space, no newline and no upper case (hosts compare
// lower-cased).
func ValidSignHost(h string) bool {
	if h == "" || len(h) > MaxSignHostLen {
		return false
	}
	for i := 0; i < len(h); i++ {
		c := h[i]
		if c <= ' ' || c > '~' || (c >= 'A' && c <= 'Z') {
			return false
		}
	}
	return true
}

// SignChallengeMessage is the exact text the companion signs.
func SignChallengeMessage(host, nonce string, expiresAt int64) string {
	return SignPrefix + host + "\n" + nonce + "\n" + strconv.FormatInt(expiresAt, 10)
}

// NewSignChallenge returns a fresh random nonce (128 bits) and the message
// to sign for host. host must pass ValidSignHost.
func NewSignChallenge(host string, expiresAt int64) (nonce, message string, err error) {
	if !ValidSignHost(host) {
		return "", "", ErrInvalidCommand
	}
	if nonce, err = NewID(); err != nil {
		return "", "", err
	}
	return nonce, SignChallengeMessage(host, nonce, expiresAt), nil
}

// ParseSignChallenge splits a message SignChallengeMessage made; ok is
// false for anything else, an advert's signed bytes included.
func ParseSignChallenge(msg string) (host, nonce string, expiresAt int64, ok bool) {
	if len(msg) > MaxSignChallengeBytes {
		return "", "", 0, false
	}
	rest, found := strings.CutPrefix(msg, SignPrefix)
	if !found {
		return "", "", 0, false
	}
	parts := strings.Split(rest, "\n")
	if len(parts) != 3 || !ValidSignHost(parts[0]) || !ValidAccountID(parts[1]) ||
		parts[2] == "" || parts[2][0] < '1' || parts[2][0] > '9' {
		return "", "", 0, false
	}
	exp, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return "", "", 0, false
	}
	return parts[0], parts[1], exp, true
}

// VerifySignedChallenge reports whether sigHex (lowercase hex) is
// pubkeyHex's (lowercase hex) ed25519 signature over msg, and msg is a
// well-formed sign-in challenge. It does not check the host, the expiry or
// whether the challenge was issued: the caller does.
func VerifySignedChallenge(pubkeyHex, msg, sigHex string) bool {
	if _, _, _, ok := ParseSignChallenge(msg); !ok {
		return false
	}
	return verifyEd25519(pubkeyHex, msg, sigHex)
}

// verifyEd25519 reports whether sigHex is pubkeyHex's ed25519 signature
// over msg; both lowercase hex.
func verifyEd25519(pubkeyHex, msg, sigHex string) bool {
	if len(pubkeyHex) != 2*ed25519.PublicKeySize || !isLowerHex(pubkeyHex) ||
		len(sigHex) != SignatureHexLen || !isLowerHex(sigHex) {
		return false
	}
	pub, err := hex.DecodeString(pubkeyHex)
	if err != nil {
		return false
	}
	sig, err := hex.DecodeString(sigHex)
	if err != nil {
		return false
	}
	return ed25519.Verify(ed25519.PublicKey(pub), []byte(msg), sig)
}
