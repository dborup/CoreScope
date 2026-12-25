package configkey

import (
	"fmt"
	"reflect"
	"sort"
	"strings"
	"testing"
)

// #1747: the start-up line names the top-level keys that neither program
// reads, never their values, and never a key either program reads.
func TestUnreadNamesOnlyKeysNeitherProgramReads1747(t *testing.T) {
	doc := `{
		"port": 3000,
		"mqttSources": [],
		"retention": {},
		"_comment": "x",
		"_comment_https": "y",
		"https": {"cert": "/c", "key": "/k"},
		"defaultRegion": "SJC",
		"zzNotAKey": 1
	}`
	got := Unread([]byte(doc))
	want := []string{"defaultRegion", "https", "zzNotAKey"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Unread = %q, want %q", got, want)
	}
}

func TestUnreadLeavesCaseVariantsOfReadKeysAlone1747(t *testing.T) {
	// encoding/json fills Port from "Port", so the key does something; a
	// gate key in another case is already reported by Doc. Neither belongs
	// in the line about keys that do nothing.
	if got := Unread([]byte(`{"Port": 1, "MQTTSOURCES": [], "AntennaClaims": {}}`)); len(got) != 0 {
		t.Fatalf("Unread = %q, want none", got)
	}
}

func TestUnreadOfNoObjectIsEmpty1747(t *testing.T) {
	for _, doc := range []string{``, `[1]`, `{`, `null`, `"x"`, `{}`} {
		if got := Unread([]byte(doc)); len(got) != 0 {
			t.Fatalf("Unread(%q) = %q, want none", doc, got)
		}
	}
}

func TestLogUnreadWritesOneLineWithNamesNotValues1747(t *testing.T) {
	var l logged
	LogUnread([]byte(`{"https": {"cert": "secret-1747-a"}, "defaultRegion": "secret-1747-b", "port": 1}`), l.warn)
	if len(l) != 1 {
		t.Fatalf("lines = %q, want one", l)
	}
	if !strings.Contains(l[0], "defaultRegion, https") {
		t.Fatalf("line %q must name defaultRegion and https, sorted", l[0])
	}
	if strings.Contains(l[0], "secret-1747") || strings.Contains(l[0], "/c") {
		t.Fatalf("line %q must not contain a value", l[0])
	}
	if strings.Contains(l[0], "port") {
		t.Fatalf("line %q names a key the server reads", l[0])
	}
}

func TestLogUnreadIsSilentWhenEveryKeyIsRead1747(t *testing.T) {
	var l logged
	LogUnread([]byte(`{"port": 1, "mqttSources": [], "_comment": "x"}`), l.warn)
	LogUnread([]byte(`not json`), l.warn)
	LogUnread([]byte(`{"x": 1}`), nil) // a nil logger is allowed
	if len(l) != 0 {
		t.Fatalf("lines = %q, want none", l)
	}
}

func TestKeyListsAreSortedUniqueAndCanonical1747(t *testing.T) {
	for name, keys := range map[string][]string{"server": ServerKeys(), "ingestor": IngestorKeys()} {
		if len(keys) == 0 {
			t.Fatalf("%s list is empty", name)
		}
		if !sort.StringsAreSorted(keys) {
			t.Errorf("%s list is not sorted", name)
		}
		for i, k := range keys {
			if i > 0 && keys[i-1] == k {
				t.Errorf("%s list has %q twice", name, k)
			}
			if k == "" || strings.HasPrefix(k, "_comment") {
				t.Errorf("%s list has %q", name, k)
			}
		}
	}
	// A copy: a caller cannot change what the next caller sees.
	s := ServerKeys()
	s[0] = "changed"
	if ServerKeys()[0] == "changed" {
		t.Fatal("ServerKeys returns its own slice")
	}
}

// Requested records the top-level key of every path a Doc is asked for, so
// a program's test can check that its key list covers its exact-key reads.
func TestRequestedNamesTopLevelKeysAskedFor1747(t *testing.T) {
	d := New([]byte(`{"a":{"b":1},"c":2}`), nil)
	d.Get("a", "b")
	d.On("missing", "enabled")
	d.Bool("c")
	got := fmt.Sprint(d.Requested())
	if got != "[a c missing]" {
		t.Fatalf("Requested = %s, want [a c missing]", got)
	}
}
