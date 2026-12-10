#!/usr/bin/env python3
"""#1111 M0: which long edges an "isolated endpoint" rule would flag.
An edge-hour is isolated when one endpoint (not the observer) had no adjacent
neighbour < 100 km in that hour. Rule: isolatedHours/hours >= SHARE and
hours >= MINH. Usage: python3 -I scripts/measure-1111-isolated.py out.json [SHARE] [MINH]
"""
import json
import sys

d = json.load(open(sys.argv[1]))
share = float(sys.argv[2]) if len(sys.argv) > 2 else 0.8
minh = int(sys.argv[3]) if len(sys.argv) > 3 else 4


def opening(day):
    return "2026-11-03" <= day <= "2026-11-06" or "2026-12-01" <= day <= "2026-12-02"


flag = [e for e in d["edges"] if e["hours"] >= minh and e["isolatedHours"] / e["hours"] >= share]
tot_pk = sum(e["packets"] for e in d["edges"])
print(f"rule share>={share} hours>={minh}: {len(flag)} of {len(d['edges'])} edges, {sum(e['packets'] for e in flag)} of {tot_pk} edge-packets")
for e in flag:
    od = sum(1 for x in e["daysList"] if opening(x))
    print(f"  {e['aPk']} {e['a']} <-> {e['bPk']} {e['b']} | {e['km']} km | {e['packets']} pk | iso {e['isolatedHours']}/{e['hours']} | days {e['days']} (opening days {od}) | obsEdge {e['obsEdge']}")
