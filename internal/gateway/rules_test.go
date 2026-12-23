package gateway

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

type vector struct {
	Name   string `json:"name"`
	Hex    string `json:"hex"`
	Expect string `json:"expect"`
	Len    int    `json:"len"`
}

// The vectors are the observer firmware's own file (contract §14), copied
// byte for byte, so both sides check the same packets.
func loadVectors(t *testing.T) []vector {
	t.Helper()
	b, err := os.ReadFile("testdata/downlink-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Packets []vector `json:"packets"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Packets) < 10 {
		t.Fatalf("expected the full vector set, got %d packets", len(f.Packets))
	}
	return f.Packets
}

func TestVectorsGetTheContractReason(t *testing.T) {
	for _, v := range loadVectors(t) {
		tx, info, reason := CheckHex(v.Hex)
		want := Reason(v.Expect)
		if v.Expect == "ok" {
			want = OK
		}
		if reason != want {
			t.Errorf("%s: reason %q, want %q", v.Name, reason, want)
		}
		if reason == OK && (len(tx) != v.Len || info.Len != v.Len) {
			t.Errorf("%s: length %d/%d, want %d", v.Name, len(tx), info.Len, v.Len)
		}
	}
}

func TestInfoOfAllowedVectors(t *testing.T) {
	byName := map[string]vector{}
	for _, v := range loadVectors(t) {
		byName[v.Name] = v
	}
	cases := []struct {
		name      string
		route     int
		typ       int
		hops      int
		flood     bool
		dest      byte
		src       byte
		senderKey string
	}{
		{"guest login, ANON_REQ, DIRECT, no hops", RouteDirect, PayloadAnonReq, 0, false, 0x4f, 0, "79B5562E8FE654F94078B112E8A98BA7901F853AE695BED7E0E3910BAD049664"},
		{"first login, ANON_REQ, FLOOD", RouteFlood, PayloadAnonReq, 0, true, 0x4f, 0, "79B5562E8FE654F94078B112E8A98BA7901F853AE695BED7E0E3910BAD049664"},
		{"PATH, DIRECT, no hops", RouteDirect, PayloadPath, 0, false, 0x4f, 0x79, ""},
		{"status request, REQ, DIRECT, one hop d4", RouteDirect, PayloadReq, 1, false, 0x4f, 0x79, ""},
		{"CLI \"01|ver\", TXT_MSG, DIRECT, no hops", RouteDirect, PayloadTxtMsg, 0, false, 0x4f, 0x79, ""},
	}
	for _, c := range cases {
		v, ok := byName[c.name]
		if !ok {
			t.Fatalf("vector %q is missing", c.name)
		}
		_, info, reason := CheckHex(v.Hex)
		if reason != OK {
			t.Fatalf("%s: refused with %q", c.name, reason)
		}
		if info.Route != c.route || info.PayloadType != c.typ || info.Hops != c.hops || info.Flood != c.flood {
			t.Errorf("%s: got route %d type %d hops %d flood %v", c.name, info.Route, info.PayloadType, info.Hops, info.Flood)
		}
		if info.DestHash != c.dest || info.SrcHash != c.src {
			t.Errorf("%s: dest %02x src %02x, want %02x %02x", c.name, info.DestHash, info.SrcHash, c.dest, c.src)
		}
		if info.SenderKey != c.senderKey {
			t.Errorf("%s: sender key %q, want %q", c.name, info.SenderKey, c.senderKey)
		}
	}
}

// packet builds header + optional transport codes + path length + path + payload.
func packet(header byte, transport bool, pathLen byte, path []byte, payloadLen int) []byte {
	b := []byte{header}
	if transport {
		b = append(b, 0xaa, 0xbb, 0xcc, 0xdd)
	}
	b = append(b, pathLen)
	b = append(b, path...)
	return append(b, bytes.Repeat([]byte{0x11}, payloadLen)...)
}

func header(route, payloadType int) byte { return byte(payloadType<<2 | route) }

func TestBoundaries(t *testing.T) {
	cases := []struct {
		name string
		tx   []byte
		want Reason
	}{
		{"empty", nil, ReasonBadPacket},
		{"header only", []byte{header(RouteDirect, PayloadReq)}, ReasonBadPacket},
		{"256 bytes", packet(header(RouteDirect, PayloadReq), false, 0x3f, bytes.Repeat([]byte{1}, 63), 191), ReasonBadPacket},
		{"version bit 7", []byte{0x80 | header(RouteDirect, PayloadReq), 0, 1}, ReasonBadPacket},
		{"type ADVERT", packet(header(RouteDirect, 0x04), false, 0, nil, 20), ReasonType},
		{"type GRP_TXT", packet(header(RouteDirect, 0x05), false, 0, nil, 20), ReasonType},
		{"type RESPONSE", packet(header(RouteDirect, 0x01), false, 0, nil, 20), ReasonType},
		{"type ACK", packet(header(RouteDirect, 0x03), false, 0, nil, 20), ReasonType},
		{"TRANSPORT_DIRECT REQ", packet(header(RouteTransportDirect, PayloadReq), true, 0, nil, 20), ReasonRoute},
		{"TRANSPORT_DIRECT ANON_REQ", packet(header(RouteTransportDirect, PayloadAnonReq), true, 0, nil, 51), ReasonRoute},
		{"FLOOD PATH", packet(header(RouteFlood, PayloadPath), false, 0, nil, 20), ReasonRoute},
		{"FLOOD TXT_MSG", packet(header(RouteFlood, PayloadTxtMsg), false, 0, nil, 20), ReasonRoute},
		{"TRANSPORT_FLOOD REQ", packet(header(RouteTransportFlood, PayloadReq), true, 0, nil, 20), ReasonRoute},
		{"TRANSPORT_FLOOD ANON_REQ", packet(header(RouteTransportFlood, PayloadAnonReq), true, 0, nil, 51), OK},
		{"TRANSPORT_FLOOD cut in its transport codes", []byte{header(RouteTransportFlood, PayloadAnonReq), 1, 2, 3, 4}, ReasonBadPacket},
		{"FLOOD ANON_REQ with a hop", packet(header(RouteFlood, PayloadAnonReq), false, 1, []byte{0xd4}, 51), ReasonBadPacket},
		{"hash-size code 3", packet(header(RouteDirect, PayloadReq), false, 0xc0, nil, 20), ReasonBadPacket},
		{"path of 64 bytes (32 two-byte hops)", packet(header(RouteDirect, PayloadReq), false, 0x40|32, bytes.Repeat([]byte{2}, 64), 20), OK},
		{"path of 66 bytes (33 two-byte hops)", packet(header(RouteDirect, PayloadReq), false, 0x40|33, bytes.Repeat([]byte{2}, 66), 20), ReasonBadPacket},
		{"path shorter than its length byte", []byte{header(RouteDirect, PayloadReq), 3, 0xd4, 0xd5}, ReasonBadPacket},
		{"REQ payload 20", packet(header(RouteDirect, PayloadReq), false, 0, nil, 20), OK},
		{"REQ payload 19", packet(header(RouteDirect, PayloadReq), false, 0, nil, 19), ReasonBadPacket},
		{"REQ payload 4 (no cipher block)", packet(header(RouteDirect, PayloadReq), false, 0, nil, 4), ReasonBadPacket},
		{"REQ payload 28 (one and a half blocks)", packet(header(RouteDirect, PayloadReq), false, 0, nil, 28), ReasonBadPacket},
		{"ANON_REQ payload 59 (one and a half blocks)", packet(header(RouteDirect, PayloadAnonReq), false, 0, nil, 59), ReasonBadPacket},
		{"REQ payload 36", packet(header(RouteDirect, PayloadReq), false, 0, nil, 36), OK},
		{"REQ payload 180", packet(header(RouteDirect, PayloadReq), false, 0, nil, 180), OK},
		{"REQ payload 196", packet(header(RouteDirect, PayloadReq), false, 0, nil, 196), ReasonBadPacket},
		{"ANON_REQ payload 51", packet(header(RouteDirect, PayloadAnonReq), false, 0, nil, 51), OK},
		{"ANON_REQ payload 50", packet(header(RouteDirect, PayloadAnonReq), false, 0, nil, 50), ReasonBadPacket},
		{"ANON_REQ payload 35", packet(header(RouteDirect, PayloadAnonReq), false, 0, nil, 35), ReasonBadPacket},
		{"ANON_REQ payload 52", packet(header(RouteDirect, PayloadAnonReq), false, 0, nil, 52), ReasonBadPacket},
		{"ANON_REQ payload 179", packet(header(RouteDirect, PayloadAnonReq), false, 0, nil, 179), OK},
		{"ANON_REQ payload 195", packet(header(RouteDirect, PayloadAnonReq), false, 0, nil, 195), ReasonBadPacket},
		{"PATH payload 20", packet(header(RouteDirect, PayloadPath), false, 0, nil, 20), OK},
		{"TXT_MSG payload 20", packet(header(RouteDirect, PayloadTxtMsg), false, 0, nil, 20), OK},
	}
	for _, c := range cases {
		_, got := Check(c.tx)
		if got != c.want {
			t.Errorf("%s: reason %q, want %q", c.name, got, c.want)
		}
	}
}

// A packet with no hops at 2-byte hashes (path length 0x40), as
// the builders now make them, passes for each of the four types, and for
// the flood routes an ANON_REQ may take. Only hash-size code 3 is refused.
func TestNoHopsAtTwoByteHashesPass(t *testing.T) {
	cases := []struct {
		name  string
		tx    []byte
		route int
		typ   int
	}{
		{"REQ", packet(header(RouteDirect, PayloadReq), false, 0x40, nil, 20), RouteDirect, PayloadReq},
		{"TXT_MSG", packet(header(RouteDirect, PayloadTxtMsg), false, 0x40, nil, 20), RouteDirect, PayloadTxtMsg},
		{"PATH", packet(header(RouteDirect, PayloadPath), false, 0x40, nil, 20), RouteDirect, PayloadPath},
		{"ANON_REQ", packet(header(RouteDirect, PayloadAnonReq), false, 0x40, nil, 51), RouteDirect, PayloadAnonReq},
		{"FLOOD ANON_REQ", packet(header(RouteFlood, PayloadAnonReq), false, 0x40, nil, 51), RouteFlood, PayloadAnonReq},
		{"TRANSPORT_FLOOD ANON_REQ", packet(header(RouteTransportFlood, PayloadAnonReq), true, 0x40, nil, 51), RouteTransportFlood, PayloadAnonReq},
	}
	for _, c := range cases {
		info, reason := Check(c.tx)
		if reason != OK || info.Route != c.route || info.PayloadType != c.typ || info.Hops != 0 || info.HashSize != 2 || info.Len != len(c.tx) {
			t.Errorf("%s: %q %+v, want OK with no hops at 2-byte hashes", c.name, reason, info)
		}
	}
	if _, reason := Check(packet(header(RouteFlood, PayloadAnonReq), false, 0x41, []byte{0xd4, 0xd5}, 51)); reason != ReasonBadPacket {
		t.Errorf("a FLOOD with a 2-byte hop already in its path: %q", reason)
	}
}

// The payload limit is 184 bytes; a REQ cannot hit it exactly (4 + 16n),
// so this checks the limit itself with the largest packet that passes the
// block rule and one block more.
func TestPayloadLimitIsMaxPacketPayload(t *testing.T) {
	if MaxPacketPayload != 184 || MaxTransUnit != 255 || MaxPathSize != 64 {
		t.Fatalf("firmware constants changed: %d %d %d", MaxPacketPayload, MaxTransUnit, MaxPathSize)
	}
	ok := packet(header(RouteDirect, PayloadReq), false, 0, nil, 4+16*11) // 180
	if _, r := Check(ok); r != OK {
		t.Fatalf("180-byte payload refused: %q", r)
	}
	tooBig := packet(header(RouteDirect, PayloadReq), false, 0, nil, 4+16*12) // 196
	if _, r := Check(tooBig); r != ReasonBadPacket {
		t.Fatalf("196-byte payload: %q", r)
	}
}

func TestCheckHexRefusesNonHex(t *testing.T) {
	for _, s := range []string{"", "0", "zz", "02 00", "0x0200", strings.Repeat("ab", 256)} {
		if _, _, r := CheckHex(s); r == OK {
			t.Errorf("%q was accepted", s)
		}
	}
	if _, _, r := CheckHex("zz"); r != ReasonBadHex {
		t.Errorf("non-hex gives %q, want %q", r, ReasonBadHex)
	}
	if _, _, r := CheckHex(strings.Repeat("ab", 256)); r != ReasonBadPacket {
		t.Errorf("256 bytes of hex gives %q, want %q", r, ReasonBadPacket)
	}
}

func TestTypeVariants(t *testing.T) {
	// A DIRECT REQ with a 2-byte path: only the type bits may change.
	tx := packet(header(RouteDirect, PayloadReq), false, 0x41, []byte{0xd4, 0xd5}, 20)
	got := TypeVariants(tx)
	if len(got) != 4 {
		t.Fatalf("%d variants, want 4", len(got))
	}
	for i, typ := range []int{PayloadReq, PayloadResponse, PayloadTxtMsg, PayloadPath} {
		v := got[i]
		if int(v[0]>>2)&0x0f != typ || v[0]&0xc3 != tx[0]&0xc3 || !bytes.Equal(v[1:], tx[1:]) {
			t.Fatalf("variant %d: %x from %x", i, v, tx)
		}
	}
	got[0][1] = 0xff
	if tx[1] == 0xff {
		t.Fatal("a variant shares bytes with tx")
	}
	// A RESPONSE or a TXT_MSG gives the same four.
	for _, typ := range []int{PayloadResponse, PayloadTxtMsg, PayloadPath} {
		other := append([]byte(nil), tx...)
		other[0] = header(RouteDirect, typ)
		if vs := TypeVariants(other); len(vs) != 4 || !bytes.Equal(vs[0][:1], []byte{header(RouteDirect, PayloadReq)}) {
			t.Fatalf("type %d: %x", typ, vs)
		}
	}
	anon := packet(header(RouteFlood, PayloadAnonReq), false, 0, nil, 51)
	if vs := TypeVariants(anon); len(vs) != 1 || !bytes.Equal(vs[0], anon) {
		t.Fatalf("ANON_REQ variants %x", vs)
	}
	if TypeVariants(nil) != nil {
		t.Fatal("variants of nothing")
	}
}

func TestCheckHexAcceptsUppercase(t *testing.T) {
	lower := "22004f797fe9b912b15e3027a8e46b4b2a1095ba1299"
	tx, _, r := CheckHex(strings.ToUpper(lower))
	if r != OK || hex.EncodeToString(tx) != lower {
		t.Fatalf("uppercase hex: reason %q, bytes %x", r, tx)
	}
}
