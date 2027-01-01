package main

// Several companions per account (#1129) — the read-only server side.
//
// An account has 1 to accounts.maxIdentities companions
// (account_identities); any of them signs in to the same account. This file
// lists them to the account itself (label, the first 8 hex characters of
// the key, never the key), and queues adding, removing and labelling one;
// the ingestor applies every write (#1283, cmd/ingestor/accounts_identities.go).
//
// Adding needs a fresh proof from the companion while signed in (owner
// decision 2): the code in its name and a flood advert (POST
// /api/account/identities, as a sign-in code), or its signature over a
// challenge with its own prefix (POST /api/account/identities/add/challenge and
// /signed, bound to the public host like the Bluetooth/USB sign-in, #1170).
// The signature path needs a known companion (heard on air, not
// blacklisted: knownCompanion at the challenge and again at the signature);
// it never creates an account. Before queueing, the server only
// refuses what the account may know: an unknown, non-companion or
// blacklisted key (the sign-in's 404), a companion on this account already,
// and the cap. Whether the key belongs to another account is decided by the
// ingestor after the proof (owner decision 1: refused, never merged), so a
// signed-in user cannot probe which companions have an account.
//
// Removing one (DELETE /api/account/identities/{id}) ends every session of
// the account, this browser's cookie at once, and is never charged to a
// write window (account.SkipsWriteBudget), like sign out everywhere.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// AccountIdentity is one companion of the account, as GET /api/account
// shows it to the account itself: never the full key.
type AccountIdentity struct {
	ID          string `json:"id"`     // the random identity id the remove and label routes name
	Prefix      string `json:"prefix"` // the key's first 8 hex characters
	Label       string `json:"label,omitempty"`
	Name        string `json:"name,omitempty"` // the companion's advert name, as last heard
	AddedAt     int64  `json:"addedAt"`
	LastLoginAt *int64 `json:"lastLoginAt,omitempty"` // absent until it signs in
	Current     bool   `json:"current"`               // this session signed in with it
	// Scout: the companion's key is a Scout's, or was within
	// ScoutSignInBlockDays (channelregistry/account scout.go). It cannot
	// sign in; a session it made goes on.
	Scout bool `json:"scout,omitempty"`
}

// AccountIdentityAddRequest is POST /api/account/identities and
// POST /api/account/identities/add/challenge.
type AccountIdentityAddRequest struct {
	PubKey string `json:"pubkey"`
}

// AccountIdentityIssuedResponse is the 202 of POST /api/account/identities:
// the code for the companion's name, as a sign-in code.
type AccountIdentityIssuedResponse struct {
	RequestID       string `json:"requestId"`
	Code            string `json:"code"`
	ExpiresAt       int64  `json:"expiresAt"`
	NameBudgetBytes int    `json:"nameBudgetBytes"`
	SuggestedName   string `json:"suggestedName"`
}

// AccountIdentitySignedRequest is POST /api/account/identities/add/signed:
// the companion's signature over this account's add challenge.
type AccountIdentitySignedRequest struct {
	ChallengeID string `json:"challengeId"`
	Signature   string `json:"signature"`
}

// AccountIdentityLabelRequest is POST /api/account/identities/{id}/label;
// "" clears the label.
type AccountIdentityLabelRequest struct {
	Label string `json:"label"`
}

// AccountIdentityStatusResponse is GET /api/account/identities/requests/{id}:
// queued, pending (waiting for the advert), added, expired, refused (the
// proof came, Refusal says why: taken, mine or cap) or error (Error says
// why).
type AccountIdentityStatusResponse struct {
	Status    string `json:"status"`
	Refusal   string `json:"refusal,omitempty"`
	Error     string `json:"error,omitempty"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
}

// Identity request statuses beyond the shared ones.
const (
	identityAdded   = "added"
	identityRefused = "refused"
)

// readIdentities lists the session's account's companions, oldest first:
// one query by the (account_id, added_at) index, at most HardMaxIdentities
// rows, joined to their advert names, and one by the observers' primary
// key for which of them are Scouts (scoutSignInBlockedAmong).
func (s *Server) readIdentities(ctx context.Context, sess accountSession) ([]AccountIdentity, error) {
	rows, err := s.accountsSvc().db.QueryContext(ctx, `SELECT i.identity_id, i.pubkey, COALESCE(i.label, ''), COALESCE(n.name, ''),
		i.added_at, i.last_login_at FROM account_identities i LEFT JOIN nodes n ON n.public_key = i.pubkey
		WHERE i.account_id = ? ORDER BY i.added_at, i.identity_id LIMIT ?`, sess.claims.AccountID, account.HardMaxIdentities)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AccountIdentity{}
	pks := []string{}
	for rows.Next() {
		var id AccountIdentity
		var pk string
		var last sql.NullInt64
		if err := rows.Scan(&id.ID, &pk, &id.Label, &id.Name, &id.AddedAt, &last); err != nil {
			return nil, err
		}
		id.Prefix = pk[:identityPrefixLen]
		id.LastLoginAt = nullInt64Ptr(last)
		id.Current = id.ID == sess.identityID
		out = append(out, id)
		pks = append(pks, pk)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close() // before the next read: the pool may hold one connection
	scouts, err := s.scoutSignInBlockedAmong(ctx, pks, s.accountsSvc().now().UnixMilli())
	if err != nil {
		return nil, err
	}
	for i, pk := range pks {
		out[i].Scout = scouts[strings.ToLower(pk)]
	}
	return out, nil
}

// identityRoom answers 409 and returns false when pk is on the session's
// account already or the account has maxIdentities companions: one indexed
// read of the account's own companions. Nothing here says whether pk is on
// another account; the ingestor decides that after the proof.
func (s *Server) identityRoom(w http.ResponseWriter, r *http.Request, aid, pk string) bool {
	a := s.accountsSvc()
	var n, mine int
	if err := a.db.QueryRowContext(r.Context(), `SELECT COUNT(*), COALESCE(SUM(pubkey = ?), 0) FROM account_identities WHERE account_id = ?`,
		pk, aid).Scan(&n, &mine); err != nil {
		log.Printf("[accounts] companions read failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the account")
		return false
	}
	switch {
	case mine > 0:
		writeError(w, http.StatusConflict, account.IdentityRefusalText(account.RefusalMine))
		return false
	case n >= a.limits.MaxIdentities:
		writeError(w, http.StatusConflict, account.IdentityRefusalText(account.RefusalCap))
		return false
	}
	return true
}

// identitiesDisabled answers 403 when the operator switched accounts off:
// no companion is added then (as no node is linked, handleAccountLinks).
func identitiesDisabled(w http.ResponseWriter, a *accountService) bool {
	if a.enabled {
		return false
	}
	noStore(w)
	writeError(w, http.StatusForbidden, "accounts are disabled")
	return true
}

// decodeCompanionKey reads an AccountIdentityAddRequest body and its key,
// answering 400 itself.
func decodeCompanionKey(w http.ResponseWriter, r *http.Request) (string, bool) {
	var body AccountIdentityAddRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return "", false
	}
	pk := strings.ToLower(strings.TrimSpace(body.PubKey))
	if !antennaclaim.ValidPubKey(pk) {
		writeError(w, http.StatusBadRequest, "invalid public key")
		return "", false
	}
	return pk, true
}

// POST /api/account/identities: a code to add a companion by its advert.
func (s *Server) handleAccountIdentityAdd(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	if identitiesDisabled(w, a) {
		return
	}
	var issued AccountIdentityIssuedResponse
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		pk, ok := decodeCompanionKey(w, r)
		if !ok {
			return false
		}
		name, budget, ok, err := s.companionForLogin(r.Context(), pk)
		if err != nil {
			log.Printf("[accounts] companion lookup failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the node")
			return false
		}
		if !ok {
			writeError(w, http.StatusNotFound, "Not found")
			return false
		}
		if !s.identityRoom(w, r, cmd.AccountID, pk) || s.scoutAddRefused(w, r, pk) {
			return false
		}
		code, err := antennaclaim.NewCode()
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not issue a code")
			return false
		}
		cmd.Op, cmd.PubKey, cmd.Code = account.OpIdentityAdd, pk, code
		issued = AccountIdentityIssuedResponse{Code: code, ExpiresAt: a.now().Add(a.limits.LoginTTL).UnixMilli(),
			NameBudgetBytes: budget, SuggestedName: antennaclaim.SuggestedName(name, code, budget)}
		return true
	}, func(cmd account.Command) interface{} {
		issued.RequestID = cmd.RequestID
		return issued
	})
}

// POST /api/account/identities/add/challenge: a challenge for the companion to
// sign (Bluetooth/USB), bound to this account and session generation.
// Charged to the account's write window.
func (s *Server) handleAccountIdentityChallenge(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	if identitiesDisabled(w, a) || a.signatureClosed(w) {
		return
	}
	noStore(w)
	if !sameOriginWrite(r, true, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	pk, ok := decodeCompanionKey(w, r)
	if !ok || !s.knownCompanion(w, r, pk) || !s.identityRoom(w, r, sess.claims.AccountID, pk) || s.scoutAddRefused(w, r, pk) {
		return
	}
	aid := sess.claims.AccountID
	if ok, wait := a.acctWrites.allowKey(aid); !ok {
		setRetryAfter(w, wait)
		writeError(w, http.StatusTooManyRequests, "too many account changes right now, please try again later")
		return
	}
	id, c, ok, err := a.issueChallenge(a.publicHost, pk, a.now().UnixMilli(), aid, sess.claims.Gen)
	if err != nil || !ok {
		a.acctWrites.refundKey(aid)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not issue a challenge")
			return
		}
		setRetryAfter(w, time.Minute)
		writeError(w, http.StatusTooManyRequests, "too many companions being added right now, please try again in a minute")
		return
	}
	writeJSON(w, AccountChallengeResponse{ChallengeID: id, Challenge: c.message, ExpiresAt: c.expiresAt})
}

// POST /api/account/identities/add/signed: the companion's signature over this
// account's add challenge. The challenge is taken whatever the outcome; it
// must be this account's, under this session's generation, and the
// signature the companion's. The ingestor checks it again and decides.
func (s *Server) handleAccountIdentitySigned(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	if identitiesDisabled(w, a) || a.signatureClosed(w) {
		return
	}
	noStore(w)
	if !sameOriginWrite(r, true, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	var body AccountIdentitySignedRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil ||
		!account.ValidAccountID(body.ChallengeID) || len(body.Signature) != account.SignatureHexLen || strings.ToLower(body.Signature) != body.Signature {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	nowMs := a.now().UnixMilli()
	c, ok := a.takeChallenge(body.ChallengeID, nowMs)
	if !ok || c.accountID != sess.claims.AccountID || c.gen != sess.claims.Gen || c.host != a.publicHost ||
		!account.VerifyAddIdentityChallenge(c.pubkey, c.message, body.Signature) {
		writeError(w, http.StatusUnauthorized, errAddSignatureRefused)
		return
	}
	if !s.knownCompanion(w, r, c.pubkey) || s.scoutAddRefused(w, r, c.pubkey) { // blacklisted, or a Scout's, since the challenge
		return
	}
	cmd := account.Command{RequestID: channelregistry.NewID(), Op: account.OpIdentityAddSigned, AccountID: sess.claims.AccountID,
		Gen: sess.claims.Gen, PubKey: c.pubkey, Challenge: c.message, Signature: body.Signature, CreatedAt: nowMs}
	if !a.enqueue(w, cmd) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(AccountAcceptedResponse{RequestID: cmd.RequestID})
}

// GET /api/account/identities/requests/{requestId}: an add's status. A stored
// proof is read for the session's own account only (another account's is
// 404). Before the ingestor stored it, the queue answers queued or its
// error, as GET /api/account/requests/{requestId} does for any request:
// the id is random and only its sender knows it.
func (s *Server) handleAccountIdentityStatus(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	noStore(w)
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	id := mux.Vars(r)["requestId"]
	if !channelregistry.ValidID(id) {
		writeError(w, http.StatusBadRequest, "invalid request id")
		return
	}
	var status string
	var refusal sql.NullString
	var exp int64
	err := a.db.QueryRowContext(r.Context(), `SELECT status, refusal, expires_at FROM account_proofs
		WHERE request_id = ? AND kind = 'identity' AND account_id = ?`, id, sess.claims.AccountID).Scan(&status, &refusal, &exp)
	switch {
	case err == nil:
		writeJSON(w, identityStatus(status, refusal.String, exp, a.now().UnixMilli()))
		return
	case err != sql.ErrNoRows:
		log.Printf("[accounts] companion status %s failed: %s", capTag(id), capErr(err, id))
		writeError(w, http.StatusInternalServerError, "could not read the request status")
		return
	}
	var res account.Result
	queued, err := a.queue.LookupValue(id, &res)
	switch {
	case errors.Is(err, channelregistry.ErrUnknownRequest):
		writeError(w, http.StatusNotFound, "Not found")
	case err != nil:
		log.Printf("[accounts] lookup %s failed: %s", capTag(id), capErr(err, id))
		writeError(w, http.StatusInternalServerError, "could not read the request status")
	case queued:
		writeJSON(w, AccountIdentityStatusResponse{Status: account.RequestQueued})
	case res.Status == account.RequestError:
		writeJSON(w, AccountIdentityStatusResponse{Status: account.RequestError, Error: res.Error})
	default:
		// Stored, but not for this account: not this session's to know.
		writeError(w, http.StatusNotFound, "Not found")
	}
}

// identityStatus maps a stored add-companion proof to its status.
func identityStatus(status, refusal string, expiresAt, nowMs int64) AccountIdentityStatusResponse {
	switch {
	case status == account.StatusProven && refusal != "":
		return AccountIdentityStatusResponse{Status: identityRefused, Refusal: refusal, Error: account.IdentityRefusalText(refusal)}
	case status == account.StatusProven:
		return AccountIdentityStatusResponse{Status: identityAdded}
	case status == account.StatusPending && nowMs <= expiresAt:
		return AccountIdentityStatusResponse{Status: account.StatusPending, ExpiresAt: expiresAt}
	}
	return AccountIdentityStatusResponse{Status: account.StatusExpired, ExpiresAt: expiresAt}
}

// ownIdentity answers 404 unless identity id is on account aid, and 409
// when refuseLast is set and it is the account's only companion.
func (s *Server) ownIdentity(w http.ResponseWriter, r *http.Request, aid, id string, refuseLast bool) bool {
	var n, mine int
	if err := s.accountsSvc().db.QueryRowContext(r.Context(), `SELECT COUNT(*), COALESCE(SUM(identity_id = ?), 0) FROM account_identities
		WHERE account_id = ?`, id, aid).Scan(&n, &mine); err != nil {
		log.Printf("[accounts] companions read failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the account")
		return false
	}
	if mine == 0 {
		writeError(w, http.StatusNotFound, "Not found")
		return false
	}
	if refuseLast && n <= 1 {
		writeError(w, http.StatusConflict, "this is the account's only companion. Delete the account instead")
		return false
	}
	return true
}

// DELETE /api/account/identities/{identityId}: remove a companion (a lost
// or stolen one). Every session ends, this browser's at once; never
// charged to a write window.
func (s *Server) handleAccountIdentityRemove(w http.ResponseWriter, r *http.Request) {
	s.accountWrite(w, r, false, true, func(cmd *account.Command) bool {
		id := mux.Vars(r)["identityId"]
		if !account.ValidIdentityID(id) {
			writeError(w, http.StatusBadRequest, "invalid companion id")
			return false
		}
		if !s.ownIdentity(w, r, cmd.AccountID, id, true) {
			return false
		}
		cmd.Op, cmd.IdentityID = account.OpIdentityRemove, id
		return true
	}, nil)
}

// POST /api/account/identities/{identityId}/label
func (s *Server) handleAccountIdentityLabel(w http.ResponseWriter, r *http.Request) {
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		id := mux.Vars(r)["identityId"]
		var body AccountIdentityLabelRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil || !account.ValidIdentityID(id) {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		label := strings.TrimSpace(body.Label)
		if label != "" && !account.ValidLabel(label) {
			writeError(w, http.StatusBadRequest, "the label must be 1-32 printable characters")
			return false
		}
		if !s.ownIdentity(w, r, cmd.AccountID, id, false) {
			return false
		}
		cmd.Op, cmd.IdentityID, cmd.Label = account.OpIdentityLabel, id, &label
		return true
	}, nil)
}
