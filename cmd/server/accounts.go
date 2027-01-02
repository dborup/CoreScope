package main

// Owner accounts (#1018 M1) — the read-only server side.
//
// Sign-in (option A of the #1018 research, owner decision 1): the browser
// names its companion; the server issues a random single-use code bound to
// that key and a redeem secret only that browser holds; the owner puts the
// code in the companion's name and sends a flood advert; the ingestor proves
// it at advert ingest (cmd/ingestor/accounts.go) and creates the account;
// the browser redeems the proven sign-in for a session cookie.
//
// This file only:
//   - issues sign-in codes and queues every account write as a command file
//     in the account queue next to the database (#1283: no SQLite writes);
//   - mints and checks the stateless HMAC session token
//     (internal/channelregistry/account), with one primary-key read of the
//     account row per authenticated request for revocation (session_gen);
//   - serves the sign-in status, the session and the account from read-only
//     queries.
//
// Identities: only a known companion may sign in (owner decision 2). A
// blacklisted key is refused exactly like an unknown node; a node hidden only
// by a hidden-name prefix may sign in, because nothing here makes its key
// public (owner decision 10). The companion key is never in a public
// response: the account sees only its first 8 hex characters.
//
// Bounds: sign-in opens only with accounts.enabled, a strong apiKey, a
// database and the session key file; a global sliding window of
// loginsPerHour sign-ins (per-IP limits are skipped without trustedProxies,
// so the global cap is what holds) plus loginsPerMinutePerIP; a global window
// of writesPerHour account writes and a per-account one of
// writesPerHourPerAccount; MaxQueuedRequests command files; the ingestor
// enforces the pending caps and maxMyNodes.
//
// Revocation never waits on a budget (#1020 review F1): sign out everywhere
// and delete skip both write windows and may use the queue's headroom, so a
// stolen session cannot stop the owner from ending it. They cannot flood the
// queue either: a repeat while the account's first one is still queued
// answers with that request instead of queueing another.
//
// A proven sign-in is redeemed once (#1020 review F2): the proof carries the
// session generation it was proven under (proven_gen), so a sign-out
// everywhere after the proof makes it useless; a redeem is claimed in memory
// under a lock, so two at once cannot both succeed, and queued as OpRedeem
// so the ingestor records it (redeemed_at) and a restart does not reopen it.

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

const (
	// maxAccountBodyBytes caps a small POST body; maxMyNodesBodyBytes the
	// bulk list of the migration (HardMaxMyNodes entries of ~200 bytes).
	maxAccountBodyBytes = 1024
	maxMyNodesBodyBytes = 256 << 10
	// accountKeyRecheck is how often a missing session key is looked for
	// again: the ingestor creates it at its start.
	accountKeyRecheck = 10 * time.Second
	// identityPrefixLen is how much of the companion key the account sees.
	identityPrefixLen = 8
	// accountOptionalHeader: the page's own GET /api/account sends it as
	// "1", and a missing or refused session is then 200 {"signedIn":false}
	// instead of 401 (#1734).
	accountOptionalHeader = "X-Account-Optional"
)

// AccountConfigResponse is GET /api/account/config. Enabled: the operator
// opened sign-in (with a strong apiKey and a database); Available: the
// session key exists too, so a sign-in can complete now.
type AccountConfigResponse struct {
	Enabled          bool `json:"enabled"`
	Available        bool `json:"available"`
	SessionDays      int  `json:"sessionDays"`
	LoginCodeMinutes int  `json:"loginCodeMinutes"`
	MaxMyNodes       int  `json:"maxMyNodes"`
	// CompanionSignIn: signing in with the companion's signature over
	// Bluetooth/USB is on (#1170 M2, accounts.companionSignIn.enabled and
	// a valid branding.publicBaseUrl).
	CompanionSignIn bool `json:"companionSignIn"`
	// SignatureAdd: adding a companion by its signature over Bluetooth/USB
	// is on (#1129; needs a valid branding.publicBaseUrl, #1172 F1).
	SignatureAdd bool `json:"signatureAdd"`
	// Passkeys (#1170): accounts.passkeys.enabled with a usable
	// branding.publicBaseUrl. Absent while off.
	Passkeys bool `json:"passkeys,omitempty"`
	// AdminConsole: the admin console is on, so the node page's form can
	// hand over to it (POST /api/account/console-handover).
	// Absent otherwise.
	AdminConsole bool `json:"adminConsole,omitempty"`
	// SessionCookie (#1734): accounts are on and the request carried a
	// session cookie, which the page cannot see (HttpOnly). Presence only,
	// never checked: false lets a signed-out page skip GET /api/account.
	// Always present, so a page can tell an older server (absent).
	SessionCookie bool `json:"sessionCookie"`
	// OneClickVerified (#1154): accounts are on and
	// accounts.oneClickVerified.enabled, so the page offers the verified
	// one-click link over Bluetooth/USB. OneClickVerifiedWaitSeconds is
	// how long it waits for MeshView to hear the advert (resolved,
	// 60–900, default 180), present whether the flow is on or not.
	OneClickVerified            bool `json:"oneClickVerified"`
	OneClickVerifiedWaitSeconds int  `json:"oneClickVerifiedWaitSeconds"`
}

// AccountSignedOutResponse is GET /api/account's answer to a missing or
// refused session when the page asks with X-Account-Optional: 1 (#1734).
type AccountSignedOutResponse struct {
	SignedIn bool `json:"signedIn"`
}

// AccountLoginRequest is the body of POST /api/account/login.
type AccountLoginRequest struct {
	PubKey string `json:"pubkey"`
}

// AccountLoginIssuedResponse is the 202 body of a queued sign-in. The code
// and the redeem secret are shown only here, to the requester.
type AccountLoginIssuedResponse struct {
	RequestID    string `json:"requestId"`
	Code         string `json:"code"`
	RedeemSecret string `json:"redeemSecret"`
	ExpiresAt    int64  `json:"expiresAt"`
	// NameBudgetBytes is the companion's name on air: 31 bytes without a
	// position, 23 with one or when unknown.
	NameBudgetBytes int    `json:"nameBudgetBytes"`
	SuggestedName   string `json:"suggestedName"`
}

// AccountRequestStatusResponse is GET /api/account/login/{id} and
// GET /api/account/requests/{id}.
type AccountRequestStatusResponse struct {
	Status    string `json:"status"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
	Error     string `json:"error,omitempty"`
	// FavoritesDeleted (#342 M2 review F1): the favorites a done "turn off"
	// deleted, to a session of that account only and without hidden nodes,
	// so the browser that turned it off keeps every one of them.
	FavoritesDeleted []string `json:"favoritesDeleted,omitempty"`
}

// AccountSessionRequest is the body of POST /api/account/session.
type AccountSessionRequest struct {
	RequestID    string `json:"requestId"`
	RedeemSecret string `json:"redeemSecret"`
}

// AccountSessionResponse answers a redeemed sign-in: who signed in, for the
// "This is me / Not me" step.
type AccountSessionResponse struct {
	IdentityPrefix string `json:"identityPrefix"`
	IdentityName   string `json:"identityName,omitempty"`
	ExpiresAt      int64  `json:"expiresAt"`
}

// AccountNode is one entry of the synced My nodes list. Scout marks a
// companion whose key is a Scout now (scoutNowAmong): the link page offers
// it like a repeater.
type AccountNode struct {
	PubKey  string `json:"pubkey"`
	Name    string `json:"name"`
	Role    string `json:"role,omitempty"`
	AddedAt int64  `json:"addedAt"`
	Scout   bool   `json:"scout,omitempty"`
}

// AccountLimits are the limits the page shows and enforces early.
type AccountLimits struct {
	MaxMyNodes       int `json:"maxMyNodes"`
	MaxOwnersPerNode int `json:"maxOwnersPerNode"`
	MaxNodesPerCode  int `json:"maxNodesPerCode"`
	MaxLinkedNodes   int `json:"maxLinkedNodes"`
	ObjectionDays    int `json:"objectionDays"`
	MaxIdentities    int `json:"maxIdentities"`         // #1129: companions per account
	MaxPasskeys      int `json:"maxPasskeys,omitempty"` // #1170: absent while passkeys are off
	MaxFavorites     int `json:"maxFavorites"`          // #342 M2: favorites kept on the account
	MaxSuccessions   int `json:"maxSuccessions"`        // #1340: "my new node replaces my old one" records
}

// AccountResponse is GET /api/account, for the account itself only. It has
// no field for the full companion key nor for any admin contact.
// IdentityPrefix and IdentityName are the companion this session signed in
// with; Identities (#1129) every companion of the account.
type AccountResponse struct {
	DisplayName    string            `json:"displayName,omitempty"`
	ShowNamePublic bool              `json:"showNamePublic"`
	IdentityPrefix string            `json:"identityPrefix"`
	IdentityName   string            `json:"identityName,omitempty"`
	Identities     []AccountIdentity `json:"identities"`
	SignedInAt     int64             `json:"signedInAt"`
	MyNodes        []AccountNode     `json:"myNodes"`
	// Favorites on the account (#342 M2): Sync is the owner's switch, off
	// by default; Favorites the node keys starred on any of the account's
	// devices, empty while the switch is off.
	Sync      AccountSync   `json:"sync"`
	Favorites []string      `json:"favorites"`
	Limits    AccountLimits `json:"limits"`
	// Node links (#1018 M2a): the nodes the account owns, with their
	// anonymous co-owner rosters, and its newest notices.
	Links         []AccountLink   `json:"links"`
	Notices       []AccountNotice `json:"notices"`
	UnreadNotices int             `json:"unreadNotices"`
	// Successions (#1340): the account's own "O was replaced by N"
	// records, and the nodes it may name as O (its verified links).
	Successions          []AccountSuccession     `json:"successions"`
	SuccessionCandidates []AccountSuccessionNode `json:"successionCandidates"`
	// Passkeys (#1170 M1), oldest first; absent while passkeys are off.
	Passkeys []AccountPasskey `json:"passkeys,omitempty"`
	// GatewayClosed: the gateway is on, but gateway.allowCompanions closes
	// it to this account, so the account page offers no admin console.
	// Absent otherwise.
	GatewayClosed bool `json:"gatewayClosed,omitempty"`
	// GatewaySiteAdmin: the gateway is on and open to this account, and
	// gateway.siteAdminAccounts names it, so the node page offers Ping and
	// Guest status on every repeater (§9, Q10). Absent otherwise.
	GatewaySiteAdmin bool `json:"gatewaySiteAdmin,omitempty"`
}

// AccountMyNodesRequest is POST /api/account/my-nodes: op "set" replaces the
// list with nodes (the migration), "add" adds nodes[0], "remove" removes
// pubkey.
type AccountMyNodesRequest struct {
	Op     string           `json:"op"`
	Nodes  []account.MyNode `json:"nodes,omitempty"`
	PubKey string           `json:"pubkey,omitempty"`
}

// AccountProfileRequest is POST /api/account/profile; "" clears the name
// (and the opt-in). ShowNamePublic (#1186) is the opt-in to show the name
// on the public owner list; absent keeps it.
type AccountProfileRequest struct {
	DisplayName    string `json:"displayName"`
	ShowNamePublic *bool  `json:"showNamePublic,omitempty"`
}

// AccountAcceptedResponse is the 202 body of a queued account write.
type AccountAcceptedResponse struct {
	RequestID string `json:"requestId"`
}

type accountService struct {
	enabled bool
	limits  account.Limits
	queue   *channelregistry.Queue // nil without a database path
	db      *sql.DB                // read-only; nil without a database
	now     func() time.Time
	readKey func() ([]byte, error)
	// requestID draws the request id of a command the server queues on its
	// own (sign-in touch, passkey use); nil is channelregistry.NewID. A test
	// sets it to know the id in advance (#1317).
	requestID func() string

	logins     submissionWindow // global sign-in cap
	writes     submissionWindow // global account-write cap
	acctWrites *ipRateLimiter   // per-account write cap, keyed by account id
	ipLimiter  *ipRateLimiter   // per-IP sign-ins; a no-op without trustedProxies
	linkCodes  *ipRateLimiter   // per-account link codes (#1018 M2a), keyed by account id
	trusted    []*net.IPNet     // webSocket.trustedProxies: who may send X-Forwarded-Host

	// companionSignIn: accounts.companionSignIn.enabled, and accounts open
	// (#1170 M2).
	companionSignIn bool
	// oneClickVerified: accounts.oneClickVerified.enabled, and accounts
	// open (#1154); oneClickWait its resolved waitSeconds.
	oneClickVerified bool
	oneClickWait     int
	// publicHost is the host of branding.publicBaseUrl, lowercase, that
	// sign-in and add-companion challenges are bound to; "" turns both
	// signature paths off (404), #1172 F1. Never taken from a request
	// header. Set by newHTTPRouter (setPublicHost) before serving.
	publicHost string
	// passkeyOptions is passkey sign-in options' own window (#1170), so
	// spending it never blocks a code or companion sign-in.
	passkeyOptions submissionWindow

	// claimMu guards redeemed, revocations and challenges, the in-memory
	// claims.
	claimMu sync.Mutex
	// challenges maps a sign-in or add-companion challenge id to its
	// challenge (#1170 M2, #1129; accounts_signed.go): single use, expired ones swept when
	// full. Bounded by MaxPendingLogins.
	challenges map[string]signChallenge
	// redeemed maps a redeemed proof's request id to the end of its redeem
	// window (Unix ms); past it the window refuses anyway, so it is
	// dropped. Bounded by MaxPendingLogins.
	redeemed map[string]int64
	// revocations maps op|account|generation to its queued request id,
	// kept while that request is queued. Bounded by revocationCap.
	revocations map[string]string
	// linkOwners maps a queued link command's id to its account, so its
	// status is answered to that account only. Bounded (rememberLinkOwner).
	linkOwners map[string]string
	// linkOwnerOrder holds linkOwners' ids oldest first, for the eviction.
	linkOwnerOrder []string
	// ownerEdits holds the queued writes whose "done" has not been answered
	// yet and that change what the public owner data shows: station edits
	// (#1018 M2d), and the visibility changes, leaves and removals that can
	// take an owner off the public owner list (#1114; ownerListOp). The
	// first "done" drops the claim snapshots and the owner-list pass, so the
	// node page and the Owners tab show it at once. Bounded
	// (rememberOwnerEdit).
	ownerEdits      map[string]bool
	ownerEditsOrder []string

	keyMu        sync.Mutex
	key          []byte
	keyCheckedAt time.Time

	// passkeys is the relying party (#1170 M1); nil while passkeys are off.
	passkeys *passkeyRP
	// passkeyChallenges holds the live passkey ceremonies, bounded by
	// MaxPendingLogins; passkeyUse each credential's last written use and
	// highest counter, bounded by passkeyUseCap. Both under claimMu.
	passkeyChallenges map[string]passkeyChallenge
	passkeyUse        map[string]passkeyUseEntry
	// signInTouched is when each account's (or, for a companion signature
	// sign-in, each "account/companion") sign-in touch was last queued
	// (touchLastSignIn), bounded by signInTouchCap; under claimMu.
	signInTouched map[string]int64

	// publicOwners is the public "N verified owners" snapshot (#1018 M2a).
	publicOwners claimSnapshot[publicOwnerCount]
	// ownerBadges is the owner-badge snapshot of every linked node (#1127).
	ownerBadges claimSnapshot[nodeOwnerBadge]
}

func newAccountService(cfg *Config, db *sql.DB, dbPath string) *accountService {
	var ac *account.Config
	strongKey := false
	var trusted []string
	if cfg != nil {
		ac = cfg.Accounts
		strongKey = cfg.APIKey != "" && !IsWeakAPIKey(cfg.APIKey)
		trusted = cfg.WSTrustedProxies()
	}
	svc := &accountService{limits: ac.Limits(), db: db, now: time.Now, trusted: parseCIDRListQuiet(trusted),
		redeemed: map[string]int64{}, revocations: map[string]string{}, linkOwners: map[string]string{},
		ownerEdits: map[string]bool{}}
	svc.acctWrites = newKeyedRateLimiter(svc.limits.WritesPerHourPerAcct, time.Hour)
	svc.acctWrites.now = func() time.Time { return svc.now() }
	svc.linkCodes = newKeyedRateLimiter(svc.limits.LinkCodesPerHourPerAcct, time.Hour)
	svc.linkCodes.now = func() time.Time { return svc.now() }
	if dbPath != "" {
		svc.queue = channelregistry.NewQueue(account.QueueDir(dbPath))
		svc.readKey = func() ([]byte, error) { return account.ReadKey(dbPath) }
	}
	svc.enabled = ac.Requested() && strongKey && svc.queue != nil && db != nil
	svc.companionSignIn = svc.enabled && ac.CompanionSignInOn()
	svc.oneClickVerified = svc.enabled && ac.OneClickVerifiedOn()
	svc.oneClickWait = ac.OneClickVerifiedWaitSeconds()
	if ac.Requested() && !svc.enabled {
		log.Printf("[accounts] WARNING: accounts.enabled is set but sign-in stays closed: " +
			"it needs a strong apiKey (16+ characters, not a placeholder) and a database")
	}
	if svc.enabled && ac.PasskeysRequested() {
		svc.passkeys = newPasskeyRP(cfg)
	}
	if svc.enabled {
		svc.ipLimiter = newIPRateLimiter("accounts", "accounts.loginsPerMinutePerIP", svc.limits.LoginsPerMinutePerIP,
			svc.trusted, log.Printf)
	}
	return svc
}

// accountsSvc returns the service, building it on first use.
func (s *Server) accountsSvc() *accountService {
	s.accountsOnce.Do(func() {
		if s.accounts != nil {
			return
		}
		var conn *sql.DB
		path := ""
		if s.db != nil {
			conn, path = s.db.conn, s.db.path
		}
		s.accounts = newAccountService(s.cfg, conn, path)
	})
	return s.accounts
}

// sessionKey returns the signing key, or nil while the ingestor has not
// created it. A missing key is looked for again every accountKeyRecheck.
func (a *accountService) sessionKey() []byte {
	a.keyMu.Lock()
	defer a.keyMu.Unlock()
	if a.key != nil || a.readKey == nil {
		return a.key
	}
	now := a.now()
	if !a.keyCheckedAt.IsZero() && now.Sub(a.keyCheckedAt) < accountKeyRecheck {
		return nil
	}
	a.keyCheckedAt = now
	k, err := a.readKey()
	if err != nil {
		if !errors.Is(err, account.ErrNoKey) {
			log.Printf("[accounts] the session key cannot be used: %v", err) // never the key itself
		}
		return nil
	}
	a.key = k
	return k
}

// linkConsentCol stands for account_node_links.show_public_consent (#1114)
// in a query queryLinks runs.
const linkConsentCol = "{{show_public_consent}}"

// withLinkConsentCol is q with linkConsentCol as the column
// l.show_public_consent: what queryLinks runs first.
func withLinkConsentCol(q string) string {
	return strings.ReplaceAll(q, linkConsentCol, "l.show_public_consent")
}

// queryLinks runs q with linkConsentCol as the column l.show_public_consent.
// On a table an ingestor older than #1114 made (no such column yet: it adds
// it at start-up), it runs q again with 0, account.ConsentNodeCount: every
// opt-in there was given under the old label.
func queryLinks(ctx context.Context, db *sql.DB, q string, args ...interface{}) (*sql.Rows, error) {
	rows, err := db.QueryContext(ctx, withLinkConsentCol(q), args...)
	if err != nil && strings.Contains(err.Error(), "no such column: l.show_public_consent") {
		return db.QueryContext(ctx, strings.ReplaceAll(q, linkConsentCol, "0"), args...)
	}
	return rows, err
}

// isMissingNamePublicColumn reports an accounts table from an ingestor
// older than #1186: no show_name_public column yet (the ingestor adds it at
// start-up). Its reads count as not opted in.
func isMissingNamePublicColumn(err error) bool {
	return err != nil && strings.Contains(err.Error(), "no such column: show_name_public")
}

func isMissingAccountTable(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	for _, t := range dbschema.AccountTables {
		if strings.Contains(msg, "no such table: "+t) {
			return true
		}
	}
	return false
}

// ── CSRF and cookies ──────────────────────────────────────────────────────

// sameOriginWrite is the CSRF defence in depth under the SameSite=Strict
// cookie: a state-changing request must name this site in Origin and, when
// it has a body, send JSON. A form post from another site has neither.
// X-Forwarded-Host counts as this site only from a trusted proxy (#1020
// review N1): anyone else could send it.
func sameOriginWrite(r *http.Request, withBody bool, trusted []*net.IPNet) bool {
	if withBody && !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/json") {
		return false
	}
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" {
		return false
	}
	o := r.Header.Get("Origin")
	if o == "" {
		return false
	}
	u, err := url.Parse(o)
	if err != nil || u.Host == "" {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	if !fromTrustedProxy(r, trusted) {
		return false
	}
	fwd, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Host"), ",")
	return fwd != "" && strings.EqualFold(u.Host, strings.TrimSpace(fwd))
}

// fromTrustedProxy reports whether r's peer is one of trusted.
func fromTrustedProxy(r *http.Request, trusted []*net.IPNet) bool {
	if len(trusted) == 0 {
		return false
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	peer := net.ParseIP(strings.TrimSpace(host))
	return peer != nil && ipInAny(peer, trusted)
}

// setSessionCookie sets the session cookie name: account.CookieName for the
// main app, account.ConsoleCookieName for the admin console (contract §10).
// Each side passes its own name, so neither renews or clears the other's
// cookie, which reaches the console's port too on a test instance.
func setSessionCookie(w http.ResponseWriter, name, tok string, expMs, nowMs int64) {
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: tok, Path: "/",
		MaxAge: int((expMs - nowMs) / 1000), HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})
}

func clearSessionCookie(w http.ResponseWriter, name string) {
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: "", Path: "/", MaxAge: -1,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})
}

// ── Session ───────────────────────────────────────────────────────────────

// accountSession is a checked session.
type accountSession struct {
	claims         account.SessionClaims
	identityID     string // the companion this session signed in with (#1129)
	identityPubKey string
	displayName    string
}

var errNoSession = errors.New("not signed in")

// errAccountsUpgrading is a session check before the ingestor has created
// account_identities (#1129: the server started first). The cookie is kept:
// the session is fine, the table is seconds away.
var errAccountsUpgrading = errors.New("accounts are being upgraded")

// sessionRowSQL is the session check's one read (#1129): the account row and
// the companion the token names (?2, its identity id), or, for a token from
// before #1129 that names none, the account's first companion (the one the
// migration moved from accounts.identity_pubkey, which issued it). Both by
// primary key or the (account_id, added_at) index.
const sessionRowSQL = `SELECT a.session_gen, a.display_name, COALESCE(i.identity_id, ''), COALESCE(i.pubkey, '')
	FROM accounts a LEFT JOIN account_identities i ON i.account_id = a.account_id AND i.identity_id = COALESCE(NULLIF(?2, ''),
		(SELECT f.identity_id FROM account_identities f WHERE f.account_id = a.account_id ORDER BY f.added_at, f.identity_id LIMIT 1))
	WHERE a.account_id = ?1`

// rowQuerier is the one method the session check needs; tests count it.
type rowQuerier interface {
	QueryRowContext(ctx context.Context, query string, args ...interface{}) *sql.Row
}

// readSessionRow runs sessionRowSQL: one statement.
func readSessionRow(ctx context.Context, q rowQuerier, claims account.SessionClaims) (gen int64, dn sql.NullString, iid, pk string, err error) {
	err = q.QueryRowContext(ctx, sessionRowSQL, claims.AccountID, claims.IdentityID).Scan(&gen, &dn, &iid, &pk)
	return
}

func isMissingIdentitiesTable(err error) bool {
	return err != nil && strings.Contains(err.Error(), "no such table: account_identities")
}

// session checks the request's cookie: the signature and lifetime, then the
// account row with the companion the session signed in with (one read,
// sessionRowSQL): the account must exist and carry the token's generation,
// and that companion must still be on the account and not be blacklisted
// (#1129: a blacklisted companion ends its own sessions, never the owner's
// other companions'). A token older than a day is re-issued (sliding, never
// past the hard cap), naming its companion.
func (s *Server) session(w http.ResponseWriter, r *http.Request) (accountSession, error) {
	a := s.accountsSvc()
	var sess accountSession
	c, err := r.Cookie(account.CookieName)
	if err != nil || c.Value == "" || a.db == nil {
		return sess, errNoSession
	}
	key := a.sessionKey()
	if key == nil {
		return sess, errNoSession
	}
	nowMs := a.now().UnixMilli()
	claims, err := account.VerifySession(key, c.Value, nowMs, a.limits.SessionMax.Milliseconds())
	if err != nil {
		return sess, errNoSession
	}
	sess, err = s.checkSessionRow(r.Context(), claims)
	if err != nil {
		return sess, err
	}
	if claims.NeedsRenewal(nowMs, a.limits) {
		if next, err := account.NewClaims(claims.AccountID, sess.identityID, claims.Gen, claims.AuthAt, nowMs, a.limits); err == nil {
			if tok, err := account.SignSession(key, next); err == nil {
				setSessionCookie(w, account.CookieName, tok, next.ExpiresAt, nowMs)
				sess.claims = next
			}
		}
	}
	return sess, nil
}

// checkSessionRow is a session's one read (sessionRowSQL), shared by the
// main session, the admin console's session and its hand-over: the account
// must exist and carry claims' generation, and the companion the claims
// name must still be on the account and not be blacklisted.
func (s *Server) checkSessionRow(ctx context.Context, claims account.SessionClaims) (accountSession, error) {
	var sess accountSession
	gen, dn, iid, pk, err := readSessionRow(ctx, s.accountsSvc().db, claims)
	if isMissingIdentitiesTable(err) {
		return sess, errAccountsUpgrading
	}
	if err == sql.ErrNoRows || isMissingAccountTable(err) {
		return sess, errNoSession
	}
	if err != nil {
		return sess, err
	}
	if gen != claims.Gen || iid == "" || identityHidden(s.cfg, pk) {
		return sess, errNoSession
	}
	sess.claims, sess.displayName, sess.identityID, sess.identityPubKey = claims, dn.String, iid, pk
	return sess, nil
}

// requireSession answers 401 (and clears a stale cookie) unless signed in.
func (s *Server) requireSession(w http.ResponseWriter, r *http.Request) (accountSession, bool) {
	return s.checkedSession(w, r, false)
}

// checkedSession is requireSession; optional answers a missing or refused
// session 200 {"signedIn":false} instead of 401 (#1734). Every other
// failure answers as before.
func (s *Server) checkedSession(w http.ResponseWriter, r *http.Request, optional bool) (accountSession, bool) {
	sess, err := s.session(w, r)
	if err == nil {
		return sess, true
	}
	if errors.Is(err, errNoSession) {
		if _, cerr := r.Cookie(account.CookieName); cerr == nil {
			clearSessionCookie(w, account.CookieName)
		}
		if optional {
			writeJSON(w, AccountSignedOutResponse{})
		} else {
			writeError(w, http.StatusUnauthorized, "not signed in")
		}
		return sess, false
	}
	if errors.Is(err, errAccountsUpgrading) {
		setRetryAfter(w, time.Minute)
		writeError(w, http.StatusServiceUnavailable, "accounts are being upgraded, please try again in a minute")
		return sess, false
	}
	log.Printf("[accounts] session check failed: %v", err)
	writeError(w, http.StatusInternalServerError, "could not check the session")
	return sess, false
}

// ── Routes ────────────────────────────────────────────────────────────────

// GET /api/account/config
func (s *Server) handleAccountConfig(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	a := s.accountsSvc()
	writeJSON(w, AccountConfigResponse{
		Enabled:          a.enabled,
		Available:        a.enabled && a.sessionKey() != nil,
		SessionDays:      int(a.limits.SessionTTL / (24 * time.Hour)),
		LoginCodeMinutes: int(a.limits.LoginTTL / time.Minute),
		MaxMyNodes:       a.limits.MaxMyNodes,
		CompanionSignIn:  a.companionSignIn && a.publicHost != "",
		SignatureAdd:     a.enabled && a.publicHost != "",
		Passkeys:         a.enabled && a.passkeys != nil,
		AdminConsole:     s.consoleSvc().enabled,
		SessionCookie:    a.enabled && hasSessionCookie(r),

		OneClickVerified:            a.oneClickVerified,
		OneClickVerifiedWaitSeconds: a.oneClickWait,
	})
}

// hasSessionCookie: r carries a non-empty session cookie (not checked).
func hasSessionCookie(r *http.Request) bool {
	c, err := r.Cookie(account.CookieName)
	return err == nil && c.Value != ""
}

// companionForLogin reads the node a sign-in names. ok is false for an
// unknown node, a node that is not a companion and a blacklisted key: one
// identical 404 for all three.
func (s *Server) companionForLogin(ctx context.Context, pk string) (name string, budget int, ok bool, err error) {
	if identityHidden(s.cfg, pk) {
		return "", 0, false, nil
	}
	var role sql.NullString
	var lat, lon sql.NullFloat64
	var nm sql.NullString
	err = s.accountsSvc().db.QueryRowContext(ctx, `SELECT name, role, lat, lon FROM nodes WHERE public_key = ?`, pk).Scan(&nm, &role, &lat, &lon)
	if err == sql.ErrNoRows {
		return "", 0, false, nil
	}
	if err != nil {
		return "", 0, false, err
	}
	if strings.ToLower(role.String) != "companion" {
		return "", 0, false, nil
	}
	budget = account.UnknownBudget
	if !lat.Valid && !lon.Valid {
		budget = antennaclaim.NameBudget(false, false, false)
	}
	return nm.String, budget, true, nil
}

// POST /api/account/login
func (s *Server) handleAccountLogin(w http.ResponseWriter, r *http.Request) {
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
	var body AccountLoginRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	pk := strings.ToLower(strings.TrimSpace(body.PubKey))
	if !antennaclaim.ValidPubKey(pk) {
		writeError(w, http.StatusBadRequest, "invalid public key")
		return
	}
	name, budget, ok, err := s.companionForLogin(r.Context(), pk)
	if err == nil && ok {
		// A Scout's key never signs in (account/scout.go): the same 404.
		var blocked bool
		blocked, err = s.scoutSignInBlocked(r.Context(), pk, a.now().UnixMilli())
		ok = !blocked
	}
	if err != nil {
		log.Printf("[accounts] companion lookup failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the node")
		return
	}
	if !ok {
		writeError(w, http.StatusNotFound, "Not found")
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
	refund := func() { a.logins.refund(); a.ipLimiter.refund(r) }
	code, err := antennaclaim.NewCode()
	if err != nil {
		refund()
		writeError(w, http.StatusInternalServerError, "could not issue a code")
		return
	}
	secret, hash, err := account.NewRedeemSecret()
	if err != nil {
		refund()
		writeError(w, http.StatusInternalServerError, "could not issue a code")
		return
	}
	now := a.now()
	cmd := account.Command{RequestID: channelregistry.NewID(), Op: account.OpLogin, PubKey: pk, Code: code, RedeemHash: hash, CreatedAt: now.UnixMilli()}
	if !a.enqueue(w, cmd) {
		refund()
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(AccountLoginIssuedResponse{
		RequestID: cmd.RequestID, Code: code, RedeemSecret: secret,
		ExpiresAt:       now.Add(a.limits.LoginTTL).UnixMilli(),
		NameBudgetBytes: budget,
		SuggestedName:   antennaclaim.SuggestedName(name, code, budget),
	})
}

// enqueue writes cmd, answering 503 when the queue is full and 500 on other
// errors; it writes nothing on success.
func (a *accountService) enqueue(w http.ResponseWriter, cmd account.Command) bool {
	return a.enqueueMax(w, cmd, a.limits.MaxQueuedRequests)
}

func (a *accountService) enqueueMax(w http.ResponseWriter, cmd account.Command, max int) bool {
	if a.queue == nil {
		writeError(w, http.StatusServiceUnavailable, "accounts are unavailable")
		return false
	}
	if err := cmd.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return false
	}
	if err := a.queue.EnqueueValue(cmd.RequestID, cmd, max); err != nil {
		if errors.Is(err, channelregistry.ErrQueueFull) {
			setRetryAfter(w, time.Minute)
			writeError(w, http.StatusServiceUnavailable, "the account queue is full, please try again later")
			return false
		}
		log.Printf("[accounts] enqueue %s failed: %s", cmd.Op, capErr(err, cmd.RequestID))
		writeError(w, http.StatusInternalServerError, "could not queue the request")
		return false
	}
	return true
}

// GET /api/account/login/{requestId}: the unguessable request id is the
// capability; the answer is the status only, never the code or the account.
func (s *Server) handleAccountLoginStatus(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	noStore(w)
	id := mux.Vars(r)["requestId"]
	if !channelregistry.ValidID(id) {
		writeError(w, http.StatusBadRequest, "invalid request id")
		return
	}
	if a.db != nil {
		var status string
		var exp int64
		err := a.db.QueryRowContext(r.Context(), `SELECT status, expires_at FROM account_proofs WHERE request_id = ? AND kind = 'login'`, id).Scan(&status, &exp)
		switch {
		case err == nil:
			if status == account.StatusPending && a.now().UnixMilli() > exp {
				status = account.StatusExpired // the sweep has not run yet
			}
			writeJSON(w, AccountRequestStatusResponse{Status: status, ExpiresAt: exp})
			return
		case err != sql.ErrNoRows && !isMissingAccountTable(err):
			log.Printf("[accounts] status %s failed: %s", capTag(id), capErr(err, id))
			writeError(w, http.StatusInternalServerError, "could not read the request status")
			return
		}
	}
	s.writeQueuedAccountStatus(w, r, id)
}

// writeQueuedAccountStatus answers from the queue alone: queued, refused, or
// unknown (404).
func (s *Server) writeQueuedAccountStatus(w http.ResponseWriter, r *http.Request, id string) {
	a := s.accountsSvc()
	if a.queue == nil {
		writeError(w, http.StatusNotFound, "Not found")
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
		writeJSON(w, AccountRequestStatusResponse{Status: account.RequestQueued})
	default:
		if res.Status == account.RequestDone && a.takeOwnerEdit(id) {
			// One bump per applied write, not per request: the next owner
			// analytics request rebuilds once under the new epoch.
			s.antennaClaims().invalidateOwners()
			a.publicOwners.invalidate()
			a.ownerBadges.invalidate()
		}
		writeJSON(w, AccountRequestStatusResponse{Status: res.Status, Error: res.Error,
			FavoritesDeleted: s.deletedFavoritesFor(w, r, res.FavoritesOff)})
	}
}

// GET /api/account/requests/{requestId}: an account write's status.
func (s *Server) handleAccountRequestStatus(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	id := mux.Vars(r)["requestId"]
	if !channelregistry.ValidID(id) {
		writeError(w, http.StatusBadRequest, "invalid request id")
		return
	}
	s.writeQueuedAccountStatus(w, r, id)
}

// POST /api/account/session: redeem a proven sign-in. Read-only: the
// sign-in must be proven, redeemed within RedeemWindow of its proof, with the
// secret whose hash was queued, under the session generation it was proven
// under (no sign-out everywhere since), and its account must exist. It is
// redeemed once: claimRedeem refuses a second redeem at once, and the
// queued OpRedeem makes the ingestor record it for good.
func (s *Server) handleAccountSession(w http.ResponseWriter, r *http.Request) {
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
	var body AccountSessionRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil ||
		!channelregistry.ValidID(body.RequestID) || !account.ValidRedeemSecret(body.RedeemSecret) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	key := a.sessionKey()
	if key == nil {
		writeError(w, http.StatusServiceUnavailable, "sign-in is not available yet, please try again later")
		return
	}
	var (
		status, hash, aid, iid, pk      string
		provenAt, gen, provenGen, spent sql.NullInt64
		identityName                    sql.NullString
	)
	// The companion that proved the sign-in must still be on the account
	// it signed in to (#1129): one read, joined by the key's UNIQUE index.
	err := a.db.QueryRowContext(r.Context(), `SELECT p.status, p.redeem_hash, p.proven_at, p.proven_gen, p.redeemed_at,
		COALESCE(a.account_id, ''), COALESCE(a.session_gen, 0), COALESCE(i.identity_id, ''), p.pubkey, n.name
		FROM account_proofs p LEFT JOIN accounts a ON a.account_id = p.account_id
		LEFT JOIN account_identities i ON i.pubkey = p.pubkey AND i.account_id = p.account_id
		LEFT JOIN nodes n ON n.public_key = p.pubkey
		WHERE p.request_id = ? AND p.kind = 'login'`, body.RequestID).Scan(&status, &hash, &provenAt, &provenGen, &spent,
		&aid, &gen, &iid, &pk, &identityName)
	refused := func() { writeError(w, http.StatusUnauthorized, "this sign-in cannot be used") }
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
		log.Printf("[accounts] redeem %s failed: %s", capTag(body.RequestID), capErr(err, body.RequestID))
		writeError(w, http.StatusInternalServerError, "could not read the sign-in")
		return
	}
	nowMs := a.now().UnixMilli()
	if subtle.ConstantTimeCompare([]byte(account.HashRedeemSecret(body.RedeemSecret)), []byte(hash)) != 1 {
		refused()
		return
	}
	if status != account.StatusProven || !provenAt.Valid || aid == "" || iid == "" || nowMs-provenAt.Int64 > a.limits.RedeemWindow.Milliseconds() ||
		spent.Valid || !provenGen.Valid || provenGen.Int64 != gen.Int64 || identityHidden(s.cfg, pk) {
		refused()
		return
	}
	// A key that became a Scout's since the code (account/scout.go).
	if blocked, err := s.scoutSignInBlocked(r.Context(), pk, nowMs); err != nil {
		log.Printf("[accounts] redeem %s Scout lookup failed: %v", capTag(body.RequestID), err)
		writeError(w, http.StatusInternalServerError, "could not read the sign-in")
		return
	} else if blocked {
		refused()
		return
	}
	claims, err := account.NewClaims(aid, iid, gen.Int64, provenAt.Int64, nowMs, a.limits)
	if err != nil {
		refused()
		return
	}
	switch a.claimRedeem(body.RequestID, provenAt.Int64+a.limits.RedeemWindow.Milliseconds(), nowMs) {
	case claimTaken:
		refused()
		return
	case claimFull:
		setRetryAfter(w, time.Minute)
		writeError(w, http.StatusServiceUnavailable, "too many sign-ins right now, please try again later")
		return
	}
	mark := account.Command{RequestID: channelregistry.NewID(), Op: account.OpRedeem, AccountID: aid, Gen: gen.Int64,
		ProofID: body.RequestID, CreatedAt: nowMs}
	if !a.enqueueWithHeadroom(w, mark) {
		a.releaseRedeem(body.RequestID) // nothing recorded it: the owner may try again
		return
	}
	tok, err := account.SignSession(key, claims)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not start the session")
		return
	}
	setSessionCookie(w, account.CookieName, tok, claims.ExpiresAt, nowMs)
	writeJSON(w, AccountSessionResponse{IdentityPrefix: pk[:identityPrefixLen], IdentityName: identityName.String, ExpiresAt: claims.ExpiresAt})
}

type claimResult int

const (
	claimOK    claimResult = iota
	claimTaken             // redeemed already
	claimFull              // the table is at its bound
)

// claimRedeem claims proof id for one redeem until untilMs. The lock makes
// the check and the claim one step: of two redeems at once, one wins.
func (a *accountService) claimRedeem(id string, untilMs, nowMs int64) claimResult {
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	if _, ok := a.redeemed[id]; ok {
		return claimTaken
	}
	if len(a.redeemed) >= a.limits.MaxPendingLogins {
		for k, until := range a.redeemed {
			if until < nowMs {
				delete(a.redeemed, k)
			}
		}
		if len(a.redeemed) >= a.limits.MaxPendingLogins {
			return claimFull
		}
	}
	a.redeemed[id] = untilMs
	return claimOK
}

func (a *accountService) releaseRedeem(id string) {
	a.claimMu.Lock()
	delete(a.redeemed, id)
	a.claimMu.Unlock()
}

// enqueueWithHeadroom is enqueue for the requests an owner must always be
// able to make (a revocation, recording a redeem): they may use up to
// MaxQueuedRequests more files than other writes, so a queue that other
// writes filled does not stop them.
func (a *accountService) enqueueWithHeadroom(w http.ResponseWriter, cmd account.Command) bool {
	return a.enqueueMax(w, cmd, 2*a.limits.MaxQueuedRequests)
}

// DELETE /api/account/session: sign out in this browser. A copy of the token
// stays valid until it expires unless the owner signs out everywhere.
func (s *Server) handleAccountSignOut(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	if !sameOriginWrite(r, false, s.accountsSvc().trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return
	}
	clearSessionCookie(w, account.CookieName)
	w.WriteHeader(http.StatusNoContent)
}

// GET /api/account. The page sends X-Account-Optional: 1 (#1734): signed
// out is then 200 {"signedIn":false}; every other caller keeps the 401.
func (s *Server) handleAccount(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	sess, ok := s.checkedSession(w, r, r.Header.Get(accountOptionalHeader) == "1")
	if !ok {
		return
	}
	resp, err := s.readAccount(r.Context(), sess)
	if err != nil {
		log.Printf("[accounts] read failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the account")
		return
	}
	if g := s.gatewaySvc(); g.enabled {
		closed, err := s.gatewayClosedTo(r.Context(), g, sess.claims.AccountID)
		if err != nil {
			log.Printf("[gateway] allowCompanions check failed: %v", err)
		}
		resp.GatewayClosed = closed
		resp.GatewaySiteAdmin = err == nil && !closed && g.siteAdmin(sess.claims.AccountID, "")
	}
	writeJSON(w, resp)
}

// readAccount is two indexed reads: the account's companions (#1129, at most
// maxIdentities rows) with their names, and the account's list (at most
// maxMyNodes rows, by primary key) joined to the nodes it names; then the
// passkeys, the display-name opt-in (#1186), the successions (#1340) and
// the links. Hidden
// nodes (#743) are left out of the list, never written; one batched name
// lookup for the whole list.
func (s *Server) readAccount(ctx context.Context, sess accountSession) (AccountResponse, error) {
	a := s.accountsSvc()
	resp := AccountResponse{
		DisplayName:    sess.displayName,
		IdentityPrefix: sess.identityPubKey[:identityPrefixLen],
		SignedInAt:     sess.claims.AuthAt,
		MyNodes:        []AccountNode{},
		Limits: AccountLimits{MaxMyNodes: a.limits.MaxMyNodes, MaxOwnersPerNode: a.limits.MaxOwnersPerNode,
			MaxNodesPerCode: a.limits.MaxNodesPerCode, MaxLinkedNodes: a.limits.MaxLinkedNodes,
			ObjectionDays: int(a.limits.ObjectionWindow / (24 * time.Hour)), MaxIdentities: a.limits.MaxIdentities,
			MaxFavorites: a.limits.MaxFavorites, MaxSuccessions: a.limits.MaxSuccessions},
	}
	ids, err := s.readIdentities(ctx, sess)
	if err != nil {
		return resp, err
	}
	resp.Identities = ids
	for _, id := range ids {
		if id.Current {
			resp.IdentityName = id.Name
		}
	}
	rows, err := a.db.QueryContext(ctx, `SELECT m.pubkey, COALESCE(n.name, m.name_hint, ''), COALESCE(n.role, ''), m.added_at
		FROM account_my_nodes m LEFT JOIN nodes n ON n.public_key = m.pubkey
		WHERE m.account_id = ? ORDER BY m.added_at, m.pubkey LIMIT ?`, sess.claims.AccountID, a.limits.MaxMyNodes)
	if err != nil {
		return resp, err
	}
	defer rows.Close()
	var list []AccountNode
	keys := []string{}
	for rows.Next() {
		var n AccountNode
		if err := rows.Scan(&n.PubKey, &n.Name, &n.Role, &n.AddedAt); err != nil {
			return resp, err
		}
		list = append(list, n)
		keys = append(keys, n.PubKey)
	}
	if err := rows.Err(); err != nil {
		return resp, err
	}
	names, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return resp, err
	}
	for _, n := range list {
		if !identityHidden(s.cfg, n.PubKey, append(names[n.PubKey], n.Name)...) {
			resp.MyNodes = append(resp.MyNodes, n)
		}
	}
	if err := s.markScoutCompanions(ctx, resp.MyNodes); err != nil {
		return resp, err
	}
	if err := s.readAccountPasskeys(ctx, sess.claims.AccountID, &resp); err != nil {
		return resp, err
	}
	if resp.ShowNamePublic, err = readShowNamePublic(ctx, a.db, sess.claims.AccountID); err != nil {
		return resp, err
	}
	if err := s.readAccountFavorites(ctx, sess.claims.AccountID, &resp); err != nil {
		return resp, err
	}
	if err := s.readSuccessions(ctx, sess.claims.AccountID, &resp); err != nil {
		return resp, err
	}
	return resp, s.readLinks(ctx, sess, &resp)
}

// markScoutCompanions sets Scout on the companions of list whose key is a
// Scout now: one read for the whole list, none without a companion.
func (s *Server) markScoutCompanions(ctx context.Context, list []AccountNode) error {
	var keys []string
	for _, n := range list {
		if strings.EqualFold(n.Role, "companion") {
			keys = append(keys, n.PubKey)
		}
	}
	if len(keys) == 0 {
		return nil
	}
	scouts, err := s.scoutNowAmong(ctx, keys)
	if err != nil {
		return err
	}
	for i := range list {
		list[i].Scout = strings.EqualFold(list[i].Role, "companion") && scouts[strings.ToLower(list[i].PubKey)]
	}
	return nil
}

// readShowNamePublic is the account's opt-in to show its display name on
// the public owner list (#1186): one read by primary key. A table from an
// ingestor older than #1186 has none: not opted in.
func readShowNamePublic(ctx context.Context, db *sql.DB, accountID string) (bool, error) {
	var on bool
	err := db.QueryRowContext(ctx, `SELECT show_name_public = 1 FROM accounts WHERE account_id = ?`, accountID).Scan(&on)
	if isMissingNamePublicColumn(err) {
		return false, nil
	}
	return on, err
}

// accountWrite is the shared front of every account write: the gate, the
// CSRF check, the session, the per-account and global write windows and the
// queue. build fills the op-specific fields; a false return means it
// answered already. endSession clears this browser's cookie once the write
// is queued. A revocation or a leave skips the windows (queueRevocation,
// account.SkipsWriteBudget). respond builds the 202 body (nil: the request
// id).
func (s *Server) accountWrite(w http.ResponseWriter, r *http.Request, withBody, endSession bool, build func(*account.Command) bool,
	respond func(account.Command) interface{}) (accountSession, bool) {
	a := s.accountsSvc()
	noStore(w)
	if !sameOriginWrite(r, withBody, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return accountSession{}, false
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return sess, false
	}
	return sess, s.queueAccountCommand(w, sess, endSession, build, respond)
}

// queueAccountCommand builds, charges and queues one write of a signed-in
// session, and answers 202: the part of accountWrite after its checks,
// shared with the admin console's account writes (consoleAccountWrite).
func (s *Server) queueAccountCommand(w http.ResponseWriter, sess accountSession, endSession bool, build func(*account.Command) bool,
	respond func(account.Command) interface{}) bool {
	a := s.accountsSvc()
	cmd := account.Command{RequestID: channelregistry.NewID(), AccountID: sess.claims.AccountID, Gen: sess.claims.Gen, CreatedAt: a.now().UnixMilli()}
	if !build(&cmd) {
		return false
	}
	if account.SkipsWriteBudget(cmd.Op) {
		id, ok := a.queueRevocation(w, cmd)
		if !ok {
			return false
		}
		cmd.RequestID = id
	} else if !a.queueWrite(w, cmd) {
		return false
	}
	if cmd.Op == account.OpLink {
		a.rememberLinkOwner(cmd.RequestID, cmd.AccountID)
	}
	if ownerListOp(cmd.Op) {
		a.rememberOwnerEdit(cmd.RequestID)
	}
	if endSession {
		clearSessionCookie(w, account.CookieName)
	}
	var body interface{} = AccountAcceptedResponse{RequestID: cmd.RequestID}
	if respond != nil {
		body = respond(cmd)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(body)
	return true
}

// queueWrite charges cmd to its account's window, then to the global one,
// and queues it; a refusal or a failed enqueue gives both charges back.
func (a *accountService) queueWrite(w http.ResponseWriter, cmd account.Command) bool {
	refund, ok := a.chargeWrite(w, cmd.AccountID)
	if !ok {
		return false
	}
	if !a.enqueue(w, cmd) {
		refund()
		return false
	}
	return true
}

// chargeWrite charges one write of account aid to its window, then to the
// global one; a refusal answers 429 with Retry-After and charges nothing.
// refund gives both charges back, for a write that is not queued after
// all. queueWrite and the owner photo ops (#1304 M2, queued in the claim
// queue) share it, so every owner write counts against the same windows.
func (a *accountService) chargeWrite(w http.ResponseWriter, aid string) (refund func(), ok bool) {
	tooMany := func(wait time.Duration) (func(), bool) {
		setRetryAfter(w, wait)
		writeError(w, http.StatusTooManyRequests, "too many account changes right now, please try again later")
		return nil, false
	}
	if ok, wait := a.acctWrites.allowKey(aid); !ok {
		return tooMany(wait)
	}
	if ok, wait := a.writes.allow(a.now(), a.limits.WritesPerHour); !ok {
		a.acctWrites.refundKey(aid)
		return tooMany(wait)
	}
	return func() {
		a.writes.refund()
		a.acctWrites.refundKey(aid)
	}, true
}

// revocationCap bounds the revocations table: one entry per queued
// revocation, and the queue holds at most this many with its headroom.
func (a *accountService) revocationCap() int { return 2 * a.limits.MaxQueuedRequests }

// queueRevocation queues a sign-out everywhere, a delete or a leave without
// a write budget. A repeat for the same account, generation, op and node
// while the first is still queued returns the first's request id: a stolen
// session can neither be refused nor fill the queue (a leave needs a link
// to the node, so it is bounded by the account's links). A first that
// finished or failed is forgotten, so a retry queues afresh. The lock is
// held over the queue file checks so two at once cannot both queue;
// revocations are rare.
func (a *accountService) queueRevocation(w http.ResponseWriter, cmd account.Command) (string, bool) {
	key := cmd.Op + "|" + cmd.AccountID + "|" + strconv.FormatInt(cmd.Gen, 10) + "|" + cmd.PubKey + "|" + cmd.IdentityID + "|" + cmd.CredentialID + "|" + cmd.SuccessionID
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	if id, ok := a.revocations[key]; ok {
		if a.stillQueued(id) {
			return id, true
		}
		delete(a.revocations, key)
	}
	if len(a.revocations) >= a.revocationCap() {
		for k, id := range a.revocations {
			if !a.stillQueued(id) {
				delete(a.revocations, k)
			}
		}
	}
	if !a.enqueueWithHeadroom(w, cmd) {
		return "", false
	}
	if len(a.revocations) < a.revocationCap() {
		a.revocations[key] = cmd.RequestID
	}
	return cmd.RequestID, true
}

// stillQueued reports whether request id waits for the ingestor.
func (a *accountService) stillQueued(id string) bool {
	var res account.Result
	queued, err := a.queue.LookupValue(id, &res)
	return err == nil && queued
}

// POST /api/account/my-nodes
func (s *Server) handleAccountMyNodes(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountMyNodesRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxMyNodesBodyBytes), &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		for i := range body.Nodes {
			body.Nodes[i].PubKey = strings.ToLower(body.Nodes[i].PubKey)
		}
		switch body.Op {
		case "set":
			cmd.Op, cmd.Nodes = account.OpMyNodesSet, body.Nodes
			if len(body.Nodes) > a.limits.MaxMyNodes {
				writeError(w, http.StatusBadRequest, "too many nodes")
				return false
			}
		case "add":
			cmd.Op, cmd.Nodes = account.OpMyNodeAdd, body.Nodes
		case "remove":
			cmd.Op, cmd.PubKey = account.OpMyNodeRemove, strings.ToLower(body.PubKey)
		default:
			writeError(w, http.StatusBadRequest, "op must be set, add or remove")
			return false
		}
		if cmd.Validate() != nil {
			writeError(w, http.StatusBadRequest, "invalid node list")
			return false
		}
		return true
	}, nil)
}

// POST /api/account/profile
func (s *Server) handleAccountProfile(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	renames := false
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountProfileRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		name := strings.TrimSpace(body.DisplayName)
		if name != "" && !account.ValidDisplayName(name) {
			writeError(w, http.StatusBadRequest, "the display name must be 1-32 printable characters")
			return false
		}
		if body.ShowNamePublic != nil && *body.ShowNamePublic && name == "" {
			writeError(w, http.StatusBadRequest, "set a display name to show it on the owner list")
			return false
		}
		cmd.Op, cmd.DisplayName, cmd.ShowNamePublic = account.OpProfileSet, &name, body.ShowNamePublic
		// Only a write that changes the public name drops the owner
		// snapshots once it is applied (review PR#1193 #2): a rename by an
		// account that did not opt in leaves the list, badges and counts.
		// A failed read counts as a change.
		renames = true
		if a.db != nil {
			if now, err := readPublicName(r.Context(), a.db, cmd.AccountID); err == nil {
				renames = publicNameAfter(now, name, body.ShowNamePublic) != now
			}
		}
		return true
	}, func(cmd account.Command) interface{} {
		if renames {
			a.rememberOwnerEdit(cmd.RequestID)
		}
		return AccountAcceptedResponse{RequestID: cmd.RequestID}
	})
}

// readPublicName is the name the account shows on the public owner list
// now (#1186): its trimmed display name when it opted in, else "". One
// read by primary key; a table without the column shows none.
func readPublicName(ctx context.Context, db *sql.DB, accountID string) (string, error) {
	var name sql.NullString
	var on bool
	err := db.QueryRowContext(ctx, `SELECT display_name, show_name_public = 1 FROM accounts WHERE account_id = ?`, accountID).Scan(&name, &on)
	if isMissingNamePublicColumn(err) || err == sql.ErrNoRows {
		return "", nil
	}
	if err != nil || !on {
		return "", err
	}
	return strings.TrimSpace(name.String), nil
}

// publicNameAfter is the public name a profile write of name (trimmed) and
// flag leaves, given the public name now: the new name when the write opts
// in, or keeps an opt-in (flag absent) the account has; "" otherwise, as the
// ingestor applies it (an empty name turns the opt-in off).
//
// The read before the write can miss a write still queued ahead of it. The
// only case that skips a drop is a rename queued behind a pending opt-in:
// the opt-in's own done drops the list, and the newer name follows within
// the snapshots' expiry. A queued opt-out is not missed: the rename then
// reads the account as opted in and drops the list too.
func publicNameAfter(now, name string, flag *bool) string {
	show := now != ""
	if flag != nil {
		show = *flag
	}
	if !show || name == "" {
		return ""
	}
	return name
}

// POST /api/account/sign-out-all: every session of the account ends once
// the ingestor applies it (about 2 s); this browser's cookie goes at once.
func (s *Server) handleAccountSignOutAll(w http.ResponseWriter, r *http.Request) {
	s.accountWriteEndingSession(w, r, account.OpSignOutAll)
}

// DELETE /api/account: the account and its list are deleted; station data
// is untouched (M1 has no account-owned station data).
func (s *Server) handleAccountDelete(w http.ResponseWriter, r *http.Request) {
	s.accountWriteEndingSession(w, r, account.OpDelete)
}

func (s *Server) accountWriteEndingSession(w http.ResponseWriter, r *http.Request, op string) {
	s.accountWrite(w, r, false, true, func(cmd *account.Command) bool {
		cmd.Op = op
		return true
	}, nil)
}
