"""Hydropower outlet screening with Monte Carlo and "next measurement".

Reads data/sites.csv (+ optional S-HYPE series in data/shype/<id>.csv and the edits saved from the
website in docs/data/edits.json: moved reach and bank positions along the 1 km reach in geometry.json),
runs the funnel steps and writes docs/data/results.json, which the website reads.

Run:  python pipeline/screening.py
"""
from __future__ import annotations

import collections
import csv
import json
import math
import re
import sys
from datetime import date
from pathlib import Path
from statistics import NormalDist

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
CONFIG = json.loads((ROOT / "pipeline" / "config.json").read_text(encoding="utf-8"))
SITES_CSV = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "data" / "sites.csv"
SHYPE_DIR = ROOT / "data" / "shype"
OUT = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "docs" / "data" / "results.json"
GEOM_JSON = ROOT / "docs" / "data" / "geometry.json"
HEADS_CSV = ROOT / "data" / "heads.csv"   # verified heads (id, head_m, source) – used before JRC and SWORD
AUTO_JSON = ROOT / "docs" / "data" / "auto_channels.json"   # channels from OSM water areas (osm_channels.py)
EDITS_JSON = ROOT / "docs" / "data" / "edits.json"   # {site_id: {off: [dx, dy] m, widths: [[d, left, right], ...]}}
WIDTH_STEP_M = 10            # the width profile is sampled every 10 m when taking the median
MIN_MANUAL_WIDTHS = 3        # this many manual widths -> the width counts as measured
NODE_OVERRIDE_M = 50         # a SWORD node this close to a manual width is replaced by it
B_REL_MEASURED = 0.10        # width uncertainty when measured bank to bank on satellite imagery

PARAMS = ["B", "S", "Q", "n", "kh", "kv"]
NEXT_MEASUREMENT = {
    "B": "Echo sounder or ADCP survey of the bed profile (depth/width)",
    "S": "Water-surface slope with GNSS (or the SWOT satellite)",
    "Q": "Release data from the power company",
    "n": "ADCP survey of the velocity field (local velocity)",
    "kh": "Echo sounder/multibeam: is there a 10 × 20 m zone deeper than the mean depth?",
    "kv": "ADCP survey of the velocity field in the deepest channel",
}
STEPS = [
    {"nr": 1, "name": "Selection and data", "description": "All 147 Swedish hydropower plants in JRC. Removed: pumped storage, below 10 MW, river missing from SWORD (< 30 m wide) or no flow data."},
    {"nr": 2, "name": "Downstream impoundment", "description": "SWORD shows a lake/reservoir within 2 km or a dam within 15 km downstream of the outlet: deep but slow, and Manning with terrain slope does not apply."},
    {"nr": 3, "name": "Depth criterion", "description": "Removed if P(h(Q95) ≥ 5 m) < 0.2 – but only where a local bed profile exists. Without depth data the criterion cannot be decided, and the site continues as uncertain."},
    {"nr": 4, "name": "Velocity criterion", "description": "Removed if P(v(Q50) > 1.3 m/s) < 0.2."},
    {"nr": 5, "name": "Classification", "description": "P(suitable) > 0.8 suitable, < 0.2 unsuitable, otherwise uncertain. Without local depth data the class is at best uncertain."},
    {"nr": 6, "name": "Next measurement", "description": "Sensitivity analysis for uncertain sites points out the measurement to make."},
]


# ---------------------------------------------------------------- hydraulics
def manning_q(h, B, S, n):
    """Discharge in a rectangular channel according to Manning."""
    A = B * h
    R = A / (B + 2 * h)
    return (1.0 / n) * A * R ** (2.0 / 3.0) * np.sqrt(S)


def solve_depth(Q, B, S, n, iters=60):
    """Solve h from Manning's equation by bisection (vectorised)."""
    Q, B, S, n = np.broadcast_arrays(*(np.asarray(x, dtype=float) for x in (Q, B, S, n)))
    lo = np.full(Q.shape, 1e-4)
    hi = np.full(Q.shape, 200.0)
    for _ in range(iters):
        mid = 0.5 * (lo + hi)
        too_small = manning_q(mid, B, S, n) < Q
        lo = np.where(too_small, mid, lo)
        hi = np.where(too_small, hi, mid)
    return 0.5 * (lo + hi)


# ---------------------------------------------------------------- flow
def read_series(path: Path) -> np.ndarray | None:
    """Read an S-HYPE/Vattenwebb export: the last number on each dated line is taken as Q."""
    if not path.exists():
        return None
    vals = []
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        nums = re.findall(r"-?\d+(?:[.,]\d+)?", line.split(";")[-1] if ";" in line else line.split(",")[-1])
        if nums and re.match(r"^\s*\d{4}-\d{2}-\d{2}", line):
            vals.append(float(nums[-1].replace(",", ".")))
    return np.array(vals) if vals else None


def duration_curve(site, series):
    """Flow duration curve: (exceedance %, Q). Lognormal approximation if no series is available."""
    ps = list(range(1, 100, 2))
    if series is not None:
        qs = [float(np.percentile(series, 100 - p)) for p in ps]
        return ps, qs, "S-HYPE"
    q50, q95 = site["Q50"], site["Q95"]
    sigma = (math.log(q50) - math.log(q95)) / NormalDist().inv_cdf(0.95)
    qs = [math.exp(math.log(q50) + sigma * NormalDist().inv_cdf(1 - p / 100)) for p in ps]
    return ps, qs, "approximation (lognormal through Q50 and Q95)"


# ---------------------------------------------------------------- sensitivity
def first_order_index(x, y, bins=20):
    """Share of Var(Y) removed if x were known exactly: Var(E[Y|x]) / Var(Y)."""
    vy = y.var()
    if vy == 0:
        return 0.0
    edges = np.quantile(x, np.linspace(0, 1, bins + 1))
    idx = np.clip(np.searchsorted(edges, x, side="right") - 1, 0, bins - 1)
    means = np.array([y[idx == k].mean() for k in range(bins) if np.any(idx == k)])
    counts = np.array([np.sum(idx == k) for k in range(bins) if np.any(idx == k)])
    return float(np.average((means - y.mean()) ** 2, weights=counts) / vy)


# ---------------------------------------------------------------- Monte Carlo
def monte_carlo(site, rng):
    u = dict(CONFIG["uncertainty"])
    if site.get("Q_rel"):
        u["Q_rel"] = site["Q_rel"]
    if site.get("B_rel"):
        u["B_rel"] = site["B_rel"]
    N = CONFIG["n_draws"]
    draws = {
        "n": rng.uniform(*u["n"], N),
        "B": site["B"] * rng.uniform(1 - u["B_rel"], 1 + u["B_rel"], N),
        "S": site["S"] * rng.uniform(1 - u["S_rel"], 1 + u["S_rel"], N),
        "Q": rng.uniform(1 - u["Q_rel"], 1 + u["Q_rel"], N),  # common factor for Q50 and Q95
        # local zone (10 x 20 m) in the deepest channel relative to the cross-section mean
        "kh": rng.uniform(*u["k_depth"], N),
        "kv": rng.uniform(*u["k_velocity"], N),
    }
    h95 = solve_depth(site["Q95"] * draws["Q"], draws["B"], draws["S"], draws["n"]) * draws["kh"]
    h50 = solve_depth(site["Q50"] * draws["Q"], draws["B"], draws["S"], draws["n"])
    v50 = site["Q50"] * draws["Q"] / (draws["B"] * h50) * draws["kv"]

    c = CONFIG["criteria"]
    ok_h = h95 >= c["min_depth_m"]
    ok_v = v50 > c["min_velocity_ms"]
    ok = (ok_h & ok_v).astype(float)

    # Sensitivity of "passes both"; if the outcome has no spread, the velocity criterion is used.
    y = ok if ok.var() > 0 else ok_v.astype(float)
    sens = {p: first_order_index(draws[p], y) for p in PARAMS}
    tot = sum(sens.values())
    n_mid = sum(CONFIG["uncertainty"]["n"]) / 2
    h95_nom = float(solve_depth(site["Q95"], site["B"], site["S"], n_mid))
    h50_nom = float(solve_depth(site["Q50"], site["B"], site["S"], n_mid))
    return {
        "P_depth": float(ok_h.mean()),
        "P_velocity": float(ok_v.mean()),
        "P_suitable": float(ok.mean()),
        "h95_nominal": h95_nom,
        "v50_nominal": site["Q50"] / (site["B"] * h50_nom),
        "h95_p05_p95": [float(np.percentile(h95, 5)), float(np.percentile(h95, 95))],
        "v50_p05_p95": [float(np.percentile(v50, 5)), float(np.percentile(v50, 95))],
        "sensitivity": {p: (sens[p] / tot if tot > 0 else 0.0) for p in PARAMS},
        "sensitivity_raw": sens,
        "sensitivity_target": "both criteria" if ok.var() > 0 else "the velocity criterion",
    }


def classify(p):
    g = CONFIG["class_limits"]
    return "suitable" if p > g["suitable"] else "unsuitable" if p < g["unsuitable"] else "uncertain"


# ---------------------------------------------------------------- main flow
def load_edits():
    """Edits saved from the website: {site_id: {"off": [dx, dy], "widths": [[d, left, right], ...], ...}}."""
    if not EDITS_JSON.exists():
        return {}
    try:
        return json.loads(EDITS_JSON.read_text(encoding="utf-8")) or {}
    except json.JSONDecodeError:
        print("  WARNING: docs/data/edits.json is not valid JSON – ignored")
        return {}


def river_line(g):
    """SWORD centreline around the outlet: upstream part, the 1 km reach and 3 km further down, as
    [lat, lon, width] points with distances D (m) measured from the SWORD outlet (negative upstream),
    and the length of the assessed reach. Same construction as the website."""
    fore = g.get("fore") or [g["window"][0]]
    pts = [p if len(p) > 2 else [p[0], p[1], 0] for p in fore[:-1] + g["window"] + g.get("next", [])]
    i0 = len(fore) - 1
    D = [0.0]
    for a, b in zip(pts, pts[1:]):
        kx = 111320 * math.cos(math.radians(a[0]))
        D.append(D[-1] + math.hypot((b[1] - a[1]) * kx, (b[0] - a[0]) * 111320))
    D = [d - D[i0] for d in D]
    return pts, D, D[i0 + len(g["window"]) - 1]


def point_at(pts, D, d):
    i = next((k for k in range(1, len(D)) if D[k] >= d), len(D) - 1)
    t = min(1.0, max(0.0, (d - D[i - 1]) / ((D[i] - D[i - 1]) or 1)))
    return pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t


def width_profile(g, manual, start=0.0, reach_len=None):
    """(positions, widths) every WIDTH_STEP_M over one channel, or None."""
    pts, D, length = river_line(g)
    ctrl = {round(d): (p[2] / 2, p[2] / 2) for d, p in zip(D, pts)
            if p[2] and p[2] > 0 and all(abs(d - m[0]) >= NODE_OVERRIDE_M for m in manual)}
    for d, left, right in manual:
        ctrl[round(d)] = (left, right)
    if not ctrl:
        return None
    ks = sorted(ctrl)
    end = min(start + (reach_len or length), D[-1])
    xs = np.append(np.arange(start, end, WIDTH_STEP_M), end)
    return xs, np.interp(xs, ks, [ctrl[k][0] for k in ks]) + np.interp(xs, ks, [ctrl[k][1] for k in ks])


def combined_width_median(g, chans, ch_w):
    """Channels side by side at the same water level: at each cross-section the widths of the channels present
    there are added (land between excluded); channels one after the other are not. Median over the covered reach."""
    acc = {}
    for c, w in zip(chans, ch_w):
        prof = width_profile(g, w, float(c.get("start") or 0), c.get("len"))
        if prof is None:
            continue
        for x, b in zip(*prof):
            k = round(x / WIDTH_STEP_M)
            acc[k] = acc.get(k, 0.0) + float(b)
    return float(np.median(list(acc.values()))) if acc else None


def width_profile_median(g, manual, start=0.0, reach_len=None):
    """Median width over the assessed reach [start, start + reach length] along the SWORD centreline.
    Each bank (left/right half width) is linear through the SWORD nodes (half the width each side) and the
    banks set on the website; a SWORD node within NODE_OVERRIDE_M of a set bank is dropped. Sampled every
    WIDTH_STEP_M (same rule as the website)."""
    pts, D, length = river_line(g)
    ctrl = {round(d): (p[2] / 2, p[2] / 2) for d, p in zip(D, pts)
            if p[2] and p[2] > 0 and all(abs(d - m[0]) >= NODE_OVERRIDE_M for m in manual)}
    for d, left, right in manual:
        ctrl[round(d)] = (left, right)
    if not ctrl:
        return None
    ks = sorted(ctrl)
    end = min(start + (reach_len or length), D[-1])
    xs = np.append(np.arange(start, end, WIDTH_STEP_M), end)
    left = np.interp(xs, ks, [ctrl[k][0] for k in ks])
    right = np.interp(xs, ks, [ctrl[k][1] for k in ks])
    return float(np.median(left + right))


# ---------------------------------------------------------------- tailrace depth (second, independent estimate)
TAILRACE = {
    "efficiency": 0.90,          # turbine + generator
    "v_design": (1.0, 2.0),      # m/s, typical design velocity in an excavated tailrace
    "head_rel_known": 0.05,      # published head (data/heads.csv)
    "head_rel_jrc": 0.15,        # JRC dam height used as head
    "head_rel_sword": 0.30,      # SWORD water-surface drop (often too low: misses part of the drop)
    "min_head_m": 3.0,
    "max_q_over_q50": 2.5,       # plants are built for ~1.5-2x mean flow: a larger Q_design means the head is too low
}


def _load_heads():
    import csv
    if not HEADS_CSV.exists():
        return {}
    with open(HEADS_CSV, encoding="utf-8") as f:
        return {r["id"]: (float(r["head_m"]), r["source"]) for r in csv.DictReader(f) if r.get("head_m")}


KNOWN_HEADS = _load_heads()


def tailrace_estimate(site, rng, n=5000):
    """The tailrace is built for the turbine flow: Q_design = P / (rho g H eta). With the width B of the
    channel below the plant and a design velocity of 1–2 m/s its depth is about Q_design / (B v).
    Returns the estimate and P(h >= min depth), or None without a usable head."""
    try:
        dam = float(site.get("dam_height_m") or "nan")
    except ValueError:
        dam = float("nan")
    try:
        hs = float(site.get("head_sword_m") or "nan")
    except ValueError:
        hs = float("nan")
    known = KNOWN_HEADS.get(site["id"])
    if known:
        H, rel, src = known[0], TAILRACE["head_rel_known"], known[1]
    elif dam == dam and dam >= TAILRACE["min_head_m"]:
        H, rel, src = dam, TAILRACE["head_rel_jrc"], "JRC dam height"
    elif hs == hs and hs >= TAILRACE["min_head_m"]:
        H, rel, src = hs, TAILRACE["head_rel_sword"], "SWORD water-surface drop"
    else:
        return None
    if not site.get("B") or not site.get("capacity_mw"):
        return None
    P = site["capacity_mw"] * 1e6
    qd = P / (1000 * 9.81 * H * TAILRACE["efficiency"])
    q_cap = TAILRACE["max_q_over_q50"] * site["Q50"] if site.get("Q50") else None
    capped = bool(q_cap and qd > q_cap)
    b_rel = site.get("B_rel") or CONFIG["uncertainty"]["B_rel"]
    Hs = H * rng.uniform(1 - rel, 1 + rel, n)
    Bs = site["B"] * rng.uniform(1 - b_rel, 1 + b_rel, n)
    vs = rng.uniform(*TAILRACE["v_design"], n)
    qs = P / (1000 * 9.81 * Hs * TAILRACE["efficiency"])
    if q_cap:
        qs = np.minimum(qs, q_cap)
        qd = min(qd, q_cap)
    h = qs / (Bs * vs)
    v_mid = sum(TAILRACE["v_design"]) / 2
    return {
        "head_m": round(H, 1), "head_source": src,
        "Q_design": round(qd, 0),
        "Q_capped": capped,
        "h_nominal": round(qd / (site["B"] * v_mid), 2),
        "h_p05_p95": [round(float(np.percentile(h, 5)), 2), round(float(np.percentile(h, 95)), 2)],
        "P_depth": round(float(np.mean(h >= CONFIG["criteria"]["min_depth_m"])), 3),
    }


def load_sites():
    with SITES_CSV.open(encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    for r in rows:
        for key in ("lat", "lon", "capacity_mw", "Q50", "Q95", "B", "S", "Q_rel"):
            v = (r.get(key) or "").strip()
            r[key] = float(v) if v else None
        r["impounded_downstream"] = r["impounded_downstream"].strip() == "1"
        r["depth_data"] = (r.get("depth_data") or "").strip()
    return rows


def main():
    rng = np.random.default_rng(CONFIG["seed"])
    out_sites = []
    s1 = CONFIG["step1"]
    cut = CONFIG["cutoff_per_criterion"]

    geometry = json.loads(GEOM_JSON.read_text(encoding="utf-8")) if GEOM_JSON.exists() else {}
    edits = load_edits()
    auto = json.loads(AUTO_JSON.read_text(encoding="utf-8")) if AUTO_JSON.exists() else {}
    print(f"  website edits for {len(edits)} sites, automatic OSM channels for {len(auto)}")

    for site in load_sites():
        # edits from the website: the reach moved onto the river and banks set along it
        site["B_sword"] = site["B"]
        is_auto = not edits.get(site["id"]) and site["id"] in auto
        e = edits.get(site["id"]) or auto.get(site["id"]) or {}
        # one channel in the flat form, or several as "channels" (e.g. tailrace and old riverbed)
        chans = e.get("channels") or [e]
        ch_w = [sorted((float(d), float(l), float(r)) for d, l, r in c.get("widths", []) if l + r > 0) for c in chans]
        mw = [w for ws in ch_w for w in ws]
        c0 = chans[0]
        off = c0.get("off") or [0, 0]
        start = float(c0.get("start") or 0)
        moved = (math.hypot(*off) >= 1 or abs(start) >= 1 or len(chans) > 1) and not is_auto
        g = geometry.get(site["id"])
        site["manual_widths"] = [[round(d), round(l, 1), round(r, 1)] for d, l, r in ch_w[0]]
        site["B_source"] = "SWORD (median over 1 km)"
        if (moved or (is_auto and abs(start) >= 1)) and g and g.get("window"):
            pts, D, _ = river_line(g)
            lat0, lon0 = point_at(pts, D, start)
            site["lat"] = round(lat0 + off[1] / 111320, 5)
            site["lon"] = round(lon0 + off[0] / (111320 * math.cos(math.radians(lat0))), 5)
            site["outlet_source"] = (f"release point {'from the OpenStreetMap water areas' if is_auto else 'set on the website'}, {start:.0f} m along the river from the SWORD outlet"
                                     + (f" and shifted {math.hypot(*off):.0f} m" if math.hypot(*off) >= 1 else ""))
        site["edited_by"] = e.get("by", "")
        site["edited_at"] = e.get("at", "")
        outlet_checked = site.get("outlet_source") == "manual" or moved
        site["channels"] = []
        if (mw or abs(start) >= 1 or len(chans) > 1 or c0.get("len")) and g and g.get("window"):
            widths = [width_profile_median(g, w, float(c.get("start") or 0), c.get("len")) for c, w in zip(chans, ch_w)]
            shares = [c.get("share") for c in chans]
            if any(sh is not None for sh in shares):
                # channels without a share split what the others leave
                rest = max(0.0, 100 - sum(sh for sh in shares if sh is not None))
                n_missing = sum(sh is None for sh in shares)
                shares = [sh if sh is not None else round(rest / n_missing, 1) for sh in shares]
            site["channels"] = [{"B": round(b, 1), "share": sh} for b, sh in zip(widths, shares)]
            if len(chans) > 1 and all(sh is None for sh in shares):
                # parallel channels at the same water level and slope behave like one channel of the summed
                # width (wide-channel Manning: same depth in each) – the land between is excluded
                site["B"] = round(combined_width_median(g, chans, ch_w), 1)
                site["B_source"] = (f"{len(chans)} channels set on the website ({', '.join(f'{b:.0f}' for b in widths)} m); "
                                    "widths of channels side by side added per cross-section, land between excluded")
            elif len(chans) > 1:
                site["B"] = round(widths[0], 1)   # replaced by the best channel below
                site["B_source"] = f"{len(chans)} channels set on the website, each with its share of the flow"
            else:
                site["B"] = round(widths[0], 1)
                site["B_source"] = (f"SWORD + {len(mw)} bank position{'s' if len(mw) != 1 else ''} set on the website (median over the reach)"
                                    if mw else "SWORD along the reach from the release point set on the website")
        if is_auto and site["B_source"] != "SWORD (median over 1 km)":
            site["B_source"] = (site["B_source"].replace("set on the website", "found automatically in OpenStreetMap")
                                + f" – {auto[site['id']].get('auto', '')}; not checked by hand")
        # suggested 10 x 20 m zones: the narrowest cross-section of each channel (usually deepest and fastest),
        # ends excluded (strips split or merge there), at least 12 m wide so the 10 m zone fits
        site["zones"] = []
        if g and g.get("window"):
            for ci, (c, w) in enumerate(zip(chans, ch_w)):
                prof = width_profile(g, w, float(c.get("start") or 0), c.get("len"))
                if prof is None:
                    continue
                xs, ws = prof
                cand = [(b, x) for x, b in list(zip(xs, ws))[1:-1] if b >= 12]
                if cand:
                    b, x = min(cand)
                    site["zones"].append({"channel": ci + 1, "d": round(float(x)), "width": round(float(b), 1)})
        series = read_series(SHYPE_DIR / f"{site['id']}.csv")
        if series is not None:
            site["Q50"] = float(np.percentile(series, 50))
            site["Q95"] = float(np.percentile(series, 5))
            site["flow_source"] = "S-HYPE"
        # wider width uncertainty where SWORD is unreliable or the outlet is not verified
        geo_flags = int(site.get("sword_unreliable") == "1") + int(site.get("outlet_source", "").startswith("nearest"))
        site["B_rel"] = CONFIG["uncertainty"]["B_rel"] + 0.15 * geo_flags if not outlet_checked else None
        width_measured = all(len(w) >= MIN_MANUAL_WIDTHS for w in ch_w) and not is_auto
        if width_measured:
            site["B_rel"] = B_REL_MEASURED
        has_data = all(site[k] for k in ("Q50", "B", "S")) and site["Q95"] is not None
        if has_data:
            site["Q95"] = max(site["Q95"], 0.01)
            ps, qs, dc_src = duration_curve(site, series)
            per_channel = [c for c in site["channels"] if c["share"] is not None and c["share"] > 0]
            if len(site["channels"]) > 1 and per_channel:
                # each channel with its own share of the flow; the site counts as its best channel
                best = None
                for i, c in enumerate(site["channels"]):
                    if not c["share"]:
                        continue
                    f = c["share"] / 100
                    sub = {**site, "B": c["B"], "Q50": site["Q50"] * f, "Q95": max(site["Q95"] * f, 0.01)}
                    m = monte_carlo(sub, np.random.default_rng(CONFIG["seed"] + i))
                    c["P_suitable"] = round(m["P_suitable"], 3)
                    c["P_velocity"] = round(m["P_velocity"], 3)
                    if best is None or m["P_suitable"] > best[1]["P_suitable"]:
                        best = (i, m)
                mc = best[1]
                site["B"] = site["channels"][best[0]]["B"]
                site["B_source"] += f" (best: channel {best[0] + 1})"
            else:
                mc = monte_carlo(site, rng)
        else:
            ps, qs, dc_src, mc = [], [], "", None

        if site["type"] not in s1["allowed_types"] or site["capacity_mw"] < s1["min_capacity_mw"]:
            step, k, reason = 1, "not_assessed", f"Type {site['type']}, {site['capacity_mw']:.0f} MW outside the selection"
        elif site.get("sword_status", "ok") != "ok":
            step, k, reason = 1, "not_assessed", f"No geometry: {site['sword_status']}"
        elif not has_data:
            step, k, reason = 1, "not_assessed", "No flow data (no usable SMHI station)"
        elif site["impounded_downstream"]:
            step, k, reason = 2, "unsuitable", "Reservoir directly downstream (impoundment)"
        elif site["depth_data"] and mc["P_depth"] < cut:
            step, k, reason = 3, "unsuitable", f"P(depth) = {mc['P_depth']:.2f}"
        elif mc["P_velocity"] < cut:
            step, k, reason = 4, "unsuitable", f"P(velocity) = {mc['P_velocity']:.2f}"
        elif not site["depth_data"]:
            # Without local depth data the depth criterion cannot be decided: classed as uncertain.
            step, k = None, "uncertain"
            reason = (f"P(velocity) = {mc['P_velocity']:.2f}; no local depth data "
                      f"(Manning gives a mean depth of {mc['h95_nominal']:.1f} m at Q95 across the full width)")
        else:
            step, k = None, classify(mc["P_suitable"])
            reason = f"P(suitable) = {mc['P_suitable']:.2f}"

        nxt = None
        if mc is None:
            pass
        elif k == "uncertain" and not site["depth_data"]:
            nxt = {"parameter": "kh", "measurement": NEXT_MEASUREMENT["kh"],
                   "why": "The depth criterion cannot be assessed without a bed profile."}
        elif k == "uncertain":
            dom = max(mc["sensitivity"], key=mc["sensitivity"].get)
            nxt = {"parameter": dom, "measurement": NEXT_MEASUREMENT[dom],
                   "why": "Largest share of the uncertainty in the sensitivity analysis."}
        if nxt and mc:
            ranked_par = sorted((p for p in PARAMS if p != nxt["parameter"]), key=lambda p: -mc["sensitivity"][p])
            if mc["sensitivity"][ranked_par[0]] > 0:
                nxt["then"] = {"parameter": ranked_par[0], "measurement": NEXT_MEASUREMENT[ranked_par[0]]}

        # second depth estimate from the turbine flow and "promising to measure" score
        tr = tailrace_estimate(site, np.random.default_rng(CONFIG["seed"] + 7)) if mc else None
        promise = round(tr["P_depth"] * mc["P_velocity"], 3) if (tr and mc and k == "uncertain") else None

        warnings = []
        if site.get("outlet_source", "").startswith("nearest"):
            warnings.append("SWORD has no dam for this plant – the outlet is just the SWORD point nearest the JRC coordinate. Check on the satellite image and drag the reach into place on the website.")
        if site.get("sword_unreliable") == "1" and not (width_measured and outlet_checked):
            warnings.append("SWORD marks this reach as unreliable (type 5/6) – centreline and width can be off by 100 m or more.")
        flag = site.get("reservoir_flag", "")
        if flag and not moved:
            warnings.append("The SWORD outlet was " + flag + ". Check on the satellite image that the reach starts below the dam."
                            if flag.startswith("moved") else
                            "The reach looks like the reservoir above the dam (" + flag.split("(", 1)[-1].rstrip(")") +
                            "). Slide the release point past the dam on the website.")
        if int(float(site.get("n_channels") or 1)) > 1 and len(chans) < 2:
            warnings.append(f"SWORD shows {int(float(site['n_channels']))} channels in this reach – islands or land may be counted as river. "
                            "Split it into channels on the website so the land between is excluded.")
        if site.get("sword_type") == "3":
            warnings.append("SWORD classes this reach as a lake on the river – deep but probably slow.")
        if site["S"] and site["S"] >= 0.01:
            warnings.append("Very steep reach in SWORD – the outlet may be in a tunnel/canal while SWORD follows a dried-up natural channel.")
        if site["Q95"] is not None and site["Q50"] and site["Q95"] < 0.05 * site["Q50"]:
            warnings.append("Q95 close to zero – the station may measure spill in the natural channel, not the release.")
        if site.get("flow_level", "").startswith("regional"):
            warnings.append("Flow estimated from a station in another river system (specific runoff).")

        out_sites.append({
            "warnings": warnings,
            **{key: site[key] for key in ("id", "name", "river", "lat", "lon", "capacity_mw", "type",
                                           "impounded_downstream", "Q50", "Q95", "B", "S", "comment",
                                           "jrc_id", "relevance", "relevance_reason", "depth_data")},
            "depth_basis": "local bed profile" if site["depth_data"] else "missing (Manning only)",
            **{key: site.get(key, "") for key in ("flow_source", "flow_level", "S_source", "wse_range_swot_m",
                                                   "lake_within_m", "dam_within_m", "facc_km2", "n_channels",
                                                   "jrc_lat", "jrc_lon", "sword_status", "outlet_source",
                                                   "sword_unreliable", "sword_type", "reservoir_flag")},
            "B_rel": site.get("B_rel"),
            "B_sword": site["B_sword"],
            "B_source": site["B_source"],
            "manual_widths": site["manual_widths"],
            "channels": site["channels"],
            "edited_by": site["edited_by"],
            "auto_channels": is_auto,
            "zones": site["zones"],
            "edited_at": site["edited_at"],
            "removed_at_step": step,
            "class": k,
            "reason": reason,
            "next_measurement": nxt,
            "mc": mc,
            "duration": {"exceedance_pct": ps, "Q": qs, "source": dc_src},
            "tailrace": tr,
            "promise": promise,
        })

    # "Promising to measure": uncertain sites ordered by P(tailrace depth >= 5 m) x P(velocity)
    promising = sorted((s for s in out_sites if s["promise"] is not None and s["promise"] >= 0.3),
                       key=lambda s: (-s["promise"], len(s["warnings"])))
    for i, s in enumerate(promising, 1):
        s["promise_rank"] = i

    # Ranking "where do we go first?": remaining suitable and uncertain sites
    rank_order = {"suitable": 0, "uncertain": 1}
    ranked = sorted((s for s in out_sites if s["class"] in rank_order),
                    key=lambda s: (rank_order[s["class"]], len(s["warnings"]), -round(s["mc"]["P_suitable"], 2),
                                   s["mc"]["P_velocity"] < 0.5, -s["mc"]["h95_nominal"]))
    for i, s in enumerate(ranked, 1):
        s["rank"] = i

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({
        "generated": date.today().isoformat(),
        "config": CONFIG,
        "steps": STEPS,
        "next_measurement_map": NEXT_MEASUREMENT,
        "tailrace_assumptions": TAILRACE,
        "sites": out_sites,
    }, ensure_ascii=False, indent=1), encoding="utf-8")

    print(f"{len(out_sites)} sites -> {OUT.relative_to(ROOT)}")
    for s in ranked:
        print(f"  {s['rank']:>2}. {s['name']:<24} {s['class']:<10} {s['reason']}")
    print("Promising to measure:")
    for s in promising:
        t = s["tailrace"]
        print(f"  {s['promise_rank']:>2}. {s['name']:<24} promise {s['promise']:.2f}  h_tail {t['h_nominal']:.1f} m "
              f"({t['h_p05_p95'][0]:.1f}-{t['h_p05_p95'][1]:.1f})  Qd {t['Q_design']:.0f}  H {t['head_m']} ({t['head_source']})  B {s['B']}")
    print(collections.Counter((s["removed_at_step"], s["class"]) for s in out_sites))


if __name__ == "__main__":
    main()
