package main

import (
	"context"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dagi"
)

// TestNetworkDailyTiming1038 measures the daily network snapshot (#1038 M1)
// on a synthetic DB: 2,000 nodes (900 repeaters, 900 companions, 100 rooms,
// 100 sensors) plus 500 in inactive_nodes, 150 observers, and 30 days of
// traffic at 25,000 observations a day (750,000 in all; 10 % own adverts, the
// rest flood messages with 1-4 hops of 1- and 2-byte prefixes, so many are
// ambiguous). It reports, for the first run (the backfill of 30 days) and
// for the daily run (one day), the run time, the longest write transaction
// and the longest hourly read (both hold the ingestor's one connection).
// Opt-in, as seeding takes about a minute:
//
//	CORESCOPE_NETWORK_DAILY_PERF=1 go test -run TestNetworkDailyTiming1038 -v -timeout 20m .
func TestNetworkDailyTiming1038(t *testing.T) {
	if os.Getenv("CORESCOPE_NETWORK_DAILY_PERF") == "" {
		t.Skip("set CORESCOPE_NETWORK_DAILY_PERF=1 to time the daily network snapshot on a 750k-observation fixture")
	}
	const (
		nodes, inactive, observers = 2000, 500, 150
		days, obsPerDay            = 30, 25000
	)
	path := filepath.Join(t.TempDir(), "network-daily-perf.db")
	s, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	s.WaitForAsyncMigrations()

	now := mustTime("2026-12-15T00:30:00Z")
	firstDay := ownertrend.DayStart(now.UnixMilli()) - days*ownertrend.DayMs
	rng := rand.New(rand.NewSource(1038))
	seedStart := time.Now()
	tx, err := s.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	roles := func(i int) string {
		switch {
		case i < 900:
			return "repeater"
		case i < 1800:
			return "companion"
		case i < 1900:
			return "room"
		}
		return "sensor"
	}
	keys := make([]string, 0, nodes+inactive)
	var repeaters []string
	for i := 0; i < nodes+inactive; i++ {
		var b [32]byte
		rng.Read(b[:])
		pk := fmt.Sprintf("%x", b)
		keys = append(keys, pk)
		table := "nodes"
		if i >= nodes {
			table = "inactive_nodes"
		}
		role := roles(i % nodes)
		if role == "repeater" {
			repeaters = append(repeaters, pk)
		}
		first := time.UnixMilli(firstDay - int64(rng.Intn(200))*ownertrend.DayMs + int64(rng.Intn(int(ownertrend.DayMs)))).UTC().Format(time.RFC3339)
		if rng.Intn(10) == 0 { // some are new inside the window
			first = time.UnixMilli(firstDay + int64(rng.Intn(days))*ownertrend.DayMs + int64(rng.Intn(int(ownertrend.DayMs)))).UTC().Format(time.RFC3339)
		}
		if _, err := tx.Exec(`INSERT INTO `+table+` (public_key, name, role, lat, lon, last_seen, first_seen, foreign_advert) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			pk, fmt.Sprintf("Node %d", i), role, 54.6+rng.Float64()*3.1, 8.1+rng.Float64()*4.6, first, first, rng.Intn(20) == 0); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < observers; i++ {
		if _, err := tx.Exec(`INSERT INTO observers (id, name, first_seen, last_seen) VALUES (?, ?, ?, ?)`,
			keys[i*7], fmt.Sprintf("Observer %d", i), "2026-01-01T00:00:00Z", "2026-12-14T00:00:00Z"); err != nil {
			t.Fatal(err)
		}
	}
	insTx, err := tx.Prepare(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, from_pubkey) VALUES ('00', ?, ?, 1, ?, ?)`)
	if err != nil {
		t.Fatal(err)
	}
	insObs, err := tx.Prepare(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp) VALUES (?, ?, ?, ?)`)
	if err != nil {
		t.Fatal(err)
	}
	seq := 0
	for d := 0; d < days; d++ {
		dayStart := firstDay/1000 + int64(d)*86400
		for o := 0; o < obsPerDay; o++ {
			seq++
			at := dayStart + rng.Int63n(86400)
			payload, from := 5, any(nil)
			if o%10 == 0 {
				payload, from = 4, keys[rng.Intn(len(keys))]
			}
			hops := make([]string, 1+rng.Intn(4))
			for h := range hops {
				r := repeaters[rng.Intn(len(repeaters))]
				hops[h] = r[:2+2*rng.Intn(2)]
			}
			res, err := insTx.Exec(fmt.Sprintf("p%08d", seq), time.Unix(at, 0).UTC().Format(time.RFC3339), payload, from)
			if err != nil {
				t.Fatal(err)
			}
			id, _ := res.LastInsertId()
			if _, err := insObs.Exec(id, 1+rng.Intn(observers), `["`+strings.Join(hops, `","`)+`"]`, at); err != nil {
				t.Fatal(err)
			}
		}
	}
	insTx.Close()
	insObs.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	t.Logf("seeded %d nodes, %d inactive, %d observers, %d observations over %d days in %s",
		nodes, inactive, observers, days*obsPerDay, days, time.Since(seedStart).Round(time.Millisecond))

	places, err := dagi.DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	nc := networkDailyConfig{vis: ownertrend.NewVisibility(nil, nil, []string{"zz"}), packetDays: days + 1, places: places}
	networkDailyPause = 0
	t.Cleanup(func() { networkDailyPause = 200 * time.Millisecond })

	start := time.Now()
	res, err := s.RunNetworkDaily(context.Background(), now, nc)
	if err != nil {
		t.Fatal(err)
	}
	backfill := time.Since(start)
	t.Logf("backfill: %d days (%d backfilled), %d rows in %s; longest write hold %s, longest hourly read %s",
		res.Days, res.Backfilled, res.Rows, backfill.Round(time.Millisecond), res.MaxHold.Round(time.Microsecond), res.MaxRead.Round(time.Microsecond))
	if res.Days != days {
		t.Fatalf("backfilled %d days, want %d", res.Days, days)
	}

	if _, err := s.db.Exec(`DELETE FROM network_daily_days WHERE day = ?`, ownertrend.DayKey(now.UnixMilli()-ownertrend.DayMs)); err != nil {
		t.Fatal(err)
	}
	start = time.Now()
	res, err = s.RunNetworkDaily(context.Background(), now, nc)
	if err != nil {
		t.Fatal(err)
	}
	daily := time.Since(start)
	t.Logf("daily run: %d day, %d rows in %s; longest write hold %s, longest hourly read %s",
		res.Days, res.Rows, daily.Round(time.Millisecond), res.MaxHold.Round(time.Microsecond), res.MaxRead.Round(time.Microsecond))
	if res.Days != 1 {
		t.Fatalf("daily run wrote %d days, want 1", res.Days)
	}
	// Budgets far above the measured values, so only a regression of an
	// order of magnitude fails: the write lock in milliseconds, a read in
	// tens of milliseconds.
	if res.MaxHold > 250*time.Millisecond {
		t.Errorf("a daily write held the writer %s (budget 250 ms)", res.MaxHold)
	}
}
