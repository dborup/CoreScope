#!/usr/bin/env python3
"""Optional ops tool: sync CoreScope's config.json "areas" from meshguide.dk's
community-run region/city dataset (polygons + channel-scope links).

Only for deployments that use meshguide.dk's region data (e.g. meshview.dk).
Run it by hand or from cron/systemd; it is never part of the CoreScope binary
and nothing in CoreScope calls it. Relates to #740.

Usage:
    sync_areas.py --config /path/to/config.json [--dry-run]
    sync_areas.py --self-test        # no network, no real config

What it does:
  1. Fetches <base>/regions.json (polygon per scope) and <base>/cities.json
     (scope confirmation + names), with a User-Agent naming CoreScope. A
     failed fetch exits non-zero with a message; the config is never touched.
  2. For areas already in config.json's "areas" that match a meshguide region
     (CROSSWALK below, hand-verified, never guessed), adds the scope to
     regionScopes and replaces the polygon with meshguide's.
  3. Adds each meshguide region we do not have as a new area, if it has a
     real (non-empty) scope.
  4. Areas in KNOWN_GAPS are left alone and reported each run.

Only adds: no area and no regionScopes entry is ever removed or renamed.
Scope names are compared exactly, never case-insensitively: a scope key is the
SHA-256 of the exact name, so "#dk" and "#DK" are different scopes.

A timestamped backup of config.json is written before any change. The running
server reads config only at startup, so restart it afterwards.
"""
import argparse
import contextlib
import io
import json
import os
import re
import sys
import tempfile
import urllib.request
from datetime import datetime, timezone

DEFAULT_BASE = "https://meshguide.dk"
USER_AGENT = "CoreScope-meshguide-sync (+https://github.com/dborup/CoreScope)"

# Hand-verified area-key -> meshguide scope mappings (checked against
# meshguide's regions.json/cities.json on 2026-11-29: all 14 scopes exist).
CROSSWALK = {
    "DK": "dk",
    "JYL": "dk-jylland",
    "DK_NJ": "dk-nj",
    "DK_MJ": "dk-mj",
    "DK_OJ": "dk-oj",
    "DK_3K": "dk-3kant",
    "AAR": "dk-aarhus",
    "AAL": "dk-aalborg",
    "FYN": "dk-fyn",
    "ODE": "dk-fyn-odense",
    "SJL": "dk-sjl",
    "DK_NSJ": "dk-nordsjaelland",
    "DK_LF": "dk-lo-fa",
    "RNN": "dk-bhm",
}

# Areas deliberately NOT linked, and why; printed each run.
KNOWN_GAPS = {
    "DK_VJ": 'meshguide now has dk-vj "Vestjylland", but its outline has not been compared with our DK_VJ, so it is not confirmed to be the same place -- not linked',
    "DK_SJ": 'meshguide\'s dk-sdk is "Syddanmark" (a broader region than Sonderjylland) -- not linked',
    "CPH": 'meshguide has dk-kbh "Kobenhavn" (the city); not confirmed identical to Storkobenhavn -- not linked',
    "SE_SKA": 'meshguide\'s se12 is "SydSverige" -- close but not confirmed identical to Skane -- not linked',
}


def fetch_json(url):
    """GET url as JSON with an honest User-Agent; exit non-zero on any failure."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.load(r)
    except Exception as e:  # network, HTTP status, bad JSON: never continue silently
        raise SystemExit(f"sync_areas: fetching {url} failed: {e}")


def normalize_key(scope):
    """dk-fyn-odense -> DK_FYN_ODENSE, se12 -> SE12"""
    return re.sub(r"[^A-Za-z0-9]+", "_", scope).strip("_").upper()


def geojson_ring_to_polygon(geometry):
    """First ring of a GeoJSON Polygon: [lon,lat] -> [lat,lon], closing point dropped."""
    if not geometry or geometry.get("type") != "Polygon":
        return None
    coords = geometry.get("coordinates") or []
    if not coords:
        return None
    ring = coords[0]
    if len(ring) > 1 and ring[0] == ring[-1]:
        ring = ring[:-1]
    return [[round(lat, 6), round(lon, 6)] for lon, lat in ring]


def sync(cfg, regions, cities):
    """Apply meshguide data to cfg in place. Returns (changed, warnings)."""
    # cities.json lists regions with scope "" when no real scope is assigned yet.
    no_scope_keys = {k for k, v in cities.items() if not v.get("scope")}
    areas = cfg.setdefault("areas", {})
    changed = []
    warnings = []

    # scopes confirmed real even without a regions.json polygon (e.g. "dk"
    # itself only has a cities.json point, no drawn boundary)
    confirmed_scopes = {v.get("scope") for v in cities.values() if v.get("scope")}
    confirmed_scopes |= set(regions.keys())

    # 0) migrate the stray singular "regionScope" key an early version wrote
    # (the app reads the list "regionScopes"); the value is kept, never lost.
    for area_key, entry in areas.items():
        legacy_scope = entry.pop("regionScope", None)
        if legacy_scope:
            scopes_list = entry.setdefault("regionScopes", [])
            if legacy_scope not in scopes_list:
                scopes_list.append(legacy_scope)
            changed.append(f"migrated {area_key} ({entry.get('label')}) regionScope -> regionScopes")

    # 1) enrich existing crosswalked areas
    for area_key, scope in CROSSWALK.items():
        entry = areas.get(area_key)
        if entry is None:
            warnings.append(
                f'CROSSWALK references area "{area_key}" which no longer exists in config.json -- skipped'
            )
            continue
        if scope not in confirmed_scopes:
            warnings.append(
                f'CROSSWALK maps {area_key} -> "{scope}" but meshguide no longer has that scope -- skipped'
            )
            continue
        before = json.dumps(entry, sort_keys=True)
        scopes_list = entry.setdefault("regionScopes", [])
        if scope not in scopes_list:  # exact, case-sensitive
            scopes_list.append(scope)
        polygon = geojson_ring_to_polygon((regions.get(scope) or {}).get("geometry"))
        if polygon:
            entry["polygon"] = polygon
            for k in ("latMin", "latMax", "lonMin", "lonMax"):
                entry.pop(k, None)
        if json.dumps(entry, sort_keys=True) != before:
            changed.append(
                f"enriched {area_key} ({entry.get('label')}) with regionScopes+={scope}"
                + (" + polygon" if polygon else "")
            )

    # 2) add new areas for meshguide regions we don't have yet
    linked_scopes = set(CROSSWALK.values())
    existing_scopes = {s for v in areas.values() for s in v.get("regionScopes", [])}
    for scope, region in regions.items():
        if scope in no_scope_keys:
            continue
        if scope in linked_scopes or scope in existing_scopes:
            continue
        new_key = normalize_key(scope)
        if new_key in areas:
            continue
        polygon = geojson_ring_to_polygon(region.get("geometry"))
        if not polygon:
            warnings.append(f'meshguide region "{scope}" has no polygon geometry -- skipped')
            continue
        areas[new_key] = {
            "label": region.get("name", scope),
            "polygon": polygon,
            "regionScopes": [scope],
        }
        changed.append(f"added new area {new_key} ({region.get('name')}) regionScopes=[{scope}]")

    for area_key, reason in KNOWN_GAPS.items():
        if area_key in areas and not areas[area_key].get("regionScopes"):
            warnings.append(f"{area_key}: {reason}")
    return changed, warnings


def apply(config_path, regions, cities, dry_run, now=None):
    """Read config, sync, report; write (with a backup) unless dry_run."""
    try:
        with open(config_path, "r", encoding="utf-8") as f:
            raw = f.read()
        cfg = json.loads(raw)
    except (OSError, ValueError) as e:
        raise SystemExit(f"sync_areas: cannot read config {config_path}: {e}")
    changed, warnings = sync(cfg, regions, cities)

    print(f"{len(changed)} change(s):")
    for c in changed:
        print("  -", c)
    if warnings:
        print(f"\n{len(warnings)} warning(s):")
        for w in warnings:
            print("  !", w)
    if not changed:
        print("\nNo changes -- config.json left untouched.")
        return 0
    if dry_run:
        print("\n--dry-run: not writing changes.")
        return 0

    stamp = (now or datetime.now(timezone.utc)).strftime("%Y%m%d%H%M%S")
    backup_path = f"{config_path}.bak-{stamp}"
    with open(backup_path, "w", encoding="utf-8") as f:
        f.write(raw)
    print(f"\nBackup written to {backup_path}")
    with open(config_path, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print(f"Wrote changes to {config_path}")
    print("\nRestart corescope for the change to take effect (config is only read at startup).")
    return 0


# ---------------------------------------------------------------- self-test

def _sq(lon, lat):
    return {"type": "Polygon", "coordinates": [[[lon, lat], [lon + 1, lat], [lon + 1, lat + 1], [lon, lat]]]}


def self_test():
    results = []

    def check(name, cond, detail=""):
        results.append((name, bool(cond)))
        print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  {detail}"))

    regions = {
        "dk-fyn": {"name": "Fyn", "geometry": _sq(10, 55)},
        "dk-randers": {"name": "Randers", "geometry": _sq(10, 56)},
        "dk-vj": {"name": "Vestjylland", "geometry": _sq(8, 56)},
        "hornslet": {"name": "Hornslet", "geometry": _sq(10, 56)},
    }
    cities = {
        "dk": {"name": "DK", "scope": "dk"},
        "fyn": {"name": "Fyn", "scope": "dk-fyn"},
        "hornslet": {"name": "Hornslet", "scope": ""},
    }

    def fixture():
        return {"areas": {
            "DK": {"label": "Danmark", "regionScopes": ["DK", "custom"]},
            "FYN": {"label": "Fyn", "latMin": 1, "latMax": 2, "lonMin": 3, "lonMax": 4},
            "DK_VJ": {"label": "Vestjylland", "polygon": [[1, 1], [1, 2], [2, 2]]},
            "LOCAL": {"label": "Mine", "regionScopes": ["x"]},
        }, "other": 1}

    base = fixture()
    cfg = fixture()
    changed, warnings = sync(cfg, regions, cities)
    check("crosswalk-link", cfg["areas"]["FYN"]["regionScopes"] == ["dk-fyn"]
          and cfg["areas"]["FYN"]["polygon"] and "latMin" not in cfg["areas"]["FYN"])
    check("new-area-added", cfg["areas"].get("DK_RANDERS", {}).get("regionScopes") == ["dk-randers"]
          and "HORNSLET" not in cfg["areas"])
    check("known-gap-left-alone", cfg["areas"]["DK_VJ"] == base["areas"]["DK_VJ"]
          and any(w.startswith("DK_VJ:") for w in warnings))
    check("exact-case-scope-kept", cfg["areas"]["DK"]["regionScopes"] == ["DK", "custom", "dk"],
          cfg["areas"]["DK"]["regionScopes"])
    removed = [k for k in base["areas"] if k not in cfg["areas"]] + [
        (k, s) for k, v in base["areas"].items() for s in v.get("regionScopes", [])
        if s not in cfg["areas"][k].get("regionScopes", [])]
    check("nothing-removed", not removed and cfg["other"] == 1, removed)

    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "config.json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump(fixture(), f)
        before = open(p, "rb").read()
        with contextlib.redirect_stdout(io.StringIO()):
            apply(p, regions, cities, dry_run=True)
        check("dry-run-writes-nothing", open(p, "rb").read() == before
              and os.listdir(d) == ["config.json"], os.listdir(d))
        with contextlib.redirect_stdout(io.StringIO()):
            apply(p, regions, cities, dry_run=False, now=datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc))
        bak = os.path.join(d, "config.json.bak-20260102030405")
        check("backup-written", os.path.exists(bak) and open(bak, "rb").read() == before
              and open(p, "rb").read() != before)

    seen = {}
    real = urllib.request.urlopen

    def fake(req, timeout=None):
        seen["ua"] = req.get_header("User-agent")
        raise OSError("boom")
    urllib.request.urlopen = fake
    try:
        try:
            fetch_json("https://example.invalid/regions.json")
            code = None
        except SystemExit as e:
            code = e.code
    finally:
        urllib.request.urlopen = real
    check("user-agent-honest", "CoreScope" in (seen.get("ua") or "") and "github.com/dborup/CoreScope" in seen["ua"],
          seen)
    check("fetch-failure-nonzero", isinstance(code, str) and "failed" in code, code)
    return 0 if all(ok for _, ok in results) else 1


def main(argv=None):
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("--config", help="Path to CoreScope config.json")
    ap.add_argument("--base-url", default=DEFAULT_BASE)
    ap.add_argument("--dry-run", action="store_true", help="Print what would change, write nothing")
    ap.add_argument("--self-test", action="store_true", help="Run built-in checks (no network) and exit")
    args = ap.parse_args(argv)
    if args.self_test:
        return self_test()
    if not args.config:
        ap.error("--config is required (or use --self-test)")
    base = args.base_url.rstrip("/")
    regions = fetch_json(base + "/regions.json")
    cities = fetch_json(base + "/cities.json")
    return apply(args.config, regions, cities, args.dry_run)


if __name__ == "__main__":
    sys.exit(main())
