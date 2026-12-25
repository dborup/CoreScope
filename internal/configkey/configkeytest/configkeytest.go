// Package configkeytest helps the programs' tests check config.json examples
// against the Go types that decode them (#1747).
package configkeytest

import (
	"encoding/json"
	"reflect"
	"sort"
	"strings"
)

var unmarshaler = reflect.TypeOf((*json.Unmarshaler)(nil)).Elem()

// UntaggedPaths walks the JSON value raw alongside the type t and returns,
// sorted, the dotted path of every object key that no struct field of t
// takes by its exact json tag. Paths start with prefix. A list element adds
// "[]" to its path. Keys starting with "_comment" are skipped, and so is
// every path in readElsewhere, with all below it: the caller reads those in
// another way. The walk does not descend into a value whose type decodes
// itself or holds any JSON (interface{}, json.RawMessage, a custom
// UnmarshalJSON); what that value reads is up to its code.
func UntaggedPaths(raw []byte, t reflect.Type, prefix string, readElsewhere map[string]bool) []string {
	var v interface{}
	if json.Unmarshal(raw, &v) != nil {
		return nil
	}
	var out []string
	walk(v, t, prefix, readElsewhere, &out)
	sort.Strings(out)
	return out
}

func opaque(t reflect.Type) bool {
	return t.Kind() == reflect.Interface ||
		t == reflect.TypeOf(json.RawMessage(nil)) ||
		t.Implements(unmarshaler) || reflect.PointerTo(t).Implements(unmarshaler)
}

func walk(v interface{}, t reflect.Type, path string, skip map[string]bool, out *[]string) {
	for t.Kind() == reflect.Ptr {
		t = t.Elem()
	}
	if opaque(t) {
		return
	}
	switch val := v.(type) {
	case []interface{}:
		if t.Kind() != reflect.Slice && t.Kind() != reflect.Array {
			return
		}
		for _, e := range val {
			walk(e, t.Elem(), path+"[]", skip, out)
		}
	case map[string]interface{}:
		for k, sub := range val {
			if strings.HasPrefix(k, "_comment") {
				continue
			}
			p := k
			if path != "" {
				p = path + "." + k
			}
			if skip[p] {
				continue
			}
			switch t.Kind() {
			case reflect.Map:
				walk(sub, t.Elem(), p, skip, out)
			case reflect.Struct:
				ft, ok := fieldByTag(t, k)
				if !ok {
					*out = append(*out, p)
					continue
				}
				walk(sub, ft, p, skip, out)
			}
		}
	}
}

// fieldByTag finds the field whose json tag name is exactly key, looking
// into embedded structs without a tag of their own as encoding/json does.
func fieldByTag(t reflect.Type, key string) (reflect.Type, bool) {
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		name := strings.Split(f.Tag.Get("json"), ",")[0]
		if f.Anonymous && name == "" {
			et := f.Type
			if et.Kind() == reflect.Ptr {
				et = et.Elem()
			}
			if et.Kind() == reflect.Struct {
				if ft, ok := fieldByTag(et, key); ok {
					return ft, true
				}
			}
			continue
		}
		if name == key && f.IsExported() {
			return f.Type, true
		}
	}
	return nil, false
}
