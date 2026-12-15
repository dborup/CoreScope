package main

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"testing"
)

// #1317: a capability id (a claim, photo, proposal or sign-in request id)
// is the key to its status route, so a log line carries capTag(id) instead.

var capTagShape = regexp.MustCompile(`^id:[0-9a-f]{8}$`)

func TestCapTag1317_ShortStableAndNotTheID(t *testing.T) {
	ids := []string{"a000000000000001", "a000000000000002", "0123456789abcdef", strings.Repeat("f", 64)}
	seen := map[string]string{}
	for _, id := range ids {
		tag := capTag(id)
		if !capTagShape.MatchString(tag) {
			t.Fatalf("capTag(%s…) = %q, want id: and 8 hex", id[:4], tag)
		}
		if strings.Contains(tag, id) || strings.Contains(id, strings.TrimPrefix(tag, "id:")) {
			t.Fatalf("capTag(%s…) = %q carries part of the id", id[:4], tag)
		}
		if capTag(id) != tag {
			t.Fatalf("capTag(%s…) is not stable", id[:4])
		}
		if prev, dup := seen[tag]; dup {
			t.Fatalf("capTag(%s…) == capTag(%s…)", id[:4], prev[:4])
		}
		seen[tag] = id
	}
	// The first 4 bytes of SHA-256("a000000000000001"), pinned so a change
	// to the tag (and so to every tag in old logs) is a visible decision.
	if got := capTag("a000000000000001"); got != "id:"+sha([]byte("a000000000000001"))[:8] {
		t.Fatalf("capTag = %q, want the first 8 hex of SHA-256", got)
	}
}

func TestCapErr1317_ScrubsTheIDFromErrorText(t *testing.T) {
	const id = "a000000000000001"
	err := fmt.Errorf("rename /q/tmp-1 /q/cmd-%s.json: is a directory (%s)", id, id)
	got := capErr(err, id)
	if strings.Contains(got, id) {
		t.Fatalf("capErr kept the id: %q", got)
	}
	if want := "rename /q/tmp-1 /q/cmd-" + capTag(id) + ".json: is a directory (" + capTag(id) + ")"; got != want {
		t.Fatalf("capErr = %q, want %q", got, want)
	}
	// Text without the id, an empty id and a nil error pass through as %v
	// would print them.
	if got := capErr(errors.New("sql: database is closed"), id); got != "sql: database is closed" {
		t.Fatalf("capErr changed text without the id: %q", got)
	}
	if got := capErr(errors.New("no such table: x"), ""); got != "no such table: x" {
		t.Fatalf("capErr with an empty id = %q", got)
	}
	if got := capErr(nil, id); got != fmt.Sprintf("%v", error(nil)) {
		t.Fatalf("capErr(nil) = %q", got)
	}
}

// capTag runs on error paths only; this pins that it stays a hash of a
// few dozen bytes, not something that would matter if a path got hot.
func BenchmarkCapTag1317(b *testing.B) {
	for i := 0; i < b.N; i++ {
		_ = capTag("a000000000000001")
	}
}
