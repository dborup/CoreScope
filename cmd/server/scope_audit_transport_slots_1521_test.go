package main

import (
	"fmt"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// #1521: one client sending ever new region= codes must not hold the
// transport view's build slots (#1469). A code the region filter does not
// offer is refused before a slot is taken; every offered code still builds.

// knownTransportRegions makes codes known the way an operator does, through
// the configured regions, so tests can ask for many distinct region keys.
func knownTransportRegions(s *Server, codes ...string) {
	if s.cfg.Regions == nil {
		s.cfg.Regions = map[string]string{}
	}
	for _, c := range codes {
		s.cfg.Regions[c] = c
	}
}

// AC (starvation): made-up region codes are refused without a build or a
// slot, even while the builds are free, so a client cycling them can neither
// fill the build slots nor push kept scans out. A visitor asking for a known
// region afterwards gets its build started, not "queued".
func TestScopeTransport1521UnknownRegionsTakeNoBuildOrSlot(t *testing.T) {
	f := slowTransportFixture(t, 5)
	s := f.s
	s.scopeTransport.requestWait = time.Millisecond
	var builds atomic.Int32
	release, wait := holdBuild(t)
	s.scopeTransport.buildHook = func() { builds.Add(1); wait() }
	for i := 0; i < 4*scopeTransportMaxScans; i++ {
		q := fmt.Sprintf("window=24h&region=Z%03d", i)
		if i%2 == 1 {
			q = fmt.Sprintf("window=1h&region=CPH,Z%03d", i) // a known code does not carry an unknown one
		}
		code, raw := getTransport(t, s, q)
		if code != 400 {
			t.Fatalf("%s: status %d %v, want 400", q, code, raw)
		}
		if msg := string(raw["error"]); !strings.Contains(msg, fmt.Sprintf("Z%03d", i)) {
			t.Fatalf("%s: error %s does not name the unknown code", q, msg)
		}
	}
	if n := builds.Load(); n != 0 {
		t.Fatalf("builds=%d for unknown regions", n)
	}
	if n := transportSlots(s); n != 0 {
		t.Fatalf("slots=%d for unknown regions", n)
	}
	for _, region := range []string{"CPH", "arn"} {
		code, raw := getTransport(t, s, "window=24h&region="+region)
		if code != 202 || decodePending(t, raw).Status != "building" {
			t.Fatalf("%s after the unknown codes: status %d %v, want 202 building", region, code, raw)
		}
	}
	release()
	s.scopeTransport.waitIdle()
	if code, raw := getTransport(t, s, "window=24h&region=CPH"); code != 200 {
		t.Fatalf("CPH after its build: status %d %v", code, raw)
	}
}

// AC (no new limit on normal use): every code /api/config/regions offers is
// accepted, in any case and spacing: observer IATAs (stored "arn " too) and
// configured regions without an observer, which still get their empty scan.
func TestScopeTransport1521EveryOfferedRegionIsAccepted(t *testing.T) {
	f := slowTransportFixture(t, 5)
	s := f.s
	s.cfg.Regions = map[string]string{"osl": "Oslo"}
	offered := s.effectiveRegions()
	if len(offered) != 3 {
		t.Fatalf("offered regions %v, want CPH, arn and osl", offered)
	}
	codes := make([]string, 0, len(offered))
	for code := range offered {
		codes = append(codes, code)
		r := f.mustGet("window=24h&region=" + strings.ToLower(strings.TrimSpace(code)) + ",%20")
		if r.Population.RegionObservers == nil {
			t.Fatalf("%s: no region filter applied", code)
		}
	}
	if r := f.mustGet("window=1h&region=" + url.QueryEscape(strings.Join(codes, ","))); len(r.Region) != 3 {
		t.Fatalf("all offered regions at once: region %v", r.Region)
	}
	if r := f.mustGet("window=7d&region=OSL"); *r.Population.RegionObservers != 0 || len(r.Rows) != 0 {
		t.Fatalf("configured region without observers: %+v", r.Population)
	}
}

// A region check that cannot read the observers fails the request instead of
// refusing every observer region as unknown.
func TestScopeTransport1521RegionLookupErrorIs500(t *testing.T) {
	f := slowTransportFixture(t, 5)
	if _, err := f.s.db.conn.Exec("DROP TABLE observers"); err != nil {
		t.Fatal(err)
	}
	if code, raw := getTransport(t, f.s, "window=24h&region=CPH"); code != 500 {
		t.Fatalf("status %d %v, want 500", code, raw)
	}
	if n := transportSlots(f.s); n != 0 {
		t.Fatalf("slots=%d", n)
	}
}

// A kept key is not checked again: a request served from its scan reads
// nothing for the region check (here, the observers are gone entirely).
func TestScopeTransport1521KeptKeySkipsTheRegionLookup(t *testing.T) {
	f := slowTransportFixture(t, 5)
	f.mustGet("window=24h&region=CPH")
	if _, err := f.s.db.conn.Exec("DROP TABLE observers"); err != nil {
		t.Fatal(err)
	}
	if code, raw := getTransport(t, f.s, "window=24h&region=cph&scope=dk"); code != 200 {
		t.Fatalf("kept key: status %d %v", code, raw)
	}
}
