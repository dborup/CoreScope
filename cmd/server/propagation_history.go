package main

import (
	"context"
	"database/sql"
	"encoding/binary"
	"fmt"
	"hash/maphash"
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// The propagation index's history walk (#1258).
//
// The index is fed by the packet store's ingest, so after a restart it
// knew only the store's retentionHours. The walk seeds it from the DB
// instead: every transmission first seen in the window (propWindowDays,
// from retention.packetDays, at most 31 days), in id order and in chunks of
// propHistChunk transmissions, through the same addTx as a bulk load.
//
// Who classifies what is decided by observation id, so nothing is counted
// twice and no lock is needed to decide it. StartPropagationHistory reads
// the largest observation id (obsMax) before the store's load starts. The
// walk classifies the observations up to obsMax; the store's hooks (load,
// background fill, live polls) only the ones above it, as live
// observations (addTxAfter, propObsAfter). A transmission's mark, or its
// other observations, keep an edge counted by one side from being counted
// again by the other, in either order (addTxWalked joins its edges to a
// mark and makes none). One exception needs a record (review D1): a load
// keeps the newest of two duplicate observations (same observer and path),
// so it may classify a duplicate above obsMax of one the walk reads. While
// the walk runs, the store's side notes the observations above obsMax it
// classifies for transmissions the walk can reach (keep), and the walk
// skips its duplicates of those.
//
// The walk runs in the background once the store's startup load is done, so
// it delays neither readiness nor the load. It never takes s.mu: it reads
// a chunk from the DB (read-only) without any lock, then classifies it
// under prop.mu in slices of at most propHistLockObs observations, so live
// ingest (which takes prop.mu while it holds s.mu) and requests wait for
// one slice at most. It stops between chunks, and in a query, when stop
// is called (shutdown). Requests answer from the index throughout; history
// tells them how far the walk got.

// propHistChunk is the transmissions per chunk (one query); propHistLockObs
// the observations classified per hold of prop.mu: a hold costs what
// classifying that many live observations costs
// (BenchmarkPropagationHistory_Chunk_1258).
const (
	propHistChunk   = 1000
	propHistLockObs = 512
	// propHistKeptCap bounds keep's record: observations of older
	// transmissions classified by the store's side while the walk runs
	// (late receptions and re-heard packets, a few per minute).
	propHistKeptCap = 1 << 16
)

// propHistory is the walk's state on the index.
type propHistory struct {
	obsMax  int64               // observations up to this id are the walk's; 0 = no walk. Under prop.mu
	txMax   int64               // the largest transmission id when obsMax was read. Under prop.mu
	kept    map[uint64]struct{} // keep's record while the walk runs, nil after. Under prop.mu
	seed    maphash.Seed
	days    atomic.Int32
	loaded  atomic.Int32
	loading atomic.Bool
	maxHold atomic.Int64                         // the longest hold of prop.mu, ns
	done    chan struct{}                        // closed when the walk has ended (set by StartPropagationHistory)
	chunk   int                                  // transmissions per chunk; 0 = propHistChunk (tests)
	hook    func(ctx context.Context, chunk int) // tests: called once a chunk is read, before it is classified
}

// keepKey identifies an observation of transmission txID by observer and
// path: the store's duplicate key (lookupObservation).
func (h *propHistory) keepKey(txID int, o *StoreObs) uint64 {
	var m maphash.Hash
	m.SetSeed(h.seed)
	var b [8]byte
	binary.LittleEndian.PutUint64(b[:], uint64(txID))
	m.Write(b[:])
	m.WriteString(o.ObserverID)
	m.WriteByte(0)
	m.WriteString(o.PathJSON)
	return m.Sum64()
}

// keep notes observations above obsMax the store's side classifies for a
// transmission the walk can reach, while the walk runs (see the top of the
// file). Caller holds prop.mu.
func (h *propHistory) keep(refs []propObsRef) {
	if h.kept == nil {
		return
	}
	for _, a := range refs {
		if int64(a.tx.ID) <= h.txMax && len(h.kept) < propHistKeptCap {
			h.kept[h.keepKey(a.tx.ID, a.obs)] = struct{}{}
		}
	}
}

// dropKept removes from tx (a walked one) the observations the store's
// side classified a duplicate of. Caller holds prop.mu.
func (h *propHistory) dropKept(tx *StoreTx) {
	if len(h.kept) == 0 {
		return
	}
	out := tx.Observations[:0]
	for _, o := range tx.Observations {
		if _, dup := h.kept[h.keepKey(tx.ID, o)]; !dup {
			out = append(out, o)
		}
	}
	tx.Observations = out
}

func (ix *propagationIndex) history() PropagationHistory {
	h := &ix.hist
	return PropagationHistory{Loading: h.loading.Load(), DaysLoaded: int(h.loaded.Load()), Days: int(h.days.Load())}
}

// StartPropagationHistory hands the observations in the DB now to the
// history walk and starts it; it must run before the store's startup load
// (RunStartupLoad), which then classifies only newer ones. The walk starts
// once that load is done. stop cancels the walk and waits for it; it is
// safe to call more than once.
func (s *PacketStore) StartPropagationHistory() (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	var once sync.Once
	stop = func() {
		once.Do(func() {
			cancel()
			<-done
		})
	}
	ix := s.prop
	if ix == nil {
		close(done)
		return stop
	}
	ix.hist.done = done
	var obsMax int64
	if s.db == nil || s.db.conn == nil {
		close(done)
		return stop
	}
	var txMax int64
	if err := s.db.conn.QueryRowContext(ctx, `SELECT COALESCE((SELECT MAX(id) FROM observations), 0), COALESCE((SELECT MAX(id) FROM transmissions), 0)`).Scan(&obsMax, &txMax); err != nil || obsMax <= 0 {
		if err != nil {
			log.Printf("[propagation] history: no walk, the observations could not be read: %v", err)
		}
		close(done)
		return stop
	}
	days := propWindowDays(s.config)
	ix.mu.Lock()
	ix.hist.obsMax, ix.hist.txMax = obsMax, txMax
	ix.hist.kept, ix.hist.seed = make(map[uint64]struct{}, 64), maphash.MakeSeed()
	ix.mu.Unlock()
	ix.hist.days.Store(int32(days))
	ix.hist.loading.Store(true)
	go func() {
		defer close(done)
		defer func() { // the record is only needed while the walk runs
			ix.mu.Lock()
			ix.hist.kept = nil
			ix.mu.Unlock()
		}()
		select {
		case <-s.StartupLoadDone():
		case <-ctx.Done():
			return
		}
		t0 := time.Now()
		fromUnix := (s.propNow().Unix()/3600 - int64(days)*24 + 1) * 3600
		txs, obs, err := s.propWalkHistory(ctx, fromUnix, obsMax, days)
		switch {
		case ctx.Err() != nil:
			log.Printf("[propagation] history: stopped after %d transmissions (%d observations), %v", txs, obs, time.Since(t0).Round(time.Millisecond))
		case err != nil:
			// What was walked stays; the rest of the window is missing
			// until it ages out. Not retried: the next start walks again.
			ix.hist.loading.Store(false)
			log.Printf("[propagation] history: walk failed after %d transmissions: %v", txs, err)
		default:
			ix.hist.loaded.Store(int32(days))
			ix.hist.loading.Store(false)
			log.Printf("[propagation] history: %d days, %d transmissions (%d observations) in %v, longest prop.mu hold %v",
				days, txs, obs, time.Since(t0).Round(time.Millisecond), time.Duration(ix.hist.maxHold.Load()).Round(time.Microsecond))
		}
	}()
	return stop
}

// propHistQuery reads one chunk of the walk: the transmissions after a
// transmission id first seen from a bound on, with their observations up
// to obsMax, in the store's order (newest observation first, so a
// duplicate observation is dropped as the store drops it).
func propHistQuery(db *DB, chunk int) string {
	observer, join := "o.observer_id", ""
	if db.isV3() {
		observer, join = "obs.id", " LEFT JOIN observers obs ON obs.rowid = o.observer_idx"
	}
	rawHex := ", NULL"
	if db.hasObsRawHex() {
		rawHex = ", o.raw_hex"
	}
	// +t2.first_seen: walk the rowid range, not the first_seen index (the
	// whole window), which would sort every chunk.
	return `SELECT t.id, t.first_seen, t.route_type, o.id, ` + observer + `, o.snr, o.path_json` + rawHex + `
		FROM (SELECT id, first_seen, route_type FROM transmissions t2
			WHERE t2.id > ? AND +t2.first_seen >= ? ORDER BY t2.id LIMIT ` + fmt.Sprint(chunk) + `) AS t
		LEFT JOIN observations o ON o.transmission_id = t.id AND o.id <= ?` + join + `
		ORDER BY t.id ASC, o.timestamp DESC`
}

// propHistBatch holds one chunk: its transmissions and observations are
// reused from chunk to chunk (addTx keeps no pointer to either).
type propHistBatch struct {
	txs       []StoreTx
	obs       []StoreObs
	snr       []float64
	observers map[string]struct{}
	maxTs     int64
}

// read scans one chunk of rows into b. It returns the transmissions read
// and the last transmission id.
func (b *propHistBatch) read(rows *sql.Rows) (int, int64, error) {
	b.txs, b.obs, b.snr = b.txs[:0], b.obs[:0], b.snr[:0]
	clear(b.observers)
	var (
		txID                              int64
		firstSeen, observer, path, rawHex sql.NullString
		route, obsID                      sql.NullInt64
		snr                               sql.NullFloat64
		last                              int64
		obsOf                             []int // per transmission: its observations' start in b.obs
	)
	for rows.Next() {
		if err := rows.Scan(&txID, &firstSeen, &route, &obsID, &observer, &snr, &path, &rawHex); err != nil {
			return 0, 0, err
		}
		if len(b.txs) == 0 || int64(b.txs[len(b.txs)-1].ID) != txID {
			b.txs = append(b.txs, StoreTx{ID: int(txID), FirstSeen: firstSeen.String, RouteType: nullIntPtr(route)})
			obsOf = append(obsOf, len(b.obs))
			last = txID
			if ts, ok := propParseUnix(firstSeen.String); ok && ts > b.maxTs {
				b.maxTs = ts
			}
		}
		if !obsID.Valid {
			continue
		}
		b.obs = append(b.obs, StoreObs{})
		o := &b.obs[len(b.obs)-1]
		o.ID, o.TransmissionID, o.ObserverID = int(obsID.Int64), int(txID), observer.String
		o.PathJSON, o.wireRoute = path.String, wireRouteFromRawHex(rawHex.String)
		if snr.Valid {
			b.snr = append(b.snr, snr.Float64)
			o.SNR = &propHistHasSNR // pointed at its value in b.snr below
		}
		if observer.String != "" {
			b.observers[observer.String] = struct{}{}
		}
	}
	if err := rows.Err(); err != nil {
		return 0, 0, err
	}
	// The slices are complete: point the transmissions at their
	// observations (an append may have moved them), dropping a duplicate
	// observer and path as the store's load does.
	obsOf = append(obsOf, len(b.obs))
	for i := range b.txs {
		tx := &b.txs[i]
		for j := obsOf[i]; j < obsOf[i+1]; j++ {
			o := &b.obs[j]
			if dup, known := tx.lookupObservation(o.ObserverID, o.PathJSON); !dup {
				tx.addObservation(o, known)
			}
		}
	}
	// SNR pointers, now that b.snr has stopped moving.
	k := 0
	for j := range b.obs {
		if b.obs[j].SNR != nil {
			b.obs[j].SNR = &b.snr[k]
			k++
		}
	}
	return len(b.txs), last, nil
}

// propHistHasSNR marks an observation with an SNR while its chunk is read.
var propHistHasSNR float64

// propWalkHistory walks the window from fromUnix on, chunk by chunk (see
// the top of the file), and returns the transmissions and observations it
// classified. It ends early with ctx's error, or with a read error.
func (s *PacketStore) propWalkHistory(ctx context.Context, fromUnix, obsMax int64, days int) (nTx, nObs int, err error) {
	ix := s.prop
	chunk := ix.hist.chunk
	if chunk <= 0 {
		chunk = propHistChunk
	}
	// first_seen is stored as RFC3339 text; a bound without a zone suffix
	// sorts before every time in its second, with or without fractions.
	from := time.Unix(fromUnix, 0).UTC().Format("2006-01-02T15:04:05")
	var cursor int64
	if err := s.db.conn.QueryRowContext(ctx, `SELECT COALESCE(MIN(id), 0) - 1 FROM transmissions WHERE first_seen >= ?`, from).Scan(&cursor); err != nil {
		return 0, 0, err
	}
	q := propHistQuery(s.db, chunk)
	b := &propHistBatch{observers: make(map[string]struct{}, 16)}
	for i := 0; ; i++ {
		if err := ctx.Err(); err != nil {
			return nTx, nObs, err
		}
		rows, err := s.db.conn.QueryContext(ctx, q, cursor, from, obsMax)
		if err != nil {
			return nTx, nObs, err
		}
		n, last, err := b.read(rows)
		rows.Close()
		if err != nil {
			return nTx, nObs, err
		}
		if n == 0 {
			return nTx, nObs, nil
		}
		if ix.hist.hook != nil {
			ix.hist.hook(ctx, i)
		}
		if err := ctx.Err(); err != nil {
			return nTx, nObs, err
		}
		classified, _ := s.propApplyHistory(b)
		nObs += classified
		nTx += n
		cursor = last
		// Whole days walked; the last one counts once the walk is done.
		if d := int32((b.maxTs - fromUnix) / 86400); d > ix.hist.loaded.Load() && d < int32(days) {
			ix.hist.loaded.Store(d)
		}
		if n < chunk {
			return nTx, nObs, nil
		}
	}
}

// propApplyHistory classifies one chunk through addTx, under prop.mu in
// slices of at most propHistLockObs observations (a transmission is never
// split). It returns the observations it classified (duplicates dropped)
// and the slices.
func (s *PacketStore) propApplyHistory(b *propHistBatch) (nObs, slices int) {
	nodes, _ := s.getCachedNodesAndPM() // no s.mu; a refresh reads the DB before the lock
	ix := s.prop
	for i := 0; i < len(b.txs); slices++ {
		ix.mu.Lock()
		t0 := time.Now()
		if i == 0 {
			for id := range b.observers {
				ix.addObserver(id)
			}
		}
		r := s.propResolverFor(nodes)
		if r == nil {
			ix.mu.Unlock()
			return nObs, slices // no node snapshot: nothing resolves
		}
		for n := 0; i < len(b.txs) && (n == 0 || n+len(b.txs[i].Observations) <= propHistLockObs); i++ {
			tx := &b.txs[i]
			ix.hist.dropKept(tx)
			ix.addTxWalked(r, tx)
			n += len(tx.Observations)
			nObs += len(tx.Observations)
		}
		hold := time.Since(t0)
		ix.mu.Unlock()
		if int64(hold) > ix.hist.maxHold.Load() {
			ix.hist.maxHold.Store(int64(hold))
		}
	}
	return nObs, slices
}
