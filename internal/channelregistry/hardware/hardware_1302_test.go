package hardware

import (
	"math"
	"strings"
	"testing"
)

// #1302 M2 — the embedded catalogue's kits. Only the SenseCAP Solar Node P1
// has kits (plan D2/D3 on #1300): `p1`, panel only, and `p1-pro`, 4 × 3350
// mAh at the Seeed wiki's 3.6 V (owner decision D1) = 48.2 Wh, 5 W.
func TestCatalogue1302_P1Kits(t *testing.T) {
	e, ok := Lookup("seeed-sensecap-solar-p1")
	if !ok {
		t.Fatal("no seeed-sensecap-solar-p1")
	}
	if len(e.Kits) != 2 || e.Kits[0].ID != "p1" || e.Kits[1].ID != "p1-pro" {
		t.Fatalf("P1 kits %+v, want p1 and p1-pro", e.Kits)
	}
	p1, pro := e.Kits[0], e.Kits[1]
	if p1.BatteryWh != nil || p1.Battery != nil || p1.SolarW == nil || *p1.SolarW != 5 {
		t.Fatalf("p1 kit %+v: want a 5 W panel and no battery", p1)
	}
	if pro.BatteryWh == nil || *pro.BatteryWh != 48.2 || pro.SolarW == nil || *pro.SolarW != 5 {
		t.Fatalf("p1-pro kit %+v: want 48.2 Wh and 5 W", pro)
	}
	if b := pro.Battery; b == nil || b.Cells != 4 || b.CellMah != 3350 || b.CellV != 3.6 || !b.CellVAssumed {
		t.Fatalf("p1-pro battery %+v: want 4 × 3350 mAh at an assumed 3.6 V", pro.Battery)
	}
	for _, e := range All() {
		if e.Key != "seeed-sensecap-solar-p1" && len(e.Kits) > 0 {
			t.Errorf("%s has kits; only the P1 has a vendor-cited kit", e.Key)
		}
	}
}

// Every kit in the catalogue is well formed: a slug id unique in its entry,
// a name, an https source, and a batteryWh that is the cells' product on the
// 0.1 grid (the derivation the note shows), with the voltage's source.
func TestCatalogue1302_KitsAreWellFormed(t *testing.T) {
	n := 0
	for _, e := range All() {
		seen := map[string]bool{}
		for _, k := range e.Kits {
			n++
			if k.ID == "" || seen[k.ID] || strings.ToLower(k.ID) != k.ID || strings.ContainsAny(k.ID, " _") {
				t.Errorf("%s: kit id %q", e.Key, k.ID)
			}
			seen[k.ID] = true
			if strings.TrimSpace(k.Name) == "" || !strings.HasPrefix(k.Source, "https://") {
				t.Errorf("%s/%s: name %q source %q", e.Key, k.ID, k.Name, k.Source)
			}
			if k.BatteryWh == nil && k.SolarW == nil {
				t.Errorf("%s/%s: neither a battery nor a panel", e.Key, k.ID)
			}
			if (k.BatteryWh == nil) != (k.Battery == nil) {
				t.Errorf("%s/%s: batteryWh and battery must come together", e.Key, k.ID)
				continue
			}
			if b := k.Battery; b != nil {
				want := math.Round(float64(b.Cells)*float64(b.CellMah)*b.CellV/100) / 10
				if *k.BatteryWh != want || !strings.HasPrefix(b.CellVSource, "https://") {
					t.Errorf("%s/%s: batteryWh %v, cells give %v; voltage source %q", e.Key, k.ID, *k.BatteryWh, want, b.CellVSource)
				}
			}
		}
	}
	if n == 0 {
		t.Fatal("the catalogue has no kits")
	}
}
