package main

import (
	"context"
	"fmt"
	"testing"
	"time"
)

// AC (test gap): a new key is checked against the build bound before room is
// made for it. With every slot taken (finished scans plus maxBuilds running)
// it answers queued and evicts nothing; checking makeRoom first would throw a
// finished scan away for a key that cannot build anyway.
func TestScopeTransport1521QueuedKeyEvictsNoKeptScan(t *testing.T) {
	const maxSlots, maxBuilds = 8, 2
	b := scopeAuditBuilder[ScopeAuditResponse]{maxSlots: maxSlots, maxBuilds: maxBuilds, requestWait: time.Millisecond}
	t.Cleanup(b.waitIdle) // before holdBuild: cleanups run last in, first out
	release, wait := holdBuild(t)
	ready := func(context.Context, time.Time) (*ScopeAuditResponse, error) { return &ScopeAuditResponse{}, nil }
	held := func(context.Context, time.Time) (*ScopeAuditResponse, error) {
		wait()
		return &ScopeAuditResponse{}, nil
	}
	for i := 0; i < maxSlots-maxBuilds; i++ {
		if v := b.serve(context.Background(), fmt.Sprintf("done%d", i), ready); v.report == nil {
			t.Fatalf("done%d: %+v", i, v)
		}
	}
	for i := 0; i < maxBuilds; i++ {
		if v := b.serve(context.Background(), fmt.Sprintf("run%d", i), held); !v.building {
			t.Fatalf("run%d: %+v", i, v)
		}
	}
	if v := b.serve(context.Background(), "new", ready); !v.queued || v.building || v.report != nil {
		t.Fatalf("new: %+v, want queued", v)
	}
	b.mu.Lock()
	n := len(b.slots)
	var lost []string
	for i := 0; i < maxSlots-maxBuilds; i++ {
		if _, ok := b.slots[fmt.Sprintf("done%d", i)]; !ok {
			lost = append(lost, fmt.Sprintf("done%d", i))
		}
	}
	_, took := b.slots["new"]
	b.mu.Unlock()
	if len(lost) > 0 || took || n != maxSlots {
		t.Fatalf("slots=%d, evicted %v, queued key took a slot: %v", n, lost, took)
	}
	release()
}
