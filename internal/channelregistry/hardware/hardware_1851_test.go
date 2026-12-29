package hardware

import (
	"encoding/json"
	"os"
	"testing"
)

// #1851 — the flasher list of 2026-12-28 adds the Seeed Studio MeshPager X2
// (maker seeed, type esp32, GUI builds only). The generator gives it a key
// like every other device: name and maker as the flasher states them, the
// ESP32 family from the type, and no MCU or radio, because neither the
// flasher name nor a firmware variant states them (as for the Wio Tracker
// L2 Pro). It ships no repeater or room server build, so the claim picker
// does not offer it, and no observer model string maps to it.
func TestCatalogue1851_MeshPagerX2(t *testing.T) {
	const key = "seeed-meshpager-x2"
	e, ok := Lookup(key)
	if !ok {
		t.Fatalf("no %s in the catalogue", key)
	}
	want := Entry{Key: key, Name: "Seeed Studio MeshPager X2", Maker: "Seeed Studio", Group: GroupESP}
	if e.Key != want.Key || e.Name != want.Name || e.Maker != want.Maker || e.Group != want.Group ||
		e.MCU != "" || e.Radio != "" || e.RepeaterCapable || e.Retired || len(e.Aliases) != 0 || len(e.Kits) != 0 {
		t.Fatalf("entry %+v, want %+v (no MCU, radio, aliases or kits; not repeater-capable)", e, want)
	}
	if !Valid(key) {
		t.Fatalf("Valid(%q) = false", key)
	}
	for _, p := range Picker() {
		if p.Key == key {
			t.Fatal("the picker offers a device without a repeater or room server build")
		}
	}
	if got := Match(want.Name); got != "" {
		t.Fatalf("Match(%q) = %q, want no observer match", want.Name, got)
	}
}

// The vendored snapshot carries the device as the flasher lists it.
func TestSnapshot1851_MeshPagerX2(t *testing.T) {
	raw, err := os.ReadFile("flasher-devices.json")
	if err != nil {
		t.Fatal(err)
	}
	var snap struct {
		Devices []struct {
			Maker string   `json:"maker"`
			Name  string   `json:"name"`
			Type  string   `json:"type"`
			Roles []string `json:"roles"`
		} `json:"devices"`
	}
	if err := json.Unmarshal(raw, &snap); err != nil {
		t.Fatal(err)
	}
	for _, d := range snap.Devices {
		if d.Name != "Seeed Studio MeshPager X2" {
			continue
		}
		if d.Maker != "seeed" || d.Type != "esp32" || len(d.Roles) != 2 || d.Roles[0] != "gui" || d.Roles[1] != "guiSD" {
			t.Fatalf("snapshot device %+v, want seeed, esp32, [gui guiSD]", d)
		}
		return
	}
	t.Fatal("the snapshot lacks the Seeed Studio MeshPager X2")
}
