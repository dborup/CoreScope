package main

import (
	"database/sql"
	"testing"
)

// Exercise the real status-message path and its persisted metrics, not just
// extractObserverMeta: observer firmware sends packets_received, while the
// existing database column and server delta calculation use packets_recv.
func TestHandleMessageObserverPacketsReceived1413(t *testing.T) {
	store := newTestStore(t)
	source := MQTTSource{Name: "test"}
	count := func(v int64) sql.NullInt64 { return sql.NullInt64{Int64: v, Valid: true} }
	missing := sql.NullInt64{}
	tests := []struct {
		name    string
		payload string
		recv    sql.NullInt64
		errors  sql.NullInt64
		sent    sql.NullInt64
	}{
		{"firmware", `{"status":"online","stats":{"packets_received":1100,"recv_errors":5,"packets_sent":12}}`, count(1100), count(5), count(12)},
		{"flat-firmware", `{"packets_received":23,"recv_errors":0}`, count(23), count(0), missing},
		{"firmware-only", `{"stats":{"packets_received":42}}`, count(42), missing, missing},
		{"nested-firmware-wins", `{"packets_received":50,"stats":{"packets_received":0,"recv_errors":1}}`, count(0), count(1), missing},
		{"legacy", `{"stats":{"packets_recv":17,"recv_errors":2}}`, count(17), count(2), missing},
		{"legacy-flat", `{"packets_recv":31,"recv_errors":4}`, count(31), count(4), missing},
		{"legacy-zero-wins", `{"packets_recv":99,"stats":{"packets_recv":0,"packets_received":1100,"recv_errors":1}}`, count(0), count(1), missing},
		{"legacy-flat-wins", `{"packets_recv":19,"stats":{"packets_received":1100,"recv_errors":1}}`, count(19), count(1), missing},
		{"legacy-null-masks", `{"packets_recv":99,"stats":{"packets_recv":null,"packets_received":1100,"recv_errors":1}}`, missing, count(1), missing},
		{"legacy-invalid-masks", `{"stats":{"packets_recv":"invalid","packets_received":1100,"recv_errors":1}}`, missing, count(1), missing},
		{"firmware-null-masks", `{"packets_received":99,"stats":{"packets_received":null,"recv_errors":1}}`, missing, count(1), missing},
		{"missing", `{"stats":{"recv_errors":3}}`, missing, count(3), missing},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			id := "obs-" + tt.name
			handleMessage(store, "test", source, &mockMessage{
				topic:   "meshcore/SJC/" + id + "/status",
				payload: []byte(tt.payload),
			}, nil, nil, &Config{})

			var recv, errors, sent sql.NullInt64
			if err := store.db.QueryRow(`SELECT packets_recv, recv_errors, packets_sent FROM observer_metrics WHERE observer_id = ?`, id).Scan(&recv, &errors, &sent); err != nil {
				t.Fatalf("read observer metrics: %v", err)
			}
			if recv != tt.recv || errors != tt.errors || sent != tt.sent {
				t.Errorf("stored (recv, errors, sent) = (%+v, %+v, %+v), want (%+v, %+v, %+v)", recv, errors, sent, tt.recv, tt.errors, tt.sent)
			}
		})
	}
}

func TestRetainedStatusPacketsReceived1413(t *testing.T) {
	store := newTestStore(t)
	source := MQTTSource{Name: "test"}
	const topic = "meshcore/SJC/obs-existing/status"
	handleMessage(store, "test", source, &mockMessage{
		topic: topic, payload: []byte(`{"stats":{"packets_recv":11,"recv_errors":2}}`),
	}, nil, nil, &Config{})
	handleMessage(store, "test", source, retainedStatusMsg(topic,
		`{"stats":{"packets_received":1100,"recv_errors":5}}`), nil, nil, &Config{})

	// Retained snapshots must not create a new sample or overwrite the live
	// sample in its current interval, even when the new payload uses the alias.
	var rows, recv, errors int
	if err := store.db.QueryRow(`SELECT COUNT(*), MAX(packets_recv), MAX(recv_errors) FROM observer_metrics WHERE observer_id = 'obs-existing'`).Scan(&rows, &recv, &errors); err != nil {
		t.Fatal(err)
	}
	if rows != 1 || recv != 11 || errors != 2 {
		t.Errorf("retained status changed metrics: rows = %d, recv = %d, errors = %d; want 1, 11, 2", rows, recv, errors)
	}
}
