package main

import (
	"fmt"
	"io"
	"log"
	"os"
	"slices"
	"testing"
	"time"
)

// #1578: grouped rows are sorted by their newest reception (`latest`).
// Rows heard in the same second tie, and the order of a tie was left to an
// unstable sort (in memory) or to SQLite (the history fallback), so a
// reload could swap them. Ties now go by transmission id, descending (the
// newest transmission first), in both server paths and on the Packets page;
// the grouped row carries the id for the page.

const tieTxs1578 = 40

// tieDB1578 loads one older transmission ("adv", from rmChangesDB), one
// newer one, and tieTxs1578 transmissions whose newest receptions share
// one second. Their hashes are a permutation of the ids, so the hash does
// not give the id order. It returns the tied hashes by id ascending.
func tieDB1578(t *testing.T) (*DB, []string) {
	t.Helper()
	db := rmChangesDB(t, 1, 2, "110000")
	tie := time.Now().UTC().Add(-30 * time.Minute).Truncate(time.Second)
	var tied []string
	for i := 0; i < tieTxs1578; i++ {
		id := 10 + i
		hash := fmt.Sprintf("tie%02d", (i*17)%tieTxs1578)
		tied = append(tied, hash)
		// First heard at different times, newest reception in the same second.
		rmInsertTx(t, db, id, hash, 1, 2, tie.Add(-time.Duration(i+1)*time.Second).Format(time.RFC3339))
		rmInsertObs(t, db, id, id, 1, `[]`, "110000", tie.Add(-time.Duration(i+1)*time.Second).Unix())
		rmInsertObs(t, db, 100+id, id, 2, `["AA"]`, "110000", tie.Unix())
	}
	// Newer than the tie, with a hash below every tied one: time decides first.
	rmInsertTx(t, db, 90, "a-newer", 1, 2, tie.Add(time.Minute).Format(time.RFC3339))
	rmInsertObs(t, db, 90, 90, 1, `[]`, "110000", tie.Add(time.Minute).Unix())
	return db, tied
}

// wantOrder1578 is the expected order: newer, the tied rows by id
// descending, then the older "adv".
func wantOrder1578(tied []string) []string {
	ties := slices.Clone(tied)
	slices.Reverse(ties)
	return append(append([]string{"a-newer"}, ties...), "adv")
}

// hashesOf1578 returns the rows' hashes in order, and checks that each row
// carries its transmission id (the page breaks ties with it).
func hashesOf1578(t *testing.T, res *PacketResult) []string {
	t.Helper()
	out := make([]string, 0, len(res.Packets))
	for _, p := range res.Packets {
		h, _ := p["hash"].(string)
		if id, ok := p["id"].(int); !ok || id != idOfHash1578(h) {
			t.Errorf("row %s: id = %v, want %d", h, p["id"], idOfHash1578(h))
		}
		out = append(out, h)
	}
	return out
}

// idOfHash1578 is the transmission id tieDB1578 (and the v2 test) gave hash.
func idOfHash1578(h string) int {
	switch h {
	case "adv":
		return 1
	case "a-newer":
		return 90
	}
	for i := 0; i < tieTxs1578; i++ {
		if h == fmt.Sprintf("tie%02d", (i*17)%tieTxs1578) {
			return 10 + i
		}
	}
	return -1
}

func TestGroupedTieOrder1578_InMemoryByTxID(t *testing.T) {
	db, tied := tieDB1578(t)
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	want := wantOrder1578(tied)
	got := hashesOf1578(t, s.QueryGroupedPackets(PacketQuery{Limit: 100}))
	if !slices.Equal(got, want) {
		t.Fatalf("in-memory grouped order:\n got  %v\n want %v", got, want)
	}
	// Pages of a cached sort and of a fresh one agree with the full list.
	s.invalidateGroupedCache1578()
	var paged []string
	for off := 0; off < len(want); off += 7 {
		paged = append(paged, hashesOf1578(t, s.QueryGroupedPackets(PacketQuery{Limit: 7, Offset: off}))...)
	}
	if !slices.Equal(paged, want) {
		t.Fatalf("in-memory grouped order across pages:\n got  %v\n want %v", paged, want)
	}
}

func TestGroupedTieOrder1578_SQLFallbackByTxID(t *testing.T) {
	db, tied := tieDB1578(t)
	want := wantOrder1578(tied)
	res, err := db.QueryGroupedPackets(PacketQuery{Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	if got := hashesOf1578(t, res); !slices.Equal(got, want) {
		t.Fatalf("SQL grouped order:\n got  %v\n want %v", got, want)
	}
	var paged []string
	for off := 0; off < len(want); off += 7 {
		r, err := db.QueryGroupedPackets(PacketQuery{Limit: 7, Offset: off})
		if err != nil {
			t.Fatal(err)
		}
		paged = append(paged, hashesOf1578(t, r)...)
	}
	if !slices.Equal(paged, want) {
		t.Fatalf("SQL grouped order across pages:\n got  %v\n want %v", paged, want)
	}
}

// invalidateGroupedCache1578 drops the 3 s grouped cache, so the next
// query sorts again.
func (s *PacketStore) invalidateGroupedCache1578() {
	s.groupedCacheMu.Lock()
	s.groupedCacheTxs = nil
	s.groupedCacheMu.Unlock()
}

// The v2 schema (observations.observer_id) has its own copy of the query.
func TestGroupedTieOrder1578_SQLFallbackV2ByTxID(t *testing.T) {
	db := setupTestDBV2(t)
	defer db.Close()
	if db.isV3() {
		t.Fatal("setup: want the v2 schema")
	}
	tie := time.Now().UTC().Add(-30 * time.Minute).Truncate(time.Second)
	exec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := db.conn.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO observers (id, name, iata) VALUES ('obs-a', 'obs-a', 'TST')`)
	var tied []string
	for i := 0; i < tieTxs1578; i++ {
		id := 10 + i
		hash := fmt.Sprintf("tie%02d", (i*17)%tieTxs1578)
		tied = append(tied, hash)
		exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES (?, '11020a0b', ?, ?, 1, 4, '{}')`,
			id, hash, tie.Add(-time.Duration(i+1)*time.Second).Format(time.RFC3339))
		exec(`INSERT INTO observations (transmission_id, observer_id, path_json, timestamp) VALUES (?, 'obs-a', '[]', ?)`, id, tie.Unix())
	}
	exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES (90, '11020a0b', 'a-newer', ?, 1, 4, '{}')`,
		tie.Add(time.Minute).Format(time.RFC3339))
	exec(`INSERT INTO observations (transmission_id, observer_id, path_json, timestamp) VALUES (90, 'obs-a', '[]', ?)`, tie.Add(time.Minute).Unix())
	exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES (1, '11020a0b', 'adv', ?, 1, 4, '{}')`,
		tie.Add(-time.Hour).Format(time.RFC3339))
	exec(`INSERT INTO observations (transmission_id, observer_id, path_json, timestamp) VALUES (1, 'obs-a', '[]', ?)`, tie.Add(-time.Hour).Unix())

	res, err := db.QueryGroupedPackets(PacketQuery{Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	if got, want := hashesOf1578(t, res), wantOrder1578(tied); !slices.Equal(got, want) {
		t.Fatalf("SQL (v2) grouped order:\n got  %v\n want %v", got, want)
	}
}

// benchStore1578 loads n transmissions first heard over span. Ids follow
// first_seen, as the ingestor inserts them; the newest reception comes
// 0-60 s after the first, so the store's order (by first_seen) is not the
// grouped order.
func benchStore1578(b *testing.B, n int, span time.Duration) *PacketStore {
	db := setupTestDB(b)
	if _, err := db.conn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (1, 'obs-a', 'obs-a', 'TST')`); err != nil {
		b.Fatal(err)
	}
	base := time.Now().UTC().Add(-span - 2*time.Minute).Truncate(time.Second)
	sqlTx, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	for i := 1; i <= n; i++ {
		first := base.Add(time.Duration(int64(span) / int64(n) * int64(i))).Truncate(time.Second)
		latest := first.Add(time.Duration((i*7919)%61) * time.Second)
		if _, err := sqlTx.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
			VALUES (?, '11020a0b', ?, ?, 1, 4, '{}')`, i, fmt.Sprintf("%016x", uint64(i)*0x9E3779B97F4A7C15), first.Format(time.RFC3339)); err != nil {
			b.Fatal(err)
		}
		if _, err := sqlTx.Exec(`INSERT INTO observations (id, transmission_id, observer_idx, path_json, timestamp) VALUES (?, ?, 1, '[]', ?)`,
			i, i, latest.Unix()); err != nil {
			b.Fatal(err)
		}
	}
	if err := sqlTx.Commit(); err != nil {
		b.Fatal(err)
	}
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		b.Fatal(err)
	}
	return s
}

// BenchmarkGroupedSort1578 measures one uncached grouped query over 30,000
// transmissions. Over 1 h about 8 rows share each second, so most rows tie
// on `latest` (the worst case for a tie-break); over 24 h about one in
// three does.
//   - sort: an offset past the end returns no rows, so no page is built
//     and no resolved_path is read: filter, sort and cache only.
//   - firstPage: the whole query for the first 50 rows.
func BenchmarkGroupedSort1578(b *testing.B) {
	log.SetOutput(io.Discard) // the store logs every Load
	defer log.SetOutput(os.Stderr)
	const n = 30000
	for _, span := range []time.Duration{time.Hour, 24 * time.Hour} {
		s := benchStore1578(b, n, span)
		for _, bc := range []struct {
			name   string
			offset int
			rows   int
		}{{"sort", n, 0}, {"firstPage", 0, 50}} {
			b.Run(fmt.Sprintf("%s/%s", span, bc.name), func(b *testing.B) {
				b.ReportAllocs()
				for i := 0; i < b.N; i++ {
					s.invalidateGroupedCache1578()
					if res := s.QueryGroupedPackets(PacketQuery{Limit: 50, Offset: bc.offset}); len(res.Packets) != bc.rows {
						b.Fatalf("rows = %d, want %d", len(res.Packets), bc.rows)
					}
				}
			})
		}
	}
}
