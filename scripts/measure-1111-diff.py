#!/usr/bin/env python3
"""#1111 M0: compare a classifier variant with the plan variant and list the
persistent edges per N/D. Usage:
  python3 -I scripts/measure-1111-diff.py <out-plan.json> <out-variant.json>
"""
import json
import sys

P = json.load(open(sys.argv[1]))
V = json.load(open(sys.argv[2]))
pk = {e["key"] for e in P["edges"]}
extra = [e for e in V["edges"] if e["key"] not in pk]
print(V["variant"], "extra edges", len(extra), "extra edge-packets", sum(e["packets"] for e in extra))
for e in extra[:15]:
    print(f"  {e['aPk']} {e['a']} <-> {e['bPk']} {e['b']} | {e['km']} km | {e['packets']} pk | days {e['days']} | {e['first'][:10]}..{e['last'][:10]} | isolatedHours {e.get('isolatedHours')}/{e['hours']}")
byKey = {e["key"]: e for e in V["edges"]}
for k, x in V["persist"].items():
    print(f"  {k}: atEnd {x['persistentAtEnd']} ever {len(x.get('ever', []))} quietTxRemoved {x.get('quietTxRemoved')}/{x.get('quietTx')} suppressedOpeningEdgeDays {x['suppressedOpeningEdgeDays']}/{x['openingEdgeDays']}")
    for key in x.get("ever", []):
        e = byKey[key]
        print(f"      {e['aPk']} {e['a']} <-> {e['bPk']} {e['b']} | {e['km']} km | {e['packets']} pk | days {e['days']} {e['daysList'][0]}..{e['daysList'][-1]} | isolatedHours {e.get('isolatedHours')}/{e['hours']}")
