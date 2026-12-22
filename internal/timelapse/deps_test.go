package timelapse

import (
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/cardkit"
)

// The timelapse (#1038 M6) depends on the shared drawing primitives, the
// area card's palette and projection, and the standard library only: no
// database, no HTTP, no file I/O.
func TestDependencies(t *testing.T) {
	b, err := os.ReadFile("go.mod")
	if err != nil {
		t.Fatal(err)
	}
	mod := string(b)
	if !regexp.MustCompile(`(?m)^go 1\.22$`).MatchString(mod) {
		t.Error("go directive must stay 1.22 (the server's)")
	}
	allowed := map[string]bool{"github.com/meshcore-analyzer/cardkit": true, "github.com/meshcore-analyzer/areacard": true, "golang.org/x/image": true, "golang.org/x/text": true}
	req := regexp.MustCompile(`(?m)^\s*(?:require\s+)?([a-z0-9.\-]+\.[a-z]{2,}/[^\s]+) v[0-9]`)
	for _, m := range req.FindAllStringSubmatch(mod, -1) {
		if !allowed[m[1]] {
			t.Errorf("unexpected dependency %s", m[1])
		}
	}
	files, _ := filepath.Glob("*.go")
	fset := token.NewFileSet()
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		af, err := parser.ParseFile(fset, f, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, im := range af.Imports {
			p, _ := strconv.Unquote(im.Path.Value)
			if strings.Contains(p, ".") && p != "github.com/meshcore-analyzer/cardkit" && p != "github.com/meshcore-analyzer/areacard" {
				t.Errorf("%s imports %s: only cardkit, areacard and the standard library", f, p)
			}
			if p == "net/http" || p == "net" || p == "os" || p == "database/sql" || p == "time" && f != "schedule.go" {
				t.Errorf("%s imports %s: the renderer does no I/O and reads no clock", f, p)
			}
		}
	}
}

// Every drawing primitive is cardkit's (#812: reuse, no duplicates): the
// package draws discs, lines, polygons and text only through cardkit, and
// touches pixels itself only to copy, quantize and encode them.
func TestDrawsOnlyThroughCardkit(t *testing.T) {
	files, _ := filepath.Glob("*.go")
	own := regexp.MustCompile(`\bfunc \([^)]*\) (Blend|Disc|Line|Polyline|FillRect|FillEvenOdd|Clear|Pill|Draw)\(|"image/draw"|"image/gif"|"compress/lzw"`)
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range own.FindAllString(string(b), -1) {
			t.Errorf("%s: %s: draw through cardkit, encode through gifenc.go", f, m)
		}
	}
}

// The role colours are ROLE_COLORS' shipped defaults (public/roles.js
// WONG_ROLE_DEFAULTS), the same in both modes; the rest is the area
// card's palette, which internal/areacard pins to customize-v2.js.
func TestDefaultRoleColoursMatchFrontend(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "public", "roles.js"))
	if err != nil {
		t.Fatal(err)
	}
	wong := regexp.MustCompile(`(?s)WONG_ROLE_DEFAULTS = \{(.*?)\}`).FindSubmatch(b)
	if wong == nil {
		t.Fatal("WONG_ROLE_DEFAULTS not found in roles.js")
	}
	for _, dark := range []bool{false, true} {
		pal := DefaultPalette(dark)
		for _, f := range roleFields(&pal) {
			m := regexp.MustCompile(`\b` + f.Key + `:\s*'([^']+)'`).FindSubmatch(wong[1])
			if m == nil {
				t.Fatalf("roles.js has no default for %s", f.Key)
			}
			want, ok := cardkit.ParseCSSColor(string(m[1]))
			if !ok || *f.C != want {
				t.Errorf("dark=%v %s: %v, roles.js says %s", dark, f.Key, *f.C, m[1])
			}
		}
		if pal.Palette != DefaultPalette(dark).Palette {
			t.Error("the base palette is not the area card's")
		}
	}
	pal, bad := ResolveTheme(nil, nil, map[string]string{"repeater": "#123456", "room": "nope"}, true)
	if want, _ := cardkit.ParseCSSColor("#123456"); pal.Repeater != want {
		t.Errorf("nodeColors.repeater not applied: %v", pal.Repeater)
	}
	if len(bad) != 1 || bad[0] != "nodeColors.room" || pal.Room != DefaultPalette(true).Room {
		t.Errorf("bad %v, room %v: an unreadable colour keeps the default and is reported by key", bad, pal.Room)
	}
}

// CI runs the package under -race and the budget once more without it;
// the Dockerfile copies the module, or the server image does not build.
func TestRunsInCIAndDocker(t *testing.T) {
	read := func(p string) string {
		b, err := os.ReadFile(filepath.Join("..", "..", p))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	wf := read(".github/workflows/deploy.yml")
	if !strings.Contains(wf, "(cd internal/timelapse && go test -race ./...)") {
		t.Error("deploy.yml does not run internal/timelapse under -race")
	}
	if !regexp.MustCompile(`\(cd internal/timelapse && go test -count=1 -run '[^']*TestRenderWithinBudget[^']*TestGIFSizeBound`).MatchString(wf) {
		t.Error("deploy.yml has no non-race step running TestRenderWithinBudget and TestGIFSizeBound for internal/timelapse")
	}
	if !strings.Contains(read("Dockerfile"), "COPY internal/timelapse/ ../../internal/timelapse/") {
		t.Error("Dockerfile does not copy internal/timelapse")
	}
}
