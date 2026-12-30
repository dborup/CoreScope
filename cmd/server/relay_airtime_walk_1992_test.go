package main

import (
	"fmt"
	"reflect"
	"testing"
	"time"
)

// #1992 review F1: relayAirtimeWalk sums the rows in a fixed array for
// payload types 0-15 and the four advert route classes, and in the map for
// anything else. The rows must be master's to the last digit.

// relayWalkSameAnswer compares this build's rows and totals with master's
// walk (agMasterRelayAirtimeShare1966), groups left out, for each window.
func relayWalkSameAnswer(t *testing.T, s *PacketStore, windows ...TimeWindow) {
	t.Helper()
	for _, w := range windows {
		got := s.computeRelayAirtimeShare(w)
		want := s.agMasterRelayAirtimeShare1966(w)
		delete(got, "groups")
		if !reflect.DeepEqual(got, want) {
			t.Errorf("window %+v:\n this build %v\n master's    %v", w, got, want)
		}
	}
}

// Every payload type of the header, types outside it (the map), adverts in
// each route class (mask flood, zero-hop and mixed; route type only; none),
// duplicate hashes, packets without a type and a nil packet.
func TestRelayAirtimeWalk1992_RowsSameAsMaster(t *testing.T) {
	at := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	var txs []*StoreTx
	id := 0
	add := func(pt *int, rt *int, mask uint8, known bool, hash string) {
		id++
		frame := fmt.Sprintf("%02x01a1%08x00112233445566778899", 0x05, id)
		if hash == "" {
			hash = fmt.Sprintf("h%06d", id)
		}
		txs = append(txs, &StoreTx{ID: id, Hash: hash, FirstSeen: at.Add(time.Duration(id) * time.Minute).Format(time.RFC3339),
			PayloadType: pt, RouteType: rt, RawHex: frame, routeMask: mask, routeMaskKnown: known})
	}
	ip := func(v int) *int { return &v }
	for pt := -2; pt < 20; pt++ {
		for n := 0; n <= (pt+3)%3; n++ {
			add(ip(pt), ip(RouteFlood), 0, false, "")
		}
	}
	add(ip(99), ip(RouteDirect), 0, false, "")
	add(nil, ip(RouteFlood), 0, false, "")
	for _, a := range []struct {
		rt    *int
		mask  uint8
		known bool
	}{
		{ip(RouteFlood), 0, false}, {ip(RouteDirect), 0, false}, {ip(RouteTransportFlood), 0, false}, {ip(7), 0, false}, {nil, 0, false},
		{ip(RouteFlood), 0b0001, true}, {ip(RouteFlood), 0b0100, true}, {ip(RouteFlood), 0b0101, true}, {ip(RouteFlood), 0, true},
	} {
		add(ip(PayloadADVERT), a.rt, a.mask, a.known, "")
		add(ip(PayloadADVERT), a.rt, a.mask, a.known, "")
	}
	add(ip(PayloadREQ), ip(RouteFlood), 0, false, "dup")
	add(ip(PayloadREQ), ip(RouteFlood), 0, false, "dup")
	add(ip(PayloadACK), ip(RouteDirect), 0, false, "dup") // the same hash: once
	s := newRelayAirtimeShareTestStore(txs)
	for _, tx := range txs {
		s.addToResolvedPubkeyIndex(tx.ID, []string{"r1", fmt.Sprintf("r%d", tx.ID%5)})
	}
	// A gap in the store inside the first batch the walk reads ahead.
	s.packets = append(append(append([]*StoreTx{}, s.packets[:5]...), nil), s.packets[5:]...)
	got := s.computeRelayAirtimeShare(TimeWindow{})
	// 22 types from -2 to 19 and 99, and the adverts' three other classes.
	if n := len(got["rows"].([]map[string]interface{})); n != 26 {
		t.Fatalf("setup: %d rows, want 26", n)
	}
	relayWalkSameAnswer(t, s, TimeWindow{}, TimeWindow{Since: at.Add(30 * time.Minute).Format(time.RFC3339)})
}

// The gate's synthetic week: the same rows and totals as master's walk, with
// the groups off and on.
func TestRelayAirtimeWalk1992_BenchStoreSameAsMaster(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the 300,000-packet store")
	}
	s := agBenchStore(1)
	relayWalkSameAnswer(t, s, TimeWindow{})
	off := false
	s.config = &Config{Analytics: &AnalyticsConfig{AirtimeGroups: &AirtimeGroupsConfig{Enabled: &off}}}
	relayWalkSameAnswer(t, s, TimeWindow{})
}
