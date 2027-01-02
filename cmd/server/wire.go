package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

const (
	wireDay           = 24 * time.Hour
	wireWeek          = 7 * wireDay
	wireRoleWait      = 30 * time.Minute
	wireSnapshotTTL   = time.Minute
	wireCandidateCap  = 20000 // internal safety bound; an overflow is an error, not partial news
	wirePublicCap     = 500
	wireGroupMinimum  = 6
	wireGroupInterval = 15 * time.Minute
)

// WireEvent carries facts only. A group has Count and no node fields. A
// BACK with an unknown previous last-seen omits AwayDays. A LIFTED event
// has Links (distinct unusually long links of the opening) and Since (its
// first hour), and no node or kommune fields.
type WireEvent struct {
	ID        string     `json:"id"`
	Kind      string     `json:"kind"`
	At        time.Time  `json:"at"`
	Big       bool       `json:"big"`
	Count     int        `json:"count,omitempty"`
	Kommune   string     `json:"kommune,omitempty"`
	PublicKey string     `json:"publicKey,omitempty"`
	Name      string     `json:"name,omitempty"`
	Role      string     `json:"role,omitempty"`
	AwayDays  *int       `json:"awayDays,omitempty"`
	Links     int        `json:"links,omitempty"`
	Since     *time.Time `json:"since,omitempty"`
}

type WireResponse struct {
	Enabled   bool      `json:"enabled"`
	Dagi      bool      `json:"dagi"`
	Window    string    `json:"window"`
	AsOf      time.Time `json:"asOf"`
	Truncated bool      `json:"truncated"`
	// LiftedPending: the Propagation history walk still runs, so LIFTED
	// lines cannot be judged yet. Only on views that can hold them.
	LiftedPending bool        `json:"liftedPending,omitempty"`
	Events        []WireEvent `json:"events"`
}

type wireQuery struct {
	window, kommune string
	lookback        time.Duration
	new, back, role bool
	lifted          bool
	big             bool
}

func parseWireQuery(q url.Values, idx *dagiIndex, enabled bool) (wireQuery, error) {
	p := wireQuery{window: "24h", lookback: wireDay, new: true, back: true, role: true, lifted: true}
	for key, values := range q {
		if len(values) != 1 || values[0] == "" {
			return p, errors.New("Wire filters must each have one value")
		}
		value := values[0]
		switch key {
		case "window":
			switch value {
			case "24h":
			case "7d":
				p.window, p.lookback = value, wireWeek
			default:
				return p, errors.New("window must be 24h or 7d")
			}
		case "kommune":
			if len(value) != 4 || strings.Trim(value, "0123456789") != "" {
				return p, errors.New("kommune must be a four-digit code")
			}
			if !enabled {
				continue
			}
			if idx == nil {
				return p, errors.New("kommune must be a known code and DAGI must be enabled")
			}
			if _, ok := idx.layers[DagiKommune].filterKey(value); !ok {
				return p, errors.New("unknown kommune")
			}
			p.kommune = value
		case "kinds":
			if len(value) > len("new,back,role,lifted") {
				return p, errors.New("kinds must be a comma-separated selection of new, back, role, lifted")
			}
			p.new, p.back, p.role, p.lifted = false, false, false, false
			for _, kind := range strings.Split(value, ",") {
				switch kind {
				case "new":
					p.new = true
				case "back":
					p.back = true
				case "role":
					p.role = true
				case "lifted":
					p.lifted = true
				default:
					return p, errors.New("kinds must be new, back, role or lifted")
				}
			}
		case "big":
			if value != "1" && value != "0" {
				return p, errors.New("big must be 0 or 1")
			}
			p.big = value == "1"
		default:
			return p, errors.New("unknown Wire filter")
		}
	}
	return p, nil
}

type wireFact struct {
	key, kind, kommune string
	at                 time.Time
	role               string
	changeID           int64
	awayDays           *int
	since              time.Time // LIFTED: the opening's first hour
	links              int       // LIFTED: distinct visible long links
}

// Cached evidence contains no names or visibility decisions, except the
// LIFTED link counts, which leave hidden nodes out when built (at most
// wireSnapshotTTL old). Cache errors
// for the same interval so a failing DB cannot trigger one build per reader.
type wireCache struct {
	mu    sync.Mutex
	at    time.Time
	snap  wireSnapshot
	err   error
	group singleflight.Group
}

// wireSnapshot is one build: the facts, and whether LIFTED was still
// waiting for the Propagation history walk when it was built.
type wireSnapshot struct {
	facts         []wireFact
	liftedPending bool
}

func (c *wireCache) get(ctx context.Context, now time.Time, build func(context.Context, time.Time) (wireSnapshot, error)) (wireSnapshot, error) {
	read := func() (wireSnapshot, error, bool) {
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.snap, c.err, !c.at.IsZero() && now.Sub(c.at) < wireSnapshotTTL
	}
	if snap, err, fresh := read(); fresh {
		return snap, err
	}
	result := c.group.DoChan("wire", func() (any, error) {
		if snap, err, fresh := read(); fresh {
			return snap, err
		}
		// One cancelled reader must not abandon the other readers' build.
		buildCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		snap, err := buildRecovered(buildCtx, now, build)
		c.mu.Lock()
		c.snap, c.err, c.at = snap, err, now
		c.mu.Unlock()
		return snap, err
	})
	select {
	case <-ctx.Done():
		return wireSnapshot{}, ctx.Err()
	case res := <-result:
		return res.Val.(wireSnapshot), res.Err
	}
}

// buildRecovered runs build and turns a panic in it into an error. The
// build runs in singleflight's DoChan, which raises a panic again in a
// goroutine of its own, where no request's recovery can catch it: it would
// end the process (#2120). As an error it is answered and cached like a
// failed read.
func buildRecovered(ctx context.Context, now time.Time, build func(context.Context, time.Time) (wireSnapshot, error)) (snap wireSnapshot, err error) {
	defer func() {
		if r := recover(); r != nil {
			log.Printf("[wire] build panicked: %v\n%s", r, debug.Stack())
			snap, err = wireSnapshot{}, fmt.Errorf("wire build panicked: %v", r)
		}
	}()
	return build(ctx, now)
}

// The wider date prefilter keeps SQLite and RFC3339 timestamps (including
// fractions and offsets) comparable at the final, parsed time boundary.
var wireNewSQL = `SELECT n.public_key, n.first_seen, n.lat, n.lon
	FROM nodes n WHERE n.first_seen >= ? AND n.role IN ('repeater','room','sensor')
	AND COALESCE(n.foreign_advert,0)=0 AND ` + inactiveNodeLastSeenSQL("n") + ` IS NULL LIMIT ?`

const wireChangesSQL = `SELECT c.public_key, c.change_type, c.detected_at, c.old_value, c.new_value, n.lat, n.lon, c.id
	FROM node_changes c JOIN nodes n ON n.public_key=c.public_key
	WHERE c.detected_at >= ? AND c.change_type IN ('resurrected','role')
	AND n.role IN ('repeater','room','sensor') AND COALESCE(n.foreign_advert,0)=0
	AND (c.change_type='resurrected' OR (c.detected_at >= ? AND c.new_value=n.role
	  AND c.old_value IN ('repeater','room','sensor') AND c.old_value<>c.new_value
	  AND NOT EXISTS (SELECT 1 FROM node_changes newer WHERE newer.public_key=c.public_key
	    AND newer.id>c.id AND newer.change_type='role')))
	ORDER BY c.detected_at, c.id LIMIT ?`

func (s *Server) buildWire(ctx context.Context, now time.Time, idx *dagiIndex) (wireSnapshot, error) {
	tx, err := s.db.conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return wireSnapshot{}, err
	}
	defer tx.Rollback()
	lower := now.Add(-wireWeek)
	date := func(t time.Time) string { return t.Add(-wireDay).Format(time.DateOnly) }
	rows, err := tx.QueryContext(ctx, wireNewSQL, date(lower), wireCandidateCap+1)
	if err != nil {
		return wireSnapshot{}, err
	}
	facts, err := readWireFacts(rows, lower, now, idx, false, nil)
	if err != nil {
		return wireSnapshot{}, err
	}
	// BACK consults a preceding day to avoid re-admitting immediate repeats
	// at the seven-day snapshot boundary.
	rows, err = tx.QueryContext(ctx, wireChangesSQL, date(lower.Add(-wireDay)), date(lower), wireCandidateCap+1)
	if err != nil {
		return wireSnapshot{}, err
	}
	facts, err = readWireFacts(rows, lower, now, idx, true, facts)
	if err != nil {
		return wireSnapshot{}, err
	}
	if err := tx.Commit(); err != nil {
		return wireSnapshot{}, err
	}
	lifted, pending := s.store.wireLifted(now)
	facts = append(facts, lifted...)
	sort.SliceStable(facts, func(i, j int) bool { return facts[i].at.Before(facts[j].at) })
	return wireSnapshot{facts: facts, liftedPending: pending}, nil
}

func readWireFacts(rows *sql.Rows, lower, now time.Time, idx *dagiIndex, changes bool, facts []wireFact) ([]wireFact, error) {
	defer rows.Close()
	returned := 0
	for rows.Next() {
		returned++
		if returned > wireCandidateCap {
			return nil, errors.New("Wire evidence limit exceeded")
		}
		var fact wireFact
		var stamp string
		var latitude, longitude sql.NullFloat64
		var old, next sql.NullString
		fact.kind = "new"
		var err error
		if changes {
			err = rows.Scan(&fact.key, &fact.kind, &stamp, &old, &next, &latitude, &longitude, &fact.changeID)
		} else {
			err = rows.Scan(&fact.key, &stamp, &latitude, &longitude)
		}
		if err != nil {
			return nil, err
		}
		fact.at = parseNodeTimestamp(stamp).UTC()
		since := lower
		if fact.kind == "resurrected" {
			fact.kind = "back"
			since = since.Add(-wireDay)
			past := parseNodeTimestamp(old.String)
			if !past.IsZero() && !past.After(fact.at) {
				days := int(fact.at.Sub(past) / wireDay)
				fact.awayDays = &days
			}
		}
		if fact.at.Before(since) || fact.at.After(now) || !wireValidKey(fact.key) {
			continue
		}
		fact.role = next.String
		if idx != nil && latitude.Valid && longitude.Valid {
			if area := idx.Lookup(latitude.Float64, longitude.Float64).Kommune; area != nil {
				fact.kommune = area.Code
			}
		}
		facts = append(facts, fact)
		if len(facts) > wireCandidateCap {
			return nil, errors.New("Wire evidence limit exceeded")
		}
	}
	return facts, rows.Err()
}

func wireValidKey(key string) bool {
	if len(key) != 64 {
		return false
	}
	var decoded [32]byte
	_, err := hex.Decode(decoded[:], []byte(key))
	return err == nil
}

type wireIdentity struct {
	name, role   string
	latestRoleID int64
	archived     bool
}

func (s *Server) wireIdentities(ctx context.Context, facts []wireFact) (map[string]wireIdentity, error) {
	identities := make(map[string]wireIdentity)
	if len(facts) == 0 {
		return identities, nil
	}
	keys := make([]string, 0, len(facts))
	var roleKeys []string
	seen := make(map[string]bool, len(facts))
	for _, fact := range facts {
		if fact.kind == "lifted" {
			continue // about the network, not a node
		}
		if fact.kind == "role" {
			roleKeys = append(roleKeys, fact.key) // at most one latest role fact per key
		}
		if !seen[fact.key] {
			seen[fact.key] = true
			keys = append(keys, fact.key)
		}
	}
	arg, err := json.Marshal(keys)
	if err != nil {
		return nil, err
	}
	tx, err := s.db.conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT n.public_key, COALESCE(n.name,''), n.role, `+inactiveNodeLastSeenSQL("n")+` IS NOT NULL
		FROM json_each(?) j JOIN nodes n ON n.public_key=j.value
		WHERE n.role IN ('repeater','room','sensor') AND COALESCE(n.foreign_advert,0)=0`, string(arg))
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var key string
		var identity wireIdentity
		if err := rows.Scan(&key, &identity.name, &identity.role, &identity.archived); err != nil {
			rows.Close()
			return nil, err
		}
		if !identityHidden(s.cfg, key, identity.name) {
			identities[strings.ToLower(key)] = identity
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if prefixes := s.cfg.EnforcedHiddenNamePrefixes(); len(prefixes) > 0 {
		for i, key := range keys {
			keys[i] = strings.ToLower(key)
		}
		arg, err := json.Marshal(keys)
		if err != nil {
			return nil, err
		}
		args := make([]any, 0, 1+len(prefixes))
		args = append(args, string(arg))
		for _, prefix := range prefixes {
			args = append(args, prefix)
		}
		rows, err := tx.QueryContext(ctx, hiddenNamesSQL(len(prefixes), true), args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var key, name, inactiveName string
			if err := rows.Scan(&key, &name, &inactiveName); err != nil {
				rows.Close()
				return nil, err
			}
			if identityHidden(s.cfg, key, name, inactiveName) {
				delete(identities, strings.ToLower(key))
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	if len(roleKeys) > 0 {
		arg, err := json.Marshal(roleKeys)
		if err != nil {
			return nil, err
		}
		// A newer audit entry invalidates the cached role fact immediately,
		// even when the new upsert has not changed the node row yet.
		rows, err := tx.QueryContext(ctx, `SELECT j.value, COALESCE((SELECT MAX(c.id)
			FROM node_changes c WHERE c.public_key=j.value AND c.change_type='role'), 0)
			FROM json_each(?) j`, string(arg))
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var key string
			var id int64
			if err := rows.Scan(&key, &id); err != nil {
				rows.Close()
				return nil, err
			}
			key = strings.ToLower(key)
			if v, ok := identities[key]; ok {
				v.latestRoleID = id
				identities[key] = v
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return identities, tx.Commit()
}

func wireID(kind, subject string, at time.Time) string {
	digest := sha256.Sum256([]byte(kind + "|" + subject + "|" + strconv.FormatInt(at.UnixNano(), 10)))
	return hex.EncodeToString(digest[:16])
}

func wireEvents(facts []wireFact, identities map[string]wireIdentity, q wireQuery, now time.Time) []WireEvent {
	out := make([]WireEvent, 0)
	lastBack := make(map[string]time.Time)
	cutoff := now.Add(-q.lookback)
	for _, f := range facts {
		if f.kind == "lifted" {
			// The whole network: left out of a kommune view. Always big.
			if q.lifted && q.kommune == "" && !f.at.Before(cutoff) && !f.at.After(now) {
				since := f.since
				out = append(out, WireEvent{ID: wireID(f.kind, "", since), Kind: f.kind, At: f.at, Big: true, Links: f.links, Since: &since})
			}
			continue
		}
		identity, ok := identities[strings.ToLower(f.key)]
		if !ok || f.at.After(now) || (q.kommune != "" && f.kommune != q.kommune) {
			continue
		}
		big := false
		switch f.kind {
		case "new":
			if !q.new || identity.archived {
				continue
			}
		case "back":
			if !q.back {
				continue
			}
			previous := lastBack[f.key]
			lastBack[f.key] = f.at
			// The first return starts the episode. Later rows extend it;
			// they must not turn into news when the window moves forward.
			if f.at.Before(previous.Add(wireDay)) {
				continue
			}
			big = f.awayDays != nil && *f.awayDays >= 30
		case "role":
			if !q.role || f.at.After(now.Add(-wireRoleWait)) || identity.role != f.role || identity.latestRoleID != f.changeID {
				continue
			}
		}
		if f.at.Before(cutoff) || (q.big && !big) {
			continue
		}
		out = append(out, WireEvent{ID: wireID(f.kind, f.key, f.at), Kind: f.kind, At: f.at, Big: big,
			Kommune: f.kommune, PublicKey: f.key, Name: identity.name, Role: identity.role, AwayDays: f.awayDays})
	}
	return groupWireEvents(out, cutoff)
}

func groupWireEvents(events []WireEvent, cutoff time.Time) []WireEvent {
	type bucket struct {
		kind, kommune string
		quarter       time.Time
	}
	type summary struct {
		count int
		big   bool
	}
	bucketOf := func(e WireEvent) bucket { return bucket{e.Kind, e.Kommune, e.At.Truncate(wireGroupInterval)} }
	groups := make(map[bucket]summary)
	for _, e := range events {
		b := bucketOf(e)
		group := groups[b]
		group.count++
		group.big = group.big || e.Big
		groups[b] = group
	}
	out := events[:0]
	for _, e := range events {
		b := bucketOf(e)
		group := groups[b]
		if group.count < 0 {
			continue
		}
		if group.count < wireGroupMinimum {
			out = append(out, e)
			continue
		}
		at := b.quarter
		if at.Before(cutoff) {
			at = e.At // first visible event in a partial quarter at the window boundary
		}
		out = append(out, WireEvent{ID: wireID("group/"+b.kind, b.kommune, b.quarter), Kind: b.kind,
			Kommune: b.kommune, At: at, Count: group.count, Big: group.big})
		groups[b] = summary{count: -1} // marker: the group's only row already emitted
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if !a.At.Equal(b.At) {
			return a.At.Before(b.At)
		}
		if a.PublicKey != b.PublicKey {
			return a.PublicKey < b.PublicKey
		}
		return a.ID < b.ID
	})
	return out
}

func (s *Server) handleWire(w http.ResponseWriter, r *http.Request) {
	s.serveWire(w, r, time.Now().UTC())
}

func (s *Server) serveWire(w http.ResponseWriter, r *http.Request, now time.Time) {
	w.Header().Set("Cache-Control", "no-store")
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid Wire query")
		return
	}
	var idx *dagiIndex
	if s.cfg.WireEnabled {
		idx = s.dagiIndex()
	}
	p, err := parseWireQuery(q, idx, s.cfg.WireEnabled)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	response := WireResponse{Enabled: s.cfg.WireEnabled, Dagi: idx != nil, Window: p.window, AsOf: now, Events: []WireEvent{}}
	if response.Enabled {
		snap, err := s.wire.get(r.Context(), now, func(ctx context.Context, now time.Time) (wireSnapshot, error) {
			return s.buildWire(ctx, now, idx)
		})
		facts := snap.facts
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Wire history could not be read")
			return
		}
		identities, err := s.wireIdentities(r.Context(), facts)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Wire visibility could not be checked")
			return
		}
		response.Events = wireEvents(facts, identities, p, now)
		response.LiftedPending = snap.liftedPending && p.lifted && p.kommune == ""
		if len(response.Events) > wirePublicCap {
			response.Truncated = true
			response.Events = response.Events[len(response.Events)-wirePublicCap:]
		}
	}
	writeJSON(w, response)
}
