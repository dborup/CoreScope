package main

import (
	"bytes"
	"compress/gzip"
	"encoding/hex"
	"fmt"
	"math"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime/pprof"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #2043 measurement harness. Nothing here runs in the normal suite:
//
//	CORESCOPE_2043_MEASURE=/path/out.md go test -run TestPerf2043Endpoints -timeout 3h
//
// builds a synthetic mesh of CORESCOPE_2043_TX transmissions (default
// 350,000) from CORESCOPE_2043_NODES nodes (default 3,000) with
// CORESCOPE_2043_OBS observations each (default 20; the live mesh has about
// 22), loads it the way the server starts (store.Load from SQLite, then the
// background indexes), and asks every GET route twice. It writes one
// markdown row per route: status, both times and the size of the answer,
// raw and gzip-compressed.
//
// The mesh: a third of the nodes are repeaters, 60 of them observers. Each
// transmission takes a route of 0–5 repeaters, chosen with a heavy tail so a
// few repeaters carry much of the traffic, as on a real mesh; each observer
// hears it after some prefix of that route. Paths use the originator's hash
// size (1, 2 or 3 bytes); the ingestor's resolved_path names a hop's full
// key for 85 % of the observations and leaves the rest NULL, which takes the
// server's path_json fallback.

type perf2043Mesh struct {
	nodes     []string // public keys
	repeaters []int    // indexes into nodes
	observers []int    // indexes into nodes (observer id = node key)
	hashSize  []int    // per node
}

var perf2043TypeName = map[int]string{PayloadREQ: "REQ", PayloadRESPONSE: "RESPONSE", PayloadTXT_MSG: "TXT_MSG", PayloadACK: "ACK", PayloadPATH: "PATH"}

func perf2043Env(name string, def int) int {
	if v := os.Getenv(name); v != "" {
		var n int
		if _, err := fmt.Sscanf(v, "%d", &n); err == nil && n > 0 {
			return n
		}
	}
	return def
}

// perf2043Zipf picks an index in [0,n) with a heavy tail towards 0.
func perf2043Zipf(rng *rand.Rand, n int) int {
	// Inverse of a truncated power law with exponent ~1.1.
	u := rng.Float64()
	i := int(math.Pow(float64(n+1), u)) - 1
	if i < 0 {
		i = 0
	}
	if i >= n {
		i = n - 1
	}
	return i
}

// build2043DB writes the synthetic mesh into db.
func build2043DB(tb testing.TB, db *DB, nTx, nNodes, obsPerTx int) *perf2043Mesh {
	tb.Helper()
	rng := rand.New(rand.NewSource(2043))
	now := time.Now().UTC()
	m := &perf2043Mesh{}
	exec := func(q string, args ...interface{}) {
		if _, err := db.conn.Exec(q, args...); err != nil {
			tb.Fatalf("%v\n%s", err, q)
		}
	}
	exec("BEGIN")
	roles := []string{"repeater", "companion", "room", "sensor"}
	nodeStmt, err := db.conn.Prepare(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		tb.Fatal(err)
	}
	m.hashSize = make([]int, nNodes)
	for i := 0; i < nNodes; i++ {
		var kb [32]byte
		rng.Read(kb[:])
		pk := hex.EncodeToString(kb[:])
		m.nodes = append(m.nodes, pk)
		role := roles[1]
		switch r := i % 20; {
		case r < 7:
			role = roles[0]
			m.repeaters = append(m.repeaters, i)
		case r == 18:
			role = roles[2]
		case r == 19:
			role = roles[3]
		}
		switch r := rng.Intn(10); {
		case r < 6:
			m.hashSize[i] = 1
		case r < 9:
			m.hashSize[i] = 2
		default:
			m.hashSize[i] = 3
		}
		var lat, lon interface{}
		if rng.Intn(5) != 0 {
			lat, lon = 54.6+rng.Float64()*3, 8.1+rng.Float64()*4.5
		}
		// The busiest nodes (low zipf ranks) were seen most recently.
		lastSeen := now.Add(-time.Duration(float64(i)/float64(nNodes)*6*24) * time.Hour).Add(-time.Duration(rng.Intn(3600)) * time.Second)
		if _, err := nodeStmt.Exec(pk, fmt.Sprintf("Node %04d", i), role, lat, lon,
			lastSeen.Format(time.RFC3339), now.Add(-30*24*time.Hour).Format(time.RFC3339), 10+rng.Intn(200)); err != nil {
			tb.Fatal(err)
		}
	}
	nodeStmt.Close()
	iatas := []string{"CPH", "AAR", "ODE", "AAL"}
	for k := 0; k < 60 && k < len(m.repeaters); k++ {
		ni := m.repeaters[k]
		m.observers = append(m.observers, ni)
		exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count) VALUES (?, ?, ?, ?, ?, ?)`,
			m.nodes[ni], fmt.Sprintf("Observer %02d", k), iatas[k%len(iatas)], now.Format(time.RFC3339),
			now.Add(-30*24*time.Hour).Format(time.RFC3339), 1000)
	}
	exec("COMMIT")
	// observers.rowid is the insertion order (1-based).

	txStmtSQL := `INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
	obsStmtSQL := `INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path) VALUES (?, ?, 'rx', ?, ?, ?, ?, ?, ?)`
	start := now.Add(-7 * 24 * time.Hour)
	span := 7 * 24 * time.Hour
	types := func(r int) int {
		switch {
		case r < 15:
			return PayloadADVERT
		case r < 45:
			return PayloadGRP_TXT
		case r < 60:
			return PayloadTXT_MSG
		case r < 70:
			return PayloadACK
		case r < 80:
			return PayloadREQ
		case r < 88:
			return PayloadRESPONSE
		case r < 93:
			return PayloadPATH
		}
		return PayloadGRP_TXT
	}
	const batch = 20000
	obsIdx := make([]int, len(m.observers))
	for i := range obsIdx {
		obsIdx[i] = i
	}
	for b := 0; b < nTx; b += batch {
		exec("BEGIN")
		txStmt, err := db.conn.Prepare(txStmtSQL)
		if err != nil {
			tb.Fatal(err)
		}
		obsStmt, err := db.conn.Prepare(obsStmtSQL)
		if err != nil {
			tb.Fatal(err)
		}
		for t := b; t < b+batch && t < nTx; t++ {
			pt := types(rng.Intn(100))
			rt := RouteFlood
			if pt != PayloadADVERT && rng.Intn(100) < 15 {
				rt = RouteDirect
			}
			origin := perf2043Zipf(rng, nNodes)
			hs := m.hashSize[origin]
			hops := 0
			if rng.Intn(10) != 0 {
				hops = 1 + rng.Intn(5)
			}
			route := make([]int, hops)
			for h := range route {
				route[h] = m.repeaters[perf2043Zipf(rng, len(m.repeaters))]
			}
			first := start.Add(time.Duration(float64(span) * float64(t) / float64(nTx)))
			var decoded string
			payload := make([]byte, 20+rng.Intn(60))
			rng.Read(payload)
			switch pt {
			case PayloadADVERT:
				pk := m.nodes[origin]
				pkb, _ := hex.DecodeString(pk)
				payload = append(append([]byte{}, pkb...), payload...)
				role := 1
				if m.hashSize[origin] > 0 && origin%20 < 7 {
					role = 2
				}
				decoded = fmt.Sprintf(`{"type":"ADVERT","pubKey":"%s","name":"Node %04d","timestamp":%d,"signatureValid":true,"flags":{"type":%d,"hasLocation":true,"hasName":true},"lat":%.5f,"lon":%.5f}`,
					pk, origin, first.Unix(), role, 54.6+float64(origin%300)/100, 8.1+float64(origin%450)/100)
			case PayloadGRP_TXT:
				decoded = fmt.Sprintf(`{"type":"GRP_TXT","channelHash":%d,"channelHashHex":"%02X","decryptionStatus":"no_key"}`, origin%8, origin%8)
			default:
				decoded = fmt.Sprintf(`{"type":"%s","destHash":"%02x","srcHash":"%s"}`, perf2043TypeName[pt], rng.Intn(256), m.nodes[origin][:2])
			}
			pathBytes := make([]byte, 0, hops*hs)
			for _, r := range route {
				kb, _ := hex.DecodeString(m.nodes[r][:hs*2])
				pathBytes = append(pathBytes, kb...)
			}
			raw := append([]byte{byte(pt<<2 | rt), byte((hs-1)<<6 | hops)}, pathBytes...)
			raw = append(raw, payload...)
			hash := fmt.Sprintf("%016x", uint64(t)*0x9E3779B97F4A7C15)
			if _, err := txStmt.Exec(t+1, hex.EncodeToString(raw), hash, first.Format(time.RFC3339), rt, pt, decoded); err != nil {
				tb.Fatal(err)
			}
			// obsPerTx distinct observers (or all of them).
			rng.Shuffle(len(obsIdx), func(i, j int) { obsIdx[i], obsIdx[j] = obsIdx[j], obsIdx[i] })
			n := obsPerTx
			if n > len(obsIdx) {
				n = len(obsIdx)
			}
			for k := 0; k < n; k++ {
				seen := hops
				if rt == RouteFlood && hops > 0 {
					seen = rng.Intn(hops + 1)
				}
				var pj, rp strings.Builder
				pj.WriteByte('[')
				rp.WriteByte('[')
				for h := 0; h < seen; h++ {
					if h > 0 {
						pj.WriteByte(',')
						rp.WriteByte(',')
					}
					pj.WriteString(`"` + strings.ToUpper(m.nodes[route[h]][:hs*2]) + `"`)
					rp.WriteString(`"` + m.nodes[route[h]] + `"`)
				}
				pj.WriteByte(']')
				rp.WriteByte(']')
				var resolved interface{}
				if rng.Intn(100) < 85 {
					resolved = rp.String()
				}
				ts := first.Add(time.Duration(rng.Intn(4000)) * time.Millisecond).Unix()
				snr := float64(rng.Intn(30)) - 15
				rssi := float64(-120 + rng.Intn(60))
				if _, err := obsStmt.Exec(t+1, obsIdx[k]+1, snr, rssi, rng.Intn(1000), pj.String(), ts, resolved); err != nil {
					tb.Fatal(err)
				}
			}
		}
		txStmt.Close()
		obsStmt.Close()
		exec("COMMIT")
	}
	return m
}

// perf2043Server loads db into a store and returns its server's router, the
// way main.go wires a server (store.Load, then the background indexes).
func perf2043Server(tb testing.TB, db *DB) (*Server, *mux.Router, *PacketStore) {
	tb.Helper()
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		tb.Fatal(err)
	}
	if !store.WaitIndexesReady(30 * time.Minute) {
		tb.Fatal("background indexes never became ready")
	}
	store.config = cfg
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router, store
}

// perf2043Busiest is the node with the most transmissions in byNode, the
// observer with the most observations, and the hash of the transmission
// with the most observations.
func perf2043Busiest(store *PacketStore) (node, observer, hash string) {
	store.mu.RLock()
	defer store.mu.RUnlock()
	best := -1
	for pk, list := range store.byNode {
		if len(list) > best || (len(list) == best && pk < node) {
			node, best = pk, len(list)
		}
	}
	best = -1
	for id, list := range store.byObserver {
		if len(list) > best || (len(list) == best && id < observer) {
			observer, best = id, len(list)
		}
	}
	best = -1
	for _, tx := range store.packets {
		if len(tx.Observations) > best {
			hash, best = tx.Hash, len(tx.Observations)
		}
	}
	return node, observer, hash
}

// perf2043BulkHealthWork is what one bulk-health request of limit nodes
// walks for the Heard By lists: the byNode transmissions of the limit most
// recently seen nodes, and all their observations.
func perf2043BulkHealthWork(tb testing.TB, store *PacketStore, limit int) (txs, obs int) {
	tb.Helper()
	rows, err := store.db.conn.Query("SELECT public_key FROM nodes ORDER BY last_seen DESC LIMIT ?", limit)
	if err != nil {
		tb.Fatal(err)
	}
	var keys []string
	for rows.Next() {
		var pk string
		rows.Scan(&pk)
		keys = append(keys, pk)
	}
	rows.Close()
	store.mu.RLock()
	defer store.mu.RUnlock()
	for _, pk := range keys {
		for _, tx := range store.byNode[pk] {
			txs++
			obs += len(tx.Observations)
		}
	}
	return txs, obs
}

func perf2043Gzip(b []byte) int {
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	w.Write(b)
	w.Close()
	return buf.Len()
}

func TestPerf2043Endpoints(t *testing.T) {
	out := os.Getenv("CORESCOPE_2043_MEASURE")
	if out == "" {
		t.Skip("set CORESCOPE_2043_MEASURE=/path/out.md to run the #2043 measurement")
	}
	nTx := perf2043Env("CORESCOPE_2043_TX", 350000)
	nNodes := perf2043Env("CORESCOPE_2043_NODES", 3000)
	obsPerTx := perf2043Env("CORESCOPE_2043_OBS", 20)

	t0 := time.Now()
	db := setupTestDB(t)
	build2043DB(t, db, nTx, nNodes, obsPerTx)
	tBuild := time.Since(t0)
	t0 = time.Now()
	_, router, store := perf2043Server(t, db)
	tLoad := time.Since(t0)
	node, observer, hash := perf2043Busiest(store)
	store.mu.RLock()
	nPackets, nObs := len(store.packets), 0
	for _, tx := range store.packets {
		nObs += len(tx.Observations)
	}
	busiestTx := len(store.byNode[node])
	store.mu.RUnlock()
	walkTx, walkObs := perf2043BulkHealthWork(t, store, 50)
	if prof := os.Getenv("CORESCOPE_2043_PROFILE"); prof != "" {
		// CORESCOPE_2043_PROFILE=/path/cpu.out:/api/... profiles 5 requests of one URL.
		parts := strings.SplitN(prof, ":", 2)
		f, err := os.Create(parts[0])
		if err != nil {
			t.Fatal(err)
		}
		pprof.StartCPUProfile(f)
		for i := 0; i < 5; i++ {
			req := httptest.NewRequest("GET", strings.ReplaceAll(parts[1], "{busiest}", node), nil)
			router.ServeHTTP(httptest.NewRecorder(), req)
		}
		pprof.StopCPUProfile()
		f.Close()
	}

	do := func(url string) (int, time.Duration, []byte) {
		req := httptest.NewRequest("GET", url, nil)
		w := httptest.NewRecorder()
		s := time.Now()
		router.ServeHTTP(w, req)
		return w.Code, time.Since(s), w.Body.Bytes()
	}

	var urls []string
	seen := map[string]bool{}
	err := router.Walk(func(route *mux.Route, _ *mux.Router, _ []*mux.Route) error {
		tpl, err := route.GetPathTemplate()
		if err != nil || !strings.HasPrefix(tpl, "/api/") {
			return nil
		}
		if methods, err := route.GetMethods(); err == nil && !containsString(methods, "GET") {
			return nil
		}
		for _, s := range m3WalkSkip {
			if strings.Contains(tpl, s) {
				return nil
			}
		}
		if seen[tpl] {
			return nil
		}
		seen[tpl] = true
		u := tpl
		for {
			i := strings.Index(u, "{")
			if i < 0 {
				break
			}
			j := strings.Index(u[i:], "}") + i
			v := "x"
			switch strings.SplitN(u[i+1:j], ":", 2)[0] {
			case "pubkey":
				v = node
			case "id":
				v = observer
			case "hash":
				v = hash
			}
			u = u[:i] + v + u[j+1:]
		}
		urls = append(urls, u)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(urls)
	// The requests of issue #2043 as the pages make them.
	urls = append([]string{"/api/nodes/bulk-health?limit=50", "/api/analytics/topology?reach=shown"}, urls...)

	var md strings.Builder
	fmt.Fprintf(&md, "Synthetic store: %d transmissions, %d observations (%.1f per transmission), %d nodes; built in %s, loaded in %s. Busiest node: %d transmissions in byNode.\n\n",
		nPackets, nObs, float64(nObs)/float64(nPackets), nNodes, tBuild.Round(time.Second), tLoad.Round(time.Second), busiestTx)
	fmt.Fprintf(&md, "The Heard By lists of `bulk-health?limit=50` walk %d transmissions and %d observations (%.0f %% of the store's observations; one observation counts once per node it lists).\n\n",
		walkTx, walkObs, 100*float64(walkObs)/float64(nObs))
	md.WriteString("| Route | Status | 1st | 2nd | Bytes | Gzip |\n|---|---|---|---|---|---|\n")
	for _, u := range urls {
		code, d1, body := do(u)
		if code == http.StatusBadRequest {
			u += m3WalkQuery
			code, d1, body = do(u)
		}
		_, d2, _ := do(u)
		if dir := os.Getenv("CORESCOPE_2043_DUMP"); dir != "" {
			// CORESCOPE_2043_DUMP=/dir writes every answer, to compare runs.
			name := strings.NewReplacer("/", "_", "?", "_", "&", "_", "=", "_").Replace(strings.NewReplacer(node, "BUSIEST", observer, "OBSERVER", hash, "HASH").Replace(u))
			os.WriteFile(dir+"/"+name+".json", body, 0o644)
		}
		row := strings.NewReplacer(node, "{busiest}", observer, "{observer}", hash, "{hash}").Replace(u)
		fmt.Fprintf(&md, "| `%s` | %d | %s | %s | %d | %d |\n", row, code,
			d1.Round(time.Millisecond), d2.Round(time.Millisecond), len(body), perf2043Gzip(body))
	}
	if err := os.WriteFile(out, []byte(md.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("wrote %s", out)
}
