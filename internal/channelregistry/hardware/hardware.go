// Package hardware is the station hardware catalogue (#1017): one entry per
// device of the official MeshCore flasher list, plus `other`. It is the one
// source of truth the claim validation, GET /api/hardware, the observers'
// model match and (later) the picker, the node page and analytics share.
//
// Source: the device list of the MeshCore web flasher (FlasherURL), vendored
// as flasher-devices.json and credited in every served copy. The firmware
// variants fill in the MCU and the radio chip where the name does not state
// them, as reviewed overrides (overrides.json). catalogue.json is generated
// by gen/ and is the only file this package reads; the server never contacts
// the flasher.
package hardware

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
)

// FlasherURL is the official MeshCore flasher's device list, the
// catalogue's only source.
const FlasherURL = "https://flasher.meshcore.io/config.json"

// Groups, as served: the flasher type esp32 → esp, nrf52 → nrf, noflash
// (the RPi Pico builds) → other.
const (
	GroupESP   = "esp"
	GroupNRF   = "nrf"
	GroupOther = "other"
)

// Groups lists the groups in display order.
var Groups = []string{GroupESP, GroupNRF, GroupOther}

// OtherKey is the entry for a device outside the flasher list; OtherName is
// its display name. A claim may add a short free-text model name to it
// (antennaclaim), which always goes to an administrator.
const (
	OtherKey  = "other"
	OtherName = "Other / not listed"
)

// MaxKeyBytes bounds a key; the claims table CHECKs the same bound.
const MaxKeyBytes = 40

// mcuGroup is every MCU value and the group it belongs to.
var mcuGroup = map[string]string{
	"esp32": GroupESP, "esp32-s3": GroupESP, "esp32-c3": GroupESP,
	"nrf52840": GroupNRF,
	"rp2040":   GroupOther, "rp2350": GroupOther,
}

// MCUGroup reports the group of an MCU value; ok is false for an unknown one.
func MCUGroup(mcu string) (group string, ok bool) {
	group, ok = mcuGroup[mcu]
	return group, ok
}

// Radios lists the radio values an entry may carry (a chip, or a family
// where the flasher name states only the family).
var Radios = []string{"SX1262", "SX1268", "SX126x", "SX1276", "SX1278", "SX127x", "LR1110", "LR1121", "LR2021"}

// Entry is one catalogue device, as served by GET /api/hardware.
type Entry struct {
	Key   string `json:"key"`   // stable slug, append-only
	Name  string `json:"name"`  // the flasher name
	Maker string `json:"maker"` // display name; empty only for `other`
	Group string `json:"group"` // esp | nrf | other
	// MCU is the chip (esp32 is the classic ESP32). Empty when neither the
	// flasher name nor a firmware variant states it; Group is the family.
	MCU   string `json:"mcu,omitempty"`
	Radio string `json:"radio,omitempty"`
	// RepeaterCapable: the flasher ships a repeater or room server build.
	// The claim picker offers only these (claims are for repeaters and
	// rooms), and `other`.
	RepeaterCapable bool `json:"repeaterCapable"`
	// Retired: the flasher no longer lists the device. Its key stays valid.
	Retired bool     `json:"retired,omitempty"`
	Aliases []string `json:"aliases,omitempty"` // observer model strings, matched by Match
	// Kits are what ships in the box with a variant of the device (#1302):
	// only vendor-stated parts, each kit with its source. Most entries have
	// none, and then no "kits" key.
	Kits []Kit `json:"kits,omitempty"`
}

// Kit is one variant's in-box battery and solar panel (#1302), e.g. the
// SenseCAP Solar Node P1-Pro, which is the P1 with four 18650 cells. A kit
// is never a hardware key: the claim stores only the numbers.
type Kit struct {
	ID   string `json:"id"`   // slug, unique within the entry
	Name string `json:"name"` // display name of the variant
	// BatteryWh is derived by the generator from Battery (cells × mAh × V
	// ÷ 1000, on the 0.1 grid); nil without a battery in the box.
	BatteryWh *float64    `json:"batteryWh,omitempty"`
	SolarW    *float64    `json:"solarW,omitempty"` // nil without a panel in the box
	Battery   *KitBattery `json:"battery,omitempty"`
	Source    string      `json:"source"` // https vendor page stating the parts
}

// KitBattery is how a kit's BatteryWh was derived, for the note the form
// shows (#1302 M3).
type KitBattery struct {
	Cells   int     `json:"cells"`
	CellMah int     `json:"cellMah"`
	CellV   float64 `json:"cellV"`
	// CellVAssumed: the vendor states the cells but not their voltage for
	// this kit; CellVSource is where CellV comes from.
	CellVAssumed bool   `json:"cellVAssumed,omitempty"`
	CellVSource  string `json:"cellVSource"`
}

// Source credits where the catalogue comes from.
type Source struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

// Catalogue is catalogue.json and the body of GET /api/hardware.
type Catalogue struct {
	Version string  `json:"version"` // ContentVersion of Source and Entries
	Source  Source  `json:"source"`
	Entries []Entry `json:"entries"`
}

// FlasherSource is the Source of every generated catalogue.
var FlasherSource = Source{Name: "MeshCore web flasher device list", URL: FlasherURL}

// ContentVersion is the first 16 hex digits of the SHA-256 of the canonical
// JSON of source and entries: it changes whenever the served content does.
func ContentVersion(src Source, entries []Entry) string {
	b, err := json.Marshal(struct {
		Source  Source  `json:"source"`
		Entries []Entry `json:"entries"`
	}{src, entries})
	if err != nil {
		panic(err) // plain structs of strings, numbers and bools
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:8])
}

// NormalizeModel is the form Match compares: trimmed, case-folded, with
// runs of white space collapsed to one space.
func NormalizeModel(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(s), " "))
}

//go:embed catalogue.json
var catalogueJSON []byte

type indexed struct {
	cat     Catalogue
	byKey   map[string]int
	byAlias map[string]string
	picker  []Entry
}

func index(entries []Entry) indexed {
	ix := indexed{byKey: make(map[string]int, len(entries)), byAlias: map[string]string{}}
	ix.cat.Entries = entries
	for i, e := range entries {
		ix.byKey[e.Key] = i
		for _, a := range e.Aliases {
			ix.byAlias[NormalizeModel(a)] = e.Key
		}
		if e.RepeaterCapable && !e.Retired {
			ix.picker = append(ix.picker, e)
		}
	}
	return ix
}

var cat = mustLoad(catalogueJSON)

func mustLoad(raw []byte) indexed {
	var c Catalogue
	if err := json.Unmarshal(raw, &c); err != nil {
		panic(fmt.Sprintf("hardware: catalogue.json: %v", err))
	}
	ix := index(c.Entries)
	ix.cat = c
	if _, ok := ix.byKey[OtherKey]; !ok {
		panic("hardware: catalogue.json has no `other` entry")
	}
	return ix
}

// All is every entry, retired ones and `other` (last) included. The slice
// is shared: callers must not modify it.
func All() []Entry { return cat.cat.Entries }

// Picker is the entries a claim offers: repeater-capable, not retired, and
// `other`.
func Picker() []Entry { return cat.picker }

// Lookup returns the entry of key.
func Lookup(key string) (Entry, bool) {
	i, ok := cat.byKey[key]
	if !ok {
		return Entry{}, false
	}
	return cat.cat.Entries[i], true
}

// Valid reports whether key is a catalogue key, retired keys and `other`
// included.
func Valid(key string) bool {
	_, ok := cat.byKey[key]
	return ok
}

// Match maps an observer's reported model string to a key, or "" when no
// alias matches. Ambiguous strings map to their most common board; a match
// is only a pre-fill the owner confirms.
func Match(model string) string {
	if model == "" {
		return ""
	}
	// Fast path, without an allocation: an ASCII model of up to
	// len(buf) bytes is normalised into a stack buffer, and a map lookup
	// by string(bytes) does not copy. Observers report short ASCII names.
	var buf [64]byte
	if n, ok := normalizeASCII(model, &buf); ok {
		return cat.byAlias[string(buf[:n])]
	}
	return cat.byAlias[NormalizeModel(model)]
}

// normalizeASCII is NormalizeModel for an ASCII s into buf; ok is false
// when s holds a non-ASCII byte or does not fit.
func normalizeASCII(s string, buf *[64]byte) (n int, ok bool) {
	space := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 0x80 {
			return 0, false
		}
		switch c {
		case ' ', '\t', '\n', '\v', '\f', '\r':
			space = n > 0
			continue
		}
		if space {
			if n == len(buf) {
				return 0, false
			}
			buf[n] = ' '
			n++
			space = false
		}
		if 'A' <= c && c <= 'Z' {
			c += 'a' - 'A'
		}
		if n == len(buf) {
			return 0, false
		}
		buf[n] = c
		n++
	}
	return n, true
}

// Version is the served catalogue's content version.
func Version() string { return cat.cat.Version }

// CatalogueSource is the served catalogue's credited source.
func CatalogueSource() Source { return cat.cat.Source }

// Get returns the whole served catalogue. Its Entries slice is shared.
func Get() Catalogue { return cat.cat }

func oneOf(s string, list []string) bool {
	for _, v := range list {
		if s == v {
			return true
		}
	}
	return false
}
