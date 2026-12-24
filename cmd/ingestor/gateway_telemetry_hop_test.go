package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// Background telemetry through one hop: the owner names a
// repeater in between (Hop, the first 2 bytes of its key), every packet goes
// DIRECT along it, and a PATH tells the target that way back. The target
// keeps that way for our key and MeshView cannot read it, so a PATH goes
// first on a new row with a hop and after every change of hop, and again
// while no answer has followed it, or when an answer shows the target
// keeping another way.

// hopNode adds a repeater MeshView knows (2-byte paths confirmed) and gives
// its hop: the first 2 bytes of its key, as hex.
func (r *telRig) hopNode(seed byte) string {
	r.t.Helper()
	id, err := gateway.IdentityFromSeed(seedOf(seed))
	if err != nil {
		r.t.Fatal(err)
	}
	pk := hex.EncodeToString(id.PubKey[:])
	hop := pk[:4]
	if hop == r.repHex[:4] || hop == "b0b0" {
		r.t.Fatalf("pick another seed: hop %s is the target's or the observer's", hop)
	}
	r.exec(`INSERT INTO nodes (public_key, name, role, multibyte_sup) VALUES (?, 'hop', 'repeater', 2)`, pk)
	return hop
}

func withHop(hop string) func(*gateway.TelemetryRequest) {
	return func(q *gateway.TelemetryRequest) { q.Hop = hop }
}

// lastRaw is the packet of the last published command.
func (r *telRig) lastRaw() []byte {
	r.t.Helper()
	calls := r.pub.calls()
	if len(calls) == 0 {
		r.t.Fatal("nothing published")
	}
	var cmd gateway.Command
	if err := json.Unmarshal(calls[len(calls)-1].payload, &cmd); err != nil {
		r.t.Fatal(err)
	}
	raw, err := hex.DecodeString(cmd.TX)
	if err != nil {
		r.t.Fatal(err)
	}
	return raw
}

// hopTX is the last published command, which must go DIRECT along [hop] at
// 2-byte hashes to the repeater from our key: its type and the repeater's
// plaintext.
func (r *telRig) hopTX(hop string) (ptype int, plain []byte) {
	r.t.Helper()
	raw := r.lastRaw()
	if raw[0]&0x03 != gateway.RouteDirect || raw[1] != 0x41 || hex.EncodeToString(raw[2:4]) != hop || raw[4] != r.rep.PubKey[0] {
		r.t.Fatalf("not DIRECT along [%s] to the repeater: %x", hop, raw[:5])
	}
	ptype = int(raw[0]>>2) & 0x0F
	sealedAt := 6
	if ptype == gateway.PayloadAnonReq {
		sealedAt = 37
		if !bytes.Equal(raw[5:37], r.me.PubKey[:]) {
			r.t.Fatalf("an ANON_REQ not from our key: %x", raw[:37])
		}
	} else if raw[5] != r.me.PubKey[0] {
		r.t.Fatalf("not from our key: %x", raw[:6])
	}
	plain, _ = gateway.MACThenDecrypt(r.secret, raw[sealedAt:])
	if plain == nil {
		r.t.Fatal("the repeater cannot open it")
	}
	return ptype, plain
}

// answerAlong is the repeater's RESPONSE to our key sent DIRECT along path
// (2-byte hashes): its own copy carries the way it keeps for our key.
func (r *telRig) answerAlong(path []byte, tag uint32, data []byte) string {
	r.t.Helper()
	sealed, err := gateway.EncryptThenMAC(r.secret, append(binary.LittleEndian.AppendUint32(nil, tag), data...))
	if err != nil {
		r.t.Fatal(err)
	}
	head := append([]byte{gateway.PayloadResponse<<2 | gateway.RouteDirect, 0x40 | byte(len(path)/2)}, path...)
	return hex.EncodeToString(append(append(head, r.me.PubKey[0], r.rep.PubKey[0]), sealed...))
}

func (r *telRig) pathState() (hop string, due, ok int) {
	r.t.Helper()
	var h *string
	if err := r.store.db.QueryRow(`SELECT hop, path_due, path_ok FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&h, &due, &ok); err != nil {
		r.t.Fatal(err)
	}
	if h != nil {
		hop = *h
	}
	return
}

func unhexT(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// pathTo is a PATH plaintext's start: the way back it names, then no extra.
func pathTo(hop []byte) []byte {
	return append(append([]byte{0x40 | byte(len(hop)/2)}, hop...), 0xFF)
}

func TestTelemetryAlongAHopSendsThePathFirst(t *testing.T) {
	r := newTelRig(t)
	m := r.hopNode(0x33)
	if res := r.optIn(true, gwObserver, withHop(m)); res.Status != telemetryStatusOK {
		t.Fatalf("opt-in %+v", res)
	}
	if hop, due, ok := r.pathState(); hop != m || due != 1 || ok != 0 {
		t.Fatalf("hop %q due %d ok %d, want %s 1 0", hop, due, ok, m)
	}
	r.tick(0)
	ptype, plain := r.hopTX(m)
	if ptype != gateway.PayloadPath || !bytes.HasPrefix(plain, pathTo(unhexT(t, m))) {
		t.Fatalf("first: type %d plaintext %x, want a PATH naming [%s] back", ptype, plain, m)
	}
	if _, due, ok := r.pathState(); due != 0 || ok != 0 {
		t.Fatalf("after the PATH: due %d ok %d", due, ok)
	}
	// The turn's request follows along the same hop, and the answer along it
	// shows the way works.
	r.tick(5 * time.Second)
	ptype, plain = r.hopTX(m)
	if ptype != gateway.PayloadReq || plain[4] != gateway.ReqTypeGetTelemetry {
		t.Fatalf("second: type %d plaintext %x, want the sensors", ptype, plain)
	}
	r.clock = r.clock.Add(3 * time.Second)
	r.tr.Observe(r.answerAlong(unhexT(t, m), binary.LittleEndian.Uint32(plain), lpp))
	if got := r.readings(); got["voltage/1"] != 4.12 {
		t.Fatalf("readings %v", got)
	}
	if _, due, ok := r.pathState(); due != 0 || ok != 1 {
		t.Fatalf("after the answer: due %d ok %d, want 0 1", due, ok)
	}
	// Nothing more is due within the interval.
	n := len(r.pub.calls())
	r.tick(time.Minute)
	if len(r.pub.calls()) != n {
		t.Fatal("sent again with nothing due")
	}
}

// Every kind of request goes along the hop: the daily ones and the clock,
// whose way back inside names the hop too.
func TestTelemetryAlongAHopEveryRequest(t *testing.T) {
	r := newTelRig(t)
	r.tr.dailyEvery = 24 * time.Hour
	m := r.hopNode(0x33)
	if res := r.optIn(true, gwObserver, withHop(m)); res.Status != telemetryStatusOK {
		t.Fatalf("opt-in %+v", res)
	}
	r.tick(0) // the PATH
	r.tick(5 * time.Second)
	_, plain := r.hopTX(m)
	r.tr.Observe(r.answerAlong(unhexT(t, m), binary.LittleEndian.Uint32(plain), lpp))
	seen := map[byte]bool{}
	for i := 0; i < 3; i++ {
		r.tick(30 * time.Second)
		ptype, plain := r.hopTX(m)
		tag := binary.LittleEndian.Uint32(plain)
		switch {
		case ptype == gateway.PayloadAnonReq:
			want := append([]byte{gateway.AnonReqTypeBasic, 0x41}, unhexT(t, m)...)
			if !bytes.Equal(plain[4:8], want) {
				t.Fatalf("clock request %x, want the way back [%s]", plain, m)
			}
			seen[reqKindClock] = true
			r.tr.Observe(r.answerAlong(nil, tag, clockBytes(uint32(r.clock.Unix()+rigClockAhead), 0)))
		case ptype == gateway.PayloadReq && plain[4] == gateway.ReqTypeGetOwnerInfo:
			seen[plain[4]] = true
			r.tr.Observe(r.answerAlong(nil, tag, []byte(ownerText)))
		case ptype == gateway.PayloadReq && plain[4] == gateway.ReqTypeGetNeighbours:
			seen[plain[4]] = true
			r.tr.Observe(r.answerAlong(nil, tag, neighbours(1, neighbourBytes(0xa1, 60, 40))))
		default:
			t.Fatalf("type %d %x", ptype, plain)
		}
	}
	if !seen[gateway.ReqTypeGetOwnerInfo] || !seen[gateway.ReqTypeGetNeighbours] || !seen[reqKindClock] {
		t.Fatalf("sent along the hop: %v", seen)
	}
}

// Changing the hop sends a PATH along the new one. Lost on the air, the
// target answers along the old way: a copy that names it makes the PATH
// due again.
func TestTelemetryAChangedHopSendsThePathAgain(t *testing.T) {
	r := newTelRig(t)
	m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
	r.optIn(true, gwObserver, withHop(m1))
	r.tick(0)
	r.tick(5 * time.Second)
	_, plain := r.hopTX(m1)
	r.tr.Observe(r.answerAlong(unhexT(t, m1), binary.LittleEndian.Uint32(plain), lpp))
	if res := r.optIn(true, gwObserver, withHop(m2)); res.Status != telemetryStatusOK {
		t.Fatalf("change %+v", res)
	}
	if hop, due, _ := r.pathState(); hop != m2 || due != 1 {
		t.Fatalf("after the change: hop %q due %d", hop, due)
	}
	r.tick(5 * time.Second)
	if ptype, plain := r.hopTX(m2); ptype != gateway.PayloadPath || !bytes.HasPrefix(plain, pathTo(unhexT(t, m2))) {
		t.Fatalf("type %d %x, want a PATH naming [%s]", ptype, plain, m2)
	}
	// That PATH is lost. The next turn goes along m2, and the target
	// answers along m1, the way it still keeps.
	r.tick(time.Hour)
	_, plain = r.hopTX(m2)
	r.tr.Observe(r.answerAlong(unhexT(t, m1), binary.LittleEndian.Uint32(plain), lpp))
	if _, due, ok := r.pathState(); due != 1 || ok != 0 {
		t.Fatalf("a copy along the old hop: due %d ok %d, want 1 0", due, ok)
	}
	r.tick(5 * time.Second)
	if ptype, plain := r.hopTX(m2); ptype != gateway.PayloadPath || !bytes.HasPrefix(plain, pathTo(unhexT(t, m2))) {
		t.Fatalf("type %d %x, want the PATH again", ptype, plain)
	}
}

// With no answer at all after the PATH, the next turn's silence makes it
// due again, once per unanswered turn, after the answer window.
func TestTelemetryAlongAHopNoAnswerSendsThePathAgain(t *testing.T) {
	r := newTelRig(t)
	m := r.hopNode(0x33)
	r.optIn(true, gwObserver, withHop(m))
	r.tick(0)               // PATH
	r.tick(5 * time.Second) // the turn, never answered
	n := len(r.pub.calls())
	r.tick(time.Minute)
	if len(r.pub.calls()) != n {
		t.Fatal("the PATH went again inside the answer window")
	}
	r.tick(gateway.TelemetryAnswerWindow)
	if ptype, _ := r.hopTX(m); len(r.pub.calls()) != n+1 || ptype != gateway.PayloadPath {
		t.Fatalf("published %d, type %d; want the PATH again", len(r.pub.calls())-n, ptype)
	}
	r.tick(time.Minute)
	if len(r.pub.calls()) != n+1 {
		t.Fatal("more than one PATH for one unanswered turn")
	}
	// An answer after a later turn, heard as the hop's copy, does not show
	// which way it came, but the turn was answered:
	// no PATH for it.
	r.tick(time.Hour)
	_, plain := r.hopTX(m)
	r.tr.Observe(r.answerAlong(nil, binary.LittleEndian.Uint32(plain), lpp)) // the hop's copy
	if _, due, ok := r.pathState(); due != 0 || ok != 0 {
		t.Fatalf("due %d ok %d, want 0 0", due, ok)
	}
	r.tick(gateway.TelemetryAnswerWindow)
	if ptype, _ := r.hopTX(m); ptype == gateway.PayloadPath {
		t.Fatal("a PATH after an answered turn")
	}
}

// A new row with no hop sends no PATH first, as before. When the target
// still keeps a hop for our key (another instance's opt-in, or an earlier
// one through a hop), its own copy names that hop and a PATH with no hops
// follows.
func TestTelemetryDirectRowHearsAnOldHop(t *testing.T) {
	r := newTelRig(t)
	m := r.hopNode(0x33)
	r.mustOptIn()
	if _, due, _ := r.pathState(); due != 0 {
		t.Fatalf("a direct row due a PATH: %d", due)
	}
	r.tick(0)
	_, ptype, _, plain := r.lastTX()
	if ptype != gateway.PayloadReq {
		t.Fatalf("first sent type %d, want the request", ptype)
	}
	r.clock = r.clock.Add(3 * time.Second)
	r.tr.Observe(r.answerAlong(unhexT(t, m), binary.LittleEndian.Uint32(plain), lpp))
	if _, due, _ := r.pathState(); due != 1 {
		t.Fatalf("a copy naming [%s] on a direct row: due %d", m, due)
	}
	r.tick(5 * time.Second)
	_, ptype, _, plain = r.lastTX()
	if ptype != gateway.PayloadPath || !bytes.Equal(plain[:2], []byte{0x40, 0xFF}) {
		t.Fatalf("type %d %x, want a PATH with no hops", ptype, plain)
	}
}

// Back from a hop to no hop: a PATH with no hops goes first.
func TestTelemetryFromAHopBackToDirect(t *testing.T) {
	r := newTelRig(t)
	m := r.hopNode(0x33)
	r.optIn(true, gwObserver, withHop(m))
	r.tick(0)
	if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK {
		t.Fatalf("back %+v", res)
	}
	if hop, due, _ := r.pathState(); hop != "" || due != 1 {
		t.Fatalf("hop %q due %d", hop, due)
	}
	r.tick(5 * time.Second)
	_, ptype, _, plain := r.lastTX()
	if ptype != gateway.PayloadPath || !bytes.Equal(plain[:2], []byte{0x40, 0xFF}) {
		t.Fatalf("type %d %x, want a PATH with no hops", ptype, plain)
	}
}

// The opt-in is refused (hop_invalid) unless the hop is one repeater
// MeshView knows by those 2 bytes, with 2-byte paths confirmed, not known to
// have forwarding off, and neither the target's nor the observer's prefix.
func TestTelemetryHopRefusals(t *testing.T) {
	r := newTelRig(t)
	good := r.hopNode(0x33)
	add := func(seed byte, role string, sup int) string {
		id, _ := gateway.IdentityFromSeed(seedOf(seed))
		pk := hex.EncodeToString(id.PubKey[:])
		r.exec(`INSERT INTO nodes (public_key, name, role, multibyte_sup) VALUES (?, 'x', ?, ?)`, pk, role, sup)
		return pk
	}
	notConfirmed := add(0x55, "repeater", 1)[:4]
	room := add(0x66, "room", 2)[:4]
	// Two repeaters alike in their first 2 bytes.
	twinA := add(0x77, "repeater", 2)
	r.exec(`INSERT INTO nodes (public_key, name, role, multibyte_sup) VALUES (?, 'twin', 'repeater', 2)`, twinA[:4]+"00"+twinA[6:])
	// A repeater whose clock answer said its forwarding is off.
	off := add(0x88, "repeater", 2)
	r.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at, forwarding_off) VALUES (?, ?, ?, 1, 1)`, off, gwAccount, gwObserver)
	// The target and a repeater keyed like the observer would pass but for
	// their prefix.
	r.exec(`UPDATE nodes SET multibyte_sup = 2 WHERE public_key = ?`, r.repHex)
	r.exec(`INSERT INTO nodes (public_key, name, role, multibyte_sup) VALUES (?, 'like the observer', 'repeater', 2)`,
		"b0b0"+r.repHex[4:])
	for name, hop := range map[string]string{
		"unknown":            "abcd",
		"not confirmed":      notConfirmed,
		"a room":             room,
		"two alike":          twinA[:4],
		"forwarding off":     off[:4],
		"the target's":       r.repHex[:4],
		"the observer's own": "b0b0",
	} {
		if res := r.optIn(true, gwObserver, withHop(hop)); res.Status != gateway.StatusRefused || res.Reason != reasonHopInvalid {
			t.Errorf("%s (%s): %+v, want refused %s", name, hop, res, reasonHopInvalid)
		}
	}
	if res := r.optIn(true, gwObserver, withHop(good)); res.Status != telemetryStatusOK {
		t.Fatalf("a good hop: %+v", res)
	}
	// Malformed hops never reach the checks.
	for _, hop := range []string{"AB12", "ab1", "ab123", "zz12"} {
		if res := r.optIn(true, gwObserver, withHop(hop)); res.Status != gateway.StatusRefused || res.Reason != reasonBadRequest {
			t.Errorf("hop %q: %+v, want bad_request", hop, res)
		}
	}
	if res := r.optIn(false, "", withHop(good)); res.Status != gateway.StatusRefused || res.Reason != reasonBadRequest {
		t.Errorf("a hop on turning off: %+v", res)
	}
}

// The hop is checked again before each send: one that stopped passing
// sends nothing, the try waits for its interval, and the reason is kept.
func TestTelemetryHopCheckedBeforeEachSend(t *testing.T) {
	r := newTelRig(t)
	m := r.hopNode(0x33)
	r.optIn(true, gwObserver, withHop(m))
	// Another repeater with the same first 2 bytes appears.
	id, _ := gateway.IdentityFromSeed(seedOf(0x33))
	pk := hex.EncodeToString(id.PubKey[:])
	r.exec(`INSERT INTO nodes (public_key, name, role, multibyte_sup) VALUES (?, 'twin', 'repeater', 2)`, pk[:4]+"ff"+pk[6:])
	logs := r.count(`SELECT COUNT(*) FROM gateway_log`)
	// The PATH due first, then the turn: each refused once, nothing sent
	// or logged.
	for i, d := range []time.Duration{0, 30 * time.Second} {
		r.tick(d)
		if len(r.pub.calls()) != 0 || r.count(`SELECT COUNT(*) FROM gateway_log`) != logs {
			t.Fatalf("tick %d: published %d with an ambiguous hop", i, len(r.pub.calls()))
		}
		if _, _, _, _, lastErr := r.node(); lastErr == nil || *lastErr != reasonHopInvalid {
			t.Fatalf("tick %d: error %v", i, lastErr)
		}
		r.exec(`UPDATE gateway_telemetry_nodes SET last_error = NULL WHERE pubkey = ?`, r.repHex)
	}
	// Not tried again on every tick.
	r.tick(30 * time.Second)
	r.tick(30 * time.Second)
	if _, _, _, _, lastErr := r.node(); lastErr != nil {
		t.Fatalf("checked again within the interval: %v", *lastErr)
	}
}

// A new PATH starts over: an answer along the old hop does not count for
// the new one, so when the PATH along the new hop is lost and nothing
// answers, the PATH goes again.
func TestTelemetryAChangedHopUnansweredSendsThePathAgain(t *testing.T) {
	r := newTelRig(t)
	m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
	r.optIn(true, gwObserver, withHop(m1))
	r.tick(0)
	r.tick(5 * time.Second)
	_, plain := r.hopTX(m1)
	r.tr.Observe(r.answerAlong(unhexT(t, m1), binary.LittleEndian.Uint32(plain), lpp))
	if _, _, ok := r.pathState(); ok != 1 {
		t.Fatalf("ok %d after an answer along [%s]", ok, m1)
	}
	r.optIn(true, gwObserver, withHop(m2))
	r.tick(5 * time.Second)
	if ptype, _ := r.hopTX(m2); ptype != gateway.PayloadPath {
		t.Fatalf("type %d, want the PATH along [%s]", ptype, m2)
	}
	if _, _, ok := r.pathState(); ok != 0 {
		t.Fatalf("ok %d right after a new PATH", ok)
	}
	r.tick(time.Hour) // lost PATH; this turn goes unanswered
	n := len(r.pub.calls())
	r.tick(gateway.TelemetryAnswerWindow)
	if ptype, _ := r.hopTX(m2); len(r.pub.calls()) != n+1 || ptype != gateway.PayloadPath {
		t.Fatalf("published %d, type %d; want the PATH again", len(r.pub.calls())-n, ptype)
	}
}

// An answer to a request sent before the last PATH says nothing of the way
// that PATH named: along the old hop it does not make another PATH due, and
// with no hops left it does not show the new way working.
func TestTelemetryAnAnswerFromBeforeThePathCountsForNothing(t *testing.T) {
	for _, old := range []bool{true, false} {
		r := newTelRig(t)
		m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
		r.optIn(true, gwObserver, withHop(m1))
		r.tick(0)
		r.tick(5 * time.Second)
		_, plain := r.hopTX(m1)
		tag := binary.LittleEndian.Uint32(plain)
		r.optIn(true, gwObserver, withHop(m2))
		r.tick(5 * time.Second)
		if ptype, _ := r.hopTX(m2); ptype != gateway.PayloadPath {
			t.Fatalf("type %d, want the PATH along [%s]", ptype, m2)
		}
		r.clock = r.clock.Add(3 * time.Second)
		var path []byte
		if old {
			path = unhexT(t, m1)
		}
		r.tr.Observe(r.answerAlong(path, tag, lpp))
		if got := r.readings(); got["voltage/1"] != 4.12 {
			t.Fatalf("old %v: the answer was not recorded: %v", old, got)
		}
		if _, due, ok := r.pathState(); due != 0 || ok != 0 {
			t.Fatalf("old %v: due %d ok %d, want 0 0", old, due, ok)
		}
	}
}

// silenceSendsThePath ticks past a turn that gets no answer at all and
// fails unless the PATH along [hop] goes again.
func (r *telRig) silenceSendsThePath(hop string) {
	r.t.Helper()
	r.tick(time.Hour) // a turn, never answered
	n := len(r.pub.calls())
	r.tick(gateway.TelemetryAnswerWindow)
	if ptype, plain := r.hopTX(hop); len(r.pub.calls()) != n+1 || ptype != gateway.PayloadPath || !bytes.HasPrefix(plain, pathTo(unhexT(r.t, hop))) {
		r.t.Fatalf("published %d, type %d; want the PATH along [%s] again", len(r.pub.calls())-n, ptype, hop)
	}
}

// Case (a): the PATH along the hop is lost, and the
// target, still keeping "no hops", answers directly. That copy has no hops
// left, as the hop's would: it shows nothing, so the first turn with no
// answer sends the PATH again.
func TestTelemetryAHopRowAnsweredWithNoHopsLeft(t *testing.T) {
	r := newTelRig(t)
	m := r.hopNode(0x33)
	r.optIn(true, gwObserver, withHop(m))
	r.tick(0)               // the PATH, lost
	r.tick(5 * time.Second) // the turn
	_, plain := r.hopTX(m)
	r.tr.Observe(r.answerAlong(nil, binary.LittleEndian.Uint32(plain), lpp)) // the target itself
	if got := r.readings(); got["voltage/1"] != 4.12 {
		t.Fatalf("the answer was not recorded: %v", got)
	}
	if _, due, ok := r.pathState(); due != 0 || ok != 0 {
		t.Fatalf("due %d ok %d, want 0 0", due, ok)
	}
	r.silenceSendsThePath(m)
	// The next turn's answer, the target's own copy naming the hop, shows
	// the way: silence then sends no PATH, only the back-off counts it.
	r.tick(time.Hour)
	ptype, plain := r.hopTX(m)
	if ptype != gateway.PayloadReq {
		t.Fatalf("type %d, want the turn's request", ptype)
	}
	r.tr.Observe(r.answerAlong(unhexT(t, m), binary.LittleEndian.Uint32(plain), lpp))
	if _, _, ok := r.pathState(); ok != 1 {
		t.Fatalf("ok %d after a copy naming [%s]", ok, m)
	}
	// Then the hop's copy, heard first, leaves it as it is.
	r.tick(time.Hour)
	_, plain = r.hopTX(m)
	r.tr.Observe(r.answerAlong(nil, binary.LittleEndian.Uint32(plain), lpp))
	if _, _, ok := r.pathState(); ok != 1 {
		t.Fatalf("ok %d after the hop's copy", ok)
	}
	r.tick(time.Hour)
	n := len(r.pub.calls())
	r.tick(gateway.TelemetryAnswerWindow)
	if ptype, _ := r.hopTX(m); len(r.pub.calls()) != n || ptype == gateway.PayloadPath {
		t.Fatalf("published %d, type %d; want nothing once the way was shown", len(r.pub.calls())-n, ptype)
	}
}

// Case (b): after a change from m1 to m2 the PATH
// along m2 is lost, and the answers come as m1's copies sent on. They show
// nothing of m2, so when m1 stops answering, the PATH along m2 goes again.
func TestTelemetryAChangedHopAnsweredThroughTheOldOne(t *testing.T) {
	r := newTelRig(t)
	m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
	r.optIn(true, gwObserver, withHop(m1))
	r.tick(0)
	r.tick(5 * time.Second)
	_, plain := r.hopTX(m1)
	r.tr.Observe(r.answerAlong(unhexT(t, m1), binary.LittleEndian.Uint32(plain), lpp))
	r.optIn(true, gwObserver, withHop(m2))
	r.tick(5 * time.Second) // the PATH along m2, lost
	for i := 0; i < 2; i++ {
		r.tick(time.Hour)
		_, plain = r.hopTX(m2)
		r.tr.Observe(r.answerAlong(nil, binary.LittleEndian.Uint32(plain), lpp)) // m1's copy
		if _, due, ok := r.pathState(); due != 0 || ok != 0 {
			t.Fatalf("turn %d: due %d ok %d, want 0 0", i, due, ok)
		}
	}
	r.silenceSendsThePath(m2)
}

// On a row with no hop a copy with no hops left is the target's own: it
// shows the way working.
func TestTelemetryDirectRowAnsweredWithNoHopsLeft(t *testing.T) {
	r := newTelRig(t)
	r.optIn(true, gwObserver)
	r.tick(0)
	_, _, _, plain := r.lastTX()
	r.tr.Observe(r.answerAlong(nil, binary.LittleEndian.Uint32(plain), lpp))
	if _, due, ok := r.pathState(); due != 0 || ok != 1 {
		t.Fatalf("due %d ok %d, want 0 1", due, ok)
	}
}
