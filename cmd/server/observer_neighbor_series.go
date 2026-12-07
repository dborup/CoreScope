package main

import (
	"database/sql"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/mux"
)

// #633 M3: every current visible neighbour's SNR history in one request,
// for the observer page's SNR-trend column (it made one per-link request
// per row before).

// neighborSeriesMaxPoints caps one series at its newest points. Reports
// come at most every 12 h (firmware mqtt.neighbors.interval), so 90 days
// is ~180; the cap only bites on a misbehaving reporter. A var so the
// test can lower it.
var neighborSeriesMaxPoints = 500

// neighborSeriesMaxDays is how far back since may reach.
const neighborSeriesMaxDays = 90

// ObserverNeighborSeries is one neighbour's SNR/heard history, oldest
// first, the same points /api/observers/{id}/neighbors/{pubkey}/metrics
// serves for it.
type ObserverNeighborSeries struct {
	Pubkey string                `json:"pubkey"`
	Points []NeighborMetricPoint `json:"points"`
}

// ObserverNeighborSeriesResp is the bulk response: one series per current,
// visible neighbour of the observer's latest snapshot.
type ObserverNeighborSeriesResp struct {
	Series []ObserverNeighborSeries `json:"series"`
}

// neighborSeriesRow is a snapshot neighbour with its name, for the hidden
// check, and its points.
type neighborSeriesRow struct {
	Pubkey string
	Name   string
	Points []NeighborMetricPoint
}

// GetObserverNeighborSeries returns the history since since of every
// neighbour in observerID's current snapshot (sorted by key, an empty
// Points for one with none), each capped at its newest maxPoints. Two
// queries: the snapshot (at most the ingestor's 256 rows) and one
// primary-key prefix scan of observer_neighbor_metrics.
func (db *DB) GetObserverNeighborSeries(observerID, since string, maxPoints int) ([]neighborSeriesRow, error) {
	rows, err := db.conn.Query(`
		SELECT on2.neighbor_pubkey, n.name
		FROM observer_neighbors on2
		LEFT JOIN nodes n ON n.public_key = on2.neighbor_pubkey
		WHERE on2.observer_id = ?
		ORDER BY on2.neighbor_pubkey`, observerID)
	if err != nil {
		return nil, err
	}
	out := []neighborSeriesRow{}
	at := map[string]int{}
	for rows.Next() {
		var r neighborSeriesRow
		var name sql.NullString
		if err := rows.Scan(&r.Pubkey, &name); err != nil {
			rows.Close()
			return nil, err
		}
		r.Name = name.String
		r.Points = []NeighborMetricPoint{}
		at[r.Pubkey] = len(out)
		out = append(out, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(out) == 0 {
		return out, err
	}

	// Primary-key order (observer_id, neighbor_pubkey, timestamp): one
	// prefix scan, no sort. A series over maxPoints keeps its newest.
	rows, err = db.conn.Query(`
		SELECT neighbor_pubkey, timestamp, snr, heard_secs_ago
		FROM observer_neighbor_metrics
		WHERE observer_id = ? AND timestamp >= ?
		ORDER BY neighbor_pubkey, timestamp`, observerID, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var key string
		var p NeighborMetricPoint
		var snr sql.NullFloat64
		var heard sql.NullInt64
		if err := rows.Scan(&key, &p.Timestamp, &snr, &heard); err != nil {
			return nil, err
		}
		// Only the snapshot's neighbours: a former neighbour's history
		// (no snapshot row) is not served.
		i, ok := at[key]
		if !ok {
			continue
		}
		if snr.Valid {
			v := snr.Float64
			p.SNR = &v
		}
		if heard.Valid {
			v := int(heard.Int64)
			p.HeardSecsAgo = &v
		}
		// Compacted at twice the cap, so memory stays bounded and each
		// row costs amortised O(1).
		pts := append(out[i].Points, p)
		if len(pts) >= 2*maxPoints {
			pts = append(pts[:0], pts[len(pts)-maxPoints:]...)
		}
		out[i].Points = pts
	}
	for i := range out {
		if n := len(out[i].Points); n > maxPoints {
			out[i].Points = out[i].Points[n-maxPoints:]
		}
	}
	return out, rows.Err()
}

// neighborSeriesSince is the request's lower bound as a stored-format
// timestamp: 30 days back by default, never before neighborSeriesMaxDays;
// ok is false for a since that is not RFC3339.
func neighborSeriesSince(raw string, now time.Time) (string, bool) {
	floor := now.AddDate(0, 0, -neighborSeriesMaxDays)
	since := now.AddDate(0, 0, -30)
	if raw != "" {
		t, err := time.Parse(time.RFC3339, raw)
		if err != nil {
			return "", false
		}
		since = t
	}
	if since.Before(floor) {
		since = floor
	}
	return since.UTC().Format(time.RFC3339), true
}

// handleObserverNeighborSeries serves GET /api/observers/{id}/neighbors/
// metrics. A blacklisted observer is a 404 like its other neighbour
// endpoints; a hidden neighbour (#1023, the name-aware test /neighbors
// uses) has no series.
func (s *Server) handleObserverNeighborSeries(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]
	if s.cfg != nil && s.cfg.IsObserverBlacklisted(id) {
		writeError(w, 404, "Observer not found")
		return
	}
	since, ok := neighborSeriesSince(r.URL.Query().Get("since"), time.Now().UTC())
	if !ok {
		writeError(w, 400, "since must be an RFC3339 timestamp")
		return
	}
	rows, err := s.db.GetObserverNeighborSeries(id, since, neighborSeriesMaxPoints)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	hidden := s.hiddenIdentities()
	resp := ObserverNeighborSeriesResp{Series: make([]ObserverNeighborSeries, 0, len(rows))}
	for _, row := range rows {
		if hidden != nil && hidden.hidesIdentity(strings.ToLower(row.Pubkey), row.Name) {
			continue
		}
		resp.Series = append(resp.Series, ObserverNeighborSeries{Pubkey: row.Pubkey, Points: row.Points})
	}
	writeJSON(w, resp)
}
