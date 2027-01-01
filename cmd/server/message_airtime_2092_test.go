package main

import (
	"fmt"
	"testing"
)

// #2092: "airtime at least" counts only what flood copies show. One content
// hash can be heard by flood and by direct (the ingestor groups copies by
// content): a flood path lists the repeaters that sent the message on, a
// direct path the hops still to go. Each copy is classified on its own by
// the rule of Heard By (txRoute.observationRouteType): its own frame header
// wins; without one, a transmission seen both ways is unknown, which is no
// evidence of a forward; else the transmission's route type. Only FLOOD and
// TRANSPORT_FLOOD copies add their path; without one there is no figure.
// The message list and the live reception agree for the same copies, in
// either arrival order, whether the tally is built at once or step by step.

// m92Copy is one reception: observer rowid, path_json and its own frame
// ("" stores no frame: raw_hex NULL).
type m92Copy struct {
	observer int
	path     string
	raw      string
}

// m92Route is the route type in a frame's header.
func m92Route(raw string) int {
	rt, ok := routeTypeOfFrame(raw)
	if !ok {
		panic("frame without header: " + raw)
	}
	return rt
}

func routeTypeOfFrame(raw string) (int, bool) {
	w := wireRouteFromRawHex(raw)
	return int(w) - 1, w != 0
}

// m92DB is maDB with the two columns a current database has: the
// transmission's route_mask and every observation's raw_hex. The stored
// transmission is the first copy (txRaw, as the ingestor stores it).
func m92DB(t testing.TB, txRaw string, mask interface{}) (*DB, int64) {
	t.Helper()
	db, id := maDB(t, txRaw, m92Route(txRaw))
	mustNoErr(t, execErr(db.conn, `ALTER TABLE transmissions ADD COLUMN route_mask INTEGER`))
	db.hasRouteMaskFlag.forceTrue()
	db.hasObsRawHexFlag.forceTrue()
	mustNoErr(t, execErr(db.conn, `UPDATE transmissions SET route_mask = ? WHERE id = ?`, mask, id))
	return db, id
}

func m92Obs(t testing.TB, db *DB, tx int64, c m92Copy, sec int) {
	t.Helper()
	var raw interface{}
	if c.raw != "" {
		raw = c.raw
	}
	mustNoErr(t, execErr(db.conn, `INSERT INTO observations (transmission_id, observer_idx, snr, path_json, timestamp, raw_hex) VALUES (?, ?, 5, ?, strftime('%s','now') + ?, ?)`,
		tx, c.observer, c.path, sec, raw))
}

// m92Mask is the route mask of the copies' own frames.
func m92Mask(copies ...m92Copy) int {
	m := 0
	for _, c := range copies {
		m |= 1 << m92Route(c.raw)
	}
	return m
}

// m92Figure is a message's figure from the list: ok false when it has none.
type m92Figure struct {
	count, frame int
	ok           bool
}

func (f m92Figure) String() string {
	if !f.ok {
		return "no figure"
	}
	return fmt.Sprintf("%d hashes, %d bytes", f.count, f.frame)
}

func m92Rest(t *testing.T, db *DB, known relayHashKnown) m92Figure {
	t.Helper()
	m := maMessage(t, db, known)
	c, cok := m["relayHashCount"].(int)
	f, fok := m["minFrameBytes"].(int)
	if cok != fok {
		t.Fatalf("relayHashCount %v and minFrameBytes %v: one without the other", m["relayHashCount"], m["minFrameBytes"])
	}
	return m92Figure{c, f, cok}
}

func m92Live(t *testing.T, b map[string]interface{}) m92Figure {
	t.Helper()
	pkt := b["packet"].(map[string]interface{})
	_, has := pkt["relay_hash_count"]
	if !has {
		if _, f := pkt["min_frame_bytes"]; f {
			t.Fatal("min_frame_bytes without relay_hash_count")
		}
		return m92Figure{}
	}
	c, f := maBroadcastInts(t, b)
	return m92Figure{c.(int), f.(int), true}
}

var (
	// The issue's copies: a flood copy that went through AA, a direct copy
	// with BB and CC still to go. Both frames are 100 bytes without a path.
	m92Flood  = m92Copy{1, `["AA"]`, maFrame(1, 1, 1, 101)}
	m92Direct = m92Copy{2, `["BB","CC"]`, maFrame(2, 1, 2, 102)}
	m92Want   = m92Figure{1, 100, true}
)

// m92Orders runs f on both arrival orders of copies a and b.
func m92Orders(t *testing.T, a, b m92Copy, f func(t *testing.T, copies []m92Copy)) {
	t.Run("flood first", func(t *testing.T) { f(t, []m92Copy{a, b}) })
	t.Run("direct first", func(t *testing.T) { f(t, []m92Copy{b, a}) })
}

// m92AllWays checks the message list, the live receptions built at once
// (one poll with every copy), the store loaded at start and then asked, and
// the live receptions one at a time: every way gives want for the same
// copies, stored in that order.
func m92AllWays(t *testing.T, copies []m92Copy, mask interface{}, known func(*PacketStore) relayHashKnown, want m92Figure) {
	t.Helper()
	build := func() (*DB, int64) {
		db, id := m92DB(t, copies[0].raw, mask)
		for i, c := range copies {
			m92Obs(t, db, id, c, i)
		}
		return db, id
	}

	db, _ := build()
	if got := m92Rest(t, db, known(nil)); got != want {
		t.Errorf("message list: %v, want %v", got, want)
	}

	db, _ = build()
	store := NewPacketStore(db, nil)
	bs, _ := store.IngestNewFromDB(0, 10)
	if len(bs) == 0 {
		t.Fatal("one poll: no broadcast")
	}
	for i, b := range bs {
		if got := m92Live(t, b); got != want {
			t.Errorf("one poll, broadcast %d: %v, want %v", i, got, want)
		}
	}

	db, id := build()
	store = NewPacketStore(db, nil)
	mustNoErr(t, store.Load())
	_, pm := store.getCachedNodesAndPM()
	store.mu.Lock()
	tx := store.byTxID[int(id)]
	f, ok := store.liveRelayFields(tx, nil, pm)
	store.mu.Unlock()
	if got := (m92Figure{f.hashCount, f.frameBytes, ok}); got != want {
		t.Errorf("loaded at start: %v, want %v", got, want)
	}
}

// m92Stepwise stores the copies one at a time, each with the mask its
// transmission has after it, and returns every reception's figure.
func m92Stepwise(t *testing.T, copies []m92Copy, masks []interface{}) []m92Figure {
	t.Helper()
	db, id := m92DB(t, copies[0].raw, masks[0])
	m92Obs(t, db, id, copies[0], 0)
	store := NewPacketStore(db, nil)
	bs, _ := store.IngestNewFromDB(0, 10)
	if len(bs) != 1 {
		t.Fatalf("first reception: %d broadcasts, want 1", len(bs))
	}
	out := []m92Figure{m92Live(t, bs[0])}
	for i := 1; i < len(copies); i++ {
		mustNoErr(t, execErr(db.conn, `UPDATE transmissions SET route_mask = ? WHERE id = ?`, masks[i], id))
		var last int64
		mustNoErr(t, db.conn.QueryRow(`SELECT COALESCE(MAX(id), 0) FROM observations`).Scan(&last))
		m92Obs(t, db, id, copies[i], i)
		bs, _ := store.IngestNewObservations(int(last), 10)
		if len(bs) != 1 {
			t.Fatalf("reception %d: %d broadcasts, want 1", i+1, len(bs))
		}
		out = append(out, m92Live(t, bs[0]))
	}
	return out
}

func m92KnownAll(s *PacketStore) relayHashKnown {
	if s != nil {
		_, pm := s.getCachedNodesAndPM()
		return visibleRelayHashes(pm, nil)
	}
	return maKnown()
}

// The issue: a flood copy through AA and a direct copy with BB and CC still
// to go count AA only, in either order and every way.
func TestMessageAirtime2092_MixedCountsFloodCopiesOnly(t *testing.T) {
	m92Orders(t, m92Flood, m92Direct, func(t *testing.T, copies []m92Copy) {
		m92AllWays(t, copies, m92Mask(copies...), m92KnownAll, m92Want)
	})
}

// Step by step, each reception carries the figure after it: flood first, AA
// then still AA; direct first, no figure (no flood copy yet) then AA. The
// direct copy never adds BB or CC.
func TestMessageAirtime2092_MixedStepByStep(t *testing.T) {
	got := m92Stepwise(t, []m92Copy{m92Flood, m92Direct}, []interface{}{2, 6})
	if got[0] != m92Want || got[1] != m92Want {
		t.Errorf("flood first: %v, %v; want %v twice", got[0], got[1], m92Want)
	}
	got = m92Stepwise(t, []m92Copy{m92Direct, m92Flood}, []interface{}{4, 6})
	if got[0].ok || got[1] != m92Want {
		t.Errorf("direct first: %v, %v; want no figure, then %v", got[0], got[1], m92Want)
	}
}

// Flood only: every copy counts, as before. Direct only: no figure.
func TestMessageAirtime2092_FloodOnlyAndDirectOnly(t *testing.T) {
	f2 := m92Copy{2, `["BB","AA"]`, maFrame(1, 1, 2, 102)}
	m92AllWays(t, []m92Copy{m92Flood, f2}, 2, m92KnownAll, m92Figure{2, 100, true})
	d1 := m92Copy{1, `["AA"]`, maFrame(2, 1, 1, 101)}
	m92AllWays(t, []m92Copy{m92Direct, d1}, 4, m92KnownAll, m92Figure{})
}

// Without a copy's own frame (raw_hex NULL: stored before #881): the route
// mask decides. Flood only: the transmission's route, flood, counts every
// copy. Direct only: no figure. Both: unknown, no evidence of a forward, so
// no figure, whichever copy was stored first; and with one copy that has
// its frame, only that copy counts.
func TestMessageAirtime2092_MissingObservationHeaders(t *testing.T) {
	bare := func(c m92Copy) m92Copy { c.raw = ""; return c }
	first := func(raw string, copies ...m92Copy) []m92Copy {
		// The first copy's frame is the transmission's; its observation
		// keeps no frame of its own.
		out := append([]m92Copy{}, copies...)
		out[0].raw = raw
		return out
	}
	hl := func(copies []m92Copy) []m92Copy {
		out := append([]m92Copy{}, copies...)
		for i := range out {
			out[i] = bare(out[i])
		}
		return out
	}
	floodTwo := first(m92Flood.raw, m92Flood, m92Copy{2, `["BB"]`, ""})
	t.Run("flood-only mask", func(t *testing.T) {
		m92HeaderlessAllWays(t, floodTwo, hl(floodTwo), 2, m92Figure{2, 100, true})
	})
	directTwo := first(m92Direct.raw, m92Direct, m92Copy{1, `["AA"]`, ""})
	t.Run("direct-only mask", func(t *testing.T) {
		m92HeaderlessAllWays(t, directTwo, hl(directTwo), 4, m92Figure{})
	})
	t.Run("mixed mask, flood stored first", func(t *testing.T) {
		c := first(m92Flood.raw, m92Flood, m92Direct)
		m92HeaderlessAllWays(t, c, hl(c), 6, m92Figure{})
	})
	t.Run("mixed mask, direct stored first", func(t *testing.T) {
		c := first(m92Direct.raw, m92Direct, m92Flood)
		m92HeaderlessAllWays(t, c, hl(c), 6, m92Figure{})
	})
	t.Run("mixed mask, one copy with its frame", func(t *testing.T) {
		for _, c := range [][]m92Copy{
			{m92Flood, bare(m92Direct), {3, `["DD"]`, ""}},
			{m92Direct, bare(m92Flood), {3, `["DD"]`, ""}, m92Flood},
		} {
			// The flood copy with its frame counts AA; the copies without a
			// frame (BB, CC, DD) do not.
			db, id := m92DB(t, c[0].raw, 6)
			for i, o := range c {
				m92Obs(t, db, id, o, i)
			}
			if got := m92Rest(t, db, maKnown()); got != m92Want {
				t.Errorf("%s stored first: message list %v, want %v", c[0].path, got, m92Want)
			}
		}
	})
}

// m92HeaderlessAllWays is m92AllWays for copies whose observations keep no
// frame: stored lists the copies (the first with the transmission's frame),
// rows the observations as stored.
func m92HeaderlessAllWays(t *testing.T, stored, rows []m92Copy, mask interface{}, want m92Figure) {
	t.Helper()
	db, id := m92DB(t, stored[0].raw, mask)
	for i, c := range rows {
		m92Obs(t, db, id, c, i)
	}
	if got := m92Rest(t, db, maKnown()); got != want {
		t.Errorf("message list: %v, want %v", got, want)
	}
	store := NewPacketStore(db, nil)
	bs, _ := store.IngestNewFromDB(0, 10)
	for i, b := range bs {
		if got := m92Live(t, b); got != want {
			t.Errorf("live broadcast %d: %v, want %v", i, got, want)
		}
	}
}

// A copy with no frame of its own counted while the mask said flood only
// stops counting when a direct copy makes the mask mixed: the live figure
// is corrected, as the message list says.
func TestMessageAirtime2092_MaskTurnsMixedLive(t *testing.T) {
	old := m92Copy{1, `["AA"]`, ""}
	db, id := m92DB(t, m92Flood.raw, 2)
	m92Obs(t, db, id, old, 0)
	store := NewPacketStore(db, nil)
	bs, _ := store.IngestNewFromDB(0, 10)
	if got := m92Live(t, bs[0]); got != m92Want {
		t.Fatalf("flood-only mask: %v, want %v", got, m92Want)
	}
	mustNoErr(t, execErr(db.conn, `UPDATE transmissions SET route_mask = 6 WHERE id = ?`, id))
	var last int64
	mustNoErr(t, db.conn.QueryRow(`SELECT MAX(id) FROM observations`).Scan(&last))
	m92Obs(t, db, id, m92Direct, 1)
	bs, _ = store.IngestNewObservations(int(last), 10)
	if len(bs) != 1 {
		t.Fatalf("broadcasts = %d", len(bs))
	}
	if got := m92Live(t, bs[0]); got.ok {
		t.Errorf("mixed mask: live %v, want no figure", got)
	}
	if got := m92Rest(t, db, maKnown()); got.ok {
		t.Errorf("mixed mask: message list %v, want no figure", got)
	}
}

// The frame: 100 bytes without path and transport codes, whichever copy was
// stored. A plain FLOOD copy is sent without transport codes, so a stored
// TRANSPORT_DIRECT frame does not add them; TRANSPORT_FLOOD copies only add
// the 4 code bytes, as before.
func TestMessageAirtime2092_FrameDoesNotDependOnOrder(t *testing.T) {
	tDirect := m92Copy{2, `["BB","CC"]`, maFrame(3, 1, 2, 106)}
	m92Orders(t, m92Flood, tDirect, func(t *testing.T, copies []m92Copy) {
		m92AllWays(t, copies, m92Mask(copies...), m92KnownAll, m92Figure{1, 100, true})
	})
	tFlood := m92Copy{1, `["AA"]`, maFrame(0, 1, 1, 105)}
	m92Orders(t, tFlood, m92Direct, func(t *testing.T, copies []m92Copy) {
		m92AllWays(t, copies, m92Mask(copies...), m92KnownAll, m92Figure{1, 104, true})
	})
	t.Run("flood and transport flood", func(t *testing.T) {
		m92Orders(t, m92Flood, m92Copy{2, `["BB"]`, maFrame(0, 1, 1, 105)}, func(t *testing.T, copies []m92Copy) {
			m92AllWays(t, copies, m92Mask(copies...), m92KnownAll, m92Figure{2, 100, true})
		})
	})
}

// A copy without its own frame in a transmission heard as FLOOD and as
// TRANSPORT_FLOOD (route mask 3, stored TRANSPORT_FLOOD) may be the plain
// FLOOD copy: it may have been sent without transport codes, so the frame
// is 100 bytes, not 104 ("at least" is never too high). PR 2094 review F3.
func TestMessageAirtime2092_HeaderlessCopyMayBePlainFlood(t *testing.T) {
	tFlood := m92Copy{1, `["AA"]`, maFrame(0, 1, 1, 105)}
	bareBB := m92Copy{2, `["BB"]`, ""}
	want := m92Figure{2, 100, true}
	t.Run("stored copy with its frame, one without", func(t *testing.T) {
		m92HeaderlessAllWays(t, []m92Copy{tFlood, bareBB}, []m92Copy{tFlood, bareBB}, 3, want)
	})
	t.Run("no copy with its frame", func(t *testing.T) {
		bareAA := tFlood
		bareAA.raw = ""
		m92HeaderlessAllWays(t, []m92Copy{tFlood, bareBB}, []m92Copy{bareAA, bareBB}, 3, want)
	})
	t.Run("transport flood only: the codes stay", func(t *testing.T) {
		m92HeaderlessAllWays(t, []m92Copy{tFlood, bareBB}, []m92Copy{tFlood, bareBB}, 1, m92Figure{2, 104, true})
	})
}

// The hash width: a direct copy sent with two-byte hashes does not decide
// the width of a message whose flood copies carry one-byte hashes.
func TestMessageAirtime2092_WidthDoesNotDependOnOrder(t *testing.T) {
	wide := m92Copy{2, `["BBBB","CCCC"]`, maFrame(2, 2, 2, 104)}
	m92Orders(t, m92Flood, wide, func(t *testing.T, copies []m92Copy) {
		m92AllWays(t, copies, m92Mask(copies...), m92KnownAll, m92Want)
	})
}

// One copy stored twice changes nothing.
func TestMessageAirtime2092_SameCopyTwice(t *testing.T) {
	m92Orders(t, m92Flood, m92Direct, func(t *testing.T, copies []m92Copy) {
		m92AllWays(t, append(copies, m92Flood, m92Direct), 6, m92KnownAll, m92Want)
	})
}

// A hidden repeater counts as today: a hash one observer saw that only a
// hidden repeater matches is left out, in a mixed message as anywhere.
func TestMessageAirtime2092_HiddenRepeaterAsToday(t *testing.T) {
	flood := m92Copy{1, `["AA","BB"]`, maFrame(1, 1, 2, 102)}
	direct := m92Copy{2, `["CC"]`, maFrame(2, 1, 1, 101)}
	db, id := m92DB(t, direct.raw, 6)
	m92Obs(t, db, id, direct, 0)
	m92Obs(t, db, id, flood, 1)
	if got := m92Rest(t, db, maKnown()); got != (m92Figure{2, 100, true}) {
		t.Errorf("visible: %v, want aa and bb", got)
	}
	if got := m92Rest(t, db, maKnown(maPK2)); got != (m92Figure{1, 100, true}) {
		t.Errorf("bb hidden: %v, want aa only", got)
	}
}

// A database without observations.raw_hex and transmissions.route_mask (the
// columns came with #881 and #89): the list reads, and every copy takes the
// transmission's route type, as before.
func TestMessageAirtime2092_OldDatabaseWithoutColumns(t *testing.T) {
	db, id := maDB(t, m92Flood.raw, 1)
	mustNoErr(t, execErr(db.conn, `ALTER TABLE observations DROP COLUMN raw_hex`))
	maObs(t, db, id, 1, `["AA"]`, nil, 0)
	maObs(t, db, id, 2, `["BB","CC"]`, nil, 1)
	if got := m92Rest(t, db, maKnown()); got != (m92Figure{3, 100, true}) {
		t.Errorf("flood transmission: %v, want 3 hashes, 100 bytes", got)
	}
	store := NewPacketStore(db, nil)
	bs, _ := store.IngestNewFromDB(0, 10)
	if got := m92Live(t, bs[len(bs)-1]); got != (m92Figure{3, 100, true}) {
		t.Errorf("flood transmission live: %v", got)
	}

	db, id = maDB(t, m92Direct.raw, 2)
	mustNoErr(t, execErr(db.conn, `ALTER TABLE observations DROP COLUMN raw_hex`))
	maObs(t, db, id, 1, `["AA"]`, nil, 0)
	if got := m92Rest(t, db, maKnown()); got.ok {
		t.Errorf("direct transmission: %v, want no figure", got)
	}
}

// A tally built again (the route state changed) keeps its place in the
// store's bound: the ring holds each message once.
func TestMessageAirtime2092_RebuiltTallyKeepsItsPlace(t *testing.T) {
	var l liveHopTallies
	l.put(1, newHopTally(txRoute{}))
	again := newHopTally(txRoute{routeMaskKnown: true, routeMask: 6})
	l.put(1, again)
	if len(l.order) != 1 || l.get(1) != again {
		t.Fatalf("order %v, tally replaced %v; want one entry, the new tally", l.order, l.get(1) == again)
	}
}

// The width is the one most flood hashes have; at a tie, the one that
// counts fewer, so a stray width never raises the figure.
func TestMessageAirtime2092_WidthOfMostHashes(t *testing.T) {
	tl := newHopTally(txRoute{routeType: RouteFlood, hasRouteType: true})
	a, b := observerTag("a"), observerTag("b")
	tl.addCopy(0, []string{"AA", "BB", "CC"}, a)
	tl.addCopy(0, []string{"AA", "BB", "CC"}, b)
	tl.addCopy(0, []string{"AABB", "CCDD"}, a)
	tl.addCopy(0, []string{"AABB", "CCDD"}, b)
	if got := tl.count(nil); got != 3 {
		t.Fatalf("three one-byte hashes, two two-byte: count %d, want 3", got)
	}
	tl.addCopy(0, []string{"EEFF"}, a)
	if got := tl.count(nil); got != 2 {
		t.Fatalf("three of each width: count %d, want 2 (the width that counts fewer)", got)
	}
}
