package main

// Node links (#1018 M2a) — the read-only server side: issuing one link code
// for several repeaters and room servers of an account, the admin-login
// link of the one-click flow (M2b, self-reported), the link status,
// the account's links with an anonymous co-owner roster and its notices,
// leaving, the public opt-in, objections, the public "N verified owners",
// and the administrator's list and decisions. Every write is a command in
// the account queue (#1283); the rules shared with the ingestor are in
// internal/channelregistry/account (links.go).
//
// Identities: a node that is unknown, not a repeater or room, blacklisted
// or hidden by its name gets one identical 404 when a code is asked for.
// Links of a node that became hidden stay, but are left out of every answer.
// Another owner is never named to an account: the roster says "Co-owner A"
// in the order they joined, and carries only their link id (to object to)
// and tier. The administrator's list carries the account id, the display
// name and the full companion key (owner decision 12, changed).
//
// Bounds: maxNodesPerCode nodes per code; linkCodesPerHourPerAccount codes
// per account and hour, on top of the account write windows; the cap and
// the "already an owner" check run here before a code is issued and again
// in the ingestor's proof transaction; leaving is never charged.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

const (
	// maxAccountNotices is how many notices GET /api/account returns.
	maxAccountNotices = 50
	// adminLinksDefault and adminLinksMax bound one page of the admin list.
	adminLinksDefault = 100
	adminLinksMax     = 500
)

// AccountLinkRequest is the body of POST /api/account/links.
type AccountLinkRequest struct {
	PubKeys []string `json:"pubkeys"`
}

// AccountLinkAdminLoginRequest is the body of POST
// /api/account/admin-login-links: the node, and what its answer to the
// browser's admin login reported (PUSH_CODE_LOGIN_SUCCESS: the ACL
// permissions byte and FIRMWARE_VER_LEVEL). Never the password.
type AccountLinkAdminLoginRequest struct {
	PubKey  string `json:"pubkey"`
	Perms   *int   `json:"perms"`
	FwLevel *int   `json:"fwLevel"`
}

// AccountLinkNode is one node of an issued link code: the name to set,
// within that node's on-air budget (23 bytes with a position, 31 without),
// and its role as the nodes table stores it (a companion's name is set in
// the app, a repeater's or room's by its CLI).
type AccountLinkNode struct {
	PubKey          string `json:"pubkey"`
	Name            string `json:"name"`
	Role            string `json:"role,omitempty"`
	NameBudgetBytes int    `json:"nameBudgetBytes"`
	SuggestedName   string `json:"suggestedName"`
}

// AccountLinkIssuedResponse is the 202 body of a queued link code.
type AccountLinkIssuedResponse struct {
	RequestID string            `json:"requestId"`
	Code      string            `json:"code"`
	ExpiresAt int64             `json:"expiresAt"`
	Nodes     []AccountLinkNode `json:"nodes"`
}

// AccountLinkStatusNode is one node's state: pending, linked, expired or
// refused (Refusal says why: cap or rate).
//
// GrantsBefore, on a linked node that is a Scout, is how many approvals
// for telemetry through it were given before (by no current owner), for
// the notice that the Scout's radio time is already shared; omitted at 0
// and while background telemetry is off. SharedPerHour is the Scout's own
// value for others' share of its hourly requests, as it follows the Scout
// to its new owner: set only when a value is stored whose value in force
// differs from the default's.
type AccountLinkStatusNode struct {
	PubKey        string `json:"pubkey"`
	Status        string `json:"status"`
	Refusal       string `json:"refusal,omitempty"`
	GrantsBefore  int    `json:"grantsBefore,omitempty"`
	SharedPerHour *int   `json:"sharedPerHour,omitempty"`
}

// AccountLinkStatusResponse is GET /api/account/links/requests/{id}: queued
// while the ingestor has not read it, error when it refused it, pending
// once stored (each node then has its own state).
type AccountLinkStatusResponse struct {
	Status    string                  `json:"status"`
	Error     string                  `json:"error,omitempty"`
	ExpiresAt int64                   `json:"expiresAt,omitempty"`
	Nodes     []AccountLinkStatusNode `json:"nodes"`
}

// AccountCoOwner is another owner of one of the account's nodes, named only
// by the order they joined. LinkID is what an objection names.
type AccountCoOwner struct {
	Label     string `json:"label"`
	LinkID    string `json:"linkId"`
	Tier      string `json:"tier"`
	LinkedAt  int64  `json:"linkedAt"`
	CanObject bool   `json:"canObject"`
	// MyObjection is the id of this account's open objection to them.
	MyObjection string `json:"myObjection,omitempty"`
}

// AccountLink is one node the account owns.
type AccountLink struct {
	PubKey     string `json:"pubkey"`
	Name       string `json:"name"`
	Role       string `json:"role,omitempty"`
	LinkID     string `json:"linkId"`
	Tier       string `json:"tier"`
	Method     string `json:"method"`
	LinkedAt   int64  `json:"linkedAt"`
	ShowPublic bool   `json:"showPublic"`
	// ShowPublicConsent is the label the opt-in was given under (#1114):
	// 0 "Show 'N verified owners'" (every opt-in before #1114), 1 the
	// public owner list. An opt-out is 0.
	ShowPublicConsent int `json:"showPublicConsent"`
	// ObjectionOpen: another owner objected to this account's link and the
	// administrator has not decided yet.
	ObjectionOpen bool             `json:"objectionOpen,omitempty"`
	CoOwners      []AccountCoOwner `json:"coOwners"`
	// PowerHint (#1037 M3): this repeater was the only counted link for
	// others and its power source is not known. Only on the owner's own
	// answer; absent otherwise.
	PowerHint *AccountPowerHint `json:"powerHint,omitempty"`
	// NameCarriesCode (#1154): the node's current name carries one of this
	// account's own link codes for this node (pending and unexpired, or
	// proven) as a whole token, e.g. after a one-click run whose restore
	// failed. Another account's code never sets it. Absent when false.
	NameCarriesCode bool `json:"nameCarriesCode,omitempty"`
}

// AccountNotice is one notice to the account.
type AccountNotice struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	PubKey    string `json:"pubkey"`
	NodeName  string `json:"nodeName,omitempty"`
	Tier      string `json:"tier,omitempty"`
	Outcome   string `json:"outcome,omitempty"`
	CreatedAt int64  `json:"createdAt"`
	Read      bool   `json:"read"`
}

// AccountLinkVisibilityRequest is POST /api/account/links/{pubkey}/visibility.
type AccountLinkVisibilityRequest struct {
	ShowPublic *bool `json:"showPublic"`
	// Consent is the label the opt-in was given under (#1114): 0 or
	// absent "Show 'N verified owners' on the node page", 1 "Show me as an
	// owner of this node publicly (owner list and the node page count)".
	// An opt-out carries none.
	Consent int `json:"consent"`
}

// AccountNoticesReadRequest is POST /api/account/notices/read: every
// notice up to NoticeID is marked read.
type AccountNoticesReadRequest struct {
	NoticeID string `json:"noticeId"`
}

// AccountObjectionRequest is POST /api/account/objections. The note goes to
// the administrator only.
type AccountObjectionRequest struct {
	LinkID string `json:"linkId"`
	Reason string `json:"reason"`
	Note   string `json:"note,omitempty"`
}

// NodeOwnersResponse is GET /api/nodes/{pubkey}/owners, PUBLIC: the number
// of verified owners once at least one of them opted in, else 0. Nothing
// else about them.
type NodeOwnersResponse struct {
	VerifiedOwners int `json:"verifiedOwners"`
}

// AdminLinkObjection is an objection on the administrator's list.
type AdminLinkObjection struct {
	ID            string `json:"id"`
	ByAccountID   string `json:"byAccountId"`
	ByDisplayName string `json:"byDisplayName,omitempty"`
	// ByCompanionPubKeys are every companion of the objecting account
	// (#1129), oldest first: the account, not the one that signed in.
	ByCompanionPubKeys []string `json:"byCompanionPubkeys"`
	Reason             string   `json:"reason"`
	Note               string   `json:"note,omitempty"`
	Status             string   `json:"status"`
	CreatedAt          int64    `json:"createdAt"`
}

// AdminAccountLink is one link on the administrator's list (decision 12:
// the account id, the display name and the full keys of the account's
// companions, #1129: the account, not the companion that signed in).
type AdminAccountLink struct {
	LinkID           string               `json:"linkId"`
	PubKey           string               `json:"pubkey"`
	NodeName         string               `json:"nodeName,omitempty"`
	Role             string               `json:"role,omitempty"`
	AccountID        string               `json:"accountId"`
	DisplayName      string               `json:"displayName,omitempty"`
	CompanionPubKeys []string             `json:"companionPubkeys"`
	Tier             string               `json:"tier"`
	Method           string               `json:"method"`
	Status           string               `json:"status"`
	CreatedAt        int64                `json:"createdAt"`
	EndedAt          *int64               `json:"endedAt,omitempty"`
	EndedBy          string               `json:"endedBy,omitempty"`
	ProofHash        string               `json:"proofHash,omitempty"`
	ReportedPerms    *int64               `json:"reportedPerms,omitempty"`
	ReportedFW       *int64               `json:"reportedFw,omitempty"`
	ShowPublic       bool                 `json:"showPublic"`
	Objections       []AdminLinkObjection `json:"objections"`
}

// AdminAccountLinksResponse is GET /api/admin/account-links. Next is the
// before= cursor of the next page, empty on the last.
type AdminAccountLinksResponse struct {
	Links []AdminAccountLink `json:"links"`
	Next  string             `json:"next,omitempty"`
}

// AdminObjectionDecisionRequest is POST /api/admin/link-objections/{id}/decide.
type AdminObjectionDecisionRequest struct {
	Decision string `json:"decision"`
}

// nodeNameBudget is a node's name on air: 31 bytes without a position, 23
// with one or when unknown (antennaclaim.NameBudget).
func nodeNameBudget(lat, lon sql.NullFloat64) int {
	if !lat.Valid && !lon.Valid {
		return antennaclaim.NameBudget(false, false, false)
	}
	return account.UnknownBudget
}

// linkableNode reads a node a link names. ok is false for an unknown node,
// a node that cannot be linked (account.LinkableRole: a repeater or room,
// or with scoutOK a companion that is a Scout now) and a hidden one: one
// identical 404 for all. scoutOK is false for an admin-login link: a
// companion has no admin login.
func (s *Server) linkableNode(ctx context.Context, pk string, scoutOK bool) (AccountLinkNode, bool, error) {
	n := AccountLinkNode{PubKey: pk}
	if identityHidden(s.cfg, pk) {
		return n, false, nil
	}
	var name, role sql.NullString
	var lat, lon sql.NullFloat64
	err := s.accountsSvc().db.QueryRowContext(ctx, `SELECT name, role, lat, lon FROM nodes WHERE public_key = ?`, pk).Scan(&name, &role, &lat, &lon)
	if err == sql.ErrNoRows {
		return n, false, nil
	}
	if err != nil {
		return n, false, err
	}
	scout := false
	if scoutOK && strings.EqualFold(role.String, "companion") {
		if scout, err = s.scoutNow(ctx, pk); err != nil {
			return n, false, err
		}
	}
	if !account.LinkableRole(role.String, scout) {
		return n, false, nil
	}
	hidden, err := s.hiddenIdentityNames(ctx, []string{pk})
	if err != nil {
		return n, false, err
	}
	if identityHidden(s.cfg, pk, append(hidden[pk], name.String)...) {
		return n, false, nil
	}
	n.Name, n.Role, n.NameBudgetBytes = name.String, role.String, nodeNameBudget(lat, lon)
	return n, true, nil
}

// linkConflict is the cap and owner check before a code, read-only: the
// same rule the ingestor applies again in its transactions.
func (a *accountService) linkConflict(ctx context.Context, aid, pk string) (string, error) {
	var ownTier string
	if err := a.db.QueryRowContext(ctx, `SELECT tier FROM account_node_links WHERE account_id = ? AND pubkey = ? AND status = 'active'`,
		aid, pk).Scan(&ownTier); err != nil && err != sql.ErrNoRows {
		return "", err
	}
	if ownTier == account.TierVerified {
		return "you are already a verified owner of this node", nil
	}
	var total, selfReported int
	if err := a.db.QueryRowContext(ctx, account.ActiveOwnersSQL, pk).Scan(&total, &selfReported); err != nil {
		return "", err
	}
	if ownTier == account.TierSelfReported {
		total--
		selfReported--
	}
	if total >= a.limits.MaxOwnersPerNode && selfReported <= 0 {
		return "this node already has the maximum number of owners: an owner can leave, or ask the administrator", nil
	}
	return "", nil
}

// adminLoginConflict is the owner and cap check before an admin-login link,
// read-only: the ingestor applies it again (linkAdminLogin). A self-reported
// link never evicts anyone, so at the cap it is refused.
func (a *accountService) adminLoginConflict(ctx context.Context, aid, pk string) (string, error) {
	var own int
	if err := a.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_node_links WHERE account_id = ? AND pubkey = ? AND status = 'active'`,
		aid, pk).Scan(&own); err != nil {
		return "", err
	}
	if own > 0 {
		return "you are already an owner of this node", nil
	}
	var total, selfReported int
	if err := a.db.QueryRowContext(ctx, account.ActiveOwnersSQL, pk).Scan(&total, &selfReported); err != nil {
		return "", err
	}
	if total >= a.limits.MaxOwnersPerNode {
		return "this node already has the maximum number of owners: an owner can leave, or ask the administrator", nil
	}
	return "", nil
}

// POST /api/account/admin-login-links (#1018 M2b, owner decision
// 2026-12-02): the browser logged in to the node as admin through the
// owner's companion. The server cannot check that login, so the ingestor
// links the node self-reported (method admin_login). It shares the link
// window with the codes (linkCodesPerHourPerAccount), on top of the account
// write windows.
func (s *Server) handleAccountLinkAdminLogin(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	if !a.enabled {
		noStore(w)
		writeError(w, http.StatusForbidden, "accounts are disabled")
		return
	}
	charged := ""
	_, ok := s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountLinkAdminLoginRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		cmd.Op, cmd.PubKey, cmd.Perms, cmd.FwLevel = account.OpLinkAdminLogin, strings.ToLower(strings.TrimSpace(body.PubKey)), body.Perms, body.FwLevel
		if cmd.Validate() != nil {
			writeError(w, http.StatusBadRequest, "pubkey and an admin login's perms are required")
			return false
		}
		_, ok, err := s.linkableNode(r.Context(), cmd.PubKey, false)
		if err == nil && ok {
			var conflict string
			if conflict, err = a.adminLoginConflict(r.Context(), cmd.AccountID, cmd.PubKey); err == nil && conflict != "" {
				writeError(w, http.StatusConflict, conflict)
				return false
			}
		}
		if isMissingAccountTable(err) {
			writeError(w, http.StatusServiceUnavailable, "accounts are not available yet, please try again later")
			return false
		}
		if err != nil {
			log.Printf("[accounts] admin-login link lookup failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the node")
			return false
		}
		if !ok {
			writeError(w, http.StatusNotFound, "Not found")
			return false
		}
		if allowed, wait := a.linkCodes.allowKey(cmd.AccountID); !allowed {
			setRetryAfter(w, wait)
			writeError(w, http.StatusTooManyRequests, "too many links right now, please try again later")
			return false
		}
		charged = cmd.AccountID
		return true
	}, nil)
	if !ok && charged != "" {
		a.linkCodes.refundKey(charged)
	}
}

// POST /api/account/links
func (s *Server) handleAccountLinks(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	if !a.enabled {
		noStore(w)
		writeError(w, http.StatusForbidden, "accounts are disabled")
		return
	}
	var nodes []AccountLinkNode
	charged := ""
	_, ok := s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountLinkRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes*8), &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		keys := make([]string, len(body.PubKeys))
		for i, k := range body.PubKeys {
			keys[i] = strings.ToLower(strings.TrimSpace(k))
		}
		if len(keys) > a.limits.MaxNodesPerCode {
			writeError(w, http.StatusBadRequest, "too many nodes for one code")
			return false
		}
		code, err := antennaclaim.NewCode()
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not issue a code")
			return false
		}
		cmd.Op, cmd.Code, cmd.PubKeys = account.OpLink, code, keys
		if cmd.Validate() != nil {
			writeError(w, http.StatusBadRequest, "pubkeys must be 1 or more distinct public keys")
			return false
		}
		for _, pk := range keys {
			n, ok, err := s.linkableNode(r.Context(), pk, true)
			if err == nil && ok {
				var conflict string
				if conflict, err = a.linkConflict(r.Context(), cmd.AccountID, pk); err == nil && conflict != "" {
					writeError(w, http.StatusConflict, conflict)
					return false
				}
			}
			if isMissingAccountTable(err) {
				writeError(w, http.StatusServiceUnavailable, "accounts are not available yet, please try again later")
				return false
			}
			if err != nil {
				log.Printf("[accounts] link lookup failed: %v", err)
				writeError(w, http.StatusInternalServerError, "could not read the node")
				return false
			}
			if !ok {
				writeError(w, http.StatusNotFound, "Not found")
				return false
			}
			n.SuggestedName = antennaclaim.SuggestedName(n.Name, code, n.NameBudgetBytes)
			nodes = append(nodes, n)
		}
		if allowed, wait := a.linkCodes.allowKey(cmd.AccountID); !allowed {
			setRetryAfter(w, wait)
			writeError(w, http.StatusTooManyRequests, "too many link codes right now, please try again later")
			return false
		}
		charged = cmd.AccountID
		return true
	}, func(cmd account.Command) interface{} {
		return AccountLinkIssuedResponse{RequestID: cmd.RequestID, Code: cmd.Code,
			ExpiresAt: a.now().Add(a.limits.LinkTTL).UnixMilli(), Nodes: nodes}
	})
	if !ok && charged != "" {
		a.linkCodes.refundKey(charged)
	}
}

// GET /api/account/links/requests/{requestId}: the account's own link code
// only; another account gets the 404 of an unknown one.
func (s *Server) handleAccountLinkStatus(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	id := mux.Vars(r)["requestId"]
	if !channelregistry.ValidID(id) {
		writeError(w, http.StatusBadRequest, "invalid request id")
		return
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	a := s.accountsSvc()
	rows, err := a.db.QueryContext(r.Context(), `SELECT pubkey, status, COALESCE(refusal, ''), expires_at FROM account_proofs
		WHERE batch_id = ? AND account_id = ? AND kind = 'link' ORDER BY rowid LIMIT ?`, id, sess.claims.AccountID, account.HardMaxNodesPerCode)
	if err != nil && !isMissingAccountTable(err) {
		log.Printf("[accounts] link status %s failed: %s", capTag(id), capErr(err, id))
		writeError(w, http.StatusInternalServerError, "could not read the request status")
		return
	}
	resp := AccountLinkStatusResponse{Nodes: []AccountLinkStatusNode{}}
	if err == nil {
		defer rows.Close()
		nowMs := a.now().UnixMilli()
		for rows.Next() {
			var n AccountLinkStatusNode
			var exp int64
			if err := rows.Scan(&n.PubKey, &n.Status, &n.Refusal, &exp); err != nil {
				log.Printf("[accounts] link status %s failed: %s", capTag(id), capErr(err, id))
				writeError(w, http.StatusInternalServerError, "could not read the request status")
				return
			}
			n.Status = linkNodeStatus(n.Status, n.Refusal, exp, nowMs)
			resp.ExpiresAt = exp
			resp.Nodes = append(resp.Nodes, n)
		}
		if err := rows.Err(); err != nil {
			writeError(w, http.StatusInternalServerError, "could not read the request status")
			return
		}
		rows.Close()
	}
	// A node linked now that is a Scout with approvals from before its
	// owners of today: how many, and its own share for others when it
	// differs from the default, for the page's notice. The notice is
	// optional: what cannot be read is left out, and the link still reads
	// as done.
	for i := range resp.Nodes {
		if resp.Nodes[i].Status != "linked" {
			continue
		}
		n, err := s.scoutGrantsBefore(r.Context(), resp.Nodes[i].PubKey)
		if err != nil {
			log.Printf("[accounts] link status %s: reading the Scout's grants failed, no notice: %v", capTag(id), err)
		} else {
			resp.Nodes[i].GrantsBefore = n
		}
		v, err := s.scoutShareNotice(r.Context(), resp.Nodes[i].PubKey)
		if err != nil {
			log.Printf("[accounts] link status %s: reading the Scout's share failed, no notice: %v", capTag(id), err)
			continue
		}
		resp.Nodes[i].SharedPerHour = v
	}
	if len(resp.Nodes) > 0 {
		resp.Status = account.StatusPending
		writeJSON(w, resp)
		return
	}
	// Not stored (yet): the queue knows whether it waits or was refused, but
	// only for this account's own command.
	if !a.ownQueuedCommand(id, sess.claims.AccountID) {
		writeError(w, http.StatusNotFound, "Not found")
		return
	}
	var res account.Result
	queued, err := a.queue.LookupValue(id, &res)
	switch {
	case err != nil:
		writeError(w, http.StatusNotFound, "Not found")
	case queued:
		resp.Status = account.RequestQueued
		writeJSON(w, resp)
	default:
		resp.Status, resp.Error = res.Status, res.Error
		writeJSON(w, resp)
	}
}

// linkNodeStatus maps a link proof's row to the page's state.
func linkNodeStatus(status, refusal string, expiresAt, nowMs int64) string {
	switch {
	case status == account.StatusProven && refusal != "":
		return "refused"
	case status == account.StatusProven:
		return "linked"
	case status == account.StatusPending && nowMs <= expiresAt:
		return account.StatusPending
	}
	return account.StatusExpired
}

// ownQueuedCommand reports whether the queued (or answered) command id was
// one of account aid's: its command file, or the account recorded at issue.
func (a *accountService) ownQueuedCommand(id, aid string) bool {
	a.claimMu.Lock()
	owner, ok := a.linkOwners[id]
	a.claimMu.Unlock()
	return ok && owner == aid
}

// rememberLinkOwner records which account a link command belongs to, so its
// status before or instead of the stored rows (a refusal) is answered to
// that account only. Bounded by linkOwnerCap: the oldest half is dropped at
// the cap, so a page still polling a recent code keeps its answer (review
// PR#1062 N1: the whole map was dropped).
func (a *accountService) rememberLinkOwner(id, aid string) {
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	if _, ok := a.linkOwners[id]; ok {
		a.linkOwners[id] = aid
		return
	}
	if limit := a.linkOwnerCap(); len(a.linkOwnerOrder) >= limit {
		drop := len(a.linkOwnerOrder) - limit/2
		for _, old := range a.linkOwnerOrder[:drop] {
			delete(a.linkOwners, old)
		}
		a.linkOwnerOrder = append([]string(nil), a.linkOwnerOrder[drop:]...)
	}
	a.linkOwners[id] = aid
	a.linkOwnerOrder = append(a.linkOwnerOrder, id)
}

// linkOwnerCap bounds linkOwners: four times the queue's capacity.
func (a *accountService) linkOwnerCap() int { return 4 * a.limits.MaxQueuedRequests }

// readLinks fills the account's links, roster and notices: four indexed
// reads, each bounded (maxLinkedNodes links × maxOwnersPerNode owners,
// MaxOpenObjectionsPerAccount objections, maxAccountNotices notices).
func (s *Server) readLinks(ctx context.Context, sess accountSession, resp *AccountResponse) error {
	a := s.accountsSvc()
	aid := sess.claims.AccountID
	nowMs := a.now().UnixMilli()
	window := a.limits.ObjectionWindow.Milliseconds()
	resp.Links, resp.Notices = []AccountLink{}, []AccountNotice{}
	// codes (#1154) is this account's own link codes for the node, on its
	// own row only: pending and unexpired, or proven. One indexed lookup
	// per own link (idx_account_proofs_pubkey_status), at most
	// MaxPendingLinksPerNode pending rows plus the proven ones kept for
	// ProofRetention.
	rows, err := queryLinks(ctx, a.db, `SELECT l.link_id, l.pubkey, l.account_id = ?1, l.tier, l.method, l.created_at, l.show_public,
		`+linkConsentCol+`, COALESCE(n.name, ''), COALESCE(n.role, ''),
		CASE WHEN l.account_id = ?1 THEN (SELECT group_concat(p.code, ' ') FROM account_proofs p
			WHERE p.pubkey = l.pubkey AND p.status IN ('pending', 'proven') AND p.kind = 'link' AND p.account_id = ?1
			AND (p.status = 'proven' OR p.expires_at >= ?3)) END
		FROM account_node_links l LEFT JOIN nodes n ON n.public_key = l.pubkey
		WHERE l.status = 'active' AND l.pubkey IN (SELECT pubkey FROM account_node_links WHERE account_id = ?1 AND status = 'active')
		ORDER BY l.pubkey, l.created_at, l.link_id LIMIT ?2`, aid, a.limits.MaxLinkedNodes*account.HardMaxOwnersPerNode, nowMs)
	if isMissingAccountTable(err) {
		return nil
	}
	if err != nil {
		return err
	}
	type row struct {
		link, pk, tier, method, name, role string
		mine, public                       bool
		created                            int64
		consent                            int
		codes                              sql.NullString
	}
	var all []row
	for rows.Next() {
		var x row
		if err := rows.Scan(&x.link, &x.pk, &x.mine, &x.tier, &x.method, &x.created, &x.public, &x.consent, &x.name, &x.role, &x.codes); err != nil {
			rows.Close()
			return err
		}
		all = append(all, x)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	mine := map[string]string{}    // my open objection by the link it names
	againstMe := map[string]bool{} // my links with an open objection
	ob, err := a.db.QueryContext(ctx, `SELECT o.objection_id, o.link_id, o.by_account = ?1 FROM link_objections o
		JOIN account_node_links l ON l.link_id = o.link_id
		WHERE o.status = 'open' AND (o.by_account = ?1 OR l.account_id = ?1) LIMIT ?2`, aid, a.limits.MaxLinkedNodes+account.MaxOpenObjectionsPerAccount)
	if err != nil {
		return err
	}
	for ob.Next() {
		var id, link string
		var byMe bool
		if err := ob.Scan(&id, &link, &byMe); err != nil {
			ob.Close()
			return err
		}
		if byMe {
			mine[link] = id
		} else {
			againstMe[link] = true
		}
	}
	ob.Close()
	if err := ob.Err(); err != nil {
		return err
	}
	keys := []string{}
	for _, x := range all {
		if x.mine {
			keys = append(keys, x.pk)
		}
	}
	hidden, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return err
	}
	// #1037 M3: the cut structure and the station classes, both cached.
	// Only once the graph tick has published the cuts: the account page
	// never waits for a cold neighbour-graph build.
	var cutLinks *areaLinksSnapshot
	var power *dagiPowerSnapshot
	if len(keys) > 0 && s.areaLinksSnap.Load() != nil {
		if power = s.dagiPower(ctx, nil); power != nil {
			cutLinks = s.areaLinks()
		}
	}
	// Rows come grouped by node, oldest first: one pass builds each link.
	for i := 0; i < len(all); {
		j := i
		for j < len(all) && all[j].pk == all[i].pk {
			j++
		}
		group := all[i:j]
		i = j
		var me *row
		for k := range group {
			if group[k].mine {
				me = &group[k]
			}
		}
		if me == nil || identityHidden(s.cfg, me.pk, append(hidden[me.pk], me.name)...) {
			continue
		}
		l := AccountLink{PubKey: me.pk, Name: me.name, Role: me.role, LinkID: me.link, Tier: me.tier, Method: me.method,
			LinkedAt: me.created, ShowPublic: me.public, ShowPublicConsent: me.consent, ObjectionOpen: againstMe[me.link], CoOwners: []AccountCoOwner{},
			PowerHint: powerHint(cutLinks, power, strings.ToLower(me.pk)), NameCarriesCode: nameCarriesCode(me.name, me.codes.String)}
		for _, x := range group {
			if x.mine {
				continue
			}
			co := AccountCoOwner{Label: account.CoOwnerLabel(len(l.CoOwners)), LinkID: x.link, Tier: x.tier, LinkedAt: x.created,
				MyObjection: mine[x.link]}
			co.CanObject = co.MyObjection == "" && account.CanObject(me.tier, me.created, x.created, nowMs, window)
			l.CoOwners = append(l.CoOwners, co)
		}
		resp.Links = append(resp.Links, l)
	}
	nr, err := a.db.QueryContext(ctx, `SELECT x.notice_id, x.kind, x.pubkey, COALESCE(n.name, ''), COALESCE(x.tier, ''), COALESCE(x.outcome, ''),
		x.created_at, x.read_at IS NOT NULL
		FROM account_notices x LEFT JOIN nodes n ON n.public_key = x.pubkey
		WHERE x.account_id = ? ORDER BY x.created_at DESC, x.notice_id DESC LIMIT ?`, aid, maxAccountNotices)
	if err != nil {
		return err
	}
	var notices []AccountNotice
	for nr.Next() {
		var n AccountNotice
		if err := nr.Scan(&n.ID, &n.Kind, &n.PubKey, &n.NodeName, &n.Tier, &n.Outcome, &n.CreatedAt, &n.Read); err != nil {
			nr.Close()
			return err
		}
		notices = append(notices, n)
	}
	nr.Close()
	if err := nr.Err(); err != nil {
		return err
	}
	// The links' hidden rule, names included (review PR#1062 F3): one bulk
	// lookup for at most maxAccountNotices keys, none without a prefix.
	noticeKeys := make([]string, len(notices))
	for i, n := range notices {
		noticeKeys[i] = n.PubKey
	}
	noticeHidden, err := s.hiddenIdentityNames(ctx, noticeKeys)
	if err != nil {
		return err
	}
	for _, n := range notices {
		if identityHidden(s.cfg, n.PubKey, append(noticeHidden[strings.ToLower(n.PubKey)], n.NodeName)...) {
			continue
		}
		if !n.Read {
			resp.UnreadNotices++
		}
		resp.Notices = append(resp.Notices, n)
	}
	return nil
}

// nameCarriesCode reports whether name carries one of codes (space
// separated; a code has no space) as a whole token, the ingestor's proof
// rule (antennaclaim.ContainsCode). name is the stored name, already the
// on-air one, so the whole of it counts.
func nameCarriesCode(name, codes string) bool {
	for _, c := range strings.Fields(codes) {
		if antennaclaim.ContainsCode(name, len(name), c) {
			return true
		}
	}
	return false
}

// ownsNode reports whether the account has an active link to pk (verified
// only, when verified is set).
func (a *accountService) ownsNode(ctx context.Context, aid, pk string, verified bool) (bool, error) {
	var n int
	q := `SELECT COUNT(*) FROM account_node_links WHERE account_id = ? AND pubkey = ? AND status = 'active'`
	if verified {
		q += ` AND tier = 'verified'`
	}
	err := a.db.QueryRowContext(ctx, q, aid, pk).Scan(&n)
	if isMissingAccountTable(err) {
		return false, nil
	}
	return n > 0, err
}

// ownedNodes is the keys (lower-case hex) of the nodes account aid has an
// active verified link to: the observers it may send through (§9). One
// range read by idx_links_account (account_id, status); an account has a
// handful of links.
func (a *accountService) ownedNodes(ctx context.Context, aid string) (map[string]bool, error) {
	out := map[string]bool{}
	rows, err := a.db.QueryContext(ctx, `SELECT pubkey FROM account_node_links WHERE account_id = ? AND status = 'active' AND tier = 'verified'`, aid)
	if isMissingAccountTable(err) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err != nil {
			return nil, err
		}
		out[strings.ToLower(pk)] = true
	}
	return out, rows.Err()
}

// linkPubKey reads {pubkey} of a link route, lower-cased.
func linkPubKey(w http.ResponseWriter, r *http.Request) (string, bool) {
	pk := strings.ToLower(mux.Vars(r)["pubkey"])
	if !antennaclaim.ValidPubKey(pk) {
		writeError(w, http.StatusBadRequest, "invalid public key")
		return "", false
	}
	return pk, true
}

// requireOwned answers 404 unless the account owns pk.
func (s *Server) requireOwned(w http.ResponseWriter, r *http.Request, aid, pk string, verified bool) bool {
	owns, err := s.accountsSvc().ownsNode(r.Context(), aid, pk, verified)
	if err != nil {
		log.Printf("[accounts] owner check failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the link")
		return false
	}
	if !owns {
		writeError(w, http.StatusNotFound, "Not found")
		return false
	}
	return true
}

// DELETE /api/account/links/{pubkey}: leave the node. Never charged to a
// write window (account.SkipsWriteBudget).
func (s *Server) handleAccountLinkLeave(w http.ResponseWriter, r *http.Request) {
	s.accountWrite(w, r, false, false, func(cmd *account.Command) bool {
		pk, ok := linkPubKey(w, r)
		if !ok || !s.requireOwned(w, r, cmd.AccountID, pk, false) {
			return false
		}
		cmd.Op, cmd.PubKey = account.OpLeave, pk
		return true
	}, nil)
}

// POST /api/account/links/{pubkey}/visibility
func (s *Server) handleAccountLinkVisibility(w http.ResponseWriter, r *http.Request) {
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountLinkVisibilityRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil || body.ShowPublic == nil {
			writeError(w, http.StatusBadRequest, "showPublic must be true or false")
			return false
		}
		if !account.ValidConsent(*body.ShowPublic, body.Consent) {
			writeError(w, http.StatusBadRequest, "consent must be 0 or 1, and 0 with showPublic false")
			return false
		}
		pk, ok := linkPubKey(w, r)
		// Either tier (#1114 owner decision 1).
		if !ok || !s.requireOwned(w, r, cmd.AccountID, pk, false) {
			return false
		}
		cmd.Op, cmd.PubKey, cmd.ShowPublic, cmd.Consent = account.OpLinkVisibility, pk, body.ShowPublic, body.Consent
		return true
	}, nil)
}

// POST /api/account/notices/read
func (s *Server) handleAccountNoticesRead(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountNoticesReadRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil || !account.ValidAccountID(body.NoticeID) {
			writeError(w, http.StatusBadRequest, "invalid notice id")
			return false
		}
		var n int
		if err := a.db.QueryRowContext(r.Context(), `SELECT COUNT(*) FROM account_notices WHERE notice_id = ? AND account_id = ?`,
			body.NoticeID, cmd.AccountID).Scan(&n); err != nil || n == 0 {
			writeError(w, http.StatusNotFound, "Not found")
			return false
		}
		cmd.Op, cmd.NoticeID = account.OpNoticesRead, body.NoticeID
		return true
	}, nil)
}

// POST /api/account/objections: checked here with the ingestor's rules
// (account.ObjectableLinkSQL, account.OpenObjectionsSQL) so a refusal
// answers at once, uncharged; the ingestor checks again.
func (s *Server) handleAccountObject(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountObjectionRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		cmd.Op, cmd.LinkID, cmd.Reason = account.OpObject, strings.ToLower(body.LinkID), body.Reason
		if note := strings.TrimSpace(body.Note); note != "" {
			cmd.Note = &note
		}
		if cmd.Validate() != nil {
			writeError(w, http.StatusBadRequest, "choose a reason; the note is at most 200 characters")
			return false
		}
		var pk string
		err := a.db.QueryRowContext(r.Context(), account.ObjectableLinkSQL, cmd.LinkID, cmd.AccountID, a.now().UnixMilli(),
			a.limits.ObjectionWindow.Milliseconds()).Scan(&pk)
		if err == sql.ErrNoRows || isMissingAccountTable(err) {
			writeError(w, http.StatusForbidden, "you cannot object to this owner")
			return false
		}
		if err != nil {
			log.Printf("[accounts] objection check failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the link")
			return false
		}
		// A repeat (a second tap, or a page that has not re-read yet) or
		// one past the cap is refused here, uncharged; the ingestor would
		// refuse it too, but only after the write was spent.
		var open, same int
		if err := a.db.QueryRowContext(r.Context(), account.OpenObjectionsSQL, cmd.LinkID, cmd.AccountID).Scan(&open, &same); err != nil {
			log.Printf("[accounts] objection check failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the link")
			return false
		}
		if same > 0 {
			writeError(w, http.StatusConflict, "you already have an open objection to this owner")
			return false
		}
		if open >= account.MaxOpenObjectionsPerAccount {
			writeError(w, http.StatusConflict, "you have the maximum number of open objections")
			return false
		}
		return true
	}, nil)
}

// POST /api/account/objections/{id}/withdraw
func (s *Server) handleAccountObjectionWithdraw(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	s.accountWrite(w, r, false, false, func(cmd *account.Command) bool {
		id := strings.ToLower(mux.Vars(r)["id"])
		var n int
		if !account.ValidAccountID(id) || a.db.QueryRowContext(r.Context(), `SELECT COUNT(*) FROM link_objections
			WHERE objection_id = ? AND by_account = ? AND status = 'open'`, id, cmd.AccountID).Scan(&n) != nil || n == 0 {
			writeError(w, http.StatusNotFound, "Not found")
			return false
		}
		cmd.Op, cmd.ObjectionID = account.OpObjectionWithdraw, id
		return true
	}, nil)
}

// ── Public: "N verified owners" ───────────────────────────────────────────

// GET /api/nodes/{pubkey}/owners: from a snapshot of the nodes with at
// least one opted-in verified owner (refreshed every ownerHeightsTTL), so a
// node page costs no query. Unknown, hidden and not-opted-in nodes all say
// 0; so does a site with accounts off. The hidden check runs on every
// answer with the names the snapshot read, so a blacklist or hidden-name
// prefix applies at once.
func (s *Server) handleNodeOwners(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	pk := strings.ToLower(mux.Vars(r)["pubkey"])
	resp := NodeOwnersResponse{}
	if a.enabled && a.db != nil && antennaclaim.ValidPubKey(pk) {
		if c, ok := a.publicOwners.get(r.Context(), a.now, "verified owners", s.readPublicOwners)[pk]; ok && !identityHidden(s.cfg, pk, c.names...) {
			resp.VerifiedOwners = c.n
		}
	}
	writeJSON(w, resp)
}

// publicOwnerCount is one node of the public snapshot: its verified owners
// and the names the hidden-name check needs.
type publicOwnerCount struct {
	n     int
	names []string
}

// readPublicOwners counts the active verified owners of every node where
// one of them opted in (idx_links_node_active). Bounded by maxOwnerHeights.
func (s *Server) readPublicOwners(ctx context.Context) (map[string]publicOwnerCount, error) {
	rows, err := s.accountsSvc().db.QueryContext(ctx, `SELECT l.pubkey, COUNT(*), COALESCE(n.name, '') FROM account_node_links l
		LEFT JOIN nodes n ON n.public_key = l.pubkey
		WHERE l.status = 'active' AND l.tier = 'verified'
		GROUP BY l.pubkey HAVING MAX(l.show_public) = 1 LIMIT ?`, maxOwnerHeights)
	if isMissingAccountTable(err) {
		return map[string]publicOwnerCount{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]publicOwnerCount{}
	keys := []string{}
	for rows.Next() {
		var pk, name string
		var c publicOwnerCount
		if err := rows.Scan(&pk, &c.n, &name); err != nil {
			return nil, err
		}
		c.names = []string{name}
		out[pk] = c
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
		c := out[pk]
		c.names = append(c.names, names...)
		out[pk] = c
	}
	return out, nil
}

// ── Administrator ─────────────────────────────────────────────────────────

var adminLinkStatuses = map[string]bool{"": true, account.LinkActive: true, account.LinkLeft: true, account.LinkRemoved: true,
	account.LinkEvicted: true, account.LinkUpgraded: true, "all": true}

// GET /api/admin/account-links?status=&tier=&pubkey=&objection=open&limit=&before=
// (requireAPIKey). status defaults to active ("all" for every status);
// newest first; before is the next cursor. Links of hidden nodes are left
// out, as in the other admin routes (#743).
func (s *Server) handleAdminAccountLinks(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	a := s.accountsSvc()
	q := r.URL.Query()
	status, tier, pk := q.Get("status"), q.Get("tier"), strings.ToLower(q.Get("pubkey"))
	if !adminLinkStatuses[status] || (tier != "" && tier != account.TierVerified && tier != account.TierSelfReported) ||
		(pk != "" && !antennaclaim.ValidPubKey(pk)) || (q.Get("objection") != "" && q.Get("objection") != "open") {
		writeError(w, http.StatusBadRequest, "invalid filter")
		return
	}
	if status == "" {
		status = account.LinkActive
	}
	if status == "all" {
		status = ""
	}
	limit := adminLinksDefault
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > adminLinksMax {
			writeError(w, http.StatusBadRequest, "limit must be 1-500")
			return
		}
		limit = n
	}
	var beforeAt int64
	beforeID := ""
	if v := q.Get("before"); v != "" {
		at, id, ok := strings.Cut(v, "_")
		n, err := strconv.ParseInt(at, 10, 64)
		if !ok || err != nil || !account.ValidAccountID(id) {
			writeError(w, http.StatusBadRequest, "invalid cursor")
			return
		}
		beforeAt, beforeID = n, id
	}
	resp := AdminAccountLinksResponse{Links: []AdminAccountLink{}}
	if a.db == nil {
		writeJSON(w, resp)
		return
	}
	objOpen := 0
	if q.Get("objection") == "open" {
		objOpen = 1
	}
	rows, err := a.db.QueryContext(r.Context(), `SELECT l.link_id, l.pubkey, COALESCE(n.name, ''), COALESCE(n.role, ''), l.account_id,
		COALESCE(a.display_name, ''), `+accountCompanionsSQL+`, l.tier, l.method, l.status, l.created_at, l.ended_at, COALESCE(l.ended_by, ''),
		COALESCE(l.proof_hash, ''), l.reported_perms, l.reported_fw, l.show_public
		FROM account_node_links l JOIN accounts a ON a.account_id = l.account_id LEFT JOIN nodes n ON n.public_key = l.pubkey
		WHERE (?1 = '' OR l.status = ?1) AND (?2 = '' OR l.tier = ?2) AND (?3 = '' OR l.pubkey = ?3)
		  AND (?4 = 0 OR EXISTS (SELECT 1 FROM link_objections o WHERE o.link_id = l.link_id AND o.status = 'open'))
		  AND (?5 = 0 OR l.created_at < ?5 OR (l.created_at = ?5 AND l.link_id < ?6))
		ORDER BY l.created_at DESC, l.link_id DESC LIMIT ?7`, status, tier, pk, objOpen, beforeAt, beforeID, limit+1)
	if isMissingAccountTable(err) {
		writeJSON(w, resp)
		return
	}
	if err != nil {
		log.Printf("[accounts] admin links failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the links")
		return
	}
	var list []AdminAccountLink
	for rows.Next() {
		var l AdminAccountLink
		var ended, perms, fw sql.NullInt64
		var companions string
		if err := rows.Scan(&l.LinkID, &l.PubKey, &l.NodeName, &l.Role, &l.AccountID, &l.DisplayName, &companions, &l.Tier, &l.Method,
			&l.Status, &l.CreatedAt, &ended, &l.EndedBy, &l.ProofHash, &perms, &fw, &l.ShowPublic); err != nil {
			rows.Close()
			writeError(w, http.StatusInternalServerError, "could not read the links")
			return
		}
		l.EndedAt, l.ReportedPerms, l.ReportedFW = nullInt64Ptr(ended), nullInt64Ptr(perms), nullInt64Ptr(fw)
		l.CompanionPubKeys = splitCompanions(companions)
		l.Objections = []AdminLinkObjection{}
		list = append(list, l)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		writeError(w, http.StatusInternalServerError, "could not read the links")
		return
	}
	if len(list) > limit {
		last := list[limit-1]
		resp.Next = strconv.FormatInt(last.CreatedAt, 10) + "_" + last.LinkID
		list = list[:limit]
	}
	if err := s.adminLinkObjections(r.Context(), list); err != nil {
		log.Printf("[accounts] admin objections failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the objections")
		return
	}
	keys := make([]string, len(list))
	for i, l := range list {
		keys[i] = l.PubKey
	}
	hidden, err := s.hiddenIdentityNames(r.Context(), keys)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read the links")
		return
	}
	for _, l := range list {
		if !identityHidden(s.cfg, l.PubKey, append(hidden[l.PubKey], l.NodeName)...) {
			resp.Links = append(resp.Links, l)
		}
	}
	writeJSON(w, resp)
}

// accountCompanionsSQL is the comma-joined keys of account a's companions,
// oldest first (#1129): a correlated read by the (account_id, added_at)
// index, at most maxIdentities keys, for the administrator's views only.
const accountCompanionsSQL = `COALESCE((SELECT group_concat(pubkey, ',') FROM (SELECT ci.pubkey FROM account_identities ci
	WHERE ci.account_id = a.account_id ORDER BY ci.added_at, ci.identity_id)), '')`

// splitCompanions is accountCompanionsSQL's value as a list.
func splitCompanions(joined string) []string {
	if joined == "" {
		return []string{}
	}
	return strings.Split(joined, ",")
}

func nullInt64Ptr(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	n := v.Int64
	return &n
}

// adminLinkObjections fills the open objections of the listed links: one
// query over a JSON array of their ids.
func (s *Server) adminLinkObjections(ctx context.Context, list []AdminAccountLink) error {
	if len(list) == 0 {
		return nil
	}
	ids := make([]string, len(list))
	at := make(map[string]int, len(list))
	for i, l := range list {
		ids[i], at[l.LinkID] = l.LinkID, i
	}
	raw, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	rows, err := s.accountsSvc().db.QueryContext(ctx, `SELECT o.objection_id, o.link_id, o.by_account, COALESCE(a.display_name, ''),
		`+accountCompanionsSQL+`, o.reason, COALESCE(o.note, ''), o.status, o.created_at
		FROM link_objections o JOIN accounts a ON a.account_id = o.by_account
		WHERE o.status = 'open' AND o.link_id IN (SELECT value FROM json_each(?)) ORDER BY o.created_at`, string(raw))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var o AdminLinkObjection
		var link, companions string
		if err := rows.Scan(&o.ID, &link, &o.ByAccountID, &o.ByDisplayName, &companions, &o.Reason, &o.Note, &o.Status, &o.CreatedAt); err != nil {
			return err
		}
		o.ByCompanionPubKeys = splitCompanions(companions)
		if i, ok := at[link]; ok {
			list[i].Objections = append(list[i].Objections, o)
		}
	}
	return rows.Err()
}

// adminEnqueue queues an administrator op and answers 202 with its id.
func (a *accountService) adminEnqueue(w http.ResponseWriter, cmd account.Command) {
	cmd.RequestID, cmd.CreatedAt = channelregistry.NewID(), a.now().UnixMilli()
	if !a.enqueueWithHeadroom(w, cmd) {
		return
	}
	if ownerListOp(cmd.Op) {
		a.rememberOwnerEdit(cmd.RequestID)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(AccountAcceptedResponse{RequestID: cmd.RequestID})
}

// POST /api/admin/account-links/{linkId}/remove (requireAPIKey)
func (s *Server) handleAdminLinkRemove(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	a := s.accountsSvc()
	id := strings.ToLower(mux.Vars(r)["linkId"])
	if !account.ValidAccountID(id) {
		writeError(w, http.StatusBadRequest, "invalid link id")
		return
	}
	if !a.adminRowExists(w, r, `SELECT COUNT(*) FROM account_node_links WHERE link_id = ? AND status = 'active'`, id) {
		return
	}
	a.adminEnqueue(w, account.Command{Op: account.OpAdminLinkRemove, LinkID: id})
}

// POST /api/admin/link-objections/{id}/decide (requireAPIKey)
func (s *Server) handleAdminObjectionDecide(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	a := s.accountsSvc()
	id := strings.ToLower(mux.Vars(r)["id"])
	var body AdminObjectionDecisionRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil || !account.ValidAccountID(id) ||
		(body.Decision != account.ObjectionUpheld && body.Decision != account.ObjectionDismissed) {
		writeError(w, http.StatusBadRequest, "decision must be upheld or dismissed")
		return
	}
	if !a.adminRowExists(w, r, `SELECT COUNT(*) FROM link_objections WHERE objection_id = ? AND status = 'open'`, id) {
		return
	}
	a.adminEnqueue(w, account.Command{Op: account.OpAdminObjectionDecide, ObjectionID: id, Decision: body.Decision})
}

// adminRowExists answers 404 unless q (a COUNT) finds a row.
func (a *accountService) adminRowExists(w http.ResponseWriter, r *http.Request, q, id string) bool {
	var n int
	err := errors.New("no database")
	if a.db != nil {
		err = a.db.QueryRowContext(r.Context(), q, id).Scan(&n)
	}
	if err != nil && !isMissingAccountTable(err) {
		log.Printf("[accounts] admin lookup failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the link")
		return false
	}
	if n == 0 {
		writeError(w, http.StatusNotFound, "Not found")
		return false
	}
	return true
}
