# Vendored meshguide.dk scope engine (#1035)

These files are copied **unmodified** from
[github.com/twinoak/meshguide.dk](https://github.com/twinoak/meshguide.dk) at commit
`9a5d7f5fd210d863067f87581e75eaf562327d71` (2026-11-11). They are licensed under the
WTFPL v2 (see `LICENSE`, copied from the same commit).

| File | Upstream path | sha256 |
|---|---|---|
| `lib/scopes.js` | `lib/scopes.js` | `88d658b7ba928e960e1d7ce387b909ddab7d8e3243ff6e37241993711268a32c` |
| `regions.json` | `regions.json` | `1076248933dc1c78fe37832605ca61470cca8a0fbcbd207c655237d53ef78817` |
| `postnumre/index.json` | `postnumre/index.json` | `72586f3b62a5af8971cf093f8c7c9b34654a04de33121819b3e7f2b27646b624` |
| `postnumre/fyn.json` | `postnumre/fyn.json` | `8bc78645ab065da0a63b9c2611b91ee01dfa33078a5d0632ef0112d6f91da213` |
| `postnumre/sjaelland.json` | `postnumre/sjaelland.json` | `2a5ea0d9c708346ea3ef5924f413a80cd9b88c158c35ae3f926babe43265300e` |
| `LICENSE` | `LICENSE` | `997326d9ba812e87b8e6fad3c1dc7530f58624c9f4d90b9521f0938b5a03dc60` |

How they are used:

- `scripts/gen-scope-guide.mjs` imports `lib/scopes.js` and runs it offline over
  `regions.json` and the two postnummer files. It writes
  `internal/scopeguide/scopeguide-table.json` (the per-postnummer table) and
  `internal/scopeguide/testdata/conformance.json` (meshguide's own answers for a grid of
  points, which the Go code must reproduce). Run it by hand; the output is checked in.
- At runtime the Go package embeds `regions.json` (for the region hit test) and the
  generated table. The postnummer files are only read by the generator.

`.gitattributes` marks this directory `-text`, so the bytes (and the hashes above)
survive checkout. `test-1035-scope-guide.js` and the Go tests check the hashes.

## Drift check (#1035 M4)

`node scripts/meshguide-drift.mjs` compares this pinned copy with upstream `main` (resolved to
a commit, so all files come from one commit) and with the live `https://meshguide.dk/regions.json`
that `ops/meshguide-sync/sync_areas.py` syncs config areas from. Both copies stay (owner
decision 10 on #1035); the check only reports when they diverge. It prints files, region scopes
and postnumre that were added (`+`), removed (`-`) or changed (`~`: name, polygon, or a postnummer
moved to another file), and flags a changed `lib/scopes.js` for a code review. Exit 0 means no
difference, 1 a difference, 2 an error. It never changes anything.

`.github/workflows/meshguide-scopes-check.yml` runs it weekly; a failed run is the warning and its
log is the diff. It is not part of PR CI. `test-1035-meshguide-drift.js` tests it offline on fixtures.

## Updating the pin

There is no automatic update. An update is one reviewed PR:

1. `node scripts/meshguide-drift.mjs --save /tmp/mg-candidate` prints the diff and the upstream
   commit, and writes the upstream files to that directory.
2. If `lib/scopes.js` changed, read its code diff first (it runs in the generator).
3. Preview the regenerated table without touching the pin:
   `node scripts/gen-scope-guide.mjs --meshguide /tmp/mg-candidate --out /tmp/mg-table`.
4. Re-vendor: copy the candidate files over this directory, set `UPSTREAM.commit` in
   `scripts/gen-scope-guide.mjs` to the new commit, and update the commit and the sha256 table in
   this README (and the commit `test-1035-scope-guide.js` pins).
5. Regenerate the table: `node scripts/gen-scope-guide.mjs` (then `--check` must pass).
6. Review `git diff` of `internal/scopeguide/scopeguide-table.json` and
   `testdata/conformance.json`, and run `node test-1035-scope-guide.js`,
   `node test-1035-meshguide-drift.js` and `cd internal/scopeguide && go test ./...`.
   Point tests that pin meshguide's answers may need the new answers; check each one against the
   upstream change rather than just accepting it.
7. If the live site still differs, that is `sync_areas.py`'s side; run it (`--dry-run` first)
   where it is used.
