package main

// #1111 M0 (measurement only, test-only code): cost of the long-hop
// classifier the plan proposes for M1, and the memory of its edge map.
// Nothing here is product code; M1 will define the real types.
//
// The classifier mirrors the plan's rules:
//   - flood only (route type 0/1, firmware Packet.h);
//   - adjacent path hops only, no gap bridging;
//   - hop prefix >= 2 bytes (4 hex chars);
//   - both ends resolve UNIQUELY against all known keys (any role, with or
//     without a position), and the unique match is a positioned
//     repeater/room;
//   - optional last hop -> observer edge.
//
// Fixtures:
//   - default: a deterministic synthetic network (see m0SynthNetwork);
//   - MEASURE_1111_DIR=<dir>: real data written by
//     scripts/measure-1111-fetch.mjs (nodes.json, observers.json,
//     tx-*.ndjson). Not checked in.
//
// Run: go test -run '^$' -bench 'M0_1111' -benchmem ./cmd/server/

import (
	"bufio"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"
)

const m0LongHopKm = 150.0

type m0Node struct {
	pk       string
	lat, lon float64
	pathCap  bool
	hasPos   bool
}

// m0Resolver: prefix (4/6/8 hex) -> node index, -1 when ambiguous.
type m0Resolver struct {
	nodes []m0Node
	uniq  map[uint64]int32 // m0HexKey(prefix) -> node index; -1 ambiguous, -2 non-node key
	byPk  map[string]int32
}

// m0HexKey packs a 4/6/8-hex-char prefix (any case) into len<<32|value, so a
// lookup needs no lower-casing and no allocation. ok=false on non-hex input.
func m0HexKey(h string) (uint64, bool) {
	var v uint64
	for i := 0; i < len(h); i++ {
		c := h[i]
		switch {
		case c >= '0' && c <= '9':
			c -= '0'
		case c >= 'a' && c <= 'f':
			c = c - 'a' + 10
		case c >= 'A' && c <= 'F':
			c = c - 'A' + 10
		default:
			return 0, false
		}
		v = v<<4 | uint64(c)
	}
	return uint64(len(h))<<32 | v, true
}

func newM0Resolver(nodes []m0Node, extraKeys []string) *m0Resolver {
	r := &m0Resolver{nodes: nodes, uniq: make(map[uint64]int32, len(nodes)*3), byPk: make(map[string]int32, len(nodes))}
	add := func(pk string, idx int32) {
		for l := 4; l <= 8 && l <= len(pk); l += 2 {
			p, ok := m0HexKey(pk[:l])
			if !ok {
				return
			}
			if _, ok := r.uniq[p]; ok {
				r.uniq[p] = -1
			} else {
				r.uniq[p] = idx
			}
		}
	}
	for i, n := range nodes {
		r.byPk[n.pk] = int32(i)
		add(n.pk, int32(i))
	}
	for _, k := range extraKeys {
		if _, ok := r.byPk[k]; !ok {
			add(k, -2) // key known, but not a node: never a usable hop
		}
	}
	return r
}

func (r *m0Resolver) resolve(hop string) int32 {
	if len(hop) < 4 {
		return -1
	}
	if len(hop) > 8 {
		hop = hop[:8]
	}
	key, ok := m0HexKey(hop)
	if !ok {
		return -1
	}
	idx, ok := r.uniq[key]
	if !ok || idx < 0 {
		return -1
	}
	n := &r.nodes[idx]
	if !n.pathCap || !n.hasPos {
		return -1
	}
	return idx
}

type m0EdgeKey struct{ a, b int32 }

type m0Edge struct {
	km          float32
	packets     uint32
	first, last int64
	daysMask    uint32     // bit d = seen on (baseDay + d); 30-day window
	snrHist     [48]uint16 // 1 dB bins, -24..+23 dB, for a median without samples
}

type m0EdgeMap struct {
	m   map[m0EdgeKey]*m0Edge
	cap int
}

// classify runs the per-transmission classifier and folds long edges into em.
// scratch is reused across calls. Returns the number of long edges in tx.
// parsed, when non-nil, holds each observation's already-split path (what
// M1 gets if per-observation paths are cached); nil parses path_json here.
func (r *m0Resolver) classify(tx *StoreTx, parsed [][]string, obsPos map[string]int32, em *m0EdgeMap, scratch *m0Scratch) int {
	if tx.RouteType == nil || (*tx.RouteType != 0 && *tx.RouteType != 1) {
		return 0
	}
	scratch.seen = scratch.seen[:0]
	ts := int64(0)
	if t, err := time.Parse(time.RFC3339, tx.FirstSeen); err == nil {
		ts = t.Unix()
	}
	for oi, o := range tx.Observations {
		var hops []string
		if parsed != nil {
			hops = parsed[oi]
		} else {
			hops = parsePathJSON(o.PathJSON)
		}
		if len(hops) == 0 {
			continue
		}
		prev := int32(-1)
		for i, h := range hops {
			cur := r.resolve(h)
			if i > 0 && prev >= 0 && cur >= 0 && prev != cur {
				r.addEdge(prev, cur, nil, ts, em, scratch)
			}
			prev = cur
		}
		if prev >= 0 {
			if oi, ok := obsPos[o.ObserverID]; ok && oi != prev {
				r.addEdge(prev, oi, o.SNR, ts, em, scratch)
			}
		}
	}
	return len(scratch.seen)
}

type m0Scratch struct{ seen []m0EdgeKey }

func (r *m0Resolver) addEdge(a, b int32, snr *float64, ts int64, em *m0EdgeMap, s *m0Scratch) {
	na, nb := &r.nodes[a], &r.nodes[b]
	km := haversineKm(na.lat, na.lon, nb.lat, nb.lon)
	if km < m0LongHopKm {
		return
	}
	if a > b {
		a, b = b, a
	}
	k := m0EdgeKey{a, b}
	for _, x := range s.seen {
		if x == k {
			return // count each edge once per transmission
		}
	}
	s.seen = append(s.seen, k)
	e := em.m[k]
	if e == nil {
		if em.cap > 0 && len(em.m) >= em.cap {
			em.evictOldest(em.cap / 10)
		}
		e = &m0Edge{km: float32(km), first: ts}
		em.m[k] = e
	}
	e.packets++
	if ts > e.last {
		e.last = ts
	}
	e.daysMask |= 1 << uint((ts/86400)%30)
	if snr != nil {
		bin := int(*snr) + 24
		if bin < 0 {
			bin = 0
		} else if bin > 47 {
			bin = 47
		}
		e.snrHist[bin]++
	}
}

// evictOldest drops the n least-recently-seen edges (batch LRU by lastSeen;
// one O(cap log cap) sort per cap/10 inserts).
func (em *m0EdgeMap) evictOldest(n int) {
	if n < 1 {
		n = 1
	}
	type kv struct {
		k    m0EdgeKey
		last int64
	}
	all := make([]kv, 0, len(em.m))
	for k, e := range em.m {
		all = append(all, kv{k, e.last})
	}
	sort.Slice(all, func(i, j int) bool { return all[i].last < all[j].last })
	for i := 0; i < n && i < len(all); i++ {
		delete(em.m, all[i].k)
	}
}

// ---- fixtures ----

type m0Fixture struct {
	r      *m0Resolver
	obsPos map[string]int32
	txs    []*StoreTx
	desc   string
}

// m0SynthNetwork builds a deterministic network shaped like the stg
// snapshot of 2026-12-03 (1,695 nodes: ~1,200 repeaters, ~70 rooms, ~420
// companions; ~10% of repeaters without a position; 95 observers) and
// nTx flood/direct transmissions with ~16 observations each. Paths are
// random walks over nearest neighbours (most hops < 60 km) using 2-byte
// prefixes; each step has a 1/500 chance of a long jump (anywhere in the
// 390x490 km box). Observers hear the last hop only within 60 km.
func m0SynthNetwork(nTx int) *m0Fixture {
	rng := rand.New(rand.NewSource(1111))
	var nodes []m0Node
	mk := func(role string, pos bool) {
		pk := fmt.Sprintf("%016x%016x%016x%016x", rng.Uint64(), rng.Uint64(), rng.Uint64(), rng.Uint64())
		n := m0Node{pk: pk, pathCap: role != "companion", hasPos: pos}
		if pos {
			n.lat = 54.5 + rng.Float64()*3.5
			n.lon = 8.0 + rng.Float64()*7.5
		}
		nodes = append(nodes, n)
	}
	for i := 0; i < 1207; i++ {
		mk("repeater", i%13 != 0)
	}
	for i := 0; i < 69; i++ {
		mk("room", i%4 != 0)
	}
	for i := 0; i < 419; i++ {
		mk("companion", i%2 == 0)
	}
	var relays []int32
	for i, n := range nodes {
		if n.pathCap && n.hasPos {
			relays = append(relays, int32(i))
		}
	}
	// neighbour lists (<= 60 km), brute force once
	nbr := make(map[int32][]int32, len(relays))
	for _, a := range relays {
		for _, b := range relays {
			if a != b && haversineKm(nodes[a].lat, nodes[a].lon, nodes[b].lat, nodes[b].lon) < 60 {
				nbr[a] = append(nbr[a], b)
			}
		}
	}
	observers := make([]int32, 0, 95)
	for i := 0; i < 95; i++ {
		observers = append(observers, relays[(i*len(relays))/95])
	}
	// observers a relay can be heard by directly: within 60 km
	nearObs := make(map[int32][]int32, len(relays))
	for _, a := range relays {
		for _, o := range observers {
			if haversineKm(nodes[a].lat, nodes[a].lon, nodes[o].lat, nodes[o].lon) < 60 {
				nearObs[a] = append(nearObs[a], o)
			}
		}
	}
	obsPos := make(map[string]int32, len(observers))
	for _, o := range observers {
		obsPos[strings.ToUpper(nodes[o].pk)] = o
	}
	keys := make([]string, 0, len(observers))
	for _, o := range observers {
		keys = append(keys, nodes[o].pk)
	}
	r := newM0Resolver(nodes, keys)

	base := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	txs := make([]*StoreTx, 0, nTx)
	for i := 0; i < nTx; i++ {
		rt := 1
		if i%5 == 0 {
			rt = 0
		} else if i%7 == 0 {
			rt = 2
		}
		route := rt
		walkLen := 2 + rng.Intn(18)
		cur := relays[rng.Intn(len(relays))]
		walk := []int32{cur}
		for len(walk) < walkLen {
			if rng.Intn(500) == 0 {
				cur = relays[rng.Intn(len(relays))] // long jump
			} else if ns := nbr[cur]; len(ns) > 0 {
				cur = ns[rng.Intn(len(ns))]
			} else {
				break
			}
			walk = append(walk, cur)
		}
		nObs := 1 + rng.Intn(31)
		obs := make([]*StoreObs, 0, nObs)
		for j := 0; j < nObs; j++ {
			cut := 1 + rng.Intn(len(walk))
			hops := make([]string, cut)
			for h := 0; h < cut; h++ {
				hops[h] = strings.ToUpper(nodes[walk[h]].pk[:4])
			}
			pj, _ := json.Marshal(hops)
			snr := float64(rng.Intn(30) - 15)
			near := nearObs[walk[cut-1]]
			if len(near) == 0 {
				continue // nobody heard this branch
			}
			obs = append(obs, &StoreObs{ObserverID: strings.ToUpper(nodes[near[rng.Intn(len(near))]].pk), PathJSON: string(pj), SNR: &snr})
		}
		txs = append(txs, &StoreTx{
			Hash: fmt.Sprintf("%016x", rng.Uint64()), RouteType: &route,
			FirstSeen:    base.Add(time.Duration(i) * 48 * time.Hour / time.Duration(nTx)).Format(time.RFC3339),
			Observations: obs,
		})
	}
	return &m0Fixture{r: r, obsPos: obsPos, txs: txs, desc: "synthetic"}
}

// m0LoadDir loads real data written by scripts/measure-1111-fetch.mjs.
func m0LoadDir(dir string) (*m0Fixture, error) {
	type apiNode struct {
		PK   string   `json:"public_key"`
		Role string   `json:"role"`
		Lat  *float64 `json:"lat"`
		Lon  *float64 `json:"lon"`
	}
	type apiObserver struct {
		ID string `json:"id"`
	}
	var an []apiNode
	var ao []apiObserver
	b, err := os.ReadFile(filepath.Join(dir, "nodes.json"))
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, &an); err != nil {
		return nil, err
	}
	if b, err = os.ReadFile(filepath.Join(dir, "observers.json")); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, &ao); err != nil {
		return nil, err
	}
	nodes := make([]m0Node, 0, len(an))
	for _, n := range an {
		m := m0Node{pk: strings.ToLower(n.PK), pathCap: canAppearInPath(n.Role)}
		if n.Lat != nil && n.Lon != nil && !(*n.Lat == 0 && *n.Lon == 0) {
			m.lat, m.lon, m.hasPos = *n.Lat, *n.Lon, true
		}
		nodes = append(nodes, m)
	}
	var keys []string
	for _, o := range ao {
		keys = append(keys, strings.ToLower(o.ID))
	}
	r := newM0Resolver(nodes, keys)
	obsPos := map[string]int32{}
	for _, o := range ao {
		if idx, ok := r.byPk[strings.ToLower(o.ID)]; ok && nodes[idx].hasPos {
			obsPos[o.ID] = idx
		}
	}
	files, _ := filepath.Glob(filepath.Join(dir, "tx-*.ndjson"))
	type row struct {
		H   string `json:"h"`
		F   string `json:"f"`
		R   *int   `json:"r"`
		Obs []struct {
			O string   `json:"o"`
			P string   `json:"p"`
			S *float64 `json:"s"`
		} `json:"obs"`
	}
	var txs []*StoreTx
	for _, f := range files {
		fh, err := os.Open(f)
		if err != nil {
			return nil, err
		}
		sc := bufio.NewScanner(fh)
		sc.Buffer(make([]byte, 1<<20), 64<<20)
		for sc.Scan() {
			var rw row
			if json.Unmarshal(sc.Bytes(), &rw) != nil {
				continue
			}
			tx := &StoreTx{Hash: rw.H, FirstSeen: rw.F, RouteType: rw.R}
			for _, o := range rw.Obs {
				tx.Observations = append(tx.Observations, &StoreObs{ObserverID: o.O, PathJSON: o.P, SNR: o.S})
			}
			txs = append(txs, tx)
		}
		fh.Close()
	}
	return &m0Fixture{r: r, obsPos: obsPos, txs: txs, desc: "real:" + dir}, nil
}

func m0Fixture1111(b *testing.B) *m0Fixture {
	if dir := os.Getenv("MEASURE_1111_DIR"); dir != "" {
		f, err := m0LoadDir(dir)
		if err != nil {
			b.Fatal(err)
		}
		return f
	}
	return m0SynthNetwork(35000)
}

// BenchmarkM0_1111_ClassifyAll times one full pass of the classifier over
// every transmission in the fixture (the lazy index build). ns/tx is
// reported separately.
func BenchmarkM0_1111_ClassifyAll(b *testing.B) {
	f := m0Fixture1111(b)
	nObs := 0
	for _, tx := range f.txs {
		nObs += len(tx.Observations)
	}
	b.Logf("fixture=%s tx=%d obs=%d", f.desc, len(f.txs), nObs)
	b.ReportAllocs()
	b.ResetTimer()
	var long, edges int
	for i := 0; i < b.N; i++ {
		em := &m0EdgeMap{m: make(map[m0EdgeKey]*m0Edge, 1024), cap: 10000}
		var s m0Scratch
		long = 0
		for _, tx := range f.txs {
			if f.r.classify(tx, nil, f.obsPos, em, &s) > 0 {
				long++
			}
		}
		edges = len(em.m)
	}
	b.StopTimer()
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N)/float64(len(f.txs)), "ns/tx")
	b.ReportMetric(float64(long), "longTx")
	b.ReportMetric(float64(edges), "edges")
}

// BenchmarkM0_1111_ClassifyOne times the incremental (per-ingest) path:
// one transmission at a time into a warm edge map.
func BenchmarkM0_1111_ClassifyOne(b *testing.B) {
	f := m0Fixture1111(b)
	em := &m0EdgeMap{m: make(map[m0EdgeKey]*m0Edge, 1024), cap: 10000}
	var s m0Scratch
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		f.r.classify(f.txs[i%len(f.txs)], nil, f.obsPos, em, &s)
	}
}

// BenchmarkM0_1111_ClassifyAllPreparsed is ClassifyAll with every
// observation's path split beforehand: the classifier's own cost without
// encoding/json.
func BenchmarkM0_1111_ClassifyAllPreparsed(b *testing.B) {
	f := m0Fixture1111(b)
	parsed := make([][][]string, len(f.txs))
	for i, tx := range f.txs {
		parsed[i] = make([][]string, len(tx.Observations))
		for j, o := range tx.Observations {
			parsed[i][j] = parsePathJSON(o.PathJSON)
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	var long int
	for i := 0; i < b.N; i++ {
		em := &m0EdgeMap{m: make(map[m0EdgeKey]*m0Edge, 1024), cap: 10000}
		var s m0Scratch
		long = 0
		for j, tx := range f.txs {
			if f.r.classify(tx, parsed[j], f.obsPos, em, &s) > 0 {
				long++
			}
		}
	}
	b.StopTimer()
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N)/float64(len(f.txs)), "ns/tx")
	b.ReportMetric(float64(long), "longTx")
}

// BenchmarkM0_1111_EdgeMapMemory reports the retained heap per edge for an
// edge map filled to the LRU cap (string-free keys: node indices; M1 may
// key by pubkey, see the report for that estimate).
func BenchmarkM0_1111_EdgeMapMemory(b *testing.B) {
	for _, capN := range []int{1000, 5000, 10000, 50000} {
		b.Run(fmt.Sprintf("cap=%d", capN), func(b *testing.B) {
			var perEdge float64
			for i := 0; i < b.N; i++ {
				runtime.GC()
				var m0, m1 runtime.MemStats
				runtime.ReadMemStats(&m0)
				em := &m0EdgeMap{m: make(map[m0EdgeKey]*m0Edge), cap: capN}
				for j := 0; j < capN; j++ {
					em.m[m0EdgeKey{int32(j), int32(j + 1)}] = &m0Edge{km: 200, packets: 1, first: int64(j), last: int64(j)}
				}
				runtime.GC()
				runtime.ReadMemStats(&m1)
				perEdge = float64(m1.HeapAlloc-m0.HeapAlloc) / float64(capN)
				runtime.KeepAlive(em)
			}
			b.ReportMetric(perEdge, "B/edge")
			b.ReportMetric(perEdge*float64(capN)/1024, "KiB/map")
		})
	}
}
