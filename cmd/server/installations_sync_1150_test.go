package main

import (
	"database/sql"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

// #1150 — one list of installations. antennaclaim.Installations is the
// source; every other copy must equal it, in order:
//   - dbschema.InstallationValues and the IN list of the CHECK a fresh
//     database gets;
//   - INSTALLATION_GROUPS in public/antenna-claims.js (and its groups, in
//     order);
//   - the OpenAPI text and ErrDetailsInstallation;
//   - the Installation row of docs/user-guide/antenna-height-claims.md.

var wantInstallationGroups1150 = []string{"Outdoor on a building", "Indoor", "High places", "Mobile", "Other"}

// wantInstallationMembership1150 is which group each value is in, as
// "Group: value,value" in order. The form (INSTALLATION_GROUPS) and the
// grouped table of the user guide must both equal it.
var wantInstallationMembership1150 = []string{
	"Outdoor on a building: roof,chimney,wall,balcony",
	"Indoor: attic,window,indoor",
	"High places: mast,tower,tree",
	"Mobile: vehicle,portable",
	"Other: other",
}

// membership folds ordered (group, value) pairs into "Group: v,v" lines.
func membership(pairs [][2]string) []string {
	var out []string
	idx := map[string]int{}
	for _, p := range pairs {
		i, ok := idx[p[0]]
		if !ok {
			i = len(out)
			idx[p[0]] = i
			out = append(out, p[0]+":")
		}
		sep := " "
		if strings.HasSuffix(out[i], ":") == false {
			sep = ","
		}
		out[i] += sep + p[1]
	}
	return out
}

func syncWant(t *testing.T) string {
	t.Helper()
	if len(antennaclaim.Installations) != 13 {
		t.Fatalf("antennaclaim.Installations has %d values, want 13", len(antennaclaim.Installations))
	}
	return strings.Join(antennaclaim.Installations, ",")
}

func TestInstallationsSync1150_DBSchema(t *testing.T) {
	want := syncWant(t)
	if got := strings.Join(dbschema.InstallationValues, ","); got != want {
		t.Fatalf("dbschema.InstallationValues = %s\nwant %s", got, want)
	}
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "sync.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := dbschema.EnsureNodeAntennaClaims(db); err != nil {
		t.Fatal(err)
	}
	var ddl string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'node_antenna_claims'`).Scan(&ddl); err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`installation IN \(([^)]*)\)`).FindAllStringSubmatch(ddl, -1)
	if len(m) != 1 {
		t.Fatalf("%d installation IN lists in the DDL", len(m))
	}
	if got := strings.ReplaceAll(strings.ReplaceAll(m[0][1], "'", ""), " ", ""); got != want {
		t.Fatalf("CHECK IN list = %s\nwant %s", got, want)
	}
}

// jsInstallationGroups parses INSTALLATION_GROUPS out of the real file:
// [['Group', [['value', 'Label'], …]], …].
func jsInstallationGroups(t *testing.T) (groups []string, values []string, jsPairs [][2]string) {
	t.Helper()
	src, err := os.ReadFile(filepath.Join("..", "..", "public", "antenna-claims.js"))
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	start := strings.Index(s, "var INSTALLATION_GROUPS = [")
	if start < 0 {
		t.Fatal("public/antenna-claims.js has no INSTALLATION_GROUPS")
	}
	end := strings.Index(s[start:], "\n  ];")
	if end < 0 {
		t.Fatal("INSTALLATION_GROUPS is not closed by a line '  ];'")
	}
	block := s[start : start+end]
	for _, g := range regexp.MustCompile(`\['([^']+)',\s*\[`).FindAllStringSubmatch(block, -1) {
		groups = append(groups, g[1])
	}
	for _, gm := range regexp.MustCompile(`\['([^']+)',\s*\[((?:\['[a-z]+',\s*'[^']+'\](?:,\s*)?)+)\]\]`).FindAllStringSubmatch(block, -1) {
		for _, v := range regexp.MustCompile(`\['([a-z]+)',`).FindAllStringSubmatch(gm[2], -1) {
			jsPairs = append(jsPairs, [2]string{gm[1], v[1]})
		}
	}
	for _, v := range regexp.MustCompile(`\['([a-z]+)',\s*'[^']+'\]`).FindAllStringSubmatch(block, -1) {
		values = append(values, v[1])
	}
	return groups, values, jsPairs
}

func TestInstallationsSync1150_JS(t *testing.T) {
	want := syncWant(t)
	groups, values, pairs := jsInstallationGroups(t)
	if got := strings.Join(values, ","); got != want {
		t.Fatalf("INSTALLATION_GROUPS values = %s\nwant %s", got, want)
	}
	if got := strings.Join(groups, "|"); got != strings.Join(wantInstallationGroups1150, "|") {
		t.Fatalf("INSTALLATION_GROUPS groups = %s", got)
	}
	if got, want := strings.Join(membership(pairs), "\n"), strings.Join(wantInstallationMembership1150, "\n"); got != want {
		t.Fatalf("INSTALLATION_GROUPS membership =\n%s\nwant\n%s", got, want)
	}
}

func TestInstallationsSync1150_OpenAPIAndError(t *testing.T) {
	want := syncWant(t)
	post := routeDescriptions()["POST /api/nodes/{pubkey}/antenna-claims"].Description
	m := regexp.MustCompile(`installation: ([a-z|]+),`).FindStringSubmatch(post)
	if m == nil || strings.ReplaceAll(m[1], "|", ",") != want {
		t.Fatalf("OpenAPI installation list = %v\nwant %s", m, want)
	}
	e := regexp.MustCompile(`must be one of ([a-z, ]+) or ([a-z]+)$`).FindStringSubmatch(antennaclaim.ErrDetailsInstallation.Error())
	if e == nil || strings.ReplaceAll(e[1], " ", "")+","+e[2] != want {
		t.Fatalf("ErrDetailsInstallation = %q\nwant the values %s", antennaclaim.ErrDetailsInstallation, want)
	}
}

func TestInstallationsSync1150_Docs(t *testing.T) {
	want := syncWant(t)
	src, err := os.ReadFile(filepath.Join("..", "..", "docs", "user-guide", "antenna-height-claims.md"))
	if err != nil {
		t.Fatal(err)
	}
	var row string
	for _, l := range strings.Split(string(src), "\n") {
		if strings.HasPrefix(l, "| Installation |") {
			if row != "" {
				t.Fatal("two Installation rows in the user guide")
			}
			row = l
		}
	}
	var values []string
	for _, v := range regexp.MustCompile("`([a-z]+)`").FindAllStringSubmatch(row, -1) {
		values = append(values, v[1])
	}
	if got := strings.Join(values, ","); got != want {
		t.Fatalf("user guide Installation row values = %s\nwant %s\nrow: %s", got, want, row)
	}
	// The grouped table: | Group | `value` | Label |; an empty Group cell
	// continues the group above.
	var pairs [][2]string
	in, group := false, ""
	for _, l := range strings.Split(string(src), "\n") {
		if strings.HasPrefix(l, "| Group | Value |") {
			in = true
			continue
		}
		if !in {
			continue
		}
		if !strings.HasPrefix(l, "|") {
			break
		}
		cells := strings.Split(strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(l), "|"), "|"), "|")
		if len(cells) < 2 || strings.HasPrefix(strings.TrimSpace(cells[0]), "---") {
			continue
		}
		if g := strings.TrimSpace(cells[0]); g != "" {
			group = g
		}
		pairs = append(pairs, [2]string{group, strings.Trim(strings.TrimSpace(cells[1]), "`")})
	}
	if got, want := strings.Join(membership(pairs), "\n"), strings.Join(wantInstallationMembership1150, "\n"); got != want {
		t.Fatalf("user guide grouped table =\n%s\nwant\n%s", got, want)
	}
}
