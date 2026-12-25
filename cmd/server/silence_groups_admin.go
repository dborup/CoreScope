package main

// #1389 M1 — the hidden trial log of likely power cuts, the server's side.
//
// The ingestor runs the detector and writes the log (cmd/ingestor/
// silence_trial.go, silence_trial_store.go). This file only:
//   - serves it to an admin: GET /api/admin/silence-groups[?limit=N], the
//     detector's last status and settings and the newest entries with
//     their silent members and the sensors still heard nearby. Each node's
//     postnummer and kommune come from its logged position through this
//     server's DAGI index (the Areas cards' rule); an entry's area is the
//     one most of its silent members are in;
//   - serves with each entry its explanation (#1389 M2): the reasons that
//     explain it away, which the ingestor found when it logged it
//     (cmd/ingestor/silence_explain.go). An explained entry is still
//     served and can be scored;
//   - queues an admin's verdict on an entry for the ingestor:
//     POST /api/admin/silence-groups/{id}/verdict {"verdict": "real-cut" |
//     "false-alarm" | ""} answers 202 {requestId}. The server never writes
//     the database (#1283).
//
// Hidden (owner decision, #1389): nothing about the trial may reach a
// public page, a public API answer or the client config, not even that it
// exists. So, to anyone without the admin key, every path under the prefix
// answers exactly like a path that does not exist (the API fallback's 404),
// whether the trial is on or off; the route has no method matcher, so the
// API spec and the fallback's Allow header never list it; and the public
// perf stats count it under the unknown-path key. Power classes are never
// part of it, and it stays separate from #1037.
//
// Cost: one bounded read of at most limit entries and their nodes (an
// indexed range and a primary-key range), and one DAGI point lookup per
// logged node, for an admin request only.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

const (
	silenceGroupsPath = "/api/admin/silence-groups"
	// silenceGroupsRouteName marks the route for perfMiddleware, which
	// counts it as an unknown path.
	silenceGroupsRouteName = "silence-groups-admin"
	silenceGroupsDefault   = 200
	silenceGroupsMax       = 1000
)

var silenceVerdictPath = regexp.MustCompile(`^` + silenceGroupsPath + `/([0-9]{1,18})/verdict$`)

// SilenceGroupsResponse is GET /api/admin/silence-groups (admin only).
type SilenceGroupsResponse struct {
	GeneratedAt string `json:"generatedAt"`
	// Enabled is this server's silenceGroups.enabled. The status fields are
	// the ingestor's last tick; all zero when it never ran.
	Enabled     bool                   `json:"enabled"`
	StartedAt   string                 `json:"startedAt,omitempty"` // the detector's start (its warm-up)
	StatusAt    string                 `json:"statusAt,omitempty"`  // its last status write
	WarmingUp   bool                   `json:"warmingUp"`
	Sensors     int                    `json:"sensors"` // repeaters watched
	Overdue     int                    `json:"overdue"`
	NetworkWide bool                   `json:"networkWide"` // national guard tripped
	Settings    *silencetrial.Settings `json:"settings,omitempty"`
	Groups      []SilenceGroup         `json:"groups"` // newest first
}

// SilenceGroup is one entry of the trial log.
type SilenceGroup struct {
	ID              string               `json:"id"`
	Kind            string               `json:"kind"`  // group | network-wide
	State           string               `json:"state"` // open | ended
	OpenedAt        string               `json:"openedAt"`
	Since           string               `json:"since"` // earliest member's last heard
	EndedAt         string               `json:"endedAt,omitempty"`
	EndReason       string               `json:"endReason,omitempty"` // heard-again | cleared | timeout | restart
	Postnummer      *SilenceGroupArea    `json:"postnummer,omitempty"`
	Kommune         *SilenceGroupArea    `json:"kommune,omitempty"`
	Repeaters       int                  `json:"repeaters"`
	Sites           int                  `json:"sites"`
	StillHeard      int                  `json:"stillHeard"` // sensors within radiusKm not overdue
	SpreadSec       int                  `json:"spreadSec"`  // last-heard spread inside the group
	Verdict         string               `json:"verdict"`    // "" (not scored) | real-cut | false-alarm
	VerdictAt       string               `json:"verdictAt,omitempty"`
	Members         []SilenceGroupMember `json:"members"`
	StillHeardNodes []SilenceGroupMember `json:"stillHeardNodes"`
	// Explained (M2): a reason explains the entry away. It is still served
	// and can be scored like any other.
	Explained bool `json:"explained"`
	// Explanation (M2) is what the ingestor found when it logged the entry;
	// absent when it was logged before M2 or its observers could not be
	// read (not checked).
	Explanation *SilenceGroupExplanation `json:"explanation,omitempty"`
}

// SilenceGroupExplanation is silencetrial.Explanation as served (#1389 M2).
type SilenceGroupExplanation struct {
	// Reasons explain the entry away: observer-quiet | one-packet |
	// thin-coverage | network-wide; [] when none does.
	Reasons []string `json:"reasons"`
	// QuietObservers heard members and went quiet with them.
	QuietObservers []SilenceGroupQuietObserver `json:"quietObservers"`
	// QuietOnlyMembers is how many members only quiet observers heard.
	QuietOnlyMembers int `json:"quietOnlyMembers"`
	// CannotTell: the group stands only on those members, and one of their
	// observers is near it (or of unknown position), so it may be down in
	// the same cut; the entry stays a candidate.
	CannotTell bool `json:"cannotTell"`
	// NearbyObservers delivered within observerLookbackHours before the
	// silence, within observerKm of a member.
	NearbyObservers int `json:"nearbyObservers"`
}

// SilenceGroupQuietObserver is one observer that went quiet with members.
type SilenceGroupQuietObserver struct {
	Observer     string `json:"observer"`
	LastPacketAt string `json:"lastPacketAt"`
	Near         bool   `json:"near"` // within observerKm of a member, or of unknown position
	OnlyMembers  int    `json:"onlyMembers"`
}

// SilenceGroupArea is a DAGI area.
type SilenceGroupArea struct {
	Code string `json:"code"`
	Name string `json:"name"`
}

// SilenceGroupMember is one node of an entry.
type SilenceGroupMember struct {
	PubKey       string            `json:"pubkey"`
	Name         string            `json:"name"`
	LastHeard    string            `json:"lastHeard"`
	NormalGapSec int               `json:"normalGapSec"`
	Postnummer   *SilenceGroupArea `json:"postnummer,omitempty"`
	Kommune      *SilenceGroupArea `json:"kommune,omitempty"`
	// HeardBy is, for a silent member, the observers that last heard it,
	// newest first (review F4: for M2 to tell an observer outage from a
	// cut). Absent when none is known, and for the nodes still heard.
	HeardBy []SilenceGroupObserver `json:"heardBy,omitempty"`
}

// SilenceGroupObserver is one observer that heard a member, and when.
type SilenceGroupObserver struct {
	Observer  string `json:"observer"` // the observer's id
	LastHeard string `json:"lastHeard"`
}

// SilenceGroupVerdictRequest is the verdict body.
type SilenceGroupVerdictRequest struct {
	Verdict string `json:"verdict"`
}

// SilenceGroupVerdictAccepted is the 202 answer.
type SilenceGroupVerdictAccepted struct {
	RequestID string `json:"requestId"`
}

// registerSilenceGroupsAdmin adds the trial routes. No method matcher on
// purpose (see the file comment).
func (s *Server) registerSilenceGroupsAdmin(r *mux.Router) {
	r.PathPrefix(silenceGroupsPath).HandlerFunc(s.handleSilenceGroupsAdmin).Name(silenceGroupsRouteName)
}

// isAdminRequest is requireAPIKey's test, without its answers.
func (s *Server) isAdminRequest(r *http.Request) bool {
	if s.cfg == nil || s.cfg.APIKey == "" {
		return false
	}
	key := r.Header.Get("X-API-Key")
	return constantTimeEqual(key, s.cfg.APIKey) && !IsWeakAPIKey(key)
}

func (s *Server) handleSilenceGroupsAdmin(w http.ResponseWriter, r *http.Request) {
	if !s.isAdminRequest(r) {
		writeError(w, http.StatusNotFound, "not found") // the API fallback's answer
		return
	}
	noStore(w)
	switch {
	case r.URL.Path == silenceGroupsPath && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		s.serveSilenceGroups(w, r)
	case r.Method == http.MethodPost && silenceVerdictPath.MatchString(r.URL.Path):
		id, _ := strconv.ParseInt(silenceVerdictPath.FindStringSubmatch(r.URL.Path)[1], 10, 64)
		s.queueSilenceVerdict(w, r, id)
	default:
		writeError(w, http.StatusNotFound, "not found")
	}
}

func silenceTime(ms int64) string { return time.UnixMilli(ms).UTC().Format(time.RFC3339) }

func silenceTimeOpt(v sql.NullInt64) string {
	if !v.Valid {
		return ""
	}
	return silenceTime(v.Int64)
}

func isNoSuchTable(err error) bool {
	return err != nil && strings.Contains(err.Error(), "no such table")
}

func (s *Server) serveSilenceGroups(w http.ResponseWriter, r *http.Request) {
	limit := silenceGroupsDefault
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > silenceGroupsMax {
			writeError(w, http.StatusBadRequest, "limit must be 1-1000")
			return
		}
		limit = n
	}
	resp := SilenceGroupsResponse{GeneratedAt: time.Now().UTC().Format(time.RFC3339),
		Enabled: s.cfg.SilenceGroupsEnabled, Groups: []SilenceGroup{}}
	if s.db == nil || s.db.conn == nil {
		writeJSON(w, resp)
		return
	}
	if err := s.readSilenceStatus(r, &resp); err != nil && !isNoSuchTable(err) {
		log.Printf("[silence-trial] status read failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the trial log")
		return
	}
	groups, err := s.readSilenceGroups(r, limit)
	if err != nil && !isNoSuchTable(err) {
		log.Printf("[silence-trial] log read failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the trial log")
		return
	}
	if groups != nil {
		resp.Groups = groups
	}
	writeJSON(w, resp)
}

func (s *Server) readSilenceStatus(r *http.Request, resp *SilenceGroupsResponse) error {
	var started, updated int64
	var wide, warming int
	var settings string
	err := s.db.conn.QueryRowContext(r.Context(), `SELECT started_at, updated_at, sensors, overdue, network_wide, warming_up, settings
		FROM silence_trial_status WHERE id = 1`).Scan(&started, &updated, &resp.Sensors, &resp.Overdue, &wide, &warming, &settings)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	resp.StartedAt, resp.StatusAt = silenceTime(started), silenceTime(updated)
	resp.NetworkWide, resp.WarmingUp = wide != 0, warming != 0
	var set silencetrial.Settings
	if json.Unmarshal([]byte(settings), &set) == nil {
		resp.Settings = &set
	}
	return nil
}

// silenceExplanationColumn is the explanation column, or NULL for a log an
// M1 build wrote, which has none until the ingestor's next start with the
// trial on (#1389 M2).
func (s *Server) silenceExplanationColumn(r *http.Request) (string, error) {
	var n int
	err := s.db.conn.QueryRowContext(r.Context(), `SELECT COUNT(*) FROM pragma_table_info('silence_groups') WHERE name = 'explanation'`).Scan(&n)
	if err != nil || n == 0 {
		return "NULL", err
	}
	return "explanation", nil
}

// silenceExplanation turns a stored explanation into the served one; nil for
// none (not checked) or one that does not parse. Unknown reasons are dropped.
func silenceExplanation(raw sql.NullString) *SilenceGroupExplanation {
	if !raw.Valid {
		return nil
	}
	var x silencetrial.Explanation
	if err := json.Unmarshal([]byte(raw.String), &x); err != nil {
		return nil
	}
	out := &SilenceGroupExplanation{Reasons: []string{}, QuietObservers: []SilenceGroupQuietObserver{},
		QuietOnlyMembers: x.QuietOnlyMembers, CannotTell: x.CannotTell, NearbyObservers: x.NearbyObservers}
	for _, reason := range x.Reasons {
		if silencetrial.ValidReason(reason) {
			out.Reasons = append(out.Reasons, reason)
		}
	}
	for _, q := range x.QuietObservers {
		out.QuietObservers = append(out.QuietObservers, SilenceGroupQuietObserver{Observer: q.Observer,
			LastPacketAt: silenceTime(q.LastPacketAt), Near: q.Near, OnlyMembers: q.OnlyMembers})
	}
	return out
}

func (s *Server) readSilenceGroups(r *http.Request, limit int) ([]SilenceGroup, error) {
	ctx := r.Context()
	explanation, err := s.silenceExplanationColumn(r)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.conn.QueryContext(ctx, `SELECT id, kind, state, opened_at, since, ended_at, COALESCE(end_reason, ''),
		repeaters, sites, still_heard, spread_sec, verdict, verdict_at, `+explanation+`
		FROM silence_groups ORDER BY opened_at DESC, id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	out := []SilenceGroup{}
	byID := map[int64]int{}
	for rows.Next() {
		var g SilenceGroup
		var id, opened, since int64
		var ended, verdictAt sql.NullInt64
		var expl sql.NullString
		if err := rows.Scan(&id, &g.Kind, &g.State, &opened, &since, &ended, &g.EndReason,
			&g.Repeaters, &g.Sites, &g.StillHeard, &g.SpreadSec, &g.Verdict, &verdictAt, &expl); err != nil {
			rows.Close()
			return nil, err
		}
		g.Explanation = silenceExplanation(expl)
		g.Explained = g.Explanation != nil && len(g.Explanation.Reasons) > 0
		g.ID, g.OpenedAt, g.Since = strconv.FormatInt(id, 10), silenceTime(opened), silenceTime(since)
		g.EndedAt, g.VerdictAt = silenceTimeOpt(ended), silenceTimeOpt(verdictAt)
		g.Members, g.StillHeardNodes = []SilenceGroupMember{}, []SilenceGroupMember{}
		byID[id] = len(out)
		out = append(out, g)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return out, nil
	}
	nodes, err := s.db.conn.QueryContext(ctx, `SELECT group_id, kind, public_key, name, lat, lon, last_heard, normal_gap_sec
		FROM silence_group_nodes WHERE group_id IN (SELECT id FROM silence_groups ORDER BY opened_at DESC, id DESC LIMIT ?)
		ORDER BY group_id, last_heard, public_key`, limit)
	if err != nil {
		return nil, err
	}
	defer nodes.Close()
	idx := dagiIndexOrNil()
	for nodes.Next() {
		var gid, last int64
		var kind string
		var lat, lon float64
		var m SilenceGroupMember
		if err := nodes.Scan(&gid, &kind, &m.PubKey, &m.Name, &lat, &lon, &last, &m.NormalGapSec); err != nil {
			return nil, err
		}
		i, ok := byID[gid]
		if !ok {
			continue
		}
		m.LastHeard = silenceTime(last)
		if idx != nil {
			p := idx.Lookup(lat, lon)
			m.Postnummer, m.Kommune = silenceArea(p.Postnummer), silenceArea(p.Kommune)
		}
		g := &out[i]
		if kind == "heard" {
			g.StillHeardNodes = append(g.StillHeardNodes, m)
		} else {
			g.Members = append(g.Members, m)
		}
	}
	if err := nodes.Err(); err != nil {
		return nil, err
	}
	nodes.Close()
	if err := s.readSilenceObservers(r, limit, out, byID); err != nil && !isNoSuchTable(err) {
		return nil, err
	}
	for i := range out {
		g := &out[i]
		g.Postnummer = silenceMajority(g.Members, func(m SilenceGroupMember) *SilenceGroupArea { return m.Postnummer })
		g.Kommune = silenceMajority(g.Members, func(m SilenceGroupMember) *SilenceGroupArea { return m.Kommune })
	}
	return out, nil
}

// readSilenceObservers adds each silent member's observers (review F4). A
// log written before the table existed has none.
func (s *Server) readSilenceObservers(r *http.Request, limit int, out []SilenceGroup, byID map[int64]int) error {
	type memberKey struct {
		gid int64
		pk  string
	}
	members := map[memberKey]*SilenceGroupMember{}
	for gid, i := range byID {
		for j := range out[i].Members {
			members[memberKey{gid, out[i].Members[j].PubKey}] = &out[i].Members[j]
		}
	}
	if len(members) == 0 {
		return nil
	}
	rows, err := s.db.conn.QueryContext(r.Context(), `SELECT group_id, public_key, observer_id, last_heard
		FROM silence_group_node_observers WHERE group_id IN (SELECT id FROM silence_groups ORDER BY opened_at DESC, id DESC LIMIT ?)
		ORDER BY group_id, public_key, last_heard DESC, observer_id`, limit)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var k memberKey
		var obs string
		var last int64
		if err := rows.Scan(&k.gid, &k.pk, &obs, &last); err != nil {
			return err
		}
		if m := members[k]; m != nil {
			m.HeardBy = append(m.HeardBy, SilenceGroupObserver{Observer: obs, LastHeard: silenceTime(last)})
		}
	}
	return rows.Err()
}

func silenceArea(a *DagiArea) *SilenceGroupArea {
	if a == nil {
		return nil
	}
	return &SilenceGroupArea{Code: a.Code, Name: a.Name}
}

// silenceMajority is the area most members are in; a tie goes to the lower
// code; nil when no member has one.
func silenceMajority(ms []SilenceGroupMember, of func(SilenceGroupMember) *SilenceGroupArea) *SilenceGroupArea {
	count := map[string]int{}
	areas := map[string]*SilenceGroupArea{}
	for _, m := range ms {
		if a := of(m); a != nil {
			count[a.Code]++
			areas[a.Code] = a
		}
	}
	codes := make([]string, 0, len(count))
	for c := range count {
		codes = append(codes, c)
	}
	if len(codes) == 0 {
		return nil
	}
	sort.Slice(codes, func(i, j int) bool {
		if count[codes[i]] != count[codes[j]] {
			return count[codes[i]] > count[codes[j]]
		}
		return codes[i] < codes[j]
	})
	a := *areas[codes[0]]
	return &a
}

func (s *Server) queueSilenceVerdict(w http.ResponseWriter, r *http.Request, id int64) {
	if !s.cfg.SilenceGroupsEnabled {
		writeError(w, http.StatusConflict, "the trial log is off; verdicts are applied by the running trial")
		return
	}
	if s.db == nil || s.db.conn == nil || s.db.path == "" {
		writeError(w, http.StatusServiceUnavailable, "verdicts unavailable")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 256)
	var req SilenceGroupVerdictRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || dec.Decode(new(any)) != io.EOF {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if !silencetrial.ValidVerdict(req.Verdict) {
		writeError(w, http.StatusBadRequest, `verdict must be "real-cut", "false-alarm" or ""`)
		return
	}
	var one int
	err := s.db.conn.QueryRowContext(r.Context(), `SELECT 1 FROM silence_groups WHERE id = ?`, id).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) || isNoSuchTable(err) {
		writeError(w, http.StatusNotFound, "unknown entry")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read the trial log")
		return
	}
	cmd := silencetrial.VerdictCommand{RequestID: channelregistry.NewID(), GroupID: id, Verdict: req.Verdict, CreatedAt: time.Now().UnixMilli()}
	q := channelregistry.NewQueue(silencetrial.QueueDir(s.db.path))
	if err := q.EnqueueValue(cmd.RequestID, cmd, silencetrial.MaxQueued); err != nil {
		log.Printf("[silence-trial] verdict enqueue failed: %v", err)
		writeError(w, http.StatusServiceUnavailable, "could not queue the verdict")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	writeJSON(w, SilenceGroupVerdictAccepted{RequestID: cmd.RequestID})
}
