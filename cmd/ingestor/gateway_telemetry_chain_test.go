package main

import (
	"bytes"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/gateway"
)

// Background telemetry along a chain: the owner names up to
// gateway.maxHops repeaters in between, in order from the observer. Every
// packet goes DIRECT along the chain, and the PATH names the chain reversed:
// the way the target answers, through the repeater nearest to it first.
// Each hop is checked as one hop is, before each send too.

// chainTX is the last published command, which must go DIRECT along the
// chain (hops run together, 2-byte hashes) to the repeater from our key:
// its type and the repeater's plaintext.
func (r *telRig) chainTX(chain string) (ptype int, plain []byte) {
	r.t.Helper()
	raw := r.lastRaw()
	hops := unhexT(r.t, chain)
	at := 2 + len(hops)
	if raw[0]&0x03 != gateway.RouteDirect || raw[1] != 0x40|byte(len(hops)/2) || !bytes.Equal(raw[2:at], hops) || raw[at] != r.rep.PubKey[0] {
		r.t.Fatalf("not DIRECT along [%s] to the repeater: %x", chain, raw[:at+1])
	}
	ptype = int(raw[0]>>2) & 0x0F
	sealedAt := at + 2
	if ptype == gateway.PayloadAnonReq {
		sealedAt = at + 1 + 32
		if !bytes.Equal(raw[at+1:sealedAt], r.me.PubKey[:]) {
			r.t.Fatalf("an ANON_REQ not from our key: %x", raw[:sealedAt])
		}
	} else if raw[at+1] != r.me.PubKey[0] {
		r.t.Fatalf("not from our key: %x", raw[:at+2])
	}
	plain, _ = gateway.MACThenDecrypt(r.secret, raw[sealedAt:])
	if plain == nil {
		r.t.Fatal("the repeater cannot open it")
	}
	return ptype, plain
}

// chainRig is a rig whose instance takes routes of up to max hops, with two
// repeaters in between MeshView knows.
func chainRig(t *testing.T, max int) (r *telRig, m1, m2 string) {
	t.Helper()
	r = newTelRig(t)
	r.runner.limits.MaxHops = max
	return r, r.hopNode(0x33), r.hopNode(0x44)
}

func TestTelemetryAlongAChain(t *testing.T) {
	r, m1, m2 := chainRig(t, 2)
	chain := m1 + m2
	if res := r.optIn(true, gwObserver, withHop(chain)); res.Status != telemetryStatusOK {
		t.Fatalf("opt-in along [%s]: %+v", chain, res)
	}
	if hop, due, ok := r.pathState(); hop != chain || due != 1 || ok != 0 {
		t.Fatalf("hop %q due %d ok %d, want %s 1 0", hop, due, ok, chain)
	}
	r.tick(0)
	ptype, plain := r.chainTX(chain)
	if ptype != gateway.PayloadPath || !bytes.HasPrefix(plain, pathTo(unhexT(t, m2+m1))) {
		t.Fatalf("first: type %d plaintext %x, want a PATH naming [%s %s] back", ptype, plain, m2, m1)
	}
	r.tick(5 * time.Second)
	ptype, plain = r.chainTX(chain)
	if ptype != gateway.PayloadReq || plain[4] != gateway.ReqTypeGetTelemetry {
		t.Fatalf("second: type %d plaintext %x, want the sensors", ptype, plain)
	}
	// The target's own copy carries the whole way back: it shows the way.
	r.tr.Observe(r.answerAlong(unhexT(t, m2+m1), binary.LittleEndian.Uint32(plain), lpp))
	if got := r.readings(); got["voltage/1"] != 4.12 {
		t.Fatalf("readings %v", got)
	}
	if _, due, ok := r.pathState(); due != 0 || ok != 1 {
		t.Fatalf("after the target's own copy: due %d ok %d, want 0 1", due, ok)
	}
}

// Every kind of request goes along the chain: the daily ones and the
// clock, whose reply path inside is the chain reversed, as the PATH's is.
func TestTelemetryAlongAChainEveryRequest(t *testing.T) {
	r, m1, m2 := chainRig(t, 2)
	chain, back := m1+m2, m2+m1
	r.tr.dailyEvery = 24 * time.Hour
	r.optIn(true, gwObserver, withHop(chain))
	r.tick(0) // the PATH
	r.tick(5 * time.Second)
	_, plain := r.chainTX(chain)
	r.tr.Observe(r.answerAlong(unhexT(t, back), binary.LittleEndian.Uint32(plain), lpp))
	seen := map[byte]bool{}
	for i := 0; i < 3; i++ {
		r.tick(30 * time.Second)
		ptype, plain := r.chainTX(chain)
		tag := binary.LittleEndian.Uint32(plain)
		switch {
		case ptype == gateway.PayloadAnonReq:
			want := append([]byte{gateway.AnonReqTypeBasic, 0x42}, unhexT(t, back)...)
			if !bytes.Equal(plain[4:4+len(want)], want) {
				t.Fatalf("clock request %x, want the way back [%s]", plain, back)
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
		t.Fatalf("sent along the chain: %v", seen)
	}
}

// The copies sent on by the repeaters in between carry a tail of the way
// back: [m1] from m2, none from m1. They show nothing of the target's way,
// and are no sign of another one either: they leave the PATH as it is. A
// copy with anything else makes the PATH due.
func TestTelemetryAChainsCopiesSentOn(t *testing.T) {
	r, m1, m2 := chainRig(t, 2)
	chain := m1 + m2
	r.optIn(true, gwObserver, withHop(chain))
	r.tick(0)               // the PATH
	r.tick(5 * time.Second) // the turn
	turn := func(path string) (due, ok int) {
		t.Helper()
		_, plain := r.chainTX(chain)
		r.tr.Observe(r.answerAlong(unhexT(t, path), binary.LittleEndian.Uint32(plain), lpp))
		_, due, ok = r.pathState()
		return due, ok
	}
	if due, ok := turn(m1); due != 0 || ok != 0 {
		t.Fatalf("m2's copy [%s]: due %d ok %d, want 0 0", m1, due, ok)
	}
	if got := r.readings(); got["voltage/1"] != 4.12 {
		t.Fatalf("m2's copy was not recorded: %v", got)
	}
	r.tick(time.Hour)
	if due, ok := turn(""); due != 0 || ok != 0 {
		t.Fatalf("m1's copy: due %d ok %d, want 0 0", due, ok)
	}
	r.tick(time.Hour)
	if due, ok := turn(m2 + m1); due != 0 || ok != 1 {
		t.Fatalf("the target's own copy: due %d ok %d, want 0 1", due, ok)
	}
	// Then m2's copy again leaves the way shown.
	r.tick(time.Hour)
	if due, ok := turn(m1); due != 0 || ok != 1 {
		t.Fatalf("m2's copy after the way was shown: due %d ok %d, want 0 1", due, ok)
	}
	// The chain in the order there, m2 alone, or a stranger: another way.
	for _, other := range []string{m1 + m2, m2, "abcd" + m1} {
		r.tick(time.Hour)
		if ptype, _ := r.chainTX(chain); ptype == gateway.PayloadPath {
			r.tick(5 * time.Second) // the PATH the last one made due
		}
		if due, ok := turn(other); due != 1 || ok != 0 {
			t.Fatalf("a copy along [%s]: due %d ok %d, want 1 0", other, due, ok)
		}
	}
}

// A copy with 1-byte hashes names no 2-byte hop: on a chain it is another
// way, as on one hop.
func TestTelemetryAChainAnsweredWithOneByteHashes(t *testing.T) {
	r, m1, m2 := chainRig(t, 2)
	chain := m1 + m2
	r.optIn(true, gwObserver, withHop(chain))
	r.tick(0)
	r.tick(5 * time.Second)
	_, plain := r.chainTX(chain)
	sealed, err := gateway.EncryptThenMAC(r.secret, append(binary.LittleEndian.AppendUint32(nil, binary.LittleEndian.Uint32(plain)), lpp...))
	if err != nil {
		t.Fatal(err)
	}
	// One 1-byte hop: m1's last byte, which read as hex would end the way
	// back [m2 m1] like a tail of it.
	head := []byte{gateway.PayloadResponse<<2 | gateway.RouteDirect, 0x01, unhexT(t, m1)[1]}
	r.tr.Observe(hex.EncodeToString(append(append(head, r.me.PubKey[0], r.rep.PubKey[0]), sealed...)))
	if _, due, ok := r.pathState(); due != 1 || ok != 0 {
		t.Fatalf("due %d ok %d, want 1 0", due, ok)
	}
}

func TestTelemetryChainRefusals(t *testing.T) {
	r, m1, m2 := chainRig(t, 3)
	r.exec(`UPDATE nodes SET multibyte_sup = 2 WHERE public_key = ?`, r.repHex)
	for name, chain := range map[string]string{
		"a hop twice":                m1 + m1,
		"a hop twice, apart":         m1 + m2 + m1,
		"an unknown second":          m1 + "abcd",
		"the target's prefix second": m1 + r.repHex[:4],
		"the observer's last":        m1 + m2 + "b0b0",
		"over gateway.maxHops":       m1 + m2 + r.hopNode(0x99) + "abcd",
	} {
		if res := r.optIn(true, gwObserver, withHop(chain)); res.Status != gateway.StatusRefused || res.Reason != reasonHopInvalid {
			t.Errorf("%s (%s): %+v, want refused %s", name, chain, res, reasonHopInvalid)
		}
	}
	if res := r.optIn(true, gwObserver, withHop(m2+m1)); res.Status != telemetryStatusOK {
		t.Fatalf("a good chain: %+v", res)
	}
	// Five hops are no route at all.
	if res := r.optIn(true, gwObserver, withHop(m1+m2+"0102030405060708")); res.Status != gateway.StatusRefused || res.Reason != reasonBadRequest {
		t.Errorf("five hops: %+v, want %s", res, reasonBadRequest)
	}
}

// gateway.maxHops bounds every route: two hops on a one-hop instance, and
// one hop on an instance that takes only direct routes, are refused.
func TestTelemetryMaxHopsAtOptIn(t *testing.T) {
	r, m1, m2 := chainRig(t, 1)
	if res := r.optIn(true, gwObserver, withHop(m1+m2)); res.Status != gateway.StatusRefused || res.Reason != reasonHopInvalid {
		t.Errorf("two hops at maxHops 1: %+v", res)
	}
	if res := r.optIn(true, gwObserver, withHop(m1)); res.Status != telemetryStatusOK {
		t.Errorf("one hop at maxHops 1: %+v", res)
	}
	r.runner.limits.MaxHops = 0
	if res := r.optIn(true, gwObserver, withHop(m2)); res.Status != gateway.StatusRefused || res.Reason != reasonHopInvalid {
		t.Errorf("one hop at maxHops 0: %+v", res)
	}
	if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK {
		t.Errorf("direct at maxHops 0: %+v", res)
	}
}

// gateway.maxHops lowered under a stored route: the row
// sends nothing and keeps hop_invalid, the same for a PATH and a turn, until
// the limit allows the route again.
func TestTelemetryMaxHopsLoweredUnderAStoredRoute(t *testing.T) {
	r, m1, m2 := chainRig(t, 2)
	chain := m1 + m2
	r.optIn(true, gwObserver, withHop(chain))
	r.runner.limits.MaxHops = 1
	logs := r.count(`SELECT COUNT(*) FROM gateway_log`)
	r.tick(0)
	if len(r.pub.calls()) != 0 || r.count(`SELECT COUNT(*) FROM gateway_log`) != logs {
		t.Fatalf("published %d along a chain over the limit", len(r.pub.calls()))
	}
	if _, _, _, _, lastErr := r.node(); lastErr == nil || *lastErr != reasonHopInvalid {
		t.Fatalf("error %v, want %s", lastErr, reasonHopInvalid)
	}
	// Raised again, the route sends. The refused PATH waits for the next
	// sign, as any refused PATH does: the turn goes along the chain, and
	// unanswered for the answer window it brings the PATH.
	r.runner.limits.MaxHops = 2
	r.tick(time.Hour)
	if ptype, _ := r.chainTX(chain); ptype != gateway.PayloadReq {
		t.Fatalf("type %d, want the turn's request", ptype)
	}
	r.tick(gateway.TelemetryAnswerWindow)
	if ptype, plain := r.chainTX(chain); ptype != gateway.PayloadPath || !bytes.HasPrefix(plain, pathTo(unhexT(t, m2+m1))) {
		t.Fatalf("type %d %x, want the PATH naming [%s %s] back", ptype, plain, m2, m1)
	}
	// One hop at maxHops 0, the same.
	r2 := newTelRig(t)
	m := r2.hopNode(0x33)
	r2.optIn(true, gwObserver, withHop(m))
	r2.runner.limits.MaxHops = 0
	r2.tick(0)
	if len(r2.pub.calls()) != 0 {
		t.Fatal("published along one hop at maxHops 0")
	}
	if _, _, _, _, lastErr := r2.node(); lastErr == nil || *lastErr != reasonHopInvalid {
		t.Fatalf("one hop at maxHops 0: error %v", lastErr)
	}
}

// A hop the identity rule hides (the node blacklist, observerBlacklist, or
// a name under hiddenNamePrefixes, the server's own rule) is refused as an
// unknown one is: at the opt-in, and before each send once it is hidden
// later.
func TestTelemetryHiddenHop(t *testing.T) {
	r, m1, m2 := chainRig(t, 2)
	keyOf := func(prefix string) string {
		t.Helper()
		var k string
		if err := r.store.db.QueryRow(`SELECT public_key FROM nodes WHERE public_key >= ? AND public_key < ?`, prefix, prefix+"g").Scan(&k); err != nil {
			t.Fatal(err)
		}
		return k
	}
	k1, k2 := keyOf(m1), keyOf(m2)
	r.exec(`UPDATE nodes SET name = 'secret relay' WHERE public_key = ?`, k2)
	// m1 is an observer too, under a name of its own.
	r.exec(`INSERT INTO observers (id, name) VALUES (?, 'lookout')`, strings.ToUpper(k1))
	for name, vis := range map[string]ownertrend.Visibility{
		"a blacklisted node":     ownertrend.NewVisibility([]string{k1}, nil, nil),
		"a blacklisted observer": ownertrend.NewVisibility(nil, []string{k1}, nil),
		"a hidden name":          ownertrend.NewVisibility(nil, nil, []string{"secret"}),
		"a hidden observer name": ownertrend.NewVisibility(nil, nil, []string{"lookout"}),
	} {
		r.runner.hidden = vis.Hidden
		if res := r.optIn(true, gwObserver, withHop(m1+m2)); res.Status != gateway.StatusRefused || res.Reason != reasonHopInvalid {
			t.Errorf("%s: %+v, want refused %s", name, res, reasonHopInvalid)
		}
	}
	// Hidden after the opt-in: nothing more is sent.
	r.runner.hidden = nil
	if res := r.optIn(true, gwObserver, withHop(m1+m2)); res.Status != telemetryStatusOK {
		t.Fatalf("nothing hidden: %+v", res)
	}
	r.runner.hidden = ownertrend.NewVisibility(nil, nil, []string{"secret"}).Hidden
	r.tick(0)
	if len(r.pub.calls()) != 0 {
		t.Fatal("published through a hop hidden since")
	}
	if _, _, _, _, lastErr := r.node(); lastErr == nil || *lastErr != reasonHopInvalid {
		t.Fatalf("error %v, want %s", lastErr, reasonHopInvalid)
	}
}

// A hop that came back without a name is hidden by the name it had before,
// while it has none now, as the server's identity rule reads it (the
// inactive name): refused at the opt-in and before a send. A current name
// supersedes it.
func TestTelemetryHiddenHopInactiveName(t *testing.T) {
	r, m1, m2 := chainRig(t, 2)
	var k1 string
	if err := r.store.db.QueryRow(`SELECT public_key FROM nodes WHERE public_key >= ? AND public_key < ?`, m1, m1+"g").Scan(&k1); err != nil {
		t.Fatal(err)
	}
	r.exec(`UPDATE nodes SET name = '' WHERE public_key = ?`, k1)
	r.exec(`INSERT INTO inactive_nodes (public_key, name, role) VALUES (?, 'secret relay', 'repeater')`, k1)
	r.runner.hidden = ownertrend.NewVisibility(nil, nil, []string{"secret"}).Hidden
	if res := r.optIn(true, gwObserver, withHop(m1+m2)); res.Status != gateway.StatusRefused || res.Reason != reasonHopInvalid {
		t.Fatalf("hidden by its inactive name: %+v, want refused %s", res, reasonHopInvalid)
	}
	r.exec(`UPDATE nodes SET name = 'plain' WHERE public_key = ?`, k1)
	if res := r.optIn(true, gwObserver, withHop(m1+m2)); res.Status != telemetryStatusOK {
		t.Fatalf("a current name: %+v", res)
	}
	// Nameless again after the opt-in: nothing more is sent.
	r.exec(`UPDATE nodes SET name = '' WHERE public_key = ?`, k1)
	r.tick(0)
	if len(r.pub.calls()) != 0 {
		t.Fatal("published through a hop hidden by its inactive name")
	}
	if _, _, _, _, lastErr := r.node(); lastErr == nil || *lastErr != reasonHopInvalid {
		t.Fatalf("error %v, want %s", lastErr, reasonHopInvalid)
	}
}

type ownRoute struct{ observer, hops sql.NullString }

func (r *telRig) ownRoute() ownRoute {
	r.t.Helper()
	var o ownRoute
	if err := r.store.db.QueryRow(`SELECT own_observer, own_hops FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&o.observer, &o.hops); err != nil {
		r.t.Fatal(err)
	}
	return o
}

func own(q *gateway.TelemetryRequest) { q.Own = true }

// The owner's own route is kept apart: an
// automatic switch leaves it, so the node page can offer it back after any
// number of switches; the owner's next pick replaces it, and a pick of a
// route that is not their own clears it.
func TestTelemetryOwnRouteKeptAcrossSwitches(t *testing.T) {
	r, m1, m2 := chainRig(t, 2)
	chain := m1 + m2
	if res := r.optIn(true, gwObserver, withHop(chain), own, switchAutoOn(true)); res.Status != telemetryStatusOK {
		t.Fatalf("on along the own route: %+v", res)
	}
	if o := r.ownRoute(); o.observer.String != gwObserver || o.hops.String != chain {
		t.Fatalf("own route %+v, want %s along %s", o, gwObserver, chain)
	}
	r.pickedADayAgo()
	r.unanswered(3)
	if res := r.optIn(true, gwObserver, switchTo(m1, gwObserver, chain)); res.Status != telemetryStatusOK {
		t.Fatalf("the switch from the own route: %+v", res)
	}
	if s := r.switchState(); s.hop != m1 || s.fromHop.String != chain || s.pathDue != 1 {
		t.Fatalf("after the switch: %+v", s)
	}
	// A second switch a day later: the route switched from is the first
	// switch's, the own route is still there.
	r.clock = r.clock.Add(25 * time.Hour)
	r.observerOn(r.clock)
	r.unanswered(3)
	if res := r.optIn(true, gwObserver, switchTo("", gwObserver, m1)); res.Status != telemetryStatusOK {
		t.Fatalf("the second switch: %+v", res)
	}
	if s := r.switchState(); s.hop != "" || s.fromHop.String != m1 {
		t.Fatalf("after the second switch: %+v", s)
	}
	if o := r.ownRoute(); o.observer.String != gwObserver || o.hops.String != chain {
		t.Fatalf("own route after two switches %+v", o)
	}
	// Go back: an own pick of it again, as the page sends it.
	if res := r.optIn(true, gwObserver, withHop(chain), own, switchAutoOn(true)); res.Status != telemetryStatusOK {
		t.Fatalf("go back: %+v", res)
	}
	if s := r.switchState(); s.hop != chain || s.fromObserver.Valid || s.pathDue != 1 {
		t.Fatalf("after going back: %+v", s)
	}
	// An own route straight from an observer has no hops.
	if res := r.optIn(true, gwObserver, own); res.Status != telemetryStatusOK {
		t.Fatalf("own, direct: %+v", res)
	}
	if o := r.ownRoute(); o.observer.String != gwObserver || o.hops.Valid {
		t.Fatalf("own route direct %+v, want no hops", o)
	}
	// A route the page offered is not the owner's own: it clears it.
	if res := r.optIn(true, gwObserver, withHop(m1)); res.Status != telemetryStatusOK {
		t.Fatalf("an offered route: %+v", res)
	}
	if o := r.ownRoute(); o.observer.Valid || o.hops.Valid {
		t.Fatalf("own route after an offered pick %+v, want none", o)
	}
}
