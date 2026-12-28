package main

import (
	"bufio"
	"fmt"
	"math/rand"
	"os"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// #1794 measurement harness. It replays an export of real GRP_TXT
// receptions through the worker and prints what the Automatic senders tab
// would list. It runs only when AS_1794_TSV names such an export (a
// tab-separated file with a header row: obs_id, tx_hash, ts in unix
// seconds, route_type, path_json, channel, sender, raw_hex on a message's
// first row). No data is committed; CI skips it.
//
//	AS_1794_TSV=/path/export.tsv go test -run TestAutomaticSendersRealData1794 -v
//
// AS_1794_SEEDS sets the number of shuffle seeds (default 20);
// AS_1794_BOT names one sender whose first message starts the latency clock
// of the "test bot" line.

type rdRow struct {
	obsID   int
	hash    string
	ts      int64 // unix seconds
	route   int
	path    string
	channel string
	sender  string
	raw     string
}

func rdLoad(t *testing.T, path string) []rdRow {
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<22)
	if !sc.Scan() {
		t.Fatal("empty export")
	}
	col := map[string]int{}
	for i, h := range strings.Split(sc.Text(), "\t") {
		col[h] = i
	}
	var out []rdRow
	for sc.Scan() {
		p := strings.Split(sc.Text(), "\t")
		g := func(n string) string {
			if i, ok := col[n]; ok && i < len(p) {
				return p[i]
			}
			return ""
		}
		id, _ := strconv.Atoi(g("obs_id"))
		ts, _ := strconv.ParseInt(g("ts"), 10, 64)
		rt, err := strconv.Atoi(g("route_type"))
		if err != nil {
			rt = -1
		}
		out = append(out, rdRow{obsID: id, hash: g("tx_hash"), ts: ts, route: rt, path: g("path_json"),
			channel: g("channel"), sender: g("sender"), raw: g("raw_hex")})
	}
	slices.SortFunc(out, func(a, b rdRow) int { return a.obsID - b.obsID })
	return out
}

// rdRecords turns rows (in obs_id order) into worker records, one shared
// facts value per message, as asRebuildRecords does.
func rdRecords(rows []rdRow) []asRecord {
	facts := map[string]*asTxFacts{}
	first := map[string]int64{}
	raw := map[string]string{}
	for _, r := range rows {
		if r.raw != "" {
			if _, ok := raw[r.hash]; !ok {
				raw[r.hash] = r.raw
			}
		}
	}
	out := make([]asRecord, 0, len(rows))
	for _, r := range rows {
		fx := facts[r.hash]
		if fx == nil {
			ch, payload, ok := grpTxtChannelByte(raw[r.hash])
			if !ok {
				continue
			}
			fx = &asTxFacts{hash: r.hash, channel: ch}
			if payload >= 0 && payload <= 184 {
				fx.payload, fx.payloadKnown = uint8(payload), true
			}
			facts[r.hash] = fx
			first[r.hash] = r.ts
		}
		if r.channel != "" && !fx.decrypted {
			fx.decrypted, fx.chanName, fx.sender = true, r.channel, r.sender
		}
		rec := asRecord{fx: fx, obsID: r.obsID, ts: r.ts * 1e9, firstTs: first[r.hash] * 1e9, route: asRouteClass(r.route)}
		if w, hop, ok := firstHopFromPathJSON(r.path); ok {
			rec.hopW, rec.hop = w, hop
		}
		out = append(out, rec)
	}
	return out
}

// rdShuffle moves every message, all its receptions together, to a random
// time inside its hour, then renumbers the receptions in the new time
// order. Each message keeps its own receptions and its hour; any rhythm
// between messages is destroyed.
func rdShuffle(rows []rdRow, seed int64) []rdRow {
	rng := rand.New(rand.NewSource(seed))
	shift := map[string]int64{}
	out := slices.Clone(rows)
	for i := range out {
		h := out[i].hash
		d, ok := shift[h]
		if !ok {
			hour := out[i].ts / 3600 * 3600
			d = hour + rng.Int63n(3600) - out[i].ts
			shift[h] = d
		}
		out[i].ts += d
	}
	slices.SortStableFunc(out, func(a, b rdRow) int {
		if a.ts != b.ts {
			return int(a.ts - b.ts)
		}
		return a.obsID - b.obsID
	})
	for i := range out {
		out[i].obsID = i + 1
	}
	return out
}

type rdEntry struct {
	v        asEntryView
	listedAt int64 // data time (ns) of the step that first showed it
}

type rdRun struct {
	entries  []rdEntry
	cpu      time.Duration
	wall     time.Duration
	alloc    uint64
	peak     uint64
	retained uint64
}

func rdCPU() time.Duration {
	var ru syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

// rdReplay feeds recs as the live worker does: a step per 5 s of data time
// (the queue, then a tick to the newest stored time). live=false feeds
// everything at once, as the startup rebuild does.
func rdReplay(t *testing.T, recs []asRecord, live bool) rdRun {
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	end := time.Unix(0, recs[len(recs)-1].ts).Add(24 * time.Hour)
	w, err := newASWorker(cfg, func() time.Time { return end })
	if err != nil {
		t.Fatal(err)
	}
	runtime.GC()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	alloc0, peak := ms.TotalAlloc, uint64(0)
	cpu0, wall0 := rdCPU(), time.Now()
	listed := map[string]int64{}
	note := func(at int64) {
		for id := range w.entries {
			if _, ok := listed[id]; !ok {
				listed[id] = at
			}
		}
	}
	steps := 0
	if live {
		step := int64(asTickInterval)
		lo := 0
		for lo < len(recs) {
			edge := recs[lo].ts/step*step + step
			hi := lo
			for hi < len(recs) && recs[hi].ts < edge {
				hi++
			}
			w.feedAll(slices.Clone(recs[lo:hi]))
			w.advance(recs[hi-1].ts)
			note(recs[hi-1].ts)
			lo = hi
			if steps++; steps%2000 == 0 {
				runtime.ReadMemStats(&ms)
				peak = max(peak, ms.HeapInuse)
			}
		}
	} else {
		w.feedAll(slices.Clone(recs))
		w.advance(recs[len(recs)-1].ts)
		note(recs[len(recs)-1].ts)
	}
	run := rdRun{cpu: rdCPU() - cpu0, wall: time.Since(wall0)}

	if os.Getenv("AS_1794_STATS") != "" {
		t.Logf("normalizer %+v", w.norm.Stats())
		ds := w.det.Snapshot()
		t.Logf("detector accepted %d dup %d late %d keys %v old %d future %d", ds.Accepted, ds.Duplicates, ds.Late, ds.Keys, w.oldDropped, w.futureDropped)
	}
	runtime.ReadMemStats(&ms)
	run.alloc, run.peak = ms.TotalAlloc-alloc0, max(peak, ms.HeapInuse)
	for _, v := range w.snapshot(0).entries {
		run.entries = append(run.entries, rdEntry{v: v, listedAt: listed[v.ID]})
	}
	// what the worker keeps: the heap with it, less the heap without it
	runtime.GC()
	var with, without runtime.MemStats
	runtime.ReadMemStats(&with)
	runtime.KeepAlive(w)
	w = nil
	runtime.GC()
	runtime.ReadMemStats(&without)
	if with.HeapAlloc > without.HeapAlloc {
		run.retained = with.HeapAlloc - without.HeapAlloc
	}
	return run
}

func rdMedian(v []float64) float64 {
	if len(v) == 0 {
		return 0
	}
	s := slices.Clone(v)
	sort.Float64s(s)
	return s[len(s)/2]
}

// rdReport prints one replay: rows, rows with one decrypted sender, rows
// with several, double rows (same channel and single sender, or a shared
// sample message), and the delay from the chain's first message to the row.
func rdReport(t *testing.T, label string, run rdRun, bot string, botFirst int64) {
	one, many, none, double := 0, 0, 0, 0
	var delays []float64
	type ck struct {
		ch     byte
		sender string
	}
	bySender := map[ck]int{}
	byMsg := map[string]int{}
	parent := make([]int, len(run.entries))
	for i := range parent {
		parent[i] = i
	}
	var find func(int) int
	find = func(i int) int {
		for parent[i] != i {
			i = parent[i]
		}
		return i
	}
	shared := map[int]bool{}
	botRows, botDelay := 0, 0.0
	for i, e := range run.entries {
		switch {
		case len(e.v.Senders) == 1:
			one++
			bySender[ck{e.v.Channel, e.v.Senders[0].Name}]++
		case len(e.v.Senders) > 1:
			many++
		default:
			none++
		}
		for _, h := range e.v.Samples {
			if j, ok := byMsg[h]; ok && j != i {
				shared[i], shared[j] = true, true
				parent[find(i)] = find(j)
			}
			byMsg[h] = i
		}
		if e.listedAt > 0 {
			delays = append(delays, float64(e.listedAt-e.v.Since)/1e9)
		}
		if bot != "" && len(e.v.Senders) > 0 && e.v.Senders[0].Name == bot {
			botRows++
			botDelay = float64(e.listedAt)/1e9 - float64(botFirst)
		}
	}
	for _, n := range bySender {
		if n > 1 {
			double += n - 1
		}
	}
	groups := 0
	for i := range parent {
		if find(i) == i {
			groups++
		}
	}
	maxD := 0.0
	for _, d := range delays {
		maxD = max(maxD, d)
	}
	t.Logf("%s: rows %d | one sender %d | several senders %d | not decrypted %d | double by sender %d | rows sharing a message %d (%d after folding) | delay median %.0f s max %.0f s | test bot rows %d delay %.0f s | cpu %s wall %s alloc %d MB heap peak %d MB retained %d KB",
		label, len(run.entries), one, many, none, double, len(shared), groups, rdMedian(delays), maxD, botRows, botDelay,
		run.cpu.Round(time.Millisecond), run.wall.Round(time.Millisecond), run.alloc>>20, run.peak>>20, run.retained>>10)
	if os.Getenv("AS_1794_ROWS") != "" {
		for _, e := range run.entries {
			names := make([]string, 0, len(e.v.Senders))
			for _, s := range e.v.Senders {
				names = append(names, fmt.Sprintf("%s:%d", s.Name, s.Messages))
			}
			t.Logf("  %s ch=%02X hop=%s direct=%v period=%s msgs=%d running=%v senders=%s", e.v.ID[:8], e.v.Channel, e.v.hopHex(), e.v.Direct, e.v.Period, e.v.Messages, e.v.Running, strings.Join(names, ","))
		}
	}
}

func TestAutomaticSendersRealData1794(t *testing.T) {
	path := os.Getenv("AS_1794_TSV")
	if path == "" {
		t.Skip("set AS_1794_TSV to a GRP_TXT export to measure (#1794)")
	}
	rows := rdLoad(t, path)
	bot := os.Getenv("AS_1794_BOT")
	var botFirst int64
	for _, r := range rows {
		if bot != "" && r.sender == bot && (botFirst == 0 || r.ts < botFirst) {
			botFirst = r.ts
		}
	}
	recs := rdRecords(rows)
	t.Logf("%d receptions, %d records", len(rows), len(recs))
	liveRun := rdReplay(t, recs, true)
	rdReport(t, "live", liveRun, bot, botFirst)
	if os.Getenv("AS_1794_LIVE_ONLY") != "" {
		return
	}
	rebuild := rdReplay(t, rdRecords(rows), false)
	rdReport(t, "rebuild", rebuild, bot, botFirst)
	same := len(liveRun.entries) == len(rebuild.entries)
	for i := 0; same && i < len(liveRun.entries); i++ {
		a, b := liveRun.entries[i].v, rebuild.entries[i].v
		same = a.ID == b.ID && a.Messages == b.Messages && a.Running == b.Running
	}
	t.Logf("live and rebuild give the same rows: %v", same)
	seeds := 20
	if s, err := strconv.Atoi(os.Getenv("AS_1794_SEEDS")); err == nil {
		seeds = s
	}
	var counts []int
	for s := 1; s <= seeds; s++ {
		r := rdReplay(t, rdRecords(rdShuffle(rows, int64(s))), false)
		counts = append(counts, len(r.entries))
	}
	t.Logf("shuffle inside each hour, %d seeds: rows per seed %v", seeds, counts)
}
