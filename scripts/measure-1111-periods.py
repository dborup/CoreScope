#!/usr/bin/env python3
"""#1111 M0: top long edges per period from measure-1111-analyze.mjs output.
Edge counts here are per period (an edge's packets are split by the days in
its daysList only approximately: packets/first/last are whole-range values,
so the period table prints them with the period's active days).
Usage: python3 -I scripts/measure-1111-periods.py out-plan.json
"""
import json
import sys

d = json.load(open(sys.argv[1]))
periods = {
    "open1 (2026-11-03..06)": ("2026-11-03", "2026-11-06"),
    "open2 (2026-12-01..02)": ("2026-12-01", "2026-12-02"),
    "dec3": ("2026-12-03", "2026-12-03"),
    "quiet (2026-11-07..30)": ("2026-11-07", "2026-11-30"),
}
for name, (a, b) in periods.items():
    es = [e for e in d["edges"] if any(a <= x <= b for x in e["daysList"])]
    print(f"\n== {name}: {len(es)} edges; >=300 km: {sum(1 for e in es if e['km'] >= 300)}")
    for e in sorted(es, key=lambda e: -e["packets"])[:15]:
        print(f"  {e['aPk']} {e['a']} <-> {e['bPk']} {e['b']} | {e['km']} | {e['packets']} | {e['first'][:16]} | {e['last'][:16]} | snr {e['medianSnr']} n={e['snrN']} | days {e['days']} | iso {e.get('isolatedHours')}/{e['hours']}")
    longest = sorted(es, key=lambda e: -e["km"])[:6]
    print("  longest:", [(e["aPk"], e["a"], e["bPk"], e["b"], e["km"], e["packets"], e["first"][:13]) for e in longest])
