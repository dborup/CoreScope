package main

import (
	"fmt"
	"testing"
	"time"
)

// #2101: the cost of keeping the index by time and then id, at the real
// limits: channelPictureIndexMax pictures in total, channelPictureChannelMax
// per channel.

// picOrderBenchDB holds nCh channels of per pictures each, times rising
// with the id, in a database with the production indexes.
func picOrderBenchDB(b *testing.B, nCh, per int) *DB {
	b.Helper()
	db := pinTestDB(b, true, false)
	tx, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	for i := 0; i < nCh*per; i++ {
		at := picChBase.Add(time.Duration(i) * time.Second)
		ch := fmt.Sprintf("#c%d", i%nCh)
		if _, err := tx.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
			VALUES ('1500AA', ?, ?, 1, 6, ?)`, fmt.Sprintf("h%d", i), at.Format(time.RFC3339), pictureDecodedJSON(ch, "S")); err != nil {
			b.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	return db
}

// BenchmarkChannelPictures2101_Rebuild reads every picture from the start
// (the 10-minute rebuild, and the first use): 12 channels of 2,500 rows,
// 30,000 in all, so both limits cut.
func BenchmarkChannelPictures2101_Rebuild(b *testing.B) {
	db := picOrderBenchDB(b, 12, 2500)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		idx := newChannelPictureIndex()
		if err := idx.refresh(db.conn); err != nil {
			b.Fatal(err)
		}
		if idx.n != channelPictureIndexMax {
			b.Fatalf("held %d", idx.n)
		}
	}
}

// BenchmarkChannelPictures2101_InsertWhenFull is the ordinary insert: one
// new picture into an index that is full in total and in its channel.
func BenchmarkChannelPictures2101_InsertWhenFull(b *testing.B) {
	db := picOrderBenchDB(b, 10, 2000)
	idx := newChannelPictureIndex()
	if err := idx.refresh(db.conn); err != nil {
		b.Fatal(err)
	}
	if idx.n != channelPictureIndexMax {
		b.Fatalf("held %d", idx.n)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		at := picChBase.Add(time.Duration(1e6+i) * time.Second)
		if _, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
			VALUES ('1500AA', ?, ?, 1, 6, ?)`, fmt.Sprintf("n%d", i), at.Format(time.RFC3339), pictureDecodedJSON("#c3", "S")); err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
		if err := idx.refresh(db.conn); err != nil {
			b.Fatal(err)
		}
	}
}

// BenchmarkChannelPictures2101_ChannelList is the channel list query (no
// pictures) over 300 channels of 100 text messages each.
func BenchmarkChannelPictures2101_ChannelList(b *testing.B) {
	db := pinTestDB(b, true, false)
	tx, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	for i := 0; i < 30000; i++ {
		at := picChBase.Add(time.Duration(i) * time.Second)
		ch := fmt.Sprintf("#c%d", i%300)
		if _, err := tx.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
			VALUES ('1500AA', ?, ?, 1, 5, ?, ?)`, fmt.Sprintf("h%d", i), at.Format(time.RFC3339), chanTextDecodedJSON(ch, "S", "hi"), ch); err != nil {
			b.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		e, err := db.queryChannels("")
		if err != nil || len(e.channels) != 300 {
			b.Fatal(err, len(e.channels))
		}
	}
}
