package antennaclaim

import (
	"encoding/json"
	"testing"
)

// #1304 M4 (F14): autoApproveVerified is read by its exact spelling. A
// case variant that encoding/json decodes is cleared by ApplyPhotoGate;
// only a canonical true turns it on, with or without a photos block, and
// reading it never changes the photo gate.
func TestPhoto1304M4_ApplyPhotoGateAutoApproveExactKey(t *testing.T) {
	yes, no := true, false
	get := func(enabled, auto *bool) func(path ...string) *bool {
		return func(path ...string) *bool {
			switch path[len(path)-1] {
			case "enabled":
				return enabled
			case "autoApproveVerified":
				return auto
			}
			t.Fatalf("read %v", path)
			return nil
		}
	}
	for _, raw := range []string{
		`{"photos":{"AutoApproveVerified":true}}`,
		`{"photos":{"autoapproveverified":true}}`,
	} {
		var c Config
		if err := json.Unmarshal([]byte(raw), &c); err != nil {
			t.Fatal(err)
		}
		if !c.PhotoAutoApproveRequested() {
			t.Fatalf("%s: encoding/json did not decode the variant; the test proves nothing", raw)
		}
		c.ApplyPhotoGate(get(nil, nil))
		if c.PhotoAutoApproveRequested() {
			t.Errorf("%s: a case variant turned auto-approve on", raw)
		}
	}
	var c Config
	c.ApplyPhotoGate(get(nil, &yes))
	if !c.PhotoAutoApproveRequested() || c.Photos.Enabled != nil {
		t.Errorf("canonical true without a photos block: %+v", c.Photos)
	}
	c.ApplyPhotoGate(get(&no, &no))
	if c.PhotoAutoApproveRequested() || c.Photos.Enabled == nil || *c.Photos.Enabled {
		t.Errorf("canonical false: %+v", c.Photos)
	}
	var bare Config
	bare.ApplyPhotoGate(get(nil, &no))
	if bare.Photos != nil {
		t.Errorf("a canonical false created a photos block: %+v", bare.Photos)
	}
	var nilCfg *Config
	if nilCfg.PhotoAutoApproveRequested() {
		t.Error("nil config")
	}
}
