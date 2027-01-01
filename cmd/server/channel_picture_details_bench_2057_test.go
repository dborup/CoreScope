package main

import (
	"fmt"
	"testing"
	"time"
)

// #2057: the message list read with 200 messages, 20 of them pictures, each
// heard 12 times by 6 observers (2,400 observation rows), the page size
// Channels asks for. Run on master and on this branch:
//
//	go test -run '^$' -bench BenchmarkChannelMessages2057 -benchmem -count 5 .
func BenchmarkChannelMessages2057(b *testing.B) {
	db := pinTestDB(b, true, false)
	for _, col := range []string{"snr REAL", "rssi REAL", "direction TEXT"} {
		if _, err := db.conn.Exec(`ALTER TABLE observations ADD COLUMN ` + col); err != nil {
			b.Fatal(err)
		}
	}
	for i := 1; i <= 6; i++ {
		if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, ?, 'CPH')`, fmt.Sprintf("obs%d", i), fmt.Sprintf("O%d", i)); err != nil {
			b.Fatal(err)
		}
	}
	frame := make([]byte, 178) // an 89-byte frame
	for i := range frame {
		frame[i] = 'a'
	}
	for i := 0; i < 200; i++ {
		at := picChBase.Add(time.Duration(i) * time.Minute)
		pt, ch, dj := 5, interface{}("Public"), chanTextDecodedJSON("Public", "Ann", fmt.Sprintf("message %d", i))
		if i%10 == 0 {
			pt, ch, dj = 6, nil, pictureDecodedJSON("public", "Bo")
		}
		res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
			VALUES (?, ?, ?, 1, ?, ?, ?)`, string(frame), fmt.Sprintf("bench%04d", i), at.Format(time.RFC3339), pt, dj, ch)
		if err != nil {
			b.Fatal(err)
		}
		id, _ := res.LastInsertId()
		for k := 0; k < 12; k++ {
			if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp, snr) VALUES (?, ?, ?, ?, 5)`,
				id, k%6+1, fmt.Sprintf(`["%02x"]`, k), at.Unix()+int64(k)); err != nil {
				b.Fatal(err)
			}
		}
	}
	db.channelPictures = newChannelPictureIndex()
	msgs, _, err := db.getVisibleChannelMessages("Public", 200, 0, "", nil, nil)
	if err != nil || len(msgs) != 200 {
		b.Fatalf("got %d messages, %v", len(msgs), err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, err := db.getVisibleChannelMessages("Public", 200, 0, "", nil, nil); err != nil {
			b.Fatal(err)
		}
	}
}
