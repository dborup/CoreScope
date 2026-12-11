package main

import "math"

// The far-end tree of the co-moving test (#1225 M1, #1228 re-review
// finding 1).
//
// propJudge asks, for one of X's long edges ex to a partner p and one
// neighbour Y of X: in which hours of mx does Y have a long edge ey whose
// far end q is under propShortNbrKm from p? It ORs mx & ew[ey] over every
// such ey. Pair by pair that is |X's edges| x |Y's edges| haversineKm calls.
// A grid of 100 km cubes cut that only for far ends more than ~300 km
// apart: two lines of 2,499 far ends 111 km apart still cost 170 ms per
// request.
//
// The tree is a k-d tree over Y's far ends as points on the sphere of
// haversineKm's radius (straight-line "chord" distance, which grows with
// the distance along the surface). Each tree node holds the bounding box of
// its points and the OR of their hours. A query skips a subtree that holds
// no hour still missing, or whose box is farther than the threshold; it
// takes a subtree's hours at once when the whole box is nearer; only
// leaves on the boundary test points. A point's chord is compared with a
// band of 1 m around the chord of propShortNbrKm, and only a point inside
// the band falls back to haversineKm, so every pair gets the answer the
// pair-by-pair test gives (TestPropagation_CoMovingTreeMatchesPairs_1228).
// A position outside |lat| <= 90, |lon| <= 180 (or not finite) is never
// put in a tree: it is tested pair by pair, so haversineKm decides it too.
//
// Cost: building is O(n log n) per neighbour with n long edges, once per
// judgement (serve: once per index generation and hour); a query visits
// O(log n) nodes plus the leaves near the 100 km boundary that still miss
// hours. Every node visited and every point tested spends one unit of the
// judgement's work budget (propJudgeBudget, #1228 round 4): a query stops
// when it is spent and sets cut.

// propFarLeaf is the most points a tree leaf holds.
const propFarLeaf = 8

// propFarR is haversineKm's earth radius.
const propFarR = 6371.0

// propFarLo2, propFarHi2 are the squared chords 1 m below and above that of
// propShortNbrKm: a chord under the first is surely near, one over the
// second surely not.
var propFarLo2, propFarHi2 = func() (float64, float64) {
	c := 2 * propFarR * math.Sin(propShortNbrKm/(2*propFarR))
	const m = 0.001
	return (c - m) * (c - m), (c + m) * (c + m)
}()

// propFarPt is one far end: its point on the sphere, the snapshot edge it
// ends and its resolver node index.
type propFarPt struct {
	p    [3]float64
	e, n int32
}

// propFarPoint is the far-end point of resolver node n for edge e; ok is
// false for a position that is not finite or out of range (tested pair by
// pair instead).
func propFarPoint(nodes []nodeInfo, n, e int32) (propFarPt, bool) {
	lat, lon := nodes[n].Lat, nodes[n].Lon
	if !(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
		return propFarPt{e: e, n: n}, false
	}
	la, lo := lat*math.Pi/180, lon*math.Pi/180
	return propFarPt{p: [3]float64{propFarR * math.Cos(la) * math.Cos(lo), propFarR * math.Cos(la) * math.Sin(lo), propFarR * math.Sin(la)}, e: e, n: n}, true
}

// propFarNear is the pair test: haversineKm(a, b) < propShortNbrKm, with
// the chord deciding outside the 1 m band. Both points are in range.
func propFarNear(nodes []nodeInfo, a, b *propFarPt) bool {
	var d2 float64
	for k := range a.p {
		d := a.p[k] - b.p[k]
		d2 += d * d
	}
	switch {
	case d2 < propFarLo2:
		return true
	case d2 > propFarHi2:
		return false
	}
	p, q := &nodes[a.n], &nodes[b.n]
	return propNear(haversineKm(p.Lat, p.Lon, q.Lat, q.Lon))
}

// propFarNode is one tree node: pts[lo:hi], their box and the OR of their
// edges' hours; left < 0 for a leaf.
type propFarNode struct {
	min, max    [3]float64
	hours       propWinBits
	lo, hi      int32
	left, right int32
}

// propFarForest holds the trees of one request: pts is indexed like
// propJudge's adj (a node's far ends at adj[e0:e1] become pts[e0:e1], in
// range ones first), nodes are the trees' nodes.
type propFarForest struct {
	pts   []propFarPt
	nodes []propFarNode
	ew    []propWinBits
	rn    []nodeInfo // the resolver's nodes
	// left is the judgement's work budget still unspent, in units of one
	// point test or one tree node visited; cut is set once a unit was
	// wanted with none left (propJudge then judges the node as on master).
	left int64
	cut  bool
}

// spend takes one unit of the work budget: false (and cut) when none is
// left.
func (f *propFarForest) spend() bool {
	if f.left <= 0 {
		f.cut = true
		return false
	}
	f.left--
	return true
}

// build makes the tree of pts[lo:hi] and returns its root.
func (f *propFarForest) build(lo, hi int32) int32 {
	i := int32(len(f.nodes))
	f.nodes = append(f.nodes, propFarNode{lo: lo, hi: hi, left: -1, right: -1})
	mn := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	mx := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	for _, q := range f.pts[lo:hi] {
		for k := range mn {
			if q.p[k] < mn[k] {
				mn[k] = q.p[k]
			}
			if q.p[k] > mx[k] {
				mx[k] = q.p[k]
			}
		}
	}
	f.nodes[i].min, f.nodes[i].max = mn, mx
	if hi-lo <= propFarLeaf {
		var h propWinBits
		for _, q := range f.pts[lo:hi] {
			h.or(&f.ew[q.e])
		}
		f.nodes[i].hours = h
		return i
	}
	ax := 0
	for k := 1; k < 3; k++ {
		if mx[k]-mn[k] > mx[ax]-mn[ax] {
			ax = k
		}
	}
	mid := lo + (hi-lo)/2
	propFarSelect(f.pts[lo:hi], int(mid-lo), ax)
	l := f.build(lo, mid)
	r := f.build(mid, hi)
	h := f.nodes[l].hours
	h.or(&f.nodes[r].hours)
	f.nodes[i].left, f.nodes[i].right, f.nodes[i].hours = l, r, h
	return i
}

// propFarSelect reorders a so that a[k] is the point an ascending sort on
// axis ax would put there, nothing before it larger and nothing after it
// smaller (Hoare partitioning: equal keys do not degrade it).
func propFarSelect(a []propFarPt, k, ax int) {
	lo, hi := 0, len(a)-1
	for lo < hi {
		piv := a[lo+(hi-lo)/2].p[ax]
		i, j := lo, hi
		for i <= j {
			for a[i].p[ax] < piv {
				i++
			}
			for a[j].p[ax] > piv {
				j--
			}
			if i <= j {
				a[i], a[j] = a[j], a[i]
				i++
				j--
			}
		}
		switch {
		case k <= j:
			hi = j
		case k >= i:
			lo = i
		default:
			return
		}
	}
}

// query ORs into cm the hours of mx & ew[e] of every point e of tree node
// i near q (q in range). It spends a unit per node visited and per point
// tested, and returns early (cm incomplete, f.cut set) once none is left.
func (f *propFarForest) query(i int32, q *propFarPt, mx, cm *propWinBits) {
	if !f.spend() {
		return
	}
	nd := &f.nodes[i]
	var rem propWinBits
	for k := range rem {
		rem[k] = nd.hours[k] & mx[k] &^ cm[k]
	}
	if rem.empty() {
		return
	}
	var dmin, dmax float64
	for k := range q.p {
		lo, hi := q.p[k]-nd.min[k], nd.max[k]-q.p[k] // both >= 0 inside the box
		switch {
		case lo < 0:
			dmin += lo * lo
		case hi < 0:
			dmin += hi * hi
		}
		if lo < 0 {
			lo = -lo
		}
		if hi < 0 {
			hi = -hi
		}
		if lo > hi {
			dmax += lo * lo
		} else {
			dmax += hi * hi
		}
	}
	if dmin > propFarHi2 {
		return
	}
	if dmax < propFarLo2 {
		cm.or(&rem)
		return
	}
	if nd.left < 0 {
		for j := nd.lo; j < nd.hi; j++ {
			if !f.spend() {
				return
			}
			y := &f.pts[j]
			var both propWinBits
			for k := range both {
				both[k] = mx[k] & f.ew[y.e][k] &^ cm[k]
			}
			if !both.empty() && propFarNear(f.rn, q, y) {
				cm.or(&both)
			}
		}
		return
	}
	f.query(nd.left, q, mx, cm)
	if f.cut {
		return
	}
	f.query(nd.right, q, mx, cm)
}
