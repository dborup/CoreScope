// Package account holds the rules shared by the server and the ingestor for
// owner accounts (#1018 M1): sign-in with a companion, the session token and
// the synced "My nodes" list.
//
// Sign-in is option A of the #1018 research: the server issues a random
// single-use code bound to one companion public key; the owner puts it in the
// companion's name and sends a flood advert (firmware
// examples/companion_radio/MyMesh.cpp:1259-1265 sets the name,
// :1297-1313 sends the advert, flood when byte 1 is 1). The advert is signed
// over pubkey ‖ timestamp ‖ appdata, so the name is covered
// (src/Mesh.cpp:404-437, the signature at :434). A companion's advert is
// ADV_TYPE_CHAT (src/helpers/BaseChatMesh.cpp:21-41,
// src/helpers/AdvertDataHelpers.h:8): only that type can sign in (owner
// decision 2).
//
// The server issues codes and writes command files into a channelregistry
// queue (QueueDirName); the ingestor owns the account tables, matches codes at
// advert ingest, creates the session key file and applies every account
// write. The server only reads (#1283): it mints and checks a stateless
// HMAC-signed session token and reads one primary-key row per authenticated
// request.
package account

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// QueueDirName is the command queue directory next to the database.
const QueueDirName = "account-requests"

// QueueDir returns the queue directory for a database path.
func QueueDir(dbPath string) string {
	return filepath.Join(filepath.Dir(dbPath), QueueDirName)
}

// Command operations (M1).
const (
	OpLogin        = "login"          // a sign-in challenge: pending until an advert proves it
	OpMyNodesSet   = "my-nodes-set"   // replace the list (the localStorage migration)
	OpMyNodeAdd    = "my-node-add"    // add one node
	OpMyNodeRemove = "my-node-remove" // remove one node
	OpProfileSet   = "profile-set"    // set or clear the display name, and its public opt-in (#1186)
	OpSignOutAll   = "sign-out-all"   // end every session: session_gen + 1
	OpDelete       = "delete"         // delete the account and its list
	OpRedeem       = "redeem"         // mark a proven sign-in as redeemed (ProofID)
	// #1018 M1b's "login-signed" is gone (#1170): a signature never creates
	// an account, so an old queued file of it is an unknown op and refused.
)

// IsRevocation reports whether op ends the account's sessions. The server
// never makes these wait on a write budget: an owner can always sign out
// everywhere or delete the account, even when a stolen session spent it.
func IsRevocation(op string) bool { return op == OpSignOutAll || op == OpDelete }

// Login statuses, as stored in account_proofs.status.
const (
	StatusPending = "pending" // issued, waiting for an advert with the code
	StatusProven  = "proven"  // a companion advert carried the code
	StatusExpired = "expired" // not proven within the code lifetime
)

// ProofKindLogin is account_proofs.kind of a sign-in (M2 adds 'link').
const ProofKindLogin = "login"

// Request statuses of a queued command: queued while the ingestor has not
// read it, done once applied, error when refused (Result.Error says why).
const (
	RequestQueued = "queued"
	RequestDone   = "done"
	RequestError  = "error"
)

// Bounds.
const (
	// IDLen is the hex length of an account id: 128 random bits, never
	// derived from the companion key.
	IDLen = 32
	// RedeemSecretLen is the hex length of the redeem secret (128 bits).
	RedeemSecretLen = 32
	// MaxDisplayNameRunes caps the display name.
	MaxDisplayNameRunes = 32
	// MaxNameHintBytes caps a My-nodes entry's name hint.
	MaxNameHintBytes = 64
	// HardMaxMyNodes bounds maxMyNodes and any one command's list.
	HardMaxMyNodes = 1000
	// UnknownBudget is the name budget when the companion's last advert is
	// unknown: the worst case, with a position (#1018 research §2.1).
	UnknownBudget = antennaclaim.NameBudgetWithLocation
)

// NewID returns IDLen random hex characters.
func NewID() (string, error) {
	var b [IDLen / 2]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// NewRedeemSecret returns a fresh redeem secret and its hash.
func NewRedeemSecret() (secret, hash string, err error) {
	var b [RedeemSecretLen / 2]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", "", err
	}
	secret = hex.EncodeToString(b[:])
	return secret, HashRedeemSecret(secret), nil
}

// HashRedeemSecret is the stored form of a redeem secret: hex SHA-256.
func HashRedeemSecret(secret string) string {
	h := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(h[:])
}

// ValidAccountID accepts IDLen lowercase hex characters.
func ValidAccountID(s string) bool { return len(s) == IDLen && isLowerHex(s) }

// ValidRedeemSecret accepts RedeemSecretLen lowercase hex characters.
func ValidRedeemSecret(s string) bool { return len(s) == RedeemSecretLen && isLowerHex(s) }

func validHash(s string) bool { return len(s) == 64 && isLowerHex(s) }

func isLowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// ValidDisplayName accepts 1–MaxDisplayNameRunes printable characters with no
// leading or trailing space.
func ValidDisplayName(s string) bool {
	if s == "" || !utf8.ValidString(s) || strings.TrimSpace(s) != s || utf8.RuneCountInString(s) > MaxDisplayNameRunes {
		return false
	}
	for _, r := range s {
		if !unicode.IsPrint(r) {
			return false
		}
	}
	return true
}

// ValidNameHint accepts an empty hint or up to MaxNameHintBytes of valid
// UTF-8 without control characters.
func ValidNameHint(s string) bool {
	if len(s) > MaxNameHintBytes || !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// MyNode is one entry of the synced list, the same shape the browser's
// meshcore-my-nodes entries have. AddedAt is Unix ms.
type MyNode struct {
	PubKey  string `json:"pubkey"`
	Name    string `json:"name,omitempty"`
	AddedAt int64  `json:"addedAt,omitempty"`
}

// Command is one queued request. OpLogin carries PubKey, Code and
// RedeemHash, and no account. OpRedeem carries the proof's request id as
// ProofID. An administrator op (IsAdminOp) carries no account. Every other
// op carries AccountID and Gen, the session generation of the token that
// asked for it: the ingestor refuses a command whose Gen is no longer the
// account's, so nothing queued before a sign-out-everywhere or a delete
// applies after it. Each op accepts only its own fields (opFields).
type Command struct {
	RequestID   string   `json:"requestId"`
	Op          string   `json:"op"`
	AccountID   string   `json:"accountId,omitempty"`
	Gen         int64    `json:"gen,omitempty"`
	PubKey      string   `json:"pubkey,omitempty"`
	Code        string   `json:"code,omitempty"`
	RedeemHash  string   `json:"redeemHash,omitempty"`
	ProofID     string   `json:"proofId,omitempty"`
	Nodes       []MyNode `json:"nodes,omitempty"`
	DisplayName *string  `json:"displayName,omitempty"`
	// ShowNamePublic (#1186, OpProfileSet): the account-wide opt-in to show
	// the display name on the public owner list; nil keeps it as it is.
	ShowNamePublic *bool `json:"showNamePublic,omitempty"`
	// M2a node links.
	PubKeys     []string `json:"pubkeys,omitempty"`     // OpLink
	LinkID      string   `json:"linkId,omitempty"`      // OpObject, OpAdminLinkRemove
	ObjectionID string   `json:"objectionId,omitempty"` // OpObjectionWithdraw, OpAdminObjectionDecide
	NoticeID    string   `json:"noticeId,omitempty"`    // OpNoticesRead
	Reason      string   `json:"reason,omitempty"`      // OpObject
	Note        *string  `json:"note,omitempty"`        // OpObject, administrator only
	ShowPublic  *bool    `json:"showPublic,omitempty"`  // OpLinkVisibility
	Consent     int      `json:"consent,omitempty"`     // OpLinkVisibility: the label ShowPublic was given under (ConsentNodeCount, ConsentOwnerList)
	Decision    string   `json:"decision,omitempty"`    // OpAdminObjectionDecide
	// M2b admin-login link: what the node's login answer reported.
	Perms   *int `json:"perms,omitempty"`   // OpLinkAdminLogin: the ACL permissions byte (admin role)
	FwLevel *int `json:"fwLevel,omitempty"` // OpLinkAdminLogin: FIRMWARE_VER_LEVEL, when reported
	// M2d station data through a link.
	Station *antennaclaim.Edit `json:"station,omitempty"` // OpStationSet
	// #1129 add a companion by its signature.
	Challenge string `json:"challenge,omitempty"` // OpIdentityAddSigned: the signed message
	Signature string `json:"signature,omitempty"` // OpIdentityAddSigned: hex ed25519
	// #1129 several companions per account.
	IdentityID string  `json:"identityId,omitempty"` // OpIdentityRemove, OpIdentityLabel
	Label      *string `json:"label,omitempty"`      // OpIdentityLabel: "" clears it
	// #1170 passkeys.
	Passkey      *Passkey `json:"passkey,omitempty"`      // OpPasskeyAdd
	CredentialID string   `json:"credentialId,omitempty"` // OpPasskeyRemove, OpPasskeyUsed
	SignCount    *int64   `json:"signCount,omitempty"`    // OpPasskeyUsed
	// Gateway phase 2 admin keys.
	AdminKey   string `json:"adminKey,omitempty"`   // OpAdminKeyReport: the phase 2 key, 64 lowercase hex
	KeyStatus  string `json:"keyStatus,omitempty"`  // OpAdminKeyReport
	AccessList string `json:"accessList,omitempty"` // OpAccessListReport: the entries in wire form, hex
	// #342 M2: the "Keep my favorites on my account" switch (OpSyncSet).
	SyncFavorites *bool `json:"syncFavorites,omitempty"`
	// #1340 successions: OpSuccessionAdd says OldPubKey was replaced by
	// PubKey; OpSuccessionRemove names the record by SuccessionID, never
	// by a key.
	OldPubKey    string `json:"oldPubkey,omitempty"`
	SuccessionID string `json:"successionId,omitempty"`
	CreatedAt    int64  `json:"createdAt"`
}

// ErrInvalidCommand is a command that breaks the shared rules.
var ErrInvalidCommand = errors.New("invalid account command")

// cmdField is one optional field of a Command, for opFields.
type cmdField uint32

const (
	fPubKey cmdField = 1 << iota
	fCode
	fRedeemHash
	fProofID
	fNodes
	fDisplayName
	fPubKeys
	fLinkID
	fObjectionID
	fNoticeID
	fReason
	fNote
	fShowPublic
	fDecision
	fChallenge
	fSignature
	fPerms
	fFwLevel
	fStation
	fConsent
	fIdentityID
	fLabel
	fPasskey
	fCredentialID
	fSignCount
	fShowNamePublic
	fAdminKey
	fKeyStatus
	fAccessList
	fSyncFavorites
	fOldPubKey
	fSuccessionID
)

func (c Command) fields() cmdField {
	var f cmdField
	set := func(on bool, b cmdField) {
		if on {
			f |= b
		}
	}
	set(c.PubKey != "", fPubKey)
	set(c.Code != "", fCode)
	set(c.RedeemHash != "", fRedeemHash)
	set(c.ProofID != "", fProofID)
	set(len(c.Nodes) > 0, fNodes)
	set(c.DisplayName != nil, fDisplayName)
	set(len(c.PubKeys) > 0, fPubKeys)
	set(c.LinkID != "", fLinkID)
	set(c.ObjectionID != "", fObjectionID)
	set(c.NoticeID != "", fNoticeID)
	set(c.Reason != "", fReason)
	set(c.Note != nil, fNote)
	set(c.ShowPublic != nil, fShowPublic)
	set(c.Decision != "", fDecision)
	set(c.Challenge != "", fChallenge)
	set(c.Signature != "", fSignature)
	set(c.Perms != nil, fPerms)
	set(c.FwLevel != nil, fFwLevel)
	set(c.Station != nil, fStation)
	set(c.Consent != 0, fConsent)
	set(c.IdentityID != "", fIdentityID)
	set(c.Label != nil, fLabel)
	set(c.Passkey != nil, fPasskey)
	set(c.CredentialID != "", fCredentialID)
	set(c.SignCount != nil, fSignCount)
	set(c.ShowNamePublic != nil, fShowNamePublic)
	set(c.AdminKey != "", fAdminKey)
	set(c.KeyStatus != "", fKeyStatus)
	set(c.AccessList != "", fAccessList)
	set(c.SyncFavorites != nil, fSyncFavorites)
	set(c.OldPubKey != "", fOldPubKey)
	set(c.SuccessionID != "", fSuccessionID)
	return f
}

// opFields is the fields each op may carry; any other set field refuses
// the command.
var opFields = map[string]cmdField{
	OpLogin:                fPubKey | fCode | fRedeemHash,
	OpMyNodesSet:           fNodes,
	OpMyNodeAdd:            fNodes,
	OpMyNodeRemove:         fPubKey,
	OpProfileSet:           fDisplayName | fShowNamePublic,
	OpSignOutAll:           0,
	OpDelete:               0,
	OpRedeem:               fProofID,
	OpLink:                 fCode | fPubKeys,
	OpLinkAdminLogin:       fPubKey | fPerms | fFwLevel,
	OpLeave:                fPubKey,
	OpLinkVisibility:       fPubKey | fShowPublic | fConsent,
	OpNoticesRead:          fNoticeID,
	OpObject:               fLinkID | fReason | fNote,
	OpObjectionWithdraw:    fObjectionID,
	OpAdminLinkRemove:      fLinkID,
	OpAdminObjectionDecide: fObjectionID | fDecision,
	OpStationSet:           fPubKey | fStation,
	OpIdentityAdd:          fPubKey | fCode,
	OpIdentityAddSigned:    fPubKey | fChallenge | fSignature,
	OpIdentityRemove:       fIdentityID,
	OpIdentityLabel:        fIdentityID | fLabel,
	OpPasskeyAdd:           fPasskey,
	OpPasskeyRemove:        fCredentialID,
	OpPasskeyUsed:          fCredentialID | fSignCount,
	OpSignInTouch:          fIdentityID,
	OpAdminKeyReport:       fPubKey | fAdminKey | fKeyStatus,
	OpAccessListReport:     fPubKey | fAccessList,
	OpFavoriteAdd:          fPubKey,
	OpFavoriteRemove:       fPubKey,
	OpFavoritesAdd:         fPubKeys,
	OpSyncSet:              fSyncFavorites,
	OpSuccessionAdd:        fPubKey | fOldPubKey,
	OpSuccessionRemove:     fSuccessionID,
}

// Validate checks c against the shared rules. The ingestor runs it again on
// every file it reads: it never trusts the queue.
func (c Command) Validate() error {
	allowed, known := opFields[c.Op]
	if !known || !validRequestID(c.RequestID) || c.fields()&^allowed != 0 {
		return ErrInvalidCommand
	}
	switch {
	case c.Op == OpLogin || IsAdminOp(c.Op):
		if c.AccountID != "" || c.Gen != 0 {
			return ErrInvalidCommand
		}
	case !ValidAccountID(c.AccountID) || c.Gen < 1:
		return ErrInvalidCommand
	}
	ok := true
	switch c.Op {
	case OpLogin:
		ok = antennaclaim.ValidPubKey(c.PubKey) && antennaclaim.ValidCode(c.Code) && validHash(c.RedeemHash)
	case OpMyNodesSet:
		ok = validNodes(c.Nodes) == nil
	case OpMyNodeAdd:
		ok = len(c.Nodes) == 1 && validNodes(c.Nodes) == nil
	case OpMyNodeRemove, OpLeave, OpFavoriteAdd, OpFavoriteRemove:
		ok = antennaclaim.ValidPubKey(c.PubKey)
	case OpFavoritesAdd:
		ok = validFavoriteKeys(c.PubKeys)
	case OpSyncSet:
		ok = c.SyncFavorites != nil
	case OpSuccessionAdd:
		ok = validSuccessionAdd(c)
	case OpSuccessionRemove:
		ok = ValidAccountID(c.SuccessionID)
	case OpProfileSet:
		// #1186: opting in to show the name needs a name.
		ok = c.DisplayName != nil && (*c.DisplayName == "" || ValidDisplayName(*c.DisplayName)) &&
			!(c.ShowNamePublic != nil && *c.ShowNamePublic && *c.DisplayName == "")
	case OpRedeem:
		ok = validRequestID(c.ProofID)
	case OpLink:
		ok = antennaclaim.ValidCode(c.Code) && validLinkKeys(c.PubKeys)
	case OpLinkAdminLogin:
		ok = antennaclaim.ValidPubKey(c.PubKey) && c.Perms != nil && AdminPerms(*c.Perms) && validByte(c.FwLevel)
	case OpLinkVisibility:
		ok = antennaclaim.ValidPubKey(c.PubKey) && c.ShowPublic != nil && ValidConsent(*c.ShowPublic, c.Consent)
	case OpStationSet:
		ok = antennaclaim.ValidPubKey(c.PubKey) && validStationEdit(c.Station)
	case OpIdentityAdd:
		ok = antennaclaim.ValidPubKey(c.PubKey) && antennaclaim.ValidCode(c.Code)
	case OpIdentityAddSigned:
		// The ingestor runs this again: it never stores a signature it
		// did not check itself.
		ok = VerifyAddIdentityChallenge(c.PubKey, c.Challenge, c.Signature)
	case OpIdentityRemove:
		ok = ValidIdentityID(c.IdentityID)
	case OpIdentityLabel:
		ok = ValidIdentityID(c.IdentityID) && c.Label != nil && (*c.Label == "" || ValidLabel(*c.Label))
	case OpPasskeyAdd:
		ok = c.Passkey.Valid()
	case OpPasskeyRemove:
		ok = ValidCredentialID(c.CredentialID)
	case OpPasskeyUsed:
		ok = ValidCredentialID(c.CredentialID) && c.SignCount != nil && validSignCount(*c.SignCount)
	case OpSignInTouch:
		ok = c.IdentityID == "" || ValidIdentityID(c.IdentityID)
	case OpAdminKeyReport:
		ok = antennaclaim.ValidPubKey(c.PubKey) && antennaclaim.ValidPubKey(c.AdminKey) && ValidKeyStatus(c.KeyStatus)
	case OpAccessListReport:
		ok = antennaclaim.ValidPubKey(c.PubKey) && ValidAccessList(c.AccessList)
	case OpNoticesRead:
		ok = ValidAccountID(c.NoticeID)
	case OpObject:
		ok = ValidAccountID(c.LinkID) && ValidObjectionReason(c.Reason) && (c.Note == nil || ValidObjectionNote(*c.Note))
	case OpObjectionWithdraw:
		ok = ValidAccountID(c.ObjectionID)
	case OpAdminLinkRemove:
		ok = ValidAccountID(c.LinkID)
	case OpAdminObjectionDecide:
		ok = ValidAccountID(c.ObjectionID) && (c.Decision == ObjectionUpheld || c.Decision == ObjectionDismissed)
	}
	if !ok {
		return ErrInvalidCommand
	}
	return nil
}

// validNodes checks a list: at most HardMaxMyNodes valid, distinct keys
// with valid name hints.
func validNodes(nodes []MyNode) error {
	if len(nodes) > HardMaxMyNodes {
		return ErrInvalidCommand
	}
	seen := make(map[string]bool, len(nodes))
	for _, n := range nodes {
		if !antennaclaim.ValidPubKey(n.PubKey) || seen[n.PubKey] || !ValidNameHint(n.Name) || n.AddedAt < 0 {
			return ErrInvalidCommand
		}
		seen[n.PubKey] = true
	}
	return nil
}

// validRequestID mirrors channelregistry.ValidID (16–64 lowercase hex).
func validRequestID(id string) bool { return len(id) >= 16 && len(id) <= 64 && isLowerHex(id) }

// Result is what the ingestor writes back for a command.
type Result struct {
	RequestID   string `json:"requestId"`
	Status      string `json:"status"`
	Error       string `json:"error,omitempty"`
	CompletedAt int64  `json:"completedAt"`
	// FavoritesOff is set on a done OpSyncSet that turned favorites off
	// (#342 M2): what it deleted, for the browser that turned it off.
	FavoritesOff *FavoritesOff `json:"favoritesOff,omitempty"`
}

// Defaults. Every limit is bounded.
const (
	DefaultSessionDays = 30
	// HardSessionMaxDays is the hard cap of owner decision 3: no session
	// lasts longer than 90 days after the proof that signed in, whatever
	// the config says. sessionDays and sessionMaxDays are clamped to it.
	HardSessionMaxDays          = 90
	DefaultSessionMaxDays       = HardSessionMaxDays
	DefaultLoginCodeMinutes     = 15
	MaxLoginCodeMinutes         = 60
	DefaultRedeemMinutes        = 10
	DefaultMaxMyNodes           = 200
	DefaultLoginsPerHour        = 120
	DefaultLoginsPerMinutePerIP = 2
	DefaultWritesPerHour        = 600
	DefaultWritesPerHourPerAcct = 120
	DefaultMaxPendingLogins     = 512
	DefaultMaxPendingPerKey     = 8
	DefaultMaxQueuedRequests    = 256
	DefaultInactiveMonths       = 24
	MaxInactiveMonths           = 120
	// RenewAfter is how old a token must be before a request re-issues it
	// (the sliding 30 days, owner decision 3).
	RenewAfter = 24 * time.Hour
	// ProofRetention keeps a finished login row this long after its code
	// ran out, so a late status poll still answers.
	ProofRetention    = 24 * time.Hour
	maxResultFactor   = 4
	resultTTL         = 24 * time.Hour
	daysPerMonthApprx = 31 // never earlier than the calendar months
)

// Config is the "accounts" block in config.json, read by the server and the
// ingestor. Zero, negative or out-of-bound values fall back to the defaults.
type Config struct {
	// Enabled opens sign-in. It only takes effect with a strong admin apiKey
	// and a database; off by default. Read from the exact key
	// accounts.enabled only (ApplyGates).
	Enabled              *bool `json:"enabled,omitempty"`
	SessionDays          int   `json:"sessionDays,omitempty"`
	SessionMaxDays       int   `json:"sessionMaxDays,omitempty"`
	LoginCodeMinutes     int   `json:"loginCodeMinutes,omitempty"`
	MaxMyNodes           int   `json:"maxMyNodes,omitempty"`
	LoginsPerHour        int   `json:"loginsPerHour,omitempty"`
	LoginsPerMinutePerIP int   `json:"loginsPerMinutePerIP,omitempty"`
	WritesPerHour        int   `json:"writesPerHour,omitempty"`
	WritesPerHourPerAcct int   `json:"writesPerHourPerAccount,omitempty"`
	MaxPendingLogins     int   `json:"maxPendingLogins,omitempty"`
	MaxPendingPerKey     int   `json:"maxPendingPerKey,omitempty"`
	MaxQueuedRequests    int   `json:"maxQueuedRequests,omitempty"`
	InactiveMonths       int   `json:"inactiveMonths,omitempty"`
	// Node links (#1018 M2a).
	MaxOwnersPerNode        int `json:"maxOwnersPerNode,omitempty"`
	ObjectionDays           int `json:"objectionDays,omitempty"`
	MaxNodesPerCode         int `json:"maxNodesPerCode,omitempty"`
	MaxLinkedNodes          int `json:"maxLinkedNodes,omitempty"`
	LinkCodesPerHourPerAcct int `json:"linkCodesPerHourPerAccount,omitempty"`
	NewOwnersPerNodePerDay  int `json:"newOwnersPerNodePerDay,omitempty"`
	// Station data through links (#1018 M2d): a new co-owner's probation;
	// unset is DefaultProbationHours (0, off); a positive value turns it on.
	ProbationHours *int `json:"probationHours,omitempty"`
	// Companions per account (#1129).
	MaxIdentities int `json:"maxIdentities,omitempty"`
	// Favorites on one account (#342 M2).
	MaxFavorites int `json:"maxFavorites,omitempty"`
	// Successions on one account (#1340): "my new node replaces my old one".
	MaxSuccessions int `json:"maxSuccessions,omitempty"`
	// CompanionSignIn (#1170 M2): signing in with the companion's signature
	// over Bluetooth/USB. Off by default; read from the exact key
	// accounts.companionSignIn.enabled only (ApplyGates).
	CompanionSignIn *CompanionSignInConfig `json:"companionSignIn,omitempty"`
	// Passkeys (#1170 M1).
	Passkeys *PasskeysConfig `json:"passkeys,omitempty"`
	// OneClickVerified (#1154): the verified one-click link over
	// Bluetooth/USB. Off by default; Enabled is read from the exact key
	// accounts.oneClickVerified.enabled only (ApplyGates).
	OneClickVerified *OneClickVerifiedConfig `json:"oneClickVerified,omitempty"`
}

// OneClickVerifiedConfig is accounts.oneClickVerified.
type OneClickVerifiedConfig struct {
	Enabled bool `json:"enabled"`
	// WaitSeconds is how long the page waits for MeshView to hear the
	// advert carrying the code before it restores the node's name.
	// OneClickVerifiedWaitSeconds resolves it.
	WaitSeconds int `json:"waitSeconds,omitempty"`
}

// Bounds of accounts.oneClickVerified.waitSeconds.
const (
	DefaultOneClickWaitSeconds = 180
	MinOneClickWaitSeconds     = 60
	MaxOneClickWaitSeconds     = 900
)

// OneClickVerifiedOn reports whether the verified one-click link is on.
// It still needs accounts themselves to be on. Safe on nil.
func (c *Config) OneClickVerifiedOn() bool {
	return c != nil && c.OneClickVerified != nil && c.OneClickVerified.Enabled
}

// OneClickVerifiedWaitSeconds is the resolved wait: a value outside
// MinOneClickWaitSeconds–MaxOneClickWaitSeconds, or unset, is
// DefaultOneClickWaitSeconds (the section's rule: out of range is the
// default). Safe on nil.
func (c *Config) OneClickVerifiedWaitSeconds() int {
	if c == nil || c.OneClickVerified == nil {
		return DefaultOneClickWaitSeconds
	}
	v := c.OneClickVerified.WaitSeconds
	if v < MinOneClickWaitSeconds || v > MaxOneClickWaitSeconds {
		return DefaultOneClickWaitSeconds
	}
	return v
}

// CompanionSignInConfig is accounts.companionSignIn.
type CompanionSignInConfig struct {
	Enabled bool `json:"enabled"`
}

// CompanionSignInOn reports whether the companion signature sign-in is on.
// It still needs accounts themselves to be on. Safe on nil.
func (c *Config) CompanionSignInOn() bool {
	return c != nil && c.CompanionSignIn != nil && c.CompanionSignIn.Enabled
}

// Requested reports whether the operator switched accounts on. Callers must
// additionally require a strong admin API key.
func (c *Config) Requested() bool { return c != nil && c.Enabled != nil && *c.Enabled }

// ApplyGates sets the switch from on (configkey.Doc.On), so `Enabled` or
// `ENABLED` never opens sign-in (#884). Safe on nil.
func (c *Config) ApplyGates(on func(path ...string) bool) {
	if c == nil {
		return
	}
	enabled := on("accounts", "enabled")
	c.Enabled = &enabled
	c.CompanionSignIn = &CompanionSignInConfig{Enabled: on("accounts", "companionSignIn", "enabled")}
	passkeys := on("accounts", "passkeys", "enabled")
	c.Passkeys = &PasskeysConfig{Enabled: &passkeys}
	oneClick := OneClickVerifiedConfig{Enabled: on("accounts", "oneClickVerified", "enabled")}
	if c.OneClickVerified != nil {
		oneClick.WaitSeconds = c.OneClickVerified.WaitSeconds
	}
	c.OneClickVerified = &oneClick
}

// Limits are the resolved limits.
type Limits struct {
	SessionTTL           time.Duration // one token's lifetime
	SessionMax           time.Duration // the hard cap after the sign-in proof
	LoginTTL             time.Duration // one sign-in code's lifetime
	RedeemWindow         time.Duration // how long after the proof the browser may redeem
	MaxMyNodes           int
	LoginsPerHour        int
	LoginsPerMinutePerIP int
	WritesPerHour        int // all accounts together; never charged for a revocation
	WritesPerHourPerAcct int // one account; never charged for a revocation
	MaxPendingLogins     int
	MaxPendingPerKey     int
	MaxQueuedRequests    int
	MaxResults           int
	ResultTTL            time.Duration
	InactiveAfter        time.Duration
	// Node links (#1018 M2a).
	MaxOwnersPerNode        int           // active links per node, both tiers
	ObjectionWindow         time.Duration // how long after a new link its co-owners may object
	MaxNodesPerCode         int           // nodes one link code covers
	MaxLinkedNodes          int           // one account's active links plus pending link codes
	LinkCodesPerHourPerAcct int           // link codes one account may ask for per hour
	NewOwnersPerNodePerDay  int           // owners a node may gain in 24 h
	LinkTTL                 time.Duration // a link code's lifetime
	MaxPendingLinksPerAcct  int           // one account's unproven link codes: one full code
	MaxPendingLinksPerNode  int           // one node's unproven link codes, all accounts
	MaxPendingLinks         int           // unproven link codes in all
	// Station data through links (#1018 M2d).
	Probation time.Duration // a new co-owner's edits go to review this long; 0 is off
	// Companions per account (#1129).
	MaxIdentities int
	// Favorites on one account (#342 M2).
	MaxFavorites int
	// Successions on one account (#1340).
	MaxSuccessions int
	// Gateway phase 2 admin keys kept per account and node. Not
	// an accounts setting: the ingestor sets it from gateway.adminKeysMax.
	AdminKeysMax int
}

// Limits resolves the configured limits. Safe on a nil *Config.
func (c *Config) Limits() Limits {
	var in Config
	if c != nil {
		in = *c
	}
	maxDays := clamped(in.SessionMaxDays, HardSessionMaxDays, DefaultSessionMaxDays)
	days := min(clamped(in.SessionDays, HardSessionMaxDays, DefaultSessionDays), maxDays)
	l := Limits{
		SessionTTL:           time.Duration(days) * 24 * time.Hour,
		SessionMax:           time.Duration(maxDays) * 24 * time.Hour,
		LoginTTL:             time.Duration(bounded(in.LoginCodeMinutes, MaxLoginCodeMinutes, DefaultLoginCodeMinutes)) * time.Minute,
		RedeemWindow:         DefaultRedeemMinutes * time.Minute,
		MaxMyNodes:           bounded(in.MaxMyNodes, HardMaxMyNodes, DefaultMaxMyNodes),
		LoginsPerHour:        bounded(in.LoginsPerHour, 100000, DefaultLoginsPerHour),
		LoginsPerMinutePerIP: bounded(in.LoginsPerMinutePerIP, 1000, DefaultLoginsPerMinutePerIP),
		WritesPerHour:        bounded(in.WritesPerHour, 100000, DefaultWritesPerHour),
		WritesPerHourPerAcct: bounded(in.WritesPerHourPerAcct, 100000, DefaultWritesPerHourPerAcct),
		MaxPendingLogins:     bounded(in.MaxPendingLogins, 100000, DefaultMaxPendingLogins),
		MaxPendingPerKey:     bounded(in.MaxPendingPerKey, 100, DefaultMaxPendingPerKey),
		MaxQueuedRequests:    bounded(in.MaxQueuedRequests, 100000, DefaultMaxQueuedRequests),
		ResultTTL:            resultTTL,
		InactiveAfter:        time.Duration(bounded(in.InactiveMonths, MaxInactiveMonths, DefaultInactiveMonths)) * daysPerMonthApprx * 24 * time.Hour,
	}
	l.MaxResults = l.MaxQueuedRequests * maxResultFactor
	l.MaxOwnersPerNode = bounded(in.MaxOwnersPerNode, HardMaxOwnersPerNode, DefaultMaxOwnersPerNode)
	l.ObjectionWindow = time.Duration(bounded(in.ObjectionDays, MaxObjectionDays, DefaultObjectionDays)) * 24 * time.Hour
	l.MaxNodesPerCode = bounded(in.MaxNodesPerCode, HardMaxNodesPerCode, DefaultMaxNodesPerCode)
	l.MaxLinkedNodes = bounded(in.MaxLinkedNodes, HardMaxLinkedNodes, DefaultMaxLinkedNodes)
	l.LinkCodesPerHourPerAcct = bounded(in.LinkCodesPerHourPerAcct, 10000, DefaultLinkCodesPerHourPerAcct)
	l.NewOwnersPerNodePerDay = bounded(in.NewOwnersPerNodePerDay, HardMaxOwnersPerNode, DefaultNewOwnersPerNodePerDay)
	l.LinkTTL = LinkCodeHours * time.Hour
	l.MaxPendingLinksPerAcct = l.MaxNodesPerCode
	l.MaxPendingLinksPerNode = MaxPendingLinksPerNode
	l.MaxPendingLinks = MaxPendingLinks
	l.Probation = probationLimit(in.ProbationHours)
	l.MaxIdentities = bounded(in.MaxIdentities, HardMaxIdentities, DefaultMaxIdentities)
	l.MaxFavorites = bounded(in.MaxFavorites, HardMaxFavorites, DefaultMaxFavorites)
	l.MaxSuccessions = bounded(in.MaxSuccessions, HardMaxSuccessions, DefaultMaxSuccessions)
	return l
}

// clamped is def when v <= 0, hi when v > hi, else v: for a hard cap,
// where asking for more must still get the most that is allowed.
func clamped(v, hi, def int) int {
	if v <= 0 {
		return def
	}
	return min(v, hi)
}

// bounded is v when 0 < v <= hi, else def.
func bounded(v, hi, def int) int {
	if v <= 0 || v > hi {
		return def
	}
	return v
}
