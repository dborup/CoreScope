package antennaclaim

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

// #1017 M5 — station photos, the shared rules: ids, files, commands, the
// operator config and its defaults (owner decisions 14 and 16 of
// 2026-11-29).

func validPhotoFiles() *PhotoFiles {
	return &PhotoFiles{
		FullSHA256: strings.Repeat("a", 64), ThumbSHA256: strings.Repeat("b", 64),
		FullBytes: 200_000, ThumbBytes: 20_000, Width: 1600, Height: 1200, ThumbWidth: 480, ThumbHeight: 360,
	}
}

func TestPhoto1017M5_ValidPhotoID(t *testing.T) {
	for id, want := range map[string]bool{
		"0123456789abcdef":                 true,
		"0123456789abcde":                  false, // 15
		"0123456789abcdef0":                false, // 17: a request id, not a photo id
		"0123456789ABCDEF":                 false,
		"../../etc/passwd":                 false,
		"0123456789abcde/":                 false,
		"":                                 false,
		"0123456789abcdef0123456789abcdef": false,
	} {
		if got := ValidPhotoID(id); got != want {
			t.Errorf("ValidPhotoID(%q) = %v, want %v", id, got, want)
		}
	}
}

func TestPhoto1017M5_PhotoFilesBounds(t *testing.T) {
	if !validPhotoFiles().Valid() {
		t.Fatal("a valid photo was refused")
	}
	for name, mod := range map[string]func(*PhotoFiles){
		"short sha":         func(f *PhotoFiles) { f.FullSHA256 = "abc" },
		"upper sha":         func(f *PhotoFiles) { f.ThumbSHA256 = strings.Repeat("A", 64) },
		"no bytes":          func(f *PhotoFiles) { f.FullBytes = 0 },
		"no thumb bytes":    func(f *PhotoFiles) { f.ThumbBytes = 0 },
		"over 1 MiB in all": func(f *PhotoFiles) { f.FullBytes, f.ThumbBytes = MaxPhotoStoredBytes, 1 },
		"full too wide":     func(f *PhotoFiles) { f.Width = PhotoFullMaxPx + 1 },
		"full too tall":     func(f *PhotoFiles) { f.Height = PhotoFullMaxPx + 1 },
		"zero height":       func(f *PhotoFiles) { f.Height = 0 },
		"thumb too wide":    func(f *PhotoFiles) { f.ThumbWidth = PhotoThumbMaxPx + 1 },
		"thumb zero":        func(f *PhotoFiles) { f.ThumbHeight = 0 },
	} {
		f := validPhotoFiles()
		mod(f)
		if f.Valid() {
			t.Errorf("%s: accepted", name)
		}
	}
	f := validPhotoFiles()
	f.FullBytes, f.ThumbBytes = MaxPhotoStoredBytes-1, 1
	if !f.Valid() {
		t.Error("exactly 1 MiB in all was refused")
	}
}

func TestPhoto1017M5_CommandValidate(t *testing.T) {
	const photo = "0123456789abcdef"
	const claim = "aaaaaaaaaaaaaaaa"
	ok := []Command{
		{RequestID: photo, Op: OpPhotoSubmit, PhotoID: photo, ClaimID: claim, Photo: validPhotoFiles()},
		{RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoApprove, PhotoID: photo},
		{RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoReject, PhotoID: photo},
	}
	for _, c := range ok {
		if err := c.Validate(); err != nil {
			t.Errorf("%s refused: %v", c.Op, err)
		}
	}
	bad := map[string]Command{
		"submit: request id is not the photo id": {RequestID: "cccccccccccccccc", Op: OpPhotoSubmit, PhotoID: photo, ClaimID: claim, Photo: validPhotoFiles()},
		"submit: no files":                       {RequestID: photo, Op: OpPhotoSubmit, PhotoID: photo, ClaimID: claim},
		"submit: bad files":                      {RequestID: photo, Op: OpPhotoSubmit, PhotoID: photo, ClaimID: claim, Photo: &PhotoFiles{}},
		"submit: no claim":                       {RequestID: photo, Op: OpPhotoSubmit, PhotoID: photo, Photo: validPhotoFiles()},
		"submit: traversal id":                   {RequestID: "../../../../x", Op: OpPhotoSubmit, PhotoID: "../../../../x", ClaimID: claim, Photo: validPhotoFiles()},
		"approve: no photo":                      {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoApprove},
		"reject: long id":                        {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoReject, PhotoID: photo + "0"},
	}
	for name, c := range bad {
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestPhoto1017M5_KeepPhotosNeedsDetails(t *testing.T) {
	h := 10.0
	base := Command{RequestID: "aaaaaaaaaaaaaaaa", Op: OpClaim, PubKey: strings.Repeat("a", 64), Code: "7KX9QM"}
	withDetails := base
	withDetails.Details = &DetailsInput{StationDetails: StationDetails{Installation: "mast"}}
	withDetails.KeepPhotos = true
	if err := withDetails.Validate(); err != nil {
		t.Fatalf("keepPhotos with details refused: %v", err)
	}
	for name, c := range map[string]Command{
		"height only":   func() Command { c := base; c.HeightM = &h; c.KeepPhotos = true; return c }(),
		"clear details": func() Command { c := base; c.ClearDetails = true; c.KeepPhotos = true; return c }(),
	} {
		if c.Validate() == nil {
			t.Errorf("%s: keepPhotos accepted", name)
		}
	}
}

func TestPhoto1017M5_LimitsDefaultsAndBounds(t *testing.T) {
	want := PhotoLimits{
		MaxApprovedPerNode: 8, MaxPendingPerNode: 5, MaxPending: 32, MaxStoreBytes: 512 << 20, MaxUploadBytes: 8 << 20,
		MaxPixels: 16_000_000, UploadsPerHourPerIP: 10, UploadWindow: 7 * 24 * time.Hour,
	}
	var nilCfg *Config
	for name, c := range map[string]*Config{"nil": nilCfg, "empty": {}, "no photos": {Photos: nil}, "zero photos": {Photos: &PhotoConfig{}}} {
		if got := c.PhotoLimits(); got != want {
			t.Errorf("%s: %+v, want %+v", name, got, want)
		}
	}
	over := &Config{Photos: &PhotoConfig{MaxApprovedPerNode: 11, MaxPendingPerNode: 11, MaxPending: -1, MaxStoreMiB: 65537,
		MaxUploadMiB: 17, MaxMegapixels: 17, UploadsPerHourPerIP: 1001, UploadWindowDays: 91}}
	if got := over.PhotoLimits(); got != want {
		t.Errorf("out of range: %+v, want the defaults", got)
	}
	in := &Config{Photos: &PhotoConfig{MaxApprovedPerNode: 1, MaxPending: 4, MaxStoreMiB: 64,
		MaxUploadMiB: 2, MaxMegapixels: 4, UploadsPerHourPerIP: 3, UploadWindowDays: 1}}
	got := in.PhotoLimits()
	if got.MaxApprovedPerNode != 1 || got.MaxPending != 4 || got.MaxStoreBytes != 64<<20 || got.MaxUploadBytes != 2<<20 ||
		got.MaxPixels != 4_000_000 || got.UploadsPerHourPerIP != 3 || got.UploadWindow != 24*time.Hour {
		t.Errorf("in range: %+v", got)
	}
	edge := &Config{Photos: &PhotoConfig{MaxApprovedPerNode: 10, MaxMegapixels: 16, MaxUploadMiB: 16}}
	if g := edge.PhotoLimits(); g.MaxApprovedPerNode != 10 || g.MaxPixels != 16_000_000 || g.MaxUploadBytes != 16<<20 {
		t.Errorf("upper bounds: %+v", g)
	}
}

// Owner decision 16: photos are on by default once details are; only a
// canonical false turns them off.
func TestPhoto1017M5_GateDefaultsOn(t *testing.T) {
	yes, no := true, false
	off := func(c *Config) bool { return c.PhotosRequested() }
	for name, tc := range map[string]struct {
		c    *Config
		want bool
	}{
		"nil":                  {nil, false},
		"claims off":           {&Config{DetailsEnabled: true}, false},
		"details off":          {&Config{Enabled: &yes}, false},
		"details on":           {&Config{Enabled: &yes, DetailsEnabled: true}, true},
		"details on, block":    {&Config{Enabled: &yes, DetailsEnabled: true, Photos: &PhotoConfig{}}, true},
		"details on, true":     {&Config{Enabled: &yes, DetailsEnabled: true, Photos: &PhotoConfig{Enabled: &yes}}, true},
		"details on, false":    {&Config{Enabled: &yes, DetailsEnabled: true, Photos: &PhotoConfig{Enabled: &no}}, false},
		"claims false, photos": {&Config{Enabled: &no, DetailsEnabled: true, Photos: &PhotoConfig{Enabled: &yes}}, false},
	} {
		if got := off(tc.c); got != tc.want {
			t.Errorf("%s: PhotosRequested = %v, want %v", name, got, tc.want)
		}
	}
}

// The gate is read by its exact spelling: a case variant decoded by
// encoding/json does not turn photos off, a canonical false does.
func TestPhoto1017M5_ApplyPhotoGateExactKeys(t *testing.T) {
	yes, no := true, false
	get := func(v *bool) func(path ...string) *bool {
		return func(path ...string) *bool {
			switch strings.Join(path, ".") {
			case "antennaClaims.photos.enabled":
			case "antennaClaims.photos.autoApproveVerified": // #1304 M4, absent here
				return nil
			default:
				t.Fatalf("read %v", path)
			}
			return v
		}
	}
	var c Config
	if err := json.Unmarshal([]byte(`{"enabled":true,"detailsEnabled":true,"photos":{"Enabled":false}}`), &c); err != nil {
		t.Fatal(err)
	}
	c.Enabled = &yes
	c.ApplyPhotoGate(get(nil))
	if !c.PhotosRequested() {
		t.Error("a case-variant false turned photos off")
	}
	c.ApplyPhotoGate(get(&no))
	if c.PhotosRequested() {
		t.Error("a canonical false left photos on")
	}
	bare := Config{Enabled: &yes, DetailsEnabled: true}
	bare.ApplyPhotoGate(get(nil))
	if bare.Photos != nil || !bare.PhotosRequested() {
		t.Errorf("no key: %+v", bare.Photos)
	}
	bare.ApplyPhotoGate(get(&no))
	if bare.PhotosRequested() {
		t.Error("a canonical false without a photos block left photos on")
	}
	var nilCfg *Config
	nilCfg.ApplyPhotoGate(get(&yes)) // must not panic
}

func TestPhoto1017M5_PhotoDir(t *testing.T) {
	if got := PhotoDir("/data/meshcore.db"); got != "/data/station-photos" {
		t.Errorf("PhotoDir = %q", got)
	}
}

// Every antennaClaims.photos key ships with its example and its row in the
// configuration guide (rule 8), and the example is the default.
func TestPhoto1017M5_ExampleAndGuideListEveryPhotoKey(t *testing.T) {
	raw, err := os.ReadFile("../../../config.example.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		AntennaClaims struct {
			Photos map[string]json.RawMessage `json:"photos"`
		} `json:"antennaClaims"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	guide, err := os.ReadFile("../../../docs/user-guide/configuration.md")
	if err != nil {
		t.Fatal(err)
	}
	typ := reflect.TypeOf(PhotoConfig{})
	for i := 0; i < typ.NumField(); i++ {
		k, _, _ := strings.Cut(typ.Field(i).Tag.Get("json"), ",")
		if _, ok := doc.AntennaClaims.Photos[k]; !ok {
			t.Errorf("config.example.json antennaClaims.photos has no %q", k)
		}
		if !strings.Contains(string(guide), "| `photos."+k+"` |") {
			t.Errorf("docs/user-guide/configuration.md has no row for photos.%s", k)
		}
	}
	if len(doc.AntennaClaims.Photos) != typ.NumField() {
		t.Errorf("config.example.json antennaClaims.photos has %d keys, PhotoConfig %d", len(doc.AntennaClaims.Photos), typ.NumField())
	}
	var ex struct {
		AntennaClaims Config `json:"antennaClaims"`
	}
	if err := json.Unmarshal(raw, &ex); err != nil {
		t.Fatal(err)
	}
	if got, want := ex.AntennaClaims.PhotoLimits(), (&Config{}).PhotoLimits(); got != want {
		t.Errorf("the example's photo limits %+v are not the defaults %+v", got, want)
	}
	if ex.AntennaClaims.PhotosRequested() {
		t.Error("the example switches photos on (claims and details are off in it)")
	}
}
