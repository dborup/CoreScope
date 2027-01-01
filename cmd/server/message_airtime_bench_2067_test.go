package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// maBenchKey is repeater n of the benchmarks: its first two bytes, the hop
// hash of a two-byte path, differ for n < 150.
func maBenchKey(n int) string { return fmt.Sprintf("%04x%060d", (n*397+11)%65536, n) }

// maBenchPath is copy k of message i: 6 two-byte hops out of 150 repeaters.
func maBenchPath(i, k int) []string { return maBenchPathW(i, k, 2) }

// maBenchPathW is maBenchPath with hashes of width bytes.
func maBenchPathW(i, k, width int) []string {
	hops := make([]string, 6)
	for h := range hops {
		hops[h] = strings.ToUpper(maBenchKey((i*7 + k*3 + h*11) % 150)[:2*width])
	}
	return hops
}

// #2067: the message list read Channels asks for (200 messages) on a busy
// channel: each message heard 40 times by 8 observers, every observation a
// path of 6 two-byte hops out of 150 repeaters (8,000 observation rows),
// the hop test over those 150 repeaters. Run on master (its call without the
// hop test) and on this branch:
//
//	go test -run '^$' -bench BenchmarkChannelMessages2067 -benchmem -count 6 .
func BenchmarkChannelMessages2067(b *testing.B) {
	maBenchChannelList(b, maBenchList{messages: 200, copies: 40, observers: 8, width: 2})
}

// #2092: the same read on a current database, whose observations keep
// their own frame (observations.raw_hex, #881) and whose transmissions their
// route mask (#89): the read classifies each copy by them.
//
//	go test -run '^$' -bench BenchmarkChannelMessages2092 -benchmem -count 6 .
func BenchmarkChannelMessages2092(b *testing.B) {
	maBenchChannelList(b, maBenchList{route: true, messages: 200, copies: 40, observers: 8, width: 2})
}

// #2092 (PR 2094 review F4): the cost per row on one message with many
// copies: a single message heard 600 times by 40 observers, 6 three-byte
// hops each, on a current database.
//
//	go test -run '^$' -bench BenchmarkChannelMessages2092OneBusy -benchmem -count 8 .
func BenchmarkChannelMessages2092OneBusy(b *testing.B) {
	maBenchChannelList(b, maBenchList{route: true, messages: 1, copies: 600, observers: 40, width: 3})
}

// maBenchList is a benchmark channel: messages each heard copies times by
// observers, every path 6 hops of width bytes out of 150 repeaters, with the
// route columns of a current database when route is set.
type maBenchList struct {
	route                              bool
	messages, copies, observers, width int
}

// maBenchChannelList builds the channel and times the message list over it.
func maBenchChannelList(b *testing.B, c maBenchList) {
	route := c.route
	db := pinTestDB(b, true, false)
	cols := []string{"snr REAL", "rssi REAL", "direction TEXT", "resolved_path TEXT"}
	if route {
		cols = append(cols, "raw_hex TEXT")
		if _, err := db.conn.Exec(`ALTER TABLE transmissions ADD COLUMN route_mask INTEGER`); err != nil {
			b.Fatal(err)
		}
		db.hasObsRawHexFlag.forceTrue()
		db.hasRouteMaskFlag.forceTrue()
	}
	for _, col := range cols {
		if _, err := db.conn.Exec(`ALTER TABLE observations ADD COLUMN ` + col); err != nil {
			b.Fatal(err)
		}
	}
	db.hasResolvedPathFlag.forceTrue()
	for i := 1; i <= c.observers; i++ {
		if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, ?, 'CPH')`, fmt.Sprintf("obs%d", i), fmt.Sprintf("O%d", i)); err != nil {
			b.Fatal(err)
		}
	}
	nodes := make([]nodeInfo, 150)
	for n := range nodes {
		nodes[n] = nodeInfo{PublicKey: maBenchKey(n), Name: fmt.Sprint("R", n), Role: "repeater"}
	}
	known := visibleRelayHashes(buildPrefixMap(nodes), nil)
	// Flood, 6 hops of width bytes, 108 bytes of payload: 122 bytes with
	// two-byte hops.
	frame := fmt.Sprintf("15%02x", (c.width-1)<<6|6) + strings.Repeat("ab", 6*c.width+108)
	var obsFrame interface{}
	if route {
		obsFrame = frame
	}
	for i := 0; i < c.messages; i++ {
		at := picChBase.Add(time.Duration(i) * time.Minute)
		res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
			VALUES (?, ?, ?, 1, 5, ?, 'Public')`, frame, fmt.Sprintf("bench%04d", i), at.Format(time.RFC3339),
			chanTextDecodedJSON("Public", "Ann", fmt.Sprintf("message %d", i)))
		if err != nil {
			b.Fatal(err)
		}
		id, _ := res.LastInsertId()
		if route {
			if _, err := db.conn.Exec(`UPDATE transmissions SET route_mask = 2 WHERE id = ?`, id); err != nil {
				b.Fatal(err)
			}
		}
		for k := 0; k < c.copies; k++ {
			hops, keys := maBenchPathW(i, k, c.width), make([]string, 6)
			for h := range hops {
				keys[h] = `"` + maBenchKey((i*7+k*3+h*11)%150) + `"`
				hops[h] = `"` + hops[h] + `"`
			}
			var err error
			if route {
				_, err = db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp, snr, resolved_path, raw_hex) VALUES (?, ?, ?, ?, 5, ?, ?)`,
					id, k%c.observers+1, "["+strings.Join(hops, ",")+"]", at.Unix()+int64(k), "["+strings.Join(keys, ",")+"]", obsFrame)
			} else {
				_, err = db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp, snr, resolved_path) VALUES (?, ?, ?, ?, 5, ?)`,
					id, k%c.observers+1, "["+strings.Join(hops, ",")+"]", at.Unix()+int64(k), "["+strings.Join(keys, ",")+"]")
			}
			if err != nil {
				b.Fatal(err)
			}
		}
	}
	msgs, _, err := db.getVisibleChannelMessages("Public", 200, 0, "", nil, known)
	if err != nil || len(msgs) != c.messages {
		b.Fatalf("got %d messages, %v", len(msgs), err)
	}
	if _, ok := msgs[0]["relayHashCount"]; !ok {
		b.Fatal("no figure")
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, err := db.getVisibleChannelMessages("Public", 200, 0, "", nil, known); err != nil {
			b.Fatal(err)
		}
	}
}

// #2067: the live figure of one busy message (200 copies by 40 observers,
// 6 two-byte hops each) per reception: "add" is a reception of a message
// whose tally the store holds (the usual case), "build" one whose tally it
// builds from all its copies (its first live reception after a start, or
// after its tally went).
//
//	go test -run '^$' -bench BenchmarkLiveRelayFields2067 -benchmem -count 6 .
func BenchmarkLiveRelayFields2067(b *testing.B) {
	nodes := make([]nodeInfo, 150)
	for n := range nodes {
		nodes[n] = nodeInfo{PublicKey: maBenchKey(n), Name: fmt.Sprint("R", n), Role: "repeater"}
	}
	pm := buildPrefixMap(nodes)
	grp := PayloadGRP_TXT
	flood := RouteFlood
	tx := &StoreTx{ID: 1, RawHex: "1546" + strings.Repeat("ab", 120), PayloadType: &grp, RouteType: &flood, routeMask: 2, routeMaskKnown: true}
	for k := 0; k < 200; k++ {
		// #2092: every copy with its own flood frame, as a current database stores it.
		tx.Observations = append(tx.Observations, &StoreObs{ID: k + 1, ObserverID: fmt.Sprint("obs", k%40), PathJSON: `["` + strings.Join(maBenchPath(1, k), `","`) + `"]`, wireRoute: RouteFlood + 1})
	}
	s := &PacketStore{}
	for _, c := range []struct {
		name  string
		reset bool
	}{{"add", false}, {"build", true}} {
		b.Run(c.name, func(b *testing.B) {
			s.hopTallies = liveHopTallies{}
			if _, ok := s.liveRelayFields(tx, tx.Observations[0], pm); !ok {
				b.Fatal("no count")
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if c.reset {
					s.hopTallies = liveHopTallies{}
				}
				s.liveRelayFields(tx, tx.Observations[i%200], pm)
			}
		})
	}
}
