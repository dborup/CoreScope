package account

// Station data through owner links (#1018 M2d).
//
// An owner linked to a repeater or room server (either tier) edits the
// node's station data (#1017: height, antenna, hardware, TX, power, …) from
// the account, with no advert claim: the server queues OpStationSet, and the
// ingestor checks the link and writes one node_antenna_claims row per edit
// with account_id, link_id and via = 'link', in one transaction. A direct
// advert claim (#789/#898) stays exactly as it was (via = 'advert' or NULL).
//
// Order: last write wins by edit time, created_at (the server's clock when
// it queued the edit), then request_id: an edit the ingestor applies after a
// newer one never takes a part from it.
//
// Approval (owner decisions 7 of 2026-11-28 and 2026-12-02):
//   - structured fields from any linked owner, verified or self-reported,
//     are approved at once (approved_by 'auto'; a clear-only edit 'owner');
//   - free text (a new contactPublic or a new hardware model under "other")
//     waits for the administrator for everyone: the edit is split into the
//     structured part, approved now, and the whole edit, waiting for review;
//   - a new co-owner of a node that already had another owner is on
//     probation for ProbationHours, and an owner with an open objection
//     against their link waits for the administrator's decision: every edit
//     of theirs goes to review whole. Both protect the owners who were there
//     first, and both apply to self-reported owners exactly as to verified
//     ones.

import (
	"crypto/sha256"
	"encoding/hex"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// OpStationSet edits the station data of PubKey through the sender's link.
const OpStationSet = "station-set"

// How a claim row came: an advert claim (the code in the name) or an
// owner's edit through an account link. Older rows have NULL: an advert.
const (
	ViaAdvert = "advert"
	ViaLink   = "link"
)

// Bounds of the station edits.
const (
	// DefaultProbationHours is a new co-owner's probation; MaxProbationHours
	// bounds it. The default is 0 (off): owners keep it easy, and an operator
	// turns the mechanism on with probationHours (e.g. 72).
	DefaultProbationHours = 0
	MaxProbationHours     = 720
	// MaxStationEditsPerNodePerDay bounds the claim rows link edits add for
	// one node in 24 h, all owners together, on top of the account write
	// windows: the table stays bounded by it and the claim retention.
	MaxStationEditsPerNodePerDay = 100
	// MaxHistoryEntries bounds GET /api/account/nodes/{pubkey}/history.
	MaxHistoryEntries = 50
)

// ProbationSQL is 1 when link ?1 is on probation at ?2 (Unix ms) with a
// window of ?3 ms: it is younger than the window, and another account had a
// link to the node, of either tier, that was made before it and had not
// ended when it came. The server shows it, the ingestor decides by it.
const ProbationSQL = `SELECT EXISTS(SELECT 1 FROM account_node_links l
	JOIN account_node_links o ON o.pubkey = l.pubkey AND o.account_id != l.account_id
	WHERE l.link_id = ?1 AND ?2 - l.created_at < ?3
	  AND o.created_at < l.created_at AND (o.ended_at IS NULL OR o.ended_at > l.created_at))`

// ObjectedSQL is 1 when link ?1 has an open objection.
const ObjectedSQL = `SELECT EXISTS(SELECT 1 FROM link_objections WHERE link_id = ?1 AND status = 'open')`

// ReviewClaimID is the id of the review row of edit requestID: the whole
// edit, when its free text waits for the administrator while its
// structured part is approved. Derived, so a replayed command finds it.
func ReviewClaimID(requestID string) string {
	h := sha256.Sum256([]byte(requestID + ":review"))
	return hex.EncodeToString(h[:16])
}

// probationLimit resolves probationHours: nil or out of range is the default
// (0, off); a value from 1 to MaxProbationHours turns probation on.
func probationLimit(p *int) time.Duration {
	h := DefaultProbationHours
	if p != nil && *p >= 0 && *p <= MaxProbationHours {
		h = *p
	}
	return time.Duration(h) * time.Hour
}

// validStationEdit accepts an edit with at least one valid part.
func validStationEdit(e *antennaclaim.Edit) bool { return e != nil && e.Validate() == nil }
