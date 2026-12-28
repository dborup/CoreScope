package main

import (
	"context"
	"database/sql"
	"net/http"
	"strings"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/regions"
	"github.com/meshcore-analyzer/scopeguide"
)

// #1035 M2: GET /api/nodes/{pubkey}/scope-check — the scopes meshguide.dk
// recommends for where a repeater or room stands, next to what the node
// has: its default scope (see nodeDefaultEvidence) and, when an observer
// reported it, its configured allow-list (nodes.configured_scope).
//
// The recommendation and the comparison are M1's engine
// (internal/scopeguide, Recommend + Compare), unchanged. Everything is
// information, never a warning (owner decision 5 on #1035).
//
// Cost per request: one node row by primary key with the node's newest
// flood advert (one probe of idx_transmissions_from_pubkey), one DAGI point lookup on
// the in-memory index and M1's Recommend + Compare on the embedded table
// (TestScopeCheckComputeBudget). Nothing scales with nodes or packets, so
// there is no cache. Read-only (#1283). Gated by dagi.enabled, like every
// DAGI feature; public, like the node page itself.

// meshguideScopesURL is meshguide.dk's region-scope recommendation page; it
// has no per-location deep link. The default of scopeCheck.meshguideUrl
// (#1035 M4, Config.ScopeCheckMeshguideURL).
const meshguideScopesURL = "https://meshguide.dk/#/defaults/region-scopes"

// NotApplicablePosition: a repeater or room without a usable advertised
// position (estimated positions are never used).
const NotApplicablePosition = "position"

// Where the default scope shown comes from (NodeScopeCheckResponse.DefaultSource).
const (
	// DefaultSourceConfirmed: the firmware reported its default scope
	// (nodes.default_scope_confirmed_at); "*" there is "no default set".
	DefaultSourceConfirmed = "confirmed"
	// DefaultSourceAdvert: the node's newest flood advert stored here.
	DefaultSourceAdvert = "advert"
	// DefaultSourceInferred: nodes.default_scope, which the ingestor infers
	// from a scoped advert it could name (#1534), when no flood advert of
	// the node is stored any more.
	DefaultSourceInferred = "inferred"
)

// NodeScopeCheckSource names where the rules come from.
type NodeScopeCheckSource struct {
	Name   string `json:"name"`
	URL    string `json:"url"`
	Repo   string `json:"repo"`
	Commit string `json:"commit"`
}

// NodeScopeCheck is one node's check: M1's Verdict plus the times of the
// node-side evidence. The node endpoint answers one (with its source), the
// Scope Audit list (#1035 M3, GET /api/scope-check) one per row: the same
// helper (nodeScopeVerdict) builds both.
type NodeScopeCheck struct {
	Pubkey string `json:"pubkey"`
	scopeguide.Verdict
	// DefaultSource is where Default comes from (DefaultSource*); empty
	// when nothing is known about the node's default scope.
	DefaultSource string `json:"defaultSource,omitempty"`
	// DefaultConfirmedAt is set when the firmware itself reported the
	// default scope (nodes.default_scope_confirmed_at).
	DefaultConfirmedAt string `json:"defaultConfirmedAt,omitempty"`
	// DefaultAdvertAt is when the newest flood advert was first heard,
	// with DefaultSource "advert".
	DefaultAdvertAt string `json:"defaultAdvertAt,omitempty"`
	// ListReportedAt is when an observer last reported the allow-list.
	ListReportedAt string `json:"listReportedAt,omitempty"`
}

// NodeScopeCheckResponse is the node endpoint's answer.
type NodeScopeCheckResponse struct {
	NodeScopeCheck
	Source NodeScopeCheckSource `json:"source"`
}

// nodeScopeRow is what the check reads about one node, typed at the
// boundary from its nodes row and its newest flood advert.
type nodeScopeRow struct {
	Role        string
	Lat, Lon    float64
	HasPosition bool
	// DefaultScope is nodes.default_scope. The ingestor only ever writes a
	// scope it could name there (shouldUpdateDefaultScope and
	// UpdateNodeDefaultScope skip "", #1534), or the firmware's own report
	// (DefaultConfirmedAt set, "*" = no default). It never holds the
	// "cannot be decoded" state: that lives in transmissions.scope_name.
	DefaultScope       string
	DefaultConfirmedAt string
	// Advert is the node's newest flood advert, when one is stored.
	Advert nodeFloodAdvert
	// ListKnown: nodes.configured_scope is not NULL (an observer report).
	ListKnown bool
	List      string
	ListAt    string
}

// nodeFloodAdvert is a node's newest flood advert (route TRANSPORT_FLOOD or
// FLOOD, payload ADVERT). Its transmissions.scope_name is the ingestor's
// scopeNameForDB: NULL for an unscoped flood, "" for a transport code this
// instance has no region name for, "#name" for a named one.
type nodeFloodAdvert struct {
	Seen   bool
	Scoped bool   // scope_name not NULL
	Scope  string // scope_name ("" = cannot be decoded here)
	At     string // first_seen
}

// nodeFloodAdvertJoin attaches each node's newest flood advert as "fa": one
// probe of idx_transmissions_from_pubkey per node (only ADVERTs carry
// from_pubkey, #1143), newest by ingest id, not first_seen (#1345). The
// "+" keeps the planner off the payload_type index, which would walk every
// advert (TestNodeFloodAdvertUsesPubkeyIndex).
const nodeFloodAdvertJoin = ` LEFT JOIN transmissions fa ON fa.id = (SELECT t.id FROM transmissions t
	WHERE t.from_pubkey = n.public_key AND +t.payload_type = 4 AND +t.route_type IN (0, 1)
	ORDER BY t.id DESC LIMIT 1)`

// nodeDefaultEvidence picks the evidence for a node's default scope,
// strongest first (owner decision 9 on #1035, review F1 on #1106):
//  1. the firmware's own report (default_scope_confirmed_at): the ingestor
//     never lets inference overwrite it, and neither does this;
//  2. the newest flood advert: unscoped = no default, scoped with a code
//     this instance cannot name = "cannot be decoded", else its name;
//  3. nodes.default_scope, inferred from an older named advert;
//  4. nothing known (source "").
func nodeDefaultEvidence(row nodeScopeRow) (node scopeguide.Node, source string) {
	switch {
	case strings.TrimSpace(row.DefaultConfirmedAt) != "":
		node.DefaultScope, source = row.DefaultScope, DefaultSourceConfirmed
	case row.Advert.Seen:
		source = DefaultSourceAdvert
		if row.Advert.Scoped {
			node.DefaultScope = row.Advert.Scope
			node.DefaultUndecoded = strings.TrimSpace(row.Advert.Scope) == ""
		}
	case strings.TrimSpace(row.DefaultScope) != "":
		node.DefaultScope, source = row.DefaultScope, DefaultSourceInferred
	}
	return node, source
}

// nodeScopeScan is the scan target of the columns the check reads.
type nodeScopeScan struct {
	name, role, def, list, listAt, defAt sql.NullString
	lat, lon                             sql.NullFloat64
	advID                                sql.NullInt64
	advScope, advAt                      sql.NullString
}

// nodeScopeSelect returns the column list (after n.public_key), the FROM
// clause (nodes n, with the newest flood advert joined) and the scan
// destinations for sc. The scope columns are optional (#899, #1865): a DB
// without them reads as "not known", one without transmissions.scope_name
// as "no flood advert seen". Shared by the node read and the list's bulk
// read (#1035 M3), so both type a row the same way.
func (db *DB) nodeScopeSelect(sc *nodeScopeScan) (cols, from string, args []interface{}) {
	cols = "n.name, n.role, n.lat, n.lon"
	from = "nodes n"
	args = []interface{}{&sc.name, &sc.role, &sc.lat, &sc.lon}
	if db.hasDefaultScope() {
		cols += ", n.default_scope"
		args = append(args, &sc.def)
	}
	if db.hasConfiguredScope() {
		cols += ", n.configured_scope, n.configured_scope_at"
		args = append(args, &sc.list, &sc.listAt)
	}
	if db.hasDefaultScopeConfirmedAt() {
		cols += ", n.default_scope_confirmed_at"
		args = append(args, &sc.defAt)
	}
	if db.hasScopeName() {
		cols += ", fa.id, fa.scope_name, fa.first_seen"
		args = append(args, &sc.advID, &sc.advScope, &sc.advAt)
		from += nodeFloodAdvertJoin
	}
	return cols, from, args
}

// row types a scanned row at the boundary.
func (sc *nodeScopeScan) row(support *regions.ScopeSupport) nodeScopeRow {
	var row nodeScopeRow
	row.Role = sc.role.String
	if sc.lat.Valid && sc.lon.Valid && isValidNodePosition(sc.lat.Float64, sc.lon.Float64) {
		row.Lat, row.Lon, row.HasPosition = sc.lat.Float64, sc.lon.Float64, true
	}
	row.DefaultScope = support.OwnLabel(sc.def.String, sc.defAt.String)
	row.DefaultConfirmedAt = sc.defAt.String
	row.Advert = nodeFloodAdvert{Seen: sc.advID.Valid, Scoped: sc.advScope.Valid, Scope: support.Label(sc.advScope.String), At: sc.advAt.String}
	row.List, row.ListKnown = sc.list.String, sc.list.Valid
	row.ListAt = sc.listAt.String
	return row
}

// nodeScopeRow reads one node's row by primary key, with its newest flood
// advert, typed at the boundary. ok is false when there is no such node.
func (db *DB) nodeScopeRow(pubkey string) (row nodeScopeRow, name string, ok bool, err error) {
	support := db.scopeSupportSnapshot(context.Background())
	var sc nodeScopeScan
	cols, from, args := db.nodeScopeSelect(&sc)
	err = db.conn.QueryRow("SELECT "+cols+" FROM "+from+" WHERE n.public_key = ?", pubkey).Scan(args...)
	if err == sql.ErrNoRows {
		return row, "", false, nil
	}
	if err != nil {
		return row, "", false, err
	}
	return sc.row(support), sc.name.String, true, nil
}

// nodeScopeVerdict is the pure check of one node row: the DAGI postnummer
// of its advertised position, M1's Recommend + Compare, and the evidence
// times. Both endpoints use it.
func nodeScopeVerdict(g *scopeguide.Guide, idx *dagiIndex, pubkey string, row nodeScopeRow) NodeScopeCheck {
	var rec scopeguide.Recommendation
	if row.HasPosition {
		if p := idx.Lookup(row.Lat, row.Lon).Postnummer; p != nil {
			rec = g.Recommend(row.Lat, row.Lon, p.Code)
		}
	}
	node, source := nodeDefaultEvidence(row)
	node.Role, node.Configured, node.ConfiguredReported = row.Role, row.List, row.ListKnown
	v := g.Compare(rec, node)
	if v.NotApplicable == scopeguide.NotApplicableOutside && !row.HasPosition {
		v.NotApplicable = NotApplicablePosition
	}
	out := NodeScopeCheck{Pubkey: pubkey, Verdict: v}
	if v.Applicable {
		out.DefaultSource = source
		switch source {
		case DefaultSourceConfirmed:
			out.DefaultConfirmedAt = row.DefaultConfirmedAt
		case DefaultSourceAdvert:
			out.DefaultAdvertAt = row.Advert.At
		}
		if v.List.Reported {
			out.ListReportedAt = row.ListAt
		}
	}
	return out
}

// nodeScopeCheckSource names the vendored meshguide commit and the page
// the UI links to (scopeCheck.meshguideUrl).
func nodeScopeCheckSource(g *scopeguide.Guide, url string) NodeScopeCheckSource {
	up := g.Upstream()
	return NodeScopeCheckSource{Name: "meshguide.dk", URL: url, Repo: up.Repo, Commit: up.Commit}
}

// buildNodeScopeCheck is the pure part of the node endpoint.
func buildNodeScopeCheck(g *scopeguide.Guide, idx *dagiIndex, pubkey string, row nodeScopeRow, url string) NodeScopeCheckResponse {
	return NodeScopeCheckResponse{NodeScopeCheck: nodeScopeVerdict(g, idx, pubkey, row), Source: nodeScopeCheckSource(g, url)}
}

func (s *Server) handleNodeScopeCheck(w http.ResponseWriter, r *http.Request) {
	idx := s.dagiIndex()
	if idx == nil {
		writeError(w, http.StatusNotFound, "Not found")
		return
	}
	pubkey := strings.ToLower(mux.Vars(r)["pubkey"])
	if !isHexPubkey(pubkey) {
		writeError(w, http.StatusBadRequest, "invalid pubkey: expected 64 hex chars")
		return
	}
	if s.cfg.IsBlacklisted(pubkey) {
		writeError(w, http.StatusNotFound, "Not found")
		return
	}
	g, err := scopeguide.Load()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "scope guide unavailable")
		return
	}
	row, name, found, err := s.db.nodeScopeRow(pubkey)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	if !found || s.cfg.IsNameHidden(name) {
		writeError(w, http.StatusNotFound, "Not found")
		return
	}
	writeJSON(w, buildNodeScopeCheck(g, idx, pubkey, row, s.cfg.ScopeCheckMeshguideURL()))
}
