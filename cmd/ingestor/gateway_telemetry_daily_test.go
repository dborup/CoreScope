package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// The daily requests: the firmware version (GET_OWNER_INFO)
// and the neighbours (GET_NEIGHBOURS), each on its own tick after an
// answered turn, once a day.

// newDailyRig is the status rig with the daily requests on.
func newDailyRig(t *testing.T) *telRig {
	t.Helper()
	r := newStatusRig(t)
	r.tr.dailyEvery = 24 * time.Hour
	return r
}

const ownerText = "v1.19.0\nRAKetten\nThe owner's own text"

// neighbourBytes is one neighbour as the firmware writes it.
func neighbourBytes(prefix byte, heard uint32, snrX4 int8) []byte {
	b := bytes.Repeat([]byte{prefix}, gateway.NeighbourPrefixLen)
	b = binary.LittleEndian.AppendUint32(b, heard)
	return append(b, byte(snrX4))
}

// neighbours is a GET_NEIGHBOURS answer after the tag.
func neighbours(total int16, entries ...[]byte) []byte {
	b := binary.LittleEndian.AppendUint16(nil, uint16(total))
	b = binary.LittleEndian.AppendUint16(b, uint16(len(entries)))
	for _, e := range entries {
		b = append(b, e...)
	}
	return b
}

type dailyState struct {
	ownerAt, firmwareAt, neighboursAt, neighboursAnswerAt, neighboursTotal *int64
	firmware                                                               *string
}

func (r *telRig) daily() dailyState {
	r.t.Helper()
	var d dailyState
	if err := r.store.db.QueryRow(`SELECT owner_at, firmware, firmware_at, neighbours_at, neighbours_answer_at, neighbours_total
		FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&d.ownerAt, &d.firmware, &d.firmwareAt, &d.neighboursAt,
		&d.neighboursAnswerAt, &d.neighboursTotal); err != nil {
		r.t.Fatal(err)
	}
	return d
}

// storedNeighbours is the repeater's stored list, "prefix heard snr" each,
// strongest first.
func (r *telRig) storedNeighbours(pubkey string) []string {
	r.t.Helper()
	rows, err := r.store.db.Query(`SELECT prefix, heard_secs, snr FROM gateway_telemetry_neighbours WHERE pubkey = ? ORDER BY snr DESC, prefix`, pubkey)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var prefix string
		var heard int64
		var snr float64
		if err := rows.Scan(&prefix, &heard, &snr); err != nil {
			r.t.Fatal(err)
		}
		out = append(out, fmt.Sprintf("%s %d %g", prefix, heard, snr))
	}
	return out
}

func is64(p *int64, want int64) bool { return p != nil && *p == want }

// answerTurn answers the status just sent, and each request the next ticks
// send, the way the repeater would, until a tick sends nothing. It returns
// the request types those ticks sent. Requests of a type in lost get no
// answer.
func (r *telRig) answerTurn(lost ...byte) []byte {
	r.t.Helper()
	if r.sentType() != gateway.ReqTypeGetStatus {
		r.t.Fatal("the turn is not the status")
	}
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	var sent []byte
	for i := 0; i < 5; i++ {
		before := len(r.pub.calls())
		r.tick(30 * time.Second)
		if len(r.pub.calls()) == before {
			return sent
		}
		typ := r.sentType()
		sent = append(sent, typ)
		if bytes.IndexByte(lost, typ) >= 0 {
			continue
		}
		switch typ {
		case gateway.ReqTypeGetTelemetry:
			r.tr.Observe(r.answer(false, r.sentTag(), lpp))
		case gateway.ReqTypeGetOwnerInfo:
			r.tr.Observe(r.answer(false, r.sentTag(), []byte(ownerText)))
		case gateway.ReqTypeGetNeighbours:
			r.tr.Observe(r.answer(false, r.sentTag(), neighbours(2, neighbourBytes(0xa1, 60, 40), neighbourBytes(0xb2, 600, -8))))
		case reqKindClock:
			r.tr.Observe(r.answer(false, r.sentTag(), clockBytes(uint32(r.clock.Unix()+rigClockAhead), 0)))
		default:
			r.t.Fatalf("sent type %d after the status", typ)
		}
	}
	r.t.Fatal("the turn never ended")
	return nil
}

func TestTelemetryDailyEvery24HoursByDefault(t *testing.T) {
	r := newTelRig(t)
	r.runner.cfg.Telemetry = nil
	if tr := newTelemetryRunner(r.runner, r.me); tr.dailyEvery != 24*time.Hour {
		t.Fatalf("without a telemetry block: every %v", tr.dailyEvery)
	}
	r.runner.cfg.Telemetry = &gateway.TelemetryConfig{DailyHours: 12}
	if tr := newTelemetryRunner(r.runner, r.me); tr.dailyEvery != 12*time.Hour {
		t.Fatalf("every %v", tr.dailyEvery)
	}
}

// After an answered status: the sensors, then the firmware version, then the
// neighbours, then the clock (its own tests), each on its own
// tick, none of them a try.
func TestTelemetryDailyFollowAnAnsweredStatus(t *testing.T) {
	r := newDailyRig(t)
	start := r.clock.Unix()
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	if r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatal("the sensors did not come first")
	}
	r.tr.Observe(r.answer(false, r.sentTag(), lpp))

	r.tick(30 * time.Second)
	ownerSent := r.clock.Unix()
	if len(r.pub.calls()) != 3 || r.sentType() != gateway.ReqTypeGetOwnerInfo {
		t.Fatalf("published %d, the third is not GET_OWNER_INFO", len(r.pub.calls()))
	}
	if d := r.daily(); !is64(d.ownerAt, ownerSent) || d.firmware != nil {
		t.Fatalf("after sending: owner_at %v, firmware %v", d.ownerAt, d.firmware)
	}
	r.clock = r.clock.Add(2 * time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), []byte(ownerText)))
	if d := r.daily(); d.firmware == nil || *d.firmware != "v1.19.0" || !is64(d.firmwareAt, r.clock.Unix()) {
		t.Fatalf("firmware %v at %v", d.firmware, d.firmwareAt)
	}

	r.tick(30 * time.Second)
	neighboursSent := r.clock.Unix()
	if len(r.pub.calls()) != 4 || r.sentType() != gateway.ReqTypeGetNeighbours {
		t.Fatalf("published %d, the fourth is not GET_NEIGHBOURS", len(r.pub.calls()))
	}
	_, _, _, plain := r.lastTX()
	if !bytes.Equal(plain[5:11], []byte{0, gateway.NeighboursPerAnswer, 0, 0, 2, gateway.NeighbourPrefixLen}) {
		t.Fatalf("neighbours request %x", plain)
	}
	r.clock = r.clock.Add(time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), neighbours(23, neighbourBytes(0xa1, 60, 47), neighbourBytes(0xb2, 7200, -20))))
	d := r.daily()
	if !is64(d.neighboursAt, neighboursSent) || !is64(d.neighboursAnswerAt, r.clock.Unix()) || !is64(d.neighboursTotal, 23) {
		t.Fatalf("neighbours asked %v, answered %v, total %v", d.neighboursAt, d.neighboursAnswerAt, d.neighboursTotal)
	}
	if got := strings.Join(r.storedNeighbours(r.repHex), "; "); got != "a1a1a1a1a1a1 60 11.75; b2b2b2b2b2b2 7200 -5" {
		t.Fatalf("stored %s", got)
	}

	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 5 || r.sentType() != reqKindClock {
		t.Fatalf("published %d, the fifth is not the clock", len(r.pub.calls()))
	}
	// Nothing more this turn, and none of them moved the turn.
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 5 {
		t.Fatal("asked more in the same turn")
	}
	if lastTry, _, _, _, _ := r.node(); !is64(lastTry, start) {
		t.Fatalf("the turn moved: %v", lastTry)
	}
	// All five are telemetry in the log, and count in its budget.
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND status = ?`, logKindTelemetry, gateway.StatusPublished); n != 5 {
		t.Fatalf("%d telemetry rows", n)
	}
	// The name and the owner's text are not kept anywhere.
	for _, q := range []string{`SELECT COUNT(*) FROM gateway_telemetry_nodes WHERE firmware LIKE '%RAKetten%' OR firmware LIKE '%owner%'`,
		`SELECT COUNT(*) FROM gateway_telemetry_series WHERE name LIKE '%RAKetten%'`} {
		if n := r.count(q); n != 0 {
			t.Fatalf("the owner text was stored: %s", q)
		}
	}
}

// Once a day: the first answered turn at least dailyHours after the last
// time they were asked, less half an interval for the ticks' drift.
func TestTelemetryDailyOnceADay(t *testing.T) {
	for _, c := range []struct {
		every time.Duration
		want  string
	}{
		{24 * time.Hour, "[0 24]"},
		{12 * time.Hour, "[0 12 24]"},
	} {
		t.Run(c.every.String(), func(t *testing.T) {
			r := newDailyRig(t)
			r.tr.dailyEvery = c.every
			r.tr.sensorsEvery = 100 * time.Hour // one sensors request, on turn 0
			start := r.clock
			var with []string
			for turn := 0; turn <= 25; turn++ {
				r.tick(start.Add(time.Duration(turn) * time.Hour).Sub(r.clock))
				sent := r.answerTurn()
				if turn == 0 {
					if !bytes.Equal(sent, []byte{gateway.ReqTypeGetTelemetry, gateway.ReqTypeGetOwnerInfo, gateway.ReqTypeGetNeighbours, reqKindClock}) {
						t.Fatalf("turn 0 sent %v", sent)
					}
					with = append(with, "0")
					continue
				}
				switch {
				case len(sent) == 0:
				case bytes.Equal(sent, []byte{gateway.ReqTypeGetOwnerInfo, gateway.ReqTypeGetNeighbours, reqKindClock}):
					with = append(with, fmt.Sprint(turn))
				default:
					t.Fatalf("turn %d sent %v", turn, sent)
				}
			}
			if got := "[" + strings.Join(with, " ") + "]"; got != c.want {
				t.Fatalf("daily requests on turns %s, want %s", got, c.want)
			}
		})
	}
}

// An interval longer than twice dailyHours (here three days and one day)
// still asks each follow-up once a turn, not again on each tick of it.
func TestTelemetryDailyOnceATurnWithALongInterval(t *testing.T) {
	r := newDailyRig(t)
	r.tr.interval = 72 * time.Hour
	want := []byte{gateway.ReqTypeGetTelemetry, gateway.ReqTypeGetOwnerInfo, gateway.ReqTypeGetNeighbours, reqKindClock}
	for turn := 0; turn < 2; turn++ {
		if turn == 0 {
			r.tick(0)
		} else {
			r.tick(72 * time.Hour)
		}
		if sent := r.answerTurn(); !bytes.Equal(sent, want) {
			t.Fatalf("turn %d sent %v", turn, sent)
		}
	}
}

// No answer, no daily requests: they follow an answered turn only.
func TestTelemetryDailyWaitForAnAnsweredTurn(t *testing.T) {
	r := newDailyRig(t)
	r.tick(0)
	for i := 0; i < 4; i++ {
		r.tick(30 * time.Second)
	}
	if len(r.pub.calls()) != 1 {
		t.Fatalf("published %d after an unanswered status", len(r.pub.calls()))
	}
	if d := r.daily(); d.ownerAt != nil || d.neighboursAt != nil {
		t.Fatal("daily requests marked asked")
	}
}

// With the status off the turn is the sensors, and the daily requests follow
// it once it is answered.
func TestTelemetryDailyWithTheStatusOff(t *testing.T) {
	r := newTelRig(t)
	r.tr.dailyEvery = 24 * time.Hour
	r.mustOptIn()
	r.tick(0)
	if r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatal("the turn is not the sensors")
	}
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 1 {
		t.Fatal("a daily request followed an unanswered turn")
	}
	r.tr.Observe(r.answer(false, r.sentTag(), lpp))
	r.tick(30 * time.Second)
	if r.sentType() != gateway.ReqTypeGetOwnerInfo {
		t.Fatal("the firmware version did not follow")
	}
	r.tr.Observe(r.answer(false, r.sentTag(), []byte(ownerText)))
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 3 || r.sentType() != gateway.ReqTypeGetNeighbours {
		t.Fatal("the neighbours did not follow")
	}
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 4 || r.sentType() != reqKindClock {
		t.Fatal("the clock did not follow")
	}
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 4 {
		t.Fatal("asked more in the same turn")
	}
}

// reqNames are request types as words, for readable failures.
func reqNames(types []byte) string {
	names := map[byte]string{gateway.ReqTypeGetStatus: "status", gateway.ReqTypeGetTelemetry: "sensors",
		gateway.ReqTypeGetOwnerInfo: "owner", gateway.ReqTypeGetNeighbours: "neighbours", reqKindClock: "clock"}
	var out []string
	for _, typ := range types {
		out = append(out, names[typ])
	}
	return strings.Join(out, " ")
}

// A daily request that went out and got no answer is asked once more at the
// next answered turn, then not again until its next day, counted from that
// once more; the one that was answered keeps its day. An answer in the same
// second as its request is an answer (the rig answers at once).
func TestTelemetryLostDailyAskedOnceMore(t *testing.T) {
	r := newDailyRig(t)
	r.tr.sensorsEvery = 100 * time.Hour // one sensors request, on turn 0
	owner := byte(gateway.ReqTypeGetOwnerInfo)
	lost := map[int][]byte{0: {owner}, 1: {owner}, 25: {owner}}
	start := r.clock
	var got []string
	for turn := 0; turn <= 27; turn++ {
		r.tick(start.Add(time.Duration(turn) * time.Hour).Sub(r.clock))
		if sent := r.answerTurn(lost[turn]...); len(sent) > 0 {
			got = append(got, fmt.Sprint(turn, " ", reqNames(sent)))
		}
	}
	// Turn 0's owner request is lost and so is its once more on turn 1; its
	// next day is 24 h after turn 1's. The neighbours' and the clock's day is
	// turn 24. Turn 25's owner request is lost, turn 26's once more answered.
	if s, want := strings.Join(got, "; "), "0 sensors owner neighbours clock; 1 owner; 24 neighbours clock; 25 owner; 26 owner"; s != want {
		t.Fatalf("sent %s, want %s", s, want)
	}
	if d := r.daily(); d.firmware == nil || !is64(d.firmwareAt, start.Add(26*time.Hour+30*time.Second).Unix()) {
		t.Fatalf("firmware %v at %v", d.firmware, d.firmwareAt)
	}
}

// The once more follows an answered turn only, like the daily requests.
func TestTelemetryLostDailyWaitsForAnAnsweredTurn(t *testing.T) {
	r := newDailyRig(t)
	r.tr.sensorsEvery = 100 * time.Hour
	start := r.clock
	r.tick(0)
	r.answerTurn(gateway.ReqTypeGetOwnerInfo)
	r.tick(start.Add(time.Hour).Sub(r.clock)) // a status that gets no answer
	for i := 0; i < 4; i++ {
		r.tick(30 * time.Second)
	}
	if len(r.pub.calls()) != 6 || r.sentType() != gateway.ReqTypeGetStatus {
		t.Fatalf("published %d after an unanswered status, the last %s", len(r.pub.calls()), reqNames([]byte{r.sentType()}))
	}
	r.tick(start.Add(2 * time.Hour).Sub(r.clock))
	if sent := r.answerTurn(); reqNames(sent) != "owner" {
		t.Fatalf("the answered turn after sent %q", reqNames(sent))
	}
}

// A refused daily request waits for its next time, not the next tick or the
// next turn; the other daily requests still go.
func TestTelemetryRefusedDailyWaitsADay(t *testing.T) {
	r := newDailyRig(t)
	r.tr.sensorsEvery = 100 * time.Hour
	start := r.clock
	r.exec(`UPDATE gateway_telemetry_nodes SET sensors_at = ? WHERE pubkey = ?`, r.clock.Add(-time.Hour).Unix(), r.repHex)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.pub.err = errors.New("broker down")
	r.tick(30 * time.Second)
	if d := r.daily(); !is64(d.ownerAt, r.clock.Unix()) {
		t.Fatalf("owner_at %v after a refusal", d.ownerAt)
	}
	if _, _, _, _, lastErr := r.node(); lastErr == nil {
		t.Fatal("no last error")
	}
	r.pub.err = nil
	r.tick(30 * time.Second)
	if r.sentType() != gateway.ReqTypeGetNeighbours {
		t.Fatal("the neighbours did not go after the refused owner request")
	}
	r.tick(30 * time.Second)
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 4 { // the status, the owner request's one try, the neighbours, the clock
		t.Fatalf("published %d", len(r.pub.calls()))
	}
	// The neighbours and clock requests got no answer: the next answered
	// turn asks them once more, and not the refused owner request.
	r.tick(start.Add(time.Hour).Sub(r.clock))
	if sent := r.answerTurn(); reqNames(sent) != "neighbours clock" {
		t.Fatalf("the next turn sent %q", reqNames(sent))
	}
}

// A busy observer and a publisher not yet connected are waited for: the
// daily request goes on a later tick, not skipped or marked asked.
func TestTelemetryDailyWaitForTheObserverAndThePublisher(t *testing.T) {
	r := newDailyRig(t)
	r.tr.sensorsEvery = 100 * time.Hour
	r.exec(`UPDATE gateway_telemetry_nodes SET sensors_at = ? WHERE pubkey = ?`, r.clock.Add(-time.Hour).Unix(), r.repHex)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.pub.down = true
	r.tick(30 * time.Second)
	if d := r.daily(); len(r.pub.calls()) != 1 || d.ownerAt != nil {
		t.Fatal("sent or marked asked with the publisher down")
	}
	r.pub.down = false
	seedSent(t, r.store, 1, "someone-else", gwObserver, r.clock.Unix())
	r.tick(time.Second)
	if d := r.daily(); len(r.pub.calls()) != 1 || d.ownerAt != nil {
		t.Fatal("sent or marked asked inside the observer spacing")
	}
	r.tick(3 * time.Second)
	if len(r.pub.calls()) != 2 || r.sentType() != gateway.ReqTypeGetOwnerInfo {
		t.Fatal("the owner request did not go once the way was free")
	}
}

// Each neighbours answer replaces the last; one with none empties the list.
func TestTelemetryNeighboursReplaceTheLast(t *testing.T) {
	r := newDailyRig(t)
	r.tr.dailyEvery = time.Hour
	r.tr.sensorsEvery = 100 * time.Hour
	r.exec(`UPDATE gateway_telemetry_nodes SET sensors_at = ?, owner_at = ?, clock_at = ? WHERE pubkey = ?`,
		r.clock.Add(-time.Hour).Unix(), r.clock.Add(100*time.Hour).Unix(), r.clock.Add(100*time.Hour).Unix(), r.repHex)
	ask := func(data []byte) {
		t.Helper()
		r.tick(time.Hour - 30*time.Second)
		r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
		r.tick(30 * time.Second)
		if r.sentType() != gateway.ReqTypeGetNeighbours {
			t.Fatal("not the neighbours")
		}
		r.tr.Observe(r.answer(false, r.sentTag(), data))
	}
	ask(neighbours(3, neighbourBytes(0xa1, 1, 4), neighbourBytes(0xb2, 2, 8), neighbourBytes(0xc3, 3, 12)))
	if got := len(r.storedNeighbours(r.repHex)); got != 3 {
		t.Fatalf("%d stored", got)
	}
	ask(neighbours(1, neighbourBytes(0xd4, 9, -4)))
	if got := strings.Join(r.storedNeighbours(r.repHex), "; "); got != "d4d4d4d4d4d4 9 -1" {
		t.Fatalf("after the second answer: %s", got)
	}
	ask(neighbours(0))
	d := r.daily()
	if got := r.storedNeighbours(r.repHex); len(got) != 0 || !is64(d.neighboursTotal, 0) || !is64(d.neighboursAnswerAt, r.clock.Unix()) {
		t.Fatalf("after an answer with none: %v, total %v at %v", got, d.neighboursTotal, d.neighboursAnswerAt)
	}
}

// An answer is read as the request its tag belongs to: owner text to the
// neighbours request, or neighbours to the owner request, is not read, and
// an answer whose tail is not zero padding is not stored.
func TestTelemetryDailyAnswersAreReadAsTheirRequests(t *testing.T) {
	r := newDailyRig(t)
	r.tr.sensorsEvery = 100 * time.Hour
	r.exec(`UPDATE gateway_telemetry_nodes SET sensors_at = ? WHERE pubkey = ?`, r.clock.Add(-time.Hour).Unix(), r.repHex)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	ownerTag := r.sentTag()
	r.tr.Observe(r.answer(false, ownerTag, neighbours(23, neighbourBytes(0xa1, 60, 47))))
	foreign := append([]byte(ownerText), make([]byte, 20)...)
	foreign[len(foreign)-1] = 9
	r.tr.Observe(r.answer(false, ownerTag, foreign))
	if d := r.daily(); d.firmware != nil {
		t.Fatalf("stored firmware %q", *d.firmware)
	}
	r.tr.Observe(r.answer(false, ownerTag, []byte(ownerText))) // still awaited
	if d := r.daily(); d.firmware == nil {
		t.Fatal("the right answer was not taken after the wrong ones")
	}
	r.tick(30 * time.Second)
	nTag := r.sentTag()
	r.tr.Observe(r.answer(false, nTag, []byte(ownerText)))
	if d := r.daily(); d.neighboursAnswerAt != nil || len(r.storedNeighbours(r.repHex)) != 0 {
		t.Fatal("owner text stored as neighbours")
	}
}

// A daily answer by flood sends the PATH on the next tick, as the turn's.
func TestTelemetryDailyAnswerByFloodSendsThePath(t *testing.T) {
	r := newDailyRig(t)
	r.tr.sensorsEvery = 100 * time.Hour
	r.exec(`UPDATE gateway_telemetry_nodes SET sensors_at = ? WHERE pubkey = ?`, r.clock.Add(-time.Hour).Unix(), r.repHex)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	r.tr.Observe(r.answer(true, r.sentTag(), []byte(ownerText)))
	if _, _, lastFlood, _, _ := r.node(); !is64(lastFlood, r.clock.Unix()) {
		t.Fatalf("last flood %v", lastFlood)
	}
	r.tick(3 * time.Second)
	if _, ptype, _, _ := r.lastTX(); ptype != gateway.PayloadPath {
		t.Fatal("no PATH after the answer by flood")
	}
	if d := r.daily(); d.firmware == nil {
		t.Fatal("the answer by flood was not stored")
	}
}

// A repeater opted out since its request went out stores no answer, and its
// list goes with it at the next prune.
func TestTelemetryNeighboursGoWithTheirRepeater(t *testing.T) {
	r := newDailyRig(t)
	r.tr.sensorsEvery = 100 * time.Hour
	r.exec(`UPDATE gateway_telemetry_nodes SET sensors_at = ?, owner_at = ? WHERE pubkey = ?`,
		r.clock.Add(-time.Hour).Unix(), r.clock.Add(100*time.Hour).Unix(), r.repHex)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), neighbours(1, neighbourBytes(0xa1, 60, 47))))
	other := r.addRepeater(0x42)
	r.exec(`INSERT INTO gateway_telemetry_neighbours (pubkey, prefix, heard_secs, snr) VALUES (?, 'c3c3c3c3c3c3', 5, 1)`, other)
	if len(r.storedNeighbours(r.repHex)) != 1 {
		t.Fatal("not stored")
	}
	if res := r.optIn(false, ""); res.Status != telemetryStatusOK {
		t.Fatalf("opt-out %+v", res)
	}
	pruneTelemetry(context.Background(), r.store, r.tr.queue, r.tr.series, r.clock, time.Hour)
	if got := r.storedNeighbours(r.repHex); len(got) != 0 {
		t.Fatalf("kept after the opt-out: %v", got)
	}
	if got := r.storedNeighbours(other); len(got) != 1 {
		t.Fatal("another repeater's list went too")
	}

	// An answer that comes after an opt-out is not stored: the runner still
	// knows the repeater (it reloads on the next tick), its row is gone.
	r.mustOptIn()
	r.tr.RunOnce(context.Background())
	tag := r.tr.nextTag(r.clock)
	r.tr.mu.Lock()
	r.tr.pending[tag] = telemetryPending{pubkey: r.repHex, sentAt: r.clock.Unix(), reqType: gateway.ReqTypeGetNeighbours}
	r.tr.mu.Unlock()
	r.exec(`DELETE FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex)
	r.tr.Observe(r.answer(false, tag, neighbours(1, neighbourBytes(0xa1, 60, 47))))
	if got := r.storedNeighbours(r.repHex); len(got) != 0 {
		t.Fatalf("stored for a repeater no longer opted in: %v", got)
	}
}

// The daily requests use up the budget within the tick, as the sensors do:
// with room for one, the daily request goes and the next repeater's turn is
// not tried.
func TestTelemetryDailySpendTheBudgetInTheTick(t *testing.T) {
	r := newDailyRig(t)
	r.runner.limits.ObserverSpacing = 0
	r.tr.sensorsEvery = 100 * time.Hour
	r.exec(`UPDATE gateway_telemetry_nodes SET sensors_at = ? WHERE pubkey = ?`, r.clock.Add(-time.Hour).Unix(), r.repHex)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.runner.cfg.Telemetry = &gateway.TelemetryConfig{InstancePerHour: 1}
	b := r.addRepeater(0x42)
	bTry := r.clock.Unix() + 1
	r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ? WHERE pubkey = ?`, bTry, b)
	r.tick(time.Hour + time.Second)
	if r.sentType() != gateway.ReqTypeGetOwnerInfo {
		t.Fatal("the owner request did not go first")
	}
	var lastTry int64
	if err := r.store.db.QueryRow(`SELECT last_try_at FROM gateway_telemetry_nodes WHERE pubkey = ?`, b).Scan(&lastTry); err != nil || lastTry != bTry {
		t.Fatalf("the other repeater was tried past the budget: %d %v", lastTry, err)
	}
}
