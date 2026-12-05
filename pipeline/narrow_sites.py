"""River line, width and flow for plants whose river is too narrow for SWORD (< 30 m), from OpenStreetMap.

SWORD only holds rivers wider than about 30 m, so build_sites.py finds no geometry for small plants and
screening.py used to drop them at step 1. The team wants exactly those small outlets (20–70 m) and draws them by
hand on the satellite image. This script gives each of them a line that the website can edit:

1. The OpenStreetMap waterways (river, canal, stream) and water areas within 3 km of the JRC coordinate are
   fetched from Overpass (cached in data/osm/narrow_<id>.json).
2. The river line: the river/canal nearest to the plant (a stream only if there is nothing else), traced
   downstream along the waterway direction for 4 km and 300 m upstream, joining ways end to start.
   It may be the old riverbed beside a tailrace canal that OSM does not have: check on the satellite image and
   drag the release point and banks where the water really leaves the plant.
3. Every 50 m the width between the mapped water edges (natural=water / riverbank) across the line; 0 where
   only a waterway line is mapped (no area).
4. Lake downstream: the first point within 2 km where the water is more than 3× the reach width and over
   150 m wide (a lake or reservoir that impounds the outlet).
5. Flow: an SMHI station within 300 m of the traced line and 5 km of the plant (same river), with five or more
   years of daily values 1995–2024, used unscaled.

Output: the lines go into docs/data/geometry.json (marked "src": "osm", same form as the SWORD lines) and
data/narrow_sites.json holds B, Q50/Q95, lake and the flow source for screening.py. build_sites.py rewrites
geometry.json, so run this script after it.

    python pipeline/narrow_sites.py            # uses the cache
    python pipeline/narrow_sites.py --refresh  # fetch again
"""
import csv
import json
import math
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_sites import hav, smhi_stations, smhi_series, YEARS_MS   # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SITES = ROOT / "data" / "sites.csv"
CONFIG = json.loads((ROOT / "pipeline" / "config.json").read_text(encoding="utf-8"))
GEOM_JSON = ROOT / "docs" / "data" / "geometry.json"
OUT = ROOT / "data" / "narrow_sites.json"
CACHE = ROOT / "data" / "osm"
OVERPASS = ["https://overpass.kumi.systems/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
            "https://overpass-api.de/api/interpreter"]
KY = 111320
RADIUS_M = 3000
NEAR_LINE_M = 1000      # the river must pass this close to the plant
DOWN_M, UP_M, STEP_M = 4000, 300, 50
WINDOW_M = 1000
MAX_SIDE = 400
LAKE_NEAR_M = 2000
STATION_LINE_M, STATION_PLANT_M, STATION_AT_PLANT_M = 300, 5000, 3000
RANK = {"river": 0, "canal": 1, "stream": 2}


def fetch(sid, lat, lon, refresh=False):
    CACHE.mkdir(parents=True, exist_ok=True)
    f = CACHE / f"narrow_{sid}.json"
    if f.exists() and not refresh:
        return json.loads(f.read_text(encoding="utf-8"))
    dl, dn = RADIUS_M / KY * 1.6, RADIUS_M / (KY * math.cos(math.radians(lat))) * 1.6
    bb = f"{lat - dl:.5f},{lon - dn:.5f},{lat + dl:.5f},{lon + dn:.5f}"
    a = f"around:{RADIUS_M},{lat:.5f},{lon:.5f}"
    q = (f'[out:json][timeout:90];(way["waterway"~"^(river|canal|stream)$"]({a});'
         f'way["natural"="water"]({a});relation["natural"="water"]({a});'
         f'way["waterway"="riverbank"]({a});relation["waterway"="riverbank"]({a}););out geom({bb});')
    err = ""
    for url in OVERPASS:
        for _ in range(2):
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": q}).encode(),
                                             headers={"User-Agent": "hydro-outlet-screening"})
                with urllib.request.urlopen(req, timeout=120) as r:
                    j = json.loads(r.read().decode("utf-8"))
                f.write_text(json.dumps(j), encoding="utf-8")
                return j
            except Exception as e:   # busy public servers: retry, then the next one
                err = f"{url}: {e}"
                time.sleep(3)
    raise RuntimeError(err)


def frame(lat0, lon0):
    kx = KY * math.cos(math.radians(lat0))
    return (lambda la, lo: ((lo - lon0) * kx, (la - lat0) * KY)), (lambda x, y: (lat0 + y / KY, lon0 + x / kx))


def seg_dist(p, a, b):
    ax, ay, bx, by = a[0], a[1], b[0], b[1]
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    t = 0 if L2 == 0 else max(0, min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / L2))
    return math.hypot(p[0] - ax - t * dx, p[1] - ay - t * dy), t


def trace(j, to_xy):
    """River line through the plant as [(x, y)] from UP_M above to DOWN_M below, and the index of the plant."""
    ways = []
    for e in j.get("elements", []):
        t = e.get("tags", {}).get("waterway")
        if e["type"] == "way" and t in RANK and e.get("geometry") and len(e.get("nodes", [])) >= 2:
            g = e["geometry"]
            if any(p is None for p in g) or len(g) != len(e["nodes"]):
                continue   # clipped by the bbox: node ids no longer match the points
            ways.append({"nodes": e["nodes"], "xy": [to_xy(p["lat"], p["lon"]) for p in g],
                         "rank": RANK[t], "name": e["tags"].get("name", "")})
    if not ways:
        return None
    best = None
    for w in ways:
        for k in range(len(w["xy"]) - 1):
            d, t = seg_dist((0, 0), w["xy"][k], w["xy"][k + 1])
            # a river or canal wins over a stream unless the stream is much closer
            key = d + 400 * w["rank"]
            if d <= NEAR_LINE_M and (best is None or key < best[0]):
                best = (key, w, k, t, d)
    if not best:
        return None
    _, w0, k0, t0, d0 = best
    a, b = w0["xy"][k0], w0["xy"][k0 + 1]
    p0 = (a[0] + t0 * (b[0] - a[0]), a[1] + t0 * (b[1] - a[1]))
    starts, ends = {}, {}
    for w in ways:
        starts.setdefault(w["nodes"][0], []).append(w)
        ends.setdefault(w["nodes"][-1], []).append(w)

    def pick(cands, cur, used):
        cands = [c for c in cands if id(c) not in used]
        return min(cands, key=lambda c: (c["name"] != cur["name"], c["rank"]), default=None)

    def walk(points, node, cur, table, forward, limit):
        used, L = {id(cur)}, 0.0
        out = [points[0]]
        for p in points[1:]:
            L += math.dist(out[-1], p)
            out.append(p)
            if L >= limit:
                return out
        while L < limit:
            nxt = pick(table.get(node, []), cur, used)
            if not nxt:
                break
            used.add(id(nxt))
            pts = nxt["xy"] if forward else nxt["xy"][::-1]
            for p in pts[1:]:
                L += math.dist(out[-1], p)
                out.append(p)
                if L >= limit:
                    break
            node, cur = (nxt["nodes"][-1] if forward else nxt["nodes"][0]), nxt
        return out

    down = walk([p0] + w0["xy"][k0 + 1:], w0["nodes"][-1], w0, starts, True, DOWN_M)
    up = walk([p0] + w0["xy"][:k0 + 1][::-1], w0["nodes"][0], w0, ends, False, UP_M)
    return up[::-1] + down[1:], len(up) - 1, d0, w0


def resample(line, i0):
    """Points every STEP_M along the line with distance d from the plant point (negative upstream)."""
    cum = [0.0]
    for p, q in zip(line, line[1:]):
        cum.append(cum[-1] + math.dist(p, q))
    off = cum[i0]
    out = []
    d = -math.floor(off / STEP_M) * STEP_M
    k = 0
    while d + off <= cum[-1]:
        s = d + off
        while k < len(cum) - 2 and cum[k + 1] < s:
            k += 1
        seg = cum[k + 1] - cum[k] or 1
        f = (s - cum[k]) / seg
        p, q = line[k], line[k + 1]
        out.append((d, p[0] + f * (q[0] - p[0]), p[1] + f * (q[1] - p[1]), (q[0] - p[0]) / seg, (q[1] - p[1]) / seg))
        d += STEP_M
    return out


def water_segments(j, to_xy):
    segs = []
    for e in j.get("elements", []):
        tg = e.get("tags", {})
        if not (tg.get("natural") == "water" or tg.get("waterway") == "riverbank"):
            continue
        geoms = [e.get("geometry")] if e["type"] == "way" else [m.get("geometry") for m in e.get("members", [])]
        for gm in geoms:
            if not gm:
                continue
            xy = [to_xy(p["lat"], p["lon"]) if p else None for p in gm]
            segs += [(p, q) for p, q in zip(xy, xy[1:]) if p and q]
    return segs


def width_at(x, y, nx, ny, segs):
    """Width of the water interval across the line at (x, y) along the normal (nx, ny); 0 if none."""
    ax, ay, bx, by = x - nx * MAX_SIDE, y - ny * MAX_SIDE, x + nx * MAX_SIDE, y + ny * MAX_SIDE
    ts = []
    for p, q in segs:
        d = (bx - ax) * (q[1] - p[1]) - (by - ay) * (q[0] - p[0])
        if abs(d) < 1e-9:
            continue
        u = ((p[0] - ax) * (q[1] - p[1]) - (p[1] - ay) * (q[0] - p[0])) / d
        v = ((p[0] - ax) * (by - ay) - (p[1] - ay) * (bx - ax)) / d
        if 0 <= u <= 1 and 0 <= v <= 1:
            ts.append(-MAX_SIDE + u * 2 * MAX_SIDE)
    ts.sort()
    best = 0.0
    for k in range(len(ts) - 1):
        mid = (ts[k] + ts[k + 1]) / 2
        if sum(t > mid for t in ts) % 2 == 1 and ts[k] - 20 <= 0 <= ts[k + 1] + 20:
            best = max(best, ts[k + 1] - ts[k])
    return min(best, 2 * MAX_SIDE)


def flow_station(lat, lon, pts, stations, cache):
    """SMHI station for the plant: (station, Q50, Q95, how) or None. First a station on the traced river near the
    plant; else a station at the plant itself (within STATION_AT_PLANT_M, often 'X KRV'), as build_sites.py does."""
    on_line, at_plant = [], []
    for s in stations:
        dp = hav(lat, lon, s["latitude"], s["longitude"])
        if (s.get("to") or 0) <= YEARS_MS or dp > STATION_PLANT_M:
            continue
        dl = min((hav(p[0], p[1], s["latitude"], s["longitude"]) for p in pts), default=1e9)
        if dl <= STATION_LINE_M:
            on_line.append((dl, s))
        elif dp <= STATION_AT_PLANT_M:
            at_plant.append((dp, s))
    for cands, how in ((on_line, "station on the same river near the plant (OSM line)"),
                       (at_plant, "station at the plant (within 3 km)")):
        for _, s in sorted(cands, key=lambda t: t[0]):
            if s["id"] not in cache:
                cache[s["id"]] = smhi_series(s["id"])
            ser = cache[s["id"]]
            if len(ser) >= 365 * 5:
                return s, float(np.percentile(ser, 50)), float(np.percentile(ser, 5)), how
    return None


def main():
    refresh = "--refresh" in sys.argv
    sites = list(csv.DictReader(open(SITES, encoding="utf-8")))
    geometry = json.loads(GEOM_JSON.read_text(encoding="utf-8"))
    stations = smhi_stations()
    series, out = {}, {}
    allowed = CONFIG["step1"]["allowed_types"]
    for s in sites:
        if s["sword_status"] == "ok" or s["type"] not in allowed:
            continue
        lat, lon = float(s["jrc_lat"]), float(s["jrc_lon"])
        to_xy, to_ll = frame(lat, lon)
        try:
            j = fetch(s["id"], lat, lon, refresh)
        except Exception as e:
            print(f"  {s['name']:<22} Overpass failed: {e}")
            continue
        tr = trace(j, to_xy)
        if not tr:
            out[s["id"]] = {"status": f"no river or canal in OpenStreetMap within {NEAR_LINE_M} m of the plant"}
            print(f"  {s['name']:<22} no waterway within {NEAR_LINE_M} m")
            continue
        line, i0, d0, w0 = tr
        segs = water_segments(j, to_xy)
        pts = []
        for d, x, y, tx, ty in resample(line, i0):
            la, lo = to_ll(x, y)
            pts.append((d, round(la, 5), round(lo, 5), round(width_at(x, y, -ty, tx, segs), 1)))
        win = [p[3] for p in pts if 0 <= p[0] <= WINDOW_M and p[3] > 0]
        B = round(float(np.median(win)), 1) if len(win) >= 3 else None
        lake = next((p[0] for p in pts if 0 < p[0] <= LAKE_NEAR_M and B and p[3] > max(3 * B, 150)), None)
        geometry[s["id"]] = {
            "src": "osm",
            "snap": [pts[0][1], pts[0][2]],
            "fore": [[p[1], p[2], p[3]] for p in pts if p[0] <= 0],
            "window": [[p[1], p[2], p[3]] for p in pts if 0 <= p[0] <= WINDOW_M],
            "next": [[p[1], p[2], p[3]] for p in pts if WINDOW_M < p[0] <= WINDOW_M + 3000],
            "jrc": [lat, lon],
        }
        fl = flow_station(lat, lon, [(p[1], p[2]) for p in pts], stations, series)
        if sum(0 <= p[0] <= WINDOW_M for p in pts) < 2:
            # too short to edit on the website: no line, but flow may still be known
            out[s["id"]] = {"status": "OpenStreetMap waterway ends at the plant (no line downstream to edit)"}
            geometry.pop(s["id"], None)
            print(f"  {s['name']:<22} waterway too short downstream")
            continue
        length = pts[-1][0]
        rec = {
            "status": "ok", "B": B, "river": w0["name"], "line_from_plant_m": round(d0),
            "line_length_m": round(length), "waterway_rank": w0["rank"],
            "lake_within_m": round(lake) if lake is not None else None,
            "n_width": len(win),
        }
        if fl:
            st, q50, q95, how = fl
            rec.update(Q50=round(q50, 1), Q95=round(q95, 1), flow_source=f"SMHI {st['name']} ({st['id']}) × 1.00",
                       flow_level=how, Q_rel=0.15 if "same river" in how else 0.25,
                       station_river=st.get("catchmentName", "").title())
        out[s["id"]] = rec
        print(f"  {s['name']:<22} {w0['name'] or '(unnamed)':<18} {d0:>4.0f} m from plant, {length:>5.0f} m line, "
              f"B {B if B else '–':>6}, lake {lake if lake is not None else '–':>5}, "
              f"flow {rec.get('flow_source', 'none')}")
    GEOM_JSON.write_text(json.dumps(geometry, separators=(",", ":")), encoding="utf-8")
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    ok = [r for r in out.values() if r["status"] == "ok"]
    print(f"wrote {OUT.relative_to(ROOT)}: {len(ok)} lines, {sum('Q50' in r for r in ok)} with flow, "
          f"{sum(bool(r['B']) for r in ok)} with width")


if __name__ == "__main__":
    main()
