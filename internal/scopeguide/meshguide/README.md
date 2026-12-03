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
survive checkout. `test-1035-scope-guide.js` and the Go tests check the hashes. To update,
replace the files with a newer upstream commit, update this README, rerun the generator and
review the diff of the table.
