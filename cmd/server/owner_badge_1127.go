package main

// #1127 M1 — the owner badge: ownerTier and ownerSince on the node detail
// and on every row of the bulk node list, ownerName on the node detail.
//
// Owner decision of 2026-12-03 on #1127: a node with an active verified link
// is "verified" (its advert carried the owner's code: control proven); one
// with only self-reported links (the one-click admin login, #1018 M2b) is
// "self_reported"; a node with no active link has neither field. Ended
// links (left, removed, evicted, upgraded) never count. ownerSince is the
// creation time of the oldest active link of the node's tier.
//
// The owner name ("Owned by …") comes only from the contact text of the
// station claim GET /api/nodes/{pubkey}/station serves for the node, when
// the account that saved it through a link has an active link on this node
// opted in to the public owner list under its own label
// (account.ConsentOwnerList, #1114 M2). The #1114 owner list's rule.
//
// Performance: one indexed query (idx_links_node_active) reads every node's
// tier into a snapshot refreshed every ownerHeightsTTL; the node list joins
// it in memory, so a page of any size costs no query, and the node page
// one map lookup. Hidden identities (#1023: node and observer blacklist,
// hidden-name prefixes on stored, inactive and observer names) never get
// the fields; the check runs on every answer with the names the snapshot
// read, so a blacklist or a new hidden prefix applies at once.

import (
	"context"
	"database/sql"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/dhm"
)

// The node fields of the owner badge.
const (
	nodeFieldOwnerTier  = "ownerTier"
	nodeFieldOwnerSince = "ownerSince"
	nodeFieldOwnerName  = "ownerName"
)

// nodeOwnerBadge is one node of the owner-badge snapshot.
type nodeOwnerBadge struct {
	tier  string   // account.TierVerified or account.TierSelfReported
	since int64    // ms: the oldest active link of tier
	names []string // the names the hidden-identity check needs
	// listAccounts: the accounts with an active link on the node opted in
	// to the public owner list (account.ConsentOwnerList). Internal only.
	listAccounts []string
}

// readOwnerBadges reads the tier of every node with an active link: one
// query on idx_links_node_active, plus the hidden-name lookup when hidden
// prefixes are set. Bounded by maxOwnerHeights. A missing table (an
// ingestor older than #1018) is no owners.
func (s *Server) readOwnerBadges(ctx context.Context) (map[string]nodeOwnerBadge, error) {
	rows, err := queryLinks(ctx, s.accountsSvc().db, `SELECT l.pubkey, MAX(l.tier = 'verified'),
		MIN(CASE WHEN l.tier = 'verified' THEN l.created_at END), MIN(l.created_at), COALESCE(n.name, ''),
		COALESCE(GROUP_CONCAT(CASE WHEN l.show_public = 1 AND `+linkConsentCol+` >= ?2 THEN l.account_id END, ' '), '')
		FROM account_node_links l LEFT JOIN nodes n ON n.public_key = l.pubkey
		WHERE l.status = 'active'
		GROUP BY l.pubkey LIMIT ?1`, maxOwnerHeights, account.ConsentOwnerList)
	if isMissingAccountTable(err) {
		return map[string]nodeOwnerBadge{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]nodeOwnerBadge{}
	keys := []string{}
	for rows.Next() {
		var pk, name, listed string
		var verified bool
		var verifiedSince sql.NullInt64
		var oldest int64
		if err := rows.Scan(&pk, &verified, &verifiedSince, &oldest, &name, &listed); err != nil {
			return nil, err
		}
		pk = strings.ToLower(pk)
		b := nodeOwnerBadge{tier: account.TierSelfReported, since: oldest, names: []string{name}, listAccounts: strings.Fields(listed)}
		if verified && verifiedSince.Valid {
			b.tier, b.since = account.TierVerified, verifiedSince.Int64
		}
		out[pk] = b
		keys = append(keys, pk)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	hidden, err := s.lookupHiddenIdentityNames(ctx, keys)
	if err != nil {
		return nil, err
	}
	for pk, names := range hidden {
		if b, ok := out[pk]; ok {
			b.names = append(b.names, names...)
			out[pk] = b
		}
	}
	return out, nil
}

// ownerBadges is the snapshot, or nil with accounts off.
func (s *Server) ownerBadges(ctx context.Context) map[string]nodeOwnerBadge {
	a := s.accountsSvc()
	if !a.enabled || a.db == nil {
		return nil
	}
	return a.ownerBadges.get(ctx, a.now, "owner badges", s.readOwnerBadges)
}

// ownerBadgeFor is pk's badge from snap; false when the node has no active
// link or is a hidden identity.
func (s *Server) ownerBadgeFor(snap map[string]nodeOwnerBadge, pk string) (nodeOwnerBadge, bool) {
	b, ok := snap[strings.ToLower(pk)]
	if !ok || identityHidden(s.cfg, pk, b.names...) {
		return nodeOwnerBadge{}, false
	}
	return b, true
}

// applyOwnerBadge sets the badge fields on a node object.
func applyOwnerBadge(node jsonObject, b nodeOwnerBadge) {
	node[nodeFieldOwnerTier] = b.tier
	node[nodeFieldOwnerSince] = time.UnixMilli(b.since).UTC().Format(time.RFC3339)
}

// enrichNodesWithOwnerBadges adds the badge to every node of a list page
// from one snapshot read: no query per node.
func (s *Server) enrichNodesWithOwnerBadges(ctx context.Context, nodes []jsonObject) {
	if len(nodes) == 0 {
		return
	}
	snap := s.ownerBadges(ctx)
	if len(snap) == 0 {
		return
	}
	for _, node := range nodes {
		pk, _ := node["public_key"].(string)
		if b, ok := s.ownerBadgeFor(snap, pk); ok {
			applyOwnerBadge(node, b)
		}
	}
}

// enrichNodeDetailWithOwnerBadge adds the badge and, when allowed, the
// owner's public name to the node detail of pk.
func (s *Server) enrichNodeDetailWithOwnerBadge(ctx context.Context, node jsonObject, pk string) {
	b, ok := s.ownerBadgeFor(s.ownerBadges(ctx), pk)
	if !ok {
		return
	}
	applyOwnerBadge(node, b)
	if name := s.ownerPublicName(ctx, node, pk, b); name != "" {
		node[nodeFieldOwnerName] = name
	}
}

// ownerPublicName is the contact text of the station claim the node's
// /station serves, when its author's link on the node is opted in to the
// public owner list; "" otherwise.
func (s *Server) ownerPublicName(ctx context.Context, node jsonObject, pk string, b nodeOwnerBadge) string {
	if len(b.listAccounts) == 0 {
		return ""
	}
	lat, okLat := node["lat"].(float64)
	lon, okLon := node["lon"].(float64)
	if !okLat || !okLon || (lat == 0 && lon == 0) {
		return ""
	}
	c := s.antennaClaims()
	if c == nil || c.db == nil {
		return ""
	}
	st, _, ok := c.shownStation(ctx, strings.ToLower(pk), dhm.LatLon{Lat: lat, Lon: lon})
	if !ok || st.via != "link" {
		return ""
	}
	for _, aid := range b.listAccounts {
		if aid == st.accountID {
			return strings.TrimSpace(st.details.ContactPublic)
		}
	}
	return ""
}
