package main

// #1033 item 6: hop statistics follow the firmware's path limits.
//
// Firmware (MeshCore):
//   - path_len packs the hash size in bits 6-7 and the hop count in bits
//     0-5 (src/Packet.h:79-81), and a path is valid only while
//     hash_count * hash_size <= MAX_PATH_SIZE = 64 bytes
//     (src/Packet.cpp:13-18, src/MeshCore.h:22). So a travelled path is at
//     most 63 one-byte, 32 two-byte or 21 three-byte hops.
//   - A TRACE carries its planned route in the payload; the header path
//     holds one SNR byte per hop that actually forwarded it
//     (src/Mesh.cpp:42-66). Hop statistics count those completed hops.

import (
	"fmt"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"
)

// hopList returns n hops of width bytes each, as path_json hex strings.
// Each hop is distinct so the topology's hopFreq can tell them apart.
func hopList(n, width int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("%0*x", width*2, i+1)
	}
	return out
}

func pathJSONOf(hops []string) string {
	if len(hops) == 0 {
		return "[]"
	}
	return `["` + strings.Join(hops, `","`) + `"]`
}

// floodTx is a GRP_TXT flood (header 0x15) whose path_json lists hops.
func floodTx(id int, hops []string) *StoreTx {
	pt, rt := PayloadGRP_TXT, RouteFlood
	return &StoreTx{
		ID: id, Hash: fmt.Sprintf("hop1033-%d", id), FirstSeen: "2026-12-10T12:00:00Z",
		PayloadType: &pt, RouteType: &rt, RawHex: "1500",
		ObserverID: "obs1", ObserverName: "Obs 1", PathJSON: pathJSONOf(hops),
	}
}

// traceTx is a DIRECT TRACE (header 0x26) whose payload plans `planned`
// 1-byte hops and whose header path holds `completed` SNR bytes. path_json
// is the planned route, as the ingestor stores it for TRACE.
func traceTx(id int, planned []string, completed int) *StoreTx {
	pt, rt := PayloadTRACE, RouteDirect
	raw := fmt.Sprintf("26%02x", completed) + strings.Repeat("10", completed) +
		"0102030405060708" + "00" + strings.Join(planned, "")
	return &StoreTx{
		ID: id, Hash: fmt.Sprintf("hop1033-%d", id), FirstSeen: "2026-12-10T12:00:00Z",
		PayloadType: &pt, RouteType: &rt, RawHex: raw,
		ObserverID: "obs1", ObserverName: "Obs 1", PathJSON: pathJSONOf(planned),
	}
}

func TestHopStatsPathFirmwareLimits_1033(t *testing.T) {
	cases := []struct {
		name  string
		hops  []string
		count int // 0 = skipped / no hops
	}{
		{"1-byte, 3 hops", hopList(3, 1), 3},
		{"1-byte, 63 hops (limit)", hopList(63, 1), 63},
		{"1-byte, 64 hops (over the 6-bit count)", hopList(64, 1), 0},
		{"2-byte, 2 hops", hopList(2, 2), 2},
		{"2-byte, 32 hops (64 bytes, limit)", hopList(32, 2), 32},
		{"2-byte, 33 hops (66 bytes)", hopList(33, 2), 0},
		{"2-byte, 37 hops (legacy fixture tx 465)", hopList(37, 2), 0},
		{"3-byte, 4 hops", hopList(4, 3), 4},
		{"3-byte, 21 hops (63 bytes, limit)", hopList(21, 3), 21},
		{"3-byte, 22 hops (66 bytes)", hopList(22, 3), 0},
		{"no path", nil, 0},
	}
	for i, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := hopStatsPath(floodTx(i+1, c.hops))
			if len(got) != c.count {
				t.Fatalf("hop count = %d, want %d", len(got), c.count)
			}
			if c.count > 0 && !reflect.DeepEqual(got, c.hops) {
				t.Fatalf("hops = %v, want %v", got, c.hops)
			}
		})
	}
}

func TestHopStatsPathTraceCountsCompletedHops_1033(t *testing.T) {
	planned := hopList(116, 1)

	got := hopStatsPath(traceTx(1, planned, 5))
	if !reflect.DeepEqual(got, planned[:5]) {
		t.Fatalf("TRACE 116 planned / 5 completed: hops = %v, want the first 5 planned %v", got, planned[:5])
	}

	if got := hopStatsPath(traceTx(2, planned, 0)); len(got) != 0 {
		t.Fatalf("TRACE with no completed hop: hops = %v, want none", got)
	}

	short := hopList(3, 1)
	if got := hopStatsPath(traceTx(3, short, 3)); !reflect.DeepEqual(got, short) {
		t.Fatalf("TRACE that reached the end: hops = %v, want %v", got, short)
	}

	// More SNR bytes than planned hops cannot come from the firmware.
	if got := hopStatsPath(traceTx(4, short, 4)); len(got) != 0 {
		t.Fatalf("TRACE with more completed than planned hops: hops = %v, want skipped", got)
	}

	// Without the frame the completed count is unknown: skipped.
	noRaw := traceTx(5, planned, 5)
	noRaw.RawHex = ""
	if got := hopStatsPath(noRaw); len(got) != 0 {
		t.Fatalf("TRACE without raw_hex: hops = %v, want skipped", got)
	}

	// The returned slice must not let a caller's append write into the
	// cached planned route.
	tx := traceTx(6, planned, 5)
	_ = append(hopStatsPath(tx), "ff")
	if p := txGetParsedPath(tx); p[5] != planned[5] {
		t.Fatalf("append on the TRACE hops overwrote the cached path: %v", p[:6])
	}
}

// hopStatsFixture: two normal floods (3 and 2 hops), a TRACE with 116
// planned and 5 completed hops, and a legacy 37 x 2-byte path.
func hopStatsFixture() []*StoreTx {
	return []*StoreTx{
		floodTx(1, []string{"a1", "b1", "c1"}),
		floodTx(2, []string{"a1", "b1"}),
		traceTx(3, hopList(116, 1), 5),
		floodTx(4, hopList(37, 2)),
	}
}

func TestTopologyHopStatsFollowFirmware_1033(t *testing.T) {
	s := newTieOrderStore(hopStatsFixture())
	r := s.computeAnalyticsTopology("", "", TimeWindow{})

	if got := r["maxHops"]; got != 5 {
		t.Errorf("maxHops = %v, want 5 (TRACE completed hops, legacy path skipped)", got)
	}
	if got := r["avgHops"].(float64); math.Abs(got-10.0/3.0) > 1e-9 {
		t.Errorf("avgHops = %v, want %v ((3+2+5)/3)", got, 10.0/3.0)
	}
	if got := r["medianHops"]; got != 3 {
		t.Errorf("medianHops = %v, want 3", got)
	}
	dist := map[int]int{}
	for _, e := range r["hopDistribution"].([]map[string]interface{}) {
		dist[e["hops"].(int)] = e["count"].(int)
	}
	if want := map[int]int{2: 1, 3: 1, 5: 1}; !reflect.DeepEqual(dist, want) {
		t.Errorf("hopDistribution = %v, want %v", dist, want)
	}

	// hopFreq / pairFreq use the same hops: a planned-but-not-completed
	// TRACE hop and the legacy path's hops are not counted.
	hops := map[string]bool{}
	for _, e := range r["topRepeaters"].([]map[string]interface{}) {
		hops[e["hop"].(string)] = true
	}
	for _, h := range hopList(5, 1) {
		if !hops[h] {
			t.Errorf("completed TRACE hop %q missing from topRepeaters", h)
		}
	}
	for _, h := range []string{"06", "74", "0025"} {
		if hops[h] {
			t.Errorf("hop %q counted in topRepeaters; want only completed TRACE hops and valid paths", h)
		}
	}
	for _, e := range r["topPairs"].([]map[string]interface{}) {
		if e["hopA"] == "05" && e["hopB"] == "06" {
			t.Errorf("pair 05|06 counted; the TRACE never completed hop 06")
		}
	}
}

func TestAvgHopsOfFollowsFirmware_1033(t *testing.T) {
	got, ok := avgHopsOf(hopStatsFixture())
	if !ok || got != 3 { // round((3+2+5)/3)
		t.Fatalf("avgHopsOf = %d, %v; want 3, true", got, ok)
	}
	if _, ok := avgHopsOf([]*StoreTx{floodTx(1, hopList(37, 2)), traceTx(2, hopList(9, 1), 0)}); ok {
		t.Fatal("avgHopsOf over only invalid and zero-completed paths reported hop data")
	}
}

// The DAGI area hop averages count through the same helper: a 64-hop path
// (over the 6-bit hop count) is left out of avgHopsHeard and avgHopsRelayed.
func TestDagiAreaHopAveragesFollowFirmware_1033(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	both := []obs1002{obsNamed(n1002AarC), obsNamed(n1002AarN)}
	w.addTx(30*time.Minute, 2, both, n1002AarC)
	w.addTx(40*time.Minute, 64, both, n1002AarC)
	r := w.overview("kommune=0751").Row
	if r.Heard != 2 {
		t.Fatalf("Aarhus heard %d, want 2 (the invalid path still counts as heard)", r.Heard)
	}
	if r.AvgHopsHeard == nil || *r.AvgHopsHeard != 2 {
		t.Errorf("avg hops heard %v, want 2 (the 64-hop path is skipped)", fmtFloatPtr(r.AvgHopsHeard))
	}
	if r.AvgHopsRelayed == nil || *r.AvgHopsRelayed != 2 {
		t.Errorf("avg hops relayed %v, want 2 (the 64-hop path is skipped)", fmtFloatPtr(r.AvgHopsRelayed))
	}
}

func fmtFloatPtr(p *float64) string {
	if p == nil {
		return "nil"
	}
	return fmt.Sprint(*p)
}
