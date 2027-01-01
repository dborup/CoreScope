package main

// #1808 M1: the place rule of the Prefix Tool on the server.
//
// Which key prefix is free where a new repeater will stand? The firmware
// matches a hop by key prefix only, in the width the sender chose
// (src/Mesh.cpp, self_id.isHashMatch(pkt->path, pkt->getPathHashSize())),
// so a prefix shared with a repeater 300 km away costs nothing on the air
// and one shared with the next roof does. This is the rule of
// public/prefix-place.js (#1789, #1807, #1959), ported as it is today:
//
//   - A repeater is in reach of a place when it is within reachKm of it
//     (great-circle distance), or within two hops of the picked node in
//     the published neighbour graph (ambiguous edges never count), or is
//     the picked node itself. With no distance (the repeater or the place
//     has no position) and not heard, it is not judged: never near, never
//     far, and its prefixes are never called free.
//   - A prefix is taken when a repeater in reach holds it, not judged when
//     only one that is not judged does, else free. First bytes 00 and FF
//     are never offered and never free (prefix-reserved.js, #1473).
//   - A suggestion is a free prefix; for 2 and 3 bytes its first byte is
//     one that the fewest repeaters in reach or not judged hold, free when
//     there is one (#1959).
//
// What the server adds (owner decisions on #1808, 2027-01-01):
//
//   - Hidden and blacklisted repeaters (option B) block their prefixes at
//     every place alike, as a repeater with no known position does. They
//     are never counted, listed, named or placed, and their position is
//     never read, so the answer for their prefix is the same at every
//     point: asking many points maps nothing. A hidden node never joins
//     two repeaters in the two-hop rule either.
//   - Archived repeaters (inactive_nodes) last seen within
//     prefixApi.inactiveDays count like active ones.
//   - Every repeater counts, whatever the region filter or geo_filter. A
//     repeater /api/nodes leaves out by geo_filter (unlisted) still counts
//     and blocks by distance, but is never named or placed: it is left out
//     of every holder list and of nearest_same_km, and is not a place.
//
// Cost: the index is built in O(n) from the 30 s node snapshot; an answer
// is one distance pass over the repeaters plus sorted-slice work on the
// blocked prefixes (a few hundred), never a packet scan or SQL. The
// classification of a place is cached in a bounded LRU.

import (
	"container/list"
	"math"
	"sort"
	"strings"
	"sync"
)

const (
	prefixAPIVersion = 1
	// prefixKmPerDegree and prefixDefaultHopDistDeg: the site limit is
	// maxHopDist degrees (hop-resolver.js compares plain degree distances,
	// so one degree is one degree of latitude); unset, the client's 1.8.
	prefixKmPerDegree       = 111.32
	prefixDefaultHopDistDeg = 1.8
	prefixReachMinKm        = 1
	// prefixOutsideMax and prefixSuggestOutsideMax cap the holders outside
	// reach listed for a check and for a suggestion, nearest first.
	prefixOutsideMax        = 20
	prefixSuggestOutsideMax = 5
	prefixSampleAttempts    = 500
	// prefixCacheMax and prefixCacheMaxBytes bound the classified places
	// kept. An entry is mostly its blocked prefix lists: about 3 KB at the
	// densest place of the 2,000-repeater benchmark, so 1,024 entries stay
	// near 3 MB; the byte bound holds whatever the lists grow to.
	prefixCacheMax      = 1024
	prefixCacheMaxBytes = 4 << 20
)

// prefixSpace is the number of prefixes of 1, 2 and 3 bytes.
var prefixSpace = [4]int{0, 1 << 8, 1 << 16, 1 << 24}

func prefixReservedFirst(fb uint32) bool { return fb == 0x00 || fb == 0xFF }

// prefixUsable is the prefixes of b bytes whose first byte is not 00/FF.
func prefixUsable(b int) int { return prefixSpace[b] - 2*prefixSpace[b]/256 }

// prefixSiteReachKm is the site's hop distance limit in whole km.
func prefixSiteReachKm(maxHopDistDeg *float64) int {
	deg := prefixDefaultHopDistDeg
	if v := maxHopDistDeg; v != nil && *v > 0 && !math.IsInf(*v, 0) {
		deg = *v
	}
	return int(math.Round(deg * prefixKmPerDegree))
}

// prefixDefaultReach is the reach without reach=: defKm, never above the
// site's own limit (#1807).
func prefixDefaultReach(defKm int, maxHopDistDeg *float64) int {
	return max(prefixReachMinKm, min(defKm, prefixSiteReachKm(maxHopDistDeg)))
}

// prefixSource is one repeater as the index is built from it.
type prefixSource struct {
	Key    string
	Name   string
	Lat    float64
	Lon    float64
	HasPos bool
	// Hidden: hidden or blacklisted. Blocks its prefixes everywhere; never
	// counted, listed or placed.
	Hidden bool
	// Listed: /api/nodes shows it, so it may be named and placed.
	Listed bool
}

type prefixIndexInput struct {
	Repeaters []prefixSource
	// Edges: the published neighbour graph; HasGraph false when there is
	// none yet (the two-hop rule then does not apply).
	Edges    []GraphEdge
	HasGraph bool
	// IsHidden reports a hidden identity among the graph's nodes (any
	// role); nil: only the Hidden repeaters.
	IsHidden func(key string) bool
}

// prefixRepeater is a public repeater of the index.
type prefixRepeater struct {
	key    string // lower-case
	name   string
	lat    float64
	lon    float64
	hasPos bool
	listed bool
	nb     int       // whole hex bytes of the key, at most 3
	p      [4]uint32 // p[b]: the first b bytes as an integer
}

// prefixIndex is the immutable snapshot the answers are computed from.
type prefixIndex struct {
	pub     []prefixRepeater
	byKey   map[string]int32 // listed public repeaters: the places near= takes
	byFirst [256][]int32     // pub indices by first byte
	// hidden[b]: sorted prefixes of b bytes held by a hidden repeater.
	hidden      [4][]uint32
	hiddenFirst [256]bool
	hiddenShare [256]uint16 // hidden repeaters per first byte
	network     [256]bool   // first bytes held by any repeater, hidden included
	adj         map[string][]string
	hasGraph    bool
}

// prefixBytesOf parses up to the first three bytes of a hex key
// (hexByteAt, any case).
func prefixBytesOf(key string) (nb int, p [4]uint32) {
	var v uint32
	for b := 1; b <= 3; b++ {
		x, ok := hexByteAt(key, b-1)
		if !ok {
			break
		}
		v = v<<8 | uint32(x)
		nb, p[b] = b, v
	}
	return nb, p
}

// prefixParseHex is a hex prefix of 1..3 bytes as an integer.
func prefixParseHex(s string) (uint32, int, bool) {
	if len(s) == 0 || len(s)%2 != 0 || len(s) > 6 {
		return 0, 0, false
	}
	nb, p := prefixBytesOf(s)
	if nb*2 != len(s) {
		return 0, 0, false
	}
	return p[nb], nb, true
}

// prefixHex is v as upper-case hex of b bytes.
func prefixHex(v uint32, b int) string {
	const digits = "0123456789ABCDEF"
	out := make([]byte, 2*b)
	for i := 2*b - 1; i >= 0; i-- {
		out[i] = digits[v&15]
		v >>= 4
	}
	return string(out)
}

func buildPrefixIndex(in prefixIndexInput) *prefixIndex {
	ix := &prefixIndex{byKey: make(map[string]int32, len(in.Repeaters))}
	hidden := map[string]bool{}
	var hid [4][]uint32
	for _, s := range in.Repeaters {
		key := strings.ToLower(s.Key)
		nb, p := prefixBytesOf(key)
		if nb == 0 {
			continue
		}
		ix.network[p[1]] = true
		if s.Hidden {
			hidden[key] = true
			ix.hiddenFirst[p[1]] = true
			ix.hiddenShare[p[1]]++
			for b := 1; b <= nb; b++ {
				hid[b] = append(hid[b], p[b])
			}
			continue
		}
		i := int32(len(ix.pub))
		ix.pub = append(ix.pub, prefixRepeater{key: key, name: s.Name, lat: s.Lat, lon: s.Lon,
			hasPos: s.HasPos && isValidNodePosition(s.Lat, s.Lon), listed: s.Listed, nb: nb, p: p})
		ix.byFirst[p[1]] = append(ix.byFirst[p[1]], i)
		if s.Listed {
			ix.byKey[key] = i
		}
	}
	for b := 1; b <= 3; b++ {
		ix.hidden[b] = sortedUnique(hid[b])
	}
	if in.HasGraph {
		ix.hasGraph = true
		ix.adj = prefixAdjacency(in.Edges, func(k string) bool {
			return hidden[k] || (in.IsHidden != nil && in.IsHidden(k))
		})
	}
	return ix
}

func sortedUnique(l []uint32) []uint32 {
	sort.Slice(l, func(i, j int) bool { return l[i] < l[j] })
	out := l[:0]
	for i, v := range l {
		if i == 0 || v != l[i-1] {
			out = append(out, v)
		}
	}
	return out
}

func containsSorted(l []uint32, v uint32) bool {
	i := sort.Search(len(l), func(i int) bool { return l[i] >= v })
	return i < len(l) && l[i] == v
}

func isFullPubkey(k string) bool {
	if len(k) != 64 {
		return false
	}
	for i := 0; i < 64; i++ {
		if hexNibble[k[i]] == 0xff {
			return false
		}
	}
	return true
}

// prefixAdjacency is the undirected neighbour graph by lower-case key,
// without ambiguous edges, prefix: endpoints, self-loops and hidden nodes.
// O(edges).
func prefixAdjacency(edges []GraphEdge, hidden func(string) bool) map[string][]string {
	adj := make(map[string][]string)
	for _, e := range edges {
		if e.Ambiguous {
			continue
		}
		a, b := strings.ToLower(e.Source), strings.ToLower(e.Target)
		if a == b || !isFullPubkey(a) || !isFullPubkey(b) || (hidden != nil && (hidden(a) || hidden(b))) {
			continue
		}
		adj[a] = append(adj[a], b)
		adj[b] = append(adj[b], a)
	}
	return adj
}

// prefixTwoHops is the keys within two hops of key: 1 or 2. O(degree²).
func prefixTwoHops(adj map[string][]string, key string) map[string]int {
	out := map[string]int{}
	me := strings.ToLower(key)
	first := adj[me]
	for _, n := range first {
		out[n] = 1
	}
	for _, n := range first {
		for _, m := range adj[n] {
			if _, ok := out[m]; !ok && m != me {
				out[m] = 2
			}
		}
	}
	return out
}

// prefixQuery is a place as the rule reads it.
type prefixQuery struct {
	pos     *[2]float64 // nil: the place has no position
	reachKm float64
	self    int32          // the picked repeater (pub index), -1 for none
	hops    map[string]int // heard neighbours of the picked node; nil for none
}

// prefixJudged is one repeater judged against a place.
type prefixJudged struct {
	km      float64
	hasKm   bool
	hops    int
	inReach bool
	why     string
}

func (ix *prefixIndex) judge(q *prefixQuery, i int32) prefixJudged {
	r := &ix.pub[i]
	var j prefixJudged
	if q.pos != nil && r.hasPos {
		j.km, j.hasKm = haversineKm(q.pos[0], q.pos[1], r.lat, r.lon), true
	}
	if q.hops != nil {
		j.hops = q.hops[r.key]
	}
	byDist := j.hasKm && j.km <= q.reachKm
	byNbr := j.hops > 0
	switch {
	case q.self == i:
		j.inReach, j.why = true, "picked"
	case byDist && byNbr:
		j.inReach, j.why = true, "distance+neighbours"
	case byDist:
		j.inReach, j.why = true, "distance"
	case byNbr:
		j.inReach, j.why = true, "neighbours"
	case j.hasKm:
		j.why = "outside"
	default:
		j.why = "no_position"
	}
	return j
}

// prefixClass is a place's classification: what the summary and the
// suggestions need, and what the cache keeps.
type prefixClass struct {
	counts PrefixCounts
	// share: how many repeaters in reach or not judged (hidden ones
	// included) hold each first byte, the 1-byte rule of #1959.
	share [256]uint16
	// blocked[b]: sorted prefixes of b bytes never offered here.
	blocked    [4][]uint32
	firstBytes PrefixFirstBytes
}

func (ix *prefixIndex) classify(q prefixQuery) *prefixClass {
	c := &prefixClass{}
	var inReach1, unknown1 [256]bool
	var blk [4][]uint32
	for i := range ix.pub {
		r := &ix.pub[i]
		j := ix.judge(&q, int32(i))
		switch {
		case j.inReach:
			c.counts.InReach++
			inReach1[r.p[1]] = true
		case j.hasKm:
			c.counts.Outside++
			continue
		default:
			c.counts.NotJudged++
			unknown1[r.p[1]] = true
		}
		c.share[r.p[1]]++
		for b := 1; b <= r.nb; b++ {
			blk[b] = append(blk[b], r.p[b])
		}
	}
	for b := 1; b <= 3; b++ {
		for _, v := range ix.hidden[b] {
			blk[b] = append(blk[b], v)
			if b == 1 {
				unknown1[v] = true
			}
		}
		// An exact-size copy: the cache keeps it (prefixClass.size).
		c.blocked[b] = append([]uint32(nil), sortedUnique(blk[b])...)
	}
	// Hidden repeaters count in the first-byte share like any repeater with
	// no known position: each adds one at every place.
	for fb, n := range ix.hiddenShare {
		c.share[fb] += n
	}
	onlyUnknown, network := 0, 0
	for fb := uint32(1); fb < 255; fb++ {
		if unknown1[fb] && !inReach1[fb] {
			onlyUnknown++
		}
		if ix.network[fb] {
			network++
		}
	}
	c.firstBytes = PrefixFirstBytes{FreeHere: c.free(1), HeldOnlyNotJudged: onlyUnknown,
		FreeNetwork: prefixUsable(1) - network, Usable: prefixUsable(1)}
	return c
}

// free is the usable prefixes of b bytes not blocked here.
func (c *prefixClass) free(b int) int {
	n := prefixUsable(b)
	shift := uint(8 * (b - 1))
	for _, v := range c.blocked[b] {
		if !prefixReservedFirst(v >> shift) {
			n--
		}
	}
	return n
}

func (c *prefixClass) isBlocked(v uint32, b int) bool { return containsSorted(c.blocked[b], v) }

// bestShare is the fewest repeaters any usable first byte has here.
func (c *prefixClass) bestShare() uint16 {
	best := uint16(math.MaxUint16)
	for fb := 1; fb < 255; fb++ {
		if c.share[fb] < best {
			best = c.share[fb]
		}
	}
	return best
}

func roundKm1(km float64) *float64 {
	v := math.Round(km*10) / 10
	return &v
}

type prefixHolderRow struct {
	h     PrefixHolder
	km    float64
	hasKm bool
	hops  int
}

// byKmThenName is the JS order: km (unknown last), then hops, then name
// (case-insensitive), then key.
func sortHolderRows(rows []prefixHolderRow) {
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := &rows[i], &rows[j]
		if a.hasKm != b.hasKm {
			return a.hasKm
		}
		if a.hasKm && a.km != b.km {
			return a.km < b.km
		}
		if a.hops != b.hops && a.hops > 0 && b.hops > 0 {
			return a.hops < b.hops
		}
		an, bn := strings.ToLower(nameOr(a.h)), strings.ToLower(nameOr(b.h))
		if an != bn {
			return an < bn
		}
		return a.h.PublicKey < b.h.PublicKey
	})
}

func nameOr(h PrefixHolder) string {
	if h.Name != "" {
		return h.Name
	}
	return h.PublicKey
}

func holderList(rows []prefixHolderRow, max int) []PrefixHolder {
	sortHolderRows(rows)
	out := make([]PrefixHolder, 0, min(len(rows), max))
	for i := 0; i < len(rows) && i < max; i++ {
		out = append(out, rows[i].h)
	}
	return out
}

// holders judges the public repeaters whose first b bytes are v, except
// exceptKey (lower-case; a pasted key is not its own collision).
func (ix *prefixIndex) holders(q *prefixQuery, v uint32, b int, exceptKey string, fn func(r *prefixRepeater, j prefixJudged)) {
	fb := v >> uint(8*(b-1))
	for _, i := range ix.byFirst[fb] {
		r := &ix.pub[i]
		if r.nb < b || r.p[b] != v || r.key == exceptKey {
			continue
		}
		fn(r, ix.judge(q, i))
	}
}

func (r *prefixRepeater) holder(j prefixJudged) prefixHolderRow {
	row := prefixHolderRow{h: PrefixHolder{PublicKey: r.key, Name: r.name, Why: j.why}, km: j.km, hasKm: j.hasKm, hops: j.hops}
	if j.hasKm {
		row.h.Km = roundKm1(j.km)
	}
	if j.hops > 0 {
		h := j.hops
		row.h.Hops = &h
	}
	return row
}

// check is the verdict for one prefix (upper-case hex of b bytes).
func (ix *prefixIndex) check(q prefixQuery, prefix string, b int, exceptKey string) PrefixCheckResult {
	v, _, _ := prefixParseHex(prefix)
	fb := v >> uint(8*(b-1))
	res := PrefixCheckResult{Bytes: b, Prefix: strings.ToUpper(prefix), Reserved: prefixReservedFirst(fb),
		InReach: []PrefixHolder{}, Outside: []PrefixHolder{}, NotJudged: []PrefixHolder{}}
	exceptKey = strings.ToLower(exceptKey)
	var reach, outside, unknown []prefixHolderRow
	taken, unjudged := false, containsSorted(ix.hidden[b], v)
	var nearest *float64
	ix.holders(&q, v, b, exceptKey, func(r *prefixRepeater, j prefixJudged) {
		switch {
		case j.inReach:
			taken = true
		case !j.hasKm:
			unjudged = true
		}
		if !r.listed {
			return
		}
		row := r.holder(j)
		if j.hasKm && (nearest == nil || j.km < *nearest) {
			km := j.km
			nearest = &km
		}
		switch {
		case j.inReach:
			reach = append(reach, row)
		case j.hasKm:
			outside = append(outside, row)
		default:
			unknown = append(unknown, row)
		}
	})
	switch {
	case taken:
		res.Status = "taken"
	case unjudged || res.Reserved:
		res.Status = "not_judged"
	default:
		res.Status = "free"
	}
	if nearest != nil {
		res.NearestSameKm = roundKm1(*nearest)
	}
	res.InReach = holderList(reach, len(reach))
	res.Outside = holderList(outside, prefixOutsideMax)
	res.OutsideTotal = len(outside)
	res.NotJudged = holderList(unknown, len(unknown))
	if b == 1 {
		res.FirstByteFree = res.Status == "free"
	} else {
		res.FirstByteFree = ix.firstByteFree(&q, fb, exceptKey)
	}
	return res
}

// firstByteFree: no repeater in reach or not judged (hidden ones
// included) holds the first byte fb, and it is not reserved.
func (ix *prefixIndex) firstByteFree(q *prefixQuery, fb uint32, exceptKey string) bool {
	if prefixReservedFirst(fb) || ix.hiddenFirst[fb] {
		return false
	}
	free := true
	ix.holders(q, fb, 1, exceptKey, func(_ *prefixRepeater, j prefixJudged) {
		if j.inReach || !j.hasKm {
			free = false
		}
	})
	return free
}

// keepable: may a shown prefix stay? Not blocked, not reserved and, for 2
// and 3 bytes, a first byte no more shared than the best there is (#1863).
func (c *prefixClass) keepable(keep string, b int) (uint32, bool) {
	v, nb, ok := prefixParseHex(keep)
	if !ok || nb != b || c.isBlocked(v, b) {
		return 0, false
	}
	fb := v >> uint(8*(b-1))
	if prefixReservedFirst(fb) {
		return 0, false
	}
	return v, b == 1 || c.share[fb] <= c.bestShare()
}

// suggest draws up to count free prefixes of b bytes (keep first when it
// may stay), at random: nothing is reserved, and two callers get
// different picks. rng(n) is in [0, n).
func (ix *prefixIndex) suggest(q prefixQuery, c *prefixClass, b, count int, keep string, rng func(int) int) ([]PrefixSuggestion, PrefixFree) {
	free := PrefixFree{Bytes: b, Free: c.free(b), Usable: prefixUsable(b)}
	out := []PrefixSuggestion{}
	if count <= 0 || free.Free <= 0 {
		return out, free
	}
	var picked []uint32
	chosen := map[uint32]bool{}
	if v, ok := c.keepable(strings.ToUpper(keep), b); ok {
		picked, chosen[v] = append(picked, v), true
	}
	if b == 1 {
		var list []uint32
		for fb := uint32(1); fb < 255; fb++ {
			if c.share[fb] == 0 && !chosen[fb] {
				list = append(list, fb)
			}
		}
		for len(picked) < count && len(list) > 0 {
			k := rng(len(list))
			picked = append(picked, list[k])
			list[k] = list[len(list)-1]
			list = list[:len(list)-1]
		}
	} else {
		levels := c.levels()
		for len(picked) < count {
			var v uint32
			for _, lv := range levels {
				if v = ix.generateIn(c, b, lv, chosen, rng); v != 0 {
					break
				}
			}
			if v == 0 {
				break
			}
			picked, chosen[v] = append(picked, v), true
		}
	}
	for _, v := range picked {
		out = append(out, ix.suggestion(&q, c, v, b))
	}
	return out, free
}

// levels are the usable first bytes by how many repeaters hold them here,
// least shared first.
func (c *prefixClass) levels() [][]int {
	by := map[uint16][]int{}
	var keys []int
	for fb := 1; fb < 255; fb++ {
		s := c.share[fb]
		if _, ok := by[s]; !ok {
			keys = append(keys, int(s))
		}
		by[s] = append(by[s], fb)
	}
	sort.Ints(keys)
	out := make([][]int, len(keys))
	for i, k := range keys {
		out[i] = by[uint16(k)]
	}
	return out
}

// generateIn is a prefix of b bytes (2 or 3) with a first byte from
// firstBytes, not blocked and not in exclude: sampled, then enumerated.
// 0 for none (a first byte is never 00).
func (ix *prefixIndex) generateIn(c *prefixClass, b int, firstBytes []int, exclude map[uint32]bool, rng func(int) int) uint32 {
	rest := prefixSpace[b] / 256
	shift := uint(8 * (b - 1))
	ok := func(p uint32) bool { return !exclude[p] && !c.isBlocked(p, b) }
	for i := 0; i < prefixSampleAttempts; i++ {
		p := uint32(firstBytes[rng(len(firstBytes))])<<shift | uint32(rng(rest))
		if ok(p) {
			return p
		}
	}
	for _, fb := range firstBytes {
		for r := 0; r < rest; r++ {
			if p := uint32(fb)<<shift | uint32(r); ok(p) {
				return p
			}
		}
	}
	return 0
}

func (ix *prefixIndex) suggestion(q *prefixQuery, c *prefixClass, v uint32, b int) PrefixSuggestion {
	fb := v >> uint(8*(b-1))
	s := PrefixSuggestion{Prefix: prefixHex(v, b), FirstByteFree: b == 1 || c.share[fb] == 0}
	var rows []prefixHolderRow
	ix.holders(q, v, b, "", func(r *prefixRepeater, j prefixJudged) {
		if r.listed && j.hasKm {
			rows = append(rows, r.holder(j))
		}
	})
	if len(rows) > 0 {
		s.Outside = holderList(rows, prefixSuggestOutsideMax)
		s.NearestSameKm = s.Outside[0].Km
	}
	return s
}

// prefixCacheKey is a classified place: the index generation, the point
// (thousandths of a degree) or none, the picked node and the reach.
type prefixCacheKey struct {
	gen      uint64
	hasPos   bool
	lat, lon int32
	node     string
	reach    int
}

// prefixLRU keeps at most max classified places and maxBytes of them.
type prefixLRU struct {
	mu       sync.Mutex
	max      int
	maxBytes int
	bytes    int
	ll       *list.List
	m        map[prefixCacheKey]*list.Element
}

type prefixLRUEntry struct {
	k prefixCacheKey
	c *prefixClass
}

func newPrefixLRU(max, maxBytes int) *prefixLRU {
	return &prefixLRU{max: max, maxBytes: maxBytes, ll: list.New(), m: make(map[prefixCacheKey]*list.Element)}
}

// size is about what an entry holds: the class and its blocked lists.
func (c *prefixClass) size() int {
	n := 768 // the struct (share, counts, slice headers) and the list element
	for b := 1; b <= 3; b++ {
		n += 4 * cap(c.blocked[b])
	}
	return n
}

func (l *prefixLRU) get(k prefixCacheKey) (*prefixClass, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if e, ok := l.m[k]; ok {
		l.ll.MoveToFront(e)
		return e.Value.(*prefixLRUEntry).c, true
	}
	return nil, false
}

func (l *prefixLRU) put(k prefixCacheKey, c *prefixClass) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if e, ok := l.m[k]; ok {
		ent := e.Value.(*prefixLRUEntry)
		l.bytes += c.size() - ent.c.size()
		ent.c = c
		l.ll.MoveToFront(e)
	} else {
		l.m[k] = l.ll.PushFront(&prefixLRUEntry{k, c})
		l.bytes += c.size()
	}
	for l.ll.Len() > l.max || (l.bytes > l.maxBytes && l.ll.Len() > 1) {
		old := l.ll.Back()
		l.ll.Remove(old)
		ent := old.Value.(*prefixLRUEntry)
		l.bytes -= ent.c.size()
		delete(l.m, ent.k)
	}
}

// clear drops every entry (a new index generation).
func (l *prefixLRU) clear() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.ll.Init()
	clear(l.m)
	l.bytes = 0
}

func (l *prefixLRU) len() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.ll.Len()
}

func (l *prefixLRU) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.bytes
}
