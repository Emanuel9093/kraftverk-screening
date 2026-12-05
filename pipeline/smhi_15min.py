"""15-minute discharge from SMHI (HydroObs parameter 2) for the flow stations used by the screening.

Daily means hide short-term regulation (hydropeaking): a plant may run hard in the day and almost stop at
night. The criterion is about time ("> 1.3 m/s at least 50 % of the time", "5 m at low water Q95"), so the
duration curve from 15-minute values is the honest one where the station sits at the plant.

For every site whose daily flow comes from an SMHI station with a scale factor near 1 (same plant or the
neighbouring plant in the cascade), the 15-minute archive of that station is fetched (cached in
data/smhi15/), Q50 and Q95 are taken from the 15-minute values over 1995–2024 (or the years available) and
from the daily means of the same values, both scaled like the daily flow. Output: data/flow_15min.json,
read by screening.py.

    python pipeline/smhi_15min.py            # sites still in play (uncertain) – or give site ids
    python pipeline/smhi_15min.py --all      # every site with a station near factor 1
"""
import csv
import io
import json
import re
import sys
import urllib.request
from collections import defaultdict
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
SITES = ROOT / "data" / "sites.csv"
RESULTS = ROOT / "docs" / "data" / "results.json"
CACHE = ROOT / "data" / "smhi15"
OUT = ROOT / "data" / "flow_15min.json"
API = "https://opendata-download-hydroobs.smhi.se/api/version/1.0/parameter/2"
YEARS = (1995, 2024)
MAX_SCALE_DEV = 0.15      # use the station only if the plant's flow is within ±15 % of it
MIN_YEARS = 5


def fetch(station):
    CACHE.mkdir(parents=True, exist_ok=True)
    f = CACHE / f"{station}.csv"
    if not f.exists():
        url = f"{API}/station/{station}/period/corrected-archive/data.csv"
        req = urllib.request.Request(url, headers={"User-Agent": "hydro-outlet-screening"})
        with urllib.request.urlopen(req, timeout=300) as r:
            f.write_bytes(r.read())
    return f


def read(f):
    """[(timestamp string, Q)] from an SMHI CSV, years within YEARS."""
    out = []
    started = False
    with open(f, encoding="utf-8-sig") as fh:
        for line in fh:
            if line.startswith("Datum"):
                started = True
                continue
            if not started:
                continue
            p = line.split(";")
            if len(p) < 2 or not p[1]:
                continue
            y = int(p[0][:4])
            if YEARS[0] <= y <= YEARS[1]:
                try:
                    out.append((p[0], float(p[1])))
                except ValueError:
                    pass
    return out


def stats(rows, k):
    q = np.array([v for _, v in rows]) * k
    days = defaultdict(list)
    for t, v in rows:
        days[t[:10]].append(v)
    qd = np.array([np.mean(v) for v in days.values() if len(v) >= 48]) * k   # days with at least half the values
    years = sorted({t[:4] for t, _ in rows})
    # share of days where the daily range (max - min) exceeds half the daily mean: a sign of hydropeaking
    peaky = np.mean([(max(v) - min(v)) > 0.5 * np.mean(v) for v in days.values() if len(v) >= 48 and np.mean(v) > 0])
    return {
        "Q50_15min": round(float(np.percentile(q, 50)), 1), "Q95_15min": round(float(np.percentile(q, 5)), 1),
        "Q50_daily": round(float(np.percentile(qd, 50)), 1), "Q95_daily": round(float(np.percentile(qd, 5)), 1),
        "years": f"{years[0]}–{years[-1]}", "n_years": len(years), "n_values": int(len(q)),
        "share_days_peaking": round(float(peaky), 2),
    }


def main():
    a = sys.argv[1:]
    sites = list(csv.DictReader(open(SITES, encoding="utf-8")))
    if "--all" in a:
        want = None
    elif a:
        want = set(a)
    else:
        r = json.loads(RESULTS.read_text(encoding="utf-8"))
        want = {s["id"] for s in r["sites"] if s["class"] == "uncertain"}
    out = json.loads(OUT.read_text(encoding="utf-8")) if OUT.exists() else {}
    for s in sites:
        if want is not None and s["id"] not in want:
            continue
        m = re.match(r"SMHI (.+) \((\d+)\) × ([\d.]+)", s.get("flow_source", ""))
        if not m:
            continue
        name, station, k = m.group(1), m.group(2), float(m.group(3))
        if abs(k - 1) > MAX_SCALE_DEV:
            print(f"  {s['name']:<16} station {name} × {k:.2f} – too far from the plant, daily flow kept")
            continue
        try:
            rows = read(fetch(station))
        except Exception as e:
            print(f"  {s['name']:<16} station {station}: no 15-min data ({e})")
            continue
        st = stats(rows, k) if rows else None
        if not st or st["n_years"] < MIN_YEARS:
            print(f"  {s['name']:<16} station {name}: too few 15-min years")
            continue
        out[s["id"]] = {"station": name, "station_id": station, "scale": k, **st}
        print(f"  {s['name']:<16} {name} × {k:.2f}  Q50 {st['Q50_daily']:>6} -> {st['Q50_15min']:>6}   "
              f"Q95 {st['Q95_daily']:>6} -> {st['Q95_15min']:>6}  ({st['years']}, peaking on {st['share_days_peaking']:.0%} of days)")
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}: {len(out)} sites")


if __name__ == "__main__":
    main()
