package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// #2067: what one channel message cost on the air, "at least". The message
// list carries, from the read it already makes:
//
//   - relayHashCount: the different hop hashes in the paths of all the
//     message's copies (path_json, resolved or not), of the width the
//     sender set: two different hashes of one width are two different
//     repeaters. A hash that only one observer saw and that matches no
//     repeater a visitor may see is left out (it may be a corrupted byte);
//   - minFrameBytes: its frame with no path hash, the shortest frame any of
//     its sendings has (the sender's own included);
//
// both only for a message sent by flood. A live reception carries the same
// two (relay_hash_count, min_frame_bytes). The page shows (relayHashCount
// + 1, the sender) × the time on air of minFrameBytes.

// maFrame is a GRP_TXT frame of n bytes: header (route 0–3, transport codes
// on routes 0 and 3), path byte, hops (each size bytes) and filler.
func maFrame(route, size, hops, n int) string {
	var b strings.Builder
	b.WriteString([]string{"14", "15", "16", "17"}[route])
	if route == 0 || route == 3 {
		b.WriteString("01020304")
	}
	b.WriteString(maHex(byte((size-1)<<6 | hops)))
	for b.Len() < n*2 {
		b.WriteString("ab")
	}
	return b.String()[:n*2]
}

func maHex(v byte) string {
	const digits = "0123456789abcdef"
	return string([]byte{digits[v>>4], digits[v&15]})
}

// #2092: the frame without path and transport codes, the part every copy
// of a message shares whatever its route: the stored frame is only the
// first copy's, which may be direct.
func TestMessageAirtime2067_BareFrameBytes(t *testing.T) {
	for _, c := range []struct {
		name              string
		route, size, hops int
		frame, want       int
		ok                bool
	}{
		{"flood, 2 one-byte hops", 1, 1, 2, 153, 151, true},
		{"flood, heard from the sender", 1, 1, 0, 60, 60, true},
		{"transport flood, 3 two-byte hops", 0, 2, 3, 120, 110, true},
		{"three-byte hops", 1, 3, 4, 100, 88, true},
		{"direct: the same payload as its flood copies", 2, 1, 2, 100, 98, true},
		{"transport direct", 3, 1, 2, 100, 94, true},
		{"reserved hash size", 1, 4, 1, 100, 0, false},
		{"path longer than the frame", 1, 1, 40, 30, 0, false},
		// The transport header's 4 code bytes count in the bound: with 2 hops
		// the frame needs 6 + 2 bytes. 7 is truncated, 8 is just whole (PR 2068 F5).
		{"truncated transport flood", 0, 1, 2, 7, 0, false},
		{"transport flood, header, codes, path byte and hops only", 0, 1, 2, 8, 2, true},
		{"longer than any radio sends", 1, 1, 2, 300, 0, false},
		{"longest bare frame", 0, 1, 2, 261, 255, true},
	} {
		raw := maFrame(c.route, c.size, c.hops, c.frame)
		got, ok := messageBareFrameBytes(raw[:min(12, len(raw))], c.frame)
		if ok != c.ok || got != c.want {
			t.Errorf("%s: messageBareFrameBytes = %d, %v; want %d, %v", c.name, got, ok, c.want, c.ok)
		}
	}
	if _, ok := messageBareFrameBytes("1", 10); ok {
		t.Error("a frame without a path byte reads")
	}
	if _, ok := messageBareFrameBytes("15zz", 10); ok {
		t.Error("a path byte that is not hex reads")
	}
}

// maDB is setupTestDB with three observers (rowid 1–3), the repeaters
// maPK1–3 and one #dk text.
func maDB(t testing.TB, raw string, route int) (*DB, int64) {
	t.Helper()
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	mustNoErr(t, execErr(db.conn, `INSERT INTO observers (rowid, id, name, iata) VALUES (1, 'obs-a', 'Obs A', 'CPH'), (2, 'obs-b', 'Obs B', 'CPH'), (3, 'obs-c', 'Obs C', 'CPH')`))
	now := time.Now().UTC().Format(time.RFC3339)
	for i, pk := range []string{maPK1, maPK2, maPK3} {
		mustNoErr(t, execErr(db.conn, `INSERT INTO nodes (public_key, name, role, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, ?)`, pk, fmt.Sprint("Rep", i+1), now, now))
	}
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
		VALUES (?, 'ma-hash', ?, ?, 5, '{"type":"CHAN","channel":"#dk","text":"Ann: hello","sender":"Ann"}', '#dk')`,
		raw, now, route)
	mustNoErr(t, err)
	id, _ := res.LastInsertId()
	return db, id
}

func maObs(t testing.TB, db *DB, tx int64, observer int, path string, resolved interface{}, sec int) {
	t.Helper()
	mustNoErr(t, execErr(db.conn, `INSERT INTO observations (transmission_id, observer_idx, snr, path_json, timestamp, resolved_path) VALUES (?, ?, 5, ?, ?, ?)`,
		tx, observer, path, time.Now().Unix()+int64(sec), resolved))
}

// maKnown is the hop test of the message list for the repeaters maPK1–3
// (prefixes aa, bb, cc), hiding the keys given.
func maKnown(hidden ...string) relayHashKnown {
	pm := buildPrefixMap([]nodeInfo{{PublicKey: maPK1, Name: "Rep1", Role: "repeater"}, {PublicKey: maPK2, Name: "Rep2", Role: "repeater"}, {PublicKey: maPK3, Name: "Rep3", Role: "repeater"}})
	return visibleRelayHashes(pm, hiddenKeysPredicate(hidden))
}

func maMessage(t *testing.T, db *DB, known relayHashKnown) jsonObject {
	t.Helper()
	msgs, _, err := db.getVisibleChannelMessages("#dk", 10, 0, "", nil, known)
	mustNoErr(t, err)
	if len(msgs) != 1 {
		t.Fatalf("messages = %d, want 1", len(msgs))
	}
	return msgs[0]
}

const (
	maPK1 = "aa11000000000000000000000000000000000000000000000000000000000001"
	maPK2 = "bb22000000000000000000000000000000000000000000000000000000000002"
	maPK3 = "cc33000000000000000000000000000000000000000000000000000000000003"
)

// The different hashes of every copy, each once and in any case: aa (two
// observers), bb and cc (one observer, a known repeater), ee (two observers,
// no known repeater) count; dd (one observer, no known repeater: perhaps a
// corrupted byte) does not; a hash of another width ("AABB" in a message of
// one-byte hashes) is no hop of this message.
func TestMessageAirtime2067_HashesAcrossCopies(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 2, 153), 1)
	maObs(t, db, id, 1, `["AA","BB","EE"]`, nil, 0)
	maObs(t, db, id, 2, `["aa","CC","DD","ee","AABB"]`, nil, 1)
	maObs(t, db, id, 1, `["BB"]`, nil, 2)
	m := maMessage(t, db, maKnown())
	if m["relayHashCount"] != 4 {
		t.Errorf("relayHashCount = %v (%T), want 4", m["relayHashCount"], m["relayHashCount"])
	}
	if m["minFrameBytes"] != 151 {
		t.Errorf("minFrameBytes = %v, want 151 (153 bytes less 2 one-byte hops)", m["minFrameBytes"])
	}
	for _, k := range []string{"airBytes", "relayCount", "relayFrameBytes"} {
		if v, ok := m[k]; ok {
			t.Errorf("%s on a plain text: %v", k, v)
		}
	}
}

// Hashes, not the repeaters the ingestor named: one hash resolved to two
// repeaters in two copies is one (with one-byte hashes the names may be
// wrong), and a hash it could not name counts as well.
func TestMessageAirtime2067_HashesNotResolvedNodes(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 3, 120), 1)
	maObs(t, db, id, 1, `["AA","DD","EE"]`, `["`+maPK1+`",null,null]`, 0)
	maObs(t, db, id, 2, `["AA","DD","EE"]`, `["aa99000000000000000000000000000000000000000000000000000000000009",null,null]`, 1)
	m := maMessage(t, db, maKnown())
	if m["relayHashCount"] != 3 {
		t.Fatalf("relayHashCount = %v, want 3 (aa once though named as two repeaters; dd and ee unnamed, seen twice)", m["relayHashCount"])
	}
}

// Heard straight from the sender only: no hash, a count of 0, and the frame
// as stored (it has no path).
func TestMessageAirtime2067_NoRepeaterIsZero(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 0, 60), 1)
	maObs(t, db, id, 1, `[]`, nil, 0)
	maObs(t, db, id, 2, ``, nil, 1)
	m := maMessage(t, db, maKnown())
	if m["relayHashCount"] != 0 || m["minFrameBytes"] != 60 {
		t.Fatalf("relayHashCount %v, minFrameBytes %v; want 0 and 60", m["relayHashCount"], m["minFrameBytes"])
	}
}

// A message sent along a route (direct): its path is the route still to go,
// not who sent it on, so no figure.
func TestMessageAirtime2067_DirectHasNoFigure(t *testing.T) {
	db, id := maDB(t, maFrame(2, 1, 2, 100), 2)
	maObs(t, db, id, 1, `["AA","BB"]`, nil, 0)
	m := maMessage(t, db, maKnown())
	for _, k := range []string{"relayHashCount", "minFrameBytes"} {
		if v, ok := m[k]; ok {
			t.Errorf("direct message carries %s = %v", k, v)
		}
	}
}

// A hidden repeater is no known repeater: a hash only one observer saw that
// only it matches is left out exactly like a hash no node matches, so the
// count cannot tell whether a hidden node has that prefix. Seen by two
// observers, its hash counts whatever matches it.
func TestMessageAirtime2067_HiddenNodeIsLikeNoNode(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 2, 120), 1)
	maObs(t, db, id, 1, `["AA","BB"]`, nil, 0)
	maObs(t, db, id, 2, `["AA","CC"]`, nil, 1)
	visible := maMessage(t, db, maKnown())["relayHashCount"]
	hidden := maMessage(t, db, maKnown(maPK2))["relayHashCount"]
	pm := buildPrefixMap([]nodeInfo{{PublicKey: maPK1, Role: "repeater"}, {PublicKey: maPK3, Role: "repeater"}})
	none := maMessage(t, db, visibleRelayHashes(pm, nil))["relayHashCount"]
	if visible != 3 || hidden != 2 || none != 2 {
		t.Fatalf("bb visible %v, hidden %v, no such node %v; want 3, 2, 2", visible, hidden, none)
	}
	if got := maMessage(t, db, maKnown(maPK1))["relayHashCount"]; got != 3 {
		t.Fatalf("aa hidden but seen by two observers: %v, want 3 (aa, bb, cc)", got)
	}
}

// Without the node list (no store) no hash is known: only hashes two
// observers saw count, which is lower, never higher.
func TestMessageAirtime2067_NoNodeListCountsSharedHashesOnly(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 2, 120), 1)
	maObs(t, db, id, 1, `["AA","BB"]`, nil, 0)
	maObs(t, db, id, 2, `["AA","CC"]`, nil, 1)
	if got := maMessage(t, db, nil)["relayHashCount"]; got != 1 {
		t.Fatalf("relayHashCount = %v, want 1", got)
	}
}

// One observer's copy stored twice is still one copy: its unknown hash
// does not count.
func TestMessageAirtime2067_SameObserverTwiceIsOneCopy(t *testing.T) {
	tl := newHopTally(txRoute{})
	a := observerTag("obs-a")
	tl.addPath([]string{"DD", "AA"}, a)
	tl.addPath([]string{"dd"}, a)
	if got := tl.count(maKnown()); got != 1 {
		t.Fatalf("count = %d, want 1 (aa known; dd one observer, unknown)", got)
	}
	tl.addPath([]string{"DD"}, observerTag("obs-b"))
	if got := tl.count(maKnown()); got != 2 {
		t.Fatalf("count = %d, want 2 after a second observer saw dd", got)
	}
	if observerTag("") == observerTag("obs-a") || observerTag("") == 0 || observerTag("x") == 0 {
		t.Fatal("observer tags: 0 is reserved and an unknown observer is one tag")
	}
}

// A tally keeps at most hopTallyMaxHashes hashes: past that the count stops
// growing (lower, never higher) and the memory stays bounded.
func TestMessageAirtime2067_TallyIsBounded(t *testing.T) {
	tl := newHopTally(txRoute{})
	for i := 0; i < hopTallyMaxHashes+50; i++ {
		tl.addPath([]string{fmt.Sprintf("%06x", i)}, observerTag("a"))
		tl.addPath([]string{fmt.Sprintf("%06x", i)}, observerTag("b"))
	}
	if len(tl.sights) != hopTallyMaxHashes || tl.count(nil) != hopTallyMaxHashes {
		t.Fatalf("sights %d, count %d; want %d", len(tl.sights), tl.count(nil), hopTallyMaxHashes)
	}
}

func maBroadcastInts(t *testing.T, b map[string]interface{}) (count, frame interface{}) {
	t.Helper()
	pkt, ok := b["packet"].(map[string]interface{})
	if !ok {
		t.Fatalf("broadcast packet = %T", b["packet"])
	}
	if b["relay_hash_count"] != pkt["relay_hash_count"] || b["min_frame_bytes"] != pkt["min_frame_bytes"] {
		t.Fatalf("top level and packet differ: %v/%v vs %v/%v", b["relay_hash_count"], b["min_frame_bytes"], pkt["relay_hash_count"], pkt["min_frame_bytes"])
	}
	return pkt["relay_hash_count"], pkt["min_frame_bytes"]
}

// maIngest is the next live reception from observer obs with path.
func maIngest(t *testing.T, store *PacketStore, db *DB, id int64, obs int, path string, sec int) map[string]interface{} {
	t.Helper()
	var last int64
	mustNoErr(t, db.conn.QueryRow(`SELECT COALESCE(MAX(id), 0) FROM observations`).Scan(&last))
	maObs(t, db, id, obs, path, nil, sec)
	bs, _ := store.IngestNewObservations(int(last), 10)
	if len(bs) != 1 {
		t.Fatalf("broadcasts = %d, want 1", len(bs))
	}
	return bs[0]
}

// Live: each reception carries the count after it, by the rule of the
// message list: aa (known) → 1; a second observer with aa, bb (known) and dd
// (unknown, one observer) → 2; a third observer with dd → 3.
func TestMessageAirtime2067_LiveReceptionsCarryTheCount(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 1, 100), 1)
	maObs(t, db, id, 1, `["AA"]`, nil, 0)
	store := NewPacketStore(db, nil)
	bs, _ := store.IngestNewFromDB(0, 10)
	if len(bs) != 1 {
		t.Fatalf("broadcasts = %d, want 1", len(bs))
	}
	if c, f := maBroadcastInts(t, bs[0]); c != 1 || f != 99 {
		t.Fatalf("first reception: relay_hash_count %v, min_frame_bytes %v; want 1 and 99", c, f)
	}
	if c, _ := maBroadcastInts(t, maIngest(t, store, db, id, 2, `["AA","BB","DD"]`, 1)); c != 2 {
		t.Fatalf("second reception: relay_hash_count %v, want 2", c)
	}
	if c, _ := maBroadcastInts(t, maIngest(t, store, db, id, 3, `["DD"]`, 2)); c != 3 {
		t.Fatalf("third reception: relay_hash_count %v, want 3", c)
	}
	// The message list says the same for the same copies.
	_, pm := store.getCachedNodesAndPM()
	if got := maMessage(t, db, visibleRelayHashes(pm, nil))["relayHashCount"]; got != 3 {
		t.Fatalf("message list %v, live 3", got)
	}
}

// A message loaded at start, then heard again: its tally is built once from
// its copies so far, so the count is the message list's, not only the new
// copy's.
func TestMessageAirtime2067_LiveAfterLoadCountsEarlierCopies(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 2, 100), 1)
	maObs(t, db, id, 1, `["AA","DD"]`, nil, 0)
	maObs(t, db, id, 2, `["BB","DD"]`, nil, 1)
	store := NewPacketStore(db, nil)
	mustNoErr(t, store.Load())
	if c, _ := maBroadcastInts(t, maIngest(t, store, db, id, 3, `["CC"]`, 2)); c != 4 {
		t.Fatalf("relay_hash_count %v, want 4 (aa, bb, cc known; dd two observers)", c)
	}
}

// The store keeps tallies for at most liveHopTalliesMax messages, the
// oldest going first; a message whose tally went is counted again from its
// copies at its next reception.
func TestMessageAirtime2067_LiveTalliesBounded(t *testing.T) {
	var l liveHopTallies
	for i := 1; i <= liveHopTalliesMax+10; i++ {
		l.put(i, newHopTally(txRoute{}))
	}
	if len(l.byTx) != liveHopTalliesMax || l.get(1) != nil || l.get(10) != nil || l.get(11) == nil || l.get(liveHopTalliesMax+10) == nil {
		t.Fatalf("tallies %d; want %d, the 10 oldest gone", len(l.byTx), liveHopTalliesMax)
	}

	db, id := maDB(t, maFrame(1, 1, 1, 100), 1)
	maObs(t, db, id, 1, `["AA"]`, nil, 0)
	store := NewPacketStore(db, nil)
	store.IngestNewFromDB(0, 10)
	store.mu.Lock()
	store.hopTallies = liveHopTallies{}
	store.mu.Unlock()
	if c, _ := maBroadcastInts(t, maIngest(t, store, db, id, 2, `["BB"]`, 1)); c != 2 {
		t.Fatalf("after its tally went: relay_hash_count %v, want 2", c)
	}
}

// A live direct message carries neither field; neither does a packet that
// is no channel message.
func TestMessageAirtime2067_LiveDirectAndOtherTypesCarryNone(t *testing.T) {
	db, id := maDB(t, maFrame(2, 1, 1, 90), 2)
	maObs(t, db, id, 1, `["AA"]`, nil, 0)
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
		VALUES (?, 'ma-advert', ?, 1, 4, '{"type":"ADVERT"}')`, "1101aa"+strings.Repeat("ab", 40), time.Now().UTC().Format(time.RFC3339))
	mustNoErr(t, err)
	adv, _ := res.LastInsertId()
	maObs(t, db, adv, 1, `["AA"]`, nil, 1)
	store := NewPacketStore(db, nil)
	bs, _ := store.IngestNewFromDB(0, 10)
	if len(bs) != 2 {
		t.Fatalf("broadcasts = %d, want 2", len(bs))
	}
	for _, b := range bs {
		pkt := b["packet"].(map[string]interface{})
		for _, k := range []string{"relay_hash_count", "min_frame_bytes", "relay_count", "relay_frame_bytes"} {
			if v, ok := pkt[k]; ok {
				t.Errorf("%v carries %s = %v", pkt["hash"], k, v)
			}
		}
	}
}

// The airtime table is there whether pictures are on or off: every message
// needs it now.
func TestMessageAirtime2067_FrameAirtimeWithPicturesOff(t *testing.T) {
	off := false
	cfg := &Config{ChannelPictures: &ChannelPicturesConfig{Enabled: &off}}
	if tbl := cfg.frameAirtimeClientConfig(); len(tbl) != channelFrameMaxBytes+1 {
		t.Fatalf("channelPictures off: frameAirtimeMs has %d entries, want %d", len(tbl), channelFrameMaxBytes+1)
	}
}
