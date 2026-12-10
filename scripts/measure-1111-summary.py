#!/usr/bin/env python3
"""#1111 M0: print the tables used in the report from measure-1111-analyze.mjs
JSON output. Usage: python3 -I scripts/measure-1111-summary.py out.json [section...]
Sections: range daily hourtop edges persist indicator windows km
"""
import json
import sys

d = json.load(open(sys.argv[1]))
secs = sys.argv[2:] or ["range", "km", "daily", "hourtop", "edges", "persist", "indicator", "windows"]

if "range" in secs:
    print("variant", d["variant"], d["range"])
    print("counts", d["counts"])
    print("resolve", d["resolveStats"])
    print("edgesTotal", d["edgesTotal"])
if "km" in secs:
    print("km histogram (edge-packets)", d["kmHist"])
if "daily" in secs:
    print("\nday | floodTx | tx>=150 | tx>=300 | edges | peak hour (tx)")
    for k, v in d["daily"].items():
        print(f"{k} | {v['floodTx']} | {v['tx150']} | {v['tx300']} | {v['edges']} | {v['peakHour']}h ({v['peakTx']})")
if "hourtop" in secs:
    print("\ntop hours by tx>=150")
    hs = sorted(d["hourly"].items(), key=lambda kv: -kv[1]["tx150"])[:20]
    for k, v in hs:
        print(k, v)
if "edges" in secs:
    print("\ntop edges")
    for e in d["edges"][:40]:
        print(f"{e['aPk']} {e['a']} <-> {e['bPk']} {e['b']} | {e['km']} km | {e['packets']} pk | {e['first']} .. {e['last']} | days {e['days']} hours {e['hours']} | snr {e['medianSnr']} (n={e['snrN']}) | obsEdge {e['obsEdge']} | shortNbrs {e.get('aShortNbrs')}/{e.get('bShortNbrs')} longNbrs {e.get('aLongNbrs')}/{e.get('bLongNbrs')} | isolatedHours {e.get('isolatedHours')}/{e['hours']}")
if "persist" in secs:
    print("\npersistent")
    for k, v in d["persist"].items():
        print(k, "atEnd", v["persistentAtEnd"], "suppressed opening edge-days", v["suppressedOpeningEdgeDays"], "/", v["openingEdgeDays"])
if "indicator" in secs:
    print("\nindicator (persist set", d["indicatorPersist"], ")")
    for k, v in d["indicator"].items():
        print(k, v["openingHours"], "h open |", v["quietHours"], "h quiet |", v["quietDaysFired"], "quiet days", v["quietDays"][:8], "| open days", v["openingDaysFired"])
    print("\nindicator with hub-collapsed Yh")
    for k, v in d.get("indicatorHub", {}).items():
        print(k, v["openingHours"], "h open |", v["quietHours"], "h quiet |", len(v["quietDays"]), "quiet days", v["quietDays"][:8], "| open days", v["openingDaysFired"])
if "windows" in secs:
    print("\nmax per day: X, Y, Yh, X/floodTx")
    for k, v in d.get("windowsByDay", d["windowsMaxByDay"]).items():
        print(k, v)
