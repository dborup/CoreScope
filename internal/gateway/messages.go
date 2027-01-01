package gateway

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"path/filepath"
	"strings"
	"time"
)

// ContractVersion is the downlink contract version CoreScope speaks (§15).
const ContractVersion = 1

// QueueDirName is the request queue's directory under the SQLite data dir.
const QueueDirName = "gateway-requests"

// QueueDir is the request queue's directory for the database at dbPath.
func QueueDir(dbPath string) string { return filepath.Join(filepath.Dir(dbPath), QueueDirName) }

// Topic parts (§2).
const (
	DownlinkTopicPrefix = "meshcore/downlink/"
	ResultSuffix        = "txresult"
)

// Observer downlink states (§6).
const (
	StateOn        = "on"
	StateOff       = "off"
	StateRefused   = "refused"
	StateNoUploads = "no_uploads"
)

// Statuses in the audit log and on the WebSocket. The first three are
// CoreScope's own; the rest are the observer's (§6).
const (
	StatusPublished     = "published"      // handed to the broker
	StatusPublishFailed = "publish_failed" // the broker did not take it; reason publish_timeout: no PUBACK in time, delivery unknown
	StatusRefused       = "refused"        // the ingestor refused the request
	StatusSent          = "sent"
	StatusDropped       = "dropped"
	StatusFailed        = "failed"
	StatusUnknown       = "unknown"
)

// IsObserverStatus reports whether s is a status an observer may report:
// a packet command's, or StatusStarted, a Scout's answer to an update
// message.
func IsObserverStatus(s string) bool {
	switch s {
	case StatusSent, StatusDropped, StatusFailed, StatusUnknown, StatusStarted:
		return true
	}
	return false
}

// MaxResultMs bounds the airtime and budget numbers taken from a result: an
// hour, the budget's own window.
const MaxResultMs = 3_600_000

// Sanitize makes a result safe to store and broadcast: a reason that is not
// a short lowercase token (the contract's reasons are) is dropped, and the
// numbers are clamped to 0..MaxResultMs. The observer is trusted for its
// own result, not for what lands in browsers.
func (r *Result) Sanitize() {
	if !validReason(r.Reason) {
		r.Reason = ""
	}
	r.AirtimeMs = clampMs(r.AirtimeMs)
	r.LeftMs = clampMs(r.LeftMs)
}

func validReason(s string) bool {
	if len(s) == 0 || len(s) > 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_') {
			return false
		}
	}
	return true
}

func clampMs(v int64) int64 {
	if v < 0 {
		return 0
	}
	if v > MaxResultMs {
		return MaxResultMs
	}
	return v
}

// Command is the message CoreScope publishes to an observer (§3).
type Command struct {
	V   int    `json:"v"`
	ID  string `json:"id"`
	TX  string `json:"tx"`
	Exp int64  `json:"exp"`
}

// Result is the message an observer publishes per command (§6). ID is empty
// when the observer could not read the command's id.
type Result struct {
	V         int    `json:"v"`
	OriginID  string `json:"origin_id"`
	ID        string `json:"id,omitempty"`
	Status    string `json:"status"`
	Reason    string `json:"reason,omitempty"`
	AirtimeMs int64  `json:"airtime_ms"`
	LeftMs    int64  `json:"left_ms"`
	At        int64  `json:"at"`
}

// DownlinkStatus is the downlink object in an observer's status (§6).
type DownlinkStatus struct {
	V        int    `json:"v"`
	State    string `json:"state"`
	BudgetMs int64  `json:"budget_ms"`
	LeftMs   int64  `json:"left_ms"`
	// CLI (phase 2): the slot's filter also passes TXT_MSG, so a CLI reply
	// can come up. Left out means false.
	CLI bool `json:"cli"`
	// Update (Scout, on MeshView's connection only): the observer would act
	// on an update message now. The object may then come with state "off",
	// sent only for this. Left out means false.
	Update bool `json:"update"`
}

// Valid reports whether the object has the contract's shape: a known
// version and a known state. Anything else is ignored, not stored.
func (d *DownlinkStatus) Valid() bool {
	if d == nil || d.V < 1 || d.BudgetMs < 0 || d.LeftMs < 0 {
		return false
	}
	switch d.State {
	case StateOn, StateOff, StateRefused, StateNoUploads:
		return true
	}
	return false
}

// Request is the queue file the read-only server writes for the ingestor.
// The ingestor never trusts it: it validates it and checks the packet again.
type Request struct {
	RequestID string `json:"requestId"` // also the command id
	CreatedAt int64  `json:"createdAt"` // Unix ms
	AccountID string `json:"accountId"`
	Observer  string `json:"observer"` // 64 uppercase hex
	Target    string `json:"target"`   // 64 lowercase hex
	Source    string `json:"source"`   // the mqttSources name to publish through
	TX        string `json:"tx"`       // lowercase hex
	// Via names the listener the request came through: ViaConsole for the
	// admin console's, "" for the main app's. Only the console's may carry
	// CLI (§9), and the audit log records it.
	Via string `json:"via,omitempty"`
	// SiteAdmin marks a command that goes to a repeater, or through an
	// observer, the account has no verified link to, sent as a site admin
	// (gateway.siteAdminAccounts): never CLI and never through the console.
	// The ingestor checks the account against its own list again, and the
	// audit log records the mark.
	SiteAdmin bool `json:"siteAdmin,omitempty"`
}

// ViaConsole marks a request that came through the admin console's
// listener (§10, D2c).
const ViaConsole = "console"

// Refusal reasons for CLI in phase 2 (§9), the same from the server and the
// ingestor.
const (
	// ReasonCliConsoleOnly: TXT_MSG that did not come through the console.
	ReasonCliConsoleOnly = "cli_console_only"
	// ReasonObserverNotOwned: a command through an observer whose node the
	// account has no active verified link to.
	ReasonObserverNotOwned = "observer_not_owned"
	// ReasonObserverNoCli: TXT_MSG through an observer whose status lacks
	// cli: true, so its slot would drop the reply.
	ReasonObserverNoCli = "observer_no_cli"
)

// TelemetryQueueDirName is the directory, next to the database, of the
// background telemetry opt-ins the server hands the ingestor.
const TelemetryQueueDirName = "gateway-telemetry-requests"

// TelemetryQueueDir is TelemetryQueueDirName next to the database at dbPath.
func TelemetryQueueDir(dbPath string) string {
	return filepath.Join(filepath.Dir(dbPath), TelemetryQueueDirName)
}

// TelemetryRequestTTL is how old a queued opt-in may be when the ingestor
// picks it up. Longer than RequestTTL: nothing goes on the air because of
// it, and the runner reads its queue once a second, not four times.
const TelemetryRequestTTL = time.Minute

// TelemetryRequest turns background telemetry on (through Observer) or off
// for one repeater; the ingestor checks the owner's link again. Hop, when
// on, is the repeater in between: the first 2 bytes of its
// key, 4 lowercase hex; "" for none. With Hide set it is instead the admin's
// change to whether the repeater's graphs are public: no account, no
// observer, no hop.
type TelemetryRequest struct {
	RequestID string `json:"requestId"`
	CreatedAt int64  `json:"createdAt"` // Unix ms
	AccountID string `json:"accountId,omitempty"`
	Target    string `json:"target"`             // 64 lowercase hex
	Observer  string `json:"observer,omitempty"` // 64 uppercase hex, when On
	On        bool   `json:"on"`
	// Hop is the route's repeaters in between, when On: their 4-hex
	// prefixes run together in order from the observer (SplitHops), ""
	// for none.
	Hop  string `json:"hop,omitempty"`
	Hide *bool  `json:"hide,omitempty"`
	// Own marks the owner's own route, with On: the ingestor
	// keeps it apart, so it stays after an automatic switch.
	Own bool `json:"own,omitempty"`
	// AutoSwitch is the owner's choice: switch the route by itself when
	// this one stops answering. With On it comes with the
	// route (nil reads as off); without On, and without Observer or Hide,
	// it is the choice alone, for a repeater already collected: its route
	// and counts stay as they are.
	AutoSwitch *bool `json:"autoSwitch,omitempty"`
	// Auto marks a switch of route the server's job made, not
	// the owner's choice: Observer and Hop are the route switched to.
	Auto *TelemetrySwitch `json:"auto,omitempty"`
	// Grant makes the request a verified owner of the Scout Observer
	// deciding on telemetry for the repeater Target through it
	// (GrantApprove, GrantDecline or GrantStop; scout_grants.go), on
	// AccountID's behalf: no On, Hop, Hide, Own, AutoSwitch or Auto.
	Grant string `json:"grant,omitempty"`
	// Setting makes the request a verified owner of the Scout Observer
	// setting its value for others' share of its hourly budget, on
	// AccountID's behalf: no Target, On, Hop, Hide, Own, AutoSwitch, Auto
	// or Grant.
	Setting *ScoutSetting `json:"setting,omitempty"`
}

// ScoutSetting is a Scout owner's value for others' share:
// SharedPerHour from 0 to MaxTelemetrySharedPerHour, or nil for the
// default (gateway.telemetry.sharedPerHour). The hourly limit in force
// bounds it further; the server and the ingestor check that.
type ScoutSetting struct {
	SharedPerHour *int `json:"sharedPerHour"`
}

// TelemetrySwitch is an automatic switch's route switched from, as the
// row had it when the server's job read it. The ingestor takes the switch
// only while that is still the row's route.
type TelemetrySwitch struct {
	FromObserver string `json:"fromObserver"`      // 64 uppercase hex
	FromHop      string `json:"fromHop,omitempty"` // as Hop, "" for none
}

// valid reports whether s is an automatic switch r may carry: with On, not
// with the owner's AutoSwitch, from a well-formed route other than r's.
func (s TelemetrySwitch) valid(r TelemetryRequest) bool {
	return r.On && r.AutoSwitch == nil &&
		isHex(s.FromObserver, 64) && s.FromObserver == strings.ToUpper(s.FromObserver) &&
		validRoute(s.FromHop) &&
		(s.FromObserver != r.Observer || s.FromHop != r.Hop)
}

// validRoute reports whether s is a route as Hop carries it: none, or
// hops SplitHops reads.
func validRoute(s string) bool {
	if s == "" {
		return true
	}
	_, ok := SplitHops(s)
	return ok
}

// Validate checks the request's shape.
func (r TelemetryRequest) Validate() error {
	if r.Setting != nil {
		return r.validateSetting()
	}
	switch {
	case !ValidCommandID(r.RequestID),
		r.CreatedAt <= 0,
		!isHex(r.Target, 64) || r.Target != strings.ToLower(r.Target),
		r.Hop != "" && !r.On, !validRoute(r.Hop),
		r.Own && (!r.On || r.Auto != nil),
		r.AutoSwitch != nil && r.Hide != nil,
		r.Auto != nil && !r.Auto.valid(r):
		return errBadRequest
	case r.Grant != "":
		if !ValidGrantAction(r.Grant) || r.AccountID == "" || !isHex(r.Observer, 64) || r.Observer != strings.ToUpper(r.Observer) ||
			r.On || r.Hide != nil || r.Own || r.AutoSwitch != nil || r.Auto != nil {
			return errBadRequest
		}
	case r.Hide != nil:
		if r.AccountID != "" || r.Observer != "" || r.On {
			return errBadRequest
		}
	case r.AccountID == "",
		r.On && (!isHex(r.Observer, 64) || r.Observer != strings.ToUpper(r.Observer)),
		!r.On && r.Observer != "":
		return errBadRequest
	}
	return nil
}

// validateSetting checks a Scout owner's value for others' share: the
// Scout, the account, and a value in range or none, with nothing else.
func (r TelemetryRequest) validateSetting() error {
	v := r.Setting.SharedPerHour
	switch {
	case !ValidCommandID(r.RequestID),
		r.CreatedAt <= 0,
		r.AccountID == "",
		!isHex(r.Observer, 64) || r.Observer != strings.ToUpper(r.Observer),
		v != nil && (*v < 0 || *v > MaxTelemetrySharedPerHour),
		r.Target != "", r.On, r.Hop != "", r.Hide != nil, r.Own, r.AutoSwitch != nil, r.Auto != nil, r.Grant != "":
		return errBadRequest
	}
	return nil
}

// QueueResult is the result file the ingestor writes back.
type QueueResult struct {
	RequestID string `json:"requestId"`
	Status    string `json:"status"`
	Reason    string `json:"reason,omitempty"`
}

var errBadRequest = errors.New("invalid gateway request")

// Validate checks the request's shape. It does not check the packet rules.
func (r Request) Validate() error {
	switch {
	case !ValidCommandID(r.RequestID),
		r.CreatedAt <= 0,
		r.AccountID == "",
		!isHex(r.Observer, 64) || r.Observer != strings.ToUpper(r.Observer),
		!isHex(r.Target, 64) || r.Target != strings.ToLower(r.Target),
		r.Source == "",
		r.TX == "" || r.TX != strings.ToLower(r.TX) || !isHex(r.TX, len(r.TX)),
		r.Via != "" && r.Via != ViaConsole,
		r.SiteAdmin && r.Via == ViaConsole:
		return errBadRequest
	}
	return nil
}

// NewCommandID returns 16 random bytes as 32 lowercase hex (§3).
func NewCommandID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// ValidCommandID reports whether id is 32 lowercase hex.
func ValidCommandID(id string) bool { return isHex(id, 32) && id == strings.ToLower(id) }

// NormalizeKey returns a 64-hex public key in uppercase, or "" if it is not one.
func NormalizeKey(k string) string {
	if !isHex(k, 64) {
		return ""
	}
	return strings.ToUpper(k)
}

// CommandTopic is the topic a command for observer key is published on.
func CommandTopic(observerKey string) string {
	return DownlinkTopicPrefix + strings.ToUpper(observerKey)
}

func isHex(s string, n int) bool {
	if len(s) != n || n == 0 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}
