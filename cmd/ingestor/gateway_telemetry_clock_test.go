package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// The clock: an anonymous ANON_REQ_TYPE_BASIC once a day, after
// the other daily requests, for the repeater's clock and whether its
// forwarding is off (MyMesh.cpp handleAnonClockReq).

// rigClockAhead is how far the rig's repeater's clock runs ahead of ours, as
// far as one seen on a real repeater (2 d 8 h).
const rigClockAhead = 201330

// clockBytes is a clock answer after the tag: its clock | features.
func clockBytes(clock uint32, features byte) []byte {
	return append(binary.LittleEndian.AppendUint32(nil, clock), features)
}

type clockState struct {
	at, offset, forwardingOff, answerAt *int64
	retry                               int64
}

func (r *telRig) clockRow() clockState {
	r.t.Helper()
	var c clockState
	if err := r.store.db.QueryRow(`SELECT clock_at, clock_retry, clock_offset, forwarding_off, clock_answer_at
		FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&c.at, &c.retry, &c.offset, &c.forwardingOff, &c.answerAt); err != nil {
		r.t.Fatal(err)
	}
	return c
}

// onlyClockDue makes the clock the only follow-up of the next turns: the
// sensors were asked an hour ago (every 100 h), the firmware version and the
// neighbours are asked later than any turn here.
func (r *telRig) onlyClockDue() {
	r.t.Helper()
	r.tr.sensorsEvery = 100 * time.Hour
	later := r.clock.Add(1000 * time.Hour).Unix()
	r.exec(`UPDATE gateway_telemetry_nodes SET sensors_at = ?, owner_at = ?, neighbours_at = ? WHERE pubkey = ?`,
		r.clock.Add(-time.Hour).Unix(), later, later, r.repHex)
}

// The clock follows the neighbours, on its own tick, once a turn.
func TestTelemetryClockFollowsTheDailyRequests(t *testing.T) {
	r := newDailyRig(t)
	start := r.clock.Unix()
	r.tick(0)
	if got := reqNames(r.answerTurn()); got != "sensors owner neighbours clock" {
		t.Fatalf("the turn sent %q", got)
	}
	if lastTry, _, _, _, _ := r.node(); !is64(lastTry, start) {
		t.Fatalf("the clock moved the turn: %v", lastTry)
	}
	// It is telemetry in the log and counts in its budget, as the others do.
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND status = ?`, logKindTelemetry, gateway.StatusPublished); n != 5 {
		t.Fatalf("%d telemetry rows", n)
	}
}

// The request is the browser's ping: an ANON_REQ, DIRECT with no hops, from
// our key, asking for the answer DIRECT with no hops. The answer stores the
// clock's offset from ours (ahead or behind) and the forwarding flag, and no
// readings.
func TestTelemetryClockRequestAndAnswer(t *testing.T) {
	r := newDailyRig(t)
	r.onlyClockDue()
	readings := r.rowCount()
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	readings = r.rowCount()
	r.tick(30 * time.Second)
	raw, ptype, route, plain := r.lastTX()
	if ptype != gateway.PayloadAnonReq || route != gateway.RouteDirect || len(raw) != 53 {
		t.Fatalf("type %d route %d, %d bytes", ptype, route, len(raw))
	}
	if !bytes.Equal(plain[4:6], []byte{gateway.AnonReqTypeBasic, 0x40}) || !bytesZero(plain[6:]) {
		t.Fatalf("opened %x, want tag | 03 | 40 (no reply hops, 2-byte hashes)", plain)
	}
	want, err := gateway.BuildAnonBasic(r.me, r.rep.PubKey[:], r.secret, gateway.Route{}, r.sentTag())
	if err != nil || !bytes.Equal(raw, want) {
		t.Fatalf("sent %x, want %x", raw, want)
	}
	sent := r.clock.Unix()
	if c := r.clockRow(); !is64(c.at, sent) || c.retry != 1 || c.answerAt != nil {
		t.Fatalf("after sending: %+v", c)
	}

	r.clock = r.clock.Add(2 * time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), clockBytes(uint32(r.clock.Unix()+rigClockAhead), 0)))
	if c := r.clockRow(); !is64(c.offset, rigClockAhead) || !is64(c.forwardingOff, 0) || !is64(c.answerAt, r.clock.Unix()) {
		t.Fatalf("after an answer ahead: offset %v forwarding off %v at %v", c.offset, c.forwardingOff, c.answerAt)
	}
	if _, lastOK, _, _, _ := r.node(); !is64(lastOK, r.clock.Unix()) {
		t.Fatalf("last ok %v", lastOK)
	}
	if n := r.rowCount(); n != readings {
		t.Fatalf("the clock answer stored %d readings", n-readings)
	}

	// The next day: behind, with forwarding off.
	r.tick(24*time.Hour - 32*time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(96_400, 200, 2000, 9000, 1600, -110)))
	r.tick(30 * time.Second)
	r.clock = r.clock.Add(time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), clockBytes(uint32(r.clock.Unix()-700), 0x80)))
	if c := r.clockRow(); !is64(c.offset, -700) || !is64(c.forwardingOff, 1) || !is64(c.answerAt, r.clock.Unix()) {
		t.Fatalf("after an answer behind: offset %v forwarding off %v at %v", c.offset, c.forwardingOff, c.answerAt)
	}
}

// ANON_REQ_TYPE_BASIC is the same byte as GET_TELEMETRY_DATA: an answer is
// read as the request its tag belongs to. A clock answer to the sensors
// request is no clock, sensors to the clock request are no readings nor a
// clock, and a clock answer whose tail is not zero padding is not stored.
func TestTelemetryClockAnswersAreReadAsTheirRequests(t *testing.T) {
	r := newDailyRig(t)
	r.onlyClockDue()
	r.exec(`UPDATE gateway_telemetry_nodes SET sensors_at = NULL WHERE pubkey = ?`, r.repHex)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	if r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatal("not the sensors")
	}
	sensorsTag := r.sentTag()
	r.tr.Observe(r.answer(false, sensorsTag, clockBytes(uint32(r.clock.Unix()), 0)))
	if c := r.clockRow(); c.answerAt != nil {
		t.Fatal("a clock answer to the sensors request was stored as the clock")
	}
	r.tr.Observe(r.answer(false, sensorsTag, lpp)) // still awaited
	readings := r.rowCount()
	if readings == 0 {
		t.Fatal("the sensors were not taken after the wrong answer")
	}

	r.tick(30 * time.Second)
	if r.sentType() != reqKindClock {
		t.Fatal("not the clock")
	}
	clockTag := r.sentTag()
	r.tr.Observe(r.answer(false, clockTag, lpp))
	foreign := append(clockBytes(uint32(r.clock.Unix()), 0), make([]byte, 20)...)
	foreign[len(foreign)-1] = 9
	r.tr.Observe(r.answer(false, clockTag, foreign))
	if c := r.clockRow(); c.answerAt != nil || r.rowCount() != readings {
		t.Fatalf("sensors or a foreign tail stored as the clock: %+v, %d readings more", c, r.rowCount()-readings)
	}
	r.tr.Observe(r.answer(false, clockTag, clockBytes(uint32(r.clock.Unix()+5), 0))) // still awaited
	if c := r.clockRow(); !is64(c.offset, 5) {
		t.Fatalf("the right answer was not taken after the wrong ones: %+v", c)
	}
}

// Our own clock request, heard back and relabelled as a RESPONSE (its
// 32-byte key dropped), opens with the same secret to tag | 03 | 00: it is
// one of our own blocks and no answer.
func TestTelemetryOurClockRequestIsNoAnswer(t *testing.T) {
	r := newDailyRig(t)
	r.onlyClockDue()
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	raw, _, _, _ := r.lastTX()
	reflected := append([]byte{gateway.PayloadResponse<<2 | gateway.RouteDirect, 0, r.me.PubKey[0], r.rep.PubKey[0]}, raw[35:]...)
	r.tr.Observe(hex.EncodeToString(reflected))
	if c := r.clockRow(); c.answerAt != nil {
		t.Fatalf("our own request was stored as the clock: %+v", c)
	}
	r.tr.Observe(r.answer(false, r.sentTag(), clockBytes(uint32(r.clock.Unix()), 0))) // still awaited
	if c := r.clockRow(); !is64(c.offset, 0) {
		t.Fatalf("the answer was not taken after our own request: %+v", c)
	}
}

// A clock request that gets no answer is asked once more at the next
// answered turn, like the other daily requests.
func TestTelemetryLostClockAskedOnceMore(t *testing.T) {
	r := newDailyRig(t)
	r.tr.sensorsEvery = 100 * time.Hour
	start := r.clock
	var got []string
	for turn := 0; turn <= 2; turn++ {
		r.tick(start.Add(time.Duration(turn) * time.Hour).Sub(r.clock))
		var lost []byte
		if turn == 0 {
			lost = []byte{reqKindClock}
		}
		if sent := r.answerTurn(lost...); len(sent) > 0 {
			got = append(got, fmt.Sprint(turn, " ", reqNames(sent)))
		}
	}
	if s, want := strings.Join(got, "; "), "0 sensors owner neighbours clock; 1 clock"; s != want {
		t.Fatalf("sent %s, want %s", s, want)
	}
	if c := r.clockRow(); c.retry != 0 || !is64(c.offset, rigClockAhead) {
		t.Fatalf("after the once more: %+v", c)
	}
}

// An answer that comes after the owner's link ended is not stored.
func TestTelemetryClockNotStoredAfterTheLinkEnded(t *testing.T) {
	r := newDailyRig(t)
	r.onlyClockDue()
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	r.exec(`UPDATE account_node_links SET status = 'removed', ended_at = 2 WHERE link_id = 'link-rep'`)
	r.tr.Observe(r.answer(false, r.sentTag(), clockBytes(uint32(r.clock.Unix()), 0x80)))
	if c := r.clockRow(); c.answerAt != nil || c.offset != nil || c.forwardingOff != nil {
		t.Fatalf("stored after the link ended: %+v", c)
	}
}
