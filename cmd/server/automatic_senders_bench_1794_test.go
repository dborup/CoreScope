package main

import (
	"fmt"
	"testing"
	"time"
)

// #1794 performance: the 7-day rebuild when every message was decrypted
// here, so each event is keyed on its sender (an Origin hash per event) and
// each sender entry counts its first repeaters. Same synthetic week as
// BenchmarkAutomaticSendersSevenDayRebuild1645, with a made-up sender name
// per first repeater and channel.
func asSynthWeekDecrypted(seed int64) []asRecord {
	recs := asSynthWeek(seed)
	done := map[*asTxFacts]bool{}
	for i := range recs {
		fx := recs[i].fx
		if done[fx] || recs[i].hopW == 0 {
			continue
		}
		done[fx] = true
		fx.decrypted, fx.chanName = true, fmt.Sprintf("#c%02x", fx.channel)
		fx.sender = fmt.Sprintf("P-%X-%02x", recs[i].hop[:recs[i].hopW], fx.channel)
	}
	return recs
}

func BenchmarkAutomaticSendersSevenDayRebuildDecrypted1794(b *testing.B) {
	recs := asSynthWeekDecrypted(1)
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	now := asT0.Add(8 * 24 * time.Hour)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w, _ := newASWorker(cfg, func() time.Time { return now })
		in := append([]asRecord(nil), recs...)
		w.feedAll(in)
		w.advance(recs[len(recs)-1].ts)
	}
}
