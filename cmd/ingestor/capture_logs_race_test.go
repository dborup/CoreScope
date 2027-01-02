package main

import (
	"log"
	"sync"
	"testing"
)

// A goroutine left over from an earlier test (an MQTT reconnect loop) can
// still call log.Printf while a later test reads the captured buffer. The
// captured buffer must be safe for that (#2137): run with -race.
func TestCaptureLogs_ConcurrentWriteAndReadIsRaceFree(t *testing.T) {
	buf := captureLogs(t)
	var wg sync.WaitGroup
	stop := make(chan struct{})
	first := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		log.Printf("late line from a leftover goroutine")
		close(first)
		for {
			select {
			case <-stop:
				return
			default:
				log.Printf("late line from a leftover goroutine")
			}
		}
	}()
	<-first
	for i := 0; i < 200; i++ {
		_ = buf.String()
		_ = logContains(buf, "late line")
	}
	close(stop)
	wg.Wait()
	if !logContains(buf, "late line") {
		t.Fatal("captured buffer lost the logged line")
	}
}
