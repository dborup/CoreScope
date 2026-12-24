package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// The status each turn, the sensors every few hours: with the
// status on, a turn asks GET_STATUS, which the back-off counts. Once it is
// answered, GET_TELEMETRY_DATA follows on a later tick when the sensors are
// due (gateway.telemetry.sensorsHours).

func newStatusRig(t *testing.T) *telRig {
	t.Helper()
	r := newTelRig(t)
	r.tr.status = true
	r.mustOptIn()
	return r
}

// stats is RepeaterStats (56 bytes, MyMesh.h): the uptime, airtime and
// packet counts given, the other counters derived from the packet counts,
// and fixed values for the rest.
func stats(up, tx, rx, recv, sent uint32, noise int16) []byte {
	b := make([]byte, 56)
	le := binary.LittleEndian
	le.PutUint16(b[0:], 4123) // battery mV
	le.PutUint16(b[2:], 2)    // transmit queue
	le.PutUint16(b[4:], uint16(noise))
	le.PutUint16(b[6:], 0xFFA9) // last RSSI -87
	le.PutUint32(b[8:], recv)
	le.PutUint32(b[12:], sent)
	le.PutUint32(b[16:], tx)
	le.PutUint32(b[20:], up)
	le.PutUint32(b[24:], sent/2) // sent by flood
	le.PutUint32(b[28:], sent/4) // sent direct
	le.PutUint32(b[32:], recv/2) // received by flood
	le.PutUint32(b[36:], recv/4) // received direct
	le.PutUint16(b[40:], 2)      // error flags: CAD timeout
	le.PutUint16(b[42:], 0xFFDA) // last SNR -38 / 4
	le.PutUint16(b[44:], uint16(recv/100))
	le.PutUint16(b[46:], uint16(recv/10))
	le.PutUint32(b[48:], rx)
	le.PutUint32(b[52:], up/1000) // receive errors
	return b
}

func readingKey(rd gateway.Reading) string { return fmt.Sprintf("%s/%d", rd.Name, rd.Channel) }

// stored is what an answer of cur stores: its readings, and its rates
// since prev (nil: none).
func stored(t *testing.T, cur, prev []byte, prevAt, at int64) map[string]float64 {
	t.Helper()
	s, ok := gateway.DecodeStatus(cur)
	if !ok {
		t.Fatal("not stats")
	}
	out := map[string]float64{}
	for _, rd := range s.Readings() {
		out[readingKey(rd)] = rd.Value
	}
	if prev != nil {
		p, _ := gateway.DecodeStatus(prev)
		rs, ok := gateway.StatusRates(p, prevAt, s, at)
		if !ok {
			t.Fatal("no rates")
		}
		for _, rd := range rs {
			out[readingKey(rd)] = rd.Value
		}
	}
	return out
}

// sentType is the last request's type, reqKindClock for the clock.
func (r *telRig) sentType() byte {
	r.t.Helper()
	_, ptype, _, plain := r.lastTX()
	if ptype == gateway.PayloadAnonReq {
		if len(plain) < 6 || plain[4] != gateway.AnonReqTypeBasic {
			r.t.Fatalf("an ANON_REQ that is not the clock: %x", plain)
		}
		return reqKindClock
	}
	if len(plain) < 13 {
		r.t.Fatal("the last packet is not a request")
	}
	return plain[4]
}

func (r *telRig) sensorsAt() *int64 {
	r.t.Helper()
	var at *int64
	if err := r.store.db.QueryRow(`SELECT sensors_at FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&at); err != nil {
		r.t.Fatal(err)
	}
	return at
}

func (r *telRig) lastStatus() (stats []byte, at *int64) {
	r.t.Helper()
	if err := r.store.db.QueryRow(`SELECT last_status, last_status_at FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&stats, &at); err != nil {
		r.t.Fatal(err)
	}
	return
}

// rowsAt is the readings stored at one time, by name/channel.
func (r *telRig) rowsAt(at int64) map[string]float64 {
	r.t.Helper()
	rows, err := r.store.db.Query(`SELECT name, channel, value FROM `+telReadings+` WHERE pubkey = ? AND at = ?`, r.repHex, at)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var rd gateway.Reading
		if err := rows.Scan(&rd.Name, &rd.Channel, &rd.Value); err != nil {
			r.t.Fatal(err)
		}
		if _, dup := out[readingKey(rd)]; dup {
			r.t.Fatalf("%s twice at %d", readingKey(rd), at)
		}
		out[readingKey(rd)] = rd.Value
	}
	return out
}

func (r *telRig) rowCount() int {
	r.t.Helper()
	return r.count(`SELECT COUNT(*) FROM `+telReadings+` WHERE pubkey = ?`, r.repHex)
}

func sameReadings(got, want map[string]float64) bool {
	if len(got) != len(want) {
		return false
	}
	for k, w := range want {
		g, ok := got[k]
		if !ok || math.Abs(g-w) > 1e-9 {
			return false
		}
	}
	return true
}

func bytesZero(b []byte) bool {
	for _, c := range b {
		if c != 0 {
			return false
		}
	}
	return true
}

func TestTelemetryStatusIsOnByDefault(t *testing.T) {
	r := newTelRig(t)
	r.runner.cfg.Telemetry = nil
	if tr := newTelemetryRunner(r.runner, r.me); !tr.status || tr.sensorsEvery != 3*time.Hour {
		t.Fatalf("without a telemetry block: status %v, sensors every %v", tr.status, tr.sensorsEvery)
	}
	off := false
	r.runner.cfg.Telemetry = &gateway.TelemetryConfig{Status: &off, SensorsHours: 6}
	if tr := newTelemetryRunner(r.runner, r.me); tr.status || tr.sensorsEvery != 6*time.Hour {
		t.Fatalf("status %v, sensors every %v", tr.status, tr.sensorsEvery)
	}
}

// The status is the turn: it sets the try and the back-off counts it. The
// sensors wait for its answer, then go on the next tick.
func TestTelemetryStatusIsTheTurn(t *testing.T) {
	r := newStatusRig(t)
	start := r.clock.Unix()
	r.tick(0)
	if len(r.pub.calls()) != 1 || r.sentType() != gateway.ReqTypeGetStatus {
		t.Fatalf("published %d, the first is not GET_STATUS", len(r.pub.calls()))
	}
	_, _, _, plain := r.lastTX()
	if binary.LittleEndian.Uint32(plain) != uint32(start) || !bytesZero(plain[5:9]) {
		t.Fatalf("plaintext %x", plain)
	}
	if lastTry, _, _, _, _ := r.node(); lastTry == nil || *lastTry != start {
		t.Fatalf("last try %v", lastTry)
	}
	if awaiting, misses := r.backoff(); awaiting != 1 || misses != 0 {
		t.Fatalf("back-off %d %d: the status is not awaited", awaiting, misses)
	}
	// No answer yet: the sensors wait for one.
	r.tick(3 * time.Second)
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 1 || r.sensorsAt() != nil {
		t.Fatal("the sensors went before the status was answered")
	}
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	if awaiting, misses := r.backoff(); awaiting != 0 || misses != 0 {
		t.Fatalf("back-off %d %d after the answer", awaiting, misses)
	}
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 2 || r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatalf("published %d, the second is not GET_TELEMETRY_DATA", len(r.pub.calls()))
	}
	if at := r.sensorsAt(); at == nil || *at != r.clock.Unix() {
		t.Fatalf("sensors_at %v", at)
	}
	if lastTry, _, _, _, _ := r.node(); *lastTry != start {
		t.Fatalf("the sensors moved the turn: last try %v", *lastTry)
	}
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 2 {
		t.Fatal("asked again in the same turn")
	}
	// Both are telemetry in the owner's log, and both count in its budget.
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND status = ?`, logKindTelemetry, gateway.StatusPublished); n != 2 {
		t.Fatalf("%d telemetry rows", n)
	}
	// The next turn is an interval after the status; its sensors are not
	// due for hours.
	r.tick(time.Duration(start+3599-r.clock.Unix()) * time.Second)
	if len(r.pub.calls()) != 2 {
		t.Fatal("the next turn came early")
	}
	r.tick(time.Second)
	if len(r.pub.calls()) != 3 || r.sentType() != gateway.ReqTypeGetStatus {
		t.Fatal("the next turn is not the status")
	}
	r.tr.Observe(r.answer(false, r.sentTag(), stats(13_600, 136, 1360, 5120, 830, -110)))
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 3 {
		t.Fatal("the sensors went an hour after the last")
	}
}

// The sensors go with the first answered turn at least sensorsHours after
// the last sensors, less half an interval for the ticks' drift.
func TestTelemetrySensorsEveryFewHours(t *testing.T) {
	for _, c := range []struct {
		every time.Duration
		want  string
	}{
		{3 * time.Hour, "0 3 6"},
		{2 * time.Hour, "0 2 4 6"},
		{time.Hour, "0 1 2 3 4 5 6"},
	} {
		t.Run(c.every.String(), func(t *testing.T) {
			r := newStatusRig(t)
			r.tr.sensorsEvery = c.every
			var with []string
			for turn := 0; turn <= 6; turn++ {
				if turn > 0 {
					r.tick(time.Hour - 30*time.Second)
				} else {
					r.tick(0)
				}
				if r.sentType() != gateway.ReqTypeGetStatus {
					t.Fatalf("turn %d is not the status", turn)
				}
				r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000+uint32(turn)*3600, 100, 1000, 5000, 800, -112)))
				before := len(r.pub.calls())
				r.tick(30 * time.Second)
				if len(r.pub.calls()) > before {
					if r.sentType() != gateway.ReqTypeGetTelemetry {
						t.Fatalf("turn %d sent type %d after the status", turn, r.sentType())
					}
					with = append(with, fmt.Sprint(turn))
				}
			}
			if got := fmt.Sprint(with); got != "["+c.want+"]" {
				t.Fatalf("sensors on turns %s, want [%s]", got, c.want)
			}
		})
	}
}

// Unanswered statuses back the turn off as unanswered sensors did, and no
// sensors are asked of a repeater that does not answer.
func TestTelemetryUnansweredStatusesBackOff(t *testing.T) {
	r := newStatusRig(t)
	start := r.clock.Unix()
	for turn := 0; turn < 3; turn++ {
		r.tick(time.Duration(start+int64(turn)*3600-r.clock.Unix()) * time.Second)
		if len(r.pub.calls()) != turn+1 || r.sentType() != gateway.ReqTypeGetStatus {
			t.Fatalf("turn %d: published %d", turn, len(r.pub.calls()))
		}
		r.tick(30 * time.Second)
	}
	if awaiting, misses := r.backoff(); awaiting != 1 || misses != 2 {
		t.Fatalf("back-off %d %d", awaiting, misses)
	}
	// Three unanswered: the next turn is the back-off's 6 h after the last.
	r.tick(time.Duration(start+2*3600+6*3600-1-r.clock.Unix()) * time.Second)
	if len(r.pub.calls()) != 3 {
		t.Fatal("asked inside the back-off")
	}
	r.tick(time.Second)
	if len(r.pub.calls()) != 4 || r.sentType() != gateway.ReqTypeGetStatus {
		t.Fatal("the turn after the back-off is not the status")
	}
	// It answers: the sensors, never asked yet, follow.
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 5 || r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatalf("published %d after the answer", len(r.pub.calls()))
	}
}

// An answer stores every status value, the battery as the sensors'
// voltage; the next one its rates too. The stats themselves are kept on the
// repeater's row, for the next answer's rates.
func TestTelemetryRecordsEveryStatusField(t *testing.T) {
	r := newStatusRig(t)
	r.exec(`UPDATE gateway_telemetry_nodes SET awaiting = 1, misses = 2 WHERE pubkey = ?`, r.repHex)
	r.tick(0)
	first := r.clock.Unix()
	s1 := stats(10_000, 100, 1000, 5000, 800, -112)
	r.tr.Observe(r.answer(false, r.sentTag(), s1))
	want := stored(t, s1, nil, 0, 0)
	if len(want) != 7 || want["voltage/1"] != 4.123 || want[gateway.StatLastSNR+"/0"] != -9.5 {
		t.Fatalf("the values %v", want)
	}
	if got := r.rowsAt(first); !sameReadings(got, want) {
		t.Fatalf("first answer stored %v, want %v", got, want)
	}
	if b, at := r.lastStatus(); !bytes.Equal(b, s1) || at == nil || *at != first {
		t.Fatalf("last status % x at %v", b, at)
	}
	if _, lastOK, _, _, _ := r.node(); lastOK == nil || *lastOK != first {
		t.Fatalf("last ok %v", lastOK)
	}
	if awaiting, misses := r.backoff(); awaiting != 0 || misses != 0 {
		t.Fatalf("back-off %d %d after a status answer", awaiting, misses)
	}
	r.tick(30 * time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), lpp))
	if got := r.rowsAt(r.clock.Unix()); !sameReadings(got, map[string]float64{"voltage/1": 4.12, "temperature/1": 21.5}) {
		t.Fatalf("sensors %v", got)
	}
	// An hour on: the repeater was up 3 600 s more, so there are rates.
	r.tick(time.Hour - 30*time.Second)
	if r.sentType() != gateway.ReqTypeGetStatus {
		t.Fatal("not the status")
	}
	second := r.clock.Unix()
	s2 := stats(13_600, 136, 1360, 5120, 830, -110)
	r.tr.Observe(r.answer(false, r.sentTag(), s2))
	want = stored(t, s2, s1, first, second)
	if len(want) != 18 || math.Abs(want[gateway.StatTxAirPct+"/0"]-1) > 1e-9 || math.Abs(want[gateway.StatRecvFloodPerHour+"/0"]-60) > 1e-9 {
		t.Fatalf("the values and rates %v", want)
	}
	if got := r.rowsAt(second); !sameReadings(got, want) {
		t.Fatalf("second answer stored %v, want %v", got, want)
	}
	if b, at := r.lastStatus(); !bytes.Equal(b, s2) || *at != second {
		t.Fatalf("last status % x at %v", b, *at)
	}
}

// A restart in between: the counters start again, and there is no rate.
func TestTelemetryStatusAfterARestartHasNoRates(t *testing.T) {
	r := newStatusRig(t)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	r.tick(time.Hour - 30*time.Second)
	second := r.clock.Unix()
	r.tr.Observe(r.answer(false, r.sentTag(), stats(1_200, 12, 120, 60, 10, -111)))
	got := r.rowsAt(second)
	if _, rate := got[gateway.StatTxAirPct+"/0"]; rate || len(got) != 7 || got[gateway.StatUptime+"/0"] != 1_200 {
		t.Fatalf("after a restart %v", got)
	}
	// The turn after it has rates again, from the status after the restart.
	r.tick(time.Hour)
	third := r.clock.Unix()
	r.tr.Observe(r.answer(false, r.sentTag(), stats(4_800, 48, 480, 180, 40, -111)))
	got = r.rowsAt(third)
	if math.Abs(got[gateway.StatTxAirPct+"/0"]-1) > 1e-9 || math.Abs(got[gateway.StatSentPerHour+"/0"]-30) > 1e-9 {
		t.Fatalf("the turn after the restart %v", got)
	}
}

// The rates come from the last answered status, even when an unanswered
// turn came in between.
func TestTelemetryStatusRatesSpanAMissedTurn(t *testing.T) {
	r := newStatusRig(t)
	r.tick(0)
	first := r.clock.Unix()
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), lpp))
	r.tick(time.Hour - 30*time.Second) // status, no answer
	r.tick(time.Hour)
	second := r.clock.Unix()
	span := float64(second - first)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000+uint32(span), 172, 1720, 5240, 860, -110)))
	got := r.rowsAt(second)
	if math.Abs(got[gateway.StatTxAirPct+"/0"]-72/span*100) > 1e-9 || math.Abs(got[gateway.StatRecvPerHour+"/0"]-240/span*3600) > 1e-9 {
		t.Fatalf("rates over %v s: %v", span, got)
	}
}

// An answer is read as the kind of request its tag belongs to: sensors in
// reply to the status, or a status in reply to the sensors, is not stored
// and does not use up the request.
func TestTelemetryAnswerIsReadAsItsRequestsKind(t *testing.T) {
	r := newStatusRig(t)
	r.tick(0)
	statusTag := r.sentTag()
	r.tr.Observe(r.answer(false, statusTag, lpp))
	if n := r.rowCount(); n != 0 {
		t.Fatalf("%d rows stored for the status's tag", n)
	}
	r.tr.Observe(r.answer(false, statusTag, stats(10_000, 100, 1000, 5000, 800, -112)))
	if n := r.rowCount(); n != 7 {
		t.Fatalf("the real status after it stored %d rows", n)
	}
	r.tick(30 * time.Second)
	sensorTag := r.sentTag()
	r.tr.Observe(r.answer(false, sensorTag, stats(10_030, 100, 1000, 5001, 800, -112)))
	if n := r.rowCount(); n != 7 {
		t.Fatalf("a status stored for the sensors: %d rows", n)
	}
	r.tr.Observe(r.answer(false, sensorTag, lpp))
	if got := r.rowsAt(r.clock.Unix()); got["voltage/1"] != 4.12 {
		t.Fatalf("the real sensors after it: %v", got)
	}
}

// A status whose tail is not zero padding is a block from another packet:
// not stored, and the real answer after it still counts.
func TestTelemetryStatusWithAForeignTail(t *testing.T) {
	r := newStatusRig(t)
	r.tick(0)
	tag := r.sentTag()
	forged := append(stats(10_000, 100, 1000, 5000, 800, -112), 0, 0x41)
	r.tr.Observe(r.answer(false, tag, forged))
	if r.rowCount() != 0 {
		t.Fatal("a status with a foreign tail was stored")
	}
	if b, _ := r.lastStatus(); b != nil {
		t.Fatal("a status with a foreign tail was kept")
	}
	r.tr.Observe(r.answer(false, tag, stats(10_000, 100, 1000, 5000, 800, -112)))
	if r.rowCount() != 7 {
		t.Fatal("the real status after it was not stored")
	}
}

// The sensors count in telemetry's own budget like the status: with room
// for one an hour, they wait until the status is an hour old.
func TestTelemetryStatusCountsInTheBudget(t *testing.T) {
	r := newStatusRig(t)
	r.runner.cfg.Telemetry = &gateway.TelemetryConfig{ObserverPerHour: 1}
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("published %d", len(r.pub.calls()))
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE status != ?`, gateway.StatusPublished); n != 0 {
		t.Fatalf("%d refused rows while waiting for the budget", n)
	}
	r.tick(time.Hour)
	if len(r.pub.calls()) != 2 || r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatalf("published %d once the budget allowed", len(r.pub.calls()))
	}
}

// A status the gateway refuses (here: the broker is down) ends the turn:
// no sensors, and the next status an interval later.
func TestTelemetryARefusedStatusEndsTheTurn(t *testing.T) {
	r := newStatusRig(t)
	r.pub.err = errors.New("broker down")
	r.tick(0)
	if lastTry, _, _, _, lastErr := r.node(); lastTry == nil || *lastTry != r.clock.Unix() || lastErr == nil {
		t.Fatalf("last try %v, error %v after a refusal", lastTry, lastErr)
	}
	if len(r.tr.pending) != 0 {
		t.Fatal("a refused status is waited for")
	}
	r.pub.err = nil
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 1 || r.sensorsAt() != nil {
		t.Fatal("the sensors followed a refused status")
	}
	r.tick(time.Hour - 30*time.Second)
	if len(r.pub.calls()) != 2 || r.sentType() != gateway.ReqTypeGetStatus {
		t.Fatal("the next turn is not the status")
	}
}

// Refused sensors are not asked again on every tick (each try is a row in
// the owner's log): they wait for their next time.
func TestTelemetryRefusedSensorsWaitTheirTime(t *testing.T) {
	r := newStatusRig(t)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.pub.err = errors.New("broker down")
	r.tick(30 * time.Second)
	if at := r.sensorsAt(); at == nil || *at != r.clock.Unix() {
		t.Fatalf("sensors_at %v after a refusal", at)
	}
	if _, _, _, _, lastErr := r.node(); lastErr == nil {
		t.Fatal("no last error")
	}
	r.pub.err = nil
	r.tick(30 * time.Second)
	r.tick(30 * time.Second)
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE status != ?`, gateway.StatusPublished); n != 1 {
		t.Fatalf("%d refused rows", n)
	}
	if len(r.pub.calls()) != 2 { // the status, and the sensors' one try
		t.Fatalf("published %d", len(r.pub.calls()))
	}
}

// A busy observer is waited for: the status and the sensors each go on a
// later tick, not skipped.
func TestTelemetryStatusWaitsForABusyObserver(t *testing.T) {
	r := newStatusRig(t)
	seedSent(t, r.store, 1, "someone-else", gwObserver, r.clock.Unix())
	r.tick(0)
	if lastTry, _, _, _, _ := r.node(); len(r.pub.calls()) != 0 || lastTry != nil {
		t.Fatal("sent or skipped inside the observer spacing")
	}
	r.tick(3 * time.Second)
	if len(r.pub.calls()) != 1 || r.sentType() != gateway.ReqTypeGetStatus {
		t.Fatal("the status did not go once the observer was free")
	}
	// Answered at once: the status just sent keeps the observer busy.
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(time.Second)
	if len(r.pub.calls()) != 1 || r.sensorsAt() != nil {
		t.Fatal("the sensors went or were skipped inside the observer spacing")
	}
	r.tick(3 * time.Second)
	if len(r.pub.calls()) != 2 || r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatal("the sensors did not go once the observer was free")
	}
}

// A publisher whose connection is not open is waited for, like a busy
// observer: at ingestor start the first tick runs before the publisher has
// connected (seen in practice: "not connected", connected 1 s later).
// Nothing is published or logged, nothing counts as a try, and each kind
// (the turn, the PATH, the sensors) goes on the first tick after.
func TestTelemetryWaitsForItsPublisherToConnect(t *testing.T) {
	r := newStatusRig(t)
	notLogged := func(what string) {
		t.Helper()
		if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE status != ?`, gateway.StatusPublished); n != 0 {
			t.Fatalf("%s: %d rows not published in the log", what, n)
		}
		if len(r.tr.pending) != 0 {
			t.Fatalf("%s: %d tags waited for after nothing went out", what, len(r.tr.pending))
		}
	}
	r.pub.down = true
	r.tick(0)
	if lastTry, _, _, _, lastErr := r.node(); len(r.pub.calls()) != 0 || lastTry != nil || lastErr != nil {
		t.Fatalf("the status: published %d, try %v, error %v", len(r.pub.calls()), lastTry, lastErr)
	}
	notLogged("the status")
	r.pub.down = false
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 1 || r.sentType() != gateway.ReqTypeGetStatus {
		t.Fatal("the status did not go once connected")
	}

	r.tr.Observe(r.answer(true, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.pub.down = true
	r.tick(30 * time.Second)
	if _, _, _, pathAt, lastErr := r.node(); len(r.pub.calls()) != 1 || pathAt != nil || lastErr != nil {
		t.Fatalf("the PATH: published %d, path_at %v, error %v", len(r.pub.calls()), pathAt, lastErr)
	}
	notLogged("the PATH")
	r.pub.down = false
	r.tick(30 * time.Second)
	if _, ptype, _, _ := r.lastTX(); len(r.pub.calls()) != 2 || ptype != gateway.PayloadPath {
		t.Fatal("the PATH did not go once connected")
	}

	r.pub.down = true
	r.tick(30 * time.Second)
	if _, _, _, _, lastErr := r.node(); len(r.pub.calls()) != 2 || r.sensorsAt() != nil || lastErr != nil {
		t.Fatalf("the sensors: published %d, sensors_at %v, error %v", len(r.pub.calls()), r.sensorsAt(), lastErr)
	}
	notLogged("the sensors")
	r.pub.down = false
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 3 || r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatal("the sensors did not go once connected")
	}
}

// The last status is read from the database, so the rates hold across a
// restart of the ingestor.
func TestTelemetryStatusRatesAfterAnIngestorRestart(t *testing.T) {
	r := newStatusRig(t)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	random := r.tr.random
	r.tr = newTelemetryRunner(r.runner, r.me)
	r.tr.random = random
	r.tr.status = true
	r.tr.dailyEvery = 0 // as the rig's runner
	r.tick(time.Hour - 30*time.Second)
	second := r.clock.Unix()
	r.tr.Observe(r.answer(false, r.sentTag(), stats(13_600, 136, 1360, 5120, 830, -110)))
	if got := r.rowsAt(second); math.Abs(got[gateway.StatTxAirPct+"/0"]-1) > 1e-9 {
		t.Fatalf("after a restart of the ingestor %v", got)
	}
}

// A status that came by flood: the PATH goes first, then the sensors, which
// then come back direct.
func TestTelemetryStatusByFloodSendsThePathFirst(t *testing.T) {
	r := newStatusRig(t)
	r.tick(0)
	r.tr.Observe(r.answer(true, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	if _, _, lastFlood, _, _ := r.node(); lastFlood == nil || *lastFlood != r.clock.Unix() {
		t.Fatalf("last flood %v", lastFlood)
	}
	r.tick(3 * time.Second)
	if _, ptype, _, _ := r.lastTX(); ptype != gateway.PayloadPath {
		t.Fatalf("type %d after a status by flood, want the PATH", ptype)
	}
	r.tick(3 * time.Second)
	if len(r.pub.calls()) != 3 || r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatalf("published %d, the sensors did not follow the PATH", len(r.pub.calls()))
	}
}

// Within one tick a status uses up the budget as a sensors request does:
// with room for two, the third repeater is not even tried (a try would be
// a refused row in the owner's log).
func TestTelemetryStatusSpendsTheBudgetInTheTick(t *testing.T) {
	r := newStatusRig(t)
	r.runner.cfg.Telemetry = &gateway.TelemetryConfig{InstancePerHour: 2}
	r.runner.limits.ObserverSpacing = 0
	a := r.addRepeater(0x41)
	b := r.addRepeater(0x42)
	r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ? WHERE pubkey = ?`, r.clock.Add(-3*time.Hour).Unix(), b)
	r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ? WHERE pubkey = ?`, r.clock.Add(-2*time.Hour).Unix(), a)
	third := r.clock.Add(-90 * time.Minute).Unix()
	r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ? WHERE pubkey = ?`, third, r.repHex)
	r.tick(0)
	if got := r.logTargets(); len(got) != 2 || got[0] != b || got[1] != a {
		t.Fatalf("logged %v, want %s then %s", got, b[:8], a[:8])
	}
	if lastTry, _, _, _, _ := r.node(); *lastTry != third {
		t.Fatal("the third went past the budget")
	}
}

// The sensors use up the budget in the tick too: with room for one, a
// repeater's sensors go and the next repeater's turn is not even tried.
func TestTelemetrySensorsSpendTheBudgetInTheTick(t *testing.T) {
	r := newStatusRig(t)
	r.runner.limits.ObserverSpacing = 0
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.runner.cfg.Telemetry = &gateway.TelemetryConfig{InstancePerHour: 1}
	b := r.addRepeater(0x42)
	bTry := r.clock.Unix() + 1
	r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ? WHERE pubkey = ?`, bTry, b)
	// An hour on, the status is out of the budget's hour; the sensors (the
	// longest waiting) take its one place.
	r.tick(time.Hour + time.Second)
	if r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatal("the sensors did not go first")
	}
	if got := r.logTargets(); len(got) != 2 || got[1] != r.repHex {
		t.Fatalf("logged %v", got)
	}
	var lastTry int64
	if err := r.store.db.QueryRow(`SELECT last_try_at FROM gateway_telemetry_nodes WHERE pubkey = ?`, b).Scan(&lastTry); err != nil || lastTry != bTry {
		t.Fatalf("the other repeater was tried past the budget: %d %v", lastTry, err)
	}
}

// The sensors follow a turn whose status was answered, not any answered
// turn: with the status just turned on, the last turn was the sensors.
func TestTelemetrySensorsFollowOnlyAnAnsweredStatus(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	if r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatal("with the status off the turn is not the sensors")
	}
	r.tr.Observe(r.answer(false, r.sentTag(), lpp))
	r.tr.status = true
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("published %d: sensors again after a turn of sensors", len(r.pub.calls()))
	}
	// The next turn is the status; once it is answered the sensors follow.
	r.tick(time.Hour - 30*time.Second)
	if len(r.pub.calls()) != 2 || r.sentType() != gateway.ReqTypeGetStatus {
		t.Fatal("the next turn is not the status")
	}
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 3 || r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatalf("published %d after the status was answered", len(r.pub.calls()))
	}
}

// With the status turned off after an answered status, the sensors wait for
// the next turn, which asks them: there is no sensors leg.
func TestTelemetryNoSensorsLegWithTheStatusOff(t *testing.T) {
	r := newStatusRig(t)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tr.status = false
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("published %d: a sensors leg with the status off", len(r.pub.calls()))
	}
	r.tick(time.Hour - 30*time.Second)
	if len(r.pub.calls()) != 2 || r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatal("the next turn did not ask the sensors")
	}
	if lastTry, _, _, _, _ := r.node(); *lastTry != r.clock.Unix() {
		t.Fatal("the sensors were not the turn")
	}
}
