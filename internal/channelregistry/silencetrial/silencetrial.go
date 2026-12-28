// Package silencetrial holds what the ingestor and the server share about the
// hidden trial log of likely power cuts (#1389 M1): its settings, the verdicts
// an admin can give an entry, and the command the server queues for the
// ingestor to record a verdict.
//
// The ingestor runs the detector and is the only writer of the log; the
// server only reads it for an admin (#1283). Nothing here is ever served to a
// public page, a public API answer or the client config.
package silencetrial

import (
	"errors"
	"path/filepath"

	"github.com/meshcore-analyzer/channelregistry"
)

// Settings is config.json's silenceGroups section. Enabled is the gate and is
// read only by its canonical key (configkey, #884); the thresholds are the
// plan's (#1389 §4 M1) and go into the customizer later (AGENTS.md rule 8).
type Settings struct {
	Enabled bool `json:"enabled"`
	// MaxNormalGapMinutes: a repeater is a sensor only when its normal gap
	// between two last-heard updates is at most this. It stands in for the
	// plan's minRelays24h, which the ingestor cannot count without work per
	// packet (see cmd/ingestor/silence_trial.go). last_seen moves at most
	// once per 5 min, so the default 15 (about 96 updates a day) is a
	// looser bar than the plan's 240 relays a day.
	MaxNormalGapMinutes int `json:"maxNormalGapMinutes"`
	// GapFactor: a sensor is overdue after GapFactor × its normal gap, and
	// never before MinSilenceMinutes. At the defaults it changes nothing:
	// 15 × 3 = 45 = MinSilenceMinutes, so every sensor's threshold is
	// MinSilenceMinutes; it gives a repeater its own, longer threshold only
	// when GapFactor × MaxNormalGapMinutes is above MinSilenceMinutes.
	GapFactor         float64 `json:"gapFactor"`
	MinSilenceMinutes int     `json:"minSilenceMinutes"`
	// MaxSilenceHours: a repeater silent longer than this is no sensor any
	// more, and an entry still open after this ends as timed out.
	MaxSilenceHours int `json:"maxSilenceHours"`
	// RadiusKm: the members of a group lie within this of its first member,
	// and the sensors still heard within this of a member are its control.
	RadiusKm float64 `json:"radiusKm"`
	// WindowMinutes: the members' last-heard times lie within this, and a
	// group that meets the rule is held back this long before it is
	// logged: members of the same event that go overdue meanwhile join it,
	// and it is dropped if the national guard trips meanwhile.
	WindowMinutes int `json:"windowMinutes"`
	MinRepeaters  int `json:"minRepeaters"`
	// MinSites, SiteMeters: members closer than SiteMeters are one site, and
	// a group needs MinSites sites, so one house never counts as an area.
	MinSites   int `json:"minSites"`
	SiteMeters int `json:"siteMeters"`
	// NationalGuardPct: when more than this share of all sensors is overdue
	// at once, no group opens and a network-wide entry is logged instead.
	NationalGuardPct int `json:"nationalGuardPct"`
	// WarmupMinutes: no entry opens this long after the detector starts.
	WarmupMinutes int `json:"warmupMinutes"`
	// RetentionDays: entries older than this are pruned.
	RetentionDays int `json:"retentionDays"`
	// ObserverLookbackHours (M2): an observer counts for a silent member
	// when it heard the member at most this long before the member's last
	// heard, and for the coverage of a group when it delivered a packet at
	// most this long before the group's since.
	ObserverLookbackHours int `json:"observerLookbackHours"`
	// ObserverKm (M2): observers within this of a member are near the
	// group. Coverage is thin when at most one is; a quiet observer this
	// near (or of unknown position) may be down in the same cut, so its
	// silence explains nothing.
	ObserverKm float64 `json:"observerKm"`
}

// Defaults is the plan's settings, off.
func Defaults() Settings {
	return Settings{
		MaxNormalGapMinutes: 15,
		GapFactor:           3,
		MinSilenceMinutes:   45,
		MaxSilenceHours:     12,
		RadiusKm:            3,
		WindowMinutes:       20,
		MinRepeaters:        3,
		MinSites:            2,
		SiteMeters:          300,
		NationalGuardPct:    20,
		WarmupMinutes:       120,
		RetentionDays:       90,
		// M2, the plan's values (#1389 §4).
		ObserverLookbackHours: 6,
		ObserverKm:            10,
	}
}

// Normalize gives every zero or negative threshold its default and clamps
// every other value to its range, with one log line per clamped value. It
// never touches Enabled.
func (s *Settings) Normalize(logf func(string, ...interface{})) {
	d := Defaults()
	ints := []struct {
		key      string
		v        *int
		def      int
		min, max int
	}{
		{"maxNormalGapMinutes", &s.MaxNormalGapMinutes, d.MaxNormalGapMinutes, 5, 120},
		{"minSilenceMinutes", &s.MinSilenceMinutes, d.MinSilenceMinutes, 10, 720},
		{"maxSilenceHours", &s.MaxSilenceHours, d.MaxSilenceHours, 1, 72},
		{"windowMinutes", &s.WindowMinutes, d.WindowMinutes, 1, 180},
		{"minRepeaters", &s.MinRepeaters, d.MinRepeaters, 2, 50},
		{"minSites", &s.MinSites, d.MinSites, 1, 50},
		{"siteMeters", &s.SiteMeters, d.SiteMeters, 1, 5000},
		{"nationalGuardPct", &s.NationalGuardPct, d.NationalGuardPct, 1, 100},
		{"warmupMinutes", &s.WarmupMinutes, d.WarmupMinutes, 1, 1440},
		{"retentionDays", &s.RetentionDays, d.RetentionDays, 7, 730},
		{"observerLookbackHours", &s.ObserverLookbackHours, d.ObserverLookbackHours, 1, 72},
	}
	for _, f := range ints {
		switch {
		case *f.v == 0:
			*f.v = f.def
		case *f.v < 0:
			logf("[config] silenceGroups.%s %d is negative; using the default %d", f.key, *f.v, f.def)
			*f.v = f.def
		case *f.v < f.min:
			logf("[config] silenceGroups.%s %d is below %d; using %d", f.key, *f.v, f.min, f.min)
			*f.v = f.min
		case *f.v > f.max:
			logf("[config] silenceGroups.%s %d is above %d; using %d", f.key, *f.v, f.max, f.max)
			*f.v = f.max
		}
	}
	floats := []struct {
		key      string
		v        *float64
		def      float64
		min, max float64
	}{
		{"gapFactor", &s.GapFactor, d.GapFactor, 1, 20},
		{"radiusKm", &s.RadiusKm, d.RadiusKm, 0.5, 50},
		{"observerKm", &s.ObserverKm, d.ObserverKm, 1, 100},
	}
	for _, f := range floats {
		switch {
		case *f.v == 0 || *f.v != *f.v: // zero or NaN
			*f.v = f.def
		case *f.v < 0:
			logf("[config] silenceGroups.%s %v is negative; using the default %v", f.key, *f.v, f.def)
			*f.v = f.def
		case *f.v < f.min:
			logf("[config] silenceGroups.%s %v is below %v; using %v", f.key, *f.v, f.min, f.min)
			*f.v = f.min
		case *f.v > f.max:
			logf("[config] silenceGroups.%s %v is above %v; using %v", f.key, *f.v, f.max, f.max)
			*f.v = f.max
		}
	}
}

// Entry kinds and states, as stored and served.
const (
	KindGroup       = "group"        // repeaters that went silent together
	KindNetworkWide = "network-wide" // the national guard tripped
	StateOpen       = "open"
	StateEnded      = "ended"
	// End reasons.
	EndHeardAgain = "heard-again" // a member was heard again
	EndCleared    = "cleared"     // the national guard no longer holds
	EndTimeout    = "timeout"     // open longer than maxSilenceHours
	EndRestart    = "restart"     // the ingestor stopped while it was open
)

// Reasons an entry is explained away by (#1389 M2). An explained entry
// stays in the log, so the owner can score it like any other.
const (
	// ReasonNetworkWide: the national guard tripped (every network-wide
	// entry has it).
	ReasonNetworkWide = "network-wide"
	// ReasonOnePacket: every member's last heard is one observation of one
	// transmission (the same second and the same observer), so they look
	// silent together only because one packet stamped them all.
	ReasonOnePacket = "one-packet"
	// ReasonObserverQuiet: observers that heard members went quiet with
	// them, the group stands only on the members only they heard, and
	// every one of those observers is known to be more than observerKm
	// from every member, so not in the same cut.
	ReasonObserverQuiet = "observer-quiet"
	// ReasonThinCoverage: at most one observer is within observerKm, and
	// no quiet observer of members is near the group (that one may be
	// down in the same cut).
	ReasonThinCoverage = "thin-coverage"
)

// ValidReason reports whether r is one of the reasons, spelled exactly.
func ValidReason(r string) bool {
	return r == ReasonNetworkWide || r == ReasonOnePacket || r == ReasonObserverQuiet || r == ReasonThinCoverage
}

// Explanation is what the ingestor found about an entry when it logged it
// (#1389 M2), stored as JSON on the entry. An entry logged before M2 has
// none.
type Explanation struct {
	// Reasons explain the entry away; empty when nothing does, and the
	// entry is a candidate.
	Reasons []string `json:"reasons"`
	// QuietObservers are the observers that heard members within
	// observerLookbackHours and are themselves silent longer than
	// minSilenceMinutes.
	QuietObservers []QuietObserver `json:"quietObservers,omitempty"`
	// QuietOnlyMembers is how many members only quiet observers heard.
	QuietOnlyMembers int `json:"quietOnlyMembers,omitempty"`
	// CannotTell: the group stands only on members that quiet observers
	// alone heard, and one of those observers is near the group or of
	// unknown position. It may be down in the same cut, so neither its
	// silence nor thin coverage explains the entry; it stays a candidate
	// for scoring.
	CannotTell bool `json:"cannotTell,omitempty"`
	// NearbyObservers is how many observers with a known position within
	// observerKm of a member delivered a packet within
	// observerLookbackHours before the group's since.
	NearbyObservers int `json:"nearbyObservers"`
}

// Explained reports whether a reason explains the entry away.
func (e Explanation) Explained() bool { return len(e.Reasons) > 0 }

// QuietObserver is one observer that went quiet with members of an entry.
type QuietObserver struct {
	Observer     string `json:"observer"`     // the observer's id
	LastPacketAt int64  `json:"lastPacketAt"` // unix ms of its last packet
	// Near: within observerKm of a member, or of unknown position.
	Near bool `json:"near"`
	// OnlyMembers is how many members it heard that only quiet observers
	// heard.
	OnlyMembers int `json:"onlyMembers"`
}

// Verdicts an admin gives an entry when scoring the trial. VerdictNone is
// "not scored yet" and also clears an earlier verdict.
const (
	VerdictNone       = ""
	VerdictRealCut    = "real-cut"
	VerdictFalseAlarm = "false-alarm"
)

// ValidVerdict reports whether v is one of the verdicts, spelled exactly.
func ValidVerdict(v string) bool {
	return v == VerdictNone || v == VerdictRealCut || v == VerdictFalseAlarm
}

// WriterComponent is the ingestor's name for the trial's database writes,
// in its log lines and its writer-lock timings. Those timings never reach
// the published writer_perf (the ingestor leaves them out), and the server
// drops the name from /api/perf/write-sources too, for a stats file an
// earlier build wrote: no public answer may name the trial (#1389).
const WriterComponent = "silence-trial"

// QueueDirName is the directory next to the database that carries verdict
// commands from the server to the ingestor (channelregistry.Queue layout).
const QueueDirName = "silence-trial-requests"

// QueueDir is the verdict queue directory for a database path.
func QueueDir(dbPath string) string {
	return filepath.Join(filepath.Dir(dbPath), QueueDirName)
}

// MaxQueued bounds the verdict commands waiting for the ingestor.
const MaxQueued = 200

// VerdictCommand asks the ingestor to set an entry's verdict. Applying it
// twice is harmless.
type VerdictCommand struct {
	RequestID string `json:"requestId"`
	GroupID   int64  `json:"groupId"`
	Verdict   string `json:"verdict"`
	CreatedAt int64  `json:"createdAt"` // unix ms
}

// VerdictResult is the ingestor's answer to a VerdictCommand.
type VerdictResult struct {
	RequestID   string `json:"requestId"`
	Status      string `json:"status"` // "applied" or "error"
	Error       string `json:"error,omitempty"`
	CompletedAt int64  `json:"completedAt"`
}

// ErrInvalidCommand is a command that must not be applied.
var ErrInvalidCommand = errors.New("invalid silence trial command")

// Validate checks a command before it is queued and before it is applied.
func (c VerdictCommand) Validate() error {
	if !channelregistry.ValidID(c.RequestID) || c.GroupID <= 0 || !ValidVerdict(c.Verdict) || c.CreatedAt <= 0 {
		return ErrInvalidCommand
	}
	return nil
}
