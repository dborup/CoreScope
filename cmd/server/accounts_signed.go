package main

// Owner accounts (#1018 M1b) — sign in with a challenge the companion signs.
//
// The browser talks to the owner's companion over Web Bluetooth or Web
// Serial (public/companion-link.js), reads its key from SELF_INFO and asks
// for a challenge for that key. The companion signs the challenge with
// CMD_SIGN_START / CMD_SIGN_DATA / CMD_SIGN_FINISH (firmware
// examples/companion_radio/MyMesh.cpp:1732-1763); the private key never
// leaves the radio. The browser sends the signature back; the server checks
// it here and queues login-signed. From there it is M1's sign-in: the
// ingestor stores the proven sign-in (creating the account on a first
// sign-in), the browser polls GET /api/account/login/{id} and redeems it
// with its redeem secret at POST /api/account/session, under the same
// session rules.
//
// A challenge is:
//   - issued only for a known companion, like a code (companionForLogin: an
//     unknown node, another role and a blacklisted key are the same 404),
//     and charged to the same sign-in windows (loginsPerHour,
//     loginsPerMinutePerIP);
//   - held in memory only (#1283: no write), at most MaxPendingLogins, and
//     forgotten on a restart, so nothing issued before it can be replayed;
//   - single use: the first answer takes it out of the table, right or wrong;
//   - short-lived (account.SignChallengeTTL) and bound to the companion's
//     key, which the signed text names after a domain prefix
//     (account.SignChallengeMessage).

import (
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// AccountChallengeRequest is the body of POST /api/account/login/challenge.
type AccountChallengeRequest struct {
	PubKey string `json:"pubkey"`
}

// AccountChallengeResponse is the challenge for the companion to sign, as
// text; the companion signs its UTF-8 bytes.
type AccountChallengeResponse struct {
	ChallengeID string `json:"challengeId"`
	Challenge   string `json:"challenge"`
	ExpiresAt   int64  `json:"expiresAt"`
}

// AccountSignedLoginRequest is the body of POST /api/account/login/signed.
type AccountSignedLoginRequest struct {
	ChallengeID string `json:"challengeId"`
	Signature   string `json:"signature"`
}

// AccountSignedLoginResponse is the 202 of a checked signature: poll
// GET /api/account/login/{requestId}, then redeem with redeemSecret.
type AccountSignedLoginResponse struct {
	RequestID    string `json:"requestId"`
	RedeemSecret string `json:"redeemSecret"`
	ExpiresAt    int64  `json:"expiresAt"`
}

// signChallenge is one issued challenge: a sign-in, or adding the companion
// to account accountID under session generation gen (#1129), whose message
// has its own prefix (account.AddIDPrefix).
type signChallenge struct {
	pubkey    string
	message   string
	expiresAt int64  // Unix ms
	accountID string // "" for a sign-in
	gen       int64
}

// errSignatureRefused is the one answer for a signature that does not do:
// wrong key, another message, an expired, used or unknown challenge.
const errSignatureRefused = "the companion's signature was not accepted, please try again"

// maxAddChallengesPerAccount bounds the live add-companion challenges of one
// account (#1129); all accounts together hold at most a quarter of the
// table (MaxPendingLogins), so adds can never crowd out the sign-ins.
const maxAddChallengesPerAccount = 3

// issueChallenge stores a new challenge for pk: a sign-in when aid is "",
// else adding pk to account aid under generation gen. false when the table
// is full of live challenges, or for an add when the account or all adds
// have their share (maxAddChallengesPerAccount). Expired ones are swept
// when it is full or an add is over its share.
func (a *accountService) issueChallenge(pk string, nowMs int64, aid string, gen int64) (string, signChallenge, bool, error) {
	exp := nowMs + account.SignChallengeTTL.Milliseconds()
	newChallenge := account.NewSignChallenge
	if aid != "" {
		newChallenge = account.NewAddIdentityChallenge
	}
	nonce, msg, err := newChallenge(pk, exp)
	if err != nil {
		return "", signChallenge{}, false, err
	}
	c := signChallenge{pubkey: pk, message: msg, expiresAt: exp, accountID: aid, gen: gen}
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	if a.challenges == nil {
		a.challenges = map[string]signChallenge{}
	}
	if len(a.challenges) >= a.limits.MaxPendingLogins || (aid != "" && !a.addChallengeRoom(aid, nowMs, false)) {
		for id, old := range a.challenges {
			if old.expiresAt < nowMs {
				delete(a.challenges, id)
			}
		}
		if len(a.challenges) >= a.limits.MaxPendingLogins || (aid != "" && !a.addChallengeRoom(aid, nowMs, true)) {
			return "", signChallenge{}, false, nil
		}
	}
	a.challenges[nonce] = c
	return nonce, c, true, nil
}

// addChallengeRoom reports whether account aid may hold one more add
// challenge: under maxAddChallengesPerAccount of its own and a quarter of
// the table for all accounts. Counts only live ones when swept is false.
// O(MaxPendingLogins); the caller holds claimMu.
func (a *accountService) addChallengeRoom(aid string, nowMs int64, swept bool) bool {
	mine, adds := 0, 0
	for _, c := range a.challenges {
		if c.accountID == "" || (!swept && c.expiresAt < nowMs) {
			continue
		}
		adds++
		if c.accountID == aid {
			mine++
		}
	}
	return mine < maxAddChallengesPerAccount && adds < a.limits.MaxPendingLogins/4
}

// takeChallenge removes challenge id and returns it while it is live: one
// answer per challenge, whatever its outcome.
func (a *accountService) takeChallenge(id string, nowMs int64) (signChallenge, bool) {
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	c, ok := a.challenges[id]
	if !ok {
		return c, false
	}
	delete(a.challenges, id)
	return c, nowMs <= c.expiresAt
}

// POST /api/account/login/challenge
func (s *Server) handleAccountChallenge(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	noStore(w)
	if !a.enabled {
		writeError(w, http.StatusForbidden, "sign-in is disabled")
		return
	}
	if !sameOriginWrite(r, true, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return
	}
	var body AccountChallengeRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	pk := strings.ToLower(strings.TrimSpace(body.PubKey))
	if !antennaclaim.ValidPubKey(pk) {
		writeError(w, http.StatusBadRequest, "invalid public key")
		return
	}
	if !s.knownCompanion(w, r, pk) {
		return
	}
	if a.sessionKey() == nil {
		writeError(w, http.StatusServiceUnavailable, "sign-in is not available yet, please try again later")
		return
	}
	if ok, wait := a.ipLimiter.allow(r); !ok {
		writeRateLimited(w, wait)
		return
	}
	if ok, wait := a.logins.allow(a.now(), a.limits.LoginsPerHour); !ok {
		a.ipLimiter.refund(r)
		setRetryAfter(w, wait)
		writeError(w, http.StatusTooManyRequests, "too many sign-ins right now, please try again later")
		return
	}
	id, c, ok, err := a.issueChallenge(pk, a.now().UnixMilli(), "", 0)
	if err != nil || !ok {
		a.logins.refund()
		a.ipLimiter.refund(r)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not issue a challenge")
			return
		}
		setRetryAfter(w, time.Minute)
		writeError(w, http.StatusServiceUnavailable, "too many sign-ins right now, please try again later")
		return
	}
	writeJSON(w, AccountChallengeResponse{ChallengeID: id, Challenge: c.message, ExpiresAt: c.expiresAt})
}

// knownCompanion answers M1's 404 (or a 500) unless pk is a known companion
// that is not blacklisted.
func (s *Server) knownCompanion(w http.ResponseWriter, r *http.Request, pk string) bool {
	_, _, ok, err := s.companionForLogin(r.Context(), pk)
	if err != nil {
		log.Printf("[accounts] companion lookup failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the node")
		return false
	}
	if !ok {
		writeError(w, http.StatusNotFound, "Not found")
	}
	return ok
}

// POST /api/account/login/signed
func (s *Server) handleAccountSignedLogin(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	noStore(w)
	if !a.enabled {
		writeError(w, http.StatusForbidden, "sign-in is disabled")
		return
	}
	if !sameOriginWrite(r, true, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return
	}
	var body AccountSignedLoginRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil ||
		!account.ValidAccountID(body.ChallengeID) || len(body.Signature) != account.SignatureHexLen || strings.ToLower(body.Signature) != body.Signature {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	nowMs := a.now().UnixMilli()
	c, ok := a.takeChallenge(body.ChallengeID, nowMs)
	if !ok || c.accountID != "" || !account.VerifySignedChallenge(c.pubkey, c.message, body.Signature) {
		writeError(w, http.StatusUnauthorized, errSignatureRefused)
		return
	}
	// The companion may have been blacklisted since the challenge.
	if !s.knownCompanion(w, r, c.pubkey) {
		return
	}
	secret, hash, err := account.NewRedeemSecret()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not start the sign-in")
		return
	}
	cmd := account.Command{RequestID: channelregistry.NewID(), Op: account.OpLoginSigned, PubKey: c.pubkey, RedeemHash: hash,
		Challenge: c.message, Signature: body.Signature, CreatedAt: nowMs}
	if !a.enqueue(w, cmd) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(AccountSignedLoginResponse{RequestID: cmd.RequestID, RedeemSecret: secret, ExpiresAt: c.expiresAt})
}
