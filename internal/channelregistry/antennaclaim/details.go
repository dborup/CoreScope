package antennaclaim

// Station details (#898): what an owner submits about their station besides
// the antenna height, proven by the same advert as the height. Every field is
// optional, but a details "set" needs at least one. The details part is one
// unit: a new details set replaces every field, both contacts included.

import (
	"errors"
	"math"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// Antenna types and installations, as stored and served.
var (
	AntennaTypes = []string{"omni", "yagi", "panel", "other"}
	// Installations is the single source of the installation values
	// (#1150), in the form's optgroup order: outdoor on a building, indoor,
	// high places, mobile, other. dbschema.InstallationValues, the claims
	// table's CHECK, INSTALLATION_GROUPS in public/antenna-claims.js, the
	// OpenAPI text and the user guide must match it, in this order
	// (cmd/server/installations_sync_1150_test.go). Values are only ever
	// added: the rebuild migration refuses to drop one.
	Installations = []string{
		"roof", "chimney", "wall", "balcony",
		"attic", "window", "indoor",
		"mast", "tower", "tree",
		"vehicle", "portable",
		InstallationOther,
	}
	// PowerSources is the canonical order; bit i of a power mask is
	// PowerSources[i] (1 mains, 2 solar, 4 battery).
	PowerSources = []string{"mains", "solar", "battery"}
)

// InstallationOther is the installation that takes a free-text note.
const InstallationOther = "other"

// Bounds of the details fields.
const (
	MinGainDBi = -5.0
	MaxGainDBi = 20.0
	// ReviewGainBelow and ReviewGainAbove flag a gain outside the usual
	// 868 MHz antennas (owner decision Q6).
	ReviewGainBelow = 0.0
	ReviewGainAbove = 15.0
	// MaxContactRunes and MaxContactBytes bound both contacts.
	MaxContactRunes = 32
	MaxContactBytes = 64
	// MaxHardwareModelRunes and MaxHardwareModelBytes bound the free-text
	// model name under hardware "other" (#1017).
	MaxHardwareModelRunes = 32
	MaxHardwareModelBytes = 64
	// MaxInstallationNoteRunes and MaxInstallationNoteBytes bound the
	// free-text note under installation "other" (#1150).
	MaxInstallationNoteRunes = 32
	MaxInstallationNoteBytes = 64
	// #1017 M3. TX power is at the antenna port, after any amplifier: the
	// firmware's "set tx" is the radio chip's drive level, not the output
	// (firmware docs/faq.md §7.7). 37 dBm covers the Station G2's 36.5 dBm.
	// No EIRP review flag (owner decision 6 of 2026-11-29).
	MinTxPowerDbm  = -9.0
	MaxTxPowerDbm  = 37.0
	MaxCableLossDb = 20.0
	// The direction is degrees from true north, clockwise; the beamwidth is
	// the horizontal -3 dB width. Both only for yagi and panel antennas.
	MaxAzimuthDeg   = 359
	MinBeamwidthDeg = 10
	MaxBeamwidthDeg = 180
	// The battery is stored in Wh (owner decision 10) and the panel in W;
	// both are above 0 on the 0.1 grid, so 0.1 is the smallest value.
	MaxBatteryWh = 5000.0
	MaxSolarW    = 500.0
)

// StationDetails is the PUBLIC details shape, served by
// GET /api/nodes/{pubkey}/station. It has no admin contact by design: a
// reflection test walks every public response type for one.
type StationDetails struct {
	AntennaType  string   `json:"antennaType,omitempty"`  // omni|yagi|panel|other
	GainDBi      *float64 `json:"gainDbi,omitempty"`      // -5.0..20.0, 0.1 grid
	Power        []string `json:"power,omitempty"`        // subset of mains|solar|battery, canonical order
	Installation string   `json:"installation,omitempty"` // one of Installations
	// InstallationNote is a short free-text note, only under installation
	// "other" (#1150). Like HardwareModel it follows autoApproveDetails.
	InstallationNote string `json:"installationNote,omitempty"`
	ContactPublic    string `json:"contactPublic,omitempty"` // opt-in, shown on the node page
	// Hardware is a key of the hardware catalogue (#1017, GET /api/hardware).
	Hardware string `json:"hardware,omitempty"`
	// HardwareModel is a short free-text model name, only under hardware
	// "other". It follows the auto-approval switches like the other fields
	// (#1018, 2026-12-03: only photos are reviewed).
	HardwareModel string `json:"hardwareModel,omitempty"`
	// The radio, direction and power fields (#1017 M3). Each is nil when not
	// given; a zero (no cable loss, due north) is a value.
	TxPowerDbm   *float64 `json:"txPowerDbm,omitempty"`   // at the antenna port, -9.0..37.0, 0.1 grid
	CableLossDb  *float64 `json:"cableLossDb,omitempty"`  // 0.0..20.0, 0.1 grid
	AzimuthDeg   *int     `json:"azimuthDeg,omitempty"`   // 0..359, yagi or panel only
	BeamwidthDeg *int     `json:"beamwidthDeg,omitempty"` // 10..180, needs azimuthDeg
	BatteryWh    *float64 `json:"batteryWh,omitempty"`    // 0.1..5000.0, 0.1 grid, needs power battery
	SolarW       *float64 `json:"solarW,omitempty"`       // 0.1..500.0, 0.1 grid, needs power solar
}

// DetailsInput is what an owner submits for the details part. Input only:
// never embedded in a response type.
type DetailsInput struct {
	StationDetails
	ContactAdmin string `json:"contactAdmin,omitempty"` // admin queue only
}

// Details validation errors; the server answers them as 400 with the text.
var (
	ErrDetailsEmpty        = errors.New("details must set at least one of antennaType, gainDbi, power, installation, hardware, txPowerDbm, cableLossDb, azimuthDeg, beamwidthDeg, batteryWh, solarW, contactPublic or contactAdmin")
	ErrDetailsAntennaType  = errors.New("details.antennaType must be omni, yagi, panel or other")
	ErrDetailsGain         = errors.New("details.gainDbi must be -5 to 20 dBi in steps of 0.1")
	ErrDetailsPower        = errors.New("details.power must be 1-3 different values from mains, solar and battery")
	ErrDetailsInstallation = errors.New("details.installation must be one of " + strings.Join(Installations[:len(Installations)-1], ", ") + " or " + Installations[len(Installations)-1])
	// ErrDetailsInstallationNote mirrors ErrDetailsHardwareModel (#1150).
	ErrDetailsInstallationNote = errors.New("details.installationNote needs installation \"other\" and must be 1-32 letters, digits, single spaces or . _ - + / ( ), without leading or trailing space")
	ErrDetailsContact          = errors.New("a contact must be 1-32 letters, digits, single spaces or . _ - @ # + /, without leading or trailing space")
	ErrDetailsHardware         = errors.New("details.hardware must be a key of GET /api/hardware")
	ErrDetailsHardwareModel    = errors.New("details.hardwareModel needs hardware \"other\" and must be 1-32 letters, digits, single spaces or . _ - + / ( ), without leading or trailing space")
	ErrDetailsTxPower          = errors.New("details.txPowerDbm must be -9 to 37 dBm at the antenna port, in steps of 0.1")
	ErrDetailsCableLoss        = errors.New("details.cableLossDb must be 0 to 20 dB in steps of 0.1")
	ErrDetailsDirection        = errors.New("details.azimuthDeg needs antennaType yagi or panel and must be a whole number of degrees from 0 to 359")
	ErrDetailsBeamwidth        = errors.New("details.beamwidthDeg needs azimuthDeg and must be a whole number of degrees from 10 to 180")
	ErrDetailsBattery          = errors.New("details.batteryWh needs power battery and must be 0.1 to 5000 Wh in steps of 0.1")
	ErrDetailsSolar            = errors.New("details.solarW needs power solar and must be 0.1 to 500 W in steps of 0.1")
)

// validHardware is hardware.Valid; a test swaps it to add a retired key.
var validHardware = hardware.Valid

// Validate checks d against the shared rules (owner decisions Q6, Q12, N2).
// Values are refused, never rewritten.
func (d DetailsInput) Validate() error {
	if d.AntennaType == "" && d.GainDBi == nil && d.Power == nil && d.Installation == "" &&
		d.Hardware == "" && d.HardwareModel == "" && d.InstallationNote == "" && d.ContactPublic == "" && d.ContactAdmin == "" &&
		d.TxPowerDbm == nil && d.CableLossDb == nil && d.AzimuthDeg == nil && d.BeamwidthDeg == nil &&
		d.BatteryWh == nil && d.SolarW == nil {
		return ErrDetailsEmpty
	}
	if d.AntennaType != "" && !oneOf(d.AntennaType, AntennaTypes) {
		return ErrDetailsAntennaType
	}
	if d.GainDBi != nil && !ValidGain(*d.GainDBi) {
		return ErrDetailsGain
	}
	var mask int
	if d.Power != nil {
		m, ok := PowerMask(d.Power)
		if !ok {
			return ErrDetailsPower
		}
		mask = m
	}
	if d.Installation != "" && !oneOf(d.Installation, Installations) {
		return ErrDetailsInstallation
	}
	if d.InstallationNote != "" && (d.Installation != InstallationOther || !ValidInstallationNote(d.InstallationNote)) {
		return ErrDetailsInstallationNote
	}
	if d.Hardware != "" && !validHardware(d.Hardware) {
		return ErrDetailsHardware
	}
	if d.HardwareModel != "" && (d.Hardware != hardware.OtherKey || !ValidHardwareModel(d.HardwareModel)) {
		return ErrDetailsHardwareModel
	}
	if err := d.validateStationFields(mask); err != nil {
		return err
	}
	for _, c := range []string{d.ContactPublic, d.ContactAdmin} {
		if c != "" && !ValidContact(c) {
			return ErrDetailsContact
		}
	}
	return nil
}

// validateStationFields checks the #1017 M3 fields, mask being the set's
// power mask (0 without power). The cross-field rules mirror the CHECKs of
// dbschema's antennaClaimStationFieldColumns.
func (d DetailsInput) validateStationFields(mask int) error {
	if d.TxPowerDbm != nil && !onTenths(*d.TxPowerDbm, MinTxPowerDbm, MaxTxPowerDbm) {
		return ErrDetailsTxPower
	}
	if d.CableLossDb != nil && !onTenths(*d.CableLossDb, 0, MaxCableLossDb) {
		return ErrDetailsCableLoss
	}
	if d.AzimuthDeg != nil && (!Directional(d.AntennaType) || *d.AzimuthDeg < 0 || *d.AzimuthDeg > MaxAzimuthDeg) {
		return ErrDetailsDirection
	}
	if d.BeamwidthDeg != nil && (d.AzimuthDeg == nil || *d.BeamwidthDeg < MinBeamwidthDeg || *d.BeamwidthDeg > MaxBeamwidthDeg) {
		return ErrDetailsBeamwidth
	}
	if d.BatteryWh != nil && (mask&powerBattery == 0 || !ValidBatteryWh(*d.BatteryWh)) {
		return ErrDetailsBattery
	}
	if d.SolarW != nil && (mask&powerSolar == 0 || !ValidSolarW(*d.SolarW)) {
		return ErrDetailsSolar
	}
	return nil
}

// Power mask bits (PowerSources order).
const (
	powerSolar   = 1 << 1
	powerBattery = 1 << 2
)

// Directional reports whether an antenna type has a direction and a
// beamwidth (#1017 M3): yagi and panel.
func Directional(antennaType string) bool {
	return antennaType == "yagi" || antennaType == "panel"
}

// ValidGain accepts MinGainDBi–MaxGainDBi in steps of 0.1 dBi.
func ValidGain(g float64) bool {
	return onTenths(g, MinGainDBi, MaxGainDBi)
}

// ValidBatteryWh accepts 0.1–MaxBatteryWh in steps of 0.1 Wh. The hardware
// catalogue's kits (#1302) are held to it, so a kit only carries a value an
// owner can save.
func ValidBatteryWh(wh float64) bool {
	return onTenths(wh, 0.1, MaxBatteryWh)
}

// ValidSolarW accepts 0.1–MaxSolarW in steps of 0.1 W, like ValidBatteryWh.
func ValidSolarW(w float64) bool {
	return onTenths(w, 0.1, MaxSolarW)
}

// onTenths reports whether v is within lo–hi and on the 0.1 grid. A value
// off the grid is refused, never rounded; NaN and ±Inf are refused. The
// range is exact, as the SQL CHECKs are (#1017 M4, M3 review nit 1): every
// bound is an exact float64, so a value a hair outside one is refused here
// rather than by the ingestor's INSERT. The grid keeps its float tolerance.
func onTenths(v, lo, hi float64) bool {
	if math.IsNaN(v) || v < lo || v > hi {
		return false
	}
	t := v * 10
	return math.Abs(t-math.Round(t)) < 1e-6
}

// GainNeedsReview flags a valid gain outside ReviewGainBelow–ReviewGainAbove.
func GainNeedsReview(g float64) bool {
	return g < ReviewGainBelow-1e-9 || g > ReviewGainAbove+1e-9
}

// DetailsNeedReview reports whether a details set must wait for an
// administrator whatever the auto-approval switches say: a gain outside the
// usual range. Free text under hardware "other" no longer flags a claim
// (#1018 owner decision of 2026-12-03, "only photos are reviewed"): it
// follows autoApproveDetails like contactPublic.
// The #1017 M3 radio, direction and power fields never flag a claim: there is
// no EIRP check (owner decision 6 of 2026-11-29), so a high stated EIRP is
// auto-approvable like the other bounded fields.
func DetailsNeedReview(d DetailsInput) bool {
	return d.GainDBi != nil && GainNeedsReview(*d.GainDBi)
}

// PowerMask encodes 1–3 different power sources as a bitmask; ok is false
// for an empty list, a duplicate or an unknown value.
func PowerMask(power []string) (mask int, ok bool) {
	if len(power) == 0 || len(power) > len(PowerSources) {
		return 0, false
	}
	for _, p := range power {
		bit := -1
		for i, v := range PowerSources {
			if p == v {
				bit = i
			}
		}
		if bit < 0 || mask&(1<<bit) != 0 {
			return 0, false
		}
		mask |= 1 << bit
	}
	return mask, true
}

// PowerList decodes a power mask into the canonical order; nil for 0.
func PowerList(mask int) []string {
	var out []string
	for i, v := range PowerSources {
		if mask&(1<<i) != 0 {
			out = append(out, v)
		}
	}
	return out
}

// contactPunct is the punctuation a contact may hold besides single spaces.
const contactPunct = "._-@#+/"

// ValidContact checks a contact (public or admin) against the allow-list:
// 1–MaxContactRunes runes and at most MaxContactBytes bytes of Unicode
// letters (L), marks (M), decimal digits (Nd), single U+0020 spaces and
// contactPunct. Everything else is refused, which covers control and format
// characters (Cc, Cf: bidi overrides, zero-width joiners), line and
// paragraph separators, ':' (so no URLs) and markup (<>&"'). A value with a
// leading or trailing space is refused, never trimmed.
func ValidContact(s string) bool {
	return validText(s, MaxContactRunes, MaxContactBytes, contactPunct)
}

// validText is the shared allow-list of the free-text fields: Unicode
// letters, marks, decimal digits, single spaces and punct.
func validText(s string, maxRunes, maxBytes int, punct string) bool {
	if s == "" || len(s) > maxBytes || !utf8.ValidString(s) || utf8.RuneCountInString(s) > maxRunes {
		return false
	}
	if s[0] == ' ' || s[len(s)-1] == ' ' {
		return false
	}
	prevSpace := false
	for _, r := range s {
		switch {
		case r == ' ':
			if prevSpace {
				return false
			}
			prevSpace = true
			continue
		case unicode.IsLetter(r), unicode.IsMark(r), unicode.Is(unicode.Nd, r):
		case r < utf8.RuneSelf && strings.IndexByte(punct, byte(r)) >= 0:
		default:
			return false
		}
		prevSpace = false
	}
	return true
}

// hardwareModelPunct is the punctuation a model name may hold besides
// single spaces.
const hardwareModelPunct = "._-+/()"

// ValidHardwareModel checks a free-text model name against its allow-list:
// 1–MaxHardwareModelRunes runes and at most MaxHardwareModelBytes bytes of
// Unicode letters, marks, decimal digits, single U+0020 spaces and
// hardwareModelPunct, without leading or trailing space. As for contacts,
// ':' (no URLs), markup and control or format characters are refused.
func ValidHardwareModel(s string) bool {
	return validText(s, MaxHardwareModelRunes, MaxHardwareModelBytes, hardwareModelPunct)
}

// ValidInstallationNote checks the free-text note under installation
// "other" (#1150) against the hardware model's allow-list and bounds.
func ValidInstallationNote(s string) bool {
	return validText(s, MaxInstallationNoteRunes, MaxInstallationNoteBytes, hardwareModelPunct)
}

func oneOf(s string, list []string) bool {
	for _, v := range list {
		if s == v {
			return true
		}
	}
	return false
}
