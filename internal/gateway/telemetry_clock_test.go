package gateway

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"testing"
)

// The clock request, against examples/simple_repeater/
// MyMesh.cpp onAnonDataRecv and handleAnonClockReq: an ANON_REQ, answered
// only when it comes DIRECT, whose plaintext is timestamp | 0x03 | the reply
// path's length byte | the reply path. The expected packet is the one
// public/mesh-remote.js buildAnonRequest makes for the same keys and
// timestamp (the browser's ping, answered on the bench by v1.15 and v1.19
// repeaters): key A to repeater B, no hops either way. Both path
// lengths, the packet's and the reply path's inside, are 0x40: no hops at
// 2-byte hashes.
const exampleClockReq = "1e404f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664dd6ba07262bfd82195e72d854643a5e439c7"

func TestBuildAnonBasic(t *testing.T) {
	a, b, s := keys(t)
	req, err := BuildAnonBasic(a, b.PubKey[:], s, Route{}, exampleTS+3)
	if err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(req); got != exampleClockReq {
		t.Fatalf("clock request %s, want the browser's %s", got, exampleClockReq)
	}
	// ANON_REQ, DIRECT, no hops at 2-byte hashes: dest hash | A's whole key
	// in clear | MAC | one cipher block.
	if req[0] != packetHeader(PayloadAnonReq, RouteDirect) || req[1] != 0x40 || req[2] != b.PubKey[0] ||
		!bytes.Equal(req[3:35], a.PubKey[:]) || len(req) != 2+1+32+2+16 {
		t.Fatalf("not a no-hop ANON_REQ from A to B: %x", req)
	}
	if info, reason := Check(req); reason != OK || info.SenderKey == "" || info.Flood {
		t.Fatalf("the gateway's rules refuse it: %v %+v", reason, info)
	}
	plain, ok := MACThenDecrypt(s, req[35:])
	if !ok {
		t.Fatal("the repeater cannot open it")
	}
	if binary.LittleEndian.Uint32(plain) != exampleTS+3 || !bytes.Equal(plain[4:6], []byte{AnonReqTypeBasic, 0x40}) ||
		!bytesZero(plain[6:]) {
		t.Fatalf("opened %x, want timestamp | 03 | 40 (no reply hops, 2-byte hashes)", plain)
	}
	if _, err := BuildAnonBasic(a, b.PubKey[:16], s, Route{}, 1); err == nil {
		t.Fatal("a short target taken")
	}
}

// handleAnonClockReq answers tag | its clock (seconds) | features: 0x80 is
// "forwarding turned off" (_prefs.disable_fwd), bits 0-1 a bridge type.
func TestParseClock(t *testing.T) {
	answer := func(clock uint32, features byte, tail ...byte) []byte {
		r := binary.LittleEndian.AppendUint32(nil, 4242)
		r = binary.LittleEndian.AppendUint32(r, clock)
		r = append(r, features)
		r = append(r, make([]byte, 7)...) // the cipher block's zero padding
		return append(r, tail...)
	}
	cases := []struct {
		name              string
		response          []byte
		clock             uint32
		off, complete, ok bool
	}{
		{"forwarding on", answer(1796385600, 0), 1796385600, false, true, true},
		{"forwarding off", answer(1796385600, 0x80), 1796385600, true, true, true},
		{"a bridge is not forwarding off", answer(7, 0x03), 7, false, true, true},
		{"a bridge with forwarding off", answer(7, 0x81), 7, true, true, true},
		{"a block from elsewhere after it", answer(7, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), 7, false, false, true},
		{"no features byte", answer(7, 0)[:8], 0, false, false, false},
		{"no clock", answer(7, 0)[:6], 0, false, false, false},
	}
	for _, c := range cases {
		got, complete, ok := ParseClock(c.response)
		if ok != c.ok || complete != c.complete {
			t.Errorf("%s: complete %v ok %v, want %v %v", c.name, complete, ok, c.complete, c.ok)
			continue
		}
		if ok && (got.Clock != c.clock || got.ForwardingOff != c.off) {
			t.Errorf("%s: %+v, want clock %d forwarding off %v", c.name, got, c.clock, c.off)
		}
	}
	// A padding byte that is not zero is a block from elsewhere too.
	r := answer(7, 0)
	r[12] = 9
	if _, complete, ok := ParseClock(r); !ok || complete {
		t.Errorf("non-zero padding: complete %v ok %v", complete, ok)
	}
}
