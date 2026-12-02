package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// #1023 perf proof (AGENTS.md rule 0): the hidden-identity predicate on the
// packet list and the WebSocket broadcast at 30K packets from 2K nodes —
// with no hiding configured (the master path), with the 🚫 prefix
// configured but unused, and with 50 hidden identities — and the rebuild
// cost on 2K and 10K nodes.

// hidBenchStore is a store of n packets: every third an ADVERT from one of
// `nodes` senders, every tenth an ANON_REQ, the rest GRP_TXT; `hidden` of
// the senders are named 🚫 in the nodes table. mode is "off" (no config),
// "prefix" (🚫 configured).
func hidBenchStore(tb testing.TB, n, nodes, hidden int, mode string) *PacketStore {
	tb.Helper()
	db := setupTestDB(tb)
	tb.Cleanup(func() { db.Close() })
	key := func(i int) string { return fmt.Sprintf("%064x", i+1) }
	tx, err := db.conn.Begin()
	if err != nil {
		tb.Fatal(err)
	}
	for i := 0; i < nodes; i++ {
		name := fmt.Sprintf("Node %d", i)
		if i < hidden {
			name = "🚫" + name
		}
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, ?, 'repeater')`, key(i), name); err != nil {
			tb.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		tb.Fatal(err)
	}
	s := NewPacketStore(db, nil)
	if mode == "prefix" {
		cfg := &Config{}
		cfg.SetHiddenNamePrefixes([]string{"🚫"})
		s.config = cfg
	}
	types := map[int]*int{}
	for _, t := range []int{PayloadADVERT, PayloadANON_REQ, PayloadGRP_TXT} {
		t := t
		types[t] = &t
	}
	for i := 0; i < n; i++ {
		stamp := fmt.Sprintf("2026-01-01T%08d", i)
		t := &StoreTx{ID: i + 1, Hash: fmt.Sprintf("%016x", i+1), FirstSeen: stamp, LatestSeen: stamp, PathJSON: "[]"}
		sender := key(i % nodes)
		switch {
		case i%3 == 0:
			t.PayloadType = types[PayloadADVERT]
			name := fmt.Sprintf("Node %d", i%nodes)
			if i%nodes < hidden {
				name = "🚫" + name
			}
			t.DecodedJSON = fmt.Sprintf(`{"type":"ADVERT","pubKey":"%s","name":"%s","lat":55.6,"lon":12.5}`, sender, name)
		case i%10 == 1:
			t.PayloadType = types[PayloadANON_REQ]
			t.DecodedJSON = fmt.Sprintf(`{"type":"ANON_REQ","destHash":"aa","srcPubKey":"%s"}`, sender)
		default:
			t.PayloadType = types[PayloadGRP_TXT]
			t.DecodedJSON = `{"type":"CHAN","channel":"#test","text":"hi"}`
		}
		t.ParsedDecoded() // the loader's indexByNode parses every keyed payload
		s.packets = append(s.packets, t)
		s.byHash[t.Hash] = t
		s.byTxID[t.ID] = t
		s.byPayloadType[*t.PayloadType] = append(s.byPayloadType[*t.PayloadType], t)
		s.maxTxID = t.ID
	}
	s.rebuildHiddenIdentities()
	return s
}

// hidBenchModes configure one store of 30K packets from 2K nodes, 50 of
// them named 🚫, so the modes differ in the predicate only: no hiding
// configured (the master path), a prefix nobody uses, and 🚫 (50 hidden).
var hidBenchModes = []struct {
	name     string
	prefixes []string
}{
	{"off", nil},
	{"prefix-none-hidden", []string{"⛔"}},
	{"prefix-50-hidden", []string{"🚫"}},
}

// hidBenchConfigure applies a mode to s and rebuilds its hidden set.
func hidBenchConfigure(s *PacketStore, prefixes []string) {
	s.config = nil
	if prefixes != nil {
		cfg := &Config{}
		cfg.SetHiddenNamePrefixes(prefixes)
		s.config = cfg
	}
	s.rebuildHiddenIdentities()
}

func BenchmarkHiddenFilterPackets30K(b *testing.B) {
	s := hidBenchStore(b, 30000, 2000, 50, "off")
	for _, m := range hidBenchModes {
		hidBenchConfigure(s, m.prefixes)
		b.Run(m.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				s.mu.RLock()
				got := s.filterPackets(PacketQuery{})
				s.mu.RUnlock()
				if len(got) == 0 {
					b.Fatal("empty")
				}
			}
		})
	}
}

func BenchmarkHiddenBroadcast30K(b *testing.B) {
	s := hidBenchStore(b, 30000, 2000, 50, "off")
	ids := make([]int, 30000)
	for i := range ids {
		ids[i] = i + 1
	}
	for _, m := range hidBenchModes {
		hidBenchConfigure(s, m.prefixes)
		b.Run(m.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				s.hiddenTxIDs(ids)
			}
		})
	}
}

func BenchmarkHiddenRebuild30K(b *testing.B) {
	for _, nodes := range []int{2000, 10000} {
		s := hidBenchStore(b, 30000, nodes, 50, "prefix")
		b.Run(fmt.Sprintf("nodes=%d", nodes), func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				s.rebuildHiddenIdentities()
			}
		})
	}
}

// hidNoiseSink keeps hidAllocNoise's allocations on the heap.
var hidNoiseSink []byte

// hidAllocNoise allocates in the background until the test ends. It stands
// in for the goroutines earlier tests leave running in the same binary: in
// the -race shard (#1088) 95 schema healers, each re-probing its DB every
// 2 s, allocated 5-11 times per filter call while it was measured.
func hidAllocNoise(t *testing.T) {
	stop, done := make(chan struct{}), make(chan struct{})
	t.Cleanup(func() { close(stop); <-done })
	go func() {
		defer close(done)
		tick := time.NewTicker(time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tick.C:
				for i := 0; i < 1000; i++ {
					hidNoiseSink = make([]byte, 16)
				}
			}
		}
	}()
}

// TestHiddenFilterPacketsNoExtraAllocs enforces the per-packet claim: the
// filter over 30K packets allocates no more per call with nothing hidden,
// or with 50 hidden identities, than with no hiding configured — a few
// constant allocations at most (the predicate), never one per packet — and
// with no hiding configured less than one per 500 packets (the result
// slice's growth: 20 allocations at 30K, 23 under -race). AllocsPerRun
// counts every goroutine's allocations, and goroutines earlier tests leave
// running allocate while it counts (#1088), so the figures are taken in a
// child process that runs this test alone; each mode takes the least of a
// few measurements and a small constant slack is allowed.
func TestHiddenFilterPacketsNoExtraAllocs(t *testing.T) {
	if os.Getenv("CORESCOPE_1088_ALLOCS_CHILD") == "1" {
		off, nOff, none, nNone, hid, nHid := hidFilterAllocs(t)
		fmt.Printf("HID1088 off=%g/%d none=%g/%d hid=%g/%d\n", off, nOff, none, nNone, hid, nHid)
		return
	}
	const slack = 3
	hidAllocNoise(t)
	cmd := exec.Command(os.Args[0], "-test.run=^TestHiddenFilterPacketsNoExtraAllocs$", "-test.count=1")
	cmd.Env = append(os.Environ(), "CORESCOPE_1088_ALLOCS_CHILD=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("child: %v\n%s", err, out)
	}
	line := ""
	for _, l := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(l, "HID1088 ") {
			line = l
		}
	}
	var off, none, hid float64
	var nOff, nNone, nHid int
	if _, err := fmt.Sscanf(line, "HID1088 off=%g/%d none=%g/%d hid=%g/%d", &off, &nOff, &none, &nNone, &hid, &nHid); err != nil {
		t.Fatalf("no measurement in the child's output (%v):\n%s", err, out)
	}
	t.Log(line)
	if off > float64(nOff)/500 {
		t.Errorf("no config: %v allocs for %d packets", off, nOff)
	}
	if none > off+slack || nNone != nOff {
		t.Errorf("nothing hidden: %v allocs / %d packets, no config: %v / %d", none, nNone, off, nOff)
	}
	if hid > off+slack {
		t.Errorf("50 hidden: %v allocs, no config: %v", hid, off)
	}
	if nHid >= nOff {
		t.Errorf("50 hidden: %d packets of %d, none hidden", nHid, nOff)
	}
}

// hidFilterAllocs is the filter's allocations per call over 30K packets,
// and the packets it returns, with no hiding configured, with nothing
// hidden and with 50 hidden identities.
func hidFilterAllocs(t *testing.T) (off float64, nOff int, none float64, nNone int, hid float64, nHid int) {
	s := hidBenchStore(t, 30000, 2000, 50, "off")
	allocs := func(prefixes []string) (float64, int) {
		hidBenchConfigure(s, prefixes)
		var n int
		least := -1.0
		for trial := 0; trial < 3; trial++ {
			a := testing.AllocsPerRun(5, func() {
				s.mu.RLock()
				n = len(s.filterPackets(PacketQuery{}))
				s.mu.RUnlock()
			})
			if least < 0 || a < least {
				least = a
			}
		}
		return least, n
	}
	off, nOff = allocs(hidBenchModes[0].prefixes)
	none, nNone = allocs(hidBenchModes[1].prefixes)
	hid, nHid = allocs(hidBenchModes[2].prefixes)
	return
}
