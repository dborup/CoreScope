package main

import (
	"database/sql"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1196: the ingestor creates observer_metrics, and the server's startup
// schema gate does not require it. A server opened on a database the ingestor
// has not migrated yet must answer /api/observers/metrics/summary with the
// normal empty shape, not a 500 -- and pick the table up once it exists,
// without a restart.
func TestMetricsSummaryMissingObserverMetricsTable(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "nometrics.db")
	rw, err := sql.Open("sqlite", dbPath+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	rw.SetMaxOpenConns(1)
	defer rw.Close()
	for _, q := range []string{
		`CREATE TABLE nodes (public_key TEXT PRIMARY KEY, name TEXT)`,
		`CREATE TABLE observers (id TEXT PRIMARY KEY, name TEXT, iata TEXT)`,
	} {
		if _, err := rw.Exec(q); err != nil {
			t.Fatal(err)
		}
	}

	// Built by hand, not through OpenDB: OpenDB starts its own healer goroutine
	// (the table is missing), which would race the schemaHealerStop write below.
	ro, err := sql.Open("sqlite", "file:"+dbPath+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	db := &DB{conn: ro}
	db.detectSchema()
	srv := &Server{db: db, cfg: &Config{}}

	get := func() (int, string, MetricsSummaryResponse) {
		t.Helper()
		w := httptest.NewRecorder()
		srv.handleMetricsSummary(w, httptest.NewRequest("GET", "/api/observers/metrics/summary?window=24h", nil))
		var resp MetricsSummaryResponse
		_ = json.Unmarshal(w.Body.Bytes(), &resp)
		return w.Code, w.Body.String(), resp
	}

	code, body, resp := get()
	if code != 200 {
		t.Fatalf("table absent: status %d, want 200: %s", code, body)
	}
	if len(resp.Observers) != 0 || resp.DutyCycleWarnPct != defaultDutyCycleWarnPct {
		t.Fatalf("table absent: want the normal empty shape, got %s", body)
	}

	// Same body as a database whose table exists but holds no rows.
	empty := setupTestDB(t)
	defer empty.Close()
	esrv := &Server{db: empty, cfg: &Config{}}
	ew := httptest.NewRecorder()
	esrv.handleMetricsSummary(ew, httptest.NewRequest("GET", "/api/observers/metrics/summary?window=24h", nil))
	if ew.Body.String() != body {
		t.Fatalf("absent-table body %q differs from empty-table body %q", body, ew.Body.String())
	}

	// The ingestor's migration lands after the server's warm probe.
	if _, err := rw.Exec(`CREATE TABLE observer_metrics (
		observer_id TEXT NOT NULL, timestamp TEXT NOT NULL, noise_floor REAL,
		tx_air_secs INTEGER, rx_air_secs INTEGER, recv_errors INTEGER, battery_mv INTEGER,
		packets_sent INTEGER, packets_recv INTEGER, PRIMARY KEY (observer_id, timestamp))`); err != nil {
		t.Fatal(err)
	}
	if _, err := rw.Exec(`INSERT INTO observer_metrics (observer_id, timestamp, noise_floor) VALUES (?, ?, -100)`,
		"obs-late", time.Now().UTC().Add(-5*time.Minute).Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	db.detectSchema()                         // one healSchemaFlags tick
	db.metricsSummary = metricsSummaryCache{} // drop the 30 s cached empty answer
	if code, body, resp = get(); code != 200 || len(resp.Observers) != 1 {
		t.Fatalf("after the table appeared: want 1 observer without a restart, got %d %s", code, body)
	}
}

// The healer must keep probing for the table: with every other flag already
// true it latches observer_metrics and then exits.
func TestHealSchemaFlagsLatchesObserverMetricsTable(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "heal.db")
	rw, err := sql.Open("sqlite", dbPath+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	rw.SetMaxOpenConns(1)
	defer rw.Close()
	if _, err := rw.Exec(`CREATE TABLE nodes (public_key TEXT PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}
	// Built by hand, not through OpenDB: OpenDB starts its own healer goroutine
	// (the table is missing), which would race the schemaHealerStop write below.
	ro, err := sql.Open("sqlite", "file:"+dbPath+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	db := &DB{conn: ro}
	db.detectSchema()
	if db.hasObserverMetrics() {
		t.Fatal("precondition: the table does not exist at server startup")
	}
	if _, err := rw.Exec(`CREATE TABLE observer_metrics (observer_id TEXT, timestamp TEXT)`); err != nil {
		t.Fatal(err)
	}
	for _, f := range []*schemaFlag{&db.isV3Flag, &db.hasResolvedPathFlag, &db.hasObsRawHexFlag, &db.hasScopeNameFlag,
		&db.hasDefaultScopeFlag, &db.hasConfiguredScopeFlag, &db.hasDefaultScopeConfirmedAtFlag,
		&db.hasMultibyteSupColsFlag, &db.hasLastSeenFlag, &db.hasRouteMaskFlag,
		&db.hasClientDeclaredRegionsFlag, &db.hasProposalApprovedByFlag, &db.hasNeighborsTotalFlag, &db.hasObserverRoleFlag,
		&db.hasGatewayFlag, &db.hasGatewayTelemetryFlag, &db.hasGatewayCliFlag, &db.hasGatewayUpdateFlag, &db.hasGatewaySeenFlag,
		&db.hasGatewayGrantsFlag, &db.hasGatewaySharedFlag} {
		f.forceTrue()
	}
	db.schemaHealerStop = make(chan struct{})
	done := make(chan struct{})
	go func() { db.healSchemaFlags(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("healSchemaFlags did not latch observer_metrics within two ticks")
	}
	if !db.hasObserverMetrics() {
		t.Fatal("the healer exited without latching the table flag")
	}
}

// #1196 review: GetObserverMetrics and GetNodeBatteryHistory read the same
// table and must answer their normal empty shape without it, not a 500.
func TestObserverMetricsAndBatteryMissingObserverMetricsTable(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	if _, err := db.conn.Exec(`DROP TABLE observer_metrics`); err != nil {
		t.Fatal(err)
	}
	db.hasObserverMetricsFlag = schemaFlag{}
	if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role) VALUES ('aabbccdd11223344', 'Rep', 'repeater')`); err != nil {
		t.Fatal(err)
	}
	srv := &Server{db: db, cfg: &Config{}}
	router := mux.NewRouter()
	router.HandleFunc("/api/observers/{id}/metrics", srv.handleObserverMetrics).Methods("GET")
	router.HandleFunc("/api/nodes/{pubkey}/battery", srv.handleNodeBattery).Methods("GET")

	t.Run("observer metrics", func(t *testing.T) {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers/obs1/metrics", nil))
		if w.Code != 200 {
			t.Fatalf("status %d, want 200: %s", w.Code, w.Body.String())
		}
		var resp struct {
			Reboots []string        `json:"reboots"`
			Metrics []MetricsSample `json:"metrics"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || resp.Reboots == nil || resp.Metrics == nil ||
			len(resp.Reboots) != 0 || len(resp.Metrics) != 0 {
			t.Fatalf("want empty metrics and reboots arrays, got %s", w.Body.String())
		}
	})
	t.Run("node battery", func(t *testing.T) {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/nodes/aabbccdd11223344/battery", nil))
		if w.Code != 200 {
			t.Fatalf("status %d, want 200: %s", w.Code, w.Body.String())
		}
		var resp struct {
			Status  string        `json:"status"`
			Samples []interface{} `json:"samples"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || resp.Status != "unknown" ||
			resp.Samples == nil || len(resp.Samples) != 0 {
			t.Fatalf("want status unknown and empty samples, got %s", w.Body.String())
		}
	})
}
