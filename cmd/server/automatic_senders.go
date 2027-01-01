package main

import (
	"container/heap"
	"crypto/sha256"
	"log"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meshcore-analyzer/anomaly"
)

// Automatic senders (#1645 M1): the #474 periodic rule on live data, in
// server memory, served read-only by GET /api/analytics/automatic-senders.
//
// Data flow. The store's live ingest calls observe for every new
// observation under s.mu. For a GRP_TXT it copies a small record into a
// bounded queue (O(1), never blocks: a full queue drops the record and the
// answer says coverageReduced). One worker goroutine feeds the records, in
// the order they were stored, to an anomaly.Normalizer (settle window,
// median time) and an anomaly.Detector (periodic rule) and keeps the
// entries. It publishes an immutable snapshot behind an atomic pointer,
// which the endpoint reads without a lock.
//
// Startup. The startup load is skipped: observe does nothing until the
// worker arms it once the startup load and the startup hash migration are
// done (startAutomaticSenders). Arming comes first, then the
// worker copies the GRP_TXT observations the store already holds (in
// chunks under s.mu.RLock) and replays them in row-ID order, which is the
// order they were stored. An observation both copied and queued is
// rejected by the Normalizer as a duplicate or as late, so nothing is
// counted twice. Until the replay is done the answer says warmingUp.
//
// Time. An observation's event time is its stored time, never the wall
// clock, so a restart rebuilds the same events, entry IDs and times. Its
// arrival is the newest observation time fed so far (a monotone clock over
// the stored order), and Advance uses the newest observation time in the
// store. The wall clock is read for two guards only. An observation stamped
// more than asFutureTolerance ahead of it is dropped and counted. One
// stamped ahead by less (an observer whose clock runs fast) keeps its time,
// but nothing is received in the future: it moves the arrival clock no
// further than the wall clock, and an event whose time is still ahead of
// the arrival clock waits in a bounded hold until the clock reaches it.
// Fed at once, it would move the detector's frontier ahead of every other
// observer's messages, which would then all come out late.
//
// Key (#1794). A message decrypted here with a sender name is keyed by that
// name on its channel (anomaly.Event.Origin: the first 8 bytes of SHA-256
// of the name), so its first repeater, which where repeaters are dense
// changes from message to message, no longer splits one sender's pulses.
// Every other message keeps the stream key of channel, route class and
// first repeater. Each message still goes to exactly one key, so the
// rule's chance bound (MaxChance, per key and per pulse) is unchanged. The
// first repeater shown on a sender's row is the one that relayed most of
// its counted messages first (see asEntry.countHop).
//
// Off (automaticSenders.enabled false, the default): the store holds a nil
// *automaticSenders, so there is no goroutine, no queue, no memory and the
// hook is one nil test.

// asFutureTolerance: the ingestor already replaces naive receive times
// more than 15 min off with its own clock (resolveRxTime, #1463); a stored
// time further ahead than that is not a usable arrival time.
const asFutureTolerance = 15 * time.Minute

const (
	asMaxSamples       = 20 // sample packet hashes per entry
	asMaxSenderNames   = 16 // distinct sender names counted per entry
	asMaxHopsCounted   = 16 // distinct first repeaters counted per sender entry (#1794)
	asSnapshotSenders  = 8  // names kept in the snapshot, filtered per request to 3
	asRebuildChunk     = 2000
	asTickInterval     = 5 * time.Second
	asPublishMinPeriod = time.Second
)

// asTxFacts is what one transmission contributes to an entry. It is built
// at the hook from the store's own fields: the frame (channel byte,
// payload size) and the decoded message (only when it was decrypted here).
type asTxFacts struct {
	hash         string
	channel      byte
	payload      uint8
	payloadKnown bool
	decrypted    bool   // decoded type CHAN: a message decrypted with this site's key
	chanName     string // set only when decrypted
	sender       string // set only when decrypted
	// #1804: the time of the transmission's first stored observation, the
	// frame length (airtime), and the body's first word (a substring of the
	// decoded text, at most rbWordMax bytes) with its word count (up to 5)
	first    int64
	frameLen uint16
	word     string
	words    uint8
	// relaysFlood: relays is the flood copies' figure (relayFigure, #2106).
	// It takes the padding byte after words.
	relaysFlood bool
	// relays (#1804 M3) is the transmission's distinct repeaters
	// (distinctRelayCount): the highest (relaysFlood, relays) of the copies
	// the worker has seen (asRaiseRelays)
	relays uint16
}

// asRecord is one queued observation (40 bytes plus the shared facts).
type asRecord struct {
	fx    *asTxFacts
	obsID int
	ts    int64 // observation data time, unix nanos
	// firstTs is the time of the transmission's first stored observation:
	// a copy heard more than the finalized horizon after it is a re-hearing
	// the Normalizer would no longer recognise.
	firstTs int64
	route   anomaly.RouteClass
	hopW    uint8
	hop     [anomaly.MaxHopWidth]byte
	// relaysFlood and relays are the transmission's relayFigure once this
	// observation was indexed (#1804 M3, #2106; asRelays), relays at most
	// 65535. relaysFlood takes the padding byte after hop: still 40 bytes.
	relaysFlood bool
	relays      uint16
}

type automaticSenders struct {
	cfg AutomaticSendersConfig
	// now is read only by the future-time guards. Tests replace it.
	now func() time.Time
	// tick is how often the worker advances to the store's newest time
	// without new GRP_TXT traffic (asTickInterval; tests shorten it).
	tick time.Duration

	armed atomic.Bool
	qmu   sync.Mutex
	queue []asRecord
	// dropped counts records refused by a full queue (coverageReduced).
	dropped atomic.Uint64
	wake    chan struct{}
	snap    atomic.Pointer[asSnapshot]
	// enqueued counts records accepted into the queue (stats only).
	enqueued atomic.Uint64

	stopOnce sync.Once
	stop     chan struct{}
	done     chan struct{}

	// the endpoint's 30 s base cache (automatic_senders_api.go)
	cache asCache
}

// newAutomaticSenders returns nil when the feature is off.
func newAutomaticSenders(cfg *Config) *automaticSenders {
	c := cfg.automaticSendersConfig()
	if !c.Enabled {
		return nil
	}
	c.Replies.preset = resolveLoRaPresetConfig(cfg, nil)
	a := &automaticSenders{cfg: c, now: time.Now, tick: asTickInterval, wake: make(chan struct{}, 1),
		stop: make(chan struct{}), done: make(chan struct{})}
	a.snap.Store(&asSnapshot{warmingUp: true, rule: c.ruleView(), replyRule: c.replyRuleView()})
	return a
}

// observe is the ingest hook: the caller holds s.mu and has just appended
// obs to tx and indexed its repeaters. relays is s.asRelays(tx). O(1): a
// payload-type test, a few field reads and one append under a short mutex.
func (a *automaticSenders) observe(tx *StoreTx, obs *StoreObs, relays asRelayFig) {
	if a == nil || !a.armed.Load() {
		return
	}
	r, ok := asRecordOf(tx, obs, nil)
	if !ok {
		return
	}
	r.relays, r.relaysFlood = asRelayCount(relays.n), relays.floodOnly
	a.qmu.Lock()
	if len(a.queue) >= a.cfg.Limits.Queue {
		a.qmu.Unlock()
		a.dropped.Add(1)
		return
	}
	a.queue = append(a.queue, r)
	a.qmu.Unlock()
	a.enqueued.Add(1)
	select {
	case a.wake <- struct{}{}:
	default:
	}
}

// asRecordOf builds the record of one GRP_TXT observation. fx, when
// non-nil, is the transmission's facts already built (the rebuild shares
// one per transmission). The caller holds s.mu (read or write).
func asRecordOf(tx *StoreTx, obs *StoreObs, fx *asTxFacts) (asRecord, bool) {
	if tx == nil || obs == nil || tx.PayloadType == nil || *tx.PayloadType != PayloadGRP_TXT {
		return asRecord{}, false
	}
	t, ok := obs.ParsedTime()
	if !ok {
		return asRecord{}, false
	}
	if fx == nil {
		if fx, ok = asFactsOf(tx); !ok {
			return asRecord{}, false
		}
	}
	if fx.first == 0 {
		fx.first = t.UnixNano()
	}
	r := asRecord{fx: fx, obsID: obs.ID, ts: t.UnixNano(), firstTs: fx.first, route: anomaly.RouteClassUnknown}
	if rt, ok := observationRouteType(obs, tx); ok {
		r.route = asRouteClass(rt)
	}
	if w, hop, ok := firstHopFromPathJSON(obs.PathJSON); ok {
		r.hopW, r.hop = w, hop
	}
	return r, true
}

func asRelayCount(n int) uint16 { return uint16(min(max(n, 0), 0xffff)) }

// asRelayFig is the hook's repeater figure for one copy: relayFigure.
type asRelayFig struct {
	n         int
	floodOnly bool
}

// asRelays is the hook's repeater figure for tx (#1804 M3): its distinct
// repeaters so far, read where Relay Airtime Share reads them
// (relayFigure, the map reads of distinctRelayCount), for a GRP_TXT while
// the worker is armed; zero otherwise. The caller holds s.mu, after indexing
// the observation's resolved path.
func (s *PacketStore) asRelays(tx *StoreTx) asRelayFig {
	if a := s.autoSenders; a == nil || !a.armed.Load() || tx.PayloadType == nil || *tx.PayloadType != PayloadGRP_TXT {
		return asRelayFig{}
	}
	n, flood := s.relayFigure(tx)
	return asRelayFig{n, flood}
}

// asRaiseRelays keeps the higher of fx's repeater figure and a copy's:
// (floodOnly, n) in that order. A figure that a flood copy decided replaces
// one that counted direct copies' hops still to go, even a higher one
// (#2106); within one kind the count only grows. So the result does not
// depend on the order the worker sees the copies in.
func asRaiseRelays(fx *asTxFacts, n uint16, floodOnly bool) {
	if floodOnly != fx.relaysFlood {
		if floodOnly {
			fx.relays, fx.relaysFlood = n, true
		}
		return
	}
	if n > fx.relays {
		fx.relays = n
	}
}

// asRouteClass maps a firmware route type (Packet.h ROUTE_TYPE_*).
func asRouteClass(rt int) anomaly.RouteClass {
	switch rt {
	case 0:
		return anomaly.RouteClassTransportFlood
	case 1:
		return anomaly.RouteClassFlood
	case 2:
		return anomaly.RouteClassDirect
	case 3:
		return anomaly.RouteClassTransportDirect
	}
	return anomaly.RouteClassUnknown
}

// asFirstObsTime is the time of the transmission's first stored observation,
// the one heard first (heardFirst: the lowest ID, not the earliest time,
// since an observer's clock can be wrong), or 0. Neither path keeps
// tx.Observations in that order: a load from the database lists a
// transmission's observations newest first (ORDER BY o.timestamp DESC), and
// so does live ingest within one poll (IngestNewFromDB), so the first
// element can be the last hearing, up to a minute late. O(observations).
func asFirstObsTime(tx *StoreTx) int64 {
	var first *StoreObs
	for _, o := range tx.Observations {
		if first == nil || heardFirst(o.ID, first.ID) {
			first = o
		}
	}
	if first == nil {
		return 0
	}
	t, ok := first.ParsedTime()
	if !ok {
		return 0
	}
	return t.UnixNano()
}

// asFactsOf reads a GRP_TXT transmission's channel byte and payload size
// from its frame (firmware Mesh.cpp: payload[0] is the channel hash), and
// the channel name and sender from its decoded message when it was
// decrypted here (decoded type CHAN).
func asFactsOf(tx *StoreTx) (*asTxFacts, bool) {
	ch, payload, ok := grpTxtChannelByte(tx.RawHex)
	if !ok {
		return nil, false
	}
	fx := &asTxFacts{hash: tx.Hash, channel: ch, first: asFirstObsTime(tx), frameLen: uint16(min(len(tx.RawHex)/2, 0xffff))}
	if payload >= 0 && payload <= anomaly.MaxPayloadBytes {
		fx.payload, fx.payloadKnown = uint8(payload), true
	}
	if d := tx.ParsedDecoded(); d != nil {
		if typ, _ := d["type"].(string); typ == "CHAN" {
			fx.decrypted = true
			fx.chanName, _ = d["channel"].(string)
			fx.sender, _ = d["sender"].(string)
			text, _ := d["text"].(string)
			fx.word, fx.words = asFirstWord(text, fx.sender)
		}
	}
	return fx, true
}

// grpTxtChannelByte returns the first payload byte of a frame and the
// payload length: header, transport codes for route types 0 and 3, the
// path length byte (bits 6-7 hash size - 1, bits 0-5 hop count; firmware
// Packet.h), the path, then the payload.
func grpTxtChannelByte(rawHex string) (byte, int, bool) {
	n := len(rawHex) / 2
	if n < 2 {
		return 0, 0, false
	}
	hb, ok := hexByte(rawHex, 0)
	if !ok {
		return 0, 0, false
	}
	off := 1
	if rt := int(hb & 3); rt == 0 || rt == 3 {
		off += 4
	}
	pl, ok := hexByte(rawHex, off)
	if !ok {
		return 0, 0, false
	}
	off += 1 + int(pl&63)*(int(pl>>6)+1)
	if off >= n {
		return 0, 0, false
	}
	ch, ok := hexByte(rawHex, off)
	return ch, n - off, ok
}

func hexByte(s string, i int) (byte, bool) {
	if 2*i+2 > len(s) {
		return 0, false
	}
	hi, ok1 := hexNib(s[2*i])
	lo, ok2 := hexNib(s[2*i+1])
	return hi<<4 | lo, ok1 && ok2
}

func hexNib(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	}
	return 0, false
}

// firstHopFromPathJSON reads only the first hop of a stored path_json
// (["AB12","CD34",...]) without parsing the rest: its width in bytes
// (1..3) and its bytes. ok is false for an empty or malformed path.
func firstHopFromPathJSON(p string) (uint8, [anomaly.MaxHopWidth]byte, bool) {
	var hop [anomaly.MaxHopWidth]byte
	i := 0
	for i < len(p) && p[i] != '"' {
		i++
	}
	i++
	j := i
	for j < len(p) && p[j] != '"' {
		j++
	}
	if j >= len(p) {
		return 0, hop, false
	}
	h := p[i:j]
	if len(h) < 2 || len(h)%2 != 0 || len(h) > 2*anomaly.MaxHopWidth {
		return 0, hop, false
	}
	for k := 0; k < len(h)/2; k++ {
		b, ok := hexByte(h, k)
		if !ok {
			return 0, hop, false
		}
		hop[k] = b
	}
	return uint8(len(h) / 2), hop, true
}

// ---- the worker ----

// asStore is what the worker reads from the packet store.
type asStore interface {
	// asRebuildRecords copies the GRP_TXT observations held now.
	asRebuildRecords() []asRecord
	// asNewestObsTime is the newest stored observation time (unix nanos), 0 if none.
	asNewestObsTime() int64
}

// startAutomaticSenders starts the worker (nothing when the feature is
// off). It waits for the startup hash migration, which main.go starts
// after the whole startup load: a rebuild before it would copy
// pre-migration hashes (its samples then no longer found in the store) and
// a legacy/current pair as two transmissions that the migration merges.
func (s *PacketStore) startAutomaticSenders() {
	s.autoSenders.start(s, s.HashMigrationDone())
}

// start runs the worker. ready is closed when the store holds what the
// rebuild should copy (see startAutomaticSenders).
func (a *automaticSenders) start(st asStore, ready <-chan struct{}) {
	if a == nil {
		return
	}
	go a.run(st, ready)
}

// close stops the worker and waits for it.
func (a *automaticSenders) close() {
	if a == nil {
		return
	}
	a.stopOnce.Do(func() { close(a.stop) })
	<-a.done
}

func (a *automaticSenders) run(st asStore, ready <-chan struct{}) {
	defer close(a.done)
	select {
	case <-ready:
	case <-a.stop:
		return
	}
	w, err := newASWorker(a.cfg, a.now)
	if err != nil {
		log.Printf("[automatic-senders] disabled: %v", err)
		return
	}
	a.armed.Store(true)
	started := time.Now()
	recs := st.asRebuildRecords()
	w.feedAll(recs)
	n := len(recs)
	recs = nil
	w.advance(st.asNewestObsTime())
	w.warm = false
	a.publish(w)
	log.Printf("[automatic-senders] rebuilt from %d stored observations in %s", n, time.Since(started).Round(time.Millisecond))

	tick := time.NewTicker(a.tick)
	defer tick.Stop()
	var buf []asRecord
	lastPub := time.Now()
	for {
		ticked := false
		select {
		case <-a.stop:
			return
		case <-a.wake:
		case <-tick.C:
			ticked = true
		}
		buf = a.step(w, st, ticked, buf)
		// a queue drop alone (every record after it excluded) publishes too
		if (w.dirty || a.dropped.Load() != w.lastQueueDrops) && time.Since(lastPub) >= asPublishMinPeriod {
			a.publish(w)
			lastPub = time.Now()
		}
	}
}

// step feeds what the queue holds and, on a tick, then moves the clocks to
// the store's newest row. In that order: a tick first would finalize a
// message whose other observations still wait in the queue, and a rebuild,
// which feeds every row first, would count them. The newest row is read
// before the swap, so every row up to it has been queued (the hook runs
// under the store's write lock).
func (a *automaticSenders) step(w *asWorker, st asStore, ticked bool, buf []asRecord) []asRecord {
	var newest int64
	if ticked {
		newest = st.asNewestObsTime()
	}
	buf = a.swap(buf)
	w.feedAll(buf)
	clear(buf)
	if ticked {
		w.advance(newest)
	}
	return buf[:0]
}

// swap hands the queued records to the worker and gives the queue the
// worker's emptied buffer, so the hook never allocates in steady state.
func (a *automaticSenders) swap(buf []asRecord) []asRecord {
	a.qmu.Lock()
	q := a.queue
	a.queue = buf
	a.qmu.Unlock()
	return q
}

func (a *automaticSenders) publish(w *asWorker) {
	a.snap.Store(w.snapshot(a.dropped.Load()))
	w.dirty = false
}

type asEntry struct {
	id      string
	key     string
	episode string // EventID of the open (or last) episode
	channel byte
	// The first repeater and route shown. A route key's own fields; for a
	// sender key (origin) the leader of hops.
	hopW   uint8
	hop    [anomaly.MaxHopWidth]byte
	direct bool               // no path: heard directly
	route  anomaly.RouteClass // the stream key's route class
	// origin: the key is a sender on its channel (#1794). hops counts the
	// first repeater (and route class) of each counted message, at most
	// asMaxHopsCounted distinct. The one shown (hopW, hop, direct, route)
	// has the most, leadN; only one with strictly more replaces it, so a tie
	// never flips it.
	origin     bool
	originName string // the sender name of a sender key (#1804: its row)
	hops       map[asHop]int
	leadN      int
	period     time.Duration
	jitter     time.Duration
	messages   int
	since      int64
	lastSeen   int64
	stoppedAt  int64
	running    bool
	breaks     int
	chanName   string
	senders    map[string]int
	sizes      map[uint8]int
	samples    [asMaxSamples]string // ring, newest at samplesN-1
	samplesN   int
	samplesHd  int
	sendersCut bool
	// messages on the key since it stopped, within mergeGapHours: added
	// when a restart joins the entry
	afterStop int
}

// asHop is the first repeater of one message (w 0: heard directly) with
// its route class.
type asHop struct {
	route anomaly.RouteClass
	w     uint8
	hop   [anomaly.MaxHopWidth]byte
}

func asHopOf(ev *anomaly.Event) asHop {
	h := asHop{route: ev.RouteClass}
	if ev.RouteKind == anomaly.RouteKindRelay {
		h.w = uint8(ev.FirstHop.Width())
		copy(h.hop[:], ev.FirstHop.Bytes())
	}
	return h
}

// countHop counts one message's first repeater on a sender entry and shows
// the leader.
func (e *asEntry) countHop(h asHop) {
	n, ok := e.hops[h]
	if !ok && len(e.hops) >= asMaxHopsCounted {
		return
	}
	if e.hops == nil {
		e.hops = make(map[asHop]int)
	}
	n++
	e.hops[h] = n
	if n > e.leadN {
		e.leadN = n
		e.route, e.hopW, e.hop, e.direct = h.route, h.w, h.hop, h.w == 0
	}
}

func (e *asEntry) addSample(h string) {
	if e.samplesN < asMaxSamples {
		e.samples[(e.samplesHd+e.samplesN)%asMaxSamples] = h
		e.samplesN++
		return
	}
	e.samples[e.samplesHd] = h
	e.samplesHd = (e.samplesHd + 1) % asMaxSamples
}

// pending event: accepted by the detector, applied to entries once the
// detector's frontier has passed it, in data-time order with candidates.
type asPending struct {
	t   int64
	id  anomaly.TxID
	key string
	fx  *asTxFacts
	hop asHop // the event's first repeater, for a sender entry
}

type asPendingHeap []asPending

func (h asPendingHeap) Len() int { return len(h) }
func (h asPendingHeap) Less(i, j int) bool {
	if h[i].t != h[j].t {
		return h[i].t < h[j].t
	}
	return h[i].id < h[j].id
}
func (h asPendingHeap) Swap(i, j int)       { h[i], h[j] = h[j], h[i] }
func (h *asPendingHeap) Push(x interface{}) { *h = append(*h, x.(asPending)) }
func (h *asPendingHeap) Pop() interface{} {
	old := *h
	p := old[len(old)-1]
	old[len(old)-1] = asPending{}
	*h = old[:len(old)-1]
	return p
}

type asWorker struct {
	cfg   AutomaticSendersConfig
	now   func() time.Time
	norm  *anomaly.Normalizer
	det   *anomaly.Detector
	clock int64 // arrival clock: newest observation time fed (unix nanos)
	// facts of transmissions pending in the Normalizer, by ID; bounded by
	// the Normalizer's pending cap (an entry leaves when its event does)
	facts   map[anomaly.TxID]*asTxFacts
	pend    asPendingHeap
	cands   []anomaly.Candidate
	entries map[string]*asEntry // by entry ID
	byKey   map[string]*asEntry // newest entry per stream key
	warm    bool
	dirty   bool

	firstData int64 // oldest observation time fed
	// data time of the last refused entry / last cut evidence; the flags
	// say whether it happened at all (a cut before any data has time 0)
	truncatedAt, reducedAt    int64
	truncatedSet, reducedSet  bool
	futureDropped, oldDropped uint64
	ahead                     uint64 // observation times ahead of the wall clock (arrival held back)
	lastNormCut, lastDetCut   uint64
	lastQueueDrops            uint64
	// finalized events on their way to the detector, in time order; one
	// whose time is ahead of the arrival clock (a fast observer) waits
	// until the clock reaches it (release)
	hold       asHoldHeap
	holdForced uint64
	// replies tracks senders that answer commands (#1804); nil when
	// replyBots is off
	replies *rbTracker
}

func newASWorker(cfg AutomaticSendersConfig, now func() time.Time) (*asWorker, error) {
	n, err := anomaly.NewNormalizer(cfg.normalizerConfig())
	if err != nil {
		return nil, err
	}
	d, err := anomaly.New(cfg.detectorConfig())
	if err != nil {
		return nil, err
	}
	w := &asWorker{cfg: cfg, now: now, norm: n, det: d, facts: make(map[anomaly.TxID]*asTxFacts),
		entries: make(map[string]*asEntry), byKey: make(map[string]*asEntry), warm: true}
	if cfg.Replies.Enabled {
		w.replies = newRBTracker(cfg)
	}
	return w, nil
}

// feedAll feeds records in row-ID order, then applies what the detector
// decided.
func (w *asWorker) feedAll(recs []asRecord) {
	if len(recs) == 0 {
		return
	}
	if !slices.IsSortedFunc(recs, func(a, b asRecord) int { return a.obsID - b.obsID }) {
		slices.SortStableFunc(recs, func(a, b asRecord) int { return a.obsID - b.obsID })
	}
	now := w.now().UnixNano()
	future := now + int64(asFutureTolerance)
	horizon := int64(w.cfg.Limits.FinalizedHorizon)
	for i := range recs {
		r := &recs[i]
		if r.ts > future {
			w.futureDropped++
			w.dirty = true
			continue
		}
		// An observer whose clock runs fast (by less than the guard) keeps
		// its stored time as event time, so a rebuild sees the same input.
		// Nothing is received in the future: its arrival is now at the
		// latest, so it cannot pull the arrival clock ahead.
		arrival := r.ts
		if r.ts > now {
			arrival = now
			w.ahead++
		}
		if w.cfg.isExcluded(r.fx.channel) {
			continue
		}
		// A re-hearing after the Normalizer forgot the transmission would
		// start it again and count it twice. Within the finalized horizon
		// the Normalizer rejects it as late; past it (heard that long after
		// the transmission's first stored observation, or stamped that long
		// behind the arrival clock) it is dropped here.
		if r.ts-r.firstTs > horizon || w.clock-r.ts > horizon {
			w.oldDropped++
			continue
		}
		w.feed(r, arrival)
	}
	w.settle()
}

func (w *asWorker) feed(r *asRecord, arrival int64) {
	if arrival > w.clock {
		w.clock = arrival
	}
	if w.firstData == 0 || r.ts < w.firstData {
		w.firstData = r.ts
	}
	ch, _ := anomaly.NewChannelHash([]byte{r.fx.channel})
	o := anomaly.Observation{TxID: anomaly.TxID(r.fx.hash), ObsID: strconv.Itoa(r.obsID),
		Time: time.Unix(0, r.ts).UTC(), ArrivedAt: time.Unix(0, w.clock).UTC(), PayloadType: PayloadGRP_TXT,
		Channel: ch, RouteClass: r.route, PayloadKnown: r.fx.payloadKnown}
	if r.fx.payloadKnown {
		o.PayloadBytes = int(r.fx.payload)
	}
	if r.fx.decrypted {
		o.Decryption = anomaly.DecryptDecrypted
	}
	if r.hopW > 0 && (r.route == anomaly.RouteClassFlood || r.route == anomaly.RouteClassTransportFlood) {
		// The first hop is all the stream key reads; the route is kept to it.
		if rt, err := anomaly.NewRoute(int(r.hopW), r.hop[:r.hopW]); err == nil {
			o.Path = rt
		}
	}
	res := w.norm.Add(o)
	fx := w.facts[o.TxID]
	if fx == nil && res.Status == anomaly.ObsAccepted {
		fx = r.fx
		w.facts[o.TxID] = fx
	}
	if fx == nil && w.replies != nil {
		// finalized, not yet counted: a late copy can still raise the
		// repeater count (#1804 M3)
		fx = w.replies.held[r.fx.hash]
	}
	if fx != nil {
		asRaiseRelays(fx, r.relays, r.relaysFlood)
	}
	w.observe(res.Events)
}

func (w *asWorker) observe(evs []anomaly.Event) {
	for i := range evs {
		e := evs[i]
		fx := w.facts[e.ID]
		delete(w.facts, e.ID)
		heap.Push(&w.hold, asHeld{ev: e, fx: fx})
	}
	w.release()
}

// release feeds the detector, in time order, every held event the arrival
// clock has reached. The Normalizer finalizes in deadline order, so after
// a clock jump a fast observer's event could otherwise come before an
// older one and make it late. An event still ahead of the clock (a fast
// observer's time) waits; when more than Limits.MaxReorderBuffer wait, the
// earliest is fed early and the cut counts as reduced coverage.
func (w *asWorker) release() {
	for w.hold.Len() > 0 && w.hold[0].ev.Time.UnixNano() <= w.clock {
		h := heap.Pop(&w.hold).(asHeld)
		w.detect(h.ev, h.fx)
	}
	for w.hold.Len() > w.cfg.Limits.MaxReorderBuffer {
		w.holdForced++
		h := heap.Pop(&w.hold).(asHeld)
		w.detect(h.ev, h.fx)
	}
}

func (w *asWorker) detect(e anomaly.Event, fx *asTxFacts) {
	// The reply tracker's hold releases as the clock moves: a rebuild
	// feeds every stored row in one call (#1804).
	if w.replies != nil && fx != nil {
		over := w.replies.push(fx)
		if w.replies.release(w.clock) || over {
			w.dirty = true
		}
	}
	e.Origin = asOrigin(fx)
	res := w.det.Observe(e)
	if res.Status == anomaly.StatusAccepted && fx != nil {
		p := asPending{t: e.Time.UnixNano(), id: e.ID, key: anomaly.StreamKeyOf(e).String(), fx: fx}
		if !e.Origin.IsZero() {
			p.hop = asHopOf(&e) // only a sender entry counts first repeaters
		}
		heap.Push(&w.pend, p)
	}
	w.collect(res)
}

// asOrigin is the sender identity of a message decrypted here with a sender
// name (#1794), else zero. It is computed in the worker, never at the hook.
func asOrigin(fx *asTxFacts) anomaly.Origin {
	var o anomaly.Origin
	if fx == nil || !fx.decrypted || fx.sender == "" {
		return o
	}
	sum := sha256.Sum256([]byte(fx.sender))
	copy(o[:], sum[:])
	if o.IsZero() {
		o[0] = 1 // a zero prefix means "unknown"; 2^-64
	}
	return o
}

// asHeld is an event held until the arrival clock reaches its time.
type asHeld struct {
	ev anomaly.Event
	fx *asTxFacts
}

type asHoldHeap []asHeld

func (h asHoldHeap) Len() int { return len(h) }
func (h asHoldHeap) Less(i, j int) bool {
	if !h[i].ev.Time.Equal(h[j].ev.Time) {
		return h[i].ev.Time.Before(h[j].ev.Time)
	}
	return h[i].ev.ID < h[j].ev.ID
}
func (h asHoldHeap) Swap(i, j int)       { h[i], h[j] = h[j], h[i] }
func (h *asHoldHeap) Push(x interface{}) { *h = append(*h, x.(asHeld)) }
func (h *asHoldHeap) Pop() interface{} {
	old := *h
	p := old[len(old)-1]
	old[len(old)-1] = asHeld{}
	*h = old[:len(old)-1]
	return p
}

func (w *asWorker) collect(res anomaly.Result) {
	w.cands = append(w.cands, res.Candidates...)
	for res.More {
		res = w.det.Drain()
		w.cands = append(w.cands, res.Candidates...)
	}
}

// advance moves both clocks to the store's newest observation time (never
// back, never past the future guard), so pending transmissions finalize
// and quiet episodes end without new traffic. Only stored rows move the
// clock: following a fast observer's stamp ahead of them would finalize an
// honest message before its slowest observer's row came (a rebuild counts
// that row). So on a quiet store a fast observer's own events wait for the
// next row.
func (w *asWorker) advance(newest int64) {
	now := w.now().UnixNano()
	if newest > now+int64(asFutureTolerance) {
		newest = 0
	}
	if newest > now {
		newest = now // as feedAll: nothing is received in the future
	}
	if newest > w.clock {
		w.clock = newest
	}
	if w.clock == 0 {
		return
	}
	t := time.Unix(0, w.clock).UTC()
	w.observe(w.norm.Advance(t).Events) // also releases held events the clock reached
	w.collect(w.det.Advance(t))
	w.settle()
}

// settle applies candidates and the events the detector has processed, in
// data-time order. A candidate goes before an event at the same time: an
// activation counts the chain's events (the trigger among them), and the
// trigger then adds itself again, so the activation counts one less.
func (w *asWorker) settle() {
	frontier := w.det.Snapshot().Frontier.UnixNano()
	ci := 0
	for {
		var next *anomaly.Candidate
		if ci < len(w.cands) {
			next = &w.cands[ci]
		}
		evOK := w.pend.Len() > 0 && w.pend[0].t <= frontier
		switch {
		case next != nil && (!evOK || next.At.UnixNano() <= w.pend[0].t):
			w.apply(next)
			ci++
		case evOK:
			w.applyEvent(heap.Pop(&w.pend).(asPending))
		default:
			clear(w.cands)
			w.cands = w.cands[:0]
			if w.replies != nil && w.replies.release(w.clock) {
				w.dirty = true
			}
			w.noteCuts()
			w.expire()
			return
		}
	}
}

func (w *asWorker) apply(c *anomaly.Candidate) {
	if c.Kind != anomaly.KindPeriodic || c.Key.Scope != anomaly.ScopeStream {
		return
	}
	key := c.Key.String()
	switch c.To {
	case anomaly.StateActive:
		w.activate(c, key)
	case anomaly.StateEnded:
		if e := w.byKey[key]; e != nil && e.running && e.episode == c.EventID {
			e.running, e.afterStop = false, 0
			e.stoppedAt = c.At.UnixNano()
			w.dirty = true
		}
	}
}

func (w *asWorker) activate(c *anomaly.Candidate, key string) {
	at := c.At.UnixNano()
	n, since := 0, at
	var period, jitter time.Duration
	if ev := c.Periodic; ev != nil {
		n, period, jitter = ev.Events, ev.Period, ev.JitterMedian
		if !ev.ChainStart.IsZero() {
			since = ev.ChainStart.UnixNano()
		}
	}
	if c.TriggerID != "" && n > 0 {
		n-- // the trigger event is applied right after and counts itself
	}
	w.dirty = true
	gap := int64(w.cfg.MergeGapHours) * int64(time.Hour)
	if e := w.byKey[key]; e != nil && e.running && e.episode != c.EventID {
		// The end of its last episode never arrived (the detector dropped
		// the candidate for capacity): a new episode means the old one is
		// over, at its last message at the latest. Otherwise it would stay
		// running for ever and hold a slot.
		e.running, e.stoppedAt, e.afterStop = false, e.lastSeen, 0
	}
	if e := w.byKey[key]; e != nil && !e.running && at-e.stoppedAt <= gap {
		// The new chain may reach back across the break into messages the
		// entry already counted (MaxMissing lets one gap bridge missed
		// pulses), so its event count is not used: the messages since the
		// stop were counted aside (applyEvent), and the trigger counts itself.
		n = e.afterStop
		e.afterStop = 0
		e.running, e.episode = true, c.EventID
		e.breaks++
		e.messages += n
		e.period, e.jitter = period, jitter
		e.lastSeen = max(e.lastSeen, at)
		return
	}
	if len(w.entries) >= w.cfg.MaxEntries {
		var victim *asEntry
		for _, e := range w.entries {
			if !e.running && (victim == nil || e.lastSeen < victim.lastSeen || e.lastSeen == victim.lastSeen && e.id < victim.id) {
				victim = e
			}
		}
		if victim == nil {
			// every entry is running: refuse, never drop a running one
			w.truncatedAt, w.truncatedSet = max(w.truncatedAt, at), true
			return
		}
		w.remove(victim)
	}
	e := &asEntry{id: c.EventID, key: key, episode: c.EventID, period: period, jitter: jitter, messages: n,
		since: since, lastSeen: at, running: true, route: c.Key.RouteClass}
	if ch := c.Key.Channel.Bytes(); len(ch) == 1 {
		e.channel = ch[0]
	}
	if !c.Key.Origin.IsZero() {
		// a sender key: the first repeater comes from its messages
		// (countHop), starting with the trigger applied right after
		e.origin, e.route = true, anomaly.RouteClassUnknown
	} else if c.Key.FirstHop.IsZero() {
		e.direct = true
	} else {
		e.hopW = uint8(c.Key.FirstHop.Width())
		copy(e.hop[:], c.Key.FirstHop.Bytes())
	}
	w.entries[e.id] = e
	w.byKey[key] = e
}

func (w *asWorker) remove(e *asEntry) {
	delete(w.entries, e.id)
	if w.byKey[e.key] == e {
		delete(w.byKey, e.key)
	}
}

func (w *asWorker) applyEvent(p asPending) {
	e := w.byKey[p.key]
	if e == nil {
		return
	}
	if !e.running {
		if p.t-e.stoppedAt <= int64(w.cfg.MergeGapHours)*int64(time.Hour) {
			e.afterStop++
		}
		return
	}
	e.messages++
	e.lastSeen = max(e.lastSeen, p.t)
	e.addSample(p.fx.hash)
	if e.origin {
		e.countHop(p.hop)
		if e.originName == "" && p.fx.decrypted {
			e.originName = p.fx.sender
		}
	}
	if p.fx.payloadKnown {
		if e.sizes == nil {
			e.sizes = make(map[uint8]int)
		}
		e.sizes[p.fx.payload]++
	}
	if p.fx.decrypted {
		if p.fx.chanName != "" {
			e.chanName = p.fx.chanName
		}
		if p.fx.sender != "" {
			if e.senders == nil {
				e.senders = make(map[string]int)
			}
			if _, ok := e.senders[p.fx.sender]; ok || len(e.senders) < asMaxSenderNames {
				e.senders[p.fx.sender]++
			} else {
				e.sendersCut = true
			}
		}
	}
	w.dirty = true
}

// noteCuts records the data time at which a limit last cut evidence.
func (w *asWorker) noteCuts() {
	ns := w.norm.Stats()
	nc := ns.DroppedFanout + ns.ForcedFinalizations + ns.FinalizedIDsEvictedEarly
	ds := w.det.Snapshot()
	dc := ds.DedupEvictedEarly + ds.EpisodesEvicted + ds.ReorderForced + ds.CandidatesDropped + ds.TruncatedInputs + w.holdForced
	for _, n := range ds.CapacityEvictions {
		dc += n
	}
	if w.replies != nil {
		dc += w.replies.cuts
	}
	if nc != w.lastNormCut || dc != w.lastDetCut {
		w.lastNormCut, w.lastDetCut = nc, dc
		w.reducedAt, w.reducedSet = w.clock, true
		w.dirty = true
	}
}

// expire drops entries windowDays after their last pulse.
func (w *asWorker) expire() {
	lim := w.clock - int64(w.cfg.WindowDays)*24*int64(time.Hour)
	for _, e := range w.entries {
		if !e.running && e.lastSeen < lim {
			w.remove(e)
			w.dirty = true
		}
	}
}

// ---- snapshot ----

// asSnapshot is immutable once published.
type asSnapshot struct {
	warmingUp       bool
	coverageFrom    int64
	clock           int64
	truncated       bool
	coverageReduced bool
	rule            AutomaticSenderRule
	entries         []asEntryView // running first, then lastSeen desc, then ID
	// #1804: senders that answer commands; replies is nil while replyBots
	// is off
	replyRule AutomaticSendersReplyRule
	replies   *rbSnapshot
}

type asEntryView struct {
	ID, Key    string
	Group      string // ID of the oldest entry of the same key
	Channel    byte
	ChanName   string
	Direct     bool
	Route      anomaly.RouteClass
	HopW       uint8
	Hop        [anomaly.MaxHopWidth]byte
	Period     time.Duration
	Jitter     time.Duration
	Messages   int
	Typical    int
	Since      int64
	LastSeen   int64
	Running    bool
	StoppedAt  int64
	Breaks     int
	Senders    []AutomaticSenderName // most messages first, at most asSnapshotSenders
	Samples    []string              // newest first
	SendersCut bool
	Origin     string // the sender name of a sender key, else ""
}

func (v asEntryView) hopHex() string {
	if v.HopW == 0 {
		return ""
	}
	return asUpperHex(v.Hop[:v.HopW])
}

func asUpperHex(b []byte) string {
	const digits = "0123456789ABCDEF"
	out := make([]byte, 2*len(b))
	for i, c := range b {
		out[2*i], out[2*i+1] = digits[c>>4], digits[c&15]
	}
	return string(out)
}

func (w *asWorker) snapshot(queueDrops uint64) *asSnapshot {
	window := int64(w.cfg.WindowDays) * 24 * int64(time.Hour)
	if queueDrops != w.lastQueueDrops {
		w.lastQueueDrops = queueDrops
		w.reducedAt, w.reducedSet = w.clock, true
	}
	s := &asSnapshot{warmingUp: w.warm, coverageFrom: w.firstData, clock: w.clock, rule: w.cfg.ruleView(), replyRule: w.cfg.replyRuleView(),
		truncated:       w.truncatedSet && w.truncatedAt >= w.clock-window,
		coverageReduced: w.reducedSet && w.reducedAt >= w.clock-window}
	if s.coverageFrom != 0 && s.coverageFrom < w.clock-window {
		s.coverageFrom = w.clock - window
	}
	// The runs of one key are one group, named by the id of its oldest run
	// (#1794): a sender key's runs can show different first repeaters, and
	// two senders can show the same one, so the tab groups by this id.
	oldest := make(map[string]*asEntry, len(w.entries))
	for _, e := range w.entries {
		if o := oldest[e.key]; o == nil || e.since < o.since || e.since == o.since && e.id < o.id {
			oldest[e.key] = e
		}
	}
	s.entries = make([]asEntryView, 0, len(w.entries))
	for _, e := range w.entries {
		v := asEntryView{ID: e.id, Key: e.key, Channel: e.channel, ChanName: e.chanName, Direct: e.direct,
			Route: e.route, HopW: e.hopW, Hop: e.hop, Period: e.period, Jitter: e.jitter, Messages: e.messages, Since: e.since,
			LastSeen: e.lastSeen, Running: e.running, StoppedAt: e.stoppedAt, Breaks: e.breaks, SendersCut: e.sendersCut,
			Origin: e.originName}
		v.Group = oldest[e.key].id
		best := -1
		for size, n := range e.sizes {
			if n > best || n == best && int(size) < v.Typical {
				best, v.Typical = n, int(size)
			}
		}
		for name, n := range e.senders {
			v.Senders = append(v.Senders, AutomaticSenderName{Name: name, Messages: n})
		}
		slices.SortFunc(v.Senders, func(a, b AutomaticSenderName) int {
			if a.Messages != b.Messages {
				return b.Messages - a.Messages
			}
			if a.Name < b.Name {
				return -1
			}
			if a.Name > b.Name {
				return 1
			}
			return 0
		})
		if len(v.Senders) > asSnapshotSenders {
			v.Senders = v.Senders[:asSnapshotSenders]
		}
		v.Samples = make([]string, 0, e.samplesN)
		for i := e.samplesN - 1; i >= 0; i-- {
			v.Samples = append(v.Samples, e.samples[(e.samplesHd+i)%asMaxSamples])
		}
		s.entries = append(s.entries, v)
	}
	if w.replies != nil {
		steady := make(map[string]bool)
		for _, e := range w.entries {
			if e.originName != "" {
				steady[e.originName] = true
			}
		}
		s.replies = w.replies.snapshot(w.clock, steady)
	}
	slices.SortFunc(s.entries, func(a, b asEntryView) int {
		if a.Running != b.Running {
			if a.Running {
				return -1
			}
			return 1
		}
		if a.LastSeen != b.LastSeen {
			if a.LastSeen > b.LastSeen {
				return -1
			}
			return 1
		}
		if a.ID < b.ID {
			return -1
		}
		if a.ID > b.ID {
			return 1
		}
		return 0
	})
	return s
}

func (c AutomaticSendersConfig) ruleView() AutomaticSenderRule {
	return AutomaticSenderRule{MinPeriodSec: int(c.Rule.MinPeriod / time.Second), MaxPeriodSec: int(c.Rule.MaxPeriod / time.Second),
		MinPulses: c.Rule.MinPulses, MaxChance: c.Rule.MaxChance, ExcludedHashes: c.excludedHex()}
}

// ---- the store side ----

// asRebuildRecords copies the stored GRP_TXT observations in chunks under
// s.mu.RLock: the transmission list is copied once, then each chunk reads
// its transmissions' fields under its own short read lock.
func (s *PacketStore) asRebuildRecords() []asRecord {
	s.mu.RLock()
	txs := slices.Clone(s.byPayloadType[PayloadGRP_TXT])
	s.mu.RUnlock()
	var out []asRecord
	for lo := 0; lo < len(txs); lo += asRebuildChunk {
		hi := min(lo+asRebuildChunk, len(txs))
		s.mu.RLock()
		for _, tx := range txs[lo:hi] {
			fx, ok := asFactsOf(tx)
			if !ok {
				continue
			}
			// every copy is indexed already: the final count (#1804 M3)
			n, flood := s.relayFigure(tx)
			fx.relays, fx.relaysFlood = asRelayCount(n), flood
			for _, o := range tx.Observations {
				if r, ok := asRecordOf(tx, o, fx); ok {
					r.relays, r.relaysFlood = fx.relays, fx.relaysFlood
					out = append(out, r)
				}
			}
		}
		s.mu.RUnlock()
	}
	return out
}

// asNewestObsTime is the time of the newest stored observation.
func (s *PacketStore) asNewestObsTime() int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if o := s.byObsID[s.maxObsID]; o != nil {
		if t, ok := o.ParsedTime(); ok {
			return t.UnixNano()
		}
	}
	return 0
}

// asHashHex is a channel byte as the API writes it.
func asHashHex(b byte) string { return asUpperHex([]byte{b}) }
