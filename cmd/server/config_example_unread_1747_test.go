package main

import (
	"encoding/json"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/configkey"
	"github.com/meshcore-analyzer/configkey/configkeytest"
)

// #1747: config.example.json holds no key that nothing reads.

// The example holds no top-level key that neither program reads, spelled as
// the programs read it.
func TestExampleHasNoTopLevelKeyNothingReads1747(t *testing.T) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(exampleConfig1747(t), &top); err != nil {
		t.Fatal(err)
	}
	known := keySet1747(append(configkey.ServerKeys(), configkey.IngestorKeys()...))
	var unread []string
	for k := range top {
		if !strings.HasPrefix(k, "_comment") && !known[k] {
			unread = append(unread, k)
		}
	}
	sort.Strings(unread)
	if len(unread) > 0 {
		t.Fatalf("config.example.json has top-level keys nothing reads: %q", unread)
	}
}

// serverReadElsewhere1747 are the example paths in server-only sections
// that the server reads by exact key or through code of their own, not by
// a struct tag.
var serverReadElsewhere1747 = map[string]bool{
	"moments.display":               true, // readMomentsDisplay
	"dagi.gapLinks":                 true, // readDagiGapLinks
	"timestamps":                    true, // applyTimestampKeys
	"map.dhm":                       true, // extractTypedMapBlocks
	"map.datafordeler":              true,
	"map.heritage":                  true,
	"map.masts":                     true,
	"map.coverage":                  true,
	"map.skraafoto":                 true,
	"customizer.oneByteHopsDefault": true, // applyOneByteHopsDefault
	"estimatedPositions":            true, // keys.Bool, validateEstimatedPositionsConfig
	"scopeCheck.meshguideUrl":       true, // keys.Get
}

// topFieldType1747 is the type of the field of ct tagged key, or nil.
func topFieldType1747(ct reflect.Type, key string) reflect.Type {
	for i := 0; i < ct.NumField(); i++ {
		if f := ct.Field(i); strings.Split(f.Tag.Get("json"), ",")[0] == key {
			return f.Type
		}
	}
	return nil
}

// Below the top level, every key of a section only the server reads has a
// struct field with that exact tag. Sections the server reads as raw JSON
// (map, theme, cacheTTL, ...) are checked by the page's own reads, listed
// in the pull request of #1747.
func TestExampleServerSectionsHoldOnlyFieldsTheServerDecodes1747(t *testing.T) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(exampleConfig1747(t), &top); err != nil {
		t.Fatal(err)
	}
	ingestor := keySet1747(configkey.IngestorKeys())
	ct := reflect.TypeOf(Config{})
	var untagged []string
	for k, raw := range top {
		if strings.HasPrefix(k, "_comment") || ingestor[k] || serverReadElsewhere1747[k] {
			continue
		}
		ft := topFieldType1747(ct, k)
		if ft == nil {
			continue // read by exact key only, see serverExactReads1747
		}
		untagged = append(untagged, configkeytest.UntaggedPaths(raw, ft, k, serverReadElsewhere1747)...)
	}
	sort.Strings(untagged)
	if len(untagged) > 0 {
		t.Fatalf("config.example.json has keys the server has no field for: %q", untagged)
	}
}

// The six cacheTTL keys that only filled page defaults nothing used, and the
// two values nothing reads, stay out of the example (#1747).
func TestExampleDropsTheNestedKeysNothingReads1747(t *testing.T) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(exampleConfig1747(t), &top); err != nil {
		t.Fatal(err)
	}
	doc := map[string]map[string]json.RawMessage{}
	for _, sec := range []string{"cacheTTL", "packetStore", "compression"} {
		var m map[string]json.RawMessage
		if err := json.Unmarshal(top[sec], &m); err != nil {
			t.Fatalf("%s: %v", sec, err)
		}
		doc[sec] = m
	}
	for _, p := range [][2]string{
		{"cacheTTL", "bulkHealth"}, {"cacheTTL", "networkStatus"},
		{"cacheTTL", "analyticsTopology"}, {"cacheTTL", "analyticsChannels"},
		{"cacheTTL", "analyticsSubpaths"}, {"cacheTTL", "analyticsSubpathDetail"},
		{"packetStore", "estimatedPacketBytes"}, {"compression", "minSizeBytes"},
	} {
		if _, ok := doc[p[0]][p[1]]; ok {
			t.Errorf("config.example.json still has %s.%s, which nothing reads", p[0], p[1])
		}
	}
}
