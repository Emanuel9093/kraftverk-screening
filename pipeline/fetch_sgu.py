"""Surface deposits (SGU soil map 1:25 000-1:100 000, layer "Jordart, grundlager") beside the river below each plant.

For every assessed plant the SWORD centreline of the 1 km reach is sampled at each SWORD node: on the centreline
and on both banks, half the SWORD width + BANK_OFFSET_M from it. GetFeatureInfo gives the soil type at each point.
The soil map shows what lies next to the river (and on islands), not the river bed: it is an indicator only.

Run:  python pipeline/fetch_sgu.py        writes data/sgu_deposits.json (cached per point)
"""
import json
import math
import time
import urllib.parse
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RESULTS = ROOT / "docs" / "data" / "results.json"
GEOM = ROOT / "docs" / "data" / "geometry.json"
OUT = ROOT / "data" / "sgu_deposits.json"
SUMMARY = ROOT / "docs" / "data" / "sgu_summary.json"      # compact version for the website
WFS = "https://maps3.sgu.se/geoserver/jord/ows"      # the WMS "jordarter-25-100-tusen" serves its maps from here
LAYER = "jord:SE.GOV.SGU.JORD.GRUNDLAGER.25K"
BANK_OFFSET_M = 25
KY = 111320


def feature_info(lat, lon, tries=3):
    d = 0.00002      # ~2 m box around the point
    q = dict(SERVICE="WMS", VERSION="1.3.0", REQUEST="GetFeatureInfo", LAYERS=LAYER, QUERY_LAYERS=LAYER, STYLES="",
             CRS="EPSG:4326", BBOX=f"{lat - d},{lon - 2 * d},{lat + d},{lon + 2 * d}", WIDTH=3, HEIGHT=3, I=1, J=1,
             INFO_FORMAT="application/json", FEATURE_COUNT=1)
    url = WFS + "?" + urllib.parse.urlencode(q)
    for k in range(tries):
        try:
            with urllib.request.urlopen(url, timeout=40) as r:
                feats = json.load(r).get("features", [])
            return feats[0]["properties"].get("Jordart") if feats else None
        except Exception:
            time.sleep(1 + k)
    return "ERROR"


def describe(jordart):
    """(English name, group) for an SGU soil class; None for water and unclassified areas.
    Groups: coarse (bedrock, boulders, till, gravel, glaciofluvial), sand, fine (silt, clay), fill."""
    j = jordart.lower()
    if j in ("vatten",) or j.startswith("oklassat"):
        return None
    if "fyllning" in j:
        return "fill", "fill"
    if "berg" in j:
        return "bedrock", "coarse"
    if "blockmark" in j:
        return "boulders", "coarse"
    if "morän" in j:
        return ("clayey till" if "ler" in j else "sandy till" if "sandig" in j else "till"), "coarse"
    if "grus" in j:
        return "gravel", "coarse"
    if "isälvssediment" in j:
        return ("glaciofluvial sand" if "sand" in j else "glaciofluvial gravel/sand"), "coarse"
    if "sand" in j:
        return "sand", "sand"
    if "silt" in j or "ler" in j:
        return "silt/clay", "fine"
    return "river sediment", "sand"


def summarise(banks):
    """Shares of the land points beside the river (water and unclassified left out) by name and by group."""
    names, groups = Counter(), Counter()
    for j, n in banks.items():
        d = describe(j)
        if d:
            names[d[0]] += n
            groups[d[1]] += n
    tot = sum(names.values())
    if not tot:
        return {"text": "no soil-map data", "groups": {}, "n": 0}
    text = ", ".join(f"{k} {round(100 * v / tot)} %" for k, v in names.most_common(3))
    return {"text": text, "groups": {k: round(v / tot, 2) for k, v in groups.most_common()}, "n": tot}


def points(g, B):
    """(role, lat, lon) along the reach: centre and both banks at each SWORD node of the 1 km window."""
    w = g["window"]
    out = []
    for i, p in enumerate(w):
        a, b = (w[i], w[i + 1]) if i + 1 < len(w) else (w[i - 1], w[i])
        kx = KY * math.cos(math.radians(p[0]))
        dx, dy = (b[1] - a[1]) * kx, (b[0] - a[0]) * KY
        n = math.hypot(dx, dy) or 1
        nx, ny = -dy / n, dx / n
        half = (B or p[2] or 50) / 2 + BANK_OFFSET_M
        out.append(("centre", p[0], p[1]))
        out.append(("left", p[0] + ny * half / KY, p[1] + nx * half / kx))
        out.append(("right", p[0] - ny * half / KY, p[1] - nx * half / kx))
    return out


def main():
    results = json.loads(RESULTS.read_text(encoding="utf-8"))["sites"]
    geom = json.loads(GEOM.read_text(encoding="utf-8"))
    sites = [s for s in results if s.get("mc") and s["id"] in geom and geom[s["id"]].get("window")]
    jobs = []
    for s in sites:
        for role, lat, lon in points(geom[s["id"]], s["B"]):
            jobs.append((s["id"], role, lat, lon))
    print(f"{len(sites)} plants, {len(jobs)} points")
    with ThreadPoolExecutor(8) as ex:
        classes = list(ex.map(lambda j: feature_info(j[2], j[3]), jobs))
    by = {}
    for (sid, role, lat, lon), c in zip(jobs, classes):
        by.setdefault(sid, []).append({"role": role, "lat": round(lat, 5), "lon": round(lon, 5), "jordart": c})
    out = {}
    for s in sites:
        pts = by[s["id"]]
        banks = [p["jordart"] for p in pts if p["role"] != "centre" and p["jordart"] not in (None, "ERROR")]
        out[s["id"]] = {"name": s["name"], "points": pts,
                        "banks": dict(Counter(banks).most_common()),
                        "no_data": sum(p["jordart"] is None for p in pts), "errors": sum(p["jordart"] == "ERROR" for p in pts)}
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    SUMMARY.write_text(json.dumps({sid: summarise(v["banks"]) for sid, v in out.items()}, ensure_ascii=False),
                       encoding="utf-8")
    print("->", OUT.relative_to(ROOT))


if __name__ == "__main__":
    main()
