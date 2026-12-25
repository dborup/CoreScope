package anomaly

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// #1794: an optional sender identity (Origin) in the stream key. All bytes
// and times are made up.

var testOrigin = Origin{0x5a, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07}

// A stream key with an Origin is payload type + channel + Origin: route
// class, route kind and first hop do not split it.
func TestOriginStreamKeyIgnoresRoute1794(t *testing.T) {
	a := relayEvent(t, "a", t0, 0x11, 0x5C, 0x12)
	b := relayEvent(t, "b", t0, 0x11, 0x77)
	b.RouteClass = RouteClassTransportFlood
	c := Event{ID: "c", Time: t0, PayloadType: 5, Channel: mustChan(t, 0x11), RouteClass: RouteClassFlood, RouteKind: RouteKindNoPath}
	for _, e := range []*Event{&a, &b, &c} {
		e.Origin = testOrigin
		if err := e.Validate(); err != nil {
			t.Fatalf("event with an origin: %v", err)
		}
	}
	ka, kb, kc := StreamKeyOf(a), StreamKeyOf(b), StreamKeyOf(c)
	if ka != kb || kb != kc {
		t.Fatalf("one origin, three keys:\n%s\n%s\n%s", ka, kb, kc)
	}
	if ka.RouteClass != 0 || ka.RouteKind != 0 || !ka.FirstHop.IsZero() || ka.Origin != testOrigin {
		t.Fatalf("origin key carries route fields or lost its origin: %+v", ka)
	}
	if err := ka.Validate(); err != nil {
		t.Fatal(err)
	}
	// another channel or another origin is another key
	d := a
	d.Channel = mustChan(t, 0x12)
	e := a
	e.Origin[7] ^= 1
	if StreamKeyOf(d) == ka || StreamKeyOf(e) == ka {
		t.Fatal("channel and origin must both split an origin key")
	}
	// the route group still reads the event's own first hop
	if rg, ok := RouteGroupKeyOf(a); !ok || rg.FirstHop != a.FirstHop || !rg.Origin.IsZero() {
		t.Fatalf("route group of an origin event: %+v %v", rg, ok)
	}
	if !ChannelKeyOf(a).Origin.IsZero() || !GlobalKeyOf(a).Origin.IsZero() {
		t.Fatal("only the stream scope carries an origin")
	}
}

// The canonical encoding gains a field only when an Origin is set, so keys
// without one (every key the offline tool builds) encode exactly as before.
func TestOriginKeyEncoding1794(t *testing.T) {
	e := relayEvent(t, "a", t0, 0xAB, 0x01, 0x02)
	plain := StreamKeyOf(e).String()
	if plain != "v1|s=stream|pt=5|ch=1:ab|rc=flood|rk=relay|hop=2:0102" {
		t.Fatalf("encoding without an origin changed: %s", plain)
	}
	e.Origin = testOrigin
	k := StreamKeyOf(e)
	want := "v1|s=stream|pt=5|ch=1:ab|rc=unknown|rk=unknown|hop=-|org=5a01020304050607"
	if got := k.String(); got != want {
		t.Fatalf("origin encoding: %s, want %s", got, want)
	}
	back, err := ParseKey(want)
	if err != nil || back != k {
		t.Fatalf("round trip: %+v %v", back, err)
	}
	for _, bad := range []string{
		want + "|x=1",
		strings.Replace(want, "org=5a01020304050607", "org=5A01020304050607", 1),
		strings.Replace(want, "org=5a01020304050607", "org=5a010203040506", 1),
		strings.Replace(want, "org=5a01020304050607", "org=0000000000000000", 1),
		strings.Replace(want, "hop=-", "hop=1:01", 1),
		strings.Replace(want, "rc=unknown", "rc=flood", 1),
		strings.Replace(want, "s=stream", "s=channel", 1),
		strings.Replace(want, "|org=", "|orig=", 1),
	} {
		if _, err := ParseKey(bad); err == nil {
			t.Errorf("ParseKey accepted %q", bad)
		}
	}
	other := k
	other.Origin[0] ^= 1
	if k.less(other) == other.less(k) {
		t.Fatal("less does not order two keys that differ only in their origin")
	}
}

func TestOriginKeyValidate1794(t *testing.T) {
	bad := []Key{
		{Scope: ScopeStream, PayloadType: 5, Channel: mustChan(t, 1), RouteClass: RouteClassFlood, Origin: testOrigin},
		{Scope: ScopeStream, PayloadType: 5, Channel: mustChan(t, 1), RouteKind: RouteKindRelay, FirstHop: mustHop(t, 1), Origin: testOrigin},
		{Scope: ScopeChannel, PayloadType: 5, Channel: mustChan(t, 1), Origin: testOrigin},
		{Scope: ScopeGlobal, PayloadType: 5, Origin: testOrigin},
		{Scope: ScopeRouteGroup, PayloadType: 5, RouteKind: RouteKindRelay, FirstHop: mustHop(t, 1), Origin: testOrigin},
	}
	for _, k := range bad {
		if k.Validate() == nil {
			t.Errorf("Validate accepted %+v", k)
		}
	}
}

// The case of the issue: a steady sender whose first repeater changes from
// message to message. Without an origin its pulses land in six streams and
// nothing is found; with one, the eighth pulse lists it, on one key.
func TestOriginFindsSenderAcrossChangingFirstHops1794(t *testing.T) {
	hops := []byte{0xE6, 0x33, 0x49, 0x4A, 0x33, 0xE5, 0x7E, 0x49}
	mk := func(origin Origin) []Event {
		var evs []Event
		for i, h := range hops {
			e := relayEvent(t, fmt.Sprintf("m%d", i), t0.Add(time.Duration(i)*300*time.Second), 0x11, h, 0x10)
			e.Origin = origin
			evs = append(evs, e)
		}
		return evs
	}
	r := experimentalPeriodic()
	r.MinPulses = 8
	if a := filter(run(t, newDet(t, Config{Periodic: []PeriodicRule{r}}), mk(Origin{})), "per", StateActive); len(a) != 0 {
		t.Fatalf("without an origin the changing first hop should split the pulses:\n%s", describe(a))
	}
	a := filter(run(t, newDet(t, Config{Periodic: []PeriodicRule{r}}), mk(testOrigin)), "per", StateActive)
	if len(a) != 1 || a[0].Key.Origin != testOrigin || a[0].Periodic == nil || a[0].Periodic.Support != 8 {
		t.Fatalf("with an origin: want one activation on the origin key with 8 pulses:\n%s", describe(a))
	}
	if p := a[0].Periodic.Period; p < 299*time.Second || p > 301*time.Second {
		t.Fatalf("period %s", p)
	}
	if a[0].Confidence != ConfidenceLow {
		t.Fatalf("an origin key makes no route claim: confidence %s", a[0].Confidence)
	}
}
