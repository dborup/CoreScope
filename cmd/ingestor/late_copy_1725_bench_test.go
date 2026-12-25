package main

import (
	"fmt"
	"io"
	"log"
	"testing"
	"time"
)

// BenchmarkInsertTransmissionLateEarlierCopy1725 times the ingest of a
// second observer's copy of a known packet that carries an earlier time than
// the first copy: the write #1725 changes (it no longer runs an UPDATE of
// transmissions.first_seen). The first copy is inserted outside the timer.
func BenchmarkInsertTransmissionLateEarlierCopy1725(b *testing.B) {
	prev := log.Writer()
	log.SetOutput(io.Discard)
	b.Cleanup(func() { log.SetOutput(prev) }) // after the store's own cleanup closes it
	s := newTestStore(b)
	base := time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Second)
	copyOf := func(i int, observer string, at time.Time) *PacketData {
		return &PacketData{
			RawHex:      "0A00D69F",
			Timestamp:   at.Format(time.RFC3339),
			Hash:        fmt.Sprintf("bench1725-%09d", i),
			RouteType:   1,
			PayloadType: 4,
			ObserverID:  observer,
			PathJSON:    "[]",
			DecodedJSON: "{}",
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		at := base.Add(time.Duration(i%3600) * time.Second)
		b.StopTimer()
		if _, err := s.InsertTransmission(copyOf(i, "obs-first", at)); err != nil {
			b.Fatal(err)
		}
		late := copyOf(i, "obs-late", at.Add(-2*time.Minute))
		b.StartTimer()
		if _, err := s.InsertTransmission(late); err != nil {
			b.Fatal(err)
		}
	}
}
