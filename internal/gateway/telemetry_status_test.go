package gateway

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"math"
	"strings"
	"testing"
)

// fullStats is RepeaterStats (56 bytes, MyMesh.h) with a different value in
// every field, written at the firmware's offsets.
func fullStats() []byte {
	b := make([]byte, repeaterStatsSize)
	le := binary.LittleEndian
	le.PutUint16(b[0:], 4123)            // batt_milli_volts
	le.PutUint16(b[2:], 3)               // curr_tx_queue_len
	le.PutUint16(b[4:], uint16(0xFF8E))  // noise_floor -114
	le.PutUint16(b[6:], uint16(0xFFA9))  // last_rssi -87
	le.PutUint32(b[8:], 5000)            // n_packets_recv
	le.PutUint32(b[12:], 800)            // n_packets_sent
	le.PutUint32(b[16:], 100)            // total_air_time_secs
	le.PutUint32(b[20:], 90061)          // total_up_time_secs
	le.PutUint32(b[24:], 600)            // n_sent_flood
	le.PutUint32(b[28:], 200)            // n_sent_direct
	le.PutUint32(b[32:], 4100)           // n_recv_flood
	le.PutUint32(b[36:], 900)            // n_recv_direct
	le.PutUint16(b[40:], 0x0102)         // err_events: DIAG1 | CAD_TIMEOUT
	le.PutUint16(b[42:], uint16(0xFFDA)) // last_snr -38, ×4
	le.PutUint16(b[44:], 70)             // n_direct_dups
	le.PutUint16(b[46:], 1200)           // n_flood_dups
	le.PutUint32(b[48:], 1000)           // total_rx_air_time_secs
	le.PutUint32(b[52:], 17)             // n_recv_errors
	return b
}

var fullSample = StatusSample{BattMilliVolts: 4123, TxQueue: 3, NoiseFloor: -114, LastRSSI: -87,
	Recv: 5000, Sent: 800, TxAir: 100, Uptime: 90061, SentFlood: 600, SentDirect: 200,
	RecvFlood: 4100, RecvDirect: 900, ErrFlags: 0x0102, LastSNRx4: -38, DirectDups: 70,
	FloodDups: 1200, RxAir: 1000, RecvErrors: 17}

// statusAnswer is tag | stats, padded with zeros to whole cipher blocks.
func statusAnswer(stats []byte) []byte {
	resp := append(binary.LittleEndian.AppendUint32(nil, 7), stats...)
	return append(resp, 0, 0, 0, 0)
}

func TestDecodeStatus(t *testing.T) {
	s, ok := DecodeStatus(fullStats())
	if !ok || s != fullSample {
		t.Fatalf("%+v ok %v", s, ok)
	}
	for _, n := range []int{0, repeaterStatsSize - 1, repeaterStatsSize + 1} {
		if _, ok := DecodeStatus(make([]byte, n)); ok {
			t.Errorf("%d bytes decoded", n)
		}
	}
}

// ParseStatus hands back the stats as they came, to be stored as they are.
func TestParseStatus(t *testing.T) {
	resp := statusAnswer(fullStats())
	stats, complete, ok := ParseStatus(resp)
	if !ok || !complete || !bytes.Equal(stats, fullStats()) {
		t.Fatalf("% x complete %v ok %v", stats, complete, ok)
	}
	resp[5] ^= 0xFF
	if stats[1] == resp[5] {
		t.Fatal("the stats share the answer's bytes")
	}
}

// A tail that is not the cipher's zero padding is a block from another
// packet (spec §10): the stats before it are read, but it is not complete.
// So is a newer firmware's longer RepeaterStats, until this reads it.
func TestParseStatusTail(t *testing.T) {
	resp := statusAnswer(fullStats())
	resp[62] = 0x41
	if _, complete, ok := ParseStatus(resp); !ok || complete {
		t.Fatalf("a foreign tail: complete %v ok %v", complete, ok)
	}
	if _, _, ok := ParseStatus(resp[:4+repeaterStatsSize-1]); ok {
		t.Fatal("a short status read")
	}
	if _, complete, ok := ParseStatus(resp[:4+repeaterStatsSize]); !ok || !complete {
		t.Fatal("an answer without padding is complete")
	}
}

// The values an answer stores: the battery as the sensors' own voltage
// (channel 1, the same board.getBattMilliVolts()), the rest on channel 0.
// The counters behind the rates are kept apart, as the answer's bytes.
func TestStatusReadings(t *testing.T) {
	want := map[string]float64{
		SensorVoltage + "/1":  4.123,
		StatUptime + "/0":     90061,
		StatNoiseFloor + "/0": -114,
		StatLastRSSI + "/0":   -87,
		StatLastSNR + "/0":    -9.5,
		StatTxQueue + "/0":    3,
		StatErrFlags + "/0":   0x0102,
	}
	got := map[string]float64{}
	for _, r := range fullSample.Readings() {
		got[r.Name+"/"+string(rune('0'+r.Channel))] = r.Value
	}
	if len(got) != len(want) {
		t.Fatalf("readings %v", got)
	}
	for k, w := range want {
		if g, ok := got[k]; !ok || math.Abs(g-w) > 1e-9 {
			t.Errorf("%s = %v, want %v", k, got[k], w)
		}
	}
}

// A battery of 0 mV is the firmware's "not supported" (ESP32Board.h without
// PIN_VBAT_READ returns 0): no reading, not 0 V; the rest as always. 1 mV is
// a reading.
func TestStatusReadingsWithoutABattery(t *testing.T) {
	for mv, wantVoltage := range map[uint16]bool{0: false, 1: true} {
		s := fullSample
		s.BattMilliVolts = mv
		var names []string
		voltage := false
		for _, r := range s.Readings() {
			names = append(names, r.Name)
			voltage = voltage || r.Name == SensorVoltage
		}
		if voltage != wantVoltage || len(names) != 6+map[bool]int{false: 0, true: 1}[wantVoltage] {
			t.Errorf("%d mV: readings %v", mv, names)
		}
	}
}

// The sensors report the same "not supported" as 0 V on the repeater's own
// channel (MyMesh.cpp: addVoltage(TELEM_CHANNEL_SELF, getBattMilliVolts()/
// 1000)): no reading there. 0 V on another channel is a sensor's and kept,
// as is 0 °C on the own channel; the answer is still complete.
func TestTelemetryWithoutABattery(t *testing.T) {
	tag := binary.LittleEndian.AppendUint32(nil, 7)
	for _, c := range []struct {
		name string
		lpp  []byte
		want []string
	}{
		{"0 V on its own channel", []byte{1, 116, 0, 0, 1, 103, 0, 0, 2, 116, 0, 0},
			[]string{"temperature/1=0", "voltage/2=0"}},
		{"0.01 V on its own channel", []byte{1, 116, 0, 1},
			[]string{"voltage/1=0.01"}},
	} {
		r, complete, ok := ParseTelemetry(append(append([]byte(nil), tag...), c.lpp...))
		var got []string
		for _, x := range r {
			got = append(got, fmt.Sprintf("%s/%d=%g", x.Name, x.Channel, x.Value))
		}
		if !ok || !complete || strings.Join(got, " ") != strings.Join(c.want, " ") {
			t.Errorf("%s: %v complete %v ok %v", c.name, got, complete, ok)
		}
	}
}

// The voltage the status stores is the one the sensors name.
func TestSensorVoltageIsTheSensorsName(t *testing.T) {
	r, _, ok := ParseTelemetry(append(binary.LittleEndian.AppendUint32(nil, 7), 1, 116, 0x01, 0x9c))
	if !ok || len(r) != 1 || r[0].Name != SensorVoltage || r[0].Channel != SelfChannel {
		t.Fatalf("%+v", r)
	}
}

func rates(t *testing.T, prev StatusSample, prevAt int64, cur StatusSample, at int64) map[string]float64 {
	t.Helper()
	rs, ok := StatusRates(prev, prevAt, cur, at)
	if !ok {
		return nil
	}
	out := map[string]float64{}
	for _, r := range rs {
		if r.Channel != 0 {
			t.Errorf("%s on channel %d", r.Name, r.Channel)
		}
		if _, dup := out[r.Name]; dup {
			t.Errorf("%s twice", r.Name)
		}
		out[r.Name] = r.Value
	}
	return out
}

func sameRates(t *testing.T, got, want map[string]float64) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("rates %v, want %v", got, want)
	}
	for k, w := range want {
		if g, ok := got[k]; !ok || math.Abs(g-w) > 1e-9 {
			t.Errorf("%s = %v, want %v", k, got[k], w)
		}
	}
}

var (
	ratePrev = StatusSample{Uptime: 10_000, TxAir: 100, RxAir: 1000, Recv: 5000, Sent: 800, SentFlood: 600, SentDirect: 200,
		RecvFlood: 4100, RecvDirect: 900, FloodDups: 1200, DirectDups: 70, RecvErrors: 17, NoiseFloor: -112}
	// An hour of uptime on (3 600 s).
	rateCur = StatusSample{Uptime: 13_600, TxAir: 136, RxAir: 1360, Recv: 5120, Sent: 830, SentFlood: 620, SentDirect: 210,
		RecvFlood: 4190, RecvDirect: 930, FloodDups: 1260, DirectDups: 73, RecvErrors: 19, NoiseFloor: -110}
	rateWant = map[string]float64{StatTxAirPct: 1, StatRxAirPct: 10, StatRecvPerHour: 120, StatSentPerHour: 30,
		StatSentFloodPerHour: 20, StatSentDirectPerHour: 10, StatRecvFloodPerHour: 90, StatRecvDirectPerHour: 30,
		StatFloodDupsPerHour: 60, StatDirectDupsPerHour: 3, StatRecvErrorsPerHour: 2}
)

// The rates are over the repeater's own uptime between two answers, so a
// late answer does not skew them.
func TestStatusRates(t *testing.T) {
	sameRates(t, rates(t, ratePrev, 1_000_000, rateCur, 1_000_000+3_610), rateWant)
}

// A restart in between, or too short a span: no rates at all.
func TestStatusRatesRefused(t *testing.T) {
	prev := ratePrev
	at := int64(1_000_000)
	cases := []struct {
		name   string
		cur    StatusSample
		wallAt int64
	}{
		{"a restart: the uptime fell", StatusSample{Uptime: 3_000, TxAir: 30, RxAir: 300, Recv: 100, Sent: 10}, at + 3_600},
		// Up again for longer than it had been: the uptime rose, but by less
		// than the time that passed.
		{"a restart the uptime hides", StatusSample{Uptime: 12_000, TxAir: 120, RxAir: 1200, Recv: 5100, Sent: 820}, at + 7_200},
		{"the uptime ran ahead of the clock", rateCur, at + 3_600 - 300},
		{"too short a span to be a rate", StatusSample{Uptime: 10_500, TxAir: 101, RxAir: 1050, Recv: 5010, Sent: 801}, at + 500},
		{"the same answer twice", prev, at},
		{"the clock went back", rateCur, at - 3_600},
	}
	for _, c := range cases {
		if got := rates(t, prev, at, c.cur, c.wallAt); got != nil {
			t.Errorf("%s: %v", c.name, got)
		}
	}
	// Within the slack either way it is a rate: answers come seconds late.
	if rates(t, prev, at, rateCur, at+3_600+StatusSlackSecs) == nil || rates(t, prev, at, rateCur, at+3_600-StatusSlackSecs) == nil {
		t.Fatal("an answer within the slack gave no rate")
	}
	if rates(t, prev, at, rateCur, at+3_600+StatusSlackSecs+1) != nil || rates(t, prev, at, rateCur, at+3_600-StatusSlackSecs-1) != nil {
		t.Fatal("an answer past the slack gave a rate")
	}
	if rates(t, prev, at, StatusSample{Uptime: 10_000 + StatusMinSpanSecs}, at+StatusMinSpanSecs) == nil {
		t.Fatal("the shortest span gave no rate")
	}
}

// A counter that fell in one run was cleared (`clear stats` clears the
// packet counts but not the airtime) or wrapped (the airtime counts
// milliseconds in 32 bits): that one has no rate, the others do.
func TestStatusRatesSkipAFallenCounter(t *testing.T) {
	cleared := rateCur
	cleared.Recv, cleared.Sent, cleared.SentFlood, cleared.SentDirect = 4, 1, 1, 0
	cleared.RecvFlood, cleared.RecvDirect, cleared.FloodDups, cleared.DirectDups, cleared.RecvErrors = 3, 1, 0, 0, 0
	sameRates(t, rates(t, ratePrev, 0, cleared, 3_600), map[string]float64{StatTxAirPct: 1, StatRxAirPct: 10})

	for _, c := range []struct {
		name string
		mod  func(*StatusSample)
	}{
		{StatTxAirPct, func(s *StatusSample) { s.TxAir = 99 }},
		{StatRxAirPct, func(s *StatusSample) { s.RxAir = 999 }},
		{StatRecvPerHour, func(s *StatusSample) { s.Recv = 4999 }},
		{StatSentPerHour, func(s *StatusSample) { s.Sent = 799 }},
		{StatSentFloodPerHour, func(s *StatusSample) { s.SentFlood = 599 }},
		{StatSentDirectPerHour, func(s *StatusSample) { s.SentDirect = 199 }},
		{StatRecvFloodPerHour, func(s *StatusSample) { s.RecvFlood = 4099 }},
		{StatRecvDirectPerHour, func(s *StatusSample) { s.RecvDirect = 899 }},
		{StatFloodDupsPerHour, func(s *StatusSample) { s.FloodDups = 1199 }},
		{StatDirectDupsPerHour, func(s *StatusSample) { s.DirectDups = 69 }},
		{StatRecvErrorsPerHour, func(s *StatusSample) { s.RecvErrors = 16 }},
	} {
		cur := rateCur
		c.mod(&cur)
		want := map[string]float64{}
		for k, v := range rateWant {
			if k != c.name {
				want[k] = v
			}
		}
		t.Run(c.name, func(t *testing.T) { sameRates(t, rates(t, ratePrev, 0, cur, 3_600), want) })
	}
}

// The duplicate counts stop at 0xFFFF (MyMesh.cpp: min(n, 0xFFFF)): from
// there the count is not known, nor its rate.
func TestStatusRatesSkipSaturatedDups(t *testing.T) {
	cur := rateCur
	cur.FloodDups, cur.DirectDups = 0xFFFF, 0xFFFE
	got := rates(t, ratePrev, 0, cur, 3_600)
	if _, ok := got[StatFloodDupsPerHour]; ok {
		t.Fatalf("a saturated count has a rate: %v", got)
	}
	if math.Abs(got[StatDirectDupsPerHour]-float64(0xFFFE-70)) > 1e-9 {
		t.Fatalf("one below saturation: %v", got[StatDirectDupsPerHour])
	}
	prev := ratePrev
	prev.FloodDups = 0xFFFF
	cur.FloodDups = 0xFFFF
	if _, ok := rates(t, prev, 0, cur, 3_600)[StatFloodDupsPerHour]; ok {
		t.Fatal("saturated twice has a rate")
	}
}
