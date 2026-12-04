package antennaclaim

import (
	"errors"
	"strings"
	"testing"
)

// #1150: the 13 grouped installations and the free-text note under
// "other". The canonical order is the form's optgroup order.
var wantInstallations1150 = []string{
	"roof", "chimney", "wall", "balcony",
	"attic", "window", "indoor",
	"mast", "tower", "tree",
	"vehicle", "portable",
	"other",
}

func TestInstallations1150_ListAndOrder(t *testing.T) {
	if strings.Join(Installations, ",") != strings.Join(wantInstallations1150, ",") {
		t.Fatalf("Installations = %v, want %v", Installations, wantInstallations1150)
	}
	if InstallationOther != "other" {
		t.Fatalf("InstallationOther = %q", InstallationOther)
	}
}

func TestInstallations1150_EveryValueAccepted(t *testing.T) {
	for _, v := range wantInstallations1150 {
		d := DetailsInput{StationDetails: StationDetails{Installation: v}}
		if err := d.Validate(); err != nil {
			t.Errorf("installation %q: %v", v, err)
		}
	}
	for _, v := range []string{"garage", "Roof", "roof ", "other2", "under-roof"} {
		d := DetailsInput{StationDetails: StationDetails{Installation: v}}
		if err := d.Validate(); !errors.Is(err, ErrDetailsInstallation) {
			t.Errorf("installation %q: %v, want ErrDetailsInstallation", v, err)
		}
	}
	// "" is "not given": with nothing else the set is empty.
	if err := (DetailsInput{}).Validate(); !errors.Is(err, ErrDetailsEmpty) {
		t.Fatalf("empty: %v", err)
	}
}

// The error text is built from the list, so it names every value in order.
func TestInstallations1150_ErrorTextNamesEveryValue(t *testing.T) {
	want := "details.installation must be one of " + strings.Join(wantInstallations1150[:len(wantInstallations1150)-1], ", ") + " or other"
	if ErrDetailsInstallation.Error() != want {
		t.Fatalf("ErrDetailsInstallation = %q\nwant %q", ErrDetailsInstallation, want)
	}
}

func TestInstallationNote1150_Rules(t *testing.T) {
	long32 := strings.Repeat("a", 32)
	cases := map[string]struct {
		inst, note string
		want       error
	}{
		"other with note":            {"other", "Grain silo", nil},
		"other without note":         {"other", "", nil},
		"note at 32 runes":           {"other", long32, nil},
		"note at 33 runes":           {"other", long32 + "a", ErrDetailsInstallationNote},
		"note letters and marks":     {"other", "Kirketårn ved å", nil},
		"note allowed punct":         {"other", "Mast (rør) 2.5/3 _-+", nil},
		"note over 64 bytes":         {"other", strings.Repeat("ø", 32) + "x", ErrDetailsInstallationNote},
		"note colon (no URLs)":       {"other", "http://x", ErrDetailsInstallationNote},
		"note markup":                {"other", "<b>x</b>", ErrDetailsInstallationNote},
		"note @ refused":             {"other", "me@x", ErrDetailsInstallationNote},
		"note leading space":         {"other", " x", ErrDetailsInstallationNote},
		"note trailing space":        {"other", "x ", ErrDetailsInstallationNote},
		"note double space":          {"other", "a  b", ErrDetailsInstallationNote},
		"note control char":          {"other", "a\tb", ErrDetailsInstallationNote},
		"note bidi override":         {"other", "a‮b", ErrDetailsInstallationNote},
		"note under mast":            {"mast", "Grain silo", ErrDetailsInstallationNote},
		"note under roof":            {"roof", "x", ErrDetailsInstallationNote},
		"note without installation":  {"", "Grain silo", ErrDetailsInstallationNote},
		"bad installation wins first": {"garage", "x", ErrDetailsInstallation},
	}
	for name, c := range cases {
		d := DetailsInput{StationDetails: StationDetails{Installation: c.inst, InstallationNote: c.note}}
		err := d.Validate()
		if c.want == nil && err != nil {
			t.Errorf("%s: %v, want ok", name, err)
		} else if c.want != nil && !errors.Is(err, c.want) {
			t.Errorf("%s: %v, want %v", name, err, c.want)
		}
	}
}

// A note on its own is not an empty set: it is refused for its rule, not
// as "set at least one field".
func TestInstallationNote1150_AloneIsNotEmpty(t *testing.T) {
	d := DetailsInput{StationDetails: StationDetails{InstallationNote: "Silo"}}
	if err := d.Validate(); !errors.Is(err, ErrDetailsInstallationNote) {
		t.Fatalf("note alone: %v, want ErrDetailsInstallationNote", err)
	}
	if !ValidInstallationNote("Silo") || ValidInstallationNote("") {
		t.Fatal("ValidInstallationNote")
	}
	if MaxInstallationNoteRunes != 32 || MaxInstallationNoteBytes != 64 {
		t.Fatal("note bounds")
	}
}

// Free text under "other" never flags a claim (#1018, 2026-12-03: only
// photos are reviewed); it follows autoApproveDetails like hardwareModel.
func TestInstallationNote1150_NoReview(t *testing.T) {
	d := DetailsInput{StationDetails: StationDetails{Installation: "other", InstallationNote: "Silo"}}
	if DetailsNeedReview(d) {
		t.Fatal("an installation note flagged the claim")
	}
}
