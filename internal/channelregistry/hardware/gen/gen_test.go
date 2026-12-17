package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// #1017 M1 — the catalogue generator and the weekly flasher check.

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func fixtureInputs(t *testing.T) (Snapshot, Overrides) {
	t.Helper()
	s, err := Trim(readFixture(t, "flasher-raw.json"))
	if err != nil {
		t.Fatal(err)
	}
	var o Overrides
	if err := json.Unmarshal(readFixture(t, "overrides.json"), &o); err != nil {
		t.Fatal(err)
	}
	return s, o
}

// Trim keeps maker, name, type and the sorted, de-duplicated roles, and the
// maker display names; nothing else of the 138 KB original.
func TestGen1017_Trim(t *testing.T) {
	s, _ := fixtureInputs(t)
	want := Snapshot{
		Makers: map[string]string{"heltec": "Heltec", "rak": "RAK Wireless"},
		Devices: []SnapshotDevice{
			{Maker: "heltec", Name: "Heltec v3", Type: "esp32", Roles: []string{"companionBle", "repeater"}},
			{Maker: "rak", Name: "RAK WisBlock / WisMesh (RAK 4631)", Type: "nrf52", Roles: []string{"roomServer"}},
			{Maker: "acme", Name: "Acme Pager S3", Type: "esp32", Roles: []string{"gui"}},
		},
	}
	if !reflect.DeepEqual(s, want) {
		t.Fatalf("Trim = %+v\nwant %+v", s, want)
	}
	if _, err := Trim([]byte(`{"device": []}`)); err == nil {
		t.Fatal("an empty device list must be refused")
	}
	if _, err := Trim([]byte(`{"device": [{"maker": "x", "name": "", "type": "esp32"}]}`)); err == nil {
		t.Fatal("a device without a name must be refused")
	}
	if _, err := Trim([]byte(`{"device": [{"maker":"x","name":"A","type":"esp32"},{"maker":"x","name":"A","type":"esp32"}]}`)); err == nil {
		t.Fatal("a duplicate device name must be refused")
	}
}

// Fixture → catalogue: every field from its source.
func TestGen1017_FixtureToCatalogue(t *testing.T) {
	s, o := fixtureInputs(t)
	c, d, err := Generate(s, o, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := []hardware.Entry{
		// name states the S3; the flasher has no maker name, the override gives it.
		{Key: "acme-pager-s3", Name: "Acme Pager S3", Maker: "Acme", Group: "esp", MCU: "esp32-s3"},
		{Key: "heltec-v3", Name: "Heltec v3", Maker: "Heltec", Group: "esp", MCU: "esp32-s3", Radio: "SX1262",
			RepeaterCapable: true, Aliases: []string{"Heltec V3"}},
		// a room server counts as repeater capable.
		{Key: "rak-4631", Name: "RAK WisBlock / WisMesh (RAK 4631)", Maker: "RAK Wireless", Group: "nrf", MCU: "nrf52840",
			Radio: "SX1262", RepeaterCapable: true, Kits: []hardware.Kit{fixtureKit1302()}},
		{Key: "other", Name: hardware.OtherName, Group: "other", RepeaterCapable: true},
	}
	if !reflect.DeepEqual(c.Entries, want) {
		t.Fatalf("entries\n%+v\nwant\n%+v", c.Entries, want)
	}
	if c.Source.URL != hardware.FlasherURL || c.Version != hardware.ContentVersion(c.Source, c.Entries) {
		t.Fatalf("source %+v version %q", c.Source, c.Version)
	}
	if strings.Join(d.Added, ",") != "acme-pager-s3,heltec-v3,rak-4631" || len(d.Retired)+len(d.Renamed)+len(d.Changed) != 0 {
		t.Fatalf("diff %+v", d)
	}
}

// The MCU and the radio come from the name where it states them, else from
// the reviewed override, else the family; a contradiction fails.
func TestGen1017_NameRules(t *testing.T) {
	for name, want := range map[string][2]string{
		"LilyGo T3 S3 (SX126x)":                  {"esp32-s3", "SX126x"},
		"Seeed Studio Xiao C3":                   {"esp32-c3", ""},
		"LilyGo T-Beam 1.2 (SX1276)":             {"", "SX1276"},
		"RPI Pico W (rp2350) + WaveShare SX1262": {"rp2350", "SX1262"},
		"Heltec WSL3":                            {"", ""},
		"ProMicro nrf52 (faketec)":               {"", ""},
	} {
		if m, r := nameMCU(name), nameRadio(name); m != want[0] || r != want[1] {
			t.Errorf("%q: mcu %q radio %q, want %q %q", name, m, r, want[0], want[1])
		}
	}
	s, o := fixtureInputs(t)
	bad := cloneOverrides(o)
	ov := bad.Devices["Acme Pager S3"]
	ov.MCU = "esp32"
	bad.Devices["Acme Pager S3"] = ov
	if _, _, err := Generate(s, bad, nil); err == nil || !strings.Contains(err.Error(), "contradicts the name") {
		t.Fatalf("an override MCU that contradicts the name: %v", err)
	}
	// Without an override MCU the chip stays unknown: no family fallback,
	// so esp32 always means the classic chip (review PR#1047 F6).
	fam := cloneOverrides(o)
	ov = fam.Devices["Heltec v3"]
	ov.MCU = ""
	fam.Devices["Heltec v3"] = ov
	c, _, err := Generate(s, fam, nil)
	if err != nil {
		t.Fatal(err)
	}
	if e := entry(c, "heltec-v3"); e.MCU != "" || e.Group != "esp" {
		t.Fatalf("mcu %q group %q, want an empty mcu in the esp group", e.MCU, e.Group)
	}
	for field, mod := range map[string]func(*Override){
		"mcu":   func(v *Override) { v.MCU = "nrf52840" }, // nRF MCU in the ESP group
		"radio": func(v *Override) { v.Radio = "CC1101" },
		"key":   func(v *Override) { v.Key = "Heltec_V3" },
		"other": func(v *Override) { v.Key = "other" },
		"long":  func(v *Override) { v.Key = strings.Repeat("a", 41) },
	} {
		bad := cloneOverrides(o)
		ov := bad.Devices["Heltec v3"]
		mod(&ov)
		bad.Devices["Heltec v3"] = ov
		if _, _, err := Generate(s, bad, nil); err == nil {
			t.Errorf("bad override %s accepted", field)
		}
	}
	dup := cloneOverrides(o)
	ov = dup.Devices["Acme Pager S3"]
	ov.Key = "heltec-v3"
	dup.Devices["Acme Pager S3"] = ov
	if _, _, err := Generate(s, dup, nil); err == nil || !strings.Contains(err.Error(), "duplicate key") {
		t.Fatalf("duplicate key: %v", err)
	}
	unk := s
	unk.Devices = append([]SnapshotDevice(nil), s.Devices...)
	unk.Devices[0].Type = "stm32"
	if _, _, err := Generate(unk, o, nil); err == nil || !strings.Contains(err.Error(), "type") {
		t.Fatalf("unknown flasher type: %v", err)
	}
}

// A new flasher device without an override fails, so a key is never
// invented; an override for a device the flasher no longer lists fails too.
func TestGen1017_MissingOverrideFails(t *testing.T) {
	s, o := fixtureInputs(t)
	miss := cloneOverrides(o)
	delete(miss.Devices, "Acme Pager S3")
	if _, _, err := Generate(s, miss, nil); err == nil || !strings.Contains(err.Error(), `"Acme Pager S3" has no override`) {
		t.Fatalf("missing override: %v", err)
	}
	stale := cloneOverrides(o)
	stale.Devices["Gone Board"] = Override{Key: "gone-board"}
	if _, _, err := Generate(s, stale, nil); err == nil || !strings.Contains(err.Error(), "Gone Board") {
		t.Fatalf("unused override: %v", err)
	}
	noMaker := cloneOverrides(o)
	noMaker.Makers = nil
	if _, _, err := Generate(s, noMaker, nil); err == nil || !strings.Contains(err.Error(), "acme") {
		t.Fatalf("missing maker name: %v", err)
	}
}

// A device that leaves the flasher list stays as retired (keys are
// append-only); a retired entry is reported once, not on every run.
func TestGen1017_Retired(t *testing.T) {
	s, o := fixtureInputs(t)
	prev, _, err := Generate(s, o, nil)
	if err != nil {
		t.Fatal(err)
	}
	s2 := s
	s2.Devices = []SnapshotDevice{s.Devices[0], s.Devices[2]} // RAK 4631 gone
	o2 := cloneOverrides(o)
	delete(o2.Devices, "RAK WisBlock / WisMesh (RAK 4631)")
	c, d, err := Generate(s2, o2, &prev)
	if err != nil {
		t.Fatal(err)
	}
	e := entry(c, "rak-4631")
	if !e.Retired || e.Name != "RAK WisBlock / WisMesh (RAK 4631)" || e.Radio != "SX1262" {
		t.Fatalf("retired entry %+v", e)
	}
	if strings.Join(d.Retired, ",") != "rak-4631" || len(d.Added) != 0 {
		t.Fatalf("diff %+v", d)
	}
	_, d2, err := Generate(s2, o2, &c)
	if err != nil {
		t.Fatal(err)
	}
	if !d2.Empty() {
		t.Fatalf("second run diff %+v, want empty", d2)
	}
	// It comes back when the flasher lists it again.
	c3, d3, err := Generate(s, o, &c)
	if err != nil {
		t.Fatal(err)
	}
	if entry(c3, "rak-4631").Retired || strings.Join(d3.Changed, ",") != "rak-4631: retired true → false" {
		t.Fatalf("returning device: %+v %+v", entry(c3, "rak-4631"), d3)
	}
}

// A renamed device keeps its key when its override follows the new name;
// a radio change is reported.
func TestGen1017_RenamedAndChanged(t *testing.T) {
	s, o := fixtureInputs(t)
	prev, _, err := Generate(s, o, nil)
	if err != nil {
		t.Fatal(err)
	}
	s2 := s
	s2.Devices = append([]SnapshotDevice(nil), s.Devices...)
	s2.Devices[0].Name = "Heltec V3 (LoRa 32)"
	o2 := cloneOverrides(o)
	ov := o2.Devices["Heltec v3"]
	delete(o2.Devices, "Heltec v3")
	ov.Radio = "SX1268"
	o2.Devices["Heltec V3 (LoRa 32)"] = ov
	c, d, err := Generate(s2, o2, &prev)
	if err != nil {
		t.Fatal(err)
	}
	if e := entry(c, "heltec-v3"); e.Name != "Heltec V3 (LoRa 32)" || e.Retired {
		t.Fatalf("renamed entry %+v", e)
	}
	if strings.Join(d.Renamed, ",") != `heltec-v3: "Heltec v3" → "Heltec V3 (LoRa 32)"` ||
		strings.Join(d.Changed, ",") != "heltec-v3: radio SX1262 → SX1268" || len(d.Added)+len(d.Retired) != 0 {
		t.Fatalf("diff %+v", d)
	}
	if !strings.Contains(d.String(), "renamed") || !strings.Contains(d.String(), "changed") {
		t.Fatalf("diff text %q", d.String())
	}
}

// Regenerating from the vendored inputs is byte-identical to the embedded
// catalogue, with an empty diff: a hand edit of catalogue.json, the
// snapshot or the overrides that skips the generator fails here.
func TestGen1017_ByteIdenticalRegeneration(t *testing.T) {
	in, err := loadInputs("..")
	if err != nil {
		t.Fatal(err)
	}
	c, d, err := Generate(in.snapshot, in.overrides, in.prev)
	if err != nil {
		t.Fatal(err)
	}
	if !d.Empty() {
		t.Fatalf("regeneration diff:\n%s", d)
	}
	if got := MarshalCatalogue(c); !bytes.Equal(got, in.prevRaw) {
		t.Fatal("regenerated catalogue.json differs from the vendored file: run `go run ./hardware/gen` from internal/channelregistry")
	}
	snap, err := os.ReadFile(filepath.Join("..", SnapshotFile))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(MarshalSnapshot(in.snapshot), snap) {
		t.Fatal("flasher-devices.json is not in the generator's canonical form")
	}
}

// The weekly CI check: a fetched flasher list with one device added and one
// removed differs from the vendored snapshot, names both, and fails.
func TestCheck1017_AddedAndRemovedDevice(t *testing.T) {
	vendored, _ := fixtureInputs(t)
	if lines := CheckSnapshot(vendored, vendored); len(lines) != 0 {
		t.Fatalf("identical lists differ: %v", lines)
	}
	fetched, err := Trim(readFixture(t, "flasher-raw-changed.json"))
	if err != nil {
		t.Fatal(err)
	}
	lines := CheckSnapshot(vendored, fetched)
	want := []string{
		`added: "Heltec v5" (heltec, esp32)`,
		`removed: "Acme Pager S3" (acme, esp32)`,
		`changed: "Heltec v3": roles [companionBle repeater] → [companionBle repeater roomServer]`,
	}
	if !reflect.DeepEqual(lines, want) {
		t.Fatalf("check lines\n%q\nwant\n%q", lines, want)
	}

	// End to end through the command, as the workflow runs it: exit 1 and the
	// lines on stdout; exit 0 against an unchanged list.
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, SnapshotFile), MarshalSnapshot(vendored), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errb bytes.Buffer
	code := run([]string{"-check", "-dir", dir, "-flasher", filepath.Join("testdata", "flasher-raw-changed.json")}, &out, &errb)
	if code != 1 || !strings.Contains(out.String(), `added: "Heltec v5"`) || !strings.Contains(out.String(), `removed: "Acme Pager S3"`) {
		t.Fatalf("check exit %d, stdout %q, stderr %q", code, out.String(), errb.String())
	}
	out.Reset()
	if code := run([]string{"-check", "-dir", dir, "-flasher", filepath.Join("testdata", "flasher-raw.json")}, &out, &errb); code != 0 {
		t.Fatalf("unchanged list: exit %d, %q %q", code, out.String(), errb.String())
	}
	// The check never writes.
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatalf("check wrote files: %v", entries)
	}
}

// The generator command writes the snapshot and the catalogue and prints the
// diff; a second run is a no-op.
func TestRun1017_WritesAndIsIdempotent(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, OverridesFile), readFixture(t, "overrides.json"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errb bytes.Buffer
	if code := run([]string{"-dir", dir, "-flasher", filepath.Join("testdata", "flasher-raw.json")}, &out, &errb); code != 0 {
		t.Fatalf("exit %d: %s", code, errb.String())
	}
	if !strings.Contains(out.String(), "added: acme-pager-s3") {
		t.Fatalf("stdout %q", out.String())
	}
	first, _ := os.ReadFile(filepath.Join(dir, CatalogueFile))
	out.Reset()
	if code := run([]string{"-dir", dir}, &out, &errb); code != 0 {
		t.Fatalf("second run exit %d: %s", code, errb.String())
	}
	second, _ := os.ReadFile(filepath.Join(dir, CatalogueFile))
	if !bytes.Equal(first, second) || !strings.Contains(out.String(), "no changes") {
		t.Fatalf("second run changed the catalogue or printed %q", out.String())
	}
	// A missing override fails without writing.
	if err := os.WriteFile(filepath.Join(dir, OverridesFile), []byte(`{"devices": {}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if code := run([]string{"-dir", dir}, &out, &errb); code != 1 || !strings.Contains(errb.String(), "has no override") {
		t.Fatalf("missing override: exit %d, %q", code, errb.String())
	}
	third, _ := os.ReadFile(filepath.Join(dir, CatalogueFile))
	if !bytes.Equal(first, third) {
		t.Fatal("a failed run rewrote the catalogue")
	}
}

func entry(c hardware.Catalogue, key string) hardware.Entry {
	for _, e := range c.Entries {
		if e.Key == key {
			return e
		}
	}
	return hardware.Entry{}
}

func cloneOverrides(o Overrides) Overrides {
	out := Overrides{Makers: map[string]string{}, Devices: map[string]Override{}}
	for k, v := range o.Makers {
		out.Makers[k] = v
	}
	for k, v := range o.Devices {
		out.Devices[k] = v
	}
	return out
}
