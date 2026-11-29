#!/usr/bin/env python3
"""Optional ops tool: sync CoreScope's config.json "areas" from meshguide.dk's
community-run region/city dataset (polygons + channel-scope links).

Only for deployments that use meshguide.dk's region data (e.g. meshview.dk).
Run it by hand or from cron/systemd; it is never part of the CoreScope binary
and nothing in CoreScope calls it. Relates to #740.

Usage:
    sync_areas.py --config /path/to/config.json [--dry-run]
    sync_areas.py --self-test        # no network, no real config

Two meshguide concepts, both kept:
  * regions.json polygons are the regions a repeater should KNOW. meshguide's
    configurator hit-tests them, so a repeater inside the Virum polygon gets
    "dk-virum-sorgenfri" in its region list.
  * cities.json gives the scope a city chat SENDS with (Virum-sorgenfri ->
    "dk-nordsjaelland").
  CoreScope can only observe the scope a packet is sent with, so a new area
  gets both: the polygon's own scope, and the scope of the cities.json entry
  for that region when it differs (exact strings, no duplicates). A city
  belongs to a region when its key is the region key, or the region key
  without a leading two-letter country prefix ("virum-sorgenfri" ->
  "dk-virum-sorgenfri").

What it does:
  1. Fetches <base>/regions.json and <base>/cities.json with a User-Agent
     naming CoreScope. A failed fetch or a wrong-shaped file exits non-zero
     with a message; the config is never touched.
  2. For areas already in config.json's "areas" that match a meshguide region
     (CROSSWALK below, hand-verified, never guessed), adds the scope to
     regionScopes and replaces the polygon with meshguide's, if that polygon
     passes a sanity check (>= 3 distinct points, lat/lon in range); a bad one
     is reported and the existing polygon kept.
  3. Adds each meshguide region we do not have as a new area keyed by its
     upper-cased scope (dk-fyn-odense -> DK_FYN_ODENSE), unless cities.json
     lists it with an empty scope only (no real scope assigned yet). If that
     key is already taken by an area with other scopes, the region is skipped
     with a warning, never merged.
     Exception: an existing area whose key equals normalize_key(region) AND
     whose regionScopes contains exactly that region's scope counts as linked;
     its polygon is kept updated (same sanity check), regionScopes untouched.
     Same key with a different or missing scope is still skipped, as above.
  4. Areas in KNOWN_GAPS are left alone and reported each run. Their meshguide
     counterpart (e.g. dk-sdk for DK_SJ) is still added as its own, separate
     new area in step 3: it is a real meshguide region, just not confirmed to
     be the same place, so the two may overlap on the map.

Only adds: no area and no regionScopes entry is ever removed or renamed.
Scope names are compared exactly, never case-insensitively: a scope key is the
SHA-256 of the exact name, so "#dk" and "#DK" are different scopes.

Writing: the run holds an exclusive lock (flock on config.json) so two runs
cannot overlap. Before any change a backup config.json.bak-<UTC stamp with
microseconds> is written with the config's own permissions (a 0600 config
gives a 0600 backup); names never collide. The new config is serialised in
full first and then written in place (same inode, so a bind-mounted file
keeps working); if that write fails, the original bytes are put back. The
running server reads config only at startup, so restart it afterwards.
"""
import argparse
import contextlib
import copy
import fcntl
import io
import json
import math
import os
import re
import stat
import sys
import tempfile
import urllib.request
from datetime import datetime, timezone

DEFAULT_BASE = "https://meshguide.dk"
USER_AGENT = "CoreScope-meshguide-sync (+https://github.com/dborup/CoreScope)"

# Hand-verified area-key -> meshguide scope mappings (checked against
# meshguide's regions.json/cities.json on 2026-11-29: all 15 scopes exist).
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
    "DK_VJ": "dk-vj",  # same place "Vestjylland"; owner decision 2026-11-29
}

# Areas deliberately NOT linked, and why; printed each run. The meshguide
# region named here is still added as its own new area (step 3).
KNOWN_GAPS = {
    "DK_SJ": 'meshguide\'s dk-sdk is "Syddanmark" (a broader region than Sonderjylland) -- not linked; dk-sdk is added as its own area',
}


def fetch_json(url):
    """GET url as JSON with an honest User-Agent; exit non-zero on any failure."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.load(r)
    except Exception as e:  # network, HTTP status, bad JSON: never continue silently
        raise SystemExit(f"sync_areas: fetching {url} failed: {e}")


def shape_problem(cfg, regions, cities):
    """Return a message if any input is valid JSON of the wrong shape, else None."""
    if not isinstance(cfg, dict):
        return "config.json is not a JSON object"
    areas = cfg.get("areas", {})
    if not isinstance(areas, dict):
        return 'config.json "areas" is not an object'
    for key, entry in areas.items():
        if not isinstance(entry, dict):
            return f'config.json areas["{key}"] is not an object'
        scopes = entry.get("regionScopes", [])
        if not isinstance(scopes, list) or not all(isinstance(s, str) for s in scopes):
            return f'config.json areas["{key}"].regionScopes is not a list of strings'
        if not isinstance(entry.get("regionScope", ""), str):
            return f'config.json areas["{key}"].regionScope is not a string'
    for name, data in (("regions.json", regions), ("cities.json", cities)):
        if not isinstance(data, dict) or not all(isinstance(v, dict) for v in data.values()):
            return f"meshguide {name} is not an object of objects"
    if not all(isinstance(v.get("scope", ""), str) for v in cities.values()):
        return "meshguide cities.json has a non-string scope"
    return None


def normalize_key(scope):
    """dk-fyn-odense -> DK_FYN_ODENSE, se12 -> SE12"""
    return re.sub(r"[^A-Za-z0-9]+", "_", scope).strip("_").upper()


def _num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def polygon_from_geometry(geometry):
    """GeoJSON Polygon (first ring, [lon,lat]) -> ([[lat,lon], ...], problem).

    (None, None) when there is no geometry at all; (None, reason) when there is
    one but it fails the sanity check, so bad upstream data never replaces a
    polygon we already have."""
    if not geometry:
        return None, None
    if not isinstance(geometry, dict) or geometry.get("type") != "Polygon":
        return None, "not a GeoJSON Polygon"
    coords = geometry.get("coordinates")
    if not isinstance(coords, list) or not coords or not isinstance(coords[0], list):
        return None, "no coordinate ring"
    ring = coords[0]
    if not all(isinstance(p, list) and len(p) >= 2 and _num(p[0]) and _num(p[1]) for p in ring):
        return None, "malformed coordinates"
    if len(ring) > 1 and ring[0] == ring[-1]:
        ring = ring[:-1]
    if any(not (-90 <= lat <= 90 and -180 <= lon <= 180) for lon, lat, *_ in ring):
        return None, "lat/lon out of range"
    polygon = [[round(lat, 6), round(lon, 6)] for lon, lat, *_ in ring]
    distinct = len({tuple(p) for p in polygon})
    if distinct < 3:
        return None, f"only {distinct} distinct point(s)"
    return polygon, None


def region_scopes(scope, cities):
    """Scopes a new area for meshguide region `scope` gets, or None to skip.

    The polygon's own scope first, then the scope of each cities.json entry
    for that region (same key, or key without a leading "xx-" country
    prefix) when it differs. None when cities.json lists the region with an
    empty scope only (meshguide has assigned no real scope yet)."""
    names = sorted({scope, re.sub(r"^[a-z]{2}-", "", scope)})
    city_scopes = [cities[n].get("scope") or "" for n in names if n in cities]
    if city_scopes and not any(city_scopes):
        return None
    out = [scope]
    for s in city_scopes:
        if s and s not in out:  # exact strings
            out.append(s)
    return out


def sync(cfg, regions, cities):
    """Apply meshguide data to cfg in place. Returns (changed, warnings)."""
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
        polygon, problem = polygon_from_geometry((regions.get(scope) or {}).get("geometry"))
        if problem:
            warnings.append(f'meshguide polygon for "{scope}" rejected ({problem}) -- {area_key} keeps its own geometry')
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
        if scope in linked_scopes:
            continue
        key_area = areas.get(normalize_key(scope))
        if key_area is not None and scope in key_area.get("regionScopes", []):
            # same key AND that exact scope: it is the same place, keep its
            # polygon updated (with the sanity check); regionScopes untouched
            polygon, problem = polygon_from_geometry(region.get("geometry"))
            if problem:
                warnings.append(f'meshguide polygon for "{scope}" rejected ({problem}) -- {normalize_key(scope)} keeps its own geometry')
            elif polygon and (key_area.get("polygon") != polygon or any(k in key_area for k in ("latMin", "latMax", "lonMin", "lonMax"))):
                key_area["polygon"] = polygon
                for k in ("latMin", "latMax", "lonMin", "lonMax"):
                    key_area.pop(k, None)
                changed.append(f"updated polygon of {normalize_key(scope)} ({key_area.get('label')}) from meshguide {scope}")
            continue
        if scope in existing_scopes:  # exact
            continue
        scopes = region_scopes(scope, cities)
        if scopes is None:
            continue
        new_key = normalize_key(scope)
        if new_key in areas:
            taken = areas[new_key]
            warnings.append(
                f'meshguide region "{scope}" maps to area key {new_key}, which already exists '
                f'({taken.get("label")}, regionScopes={taken.get("regionScopes", [])}) -- skipped, not merged'
            )
            continue
        polygon, problem = polygon_from_geometry(region.get("geometry"))
        if not polygon:
            warnings.append(f'meshguide region "{scope}" has no usable polygon ({problem or "no geometry"}) -- skipped')
            continue
        areas[new_key] = {
            "label": region.get("name", scope),
            "polygon": polygon,
            "regionScopes": scopes,
        }
        changed.append(f"added new area {new_key} ({region.get('name')}) regionScopes={scopes}")

    for area_key, reason in KNOWN_GAPS.items():
        if area_key in areas and not areas[area_key].get("regionScopes"):
            warnings.append(f"{area_key}: {reason}")
    return changed, warnings


def write_backup(config_path, raw, mode, now):
    """Write raw to a new config.json.bak-<stamp> with exactly `mode`; never overwrite."""
    stamp = now.strftime("%Y%m%d%H%M%S-%f")
    for n in range(100):
        path = f"{config_path}.bak-{stamp}" + (f"-{n}" if n else "")
        try:
            # created 0600 (never wider than the config), then set to the config's mode
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            continue
        with os.fdopen(fd, "wb") as f:
            os.fchmod(f.fileno(), mode)
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        return path
    raise SystemExit(f"sync_areas: no free backup name for {config_path}.bak-{stamp}")


def write_in_place(config_path, data, raw):
    """Overwrite config_path's contents (same inode); put raw back if that fails."""
    with open(config_path, "r+b") as f:
        try:
            f.write(data)
            f.truncate()
            f.flush()
            os.fsync(f.fileno())
        except OSError as e:
            try:
                f.seek(0)
                f.write(raw)
                f.truncate()
                f.flush()
                restored = "original restored"
            except OSError:
                restored = "restore FAILED, use the backup"
            raise SystemExit(f"sync_areas: writing {config_path} failed: {e} ({restored})")


def apply(config_path, regions, cities, dry_run, now=None):
    """Read config, sync, report; write (with a backup) unless dry_run."""
    try:
        lock = open(config_path, "rb")
    except OSError as e:
        raise SystemExit(f"sync_areas: cannot read config {config_path}: {e}")
    with lock:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise SystemExit(f"sync_areas: another run holds the lock on {config_path} -- not running")
        try:
            raw = lock.read()
            cfg = json.loads(raw.decode("utf-8"))
        except (OSError, ValueError) as e:
            raise SystemExit(f"sync_areas: cannot read config {config_path}: {e}")
        problem = shape_problem(cfg, regions, cities)
        if problem:
            raise SystemExit(f"sync_areas: {problem} -- nothing changed")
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

        data = (json.dumps(cfg, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        mode = stat.S_IMODE(os.fstat(lock.fileno()).st_mode)
        backup_path = write_backup(config_path, raw, mode, now or datetime.now(timezone.utc))
        print(f"\nBackup written to {backup_path}")
        write_in_place(config_path, data, raw)
    print(f"Wrote changes to {config_path}")
    print("\nRestart corescope for the change to take effect (config is only read at startup).")
    return 0


# ---------------------------------------------------------------- self-test

def _sq(lon, lat):
    return {"type": "Polygon", "coordinates": [[[lon, lat], [lon + 1, lat], [lon + 1, lat + 1], [lon, lat]]]}


def _exit_message(fn):
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            fn()
    except SystemExit as e:
        return e.code
    return None


def self_test():
    results = []

    def check(name, cond, detail=""):
        results.append((name, bool(cond)))
        print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  {detail}"))

    regions = {
        "dk-fyn": {"name": "Fyn", "geometry": _sq(10, 55)},
        "dk-aarhus": {"name": "Aarhus", "geometry": {"type": "Polygon", "coordinates": [[[10, 56], [10, 200], [11, 57]]]}},
        "dk-randers": {"name": "Randers", "geometry": _sq(10, 56)},
        "dk-vj": {"name": "Vestjylland", "geometry": _sq(8, 56)},
        "hornslet": {"name": "Hornslet", "geometry": _sq(10, 56)},
        "dk-virum-sorgenfri": {"name": "Virum-Sorgenfri", "geometry": _sq(12, 55)},
        "dk-kbh": {"name": "Kobenhavn", "geometry": _sq(12, 55)},
        "dk-diff": {"name": "Diff", "geometry": _sq(7, 55)},
        "dk-nosc": {"name": "NoScope", "geometry": _sq(7, 56)},
        "dk-badsame": {"name": "BadSame", "geometry": {"type": "Polygon", "coordinates": [[[10, 56], [10, 200], [11, 57]]]}},
        "dk-x": {"name": "X", "geometry": _sq(9, 55)},
        "DK-X": {"name": "X upper", "geometry": _sq(9, 55)},
        "dk-thin": {"name": "Thin", "geometry": {"type": "Polygon", "coordinates": [[[9, 55], [9, 56], [9, 55]]]}},
    }
    cities = {
        "dk": {"name": "DK", "scope": "dk"},
        "fyn": {"name": "Fyn", "scope": "dk-fyn"},
        "hornslet": {"name": "Hornslet", "scope": ""},
        "virum-sorgenfri": {"name": "Virum-sorgenfri", "scope": "dk-nordsjaelland"},
        "dk-kbh": {"name": "Kobenhavn", "scope": "dk-kbh"},
    }

    def fixture():
        return {"areas": {
            "DK": {"label": "Danmark", "regionScopes": ["DK", "custom"]},
            "FYN": {"label": "Fyn", "latMin": 1, "latMax": 2, "lonMin": 3, "lonMax": 4},
            "AAR": {"label": "Aarhus", "polygon": [[56, 10], [56, 11], [57, 11]]},
            "DK_VJ": {"label": "Vestjylland", "polygon": [[1, 1], [1, 2], [2, 2]]},
            "DK_SJ": {"label": "Sonderjylland", "polygon": [[3, 3], [3, 4], [4, 4]]},
            "DK_KBH": {"label": "Kbh", "regionScopes": ["dk-kbh"], "latMin": 1, "latMax": 2, "lonMin": 3, "lonMax": 4},
            "DK_DIFF": {"label": "Diff", "regionScopes": ["other"], "polygon": [[5, 5], [5, 6], [6, 6]]},
            "DK_NOSC": {"label": "NoScope", "polygon": [[5, 5], [5, 6], [6, 6]]},
            "DK_BADSAME": {"label": "BadSame", "regionScopes": ["dk-badsame"], "polygon": [[5, 5], [5, 6], [6, 6]]},
            "LOCAL": {"label": "Mine", "regionScopes": ["x"], "regionScope": "legacy"},
            "OLD": {"label": "Old", "regionScope": "x"},
            "MYRANDERS": {"label": "Randers (upper)", "regionScopes": ["DK-Randers"]},
        }, "other": 1}

    base = fixture()
    cfg = fixture()
    changed, warnings = sync(cfg, regions, cities)
    a = cfg["areas"]
    check("crosswalk-link", a["FYN"]["regionScopes"] == ["dk-fyn"]
          and a["FYN"]["polygon"] and "latMin" not in a["FYN"])
    check("new-area-added", a.get("DK_RANDERS", {}).get("regionScopes") == ["dk-randers"]
          and "HORNSLET" not in a)
    check("new-area-exact-case", "DK_RANDERS" in a and a["MYRANDERS"] == base["areas"]["MYRANDERS"],
          sorted(a))
    check("city-scope-added", a.get("DK_VIRUM_SORGENFRI", {}).get("regionScopes")
          == ["dk-virum-sorgenfri", "dk-nordsjaelland"]
          and a.get("DK_KBH", {}).get("regionScopes") == ["dk-kbh"],
          (a.get("DK_VIRUM_SORGENFRI"), a.get("DK_KBH")))
    check("known-gap-left-alone", a["DK_SJ"] == base["areas"]["DK_SJ"]
          and any(w.startswith("DK_SJ:") for w in warnings)
          and not any(w.startswith("DK_VJ:") for w in warnings), warnings)
    check("vestjylland-linked", a["DK_VJ"]["regionScopes"] == ["dk-vj"]
          and a["DK_VJ"]["polygon"] == polygon_from_geometry(_sq(8, 56))[0]
          and "latMin" not in a["DK_VJ"], a["DK_VJ"])
    check("same-key-same-scope-updated", a["DK_KBH"]["polygon"] == polygon_from_geometry(_sq(12, 55))[0]
          and a["DK_KBH"]["regionScopes"] == ["dk-kbh"] and "latMin" not in a["DK_KBH"], a["DK_KBH"])
    check("same-key-other-scope-skipped", a["DK_DIFF"] == base["areas"]["DK_DIFF"]
          and a["DK_NOSC"] == base["areas"]["DK_NOSC"]
          and any('"dk-diff" maps to area key DK_DIFF' in w for w in warnings)
          and any('"dk-nosc" maps to area key DK_NOSC' in w for w in warnings), warnings)
    check("same-key-bad-polygon-kept", a["DK_BADSAME"] == base["areas"]["DK_BADSAME"]
          and any('"dk-badsame" rejected' in w for w in warnings), warnings)
    again = copy.deepcopy(cfg)
    ch2, _ = sync(again, regions, cities)
    check("same-key-idempotent", again == cfg and not any("updated polygon" in c for c in ch2), ch2)
    check("key-collision-warned", a.get("DK_X", {}).get("regionScopes") == ["dk-x"]
          and any('"DK-X" maps to area key DK_X' in w for w in warnings)
          , warnings)
    check("bad-polygon-rejected", a["AAR"]["polygon"] == base["areas"]["AAR"]["polygon"]
          and a["AAR"]["regionScopes"] == ["dk-aarhus"] and "DK_THIN" not in a
          and any('"dk-aarhus" rejected (lat/lon out of range)' in w for w in warnings)
          and any('"dk-thin"' in w and "distinct" in w for w in warnings), warnings)
    check("legacy-regionScope-migrated", a["LOCAL"]["regionScopes"] == ["x", "legacy"]
          and a["OLD"]["regionScopes"] == ["x"]
          and not any("regionScope" in v for v in a.values()), (a["LOCAL"], a["OLD"]))
    check("exact-case-scope-kept", a["DK"]["regionScopes"] == ["DK", "custom", "dk"],
          a["DK"]["regionScopes"])
    removed = [k for k in base["areas"] if k not in a] + [
        (k, s) for k, v in base["areas"].items() for s in v.get("regionScopes", [])
        if s not in a[k].get("regionScopes", [])]
    check("nothing-removed", not removed and cfg["other"] == 1, removed)

    now = datetime(2026, 1, 2, 3, 4, 5, 678, tzinfo=timezone.utc)
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "config.json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump(fixture(), f)
        os.chmod(p, 0o600)
        before = open(p, "rb").read()
        with contextlib.redirect_stdout(io.StringIO()):
            apply(p, regions, cities, dry_run=True)
        check("dry-run-writes-nothing", open(p, "rb").read() == before
              and os.listdir(d) == ["config.json"], os.listdir(d))

        with open(p, "rb") as holder:
            fcntl.flock(holder.fileno(), fcntl.LOCK_EX)
            msg = _exit_message(lambda: apply(p, regions, cities, dry_run=False, now=now))
        check("lock-blocks-overlap", isinstance(msg, str) and "lock" in msg
              and open(p, "rb").read() == before and os.listdir(d) == ["config.json"], msg)

        real_fsync = os.fsync
        calls = []

        def failing_fsync(fd):
            calls.append(fd)
            if len(calls) == 2:  # 1st: the backup, 2nd: the config write
                raise OSError(28, "No space left on device")
            return real_fsync(fd)
        os.fsync = failing_fsync
        try:
            msg = _exit_message(lambda: apply(p, regions, cities, dry_run=False, now=now))
        finally:
            os.fsync = real_fsync
        check("write-failure-restores", isinstance(msg, str) and "original restored" in msg
              and open(p, "rb").read() == before, msg)
        for name in os.listdir(d):
            if name != "config.json":
                os.unlink(os.path.join(d, name))

        ino = os.stat(p).st_ino
        with contextlib.redirect_stdout(io.StringIO()):
            apply(p, regions, cities, dry_run=False, now=now)
        bak = os.path.join(d, "config.json.bak-20260102030405-000678")
        check("backup-written", os.path.exists(bak) and open(bak, "rb").read() == before
              and open(p, "rb").read() != before, os.listdir(d))
        check("backup-keeps-mode", os.path.exists(bak) and stat.S_IMODE(os.stat(bak).st_mode) == 0o600
              and stat.S_IMODE(os.stat(p).st_mode) == 0o600,
              oct(os.stat(bak).st_mode) if os.path.exists(bak) else "no backup")
        check("written-in-place", os.stat(p).st_ino == ino, (ino, os.stat(p).st_ino))
        second = write_backup(p, b"x", 0o600, now)
        check("backup-names-unique", second != bak and open(bak, "rb").read() == before
              and open(second, "rb").read() == b"x", second)

        msgs = []
        for bad in ([], {"areas": []}, {"areas": {"A": "x"}}):
            with open(p, "w", encoding="utf-8") as f:
                json.dump(bad, f)
            raw = open(p, "rb").read()
            msg = _exit_message(lambda: apply(p, regions, cities, dry_run=False, now=now))
            msgs.append((msg, open(p, "rb").read() == raw))
        with open(p, "w", encoding="utf-8") as f:
            json.dump(fixture(), f)
        raw = open(p, "rb").read()
        msg = _exit_message(lambda: apply(p, [], cities, dry_run=False, now=now))
        msgs.append((msg, open(p, "rb").read() == raw))
        check("wrong-shape-friendly", all(isinstance(m, str) and "nothing changed" in m and same
                                          for m, same in msgs) and "regions.json" in msgs[-1][0], msgs)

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
