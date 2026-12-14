package main

import (
	"context"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"
)

// propDestPoint is the point d km from (lat, lon) at bearing deg on
// haversineKm's sphere (R = 6371 km).
func propDestPoint(lat, lon, d, deg float64) (float64, float64) {
	const rad = math.Pi / 180
	p1, l1, th, dl := lat*rad, lon*rad, deg*rad, d/6371
	p2 := math.Asin(math.Sin(p1)*math.Cos(dl) + math.Cos(p1)*math.Sin(dl)*math.Cos(th))
	l2 := l1 + math.Atan2(math.Sin(th)*math.Sin(dl)*math.Cos(p1), math.Cos(dl)-math.Sin(p1)*math.Sin(p2))
	return p2 / rad, l2 / rad
}

// propCoMovingCircleStore is the co-moving case of the #1228 round-3
// review (finding 1): X (57,10) and its relay neighbour N (57.1,10), each
// with deg long edges in the same hours. X's far ends are distinct nodes
// at one position P = (60.5, 10); N's lie on a circle of radius d km
// around P. No pair is near, and every box of N's far-end tree straddles
// the 100 km sphere around P, so each of X's edges walks the whole tree.
func propCoMovingCircleStore(deg, hours int, d float64) *PacketStore {
	x := nodeInfo{PublicKey: propKey("f000"), Name: "X", Role: "repeater", Lat: 57.0, Lon: 10.0, HasGPS: true}
	n := nodeInfo{PublicKey: propKey("f001"), Name: "N", Role: "repeater", Lat: 57.1, Lon: 10.0, HasGPS: true}
	nodes := []nodeInfo{x, n}
	for i := 0; i < deg; i++ {
		p := fmt.Sprintf("%04x", 0x1000+i)
		nodes = append(nodes, nodeInfo{PublicKey: propKey(p), Name: "F" + p, Role: "repeater", Lat: 60.5, Lon: 10.0, HasGPS: true})
		q := fmt.Sprintf("%04x", 0x1000+deg+i)
		lat, lon := propDestPoint(60.5, 10.0, d, 360*float64(i)/float64(deg))
		nodes = append(nodes, nodeInfo{PublicKey: propKey(q), Name: "F" + q, Role: "repeater", Lat: lat, Lon: lon, HasGPS: true})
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
	}
	return s
}

// The round-3 review's circle case per request: after the first request of
// an index generation the verdicts come from the cache, so this is the
// per-request cost; _JudgePrecompute is the one-off cost per generation.
//
//	go test -run '^$' -bench 'Propagation_1228_CoMovingCircle' -benchmem ./cmd/server/
func BenchmarkPropagation_1228_CoMovingCircle(b *testing.B) {
	for _, d := range []float64{100.0003, 101} {
		for _, deg := range []int{1000, 2499} {
			s := propCoMovingCircleStore(deg, 4, d)
			b.Run(fmt.Sprintf("d=%g/deg=%d", d, deg), func(b *testing.B) {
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
}

// The one-off judgement per index generation and hour (serve with
// the shared verdicts dropped): the copy of the 14 judged days with the
// neighbour rows plus propJudge. "verdicts" is the number of edges with an
// isolated hour the shared result keeps.
//
//	go test -run '^$' -bench 'Propagation_1228_JudgePrecompute' -benchmem ./cmd/server/
func BenchmarkPropagation_1228_JudgePrecompute(b *testing.B) {
	type tc struct {
		name string
		s    *PacketStore
	}
	var cases []tc
	for _, d := range []float64{100.0003, 101} {
		for _, deg := range []int{1000, 2499} {
			cases = append(cases, tc{fmt.Sprintf("circle/d=%g/deg=%d", d, deg), propCoMovingCircleStore(deg, 4, d)})
		}
	}
	cases = append(cases, tc{"worst/deg=2499", propCoMovingWorstStore(2499, 4)}, tc{"line/lat=59.6/deg=2499", propCoMovingLineStore(2499, 4, 59.6)})
	net := propBenchNetwork(35000)
	r := net.resolver()
	ix := newPropagationIndex()
	ix.r = r
	for _, tx := range net.txs {
		ix.addTx(r, tx)
	}
	cases = append(cases, tc{"realisticM0", &PacketStore{prop: ix, propClock: func() time.Time { return propTestNow }}})
	for _, c := range cases {
		_, w := propNewResponse(propMaxHours, propMaxHours, c.s.propNow())
		b.Run(c.name, func(b *testing.B) {
			var j *propJudged
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				c.s.prop.judged.Store(nil)
				_, j, _ = c.s.prop.serve(context.Background(), w)
			}
			b.StopTimer()
			b.ReportMetric(float64(len(j.edges)), "verdicts")
		})
	}
}
