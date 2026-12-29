package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"go/parser"
	"go/token"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1326 M3a: the meshguide chat list, read from the operator's file.

const meshguideFixturePath = "../../test-fixtures/channels-meshguide/chats.json"

func readMeshguideFixture(t testing.TB) []byte {
	t.Helper()
	raw, err := os.ReadFile(meshguideFixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return raw
}

func parseMeshguideFixture(t testing.TB) *meshguideList {
	t.Helper()
	l, err := parseMeshguideChats(readMeshguideFixture(t))
	if err != nil {
		t.Fatalf("parse fixture: %v", err)
	}
	return l
}

// meshguideRowJSON is one row in the file's shape.
func meshguideRowJSON(name, place, scope string, lon, lat float64) string {
	b, _ := json.Marshal(map[string]any{
		"key": strings.TrimPrefix(name, "#"), "name": place, "scope": scope, "localChat": name,
		"geometry": map[string]any{"type": "Point", "coordinates": []float64{lon, lat}},
	})
	return string(b)
}

// meshguideFileJSON is a file of n valid hand-made rows plus extra rows.
func meshguideFileJSON(n int, extra ...string) string {
	rows := make([]string, 0, n+len(extra))
	for i := 0; i < n; i++ {
		rows = append(rows, meshguideRowJSON(fmt.Sprintf("#town%d", i), fmt.Sprintf("Town %d", i), "", 10.2, 56.1))
	}
	rows = append(rows, extra...)
	return `{"chats":[` + strings.Join(rows, ",") + `]}`
}

func meshguideNames(l *meshguideList) []string {
	out := make([]string, len(l.Channels))
	for i, c := range l.Channels {
		out[i] = c.Channel
	}
	return out
}

// Today's file: 27 hand-made rows, of which oresund (no '#') is dropped,
// and the generated postnummer rooms are left out by the rule, not a list.
func TestMeshguideParseFixture(t *testing.T) {
	l := parseMeshguideFixture(t)
	if l.Rows != 34 || len(l.Channels) != 26 || l.Generated != 7 || l.Rejected != 1 {
		t.Fatalf("rows=%d kept=%d generated=%d rejected=%d, want 34/26/7/1", l.Rows, len(l.Channels), l.Generated, l.Rejected)
	}
	names := meshguideNames(l)
	if names[0] != "#horsens" || names[25] != "#randers" {
		t.Fatalf("file order lost: %v", names)
	}
	for _, n := range names {
		if n == "oresund" || n == "#oresund" || meshguideGeneratedName(n) {
			t.Fatalf("%s must not be kept", n)
		}
	}
	byName := map[string]MeshguideChannel{}
	for _, c := range l.Channels {
		byName[c.Channel] = c
	}
	if c := byName["#horsens"]; c.Place != "Horsens" || c.Scope != "dk-horsens" || c.Lat != 55.8607 || c.Lon != 9.8503 {
		t.Fatalf("#horsens = %+v", c)
	}
	if c := byName["#hornslet"]; c.Scope != "" || c.Place != "Hornslet" {
		t.Fatalf("blank scope must be kept blank, not repaired: %+v", c)
	}
	if c := byName["#aalborg"]; c.Place != "Ålborg" {
		t.Fatalf("place must be kept as written: %+v", c)
	}
}

// The rule that tells generated rows from hand-made ones: a generated
// postnummer room is named "#dk" followed by 1 to 4 digits. All 385 of
// today's generated rows match it and none of the 27 hand-made rows does
// (checked on the full file when the fixture was cut).
func TestMeshguideGeneratedRule(t *testing.T) {
	for name, want := range map[string]bool{
		"#dk3": true, "#dk52": true, "#dk424": true, "#dk5000": true,
		"#dk": false, "#danmark": false, "#dk-fyn": false, "#dk12345": false,
		"#dkx1": false, "dk5000": false, "#dk5000a": false, "#xdk5000": false,
	} {
		if got := meshguideGeneratedName(name); got != want {
			t.Errorf("meshguideGeneratedName(%q) = %v, want %v", name, got, want)
		}
	}
}

// Every field is untrusted: a bad row is dropped and counted, never repaired.
func TestMeshguideRowCaps(t *testing.T) {
	long := strings.Repeat("a", 31)
	bad := map[string]string{
		"upper-case name":     meshguideRowJSON("#Town", "Town", "", 10, 56),
		"no #":                meshguideRowJSON("town", "Town", "", 10, 56),
		"name too long":       meshguideRowJSON("#"+long+"b", "Town", "", 10, 56),
		"name with space":     meshguideRowJSON("#to wn", "Town", "", 10, 56),
		"place too long":      meshguideRowJSON("#town-a", strings.Repeat("Å", 41), "", 10, 56),
		"place control char":  meshguideRowJSON("#town-b", "To\u0007wn", "", 10, 56),
		"place bidi override": meshguideRowJSON("#town-m", "\u202eTown", "", 10, 56),
		"place zero width":    meshguideRowJSON("#town-n", "To\u200bwn", "", 10, 56),
		"place markup kept?":  meshguideRowJSON("#town-c", "<b>", "", 10, 56), // allowed: rendered as text
		"scope upper case":    meshguideRowJSON("#town-d", "Town", "DK-fyn", 10, 56),
		"scope too long":      meshguideRowJSON("#town-e", "Town", long+"bc", 10, 56),
		"outside Denmark":     meshguideRowJSON("#town-f", "Town", "", 2.35, 48.85),
		"lat/lon swapped":     meshguideRowJSON("#town-g", "Town", "", 56, 10),
		"not a point":         `{"localChat":"#town-h","name":"T","scope":"","geometry":{"type":"Polygon","coordinates":[10,56]}}`,
		"three coordinates":   `{"localChat":"#town-i","name":"T","scope":"","geometry":{"type":"Point","coordinates":[10,56,3]}}`,
		"no geometry":         `{"localChat":"#town-j","name":"T","scope":""}`,
		"scope not a string":  `{"localChat":"#town-k","name":"T","scope":5,"geometry":{"type":"Point","coordinates":[10,56]}}`,
		"row not an object":   `"#town-l"`,
		"duplicate of town0":  meshguideRowJSON("#town0", "Again", "", 10, 56),
	}
	for what, row := range bad {
		t.Run(what, func(t *testing.T) {
			l, err := parseMeshguideChats([]byte(meshguideFileJSON(4, row)))
			if err != nil {
				t.Fatalf("file refused: %v", err)
			}
			if what == "place markup kept?" {
				if len(l.Channels) != 5 || l.Channels[4].Place != "<b>" || l.Rejected != 0 {
					t.Fatalf("markup in a place is text, kept as is: %+v", l)
				}
				return
			}
			if len(l.Channels) != 4 || l.Rejected != 1 {
				t.Fatalf("kept=%d rejected=%d, want 4/1: %v", len(l.Channels), l.Rejected, meshguideNames(l))
			}
			if l.Channels[0].Place != "Town 0" {
				t.Fatalf("the first of two equal names is kept: %+v", l.Channels[0])
			}
		})
	}
}

// The file's own "key" field (meshguide's city id) is ignored: the server
// never takes a key from the file, and no key is served for these rows.
func TestMeshguideKeyFieldIgnored(t *testing.T) {
	row := `{"key":"8b3387e9c5cdea6ac9e5edbaa115cd72","name":"Town","scope":"","localChat":"#town-key","geometry":{"type":"Point","coordinates":[10,56]}}`
	l, err := parseMeshguideChats([]byte(meshguideFileJSON(2, row)))
	if err != nil || len(l.Channels) != 3 {
		t.Fatalf("err=%v list=%+v", err, l)
	}
	srv := &Server{meshguide: newMeshguideServed(l)}
	body := getKnownChannels(t, srv, "/api/known-channels")
	if strings.Contains(body, "8b3387e9") || strings.Contains(body, `"key"`) {
		t.Fatalf("a key must never be served for a meshguide row: %s", body)
	}
}

// The row cap: at most 200 rows are kept, the rest are dropped and counted.
func TestMeshguideKeepCap(t *testing.T) {
	l, err := parseMeshguideChats([]byte(meshguideFileJSON(250)))
	if err != nil {
		t.Fatal(err)
	}
	if len(l.Channels) != meshguideMaxKept || l.Rejected != 50 {
		t.Fatalf("kept=%d rejected=%d", len(l.Channels), l.Rejected)
	}
}

func TestMeshguideFileRefusals(t *testing.T) {
	big := `{"chats":[` + strings.Repeat(" ", meshguideMaxFileBytes) + meshguideRowJSON("#a", "A", "", 10, 56) + `]}`
	cases := map[string]string{
		"empty file":          "",
		"truncated":           meshguideFileJSON(10)[:200],
		"not JSON":            "<html>502 Bad Gateway</html>",
		"empty list":          `{"chats":[]}`,
		"no chats key":        `{"rooms":[]}`,
		"chats not an array":  `{"chats":{"a":1}}`,
		"top level array":     `[` + meshguideRowJSON("#a", "A", "", 10, 56) + `]`,
		"null chats":          `{"chats":null}`,
		"too many rows":       meshguideFileJSON(meshguideMaxRows + 1),
		"over 1 MB":           big,
		"most rows bad":       meshguideFileJSON(2, `1`, `2`, `3`),
		"only generated rows": `{"chats":[` + meshguideRowJSON("#dk5000", "dk5000", "dk5000", 10.4, 55.4) + `]}`,
	}
	for what, raw := range cases {
		t.Run(what, func(t *testing.T) {
			if l, err := parseMeshguideChats([]byte(raw)); err == nil {
				t.Fatalf("accepted: %d rows", len(l.Channels))
			}
		})
	}
}

// writeMeshguideFile writes raw to path and dates it age ago.
func writeMeshguideFile(t *testing.T, path, raw string, age time.Duration) {
	t.Helper()
	if err := os.WriteFile(path, []byte(raw), 0o644); err != nil {
		t.Fatal(err)
	}
	mt := time.Now().Add(-age)
	if err := os.Chtimes(path, mt, mt); err != nil {
		t.Fatal(err)
	}
}

// A broken or shrunken file never replaces the last good one.
func TestMeshguideReloadKeepsLastGood(t *testing.T) {
	path := filepath.Join(t.TempDir(), "chats.json")
	writeMeshguideFile(t, path, string(readMeshguideFixture(t)), time.Hour)
	src := newMeshguideSource(path)
	if src.check() != meshguideLoaded {
		t.Fatalf("first load: %+v", src.status())
	}
	if n := len(src.load().Channels); n != 26 {
		t.Fatalf("kept %d", n)
	}
	age := 50 * time.Minute
	for what, raw := range map[string]string{
		"truncated":     string(readMeshguideFixture(t))[:500],
		"empty list":    `{"chats":[]}`,
		"unknown shape": `{"rooms":[]}`,
		"shrunk":        meshguideFileJSON(12), // 12 < 26/2
	} {
		writeMeshguideFile(t, path, raw, age)
		age -= time.Minute
		if got := src.check(); got != meshguideRefused {
			t.Fatalf("%s: check = %v", what, got)
		}
		if n := len(src.load().Channels); n != 26 {
			t.Fatalf("%s replaced the last good list (%d rows)", what, n)
		}
		st := src.status()
		if st.LastRefusal == "" || st.Refused == 0 || st.Rows != 34 {
			t.Fatalf("%s: status %+v", what, st)
		}
	}
	// The same refused file is not read again until it changes.
	if got := src.check(); got != meshguideUnchanged {
		t.Fatalf("unchanged refused file: %v", got)
	}
	// A list of at least half the size is taken.
	writeMeshguideFile(t, path, meshguideFileJSON(13), 10*time.Minute)
	if got := src.check(); got != meshguideLoaded || len(src.load().Channels) != 13 {
		t.Fatalf("half-size list refused: %v", got)
	}
	if got := src.check(); got != meshguideUnchanged {
		t.Fatalf("unchanged file read again: %v", got)
	}
	// A missing file keeps the list.
	os.Remove(path)
	if got := src.check(); got != meshguideRefused || len(src.load().Channels) != 13 {
		t.Fatalf("missing file: %v", got)
	}
}

// A file younger than 5 s may still be being written: it is read later.
func TestMeshguideFreshFileWaits(t *testing.T) {
	path := filepath.Join(t.TempDir(), "chats.json")
	writeMeshguideFile(t, path, string(readMeshguideFixture(t)), 0)
	src := newMeshguideSource(path)
	if got := src.check(); got != meshguideTooFresh || src.load() != nil {
		t.Fatalf("fresh file read: %v", got)
	}
	writeMeshguideFile(t, path, string(readMeshguideFixture(t)), time.Minute)
	if got := src.check(); got != meshguideLoaded {
		t.Fatalf("settled file: %v", got)
	}
}

// After a restart with a valid file, the list is served at once.
func TestMeshguideRestartServes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "chats.json")
	writeMeshguideFile(t, path, string(readMeshguideFixture(t)), time.Hour)
	for i := 0; i < 2; i++ { // two "processes" on one file
		src := newMeshguideSource(path)
		src.check()
		srv := &Server{meshguide: src}
		var resp KnownChannelsSnapshot
		if err := json.Unmarshal([]byte(getKnownChannels(t, srv, "/api/known-channels")), &resp); err != nil {
			t.Fatal(err)
		}
		if len(resp.Entries) != 26 || resp.Entries[0].Channel != "#horsens" || resp.Entries[0].Source != "meshguide" ||
			resp.Entries[0].Place != "Horsens" || resp.Entries[0].Scope != "dk-horsens" || resp.Entries[0].Region != "dk" {
			t.Fatalf("start %d: %+v", i, resp.Entries)
		}
		if resp.Meshguide == nil || resp.Meshguide.Rows != 34 || resp.Meshguide.Kept != 26 || resp.Meshguide.Generated != 7 ||
			resp.Meshguide.Rejected != 1 || resp.Meshguide.LoadedAt.IsZero() || resp.Meshguide.FileModifiedAt.IsZero() {
			t.Fatalf("status: %+v", resp.Meshguide)
		}
	}
}

func getKnownChannels(t testing.TB, srv *Server, url string) string {
	t.Helper()
	r := mux.NewRouter()
	r.HandleFunc("/api/known-channels", srv.handleKnownChannels).Methods("GET")
	req := httptest.NewRequest(http.MethodGet, url, nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("%s: status %d: %s", url, w.Code, w.Body)
	}
	return w.Body.String()
}

// Off unless meshguideChatsPath is set: no file is touched, nothing starts,
// and today's answer is served byte for byte.
func TestMeshguideOffNoFileNoChange(t *testing.T) {
	var touched int
	defer func(stat func(string) (os.FileInfo, error), read func(string) ([]byte, error)) {
		meshguideStat, meshguideReadFile = stat, read
	}(meshguideStat, meshguideReadFile)
	meshguideStat = func(string) (os.FileInfo, error) { touched++; return nil, os.ErrNotExist }
	meshguideReadFile = func(string) ([]byte, error) { touched++; return nil, os.ErrNotExist }

	for _, p := range []string{"", "   "} {
		cfg := &Config{MeshguideChatsPath: p}
		if src := startMeshguideChats(context.Background(), cfg, nil); src != nil {
			t.Fatalf("path %q started a source", p)
		}
	}
	if touched != 0 {
		t.Fatalf("the file system was touched %d times with the feature off", touched)
	}

	// Today's answers, as the handler wrote them before M3.
	srv := &Server{}
	if got, want := getKnownChannels(t, srv, "/api/known-channels?area=kommune:0265"), `{"fetchedAt":"0001-01-01T00:00:00Z","source":"","entries":[]}`+"\n"; got != want {
		t.Fatalf("empty answer changed:\n got %q\nwant %q", got, want)
	}
	cache := &knownChannelsCache{}
	snap, err := parseKnownChannelsJSON([]byte(knownChannelsFixture), "fixture://x", time.Unix(1700000000, 0).UTC())
	if err != nil {
		t.Fatal(err)
	}
	cache.ptr.Store(snap)
	srv = &Server{knownChannels: cache}
	for _, q := range []string{"", "?region=be", "?area=kommune:0265"} {
		want, _ := json.Marshal(filterSnapshotByRegion(snap, strings.TrimPrefix(q, "?region=")))
		if q == "?area=kommune:0265" {
			want, _ = json.Marshal(snap)
		}
		got := getKnownChannels(t, srv, "/api/known-channels"+q)
		if got != string(want)+"\n" {
			t.Fatalf("%s changed:\n got %s\nwant %s", q, got, want)
		}
	}
}

// cmd/server makes no outbound request for this: the meshguide files import
// no network package. The nightly job is the operator's.
func TestMeshguideNoOutboundImports(t *testing.T) {
	files, _ := filepath.Glob("meshguide_*.go")
	n := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		n++
		af, err := parser.ParseFile(token.NewFileSet(), f, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, im := range af.Imports {
			p, _ := strconv.Unquote(im.Path.Value)
			if p == "net" || strings.HasPrefix(p, "net/") {
				t.Errorf("%s imports %s", f, p)
			}
		}
	}
	if n == 0 {
		t.Fatal("no meshguide source files found")
	}
}

// hiddenProposals is a proposal service whose fresh snapshot hides names.
func hiddenProposals(names ...string) *channelProposalService {
	p := &channelProposalService{now: time.Now, db: new(sql.DB)} // never queried: the snapshot is fresh
	h := map[string]bool{}
	for _, n := range names {
		h[n] = true
	}
	p.approved = &approvedSnapshot{hidden: h, expires: time.Now().Add(time.Hour)}
	return p
}

// The channels the operator hides (revoked proposals) never show as
// suggestions, compared without case.
func TestMeshguideHiddenRemoved(t *testing.T) {
	srv := &Server{meshguide: newMeshguideServed(parseMeshguideFixture(t)), proposals: hiddenProposals("#DK-Fyn", "#aarhus")}
	body := getKnownChannels(t, srv, "/api/known-channels")
	var resp KnownChannelsSnapshot
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Entries) != 24 {
		t.Fatalf("entries %d", len(resp.Entries))
	}
	if strings.Contains(body, "#dk-fyn\"") || strings.Contains(body, "#aarhus") {
		t.Fatalf("a hidden channel is suggested: %s", body)
	}
}

// The community catalogue stays next to the meshguide rows; a channel in
// both is listed once, as the meshguide row, with the catalogue's text.
func TestMeshguideJoinsCatalogue(t *testing.T) {
	cache := &knownChannelsCache{}
	cache.ptr.Store(&KnownChannelsSnapshot{Source: "cat", Entries: []KnownChannelEntry{
		{Channel: "#antwerpen", Region: "be"},
		{Channel: "#DK-fyn", Region: "dk", Description: "Fyn og øerne"},
		{Channel: "#dk-fyn", Region: "se", Key: "c2VjcmV0"}, // another region: kept as is
	}})
	srv := &Server{knownChannels: cache, meshguide: newMeshguideServed(parseMeshguideFixture(t))}
	var resp KnownChannelsSnapshot
	if err := json.Unmarshal([]byte(getKnownChannels(t, srv, "/api/known-channels")), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Entries) != 28 || resp.Source != "cat" || resp.Entries[26].Channel != "#antwerpen" || resp.Entries[27].Region != "se" {
		t.Fatalf("entries %d: %+v", len(resp.Entries), resp.Entries)
	}
	for _, e := range resp.Entries {
		if e.Channel == "#dk-fyn" && e.Region == "dk" && e.Description != "Fyn og øerne" {
			t.Fatalf("catalogue text lost: %+v", e)
		}
		if strings.EqualFold(e.Channel, "#dk-fyn") && e.Region == "dk" && e.Source != "meshguide" {
			t.Fatalf("duplicate catalogue row kept: %+v", e)
		}
	}
	if err := json.Unmarshal([]byte(getKnownChannels(t, srv, "/api/known-channels?region=be")), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Entries) != 1 {
		t.Fatalf("region filter: %+v", resp.Entries)
	}
}

// The relative path resolves against the config file's directory, like
// hashRegionsPath.
func TestMeshguideConfigPathResolves(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"meshguideChatsPath":"meshguide/chats.json"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := cfg.MeshguideChatsFile(), filepath.Join(dir, "meshguide", "chats.json"); got != want {
		t.Fatalf("got %q want %q", got, want)
	}
	if got := (&Config{MeshguideChatsPath: " /abs/chats.json "}).MeshguideChatsFile(); got != "/abs/chats.json" {
		t.Fatalf("absolute: %q", got)
	}
}

// #1849: what the comment in config.example.json and the guide say about a
// relative meshguideChatsPath. It is joined to the directory where the
// server found config.json: the -config-dir directory, or its data/
// subdirectory when the config is there. A symlinked config.json is not
// followed, so in the Docker image (/app/config.json is a link to
// /app/data/config.json, the server runs with -config-dir /app) a relative
// path is read under /app, not next to the config in the data volume.
func TestMeshguideConfigPathRelativeToFoundConfig(t *testing.T) {
	write := func(t *testing.T, p string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(`{"meshguideChatsPath":"chats.json"}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	load := func(t *testing.T, dir string) string {
		t.Helper()
		cfg, err := LoadConfig(dir)
		if err != nil {
			t.Fatal(err)
		}
		return cfg.MeshguideChatsFile()
	}

	t.Run("config in data/", func(t *testing.T) {
		dir := t.TempDir()
		write(t, filepath.Join(dir, "data", "config.json"))
		if got, want := load(t, dir), filepath.Join(dir, "data", "chats.json"); got != want {
			t.Fatalf("got %q want %q", got, want)
		}
	})

	t.Run("symlinked config: the link's directory, not the target's", func(t *testing.T) {
		app := t.TempDir()
		write(t, filepath.Join(app, "data", "config.json"))
		if err := os.Symlink(filepath.Join(app, "data", "config.json"), filepath.Join(app, "config.json")); err != nil {
			t.Skipf("no symlinks here: %v", err)
		}
		if got, want := load(t, app), filepath.Join(app, "chats.json"); got != want {
			t.Fatalf("got %q want %q (not %q)", got, want, filepath.Join(app, "data", "chats.json"))
		}
	})

	t.Run("default -config-dir .: the working directory", func(t *testing.T) {
		dir := t.TempDir()
		write(t, filepath.Join(dir, "config.json"))
		t.Chdir(dir)
		got := load(t, ".")
		if got != "chats.json" {
			t.Fatalf("got %q want the relative %q", got, "chats.json")
		}
		// The process opens it against the working directory, which is
		// config.json's. t.TempDir can sit behind a symlink (macOS /var),
		// so compare real paths.
		abs, err := filepath.Abs(got)
		if err != nil {
			t.Fatal(err)
		}
		gotDir, _ := filepath.EvalSymlinks(filepath.Dir(abs))
		wantDir, _ := filepath.EvalSymlinks(dir)
		if gotDir != wantDir {
			t.Fatalf("opened in %q, want next to config.json in %q", gotDir, wantDir)
		}
	})
}

// A modification time in the future (clock skew, a touch) is read, not
// waited for forever.
func TestMeshguideFutureMtimeLoads(t *testing.T) {
	path := filepath.Join(t.TempDir(), "chats.json")
	writeMeshguideFile(t, path, string(readMeshguideFixture(t)), -time.Hour)
	if got := newMeshguideSource(path).check(); got != meshguideLoaded {
		t.Fatalf("future mtime: %v", got)
	}
}

// The read is capped, so a file that grew after the stat is not read whole.
func TestMeshguideReadCapped(t *testing.T) {
	path := filepath.Join(t.TempDir(), "big.json")
	if err := os.WriteFile(path, make([]byte, 3*meshguideMaxFileBytes), 0o644); err != nil {
		t.Fatal(err)
	}
	raw, err := readFileCapped(path)
	if err != nil || len(raw) != meshguideMaxFileBytes+1 {
		t.Fatalf("read %d bytes, err %v", len(raw), err)
	}
	if _, err := parseMeshguideChats(raw); err == nil {
		t.Fatal("an oversized read was accepted")
	}
}

// #1326 review F1: meshguide.lastRefusal is served to anyone, so every
// reason is a fixed text. No path, no operating-system error text and no
// file content reaches the answer. The details go to the log. Each case
// drives one reason. The final check makes sure a new reason gets a case
// here.
func TestMeshguideRefusalReasonsFixed(t *testing.T) {
	var logs bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(prev)

	big := strings.Repeat(" ", meshguideMaxFileBytes+1)
	cases := []struct {
		what, want string
		raw        string
		setup      func(t *testing.T, path string) // writes the version to refuse
		prior      bool                            // load the fixture first
		logHas     string                          // a detail the log must hold
	}{
		{what: "missing", want: meshguideRefusedUnreadable, setup: func(*testing.T, string) {}, logHas: "no such file"},
		{what: "a directory", want: meshguideRefusedUnreadable, setup: func(t *testing.T, path string) {
			if err := os.Mkdir(path, 0o755); err != nil {
				t.Fatal(err)
			}
			mt := time.Now().Add(-time.Hour)
			os.Chtimes(path, mt, mt)
		}, logHas: "is a directory"},
		{what: "over 1 MB", want: meshguideRefusedTooBig, raw: big},
		{what: "empty", want: meshguideRefusedNotObject, raw: ""},
		{what: "HTML", want: meshguideRefusedNotObject, raw: "<html>502 SECRETMARK</html>"},
		{what: "truncated", want: meshguideRefusedBadJSON, raw: `{"chats":[{"name":"SECRETMARK`},
		{what: "wrong type", want: meshguideRefusedBadJSON, raw: `{"chats":{"SECRETMARK":1}}`},
		{what: "no chats", want: meshguideRefusedNoChats, raw: `{"SECRETMARK":[]}`},
		{what: "null chats", want: meshguideRefusedNoChats, raw: `{"chats":null}`},
		{what: "empty list", want: meshguideRefusedEmpty, raw: `{"chats":[]}`},
		{what: "too many rows", want: meshguideRefusedTooMany, raw: meshguideFileJSON(meshguideMaxRows + 1)},
		{what: "mostly bad", want: meshguideRefusedMostlyBad, raw: meshguideFileJSON(2, `"SECRETMARK"`, `2`, `3`)},
		{what: "only generated", want: meshguideRefusedNoRow, raw: `{"chats":[` + meshguideRowJSON("#dk5000", "SECRETMARK", "dk5000", 10.4, 55.4) + `]}`},
		{what: "shrunk", want: meshguideRefusedShrunk, raw: meshguideFileJSON(12), prior: true, logHas: "12 rows kept"},
	}
	hit := map[string]bool{}
	for _, c := range cases {
		t.Run(c.what, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "secret-dir")
			if err := os.Mkdir(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, "chats.json")
			src := newMeshguideSource(path)
			if c.prior {
				writeMeshguideFile(t, path, string(readMeshguideFixture(t)), 2*time.Hour)
				if got := src.check(); got != meshguideLoaded {
					t.Fatalf("prior load: %v", got)
				}
			}
			if c.setup != nil {
				c.setup(t, path)
			} else {
				writeMeshguideFile(t, path, c.raw, time.Hour)
			}
			logs.Reset()
			if got := src.check(); got != meshguideRefused {
				t.Fatalf("check = %v", got)
			}
			st := src.status()
			if st.LastRefusal != c.want {
				t.Fatalf("lastRefusal %q, want %q", st.LastRefusal, c.want)
			}
			hit[st.LastRefusal] = true
			body := getKnownChannels(t, &Server{meshguide: src}, "/api/known-channels")
			for _, leak := range []string{dir, "secret-dir", "chats.json", "SECRETMARK", "no such file", "is a directory", "stat ", "open ", "read "} {
				if strings.Contains(body, leak) {
					t.Fatalf("the answer holds %q: %s", leak, body)
				}
			}
			if !strings.Contains(body, strconv.Quote(c.want)) {
				t.Fatalf("the answer lacks the reason: %s", body)
			}
			// The details stay in the operator's log.
			if !strings.Contains(logs.String(), path) || !strings.Contains(logs.String(), c.want) || !strings.Contains(logs.String(), c.logHas) {
				t.Fatalf("log lacks the path, the reason or %q: %s", c.logHas, logs.String())
			}
		})
	}
	for _, r := range meshguideRefusalReasons {
		if !hit[r] {
			t.Errorf("reason %q has no case here", r)
		}
	}
}

// Review of M3: lastRefusal stays after a later good load. lastRefusalAt
// says when it happened, so a reader can tell it is older than loadedAt.
func TestMeshguideLastRefusalAt(t *testing.T) {
	path := filepath.Join(t.TempDir(), "chats.json")
	src := newMeshguideSource(path)
	t0 := time.Date(2030, 1, 1, 10, 0, 0, 0, time.UTC) // after the file's mtime, so it is not too fresh
	src.now = func() time.Time { return t0 }
	if got := src.check(); got != meshguideRefused { // missing file
		t.Fatalf("missing file: %v", got)
	}
	st := src.status()
	if st.LastRefusalAt == nil || !st.LastRefusalAt.Equal(t0) {
		t.Fatalf("lastRefusalAt %v, want %v", st.LastRefusalAt, t0)
	}
	t1 := t0.Add(time.Hour)
	src.now = func() time.Time { return t1 }
	writeMeshguideFile(t, path, string(readMeshguideFixture(t)), time.Hour)
	if got := src.check(); got != meshguideLoaded {
		t.Fatalf("good file: %v", got)
	}
	st = src.status()
	if st.LastRefusal == "" || st.LastRefusalAt == nil || !st.LastRefusalAt.Equal(t0) || !st.LastRefusalAt.Before(st.LoadedAt) {
		t.Fatalf("after a good load: lastRefusal %q at %v, loadedAt %v", st.LastRefusal, st.LastRefusalAt, st.LoadedAt)
	}
	// Never refused: no key.
	b, _ := json.Marshal(newMeshguideServed(parseMeshguideFixture(t)).status())
	var m map[string]json.RawMessage
	_ = json.Unmarshal(b, &m)
	if _, ok := m["lastRefusalAt"]; ok {
		t.Fatalf("lastRefusalAt served with no refusal: %s", b)
	}
}
