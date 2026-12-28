package configkeytest

import (
	"encoding/json"
	"reflect"
	"testing"
)

type inner struct {
	Used int `json:"used"`
}

type self struct{}

func (*self) UnmarshalJSON([]byte) error { return nil }

type embedded struct {
	Deep int `json:"deep"`
}

type outer struct {
	embedded
	Port    int                    `json:"port"`
	Section *inner                 `json:"section"`
	List    []inner                `json:"list"`
	ByName  map[string]inner       `json:"byName"`
	Free    map[string]interface{} `json:"free"`
	Raw     json.RawMessage        `json:"raw"`
	Own     self                   `json:"own"`
	Hidden  int                    `json:"-"`
	NoTag   int
}

// #1747: a key with no exact tag is reported with its full path; a value
// that holds any JSON is not descended into.
func TestUntaggedPaths1747(t *testing.T) {
	doc := `{
		"port": 1, "Port": 2, "deep": 3,
		"section": {"used": 1, "unused": 2, "_comment": "x"},
		"list": [{"used": 1}, {"gone": 1}],
		"byName": {"a": {"used": 1, "old": 2}},
		"free": {"anything": {"x": 1}},
		"raw": {"anything": 1},
		"own": {"anything": 1},
		"Hidden": 1, "NoTag": 1,
		"skipped": {"x": 1},
		"_comment_port": "y"
	}`
	got := UntaggedPaths([]byte(doc), reflect.TypeOf(outer{}), "", map[string]bool{"skipped": true})
	want := []string{"Hidden", "NoTag", "Port", "byName.a.old", "list[].gone", "section.unused"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("UntaggedPaths = %q, want %q", got, want)
	}
	if got := UntaggedPaths([]byte(`{"x":1}`), reflect.TypeOf(inner{}), "p", nil); !reflect.DeepEqual(got, []string{"p.x"}) {
		t.Fatalf("prefix: got %q", got)
	}
	if got := UntaggedPaths([]byte(`{`), reflect.TypeOf(inner{}), "", nil); got != nil {
		t.Fatalf("malformed: got %q", got)
	}
}
