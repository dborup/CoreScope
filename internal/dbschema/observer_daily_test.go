package dbschema

import "testing"

// #1397 M5: Apply creates observer_daily and observer_daily_days,
// idempotently, and the checks refuse a row the ingestor never writes.
func TestEnsureObserverDaily1397(t *testing.T) {
	db := minimalDB(t)
	for i := 0; i < 2; i++ {
		if err := Apply(db, t.Logf); err != nil {
			t.Fatalf("Apply %d: %v", i, err)
		}
	}
	for _, c := range []string{"day", "observer_id", "observations", "scored", "snr_count", "snr_median", "sf",
		"margin_median", "threshold_count", "threshold_median", "threshold_spread"} {
		if has, err := TableHasColumn(db, "observer_daily", c); err != nil || !has {
			t.Fatalf("observer_daily.%s: has=%v err=%v", c, has, err)
		}
	}
	for _, c := range []string{"day", "taken_at", "backfilled"} {
		if has, err := TableHasColumn(db, "observer_daily_days", c); err != nil || !has {
			t.Fatalf("observer_daily_days.%s: has=%v err=%v", c, has, err)
		}
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_observer_daily_observer'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("idx_observer_daily_observer: n=%d err=%v", n, err)
	}
	ok := `INSERT INTO observer_daily (day, observer_id, observations, scored, snr_count, snr_median, sf, margin_median, threshold_count, threshold_median, threshold_spread)
		VALUES ('2026-12-14', 'aa', 10, 8, 10, -3.5, 8, 6.5, 5, -10.1, 0.4)`
	if _, err := db.Exec(ok); err != nil {
		t.Fatalf("a full row: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO observer_daily (day, observer_id, observations, sf) VALUES ('2026-12-14', 'bb', 3, 8)`); err != nil {
		t.Fatalf("a row without SNR or score: %v", err)
	}
	for name, q := range map[string]string{
		"a duplicate key":          ok,
		"a malformed day":          `INSERT INTO observer_daily (day, observer_id, observations, sf) VALUES ('2026-12-1', 'cc', 1, 8)`,
		"an empty observer":        `INSERT INTO observer_daily (day, observer_id, observations, sf) VALUES ('2026-12-14', '', 1, 8)`,
		"no observations":          `INSERT INTO observer_daily (day, observer_id, observations, sf) VALUES ('2026-12-14', 'cc', 0, 8)`,
		"more scored than seen":    `INSERT INTO observer_daily (day, observer_id, observations, scored, sf) VALUES ('2026-12-14', 'cc', 2, 3, 8)`,
		"more SNRs than seen":      `INSERT INTO observer_daily (day, observer_id, observations, snr_count, sf) VALUES ('2026-12-14', 'cc', 2, 3, 8)`,
		"more inverted than score": `INSERT INTO observer_daily (day, observer_id, observations, scored, threshold_count, sf) VALUES ('2026-12-14', 'cc', 5, 2, 3, 8)`,
		"an sf of 13":              `INSERT INTO observer_daily (day, observer_id, observations, sf) VALUES ('2026-12-14', 'cc', 1, 13)`,
		"a negative spread":        `INSERT INTO observer_daily (day, observer_id, observations, sf, threshold_spread) VALUES ('2026-12-14', 'cc', 1, 8, -1)`,
		"a second marker":          `INSERT INTO observer_daily_days (day, taken_at) VALUES ('2026-12-14', 1); INSERT INTO observer_daily_days (day, taken_at) VALUES ('2026-12-14', 2)`,
		"a backfilled of 2":        `INSERT INTO observer_daily_days (day, taken_at, backfilled) VALUES ('2026-12-13', 1, 2)`,
	} {
		if _, err := db.Exec(q); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	// AssertReady does not require the tables: a server may run against a
	// database the new ingestor has not migrated yet.
	if _, err := db.Exec(`DROP TABLE observer_daily; DROP TABLE observer_daily_days`); err != nil {
		t.Fatal(err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady requires observer_daily: %v", err)
	}
}
