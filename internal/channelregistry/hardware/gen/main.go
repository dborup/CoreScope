// Command gen regenerates the hardware catalogue (#1017) from the official
// MeshCore flasher device list and the reviewed overrides, and checks the
// vendored list against the live one.
//
// Run from internal/channelregistry:
//
//	go run ./hardware/gen                       # regenerate from the vendored snapshot
//	go run ./hardware/gen -flasher <file|URL>   # refresh the snapshot, then regenerate
//	go run ./hardware/gen -check -flasher <URL> # weekly CI: fail when the list changed
//
// A refresh writes hardware/flasher-devices.json and hardware/catalogue.json
// and prints the review diff (added, retired, renamed, changed). It fails,
// writing nothing, when a flasher device has no override: a key is never
// invented. -check writes nothing and exits 1 when the fetched list differs
// from the vendored snapshot; the update itself stays a manual run whose diff
// is reviewed in the PR (owner decision 5, 2026-11-29).
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// The files in the hardware package directory.
const (
	SnapshotFile  = "flasher-devices.json"
	OverridesFile = "overrides.json"
	CatalogueFile = "catalogue.json"
)

// maxFlasherBytes bounds a fetched or read flasher list (138 KB today).
const maxFlasherBytes = 4 << 20

// Snapshot is the trimmed flasher list: the maker display names and, per
// device, maker, name, type and the roles it ships.
type Snapshot struct {
	Makers  map[string]string `json:"makers"`
	Devices []SnapshotDevice  `json:"devices"`
}

// SnapshotDevice is one flasher device.
type SnapshotDevice struct {
	Maker string   `json:"maker"`
	Name  string   `json:"name"`
	Type  string   `json:"type"`
	Roles []string `json:"roles"`
}

// Overrides is overrides.json, maintained by hand and reviewed.
type Overrides struct {
	// Makers names the makers the flasher's own maker map lacks.
	Makers map[string]string `json:"makers,omitempty"`
	// Devices is keyed by the flasher name.
	Devices map[string]Override `json:"devices"`
}

// Override is the reviewed data of one flasher device.
type Override struct {
	Key string `json:"key"`
	// Name replaces the flasher name, only for an obvious typo.
	Name string `json:"name,omitempty"`
	// Variant is the firmware variants/ directory the MCU and the radio were
	// read from (the cross-check test re-reads it).
	Variant string `json:"variant,omitempty"`
	// MCU and Radio fill in what the flasher name does not state.
	MCU     string   `json:"mcu,omitempty"`
	Radio   string   `json:"radio,omitempty"`
	Aliases []string `json:"aliases,omitempty"`
	// Kits are the in-box battery and panel of the device's variants
	// (#1302); see the README's Kits rules.
	Kits []KitOverride `json:"kits,omitempty"`
}

// KitOverride is one reviewed kit. The battery is given as its cells, and
// the generator derives the served batteryWh from them.
type KitOverride struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Cells        int      `json:"cells,omitempty"`
	CellMah      int      `json:"cellMah,omitempty"`
	CellV        float64  `json:"cellV,omitempty"`
	CellVAssumed bool     `json:"cellVAssumed,omitempty"`
	CellVSource  string   `json:"cellVSource,omitempty"`
	SolarW       *float64 `json:"solarW,omitempty"`
	Source       string   `json:"source"`
}

// Trim reduces the flasher's config.json to a Snapshot.
func Trim(raw []byte) (Snapshot, error) {
	var cfg struct {
		Maker  map[string]struct{ Name string } `json:"maker"`
		Device []struct {
			Maker    string `json:"maker"`
			Name     string `json:"name"`
			Type     string `json:"type"`
			Firmware []struct {
				Role string `json:"role"`
			} `json:"firmware"`
		} `json:"device"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return Snapshot{}, fmt.Errorf("flasher list: %w", err)
	}
	if len(cfg.Device) == 0 {
		return Snapshot{}, errors.New("flasher list: no devices")
	}
	s := Snapshot{Makers: map[string]string{}}
	for k, m := range cfg.Maker {
		s.Makers[k] = m.Name
	}
	seen := map[string]bool{}
	for _, d := range cfg.Device {
		if d.Name == "" || d.Maker == "" || d.Type == "" {
			return Snapshot{}, fmt.Errorf("flasher list: device %q lacks a maker, name or type", d.Name)
		}
		if seen[d.Name] {
			return Snapshot{}, fmt.Errorf("flasher list: duplicate device %q", d.Name)
		}
		seen[d.Name] = true
		roles := map[string]bool{}
		for _, f := range d.Firmware {
			if f.Role != "" {
				roles[f.Role] = true
			}
		}
		sd := SnapshotDevice{Maker: d.Maker, Name: d.Name, Type: d.Type, Roles: []string{}}
		for r := range roles {
			sd.Roles = append(sd.Roles, r)
		}
		sort.Strings(sd.Roles)
		s.Devices = append(s.Devices, sd)
	}
	return s, nil
}

var (
	keyRe   = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	radioRe = regexp.MustCompile(`(?i)\b(SX12\d[\dx]|LR1[12]\d\d|LR20\d\d)\b`)
	tokenRe = regexp.MustCompile(`[A-Za-z0-9]+`)
)

// nameMCU is the MCU a flasher name states, or "".
func nameMCU(name string) string {
	for _, tok := range tokenRe.FindAllString(name, -1) {
		switch strings.ToLower(tok) {
		case "s3":
			return "esp32-s3"
		case "c3":
			return "esp32-c3"
		case "rp2040", "rp2350":
			return strings.ToLower(tok)
		}
	}
	return ""
}

// nameRadio is the radio chip or family a flasher name states, or "".
func nameRadio(name string) string {
	m := radioRe.FindString(name)
	if m == "" {
		return ""
	}
	m = strings.ToUpper(m)
	if strings.HasSuffix(m, "X") {
		m = m[:len(m)-1] + "x"
	}
	return m
}

var typeGroup = map[string]string{"esp32": hardware.GroupESP, "nrf52": hardware.GroupNRF, "noflash": hardware.GroupOther}

// Diff is a regeneration's review report.
type Diff struct {
	Added, Retired, Renamed, Changed []string
}

// Empty reports whether nothing changed.
func (d Diff) Empty() bool {
	return len(d.Added)+len(d.Retired)+len(d.Renamed)+len(d.Changed) == 0
}

func (d Diff) String() string {
	if d.Empty() {
		return "no changes\n"
	}
	var b strings.Builder
	for _, sec := range []struct {
		name  string
		lines []string
	}{{"added", d.Added}, {"retired", d.Retired}, {"renamed", d.Renamed}, {"changed", d.Changed}} {
		for _, l := range sec.lines {
			fmt.Fprintf(&b, "%s: %s\n", sec.name, l)
		}
	}
	return b.String()
}

// Generate builds the catalogue from the snapshot and the overrides. prev is
// the current catalogue (nil for none): its keys are append-only, so an
// entry whose device left the flasher list is kept as retired.
func Generate(s Snapshot, o Overrides, prev *hardware.Catalogue) (hardware.Catalogue, Diff, error) {
	var d Diff
	used := map[string]bool{}
	byKey := map[string]hardware.Entry{}
	for _, dev := range s.Devices {
		ov, ok := o.Devices[dev.Name]
		if !ok {
			return hardware.Catalogue{}, d, fmt.Errorf("flasher device %q has no override: add its key (and MCU, radio, aliases) to %s", dev.Name, OverridesFile)
		}
		used[dev.Name] = true
		e, err := buildEntry(dev, ov, s.Makers, o.Makers)
		if err != nil {
			return hardware.Catalogue{}, d, fmt.Errorf("%q: %w", dev.Name, err)
		}
		if _, dup := byKey[e.Key]; dup {
			return hardware.Catalogue{}, d, fmt.Errorf("%q: duplicate key %q", dev.Name, e.Key)
		}
		byKey[e.Key] = e
	}
	var unused []string
	for name := range o.Devices {
		if !used[name] {
			unused = append(unused, name)
		}
	}
	if len(unused) > 0 {
		sort.Strings(unused)
		return hardware.Catalogue{}, d, fmt.Errorf("overrides for devices the flasher does not list: %q", unused)
	}

	prevByKey := map[string]hardware.Entry{}
	if prev != nil {
		for _, e := range prev.Entries {
			if e.Key == hardware.OtherKey {
				continue
			}
			prevByKey[e.Key] = e
			if _, ok := byKey[e.Key]; !ok {
				if !e.Retired {
					d.Retired = append(d.Retired, e.Key)
				}
				e.Retired = true
				byKey[e.Key] = e
			}
		}
	}
	keys := make([]string, 0, len(byKey))
	for k := range byKey {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	entries := make([]hardware.Entry, 0, len(keys)+1)
	for _, k := range keys {
		e := byKey[k]
		entries = append(entries, e)
		p, had := prevByKey[k]
		switch {
		case !had:
			d.Added = append(d.Added, k)
		case p.Name != e.Name:
			d.Renamed = append(d.Renamed, fmt.Sprintf("%s: %q → %q", k, p.Name, e.Name))
		}
		if had {
			for _, c := range []struct{ field, from, to string }{
				{"maker", p.Maker, e.Maker}, {"group", p.Group, e.Group}, {"mcu", p.MCU, e.MCU}, {"radio", p.Radio, e.Radio},
				{"repeaterCapable", fmt.Sprint(p.RepeaterCapable), fmt.Sprint(e.RepeaterCapable)},
				{"retired", fmt.Sprint(p.Retired), fmt.Sprint(e.Retired)},
				{"aliases", strings.Join(p.Aliases, "|"), strings.Join(e.Aliases, "|")},
				{"kits", kitsSummary(p.Kits), kitsSummary(e.Kits)},
			} {
				if c.from != c.to && !(c.field == "retired" && e.Retired) { // a retirement is listed under retired
					d.Changed = append(d.Changed, fmt.Sprintf("%s: %s %s → %s", k, c.field, c.from, c.to))
				}
			}
		}
	}
	entries = append(entries, hardware.Entry{Key: hardware.OtherKey, Name: hardware.OtherName, Group: hardware.GroupOther, RepeaterCapable: true})
	c := hardware.Catalogue{Source: hardware.FlasherSource, Entries: entries}
	c.Version = hardware.ContentVersion(c.Source, c.Entries)
	return c, d, nil
}

func buildEntry(dev SnapshotDevice, ov Override, flasherMakers, extraMakers map[string]string) (hardware.Entry, error) {
	e := hardware.Entry{Key: ov.Key, Name: dev.Name, Aliases: ov.Aliases}
	if !keyRe.MatchString(e.Key) || len(e.Key) > hardware.MaxKeyBytes || e.Key == hardware.OtherKey {
		return e, fmt.Errorf("key %q must be a slug of at most %d bytes, not %q", e.Key, hardware.MaxKeyBytes, hardware.OtherKey)
	}
	if ov.Name != "" {
		e.Name = ov.Name
	}
	e.Maker = flasherMakers[dev.Maker]
	if e.Maker == "" {
		e.Maker = extraMakers[dev.Maker]
	}
	if e.Maker == "" {
		return e, fmt.Errorf("maker %q has no display name in the flasher list or the overrides", dev.Maker)
	}
	group, ok := typeGroup[dev.Type]
	if !ok {
		return e, fmt.Errorf("unknown flasher type %q", dev.Type)
	}
	e.Group = group
	e.MCU = nameMCU(dev.Name)
	if ov.MCU != "" && e.MCU != "" && ov.MCU != e.MCU {
		return e, fmt.Errorf("override mcu %q contradicts the name (%q)", ov.MCU, e.MCU)
	}
	if e.MCU == "" {
		e.MCU = ov.MCU
	}
	// Neither the name nor a firmware variant states the chip: mcu stays
	// empty and Group carries the family, so "esp32" always means the
	// classic ESP32 chip (review PR#1047 F6).
	if g, ok := hardware.MCUGroup(e.MCU); e.MCU != "" && (!ok || g != group) {
		return e, fmt.Errorf("mcu %q does not belong to the %s group", e.MCU, group)
	}
	e.Radio = nameRadio(dev.Name)
	if ov.Radio != "" && e.Radio != "" && ov.Radio != e.Radio {
		return e, fmt.Errorf("override radio %q contradicts the name (%q)", ov.Radio, e.Radio)
	}
	if e.Radio == "" {
		e.Radio = ov.Radio
	}
	if e.Radio != "" && !oneOf(e.Radio, hardware.Radios) {
		return e, fmt.Errorf("radio %q not in %v", e.Radio, hardware.Radios)
	}
	for _, r := range dev.Roles {
		if r == "repeater" || r == "roomServer" {
			e.RepeaterCapable = true
		}
	}
	kits, err := buildKits(ov.Kits)
	if err != nil {
		return e, err
	}
	e.Kits = kits
	return e, nil
}

// buildKits checks the reviewed kits and derives each battery's Wh. A kit
// must carry only what an owner could save (antennaclaim's bounds), and
// every number needs its https source.
func buildKits(in []KitOverride) ([]hardware.Kit, error) {
	var out []hardware.Kit
	seen := map[string]bool{}
	for _, k := range in {
		if !keyRe.MatchString(k.ID) || len(k.ID) > hardware.MaxKeyBytes {
			return nil, fmt.Errorf("kit id %q must be a slug of at most %d bytes", k.ID, hardware.MaxKeyBytes)
		}
		if seen[k.ID] {
			return nil, fmt.Errorf("duplicate kit id %q", k.ID)
		}
		seen[k.ID] = true
		if strings.TrimSpace(k.Name) == "" {
			return nil, fmt.Errorf("kit %q: empty name", k.ID)
		}
		if !httpsURL(k.Source) {
			return nil, fmt.Errorf("kit %q: source %q must be an https URL of the vendor page", k.ID, k.Source)
		}
		kit := hardware.Kit{ID: k.ID, Name: k.Name, Source: k.Source}
		hasBattery := k.Cells != 0 || k.CellMah != 0 || k.CellV != 0 || k.CellVAssumed || k.CellVSource != ""
		if hasBattery {
			if k.Cells <= 0 || k.CellMah <= 0 || !(k.CellV > 0) {
				return nil, fmt.Errorf("kit %q: a battery needs cells, cellMah and cellV above 0", k.ID)
			}
			if !httpsURL(k.CellVSource) {
				return nil, fmt.Errorf("kit %q: cellVSource %q must be an https URL", k.ID, k.CellVSource)
			}
			wh := math.Round(float64(k.Cells)*float64(k.CellMah)*k.CellV/100) / 10
			if !antennaclaim.ValidBatteryWh(wh) {
				return nil, fmt.Errorf("kit %q: batteryWh %v is outside what an owner can save (0.1 to %v Wh)", k.ID, wh, antennaclaim.MaxBatteryWh)
			}
			kit.BatteryWh = &wh
			kit.Battery = &hardware.KitBattery{Cells: k.Cells, CellMah: k.CellMah, CellV: k.CellV,
				CellVAssumed: k.CellVAssumed, CellVSource: k.CellVSource}
		}
		if k.SolarW != nil {
			if !antennaclaim.ValidSolarW(*k.SolarW) {
				return nil, fmt.Errorf("kit %q: solarW %v is outside what an owner can save (0.1 to %v W)", k.ID, *k.SolarW, antennaclaim.MaxSolarW)
			}
			w := *k.SolarW
			kit.SolarW = &w
		}
		if kit.BatteryWh == nil && kit.SolarW == nil {
			return nil, fmt.Errorf("kit %q: needs a battery or a solar panel in the box", k.ID)
		}
		out = append(out, kit)
	}
	return out, nil
}

func httpsURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && u.Scheme == "https" && u.Host != ""
}

// kitsSummary is the review diff's text of an entry's kits, e.g.
// "p1 (5 W)|p1-pro (48.2 Wh, 5 W)".
func kitsSummary(kits []hardware.Kit) string {
	parts := make([]string, 0, len(kits))
	for _, k := range kits {
		var v []string
		if k.BatteryWh != nil {
			v = append(v, fmt.Sprintf("%v Wh", *k.BatteryWh))
		}
		if k.SolarW != nil {
			v = append(v, fmt.Sprintf("%v W", *k.SolarW))
		}
		parts = append(parts, k.ID+" ("+strings.Join(v, ", ")+")")
	}
	return strings.Join(parts, "|")
}

// CheckSnapshot compares the vendored snapshot with a fetched one, device
// by device in the fetched order, then the removed ones; nil when equal.
func CheckSnapshot(vendored, fetched Snapshot) []string {
	old := map[string]SnapshotDevice{}
	for _, dv := range vendored.Devices {
		old[dv.Name] = dv
	}
	var lines []string
	var changed []string
	now := map[string]bool{}
	for _, dv := range fetched.Devices {
		now[dv.Name] = true
		p, ok := old[dv.Name]
		if !ok {
			lines = append(lines, fmt.Sprintf("added: %q (%s, %s)", dv.Name, dv.Maker, dv.Type))
			continue
		}
		if p.Maker != dv.Maker || p.Type != dv.Type {
			changed = append(changed, fmt.Sprintf("changed: %q: maker/type %s/%s → %s/%s", dv.Name, p.Maker, p.Type, dv.Maker, dv.Type))
		}
		if strings.Join(p.Roles, " ") != strings.Join(dv.Roles, " ") {
			changed = append(changed, fmt.Sprintf("changed: %q: roles %v → %v", dv.Name, p.Roles, dv.Roles))
		}
	}
	for _, dv := range vendored.Devices {
		if !now[dv.Name] {
			lines = append(lines, fmt.Sprintf("removed: %q (%s, %s)", dv.Name, dv.Maker, dv.Type))
		}
	}
	var makers []string
	for k, v := range fetched.Makers {
		if vendored.Makers[k] != v {
			makers = append(makers, fmt.Sprintf("changed: maker %q: %q → %q", k, vendored.Makers[k], v))
		}
	}
	for k, v := range vendored.Makers {
		if _, ok := fetched.Makers[k]; !ok {
			makers = append(makers, fmt.Sprintf("changed: maker %q: %q → removed", k, v))
		}
	}
	sort.Strings(makers)
	return append(append(lines, changed...), makers...)
}

// MarshalCatalogue is catalogue.json's canonical bytes.
func MarshalCatalogue(c hardware.Catalogue) []byte { return marshal(c) }

// MarshalSnapshot is flasher-devices.json's canonical bytes.
func MarshalSnapshot(s Snapshot) []byte { return marshal(s) }

func marshal(v interface{}) []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		panic(err)
	}
	return b.Bytes()
}

type inputs struct {
	snapshot  Snapshot
	overrides Overrides
	prev      *hardware.Catalogue
	prevRaw   []byte
}

// loadInputs reads the vendored snapshot, the overrides and the current
// catalogue from dir; a missing snapshot or catalogue reads as none.
func loadInputs(dir string) (inputs, error) {
	var in inputs
	if raw, err := os.ReadFile(filepath.Join(dir, SnapshotFile)); err == nil {
		if err := json.Unmarshal(raw, &in.snapshot); err != nil {
			return in, fmt.Errorf("%s: %w", SnapshotFile, err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return in, err
	}
	raw, err := os.ReadFile(filepath.Join(dir, OverridesFile))
	if err != nil {
		return in, err
	}
	if err := json.Unmarshal(raw, &in.overrides); err != nil {
		return in, fmt.Errorf("%s: %w", OverridesFile, err)
	}
	if raw, err := os.ReadFile(filepath.Join(dir, CatalogueFile)); err == nil {
		var c hardware.Catalogue
		if err := json.Unmarshal(raw, &c); err != nil {
			return in, fmt.Errorf("%s: %w", CatalogueFile, err)
		}
		in.prev, in.prevRaw = &c, raw
	} else if !errors.Is(err, os.ErrNotExist) {
		return in, err
	}
	return in, nil
}

// readFlasher reads the flasher list from a file or an https URL.
func readFlasher(src string) ([]byte, error) {
	if strings.HasPrefix(src, "https://") {
		client := &http.Client{Timeout: 30 * time.Second}
		resp, err := client.Get(src)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("GET %s: %s", src, resp.Status)
		}
		return readBounded(resp.Body)
	}
	f, err := os.Open(src)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return readBounded(f)
}

func readBounded(r io.Reader) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(r, maxFlasherBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > maxFlasherBytes {
		return nil, fmt.Errorf("flasher list is over %d bytes", maxFlasherBytes)
	}
	return raw, nil
}

// writeAtomic writes data to path through a temporary file and a rename.
func writeAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("gen", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("dir", "hardware", "the hardware package directory")
	flasher := fs.String("flasher", "", "the flasher config.json, a file or an https URL (default: the vendored snapshot)")
	check := fs.Bool("check", false, "compare -flasher with the vendored snapshot and exit 1 on a difference; writes nothing")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	fail := func(err error) int {
		fmt.Fprintf(stderr, "gen: %v\n", err)
		return 1
	}
	var fetched *Snapshot
	if *flasher != "" {
		raw, err := readFlasher(*flasher)
		if err != nil {
			return fail(err)
		}
		s, err := Trim(raw)
		if err != nil {
			return fail(err)
		}
		fetched = &s
	}
	if *check {
		if fetched == nil {
			return fail(errors.New("-check needs -flasher"))
		}
		raw, err := os.ReadFile(filepath.Join(*dir, SnapshotFile))
		if err != nil {
			return fail(err)
		}
		var vendored Snapshot
		if err := json.Unmarshal(raw, &vendored); err != nil {
			return fail(fmt.Errorf("%s: %w", SnapshotFile, err))
		}
		lines := CheckSnapshot(vendored, *fetched)
		if len(lines) == 0 {
			fmt.Fprintf(stdout, "the flasher list matches %s (%d devices)\n", SnapshotFile, len(vendored.Devices))
			return 0
		}
		fmt.Fprintf(stdout, "the flasher list differs from %s; run `go run ./hardware/gen -flasher %s` from internal/channelregistry and review the diff:\n", SnapshotFile, hardware.FlasherURL)
		for _, l := range lines {
			fmt.Fprintln(stdout, l)
		}
		return 1
	}
	in, err := loadInputs(*dir)
	if err != nil {
		return fail(err)
	}
	if fetched != nil {
		in.snapshot = *fetched
	}
	if len(in.snapshot.Devices) == 0 {
		return fail(fmt.Errorf("no %s: pass -flasher", SnapshotFile))
	}
	c, d, err := Generate(in.snapshot, in.overrides, in.prev)
	if err != nil {
		return fail(err)
	}
	if err := writeAtomic(filepath.Join(*dir, SnapshotFile), MarshalSnapshot(in.snapshot)); err != nil {
		return fail(err)
	}
	if err := writeAtomic(filepath.Join(*dir, CatalogueFile), MarshalCatalogue(c)); err != nil {
		return fail(err)
	}
	fmt.Fprint(stdout, d.String())
	return 0
}

func oneOf(s string, list []string) bool {
	for _, v := range list {
		if s == v {
			return true
		}
	}
	return false
}

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }
