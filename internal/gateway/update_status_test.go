package gateway

import (
	"encoding/json"
	"testing"
)

// A Scout's downlink object on MeshView's connection carries update (§6):
// true when it would act on an update message now. Left out, or null, reads
// as false, and only a JSON true counts. A string or a number makes the
// object malformed, as for cli.
func TestDownlinkStatusUpdate(t *testing.T) {
	for js, want := range map[string]bool{
		`{"v":1,"state":"on","budget_ms":36000,"left_ms":35426,"cli":true,"update":true}`:  true,
		`{"v":1,"state":"off","budget_ms":36000,"left_ms":36000,"cli":true,"update":true}`: true,
		`{"v":1,"state":"on","budget_ms":36000,"left_ms":35426,"cli":true,"update":false}`: false,
		`{"v":1,"state":"on","budget_ms":36000,"left_ms":35426,"cli":true}`:                false,
		`{"v":1,"state":"on","budget_ms":36000,"left_ms":35426,"cli":true,"update":null}`:  false,
	} {
		var d DownlinkStatus
		if err := json.Unmarshal([]byte(js), &d); err != nil {
			t.Fatalf("%s: %v", js, err)
		}
		if !d.Valid() || d.Update != want {
			t.Errorf("%s: valid %v update %v, want %v", js, d.Valid(), d.Update, want)
		}
	}
	for _, js := range []string{
		`{"v":1,"state":"on","budget_ms":36000,"left_ms":35426,"update":"true"}`,
		`{"v":1,"state":"on","budget_ms":36000,"left_ms":35426,"update":1}`,
	} {
		var d DownlinkStatus
		if err := json.Unmarshal([]byte(js), &d); err == nil {
			t.Errorf("%s: parsed as %+v, want an error", js, d)
		}
	}
}
