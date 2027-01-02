package account

// Node links (#1018 M2a): verified, manual linking of repeaters and room
// servers to an owner account, with co-owners, notices to the existing
// owners, objections to the administrator and the administrator's removal.
//
// The proof is the M1 sign-in rule applied to the node: the server issues
// one random code for up to MaxNodesPerCode nodes of one account; the owner
// puts it in each node's name and sends an advert from each; the ingestor
// proves a node when a new, signature-valid advert of that node, newer than
// the last one applied for it (#1050), carries the code in the on-air part
// of its name. A repeater or room advert links (owner decision 2026-11-29
// question 15 adds rooms), and a companion's advert when the companion is a
// Scout (scout.go, owner decision 2026-12-31); a plain companion is an
// identity, not a node to own. The CLI commands that set the name and send
// the advert are `set name` (firmware src/helpers/CommonCLI.cpp:523-530,
// refusing the characters isValidName lists at :22-28) and `advert`, a
// flood advert (:195-198). A companion Scout sends its flood advert from
// its app connection (examples/companion_radio/MyMesh.cpp,
// CMD_SEND_SELF_ADVERT with 1); the proof does not read the route type.
//
// Co-owners (owner decision 2026-11-29, replacing decision 5): a node has
// at most MaxOwnersPerNode active links of either tier. A new proof adds an
// owner and never removes a verified one; at the cap it evicts the newest
// self-reported link, or is refused when there is none. No owner can remove
// another: an owner leaves (OpLeave names the node, never a link), and only
// the administrator removes (OpAdminLinkRemove) or upholds an objection
// (OpAdminObjectionDecide). The existing owners get a notice; a verified
// owner who was linked before the new one may object within ObjectionDays.

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// Node-link operations.
const (
	OpLink              = "link"               // one code for PubKeys: pending until each node's advert proves it
	OpLinkAdminLogin    = "link-admin-login"   // PubKey: the account logged in to it as admin (M2b one-click), self-reported
	OpLeave             = "leave"              // end the sender's own link to PubKey
	OpLinkVisibility    = "link-visibility"    // opt in or out of showing the link publicly (ShowPublic, under the label Consent names)
	OpNoticesRead       = "notices-read"       // mark notices up to NoticeID read
	OpObject            = "object"             // object to another owner's link (LinkID) to the administrator
	OpObjectionWithdraw = "objection-withdraw" // withdraw the sender's own open objection
	// Administrator ops: no account, queued only behind requireAPIKey.
	OpAdminLinkRemove      = "admin-link-remove"      // end LinkID (ended_by admin)
	OpAdminObjectionDecide = "admin-objection-decide" // uphold or dismiss ObjectionID
)

// Visibility consent (#1114 owner decision on the #1115 review): the label
// an opt-in (OpLinkVisibility, ShowPublic true) was given under, stored as
// account_node_links.show_public_consent. Every opt-in given before the
// column existed is ConsentNodeCount. An opt-out stores ConsentNodeCount.
const (
	// ConsentNodeCount: "Show 'N verified owners' on the node page". It
	// counts the link in the node page's verified-owner count only.
	ConsentNodeCount = 0
	// ConsentOwnerList: "Show me as an owner of this node publicly (owner
	// list and the node page count)". It also lists the link, and lets its
	// node name the owner, in the public owner list.
	ConsentOwnerList = 1
)

// ValidConsent reports whether consent is a known label for showPublic: an
// opt-out carries none.
func ValidConsent(showPublic bool, consent int) bool {
	if !showPublic {
		return consent == ConsentNodeCount
	}
	return consent == ConsentNodeCount || consent == ConsentOwnerList
}

// ProofKindLink is account_proofs.kind of a node-link code.
const ProofKindLink = "link"

// Link tiers. A code proven by the node's advert is verified; an admin
// login to the node (OpLinkAdminLogin, the one-click flow, owner decision
// 2026-12-02) is self-reported: the server cannot check it, the browser
// reports it.
const (
	TierVerified     = "verified"
	TierSelfReported = "self_reported"
)

// Link methods.
const (
	MethodManual     = "manual"      // the owner set the name and sent the advert (M2a)
	MethodBrowser    = "browser"     // reserved: a code typed in by a browser (unused since 2026-12-02)
	MethodAdminLogin = "admin_login" // self-reported: an admin login to the node (OpLinkAdminLogin)
)

// The node's ACL role in a login answer's permissions byte: the low two
// bits (firmware src/helpers/ClientACL.h:7-11). The companion passes the
// node's byte on as PUSH_CODE_LOGIN_SUCCESS[12] (examples/companion_radio/
// MyMesh.cpp:686-701).
const (
	PermACLRoleMask = 3
	PermACLAdmin    = 3
)

// AdminPerms reports whether p is a permissions byte with the admin role.
func AdminPerms(p int) bool { return p >= 0 && p <= 255 && p&PermACLRoleMask == PermACLAdmin }

// validByte accepts nil or 0–255: a byte the firmware reported.
func validByte(p *int) bool { return p == nil || (*p >= 0 && *p <= 255) }

// Link statuses and who ended a link.
const (
	LinkActive   = "active"
	LinkLeft     = "left"     // the owner left
	LinkRemoved  = "removed"  // the administrator removed it
	LinkEvicted  = "evicted"  // a verified proof at the cap replaced this self-reported link
	LinkUpgraded = "upgraded" // the same account proved it: a verified link replaced it

	EndedByOwner         = "owner"
	EndedByAdmin         = "admin"
	EndedByVerifiedAtCap = "verified_at_cap"
	EndedByUpgrade       = "upgrade"
)

// Notice kinds (account_notices.kind).
const (
	NoticeCoOwnerAdded       = "co_owner_added"
	NoticeCoOwnerLeft        = "co_owner_left"
	NoticeLinkRemovedByAdmin = "link_removed_by_admin"
	NoticeEvictedAtCap       = "evicted_at_cap"
	NoticeObjectionOpened    = "objection_opened"
	NoticeObjectionDecided   = "objection_decided"
)

// Objection reasons and statuses.
const (
	ObjectionNotAnOwner      = "not_an_owner"
	ObjectionDefaultPassword = "default_password"
	ObjectionOther           = "other"

	ObjectionOpen      = "open"
	ObjectionUpheld    = "upheld"
	ObjectionDismissed = "dismissed"
	ObjectionWithdrawn = "withdrawn"
)

// Link-proof refusals (account_proofs.refusal): a proof that came, but
// could not add the owner.
const (
	RefusalCap  = "cap"  // the node had MaxOwnersPerNode owners and no self-reported link to evict
	RefusalRate = "rate" // the node had NewOwnersPerNodePerDay new owners in the last 24 h
)

// Bounds of the node-link rules.
const (
	HardMaxOwnersPerNode = 20
	HardMaxNodesPerCode  = 50
	HardMaxLinkedNodes   = 1000
	MaxObjectionDays     = 365
	// MaxObjectionNoteRunes caps the note an objection may carry; only the
	// administrator sees it.
	MaxObjectionNoteRunes = 200
	// MaxPendingLinksPerNode bounds unproven link codes per node, all
	// accounts together, so nobody can crowd out the owner's.
	MaxPendingLinksPerNode = 4
	// MaxPendingLinks bounds unproven link codes in all.
	MaxPendingLinks = 4096
	// MaxOpenObjectionsPerAccount bounds one account's open objections.
	MaxOpenObjectionsPerAccount = 10
	// MaxNoticesPerAccount and NoticeRetention bound the notices.
	MaxNoticesPerAccount = 200
	NoticeRetentionDays  = 180
	// LinkHistoryRetentionDays keeps an ended link and a decided objection
	// for the administrator this long after it ended.
	LinkHistoryRetentionDays = 180
	// LinkCodeHours is a link code's lifetime: the owner may need to reach
	// the node first.
	LinkCodeHours = 24

	DefaultMaxOwnersPerNode        = 5
	DefaultObjectionDays           = 30
	DefaultMaxNodesPerCode         = 20
	DefaultMaxLinkedNodes          = 200
	DefaultLinkCodesPerHourPerAcct = 30
	DefaultNewOwnersPerNodePerDay  = 3
)

// IsAdminOp reports whether op is an administrator op: it carries no
// account and is queued only behind requireAPIKey.
func IsAdminOp(op string) bool { return op == OpAdminLinkRemove || op == OpAdminObjectionDecide }

// SkipsWriteBudget reports whether op is never charged to a write window:
// the revocations and leaving a node. A stolen session must not be able to
// keep an owner from ending it, nor lock an owner in by spending the
// budget, nor keep an owner from removing a succession (#1340). Marking notices read is charged like any other write: uncharged,
// one account could fill the queue with it.
func SkipsWriteBudget(op string) bool {
	return IsRevocation(op) || op == OpLeave || op == OpIdentityRemove || op == OpPasskeyRemove || op == OpSuccessionRemove
}

// AccountOps lists every op a signed-in account can send.
func AccountOps() []string {
	return []string{OpLogin, OpMyNodesSet, OpMyNodeAdd, OpMyNodeRemove, OpProfileSet, OpSignOutAll, OpDelete, OpRedeem,
		OpLink, OpLinkAdminLogin, OpLeave, OpLinkVisibility, OpNoticesRead, OpObject, OpObjectionWithdraw, OpStationSet,
		OpIdentityAdd, OpIdentityAddSigned, OpIdentityRemove, OpIdentityLabel, OpPasskeyAdd, OpPasskeyRemove, OpPasskeyUsed, OpSignInTouch,
		OpAdminKeyReport, OpAccessListReport, OpSuccessionAdd, OpSuccessionRemove}
}

// ValidObjectionReason accepts the fixed reasons.
func ValidObjectionReason(s string) bool {
	return s == ObjectionNotAnOwner || s == ObjectionDefaultPassword || s == ObjectionOther
}

// ValidObjectionNote accepts 1–MaxObjectionNoteRunes characters without
// control characters.
func ValidObjectionNote(s string) bool {
	if s == "" || !utf8.ValidString(s) || utf8.RuneCountInString(s) > MaxObjectionNoteRunes {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// ActiveOwnersSQL counts a node's (?1) active links, and how many of them
// are self-reported: the cap's input, read by the server before it issues a
// code and by the ingestor inside the proof's transaction.
const ActiveOwnersSQL = `SELECT COUNT(*), COALESCE(SUM(tier = 'self_reported'), 0) FROM account_node_links
	WHERE pubkey = ?1 AND status = 'active'`

// ObjectableLinkSQL selects the node of link ?1 when account ?2 may object to
// it at ?3 (Unix ms) within a window of ?4 ms: the link is active, belongs to
// another account, is at most the window old, and ?2 has an active verified
// link to the same node made before it (an owner who was there when the new
// one came). The server and the ingestor share it so they never disagree.
const ObjectableLinkSQL = `SELECT l.pubkey FROM account_node_links l
	WHERE l.link_id = ?1 AND l.status = 'active' AND l.account_id != ?2 AND ?3 - l.created_at <= ?4
	  AND EXISTS (SELECT 1 FROM account_node_links m WHERE m.pubkey = l.pubkey AND m.account_id = ?2
	      AND m.status = 'active' AND m.tier = 'verified' AND m.created_at < l.created_at)`

// OpenObjectionsSQL counts account ?2's open objections, and among them the
// ones to link ?1. The server refuses a repeat or one past
// MaxOpenObjectionsPerAccount with it before the write is charged (review
// PR#1062 F2); the ingestor checks again inside its transaction.
const OpenObjectionsSQL = `SELECT COUNT(*), COALESCE(SUM(link_id = ?1), 0) FROM link_objections
	WHERE by_account = ?2 AND status = 'open'`

// CanObject is ObjectableLinkSQL's rule over values already read: the
// account page shows the Object button by it.
func CanObject(mineTier string, mineCreated, theirsCreated, nowMs int64, window int64) bool {
	return mineTier == TierVerified && mineCreated < theirsCreated && nowMs-theirsCreated <= window
}

// validLinkKeys checks a link command's nodes: 1–HardMaxNodesPerCode valid,
// distinct keys.
func validLinkKeys(keys []string) bool {
	if len(keys) == 0 || len(keys) > HardMaxNodesPerCode {
		return false
	}
	seen := make(map[string]bool, len(keys))
	for _, k := range keys {
		if !antennaclaim.ValidPubKey(k) || seen[k] {
			return false
		}
		seen[k] = true
	}
	return true
}

// CoOwnerLabel gives co-owners stable anonymous labels by the order they
// were linked: "Co-owner A", "B", … The account page never names another
// owner by key, account or display name.
func CoOwnerLabel(i int) string {
	const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
	var b strings.Builder
	b.WriteString("Co-owner ")
	if i >= len(letters) {
		b.WriteByte(letters[i/len(letters)-1])
	}
	b.WriteByte(letters[i%len(letters)])
	return b.String()
}
