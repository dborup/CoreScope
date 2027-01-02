package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unsafe"
)

// #2106: the readers of distinctRelayCount (Relay Airtime Share, the cost
// page, View Path, bots, wardriving) and of the relay hashes (DAGI areas,
// traffic walk) count the repeaters a transmission's copies name. A flood
// copy names the repeaters that passed it on (firmware Mesh.cpp
// routeRecvPacket appends the forwarder). A direct copy names the hops still
// to go (removeSelfFromPath drops each forwarder). So when one message is
// heard both ways, only its flood copies' repeaters count. A message heard
// only by direct keeps today's figure.

var (
	r2106AA = strings.Repeat("aa", 32)
	r2106BB = strings.Repeat("bb", 32)
	r2106CC = strings.Repeat("cc", 32)
	r2106DD = strings.Repeat("dd", 32)
)

// r2106Copy is one observation: its frame's route type and the repeaters
// its path names (1-byte hashes on the wire, full keys in resolved_path).
type r2106Copy struct {
	route int
	hops  []string
}

// r2106Frame is a GRP_TXT frame of route type route with hops in its path.
func r2106Frame(route int, hops []string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%02x", PayloadGRP_TXT<<2|route)
	if route == RouteTransportFlood || route == RouteTransportDirect {
		b.WriteString("12340000")
	}
	fmt.Fprintf(&b, "%02x", len(hops))
	for _, h := range hops {
		b.WriteString(h[:2])
	}
	b.WriteString("11223344556677889900aabbccddeeff")
	return b.String()
}

func r2106PathJSON(hops []string) string {
	up := make([]string, len(hops))
	for i, h := range hops {
		up[i] = strings.ToUpper(h[:2])
	}
	b, _ := json.Marshal(up)
	return string(b)
}

func r2106ResolvedJSON(hops []string) string {
	if hops == nil {
		hops = []string{}
	}
	b, _ := json.Marshal(hops)
	return string(b)
}

func r2106DB(t *testing.T) (string, *sql.DB) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "r2106.db")
	return path, rlDB(t, path)
}

// r2106InsertTx writes the transmission row as the ingestor does with its
// first copy: that copy's frame and route type.
func r2106InsertTx(t *testing.T, conn *sql.DB, id int, first r2106Copy, at time.Time) {
	t.Helper()
	if _, err := conn.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json) VALUES (?,?,?,?,?,?,0,?)`,
		id, r2106Frame(first.route, first.hops), fmt.Sprintf("r2106h%04d", id), at.UTC().Format(time.RFC3339), first.route, PayloadGRP_TXT,
		`{"type":"CHAN","channel":"#test","text":"hi"}`); err != nil {
		t.Fatal(err)
	}
}

func r2106InsertObs(t *testing.T, conn *sql.DB, id, txID int, c r2106Copy, at time.Time) {
	t.Helper()
	if _, err := conn.Exec(`INSERT INTO observations (id, transmission_id, observer_id, observer_name, direction, path_json, timestamp, raw_hex, resolved_path) VALUES (?,?,?,?,'rx',?,?,?,?)`,
		id, txID, fmt.Sprintf("r2106obs%d", id), fmt.Sprintf("R2106 Obs %d", id), r2106PathJSON(c.hops), at.UTC().Format(time.RFC3339),
		r2106Frame(c.route, c.hops), r2106ResolvedJSON(c.hops)); err != nil {
		t.Fatal(err)
	}
}

func r2106Open(t *testing.T, path string) *PacketStore {
	t.Helper()
	return r2106OpenWith(t, path, nil, (*PacketStore).Load)
}

// r2106OpenWith opens the database with cfg and loads it with load.
func r2106OpenWith(t *testing.T, path string, cfg *PacketStoreConfig, load func(*PacketStore) error) *PacketStore {
	t.Helper()
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.conn.Close() })
	s := NewPacketStore(db, cfg)
	if err := load(s); err != nil {
		t.Fatal(err)
	}
	return s
}

// r2106Background opens the database with a one-hour hot window, so Load
// leaves a message two days old to the background fill loader.
func r2106Background(t *testing.T, path string) *PacketStore {
	t.Helper()
	s := r2106OpenWith(t, path, &PacketStoreConfig{RetentionHours: 72, HotStartupHours: 1}, (*PacketStore).Load)
	s.mu.RLock()
	n := len(s.packets)
	s.mu.RUnlock()
	if n != 0 {
		t.Fatalf("the hot load took %d transmissions, want 0", n)
	}
	return s
}

// r2106Build stores one message heard as copies (in that order) and returns
// the store, built the way "how" names:
//   - load: every row written, then Load (a restart);
//   - poll: Load on an empty database, then one IngestNewFromDB with all copies;
//   - live: Load on an empty database, the row with its first copy through
//     IngestNewFromDB, each later copy through IngestNewObservations;
//   - chunked: every row written, then LoadChunked (scanAndMergeChunk);
//   - background: a message two days old, every row written, a one-hour hot
//     Load, then the background fill loader (loadChunk, loadChunkWhere);
//   - reheard: the same, loaded by the loader of re-heard transmissions;
//   - background+live: the first copy through the background fill loader,
//     each later copy through IngestNewObservations.
func r2106Build(t *testing.T, how string, copies []r2106Copy) (*PacketStore, *StoreTx) {
	return r2106BuildWith(t, how, copies, nil)
}

// r2106BuildWith is r2106Build with prepare run on the store before the
// message is ingested (poll, live) or after Load (load).
func r2106BuildWith(t *testing.T, how string, copies []r2106Copy, prepare func(*PacketStore)) (*PacketStore, *StoreTx) {
	t.Helper()
	path, conn := r2106DB(t)
	at := time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Second)
	if strings.HasPrefix(how, "background") || how == "reheard" {
		at = time.Now().UTC().Add(-48 * time.Hour).Truncate(time.Second)
	}
	writeAll := func() {
		r2106InsertTx(t, conn, 1, copies[0], at)
		for i, c := range copies {
			r2106InsertObs(t, conn, i+1, 1, c, at.Add(time.Duration(i)*time.Second))
		}
	}
	fill := func(s *PacketStore) {
		if err := s.loadChunk(time.Now().UTC().Add(-72*time.Hour), time.Now().UTC().Add(-time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	var s *PacketStore
	switch how {
	case "chunked":
		writeAll()
		s = r2106OpenWith(t, path, nil, func(s *PacketStore) error { return s.LoadChunked(1) })
		if prepare != nil {
			prepare(s)
		}
	case "background":
		writeAll()
		s = r2106Background(t, path)
		fill(s)
		if prepare != nil {
			prepare(s)
		}
	case "reheard":
		writeAll()
		s = r2106Background(t, path)
		s.mu.Lock()
		s.maxTxID = 1 // as if a newer transmission had been loaded hot
		s.mu.Unlock()
		s.loadReheardTransmissions(0)
		if prepare != nil {
			prepare(s)
		}
	case "background+live":
		r2106InsertTx(t, conn, 1, copies[0], at)
		r2106InsertObs(t, conn, 1, 1, copies[0], at)
		s = r2106Background(t, path)
		fill(s)
		if prepare != nil {
			prepare(s)
		}
		for i, c := range copies[1:] {
			r2106InsertObs(t, conn, i+2, 1, c, at.Add(time.Duration(i+1)*time.Second))
			s.IngestNewObservations(i+1, 500)
		}
	case "load":
		r2106InsertTx(t, conn, 1, copies[0], at)
		for i, c := range copies {
			r2106InsertObs(t, conn, i+1, 1, c, at.Add(time.Duration(i)*time.Second))
		}
		s = r2106Open(t, path)
		if prepare != nil {
			prepare(s)
		}
	case "poll":
		s = r2106Open(t, path)
		if prepare != nil {
			prepare(s)
		}
		r2106InsertTx(t, conn, 1, copies[0], at)
		for i, c := range copies {
			r2106InsertObs(t, conn, i+1, 1, c, at.Add(time.Duration(i)*time.Second))
		}
		s.IngestNewFromDB(0, 100)
	case "live":
		s = r2106Open(t, path)
		if prepare != nil {
			prepare(s)
		}
		r2106InsertTx(t, conn, 1, copies[0], at)
		r2106InsertObs(t, conn, 1, 1, copies[0], at)
		s.IngestNewFromDB(0, 100)
		lastObs := 1
		for i, c := range copies[1:] {
			r2106InsertObs(t, conn, i+2, 1, c, at.Add(time.Duration(i+1)*time.Second))
			_, lastObs = s.IngestNewObservations(lastObs, 500)
		}
	default:
		t.Fatalf("unknown build %q", how)
	}
	s.mu.RLock()
	tx := s.byTxID[1]
	n := 0
	if tx != nil {
		n = len(tx.Observations)
	}
	s.mu.RUnlock()
	if tx == nil || n != len(copies) {
		t.Fatalf("%s: transmission held %v with %d observations, want %d", how, tx != nil, n, len(copies))
	}
	return s, tx
}

// r2106Figures is what each reader of the relays sees for tx.
type r2106Figures struct {
	count   int // distinctRelayCount: Relay Airtime Share, cost page, bots
	viewPth int // AirtimeAndRelayCountForTransmission: View Path, wardriving
	traffic int // copyAreaTrafficTxs relay hashes: the DAGI traffic walk
	area    int // relay hashes the DAGI area pass reads
	member  int // hashes tx is indexed under for node membership (unchanged)
}

func r2106Read(t *testing.T, s *PacketStore, tx *StoreTx) r2106Figures {
	t.Helper()
	var f r2106Figures
	s.mu.RLock()
	f.count = s.distinctRelayCount(tx)
	f.area = len(s.relayHashes(tx))
	f.member = len(s.resolvedPubkeyReverse[tx.ID])
	s.mu.RUnlock()
	_, relays, ok := s.AirtimeAndRelayCountForTransmission(int64(tx.ID))
	if !ok {
		t.Fatal("AirtimeAndRelayCountForTransmission: not ok")
	}
	f.viewPth = relays
	first, err := time.Parse(time.RFC3339, tx.FirstSeen)
	if err != nil {
		t.Fatal(err)
	}
	_, recent, hashes := s.copyAreaTrafficTxs(first.Add(-time.Hour))
	if recent != 0 || len(hashes) != 1 {
		t.Fatalf("copyAreaTrafficTxs: recent %d, %d relay lists, want 0 and 1", recent, len(hashes))
	}
	f.traffic = len(hashes[0])
	return f
}

// r2106Builds are every way a message reaches the store (r2106BuildWith).
var r2106Builds = []string{"load", "poll", "live", "chunked", "background", "reheard", "background+live"}

func r2106Reverse(c []r2106Copy) []r2106Copy {
	out := make([]r2106Copy, len(c))
	for i := range c {
		out[i] = c[len(c)-1-i]
	}
	return out
}

func TestRelayCount2106_RelaysOfFloodCopiesOnly(t *testing.T) {
	flood := func(h ...string) r2106Copy { return r2106Copy{RouteFlood, h} }
	direct := func(h ...string) r2106Copy { return r2106Copy{RouteDirect, h} }
	// records is how many relay records the store holds afterwards: only a
	// message with a flood copy and a non-flood copy that names a repeater
	// holds one.
	cases := []struct {
		name                  string
		copies                []r2106Copy
		want, member, records int
	}{
		// The issue's example: flood through AA, direct with BB, CC to go.
		{"mixed", []r2106Copy{flood(r2106AA), direct(r2106BB, r2106CC)}, 1, 3, 1},
		// A direct copy that names a flood repeater too adds only BB.
		{"mixed overlap", []r2106Copy{flood(r2106AA), direct(r2106AA, r2106BB)}, 1, 2, 1},
		// A zero-hop flood copy names no repeater; the direct hops still to go do not count.
		{"zero-hop flood", []r2106Copy{flood(), direct(r2106BB, r2106CC)}, 0, 2, 1},
		// A direct copy that names no repeater changes nothing.
		{"direct names none", []r2106Copy{flood(r2106AA), direct()}, 1, 1, 0},
		// Transport routes: TRANSPORT_FLOOD is flood, TRANSPORT_DIRECT is direct.
		{"transport", []r2106Copy{{RouteTransportFlood, []string{r2106AA}}, {RouteTransportDirect, []string{r2106BB, r2106CC}}}, 1, 3, 1},
		// Two flood copies and a direct one: the flood copies' union.
		{"two flood", []r2106Copy{flood(r2106AA), direct(r2106CC, r2106DD), flood(r2106AA, r2106BB)}, 2, 4, 1},
		// Without a flood copy the figure is today's: every named hop, and no record.
		{"direct only", []r2106Copy{direct(r2106BB, r2106CC), direct(r2106BB, r2106DD)}, 3, 3, 0},
		{"flood only", []r2106Copy{flood(r2106AA), flood(r2106AA, r2106BB)}, 2, 2, 0},
		// Flood copies that later name every hop a direct copy named: all
		// count. The record stays, empty (the bots worker relies on it).
		{"flood covers direct", []r2106Copy{direct(r2106AA, r2106BB), flood(r2106AA), flood(r2106BB)}, 2, 2, 1},
	}
	for _, tc := range cases {
		for _, order := range []string{"stored first", "reversed"} {
			copies := tc.copies
			if order == "reversed" {
				copies = r2106Reverse(copies)
			}
			for _, how := range r2106Builds {
				name := tc.name + "/" + order + "/" + how
				t.Run(name, func(t *testing.T) {
					s, tx := r2106Build(t, how, copies)
					got := r2106Read(t, s, tx)
					want := r2106Figures{tc.want, tc.want, tc.want, tc.want, tc.member}
					if got != want {
						t.Errorf("figures %+v, want %+v", got, want)
					}
					s.mu.RLock()
					records := len(s.nonFloodRelays)
					s.mu.RUnlock()
					if records != tc.records {
						t.Errorf("%d relay records, want %d", records, tc.records)
					}
					acct113Check(t, s, name)
				})
			}
		}
	}
}

// Eviction and the content-hash merge take the record with the
// transmission: nothing is left behind and the charge returns to zero.
func TestRelayCount2106_EvictionLeavesNoRecord(t *testing.T) {
	for _, order := range []string{"direct first", "flood first"} {
		t.Run(order, func(t *testing.T) {
			copies := []r2106Copy{{RouteDirect, []string{r2106BB, r2106CC}}, {RouteFlood, []string{r2106AA}}}
			if order == "flood first" {
				copies = r2106Reverse(copies)
			}
			s, _ := r2106Build(t, "live", copies)
			s.mu.Lock()
			if len(s.nonFloodRelays) != 1 {
				t.Errorf("before eviction: %d records, want 1", len(s.nonFloodRelays))
			}
			s.evictHeadLocked(len(s.packets))
			records, tracked := len(s.nonFloodRelays), s.trackedBytes
			s.mu.Unlock()
			if records != 0 || tracked != 0 {
				t.Errorf("after eviction: %d records, trackedBytes %d, want 0 and 0", records, tracked)
			}
		})
	}
}

// Only a message heard by flood and by a non-flood copy that names a
// repeater holds a record: a flood-only message adds none (the matrix of
// TestRelayCount2106_RelaysOfFloodCopiesOnly checks every case and build).
func TestRelayCount2106_FloodOnlyHoldsNoRecord(t *testing.T) {
	s, _ := r2106Build(t, "live", []r2106Copy{{RouteFlood, []string{r2106AA}}, {RouteFlood, []string{r2106AA, r2106BB}}})
	s.mu.RLock()
	defer s.mu.RUnlock()
	if n := len(s.nonFloodRelays); n != 0 {
		t.Errorf("%d records for a flood-only message, want 0", n)
	}
}

// The charge of a record follows what it holds on the heap: a record of one
// hash and the cost of each further hash, measured in a child process as
// TestResolvedRelayChargeTracksHeap_534 does.
func TestRelayCount2106_ChargeTracksHeap(t *testing.T) {
	if os.Getenv("CORESCOPE_2106_CHARGE_CHILD") == "1" {
		const n = 40000
		direct := &StoreObs{wireRoute: RouteDirect + 1}
		flood := &StoreObs{wireRoute: RouteFlood + 1}
		pks := make([]string, 8)
		for i := range pks {
			pks[i] = acct113PK(i + 1)
		}
		txs := make([]*StoreTx, n) // outside the measurement
		for i := range txs {
			// Heard by flood first: only a message heard both ways holds a record.
			txs[i] = &StoreTx{ID: i + 1, Observations: []*StoreObs{flood}}
		}
		run := func(perTx int) int64 {
			s, h := heapOf(func() *PacketStore {
				// A bare store: NewPacketStore's own allocations swamp the figure.
				s := &PacketStore{useResolvedPathIndex: true}
				for _, tx := range txs {
					s.noteRelayRoute(tx, direct, pks[:perTx])
				}
				return s
			})
			if want := min(perTx, 1) * n; len(s.nonFloodRelays) != want {
				panic("records missing")
			}
			runtime.KeepAlive(s)
			return h
		}
		h1, h4 := run(1), run(4)
		runtime.KeepAlive(txs) // or the last run frees them and reads negative
		fmt.Printf("R2106CHARGE record=%.2f perHash=%.2f\n", float64(h1)/n-float64(h4-h1)/(3*n), float64(h4-h1)/(3*n))
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestRelayCount2106_ChargeTracksHeap$", "-test.count=1")
	cmd.Env = append(os.Environ(), "CORESCOPE_2106_CHARGE_CHILD=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("child: %v\n%s", err, out)
	}
	var record, perHash float64
	line := ""
	for _, l := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(l, "R2106CHARGE ") {
			line = l
		}
	}
	if _, err := fmt.Sscanf(line, "R2106CHARGE record=%f perHash=%f", &record, &perHash); err != nil {
		t.Fatalf("no measurement in the child's output (%v):\n%s", err, out)
	}
	t.Logf("%s; charged %d B per record and %d B per hash", line, perNonFloodRecordBytes, perNonFloodRelayBytes)
	// A record of 1 and of 4 hashes, charged against measured, within the
	// band TestResolvedRelayChargeTracksHeap_534 allows.
	for _, k := range []float64{1, 4} {
		cost := record + k*perHash
		charged := float64(nonFloodRelayBytes(int(k)))
		if charged < cost*0.75 || charged > cost*4/3 {
			t.Errorf("a record of %.0f hashes is charged %.0f B and costs %.1f B", k, charged, cost)
		}
	}
}

// The bots worker keeps the highest repeater figure of a message's copies
// (#1804 M3). A flood copy's figure replaces one that counted a direct
// copy's hops, even a higher one, so the worker ends on the flood copies'
// repeaters in every arrival order, live and in one poll.
func TestRelayCount2106_BotsWorkerEndsOnFloodFigure(t *testing.T) {
	flood := r2106Copy{RouteFlood, []string{r2106AA}}
	direct := r2106Copy{RouteDirect, []string{r2106BB, r2106CC}}
	cases := []struct {
		name   string
		copies []r2106Copy
		want   uint16
	}{
		{"direct first", []r2106Copy{direct, flood}, 1},
		{"flood first", []r2106Copy{flood, direct}, 1},
		{"flood covers direct", []r2106Copy{{RouteDirect, []string{r2106AA, r2106BB}}, flood, {RouteFlood, []string{r2106BB}}}, 2},
		{"direct only", []r2106Copy{direct, {RouteDirect, []string{r2106DD}}}, 3},
	}
	for _, tc := range cases {
		for _, how := range []string{"poll", "live"} {
			t.Run(tc.name+"/"+how, func(t *testing.T) {
				s, _ := r2106BuildWith(t, how, tc.copies, func(s *PacketStore) { s.autoSenders = asBenchOn(1 << 16) })
				recs := s.autoSenders.swap(nil)
				if len(recs) != len(tc.copies) {
					t.Fatalf("%d records for %d copies", len(recs), len(tc.copies))
				}
				// The worker sorts by observation ID (feedAll); fold both ways.
				for _, dir := range []string{"forward", "backward"} {
					fx := &asTxFacts{}
					for i := range recs {
						r := recs[i]
						if dir == "backward" {
							r = recs[len(recs)-1-i]
						}
						asRaiseRelays(fx, r.relays, r.relaysFlood)
					}
					if fx.relays != tc.want {
						t.Errorf("%s: worker keeps %d repeaters, want %d", dir, fx.relays, tc.want)
					}
				}
			})
		}
	}
}

// The flag rides in padding: a queued record and the shared facts keep
// their size.
func TestRelayCount2106_BotsRecordSizeUnchanged(t *testing.T) {
	if got := unsafe.Sizeof(asRecord{}); got != 40 {
		t.Errorf("asRecord is %d bytes, want 40", got)
	}
	if got := unsafe.Sizeof(asTxFacts{}); got != 96 {
		t.Errorf("asTxFacts is %d bytes, want 96", got)
	}
}
