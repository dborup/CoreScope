package hardware

import (
	"bufio"
	"bytes"
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"testing"
)

// #1017 M1 — the hardware catalogue's invariants. The catalogue is generated
// (gen/) from the vendored flasher snapshot and the reviewed overrides; these
// tests hold for whatever the generator wrote.

func TestCatalogue1017_EntriesAreWellFormed(t *testing.T) {
	keyRe := regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	seen := map[string]bool{}
	groups := map[string]int{}
	for i, e := range All() {
		if !keyRe.MatchString(e.Key) || len(e.Key) > MaxKeyBytes {
			t.Errorf("entry %d: key %q is not a slug of at most %d bytes", i, e.Key, MaxKeyBytes)
		}
		if seen[e.Key] {
			t.Errorf("duplicate key %q", e.Key)
		}
		seen[e.Key] = true
		if e.Name == "" {
			t.Errorf("%s: empty name", e.Key)
		}
		if !oneOf(e.Group, Groups) {
			t.Errorf("%s: group %q not in %v", e.Key, e.Group, Groups)
		}
		groups[e.Group]++
		if e.Key == OtherKey {
			continue
		}
		if e.Maker == "" {
			t.Errorf("%s: empty maker", e.Key)
		}
		// The group follows the flasher type, and the MCU must agree with it.
		// Only a device the picker does not offer may leave the chip unknown.
		if e.MCU == "" && e.RepeaterCapable {
			t.Errorf("%s: a repeater-capable device needs its mcu", e.Key)
		}
		if g, ok := mcuGroup[e.MCU]; e.MCU != "" && (!ok || g != e.Group) {
			t.Errorf("%s: mcu %q does not belong to group %q", e.Key, e.MCU, e.Group)
		}
		if e.Radio != "" && !oneOf(e.Radio, Radios) {
			t.Errorf("%s: radio %q not in %v", e.Key, e.Radio, Radios)
		}
	}
	if groups[GroupESP] == 0 || groups[GroupNRF] == 0 || groups[GroupOther] == 0 {
		t.Errorf("group counts %v: every group must be present", groups)
	}
}

// The catalogue holds one live entry per device of the vendored flasher
// snapshot, repeater-capable exactly when the snapshot ships a repeater or
// room server build; `other` comes on top and sits last. The counts come
// from flasher-devices.json, not constants, so a regular generator run
// (a device added or retired) stays green (review PR#1047 F7).
func TestCatalogue1017_CountsAndOther(t *testing.T) {
	raw, err := os.ReadFile("flasher-devices.json")
	if err != nil {
		t.Fatal(err)
	}
	var snap struct {
		Devices []struct {
			Roles []string `json:"roles"`
		} `json:"devices"`
	}
	if err := json.Unmarshal(raw, &snap); err != nil {
		t.Fatal(err)
	}
	wantFlasher, wantPicker := len(snap.Devices), 0
	for _, d := range snap.Devices {
		for _, r := range d.Roles {
			if r == "repeater" || r == "roomServer" {
				wantPicker++
				break
			}
		}
	}
	// The snapshot of 2026-11-28: a floor, so an emptied snapshot fails.
	if wantFlasher < 70 || wantPicker < 60 {
		t.Fatalf("flasher snapshot has %d devices, %d repeater-capable; want at least 70 and 60", wantFlasher, wantPicker)
	}
	all := All()
	last := all[len(all)-1]
	if last.Key != OtherKey || last.Group != GroupOther || !last.RepeaterCapable || last.Retired {
		t.Fatalf("last entry %+v, want the repeater-capable `other`", last)
	}
	picker, flasher := 0, 0
	for _, e := range all {
		if e.Retired || e.Key == OtherKey {
			continue
		}
		flasher++
		if e.RepeaterCapable {
			picker++
		}
	}
	if flasher != wantFlasher || picker != wantPicker {
		t.Fatalf("flasher devices %d (want %d), repeater-capable %d (want %d)", flasher, wantFlasher, picker, wantPicker)
	}
	if got := len(Picker()); got != wantPicker+1 {
		t.Fatalf("Picker() has %d entries, want %d + other", got, wantPicker)
	}
	for _, e := range Picker() {
		if !e.RepeaterCapable || e.Retired {
			t.Fatalf("Picker() offers %+v", e)
		}
	}
}

// A retired device leaves the picker but keeps its key. The live catalogue
// has no retired entry yet, so this runs index() on a synthetic list
// (review PR#1047 F3).
func TestIndex1017_PickerExcludesRetired(t *testing.T) {
	ix := index([]Entry{
		{Key: "live-rep", RepeaterCapable: true},
		{Key: "old-rep", RepeaterCapable: true, Retired: true, Aliases: []string{"Old Rep"}},
		{Key: "companion-only"},
		{Key: OtherKey, RepeaterCapable: true},
	})
	var keys []string
	for _, e := range ix.picker {
		keys = append(keys, e.Key)
	}
	if got := strings.Join(keys, " "); got != "live-rep "+OtherKey {
		t.Fatalf("picker %q, want %q", got, "live-rep "+OtherKey)
	}
	if _, ok := ix.byKey["old-rep"]; !ok {
		t.Fatal("a retired key must stay valid")
	}
	if ix.byAlias[NormalizeModel("Old Rep")] != "old-rep" {
		t.Fatal("a retired entry's aliases must still match")
	}
}

// Every alias normalises to exactly one key, and no alias of one key is the
// normalised form of another key's alias.
func TestCatalogue1017_AliasesBelongToOneKey(t *testing.T) {
	owner := map[string]string{}
	n := 0
	for _, e := range All() {
		for _, a := range e.Aliases {
			n++
			na := NormalizeModel(a)
			if na == "" {
				t.Errorf("%s: empty alias", e.Key)
			}
			if prev, ok := owner[na]; ok && prev != e.Key {
				t.Errorf("alias %q belongs to %s and %s", a, prev, e.Key)
			}
			owner[na] = e.Key
		}
	}
	if n < 10 {
		t.Fatalf("%d aliases, want at least the 10 prod observer strings", n)
	}
}

// keys.golden is append-only: a key once published is never dropped or
// renamed (a retired device keeps its entry), and every catalogue key is in
// the golden list, so a new key is added on purpose.
func TestCatalogue1017_KeysAppendOnly(t *testing.T) {
	f, err := os.Open("keys.golden")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	golden := map[string]bool{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if k := strings.TrimSpace(sc.Text()); k != "" && !strings.HasPrefix(k, "#") {
			golden[k] = true
		}
	}
	for k := range golden {
		if _, ok := Lookup(k); !ok {
			t.Errorf("golden key %q is gone from the catalogue (keys are append-only: retire, never drop)", k)
		}
	}
	for _, e := range All() {
		if !golden[e.Key] {
			t.Errorf("key %q is not in keys.golden: append it there in the same change", e.Key)
		}
	}
}

// The version is a hash of the entries and the source, so a hand edit of
// catalogue.json that skips the generator is caught.
func TestCatalogue1017_VersionIsContentHash(t *testing.T) {
	raw, err := os.ReadFile("catalogue.json")
	if err != nil {
		t.Fatal(err)
	}
	var c Catalogue
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	if want := ContentVersion(c.Source, c.Entries); c.Version != want || Version() != want {
		t.Fatalf("version %q (served %q), want the content hash %q", c.Version, Version(), want)
	}
	if !regexp.MustCompile(`^[0-9a-f]{16}$`).MatchString(Version()) {
		t.Fatalf("version %q is not 16 hex", Version())
	}
	// The flasher is credited as the source.
	if s := CatalogueSource(); s.URL != FlasherURL || !strings.Contains(s.Name, "flasher") {
		t.Fatalf("source %+v must credit the MeshCore flasher", s)
	}
	// Changing one entry changes the hash.
	c.Entries[0].Name += "x"
	if ContentVersion(c.Source, c.Entries) == c.Version {
		t.Fatal("the version does not depend on the entries")
	}
}

// Lookup, Valid: every key, retired keys and `other`, nothing else.
func TestCatalogue1017_LookupAndValid(t *testing.T) {
	for _, e := range All() {
		if got, ok := Lookup(e.Key); !ok || got.Key != e.Key {
			t.Fatalf("Lookup(%q) = %+v, %v", e.Key, got, ok)
		}
		if !Valid(e.Key) {
			t.Fatalf("Valid(%q) = false", e.Key)
		}
	}
	for _, k := range []string{"", "Heltec-v3", "heltec-v3 ", "heltec", "nope", strings.Repeat("a", 41)} {
		if Valid(k) {
			t.Errorf("Valid(%q) = true", k)
		}
	}
	if !Valid(OtherKey) {
		t.Fatal("other must be valid")
	}
	// A retired entry stays valid: an approved claim must not turn invalid
	// when the flasher drops its device.
	withRetired := index(append(All(), Entry{Key: "gone-board", Name: "Gone", Maker: "X", Group: GroupESP, MCU: "esp32", Retired: true}))
	if _, ok := withRetired.byKey["gone-board"]; !ok {
		t.Fatal("a retired entry is not indexed")
	}
}

// The ten observer model strings seen on prod (2026-11-28) map to their key;
// the ambiguous ones to their most common board (owner decision 3). The
// firmware default "Generic ESP32" maps to nothing.
func TestMatch1017_ProdObserverStrings(t *testing.T) {
	for model, want := range map[string]string{
		"Heltec V3":              "heltec-v3",
		"Heltec V4.3 OLED":       "heltec-v4",
		"Heltec V4 OLED":         "heltec-v4",
		"Xiao S3 WIO":            "seeed-xiao-s3-wio",
		"Heltec V4 R8 OLED":      "heltec-v4-r8",
		"LilyGo T-Beam":          "lilygo-t-beam-sx1262",
		"Heltec Tracker V2":      "heltec-wireless-tracker-v2",
		"Station G2":             "uniteng-station-g2",
		"LILYGO T-LoRa V2.1-1.6": "lilygo-lora32-v2-1",
		"Seeed Wio Tracker L1":   "seeed-wio-tracker-l1-pro",
		// Matching folds case and collapses and trims spaces.
		"  heltec   v3 ": "heltec-v3",
		"HELTEC V4 OLED": "heltec-v4",
		// No match.
		"Generic ESP32": "",
		"":              "",
		"Heltec":        "",
		"Heltec V3x":    "",
	} {
		if got := Match(model); got != want {
			t.Errorf("Match(%q) = %q, want %q", model, got, want)
		}
	}
}

// The catalogue the package serves is the embedded file, byte for byte.
func TestCatalogue1017_EmbeddedIsTheFile(t *testing.T) {
	raw, err := os.ReadFile("catalogue.json")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(raw, catalogueJSON) {
		t.Fatal("the embedded catalogue differs from catalogue.json")
	}
}

// Match normalises ASCII models like NormalizeModel, and without an
// allocation (it runs once per observer in GET /api/observers).
func TestMatch1017_FastPathAgreesAndDoesNotAllocate(t *testing.T) {
	for _, s := range []string{"Heltec V3", "  heltec \t V3\n", "HELTEC V4.3 OLED", "x", " ", "\t\t", "Generic ESP32",
		strings.Repeat("a", 64), strings.Repeat("a", 65), strings.Repeat("a ", 32), "Ærø V3", "heltec v3", "a\x00b"} {
		var buf [64]byte
		n, ok := normalizeASCII(s, &buf)
		if !ok {
			continue
		}
		if got, want := string(buf[:n]), NormalizeModel(s); got != want {
			t.Errorf("normalizeASCII(%q) = %q, NormalizeModel = %q", s, got, want)
		}
	}
	if _, ok := normalizeASCII(strings.Repeat("a", 65), new([64]byte)); ok {
		t.Error("a 65-byte model fits a 64-byte buffer")
	}
	if Match(strings.Repeat("a", 70)) != "" || Match("Ærø") != "" {
		t.Error("slow path matched garbage")
	}
	if a := testing.AllocsPerRun(1000, func() { Match("Heltec V4.3 OLED") }); a != 0 {
		t.Fatalf("Match allocates %.0f times per call", a)
	}
}
