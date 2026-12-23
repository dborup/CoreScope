package gateway

// MeshCore's key handling and sealing as the firmware does it (lib/ed25519
// keypair.c and key_exchange.c, src/Utils.cpp), and as public/mesh-crypto.js
// does in the browser. The ingestor's background telemetry uses it
// with MeshView's own telemetry key, which a repeater's owner grants read
// access with `setperm <key> 1`. Standard library only.

import (
	"crypto/aes"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"errors"
	"math/big"
)

const (
	PubKeySize      = 32
	cipherKeySize   = 16
	cipherBlockSize = 16
	cipherMACSize   = 2
)

// Identity is a MeshCore key: the 32-byte seed, its Ed25519 public key, and
// the X25519 scalar the firmware derives from it (SHA-512 of the seed, the
// first half clamped).
type Identity struct {
	Seed   [32]byte
	PubKey [PubKeySize]byte
	scalar [32]byte
}

// IdentityFromSeed derives the key the firmware derives from seed.
func IdentityFromSeed(seed []byte) (*Identity, error) {
	if len(seed) != 32 {
		return nil, errors.New("a seed is 32 bytes")
	}
	id := &Identity{}
	copy(id.Seed[:], seed)
	copy(id.PubKey[:], ed25519.NewKeyFromSeed(seed)[32:])
	h := sha512.Sum512(seed)
	copy(id.scalar[:], h[:32])
	id.scalar[0] &= 248
	id.scalar[31] &= 63
	id.scalar[31] |= 64
	for i := range h {
		h[i] = 0
	}
	return id, nil
}

// Wipe zeroes the private parts.
func (id *Identity) Wipe() {
	for i := range id.Seed {
		id.Seed[i] = 0
	}
	for i := range id.scalar {
		id.scalar[i] = 0
	}
}

var curveP = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 255), big.NewInt(19))

// montgomeryU maps an Ed25519 public key to its X25519 u-coordinate,
// u = (1 + y) / (1 - y) mod p, as ed25519_key_exchange does.
func montgomeryU(edPub []byte) []byte {
	le := make([]byte, 32)
	for i := 0; i < 32; i++ {
		le[31-i] = edPub[i]
	}
	le[0] &= 0x7f // the sign bit of x
	y := new(big.Int).SetBytes(le)
	y.Mod(y, curveP)
	num := new(big.Int).Add(big.NewInt(1), y)
	den := new(big.Int).Sub(big.NewInt(1), y)
	den.Mod(den, curveP)
	inv := new(big.Int).Exp(den, new(big.Int).Sub(curveP, big.NewInt(2)), curveP)
	u := num.Mul(num, inv)
	u.Mod(u, curveP)
	be := u.FillBytes(make([]byte, 32))
	out := make([]byte, 32)
	for i := 0; i < 32; i++ {
		out[i] = be[31-i]
	}
	return out
}

// SharedSecret is the firmware's calcSharedSecret: X25519 of our scalar and
// the peer's public key in Montgomery form.
func (id *Identity) SharedSecret(peerPub []byte) ([]byte, error) {
	if len(peerPub) != PubKeySize {
		return nil, errors.New("a public key is 32 bytes")
	}
	priv, err := ecdh.X25519().NewPrivateKey(id.scalar[:])
	if err != nil {
		return nil, err
	}
	pub, err := ecdh.X25519().NewPublicKey(montgomeryU(peerPub))
	if err != nil {
		return nil, err
	}
	return priv.ECDH(pub) // refuses a low-order key (an all-zero result)
}

// EncryptThenMAC is Utils::encryptThenMAC: AES-128-ECB with the first 16
// bytes of the secret, the last block zero-padded, then HMAC-SHA256 over
// the ciphertext with all 32 bytes, cut to 2. Returns MAC | ciphertext.
func EncryptThenMAC(secret, plain []byte) ([]byte, error) {
	if len(secret) != PubKeySize {
		return nil, errors.New("a shared secret is 32 bytes")
	}
	block, err := aes.NewCipher(secret[:cipherKeySize])
	if err != nil {
		return nil, err
	}
	// Nothing in, no block out: the firmware's encrypt pads only a part block.
	n := (len(plain) + cipherBlockSize - 1) / cipherBlockSize * cipherBlockSize
	out := make([]byte, cipherMACSize+n)
	padded := make([]byte, n)
	copy(padded, plain)
	for i := 0; i < n; i += cipherBlockSize {
		block.Encrypt(out[cipherMACSize+i:], padded[i:i+cipherBlockSize])
	}
	for i := range padded {
		padded[i] = 0
	}
	m := hmac.New(sha256.New, secret)
	m.Write(out[cipherMACSize:])
	copy(out[:cipherMACSize], m.Sum(nil))
	return out, nil
}

// MACThenDecrypt is Utils::MACThenDecrypt: the plaintext with its zero
// padding, or false when the MAC does not match or the ciphertext is not
// whole blocks.
func MACThenDecrypt(secret, macAndCipher []byte) ([]byte, bool) {
	if len(secret) != PubKeySize || len(macAndCipher) <= cipherMACSize {
		return nil, false
	}
	c := macAndCipher[cipherMACSize:]
	if len(c)%cipherBlockSize != 0 {
		return nil, false
	}
	m := hmac.New(sha256.New, secret)
	m.Write(c)
	if subtle.ConstantTimeCompare(m.Sum(nil)[:cipherMACSize], macAndCipher[:cipherMACSize]) != 1 {
		return nil, false
	}
	block, err := aes.NewCipher(secret[:cipherKeySize])
	if err != nil {
		return nil, false
	}
	out := make([]byte, len(c))
	for i := 0; i < len(c); i += cipherBlockSize {
		block.Decrypt(out[i:], c[i:i+cipherBlockSize])
	}
	return out, true
}
