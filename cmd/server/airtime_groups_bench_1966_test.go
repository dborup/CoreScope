package main

import (
	"encoding/hex"
	"fmt"
	"math/rand"
	"os"
	"runtime"
	"slices"
	"testing"
	"time"
)

// #1966: the cost of "Where the airtime goes" inside Relay Airtime Share's
// walk. agBenchStore builds a store like a week of the live network (plan
// §4): 300,000 packets over seven days in time order, real frame layouts so
// the classifier reads real bytes, a mix of payload types near the live one,
// 900 asking pairs (60 of them often), 1,600 advertising nodes (350 beyond
// two a day), half the channel messages readable, and 0-8 resolved
// repeaters per packet in the resolved-path index (as rbAirStore).

const agBenchPackets = 300000

var agBenchStart = time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)

func agBenchStore(seed int64) *PacketStore {
	rng := rand.New(rand.NewSource(seed))
	span := 7 * 24 * time.Hour
	txs := make([]*StoreTx, 0, agBenchPackets)
	key := func(n int) []byte {
		k := make([]byte, 32)
		k[0], k[1], k[2] = byte(n), byte(n>>8), 0xa7
		for i := 3; i < 32; i++ {
			k[i] = byte(n*7 + i)
		}
		return k
	}
	pick := func() (int, int) {
		if rng.Intn(100) < 40 { // the often-asking pairs carry 40 % of requests
			p := rng.Intn(60)
			return p, p + 100
		}
		p := 60 + rng.Intn(840)
		return p % 251, (p*13 + 7) % 251
	}
	for i := 0; i < agBenchPackets; i++ {
		at := agBenchStart.Add(time.Duration(int64(span) / agBenchPackets * int64(i)))
		r := rng.Intn(100)
		var pt, route int
		var payload []byte
		route = 1
		switch {
		case r < 30: // REQ
			pt = PayloadREQ
			a, b := pick()
			payload = append([]byte{byte(b), byte(a)}, make([]byte, 18)...)
		case r < 40: // RESPONSE
			pt = PayloadRESPONSE
			a, b := pick()
			payload = append([]byte{byte(a), byte(b)}, make([]byte, 30)...)
		case r < 43: // ANON_REQ
			pt = PayloadANON_REQ
			a, b := pick()
			payload = append(append([]byte{byte(b)}, key(a)...), make([]byte, 18)...)
		case r < 51: // ADVERT, flood
			pt = PayloadADVERT
			n := rng.Intn(1600)
			if n < 350 && rng.Intn(2) == 0 {
				n = rng.Intn(350)
			}
			payload = append(key(n), make([]byte, 80)...)
		case r < 55: // ADVERT, zero-hop
			pt, route = PayloadADVERT, 2
			payload = append(key(rng.Intn(1600)), make([]byte, 80)...)
		case r < 70: // GRP_TXT
			pt = PayloadGRP_TXT
			payload = append([]byte{byte(rng.Intn(256))}, make([]byte, 50)...)
		case r < 78:
			pt = PayloadTXT_MSG
			payload = make([]byte, 40)
		case r < 88:
			pt = PayloadPATH
			payload = make([]byte, 30)
		case r < 96:
			pt = PayloadACK
			payload = make([]byte, 4)
		case r < 97:
			pt = PayloadGRP_DATA
			payload = make([]byte, 40)
		default:
			pt, route = PayloadTRACE, 2
			payload = make([]byte, 12)
		}
		hops := rng.Intn(5)
		frame := []byte{byte(pt<<2 | route), byte(hops)}
		for h := 0; h < hops; h++ {
			frame = append(frame, byte(rng.Intn(256)))
		}
		frame = append(frame, payload...)
		p, rt := pt, route
		tx := &StoreTx{
			ID:          i + 1,
			Hash:        fmt.Sprintf("%016x", i+1),
			FirstSeen:   at.Format(time.RFC3339),
			PayloadType: &p,
			RouteType:   &rt,
			RawHex:      hex.EncodeToString(frame),
		}
		if pt == PayloadGRP_TXT {
			if rng.Intn(2) == 0 {
				tx.DecodedJSON = `{"type":"CHAN","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","channel":"#test","text":"hello there","sender":"someone"}`
			} else {
				tx.DecodedJSON = `{"type":"GRP_TXT","mac":"20e9","encryptedData":"1ebbbe6974cc71086f453c26da75769f","channelHash":110,"channelHashHex":"6E","decryptionStatus":"decryption_failed"}`
			}
		}
		txs = append(txs, tx)
	}
	store := newRelayAirtimeShareTestStore(txs)
	for _, tx := range txs {
		pks := make([]string, rng.Intn(9))
		for k := range pks {
			pks[k] = fmt.Sprintf("r%03d", rng.Intn(400))
		}
		store.addToResolvedPubkeyIndex(tx.ID, pks)
	}
	return store
}

// BenchmarkRelayAirtimeShare7d1966 is the baseline: Relay Airtime Share's
// whole pass over the week, as the endpoint computes it on a cache miss.
func BenchmarkRelayAirtimeShare7d1966(b *testing.B) {
	store := agBenchStore(1)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = store.computeRelayAirtimeShare(TimeWindow{})
	}
}

// BenchmarkRelayAirtimeShareGroups7d1966 is the same pass with the groups
// switched off (the baseline in this binary) and on, the whole pass and the
// part under the read lock (relayAirtimeWalk). The plan's gate: on is at
// most 25 % slower than off, in time and lock hold, and allocates at most
// 8 MB more per pass.
func BenchmarkRelayAirtimeShareGroups7d1966(b *testing.B) {
	store := agBenchStore(1)
	off := false
	cfgOff := &Config{Analytics: &AnalyticsConfig{AirtimeGroups: &AirtimeGroupsConfig{Enabled: &off}}}
	for _, c := range []struct {
		name string
		cfg  *Config
	}{{"off", cfgOff}, {"on", nil}} {
		b.Run("pass/"+c.name, func(b *testing.B) {
			store.config = c.cfg
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				_ = store.computeRelayAirtimeShare(TimeWindow{})
			}
		})
		b.Run("lock/"+c.name, func(b *testing.B) {
			store.config = c.cfg
			set := store.airtimeGroupsSettings()
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				groups := store.startAirtimeGroupsPass(set) // before the lock, as in computeRelayAirtimeShare
				b.StartTimer()
				store.mu.RLock()
				_ = store.relayAirtimeWalk(TimeWindow{}, groups)
				store.mu.RUnlock()
			}
		})
	}
}

// The accepted gate (#1966, the tech lead's choice after the plan's 25 %
// was not met): on the synthetic week, the groups add at most 50 % and at
// most 40 ms to a pass and to the read-lock hold, and at most 1 MB of
// allocation to a pass.
const (
	agGateRatio = 1.50
	agGateAdded = 40 * time.Millisecond
	agGateBytes = 1 << 20
)

// TestAirtimeGroups1966MeasureGate runs only with AIRTIME_GROUPS_MEASURE=1:
// the gate measured with the groups off and on interleaved, pass by pass, so
// load on a shared machine hits both alike. It prints the minimum and median
// of the whole pass and of the part under the read lock, and the bytes a
// pass allocates, and fails when a minimum or the bytes break the gate. The
// minimum is the figure least moved by other load; a busy machine can still
// push it over, so a failure is rerun alone before it is believed.
//
// All data no longer parses first_seen (#1975 F12), which makes the walk
// faster with the groups off and on alike. The gate stays groups on against
// groups off in the same build; the log also prints, for information, the
// walk with the groups off over a window that holds every packet but parses
// each first_seen, as master's walk did for All data.
func TestAirtimeGroups1966MeasureGate(t *testing.T) {
	if os.Getenv("AIRTIME_GROUPS_MEASURE") != "1" {
		t.Skip("set AIRTIME_GROUPS_MEASURE=1")
	}
	store := agBenchStore(1)
	off := false
	cfgs := []*Config{{Analytics: &AnalyticsConfig{AirtimeGroups: &AirtimeGroupsConfig{Enabled: &off}}}, nil}
	const rounds = 40
	pass := [2][]time.Duration{}
	lock := [2][]time.Duration{}
	var parsedLock []time.Duration // groups off, every first_seen parsed (master's All data walk)
	parsing := TimeWindow{Since: "2000-01-01T00:00:00Z"}
	for r := 0; r < rounds; r++ {
		store.config = cfgs[0]
		store.mu.RLock()
		t0 := time.Now()
		_ = store.relayAirtimeWalk(parsing, nil)
		parsedLock = append(parsedLock, time.Since(t0))
		store.mu.RUnlock()
		for i, c := range cfgs {
			store.config = c
			set := store.airtimeGroupsSettings()
			t0 := time.Now()
			_ = store.computeRelayAirtimeShare(TimeWindow{})
			pass[i] = append(pass[i], time.Since(t0))
			groups := store.startAirtimeGroupsPass(set) // before the lock, as in computeRelayAirtimeShare
			store.mu.RLock()
			t0 = time.Now()
			_ = store.relayAirtimeWalk(TimeWindow{}, groups)
			lock[i] = append(lock[i], time.Since(t0))
			store.mu.RUnlock()
		}
	}
	stat := func(d []time.Duration) (time.Duration, time.Duration) {
		s := append([]time.Duration(nil), d...)
		slices.Sort(s)
		return s[0], s[len(s)/2]
	}
	minParsed, medParsed := stat(parsedLock)
	minLockOn, _ := stat(lock[1])
	t.Logf("information: lock, groups off, first_seen parsed (master's All data walk): min %v median %v; groups on ÷ that %.3f, added %v",
		minParsed, medParsed, float64(minLockOn)/float64(minParsed), minLockOn-minParsed)
	for _, m := range []struct {
		name string
		d    [2][]time.Duration
	}{{"pass", pass}, {"lock", lock}} {
		minOff, medOff := stat(m.d[0])
		minOn, medOn := stat(m.d[1])
		ratio := float64(minOn) / float64(minOff)
		t.Logf("%s: off min %v median %v; on min %v median %v; on/off min %.3f median %.3f; added min %v",
			m.name, minOff, medOff, minOn, medOn, ratio, float64(medOn)/float64(medOff), minOn-minOff)
		if ratio > agGateRatio || minOn-minOff > agGateAdded {
			t.Errorf("%s: on/off %.3f (gate %.2f), added %v (gate %v)", m.name, ratio, agGateRatio, minOn-minOff, agGateAdded)
		}
	}
	// Bytes allocated by one pass, off and on, over a few passes each.
	const passes = 5
	var bytes [2]uint64
	for i, c := range cfgs {
		store.config = c
		_ = store.airtimeGroupsSettings()
		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		for n := 0; n < passes; n++ {
			_ = store.computeRelayAirtimeShare(TimeWindow{})
		}
		runtime.ReadMemStats(&after)
		bytes[i] = (after.TotalAlloc - before.TotalAlloc) / passes
	}
	added := int64(bytes[1]) - int64(bytes[0])
	t.Logf("bytes a pass: off %d, on %d, added %d (gate %d)", bytes[0], bytes[1], added, agGateBytes)
	if added > agGateBytes {
		t.Errorf("a pass allocates %d bytes more with the groups (gate %d)", added, agGateBytes)
	}
}
