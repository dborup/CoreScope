package main

// Station data through owner links (#1018 M2d) — the read-only server side.
//
// A signed-in owner of a repeater or room server (an active link of either
// tier) edits its station data (#1017) from the account, with no advert
// claim: POST /api/account/nodes/{pubkey}/station checks the body with the
// claim's own rules (checkEdit), the node (hidden, unknown and unpositioned
// nodes answer the claim's one 404) and the link, and queues
// account.OpStationSet. The ingestor writes and decides the claim rows
// (cmd/ingestor/accounts_station.go); the node page serves them as any
// approved claim. The write is charged to the account write windows; the
// ingestor also bounds a node's link edits per day.
//
// GET /api/account/nodes/{pubkey}/history is the change log, for the node's
// owners only: every decided claim row of the node, newest first (edit
// time, then request id), who made it ("You", "Co-owner A" in the owner
// card's order, "A former owner", or "Advert claim"), what it carried and
// its status. It never carries contactAdmin: no type it uses has a field
// for it, and the query never reads node_claim_admin_contacts. Other owners
// are never named by key, account or display name.

import (
	"context"
	"database/sql"
	"log"
	"net/http"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// Review reasons of an owner's station edits.
const (
	ReviewProbation = "probation" // a new co-owner of a node that already had an owner
	ReviewObjection = "objection" // another owner objected to this owner's link
)

// AccountStationResponse is the 202 body of a queued station edit. Review
// says why the whole edit will wait for the administrator, when it will
// (probation or an open objection); otherwise the whole edit, free text
// (contactPublic, a hardware model) included, applies at once. Only a
// station photo always waits for the administrator.
type AccountStationResponse struct {
	RequestID string `json:"requestId"`
	Review    string `json:"review,omitempty"`
}

// AccountStationHistoryEntry is one change of a node's station data.
type AccountStationHistoryEntry struct {
	At        int64                        `json:"at"`
	By        string                       `json:"by"`
	Mine      bool                         `json:"mine,omitempty"`
	Via       string                       `json:"via"`
	Tier      string                       `json:"tier,omitempty"`
	HeightOp  string                       `json:"heightOp,omitempty"`
	HeightM   *float64                     `json:"heightM,omitempty"`
	DetailsOp string                       `json:"detailsOp,omitempty"`
	Details   *antennaclaim.StationDetails `json:"details,omitempty"`
	Status    string                       `json:"status"`
	InForce   bool                         `json:"inForce"`
	// RequestID (#1145, review PR#1148 G1) only on the account's own edit
	// that sets details and waits for the administrator: the id its 202
	// gave, which the claim-id photo route takes, so the node page can
	// offer that upload again after a reload.
	RequestID string `json:"requestId,omitempty"`
}

// AccountStationHistoryResponse is GET /api/account/nodes/{pubkey}/history.
// Review and ReviewUntil say whether this account's edits wait for the
// administrator now (probation ends at ReviewUntil; an objection has no end
// date).
// PhotoChanges (#1304 M2, owner Q6) are the owners' photo order changes
// and removals, newest first, labelled like the entries.
type AccountStationHistoryResponse struct {
	PubKey       string                       `json:"pubkey"`
	Entries      []AccountStationHistoryEntry `json:"entries"`
	PhotoChanges []AccountPhotoChange         `json:"photoChanges"`
	Review       string                       `json:"review,omitempty"`
	ReviewUntil  *int64                       `json:"reviewUntil,omitempty"`
}

// History labels.
const (
	historyYou         = "You"
	historyFormerOwner = "A former owner"
	historyAdvertClaim = "Advert claim"
)

// ownedNodeLink reads {pubkey}, and answers 404 unless the account has an
// active link to it (either tier) and the node is not hidden. It returns
// the node and the account's link.
func (s *Server) ownedNodeLink(w http.ResponseWriter, r *http.Request, aid string) (pk, linkID string, ok bool) {
	pk, ok = linkPubKey(w, r)
	if !ok {
		return "", "", false
	}
	a := s.accountsSvc()
	var name string
	err := a.db.QueryRowContext(r.Context(), `SELECT l.link_id, COALESCE(n.name, '') FROM account_node_links l
		LEFT JOIN nodes n ON n.public_key = l.pubkey
		WHERE l.account_id = ? AND l.pubkey = ? AND l.status = 'active'`, aid, pk).Scan(&linkID, &name)
	if err == nil {
		var hidden map[string][]string
		if hidden, err = s.hiddenIdentityNames(r.Context(), []string{pk}); err == nil && identityHidden(s.cfg, pk, append(hidden[pk], name)...) {
			err = sql.ErrNoRows
		}
	}
	if err == sql.ErrNoRows || isMissingAccountTable(err) {
		writeError(w, http.StatusNotFound, "Not found")
		return "", "", false
	}
	if err != nil {
		log.Printf("[accounts] owner check failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the link")
		return "", "", false
	}
	return pk, linkID, true
}

// reviewOf is why link linkID's edits go to review now: an open objection,
// or probation (until when); "" when they apply at once. The ingestor
// decides by the same SQL.
func (a *accountService) reviewOf(ctx context.Context, linkID string) (string, *int64, error) {
	var objected bool
	if err := a.db.QueryRowContext(ctx, account.ObjectedSQL, linkID).Scan(&objected); err != nil {
		return "", nil, err
	}
	if objected {
		return ReviewObjection, nil, nil
	}
	p := a.limits.Probation.Milliseconds()
	if p <= 0 {
		return "", nil, nil
	}
	nowMs := a.now().UnixMilli()
	var probation bool
	if err := a.db.QueryRowContext(ctx, account.ProbationSQL, linkID, nowMs, p).Scan(&probation); err != nil {
		return "", nil, err
	}
	if !probation {
		return "", nil, nil
	}
	var joined int64
	if err := a.db.QueryRowContext(ctx, account.JoinedSQL, linkID).Scan(&joined); err != nil {
		return "", nil, err
	}
	until := joined + p
	return ReviewProbation, &until, nil
}

// POST /api/account/nodes/{pubkey}/station
func (s *Server) handleAccountStation(w http.ResponseWriter, r *http.Request) {
	a, c := s.accountsSvc(), s.antennaClaims()
	if !a.enabled || !c.enabled {
		noStore(w)
		writeError(w, http.StatusForbidden, "station data is closed on this site")
		return
	}
	review := ""
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AntennaClaimRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxClaimBodyBytes), &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		e := antennaclaim.Edit(body)
		if !c.checkEdit(w, e) {
			return false
		}
		pk, linkID, ok := s.ownedNodeLink(w, r, cmd.AccountID)
		if !ok {
			return false
		}
		// Hidden, unknown and unpositioned nodes: the claim's one 404. A
		// clear-only edit needs no position (the ingestor takes it without
		// one), so an owner can withdraw their data from a node that no
		// longer reports one (review PR#1095 F5); ownedNodeLink has
		// already refused a hidden node.
		if _, ok := s.resolveTerrainEnd(r.Context(), terrainRef{pubkey: pk}); !ok && !e.ClearOnly() {
			writeError(w, http.StatusNotFound, "Not found")
			return false
		}
		var err error
		if review, _, err = a.reviewOf(r.Context(), linkID); err != nil {
			log.Printf("[accounts] review check failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the link")
			return false
		}
		cmd.Op, cmd.PubKey, cmd.Station = account.OpStationSet, pk, &e
		return true
	}, func(cmd account.Command) interface{} {
		a.rememberOwnerEdit(cmd.RequestID)
		return AccountStationResponse{RequestID: cmd.RequestID, Review: review}
	})
}

// ownerListOp reports whether op can take an owner off the public owner
// list or change the node page's owner count (#1114 M2 review F1): a
// visibility change, a leave, an account deletion, an administrator's
// removal or an upheld objection. Withdrawn consent must show at once.
// A profile change (#1186) is remembered by its handler only when it
// changes the public name (publicNameAfter).
func ownerListOp(op string) bool {
	switch op {
	case account.OpLinkVisibility, account.OpLeave, account.OpDelete, account.OpAdminLinkRemove, account.OpAdminObjectionDecide:
		return true
	}
	return false
}

// rememberOwnerEdit records a queued write whose "done" must drop the owner
// snapshots (ownerEdits). At the cap (linkOwnerCap) the older half is
// dropped: a write nobody polls any more only waits for the snapshots' own
// expiry.
func (a *accountService) rememberOwnerEdit(id string) {
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	if a.ownerEdits[id] {
		return
	}
	if limit := a.linkOwnerCap(); len(a.ownerEditsOrder) >= limit {
		drop := len(a.ownerEditsOrder) - limit/2
		for _, old := range a.ownerEditsOrder[:drop] {
			delete(a.ownerEdits, old)
		}
		a.ownerEditsOrder = append([]string(nil), a.ownerEditsOrder[drop:]...)
	}
	a.ownerEdits[id] = true
	a.ownerEditsOrder = append(a.ownerEditsOrder, id)
}

// takeOwnerEdit reports whether id is a remembered owner edit, and forgets
// it: its "done" drops the snapshots once.
func (a *accountService) takeOwnerEdit(id string) bool {
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	if !a.ownerEdits[id] {
		return false
	}
	delete(a.ownerEdits, id)
	return true
}

// GET /api/account/nodes/{pubkey}/history
func (s *Server) handleAccountStationHistory(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	aid := sess.claims.AccountID
	pk, linkID, ok := s.ownedNodeLink(w, r, aid)
	if !ok {
		return
	}
	resp, err := s.readStationHistory(r.Context(), aid, pk, linkID)
	if err != nil {
		log.Printf("[accounts] station history failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the change log")
		return
	}
	writeJSON(w, resp)
}

// readStationHistory is four indexed reads: the node's active links (for
// the co-owner labels, at most HardMaxOwnersPerNode), the node's photo
// change log (#1304 M2), the link tiers of the edits, and the node's last
// MaxHistoryEntries decided claim rows.
func (s *Server) readStationHistory(ctx context.Context, aid, pk, linkID string) (AccountStationHistoryResponse, error) {
	a := s.accountsSvc()
	resp := AccountStationHistoryResponse{PubKey: pk, Entries: []AccountStationHistoryEntry{}, PhotoChanges: []AccountPhotoChange{}}
	var err error
	if resp.Review, resp.ReviewUntil, err = a.reviewOf(ctx, linkID); err != nil {
		return resp, err
	}
	// The owner card's labels: the other active owners in the order they
	// joined (readLinks).
	labels := map[string]string{}
	rows, err := a.db.QueryContext(ctx, `SELECT link_id, account_id = ? FROM account_node_links
		WHERE pubkey = ? AND status = 'active' ORDER BY created_at, link_id LIMIT ?`, aid, pk, account.HardMaxOwnersPerNode)
	if err != nil {
		return resp, err
	}
	for rows.Next() {
		var id string
		var mine bool
		if err := rows.Scan(&id, &mine); err != nil {
			rows.Close()
			return resp, err
		}
		if !mine {
			labels[id] = account.CoOwnerLabel(len(labels))
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return resp, err
	}
	if resp.PhotoChanges, err = readPhotoChanges(ctx, a.db, aid, pk, labels); err != nil {
		return resp, err
	}
	hr, err := a.db.QueryContext(ctx, `SELECT COALESCE(c.proven_at, c.created_at), c.status, COALESCE(c.via, ''), COALESCE(c.account_id, ''),
		COALESCE(c.link_id, ''), COALESCE(l.tier, ''), COALESCE(c.height_op, ''), c.height_m, COALESCE(c.details_op, ''),
		c.height_in_force OR c.details_in_force,
		c.antenna_type, c.gain_dbi, c.power_mask, c.installation, c.contact_public, c.hardware, c.hardware_model, c.request_id, `+stationFieldsSQL+`
		FROM node_antenna_claims c LEFT JOIN account_node_links l ON l.link_id = c.link_id
		WHERE c.pubkey = ? AND c.status NOT IN ('pending', 'expired')
		ORDER BY 1 DESC, c.request_id DESC LIMIT ?`, pk, account.MaxHistoryEntries)
	if err != nil {
		return resp, err
	}
	defer hr.Close()
	for hr.Next() {
		var (
			e                               AccountStationHistoryEntry
			reqID, acc, link                string
			h, gain                         sql.NullFloat64
			mask                            sql.NullInt64
			typ, inst, contact, hw, hwModel sql.NullString
			sf                              stationFieldsScan
		)
		dest := []interface{}{&e.At, &e.Status, &e.Via, &acc, &link, &e.Tier, &e.HeightOp, &h, &e.DetailsOp, &e.InForce,
			&typ, &gain, &mask, &inst, &contact, &hw, &hwModel, &reqID}
		if err := hr.Scan(append(dest, sf.dest()...)...); err != nil {
			return resp, err
		}
		e.InForce = e.InForce && e.Status == antennaclaim.StatusApproved
		e.HeightM = claimFloat(h)
		if e.DetailsOp == antennaclaim.PartSet {
			e.Details = claimDetails(typ, gain, mask, inst, contact, hw, hwModel, sf)
		}
		switch {
		case e.Via != account.ViaLink:
			e.Via, e.By, e.Tier = account.ViaAdvert, historyAdvertClaim, ""
		case acc == aid:
			e.By, e.Mine = historyYou, true
		case labels[link] != "":
			e.By = labels[link]
		default:
			e.By = historyFormerOwner
		}
		// A public contact waiting for review (probation or an objection)
		// has not passed it: only its author sees it before approval
		// (review PR#1095 F6).
		if e.Details != nil && e.Status == antennaclaim.StatusProven && !e.Mine {
			e.Details.ContactPublic = ""
		}
		if e.Mine && e.Status == antennaclaim.StatusProven && e.DetailsOp == antennaclaim.PartSet {
			e.RequestID = reqID
		}
		resp.Entries = append(resp.Entries, e)
	}
	return resp, hr.Err()
}
