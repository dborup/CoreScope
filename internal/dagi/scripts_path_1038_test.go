package dagi

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// #1038 F1: the two build scripts write where the assets are embedded from
// (internal/dagi/dagi), not to cmd/server/dagi, which the move deleted.
// Each script is imported (not run) with python3 and its ASSET_DIR must be
// this package's AssetDir, holding every embedded file; build-dagi.py's
// default --out and build-dagi-population.py's OUT come from it.
func TestBuildScriptsWriteTheEmbeddedAssets1038(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not installed")
	}
	want, err := filepath.Abs(AssetDir)
	if err != nil {
		t.Fatal(err)
	}
	if want, err = filepath.EvalSymlinks(want); err != nil {
		t.Fatal(err)
	}
	const probe = `import importlib.util, os, sys
spec = importlib.util.spec_from_file_location("script", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(os.path.realpath(m.ASSET_DIR))
print(os.path.realpath(getattr(m, "OUT", os.path.join(m.ASSET_DIR, "-"))))`
	for _, script := range []string{"build-dagi.py", "build-dagi-population.py"} {
		path := filepath.Join("..", "..", "scripts", script)
		src, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(src), `"cmd", "server", "dagi"`) {
			t.Errorf("%s still names cmd/server/dagi", script)
		}
		out, err := exec.Command(python, "-I", "-c", probe, path).CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v\n%s", script, err, out)
		}
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		if len(lines) != 2 || lines[0] != want || filepath.Dir(lines[1]) != want {
			t.Errorf("%s writes to %q, want %q", script, lines, want)
		}
	}
	entries, err := Assets.ReadDir(AssetDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if _, err := os.Stat(filepath.Join(want, e.Name())); err != nil {
			t.Errorf("embedded %s is not in %s: %v", e.Name(), want, err)
		}
	}
}
