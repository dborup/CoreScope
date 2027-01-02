package main

// The pages' reads for telemetry through another owner's Scout, behind the
// probe flags as the rest of the grants:
//   - the routes' access for the node page's telemetry picker: the
//     account's own Scout, one whose owners approved the repeater
//     (granted), or one whose owner it may ask (ask);
//   - others' use of each Scout the account owns, per repeater over the
//     last 24 h, for the account page (the shared mark, hasGatewayShared);
//   - MeshView's airtime through a Scout over the last 24 h and its share
//     of the Scout's own airtime, for the Scout's own page.

import (
	"context"
	"math"
	"strings"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// The routes' access (GatewayRoute.Access): what the telemetry picker may
// do through the route's observer for the account. Ping and Guest status
// never read it.
const (
	gwAccessOwn     = "own"
	gwAccessGranted = "granted"
	gwAccessAsk     = "ask"
)

// scoutTelemetryAccess is the access of account aid to other owners'
// Scouts for target by the shared rule, for the routes call: granted when
// a pick would run (an approved pair, also at a share of 0, where it stands
// still with shared_limit), ask when a pick would ask the Scout's owners,
// "" when the Scout is not offered for telemetry. It reads ownership and
// approval only, never a site admin's list. A Scout the public pages hide
// is never offered. Whether a Scout has a verified owner never shows here:
// ask is judged as if it had one, so the list does not tell which Scouts
// have owners, and a pick of one without answers observer_not_owned. A
// pick the account's open requests would refuse (request_limit) is still
// offered, so the pick says why. Before the grants' migration or the
// telemetry tables no other owner's Scout is offered.
//
// Cost: a call per observer that has a route to target (at most the
// observers that heard it, or a repeater next to it), each one read of the
// rule's inputs by their keys (ScoutRead.Choice) and the identity rule on
// the observer.
func (s *Server) scoutTelemetryAccess(ctx context.Context, aid, target string, now time.Time) func(observer string) (string, error) {
	read := s.scoutRead()
	if !read.Grants || !s.db.hasGatewayTelemetry() {
		return func(string) (string, error) { return "", nil }
	}
	return func(observer string) (string, error) {
		observer = strings.ToUpper(observer)
		hidden, err := s.scoutHidden(ctx, observer)
		if err != nil || hidden {
			return "", err
		}
		c, err := read.Choice(ctx, s.db.conn, aid, observer, target)
		if err != nil {
			return "", err
		}
		c.Now = now.Unix()
		if c.Owns {
			return gwAccessOwn, nil
		}
		if entry, _ := c.Decide(); entry == gateway.EntryRuns {
			return gwAccessGranted, nil
		}
		c.ScoutOwned = true
		if entry, reason := c.Decide(); entry != gateway.EntryRefused || reason == gateway.ReasonRequestLimit {
			return gwAccessAsk, nil
		}
		return "", nil
	}
}

// --- others' use of a Scout -------------------------------------------------

// gwScoutUseWindow is the span of GatewayScoutGrant.Use.
const gwScoutUseWindow = 24 * time.Hour

// GatewayScoutUse is others' use of a Scout for one repeater over the last
// 24 h: the requests MeshView sent through it marked shared (the row's
// account did not own the Scout), their airtime as the Scout reported it
// (ms; a request whose result has not come counts 0), when the last went
// out (Unix s), and the same by kind.
type GatewayScoutUse struct {
	Count     int                   `json:"count"`
	AirtimeMs int64                 `json:"airtimeMs"`
	LastAt    int64                 `json:"lastAt"`
	Kinds     []GatewayScoutUseKind `json:"kinds"`
}

// GatewayScoutUseKind is one kind of them. The log keeps the packet's type,
// not which request a REQ was: request is a REQ (status, sensors, firmware
// or neighbours), clock an ANON_REQ (the clock) and path a PATH.
type GatewayScoutUseKind struct {
	Kind      string `json:"kind"`
	Count     int    `json:"count"`
	AirtimeMs int64  `json:"airtimeMs"`
}

// useKind is a log row's kind by its payload type.
func useKind(payloadType int) string {
	switch payloadType {
	case gateway.PayloadPath:
		return "path"
	case gateway.PayloadAnonReq:
		return "clock"
	}
	return "request"
}

// useKindOrder is the order the kinds are listed in.
var useKindOrder = map[string]int{"request": 0, "clock": 1, "path": 2}

// sqlScoutUse counts the shared telemetry requests through every Scout
// account ?1 owns (an active verified link, by idx_links_account) since
// ?2, by Scout, repeater and payload type: one range of
// idx_gateway_log_observer per Scout, at most the Scout's hourly limit
// times 24 rows of telemetry each, the browser's rows read and left out.
const sqlScoutUse = `SELECT l.observer, l.target, l.payload_type, COUNT(*), COALESCE(SUM(l.airtime_ms), 0), MAX(l.published_at)
	FROM gateway_log l
	WHERE l.observer IN (SELECT upper(a.pubkey) FROM account_node_links a
			WHERE a.account_id = ?1 AND a.status = 'active' AND a.tier = 'verified')
		AND l.published_at >= ?2 AND l.kind = ?3 AND l.shared = 1
	GROUP BY l.observer, l.target, l.payload_type`

// scoutUse reads sqlScoutUse, by Scout (upper case) and repeater (as the
// log keeps it: lower case); none before the shared mark's migration.
func (db *DB) scoutUse(ctx context.Context, aid string, since int64) (map[string]map[string]*GatewayScoutUse, error) {
	out := map[string]map[string]*GatewayScoutUse{}
	if !db.hasGateway() || !db.hasGatewayShared() {
		return out, nil
	}
	rows, err := db.conn.QueryContext(ctx, sqlScoutUse, aid, since, gateway.LogKindTelemetry)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var observer, target string
		var typ, n int
		var ms, last int64
		if err := rows.Scan(&observer, &target, &typ, &n, &ms, &last); err != nil {
			return nil, err
		}
		byTarget := out[observer]
		if byTarget == nil {
			byTarget = map[string]*GatewayScoutUse{}
			out[observer] = byTarget
		}
		u := byTarget[strings.ToLower(target)]
		if u == nil {
			u = &GatewayScoutUse{Kinds: []GatewayScoutUseKind{}}
			byTarget[strings.ToLower(target)] = u
		}
		u.Count += n
		u.AirtimeMs += ms
		if last > u.LastAt {
			u.LastAt = last
		}
		kind := useKind(typ)
		merged := false
		for i := range u.Kinds {
			if u.Kinds[i].Kind == kind {
				u.Kinds[i].Count += n
				u.Kinds[i].AirtimeMs += ms
				merged = true
			}
		}
		if !merged {
			u.Kinds = append(u.Kinds, GatewayScoutUseKind{Kind: kind, Count: n, AirtimeMs: ms})
			for i := len(u.Kinds) - 1; i > 0 && useKindOrder[u.Kinds[i].Kind] < useKindOrder[u.Kinds[i-1].Kind]; i-- {
				u.Kinds[i], u.Kinds[i-1] = u.Kinds[i-1], u.Kinds[i]
			}
		}
	}
	return out, rows.Err()
}

// --- MeshView's airtime through a Scout -------------------------------------

// gwScoutAirtimeWindow is the span of GatewayScoutAirtime.
const gwScoutAirtimeWindow = 24 * time.Hour

// GatewayScoutAirtime is MeshView's transmissions through an observer,
// for its own page: the airtime over the last 24 h as the observer
// reported it for each (ms; every kind: telemetry and the browsers'
// commands), always; and Share, its part of the observer's own transmit
// airtime, when the observer reports that (airtimeShare: at least 30
// minutes of samples after its last restart, the newest at most 15 minutes
// old), else null.
type GatewayScoutAirtime struct {
	DayMs int64              `json:"dayMs"`
	Share *GatewayScoutShare `json:"share"`
}

// GatewayScoutShare is MeshView's part of the observer's own airtime over
// one stretch (From to To, Unix s: its samples after the last restart in
// the 24 h): MeshView's airtime over exactly that stretch against the
// observer's own (both ms), and Pct, the one as a percentage of the other
// (at most 100: the two are estimated apart).
type GatewayScoutShare struct {
	Pct        float64 `json:"pct"`
	From       int64   `json:"from"`
	To         int64   `json:"to"`
	MeshViewMs int64   `json:"meshviewMs"`
	ScoutMs    int64   `json:"scoutMs"`
}

// sqlObserverTxSamples reads an observer's transmit airtime samples since
// ?3 under its key as stored (?1, upper case) and as its MQTT topic may
// spell it (?2, lower case): two ranges of the observer_metrics primary
// key.
const sqlObserverTxSamples = `SELECT timestamp, tx_air_secs FROM observer_metrics
	WHERE observer_id IN (?1, ?2) AND timestamp >= ?3 ORDER BY timestamp`

// sqlMeshViewAirtime sums MeshView's airtime through an observer (?1, upper
// case) published since ?2, and the part published in [?3, ?4]: one range
// of idx_gateway_log_observer.
const sqlMeshViewAirtime = `SELECT COALESCE(SUM(airtime_ms), 0),
		COALESCE(SUM(CASE WHEN published_at BETWEEN ?3 AND ?4 THEN airtime_ms END), 0)
	FROM gateway_log WHERE observer = ?1 AND published_at >= ?2`

// scoutAirtime is GatewayScoutAirtime for the observer key (upper case)
// at now; nil before the gateway's tables.
func (db *DB) scoutAirtime(ctx context.Context, key string, now time.Time) (*GatewayScoutAirtime, error) {
	if !db.hasGateway() {
		return nil, nil
	}
	since := now.Add(-gwScoutAirtimeWindow)
	var pct *float64
	var stretch airtimeStretch
	if db.hasObserverMetrics() {
		pts, err := db.observerTxSamples(ctx, key, since)
		if err != nil {
			return nil, err
		}
		pct, stretch = airtimeShare(pts, now)
	}
	from, to := int64(0), int64(-1) // an empty range without a stretch
	if pct != nil {
		from, to = stretch.From.Unix(), stretch.To.Unix()
	}
	out := &GatewayScoutAirtime{}
	var part int64
	if err := db.conn.QueryRowContext(ctx, sqlMeshViewAirtime, key, since.Unix(), from, to).Scan(&out.DayMs, &part); err != nil {
		return nil, err
	}
	if pct != nil && stretch.TxSecs > 0 {
		scoutMs := int64(stretch.TxSecs) * 1000
		share := math.Min(float64(part)/float64(scoutMs)*100, 100)
		out.Share = &GatewayScoutShare{Pct: math.Round(share*100) / 100, From: from, To: to, MeshViewMs: part, ScoutMs: scoutMs}
	}
	return out, nil
}

// observerTxSamples reads sqlObserverTxSamples as airtimePoints in time
// order; a sample whose time does not parse is left out.
func (db *DB) observerTxSamples(ctx context.Context, key string, since time.Time) ([]airtimePoint, error) {
	rows, err := db.conn.QueryContext(ctx, sqlObserverTxSamples, strings.ToUpper(key), strings.ToLower(key), since.UTC().Format(time.RFC3339))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var pts []airtimePoint
	for rows.Next() {
		var ts string
		var secs *int
		if err := rows.Scan(&ts, &secs); err != nil {
			return nil, err
		}
		at, err := time.Parse(time.RFC3339, ts)
		if err != nil {
			continue
		}
		pts = append(pts, airtimePoint{At: at, Secs: secs})
	}
	return pts, rows.Err()
}
