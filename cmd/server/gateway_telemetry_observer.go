package main

// The Scout's list: the repeaters an
// observer is asked through now whose readings are public, for the
// Telemetry section of its own page.
//
//	GET /api/gateway/telemetry/observer/{key}
//
// Who is listed is the node page's rule (telemetryShownPublicly) from the
// other side, done in bulk: a repeater opted in now through this observer
// (gateway_telemetry_nodes.observer), not hidden by the admin
// (sqlTelemetryAdminHiddenOf), not identityHidden, and allowed through the
// observer at some time: a row waiting on a request to another owner's
// Scout, or declined with no approval before, is not listed
// (gateway.SQLGrantHidesRow). An opted-out repeater
// has no opt-in row, so it is not listed: the Scout no longer asks it,
// though its readings stay public on its own page. Nothing is said
// about the repeaters left out, by name or by number; only the
// observer's own load (lastHour, the requests sent through it in the last
// hour) counts their requests too, since a Scout's airtime is public.
//
// The observer itself is not checked: a blacklisted observer, and one
// whose name has a hidden prefix, list their repeaters like any other. An
// unknown key, and one with nothing to show, answer {"repeaters": []}
// with the settings and its load.
//
// The work is one statement over the opt-in rows (one row per opted-in
// repeater; no index on observer, so a scan of that small table, never of
// the readings: TestGatewayTelemetryObserver_QueryPlan), one count of the
// last hour's requests through the observer (two index ranges on
// (observer, time), at most ObserverPerHour rows each) and one names
// lookup for the rows' keys (hiddenIdentityNames, none at all while no
// hidden-name prefix is configured). No rate limit and no cache:
// every answer, 404 included, is sent no-store, so a hide shows on the next
// request.

import (
	"context"
	"database/sql"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/gateway"
)

// gwScoutListMax bounds the Scout's list: the first this many by
// name. A constant, not a setting.
const gwScoutListMax = 200

// GatewayTelemetryObserverRepeaters is GET
// /api/gateway/telemetry/observer/{key}: the repeaters the observer is
// asked through now whose readings are public, by name, at most
// gwScoutListMax. Repeaters is never null. Schedule is the instance's
// settings, the same on every answer (an unknown key's too). LastHour is
// the telemetry requests sent through the observer in the last hour, as
// the runner's budget counts them against ObserverPerHour: all of them,
// the repeaters the list leaves out included, since a Scout's airtime is
// public. Airtime is MeshView's transmissions through the observer over
// the last 24 h and their share of its own airtime (GatewayScoutAirtime),
// null before the gateway's tables.
type GatewayTelemetryObserverRepeaters struct {
	Repeaters []GatewayTelemetryObserverRepeater `json:"repeaters"`
	Schedule  GatewayTelemetrySchedule           `json:"schedule"`
	LastHour  int                                `json:"lastHour"`
	Airtime   *GatewayScoutAirtime               `json:"airtime"`
}

// GatewayTelemetryObserverRepeater is one of them: its key (lower-case hex,
// as the opt-in row keeps it), its name ("" when the node list has none)
// and when its last answer to a request sent through this observer came
// (Unix seconds; null before the first, also after the owner moved it here
// from another observer or turned telemetry off and on again).
type GatewayTelemetryObserverRepeater struct {
	Pubkey   string `json:"pubkey"`
	Name     string `json:"name"`
	LastOkAt *int64 `json:"lastOkAt"`
	// Hops is the repeaters in between (a chain), in
	// order from the observer; an empty list, never null, when the
	// repeater is asked directly.
	Hops []GatewayTelemetryHop `json:"hops"`
	// IntervalMinutes is how often it is asked now, the back-off
	// interval while BackedOff, as on its node page.
	IntervalMinutes int  `json:"intervalMinutes"`
	BackedOff       bool `json:"backedOff"`
	// LastTryAt is when MeshView last asked it and NextAt when its next
	// turn is due (an estimate, as on its node page); both null before
	// the first turn.
	LastTryAt *int64 `json:"lastTryAt"`
	NextAt    *int64 `json:"nextAt"`
}

// scoutRow is a row of the observer page's list as read, with the chain as
// stored ("" for none) and what its back-off is counted from.
type scoutRow struct {
	GatewayTelemetryObserverRepeater
	account  string
	hop      string
	awaiting int
	misses   int
	lastTry  *int64
	access   gateway.ScoutAccess // the shared rule's, Closed left out
}

// sqlGatewayTelemetryObserverRepeaters reads the repeaters opted in through
// one observer (?1, its key as stored: 64 hex in upper case), without the
// ones the admin hid, by name. lastOkAt is the opt-in row's last_ok_at, the
// time of the last answer stored, so the readings are not read; but only
// when that answer's request went through this observer (last_ok_observer,
// stored as the row's observer is), so a time on the list means the
// repeater heard this observer, directly or through a hop.
//
// Each row carries the shared rule's inputs (gateway.ScoutRead.SQLCols,
// keyed lookups per row), for whether the runner asks it. Once the grants
// are migrated (hasGatewayGrants) the public filter of the Scouts' grants
// (gateway.SQLGrantHidesRow) leaves out a row never allowed through its
// Scout.
func sqlGatewayTelemetryObserverRepeaters(read gateway.ScoutRead) string {
	q := `SELECT t.pubkey, COALESCE(n.name, ''),
		CASE WHEN t.last_ok_observer = t.observer THEN t.last_ok_at END, t.hop,
		t.awaiting, t.misses, t.last_try_at, t.account_id,
		` + read.SQLCols("t.account_id", "t.observer", "t.pubkey") + `
	FROM gateway_telemetry_nodes t
	LEFT JOIN nodes n ON n.public_key = t.pubkey
	WHERE t.observer = ?1 AND NOT ` + sqlTelemetryAdminHiddenOf("t.pubkey")
	if read.Grants {
		q += ` AND NOT ` + gateway.SQLGrantHidesRow("t")
	}
	return q + `
	ORDER BY COALESCE(n.name, '') COLLATE NOCASE, t.pubkey`
}

// handleGatewayTelemetryObserver serves GET
// /api/gateway/telemetry/observer/{key}.
func (s *Server) handleGatewayTelemetryObserver(w http.ResponseWriter, r *http.Request) {
	noStore(w) // on every answer, 404 included
	if !s.gatewayTelemetrySvc().enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	// The key in any case: the observer page asks with its own id, which
	// keeps its MQTT topic's case; the opt-in row keeps it in upper case.
	key := gateway.NormalizeKey(mux.Vars(r)["key"])
	if key == "" {
		writeError(w, http.StatusBadRequest, "invalid observer key")
		return
	}
	list, err := s.telemetryScoutList(r.Context(), key)
	if err != nil {
		log.Printf("[gateway] reading an observer's telemetry repeaters failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the telemetry")
		return
	}
	writeJSON(w, list)
}

// telemetryScoutList is the Scout's list for an observer key as stored
// (upper case): the opt-in rows through it the admin did not hide, without
// the identities the node list hides, the first gwScoutListMax by name.
func (s *Server) telemetryScoutList(ctx context.Context, key string) (GatewayTelemetryObserverRepeaters, error) {
	svc := s.gatewayTelemetrySvc()
	out := GatewayTelemetryObserverRepeaters{Repeaters: []GatewayTelemetryObserverRepeater{}, Schedule: svc.schedule()}
	var err error
	now := svc.gw.now()
	if out.LastHour, err = s.db.GatewayTelemetrySpend(ctx, key, now.Add(-time.Hour).Unix()); err != nil {
		return out, err
	}
	if out.Airtime, err = s.db.scoutAirtime(ctx, key, now); err != nil {
		return out, err
	}
	rows, err := s.db.GatewayTelemetryObserverRepeaters(ctx, key, s.scoutRead())
	if err != nil || len(rows) == 0 {
		return out, err
	}
	keys := make([]string, len(rows))
	for i, r := range rows {
		keys[i] = r.Pubkey
	}
	names, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return out, err
	}
	named := map[string]GatewayTelemetryHop{} // by prefix: a few at most
	closed := map[string]bool{}               // by account: a few at most
	for _, r := range rows {
		if identityHidden(s.cfg, r.Pubkey, names[strings.ToLower(r.Pubkey)]...) {
			continue
		}
		st := GatewayTelemetryNodeState{Awaiting: r.awaiting, Misses: r.misses, LastTryAt: r.lastTry}
		r.IntervalMinutes, r.BackedOff = svc.every(st)
		r.LastTryAt = r.lastTry
		c, ok := closed[r.account]
		if !ok {
			if c, err = s.gatewayClosedTo(ctx, svc.gw, r.account); err != nil {
				return out, err
			}
			closed[r.account] = c
		}
		// The runner asks it by the shared rule (as telemetryPaused): else
		// no next turn, as for a stop, and a share of 0 alike.
		if runs, _ := r.access.Runs(); runs && !c {
			next, _ := svc.nextTurn(st)
			r.NextAt = positiveInt64Ptr(next)
		}
		r.Hops = []GatewayTelemetryHop{}
		if r.hop != "" {
			for _, p := range storedHops(r.hop) {
				h, ok := named[p]
				if !ok {
					n, err := s.db.telemetryHop(ctx, p)
					if err != nil {
						return out, err
					}
					h = *n
					s.hideHop(&h)
					named[p] = h
				}
				r.Hops = append(r.Hops, h)
			}
		}
		out.Repeaters = append(out.Repeaters, r.GatewayTelemetryObserverRepeater)
		if len(out.Repeaters) == gwScoutListMax {
			break
		}
	}
	return out, nil
}

// GatewayTelemetrySpend counts the telemetry requests sent through the
// observer key (as stored: upper case) since a time, as the ingestor's
// budget counts them (gateway.SQLTelemetrySpendByObserver); 0 before the
// tables.
func (db *DB) GatewayTelemetrySpend(ctx context.Context, key string, since int64) (int, error) {
	if !db.hasGateway() || !db.hasGatewayTelemetry() {
		return 0, nil
	}
	var n int
	err := db.conn.QueryRowContext(ctx, gateway.SQLTelemetrySpendByObserver, key, since, gateway.LogKindTelemetry, key, since).Scan(&n)
	return n, err
}

// GatewayTelemetryObserverRepeaters reads the repeaters opted in through
// the observer key (as stored: upper case) that the admin did not hide, by
// name; none before the ingestor's migration. The rows are the opt-ins
// through one observer, so they are as many as the repeaters it is asked
// for.
func (db *DB) GatewayTelemetryObserverRepeaters(ctx context.Context, key string, read gateway.ScoutRead) ([]scoutRow, error) {
	if !db.hasGatewayTelemetry() {
		return nil, nil
	}
	rows, err := db.conn.QueryContext(ctx, sqlGatewayTelemetryObserverRepeaters(read), key)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []scoutRow
	for rows.Next() {
		var r scoutRow
		var lastOK, lastTry sql.NullInt64
		var hop sql.NullString
		var owns, scoutOwned bool
		var grant string
		var stored int
		if err := rows.Scan(&r.Pubkey, &r.Name, &lastOK, &hop, &r.awaiting, &r.misses, &lastTry, &r.account,
			&owns, &scoutOwned, &grant, &stored); err != nil {
			return nil, err
		}
		r.access = read.Finish(owns, scoutOwned, grant, stored)
		r.LastOkAt, r.hop, r.lastTry = nullInt64Ptr(lastOK), hop.String, nullInt64Ptr(lastTry)
		out = append(out, r)
	}
	return out, rows.Err()
}
