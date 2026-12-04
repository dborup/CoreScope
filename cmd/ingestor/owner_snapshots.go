package main

// #1114 M4b — the daily owner snapshot. Once a day the ingestor writes one
// owner_daily_snapshots row for the UTC day that just ended, so the owner
// trends (#1114 M4) can show the coverage over time and go back further than
// the 180 days the link rows allow. The server only reads the table.
//
// The row of day D is written by the first run after D ended (the account
// runner's hourly prune, also at startup) and never again: a later run for
// the same day changes nothing (INSERT … ON CONFLICT DO NOTHING). A day the
// ingestor was down for gets no row; the server rebuilds its link numbers
// from the link rows instead.
//
// What the row holds (dbschema.OwnerSnapshotColumns):
//   - the active links at the end of D on visible nodes, by tier and method,
//     and their distinct owners and nodes (ownertrend.At): exact whenever
//     the row is taken, since the link rows carry their times;
//   - the links opted in to the public owner list and their owners, when
//     the row is taken (consent is not historised);
//   - the approved station edits made during D (still approved, or
//     superseded since), through a link or by a code in the name;
//   - the overall coverage of active repeaters and rooms when the row is
//     taken, by the #1114 M1 rules (ownertrend.CoverageOf);
//   - admin only: the accounts, the open objections and the pending photos.
//
// Visible is the server's rule (identityHidden + hiddenIdentityNames): a
// known node (a nodes row) that is not node- or observer-blacklisted and
// none of whose names (node name, inactive name while the node has none,
// observer names) starts with a hidden-name prefix. A snapshot keeps the
// rule as it was that day.
//
// Cost: once a day, a few bounded reads of small tables (nodes, observers,
// the links, the edits of one day) and one one-row insert under the writer
// lock. Retention deletes the rows older than retention.ownerSnapshotDays
// (default 730) in the same run.

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dbschema"
)

// defaultOwnerSnapshotDays is retention.ownerSnapshotDays when unset: two
// years of daily rows.
const defaultOwnerSnapshotDays = 730

// ownerSnapshotMaxRows bounds each read of the snapshot. Real data is far
// below it (at most 5 owners per node).
const ownerSnapshotMaxRows = 200000

// ownerSnapshotConfig is what a snapshot needs from config.json.
type ownerSnapshotConfig struct {
	vis           ownertrend.Visibility
	th            ownertrend.Thresholds
	retentionDays int
}

// newOwnerSnapshotConfig reads it from the ingestor's config.
func newOwnerSnapshotConfig(cfg *Config) ownerSnapshotConfig {
	oc := ownerSnapshotConfig{
		vis:           ownertrend.NewVisibility(cfg.NodeBlacklist, cfg.ObserverBlacklist, cfg.HiddenNamePrefixes),
		th:            cfg.HealthThresholds.Resolve(),
		retentionDays: defaultOwnerSnapshotDays,
	}
	if cfg.Retention != nil && cfg.Retention.OwnerSnapshotDays > 0 {
		oc.retentionDays = cfg.Retention.OwnerSnapshotDays
	}
	return oc
}

// ownerSnapshot is one row: the values in dbschema.OwnerSnapshotColumns
// order.
type ownerSnapshot struct {
	day     string
	takenAt int64
	values  []int
}

// RunOwnerSnapshot writes the row of the day before now's (UTC) when it is
// missing, then applies the retention. written is false when the row was
// already there.
func (s *Store) RunOwnerSnapshot(ctx context.Context, now time.Time, oc ownerSnapshotConfig) (written bool, err error) {
	day := ownertrend.DayKey(now.UnixMilli() - ownertrend.DayMs)
	var have int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM owner_daily_snapshots WHERE day = ?`, day).Scan(&have); err != nil {
		return false, err
	}
	if have == 0 {
		snap, err := s.buildOwnerSnapshot(ctx, now, oc)
		if err != nil {
			return false, err
		}
		if written, err = s.insertOwnerSnapshot(snap); err != nil {
			return false, err
		}
	}
	if _, err := s.PruneOwnerSnapshots(now, oc.retentionDays); err != nil {
		return written, err
	}
	return written, nil
}

// insertOwnerSnapshot inserts snap unless its day has a row.
func (s *Store) insertOwnerSnapshot(snap ownerSnapshot) (bool, error) {
	cols := append([]string{"day", "taken_at"}, dbschema.OwnerSnapshotColumns...)
	args := make([]any, 0, len(cols))
	args = append(args, snap.day, snap.takenAt)
	for _, v := range snap.values {
		args = append(args, v)
	}
	q := `INSERT INTO owner_daily_snapshots (` + strings.Join(cols, ", ") + `) VALUES (?` + strings.Repeat(", ?", len(cols)-1) + `)
		ON CONFLICT(day) DO NOTHING`
	var n int64
	err := s.WriterTx("owner-snapshot", func(tx *sql.Tx) error {
		res, err := tx.Exec(q, args...)
		if err != nil {
			return err
		}
		n, _ = res.RowsAffected()
		return nil
	})
	return n == 1, err
}

// PruneOwnerSnapshots deletes the rows of the days before now's minus days.
// days <= 0 keeps every row.
func (s *Store) PruneOwnerSnapshots(now time.Time, days int) (int64, error) {
	if days <= 0 {
		return 0, nil
	}
	cutoff := ownertrend.DayKey(now.UnixMilli() - int64(days)*ownertrend.DayMs)
	var n int64
	err := s.WriterTx("owner-snapshot-retention", func(tx *sql.Tx) error {
		res, err := tx.Exec(`DELETE FROM owner_daily_snapshots WHERE day < ?`, cutoff)
		if err != nil {
			return err
		}
		n, _ = res.RowsAffected()
		return nil
	})
	return n, err
}

// snapLink is one link row the snapshot reads.
type snapLink struct {
	ownertrend.Link
	public bool // opted in to the owner list, under its label
}

// buildOwnerSnapshot reads and counts the row of the day before now's.
func (s *Store) buildOwnerSnapshot(ctx context.Context, now time.Time, oc ownerSnapshotConfig) (ownerSnapshot, error) {
	nowMs := now.UnixMilli()
	dayEnd := ownertrend.DayStart(nowMs)
	dayStart := dayEnd - ownertrend.DayMs
	snap := ownerSnapshot{day: ownertrend.DayKey(dayStart), takenAt: nowMs}

	visible, nodes, err := s.snapshotVisibleNodes(ctx, oc.vis)
	if err != nil {
		return snap, err
	}
	observers, err := s.snapshotObserverReports(ctx, oc.vis)
	if err != nil {
		return snap, err
	}

	// The links active at the end of the day or now, on visible nodes.
	rows, err := s.db.QueryContext(ctx, `SELECT account_id, lower(pubkey), tier, method, created_at, COALESCE(ended_at, 0),
		show_public = 1 AND show_public_consent >= ?
		FROM account_node_links WHERE status = 'active' OR ended_at >= ? LIMIT ?`, account.ConsentOwnerList, dayEnd, ownerSnapshotMaxRows)
	if err != nil {
		return snap, fmt.Errorf("owner snapshot links: %w", err)
	}
	var links []ownertrend.Link
	var current []snapLink
	for rows.Next() {
		var l snapLink
		if err := rows.Scan(&l.AccountID, &l.PubKey, &l.Tier, &l.Method, &l.Created, &l.Ended, &l.public); err != nil {
			rows.Close()
			return snap, err
		}
		if !visible[l.PubKey] {
			continue
		}
		links = append(links, l.Link)
		if l.Ended == 0 {
			current = append(current, l)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return snap, err
	}
	lc := ownertrend.At(links, dayEnd)

	// Now: the public owner list's links and owners, and who owns what.
	owned := map[string]ownertrend.Ownership{}
	publicOwners := map[string]bool{}
	publicLinks := 0
	for _, l := range current {
		o := owned[l.PubKey]
		o.Owned = true
		o.Verified = o.Verified || l.Tier == ownertrend.TierVerified
		owned[l.PubKey] = o
		if l.public {
			publicLinks++
			publicOwners[l.AccountID] = true
		}
	}
	cov := ownertrend.CoverageOf(nodes, owned, nowMs, oc.th, observers)

	linkEdits, advertEdits, err := s.snapshotEdits(ctx, visible, dayStart, dayEnd)
	if err != nil {
		return snap, err
	}
	var accounts int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM accounts`).Scan(&accounts); err != nil {
		return snap, err
	}
	openObjections, err := s.countVisible(ctx, visible, `SELECT lower(l.pubkey) FROM link_objections o
		JOIN account_node_links l ON l.link_id = o.link_id WHERE o.status = 'open' LIMIT ?`)
	if err != nil {
		return snap, err
	}
	pendingPhotos, err := s.countVisible(ctx, visible, `SELECT lower(pubkey) FROM node_claim_photos WHERE status = 'pending' LIMIT ?`)
	if err != nil {
		return snap, err
	}

	snap.values = []int{
		lc.Links, lc.Verified, lc.SelfReported, lc.Manual, lc.AdminLogin, lc.Owners, lc.LinkedNodes,
		len(publicOwners), publicLinks, linkEdits, advertEdits,
		cov.ActiveRepeaters, cov.OwnedActiveRepeaters, cov.ActiveRooms, cov.OwnedActiveRooms, cov.VerifiedActive, cov.OwnedNotActive,
		accounts, openObjections, pendingPhotos,
	}
	if len(snap.values) != len(dbschema.OwnerSnapshotColumns) {
		return snap, fmt.Errorf("owner snapshot: %d values for %d columns", len(snap.values), len(dbschema.OwnerSnapshotColumns))
	}
	return snap, nil
}

// snapshotVisibleNodes reads the known nodes and keeps the visible ones:
// by key, and with what the coverage needs.
func (s *Store) snapshotVisibleNodes(ctx context.Context, vis ownertrend.Visibility) (map[string]bool, []ownertrend.Node, error) {
	// Names that can hide a node beyond its own: the inactive name while
	// the node has none, and the observers' names.
	extra := map[string][]string{}
	if len(vis.Prefixes()) > 0 {
		for _, q := range []string{
			`SELECT lower(i.public_key), COALESCE(i.name, '') FROM inactive_nodes i JOIN nodes n ON n.public_key = i.public_key
				WHERE COALESCE(n.name, '') = '' LIMIT ?`,
			`SELECT lower(id), COALESCE(name, '') FROM observers LIMIT ?`,
		} {
			rows, err := s.db.QueryContext(ctx, q, ownerSnapshotMaxRows)
			if err != nil {
				return nil, nil, fmt.Errorf("owner snapshot names: %w", err)
			}
			for rows.Next() {
				var pk, name string
				if err := rows.Scan(&pk, &name); err != nil {
					rows.Close()
					return nil, nil, err
				}
				extra[pk] = append(extra[pk], name)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return nil, nil, err
			}
		}
	}
	rows, err := s.db.QueryContext(ctx, `SELECT public_key, COALESCE(name, ''), COALESCE(role, ''), COALESCE(last_seen, '') FROM nodes LIMIT ?`, ownerSnapshotMaxRows)
	if err != nil {
		return nil, nil, fmt.Errorf("owner snapshot nodes: %w", err)
	}
	defer rows.Close()
	visible := map[string]bool{}
	var nodes []ownertrend.Node
	for rows.Next() {
		var pk, name, role, seen string
		if err := rows.Scan(&pk, &name, &role, &seen); err != nil {
			return nil, nil, err
		}
		pk = strings.ToLower(pk)
		if vis.Hidden(pk, append([]string{name}, extra[pk]...)...) {
			continue
		}
		visible[pk] = true
		n := ownertrend.Node{PubKey: pk, Role: role}
		n.LastSeenMs, n.Known = ownertrend.ParseSeen(seen)
		nodes = append(nodes, n)
	}
	return visible, nodes, rows.Err()
}

// snapshotObserverReports is the listed observers' last reports by key:
// the roster the server's observer credit reads (not inactive, not
// blacklisted).
func (s *Store) snapshotObserverReports(ctx context.Context, vis ownertrend.Visibility) (map[string]int64, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, COALESCE(last_seen, '') FROM observers WHERE inactive IS NULL OR inactive = 0 LIMIT ?`, ownerSnapshotMaxRows)
	if err != nil {
		return nil, fmt.Errorf("owner snapshot observers: %w", err)
	}
	defer rows.Close()
	out := map[string]int64{}
	for rows.Next() {
		var id, seen string
		if err := rows.Scan(&id, &seen); err != nil {
			return nil, err
		}
		if vis.ObserverBlacklisted(id) {
			continue
		}
		k, ok := ownertrend.ObserverKey(id)
		if !ok {
			continue
		}
		if ms, ok := ownertrend.ParseSeen(seen); ok {
			out[k] = ms
		}
	}
	return out, rows.Err()
}

// snapshotEdits counts the approved station edits made in [from, to) on
// visible nodes: at their edit time, as the M1 pass counts its activity.
func (s *Store) snapshotEdits(ctx context.Context, visible map[string]bool, from, to int64) (link, advert int, err error) {
	rows, err := s.db.QueryContext(ctx, `SELECT lower(pubkey), COALESCE(via, '') = 'link' FROM node_antenna_claims
		WHERE status IN ('approved', 'superseded') AND COALESCE(proven_at, created_at) >= ? AND COALESCE(proven_at, created_at) < ? LIMIT ?`,
		from, to, ownerSnapshotMaxRows)
	if err != nil {
		return 0, 0, fmt.Errorf("owner snapshot edits: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var pk string
		var viaLink bool
		if err := rows.Scan(&pk, &viaLink); err != nil {
			return 0, 0, err
		}
		if !visible[pk] {
			continue
		}
		if viaLink {
			link++
		} else {
			advert++
		}
	}
	return link, advert, rows.Err()
}

// countVisible counts the rows of q (one lower-case key a row, LIMIT ?) on
// visible nodes.
func (s *Store) countVisible(ctx context.Context, visible map[string]bool, q string) (int, error) {
	rows, err := s.db.QueryContext(ctx, q, ownerSnapshotMaxRows)
	if err != nil {
		return 0, fmt.Errorf("owner snapshot count: %w", err)
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err != nil {
			return 0, err
		}
		if visible[pk] {
			n++
		}
	}
	return n, rows.Err()
}

// snapshotOwners runs the snapshot from the account runner's prune, when
// owner accounts are on (main sets snapshot).
func (r *accountRunner) snapshotOwners(ctx context.Context) {
	if r.snapshot == nil {
		return
	}
	written, err := r.store.RunOwnerSnapshot(ctx, r.now(), *r.snapshot)
	if err != nil {
		log.Printf("[accounts] owner snapshot failed: %v", err)
	} else if written {
		log.Printf("[accounts] owner snapshot written")
	}
}
