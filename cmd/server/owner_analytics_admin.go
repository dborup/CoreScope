package main

// #1114 M3 — GET /api/admin/owner-analytics (requireAPIKey): the
// administrator's owner summary, the Summary section of
// #/tools/node-owners (?view=summary). Owner decisions 6 and 9 of
// 2026-12-03: pending photos and objections are admin only, counts included.
//
// It reads M1's cached pass (ownerAnalytics) for the totals and for which
// nodes are visible, so it runs no second aggregate pass. On top of that it
// runs three small bounded SELECTs per request, never cached (noStore):
//   - the open objections;
//   - the pending station photos;
//   - the recent changes: links made, links ended and station edits that
//     were approved (in force or superseded since), with the account's
//     display name.
//
// A row counts only when its node is in the pass's names: a visible node
// whose hidden names the pass looked up (#1023, #743). Anything else is
// left out, so the summary fails closed.
// Read-only: nothing is written.
//
// Config for the customizer later (AGENTS.md rule 8): ownerAdminListMax.

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"net/http"
	"sort"
	"strings"
	"time"
)

const (
	// ownerAdminListMax bounds each list of the summary.
	ownerAdminListMax = 50
	// ownerAdminScanMax bounds each SELECT, so the objection and photo
	// counts cover at most this many rows each. Open objections and
	// pending photos are few by the caps (photos: maxPending); the change
	// queries stop at ownerAdminListMax visible rows.
	ownerAdminScanMax = 5000
)

// The kinds of recent change.
const (
	OwnerChangeLinked      = "linked"
	OwnerChangeLinkEnded   = "link_ended"
	OwnerChangeStationEdit = "station_edit"
)

// OwnerAdminSummaryResponse is GET /api/admin/owner-analytics.
type OwnerAdminSummaryResponse struct {
	// Enabled is false when owner accounts are off; everything is empty then.
	Enabled bool `json:"enabled"`
	// Totals is the public pass's (GET /api/analytics/owners).
	Totals         OwnerTotals             `json:"totals"`
	OpenObjections OwnerAdminObjections    `json:"openObjections"`
	PendingPhotos  OwnerAdminPendingPhotos `json:"pendingPhotos"`
	// RecentChanges is the newest ownerAdminListMax changes, newest first.
	RecentChanges []OwnerAdminChange `json:"recentChanges"`
	// Trend is the daily trend with the admin-only counts (#1114 M4).
	Trend       AdminOwnerTrend `json:"trend"`
	GeneratedAt string          `json:"generatedAt"`
}

// OwnerAdminObjections is the open objections on visible nodes (Count,
// over at most ownerAdminScanMax rows) and the newest ownerAdminListMax
// of them.
type OwnerAdminObjections struct {
	Count int                   `json:"count"`
	Rows  []OwnerAdminObjection `json:"rows"`
}

// OwnerAdminObjection is one open objection. The note stays on the Node
// Owners list.
type OwnerAdminObjection struct {
	ID            string `json:"id"`
	LinkID        string `json:"linkId"`
	PubKey        string `json:"pubkey"`
	NodeName      string `json:"nodeName"`
	ByAccountID   string `json:"byAccountId"`
	ByDisplayName string `json:"byDisplayName"`
	Reason        string `json:"reason"`
	CreatedAt     int64  `json:"createdAt"`
}

// OwnerAdminPendingPhotos is the pending photos on visible nodes (Count,
// on Nodes nodes, over at most ownerAdminScanMax rows) and the newest
// ownerAdminListMax of them.
type OwnerAdminPendingPhotos struct {
	Count int                      `json:"count"`
	Nodes int                      `json:"nodes"`
	Rows  []OwnerAdminPendingPhoto `json:"rows"`
}

// OwnerAdminPendingPhoto is one photo waiting for review.
type OwnerAdminPendingPhoto struct {
	PhotoID   string `json:"photoId"`
	RequestID string `json:"requestId"`
	PubKey    string `json:"pubkey"`
	NodeName  string `json:"nodeName"`
	CreatedAt int64  `json:"createdAt"`
}

// OwnerAdminChange is one recent change. ID is the link id, or the claim's
// request id for a station edit. Station edits by an advert claim have no
// account.
type OwnerAdminChange struct {
	Kind        string `json:"kind"` // linked | link_ended | station_edit
	At          int64  `json:"at"`
	ID          string `json:"id"`
	PubKey      string `json:"pubkey"`
	NodeName    string `json:"nodeName"`
	AccountID   string `json:"accountId,omitempty"`
	DisplayName string `json:"displayName,omitempty"`
	Tier        string `json:"tier,omitempty"`    // link changes
	Method      string `json:"method,omitempty"`  // link changes
	Status      string `json:"status,omitempty"`  // link_ended: left | removed | evicted | upgraded
	EndedBy     string `json:"endedBy,omitempty"` // link_ended
	Via         string `json:"via,omitempty"`     // station_edit: link | advert
}

// GET /api/admin/owner-analytics (requireAPIKey)
func (s *Server) handleAdminOwnerAnalytics(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	p, err := s.ownerAnalytics(r.Context())
	if err == nil {
		var resp OwnerAdminSummaryResponse
		if resp, err = s.ownerAdminSummary(r.Context(), p); err == nil {
			writeJSON(w, resp)
			return
		}
	}
	if !errors.Is(err, errOwnerPassPanicked) { // logged with its stack in the flight
		log.Printf("[accounts] owner admin summary failed: %v", err)
	}
	writeError(w, http.StatusInternalServerError, "owner summary unavailable")
}

// ownerAdminSummary is the summary on top of pass p.
func (s *Server) ownerAdminSummary(ctx context.Context, p *ownerAnalyticsPass) (OwnerAdminSummaryResponse, error) {
	resp := OwnerAdminSummaryResponse{
		Enabled:        p.base.Enabled,
		Totals:         p.base.Totals,
		OpenObjections: OwnerAdminObjections{Rows: []OwnerAdminObjection{}},
		PendingPhotos:  OwnerAdminPendingPhotos{Rows: []OwnerAdminPendingPhoto{}},
		RecentChanges:  []OwnerAdminChange{},
		Trend:          p.adminTrend,
		GeneratedAt:    time.Now().UTC().Format(time.RFC3339),
	}
	a := s.accountsSvc()
	if !p.base.Enabled || a.db == nil {
		return resp, nil
	}
	var err error
	if resp.OpenObjections, err = readOwnerAdminObjections(ctx, a.db, p.names); err != nil {
		return resp, err
	}
	if c := s.antennaClaims(); c.db != nil && c.photos.enabled {
		if resp.PendingPhotos, err = readOwnerAdminPendingPhotos(ctx, c.db, p.names); err != nil {
			return resp, err
		}
	}
	if resp.RecentChanges, err = s.readOwnerAdminChanges(ctx, a.db, p.names); err != nil {
		return resp, err
	}
	return resp, nil
}

// readOwnerAdminObjections reads the open objections, newest first.
func readOwnerAdminObjections(ctx context.Context, db *sql.DB, names map[string]string) (OwnerAdminObjections, error) {
	out := OwnerAdminObjections{Rows: []OwnerAdminObjection{}}
	rows, err := db.QueryContext(ctx, `SELECT o.objection_id, o.link_id, l.pubkey, o.by_account, COALESCE(a.display_name, ''), o.reason, o.created_at
		FROM link_objections o JOIN account_node_links l ON l.link_id = o.link_id LEFT JOIN accounts a ON a.account_id = o.by_account
		WHERE o.status = 'open' ORDER BY o.created_at DESC, o.objection_id DESC LIMIT ?`, ownerAdminScanMax)
	if isMissingAccountTable(err) {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var o OwnerAdminObjection
		if err := rows.Scan(&o.ID, &o.LinkID, &o.PubKey, &o.ByAccountID, &o.ByDisplayName, &o.Reason, &o.CreatedAt); err != nil {
			return out, err
		}
		o.PubKey = strings.ToLower(o.PubKey)
		name, ok := names[o.PubKey]
		if !ok {
			continue
		}
		out.Count++
		if len(out.Rows) < ownerAdminListMax {
			o.NodeName = name
			out.Rows = append(out.Rows, o)
		}
	}
	return out, rows.Err()
}

// readOwnerAdminPendingPhotos reads the photos waiting for review, newest
// first.
func readOwnerAdminPendingPhotos(ctx context.Context, db *sql.DB, names map[string]string) (OwnerAdminPendingPhotos, error) {
	out := OwnerAdminPendingPhotos{Rows: []OwnerAdminPendingPhoto{}}
	rows, err := db.QueryContext(ctx, `SELECT photo_id, request_id, pubkey, created_at FROM node_claim_photos
		WHERE status = 'pending' ORDER BY created_at DESC, photo_id DESC LIMIT ?`, ownerAdminScanMax)
	if isMissingPhotoTable(err) {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	defer rows.Close()
	nodes := map[string]bool{}
	for rows.Next() {
		var ph OwnerAdminPendingPhoto
		if err := rows.Scan(&ph.PhotoID, &ph.RequestID, &ph.PubKey, &ph.CreatedAt); err != nil {
			return out, err
		}
		ph.PubKey = strings.ToLower(ph.PubKey)
		name, ok := names[ph.PubKey]
		if !ok {
			continue
		}
		out.Count++
		nodes[ph.PubKey] = true
		if len(out.Rows) < ownerAdminListMax {
			ph.NodeName = name
			out.Rows = append(out.Rows, ph)
		}
	}
	out.Nodes = len(nodes)
	return out, rows.Err()
}

// readOwnerAdminChanges merges the newest visible links made, links ended
// and approved station edits (superseded ones included, at their edit
// time), and keeps the newest ownerAdminListMax.
func (s *Server) readOwnerAdminChanges(ctx context.Context, db *sql.DB, names map[string]string) ([]OwnerAdminChange, error) {
	out := []OwnerAdminChange{}
	linkCols := `l.link_id, l.pubkey, l.account_id, COALESCE(a.display_name, ''), l.tier, l.method, l.status, COALESCE(l.ended_by, '')`
	for _, q := range []struct {
		kind, sql string
	}{
		{OwnerChangeLinked, `SELECT ` + linkCols + `, l.created_at FROM account_node_links l LEFT JOIN accounts a ON a.account_id = l.account_id
			ORDER BY l.created_at DESC, l.link_id DESC LIMIT ?`},
		{OwnerChangeLinkEnded, `SELECT ` + linkCols + `, l.ended_at FROM account_node_links l LEFT JOIN accounts a ON a.account_id = l.account_id
			WHERE l.ended_at IS NOT NULL ORDER BY l.ended_at DESC, l.link_id DESC LIMIT ?`},
	} {
		err := scanOwnerAdminChanges(ctx, db, q.sql, names, func(rows *sql.Rows) (OwnerAdminChange, error) {
			c := OwnerAdminChange{Kind: q.kind}
			err := rows.Scan(&c.ID, &c.PubKey, &c.AccountID, &c.DisplayName, &c.Tier, &c.Method, &c.Status, &c.EndedBy, &c.At)
			if c.Kind == OwnerChangeLinked {
				c.Status, c.EndedBy = "", ""
			}
			return c, err
		}, &out)
		if isMissingAccountTable(err) {
			return []OwnerAdminChange{}, nil
		}
		if err != nil {
			return nil, err
		}
	}
	if c := s.antennaClaims(); c.db != nil {
		// Every approved edit, still in force or superseded since, at its
		// edit time: the ingestor's retireOthers rewrites a superseded
		// claim's reviewed_at, so that is no edit time (as M1's
		// readOwnerEdits, #1114 review F2).
		err := scanOwnerAdminChanges(ctx, c.db, `SELECT c.request_id, c.pubkey, COALESCE(c.via, ''), COALESCE(c.account_id, ''),
			COALESCE(a.display_name, ''), COALESCE(c.proven_at, c.created_at) AS at
			FROM node_antenna_claims c LEFT JOIN accounts a ON c.via = 'link' AND a.account_id = c.account_id
			WHERE c.status IN ('approved', 'superseded') ORDER BY at DESC, c.request_id DESC LIMIT ?`, names,
			func(rows *sql.Rows) (OwnerAdminChange, error) {
				c := OwnerAdminChange{Kind: OwnerChangeStationEdit}
				err := rows.Scan(&c.ID, &c.PubKey, &c.Via, &c.AccountID, &c.DisplayName, &c.At)
				if c.Via != "link" {
					// An advert claim (via NULL on older rows): no account.
					c.Via, c.AccountID, c.DisplayName = "advert", "", ""
				}
				return c, err
			}, &out)
		if err != nil && !isMissingClaimsTable(err) {
			return nil, err
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.At != b.At {
			return a.At > b.At
		}
		if a.Kind != b.Kind {
			return a.Kind > b.Kind
		}
		return a.ID > b.ID
	})
	if len(out) > ownerAdminListMax {
		out = out[:ownerAdminListMax]
	}
	return out, nil
}

// scanOwnerAdminChanges appends to out the first ownerAdminListMax rows of q
// (newest first) whose node is visible.
func scanOwnerAdminChanges(ctx context.Context, db *sql.DB, q string, names map[string]string,
	scan func(*sql.Rows) (OwnerAdminChange, error), out *[]OwnerAdminChange) error {
	rows, err := db.QueryContext(ctx, q, ownerAdminScanMax)
	if err != nil {
		return err
	}
	defer rows.Close()
	kept := 0
	for kept < ownerAdminListMax && rows.Next() {
		c, err := scan(rows)
		if err != nil {
			return err
		}
		c.PubKey = strings.ToLower(c.PubKey)
		name, ok := names[c.PubKey]
		if !ok {
			continue
		}
		c.NodeName = name
		*out = append(*out, c)
		kept++
	}
	return rows.Err()
}
