package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// propCoMovingWorstStore is the co-moving worst case of the #1228 review:
// a node X and its relay neighbour N under 100 km, each with deg long edges
// in the same hours to far ends spread along a line in different
// directions (X's to the north, N's to the south), so no far end of X is
// near one of N's and the co-moving test can never stop early. With
// deg = 2,499 the two nodes hold 4,998 edges, just under propEdgeCap.
func propCoMovingWorstStore(deg, hours int) *PacketStore {
	return propCoMovingLineStore(deg, hours, 53.5)
}

// propCoMovingLineStore is propCoMovingWorstStore with N's far ends on the
// line at latitude nLat (X's are at 60.5): 59.5 puts every far end of N
// 111 km from the nearest of X's, 59.6 just over 100 km (#1228 re-review
// finding 1): no pair is near, but every pair is close to the threshold.
func propCoMovingLineStore(deg, hours int, nLat float64) *PacketStore {
	return propCoMovingLine(deg, hours, nLat, false)
}

// propCoMovingLine builds the line stores; with locals every far end has a
// relay neighbour 1 km north in each hour, so it is never suspect itself
// and only X's and N's verdicts decide the suspect list.
func propCoMovingLine(deg, hours int, nLat float64, locals bool) *PacketStore {
	x := nodeInfo{PublicKey: propKey("f000"), Name: "X", Role: "repeater", Lat: 57.0, Lon: 10.0, HasGPS: true}
	n := nodeInfo{PublicKey: propKey("f001"), Name: "N", Role: "repeater", Lat: 57.1, Lon: 10.0, HasGPS: true}
	nodes := []nodeInfo{x, n}
	far := func(i int, lat float64) nodeInfo {
		p := fmt.Sprintf("%04x", 0x1000+i)
		// a line ~2,000 km long, 300+ km from X and N
		return nodeInfo{PublicKey: propKey(p), Name: "F" + p, Role: "repeater", Lat: lat, Lon: 0.0 + 20.0*float64(i%deg)/float64(deg), HasGPS: true}
	}
	for i := 0; i < deg; i++ {
		nodes = append(nodes, far(i, 60.5), far(deg+i, nLat))
	}
	if locals {
		for i := 0; i < 2*deg; i++ {
			l := far(2*deg+i, 0)
			l.Lat, l.Lon = nodes[2+i].Lat+0.01, nodes[2+i].Lon
			nodes = append(nodes, l)
		}
	}
	s, r := propTestStore(nodes, nil)
	id := 0
	add := func(at time.Time, prefixes ...string) {
		id++
		path := `["` + strings.ToUpper(strings.Join(prefixes, `","`)) + `"]`
		s.prop.addTx(r, propTx(id, RouteFlood, at, propObs("x", path)))
	}
	for h := 0; h < hours; h++ {
		at := propTestNow.Add(-time.Duration(2+h) * time.Hour)
		add(at, "f000", "f001")
		for i := 0; i < deg; i++ {
			add(at, fmt.Sprintf("%04x", 0x1000+i), "f000")
			add(at, fmt.Sprintf("%04x", 0x1000+deg+i), "f001")
		}
		for i := 0; locals && i < 2*deg; i++ {
			add(at, fmt.Sprintf("%04x", 0x1000+2*deg+i), nodes[2+i].PublicKey[:4])
		}
	}
	return s
}

// The co-moving worst case per request (review finding 1 of #1228).
//
//	go test -run '^$' -bench 'Propagation_1228_CoMovingWorst' -benchmem ./cmd/server/
func BenchmarkPropagation_1228_CoMovingWorst(b *testing.B) {
	for _, deg := range []int{1000, 2499} {
		s := propCoMovingWorstStore(deg, 4)
		b.Run(fmt.Sprintf("deg=%d", deg), func(b *testing.B) {
			var resp PropagationResponse
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				resp = s.GetPropagation(propMaxHours)
			}
			b.StopTimer()
			b.ReportMetric(float64(len(s.prop.edges)), "edges")
			b.ReportMetric(float64(len(resp.SuspectEdges)), "suspect")
		})
	}
}

// The co-moving case of the #1228 re-review (finding 1): N's far ends 111
// km (lat 59.5) or just over 100 km (lat 59.6) from X's, so every pair is
// a candidate of the grid and none is near.
//
//	go test -run '^$' -bench 'Propagation_1228_CoMovingLine' -benchmem ./cmd/server/
func BenchmarkPropagation_1228_CoMovingLine(b *testing.B) {
	for _, lat := range []float64{59.5, 59.6} {
		for _, deg := range []int{1000, 2499} {
			s := propCoMovingLineStore(deg, 4, lat)
			b.Run(fmt.Sprintf("lat=%.1f/deg=%d", lat, deg), func(b *testing.B) {
				var resp PropagationResponse
				b.ReportAllocs()
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					resp = s.GetPropagation(propMaxHours)
				}
				b.StopTimer()
				b.ReportMetric(float64(len(resp.SuspectEdges)), "suspect")
			})
		}
	}
}
