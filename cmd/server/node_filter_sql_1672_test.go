package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// #1672: the node filter selects the same packets from memory and from
// SQLite. Memory uses byNode: the sender (from_pubkey for adverts), the
// srcPubKey an ANON_REQ carries, and every relay an observation's
// resolved_path names. A hop the ingestor could not resolve (null in
// resolved_path, #1560) lists no node in either source.

const (
	nf1672Sender = "5e0de55e0de55e0de55e0de55e0de55e0de55e0de55e0de55e0de55e0de55e0d"
	nf1672Anon   = "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"
	nf1672Relay  = "4e1a4e1a4e1a4e1a4e1a4e1a4e1a4e1a4e1a4e1a4e1a4e1a4e1a4e1a4e1a4e1a"
	nf1672Late   = "1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e1a7e"
	nf1672Amb1   = "ab01ab01ab01ab01ab01ab01ab01ab01ab01ab01ab01ab01ab01ab01ab01ab01"
	nf1672Amb2   = "ab02ab02ab02ab02ab02ab02ab02ab02ab02ab02ab02ab02ab02ab02ab02ab02"
)

type nf1672Obs struct {
	observer     int
	path         string // path_json
	resolvedPath string // resolved_path as the ingestor writes it
}

// setupNodeFilter1672 writes the transmissions to SQLite and loads a store
// from them, so both sources hold the same rows.
func setupNodeFilter1672(t *testing.T) (*PacketStore, *DB) {
	t.Helper()
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	for i := 1; i <= 3; i++ {
		if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, ?, 'CPH')`, fmt.Sprintf("obs%d", i), fmt.Sprintf("Observer %d", i)); err != nil {
			t.Fatal(err)
		}
	}
	for _, pk := range []string{nf1672Sender, nf1672Anon, nf1672Relay, nf1672Late, nf1672Amb1, nf1672Amb2} {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, ?, 'repeater')`, pk, "N"+pk[:4]); err != nil {
			t.Fatal(err)
		}
	}
	at := time.Now().UTC().Add(-time.Hour)
	add := func(hash string, pt int, decoded string, fromPK interface{}, obs ...nf1672Obs) {
		res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, from_pubkey)
			VALUES ('11AA', ?, ?, 1, ?, ?, ?)`, hash, at.Format(time.RFC3339), pt, decoded, fromPK)
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		for _, o := range obs {
			if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp, resolved_path)
				VALUES (?, (SELECT rowid FROM observers WHERE id = ?), 5, -90, ?, ?, ?)`, id, fmt.Sprintf("obs%d", o.observer), o.path, at.Unix(), o.resolvedPath); err != nil {
				t.Fatal(err)
			}
		}
		at = at.Add(time.Minute)
	}
	q := func(pks ...string) string {
		b, _ := json.Marshal(pks)
		return string(b)
	}
	// Sent: an advert, relayed by nf1672Relay.
	add("1672000000000001", PayloadADVERT, fmt.Sprintf(`{"type":"ADVERT","pubKey":"%s","name":"S"}`, nf1672Sender), nf1672Sender,
		nf1672Obs{1, `["4e"]`, q(nf1672Relay)})
	// Addressed: an ANON_REQ carries its sender's full key; from_pubkey stays
	// NULL (the ingestor fills it from pubKey only). Its one hop is ambiguous.
	add("1672000000000002", 7, fmt.Sprintf(`{"type":"ANON_REQ","destHash":"5e","srcPubKey":"%s"}`, nf1672Anon), nil,
		nf1672Obs{1, `["ab"]`, `[null]`})
	// Relayed: nf1672Late appears only in the second observation's path.
	add("1672000000000003", 5, `{"type":"GRP_TXT","channelHash":"11"}`, nil,
		nf1672Obs{1, `["4e"]`, q(nf1672Relay)},
		nf1672Obs{2, `["4e","1a"]`, `["` + nf1672Relay + `","` + nf1672Late + `"]`})
	// Relayed by nf1672Late only, next to an ambiguous hop.
	add("1672000000000004", 2, `{"type":"TXT_MSG","destHash":"aa","srcHash":"bb"}`, nil,
		nf1672Obs{3, `["ab","1a"]`, `[null,"` + nf1672Late + `"]`})
	// Ambiguous relay prefix: ab01… and ab02… share "ab", the ingestor wrote
	// null, and neither node lists the packet.
	add("1672000000000005", 5, `{"type":"GRP_TXT","channelHash":"22"}`, nil,
		nf1672Obs{2, `["ab"]`, `[null]`})
	// A key in a message body is not a relay or a sender (#673).
	add("1672000000000006", 5, `{"type":"GRP_TXT","text":"see `+nf1672Relay+`"}`, nil,
		nf1672Obs{2, `[]`, `[]`})

	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	if !s.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes not ready")
	}
	return s, db
}

func nf1672Hashes(t *testing.T, label string, r *PacketResult) []string {
	t.Helper()
	if r == nil {
		t.Fatalf("%s: nil result", label)
	}
	out := make([]string, 0, len(r.Packets))
	for _, p := range r.Packets {
		h, _ := p["hash"].(string)
		out = append(out, h)
	}
	slices.Sort(out)
	if r.Total != len(out) {
		t.Errorf("%s: total %d, %d rows", label, r.Total, len(out))
	}
	return out
}

func TestNodeFilterMemoryMatchesSQL1672(t *testing.T) {
	s, db := setupNodeFilter1672(t)
	want := map[string][]string{
		nf1672Sender: {"1672000000000001"},                     // sent
		nf1672Anon:   {"1672000000000002"},                     // addressed (srcPubKey)
		nf1672Relay:  {"1672000000000001", "1672000000000003"}, // relayed
		nf1672Late:   {"1672000000000003", "1672000000000004"}, // relayed, second observation
		nf1672Amb1:   {},                                       // ambiguous prefix
		nf1672Amb2:   {},
	}
	for pk, exp := range want {
		label := "N" + pk[:4]
		// Without since/until the store answers from memory (no eviction).
		mem := nf1672Hashes(t, label+" memory", s.QueryPackets(PacketQuery{Node: pk, Limit: 100}))
		memGrouped := nf1672Hashes(t, label+" memory grouped", s.QueryGroupedPackets(PacketQuery{Node: pk, Limit: 100}))
		sqlRes, err := db.QueryPackets(PacketQuery{Node: pk, Limit: 100})
		if err != nil {
			t.Fatal(err)
		}
		sqlGroupedRes, err := db.QueryGroupedPackets(PacketQuery{Node: pk, Limit: 100})
		if err != nil {
			t.Fatal(err)
		}
		sqlFlat := nf1672Hashes(t, label+" sql", sqlRes)
		sqlGrouped := nf1672Hashes(t, label+" sql grouped", sqlGroupedRes)
		for name, got := range map[string][]string{"memory": mem, "memory grouped": memGrouped, "sql": sqlFlat, "sql grouped": sqlGrouped} {
			if !slices.Equal(got, exp) {
				t.Errorf("%s %s: got %v, want %v", label, name, got, exp)
			}
		}
	}
}

// TestNodeFilterSQLWindowRouting1672: a window that starts before the
// oldest packet in memory is answered by SQLite, through the store, and
// gives the packets memory gives without the window.
func TestNodeFilterSQLWindowRouting1672(t *testing.T) {
	s, _ := setupNodeFilter1672(t)
	since := "2000-01-01T00:00:00Z"
	for _, pk := range []string{nf1672Relay, nf1672Late, nf1672Anon} {
		mem := nf1672Hashes(t, "memory", s.QueryPackets(PacketQuery{Node: pk, Limit: 100}))
		before := atomic.LoadInt64(&s.queryCount) // counts in-memory answers only
		flat := nf1672Hashes(t, "sql", s.QueryPackets(PacketQuery{Node: pk, Since: since, Limit: 100}))
		grouped := nf1672Hashes(t, "sql grouped", s.QueryGroupedPackets(PacketQuery{Node: pk, Since: since, Limit: 100}))
		if atomic.LoadInt64(&s.queryCount) != before {
			t.Fatal("a windowed query was answered from memory")
		}
		if len(mem) == 0 || !slices.Equal(flat, mem) || !slices.Equal(grouped, mem) {
			t.Errorf("N%s: memory %v, SQLite flat %v, grouped %v", pk[:4], mem, flat, grouped)
		}
	}
}

// TestNodeFilterSQLHiddenSenders1672: a relay's node filter leaves a hidden
// or blacklisted sender's packets out in SQLite as it does in memory, and a
// hidden node still lists nothing.
func TestNodeFilterSQLHiddenSenders1672(t *testing.T) {
	const relay = "aabbccdd11223344" // every hidden packet's resolved_path names it
	for _, mode := range []string{"prefix", "blacklist"} {
		t.Run(mode, func(t *testing.T) {
			name := "🚫HideMe"
			if mode == "blacklist" {
				name = "HideMe"
			}
			// hidFixtureFor's packets plus a visible one the relay relayed.
			f := hidSetup(t, mode, name, []hidTx{
				{hidHashOld, 4, hidAdvertJSON("HideMe"), 3 * time.Hour},
				{hidHashNew, 4, hidAdvertJSON(name), 2 * time.Hour},
				{hidHashAnon, 7, hidAnonJSON(), 90 * time.Minute},
				{"b1d0000000001672", 5, `{"type":"GRP_TXT","channelHash":"33"}`, time.Hour},
			})
			hashes := func(path string) []string {
				w := f.get(path)
				if w.Code != 200 {
					t.Fatalf("%s: %d %.200s", path, w.Code, w.Body.String())
				}
				assertNoHiddenIdentity(t, path, w.Body.String())
				var r PacketResult
				if err := json.Unmarshal(w.Body.Bytes(), &r); err != nil {
					t.Fatal(err)
				}
				return nf1672Hashes(t, path, &r)
			}
			mem := hashes("/api/packets?limit=200&node=" + relay)
			if !slices.Contains(mem, "b1d0000000001672") {
				t.Fatalf("memory does not list the relayed packet: %v", mem)
			}
			for _, p := range []string{
				"/api/packets?limit=200&since=2000-01-01T00:00:00Z&node=" + relay,
				"/api/packets?groupByHash=true&limit=200&since=2000-01-01T00:00:00Z&node=" + relay,
			} {
				if got := hashes(p); !slices.Equal(got, mem) {
					t.Errorf("%s: %v, memory %v", p, got, mem)
				}
			}
			for _, p := range []string{"/api/packets?since=2000-01-01T00:00:00Z&node=" + hidPK, "/api/packets?node=" + hidPK} {
				if w := f.get(p); !strings.Contains(w.Body.String(), `"packets":[]`) {
					t.Errorf("%s lists packets: %.200s", p, w.Body.String())
				}
			}
		})
	}
}
