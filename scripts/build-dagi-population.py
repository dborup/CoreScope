#!/usr/bin/env python3
"""Build internal/dagi/dagi/dagi-population.json (#1034 M1).

The population per kommune and per postnummer that the Areas (DAGI) gap list
sorts by: a static yearly table, checked in next to the DAGI boundaries and
embedded in the server. Nothing is fetched at run time.

Source. Danmarks Statistik (Statistics Denmark), Statistikbanken, through
its open API (https://api.statbank.dk/v1, no key):

    FOLK1A   Population at the first day of the quarter, by region (OMRÅDE),
             sex, age and marital status: OMRÅDE = every kommune, KØN = TOT,
             ALDER = IALT, CIVILSTAND = TOT, Tid = <year>K1 (1 January).
    POSTNR1  Population 1 January by postal code (PNR20), sex and age:
             KØN = TOT, ALDER = IALT, Tid = <year>.

Both are the population on 1 January of the same year. FOLK1A's kommune
codes are DAGI's kommunekoder without the leading zero (101 = 0101); its
region and whole-country rows (000, 081-085) are left out. POSTNR1's total
(0001) and unknown (9999) rows are left out; every other code is kept as
DST lists it (a postnummer that spans kommuner is one code).

Licence. Danmarks Statistik's data may be used freely, also commercially,
with the source named; DST says this corresponds to CC BY 4.0
(https://www.dst.dk/en/Statistik/brug-statistikken/kildeangivelse). The
credit below names the source and the tables, and the file header repeats
it with the links, so the obligation travels with the data. The server
shows it wherever it shows a population.

Usage:  python3 scripts/build-dagi-population.py [year]   (default 2026)
"""

import datetime
import json
import os
import sys
import urllib.request

API = "https://api.statbank.dk/v1"
# The embedded asset directory (internal/dagi, #1038 M1), next to the four layer files.
ASSET_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "internal", "dagi", "dagi")
OUT = os.path.join(ASSET_DIR, "dagi-population.json")
TERMS = "https://www.dst.dk/en/Statistik/brug-statistikken/kildeangivelse"


def post(path, body):
    req = urllib.request.Request(API + path, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode("utf-8-sig")


def table(table_id, variables):
    """Rows of (code, value) for the first variable, every other fixed."""
    csv = post("/data", {"table": table_id, "format": "CSV", "lang": "en", "valuePresentation": "Code", "variables": variables})
    lines = csv.strip().splitlines()
    out = {}
    for line in lines[1:]:
        cols = line.split(";")
        out[cols[0]] = int(cols[-1])
    return out


def updated(table_id):
    info = json.loads(post("/tableinfo", {"table": table_id, "lang": "en", "format": "JSON"}))
    return info["updated"]


def main():
    year = sys.argv[1] if len(sys.argv) > 1 else "2026"
    folk = table("FOLK1A", [
        {"code": "OMRÅDE", "values": ["*"]}, {"code": "KØN", "values": ["TOT"]}, {"code": "ALDER", "values": ["IALT"]},
        {"code": "CIVILSTAND", "values": ["TOT"]}, {"code": "Tid", "values": [year + "K1"]}])
    post_nr = table("POSTNR1", [
        {"code": "PNR20", "values": ["*"]}, {"code": "KØN", "values": ["TOT"]}, {"code": "ALDER", "values": ["IALT"]},
        {"code": "Tid", "values": [year]}])
    kommune = {c.zfill(4): v for c, v in folk.items() if int(c) >= 100}
    postnummer = {c: v for c, v in post_nr.items() if c not in ("0001", "9999")}
    doc = {
        "format": "corescope-dagi-population/1",
        "referenceDate": year + "-01-01",
        "credit": "Kilde: Danmarks Statistik, Statistikbanken FOLK1A og POSTNR1, befolkningen 1. januar " + year,
        "owner": "Danmarks Statistik",
        "license": "Fri brug med kildeangivelse (svarer til CC BY 4.0)",
        "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
        "termsUrl": TERMS,
        "tables": [
            {"id": "FOLK1A", "url": "https://www.statistikbanken.dk/FOLK1A", "time": year + "K1",
             "selection": "OMRÅDE kommuner, KØN TOT, ALDER IALT, CIVILSTAND TOT", "updated": updated("FOLK1A"), "layer": "kommune"},
            {"id": "POSTNR1", "url": "https://www.statistikbanken.dk/POSTNR1", "time": year,
             "selection": "PNR20 all but 0001 and 9999, KØN TOT, ALDER IALT", "updated": updated("POSTNR1"), "layer": "postnummer"},
        ],
        "downloaded": datetime.date.today().isoformat(),
        "generatedBy": "scripts/build-dagi-population.py",
        "kommune": dict(sorted(kommune.items())),
        "postnummer": dict(sorted(postnummer.items())),
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
        f.write("\n")
    print("kommuner %d (sum %d), postnumre %d (sum %d) -> %s" % (
        len(kommune), sum(kommune.values()), len(postnummer), sum(postnummer.values()), OUT))


if __name__ == "__main__":
    main()
