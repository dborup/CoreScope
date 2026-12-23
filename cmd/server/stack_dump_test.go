package main

import (
	"runtime"
	"strings"
	"sync"
	"testing"
)

// fullStackDump returns the stack dump of every goroutine, growing the
// buffer until runtime.Stack no longer fills it. A fixed buffer cuts the dump
// off once enough goroutines are alive (leftovers from earlier tests in a
// single-process run), and the frame a test waits for can then be missing.
func fullStackDump() string {
	buf := make([]byte, 1<<16)
	for {
		n := runtime.Stack(buf, true)
		if n < len(buf) {
			return string(buf[:n])
		}
		buf = make([]byte, 2*len(buf))
	}
}

// stackDump1532Park is the innermost frame of every filler goroutine in
// TestFullStackDumpNotTruncated_1532, so it appears once per goroutine.
//
//go:noinline
func stackDump1532Park(parked *sync.WaitGroup, release <-chan struct{}) {
	parked.Done()
	<-release
}

//go:noinline
func stackDump1532Deep(depth int, parked *sync.WaitGroup, release <-chan struct{}) {
	if depth == 0 {
		stackDump1532Park(parked, release)
		return
	}
	stackDump1532Deep(depth-1, parked, release)
}

// With enough deep goroutines alive the dump passes 1 MiB, the size of the
// old fixed buffer in allStacks413 and distSnapWaitParked. fullStackDump must
// still return every goroutine (#1532).
func TestFullStackDumpNotTruncated_1532(t *testing.T) {
	const goroutines, depth = 300, 200
	release := make(chan struct{})
	var parked, done sync.WaitGroup
	parked.Add(goroutines)
	done.Add(goroutines)
	for i := 0; i < goroutines; i++ {
		go func() {
			defer done.Done()
			stackDump1532Deep(depth, &parked, release)
		}()
	}
	defer func() { close(release); done.Wait() }()
	parked.Wait()

	dump := fullStackDump()
	if len(dump) <= 1<<20 && strings.Count(dump, ".stackDump1532Park(") == goroutines {
		t.Fatalf("fixture too small: dump is %d bytes, want over 1 MiB", len(dump))
	}
	if got := strings.Count(dump, ".stackDump1532Park("); got != goroutines {
		t.Fatalf("dump of %d bytes holds %d of %d parked goroutines; it was cut off", len(dump), got, goroutines)
	}
}
