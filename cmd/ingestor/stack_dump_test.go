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
//
// A copy of fullStackDump in cmd/server/stack_dump_test.go (#1532): the two
// commands are separate Go modules and test files cannot be shared.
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

// stackDump1558Park is the innermost frame of every filler goroutine in
// TestFullStackDumpNotTruncated_1558, so it appears once per goroutine.
//
//go:noinline
func stackDump1558Park(parked *sync.WaitGroup, release <-chan struct{}) {
	parked.Done()
	<-release
}

//go:noinline
func stackDump1558Deep(depth int, parked *sync.WaitGroup, release <-chan struct{}) {
	if depth == 0 {
		stackDump1558Park(parked, release)
		return
	}
	stackDump1558Deep(depth-1, parked, release)
}

// With enough deep goroutines alive the dump passes 1 MiB, the size of the
// old fixed buffer in goroutineRunning. fullStackDump must still return every
// goroutine, or goroutineRunning can answer "not running" for a goroutine that
// runs (#1558).
func TestFullStackDumpNotTruncated_1558(t *testing.T) {
	const goroutines, depth = 300, 200
	release := make(chan struct{})
	var parked, done sync.WaitGroup
	parked.Add(goroutines)
	done.Add(goroutines)
	for i := 0; i < goroutines; i++ {
		go func() {
			defer done.Done()
			stackDump1558Deep(depth, &parked, release)
		}()
	}
	defer func() { close(release); done.Wait() }()
	parked.Wait()

	dump := fullStackDump()
	if len(dump) <= 1<<20 && strings.Count(dump, ".stackDump1558Park(") == goroutines {
		t.Fatalf("fixture too small: dump is %d bytes, want over 1 MiB", len(dump))
	}
	if got := strings.Count(dump, ".stackDump1558Park("); got != goroutines {
		t.Fatalf("dump of %d bytes holds %d of %d parked goroutines; it was cut off", len(dump), got, goroutines)
	}
	// The fillers are closures of this test, so their stacks hold ".TestFullStackDumpNotTruncated_1558.func1".
	if !goroutineRunning("TestFullStackDumpNotTruncated_1558") {
		t.Fatal("goroutineRunning does not see the parked goroutines")
	}
}
