package main

// Passkeys (#1170 M1) — the read-only server side.
//
// An owner adds a passkey to the account from a session that is already
// signed in, then signs in with it: no rename, no advert, no observer. The
// on-air proof (the code in the companion's name) stays the only way to make
// an account or add a companion, and the recovery when a passkey is lost.
//
// Both WebAuthn ceremonies run here with github.com/go-webauthn/webauthn:
//   - the relying party id is the host of branding.publicBaseUrl and the only
//     accepted origin its scheme://host[:port]; without it passkeys stay off.
//     The library checks the authenticator's rpIdHash byte for byte and
//     compares the client's origin by scheme and host (case-insensitive),
//     dropping a default port (:443, :80) and ignoring any path;
//   - user verification is required (by the library, and again here from
//     this assertion's own flags, passkeyAssertionOK), attestation is "none" (nothing about
//     the authenticator's make is asked for or kept), a resident key is
//     required so the sign-in needs no user name;
//   - a ceremony's challenge lives in passkeyChallenges only (#1283: no
//     write): at most MaxPendingLogins, passkeyChallengeTTL long, single use
//     (the first answer takes it, right or wrong), forgotten on a restart.
//     A registration challenge is bound to the account and the session
//     generation that asked for it; at most maxPasskeyRegsPerAccount live.
//
// Writes go through the account queue like every other account write: a
// verified registration as passkey-add (charged to the write windows), a
// removal as passkey-remove (a revocation: never charged, ends every
// session), and a sign-in's use as passkey-used.
//
// The sign counter: go-webauthn never refuses a counter itself; it sets
// CloneWarning when one did not grow past the stored one (synced passkeys
// report 0 and are never checked), and passkeyAssertionOK refuses it. The stored
// counter and last_used_at are written by
// passkey-used at most once per credential per account.PasskeyUseInterval,
// never once per sign-in; between those writes passkeyUse keeps each
// credential's highest counter in memory (bounded, passkeyUseCap), so a
// counter that goes back is refused at once too. Only a sign-in that is about
// to succeed is remembered (counterOK runs after the companion read).
//
// A passkey sign-in mints exactly the session of any other sign-in. It names
// the account's oldest companion that is not blacklisted (a passkey belongs
// to the account, not to a companion); an account whose companions are all
// blacklisted cannot sign in by passkey either. The session check then holds
// that companion to the blacklist on every request, as for any session. It
// keeps the account's last sign-in fresh with touchLastSignIn
// (accounts_signin_touch.go), at most once per account per day.
//
// Sign-in options are charged to their own hourly window (passkeyOptions,
// loginsPerHour in size) and the per-IP window, not to the global sign-in
// window: they cost only a bounded in-memory challenge, and a script that
// spends them must not block code or companion sign-ins.
//
// Cost: not a hot path. A registration reads the account's passkeys (at most
// MaxPasskeys rows by index); a sign-in reads one passkey by primary key and
// the account's companions (at most maxIdentities rows by index).

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry/account"
)

const (
	// maxPasskeyBodyBytes caps a ceremony's answer (an attestation object
	// with an RSA key and its client data stays under 4 KiB).
	maxPasskeyBodyBytes = 16 << 10
	// passkeyChallengeTTL is a ceremony's lifetime, as the M1b challenges.
	passkeyChallengeTTL = account.SignChallengeTTL
	// maxPasskeyRegsPerAccount bounds one account's live registrations.
	maxPasskeyRegsPerAccount = 3
	// passkeyUseCap bounds passkeyUse: credentials signed in with in the
	// last PasskeyUseInterval. Past it a sign-in still works; its use is
	// then neither remembered nor written.
	passkeyUseCap = 4096
	// errPasskeyRefused is the one answer for a sign-in that does not do.
	errPasskeyRefused = "this passkey cannot sign in here. Sign in with your companion instead"
)

// passkeyRP is the configured relying party.
type passkeyRP struct {
	rpID   string
	origin string
	site   string // branding.siteName, for the passkey's user name
	wa     *webauthn.WebAuthn
}

// configPublicBase is branding.publicBaseUrl as configured in config.json,
// or "": the main app's address, which the passkeys' relying party and the
// admin console's host name are checked against.
func configPublicBase(cfg *Config) string {
	if cfg == nil {
		return ""
	}
	base, _ := cfg.Branding["publicBaseUrl"].(string)
	return base
}

// newPasskeyRP resolves the relying party from branding.publicBaseUrl and
// siteName; nil (with a warning) when it cannot.
func newPasskeyRP(cfg *Config) *passkeyRP {
	var site string
	base := configPublicBase(cfg)
	if cfg != nil {
		site, _ = cfg.Branding["siteName"].(string)
	}
	u, err := url.Parse(strings.TrimSpace(base))
	if base == "" || err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil {
		log.Printf("[accounts] WARNING: accounts.passkeys.enabled is set but passkeys stay off: " +
			"they need branding.publicBaseUrl (an absolute http(s) URL), whose host is the passkeys' relying party")
		return nil
	}
	if strings.TrimSpace(site) == "" {
		site = "CoreScope"
	}
	rp := &passkeyRP{rpID: strings.ToLower(u.Hostname()), origin: strings.ToLower(u.Scheme + "://" + u.Host), site: strings.TrimSpace(site)}
	rp.wa, err = webauthn.New(&webauthn.Config{
		RPID: rp.rpID, RPDisplayName: site, RPOrigins: []string{rp.origin},
		AttestationPreference: protocol.PreferNoAttestation,
		AuthenticatorSelection: protocol.AuthenticatorSelection{
			ResidentKey: protocol.ResidentKeyRequirementRequired, RequireResidentKey: protocol.ResidentKeyRequired(),
			UserVerification: protocol.VerificationRequired,
		},
		Timeouts: webauthn.TimeoutsConfig{
			Login:        webauthn.TimeoutConfig{Enforce: false, Timeout: passkeyChallengeTTL},
			Registration: webauthn.TimeoutConfig{Enforce: false, Timeout: passkeyChallengeTTL},
		},
	})
	if err != nil {
		log.Printf("[accounts] WARNING: passkeys stay off: %v", err)
		return nil
	}
	return rp
}

// passkeyChallenge is one live ceremony: a registration for accountID under
// generation gen with the account's userHandle, or a sign-in (accountID "").
type passkeyChallenge struct {
	session    webauthn.SessionData
	expiresAt  int64 // Unix ms
	accountID  string
	gen        int64
	userHandle string
}

// passkeyUseEntry is what the server remembers of a credential's last use.
type passkeyUseEntry struct {
	writtenAt int64  // when its use was last queued (Unix ms)
	maxCount  uint32 // the highest counter seen since
}

// passkeyUser is a webauthn.User for one account's passkeys.
type passkeyUser struct {
	handle string
	name   string
	creds  []webauthn.Credential
}

func (u passkeyUser) WebAuthnID() []byte                         { return []byte(u.handle) }
func (u passkeyUser) WebAuthnName() string                       { return u.name }
func (u passkeyUser) WebAuthnDisplayName() string                { return u.name }
func (u passkeyUser) WebAuthnCredentials() []webauthn.Credential { return u.creds }

// AccountPasskey is one passkey on GET /api/account.
type AccountPasskey struct {
	ID         string `json:"id"` // the credential id, unpadded base64url
	Name       string `json:"name"`
	CreatedAt  int64  `json:"createdAt"`
	LastUsedAt int64  `json:"lastUsedAt,omitempty"`
}

// AccountPasskeyOptionsResponse answers both options endpoints: publicKey is
// the standard JSON form of the creation or request options.
type AccountPasskeyOptionsResponse struct {
	ChallengeID string          `json:"challengeId"`
	PublicKey   json.RawMessage `json:"publicKey"`
}

// AccountPasskeyRegisterRequest is POST /api/account/passkeys/register.
type AccountPasskeyRegisterRequest struct {
	ChallengeID string          `json:"challengeId"`
	Name        string          `json:"name"`
	Credential  json.RawMessage `json:"credential"`
}

// AccountPasskeyLoginRequest is POST /api/account/passkeys/login.
type AccountPasskeyLoginRequest struct {
	ChallengeID string          `json:"challengeId"`
	Credential  json.RawMessage `json:"credential"`
}

// AccountPasskeyOptionsRequest is the (empty) body of both options calls.
type AccountPasskeyOptionsRequest struct{}

var b64url = base64.RawURLEncoding

// passkeysOn answers 404 unless passkeys are on.
func (a *accountService) passkeysOn(w http.ResponseWriter) bool {
	if a.enabled && a.passkeys != nil {
		return true
	}
	writeError(w, http.StatusNotFound, "Not found")
	return false
}

// storedPasskey is one account_passkeys row.
type storedPasskey struct {
	id, handle, publicKey, name string
	signCount                   int64
	flags                       int
	createdAt                   int64
	lastUsed                    sql.NullInt64
}

func (p storedPasskey) credential() (webauthn.Credential, bool) {
	id, err1 := b64url.DecodeString(p.id)
	pub, err2 := b64url.DecodeString(p.publicKey)
	if err1 != nil || err2 != nil || p.flags < 0 || p.flags > 255 || p.signCount < 0 {
		return webauthn.Credential{}, false
	}
	return webauthn.Credential{ID: id, PublicKey: pub, AttestationType: "none",
		Flags:         webauthn.CredentialFlagsFromMsgpByte(byte(p.flags)),
		Authenticator: webauthn.Authenticator{SignCount: uint32(p.signCount)}}, true
}

// readPasskeys reads account aid's passkeys, oldest first: at most
// MaxPasskeys+1 rows by the (account_id, created_at) index. A database whose
// ingestor predates #1170 has none.
func (a *accountService) readPasskeys(ctx context.Context, aid string) ([]storedPasskey, error) {
	rows, err := a.db.QueryContext(ctx, `SELECT credential_id, user_handle, public_key, name, sign_count, flags, created_at, last_used_at
		FROM account_passkeys WHERE account_id = ? ORDER BY created_at, credential_id LIMIT ?`, aid, account.MaxPasskeys+1)
	if isMissingAccountTable(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []storedPasskey
	for rows.Next() {
		var p storedPasskey
		if err := rows.Scan(&p.id, &p.handle, &p.publicKey, &p.name, &p.signCount, &p.flags, &p.createdAt, &p.lastUsed); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// passkeyUserName is the user name and display name the passkey's provider
// stores and shows: the site and the day the passkey is added, never the
// account's display name or a companion's (the provider must learn no more
// than that an account exists).
func passkeyUserName(site string, now time.Time) string {
	return site + " account, added " + now.UTC().Format("2006-01-02")
}

// passkeyUserOf is the webauthn user of an account with passkeys list: its
// user handle is the stored one, or a fresh random one for the first.
func passkeyUserOf(list []storedPasskey, name string) (passkeyUser, error) {
	u := passkeyUser{name: name}
	for _, p := range list {
		if u.handle == "" {
			u.handle = p.handle
		}
		if c, ok := p.credential(); ok {
			u.creds = append(u.creds, c)
		}
	}
	if u.handle == "" {
		h, err := account.NewID()
		if err != nil {
			return u, err
		}
		u.handle = h
	}
	return u, nil
}

// storeChallenge keeps c under a new id: false when the table is full of
// live challenges or, for a registration, the account has its share.
// Expired ones are swept when needed. O(MaxPendingLogins) at worst.
func (a *accountService) storeChallenge(c passkeyChallenge, nowMs int64) (string, bool, error) {
	id, err := account.NewID()
	if err != nil {
		return "", false, err
	}
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	if a.passkeyChallenges == nil {
		a.passkeyChallenges = map[string]passkeyChallenge{}
	}
	room := func() bool {
		if len(a.passkeyChallenges) >= a.limits.MaxPendingLogins {
			return false
		}
		if c.accountID == "" {
			return true
		}
		mine := 0
		for _, o := range a.passkeyChallenges {
			if o.accountID == c.accountID && o.expiresAt >= nowMs {
				mine++
			}
		}
		return mine < maxPasskeyRegsPerAccount
	}
	if !room() {
		for k, o := range a.passkeyChallenges {
			if o.expiresAt < nowMs {
				delete(a.passkeyChallenges, k)
			}
		}
		if !room() {
			return "", false, nil
		}
	}
	a.passkeyChallenges[id] = c
	return id, true, nil
}

// takePasskeyChallenge removes challenge id and returns it while it is live.
func (a *accountService) takePasskeyChallenge(id string, nowMs int64) (passkeyChallenge, bool) {
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	c, ok := a.passkeyChallenges[id]
	if !ok {
		return c, false
	}
	delete(a.passkeyChallenges, id)
	return c, nowMs <= c.expiresAt
}

// writeOptions answers an options call with the stored challenge's id.
func writePasskeyOptions(w http.ResponseWriter, id string, options interface{}) {
	raw, err := json.Marshal(options)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not start the passkey")
		return
	}
	writeJSON(w, AccountPasskeyOptionsResponse{ChallengeID: id, PublicKey: raw})
}

func challengesFull(w http.ResponseWriter) {
	setRetryAfter(w, time.Minute)
	writeError(w, http.StatusServiceUnavailable, "too many passkey requests right now, please try again later")
}

// POST /api/account/passkeys/register/options
func (s *Server) handlePasskeyRegisterOptions(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	noStore(w)
	if !a.passkeysOn(w) {
		return
	}
	if !sameOriginWrite(r, true, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return
	}
	var body AccountPasskeyOptionsRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	list, err := a.readPasskeys(r.Context(), sess.claims.AccountID)
	if err != nil {
		log.Printf("[accounts] reading passkeys failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the account")
		return
	}
	if len(list) >= account.MaxPasskeys {
		writeError(w, http.StatusConflict, "your account has the maximum number of passkeys. Remove one first")
		return
	}
	user, err := passkeyUserOf(list, passkeyUserName(a.passkeys.site, a.now()))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not start the passkey")
		return
	}
	exclude := webauthn.Credentials(user.creds).CredentialDescriptors()
	creation, session, err := a.passkeys.wa.BeginRegistration(user, webauthn.WithExclusions(exclude))
	if err != nil {
		log.Printf("[accounts] passkey registration options failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not start the passkey")
		return
	}
	nowMs := a.now().UnixMilli()
	id, ok, err := a.storeChallenge(passkeyChallenge{session: *session, expiresAt: nowMs + passkeyChallengeTTL.Milliseconds(),
		accountID: sess.claims.AccountID, gen: sess.claims.Gen, userHandle: user.handle}, nowMs)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not start the passkey")
		return
	}
	if !ok {
		challengesFull(w)
		return
	}
	writePasskeyOptions(w, id, creation.Response)
}

// POST /api/account/passkeys/register: verify the new passkey and queue it.
func (s *Server) handlePasskeyRegister(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	if !a.passkeysOn(w) {
		noStore(w)
		return
	}
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountPasskeyRegisterRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxPasskeyBodyBytes), &body); err != nil ||
			!account.ValidAccountID(body.ChallengeID) || len(body.Credential) == 0 {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		name := strings.TrimSpace(body.Name)
		if !account.ValidPasskeyName(name) {
			writeError(w, http.StatusBadRequest, "the passkey's name must be 1-32 printable characters")
			return false
		}
		refused := func() bool {
			writeError(w, http.StatusBadRequest, "the passkey could not be verified, please try again")
			return false
		}
		c, ok := a.takePasskeyChallenge(body.ChallengeID, a.now().UnixMilli())
		if !ok || c.accountID != cmd.AccountID || c.gen != cmd.Gen {
			return refused()
		}
		parsed, err := protocol.ParseCredentialCreationResponseBytes(body.Credential)
		if err != nil {
			return refused()
		}
		list, err := a.readPasskeys(r.Context(), cmd.AccountID)
		if err != nil {
			log.Printf("[accounts] reading passkeys failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the account")
			return false
		}
		if len(list) >= account.MaxPasskeys {
			writeError(w, http.StatusConflict, "your account has the maximum number of passkeys. Remove one first")
			return false
		}
		user, _ := passkeyUserOf(list, passkeyUserName(a.passkeys.site, a.now()))
		user.handle = c.userHandle // the handle the authenticator was given
		cred, err := a.passkeys.wa.CreateCredential(user, c.session, parsed)
		if err != nil {
			return refused()
		}
		pk := &account.Passkey{CredentialID: b64url.EncodeToString(cred.ID), PublicKey: b64url.EncodeToString(cred.PublicKey),
			UserHandle: c.userHandle, SignCount: int64(cred.Authenticator.SignCount), Flags: int(cred.Flags.MsgpByte()), Name: name}
		if !pk.Valid() {
			return refused()
		}
		cmd.Op, cmd.Passkey = account.OpPasskeyAdd, pk
		return true
	}, nil)
}

// DELETE /api/account/passkeys/credentials/{credentialId}: remove one passkey and end
// every session of the account (a revocation: never charged).
func (s *Server) handlePasskeyRemove(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	if !a.passkeysOn(w) {
		noStore(w)
		return
	}
	s.accountWrite(w, r, false, true, func(cmd *account.Command) bool {
		id := mux.Vars(r)["credentialId"]
		if !account.ValidCredentialID(id) {
			writeError(w, http.StatusBadRequest, "invalid passkey id")
			return false
		}
		var n int
		err := a.db.QueryRowContext(r.Context(), `SELECT COUNT(*) FROM account_passkeys WHERE credential_id = ? AND account_id = ?`,
			id, cmd.AccountID).Scan(&n)
		if err != nil && !isMissingAccountTable(err) {
			log.Printf("[accounts] reading a passkey failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the account")
			return false
		}
		if n == 0 {
			writeError(w, http.StatusNotFound, "this passkey is not on your account")
			return false
		}
		cmd.Op, cmd.CredentialID = account.OpPasskeyRemove, id
		return true
	}, nil)
}

// POST /api/account/passkeys/login/options: a sign-in ceremony, charged to
// the per-IP window and to its own hourly window (see the file comment).
func (s *Server) handlePasskeyLoginOptions(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	noStore(w)
	if !a.passkeysOn(w) {
		return
	}
	if !sameOriginWrite(r, true, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return
	}
	var body AccountPasskeyOptionsRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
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
	if ok, wait := a.passkeyOptions.allow(a.now(), a.limits.LoginsPerHour); !ok {
		a.ipLimiter.refund(r)
		setRetryAfter(w, wait)
		writeError(w, http.StatusTooManyRequests, "too many sign-ins right now, please try again later")
		return
	}
	refund := func() { a.passkeyOptions.refund(); a.ipLimiter.refund(r) }
	assertion, session, err := a.passkeys.wa.BeginDiscoverableLogin(webauthn.WithUserVerification(protocol.VerificationRequired))
	if err != nil {
		refund()
		log.Printf("[accounts] passkey sign-in options failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not start the sign-in")
		return
	}
	nowMs := a.now().UnixMilli()
	id, ok, err := a.storeChallenge(passkeyChallenge{session: *session, expiresAt: nowMs + passkeyChallengeTTL.Milliseconds()}, nowMs)
	if err != nil || !ok {
		refund()
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not start the sign-in")
			return
		}
		challengesFull(w)
		return
	}
	writePasskeyOptions(w, id, assertion.Response)
}

// passkeyIdentity is the companion a passkey sign-in names.
type passkeyIdentity struct {
	gen        int64
	lastLogin  int64 // accounts.last_login_at, for touchLastSignIn
	identityID string
	pubkey     string
	name       string
}

// passkeySignInIdentity reads account aid's generation and companions,
// oldest first (at most maxIdentities rows by index), and returns the first
// that is not blacklisted; ok is false when there is none.
func (s *Server) passkeySignInIdentity(ctx context.Context, aid string) (passkeyIdentity, bool, error) {
	a := s.accountsSvc()
	rows, err := a.db.QueryContext(ctx, `SELECT a.session_gen, a.last_login_at, i.identity_id, i.pubkey, COALESCE(n.name, '')
		FROM accounts a JOIN account_identities i ON i.account_id = a.account_id LEFT JOIN nodes n ON n.public_key = i.pubkey
		WHERE a.account_id = ? ORDER BY i.added_at, i.identity_id LIMIT ?`, aid, account.HardMaxIdentities)
	if err != nil {
		return passkeyIdentity{}, false, err
	}
	defer rows.Close()
	for rows.Next() {
		var p passkeyIdentity
		if err := rows.Scan(&p.gen, &p.lastLogin, &p.identityID, &p.pubkey, &p.name); err != nil {
			return p, false, err
		}
		if !identityHidden(s.cfg, p.pubkey) && len(p.pubkey) >= identityPrefixLen {
			return p, true, nil
		}
	}
	return passkeyIdentity{}, false, rows.Err()
}

// counterOK checks a sign-in's counter against the highest one this server
// saw for the credential since its last written use (synced passkeys report
// 0 and are not checked), and remembers it; due is true when the use should
// be written now (none written within PasskeyUseInterval). Bounded by
// passkeyUseCap: past it nothing is remembered and nothing written.
func (a *accountService) counterOK(credID string, count uint32, nowMs int64) (ok, due bool) {
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	if a.passkeyUse == nil {
		a.passkeyUse = map[string]passkeyUseEntry{}
	}
	e, known := a.passkeyUse[credID]
	if known && (count != 0 || e.maxCount != 0) && count <= e.maxCount {
		return false, false
	}
	interval := account.PasskeyUseInterval.Milliseconds()
	due = !known || nowMs-e.writtenAt >= interval
	if !known && len(a.passkeyUse) >= passkeyUseCap {
		for k, o := range a.passkeyUse {
			if nowMs-o.writtenAt >= interval {
				delete(a.passkeyUse, k)
			}
		}
		if len(a.passkeyUse) >= passkeyUseCap {
			return true, false
		}
	}
	if due {
		e.writtenAt = nowMs
	}
	e.maxCount = count
	a.passkeyUse[credID] = e
	return true, due
}

// POST /api/account/passkeys/login: verify the assertion and start the
// session. Read-only; at most one queued write per credential per day.
func (s *Server) handlePasskeyLogin(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	noStore(w)
	if !a.passkeysOn(w) {
		return
	}
	if !sameOriginWrite(r, true, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return
	}
	var body AccountPasskeyLoginRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxPasskeyBodyBytes), &body); err != nil ||
		!account.ValidAccountID(body.ChallengeID) || len(body.Credential) == 0 {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	key := a.sessionKey()
	if key == nil {
		writeError(w, http.StatusServiceUnavailable, "sign-in is not available yet, please try again later")
		return
	}
	refused := func() { writeError(w, http.StatusUnauthorized, errPasskeyRefused) }
	nowMs := a.now().UnixMilli()
	c, ok := a.takePasskeyChallenge(body.ChallengeID, nowMs)
	if !ok || c.accountID != "" {
		refused()
		return
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(body.Credential)
	if err != nil {
		refused()
		return
	}
	var row storedPasskey
	var aid string
	var lookupErr error
	handler := func(rawID, userHandle []byte) (webauthn.User, error) {
		row.id = b64url.EncodeToString(rawID)
		if !account.ValidCredentialID(row.id) {
			return nil, errors.New("invalid credential id")
		}
		err := a.db.QueryRowContext(r.Context(), `SELECT account_id, user_handle, public_key, name, sign_count, flags, created_at
			FROM account_passkeys WHERE credential_id = ?`, row.id).Scan(&aid, &row.handle, &row.publicKey, &row.name, &row.signCount, &row.flags, &row.createdAt)
		if err != nil {
			if err != sql.ErrNoRows && !isMissingAccountTable(err) {
				lookupErr = err
			}
			return nil, errors.New("unknown passkey")
		}
		if !bytes.Equal(userHandle, []byte(row.handle)) {
			return nil, errors.New("another user handle")
		}
		cred, ok := row.credential()
		if !ok {
			return nil, errors.New("unusable stored passkey")
		}
		return passkeyUser{handle: row.handle, creds: []webauthn.Credential{cred}}, nil
	}
	_, cred, err := a.passkeys.wa.ValidatePasskeyLogin(handler, c.session, parsed)
	if lookupErr != nil {
		log.Printf("[accounts] passkey lookup failed: %v", lookupErr)
		writeError(w, http.StatusInternalServerError, "could not read the passkey")
		return
	}
	if err != nil || !passkeyAssertionOK(parsed, cred) {
		refused()
		return
	}
	who, ok, err := s.passkeySignInIdentity(r.Context(), aid)
	if isMissingIdentitiesTable(err) {
		setRetryAfter(w, time.Minute)
		writeError(w, http.StatusServiceUnavailable, "accounts are being upgraded, please try again in a minute")
		return
	}
	if err != nil {
		log.Printf("[accounts] passkey sign-in read failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the account")
		return
	}
	if !ok {
		refused() // every companion is blacklisted (or none is left)
		return
	}
	claims, err := account.NewClaims(aid, who.identityID, who.gen, nowMs, nowMs, a.limits)
	if err != nil {
		refused()
		return
	}
	tok, err := account.SignSession(key, claims)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not start the session")
		return
	}
	// Last before the session: a sign-in refused above uses up neither the
	// in-memory counter nor the credential's daily passkey-used.
	count := cred.Authenticator.SignCount
	ok, due := a.counterOK(row.id, count, nowMs)
	if !ok {
		log.Printf("[accounts] a passkey sign-in was refused: its counter went back")
		refused()
		return
	}
	if due {
		a.queuePasskeyUse(aid, who.gen, row.id, count, nowMs)
	}
	a.touchLastSignIn(signInTouch{aid: aid, gen: who.gen, accountLast: who.lastLogin}, nowMs)
	setSessionCookie(w, account.CookieName, tok, claims.ExpiresAt, nowMs)
	writeJSON(w, AccountSessionResponse{IdentityPrefix: who.pubkey[:identityPrefixLen], IdentityName: who.name, ExpiresAt: claims.ExpiresAt})
}

// passkeyAssertionOK is the handler's own check of a verified assertion:
// user verification from this assertion's authenticator data (cred.Flags
// keeps the stored UV bit, so it says nothing about this sign-in) and no
// clone warning (a counter that did not grow past the stored one).
func passkeyAssertionOK(parsed *protocol.ParsedCredentialAssertionData, cred *webauthn.Credential) bool {
	return parsed != nil && cred != nil && !cred.Authenticator.CloneWarning &&
		parsed.Response.AuthenticatorData.Flags.HasUserVerified()
}

// queuePasskeyUse queues passkey-used, best effort: a full queue skips it
// (the next day's sign-in writes it), and the sign-in never waits for it.
func (a *accountService) queuePasskeyUse(aid string, gen int64, credID string, count uint32, nowMs int64) {
	if a.queue == nil {
		return
	}
	n := int64(count)
	cmd := account.Command{RequestID: a.newRequestID(), Op: account.OpPasskeyUsed, AccountID: aid, Gen: gen,
		CredentialID: credID, SignCount: &n, CreatedAt: nowMs}
	if cmd.Validate() != nil {
		return
	}
	if err := a.queue.EnqueueValue(cmd.RequestID, cmd, a.limits.MaxQueuedRequests); err != nil {
		log.Printf("[accounts] recording a passkey's use skipped: %s", capErr(err, cmd.RequestID))
	}
}

// readAccountPasskeys fills resp's passkeys when they are on.
func (s *Server) readAccountPasskeys(ctx context.Context, aid string, resp *AccountResponse) error {
	a := s.accountsSvc()
	if a.passkeys == nil {
		return nil
	}
	list, err := a.readPasskeys(ctx, aid)
	if err != nil {
		return err
	}
	resp.Limits.MaxPasskeys = account.MaxPasskeys
	resp.Passkeys = make([]AccountPasskey, 0, len(list))
	for _, p := range list {
		resp.Passkeys = append(resp.Passkeys, AccountPasskey{ID: p.id, Name: p.name, CreatedAt: p.createdAt, LastUsedAt: p.lastUsed.Int64})
	}
	return nil
}

// passkeySchemas documents the passkey responses (OpenAPI).
func passkeySchemas() map[string]*openAPISchema {
	return map[string]*openAPISchema{
		"AccountPasskeyOptionsResponse": {
			Type:        "object",
			Description: "A passkey ceremony (#1170): its single-use challenge id and the options to pass to navigator.credentials.",
			Properties: map[string]*openAPISchema{
				"challengeId": {Type: "string", Description: "32 hex characters; send it back with the answer."},
				"publicKey":   {Type: "object", Description: "PublicKeyCredentialCreationOptions or PublicKeyCredentialRequestOptions as JSON; binary fields are unpadded base64url."},
			},
		},
		"AccountPasskey": {
			Type:        "object",
			Description: "One of the account's passkeys on GET /api/account (#1170).",
			Properties: map[string]*openAPISchema{
				"id":         {Type: "string", Description: "The credential id, unpadded base64url."},
				"name":       {Type: "string"},
				"createdAt":  {Type: "integer", Description: "Unix ms."},
				"lastUsedAt": {Type: "integer", Description: "Unix ms; written at most once a day. Absent when never used."},
			},
		},
	}
}
