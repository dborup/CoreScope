package main

import (
	"encoding/binary"
	"encoding/hex"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// path_ok says the repeater keeps the way back the row's hops name and an
// answer has come along it since the last PATH. These tests hold the
// cases where it said so wrongly: kept across a change of hops, set by an
// answer that came along a way the request supplied, cleared by an answer
// to a request from before the last PATH.

// confirmWayBack marks the row's way back as working: the last PATH went an
// hour ago and an answer has come along it since.
func (r *telRig) confirmWayBack() {
	r.t.Helper()
	r.exec(`UPDATE gateway_telemetry_nodes SET path_at = ?, path_due = 0, path_ok = 1 WHERE pubkey = ?`, r.clock.Add(-time.Hour).Unix(), r.repHex)
}

// pathRefusedThenSilence lets the PATH a change of hops made due be refused
// (gateway.maxHops lowered for a while), raises the limit again, and fails
// unless a turn with no answer then sends the PATH.
func (r *telRig) pathRefusedThenSilence(hop string) {
	r.t.Helper()
	r.runner.limits.MaxHops = 0
	r.tick(0)
	if len(r.pub.calls()) != 0 {
		r.t.Fatal("published along a hop at maxHops 0")
	}
	if _, due, _ := r.pathState(); due != 0 {
		r.t.Fatalf("path_due %d after the refused PATH, want 0 (it waits for the next sign)", due)
	}
	r.runner.limits.MaxHops = 1
	r.silenceSendsThePath(hop)
}

// A change of hops by the owner clears path_ok: the way it confirmed is
// not the new one. Kept, a refused PATH for the new hops would leave a turn
// with no answer sending no PATH again.
func TestTelemetryAChangeOfHopsClearsTheConfirmedWayBack(t *testing.T) {
	r := newTelRig(t)
	m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
	r.optIn(true, gwObserver, withHop(m1))
	r.confirmWayBack()
	if res := r.optIn(true, gwObserver, withHop(m2)); res.Status != telemetryStatusOK {
		t.Fatalf("the change of hops: %+v", res)
	}
	if _, due, ok := r.pathState(); due != 1 || ok != 0 {
		t.Fatalf("due %d ok %d after the change of hops, want 1 0", due, ok)
	}
	r.pathRefusedThenSilence(m2)

	// The same hops again (another observer, say) keep it.
	r2 := newTelRig(t)
	m := r2.hopNode(0x33)
	r2.optIn(true, gwObserver, withHop(m))
	r2.confirmWayBack()
	r2.optIn(true, gwObserver, withHop(m))
	if _, due, ok := r2.pathState(); due != 0 || ok != 1 {
		t.Fatalf("due %d ok %d after the same hops again, want 0 1", due, ok)
	}
}

// The same through the automatic switch of route.
func TestTelemetryAnAutomaticSwitchClearsTheConfirmedWayBack(t *testing.T) {
	r := newTelRig(t)
	m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
	r.optIn(true, gwObserver, withHop(m1), switchAutoOn(true))
	r.pickedADayAgo()
	r.confirmWayBack()
	r.unanswered(3)
	if res := r.optIn(true, gwObserver, switchTo(m2, gwObserver, m1)); res.Status != telemetryStatusOK {
		t.Fatalf("the switch: %+v", res)
	}
	if _, due, ok := r.pathState(); due != 1 || ok != 0 {
		t.Fatalf("due %d ok %d after the switch, want 1 0", due, ok)
	}
	r.pathRefusedThenSilence(m2)
}

// answer1Byte is the repeater's RESPONSE DIRECT along two repeaters named
// by 1-byte hashes.
func (r *telRig) answer1Byte(tag uint32, data []byte) string {
	r.t.Helper()
	sealed, err := gateway.EncryptThenMAC(r.secret, append(binary.LittleEndian.AppendUint32(nil, tag), data...))
	if err != nil {
		r.t.Fatal(err)
	}
	head := []byte{gateway.PayloadResponse<<2 | gateway.RouteDirect, 2, 0x33, 0x34}
	return hex.EncodeToString(append(append(head, r.me.PubKey[0], r.rep.PubKey[0]), sealed...))
}

// pendingClock puts a clock request in flight, sent now: the clock request
// the runner sends on its own tick, without the daily requests before it.
func (r *telRig) pendingClock(tag uint32) {
	r.t.Helper()
	r.tr.mu.Lock()
	r.tr.pending[tag] = telemetryPending{pubkey: r.repHex, observer: gwObserver, sentAt: r.clock.Unix(), reqType: reqKindClock}
	r.tr.mu.Unlock()
}

// The clock request (an ANON_REQ) carries its own way back and the
// repeater answers along it, keeping nothing (the firmware's
// handleAnonClockReq; the reply goes REPLY_ROUTE_DIRECT_SUPPLIED). Its
// answer is stored but says nothing of the way back the repeater keeps:
// not working, not wrong.
func TestTelemetryAClockAnswerSaysNothingOfTheWayBack(t *testing.T) {
	r := newTelRig(t)
	m1 := r.hopNode(0x33)
	r.optIn(true, gwObserver, withHop(m1))
	r.tick(0)
	if ptype, _ := r.hopTX(m1); ptype != gateway.PayloadPath {
		t.Fatalf("type %d, want the PATH along [%s]", ptype, m1)
	}
	r.clock = r.clock.Add(5 * time.Second)
	for i, path := range [][]byte{unhexT(t, m1), unhexT(t, "abcd")} {
		tag := uint32(r.clock.Unix()) + uint32(i)
		r.pendingClock(tag)
		r.tr.Observe(r.answerAlong(path, tag, clockBytes(uint32(r.clock.Unix()), 0)))
		if c := r.clockRow(); c.answerAt == nil {
			t.Fatalf("path %x: the clock answer was not stored", path)
		}
		if _, due, ok := r.pathState(); due != 0 || ok != 0 {
			t.Fatalf("path %x: due %d ok %d after a clock answer, want 0 0", path, due, ok)
		}
		r.exec(`UPDATE gateway_telemetry_nodes SET clock_answer_at = NULL WHERE pubkey = ?`, r.repHex)
	}
	// The sensors' answer along the same way does confirm it.
	r.tick(5 * time.Second)
	ptype, plain := r.hopTX(m1)
	if ptype != gateway.PayloadReq {
		t.Fatalf("type %d, want the turn's request", ptype)
	}
	r.tr.Observe(r.answerAlong(unhexT(t, m1), binary.LittleEndian.Uint32(plain), lpp))
	if _, due, ok := r.pathState(); due != 0 || ok != 1 {
		t.Fatalf("due %d ok %d after the sensors' answer along the way back, want 0 1", due, ok)
	}
}

// An answer to a request sent before the last PATH changes no PATH state:
// not path_due, and not a confirmed way back the newer PATH set up.
func TestTelemetryAnAnswerFromBeforeThePathKeepsAConfirmedWayBack(t *testing.T) {
	// along is the old answer's copy; m1 is the row's hop, m2 another.
	for name, along := range map[string]func(r *telRig, tag uint32, m1, m2 string) string{
		"flood":            func(r *telRig, tag uint32, _, _ string) string { return r.answer(true, tag, lpp) },
		"another way":      func(r *telRig, tag uint32, _, m2 string) string { return r.answerAlong(unhexT(t, m2), tag, lpp) },
		"1-byte hashes":    func(r *telRig, tag uint32, _, _ string) string { return r.answer1Byte(tag, lpp) },
		"the way back too": func(r *telRig, tag uint32, m1, _ string) string { return r.answerAlong(unhexT(t, m1), tag, lpp) },
	} {
		r := newTelRig(t)
		m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
		r.optIn(true, gwObserver, withHop(m1))
		r.tick(0) // the PATH
		r.tick(5 * time.Second)
		ptype, plain := r.hopTX(m1)
		if ptype != gateway.PayloadReq {
			t.Fatalf("%s: type %d, want the turn's request", name, ptype)
		}
		old := binary.LittleEndian.Uint32(plain)
		// A newer PATH goes, and an answer confirms it.
		r.exec(`UPDATE gateway_telemetry_nodes SET path_due = 1 WHERE pubkey = ?`, r.repHex)
		r.tick(5 * time.Second)
		if ptype, _ := r.hopTX(m1); ptype != gateway.PayloadPath {
			t.Fatalf("%s: type %d, want the newer PATH", name, ptype)
		}
		r.exec(`UPDATE gateway_telemetry_nodes SET path_ok = 1 WHERE pubkey = ?`, r.repHex)
		r.clock = r.clock.Add(3 * time.Second)
		r.tr.Observe(along(r, old, m1, m2))
		if got := r.readings(); got["voltage/1"] != 4.12 {
			t.Fatalf("%s: the answer was not recorded: %v", name, got)
		}
		if _, due, ok := r.pathState(); due != 0 || ok != 1 {
			t.Fatalf("%s: due %d ok %d after an answer from before the PATH, want 0 1", name, due, ok)
		}
	}
}

// An answer to a request that went after the last PATH is judged, also
// one sent in the same second as the PATH: along the way back it confirms
// it; by flood it clears a confirmed way back (the flood rule then sends
// the PATH, and if that PATH is refused, a turn with no answer still
// brings it).
func TestTelemetryAnAnswerAfterThePathIsJudged(t *testing.T) {
	r := newTelRig(t)
	m1 := r.hopNode(0x33)
	r.optIn(true, gwObserver, withHop(m1))
	// No spacing between commands, so the request can go in the PATH's
	// second (through one observer the spacing keeps them apart; through
	// another, after a switch, it need not).
	r.runner.limits.ObserverSpacing = 0
	r.tick(0) // the PATH
	r.tick(0) // the turn's request, in the same second
	ptype, plain := r.hopTX(m1)
	if ptype != gateway.PayloadReq {
		t.Fatalf("type %d, want the turn's request", ptype)
	}
	r.tr.Observe(r.answerAlong(unhexT(t, m1), binary.LittleEndian.Uint32(plain), lpp))
	if _, due, ok := r.pathState(); due != 0 || ok != 1 {
		t.Fatalf("due %d ok %d after an answer along the way back in the PATH's second, want 0 1", due, ok)
	}

	r.tick(time.Hour)
	ptype, plain = r.hopTX(m1)
	if ptype != gateway.PayloadReq {
		t.Fatalf("type %d, want the next turn's request", ptype)
	}
	r.tr.Observe(r.answer(true, binary.LittleEndian.Uint32(plain), lpp))
	if _, _, ok := r.pathState(); ok != 0 {
		t.Fatalf("ok %d after a flood answer, want 0", ok)
	}
}
