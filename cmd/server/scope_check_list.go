package main

import (
	"context"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/meshcore-analyzer/scopeguide"
)

// #1035 M3: GET /api/scope-check — every repeater and room with an
// advertised position in Denmark, each row the NodeScopeCheck the node page
// answers for it (nodeScopeVerdict, M2): what meshguide.dk recommends where
// the node stands next to what the node has. It feeds the "Location" view
// of Scope Audit (public/scope-audit.js). Information only, never a
// warning (owner decision 5); the summary counts neutral categories.
//
// Cost: one bulk read of the node scope columns with each node's newest
// flood advert (one from_pubkey index probe per node, nodeScopeSelect),
// then per repeater or room with a position one DAGI point lookup and M1's Recommend + Compare:
// O(positioned repeaters and rooms) (TestScopeCheckListBuildBudget,
// BenchmarkScopeCheckList). The result is cached like Scope Audit (30 s
// TTL, singleflight, one key), so a request never rebuilds while it is
// fresh; filtering and sorting happen in the browser. Identity visibility
// is applied to every serve, cache hits included. Read-only (#1283).
//
// Public by default like Scope Audit; scopeCheck.publicList=false keeps the
// list to requests with the API key (owner decision 6). The node page is
// not affected. Gated by dagi.enabled, like every DAGI feature.

const scopeCheckListKey = "all"

// ScopeCheckListRow is one node of the list.
type ScopeCheckListRow struct {
	Name string `json:"name"`
	Role string `json:"role"`
	NodeScopeCheck
}

// ScopeCheckListSummary counts the listed rows by neutral category, and the
// repeaters and rooms that are not listed because they have no position or
// stand outside Denmark.
type ScopeCheckListSummary struct {
	Total                 int `json:"total"`
	DefaultRecommended    int `json:"defaultRecommended"`
	DefaultInList         int `json:"defaultInList"`
	DefaultOtherMeshguide int `json:"defaultOtherMeshguide"`
	DefaultNotMeshguide   int `json:"defaultNotMeshguide"`
	DefaultUndecoded      int `json:"defaultUndecoded"`
	DefaultNone           int `json:"defaultNone"`
	ListReported          int `json:"listReported"`
	// ListWithoutDk: a reported list that does not have the recommended
	// default (dk).
	ListWithoutDk    int `json:"listWithoutDk"`
	ListNotMeshguide int `json:"listNotMeshguide"`
	Outside          int `json:"outside"`
	Unpositioned     int `json:"unpositioned"`
}

// ScopeCheckListResponse is the endpoint's answer.
type ScopeCheckListResponse struct {
	GeneratedAt string                `json:"generatedAt"`
	Summary     ScopeCheckListSummary `json:"summary"`
	Rows        []ScopeCheckListRow   `json:"rows"`
	Source      NodeScopeCheckSource  `json:"source"`
}

// nodeScopeListRow is one repeater or room read for the list.
type nodeScopeListRow struct {
	pubkey, name string
	row          nodeScopeRow
}

// scopeCheckListBuild is the cached result: the listed rows and the keys
// of the not-listed ones per reason, so visibility can be applied to the
// counts as well as to the rows.
type scopeCheckListBuild struct {
	resp         ScopeCheckListResponse
	outside      []scopeCheckIdentity
	unpositioned []scopeCheckIdentity
}

type scopeCheckIdentity struct{ pubkey, name string }

// ScopeCheckConfig is the scopeCheck config block (#1035).
type ScopeCheckConfig struct {
	// PublicList: the Location list is public (missing: true). false
	// serves it only with the API key. Read from the canonical key
	// scopeCheck.publicList only.
	PublicList *bool `json:"publicList,omitempty"`
	// MeshguideURL: the page the scope check links to as the source of its
	// rules (missing: meshguideScopesURL), e.g. a mirror. Only an absolute
	// https URL is used. Read from the canonical key scopeCheck.meshguideUrl
	// only (#1035 M4, rule 8).
	MeshguideURL string `json:"meshguideUrl,omitempty"`
}

// ScopeCheckPublicList reports whether the Location list is public.
func (c *Config) ScopeCheckPublicList() bool {
	return c == nil || c.ScopeCheck == nil || c.ScopeCheck.PublicList == nil || *c.ScopeCheck.PublicList
}

// ScopeCheckMeshguideURL is the link both scope-check answers carry in
// source.url: scopeCheck.meshguideUrl when it is an absolute https URL with
// a host, else meshguide.dk's region-scope page.
func (c *Config) ScopeCheckMeshguideURL() string {
	if c == nil || c.ScopeCheck == nil {
		return meshguideScopesURL
	}
	return validScopeCheckURL(c.ScopeCheck.MeshguideURL)
}

// validScopeCheckURL trims raw and returns it when it is an absolute https
// URL with a host, else meshguideScopesURL.
func validScopeCheckURL(raw string) string {
	raw = strings.TrimSpace(raw)
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return meshguideScopesURL
	}
	return raw
}

// nodeScopeListRows reads every repeater and room, each with its newest
// flood advert, in one query.
func (db *DB) nodeScopeListRows(ctx context.Context) ([]nodeScopeListRow, error) {
	support := db.scopeSupportSnapshot(ctx)
	var sc nodeScopeScan
	cols, from, args := db.nodeScopeSelect(&sc)
	var pk string
	dest := append([]interface{}{&pk}, args...)
	rows, err := db.conn.QueryContext(ctx, "SELECT n.public_key, "+cols+" FROM "+from+" WHERE lower(n.role) IN ('repeater','room')")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []nodeScopeListRow
	for rows.Next() {
		sc = nodeScopeScan{}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		out = append(out, nodeScopeListRow{pubkey: pk, name: sc.name.String, row: sc.row(support)})
	}
	return out, rows.Err()
}

// buildScopeCheckList is the pure part: one verdict per row, sorted by
// postnummer, name and key.
func buildScopeCheckList(g *scopeguide.Guide, idx *dagiIndex, rows []nodeScopeListRow, now time.Time, url string) *scopeCheckListBuild {
	b := &scopeCheckListBuild{resp: ScopeCheckListResponse{
		GeneratedAt: now.UTC().Format(time.RFC3339),
		Rows:        make([]ScopeCheckListRow, 0, len(rows)),
		Source:      nodeScopeCheckSource(g, url),
	}}
	for _, r := range rows {
		v := nodeScopeVerdict(g, idx, r.pubkey, r.row)
		switch {
		case v.Applicable:
			b.resp.Rows = append(b.resp.Rows, ScopeCheckListRow{Name: r.name, Role: r.row.Role, NodeScopeCheck: v})
		case v.NotApplicable == scopeguide.NotApplicableOutside:
			b.outside = append(b.outside, scopeCheckIdentity{r.pubkey, r.name})
		case v.NotApplicable == NotApplicablePosition:
			b.unpositioned = append(b.unpositioned, scopeCheckIdentity{r.pubkey, r.name})
		}
	}
	sort.Slice(b.resp.Rows, func(i, j int) bool {
		a, c := &b.resp.Rows[i], &b.resp.Rows[j]
		if a.Recommendation.Postnummer != c.Recommendation.Postnummer {
			return a.Recommendation.Postnummer < c.Recommendation.Postnummer
		}
		if a.Name != c.Name {
			return a.Name < c.Name
		}
		return a.Pubkey < c.Pubkey
	})
	return b
}

// summarizeScopeCheckList counts rows by category.
func summarizeScopeCheckList(rows []ScopeCheckListRow, outside, unpositioned int) ScopeCheckListSummary {
	s := ScopeCheckListSummary{Total: len(rows), Outside: outside, Unpositioned: unpositioned}
	for i := range rows {
		r := &rows[i]
		switch r.Default.Status {
		case scopeguide.DefaultRecommended:
			s.DefaultRecommended++
		case scopeguide.DefaultInList:
			s.DefaultInList++
		case scopeguide.DefaultOtherMeshguide:
			s.DefaultOtherMeshguide++
		case scopeguide.DefaultNotMeshguide:
			s.DefaultNotMeshguide++
		case scopeguide.DefaultUndecoded:
			s.DefaultUndecoded++
		default:
			s.DefaultNone++
		}
		if !r.List.Reported {
			continue
		}
		s.ListReported++
		for _, n := range r.List.NotListed {
			if n.Name == r.Recommendation.Default {
				s.ListWithoutDk++
				break
			}
		}
		if len(r.List.NotMeshguide) > 0 {
			s.ListNotMeshguide++
		}
	}
	return s
}

// scopeCheckListAllowed applies scopeCheck.publicList: a restricted list
// needs a strong API key, exactly as requireAPIKey checks it.
func (s *Server) scopeCheckListAllowed(r *http.Request) bool {
	if s.cfg.ScopeCheckPublicList() {
		return true
	}
	key := r.Header.Get("X-API-Key")
	return s.cfg.APIKey != "" && constantTimeEqual(key, s.cfg.APIKey) && !IsWeakAPIKey(key)
}

func (s *Server) handleScopeCheckList(w http.ResponseWriter, r *http.Request) {
	idx := s.dagiIndex()
	if idx == nil {
		writeError(w, http.StatusNotFound, "Not found")
		return
	}
	if !s.scopeCheckListAllowed(r) {
		writeError(w, http.StatusForbidden, "the operator keeps this list private (scopeCheck.publicList)")
		return
	}
	g, err := scopeguide.Load()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "scope guide unavailable")
		return
	}
	built, err := s.scopeCheckList.load(scopeCheckListKey, func() (*scopeCheckListBuild, error) {
		// Shared by every coalesced waiter: keep only the absolute deadline.
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), scopeAuditQueryTimeout)
		defer cancel()
		rows, err := s.db.nodeScopeListRows(ctx)
		if err != nil {
			return nil, err
		}
		return buildScopeCheckList(g, idx, rows, time.Now(), s.cfg.ScopeCheckMeshguideURL()), nil
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	keys := make([]string, 0, len(built.resp.Rows)+len(built.outside)+len(built.unpositioned))
	for _, row := range built.resp.Rows {
		keys = append(keys, row.Pubkey)
	}
	for _, list := range [][]scopeCheckIdentity{built.outside, built.unpositioned} {
		for _, id := range list {
			keys = append(keys, id.pubkey)
		}
	}
	names, err := s.hiddenIdentityNames(r.Context(), keys)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	visible := func(pubkey, name string) bool {
		return !identityHidden(s.cfg, pubkey, append([]string{name}, names[pubkey]...)...)
	}
	countVisible := func(list []scopeCheckIdentity) int {
		n := 0
		for _, id := range list {
			if visible(id.pubkey, id.name) {
				n++
			}
		}
		return n
	}
	out := built.resp
	out.Rows = make([]ScopeCheckListRow, 0, len(built.resp.Rows))
	for _, row := range built.resp.Rows {
		if visible(row.Pubkey, row.Name) {
			out.Rows = append(out.Rows, row)
		}
	}
	out.Summary = summarizeScopeCheckList(out.Rows, countVisible(built.outside), countVisible(built.unpositioned))
	writeJSON(w, &out)
}
