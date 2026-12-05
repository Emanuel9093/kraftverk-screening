"""Water-surface profile and slope per cross-section from Lantmäteriet's ground model (Markhöjdmodell, 1 m grid).

Laser does not reach the bed: over water the ground model holds the water surface on the survey day. Its fall
along the channel is the water-surface slope S that Manning needs, at every cross-section instead of one
90 m MERIT value per reach.

For every plant with channels (docs/data/edits.json saved on the website, else docs/data/auto_channels.json):

1. Every STEP_M along each channel the middle half of the wet width is sampled every 2 m; the median is the
   water level there (the bank ends are left out: slopes and trees mix in near the edge).
2. Each cross-section is classed by the spread of the levels across it and along the channel:
   water    - levels across within SPREAD_MAX: a laser water surface;
   flat     - part of a run of identical levels: the model has set a lake or still reach to one level, so the
              slope there is unknown (not zero);
   land     - levels spread more than SPREAD_MAX: rock, rapids or bank, or the channel is off the water.
3. Slope per cross-section: Theil-Sen line (median of pairwise slopes, robust to single bad points) through the
   water sections within +/- WIN_M/2 along the channel's own path. Reach slope: the same over all water
   sections; where flat runs break the surface into steps, a straight line through all water and flat levels.
   Range: twice the standard error of the fit, at least NOISE_M (local) or the survey's height uncertainty
   (reach: separate flight strips can be offset) over the length. A fall within the range gives 0 .. upper.
3. The survey date and height uncertainty come from the tile's own metadata (ursprung.json).

4. Bank indicator (not used in the classification): on each side the ground is sampled every 1 m from
   10 m inside the mapped water edge to 20 m outside it. The shoreline is the first point SHORE_DZ above the
   water level; the bank slope is the Theil-Sen slope of the next BANK_M. Steep rock banks hint at deep water,
   low gentle banks at shallow water – a reason to sound a place first, not a depth.

Only the 512 x 512 m blocks of the cloud-optimised GeoTIFFs that hold sample points are read (HTTP range
requests). The levels are cached per plant in data/dem/<id>.json; a run only fetches points that are missing.

Access: the STAC search is open, the height data needs a Geotorget account with access to "Markhöjdmodell
Nedladdning" (free, open data). Set the login in the environment before running:

    $env:LM_USER = "..."; $env:LM_PASSWORD = "..."     (PowerShell)
    python pipeline/fetch_dem.py            # all plants with channels
    python pipeline/fetch_dem.py h27 h48    # only these
    python pipeline/fetch_dem.py --refresh  # ignore the cache
    python pipeline/fetch_dem.py --offline  # only the cached levels, no login needed (rerun the analysis)

Output: docs/data/dem_profiles.json, read by screening.py (Manning per cross-section) and the website.
"""
import base64
import json
import math
import os
import struct
import sys
import urllib.error
import urllib.parse
import urllib.request
import zlib
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
GEOM_JSON = ROOT / "docs" / "data" / "geometry.json"
AUTO_JSON = ROOT / "docs" / "data" / "auto_channels.json"
EDITS_JSON = ROOT / "docs" / "data" / "edits.json"
OUT_JSON = ROOT / "docs" / "data" / "dem_profiles.json"
CACHE = ROOT / "data" / "dem"
STAC = "https://api.lantmateriet.se/stac-hojd/v1"
COLLECTION = "dtm-cog"

STEP_M = 10          # cross-section spacing along the channel
ACROSS_M = 2         # sample spacing across the channel
MID_FRAC = 0.5       # middle share of the wet width that is sampled
WIN_M = 200          # window for the local slope (the fall over 30 m is within the noise of the model)
MIN_PTS = 5          # fewer levels in a window -> no local slope
NOISE_M = 0.05       # relative height noise between two points of the same survey (smallest range of the fall)
SIGMA_Z_M = 0.1      # height uncertainty when the tile metadata gives none (smallest range of the reach fall)
SPREAD_MAX = 0.3     # levels across a section (10-90 %) within this: water surface
BANK_M = 10          # bank slope over this distance from the laser shoreline
SHORE_DZ = 0.15      # the shoreline is the first ground this far above the water level
FLAT_RUN = 5         # this many sections in a row at one level (to 5 mm, no spread): set flat in the model
NODE_OVERRIDE_M = 50 # same rule as screening.py: a SWORD node this close to a set bank is dropped
KY = 111320


# ---------------------------------------------------------------- SWEREF 99 TM (EPSG:3006), Gauss-Krüger
def to_sweref(lat, lon):
    """(north, east) in SWEREF 99 TM from SWEREF 99 / WGS 84 degrees (Lantmäteriet's Gauss-Krüger formulas)."""
    a, f, lon0, k0, fe = 6378137.0, 1 / 298.257222101, 15.0, 0.9996, 500000.0
    e2 = f * (2 - f)
    n = f / (2 - f)
    ar = a / (1 + n) * (1 + n ** 2 / 4 + n ** 4 / 64)
    A, B = e2, (5 * e2 ** 2 - e2 ** 3) / 6
    C, D = (104 * e2 ** 3 - 45 * e2 ** 4) / 120, 1237 * e2 ** 4 / 1260
    b = (n / 2 - 2 * n ** 2 / 3 + 5 * n ** 3 / 16 + 41 * n ** 4 / 180,
         13 * n ** 2 / 48 - 3 * n ** 3 / 5 + 557 * n ** 4 / 1440,
         61 * n ** 3 / 240 - 103 * n ** 4 / 140,
         49561 * n ** 4 / 161280)
    phi, dl = np.radians(lat), np.radians(np.asarray(lon) - lon0)
    s = np.sin(phi)
    ps = phi - s * np.cos(phi) * (A + B * s ** 2 + C * s ** 4 + D * s ** 6)
    xi = np.arctan2(np.tan(ps), np.cos(dl))
    eta = np.arctanh(np.cos(ps) * np.sin(dl))
    N = xi + sum(bk * np.sin(2 * k * xi) * np.cosh(2 * k * eta) for k, bk in enumerate(b, 1))
    E = eta + sum(bk * np.cos(2 * k * xi) * np.sinh(2 * k * eta) for k, bk in enumerate(b, 1))
    return k0 * ar * N, k0 * ar * E + fe


# ---------------------------------------------------------------- HTTP
def _auth():
    u, p = os.environ.get("LM_USER"), os.environ.get("LM_PASSWORD")
    if not (u and p):
        return None
    return "Basic " + base64.b64encode(f"{u}:{p}".encode()).decode()


def http(url, rng=None, auth=False, timeout=60):
    h = {"User-Agent": "hydro-screening/1.0"}
    if rng:
        h["Range"] = f"bytes={rng[0]}-{rng[1]}"
    if auth:
        a = _auth()
        if not a:
            sys.exit("The height data needs a Geotorget login: set LM_USER and LM_PASSWORD (see the top of this file).")
        h["Authorization"] = a
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=timeout) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        if e.code == 401 and auth:
            sys.exit("Lantmäteriet did not accept the login (401): check LM_USER (the Geotorget user name) and LM_PASSWORD.")
        if e.code == 403 and auth:
            sys.exit("Lantmäteriet knows the login but the account has no access to this data (403): order "
                     "'Markhöjdmodell Nedladdning' under Beställning in Geotorget and wait until the access is granted.")
        raise


# ---------------------------------------------------------------- cloud-optimised GeoTIFF, read by blocks
class COG:
    """Minimal reader for single-band tiled GeoTIFFs (deflate or none, predictor 1/2/3), first image only.
    `read(offset, length)` supplies bytes: HTTP range requests or a local file."""
    TYPES = {1: "B", 2: "c", 3: "H", 4: "I", 5: "II", 6: "b", 7: "B", 8: "h", 9: "i", 10: "ii", 11: "f", 12: "d",
             16: "Q", 17: "q", 18: "Q"}

    def __init__(self, read):
        self.read = read
        self.blocks = {}
        head = read(0, 65536)
        bo = {b"II": "<", b"MM": ">"}[head[:2]]
        self.bo = bo
        magic = struct.unpack(bo + "H", head[2:4])[0]
        big = magic == 43
        if big:
            ifd = struct.unpack(bo + "Q", head[8:16])[0]
        else:
            ifd = struct.unpack(bo + "I", head[4:8])[0]

        def get(off, n):
            nonlocal head
            if off + n > len(head):
                return read(off, n)
            return head[off:off + n]

        cnt_fmt, cnt_len, ent_len = ("Q", 8, 20) if big else ("H", 2, 12)
        n = struct.unpack(bo + cnt_fmt, get(ifd, cnt_len))[0]
        raw = get(ifd + cnt_len, n * ent_len)
        tags = {}
        for i in range(n):
            e = raw[i * ent_len:(i + 1) * ent_len]
            if big:
                tag, typ, count = struct.unpack(bo + "HHQ", e[:12])
                val, vlen = e[12:20], 8
            else:
                tag, typ, count = struct.unpack(bo + "HHI", e[:8])
                val, vlen = e[8:12], 4
            code = self.TYPES.get(typ, "B")
            size = struct.calcsize(code) * count
            data = val[:size] if size <= vlen else get(struct.unpack(bo + ("Q" if big else "I"), val)[0], size)
            if typ == 2:
                tags[tag] = data.rstrip(b"\0").decode("ascii", "replace")
            elif typ in (5, 10):
                v = struct.unpack(bo + code[0] * (2 * count), data)
                tags[tag] = [v[k] / v[k + 1] for k in range(0, len(v), 2)]
            else:
                tags[tag] = list(struct.unpack(bo + code * count, data))
        self.w, self.h = tags[256][0], tags[257][0]
        self.tw, self.th = tags[322][0], tags[323][0]
        self.bits = tags[258][0]
        self.fmt = (tags.get(339) or [1])[0]
        self.comp = (tags.get(259) or [1])[0]
        self.pred = (tags.get(317) or [1])[0]
        if (tags.get(277) or [1])[0] != 1 or (tags.get(284) or [1])[0] != 1:
            raise ValueError("only single-band images are supported")
        if self.comp not in (1, 8, 32946):
            raise ValueError(f"compression {self.comp} not supported")
        self.offsets, self.counts = tags[324], tags[325]
        sx, sy = tags[33550][:2]
        tp = tags[33922]
        self.x0, self.y0 = tp[3] - tp[0] * sx, tp[4] + tp[1] * sy   # upper-left corner of the upper-left pixel
        self.sx, self.sy = sx, sy
        nd = tags.get(42113)
        self.nodata = float(nd) if nd not in (None, "") else None
        self.dtype = np.dtype({(3, 32): "f4", (3, 64): "f8", (1, 16): "u2", (2, 16): "i2", (1, 32): "u4",
                               (2, 32): "i4", (1, 8): "u1"}[(self.fmt, self.bits)]).newbyteorder(bo)
        self.across = math.ceil(self.w / self.tw)

    def block(self, bx, by):
        k = by * self.across + bx
        if k not in self.blocks:
            n = self.counts[k]
            if n == 0:
                self.blocks[k] = None
                return None
            data = self.read(self.offsets[k], n)
            if self.comp != 1:
                data = zlib.decompress(data)
            bpp = self.dtype.itemsize
            if self.pred == 3:      # floating point: byte planes (most significant first), byte differences
                b = np.frombuffer(data, np.uint8).reshape(self.th, bpp * self.tw)
                b = np.cumsum(b, axis=1, dtype=np.uint8)
                b = b.reshape(self.th, bpp, self.tw).transpose(0, 2, 1)
                arr = np.ascontiguousarray(b).view(self.dtype.newbyteorder(">")).reshape(self.th, self.tw)
            else:
                arr = np.frombuffer(data, self.dtype).reshape(self.th, self.tw)
                if self.pred == 2:
                    arr = np.cumsum(arr, axis=1, dtype=arr.dtype)
            arr = arr.astype(np.float64)
            if self.nodata is not None:
                arr[arr == self.nodata] = np.nan
            self.blocks[k] = arr
        return self.blocks[k]

    def sample(self, east, north):
        """Value of the pixel holding each point (nan outside the image or on nodata)."""
        out = np.full(len(east), np.nan)
        col = np.floor((np.asarray(east) - self.x0) / self.sx).astype(int)
        row = np.floor((self.y0 - np.asarray(north)) / self.sy).astype(int)
        inside = (col >= 0) & (col < self.w) & (row >= 0) & (row < self.h)
        for i in np.nonzero(inside)[0]:
            blk = self.block(col[i] // self.tw, row[i] // self.th)
            if blk is not None:
                out[i] = blk[row[i] % self.th, col[i] % self.tw]
        return out


def http_cog(url):
    return COG(lambda off, n: http(url, (off, off + n - 1), auth=True))


# ---------------------------------------------------------------- tiles from the STAC search
def search_tiles(lat_min, lon_min, lat_max, lon_max):
    """Newest ground-model tile per tile name covering the box: [{id, href, origin, bbox}]."""
    q = urllib.parse.urlencode({"collections": COLLECTION, "bbox": f"{lon_min},{lat_min},{lon_max},{lat_max}", "limit": 100})
    feats = json.loads(http(f"{STAC}/search?{q}")).get("features", [])
    best = {}
    for f in feats:
        if f.get("collection") != COLLECTION:
            continue
        name = f["id"]
        when = f["properties"].get("datetime") or f["properties"].get("end_datetime") or ""
        if name not in best or when > best[name]["when"]:
            best[name] = {"id": name, "when": when, "href": f["assets"]["data"]["href"],
                          "origin": (f["assets"].get("metadata") or {}).get("href"), "props": f["properties"]}
    return list(best.values())


def survey_at(origin_href, east, north):
    """Survey date and height uncertainty at a point from the tile's ursprung.json (public)."""
    if not origin_href:
        return None
    try:
        fc = json.loads(http(origin_href))
    except Exception:
        return None
    for f in fc.get("features", []):
        for ring in _rings(f.get("geometry") or {}):
            if _inside(east, north, ring):
                p = f["properties"]
                return {"date": p.get("matdatum"), "method": p.get("lagesbestamningsmetod"),
                        "sigma_z_m": p.get("lagesosakerhethojd")}
    return None


def _rings(g):
    if g.get("type") == "Polygon":
        return [g["coordinates"][0]]
    if g.get("type") == "MultiPolygon":
        return [p[0] for p in g["coordinates"]]
    return []


def _inside(x, y, ring):
    c = False
    for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
        if (y1 > y) != (y2 > y) and x < x1 + (y - y1) * (x2 - x1) / (y2 - y1):
            c = not c
    return c


# ---------------------------------------------------------------- channels and sample points
def river_line(g):
    """Same construction as screening.py: SWORD points, distances D from the SWORD outlet, reach length."""
    fore = g.get("fore") or [g["window"][0]]
    pts = [p if len(p) > 2 else [p[0], p[1], 0] for p in fore[:-1] + g["window"] + g.get("next", [])]
    i0 = len(fore) - 1
    D = [0.0]
    for a, b in zip(pts, pts[1:]):
        kx = KY * math.cos(math.radians(a[0]))
        D.append(D[-1] + math.hypot((b[1] - a[1]) * kx, (b[0] - a[0]) * KY))
    D = [d - D[i0] for d in D]
    return pts, D, D[i0 + len(g["window"]) - 1]


def channels_of(sid, edits, auto):
    e = edits.get(sid) or auto.get(sid) or {}
    chans = e.get("channels") or ([e] if e else [])
    off0 = (chans[0].get("off") if chans else None) or [0, 0]
    out = []
    for c in chans:
        w = sorted((float(d), float(l), float(r)) for d, l, r in c.get("widths", []) if l + r > 0)
        out.append({"start": float(c.get("start") or 0), "len": c.get("len"), "off": c.get("off") or off0, "widths": w})
    return out, ("website" if edits.get(sid) else "auto")


def banks(pts, D, manual, xs):
    """Left/right half widths at chainages xs; same rule as screening.width_profile."""
    ctrl = {round(d): (p[2] / 2, p[2] / 2) for d, p in zip(D, pts)
            if p[2] and p[2] > 0 and all(abs(d - m[0]) >= NODE_OVERRIDE_M for m in manual)}
    for d, left, right in manual:
        ctrl[round(d)] = (left, right)
    if not ctrl:
        return None
    ks = sorted(ctrl)
    return np.interp(xs, ks, [ctrl[k][0] for k in ks]), np.interp(xs, ks, [ctrl[k][1] for k in ks])


def section_points(g, ch):
    """Cross-sections every STEP_M of one channel: chainage d, centre (N, E) and the sample points across."""
    pts, D, length = river_line(g)
    lat = np.array([p[0] for p in pts])
    lon = np.array([p[1] for p in pts])
    Nn, En = to_sweref(lat, lon)
    end = min(ch["start"] + (ch["len"] or length), D[-1])
    xs = np.append(np.arange(ch["start"], end, STEP_M), end)
    lr = banks(pts, D, ch["widths"], xs)
    if lr is None:
        return []
    at = lambda d: (np.interp(d, D, Nn), np.interp(d, D, En))
    dx, dy = ch["off"]
    out = []
    for d, left, right in zip(xs, *lr):
        n0, e0 = at(d)
        na, ea = at(max(D[0], d - 5))
        nb, eb = at(min(D[-1], d + 5))
        un, ue = nb - na, eb - ea
        L = math.hypot(un, ue) or 1
        nrm_e, nrm_n = -un / L, ue / L            # left normal (looking downstream), east/north
        n0, e0 = n0 + dy, e0 + dx
        w = left + right
        c = (left - right) / 2                    # middle of the wet width, from the line along the normal
        half = w * MID_FRAC / 2
        k = max(3, min(25, int(2 * half / ACROSS_M) + 1))
        t = np.linspace(c - half, c + half, k)
        # bank lines: outward from 10 m inside the mapped edge (not past the middle) to 20 m outside it
        tl = np.arange(max(c, left - 10), left + 20.01, 1.0)
        tr = np.arange(min(c, -right + 10), -right - 20.01, -1.0)
        out.append({"d": float(d), "B": float(w), "lr": (float(left), float(right)), "N": n0 + nrm_n * c, "E": e0 + nrm_e * c,
                    "pN": n0 + nrm_n * t, "pE": e0 + nrm_e * t,
                    "banks": [(np.abs(tt - c), n0 + nrm_n * tt, e0 + nrm_e * tt, edge)
                              for tt, edge in ((tl, left - c), (tr, right + c))]})
    return out


# ---------------------------------------------------------------- slope
def theil_sen(s, z, min_base=20.0):
    """Robust slope dz/ds and its standard error (scatter from the median absolute residual, so a single bad
    level does not widen the range); None when too few points."""
    s, z = np.asarray(s), np.asarray(z)
    if len(s) < MIN_PTS:
        return None
    i, j = np.triu_indices(len(s), 1)
    ds = s[j] - s[i]
    keep = ds >= min_base
    if keep.sum() < 3:
        return None
    m = float(np.median((z[j] - z[i])[keep] / ds[keep]))
    res = z - (np.median(z - m * s) + m * s)
    sxx = float(((s - s.mean()) ** 2).sum())
    sigma = 1.4826 * float(np.median(np.abs(res)))
    se = sigma / math.sqrt(sxx) * math.sqrt(len(s) / max(len(s) - 2, 1)) if sxx > 0 else float("inf")
    return m, se


def bank_slope(u, z, zw):
    """Bank slope (dz/dx) beyond the laser shoreline on one side, and how far the shoreline lies outside the
    mapped edge (m); None when the ground never rises SHORE_DZ above the water or too few points."""
    pts = [(a, b) for a, b in zip(u, z) if b is not None]
    shore = next((a for a, b in pts if b > zw + SHORE_DZ), None)
    if shore is None or not pts or shore == pts[0][0]:
        return None      # never rises, or already above the water where the search starts: no shoreline found
    sel = [(a, b) for a, b in pts if shore - 1 <= a <= shore + BANK_M]
    ts = theil_sen([a for a, _ in sel], [b for _, b in sel], min_base=2.0) if len(sel) >= MIN_PTS else None
    if ts is None:
        return None
    return round(ts[0], 3), shore


def bank_class(deg):
    return None if deg is None else "steep" if deg >= 30 else "moderate" if deg >= 10 else "gentle"


def with_range(m, se, span, floor):
    """(S, S_lo, S_hi) from the fitted dz/ds; a fall within its range becomes 0 .. upper bound."""
    r = max(2 * se, floor / span)
    S = -m
    if S - r <= 0:
        hi = max(S + r, r)
        return hi / 2, 0.0, hi
    return S, S - r, S + r


def classify(z, spread):
    """'water', 'flat' (run of identical levels set by the model) or 'land' per section."""
    q = ["water" if sp <= SPREAD_MAX else "land" for sp in spread]
    k = 0
    while k < len(z):
        j = k
        while j + 1 < len(z) and abs(z[j + 1] - z[k]) < 0.005 and spread[j + 1] < 0.005 and spread[k] < 0.005:
            j += 1
        if j - k + 1 >= FLAT_RUN:
            for i in range(k, j + 1):
                q[i] = "flat"
        k = j + 1
    return q


def slope_profile(s, z, use):
    """Water-surface slope (positive = falling downstream) per cross-section from the water sections in the
    window, with its range; None where the window holds too few of them."""
    s, z, use = np.asarray(s), np.asarray(z), np.asarray(use, bool)
    out = []
    for si in s:
        sel = (np.abs(s - si) <= WIN_M / 2 + 0.01) & use
        ts = theil_sen(s[sel], z[sel]) if sel.sum() >= MIN_PTS else None
        span = float(s[sel].max() - s[sel].min()) if sel.any() else 0.0
        if ts is None or span < WIN_M / 2:
            out.append(None)
            continue
        out.append(with_range(*ts, span, NOISE_M))
    return out


def ols(s, z):
    s, z = np.asarray(s, float), np.asarray(z, float)
    sxx = float(((s - s.mean()) ** 2).sum())
    if len(s) < 3 or sxx <= 0:
        return None
    m = float(((s - s.mean()) * (z - z.mean())).sum() / sxx)
    res = z - z.mean() - m * (s - s.mean())
    return m, math.sqrt(float((res ** 2).sum()) / (len(s) - 2) / sxx)


def reach_slope(s, z, q, sigma_z):
    """Reach slope of one channel (S, lo, hi, length) and how it was found."""
    s, z = np.asarray(s, float), np.asarray(z, float)
    w = np.array([x == "water" for x in q])
    wl = np.array([x in ("water", "flat") for x in q])
    span_w = float(s[w].max() - s[w].min()) if w.any() else 0.0
    if w.sum() >= MIN_PTS and span_w >= WIN_M and w.sum() >= 0.5 * wl.sum():
        ts = theil_sen(s[w], z[w])
        if ts:
            return with_range(*ts, span_w, sigma_z) + (span_w, "water surface")
    if not wl.any() or wl.sum() < 0.3 * len(q):
        return None, None, None, None, "no water surface in the model"
    if np.ptp(z[wl]) < 0.02:
        return None, None, None, None, "flat"
    span = float(s[wl].max() - s[wl].min())
    fit = ols(s[wl], z[wl])
    if fit is None or span < WIN_M:
        return None, None, None, None, "too short"
    return with_range(*fit, span, sigma_z) + (span, "steps between levels set flat in the model")


# ---------------------------------------------------------------- main
def main():
    sys.stdout.reconfigure(encoding="utf-8")
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    refresh = "--refresh" in sys.argv
    offline = "--offline" in sys.argv     # only cached levels, no network (to rerun the analysis)
    geom = json.loads(GEOM_JSON.read_text(encoding="utf-8"))
    edits = json.loads(EDITS_JSON.read_text(encoding="utf-8")) if EDITS_JSON.exists() else {}
    auto = json.loads(AUTO_JSON.read_text(encoding="utf-8")) if AUTO_JSON.exists() else {}
    old = json.loads(OUT_JSON.read_text(encoding="utf-8")) if OUT_JSON.exists() else {}
    out = dict(old) if args else {}
    CACHE.mkdir(parents=True, exist_ok=True)
    cogs = {}
    sids = [s for s in geom if (not args or s in args) and geom[s].get("window")]
    for i, sid in enumerate(sids, 1):
        g = geom[sid]
        chans, chan_src = channels_of(sid, edits, auto)
        if not chans:
            continue
        secs = [section_points(g, c) for c in chans]
        allN = np.concatenate([x["pN"] for sc in secs for x in sc] + [b[1] for sc in secs for x in sc for b in x["banks"]]
                              or [np.empty(0)])
        allE = np.concatenate([x["pE"] for sc in secs for x in sc] + [b[2] for sc in secs for x in sc for b in x["banks"]]
                              or [np.empty(0)])
        if not len(allN):
            continue
        cf = CACHE / f"{sid}.json"
        cache = {} if refresh or not cf.exists() else json.loads(cf.read_text(encoding="utf-8"))
        levels, meta = cache.get("z", {}), cache.get("meta", {})
        key = lambda n, e: f"{round(e)},{round(n)}"
        missing = [(n, e) for n, e in zip(allN, allE) if key(n, e) not in levels]
        if missing and offline:
            # the reach has changed since the levels were fetched: a profile from part of the points would be
            # wrong, so keep the last full one (its banks show as moved on the website) until a run with the login
            print(f"  [{i}/{len(sids)}] {sid}: {len(missing)} levels not cached – kept the previous profile; run without --offline")
            if sid in old:
                out[sid] = old[sid]
            continue
        elif missing:
            lats = [p[0] for p in g["window"] + g.get("next", [])] + [p[0] for p in g.get("fore", [])]
            lons = [p[1] for p in g["window"] + g.get("next", [])] + [p[1] for p in g.get("fore", [])]
            tiles = search_tiles(min(lats) - 0.01, min(lons) - 0.02, max(lats) + 0.01, max(lons) + 0.02)
            if not tiles:
                print(f"  [{i}/{len(sids)}] {sid}: no ground-model tile")
                continue
            mN = np.array([m[0] for m in missing])
            mE = np.array([m[1] for m in missing])
            z = np.full(len(missing), np.nan)
            for t in tiles:
                if t["href"] not in cogs:
                    cogs[t["href"]] = http_cog(t["href"])
                c = cogs[t["href"]]
                x1, y1 = c.x0 + c.w * c.sx, c.y0 - c.h * c.sy
                todo = np.isnan(z) & (mE >= c.x0) & (mE < x1) & (mN <= c.y0) & (mN > y1)
                if todo.any():
                    z[todo] = c.sample(mE[todo], mN[todo])
                    meta.setdefault("tiles", {})[t["id"]] = t["when"][:10]
                    if "survey" not in meta:
                        sv = survey_at(t["origin"], float(np.median(mE[todo])), float(np.median(mN[todo])))
                        if sv:
                            meta["survey"] = sv
            for (n, e), v in zip(missing, z):
                levels[key(n, e)] = None if np.isnan(v) else round(float(v), 3)
            cf.write_text(json.dumps({"z": levels, "meta": meta}, separators=(",", ":")), encoding="utf-8")
        rec = {"channels": [], "channel_source": chan_src, "survey": meta.get("survey"), "tiles": meta.get("tiles", {})}
        sigma_z = float((meta.get("survey") or {}).get("sigma_z_m") or SIGMA_Z_M)
        for sc, chan in zip(secs, chans):
            ds, ss, zs, Bs, sp, bk, lr = [], [], [], [], [], [], []
            path, prev = 0.0, None
            for x in sc:
                v = [levels.get(key(n, e)) for n, e in zip(x["pN"], x["pE"])]
                v = [a for a in v if a is not None]
                if prev is not None:
                    path += math.hypot(x["N"] - prev[0], x["E"] - prev[1])
                prev = (x["N"], x["E"])
                if len(v) < 2:
                    continue
                ds.append(round(x["d"]))
                ss.append(round(path, 1))
                zs.append(round(float(np.median(v)), 3))
                Bs.append(round(x["B"], 1))
                lr.append([round(x["lr"][0], 1), round(x["lr"][1], 1)])
                sp.append(round(float(np.percentile(v, 90) - np.percentile(v, 10)), 3))
                sides = []
                for u, bn, be, edge in x["banks"]:
                    r = bank_slope(u, [levels.get(key(n, e)) for n, e in zip(bn, be)], zs[-1])
                    sides.append(None if r is None else [round(math.degrees(math.atan(max(r[0], 0))), 1), round(r[1] - edge, 1)])
                bk.append(sides)
            q = classify(zs, sp)
            prof = slope_profile(ss, zs, [x == "water" for x in q])
            S, lo, hi, span, basis = reach_slope(ss, zs, q, sigma_z) if ss else (None, None, None, None, "no levels")
            ch = {"d": ds, "s": ss, "z": zs, "B": Bs, "spread": sp, "quality": q,
                  "S": [None if p is None else round(p[0], 6) for p in prof],
                  "S_lo": [None if p is None else round(p[1], 6) for p in prof],
                  "S_hi": [None if p is None else round(p[2], 6) for p in prof],
                  "reach_basis": basis, "flat": basis == "flat",
                  "share": {k: round(q.count(k) / len(q), 2) for k in ("water", "flat", "land")} if q else {},
                  # per section [left, right]: [bank angle in degrees, laser shoreline outside the mapped edge in m]
                  "bank": bk,
                  # where the banks were when this ran: [left, right] m from the river line, and the sideways
                  # shift of the line (east, north) – the website draws the strips there and fades them once
                  # the banks have been moved
                  "lr": lr, "off": [round(float(v), 2) for v in chan["off"]]}
            for side, name in ((0, "left"), (1, "right")):
                a = [b[side][0] for b, qq in zip(bk, q) if b[side] is not None and qq != "land"]
                if len(a) >= 3:
                    med = float(np.median(a))
                    ch.setdefault("bank_reach", {})[name] = {
                        "deg": round(med, 1), "class": bank_class(med), "n": len(a),
                        "steep_share": round(sum(x >= 30 for x in a) / len(a), 2),
                        "shore_offset_m": round(float(np.median([b[side][1] for b in bk if b[side] is not None])), 1)}
            if S is not None:
                ch.update(S_reach=round(S, 6), S_reach_lo=round(lo, 6), S_reach_hi=round(hi, 6),
                          fall_m=round(S * span, 2), length_m=round(span))
            rec["channels"].append(ch)
        out[sid] = rec
        c0 = rec["channels"][0] if rec["channels"] else {}
        msg = (f"S = {c0['S_reach'] * 1000:.2f} ‰ ({c0['S_reach_lo'] * 1000:.2f}–{c0['S_reach_hi'] * 1000:.2f}), "
               f"fall {c0['fall_m']} m over {c0['length_m']} m" if c0.get("S_reach") is not None else "no slope")
        sh = c0.get("share", {})
        print(f"  [{i}/{len(sids)}] {sid}: {msg} – {c0.get('reach_basis')} "
              f"(water {sh.get('water', 0):.0%}, flat {sh.get('flat', 0):.0%}, land {sh.get('land', 0):.0%})")
    OUT_JSON.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {OUT_JSON.name}: {len(out)} plants")


if __name__ == "__main__":
    main()
