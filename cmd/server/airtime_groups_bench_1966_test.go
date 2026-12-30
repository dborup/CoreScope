package main

import (
	"encoding/hex"
	"fmt"
	"math/rand"
	"os"
	"reflect"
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

// BenchmarkRelayAirtimeShareGroups7d1966 is master's pass (its lock is held
// throughout), and the same pass with the groups switched off and on, the
// whole pass and the part under the read lock (relayAirtimeWalk). The gate
// is TestAirtimeGroups1966MeasureGate's.
func BenchmarkRelayAirtimeShareGroups7d1966(b *testing.B) {
	store := agBenchStore(1)
	b.Run("master", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			_ = store.agMasterRelayAirtimeShare1966(TimeWindow{})
		}
	})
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

// The gate's baseline gives the same answer as this build on a small store
// (rows, totals): it does the same walk, only as master does it.
func TestAirtimeGroups1966_MasterBaselineSameAnswer(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	for i := 0; i < 40; i++ {
		b.add(agDay0.Add(time.Duration(i)*time.Hour+time.Minute), PayloadREQ, RouteFlood, agReq(byte(i), 2), i%4)
		b.add(agDay0.Add(time.Duration(i)*time.Hour+2*time.Minute), PayloadADVERT, RouteFlood+i%3, agAdvert(agKey(byte(i%5), i)), i%3)
	}
	s := b.store(nil)
	for _, window := range []TimeWindow{{}, w} {
		got := s.computeRelayAirtimeShare(window)
		want := s.agMasterRelayAirtimeShare1966(window)
		delete(got, "groups")
		if !reflect.DeepEqual(got, want) {
			t.Errorf("window %+v: this build %v, master's %v", window, got, want)
		}
	}
}

// The gate (#1966; decided by the owner on PR#1975, 2026-12-30): on the
// synthetic week, groups on holds the read lock at most 25 % longer than
// master's walk today (agMasterRelayAirtimeShare1966), and the groups add
// at most 40 ms to a pass and to the read-lock hold and at most 1 MB of
// allocation to a pass, against groups off in this build. The ratio is
// taken against master because this PR also makes the groups-off walk
// faster (All data no longer parses first_seen, #1975 F12), which would
// otherwise count against the groups.
const (
	agGateMasterRatio = 1.25
	agGateAdded       = 40 * time.Millisecond
	agGateBytes       = 1 << 20
)

// TestAirtimeGroups1966MeasureGate runs only with AIRTIME_GROUPS_MEASURE=1:
// master's walk and the walk with the groups off and on, interleaved round
// by round, so load on a shared machine hits all alike. It prints the
// minimum and median of each, and the bytes a pass allocates, and fails
// when a minimum or the bytes break the gate. The minimum is the figure
// least moved by other load; a busy machine can still push it over, so a
// failure is rerun alone before it is believed.
//
// It fails on: lock, groups on ÷ master's walk (min) over 1.25; groups on
// − groups off (min) over 40 ms, for the pass and the lock; the bytes. For
// information only: on ÷ off, the pass ÷ master's walk, and on ÷ the old
// stand-in for master (groups off over a window with a Since bound, which
// parses the bound for every packet as well and so runs slower than
// master's walk).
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
	var master, standIn []time.Duration
	parsing := TimeWindow{Since: "2000-01-01T00:00:00Z"}
	for r := 0; r < rounds; r++ {
		t0 := time.Now()
		res := store.agMasterRelayAirtimeShare1966(TimeWindow{}) // holds the lock throughout
		master = append(master, time.Since(t0))
		store.config = cfgs[0]
		store.mu.RLock()
		t0 = time.Now()
		_ = store.relayAirtimeWalk(parsing, nil)
		standIn = append(standIn, time.Since(t0))
		store.mu.RUnlock()
		for i, c := range cfgs {
			store.config = c
			set := store.airtimeGroupsSettings()
			t0 := time.Now()
			got := store.computeRelayAirtimeShare(TimeWindow{})
			pass[i] = append(pass[i], time.Since(t0))
			if r == 0 && (got["total_score"] != res["total_score"] || got["total_count"] != res["total_count"]) {
				t.Fatalf("setup: master's walk scored %v/%v, this build %v/%v", res["total_score"], res["total_count"], got["total_score"], got["total_count"])
			}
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
	minMaster, medMaster := stat(master)
	minStand, medStand := stat(standIn)
	t.Logf("master's walk (62fa9dbd, lock held throughout): min %v median %v", minMaster, medMaster)
	t.Logf("information: old stand-in (groups off, Since bound): min %v median %v; stand-in ÷ master %.3f", minStand, medStand, float64(minStand)/float64(minMaster))
	for _, m := range []struct {
		name string
		d    [2][]time.Duration
	}{{"pass", pass}, {"lock", lock}} {
		minOff, medOff := stat(m.d[0])
		minOn, medOn := stat(m.d[1])
		vsMaster := float64(minOn) / float64(minMaster)
		t.Logf("%s: off min %v median %v; on min %v median %v; on ÷ master min %.3f median %.3f; added min %v; information: on/off min %.3f median %.3f, on ÷ stand-in min %.3f",
			m.name, minOff, medOff, minOn, medOn, vsMaster, float64(medOn)/float64(medMaster), minOn-minOff,
			float64(minOn)/float64(minOff), float64(medOn)/float64(medOff), float64(minOn)/float64(minStand))
		if m.name == "lock" && vsMaster > agGateMasterRatio {
			t.Errorf("lock: groups on ÷ master's walk %.3f (gate %.2f)", vsMaster, agGateMasterRatio)
		}
		if minOn-minOff > agGateAdded {
			t.Errorf("%s: added %v (gate %v)", m.name, minOn-minOff, agGateAdded)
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
