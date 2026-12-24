package main

import (
	"database/sql"
	"fmt"
	"math/rand"
	"os"
	"strconv"
	"testing"
	"time"
)

// #1672 measurement harness. Nothing here runs in the normal suite:
//
//	CORESCOPE_1672_DB=/path/f.db [CORESCOPE_1672_TX=200000] go test -run TestNodeFilterSQLCost1672 -v
//
// writes the fixture (build1672Realistic) when the file is missing and
// times the SQLite node filter on 24 h and 7 d windows for the busiest
// relay, a typical repeater and a node that relays nothing.

// build1672Realistic writes nTx transmissions over seven days ending now in
// the ingestor's v3 schema and indexes: 2,000 nodes of which 600 repeaters,
// 80 observers, a heavy-tailed observation count per transmission (as
// build1365Realistic), adverts with from_pubkey set, ANON_REQs with a
// srcPubKey, and 0–6 hop paths whose resolved_path names a repeater per hop,
// or null for one hop in eight (an ambiguous prefix, #1560). Repeater use is
// skewed: a few repeaters relay a large share of the traffic.
func build1672Realistic(tb testing.TB, path string, nTx int) {
	tb.Helper()
	conn, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)&_pragma=synchronous(OFF)")
	if err != nil {
		tb.Fatal(err)
	}
	defer conn.Close()
	for _, q := range []string{
		`CREATE TABLE transmissions (id INTEGER PRIMARY KEY, raw_hex TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, first_seen TEXT NOT NULL,
			route_type INTEGER, payload_type INTEGER, payload_version INTEGER, decoded_json TEXT, from_pubkey TEXT, last_seen INTEGER NOT NULL DEFAULT 0)`,
		`CREATE TABLE observations (id INTEGER PRIMARY KEY, transmission_id INTEGER NOT NULL, observer_idx INTEGER, direction TEXT,
			snr REAL, rssi REAL, score INTEGER, path_json TEXT, timestamp INTEGER NOT NULL, resolved_path TEXT, raw_hex TEXT)`,
		`CREATE TABLE observers (rowid INTEGER PRIMARY KEY, id TEXT, name TEXT, iata TEXT)`,
		`CREATE TABLE nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL, last_seen TEXT, first_seen TEXT, frequency REAL)`,
		`CREATE TABLE schema_version (version INTEGER)`,
		`INSERT INTO schema_version (version) VALUES (3)`,
		`CREATE INDEX idx_transmissions_hash ON transmissions(hash)`,
		`CREATE INDEX idx_transmissions_first_seen ON transmissions(first_seen)`,
		`CREATE INDEX idx_transmissions_payload_type ON transmissions(payload_type)`,
		`CREATE INDEX idx_transmissions_from_pubkey ON transmissions(from_pubkey)`,
		`CREATE INDEX idx_transmissions_last_seen ON transmissions(last_seen)`,
		`CREATE INDEX idx_observations_transmission_id ON observations(transmission_id)`,
		`CREATE INDEX idx_observations_observer_idx ON observations(observer_idx)`,
		`CREATE INDEX idx_observations_timestamp ON observations(timestamp)`,
		`CREATE INDEX idx_observations_tx_ts ON observations(transmission_id, timestamp)`,
		`CREATE UNIQUE INDEX idx_observations_dedup ON observations(transmission_id, observer_idx, COALESCE(path_json, ''))`,
	} {
		if _, err := conn.Exec(q); err != nil {
			tb.Fatalf("%v\n%s", err, q)
		}
	}
	rng := rand.New(rand.NewSource(1672))
	if _, err := conn.Exec("BEGIN"); err != nil {
		tb.Fatal(err)
	}
	for k := 1; k <= 80; k++ {
		if _, err := conn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (?, ?, ?, 'CPH')`,
			k, fmt.Sprintf("%064X", k), fmt.Sprintf("Observer %02d", k)); err != nil {
			tb.Fatal(err)
		}
	}
	const nNodes, nRepeaters = 2000, 600
	nodes := make([]string, nNodes)
	for i := range nodes {
		nodes[i] = node1672Key(i)
		role := "companion"
		if i < nRepeaters {
			role = "repeater"
		}
		if _, err := conn.Exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, ?, ?)`, nodes[i], fmt.Sprintf("Node %d", i), role); err != nil {
			tb.Fatal(err)
		}
	}
	zipf := rand.NewZipf(rng, 1.1, 4, nRepeaters-1)
	txStmt, err := conn.Prepare(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, from_pubkey, last_seen) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`)
	if err != nil {
		tb.Fatal(err)
	}
	defer txStmt.Close()
	obsStmt, err := conn.Prepare(`INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path) VALUES (?, ?, 'RX', ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		tb.Fatal(err)
	}
	defer obsStmt.Close()
	end := time.Now().UTC().Add(-time.Minute)
	span := 7 * 24 * time.Hour
	hexDigits := "0123456789abcdef"
	for id := 1; id <= nTx; id++ {
		at := end.Add(-span + time.Duration(float64(span)*float64(id)/float64(nTx)))
		raw := make([]byte, 80+rng.Intn(161))
		for i := range raw {
			raw[i] = hexDigits[rng.Intn(16)]
		}
		var nObs int
		switch r := rng.Float64(); {
		case r < 0.55:
			nObs = 1 + rng.Intn(4)
		case r < 0.90:
			nObs = 5 + rng.Intn(16)
		case r < 0.995:
			nObs = 20 + rng.Intn(40)
		default:
			nObs = 60 + rng.Intn(20)
		}
		sender := nodes[rng.Intn(nNodes)]
		var pt int
		var decoded string
		var fromPK interface{}
		switch r := rng.Intn(100); {
		case r < 25:
			pt, fromPK = PayloadADVERT, sender
			decoded = fmt.Sprintf(`{"type":"ADVERT","pubKey":"%s","name":"Node"}`, sender)
		case r < 27:
			pt = 7
			decoded = fmt.Sprintf(`{"type":"ANON_REQ","destHash":"%02x","srcPubKey":"%s"}`, rng.Intn(256), sender)
		default:
			pt = []int{1, 2, 3, 5, 8}[rng.Intn(5)]
			decoded = fmt.Sprintf(`{"type":"P%d","text":"message %d with some body text"}`, pt, id)
		}
		hops := rng.Intn(7)
		relays := make([]string, hops)
		for h := range relays {
			relays[h] = nodes[zipf.Uint64()]
		}
		lastSeen := at.Add(time.Duration(rng.Intn(120)) * time.Second)
		if _, err := txStmt.Exec(id, string(raw), fmt.Sprintf("%016x", rng.Uint64()), at.Format(time.RFC3339), 1, pt, decoded, fromPK, lastSeen.Unix()); err != nil {
			tb.Fatal(err)
		}
		first := rng.Intn(80)
		for j := 0; j < nObs; j++ {
			// Each observer hears a prefix of the path: the hops before it.
			k := hops
			if hops > 0 {
				k = 1 + rng.Intn(hops)
			}
			pj, rp := "[", "["
			for h := 0; h < k; h++ {
				if h > 0 {
					pj += ","
					rp += ","
				}
				pj += `"` + relays[h][:2] + `"`
				if rng.Intn(8) == 0 {
					rp += "null"
				} else {
					rp += `"` + relays[h] + `"`
				}
			}
			pj += "]"
			rp += "]"
			ts := at.Add(time.Duration(rng.Intn(120)) * time.Second).Unix()
			if _, err := obsStmt.Exec(id, 1+(first+j)%80, -15+rng.Float64()*25, -120+rng.Float64()*50, rng.Intn(10), pj, ts, rp); err != nil {
				tb.Fatal(err)
			}
		}
		if id%50000 == 0 {
			if _, err := conn.Exec("COMMIT; BEGIN"); err != nil {
				tb.Fatal(err)
			}
		}
	}
	if _, err := conn.Exec("COMMIT"); err != nil {
		tb.Fatal(err)
	}
	if _, err := conn.Exec("ANALYZE"); err != nil {
		tb.Fatal(err)
	}
}

// node1672Key is the fixture's pubkey for node i.
func node1672Key(i int) string { return fmt.Sprintf("%02x%062x", i%256, i) }

func open1672Fixture(tb testing.TB) *DB {
	tb.Helper()
	path := os.Getenv("CORESCOPE_1672_DB")
	if path == "" {
		tb.Skip("set CORESCOPE_1672_DB to a fixture path (written when missing)")
	}
	if _, err := os.Stat(path); err != nil {
		n, _ := strconv.Atoi(os.Getenv("CORESCOPE_1672_TX"))
		if n <= 0 {
			n = 200000
		}
		t0 := time.Now()
		build1672Realistic(tb, path, n)
		tb.Logf("fixture written in %v", time.Since(t0))
	}
	db, err := OpenDB(path)
	if err != nil {
		tb.Fatal(err)
	}
	return db
}

func TestNodeFilterSQLCandidates1672(t *testing.T) {
	db := open1672Fixture(t)
	defer db.Close()
	var maxTS int64
	if err := db.conn.QueryRow(`SELECT MAX(timestamp) FROM observations`).Scan(&maxTS); err != nil {
		t.Fatal(err)
	}
	win := `t.id IN (SELECT DISTINCT transmission_id FROM observations WHERE timestamp >= ?)`
	cands := []struct{ name, where string }{
		{"from_pubkey only (master)", win + ` AND t.from_pubkey = ?1`},
		{"OR + EXISTS relay", win + ` AND (t.from_pubkey = ?1 OR (t.payload_type = 7 AND json_extract(t.decoded_json, '$.srcPubKey') = ?1)
			OR EXISTS (SELECT 1 FROM observations o WHERE o.transmission_id = t.id AND instr(o.resolved_path, '"' || ?1 || '"') > 0))`},
		{"IN union, relay obs unbounded", win + ` AND t.id IN (SELECT id FROM transmissions WHERE from_pubkey = ?1
			UNION SELECT id FROM transmissions WHERE payload_type = 7 AND json_extract(decoded_json, '$.srcPubKey') = ?1
			UNION SELECT transmission_id FROM observations WHERE instr(resolved_path, '"' || ?1 || '"') > 0)`},
		{"IN union, relay obs in window", win + ` AND t.id IN (SELECT id FROM transmissions WHERE from_pubkey = ?1
			UNION SELECT id FROM transmissions WHERE payload_type = 7 AND json_extract(decoded_json, '$.srcPubKey') = ?1
			UNION SELECT transmission_id FROM observations WHERE timestamp >= ?2 AND instr(resolved_path, '"' || ?1 || '"') > 0)`},
	}
	for _, hours := range []int{24, 168} {
		since := maxTS - int64(hours)*3600
		for _, ni := range []int{0, 50, 1500} {
			pk := node1672Key(ni)
			for _, c := range cands {
				// ?1 = pk, ?2 = since; the leading window placeholder is ?2 too.
				sqlText := "SELECT COUNT(*) FROM transmissions t WHERE " + c.where
				sqlText = replaceFirst(sqlText, "timestamp >= ?)", "timestamp >= ?2)")
				best := time.Duration(1 << 62)
				var n int
				for r := 0; r < 3; r++ {
					t0 := time.Now()
					if err := db.conn.QueryRow(sqlText, pk, since).Scan(&n); err != nil {
						t.Fatalf("%s: %v", c.name, err)
					}
					if d := time.Since(t0); d < best {
						best = d
					}
				}
				t.Logf("%3dh node#%-4d %-32s count=%6d best=%v", hours, ni, c.name, n, best)
			}
		}
	}
}

func replaceFirst(s, old, repl string) string {
	for i := 0; i+len(old) <= len(s); i++ {
		if s[i:i+len(old)] == old {
			return s[:i] + repl + s[i+len(old):]
		}
	}
	return s
}

// TestNodeFilterSQLCost1672 times the SQLite answer the store falls back to
// (flat and grouped, COUNT plus first page) for windows ending at the newest
// packet. Best of 3 runs.
func TestNodeFilterSQLCost1672(t *testing.T) {
	db := open1672Fixture(t)
	defer db.Close()
	var maxFS string
	if err := db.conn.QueryRow(`SELECT MAX(first_seen) FROM transmissions`).Scan(&maxFS); err != nil {
		t.Fatal(err)
	}
	end, err := time.Parse(time.RFC3339, maxFS)
	if err != nil {
		t.Fatal(err)
	}
	var nObs int
	db.conn.QueryRow(`SELECT COUNT(*) FROM observations`).Scan(&nObs)
	t.Logf("fixture: %d observations", nObs)
	for _, hours := range []int{24, 168} {
		since := end.Add(-time.Duration(hours) * time.Hour).Format(time.RFC3339)
		for _, ni := range []int{0, 50, 1500} {
			q := PacketQuery{Node: node1672Key(ni), Since: since, Limit: 50}
			for _, kind := range []string{"flat", "grouped"} {
				best := time.Duration(1 << 62)
				var total int
				for r := 0; r < 3; r++ {
					t0 := time.Now()
					var res *PacketResult
					var err error
					if kind == "flat" {
						res, err = db.QueryPackets(q)
					} else {
						res, err = db.QueryGroupedPackets(q)
					}
					if err != nil {
						t.Fatal(err)
					}
					if d := time.Since(t0); d < best {
						best = d
					}
					total = res.Total
				}
				t.Logf("%3dh node#%-4d %-7s total=%6d best=%v", hours, ni, kind, total, best)
			}
		}
	}
}
