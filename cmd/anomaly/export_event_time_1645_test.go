package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/anomaly"
)

// #1645: `export -event-time median` writes the lower median of the
// observations within -settle as a line's time; the default is unchanged.
func eventTimeFixture(t *testing.T) *fixtureDB {
	t.Helper()
	f := newFixtureDB(t, false)
	p := grpPayload(0x0a, 20)
	// three observers within the 10 s settle window, at +0, +4 and +8 s
	f.tx(fxHash(1), frameHex(1, 5, 1, nil, p), 5,
		relay(fxAt(time.Minute), 1, 5, 1, []byte{0xdd}, p),
		relay(fxAt(time.Minute+4*time.Second), 1, 5, 1, []byte{0xdd}, p),
		relay(fxAt(time.Minute+8*time.Second), 1, 5, 1, []byte{0xdd}, p))
	return f
}

func exportedTimes(t *testing.T, out []byte) []time.Time {
	t.Helper()
	var ts []time.Time
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		var r anomaly.ReplayRecord
		if err := json.Unmarshal([]byte(l), &r); err != nil {
			t.Fatal(err)
		}
		ts = append(ts, r.Time)
	}
	return ts
}

func TestExportEventTimeMedian1645(t *testing.T) {
	f := eventTimeFixture(t)
	opt := fxOptions(f.path)
	got, _ := runExportTo(t, opt)
	if ts := exportedTimes(t, got); len(ts) != 1 || !ts[0].Equal(fxAt(time.Minute)) {
		t.Fatalf("default: %v, want the earliest %v", ts, fxAt(time.Minute))
	}
	opt.EventTime = anomaly.EventTimeMedian
	got, _ = runExportTo(t, opt)
	if ts := exportedTimes(t, got); len(ts) != 1 || !ts[0].Equal(fxAt(time.Minute+4*time.Second)) {
		t.Fatalf("median: %v, want %v", ts, fxAt(time.Minute+4*time.Second))
	}
}

func TestExportEventTimeFlag1645(t *testing.T) {
	f := eventTimeFixture(t)
	dir := t.TempDir()
	var stdout, stderr bytes.Buffer
	out := filepath.Join(dir, "median.jsonl")
	if code := run(exportArgs(f.path, out, "-event-time", "median"), nil, &stdout, &stderr); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	b, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if ts := exportedTimes(t, b); len(ts) != 1 || !ts[0].Equal(fxAt(time.Minute+4*time.Second)) {
		t.Fatalf("-event-time median: %v", ts)
	}
	// the default flag value leaves the bytes as before
	def := filepath.Join(dir, "default.jsonl")
	if code := run(exportArgs(f.path, def), nil, &stdout, &stderr); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	earliest := filepath.Join(dir, "earliest.jsonl")
	if code := run(exportArgs(f.path, earliest, "-event-time", "earliest"), nil, &stdout, &stderr); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	if fileSum(t, def) != fileSum(t, earliest) {
		t.Fatal("-event-time earliest must equal the default output")
	}
	stderr.Reset()
	if code := run(exportArgs(f.path, filepath.Join(dir, "x.jsonl"), "-event-time", "mean"), nil, &stdout, &stderr); code != exitUsage {
		t.Fatalf("an unknown -event-time must be a usage error, got %d", code)
	}
}
