package main

import (
	"strings"
	"testing"
	"time"
)

// #2067: what one channel message cost on the air, "at least". The message
// list carries, from the read it already makes:
//
//   - relayCount: the distinct repeaters identified in the paths of all the
//     message's observations (the resolved_path the ingestor stored), the
//     count Relay Airtime Share and Tools › What does a message cost? take
//     from the store (distinctRelayCount), the sender's own sending not
//     in it;
//   - relayFrameBytes: the shortest frame a repeater sends for it, its
//     stored frame with the path cut to one hash;
//
// both only for a message sent by flood and while observations have a
// resolved_path column. A live reception (the WebSocket) carries the same
// two, relay_count from the store's index. The page multiplies relayCount
// by the frame's time on air from /api/config/client frameAirtimeMs.

// maFrame is a GRP_TXT frame of n bytes: header (flood or transport flood),
// path byte, hops (each size bytes) and filler.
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

func TestMessageAirtime2067_RelayFrameBytes(t *testing.T) {
	for _, c := range []struct {
		name              string
		route, size, hops int
		frame, want       int
		ok                bool
	}{
		{"flood, 2 one-byte hops", 1, 1, 2, 153, 152, true},
		{"flood, heard from the sender: one hash more", 1, 1, 0, 60, 61, true},
		{"transport flood, 3 two-byte hops", 0, 2, 3, 120, 116, true},
		{"three-byte hops", 1, 3, 4, 100, 91, true},
		{"direct: the path is the route still to go", 2, 1, 2, 100, 0, false},
		{"transport direct", 3, 1, 2, 100, 0, false},
		{"reserved hash size", 1, 4, 1, 100, 0, false},
		{"path longer than the frame", 1, 1, 40, 30, 0, false},
		{"a 255-byte frame heard from the sender: no repeater can add a hash", 1, 1, 0, 255, 0, false},
	} {
		raw := maFrame(c.route, c.size, c.hops, c.frame)
		got, ok := messageRelayFrameBytes(raw[:min(12, len(raw))], c.frame)
		if ok != c.ok || got != c.want {
			t.Errorf("%s: messageRelayFrameBytes = %d, %v; want %d, %v", c.name, got, ok, c.want, c.ok)
		}
	}
	if _, ok := messageRelayFrameBytes("1", 10); ok {
		t.Error("a frame without a path byte reads")
	}
	if _, ok := messageRelayFrameBytes("15zz", 10); ok {
		t.Error("a path byte that is not hex reads")
	}
}

// maDB is setupTestDB with two observers (rowid 1, 2) and one #dk text.
func maDB(t *testing.T, raw string, route int) (*DB, int64) {
	t.Helper()
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	mustNoErr(t, execErr(db.conn, `INSERT INTO observers (rowid, id, name, iata) VALUES (1, 'obs-a', 'Obs A', 'CPH'), (2, 'obs-b', 'Obs B', 'CPH')`))
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
		VALUES (?, 'ma-hash', ?, ?, 5, '{"type":"CHAN","channel":"#dk","text":"Ann: hello","sender":"Ann"}', '#dk')`,
		raw, time.Now().UTC().Format(time.RFC3339), route)
	mustNoErr(t, err)
	id, _ := res.LastInsertId()
	return db, id
}

func maObs(t *testing.T, db *DB, tx int64, observer int, path string, resolved interface{}, sec int) {
	t.Helper()
	mustNoErr(t, execErr(db.conn, `INSERT INTO observations (transmission_id, observer_idx, snr, path_json, timestamp, resolved_path) VALUES (?, ?, 5, ?, ?, ?)`,
		tx, observer, path, time.Now().Unix()+int64(sec), resolved))
}

func maMessage(t *testing.T, db *DB) jsonObject {
	t.Helper()
	msgs, _, err := db.getVisibleChannelMessages("#dk", 10, 0, "", nil)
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

// The repeaters of every observation, each once: a pubkey written in
// capitals in one observation is the same repeater; an unresolved hop (null)
// and an observation without a resolved_path add none.
func TestMessageAirtime2067_RelayCountAcrossObservations(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 2, 153), 1)
	maObs(t, db, id, 1, `["AA","BB"]`, `["`+maPK1+`","`+maPK2+`"]`, 0)
	maObs(t, db, id, 2, `["AA","CC","DD"]`, `["`+strings.ToUpper(maPK1)+`","`+maPK3+`",null]`, 1)
	maObs(t, db, id, 1, `["EE"]`, nil, 2)
	m := maMessage(t, db)
	if m["relayCount"] != 3 {
		t.Errorf("relayCount = %v (%T), want 3", m["relayCount"], m["relayCount"])
	}
	if m["relayFrameBytes"] != 152 {
		t.Errorf("relayFrameBytes = %v, want 152 (153 bytes with 2 hops, cut to 1)", m["relayFrameBytes"])
	}
	if _, ok := m["airBytes"]; ok {
		t.Errorf("airBytes on a plain text: %v", m["airBytes"])
	}
}

// No repeater identified is a count of 0, not a missing figure.
func TestMessageAirtime2067_NoRepeaterIsZero(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 0, 60), 1)
	maObs(t, db, id, 1, `[]`, nil, 0)
	maObs(t, db, id, 2, `["AA"]`, nil, 1)
	m := maMessage(t, db)
	if m["relayCount"] != 0 || m["relayFrameBytes"] != 61 {
		t.Fatalf("relayCount %v, relayFrameBytes %v; want 0 and 61", m["relayCount"], m["relayFrameBytes"])
	}
}

// A message sent along a route (direct): its path is the route still to go,
// not who sent it on, so no figure; as on the cost page, which counts only
// flood messages.
func TestMessageAirtime2067_DirectHasNoFigure(t *testing.T) {
	db, id := maDB(t, maFrame(2, 1, 2, 100), 2)
	maObs(t, db, id, 1, `["AA","BB"]`, `["`+maPK1+`","`+maPK2+`"]`, 0)
	m := maMessage(t, db)
	for _, k := range []string{"relayCount", "relayFrameBytes"} {
		if v, ok := m[k]; ok {
			t.Errorf("direct message carries %s = %v", k, v)
		}
	}
}

// Without a resolved_path column no repeater can be counted: no figure,
// never a 0 that only means "not read".
func TestMessageAirtime2067_NoResolvedPathColumnNoFigure(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 1, 80), 1)
	maObs(t, db, id, 1, `["AA"]`, `["`+maPK1+`"]`, 0)
	db.hasResolvedPathFlag.v.Store(false)
	m := maMessage(t, db)
	for _, k := range []string{"relayCount", "relayFrameBytes"} {
		if v, ok := m[k]; ok {
			t.Errorf("no resolved_path column, yet %s = %v", k, v)
		}
	}
}

// One rule for the site: the message list's count equals the store's
// distinctRelayCount (what Relay Airtime Share and the cost page use) for
// the same observations, loaded or live.
func TestMessageAirtime2067_SameCountAsTheStore(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 3, 140), 1)
	maObs(t, db, id, 1, `["AA","BB","CC"]`, `["`+maPK1+`",null,"`+maPK3+`"]`, 0)
	maObs(t, db, id, 2, `["AA","BB"]`, `["`+strings.ToUpper(maPK1)+`","`+maPK2+`"]`, 1)
	maObs(t, db, id, 1, `["DD"]`, nil, 2)
	rest := maMessage(t, db)["relayCount"]

	store := NewPacketStore(db, nil)
	mustNoErr(t, store.Load())
	store.mu.RLock()
	got := store.distinctRelayCount(store.byTxID[int(id)])
	store.mu.RUnlock()
	if rest != 3 || got != 3 {
		t.Fatalf("message list %v, store %d; want both 3", rest, got)
	}
}

func maBroadcastInts(t *testing.T, b map[string]interface{}) (count, frame interface{}) {
	t.Helper()
	pkt, ok := b["packet"].(map[string]interface{})
	if !ok {
		t.Fatalf("broadcast packet = %T", b["packet"])
	}
	if b["relay_count"] != pkt["relay_count"] || b["relay_frame_bytes"] != pkt["relay_frame_bytes"] {
		t.Fatalf("top level and packet differ: %v/%v vs %v/%v", b["relay_count"], b["relay_frame_bytes"], pkt["relay_count"], pkt["relay_frame_bytes"])
	}
	return pkt["relay_count"], pkt["relay_frame_bytes"]
}

// Live: a new message's reception carries the store's count after it, and
// a later reception of it carries the count grown by its repeaters, so the
// page's figure grows with the copies.
func TestMessageAirtime2067_LiveReceptionsCarryTheCount(t *testing.T) {
	db, id := maDB(t, maFrame(1, 1, 1, 100), 1)
	maObs(t, db, id, 1, `["AA"]`, `["`+maPK1+`"]`, 0)
	store := NewPacketStore(db, nil)
	bs, _ := store.IngestNewFromDB(0, 10)
	if len(bs) != 1 {
		t.Fatalf("broadcasts = %d, want 1", len(bs))
	}
	if c, f := maBroadcastInts(t, bs[0]); c != 1 || f != 100 {
		t.Fatalf("first reception: relay_count %v, relay_frame_bytes %v; want 1 and 100", c, f)
	}

	var obsID int64
	mustNoErr(t, db.conn.QueryRow(`SELECT MAX(id) FROM observations`).Scan(&obsID))
	maObs(t, db, id, 2, `["AA","BB","CC"]`, `["`+maPK1+`","`+maPK2+`","`+maPK3+`"]`, 1)
	bs, _ = store.IngestNewObservations(int(obsID), 10)
	if len(bs) != 1 {
		t.Fatalf("broadcasts = %d, want 1", len(bs))
	}
	if c, f := maBroadcastInts(t, bs[0]); c != 3 || f != 100 {
		t.Fatalf("second reception: relay_count %v, relay_frame_bytes %v; want 3 and 100", c, f)
	}
}

// A live direct message carries neither field; neither does a packet that
// is no channel message.
func TestMessageAirtime2067_LiveDirectAndOtherTypesCarryNone(t *testing.T) {
	db, id := maDB(t, maFrame(2, 1, 1, 90), 2)
	maObs(t, db, id, 1, `["AA"]`, `["`+maPK1+`"]`, 0)
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
		VALUES (?, 'ma-advert', ?, 1, 4, '{"type":"ADVERT"}')`, "1101aa"+strings.Repeat("ab", 40), time.Now().UTC().Format(time.RFC3339))
	mustNoErr(t, err)
	adv, _ := res.LastInsertId()
	maObs(t, db, adv, 1, `["AA"]`, `["`+maPK1+`"]`, 1)
	store := NewPacketStore(db, nil)
	bs, _ := store.IngestNewFromDB(0, 10)
	if len(bs) != 2 {
		t.Fatalf("broadcasts = %d, want 2", len(bs))
	}
	for _, b := range bs {
		pkt := b["packet"].(map[string]interface{})
		for _, k := range []string{"relay_count", "relay_frame_bytes"} {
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
