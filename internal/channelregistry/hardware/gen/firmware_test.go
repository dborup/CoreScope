package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// firmwareDir is the MeshCore firmware checkout (gitignored, AGENTS.md):
// CORESCOPE_FIRMWARE_DIR, else firmware/ at the repository root.
func firmwareDir(t *testing.T) string {
	t.Helper()
	dir := os.Getenv("CORESCOPE_FIRMWARE_DIR")
	if dir == "" {
		dir = filepath.Join("..", "..", "..", "..", "firmware")
	}
	if fi, err := os.Stat(filepath.Join(dir, "variants")); err != nil || !fi.IsDir() {
		t.Skipf("no MeshCore firmware checkout at %s (set CORESCOPE_FIRMWARE_DIR)", dir)
	}
	return dir
}

// stdBoardMCU is the MCU of the standard PlatformIO boards the variants name
// that the firmware does not ship a boards/*.json for.
var stdBoardMCU = map[string]string{
	"esp32-s3-devkitc-1":     "esp32-s3",
	"seeed_xiao_esp32s3":     "esp32-s3",
	"seeed_xiao_esp32c3":     "esp32-c3",
	"heltec_wifi_lora_32_V2": "esp32",
	"ttgo-lora32-v1":         "esp32",
	"ttgo-t-beam":            "esp32",
	"rpipicow":               "rp2040",
}

var boardMCUName = map[string]string{"esp32": "esp32", "esp32s3": "esp32-s3", "esp32c3": "esp32-c3", "nrf52840": "nrf52840", "rp2040": "rp2040", "rp2350": "rp2350"}

// radioCovers reports whether the catalogue's radio names the variant's
// chip: the chip itself, or its family (SX126x covers SX1262).
func radioCovers(cat, chip string) bool {
	if cat == chip {
		return true
	}
	return strings.HasSuffix(cat, "x") && len(cat) == len(chip) && strings.HasPrefix(chip, cat[:len(cat)-1])
}

// The firmware cross-check: every override that names a variant names one
// that exists, and the catalogue's radio and MCU agree with the variant's
// RADIO_CLASS and board. Skipped without a firmware checkout.
func TestFirmware1017_RadioAndMCUMatchVariants(t *testing.T) {
	fw := firmwareDir(t)
	in, err := loadInputs("..")
	if err != nil {
		t.Fatal(err)
	}
	boardRe := regexp.MustCompile(`(?m)^\s*board\s*=\s*([^\s;]+)`)
	radioRe := regexp.MustCompile(`RADIO_CLASS=Custom([A-Za-z0-9]+)`)
	checked := 0
	for name, ov := range in.overrides.Devices {
		if ov.Variant == "" {
			continue
		}
		e, ok := hardware.Lookup(ov.Key)
		if !ok {
			t.Fatalf("%s: key %q not in the catalogue", name, ov.Key)
		}
		ini, err := os.ReadFile(filepath.Join(fw, "variants", ov.Variant, "platformio.ini"))
		if err != nil {
			t.Errorf("%s: variant %q: %v", ov.Key, ov.Variant, err)
			continue
		}
		chips := map[string]bool{}
		for _, m := range radioRe.FindAllStringSubmatch(string(ini), -1) {
			chips[strings.ToUpper(m[1])] = true
		}
		if len(chips) != 1 {
			t.Errorf("%s: variant %q has radio classes %v, want exactly one", ov.Key, ov.Variant, chips)
		}
		for chip := range chips {
			if e.Radio == "" || !radioCovers(e.Radio, chip) {
				t.Errorf("%s: catalogue radio %q, variant %q says %s", ov.Key, e.Radio, ov.Variant, chip)
			}
		}
		bm := boardRe.FindStringSubmatch(string(ini))
		if bm == nil {
			t.Errorf("%s: variant %q names no board", ov.Key, ov.Variant)
			continue
		}
		mcu, known := stdBoardMCU[bm[1]]
		if raw, err := os.ReadFile(filepath.Join(fw, "boards", bm[1]+".json")); err == nil {
			var b struct {
				Build struct {
					MCU string `json:"mcu"`
				} `json:"build"`
			}
			if err := json.Unmarshal(raw, &b); err != nil {
				t.Fatalf("board %s: %v", bm[1], err)
			}
			mcu, known = boardMCUName[b.Build.MCU]
		}
		if !known {
			t.Errorf("%s: board %q of variant %q has no known MCU", ov.Key, bm[1], ov.Variant)
		} else if mcu != e.MCU {
			t.Errorf("%s: catalogue mcu %q, board %q says %q", ov.Key, e.MCU, bm[1], mcu)
		}
		checked++
	}
	if checked < 55 {
		t.Fatalf("checked %d variants, want the 55+ that name one", checked)
	}
	t.Logf("cross-checked %d entries against %s", checked, fw)
}
