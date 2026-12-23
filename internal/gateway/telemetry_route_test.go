package gateway

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"strings"
	"testing"
)

// The builders along one hop: key A to repeater B through a
// repeater whose key starts 5a17, at 2-byte hashes. Each is the packet
// public/mesh-remote.js makes for the same keys, tag and random bytes along
// {hashSize: 2, hops: ['5a17']}, with the same route as the way back where
// there is one (test-mesh-remote.js checks the same hex).
const (
	exampleHop          = "5a17"
	examplePathHop      = "22415a174f79fbe34be0d025552e98e3b326bd842bef60a6"
	exampleStatusHop    = "02415a174f792eaef9afa7d7005c99cd690a35792ce0619b"
	exampleTelemetryHop = "02415a174f790a4a4417a8cf571c4dea5f447e3138ba5e0d"
	exampleClockHop     = "1e415a174f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664f1b68568bc3787ed586fbbd7432010dad282"
	// exampleLoginHop is the browser's guest login along the hop (test-mesh-remote.js
	// builds the same hex). Go builds no login.
	exampleLoginHop = "1e415a174f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966474d8cacbf67aed91c35f851aab0c39e510f6"
)

// The builders along a chain: the same keys, tag and random
// bytes through [5a17, 77aa] and [5a17, 77aa, 9c3e], in order from the
// observer. The packet's own path is the chain; the way back inside the
// PATH and the clock request is the chain reversed, the way the target's
// answer goes (Mesh.cpp onPeerPathRecv; MyMesh.cpp sendDirect along the
// reply path). public/mesh-remote.js builds the same hex along the chain,
// with MeshRemote.loginRoutes' way back (test-mesh-remote.js).
var exampleChains = []struct {
	hops, back                           string
	path, statusReq, telemetryReq, clock string
}{
	{
		hops: "5a1777aa", back: "77aa5a17",
		path:         "22425a1777aa4f79b8b35e5fc20a30faf0cc560b6ead3bf690fb",
		statusReq:    "02425a1777aa4f792eaef9afa7d7005c99cd690a35792ce0619b",
		telemetryReq: "02425a1777aa4f790a4a4417a8cf571c4dea5f447e3138ba5e0d",
		clock:        "1e425a1777aa4f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966464b67cce10e76b8324ca1c2bd23ce93f27f9",
	},
	{
		hops: "5a1777aa9c3e", back: "9c3e77aa5a17",
		path:         "22435a1777aa9c3e4f792bfc907017b5d639a8d28390e3eb3a821f3f",
		statusReq:    "02435a1777aa9c3e4f792eaef9afa7d7005c99cd690a35792ce0619b",
		telemetryReq: "02435a1777aa9c3e4f790a4a4417a8cf571c4dea5f447e3138ba5e0d",
		clock:        "1e435a1777aa9c3e4f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664d2f35bb18dd668cf29afcbbaada77c294460",
	},
}

func TestBuildersAlongAChain(t *testing.T) {
	a, b, s := keys(t)
	rand4 := unhex(t, "a1b2c3d4")
	for _, ch := range exampleChains {
		r := Route{Hops: unhex(t, ch.hops)}
		n := len(ch.hops) / HopHexLen
		for _, c := range []struct {
			name, want string
			build      func() ([]byte, error)
		}{
			{"PATH", ch.path, func() ([]byte, error) { return BuildPath(a, b.PubKey[:], s, r, rand4) }},
			{"status REQ", ch.statusReq, func() ([]byte, error) {
				return BuildRequest(a, b.PubKey[:], s, r, exampleTS+1, ReqTypeGetStatus, rand4)
			}},
			{"sensors REQ", ch.telemetryReq, func() ([]byte, error) {
				return BuildRequest(a, b.PubKey[:], s, r, exampleTS+1, ReqTypeGetTelemetry, rand4)
			}},
			{"clock ANON_REQ", ch.clock, func() ([]byte, error) { return BuildAnonBasic(a, b.PubKey[:], s, r, exampleTS+3) }},
		} {
			tx, err := c.build()
			if err != nil {
				t.Fatalf("%s along [%s]: %v", c.name, ch.hops, err)
			}
			if got := hex.EncodeToString(tx); got != c.want {
				t.Errorf("%s along [%s] %s, want the browser's %s", c.name, ch.hops, got, c.want)
			}
			// The rules take it as it is: DIRECT along the chain, to B.
			b2, info, reason := CheckHex(hex.EncodeToString(tx))
			if reason != OK || info.Route != RouteDirect || info.Hops != n || info.HashSize != 2 || info.DestHash != b.PubKey[0] || PathHex(b2, info) != ch.hops {
				t.Errorf("%s along [%s]: the rules say %q %+v; want DIRECT along the chain, to B", c.name, ch.hops, reason, info)
			}
		}
	}
}

// The way back inside is the chain reversed: B answers along it, and the
// first repeater it reaches is the one nearest to B. With one
// hop the two are the same, so only a chain shows it.
func TestWayBackIsTheChainReversed(t *testing.T) {
	a, b, s := keys(t)
	rand4 := unhex(t, "a1b2c3d4")
	for _, ch := range exampleChains {
		r := Route{Hops: unhex(t, ch.hops)}
		lenByte := byte(0x40 | len(ch.hops)/HopHexLen)
		back := unhex(t, ch.back)
		path, err := BuildPath(a, b.PubKey[:], s, r, rand4)
		if err != nil {
			t.Fatal(err)
		}
		at := 2 + len(r.Hops) + 2 // header, path length, the chain, the two hashes
		plain, ok := MACThenDecrypt(s, path[at:])
		want := append(append([]byte{lenByte}, back...), pathNoExtra, 0xa1, 0xb2, 0xc3, 0xd4)
		if !ok || !bytes.Equal(plain[:len(want)], want) || !bytesZero(plain[len(want):]) {
			t.Errorf("PATH along [%s] opened %x %v, want %x: the chain reversed", ch.hops, plain, ok, want)
		}
		clock, err := BuildAnonBasic(a, b.PubKey[:], s, r, exampleTS+3)
		if err != nil {
			t.Fatal(err)
		}
		at = 2 + len(r.Hops) + 1 + PubKeySize // header, path length, the chain, dest hash, our key
		plain, ok = MACThenDecrypt(s, clock[at:])
		want = append([]byte{AnonReqTypeBasic, lenByte}, back...)
		if !ok || binary.LittleEndian.Uint32(plain) != exampleTS+3 || !bytes.Equal(plain[4:4+len(want)], want) || !bytesZero(plain[4+len(want):]) {
			t.Errorf("clock request along [%s] opened %x %v, want timestamp | %x", ch.hops, plain, ok, want)
		}
	}
	// The route given is not changed by reversing it.
	r := Route{Hops: unhex(t, exampleChains[0].hops)}
	if _, err := BuildPath(a, b.PubKey[:], s, r, rand4); err != nil || hex.EncodeToString(r.Hops) != exampleChains[0].hops {
		t.Errorf("the route after a PATH: %x %v", r.Hops, err)
	}
}

func TestBuildersAlongOneHop(t *testing.T) {
	a, b, s := keys(t)
	rand4 := unhex(t, "a1b2c3d4")
	r := Route{Hops: unhex(t, exampleHop)}
	for _, c := range []struct {
		name, want string
		build      func() ([]byte, error)
	}{
		{"PATH", examplePathHop, func() ([]byte, error) { return BuildPath(a, b.PubKey[:], s, r, rand4) }},
		{"status REQ", exampleStatusHop, func() ([]byte, error) {
			return BuildRequest(a, b.PubKey[:], s, r, exampleTS+1, ReqTypeGetStatus, rand4)
		}},
		{"sensors REQ", exampleTelemetryHop, func() ([]byte, error) {
			return BuildRequest(a, b.PubKey[:], s, r, exampleTS+1, ReqTypeGetTelemetry, rand4)
		}},
		{"clock ANON_REQ", exampleClockHop, func() ([]byte, error) { return BuildAnonBasic(a, b.PubKey[:], s, r, exampleTS+3) }},
	} {
		tx, err := c.build()
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got := hex.EncodeToString(tx); got != c.want {
			t.Errorf("%s %s, want the browser's %s", c.name, got, c.want)
		}
		// The gateway's rules (the server's and the Scout's) take it as it
		// is: DIRECT, one hop of 2 bytes, to B.
		_, info, reason := CheckHex(hex.EncodeToString(tx))
		if reason != OK || info.Route != RouteDirect || info.Flood || info.Hops != 1 || info.HashSize != 2 || info.DestHash != b.PubKey[0] {
			t.Errorf("%s: the rules say %q %+v; want DIRECT, one 2-byte hop, to B", c.name, reason, info)
		}
	}
}

// The way back inside names the hop too, so B answers along it: the PATH's
// path length 0x41 and the hop before the empty extra, the clock request's
// reply path length 0x41 and the hop after its type.
func TestWayBackAlongOneHop(t *testing.T) {
	a, b, s := keys(t)
	rand4 := unhex(t, "a1b2c3d4")
	hop := unhex(t, exampleHop)
	path, err := BuildPath(a, b.PubKey[:], s, Route{Hops: hop}, rand4)
	if err != nil {
		t.Fatal(err)
	}
	plain, ok := MACThenDecrypt(s, path[6:])
	want := append(append([]byte{0x41}, hop...), pathNoExtra, 0xa1, 0xb2, 0xc3, 0xd4)
	if !ok || !bytes.Equal(plain[:len(want)], want) || !bytesZero(plain[len(want):]) {
		t.Errorf("PATH opened %x %v, want %x: one hop back at 2-byte hashes, nothing bundled", plain, ok, want)
	}
	clock, err := BuildAnonBasic(a, b.PubKey[:], s, Route{Hops: hop}, exampleTS+3)
	if err != nil {
		t.Fatal(err)
	}
	plain, ok = MACThenDecrypt(s, clock[37:])
	want = append([]byte{AnonReqTypeBasic, 0x41}, hop...)
	if !ok || binary.LittleEndian.Uint32(plain) != exampleTS+3 || !bytes.Equal(plain[4:8], want) || !bytesZero(plain[8:]) {
		t.Errorf("clock request opened %x %v, want timestamp | %x", plain, ok, want)
	}
}

// A request's payload does not depend on its route: the MAC covers only the
// payload, so the hop goes in front of the same bytes. The neighbours
// request (the browser has no builder for it) is checked that way.
func TestRequestPayloadIsTheSameAlongAHop(t *testing.T) {
	a, b, s := keys(t)
	rand4 := unhex(t, "a1b2c3d4")
	hop := unhex(t, exampleHop)
	for _, reqType := range []byte{ReqTypeGetStatus, ReqTypeGetTelemetry, ReqTypeGetNeighbours, ReqTypeGetOwnerInfo} {
		direct, err := BuildRequest(a, b.PubKey[:], s, Route{}, 77, reqType, rand4)
		if err != nil {
			t.Fatal(err)
		}
		along, err := BuildRequest(a, b.PubKey[:], s, Route{Hops: hop}, 77, reqType, rand4)
		if err != nil {
			t.Fatal(err)
		}
		want := append(append([]byte{direct[0], 0x41}, hop...), direct[2:]...)
		if !bytes.Equal(along, want) {
			t.Errorf("type %#02x: %x, want %x", reqType, along, want)
		}
	}
}

// The gateway's rules (the server's and the Scout's) take the browser's
// login along the hop as it is: DIRECT, an ANON_REQ with one 2-byte hop,
// from A to B. The same login flooded is refused: a flood has no hops yet.
func TestRulesTakeTheBrowsersLoginAlongOneHop(t *testing.T) {
	a, b, _ := keys(t)
	_, info, reason := CheckHex(exampleLoginHop)
	if reason != OK || info.Route != RouteDirect || info.Flood || info.PayloadType != PayloadAnonReq || info.Hops != 1 || info.HashSize != 2 ||
		info.DestHash != b.PubKey[0] || info.SenderKey != strings.ToUpper(hex.EncodeToString(a.PubKey[:])) {
		t.Errorf("the rules say %q %+v; want DIRECT, an ANON_REQ with one 2-byte hop, from A to B", reason, info)
	}
	flood := unhex(t, exampleLoginHop)
	flood[0] = flood[0]&^0x03 | RouteFlood
	if _, _, reason := CheckHex(hex.EncodeToString(flood)); reason != ReasonBadPacket {
		t.Errorf("flooded along the hop: %q, want %q", reason, ReasonBadPacket)
	}
}

// PathHex reads the hops of a packet Check allowed: the
// browser's login and the PATH along [5a17], two 1-byte hops, and nothing
// of a packet with no hops, at 1-byte or 2-byte hashes.
func TestPathHex(t *testing.T) {
	twoOneByte := "0202d4e5" + exampleStatusHop[8:]
	noHops := "0240" + exampleStatusHop[8:]
	noHopsOneByte := "0200" + exampleStatusHop[8:]
	for tx, want := range map[string]string{
		exampleLoginHop: "5a17", examplePathHop: "5a17", exampleStatusHop: "5a17",
		twoOneByte: "d4e5", noHops: "", noHopsOneByte: "", exampleClockReq: "",
	} {
		b, info, reason := CheckHex(tx)
		if reason != OK {
			t.Fatalf("%s…: %q", tx[:8], reason)
		}
		if got := PathHex(b, info); got != want {
			t.Errorf("%s…: %q, want %q", tx[:8], got, want)
		}
	}
	// Given the info of a longer packet, a packet too short for its path
	// has none.
	b, info, _ := CheckHex(examplePathHop)
	if got := PathHex(b[:3], info); got != "" {
		t.Errorf("too short: %q", got)
	}
}

// A route is up to MaxRouteHops hops of 2 bytes: anything
// else is refused by every builder, before anything is sealed.
func TestBuildersRefuseOtherRoutes(t *testing.T) {
	a, b, s := keys(t)
	rand4 := unhex(t, "a1b2c3d4")
	for name, hop := range map[string][]byte{
		"a 1-byte hop":     {0x5a},
		"a 3-byte hop":     {0x5a, 0x17, 0x01},
		"a hop and a half": {0x5a, 0x17, 0x77},
		"five hops":        {0x5a, 0x17, 0x77, 0xaa, 0x9c, 0x3e, 0x01, 0x02, 0x03, 0x04},
	} {
		r := Route{Hops: hop}
		if tx, err := BuildRequest(a, b.PubKey[:], s, r, 1, ReqTypeGetStatus, rand4); err == nil {
			t.Errorf("REQ along %s: %x", name, tx)
		}
		if tx, err := BuildPath(a, b.PubKey[:], s, r, rand4); err == nil {
			t.Errorf("PATH along %s: %x", name, tx)
		}
		if tx, err := BuildAnonBasic(a, b.PubKey[:], s, r, 1); err == nil {
			t.Errorf("clock request along %s: %x", name, tx)
		}
	}
	// Four hops are the most, and are built.
	four := Route{Hops: unhex(t, "5a1777aa9c3e0102")}
	if _, err := BuildRequest(a, b.PubKey[:], s, four, 1, ReqTypeGetStatus, rand4); err != nil {
		t.Errorf("REQ along four hops: %v", err)
	}
	if _, err := BuildPath(a, b.PubKey[:], s, four, rand4); err != nil {
		t.Errorf("PATH along four hops: %v", err)
	}
	if _, err := BuildAnonBasic(a, b.PubKey[:], s, four, 1); err != nil {
		t.Errorf("clock request along four hops: %v", err)
	}
}
