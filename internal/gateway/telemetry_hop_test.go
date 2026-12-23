package gateway

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
)

// An answer says the path it was heard with: the target's own
// DIRECT copy carries the way it keeps for our key, the hop's copy sent on
// has none left, a flooded one the hops it took.
func TestReadReplyKeepsThePath(t *testing.T) {
	a, b, s := keys(t)
	body := append(binary.LittleEndian.AppendUint32(nil, 79), unhex(t, "0174019c0167013a")...)
	hop := unhex(t, exampleHop)
	own := ReadReply(answerPath(t, a, b, s, PayloadResponse, RouteDirect, 0x41, hop, body), a, b.PubKey[:], s)
	if own == nil || own.Flood || own.Hops != 1 || own.HashSize != 2 || !bytes.Equal(own.Path, hop) || !bytes.HasPrefix(own.Response, body) {
		t.Fatalf("the target's own copy along [%s]: %+v", exampleHop, own)
	}
	sentOn := ReadReply(answerPath(t, a, b, s, PayloadResponse, RouteDirect, 0x40, nil, body), a, b.PubKey[:], s)
	if sentOn == nil || sentOn.Hops != 0 || sentOn.HashSize != 2 || len(sentOn.Path) != 0 {
		t.Fatalf("the hop's copy: %+v", sentOn)
	}
	flood := ReadReply(answerPath(t, a, b, s, PayloadResponse, RouteFlood, 0x42, unhex(t, "aabbccdd"), body), a, b.PubKey[:], s)
	if flood == nil || !flood.Flood || flood.Hops != 2 || !bytes.Equal(flood.Path, unhex(t, "aabbccdd")) {
		t.Fatalf("a flooded copy: %+v", flood)
	}
	oneByte := ReadReply(answerPath(t, a, b, s, PayloadResponse, RouteDirect, 0x01, []byte{0x5a}, body), a, b.PubKey[:], s)
	if oneByte == nil || oneByte.Hops != 1 || oneByte.HashSize != 1 || !bytes.Equal(oneByte.Path, []byte{0x5a}) {
		t.Fatalf("a copy with a 1-byte hop: %+v", oneByte)
	}
}

// An opt-in names its route as hops of 4 lowercase hex run together, one
// to MaxRouteHops of them, and only when turning on.
func TestTelemetryRequestHop(t *testing.T) {
	target := strings.Repeat("ab", 32)
	observer := strings.Repeat("CD", 32)
	good := TelemetryRequest{RequestID: strings.Repeat("0", 31) + "1", CreatedAt: 1, AccountID: "a", Target: target, Observer: observer,
		On: true, Hop: "5a17"}
	if good.Validate() != nil {
		t.Fatal("an opt-in with a hop refused")
	}
	for _, hop := range []string{"5a177701", "5a1777019c3e0102"} {
		r := good
		r.Hop = hop
		if r.Validate() != nil {
			t.Errorf("an opt-in along [%s] refused", hop)
		}
	}
	yes := true
	for name, mod := range map[string]func(*TelemetryRequest){
		"upper hop":        func(r *TelemetryRequest) { r.Hop = "5A17" },
		"short hop":        func(r *TelemetryRequest) { r.Hop = "5a1" },
		"long hop":         func(r *TelemetryRequest) { r.Hop = "5a171" },
		"five hops":        func(r *TelemetryRequest) { r.Hop = "5a1777019c3e01020304" },
		"a hop and a half": func(r *TelemetryRequest) { r.Hop = "5a17770" },
		"an upper second":  func(r *TelemetryRequest) { r.Hop = "5a177A01" },
		"hop not hex":      func(r *TelemetryRequest) { r.Hop = "5z17" },
		"hop when off":     func(r *TelemetryRequest) { r.On, r.Observer = false, "" },
		"hop with a hide":  func(r *TelemetryRequest) { r.On, r.Observer, r.AccountID, r.Hide = false, "", "", &yes },
	} {
		r := good
		mod(&r)
		if r.Validate() == nil {
			t.Errorf("%s: taken", name)
		}
	}
}

// The owner's autoSwitch comes only with on; an automatic switch
// only with on, without the owner's choice, from a well-formed route
// other than the one it switches to.
func TestTelemetryRequestAutoSwitch(t *testing.T) {
	target := strings.Repeat("ab", 32)
	observer := strings.Repeat("CD", 32)
	other := strings.Repeat("EF", 32)
	yes, no := true, false
	base := TelemetryRequest{RequestID: strings.Repeat("0", 31) + "1", CreatedAt: 1, AccountID: "a", Target: target, Observer: observer, On: true, Hop: "5a17"}
	for name, mod := range map[string]func(*TelemetryRequest){
		"the owner's on":         func(r *TelemetryRequest) { r.AutoSwitch = &yes },
		"the owner's off choice": func(r *TelemetryRequest) { r.AutoSwitch = &no },
		"a switch from direct":   func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: observer} },
		"a switch from another":  func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: other, FromHop: "5a17"} },
		"a switch to direct": func(r *TelemetryRequest) {
			r.Hop, r.Auto = "", &TelemetrySwitch{FromObserver: observer, FromHop: "5a17"}
		},
		"a switch to another hop": func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: observer, FromHop: "4911"} },
		"a switch from a chain":   func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: other, FromHop: "5a174911"} },
		"a switch to a chain": func(r *TelemetryRequest) {
			r.Hop, r.Auto = "5a174911", &TelemetrySwitch{FromObserver: observer, FromHop: "5a17"}
		},
		"the choice alone, on":  func(r *TelemetryRequest) { r.On, r.Observer, r.Hop, r.AutoSwitch = false, "", "", &yes },
		"the choice alone, off": func(r *TelemetryRequest) { r.On, r.Observer, r.Hop, r.AutoSwitch = false, "", "", &no },
	} {
		r := base
		mod(&r)
		if err := r.Validate(); err != nil {
			t.Errorf("%s: refused", name)
		}
	}
	for name, mod := range map[string]func(*TelemetryRequest){
		"autoSwitch with a hide": func(r *TelemetryRequest) {
			r.On, r.Observer, r.Hop, r.AccountID, r.Hide, r.AutoSwitch = false, "", "", "", &yes, &no
		},
		"the choice alone with an observer": func(r *TelemetryRequest) { r.On, r.Hop, r.AutoSwitch = false, "", &yes },
		"the choice alone with a hop":       func(r *TelemetryRequest) { r.On, r.Observer, r.AutoSwitch = false, "", &yes },
		"the choice alone without an account": func(r *TelemetryRequest) {
			r.On, r.Observer, r.Hop, r.AccountID, r.AutoSwitch = false, "", "", "", &yes
		},
		"a switch with off": func(r *TelemetryRequest) {
			r.On, r.Observer, r.Hop, r.Auto = false, "", "", &TelemetrySwitch{FromObserver: other}
		},
		"a switch and the choice":    func(r *TelemetryRequest) { r.AutoSwitch, r.Auto = &yes, &TelemetrySwitch{FromObserver: other} },
		"a switch to the same":       func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: observer, FromHop: "5a17"} },
		"a switch from lower case":   func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: strings.ToLower(other)} },
		"a switch from a short key":  func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: other[:62]} },
		"a switch from no key":       func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{} },
		"a switch from an upper hop": func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: other, FromHop: "5A17"} },
		"a switch from five hops": func(r *TelemetryRequest) {
			r.Auto = &TelemetrySwitch{FromObserver: other, FromHop: "5a1777019c3e01020304"}
		},
		"a switch from half a hop": func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: other, FromHop: "5a1749"} },
	} {
		r := base
		mod(&r)
		if r.Validate() == nil {
			t.Errorf("%s: taken", name)
		}
	}
}

// own marks the owner's own route: only with on, and never on
// an automatic switch, which is MeshView's route, not the owner's. With no
// hops it is a route straight from an observer the owner picked.
func TestTelemetryRequestOwn(t *testing.T) {
	target := strings.Repeat("ab", 32)
	observer := strings.Repeat("CD", 32)
	other := strings.Repeat("EF", 32)
	yes := true
	base := TelemetryRequest{RequestID: strings.Repeat("0", 31) + "1", CreatedAt: 1, AccountID: "a", Target: target, Observer: observer,
		On: true, Hop: "5a174911", Own: true}
	for name, mod := range map[string]func(*TelemetryRequest){
		"along a chain":      func(r *TelemetryRequest) {},
		"along one hop":      func(r *TelemetryRequest) { r.Hop = "5a17" },
		"with no hops":       func(r *TelemetryRequest) { r.Hop = "" },
		"with the switch on": func(r *TelemetryRequest) { r.AutoSwitch = &yes },
		"not own, as before": func(r *TelemetryRequest) { r.Own = false },
	} {
		r := base
		mod(&r)
		if err := r.Validate(); err != nil {
			t.Errorf("%s: refused", name)
		}
	}
	for name, mod := range map[string]func(*TelemetryRequest){
		"own on off": func(r *TelemetryRequest) { r.On, r.Observer, r.Hop = false, "", "" },
		"own on the choice alone": func(r *TelemetryRequest) {
			r.On, r.Observer, r.Hop, r.AutoSwitch = false, "", "", &yes
		},
		"own on a switch": func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: other} },
		"own on a hide": func(r *TelemetryRequest) {
			r.On, r.Observer, r.Hop, r.AccountID, r.Hide = false, "", "", "", &yes
		},
	} {
		r := base
		mod(&r)
		if r.Validate() == nil {
			t.Errorf("%s: taken", name)
		}
	}
}
