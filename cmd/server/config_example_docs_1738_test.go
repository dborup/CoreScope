package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// Issue #1738: the settings added in v0.2.14 are in config.example.json and
// named in the configuration guide, so an operator finds them under the
// same name in both places.
//
// silenceGroups is left out on purpose: it is a hidden admin trial, its
// comment in config.example.json is its only documentation, and an open
// pull request is changing it.

// newSettings1738 are the keys and blocks added to config.example.json
// since v0.2.13. A block counts with every key under it.
var newSettings1738 = []string{
	"accounts.maxFavorites",
	"listLimits.expandedObservationsMax",
	"growth",
	"gateway",
	"repeaterRequestStats",
	"automaticSenders",
	"packetsSqlFallback",
	"meshguideChatsPath",
	"channelPictures", // #1986
}

func loadExampleConfig1738(t *testing.T) map[string]interface{} {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]interface{}
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

// exampleAt returns the value at a dotted path, and whether it is there.
func exampleAt(doc map[string]interface{}, path string) (interface{}, bool) {
	var cur interface{} = doc
	for _, k := range strings.Split(path, ".") {
		m, ok := cur.(map[string]interface{})
		if !ok {
			return nil, false
		}
		if cur, ok = m[k]; !ok {
			return nil, false
		}
	}
	return cur, true
}

// structKeys1738 lists the JSON keys of a config struct as dotted paths.
// It does not go into maps or into lists the example leaves empty.
func structKeys1738(doc map[string]interface{}, t reflect.Type, prefix string, out *[]string) {
	for t.Kind() == reflect.Ptr {
		t = t.Elem()
	}
	if t.Kind() == reflect.Slice {
		if v, ok := exampleAt(doc, prefix); ok {
			if list, isList := v.([]interface{}); isList && len(list) == 0 {
				return
			}
		}
		t = t.Elem()
		for t.Kind() == reflect.Ptr {
			t = t.Elem()
		}
	}
	if t.Kind() != reflect.Struct || t.PkgPath() == "time" {
		return
	}
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		name := strings.Split(f.Tag.Get("json"), ",")[0]
		if !f.IsExported() || name == "" || name == "-" {
			continue
		}
		p := prefix + "." + name
		*out = append(*out, p)
		structKeys1738(doc, f.Type, p, out)
	}
}

func TestExampleHasEveryNewSettingKey1738(t *testing.T) {
	doc := loadExampleConfig1738(t)
	types := map[string]reflect.Type{
		"accounts":             reflect.TypeOf(account.Config{}),
		"listLimits":           reflect.TypeOf(ListLimitsConfig{}),
		"growth":               reflect.TypeOf(GrowthConfig{}),
		"gateway":              reflect.TypeOf(gateway.Config{}),
		"repeaterRequestStats": reflect.TypeOf(RepeaterRequestStatsConfig{}),
		"packetsSqlFallback":   reflect.TypeOf(PacketsSQLFallbackConfig{}),
	}
	var missing []string
	for block, typ := range types {
		var keys []string
		structKeys1738(doc, typ, block, &keys)
		if len(keys) == 0 {
			t.Fatalf("%s: no keys found in %v", block, typ)
		}
		for _, k := range keys {
			if _, ok := exampleAt(doc, k); !ok {
				missing = append(missing, k)
			}
		}
	}
	for _, k := range newSettings1738 {
		if _, ok := exampleAt(doc, k); !ok {
			missing = append(missing, k)
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Fatalf("keys the code reads but config.example.json lacks:\n  %s", strings.Join(missing, "\n  "))
	}
}

// exampleKeysUnder lists path and every key below it in the example,
// comments (keys starting with _) left out.
func exampleKeysUnder(v interface{}, path string, out *[]string) {
	*out = append(*out, path)
	m, ok := v.(map[string]interface{})
	if !ok {
		return
	}
	for k, sub := range m {
		if strings.HasPrefix(k, "_") {
			continue
		}
		exampleKeysUnder(sub, path+"."+k, out)
	}
}

func TestConfigurationGuideNamesNewSettings1738(t *testing.T) {
	doc := loadExampleConfig1738(t)
	guide, err := os.ReadFile(filepath.Join("..", "..", "docs", "user-guide", "configuration.md"))
	if err != nil {
		t.Fatal(err)
	}
	sections := guideSections1738(string(guide))
	var missing []string
	for _, root := range newSettings1738 {
		v, ok := exampleAt(doc, root)
		if !ok {
			t.Fatalf("%s is not in config.example.json", root)
		}
		// The section that documents the block names the block itself
		// (a single key: the block it is in).
		block := root
		if i := strings.LastIndex(root, "."); i > 0 {
			block = root[:i]
		}
		var home []string
		for _, sec := range sections {
			if strings.Contains(sec, "`"+block+"`") || strings.Contains(sec, "`"+block+".") {
				home = append(home, sec)
			}
		}
		if len(home) == 0 {
			missing = append(missing, root+" (no section names it)")
			continue
		}
		var keys []string
		exampleKeysUnder(v, root, &keys)
		for _, k := range keys {
			// A key is named by its full path, or in its block's section
			// by its path below the block (a single key by its last part),
			// as the section's table lists it.
			short := strings.TrimPrefix(strings.TrimPrefix(k, root), ".")
			if short == "" {
				short = k[strings.LastIndex(k, ".")+1:]
			}
			found := k == block
			for _, sec := range home {
				if strings.Contains(sec, "`"+k+"`") || strings.Contains(sec, "`"+short+"`") {
					found = true
					break
				}
			}
			if !found {
				missing = append(missing, k)
			}
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Fatalf("settings docs/user-guide/configuration.md does not name:\n  %s", strings.Join(missing, "\n  "))
	}
}

// guideSections1738 splits a Markdown page at its ## and ### headings.
func guideSections1738(text string) []string {
	var out []string
	var cur strings.Builder
	for _, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(line, "## ") || strings.HasPrefix(line, "### ") {
			out = append(out, cur.String())
			cur.Reset()
		}
		cur.WriteString(line)
		cur.WriteString("\n")
	}
	return append(out, cur.String())
}
