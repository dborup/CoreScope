package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// The ingestor stores new firmware counters in the existing packets_recv
// column. The actual metrics handler must compute a rate only once it has
// consecutive counters, without inventing values for older NULL samples.
func TestObserverPacketsReceivedRate1413(t *testing.T) {
	srv, router := setupTestServer(t)
	start := time.Date(2026, 4, 5, 0, 0, 0, 0, time.UTC)
	rows := []struct {
		errors int
		recv   *int
		rate   *float64
		reboot bool
	}{
		// Old observations cannot be recovered: their receive counts were not
		// stored. The first new count still lacks a previous known count.
		{3, nil, nil, false},
		{4, nil, nil, false},
		{5, intPtr(100), nil, false},
		{7, intPtr(198), floatPtr(2), false},
		// Only packets_recv decreased; it alone must detect a reboot.
		{7, intPtr(0), nil, true},
		// A measured zero error rate is distinct from an unavailable rate.
		{7, intPtr(10), floatPtr(0), false},
		{7, intPtr(10), nil, false}, // no traffic, denominator is zero
	}
	timestamps := make([]string, len(rows))
	for i, row := range rows {
		timestamps[i] = start.Add(time.Duration(i) * 5 * time.Minute).Format(time.RFC3339)
		if _, err := srv.db.conn.Exec(`INSERT INTO observer_metrics (observer_id, timestamp, recv_errors, packets_recv) VALUES (?, ?, ?, ?)`,
			"obs1", timestamps[i], row.errors, row.recv); err != nil {
			t.Fatalf("seed metrics sample %d: %v", i, err)
		}
	}
	request := httptest.NewRequest(http.MethodGet, "/api/observers/obs1/metrics?since="+timestamps[0]+"&until="+timestamps[len(timestamps)-1]+"&resolution=5m", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, request)
	if w.Code != http.StatusOK {
		t.Fatalf("GET observer metrics status %d: %s", w.Code, w.Body.String())
	}
	var response struct {
		Metrics []MetricsSample `json:"metrics"`
		Reboots []string        `json:"reboots"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Metrics) != len(rows) {
		t.Fatalf("got %d samples, want %d", len(response.Metrics), len(rows))
	}
	for i, row := range rows {
		got := response.Metrics[i]
		if got.Timestamp != timestamps[i] || got.IsReboot != row.reboot {
			t.Errorf("sample %d: got timestamp %q, reboot %v; want %q, %v", i, got.Timestamp, got.IsReboot, timestamps[i], row.reboot)
		}
		if row.rate == nil {
			if got.RecvErrorRate != nil {
				t.Errorf("sample %d: rate = %v, want unavailable", i, *got.RecvErrorRate)
			}
		} else if got.RecvErrorRate == nil {
			t.Errorf("sample %d: rate unavailable, want %v", i, *row.rate)
		} else if *got.RecvErrorRate != *row.rate {
			t.Errorf("sample %d: got rate %v, want %v", i, *got.RecvErrorRate, *row.rate)
		}
	}
	if len(response.Reboots) != 1 || response.Reboots[0] != timestamps[4] {
		t.Errorf("reboots = %v, want [%s]", response.Reboots, timestamps[4])
	}
}
