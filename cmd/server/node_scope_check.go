package main

import (
	"database/sql"
	"net/http"
	"strings"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/scopeguide"
)

// #1035 M2: GET /api/nodes/{pubkey}/scope-check — the scopes meshguide.dk
// recommends for where a repeater or room stands, next to what the node
// has: its observed default scope (nodes.default_scope) and, when an
// observer reported it, its configured allow-list (nodes.configured_scope).
//
// The recommendation and the comparison are M1's engine
// (internal/scopeguide, Recommend + Compare), unchanged. Everything is
// information, never a warning (owner decision 5 on #1035).
//
// Cost per request: one node row by primary key, one DAGI point lookup on
// the in-memory index and M1's Recommend + Compare on the embedded table
// (TestScopeCheckComputeBudget). Nothing scales with nodes or packets, so
// there is no cache. Read-only (#1283). Gated by dagi.enabled, like every
// DAGI feature; public, like the node page itself.

// meshguideScopesURL is meshguide.dk's region-scope recommendation page; it
// has no per-location deep link. Config later (#1035 M4).
const meshguideScopesURL = "https://meshguide.dk/#/defaults/region-scopes"

// NotApplicablePosition: a repeater or room without a usable advertised
// position (estimated positions are never used).
const NotApplicablePosition = "position"

// NodeScopeCheckSource names where the rules come from.
type NodeScopeCheckSource struct {
	Name   string `json:"name"`
	URL    string `json:"url"`
	Repo   string `json:"repo"`
	Commit string `json:"commit"`
}

// NodeScopeCheckResponse is the endpoint's answer: M1's Verdict plus the
// times of the node-side evidence.
type NodeScopeCheckResponse struct {
	Pubkey string `json:"pubkey"`
	scopeguide.Verdict
	// DefaultConfirmedAt is set when the firmware itself reported the
	// default scope (nodes.default_scope_confirmed_at).
	DefaultConfirmedAt string `json:"defaultConfirmedAt,omitempty"`
	// ListReportedAt is when an observer last reported the allow-list.
	ListReportedAt string               `json:"listReportedAt,omitempty"`
	Source         NodeScopeCheckSource `json:"source"`
}

// nodeScopeRow is the part of a node row the check reads, cast at the
// boundary from GetNodeByPubkey's map.
type nodeScopeRow struct {
	Role        string
	Lat, Lon    float64
	HasPosition bool
	// DefaultKnown: nodes.default_scope is not NULL. "" then means a scoped
	// advert whose scope this instance cannot name.
	DefaultKnown       bool
	DefaultScope       string
	DefaultConfirmedAt string
	// ListKnown: nodes.configured_scope is not NULL (an observer report).
	ListKnown bool
	List      string
	ListAt    string
}

// nodeScopeRow reads one node's row by primary key, typed at the
// boundary. The scope columns are optional (#899, #1865): a DB without them
// reads as "not known". ok is false when there is no such node.
func (db *DB) nodeScopeRow(pubkey string) (row nodeScopeRow, name string, ok bool, err error) {
	cols := "name, role, lat, lon"
	var nm, role, def, list, listAt, defAt sql.NullString
	var lat, lon sql.NullFloat64
	args := []interface{}{&nm, &role, &lat, &lon}
	if db.hasDefaultScope() {
		cols += ", default_scope"
		args = append(args, &def)
	}
	if db.hasConfiguredScope() {
		cols += ", configured_scope, configured_scope_at"
		args = append(args, &list, &listAt)
	}
	if db.hasDefaultScopeConfirmedAt() {
		cols += ", default_scope_confirmed_at"
		args = append(args, &defAt)
	}
	err = db.conn.QueryRow("SELECT "+cols+" FROM nodes WHERE public_key = ?", pubkey).Scan(args...)
	if err == sql.ErrNoRows {
		return row, "", false, nil
	}
	if err != nil {
		return row, "", false, err
	}
	row.Role = role.String
	if lat.Valid && lon.Valid && isValidNodePosition(lat.Float64, lon.Float64) {
		row.Lat, row.Lon, row.HasPosition = lat.Float64, lon.Float64, true
	}
	row.DefaultScope, row.DefaultKnown = def.String, def.Valid
	row.DefaultConfirmedAt = defAt.String
	row.List, row.ListKnown = list.String, list.Valid
	row.ListAt = listAt.String
	return row, nm.String, true, nil
}

// buildNodeScopeCheck is the pure part of the endpoint.
func buildNodeScopeCheck(g *scopeguide.Guide, idx *dagiIndex, pubkey string, row nodeScopeRow) NodeScopeCheckResponse {
	var rec scopeguide.Recommendation
	if row.HasPosition {
		if p := idx.Lookup(row.Lat, row.Lon).Postnummer; p != nil {
			rec = g.Recommend(row.Lat, row.Lon, p.Code)
		}
	}
	v := g.Compare(rec, scopeguide.Node{
		Role:               row.Role,
		DefaultScope:       row.DefaultScope,
		DefaultUndecoded:   row.DefaultKnown && strings.TrimSpace(row.DefaultScope) == "",
		Configured:         row.List,
		ConfiguredReported: row.ListKnown,
	})
	if v.NotApplicable == scopeguide.NotApplicableOutside && !row.HasPosition {
		v.NotApplicable = NotApplicablePosition
	}
	up := g.Upstream()
	out := NodeScopeCheckResponse{
		Pubkey:  pubkey,
		Verdict: v,
		Source:  NodeScopeCheckSource{Name: "meshguide.dk", URL: meshguideScopesURL, Repo: up.Repo, Commit: up.Commit},
	}
	if v.Applicable {
		if v.Default.Status != scopeguide.DefaultNone {
			out.DefaultConfirmedAt = row.DefaultConfirmedAt
		}
		if v.List.Reported {
			out.ListReportedAt = row.ListAt
		}
	}
	return out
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
	writeJSON(w, buildNodeScopeCheck(g, idx, pubkey, row))
}
