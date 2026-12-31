package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// #2067: the message list read Channels asks for (200 messages) on a busy
// channel: each message heard 40 times by 8 observers, every observation a
// path of 6 hops resolved to repeaters out of 150 (8,000 observation rows
// with a resolved_path). Run on master and on this branch:
//
//	go test -run '^$' -bench BenchmarkChannelMessages2067 -benchmem -count 6 .
func BenchmarkChannelMessages2067(b *testing.B) {
	db := pinTestDB(b, true, false)
	for _, col := range []string{"snr REAL", "rssi REAL", "direction TEXT", "resolved_path TEXT"} {
		if _, err := db.conn.Exec(`ALTER TABLE observations ADD COLUMN ` + col); err != nil {
			b.Fatal(err)
		}
	}
	db.hasResolvedPathFlag.forceTrue()
	for i := 1; i <= 8; i++ {
		if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, ?, 'CPH')`, fmt.Sprintf("obs%d", i), fmt.Sprintf("O%d", i)); err != nil {
			b.Fatal(err)
		}
	}
	pk := func(n int) string { return fmt.Sprintf("%02x%062d", n%256, n) }
	frame := "1506" + strings.Repeat("ab", 120) // flood, 6 one-byte hops, 122 bytes
	for i := 0; i < 200; i++ {
		at := picChBase.Add(time.Duration(i) * time.Minute)
		res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
			VALUES (?, ?, ?, 1, 5, ?, 'Public')`, frame, fmt.Sprintf("bench%04d", i), at.Format(time.RFC3339),
			chanTextDecodedJSON("Public", "Ann", fmt.Sprintf("message %d", i)))
		if err != nil {
			b.Fatal(err)
		}
		id, _ := res.LastInsertId()
		for k := 0; k < 40; k++ {
			hops, keys := make([]string, 6), make([]string, 6)
			for h := 0; h < 6; h++ {
				n := (i*7 + k*3 + h*11) % 150
				hops[h] = fmt.Sprintf(`"%02x"`, n%256)
				keys[h] = `"` + pk(n) + `"`
			}
			if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp, snr, resolved_path) VALUES (?, ?, ?, ?, 5, ?)`,
				id, k%8+1, "["+strings.Join(hops, ",")+"]", at.Unix()+int64(k), "["+strings.Join(keys, ",")+"]"); err != nil {
				b.Fatal(err)
			}
		}
	}
	msgs, _, err := db.getVisibleChannelMessages("Public", 200, 0, "", nil)
	if err != nil || len(msgs) != 200 {
		b.Fatalf("got %d messages, %v", len(msgs), err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, err := db.getVisibleChannelMessages("Public", 200, 0, "", nil); err != nil {
			b.Fatal(err)
		}
	}
}
