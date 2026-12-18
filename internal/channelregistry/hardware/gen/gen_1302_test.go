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

// #1302 M2 — kits: what ships in the box with a device (the battery and the
// solar panel), from a cited vendor source. The generator derives batteryWh
// from the cells and refuses a kit an owner could not save.

func p64(v float64) *float64 { return &v }

// fixtureKit1302 is the kit testdata/overrides.json puts on the RAK 4631:
// 1 × 3200 mAh × 3.6 V = 11.52 Wh, served on the 0.1 grid as 11.5.
func fixtureKit1302() hardware.Kit {
	return hardware.Kit{
		ID: "solar-kit", Name: "Solar kit (1 × 3200 mAh)",
		BatteryWh: p64(11.5), SolarW: p64(2.5),
		Battery: &hardware.KitBattery{Cells: 1, CellMah: 3200, CellV: 3.6, CellVSource: "https://example.org/cell"},
		Source:  "https://example.org/kit",
	}
}

// withKits returns o with the RAK 4631's kits replaced; the slice is new,
// so cloneOverrides' shared backing array is never written.
func withKits(o Overrides, kits ...KitOverride) Overrides {
	out := cloneOverrides(o)
	ov := out.Devices["RAK WisBlock / WisMesh (RAK 4631)"]
	ov.Kits = append([]KitOverride(nil), kits...)
	out.Devices["RAK WisBlock / WisMesh (RAK 4631)"] = ov
	return out
}

func fixtureKitOverride(t *testing.T) KitOverride {
	t.Helper()
	_, o := fixtureInputs(t)
	kits := o.Devices["RAK WisBlock / WisMesh (RAK 4631)"].Kits
	if len(kits) != 1 {
		t.Fatalf("fixture kits %+v, want one", kits)
	}
	return kits[0]
}

// The kit is carried through with its derived Wh; an entry without kits
// has no "kits" key at all, so its JSON is what it was before #1302.
func TestGen1302_KitsCarriedThrough(t *testing.T) {
	s, o := fixtureInputs(t)
	c, _, err := Generate(s, o, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := entry(c, "rak-4631").Kits; !reflect.DeepEqual(got, []hardware.Kit{fixtureKit1302()}) {
		t.Fatalf("rak-4631 kits %s", mustJSON(t, got))
	}
	plain, err := json.Marshal(entry(c, "heltec-v3"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(plain), "kits") {
		t.Fatalf("an entry without kits serves a kits key: %s", plain)
	}
	kit, _ := json.Marshal(entry(c, "rak-4631").Kits[0])
	want := `{"id":"solar-kit","name":"Solar kit (1 × 3200 mAh)","batteryWh":11.5,"solarW":2.5,` +
		`"battery":{"cells":1,"cellMah":3200,"cellV":3.6,"cellVSource":"https://example.org/cell"},"source":"https://example.org/kit"}`
	if string(kit) != want {
		t.Fatalf("kit JSON\n%s\nwant\n%s", kit, want)
	}
	// A panel-only kit has no battery and no batteryWh.
	pv := KitOverride{ID: "panel", Name: "Panel only", SolarW: p64(5), Source: "https://example.org/kit"}
	c, _, err = Generate(s, withKits(o, pv), nil)
	if err != nil {
		t.Fatal(err)
	}
	k := entry(c, "rak-4631").Kits
	if len(k) != 1 || k[0].BatteryWh != nil || k[0].Battery != nil || k[0].SolarW == nil || *k[0].SolarW != 5 {
		t.Fatalf("panel-only kit %s", mustJSON(t, k))
	}
}

// The real overrides: the SenseCAP Solar Node P1 carries the two kits of
// the approved plan on #1300 (D1–D3), and no other entry has one.
// P1-Pro: 4 × 3350 mAh at 3.6 V = 48.24 → 48.2 Wh, and a 5 W panel.
func TestGen1302_SenseCAPP1Kits(t *testing.T) {
	in, err := loadInputs("..")
	if err != nil {
		t.Fatal(err)
	}
	c, _, err := Generate(in.snapshot, in.overrides, in.prev)
	if err != nil {
		t.Fatal(err)
	}
	want := []hardware.Kit{
		{ID: "p1", Name: "P1 (panel only, bring your own cells)", SolarW: p64(5),
			Source: "https://www.seeedstudio.com/SenseCAP-Solar-Node-P1-for-Meshtastic-LoRa-p-6425.html"},
		{ID: "p1-pro", Name: "P1-Pro (4 × 18650 included)", BatteryWh: p64(48.2), SolarW: p64(5),
			Battery: &hardware.KitBattery{Cells: 4, CellMah: 3350, CellV: 3.6, CellVAssumed: true,
				CellVSource: "https://wiki.seeedstudio.com/get_started_with_meshtastic_solar_node/"},
			Source: "https://www.seeedstudio.com/SenseCAP-Solar-Node-P1-Pro-for-Meshcore-p-6741.html"},
	}
	if got := entry(c, "seeed-sensecap-solar-p1").Kits; !reflect.DeepEqual(got, want) {
		t.Fatalf("P1 kits\n%s\nwant\n%s", mustJSON(t, got), mustJSON(t, want))
	}
	for _, e := range c.Entries {
		if e.Key != "seeed-sensecap-solar-p1" && len(e.Kits) > 0 {
			t.Errorf("%s has kits %s; only the P1 has a vendor-cited kit (plan D3)", e.Key, mustJSON(t, e.Kits))
		}
	}
}

// Generate refuses a kit an owner could not save, or one without a source,
// and writes nothing. The bounds are antennaclaim's, not copies.
func TestGen1302_KitRefusals(t *testing.T) {
	s, o := fixtureInputs(t)
	base := fixtureKitOverride(t)
	for name, tc := range map[string]struct {
		mod  func(*KitOverride)
		want string // a substring of the error; "" means accepted
	}{
		"battery 5000.1 Wh":         {func(k *KitOverride) { k.Cells, k.CellMah, k.CellV = 1, 1000, 5000.1 }, "batteryWh"},
		"battery 5000 Wh":           {func(k *KitOverride) { k.Cells, k.CellMah, k.CellV = 1, 1000, 5000 }, ""},
		"battery rounds to 0 Wh":    {func(k *KitOverride) { k.Cells, k.CellMah, k.CellV = 1, 10, 3.6 }, "batteryWh"},
		"battery 0.1 Wh":            {func(k *KitOverride) { k.Cells, k.CellMah, k.CellV = 1, 28, 3.6 }, ""},
		"solar 0 W":                 {func(k *KitOverride) { k.SolarW = p64(0) }, "solarW"},
		"solar -1 W":                {func(k *KitOverride) { k.SolarW = p64(-1) }, "solarW"},
		"solar 500.1 W":             {func(k *KitOverride) { k.SolarW = p64(500.1) }, "solarW"},
		"solar 0.05 W (off grid)":   {func(k *KitOverride) { k.SolarW = p64(0.05) }, "solarW"},
		"solar 500 W":               {func(k *KitOverride) { k.SolarW = p64(500) }, ""},
		"no source":                 {func(k *KitOverride) { k.Source = "" }, "source"},
		"http source":               {func(k *KitOverride) { k.Source = "http://example.org/kit" }, "source"},
		"source without a host":     {func(k *KitOverride) { k.Source = "https://" }, "source"},
		"source not a URL":          {func(k *KitOverride) { k.Source = "Seeed wiki" }, "source"},
		"id not a slug":             {func(k *KitOverride) { k.ID = "P1_Pro" }, "id"},
		"empty id":                  {func(k *KitOverride) { k.ID = "" }, "id"},
		"empty name":                {func(k *KitOverride) { k.Name = " " }, "name"},
		"neither battery nor panel": {func(k *KitOverride) { *k = KitOverride{ID: k.ID, Name: k.Name, Source: k.Source} }, "battery or a solar"},
		"cells without mAh":         {func(k *KitOverride) { k.CellMah = 0 }, "battery"},
		"cells without a voltage":   {func(k *KitOverride) { k.CellV = 0 }, "battery"},
		"negative cells":            {func(k *KitOverride) { k.Cells = -4 }, "battery"},
		"voltage without a source":  {func(k *KitOverride) { k.CellVSource = "" }, "cellVSource"},
		"voltage source not https":  {func(k *KitOverride) { k.CellVSource = "ftp://example.org/cell" }, "cellVSource"},
		"assumed without a battery": {func(k *KitOverride) { k.Cells, k.CellMah, k.CellV, k.CellVSource, k.CellVAssumed = 0, 0, 0, "", true }, "battery"},
	} {
		k := base
		tc.mod(&k)
		_, _, err := Generate(s, withKits(o, k), nil)
		switch {
		case tc.want == "" && err != nil:
			t.Errorf("%s: refused: %v", name, err)
		case tc.want != "" && err == nil:
			t.Errorf("%s: accepted", name)
		case tc.want != "" && !strings.Contains(err.Error(), tc.want):
			t.Errorf("%s: error %q lacks %q", name, err, tc.want)
		case tc.want != "" && !strings.Contains(err.Error(), "RAK 4631"):
			t.Errorf("%s: error %q does not name the device", name, err)
		}
	}
	dup := base
	if _, _, err := Generate(s, withKits(o, base, dup), nil); err == nil || !strings.Contains(err.Error(), "duplicate kit") {
		t.Fatalf("duplicate kit id: %v", err)
	}
}

// A kit change is reported in the review diff; a failed run writes nothing.
func TestGen1302_KitDiffAndFailedRunWritesNothing(t *testing.T) {
	s, o := fixtureInputs(t)
	prev, _, err := Generate(s, withKits(o), nil)
	if err != nil {
		t.Fatal(err)
	}
	_, d, err := Generate(s, o, &prev)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(d.Changed, ","); got != "rak-4631: kits  → solar-kit (11.5 Wh, 2.5 W)" {
		t.Fatalf("changed %q", got)
	}
	k := fixtureKitOverride(t)
	k.SolarW = p64(3)
	cur, _, _ := Generate(s, o, nil)
	if _, d, _ = Generate(s, withKits(o, k), &cur); strings.Join(d.Changed, ",") != "rak-4631: kits solar-kit (11.5 Wh, 2.5 W) → solar-kit (11.5 Wh, 3 W)" {
		t.Fatalf("changed %q", d.Changed)
	}

	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, OverridesFile), readFixture(t, "overrides.json"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errb bytes.Buffer
	if code := run([]string{"-dir", dir, "-flasher", filepath.Join("testdata", "flasher-raw.json")}, &out, &errb); code != 0 {
		t.Fatalf("exit %d: %s", code, errb.String())
	}
	first, _ := os.ReadFile(filepath.Join(dir, CatalogueFile))
	if !bytes.Contains(first, []byte(`"batteryWh": 11.5`)) {
		t.Fatalf("catalogue lacks the kit:\n%s", first)
	}
	bad := strings.Replace(string(readFixture(t, "overrides.json")), `"solarW": 2.5`, `"solarW": 0`, 1)
	if err := os.WriteFile(filepath.Join(dir, OverridesFile), []byte(bad), 0o644); err != nil {
		t.Fatal(err)
	}
	if code := run([]string{"-dir", dir}, &out, &errb); code != 1 || !strings.Contains(errb.String(), "solarW") {
		t.Fatalf("bad kit: exit %d, %q", code, errb.String())
	}
	if again, _ := os.ReadFile(filepath.Join(dir, CatalogueFile)); !bytes.Equal(first, again) {
		t.Fatal("a refused kit rewrote the catalogue")
	}
}

func mustJSON(t *testing.T, v interface{}) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
