package main

// Owner accounts (#1170 M2, replacing #1018 M1b) — sign in with the
// companion's signature over Bluetooth or USB.
//
// The browser asks for a challenge, talks to the owner's companion over Web
// Bluetooth or Web Serial (public/companion-link.js), reads its key from
// SELF_INFO and has it sign the challenge with CMD_SIGN_START /
// CMD_SIGN_DATA / CMD_SIGN_FINISH (firmware
// examples/companion_radio/MyMesh.cpp; companion firmware v1.4.0 or newer).
// The private key never leaves the radio. The browser sends the key and the
// signature back; the server checks them here and, on success, mints the
// same stateless session as a code sign-in, naming that companion (#1129).
//
// Owner decision (2026-12-05): only a companion that is already on an
// account (proven once by the code in its name, heard on air) and not
// blacklisted may sign in this way. A signature never creates an account,
// and the server writes nothing (#1283): the only command it queues is a
// signin-touch after a successful sign-in, at most once per companion per
// day (touchLastSignIn): it moves the account's last sign-in, so an account
// used only this way is not deleted as inactive, and the companion's own
// (#1170 R3). A refusal queues nothing. The per-request
// revocation read of the session check (session_gen, the companion still on
// the account, not blacklisted) applies to this session as to any other.
//
// A challenge (account.SignChallengeMessage) is:
//   - bound to the public host (accounts.go publicHost: the host of
//     branding.publicBaseUrl, never a request header), so a signature made for
//     another honest site is useless here, and one made for this site is
//     useless there. It does not stop a live relay: the companion signs
//     whatever it is given and the owner never sees the text, so a page that
//     gets the owner to connect their companion to it can fetch a challenge
//     from this site and have it signed. Only the browser's device picker
//     (shown on the other site's own origin) stands in the way; this is why
//     the feature is off by default (docs: configuration.md);
//   - charged to the sign-in windows (loginsPerHour, loginsPerMinutePerIP);
//   - held in memory only, at most MaxPendingLogins, and forgotten on a
//     restart;
//   - single use: the first answer takes it out of the table, right or wrong;
//   - short-lived (account.SignChallengeTTL).
//
// Every refusal is the same 401: an unknown challenge, an expired or used
// one, another host, a malformed or wrong signature, a key on no account and
// a blacklisted key. The signature is checked before the account lookup, so
// only the key's holder ever reaches the lookup: nobody can probe which keys
// have an account.
//
// The whole sign-in is behind accounts.companionSignIn.enabled (off by
// default) and a valid branding.publicBaseUrl (#1172 F1): without either,
// both routes answer 404. Without a configured host there is nothing to
// bind a challenge to: Host and Origin are the client's to choose.
//
// Adding another companion by signature (#1129, accounts_identities.go)
// shares the challenge table and the host binding, with its own prefix
// (account.AddIDPrefix); it stays a queued, ingestor-applied write.

import (
	"database/sql"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// AccountChallengeResponse is the challenge for the companion to sign, as
// text; the companion signs its ASCII bytes.
type AccountChallengeResponse struct {
	ChallengeID string `json:"challengeId"`
	Challenge   string `json:"challenge"`
	ExpiresAt   int64  `json:"expiresAt"`
}

// AccountSignedLoginRequest is the body of POST /api/account/login/signed.
type AccountSignedLoginRequest struct {
	ChallengeID string `json:"challengeId"`
	PubKey      string `json:"pubkey"`
	Signature   string `json:"signature"`
}

// signChallenge is one issued challenge: a sign-in (accountID ""), or adding
// companion pubkey to account accountID under session generation gen
// (#1129).
type signChallenge struct {
	message   string
	host      string
	pubkey    string // an add's companion; "" for a sign-in
	expiresAt int64  // Unix ms
	accountID string // "" for a sign-in
	gen       int64
}

// errSignatureRefused is the one answer for a sign-in signature that does
// not do. errAddSignatureRefused is the add-companion path's.
const (
	errSignatureRefused    = "the companion's signature was not accepted. If it is not on an account yet, prove it once with the code in the name"
	errAddSignatureRefused = "the companion's signature was not accepted, please try again"
)

// maxAddChallengesPerAccount bounds the live add-companion challenges of one
// account (#1129); all accounts together hold at most a quarter of the
// table (MaxPendingLogins), so adds can never crowd out the sign-ins.
const maxAddChallengesPerAccount = 3

// setPublicHost sets the host challenges are bound to (the host of
// branding.publicBaseUrl, from newHTTPRouter) when it is a valid sign host,
// and warns at startup when there is none while accounts are open: then
// signing in and adding a companion by signature stay off (404), #1172 F1.
func (a *accountService) setPublicHost(h string) {
	h = strings.ToLower(h)
	if !account.ValidSignHost(h) {
		h = ""
	}
	a.publicHost = h
	if h != "" || !a.enabled {
		return
	}
	what := "adding a companion by Bluetooth/USB is"
	if a.companionSignIn {
		what = "companion sign-in (accounts.companionSignIn) and adding a companion by Bluetooth/USB are"
	}
	log.Printf("[accounts] WARNING: branding.publicBaseUrl is missing or invalid, so %s off: "+
		"a signature challenge must name the configured public host", what)
}

// signatureClosed answers 404 while no public host is configured: signing
// in and adding a companion by signature are off then (#1172 F1).
func (a *accountService) signatureClosed(w http.ResponseWriter) bool {
	if a.publicHost != "" {
		return false
	}
	noStore(w)
	writeError(w, http.StatusNotFound, "Not found")
	return true
}

// issueChallenge stores a new challenge for host: a sign-in when aid is "",
// else adding pk to account aid under generation gen. false when the table
// is full of live challenges, or for an add when the account or all adds
// have their share (maxAddChallengesPerAccount). Expired ones are swept
// when it is full or an add is over its share.
func (a *accountService) issueChallenge(host, pk string, nowMs int64, aid string, gen int64) (string, signChallenge, bool, error) {
	exp := nowMs + account.SignChallengeTTL.Milliseconds()
	var nonce, msg string
	var err error
	if aid == "" {
		nonce, msg, err = account.NewSignChallenge(host, exp)
	} else {
		nonce, msg, err = account.NewAddIdentityChallenge(host, pk, exp)
	}
	if err != nil {
		return "", signChallenge{}, false, err
	}
	c := signChallenge{message: msg, host: host, pubkey: pk, expiresAt: exp, accountID: aid, gen: gen}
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

// companionSignInClosed answers 404 while the companion sign-in is off (or
// no public host is configured), and 403 for a cross-site request; jsonBody
// also requires Content-Type: application/json (#1172 F2).
func (a *accountService) companionSignInClosed(w http.ResponseWriter, r *http.Request, jsonBody bool) bool {
	noStore(w)
	if !a.enabled || !a.companionSignIn || a.publicHost == "" {
		writeError(w, http.StatusNotFound, "Not found")
		return true
	}
	if !sameOriginWrite(r, jsonBody, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return true
	}
	return false
}

// POST /api/account/login/challenge: no body (any is ignored).
func (s *Server) handleAccountChallenge(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	if a.companionSignInClosed(w, r, false) {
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
	id, c, ok, err := a.issueChallenge(a.publicHost, "", a.now().UnixMilli(), "", 0)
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

// signedCompanionSQL finds the account a companion is on: one read by
// account_identities' UNIQUE pubkey index, the account by primary key.
const signedCompanionSQL = `SELECT i.identity_id, i.last_login_at, a.account_id, a.session_gen, a.last_login_at, n.name
	FROM account_identities i JOIN accounts a ON a.account_id = i.account_id
	LEFT JOIN nodes n ON n.public_key = i.pubkey
	WHERE i.pubkey = ?`

// POST /api/account/login/signed: {challengeId, pubkey, signature}. 200 with
// the session cookie and AccountSessionResponse, or the one 401.
func (s *Server) handleAccountSignedLogin(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	if a.companionSignInClosed(w, r, true) {
		return
	}
	var body AccountSignedLoginRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	key := a.sessionKey()
	if key == nil {
		writeError(w, http.StatusServiceUnavailable, "sign-in is not available yet, please try again later")
		return
	}
	refused := func() { writeError(w, http.StatusUnauthorized, errSignatureRefused) }
	nowMs := a.now().UnixMilli()
	c, ok := a.takeChallenge(body.ChallengeID, nowMs)
	if !ok || c.accountID != "" || c.host != a.publicHost ||
		!account.VerifySignedChallenge(body.PubKey, c.message, body.Signature) {
		refused()
		return
	}
	pk := body.PubKey // lowercase hex: VerifySignedChallenge checked it
	if identityHidden(s.cfg, pk) {
		refused()
		return
	}
	// A Scout's key never signs in (account/scout.go): the same 401.
	if blocked, err := s.scoutSignInBlocked(r.Context(), pk, nowMs); err != nil {
		log.Printf("[accounts] companion sign-in Scout lookup failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the account")
		return
	} else if blocked {
		refused()
		return
	}
	var iid, aid string
	var gen, lastLogin int64
	var idLastLogin sql.NullInt64
	var name sql.NullString
	err := a.db.QueryRowContext(r.Context(), signedCompanionSQL, pk).Scan(&iid, &idLastLogin, &aid, &gen, &lastLogin, &name)
	if isMissingIdentitiesTable(err) {
		setRetryAfter(w, time.Minute)
		writeError(w, http.StatusServiceUnavailable, "accounts are being upgraded, please try again in a minute")
		return
	}
	if err == sql.ErrNoRows || isMissingAccountTable(err) {
		refused()
		return
	}
	if err != nil {
		log.Printf("[accounts] companion sign-in lookup failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the account")
		return
	}
	claims, err := account.NewClaims(aid, iid, gen, nowMs, nowMs, a.limits)
	if err != nil {
		refused()
		return
	}
	tok, err := account.SignSession(key, claims)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not start the session")
		return
	}
	// The sign-in wrote nothing else, so keep the account's last sign-in
	// fresh like the passkey sign-in does (#1172 F3), and this companion's
	// own, which #/account shows (#1170 R3).
	a.touchLastSignIn(signInTouch{aid: aid, gen: gen, accountLast: lastLogin, iid: iid, identityLast: idLastLogin.Int64}, nowMs)
	setSessionCookie(w, account.CookieName, tok, claims.ExpiresAt, nowMs)
	writeJSON(w, AccountSessionResponse{IdentityPrefix: pk[:identityPrefixLen], IdentityName: name.String, ExpiresAt: claims.ExpiresAt})
}
