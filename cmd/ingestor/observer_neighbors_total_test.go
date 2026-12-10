package main

import (
	"database/sql"
	"fmt"
	"testing"
)

// #633 M0: observers.last_neighbors_total stores the firmware's own
// `total_neighbors` from the latest /neighbors report. The firmware lists at
// most 20 entries (10 KB buffer), so the list alone undercounts dense sites;
// the total is what lets the UI say "12 of 34 listed".
//
// The total is believed only when it is an integer, at least the number of
// entries that arrived, and at most maxReportNeighborsTotal. Anything else is
// stored as NULL ("unknown"), never clamped.

// neighborsTotalKey returns a distinct, valid 64-hex neighbour key.
func neighborsTotalKey(i int) string {
	return fmt.Sprintf("%064x", 0x633000+i)
}

// neighborsTotalReport builds a /neighbors report with n valid entries and the
// given total_neighbors (omitted when total is nil).
func neighborsTotalReport(ts string, n int, total interface{}) map[string]interface{} {
	list := make([]interface{}, 0, n)
	for i := 0; i < n; i++ {
		list = append(list, map[string]interface{}{"pubkey": neighborsTotalKey(i), "status": "timeout"})
	}
	msg := map[string]interface{}{"timestamp": ts, "neighbors": list}
	if total != nil {
		msg["total_neighbors"] = total
	}
	return msg
}

// storedNeighborsTotal reads observers.last_neighbors_total; ok=false means NULL.
func storedNeighborsTotal(t *testing.T, store *Store, id string) (int, bool) {
	t.Helper()
	var v sql.NullInt64
	if err := store.db.QueryRow(`SELECT last_neighbors_total FROM observers WHERE id = ?`, id).Scan(&v); err != nil {
		t.Fatalf("select last_neighbors_total: %v", err)
	}
	return int(v.Int64), v.Valid
}

func TestNeighborsTotal_BelievedValuesAreStored(t *testing.T) {
	cases := []struct {
		name    string
		entries int
		total   interface{}
		want    int
	}{
		{"above the listed entries (firmware 20-entry cap)", 20, float64(34), 34},
		{"equal to the listed entries", 2, float64(2), 2},
		{"zero with an empty list", 0, float64(0), 0},
		{"at the bound", 3, float64(maxReportNeighborsTotal), maxReportNeighborsTotal},
	}
	for i, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			store := openNeighborsStore(t)
			id := fmt.Sprintf("obs-total-ok-%d", i)
			seedObserverForNeighbors(t, store, id)
			handleNeighborsReport(store, "test", id, neighborsTotalReport("2026-07-26T12:00:00Z", c.entries, c.total))
			got, ok := storedNeighborsTotal(t, store, id)
			if !ok || got != c.want {
				t.Fatalf("last_neighbors_total = %d (valid=%v), want %d", got, ok, c.want)
			}
		})
	}
}

func TestNeighborsTotal_UnbelievableValuesStoreNull(t *testing.T) {
	cases := []struct {
		name    string
		entries int
		total   interface{}
	}{
		{"below the listed entries", 3, float64(2)},
		{"zero with entries listed", 2, float64(0)},
		{"negative", 0, float64(-1)},
		{"one past the bound", 3, float64(maxReportNeighborsTotal + 1)},
		{"absurdly large", 3, float64(1e300)},
		{"fractional", 3, float64(3.5)},
		{"string", 3, "34"},
		{"bool", 3, true},
		{"absent (firmware omits it when unknown)", 3, nil},
	}
	for i, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			store := openNeighborsStore(t)
			id := fmt.Sprintf("obs-total-bad-%d", i)
			seedObserverForNeighbors(t, store, id)
			// A believed value first, so NULL proves an overwrite rather than
			// a column that was simply never written.
			handleNeighborsReport(store, "test", id, neighborsTotalReport("2026-07-26T11:00:00Z", 1, float64(9)))
			if got, ok := storedNeighborsTotal(t, store, id); !ok || got != 9 {
				t.Fatalf("precondition: last_neighbors_total = %d (valid=%v), want 9", got, ok)
			}
			handleNeighborsReport(store, "test", id, neighborsTotalReport("2026-07-26T12:00:00Z", c.entries, c.total))
			if got, ok := storedNeighborsTotal(t, store, id); ok {
				t.Fatalf("last_neighbors_total = %d, want NULL", got)
			}
		})
	}
}

// "Entries that arrived" is the report's own list length, before the #337
// 256-entry cap: a truthful total for an oversized list stays believable, and
// a total below what arrived is still refused although fewer rows are stored.
func TestNeighborsTotal_ComparedWithEntriesBeforeTheCap(t *testing.T) {
	store := openNeighborsStore(t)
	seedObserverForNeighbors(t, store, "obs-total-cap")
	arrived := maxReportNeighbors + 44
	handleNeighborsReport(store, "test", "obs-total-cap", neighborsTotalReport("2026-07-26T12:00:00Z", arrived, float64(arrived)))
	if got, ok := storedNeighborsTotal(t, store, "obs-total-cap"); !ok || got != arrived {
		t.Fatalf("last_neighbors_total = %d (valid=%v), want %d", got, ok, arrived)
	}
	if n := countObserverNeighbors(t, store, "obs-total-cap"); n != maxReportNeighbors {
		t.Fatalf("observer_neighbors rows = %d, want the %d cap", n, maxReportNeighbors)
	}

	handleNeighborsReport(store, "test", "obs-total-cap", neighborsTotalReport("2026-07-26T13:00:00Z", arrived, float64(arrived-1)))
	if got, ok := storedNeighborsTotal(t, store, "obs-total-cap"); ok {
		t.Fatalf("last_neighbors_total = %d, want NULL (total below the %d entries that arrived)", got, arrived)
	}
}

// The store re-checks at its own boundary, like the #337 key and string bounds.
func TestReplaceObserverNeighbors_RechecksTotal(t *testing.T) {
	store := openNeighborsStore(t)
	seedObserverForNeighbors(t, store, "obs-total-store")
	entries := []ObserverNeighborEntry{
		{Pubkey: neighborsTotalKey(1), Status: "timeout"},
		{Pubkey: neighborsTotalKey(2), Status: "timeout"},
	}
	one, big := 1, maxReportNeighborsTotal+1
	for _, total := range []*int{&one, &big} {
		if err := store.ReplaceObserverNeighbors("obs-total-store", entries, "2026-07-26T12:00:00Z", total); err != nil {
			t.Fatal(err)
		}
		if got, ok := storedNeighborsTotal(t, store, "obs-total-store"); ok {
			t.Fatalf("total %d: last_neighbors_total = %d, want NULL", *total, got)
		}
	}
	five := 5
	if err := store.ReplaceObserverNeighbors("obs-total-store", entries, "2026-07-26T12:00:00Z", &five); err != nil {
		t.Fatal(err)
	}
	if got, ok := storedNeighborsTotal(t, store, "obs-total-store"); !ok || got != 5 {
		t.Fatalf("last_neighbors_total = %d (valid=%v), want 5", got, ok)
	}
}

// An out-of-order (older) report, and an undated one, must leave the stored
// total alone: it belongs to the snapshot the out-of-order guard protects.
func TestNeighborsTotal_OutOfOrderAndUndatedReportsLeaveItAlone(t *testing.T) {
	store := openNeighborsStore(t)
	seedObserverForNeighbors(t, store, "obs-total-ooo")
	handleNeighborsReport(store, "test", "obs-total-ooo", neighborsTotalReport("2026-07-26T14:00:00Z", 3, float64(34)))
	if got, ok := storedNeighborsTotal(t, store, "obs-total-ooo"); !ok || got != 34 {
		t.Fatalf("precondition: last_neighbors_total = %d (valid=%v), want 34", got, ok)
	}

	reports := map[string]map[string]interface{}{
		"older, believable total": neighborsTotalReport("2026-07-26T10:00:00Z", 3, float64(99)),
		"older, absent total":     neighborsTotalReport("2026-07-26T10:00:00Z", 3, nil),
		"undated":                 neighborsTotalReport("", 3, float64(77)),
		"unparseable timestamp":   neighborsTotalReport("yesterday", 3, float64(77)),
	}
	for name, msg := range reports {
		handleNeighborsReport(store, "test", "obs-total-ooo", msg)
		if got, ok := storedNeighborsTotal(t, store, "obs-total-ooo"); !ok || got != 34 {
			t.Fatalf("after %s report: last_neighbors_total = %d (valid=%v), want 34 unchanged", name, got, ok)
		}
	}
}

// PurgeStaleObservers deletes the observer row and the total with it; an
// observer that comes back under the same id starts with no total.
func TestNeighborsTotal_GoneAfterPurge(t *testing.T) {
	store := newTestStore(t)
	staleObserver(t, store, "obs-total-purge")
	if _, err := store.db.Exec(`UPDATE observers SET last_neighbors_report_at = ?, last_neighbors_total = 34 WHERE id = ?`,
		"2026-07-26T12:00:00Z", "obs-total-purge"); err != nil {
		t.Fatal(err)
	}
	purged, err := store.PurgeStaleObservers(30)
	if err != nil {
		t.Fatal(err)
	}
	if purged != 1 || observerExists(t, store, "obs-total-purge") {
		t.Fatalf("purged=%d, exists=%v; want the observer hard-deleted", purged, observerExists(t, store, "obs-total-purge"))
	}
	var n int
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM observers WHERE last_neighbors_total IS NOT NULL`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("%d observer row(s) still carry a total after the purge", n)
	}

	if err := store.UpsertObserver("obs-total-purge", "obs-total-purge", "LAX", nil); err != nil {
		t.Fatal(err)
	}
	if got, ok := storedNeighborsTotal(t, store, "obs-total-purge"); ok {
		t.Fatalf("re-created observer has last_neighbors_total = %d, want NULL", got)
	}
}
