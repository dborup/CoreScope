package main

import (
	"fmt"
	"math"
	"sort"
	"testing"
)

// dagiCoastNodes is n positions 30–210 m off the kommune coast, every one
// in no kommune polygon: the worst case for the #1504 coast rule, where
// every lookup runs it.
func dagiCoastNodes(b *testing.B, n int) []nodeInfo {
	idx := dagiTestIndex(b)
	kl := &idx.layers[DagiKommune]
	var edges [][4]int64
	for e, c := range dagiTestEdges(b, DagiKommune) {
		if c == 1 {
			edges = append(edges, e)
		}
	}
	sort.Slice(edges, func(i, j int) bool {
		for k := range edges[i] {
			if edges[i][k] != edges[j][k] {
				return edges[i][k] < edges[j][k]
			}
		}
		return false
	})
	nodes := make([]nodeInfo, 0, n)
	for i := 0; len(nodes) < n && i < 50*n; i++ {
		e := edges[(i*7919)%len(edges)]
		mx, my := float64(e[0]+e[2])/2, float64(e[1]+e[3])/2
		dx, dy := float64(e[2]-e[0]), float64(e[3]-e[1])
		l := math.Hypot(dx, dy)
		nx, ny := -dy/l, dx/l
		if kl.find(mx+3*nx, my+3*ny) < 0 {
			nx, ny = -nx, -ny
		}
		d := 30 + float64(i%7)*30 // 30–210 units
		x, y := mx-d*nx-0.5, my-d*ny-0.5
		if kl.find(x, y) >= 0 {
			continue
		}
		nodes = append(nodes, nodeInfo{PublicKey: fmt.Sprintf("%064x", i), Lat: y * idx.quantum, Lon: x * idx.quantum, HasGPS: true})
	}
	return nodes
}

func BenchmarkDagiRefreshCoast20K(b *testing.B) {
	idx := dagiTestIndex(b)
	nodes := dagiCoastNodes(b, 20000)
	newDagiMembership(idx).Refresh(nodes) // warm the lazily built tables
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		newDagiMembership(idx).Refresh(nodes)
	}
}
