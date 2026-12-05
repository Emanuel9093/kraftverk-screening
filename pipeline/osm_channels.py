"""Automatic channels from the OpenStreetMap water areas for every plant in docs/data/geometry.json.

For each plant the water areas (natural=water, waterway=riverbank) around the SWORD line are fetched from
Overpass (cached in data/osm/<id>.json). Same method as the website:

1. Release point: walking down the SWORD line from the SWORD outlet, water near the line, then a gap of at
   least GAP_M without water, means the first water is the reservoir above the dam (the line follows the old
   riverbed or a tunnel). The reach then starts where the water begins again. Without water at the SWORD
   outlet the reach starts at the first water downstream (outlet far below the dam).
2. Cross-sections every STEP_M over the 1 km reach; the water intervals on each are linked to the next where
   they overlap. A strip that splits or merges ends there and the following strips start, so channels never
   overlap and short side channels get their own start and length.

Output: docs/data/auto_channels.json in the same form as docs/data/edits.json; screening.py uses it for
plants without edits saved on the website.

    python pipeline/osm_channels.py            # uses the cache, fetches what is missing
    python pipeline/osm_channels.py --refresh  # fetch everything again
"""
import json
import math
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GEOM_JSON = ROOT / "docs" / "data" / "geometry.json"
OUT_JSON = ROOT / "docs" / "data" / "auto_channels.json"
CACHE = ROOT / "data" / "osm"
OVERPASS = ["https://overpass.kumi.systems/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
            "https://overpass-api.de/api/interpreter"]
KY = 111320
STEP_M, MAX_SIDE, MIN_W, MIN_LEN = 10, 400, 3, 30
NEAR_M = 150       # water counts for the release point only within this distance of the SWORD line
GAP_M = 150        # dry stretch that separates the reservoir from the water below the plant
KEEP_EVERY = 3     # store every 3rd cross-section (30 m) as banks


def river_line(g):
    fore = g.get("fore") or [g["window"][0]]
    pts = [p if len(p) > 2 else [p[0], p[1], 0] for p in fore[:-1] + g["window"] + g.get("next", [])]
    i0 = len(fore) - 1
    return pts, i0


def fetch(site_id, g, refresh=False):
    CACHE.mkdir(parents=True, exist_ok=True)
    f = CACHE / f"{site_id}.json"
    if f.exists() and not refresh:
        return json.loads(f.read_text(encoding="utf-8"))
    pts, _ = river_line(g)
    lat = [p[0] for p in pts]
    lon = [p[1] for p in pts]
    pad = 0.004
    bb = ",".join(f"{v:.5f}" for v in (min(lat) - pad, min(lon) - 2 * pad, max(lat) + pad, max(lon) + 2 * pad))
    q = (f'[out:json][timeout:60];(way["natural"="water"]({bb});relation["natural"="water"]({bb});'
         f'way["waterway"="riverbank"]({bb});relation["waterway"="riverbank"]({bb}););out geom;')
    err = ""
    for url in OVERPASS:
        for attempt in range(2):
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": q}).encode(),
                                             headers={"User-Agent": "hydro-outlet-screening"})
                with urllib.request.urlopen(req, timeout=90) as r:
                    j = json.loads(r.read().decode("utf-8"))
                f.write_text(json.dumps(j), encoding="utf-8")
                return j
            except Exception as e:  # busy public servers: retry, then the next one
                err = f"{url}: {e}"
                time.sleep(3)
    raise RuntimeError(err)


def segments(j, to_xy):
    segs = []
    for e in j.get("elements", []):
        geoms = [e.get("geometry")] if e["type"] == "way" else [m.get("geometry") for m in e.get("members", [])]
        for gm in geoms:
            if not gm:
                continue
            xy = [to_xy(p["lat"], p["lon"]) for p in gm]
            segs += list(zip(xy, xy[1:]))
    return segs


def crossings(x, y, nx, ny, segs, span=MAX_SIDE):
    ax, ay, bx, by = x - nx * span, y - ny * span, x + nx * span, y + ny * span
    ts = []
    for p, q in segs:
        d = (bx - ax) * (q[1] - p[1]) - (by - ay) * (q[0] - p[0])
        if abs(d) < 1e-9:
            continue
        u = ((p[0] - ax) * (q[1] - p[1]) - (p[1] - ay) * (q[0] - p[0])) / d
        v = ((p[0] - ax) * (by - ay) - (p[1] - ay) * (bx - ax)) / d
        if 0 <= u <= 1 and 0 <= v <= 1:
            ts.append(-span + u * 2 * span)
    return sorted(ts)


def intervals(ts):
    out = []
    for k in range(len(ts) - 1):
        mid = (ts[k] + ts[k + 1]) / 2
        if sum(t > mid for t in ts) % 2 == 1 and ts[k + 1] - ts[k] >= MIN_W:
            out.append((ts[k], ts[k + 1]))
    return out


def detect(g, j):
    pts, i0 = river_line(g)
    o = pts[i0]
    kx = KY * math.cos(math.radians(o[0]))
    to_xy = lambda la, lo: ((lo - o[1]) * kx, (la - o[0]) * KY)
    xy = [to_xy(p[0], p[1]) for p in pts]
    D = [0.0]
    for a, b in zip(xy, xy[1:]):
        D.append(D[-1] + math.hypot(b[0] - a[0], b[1] - a[1]))
    D = [d - D[i0] for d in D]
    reach_len = D[i0 + len(g["window"]) - 1]

    def line_at(d):
        i = next((k for k in range(1, len(D)) if D[k] >= d), len(D) - 1)
        t = min(1.0, max(0.0, (d - D[i - 1]) / ((D[i] - D[i - 1]) or 1)))
        return xy[i - 1][0] + (xy[i][0] - xy[i - 1][0]) * t, xy[i - 1][1] + (xy[i][1] - xy[i - 1][1]) * t

    def section(d):
        x, y = line_at(d)
        xa, ya = line_at(max(D[0], d - 5))
        xb, yb = line_at(min(D[-1], d + 5))
        ux, uy = xb - xa, yb - ya
        n = math.hypot(ux, uy) or 1
        nx, ny = -uy / n, ux / n
        return intervals(crossings(x, y, nx, ny, segs))

    segs = segments(j, to_xy)
    if not segs:
        return None, "no water mapped in OpenStreetMap"
    # 1. release point
    near = lambda iv: any(a - NEAR_M <= 0 <= b + NEAR_M for a, b in iv)
    d, end = 0.0, D[-1] - 100
    wet = [(dd, near(section(dd))) for dd in frange(0.0, end, STEP_M)]
    start, note = None, ""
    if wet and wet[0][1]:
        gap_from = None
        for dd, w in wet:
            if not w and gap_from is None:
                gap_from = dd
            elif w and gap_from is not None:
                if dd - gap_from >= GAP_M:
                    start, note = dd, f"reservoir above the dam skipped: water starts again {dd:.0f} m below the SWORD outlet"
                    break
                gap_from = None
        if start is None:
            start = 0.0
    else:
        start = next((dd for dd, w in wet if w), None)
        if start is None:
            return None, "no water near the SWORD line"
        note = f"release point moved to the first mapped water, {start:.0f} m below the SWORD outlet"
    # 2. channels over the reach
    a1 = min(start + reach_len, D[-1])
    secs = [(dd, section(dd)) for dd in frange(start, a1 + 0.01, STEP_M)]
    ov = lambda p, q: min(p[1], q[1]) - max(p[0], q[0]) > 0
    chains, open_ = [], {}
    for i, (dd, iv) in enumerate(secs):
        prev = secs[i - 1][1] if i else []
        nxt = {}
        for jx, b in enumerate(iv):
            preds = [k for k, p in enumerate(prev) if ov(p, b)]
            cont = len(preds) == 1 and sum(ov(prev[preds[0]], q) for q in iv) == 1 and preds[0] in open_
            ch = open_[preds[0]] if cont else []
            if not cont:
                chains.append(ch)
            ch.append((dd, b[1], -b[0]))
            nxt[jx] = ch
        open_ = nxt
    chans = []
    for c in chains:
        ln = c[-1][0] - c[0][0]
        if ln < MIN_LEN:
            continue
        w = [[round(p[0]), round(p[1], 1), round(p[2], 1)] for k, p in enumerate(c) if k % KEEP_EVERY == 0 or k == len(c) - 1]
        rec = {"start": round(c[0][0]), "widths": w}
        if ln < reach_len - 1:
            rec["len"] = round(ln)
        chans.append((ln, rec))
    chans.sort(key=lambda t: -t[0])
    if not chans:
        return None, "no water strip along the reach"
    recs = [r for _, r in chans]
    out = {"channels": recs} if len(recs) > 1 else recs[0]
    out["auto"] = note or "channels from the OpenStreetMap water edge"
    return out, note


def frange(a, b, step):
    v = a
    while v <= b:
        yield v
        v += step


def main():
    refresh = "--refresh" in sys.argv
    geom = json.loads(GEOM_JSON.read_text(encoding="utf-8"))
    out, fails = {}, {}
    for i, (sid, g) in enumerate(geom.items(), 1):
        if not g.get("window"):
            continue
        try:
            j = fetch(sid, g, refresh)
        except Exception as e:
            fails[sid] = str(e)
            print(f"  {sid}: fetch failed ({e})")
            continue
        rec, note = detect(g, j)
        if rec:
            out[sid] = rec
        n = len(rec.get("channels", [rec])) if rec else 0
        print(f"  [{i}/{len(geom)}] {sid}: {n} channel(s){' – ' + note if note else ''}")
    OUT_JSON.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {OUT_JSON.relative_to(ROOT)}: {len(out)} plants, {len(fails)} fetch failures")


if __name__ == "__main__":
    main()
