package main

// #1114 M4 — the owner trends: GET /api/analytics/owners/trend (public) and
// the trend of GET /api/admin/owner-analytics (admin).
//
// One point a UTC day, oldest first:
//   - a day with an owner_daily_snapshots row (#1114 M4b, written once a
//     day by the ingestor) is that row: source "snapshot". Rows go back as
//     far as the ingestor keeps them (retention.ownerSnapshotDays), and the
//     trend serves at most ownerTrendMaxDays of them.
//   - a day of the last ownerTrendReconstructDays without a row (the days
//     before the table existed, or a day the ingestor was down) is rebuilt
//     from the link rows: source "reconstructed". Its link numbers are the
//     ones the ingestor would have written (ownertrend.Daily is
//     ownertrend.At at the end of each day), counted on the nodes visible
//     now. The opt-ins, the coverage and the admin counts have no history,
//     so they are null; the station edits are counted for the days inside
//     the 30-day activity window the pass already reads, null before it.
//
// The public point carries aggregates only: links, owners, consented
// (public) owners and links, edits and the overall coverage. The admin
// point adds the raw account count, the open objections and the pending
// photos (owner decision 6). Account names, keys and node lists are never
// in either.
//
// Cost: it is part of the cached M1 pass (ownerAnalyticsTTL). The pass's
// links SELECT also reads the links that ended within the reconstruction
// window; the trend adds one SELECT on the snapshot table's primary key,
// bounded by ownerTrendMaxDays rows, and one sweep over the links
// (ownertrend.Daily, O(links·log links + days)). No per-day query.
// Read-only: nothing is written.
//
// Config for the customizer later (AGENTS.md rule 8): ownerTrendMaxDays and
// ownerTrendReconstructDays.

import (
	"context"
	"database/sql"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dbschema"
)

const (
	// ownerTrendMaxDays bounds the days served: two years, the ingestor's
	// default snapshot retention.
	ownerTrendMaxDays = 730
	// ownerTrendReconstructDays is how far back the link rows rebuild a
	// day: the ingestor keeps ended links this long.
	ownerTrendReconstructDays = account.LinkHistoryRetentionDays
)

// The sources of a trend point.
const (
	OwnerTrendSnapshot      = "snapshot"
	OwnerTrendReconstructed = "reconstructed"
)

// OwnerTrendResponse is GET /api/analytics/owners/trend.
type OwnerTrendResponse struct {
	// Enabled is false when owner accounts are off; Points is empty then.
	Enabled         bool              `json:"enabled"`
	ReconstructDays int               `json:"reconstructDays"`
	MaxDays         int               `json:"maxDays"`
	Points          []OwnerTrendPoint `json:"points"`
	GeneratedAt     string            `json:"generatedAt"`
}

// OwnerTrendPoint is one day. The link numbers are the active links on
// visible nodes at the end of the day. A nil field has no value that day:
// a reconstructed day has no opt-in, coverage or older edit history.
type OwnerTrendPoint struct {
	Day               string `json:"day"`    // YYYY-MM-DD, UTC
	Source            string `json:"source"` // snapshot | reconstructed
	Links             int    `json:"links"`
	VerifiedLinks     int    `json:"verifiedLinks"`
	SelfReportedLinks int    `json:"selfReportedLinks"`
	ManualLinks       int    `json:"manualLinks"`
	AdminLoginLinks   int    `json:"adminLoginLinks"`
	Owners            int    `json:"owners"`
	LinkedNodes       int    `json:"linkedNodes"`
	// PublicOwners and PublicLinks are the owner list's consented owners
	// and links when the snapshot was taken.
	PublicOwners *int `json:"publicOwners"`
	PublicLinks  *int `json:"publicLinks"`
	// LinkEdits and AdvertEdits are the approved station edits made that day.
	LinkEdits   *int `json:"linkEdits"`
	AdvertEdits *int `json:"advertEdits"`
	// Coverage is the overall coverage when the snapshot was taken.
	Coverage *OwnerCoverageCounts `json:"coverage"`
}

// AdminOwnerTrend is the administrator's trend (GET
// /api/admin/owner-analytics trend).
type AdminOwnerTrend struct {
	ReconstructDays int                    `json:"reconstructDays"`
	MaxDays         int                    `json:"maxDays"`
	Points          []AdminOwnerTrendPoint `json:"points"`
}

// AdminOwnerTrendPoint is a public point plus the admin-only counts of a
// snapshot (nil on a reconstructed day).
type AdminOwnerTrendPoint struct {
	OwnerTrendPoint
	Accounts       *int `json:"accounts"`
	OpenObjections *int `json:"openObjections"`
	PendingPhotos  *int `json:"pendingPhotos"`
}

// GET /api/analytics/owners/trend
func (s *Server) handleOwnerTrend(w http.ResponseWriter, r *http.Request) {
	p, err := s.ownerAnalytics(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "owner trends unavailable")
		return
	}
	writeJSON(w, p.trend)
}

// emptyOwnerTrend is the trend with no points.
func emptyOwnerTrend(now time.Time) (OwnerTrendResponse, AdminOwnerTrend) {
	return OwnerTrendResponse{ReconstructDays: ownerTrendReconstructDays, MaxDays: ownerTrendMaxDays, Points: []OwnerTrendPoint{},
			GeneratedAt: now.UTC().Format(time.RFC3339)},
		AdminOwnerTrend{ReconstructDays: ownerTrendReconstructDays, MaxDays: ownerTrendMaxDays, Points: []AdminOwnerTrendPoint{}}
}

// ownerSnapshotRow is one owner_daily_snapshots row, by column name.
type ownerSnapshotRow struct {
	day    string
	values map[string]int
}

// ownerSnapshotsSQL is the trend's one snapshot read, over the primary key.
var ownerSnapshotsSQL = `SELECT day, ` + strings.Join(dbschema.OwnerSnapshotColumns, ", ") + `
	FROM owner_daily_snapshots WHERE day >= ? AND day < ? ORDER BY day LIMIT ?`

// readOwnerSnapshots reads the rows of the days in [from, to) (day keys),
// oldest first, over the primary key, at most ownerTrendMaxDays of them. A
// missing table (an ingestor older than #1114 M4b) is none.
func readOwnerSnapshots(ctx context.Context, db *sql.DB, from, to string) ([]ownerSnapshotRow, error) {
	rows, err := db.QueryContext(ctx, ownerSnapshotsSQL, from, to, ownerTrendMaxDays)
	if err != nil && strings.Contains(err.Error(), "no such table") {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ownerSnapshotRow
	vals := make([]int, len(dbschema.OwnerSnapshotColumns))
	dest := make([]any, len(vals)+1)
	for i := range vals {
		dest[i+1] = &vals[i]
	}
	for rows.Next() {
		var r ownerSnapshotRow
		dest[0] = &r.day
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		r.values = make(map[string]int, len(vals))
		for i, c := range dbschema.OwnerSnapshotColumns {
			r.values[c] = vals[i]
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func trendInt(v int) *int { return &v }

// snapshotPoint is a row as a point.
func snapshotPoint(r ownerSnapshotRow) AdminOwnerTrendPoint {
	v := r.values
	return AdminOwnerTrendPoint{
		OwnerTrendPoint: OwnerTrendPoint{
			Day: r.day, Source: OwnerTrendSnapshot,
			Links: v["links"], VerifiedLinks: v["links_verified"], SelfReportedLinks: v["links_self_reported"],
			ManualLinks: v["links_manual"], AdminLoginLinks: v["links_admin_login"], Owners: v["owners"], LinkedNodes: v["linked_nodes"],
			PublicOwners: trendInt(v["public_owners"]), PublicLinks: trendInt(v["public_links"]),
			LinkEdits: trendInt(v["link_edits"]), AdvertEdits: trendInt(v["advert_edits"]),
			Coverage: &OwnerCoverageCounts{
				ActiveRepeaters: v["active_repeaters"], OwnedActiveRepeaters: v["owned_active_repeaters"],
				ActiveRooms: v["active_rooms"], OwnedActiveRooms: v["owned_active_rooms"],
				VerifiedActive: v["verified_active"], OwnedNotActive: v["owned_not_active"],
			},
		},
		Accounts: trendInt(v["accounts"]), OpenObjections: trendInt(v["open_objections"]), PendingPhotos: trendInt(v["pending_photos"]),
	}
}

// buildOwnerTrend is the trend at now from the pass's links and edits (both
// already restricted to visible nodes by the caller) and the snapshot rows.
// editsSince is where the edits read begins: a day starting before it has
// no edit count.
func buildOwnerTrend(ctx context.Context, db *sql.DB, links []ownertrend.Link, edits []ownerEdit, editsSince int64, now time.Time) (OwnerTrendResponse, AdminOwnerTrend, error) {
	pub, adm := emptyOwnerTrend(now)
	pub.Enabled = true
	today := ownertrend.DayStart(now.UnixMilli())
	snaps, err := readOwnerSnapshots(ctx, db, ownertrend.DayKey(today-ownerTrendMaxDays*ownertrend.DayMs), ownertrend.DayKey(today))
	if err != nil {
		return pub, adm, err
	}
	byDay := make(map[string]AdminOwnerTrendPoint, len(snaps)+ownerTrendReconstructDays)
	for _, r := range snaps {
		byDay[r.day] = snapshotPoint(r)
	}
	first := today - ownerTrendReconstructDays*ownertrend.DayMs
	daily := ownertrend.Daily(links, first, ownerTrendReconstructDays)
	type editCount struct{ link, advert int }
	editsByDay := map[int]*editCount{}
	for i := range edits {
		e := &edits[i]
		d := int((ownertrend.DayStart(e.at) - first) / ownertrend.DayMs)
		if e.at < first || d >= ownerTrendReconstructDays {
			continue
		}
		c := editsByDay[d]
		if c == nil {
			c = &editCount{}
			editsByDay[d] = c
		}
		if e.link {
			c.link++
		} else {
			c.advert++
		}
	}
	for i, lc := range daily {
		start := first + int64(i)*ownertrend.DayMs
		day := ownertrend.DayKey(start)
		if _, ok := byDay[day]; ok {
			continue // the snapshot wins
		}
		pt := OwnerTrendPoint{Day: day, Source: OwnerTrendReconstructed,
			Links: lc.Links, VerifiedLinks: lc.Verified, SelfReportedLinks: lc.SelfReported,
			ManualLinks: lc.Manual, AdminLoginLinks: lc.AdminLogin, Owners: lc.Owners, LinkedNodes: lc.LinkedNodes}
		if start >= editsSince {
			var c editCount
			if ec := editsByDay[i]; ec != nil {
				c = *ec
			}
			pt.LinkEdits, pt.AdvertEdits = trendInt(c.link), trendInt(c.advert)
		}
		byDay[day] = AdminOwnerTrendPoint{OwnerTrendPoint: pt}
	}
	days := make([]string, 0, len(byDay))
	for d := range byDay {
		days = append(days, d)
	}
	sort.Strings(days)
	pub.Points = make([]OwnerTrendPoint, 0, len(days))
	adm.Points = make([]AdminOwnerTrendPoint, 0, len(days))
	for _, d := range days {
		p := byDay[d]
		pub.Points = append(pub.Points, p.OwnerTrendPoint)
		adm.Points = append(adm.Points, p)
	}
	return pub, adm, nil
}

// ownerTrendSchemas documents the trend (OpenAPI).
func ownerTrendSchemas() map[string]*openAPISchema {
	nullInt := func(desc string) *openAPISchema {
		return &openAPISchema{Type: "integer", Nullable: true, Description: desc}
	}
	coverage := map[string]*openAPISchema{}
	for _, c := range []string{"activeRepeaters", "ownedActiveRepeaters", "activeRooms", "ownedActiveRooms", "verifiedActive", "ownedNotActive"} {
		coverage[c] = &openAPISchema{Type: "integer"}
	}
	point := map[string]*openAPISchema{
		"day":               {Type: "string", Description: "The UTC day, YYYY-MM-DD."},
		"source":            {Type: "string", Enum: []string{OwnerTrendSnapshot, OwnerTrendReconstructed}},
		"links":             {Type: "integer", Description: "Active links on visible nodes at the end of the day."},
		"verifiedLinks":     {Type: "integer"},
		"selfReportedLinks": {Type: "integer"},
		"manualLinks":       {Type: "integer", Description: "Made by the code in the name."},
		"adminLoginLinks":   {Type: "integer"},
		"owners":            {Type: "integer"},
		"linkedNodes":       {Type: "integer"},
		"publicOwners":      nullInt("Owners in the public owner list when the snapshot was taken; null on a reconstructed day."),
		"publicLinks":       nullInt("Links opted in to the owner list when the snapshot was taken; null on a reconstructed day."),
		"linkEdits":         nullInt("Approved station edits made that day through a link; null before the last 30 days on a reconstructed day."),
		"advertEdits":       nullInt("Approved station edits made that day by a code in the name."),
		"coverage": {Type: "object", Nullable: true, Properties: coverage,
			Description: "The overall coverage when the snapshot was taken (as GET /api/analytics/owners coverage.overall); null on a reconstructed day."},
	}
	adminPoint := make(map[string]*openAPISchema, len(point)+3)
	for k, v := range point {
		adminPoint[k] = v
	}
	adminPoint["accounts"] = nullInt("Every account, with links or not; null on a reconstructed day.")
	adminPoint["openObjections"] = nullInt("Open objections on visible nodes when the snapshot was taken.")
	adminPoint["pendingPhotos"] = nullInt("Station photos waiting for review on visible nodes when the snapshot was taken.")
	return map[string]*openAPISchema{
		"OwnerTrendResponse": {
			Type:        "object",
			Description: "GET /api/analytics/owners/trend (#1114 M4).",
			Properties: map[string]*openAPISchema{
				"enabled":         {Type: "boolean"},
				"reconstructDays": {Type: "integer", Description: "How many days back a day without a snapshot is rebuilt from the link rows (180)."},
				"maxDays":         {Type: "integer", Description: "How many days of snapshots are served at most (730)."},
				"points":          {Type: "array", Items: openAPIRef("OwnerTrendPoint")},
				"generatedAt":     {Type: "string"},
			},
		},
		"OwnerTrendPoint": {Type: "object", Description: "One UTC day of the owner trend: a daily snapshot, or rebuilt from the link rows.", Properties: point},
		"AdminOwnerTrendPoint": {Type: "object", Description: "One day of the administrator's owner trend: the public point plus the admin-only counts.",
			Properties: adminPoint},
	}
}
