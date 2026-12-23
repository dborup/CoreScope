package gateway

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"math"
	"testing"
)

// The firmware's lib/ed25519 test keys and the modem's sealing vectors, the
// same ones test-mesh-crypto.js checks the browser against.
const (
	fwSeedA  = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
	fwPubA   = "79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664"
	fwPrvA   = "70788f1a0cea001a2631dae5d05dbd062008d5b30f50b9e29beb2a7822289044"
	fwSeedB  = "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf"
	fwPubB   = "4fd099ccd47d7893dfe9ec24414ecb0d9b5420232aad30d91c465be33cbe65c4"
	fwSecret = "38d50ba39c5900d955d3ce5f164d5add3245956677ce46631f114dfb8c79a724"
	sealKey  = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
	// docs/specs/gateway-downlink.md §14 (key A to repeater B).
	// The PATH goes with no hops at 2-byte hashes and says the same of the
	// way back: path length 0x40 outside and inside the encryption. It is
	// the packet public/mesh-remote.js buildPath(NO_HOPS, NO_HOPS) makes
	// (test-mesh-remote.js).
	examplePath      = "22404f797883d4560811c3bb852bcf2365853d346dc7"
	exampleStatusReq = "0201d44f792eaef9afa7d7005c99cd690a35792ce0619b"
	exampleTS        = 1796385600
)

var sealVectors = [][2]string{
	{"01", "0683e37cd363dd7c87a09aff0e3e60e09c82"},
	{"01080f16", "d18f26fde2c65ae2dad128a4c1e086302f72"},
	{"01080f161d242b323940474e555c63", "3f604b23cec039377ea37a2fa17ff5d60910"},
	{"01080f161d242b323940474e555c636a", "3263da434aa5b8085c419eba7ab2d14a4977"},
	{"01080f161d242b323940474e555c636a71", "ecf8da434aa5b8085c419eba7ab2d14a4977ed7e83c33b0988a859f99a9b03f2a84a"},
	{"01080f161d242b323940474e555c636a71787f868d949ba2a9b0b7bec5ccd3da", "f587da434aa5b8085c419eba7ab2d14a4977fa82bd5a48f56501c64985c7d8e86eee"},
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func keys(t *testing.T) (*Identity, *Identity, []byte) {
	t.Helper()
	a, err := IdentityFromSeed(unhex(t, fwSeedA))
	if err != nil {
		t.Fatal(err)
	}
	b, err := IdentityFromSeed(unhex(t, fwSeedB))
	if err != nil {
		t.Fatal(err)
	}
	s, err := a.SharedSecret(b.PubKey[:])
	if err != nil {
		t.Fatal(err)
	}
	return a, b, s
}

func TestFirmwareKeys(t *testing.T) {
	a, b, s := keys(t)
	if got := hex.EncodeToString(a.PubKey[:]); got != fwPubA {
		t.Fatalf("public key A %s", got)
	}
	if got := hex.EncodeToString(a.scalar[:]); got != fwPrvA {
		t.Fatalf("scalar A %s (the first half of the firmware's private key)", got)
	}
	if got := hex.EncodeToString(b.PubKey[:]); got != fwPubB {
		t.Fatalf("public key B %s", got)
	}
	if got := hex.EncodeToString(s); got != fwSecret {
		t.Fatalf("secret A→B %s", got)
	}
	back, err := b.SharedSecret(a.PubKey[:])
	if err != nil || hex.EncodeToString(back) != fwSecret {
		t.Fatalf("secret B→A %x %v", back, err)
	}
	// The sign bit of x is not part of y: setting it gives the same secret.
	flipped := append([]byte(nil), b.PubKey[:]...)
	flipped[31] ^= 0x80
	if s2, err := a.SharedSecret(flipped); err != nil || !bytes.Equal(s2, s) {
		t.Fatalf("sign bit changed the secret: %x %v", s2, err)
	}
	a.Wipe()
	if a.Seed != [32]byte{} || a.scalar != [32]byte{} {
		t.Fatal("Wipe left private bytes")
	}
}

func TestKeyRefusals(t *testing.T) {
	if _, err := IdentityFromSeed(make([]byte, 31)); err == nil {
		t.Fatal("31-byte seed taken")
	}
	if _, err := IdentityFromSeed(make([]byte, 33)); err == nil {
		t.Fatal("33-byte seed taken")
	}
	a, _, _ := keys(t)
	if _, err := a.SharedSecret(make([]byte, 31)); err == nil {
		t.Fatal("31-byte public key taken")
	}
	// y = 1 maps to u = 0, a low-order point: X25519 gives all zeros.
	low := make([]byte, 32)
	low[0] = 1
	if s, err := a.SharedSecret(low); err == nil {
		t.Fatalf("a low-order key gave a secret %x", s)
	}
}

func TestSealVectors(t *testing.T) {
	key := unhex(t, sealKey)
	for _, v := range sealVectors {
		got, err := EncryptThenMAC(key, unhex(t, v[0]))
		if err != nil || hex.EncodeToString(got) != v[1] {
			t.Fatalf("seal %s: %x %v, want %s", v[0], got, err, v[1])
		}
		plain, ok := MACThenDecrypt(key, got)
		want := make([]byte, len(got)-2)
		copy(want, unhex(t, v[0]))
		if !ok || !bytes.Equal(plain, want) {
			t.Fatalf("open %s: %x %v", v[0], plain, ok)
		}
	}
	empty, _ := EncryptThenMAC(key, nil)
	if len(empty) != 2 {
		t.Fatalf("nothing sealed is a MAC alone, got %d bytes", len(empty))
	}
	if _, err := EncryptThenMAC(key[:16], []byte{1}); err == nil {
		t.Fatal("a 16-byte secret taken (the MAC uses all 32)")
	}
}

func TestOpenRefusals(t *testing.T) {
	key := unhex(t, sealKey)
	good := unhex(t, sealVectors[4][1])
	for name, in := range map[string][]byte{
		"empty":      nil,
		"a MAC only": good[:2],
		"part block": good[:2+17],
		"bad MAC":    append([]byte{good[0] ^ 1}, good[1:]...),
		"bad MAC 2":  append([]byte{good[0], good[1] ^ 1}, good[2:]...),
		"changed":    append(append([]byte(nil), good[:len(good)-1]...), good[len(good)-1]^1),
	} {
		if p, ok := MACThenDecrypt(key, in); ok {
			t.Fatalf("%s opened: %x", name, p)
		}
	}
	if _, ok := MACThenDecrypt(key[:31], good); ok {
		t.Fatal("a short secret opened it")
	}
}

func TestSpecExamples(t *testing.T) {
	a, b, s := keys(t)
	rand4 := unhex(t, "a1b2c3d4")
	path, err := BuildPath(a, b.PubKey[:], s, Route{}, rand4)
	if err != nil || hex.EncodeToString(path) != examplePath {
		t.Fatalf("PATH %x %v, want %s", path, err, examplePath)
	}
	// The spec's status request goes via one hop (d4); ours has none (at
	// 2-byte hashes), so only the payload after the path is the same.
	req, err := BuildRequest(a, b.PubKey[:], s, Route{}, exampleTS+1, ReqTypeGetStatus, rand4)
	if err != nil {
		t.Fatal(err)
	}
	ex := unhex(t, exampleStatusReq)
	if !bytes.Equal(req[:2], []byte{0x02, 0x40}) || !bytes.Equal(req[2:], ex[3:]) {
		t.Fatalf("status REQ %x, want 0240 + %x", req, ex[3:])
	}
	// The repeater opens it to tag | type | 0 0 0 0 (all sensors) | random.
	plain, ok := MACThenDecrypt(s, req[4:])
	if !ok || binary.LittleEndian.Uint32(plain) != exampleTS+1 || plain[4] != ReqTypeGetStatus ||
		!bytes.Equal(plain[5:9], []byte{0, 0, 0, 0}) || !bytes.Equal(plain[9:13], rand4) {
		t.Fatalf("opened %x %v", plain, ok)
	}
	if _, err := BuildRequest(a, b.PubKey[:], s, Route{}, 1, ReqTypeGetStatus, rand4[:3]); err == nil {
		t.Fatal("3 random bytes taken")
	}
	if _, err := BuildPath(a, b.PubKey[:16], s, Route{}, rand4); err == nil {
		t.Fatal("a short target taken")
	}
}

// Bits 6-7 of the path length byte are the hash-size code. A
// DIRECT packet with no hops is taken by whoever hears it whatever the code
// (Mesh.cpp: getPathHashCount() == 0), but a repeater that floods its
// answer gives it the request's hash size (simple_repeater/MyMesh.cpp
// sendFloodReply(…, packet->getPathHashSize())). So every packet the
// builders make says no hops at 2-byte hashes, 0x40, and so does the way
// back inside a PATH and a clock request (the repeater sends its DIRECT
// answers with that byte).
func TestBuildersSendNoHopsAtTwoByteHashes(t *testing.T) {
	a, b, s := keys(t)
	rand4 := unhex(t, "a1b2c3d4")
	req, err := BuildRequest(a, b.PubKey[:], s, Route{}, exampleTS+1, ReqTypeGetTelemetry, rand4)
	if err != nil {
		t.Fatal(err)
	}
	path, err := BuildPath(a, b.PubKey[:], s, Route{}, rand4)
	if err != nil {
		t.Fatal(err)
	}
	clock, err := BuildAnonBasic(a, b.PubKey[:], s, Route{}, exampleTS+2)
	if err != nil {
		t.Fatal(err)
	}
	for name, tx := range map[string][]byte{"REQ": req, "PATH": path, "clock ANON_REQ": clock} {
		info, reason := Check(tx)
		if tx[1] != 0x40 || reason != OK || info.Route != RouteDirect || info.Hops != 0 || info.HashSize != 2 {
			t.Errorf("%s: path length %#02x, %q %+v; want 0x40, DIRECT, no hops, 2-byte hashes", name, tx[1], reason, info)
		}
	}
	if plain, ok := MACThenDecrypt(s, path[4:]); !ok || plain[0] != 0x40 || plain[1] != pathNoExtra {
		t.Errorf("PATH opened %x %v, want 40 ff: no hops back at 2-byte hashes, nothing bundled", plain, ok)
	}
	if plain, ok := MACThenDecrypt(s, clock[35:]); !ok || plain[5] != 0x40 || !bytesZero(plain[6:]) {
		t.Errorf("clock request opened %x %v, want reply path length 40 and no path", plain, ok)
	}
}

// answer builds what repeater B sends to A: RESPONSE (or a PATH return
// carrying it), by flood over hops or direct, with 1-byte hashes.
func answer(t *testing.T, a, b *Identity, s []byte, ptype, route int, hops []byte, plain []byte) []byte {
	t.Helper()
	return answerPath(t, a, b, s, ptype, route, byte(len(hops)), hops, plain)
}

// answerPath is answer with the path length byte given, for other hash
// sizes.
func answerPath(t *testing.T, a, b *Identity, s []byte, ptype, route int, pathLen byte, path []byte, plain []byte) []byte {
	t.Helper()
	p, err := sealDatagram(b, a.PubKey[:], s, plain)
	if err != nil {
		t.Fatal(err)
	}
	out := []byte{packetHeader(ptype, route)}
	if route == RouteTransportFlood || route == RouteTransportDirect {
		out = append(out, 1, 2, 3, 4)
	}
	out = append(out, pathLen)
	out = append(out, path...)
	return append(out, p...)
}

// The answers to a request sent at 2-byte hashes: a flooded one
// comes at 2-byte hashes, a DIRECT one along a stored path of no hops
// carries 0x40, and a PATH return's own path may be 2-byte hops.
func TestReadReplyTwoByteHashes(t *testing.T) {
	a, b, s := keys(t)
	body := append(binary.LittleEndian.AppendUint32(nil, 78), unhex(t, "0174019c0167013a")...)
	flood := ReadReply(answerPath(t, a, b, s, PayloadResponse, RouteFlood, 0x42, []byte{0xaa, 0xbb, 0xcc, 0xdd}, body), a, b.PubKey[:], s)
	if flood == nil || !flood.Flood || flood.Hops != 2 || !bytes.HasPrefix(flood.Response, body) {
		t.Fatalf("flooded answer over two 2-byte hops %+v", flood)
	}
	direct := ReadReply(answerPath(t, a, b, s, PayloadResponse, RouteDirect, 0x40, nil, body), a, b.PubKey[:], s)
	if direct == nil || direct.Flood || direct.Hops != 0 || !bytes.HasPrefix(direct.Response, body) {
		t.Fatalf("direct answer with no hops at 2-byte hashes %+v", direct)
	}
	// A flooded PATH return over two 2-byte hops whose own path is those
	// hops: path length 42 | aabb ccdd | RESPONSE | body.
	pr := append([]byte{0x42, 0xcc, 0xdd, 0xaa, 0xbb, PayloadResponse}, body...)
	pathReply := ReadReply(answerPath(t, a, b, s, PayloadPath, RouteFlood, 0x42, []byte{0xaa, 0xbb, 0xcc, 0xdd}, pr), a, b.PubKey[:], s)
	if pathReply == nil || !pathReply.Flood || pathReply.Hops != 2 || !bytes.HasPrefix(pathReply.Response, body) {
		t.Fatalf("path return with 2-byte hops %+v", pathReply)
	}
	// One whose path claims more 2-byte hops (63) than the answer holds.
	if r := ReadReply(answerPath(t, a, b, s, PayloadPath, RouteFlood, 0x40, nil, []byte{0x7f, 0xcc, 0xdd}), a, b.PubKey[:], s); r != nil {
		t.Fatalf("a 2-byte path longer than the answer read as %+v", r)
	}
}

func TestReadReply(t *testing.T) {
	a, b, s := keys(t)
	body := append(binary.LittleEndian.AppendUint32(nil, 77), unhex(t, "0174019c0167013a")...)
	flood := ReadReply(answer(t, a, b, s, PayloadResponse, RouteFlood, []byte{0xaa, 0xbb}, body), a, b.PubKey[:], s)
	if flood == nil || !flood.Flood || flood.Hops != 2 || !bytes.HasPrefix(flood.Response, body) {
		t.Fatalf("flooded answer %+v", flood)
	}
	direct := ReadReply(answer(t, a, b, s, PayloadResponse, RouteDirect, nil, body), a, b.PubKey[:], s)
	if direct == nil || direct.Flood || !bytes.HasPrefix(direct.Response, body) {
		t.Fatalf("direct answer %+v", direct)
	}
	tf := ReadReply(answer(t, a, b, s, PayloadResponse, RouteTransportFlood, []byte{0xaa}, body), a, b.PubKey[:], s)
	if tf == nil || !tf.Flood || tf.Hops != 1 {
		t.Fatalf("transport flood %+v", tf)
	}
	// A PATH return to us carrying the answer: path 2 hops | RESPONSE | body.
	pr := append([]byte{0x02, 0xcc, 0xdd, 0xf1}, body...) // extra type's upper bits are reserved
	pathReply := ReadReply(answer(t, a, b, s, PayloadPath, RouteFlood, []byte{0xcc, 0xdd}, pr), a, b.PubKey[:], s)
	if pathReply == nil || !bytes.HasPrefix(pathReply.Response, body) {
		t.Fatalf("path return %+v", pathReply)
	}
	if tag, ok := Tag(flood.Response); !ok || tag != 77 {
		t.Fatalf("tag %d %v", tag, ok)
	}
	if _, ok := Tag([]byte{1, 2, 3}); ok {
		t.Fatal("a 3-byte answer has a tag")
	}

	c, _ := IdentityFromSeed(bytes.Repeat([]byte{9}, 32))
	other, _ := c.SharedSecret(a.PubKey[:])
	good := answer(t, a, b, s, PayloadResponse, RouteDirect, nil, body)
	for name, raw := range map[string][]byte{
		"nothing":            nil,
		"a header alone":     {packetHeader(PayloadResponse, RouteDirect)},
		"version 1":          append([]byte{good[0] | 0x40}, good[1:]...),
		"hash size code 3":   append([]byte{good[0], 0xC0}, good[2:]...),
		"path past the end":  {packetHeader(PayloadResponse, RouteDirect), 0x3F, 1},
		"to another key":     answer(t, b, b, s, PayloadResponse, RouteDirect, nil, body),
		"from another node":  answer(t, a, c, other, PayloadResponse, RouteDirect, nil, body),
		"a REQ":              answer(t, a, b, s, PayloadReq, RouteDirect, nil, body),
		"a TXT_MSG":          answer(t, a, b, s, PayloadTxtMsg, RouteDirect, nil, body),
		"bad MAC":            append(append([]byte(nil), good[:4]...), append([]byte{good[4] ^ 1}, good[5:]...)...),
		"PATH, no response":  answer(t, a, b, s, PayloadPath, RouteFlood, nil, []byte{0x00, pathNoExtra, 1, 2, 3, 4}),
		"PATH, bad path":     answer(t, a, b, s, PayloadPath, RouteFlood, nil, []byte{0xC1}),
		"PATH, cut":          answer(t, a, b, s, PayloadPath, RouteFlood, nil, []byte{0x05, 1}),
		"transport, no path": {packetHeader(PayloadResponse, RouteTransportDirect), 1, 2, 3, 4},
	} {
		if r := ReadReply(raw, a, b.PubKey[:], s); r != nil {
			t.Errorf("%s read as %+v", name, r)
		}
	}
	if r := ReadReply(good, a, b.PubKey[:16], s); r != nil {
		t.Fatal("a short target key read it")
	}
}

func TestParseTelemetry(t *testing.T) {
	tag := binary.LittleEndian.AppendUint32(nil, 9)
	// voltage 4.12 V, temperature 31.4 °C on channel 1, a GPS (skipped),
	// humidity 41 % on channel 2, then the cipher's zero padding.
	lpp := unhex(t, "0174019c0167013a"+"0188"+"000000000000000000"+"026852"+"0000")
	got, complete, ok := ParseTelemetry(append(tag, lpp...))
	want := []Reading{{"voltage", 1, 4.12}, {"temperature", 1, 31.4}, {"humidity", 2, 41}}
	if !ok || !complete || len(got) != len(want) {
		t.Fatalf("%v complete=%v ok=%v", got, complete, ok)
	}
	for i := range want {
		if got[i].Name != want[i].Name || got[i].Channel != want[i].Channel || math.Abs(got[i].Value-want[i].Value) > 1e-9 {
			t.Errorf("field %d: %+v, want %+v", i, got[i], want[i])
		}
	}
	// Two's complement at the edge, and a negative temperature.
	edge, _, _ := ParseTelemetry(append(tag, unhex(t, "016780000167ff9c")...))
	if len(edge) != 2 || edge[0].Value != -3276.8 || edge[1].Value != -10 {
		t.Fatalf("edge %v", edge)
	}
	// An unknown type stops it; the fields before are kept.
	part, complete, ok := ParseTelemetry(append(tag, unhex(t, "0174019c01ff00")...))
	if !ok || complete || len(part) != 1 {
		t.Fatalf("unknown type: %v %v %v", part, complete, ok)
	}
	// A field cut short too.
	cut, complete, _ := ParseTelemetry(append(tag, unhex(t, "0174019c016701")...))
	if complete || len(cut) != 1 {
		t.Fatalf("cut: %v %v", cut, complete)
	}
	if _, _, ok := ParseTelemetry([]byte{1, 2, 3}); ok {
		t.Fatal("an answer shorter than a tag")
	}
	// What follows the fields is the cipher's zero padding: anything else
	// (a block from elsewhere) makes the answer incomplete.
	for _, tail := range []string{"0000ff00", "00000001", "01"} {
		got, complete, ok := ParseTelemetry(append(tag, unhex(t, "0174019c"+tail)...))
		if !ok || complete || len(got) != 1 {
			t.Fatalf("tail %s: %v complete=%v ok=%v", tail, got, complete, ok)
		}
	}
	if got, complete, _ := ParseTelemetry(append(tag, unhex(t, "0174019c"+"00")...)); !complete || len(got) != 1 {
		t.Fatalf("one zero byte of padding: %v %v", got, complete)
	}
}
