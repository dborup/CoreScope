package antennaclaim

// Station photos (#1017 M5): an owner adds up to MaxApprovedPerNode photos
// of the installation to a claim that sets station details. Photos are
// not approved automatically, whatever autoApproveProven and
// autoApproveDetails say: an administrator's decision shows one. The one
// exception is the operator's own photo switch autoApproveVerified (#1304
// M4, off by default): see PhotoConfig.
//
// Several photos per node (#1304 M1): a node holds up to MaxPendingPerNode
// photos waiting for review, each reviewed on its own; a new upload adds
// one and never replaces one. The approved photos have an order
// (node_claim_photos.position, PhotoOrderSQL) and the first is the
// node's primary photo: the cover of the Map popup and the share card.
//
// Who writes what (#1283):
//   - the read-only server decodes and re-encodes the upload in memory and
//     writes the two JPEG files only under PhotoDir/inbox/<photoId>/, then
//     queues an OpPhotoSubmit command in the claim queue;
//   - the ingestor re-checks the claim, the files and the caps, moves the
//     directory to PhotoDir/<photoId>/ and owns the node_claim_photos row,
//     every deletion and the orphan sweep.
//
// Paths are never built from user input: a photo id is server-generated,
// exactly 16 lowercase hex characters (ValidPhotoID), and the file names are
// the constants below.

import (
	"path/filepath"
	"time"
)

// PhotoDirName is the photo store next to the database; PhotoInboxName the
// server's only writable directory inside it.
const (
	PhotoDirName   = "station-photos"
	PhotoInboxName = "inbox"
	PhotoFullName  = "full.jpg"
	PhotoThumbName = "thumb.jpg"
)

// PhotoDir returns the photo store for a database path.
func PhotoDir(dbPath string) string {
	return filepath.Join(filepath.Dir(dbPath), PhotoDirName)
}

// Photo operations, in the claim queue. OpPhotoSubmit's request id is the
// photo id, so the owner polls one id.
//
// #1304 M2: a verified owner manages the node's photos with the three
// owner ops (PhotoOwnerOp), each carrying the account, its session
// generation and the node (PubKey); the ingestor re-checks the link
// (PhotoOwnerLinkSQL). The administrator approves the pending photos of
// one node that the review page showed with OpPhotoApproveNode.
const (
	OpPhotoSubmit  = "photo-submit"  // server: files are in the inbox
	OpPhotoApprove = "photo-approve" // admin: pending → approved
	OpPhotoReject  = "photo-reject"  // admin: pending or approved → deleted
	// OpPhotoOrder: PhotoIDs are exactly the node's approved photos, in
	// the new order; the first becomes the primary. "Set primary" is the
	// order with that photo first.
	OpPhotoOrder = "photo-order"
	// OpPhotoPrimaryOnApprove sets "make primary when approved"
	// (PrimaryOnApprove) on the node's pending photo PhotoID.
	OpPhotoPrimaryOnApprove = "photo-primary-on-approve"
	// OpPhotoRemove deletes the node's pending or approved photo PhotoID,
	// row and files.
	OpPhotoRemove = "photo-remove"
	// OpPhotoApproveNode (admin) approves the pending photos PhotoIDs of
	// node PubKey whose claim is servable, in upload order: the photos the
	// administrator saw. Any other pending photo stays pending.
	OpPhotoApproveNode = "photo-approve-node"
)

// NoShownPhotoPendingRefusal is the refusal of OpPhotoApproveNode when none
// of its PhotoIDs is a pending photo of the node any more: the server's 409
// and the ingestor's answer.
const NoShownPhotoPendingRefusal = "none of the photos shown waits for review any more"

// PhotoOwnerOp reports whether op is one of a verified owner's photo
// management ops (#1304 M2).
func PhotoOwnerOp(op string) bool {
	return op == OpPhotoOrder || op == OpPhotoPrimaryOnApprove || op == OpPhotoRemove
}

// Photo statuses, as stored in node_claim_photos.status. A rejected photo
// is deleted; PhotoRejected is only a command result, as are PhotoOrdered
// and PhotoRemoved (#1304 M2, an owner's order change and removal).
const (
	PhotoPending  = "pending"
	PhotoApproved = "approved"
	PhotoRejected = "rejected"
	PhotoOrdered  = "ordered"
	PhotoRemoved  = "removed"
)

// PhotoStatuses lists the stored photo statuses.
var PhotoStatuses = []string{PhotoPending, PhotoApproved}

// Bounds of a stored photo: the server's re-encode output, re-checked by the
// ingestor and by the table's CHECKs.
const (
	// PhotoFullMaxPx and PhotoThumbMaxPx bound the long edge.
	PhotoFullMaxPx  = 1600
	PhotoThumbMaxPx = 480
	// PhotoFullQuality and PhotoThumbQuality are the first JPEG qualities
	// tried; PhotoMinQuality the lowest the server steps down to before it
	// refuses a photo that does not fit MaxPhotoStoredBytes.
	PhotoFullQuality  = 80
	PhotoThumbQuality = 75
	PhotoMinQuality   = 50
	// MaxPhotoStoredBytes bounds both files of one photo together.
	MaxPhotoStoredBytes = 1 << 20
	// MaxPhotoSidePx bounds each side of an upload, before decoding.
	MaxPhotoSidePx = 8192
	// PhotoInboxTTL is how long an inbox entry may wait before the sweep
	// removes it.
	PhotoInboxTTL = 24 * time.Hour
)

// PhotoOrderSQL is the ORDER BY of a node's approved photos (#1304 M1),
// shared by the server's /station list and the ingestor's eviction so
// both name the same primary: the lowest position, then the approval
// time, then the id. alias qualifies the columns ("p" → "p.position");
// "" leaves them bare. Positions only order: gaps and negatives are fine.
func PhotoOrderSQL(alias string) string {
	if alias != "" {
		alias += "."
	}
	return alias + "position, " + alias + "reviewed_at, " + alias + "photo_id"
}

// PhotoOrderMatches reports whether order names exactly the photos in
// approved, each once, in any order: what an owner's OpPhotoOrder must
// send (#1304 M2). The server's 409 and the ingestor's refusal both use
// it, so they agree.
func PhotoOrderMatches(order, approved []string) bool {
	if len(order) != len(approved) {
		return false
	}
	left := make(map[string]bool, len(approved))
	for _, id := range approved {
		left[id] = true
	}
	for _, id := range order {
		if !left[id] {
			return false
		}
		delete(left, id)
	}
	return true
}

// ValidPhotoID accepts a photo id: exactly 16 lowercase hex characters, as
// channelregistry.NewID makes them.
func ValidPhotoID(id string) bool { return len(id) == 16 && validID(id) }

// PhotoFiles describes the two files of one photo, as the server wrote them
// to the inbox. The ingestor re-reads the files and refuses the photo when
// anything differs.
type PhotoFiles struct {
	FullSHA256  string `json:"fullSha256"`
	ThumbSHA256 string `json:"thumbSha256"`
	FullBytes   int    `json:"fullBytes"`
	ThumbBytes  int    `json:"thumbBytes"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	ThumbWidth  int    `json:"thumbWidth"`
	ThumbHeight int    `json:"thumbHeight"`
}

// Valid checks f against the stored-photo bounds.
func (f PhotoFiles) Valid() bool {
	return validSHA256(f.FullSHA256) && validSHA256(f.ThumbSHA256) &&
		f.FullBytes > 0 && f.ThumbBytes > 0 && f.FullBytes+f.ThumbBytes <= MaxPhotoStoredBytes &&
		validPhotoDims(f.Width, f.Height, PhotoFullMaxPx) && validPhotoDims(f.ThumbWidth, f.ThumbHeight, PhotoThumbMaxPx)
}

func validPhotoDims(w, h, maxPx int) bool { return w >= 1 && h >= 1 && w <= maxPx && h <= maxPx }

func validSHA256(s string) bool { return len(s) == 64 && validID(s) }

// StationPhoto is the public face of an approved photo, served by
// GET /api/nodes/{pubkey}/station. It is filled by the server's snapshot,
// never part of DetailsInput. The files are
// /api/nodes/{pubkey}/photo/{id}.jpg?size=thumb|full.
type StationPhoto struct {
	ID         string `json:"id"`
	Width      int    `json:"width"`
	Height     int    `json:"height"`
	ApprovedAt int64  `json:"approvedAt"`
	// Primary (#1304 M1) marks the first photo in the owner's order, the
	// one coverPhotoId names; absent on the others.
	Primary bool `json:"primary,omitempty"`
	// AutoApproved (#1304 M4) marks an approval nobody reviewed. Never
	// serialised: the server only uses it for the image's cache lifetime.
	AutoApproved bool `json:"-"`
}

// PhotoLiveSQL is true for a claim whose photos may exist: one that sets
// details and is proven, or approved with its details in force. Every other
// claim's photos are deleted, by the transition that ended it and by the
// sweep at every prune.
const PhotoLiveSQL = `(details_op = 'set' AND (status = 'proven' OR (status = 'approved' AND details_in_force = 1)))`

// PhotoServableSQL is true for the claim whose photos can be approved and
// shown: approved, its details set and in force.
const PhotoServableSQL = `(details_op = 'set' AND status = 'approved' AND details_in_force = 1)`

// PhotoUploadSQL is true for a claim an owner may add a photo to: live, and
// proven at or after the one argument (now minus the upload window, ms).
const PhotoUploadSQL = `(` + PhotoLiveSQL + ` AND proven_at IS NOT NULL AND proven_at >= ?)`

// PhotoOwnerUploadSQL (#1145) is true for the claim a signed-in owner may
// add a photo to, with no upload window: its details are in force
// (PhotoServableSQL), account ?1, with session generation ?2, has an
// active verified link to its node, and no claim that sets or clears the
// node's details waits for the administrator, whoever made it
// (ownerDetailsHeldWhere). The anonymous route keeps PhotoUploadSQL and its
// window.
const PhotoOwnerUploadSQL = `(` + PhotoServableSQL + ` AND EXISTS(SELECT 1 FROM account_node_links l
	JOIN accounts a ON a.account_id = l.account_id
	WHERE l.account_id = ? AND a.session_gen = ? AND l.pubkey = node_antenna_claims.pubkey
	  AND ` + photoOwnerLinkWhere + `)
	AND NOT EXISTS(SELECT 1 FROM node_antenna_claims h WHERE h.pubkey = node_antenna_claims.pubkey AND ` + ownerDetailsHeldWhere + `))`

// photoOwnerLinkWhere is who may add and manage a node's photos as an
// owner: a link l that is active and verified (#1145; #1304 Q6, any
// verified co-owner, never a self-reported one).
const photoOwnerLinkWhere = `l.status = 'active' AND l.tier = 'verified'`

// PhotoOwnerLinkSQL (#1304 M2) is the ingestor's check of an owner op:
// the link through which account ?1, at session generation ?2, owns node
// ?3 by photoOwnerLinkWhere. No row refuses the op. It is the owner part
// of PhotoOwnerUploadSQL; the management ops need no details in force.
const PhotoOwnerLinkSQL = `SELECT l.link_id FROM account_node_links l JOIN accounts a ON a.account_id = l.account_id
	WHERE l.account_id = ? AND a.session_gen = ? AND l.pubkey = ? AND ` + photoOwnerLinkWhere

// ownerDetailsHeldWhere (review PR#1148 G1) is true for a claim row h that
// sets or clears station details and waits for the administrator: proven,
// not yet decided. That is an owner's link edit under probation or an
// open objection (cmd/ingestor/accounts_station.go), or an advert claim
// (with autoApproveDetails off, the default). Approving it replaces the
// details in force, and with them (no photo "keep") their photos: an
// owner photo added to those details meanwhile would be lost without a
// word. Owner decisions: per node, whoever made the held edit, this owner
// or a co-owner (2026-12-04), and held advert claims too (2026-12-05). The
// author of a held edit can add the photo to it (its claim-id route);
// anyone can after the decision.
const ownerDetailsHeldWhere = `h.status = 'proven' AND h.details_op IS NOT NULL`

// OwnerPhotoHeldRefusal is the owner's words for that refusal, from the
// server (409) and the ingestor alike. It names no other owner.
const OwnerPhotoHeldRefusal = "station details for this node wait for the administrator: a photo can be added once they are decided"

// OwnerDetailsHeldSQL is the read-only server's pre-check of the same rule:
// one row, true while such a claim of node ?1 waits.
const OwnerDetailsHeldSQL = `SELECT EXISTS(SELECT 1 FROM node_antenna_claims h WHERE h.pubkey = ? AND ` + ownerDetailsHeldWhere + `)`

// ownerAccountIDLen is an account id's length (account.IDLen; this package
// cannot import account, which imports it).
const ownerAccountIDLen = 32

// Photo defaults (owner decisions 14 and 16 of 2026-11-29; #1304 Q1 of
// 2026-12-15: 5 pending and 8 approved per node) and the bounds an
// operator value must stay within; a value outside is the default.
const (
	DefaultPhotoMaxApprovedPerNode  = 8
	MaxPhotoMaxApprovedPerNode      = 10
	DefaultPhotoMaxPendingPerNode   = 5
	MaxPhotoMaxPendingPerNode       = 10
	DefaultPhotoMaxPending          = 32
	MaxPhotoMaxPending              = 1024
	DefaultPhotoMaxStoreMiB         = 512
	MaxPhotoMaxStoreMiB             = 65536
	DefaultPhotoMaxUploadMiB        = 8
	MaxPhotoMaxUploadMiB            = 16
	DefaultPhotoMaxMegapixels       = 16
	MaxPhotoMaxMegapixels           = 16
	DefaultPhotoUploadsPerHourPerIP = 10
	MaxPhotoUploadsPerHourPerIP     = 1000
	DefaultPhotoUploadWindowDays    = 7
	MaxPhotoUploadWindowDays        = 90
)

// PhotoConfig is antennaClaims.photos in config.json, read by the server and
// the ingestor. Operator config only, not the customizer.
type PhotoConfig struct {
	// Enabled is on by default (owner decision 16); it takes effect only
	// with enabled, detailsEnabled and a strong apiKey. Every photo is
	// still reviewed by an administrator.
	Enabled             *bool `json:"enabled,omitempty"`
	MaxApprovedPerNode  int   `json:"maxApprovedPerNode,omitempty"`
	MaxPendingPerNode   int   `json:"maxPendingPerNode,omitempty"`
	MaxPending          int   `json:"maxPending,omitempty"`
	MaxStoreMiB         int   `json:"maxStoreMiB,omitempty"`
	MaxUploadMiB        int   `json:"maxUploadMiB,omitempty"`
	MaxMegapixels       int   `json:"maxMegapixels,omitempty"`
	UploadsPerHourPerIP int   `json:"uploadsPerHourPerIP,omitempty"`
	UploadWindowDays    int   `json:"uploadWindowDays,omitempty"`
	// AutoApproveVerified (#1304 M4) approves, without an administrator, an
	// upload by a verified owner through the account route, unless the
	// node or a companion of the account is blacklisted, the link is on
	// probation or has an open objection, or maxApprovedPerNode photos
	// of the node were auto-approved in the last PhotoAutoApproveWindow
	// (cmd/ingestor). Off by default; read by its exact spelling only
	// (ApplyPhotoGate). Every cap still applies first.
	AutoApproveVerified bool `json:"autoApproveVerified,omitempty"`
}

// PhotoAutoApproveWindow is the window of the per-node auto-approve cap
// (#1304 Q9): at most maxApprovedPerNode auto-approvals per node in it.
const PhotoAutoApproveWindow = 24 * time.Hour

// PhotoAutoApproveRequested reports whether the operator switched
// autoApproveVerified on. It takes effect only while photos are on
// (PhotosRequested). Safe on a nil *Config.
func (c *Config) PhotoAutoApproveRequested() bool {
	return c != nil && c.Photos != nil && c.Photos.AutoApproveVerified
}

// PhotoLimits are the resolved photo limits.
type PhotoLimits struct {
	MaxApprovedPerNode  int
	MaxPendingPerNode   int
	MaxPending          int
	MaxStoreBytes       int64
	MaxUploadBytes      int64
	MaxPixels           int
	UploadsPerHourPerIP int
	UploadWindow        time.Duration
}

// PhotoLimits resolves the photo limits. Safe on a nil *Config.
func (c *Config) PhotoLimits() PhotoLimits {
	var in PhotoConfig
	if c != nil && c.Photos != nil {
		in = *c.Photos
	}
	return PhotoLimits{
		MaxApprovedPerNode:  bounded(in.MaxApprovedPerNode, MaxPhotoMaxApprovedPerNode, DefaultPhotoMaxApprovedPerNode),
		MaxPendingPerNode:   bounded(in.MaxPendingPerNode, MaxPhotoMaxPendingPerNode, DefaultPhotoMaxPendingPerNode),
		MaxPending:          bounded(in.MaxPending, MaxPhotoMaxPending, DefaultPhotoMaxPending),
		MaxStoreBytes:       int64(bounded(in.MaxStoreMiB, MaxPhotoMaxStoreMiB, DefaultPhotoMaxStoreMiB)) << 20,
		MaxUploadBytes:      int64(bounded(in.MaxUploadMiB, MaxPhotoMaxUploadMiB, DefaultPhotoMaxUploadMiB)) << 20,
		MaxPixels:           bounded(in.MaxMegapixels, MaxPhotoMaxMegapixels, DefaultPhotoMaxMegapixels) * 1_000_000,
		UploadsPerHourPerIP: bounded(in.UploadsPerHourPerIP, MaxPhotoUploadsPerHourPerIP, DefaultPhotoUploadsPerHourPerIP),
		UploadWindow:        time.Duration(bounded(in.UploadWindowDays, MaxPhotoUploadWindowDays, DefaultPhotoUploadWindowDays)) * 24 * time.Hour,
	}
}

// bounded is v when 0 < v <= hi, else def.
func bounded(v, hi, def int) int {
	if v <= 0 || v > hi {
		return def
	}
	return v
}

// PhotosRequested reports whether the operator left station photos on:
// claims and details switched on, and antennaClaims.photos.enabled not
// false. Callers must additionally require a strong admin API key.
func (c *Config) PhotosRequested() bool {
	if !c.SubmissionsRequested() || !c.DetailsRequested() {
		return false
	}
	return c.Photos == nil || c.Photos.Enabled == nil || *c.Photos.Enabled
}

// ApplyPhotoGate sets antennaClaims.photos.enabled and (#1304 M4)
// autoApproveVerified from get, which returns the JSON boolean at a path of
// canonical, exact-case keys or nil when it is missing (configkey.Doc.Bool).
// The photo gate is on by default, so only a canonical false turns it off;
// the auto-approve switch is off by default, so only a canonical true turns
// it on. `Enabled: false` or `AutoApproveVerified: true` are ignored like
// the other gates' case variants (#884).
func (c *Config) ApplyPhotoGate(get func(path ...string) *bool) {
	if c == nil {
		return
	}
	b := get("antennaClaims", "photos", "enabled")
	auto := get("antennaClaims", "photos", "autoApproveVerified")
	if c.Photos == nil {
		if b == nil && (auto == nil || !*auto) {
			return
		}
		c.Photos = &PhotoConfig{}
	}
	c.Photos.Enabled = b
	c.Photos.AutoApproveVerified = auto != nil && *auto
}
