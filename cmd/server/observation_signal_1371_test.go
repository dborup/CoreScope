package main

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"strconv"
	"testing"
	"time"
)

// #1371: rows written before the ingestor normalized the signal still hold
// a companion's wrapped RSSI byte (119 for -137 dBm), 0/0 pairs and TX
// reports with a signal. Every read path gives the measured values, from the
// same rule (internal/lora signal.go), and never writes SQLite.

type sigRow1371 struct {
	hash      string
	snr, rssi interface{}
	dir       interface{}
	path      string
	want      [2]string // snr, rssi as read
}

var sigRows1371 = []sigRow1371{
	{"5a5a000000001371", -14.0, 119.0, nil, `["AB"]`, [2]string{"-14", "-137"}},   // wrapped companion byte
	{"5a5a000000001372", 0.0, 0.0, nil, `["AB","CD"]`, [2]string{"nil", "nil"}},   // 0/0: no reading
	{"5a5a000000001373", 6.25, 0.0, nil, `["AB"]`, [2]string{"6.25", "nil"}},      // RSSI 0, real SNR
	{"5a5a000000001374", -4.5, -112.0, "rx", `["AB"]`, [2]string{"-4.5", "-112"}}, // plain
	{"5a5a000000001375", 0.0, nil, nil, `["AB"]`, [2]string{"0", "nil"}},          // legacy: SNR 0, no RSSI, kept
	{"5a5a000000001376", 0.0, -98.0, nil, `["AB"]`, [2]string{"0", "-98"}},        // a measured 0 dB
	{"5a5a000000001377", 9.0, -40.0, "TX", `["AB"]`, [2]string{"nil", "nil"}},     // TX report
	{"5a5a000000001378", 3.0, 200.0, nil, `["AB"]`, [2]string{"3", "200"}},        // not a byte: as reported
	{"5a5a000000001379", -11.0, -128.0, nil, `["AB"]`, [2]string{"-11", "-128"}},  // lowest unwrapped
	{"5a5a00000000137a", -16.0, 127.0, "rx", `["AB"]`, [2]string{"-16", "-129"}},  // wrapped edge
}

func sigStr1371(v interface{}) string {
	switch x := v.(type) {
	case nil:
		return "nil"
	case *float64:
		if x == nil {
			return "nil"
		}
		return strconv.FormatFloat(*x, 'f', -1, 64)
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case sql.NullFloat64:
		if !x.Valid {
			return "nil"
		}
		return strconv.FormatFloat(x.Float64, 'f', -1, 64)
	}
	return fmt.Sprintf("?%T", v)
}

// seedSignal1371 writes sigRows1371 as GRP_TXT on channel #sig, one
// observation each by observer obs1371, and returns their transmission ids.
func seedSignal1371(t *testing.T, db *DB, now time.Time) []int64 {
	t.Helper()
	if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES ('obs1371', 'Observer 1371', 'AAR')`); err != nil {
		t.Fatal(err)
	}
	ids := make([]int64, len(sigRows1371))
	for i, r := range sigRows1371 {
		ts := now.Add(time.Duration(i-len(sigRows1371)) * time.Minute)
		dj := fmt.Sprintf(`{"type":"CHAN","channel":"#sig","text":"S%d: m%d","sender":"S%d"}`, i, i, i)
		res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
			VALUES ('1500', ?, ?, 1, 5, ?, '#sig')`, r.hash, ts.Format(time.RFC3339), dj)
		if err != nil {
			t.Fatal(err)
		}
		ids[i], _ = res.LastInsertId()
		if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, path_json, resolved_path, timestamp)
			VALUES (?, 1, ?, ?, ?, ?, '[null]', ?)`, ids[i], r.dir, r.snr, r.rssi, r.path, ts.Unix()); err != nil {
			t.Fatal(err)
		}
	}
	return ids
}

// snapshot1371 returns observations' raw signal, to prove no read path
// rewrites a row.
func snapshot1371(t *testing.T, db *DB) string {
	t.Helper()
	rows, err := db.conn.Query(`SELECT id, quote(snr), quote(rssi), quote(direction) FROM observations ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := ""
	for rows.Next() {
		var id int
		var a, b, c string
		if err := rows.Scan(&id, &a, &b, &c); err != nil {
			t.Fatal(err)
		}
		out += fmt.Sprintf("%d %s %s %s;", id, a, b, c)
	}
	return out
}

func TestObservationSignalStoreLoads1371(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC()
	seedSignal1371(t, db, now)
	before := snapshot1371(t, db)

	loads := []struct {
		name string
		run  func(s *PacketStore) error
	}{
		{"Load", func(s *PacketStore) error { return s.Load() }},
		{"loadChunk", func(s *PacketStore) error { return s.loadChunk(now.Add(-time.Hour), now.Add(time.Minute)) }},
		{"LoadChunked", func(s *PacketStore) error { return s.LoadChunked(1) }},
		{"IngestNewFromDB", func(s *PacketStore) error { s.IngestNewFromDB(0, 100); return nil }},
	}
	for _, l := range loads {
		store := NewPacketStore(db, nil)
		if err := l.run(store); err != nil {
			t.Fatalf("%s: %v", l.name, err)
		}
		store.mu.RLock()
		for _, r := range sigRows1371 {
			tx := store.byHash[r.hash]
			if tx == nil || len(tx.Observations) != 1 {
				t.Errorf("%s: %s not loaded with one observation", l.name, r.hash)
				continue
			}
			o := tx.Observations[0]
			if got := [2]string{sigStr1371(o.SNR), sigStr1371(o.RSSI)}; got != r.want {
				t.Errorf("%s %s: snr/rssi %v, want %v", l.name, r.hash, got, r.want)
			}
		}
		store.mu.RUnlock()
	}

	// Late observations (IngestNewObservations): a wrapped byte, a 0/0 pair,
	// a TX report.
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	obsMax := db.GetMaxObservationID()
	late := []struct {
		path, dir string
		snr, rssi float64
		want      [2]string
	}{
		{`["EE"]`, "rx", -15, 122, [2]string{"-15", "-134"}},
		{`["EF"]`, "", 0, 0, [2]string{"nil", "nil"}},
		{`["F0"]`, "tx", 4, -50, [2]string{"nil", "nil"}},
	}
	for i, l := range late {
		var dir interface{}
		if l.dir != "" {
			dir = l.dir
		}
		if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp)
			SELECT id, 1, ?, ?, ?, ?, ? FROM transmissions WHERE hash = ?`, dir, l.snr, l.rssi, l.path, now.Unix()+int64(i), sigRows1371[3].hash); err != nil {
			t.Fatal(err)
		}
	}
	store.IngestNewObservations(obsMax, 100)
	store.mu.RLock()
	got := map[string]*StoreObs{}
	for _, o := range store.byHash[sigRows1371[3].hash].Observations {
		got[o.PathJSON] = o
	}
	for _, l := range late {
		o := got[l.path]
		if o == nil {
			t.Errorf("late %s not ingested", l.path)
			continue
		}
		if g := [2]string{sigStr1371(o.SNR), sigStr1371(o.RSSI)}; g != l.want {
			t.Errorf("late %s: snr/rssi %v, want %v", l.path, g, l.want)
		}
	}
	store.mu.RUnlock()
	if _, err := db.conn.Exec(`DELETE FROM observations WHERE id > ?`, obsMax); err != nil {
		t.Fatal(err)
	}
	if after := snapshot1371(t, db); after != before {
		t.Errorf("a load rewrote observations:\n%s\n%s", before, after)
	}
}

func TestObservationSignalDBReads1371(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC()
	ids := seedSignal1371(t, db, now)
	before := snapshot1371(t, db)
	want := map[string][2]string{}
	for _, r := range sigRows1371 {
		want[r.hash] = r.want
	}

	grouped, err := db.QueryGroupedPackets(PacketQuery{Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	plain, err := db.QueryPackets(PacketQuery{Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	for name, res := range map[string]*PacketResult{"grouped": grouped, "packets": plain} {
		seen := 0
		for _, p := range res.Packets {
			h, _ := p["hash"].(string)
			if w, ok := want[h]; ok {
				seen++
				if got := [2]string{sigStr1371(p["snr"]), sigStr1371(p["rssi"])}; got != w {
					t.Errorf("%s %s: snr/rssi %v, want %v", name, h, got, w)
				}
			}
		}
		if seen != len(want) {
			t.Errorf("%s: %d of %d packets", name, seen, len(want))
		}
	}

	txIDs := make([]int, len(ids))
	for i, id := range ids {
		txIDs[i] = int(id)
	}
	byTx := db.getObservationsForTransmissions(txIDs)
	for i, r := range sigRows1371 {
		obs := byTx[txIDs[i]]
		if len(obs) != 1 {
			t.Errorf("observations of %s: %d", r.hash, len(obs))
			continue
		}
		if got := [2]string{sigStr1371(obs[0]["snr"]), sigStr1371(obs[0]["rssi"])}; got != r.want {
			t.Errorf("observations %s: snr/rssi %v, want %v", r.hash, got, r.want)
		}
		traces, err := db.GetTraces(r.hash)
		if err != nil || len(traces) != 1 {
			t.Errorf("traces %s: %d %v", r.hash, len(traces), err)
			continue
		}
		if got := [2]string{sigStr1371(traces[0]["snr"]), sigStr1371(traces[0]["rssi"])}; got != r.want {
			t.Errorf("traces %s: snr/rssi %v, want %v", r.hash, got, r.want)
		}
	}

	// SNR-only readers: packet path (single and bulk), channel messages.
	bulk, err := db.getPacketPathsBulk(hashes1371(), 0, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range sigRows1371 {
		pp, err := db.getVisiblePacketPath(r.hash, 0, false, nil)
		if err != nil || pp == nil || len(pp.Branches) != 1 {
			t.Errorf("packet path %s: %+v %v", r.hash, pp, err)
			continue
		}
		if got := sigStr1371(pp.Branches[0].SNR); got != r.want[0] {
			t.Errorf("packet path %s: snr %s, want %s", r.hash, got, r.want[0])
		}
		bp := bulk[r.hash]
		if bp == nil || len(bp.Branches) != 1 {
			t.Errorf("bulk packet path %s: %+v", r.hash, bp)
			continue
		}
		if got := sigStr1371(bp.Branches[0].SNR); got != r.want[0] {
			t.Errorf("bulk packet path %s: snr %s, want %s", r.hash, got, r.want[0])
		}
	}

	msgs, _, err := db.getVisibleChannelMessages("#sig", 100, 0, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	seenMsgs := 0
	for _, m := range msgs {
		h, _ := m["packetHash"].(string)
		r, ok := want[h]
		if !ok {
			continue
		}
		seenMsgs++
		if got := sigStr1371(m["snr"]); got != r[0] {
			t.Errorf("channel message %s: snr %s, want %s", h, got, r[0])
		}
	}
	if seenMsgs != len(want) {
		t.Errorf("channel messages: %d of %d", seenMsgs, len(want))
	}

	if after := snapshot1371(t, db); after != before {
		t.Errorf("a DB read rewrote observations:\n%s\n%s", before, after)
	}
}

func hashes1371() []string {
	out := make([]string, len(sigRows1371))
	for i, r := range sigRows1371 {
		out[i] = r.hash
	}
	return out
}

// Reach and propagation history read observations straight from SQLite.
func TestObservationSignalReachAndPropagation1371(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC()
	seedSignal1371(t, db, now)

	srv := &Server{db: db}
	rows, _, err := srv.scanReachRows(context.Background(), map[string]bool{"ab": true}, now.Add(-time.Hour).Unix())
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != len(sigRows1371) {
		t.Fatalf("reach rows: %d, want %d", len(rows), len(sigRows1371))
	}
	snrs := map[string]int{}
	for _, r := range rows {
		s := "nil"
		if r.snrValid {
			s = strconv.FormatFloat(r.snr, 'f', -1, 64)
		}
		snrs[s]++
	}
	wantSNRs := map[string]int{}
	for _, r := range sigRows1371 {
		wantSNRs[r.want[0]]++
	}
	if fmt.Sprint(snrs) != fmt.Sprint(wantSNRs) {
		t.Errorf("reach snrs %v, want %v", snrs, wantSNRs)
	}

	q, err := db.conn.Query(propHistQuery(db, propHistChunk), 1<<40, 0, "2000-01-01T00:00:00", 1<<40)
	if err != nil {
		t.Fatal(err)
	}
	b := &propHistBatch{observers: map[string]struct{}{}}
	n, _, err := b.read(q)
	q.Close()
	if err != nil || n != len(sigRows1371) {
		t.Fatalf("propagation history read: %d %v", n, err)
	}
	b.link()
	byID := map[int]sigRow1371{}
	for i, r := range sigRows1371 {
		byID[i+1] = r
	}
	for i := range b.txs {
		tx := &b.txs[i]
		r := byID[tx.ID]
		if len(tx.Observations) != 1 {
			t.Errorf("propagation history tx %d: %d observations", tx.ID, len(tx.Observations))
			continue
		}
		if got := sigStr1371(tx.Observations[0].SNR); got != r.want[0] {
			t.Errorf("propagation history %s: snr %s, want %s", r.hash, got, r.want[0])
		}
	}
}

// The wardriving summaries average in SQL; the sender view reads rows.
func TestObservationSignalWardriving1371(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	// All rows in one hourly bucket of the 24h window: 30 to 21 minutes
	// before the current hour began.
	now := time.Now().UTC().Truncate(time.Hour).Add(-20 * time.Minute)
	seedSignal1371(t, db, now)

	var snrSum, rssiSum float64
	var snrN, rssiN int
	for _, r := range sigRows1371 {
		if v, err := strconv.ParseFloat(r.want[0], 64); err == nil {
			snrSum += v
			snrN++
		}
		if v, err := strconv.ParseFloat(r.want[1], 64); err == nil {
			rssiSum += v
			rssiN++
		}
	}
	stats, err := db.GetWardrivingStats("24h", "#sig")
	if err != nil {
		t.Fatal(err)
	}
	if stats.AvgSNR == nil || math.Abs(*stats.AvgSNR-snrSum/float64(snrN)) > 1e-9 {
		t.Errorf("avg snr %v, want %v", sigStr1371(stats.AvgSNR), snrSum/float64(snrN))
	}
	if stats.AvgRSSI == nil || math.Abs(*stats.AvgRSSI-rssiSum/float64(rssiN)) > 1e-9 {
		t.Errorf("avg rssi %v, want %v", sigStr1371(stats.AvgRSSI), rssiSum/float64(rssiN))
	}
	if ts := stats.SignalTimeSeries; len(ts) != 1 || ts[0].ObservationCount != len(sigRows1371) ||
		math.Abs(ts[0].AvgSNR-snrSum/float64(snrN)) > 1e-9 || math.Abs(ts[0].AvgRSSI-rssiSum/float64(rssiN)) > 1e-9 {
		t.Errorf("signal time series %+v, want one bucket of %d with the measured means", ts, len(sigRows1371))
	}

	for i, r := range sigRows1371 {
		res, err := db.GetWardrivingSenderMessages(fmt.Sprintf("S%d", i), "#sig", "2000-01-01T00:00:00Z", "2100-01-01T00:00:00Z")
		if err != nil {
			t.Fatal(err)
		}
		if len(res.Messages) != 1 || len(res.Messages[0].Observations) != 1 {
			t.Errorf("sender S%d: %+v", i, res)
			continue
		}
		o := res.Messages[0].Observations[0]
		// The response has no null: no reading is 0, as a NULL always was.
		wantSNR, wantRSSI := r.want[0], r.want[1]
		if wantSNR == "nil" {
			wantSNR = "0"
		}
		if wantRSSI == "nil" {
			wantRSSI = "0"
		}
		if got := [2]string{sigStr1371(o.SNR), sigStr1371(o.RSSI)}; got != [2]string{wantSNR, wantRSSI} {
			t.Errorf("sender S%d: snr/rssi %v, want %v", i, got, [2]string{wantSNR, wantRSSI})
		}
	}
}

// measuredSNRSQL and measuredRSSISQL give what obsSNR and obsRSSI give.
func TestSignalSQLMatchesGo1371(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	vals := []interface{}{nil, 0.0, -0.0, 1.0, 5.5, 105.0, 119.0, 119.5, 127.0, 128.0, 200.0, -1.0, -60.0, -128.0, -137.0}
	dirs := []interface{}{nil, "", "rx", "RX", "tx", "TX", "Tx"}
	if _, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen) VALUES ('00', 'sqlgo1371', '2026-12-20T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, s := range vals {
		for _, r := range vals {
			for _, d := range dirs {
				if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, direction, snr, rssi, timestamp) VALUES (1, ?, ?, ?, 0)`, d, s, r); err != nil {
					t.Fatal(err)
				}
				n++
			}
		}
	}
	rows, err := db.conn.Query(`SELECT snr, rssi, direction, ` + measuredSNRSQL("") + `, ` + measuredRSSISQL("") + ` FROM observations`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	got := 0
	for rows.Next() {
		var snr, rssi, sqlSNR, sqlRSSI sql.NullFloat64
		var dir sql.NullString
		if err := rows.Scan(&snr, &rssi, &dir, &sqlSNR, &sqlRSSI); err != nil {
			t.Fatal(err)
		}
		got++
		if g, w := sigStr1371(sqlSNR), sigStr1371(obsSNR(snr, rssi, dir.String)); g != w {
			t.Errorf("snr=%v rssi=%v dir=%v: SQL snr %s, Go %s", sigStr1371(snr), sigStr1371(rssi), dir.String, g, w)
		}
		if g, w := sigStr1371(sqlRSSI), sigStr1371(obsRSSI(rssi, dir.String)); g != w {
			t.Errorf("snr=%v rssi=%v dir=%v: SQL rssi %s, Go %s", sigStr1371(snr), sigStr1371(rssi), dir.String, g, w)
		}
	}
	if got != n {
		t.Fatalf("read %d of %d rows", got, n)
	}
}
