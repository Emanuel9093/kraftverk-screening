"""Hydropower outlet screening with Monte Carlo and "next measurement".

Reads data/sites.csv (+ optional S-HYPE series in data/shype/<id>.csv and the edits saved from the
website in docs/data/edits.json: moved reach and bank positions along the 1 km reach in geometry.json, and the
water-surface profile from Lantmäteriet's ground model in docs/data/dem_profiles.json, see fetch_dem.py),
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
NARROW_JSON = ROOT / "data" / "narrow_sites.json"   # OSM line, width and flow for rivers too narrow for SWORD
FLOW15_JSON = ROOT / "data" / "flow_15min.json"   # Q50/Q95 from SMHI 15-minute values (smhi_15min.py)
SGU_JSON = ROOT / "docs" / "data" / "sgu_summary.json"        # deposits beside the river (fetch_sgu.py)
AUTO_JSON = ROOT / "docs" / "data" / "auto_channels.json"   # channels from OSM water areas (osm_channels.py)
EDITS_JSON = ROOT / "docs" / "data" / "edits.json"   # {site_id: {off: [dx, dy] m, widths: [[d, left, right], ...]}}
WIDTH_STEP_M = 10            # the width profile is sampled every 10 m when taking the median
MIN_MANUAL_WIDTHS = 3        # this many manual widths -> the width counts as measured
NODE_OVERRIDE_M = 50         # a SWORD node this close to a manual width is replaced by it
B_REL_MEASURED = 0.10        # width uncertainty when measured bank to bank on satellite imagery
DEM_JSON = ROOT / "docs" / "data" / "dem_profiles.json"   # water-surface levels and slope per cross-section (fetch_dem.py)
S_MIN, S_MAX = 1e-5, 0.02    # slope limits for Manning (same as build_sites.py)
S_REL_DEM_MIN = 0.2          # the ground model holds the water surface at one unknown flow: at least +/- 20 %

PARAMS = ["B", "S", "Q", "n", "kh", "kv"]
PROMISING_P = 0.5            # step 5: best-case P(suitable) from here on is "promising" (still uncertain)
VELOCITY_BORDERLINE = 0.6    # step 6: below this P(velocity) the velocity is what to measure first
NEXT_MEASUREMENT = {
    "head": "Ask the plant owner for head and design flow (desk task), so a tailrace depth can be estimated",
    "B": "Width bank to bank (satellite image or survey): the tailrace depth scales as 1/B",
    "S": "Water-surface slope with GNSS (or the SWOT satellite)",
    "Q": "Release data from the power company",
    "n": "ADCP survey of the velocity field (local velocity)",
    "kh": "Echo sounder/multibeam: is there a 10 × 20 m zone deeper than the mean depth?",
    "kv": "ADCP survey of the velocity field in the deepest channel",
}
STEPS = [
    {"nr": 1, "name": "Selection and data", "description": "All 147 Swedish hydropower plants in JRC. Removed: pumped storage, or no flow data. Rivers too narrow for SWORD (< 30 m) are kept with a line from OpenStreetMap, to be drawn by hand on the satellite image. No capacity limit: the criteria depend on flow, and a low-head plant can be small in MW but large in flow."},
    {"nr": 2, "name": "Downstream impoundment", "description": "The next lake or dam downstream backs the water up over the 1 km zone: deep but slow, and Manning with terrain slope does not apply. It counts if it lies within the backwater length ≈ 10 m / slope (at least 1.5 km, at most 15 km), measured from the release point."},
    {"nr": 3, "name": "Depth criterion", "description": "Removed if P(depth ≥ 5 m) < 0.2. A local bed profile decides where one exists; otherwise the more favourable of two estimates: Manning (mean depth over the width at Q95) and the tailrace depth from the turbine flow (Q_design / (B·v)). Without a head there is no tailrace estimate, and Manning alone does not remove the plant (needs head data)."},
    {"nr": 4, "name": "Velocity criterion", "description": "Removed if P(v(Q50) > 1.3 m/s) < 0.2."},
    {"nr": 5, "name": "Classification", "description": "P(suitable) > 0.8 suitable, < 0.2 unsuitable, otherwise uncertain. Without a bed profile P(suitable) uses the same best-case depth as step 3 (so it can remove a plant that fails jointly) and the class is at best uncertain; uncertain plants are split into promising (≥ 0.5), open, and needs head data."},
    {"nr": 6, "name": "Next measurement", "description": "For each uncertain plant: head and design flow first where there is no tailrace estimate; a velocity measurement where velocity is borderline (P < 0.6); an echo sounder where depth is promising; a width check where it is only open. The sensitivity analysis gives the follow-up."},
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


SMHI_DIR = ROOT / "data" / "smhi"
SCALE_MIN = 1.2      # a station scaled up more than this: the rest of the catchment adds its own flow


def scaled_station_flow(site):
    """Q50/Q95 for a plant whose flow is an SMHI station scaled up by area (k > SCALE_MIN). Scaling every day by
    k also scales the days a regulated station stands still (zero release), so Q95 can come out as 0 although the
    rest of the catchment keeps running. Here the station's own flow is kept and the remaining (k - 1) share is
    the station's 30-day running mean: the season stays, single stop days do not spread over the whole catchment.
    Same period as build_sites.py. None when the flow is not a scaled station or the series is not cached."""
    m = re.search(r"SMHI (.+?) \((\d+)\) × ([\d.]+)$", site.get("flow_source", ""))
    if not m or float(m.group(3)) <= SCALE_MIN:
        return None
    f = SMHI_DIR / f"{m.group(2)}.csv"
    if not f.exists():
        return None
    y0, y1 = (int(y) for y in re.findall(r"\d{4}", CONFIG.get("flow_period", "1995–2024"))[:2])
    q = []
    for line in f.read_text(encoding="utf-8-sig").splitlines():
        p = line.split(";")
        if len(p) > 1 and re.match(r"\d{4}-\d\d-\d\d$", p[0]) and y0 <= int(p[0][:4]) <= y1:
            try:
                q.append(float(p[1]))
            except ValueError:
                pass
    if len(q) < 365 * 5:
        return None
    q, k = np.array(q), float(m.group(3))
    run = np.convolve(q, np.ones(30) / 30, mode="same")
    qt = q + (k - 1) * run
    stop = float((q <= 0.05 * np.median(q)).mean())
    return {"Q50": float(np.percentile(qt, 50)), "Q95": float(np.percentile(qt, 5)),
            "source": (f"SMHI {m.group(1)} ({m.group(2)}) + {k - 1:.2f} × its 30-day mean for the rest of the catchment"
                       + (f" (the station stands still {stop:.0%} of the days)" if stop >= 0.01 else ""))}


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
        "n": rng.uniform(*(site.get("n_range") or u["n"]), N),
        "B": site["B"] * rng.uniform(1 - u["B_rel"], 1 + u["B_rel"], N),
        "S": (rng.uniform(*site["S_range"], N) if site.get("S_range")
              else site["S"] * rng.uniform(1 - u["S_rel"], 1 + u["S_rel"], N)),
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
    margin = np.minimum(h95 / c["min_depth_m"], v50 / c["min_velocity_ms"])   # distance to passing both
    if ok.var() > 0:
        y, target = ok, "both criteria"
    elif ok_v.var() > 0:
        y, target = ok_v.astype(float), "the velocity criterion"
    else:
        y, target = margin, "the margin to the criteria"   # every draw gives the same pass/fail
    sens = {p: first_order_index(draws[p], y) for p in PARAMS}
    tot = sum(sens.values())
    n_mid = sum(site.get("n_range") or CONFIG["uncertainty"]["n"]) / 2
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
        "sensitivity_target": target,
    }


def impoundment(site, shift_m=0.0):
    """Does the next lake/dam downstream back the water up over the assessed 1 km zone?
    A lake or dam at distance d (from the outlet, moved by shift_m if the release point was moved down the
    river) impounds it if d is within the backwater length ~ pool_head / S (a flat river is backed up far,
    a steep one hardly at all), kept between always_m (the 1 km zone plus margin) and max_m.
    Returns (impounded, text)."""
    c = CONFIG["impoundment"]
    cands = []
    for key, what in (("lake_within_m", "lake/reservoir"), ("dam_within_m", "dam")):
        try:
            cands.append((float(site.get(key) or "nan") - shift_m, what))
        except ValueError:
            pass
    cands = [(d, w) for d, w in cands if d == d]
    if not cands:
        return False, ""
    d, what = min(cands)
    S = max(site["S"] or 1e-5, 1e-5)
    reach = min(max(c["pool_head_m"] / S, c["always_m"]), c["max_m"])
    txt = f"{what} {max(d, 0):.0f} m downstream, backwater reaches about {reach:.0f} m (slope {S:.5f})"
    return d <= reach, txt


TIER_TEXT = {
    "promising": "Promising: the best estimate says it can be deep and fast enough",
    "open": "Open: possible but not likely on the open-data estimates",
    "needs_data": "Needs head data: no tailrace depth estimate",
    "draw_outlet": "Narrow river (not in SWORD): draw the outlet and banks on the satellite image",
}


def choose_next(mc, tier):
    """Step 6: what to measure next for an uncertain plant, from what is actually uncertain for it."""
    sens = mc["sensitivity"]
    pv = mc["P_velocity"]

    def dominant(exclude=()):
        ranked = sorted((p for p in PARAMS if p not in exclude), key=lambda p: -sens[p])
        return ranked[0] if ranked and sens[ranked[0]] > 0 else None

    if pv < VELOCITY_BORDERLINE:
        par = dominant(exclude=("kh",)) or "kv"
        why = f"Velocity is the borderline criterion (P = {pv:.2f}); {par} carries the largest share of its uncertainty."
    elif tier == "needs_data":
        par, why = "head", "No head, so no tailrace depth estimate: the cheapest step is to get head and design flow."
    elif tier == "promising":
        par, why = "kh", "Depth looks possible and velocity is secure: only a bed profile can show a 5 m deep zone."
    else:
        par, why = "B", "Depth is possible but not likely; confirm width (it scales the tailrace depth as 1/B) before surveying."
    nxt = {"parameter": par, "measurement": NEXT_MEASUREMENT[par], "why": why}
    then = "head" if (tier == "needs_data" and par != "head") else (dominant(exclude=(par,)) if par != "head" else dominant())
    if then:
        nxt["then"] = {"parameter": then, "measurement": NEXT_MEASUREMENT[then]}
    return nxt


def p_width_ok(B, b_rel, max_width):
    """P(width <= max_width) when the width is uniform in B * (1 +/- b_rel), the same spread as the Monte Carlo."""
    lo, hi = B * (1 - b_rel), B * (1 + b_rel)
    if hi <= lo:
        return 1.0 if B <= max_width else 0.0
    return float(min(1.0, max(0.0, (max_width - lo) / (hi - lo))))


def bed_from_deposits(summary):
    """From the SGU deposits beside the river: Manning n range, stability factor and a label.
    A group (coarse = bedrock/till/gravel, sand, fine = silt/clay) that makes up at least bed.dominant_share of
    the land points sets n; otherwise the default range is kept. The stability factor only drops for sand/silt
    banks: 1 - bed_penalty x (share of sand and silt/clay) - a bed that can scour and fill in will not hold a
    5 m deep, 1.3 m/s zone for long. No soil-map data or fill only: no change."""
    groups = (summary or {}).get("groups") or {}
    cfg = CONFIG["bed"]
    n_range, label = None, None
    for g, share in groups.items():
        if g in cfg["n_by_deposit"] and share >= cfg["dominant_share"]:
            n_range, label = cfg["n_by_deposit"][g], g
    soft_share = groups.get("sand", 0) + groups.get("fine", 0)
    factor = 1 - CONFIG["soft"]["bed_penalty"] * soft_share
    return n_range, round(factor, 3), label


def classify(p):
    g = CONFIG["class_limits"]
    return "suitable" if p > g["suitable"] else "unsuitable" if p < g["unsuitable"] else "uncertain"


# ---------------------------------------------------------------- main flow
FLOW15 = json.loads(FLOW15_JSON.read_text(encoding="utf-8")) if FLOW15_JSON.exists() else {}
NARROW = json.loads(NARROW_JSON.read_text(encoding="utf-8")) if NARROW_JSON.exists() else {}
NARROW_S_RANGE = [0.0005, 0.01]   # slope unknown without SWORD: a wide range for a small river below a plant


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


def slope_range(S, lo, hi):
    """Slope for Manning and the range drawn in the Monte Carlo: the fitted range, at least +/- S_REL_DEM_MIN,
    within S_MIN..S_MAX (a water surface that looks level or rising is a slope below what the model resolves)."""
    S = min(max(S, S_MIN), S_MAX)
    lo = min(max(lo, S_MIN), S * (1 - S_REL_DEM_MIN))
    hi = min(max(hi, S * (1 + S_REL_DEM_MIN)), S_MAX)
    return S, [lo, hi]


def section_profile(dem_ch, q_frac, site, n_mid):
    """Manning per cross-section with its own width and water-surface slope: nominal depth at Q95 and velocity
    at Q50 for the flow share q_frac of this channel. Sections without a local slope use the reach slope."""
    out = []
    for k, (d, B) in enumerate(zip(dem_ch["d"], dem_ch["B"])):
        if B <= 0:
            continue
        local = dem_ch["S"][k] is not None
        S0, lo, hi = ((dem_ch["S"][k], dem_ch["S_lo"][k], dem_ch["S_hi"][k]) if local
                      else (dem_ch["S_reach"], dem_ch["S_reach_lo"], dem_ch["S_reach_hi"]))
        S, rng_ = slope_range(S0, lo, hi)
        h95 = float(solve_depth(max(site["Q95"] * q_frac, 0.01), B, S, n_mid))
        h50 = float(solve_depth(site["Q50"] * q_frac, B, S, n_mid))
        h50_lo = float(solve_depth(site["Q50"] * q_frac, B, rng_[0], n_mid))
        bank = (dem_ch.get("bank") or [None] * len(dem_ch["d"]))[k]
        out.append({"bank": [None if b is None else b[0] for b in bank] if bank else None,
                    "v50_lo": round(site["Q50"] * q_frac / (B * h50_lo), 2), "d": d, "B": B, "z": dem_ch["z"][k], "S": round(S, 6), "S_range": [round(x, 6) for x in rng_],
                    "S_local": local, "h95": round(h95, 2), "v50": round(site["Q50"] * q_frac / (B * h50), 2)})
    return out


def bank_indicator(dp):
    """Bank slopes of the main channel from the ground model, as a hint for where to sound first. Not used in the
    classification: steep banks often, but not always, go with deep water (a blasted tailrace has vertical walls
    over a shallow bed), and extending a bank 50 m out to the middle overstates the depth of a wide river."""
    br = (((dp or {}).get("channels") or [{}])[0]).get("bank_reach") or {}
    if not br:
        return None
    sides = ", ".join(f"{k} {v['deg']:.0f}° ({v['class']})" for k, v in br.items())
    steep = sum(v["class"] == "steep" for v in br.values())
    gentle = sum(v["class"] == "gentle" for v in br.values())
    hint = ("steep banks often go with deep water near them – a good place to sound first" if steep == len(br)
            else "low, gentle banks often go with a shallow bed" if gentle == len(br)
            else "moderate banks on both sides: no clear hint" if steep == 0 and gentle == 0
            else "the deeper water is more likely on the steeper side")
    return {"sides": br, "text": f"Banks in the ground model: {sides}; {hint}. An indicator only, not a depth."}


ZONE_EXCL_M = 30   # a place ruled out for the zone on the website covers this far up and down the river (as app.js)


def best_section(prof, min_width=12, excluded=()):
    """Fastest cross-section where the 10 m zone fits, ranked by the Manning velocity at Q50 with the lower end of
    its slope range (so a section is not picked for a local slope that is only noise; ties by the nominal velocity); the
    end sections are left out (strips split or merge there). Velocity decides the place: the Manning mean depth
    is far below 5 m almost everywhere and would pull the zone to the flattest, slowest water, while the depth
    is decided by the tailrace estimate or a sounding (step 3)."""
    cand = [p for p in prof[1:-1] if p["B"] >= min_width and not any(abs(p["d"] - d) <= ZONE_EXCL_M for d in excluded)]
    if not cand:
        return None
    return max(cand, key=lambda p: (p["v50_lo"], p["v50"]))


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
        nr = NARROW.get(r["id"])
        if r.get("sword_status") != "ok" and nr and nr.get("status") == "ok":
            # river < 30 m: line and width from OpenStreetMap (narrow_sites.py), flow from a station on it
            r["sword_status"] = "osm"
            r["narrow"] = nr
            r["B"] = nr.get("B")
            r["S"], r["S_range"] = sum(NARROW_S_RANGE) / 2, NARROW_S_RANGE
            r["S_source"] = (f"unknown (river not in SWORD): {NARROW_S_RANGE[0]}–{NARROW_S_RANGE[1]} assumed – "
                             "the Lantmäteriet ground model can give it once the outlet is drawn")
            r["river"] = r["river"] or nr.get("river") or nr.get("station_river", "")
            r["outlet_source"] = (f"OpenStreetMap river line nearest the plant ({nr['line_from_plant_m']} m away), "
                                  "not checked – draw the outlet on the satellite image")
            r["lake_within_m"] = nr.get("lake_within_m") if nr.get("lake_within_m") is not None else ""
            r["dam_within_m"] = ""
            if nr.get("Q50") is not None:
                r["Q50"], r["Q95"], r["Q_rel"] = nr["Q50"], nr["Q95"], nr["Q_rel"]
                r["flow_source"], r["flow_level"] = nr["flow_source"], nr["flow_level"]
    return rows


def main():
    rng = np.random.default_rng(CONFIG["seed"])
    out_sites = []
    s1 = CONFIG["step1"]
    cut = CONFIG["cutoff_per_criterion"]

    geometry = json.loads(GEOM_JSON.read_text(encoding="utf-8")) if GEOM_JSON.exists() else {}
    edits = load_edits()
    auto = json.loads(AUTO_JSON.read_text(encoding="utf-8")) if AUTO_JSON.exists() else {}
    dem = json.loads(DEM_JSON.read_text(encoding="utf-8")) if DEM_JSON.exists() else {}
    n_mid = sum(CONFIG["uncertainty"]["n"]) / 2
    sgu = json.loads(SGU_JSON.read_text(encoding="utf-8")) if SGU_JSON.exists() else {}
    print(f"  website edits for {len(edits)} sites, automatic OSM channels for {len(auto)}, "
          f"ground-model profiles for {len(dem)}")

    for site in load_sites():
        # edits from the website: the reach moved onto the river and banks set along it
        site["B_sword"] = site["B"]
        site["n_range"], site["bed_factor"], site["bed_group"] = bed_from_deposits(sgu.get(site["id"]))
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
        if site.get("narrow"):
            site["B_source"] = site["B_source"].replace("SWORD (median over 1 km)", "OpenStreetMap water areas (median over 1 km)"
                                                        ).replace("SWORD", "OpenStreetMap line")
        # suggested 10 x 20 m zones: the narrowest cross-section of each channel (usually deepest and fastest),
        # ends excluded (strips split or merge there), at least 12 m wide so the 10 m zone fits
        site["zones"] = []
        if g and g.get("window"):
            for ci, (c, w) in enumerate(zip(chans, ch_w)):
                prof = width_profile(g, w, float(c.get("start") or 0), c.get("len"))
                if prof is None:
                    continue
                xs, ws = prof
                excl = [d for c_, d in (edits.get(site["id"]) or {}).get("zone_excluded", []) if c_ == ci + 1]
                cand = [(b, x) for x, b in list(zip(xs, ws))[1:-1]
                        if b >= 12 and not any(abs(x - d) <= ZONE_EXCL_M for d in excl)]
                if cand:
                    b, x = min(cand)
                    site["zones"].append({"channel": ci + 1, "d": round(float(x)), "width": round(float(b), 1)})
        series = read_series(SHYPE_DIR / f"{site['id']}.csv")
        if series is not None:
            site["Q50"] = float(np.percentile(series, 50))
            site["Q95"] = float(np.percentile(series, 5))
            site["flow_source"] = "S-HYPE"
        elif site["id"] in FLOW15:
            # 15-minute values at (or next to) the plant: the duration curve includes short-term regulation
            f15 = FLOW15[site["id"]]
            site["Q50"], site["Q95"] = f15["Q50_15min"], max(f15["Q95_15min"], 0.01)
            site["flow_source"] = (f"SMHI {f15['station']} ({f15['station_id']}) 15-min values × {f15['scale']:.2f}, "
                                   f"{f15['years']} (daily means gave Q50 {f15['Q50_daily']}, Q95 {f15['Q95_daily']})")
        elif (sf := scaled_station_flow(site)) is not None:
            site["Q50"], site["Q95"] = sf["Q50"], max(sf["Q95"], 0.01)
            site["flow_source"] = sf["source"]
        # wider width uncertainty where SWORD is unreliable or the outlet is not verified
        geo_flags = (int(site.get("sword_unreliable") == "1") + int(site.get("outlet_source", "").startswith("nearest"))
                     + int(bool(site.get("narrow"))))
        site["B_rel"] = CONFIG["uncertainty"]["B_rel"] + 0.15 * geo_flags if not outlet_checked else None
        width_measured = all(len(w) >= MIN_MANUAL_WIDTHS for w in ch_w) and not is_auto
        if width_measured:
            site["B_rel"] = B_REL_MEASURED
        # water-surface slope from Lantmäteriet's ground model: reach slope of the main channel, and Manning per
        # cross-section with its own width and slope (fetch_dem.py)
        dp = dem.get(site["id"])
        site["profile"], site["S_range"], dem_warn = [], site.get("S_range"), None
        site["banks"] = bank_indicator(dp)
        dch = (dp or {}).get("channels") or []
        if dp and (len(dch) != len(chans) or dp.get("channel_source") != ("auto" if is_auto else "website")):
            dem_warn = ("The channels have changed since the ground-model profile was read – run "
                        "pipeline/fetch_dem.py again.")
        elif dch and dch[0].get("flat"):
            dem_warn = ("Lantmäteriet's ground model holds one level along the reach (lake or still water set flat) – "
                        "no slope from it; the SWORD slope is used.")
        elif dch and dch[0].get("reach_basis") == "no water surface in the model":
            dem_warn = ("Lantmäteriet's ground model shows no water surface in the channel (levels across it spread "
                        "more than 0.3 m: rock, rapids or bank) – check the channel on the satellite image; the SWORD slope is used.")
        elif dch and dch[0].get("S_reach") is not None:
            S, rng_ = slope_range(dch[0]["S_reach"], dch[0]["S_reach_lo"], dch[0]["S_reach_hi"])
            sv = dp.get("survey") or {}
            site["S"], site["S_range"] = S, rng_
            site["S_source"] = (f"Lantmäteriet ground model 1 m (laser {sv.get('date') or '?'}): water-surface fall "
                                f"{dch[0]['fall_m']} m over {dch[0]['length_m']} m"
                                + (" (steps between levels the model sets flat)" if dch[0].get("reach_basis", "").startswith("steps") else ""))
            land = (dch[0].get("share") or {}).get("land", 0)
            if land > 0.3:
                dem_warn = (f"{land:.0%} of the cross-sections show no water surface in the ground model (rock, rapids or "
                            "bank) – check the channel on the satellite image.")
            if site["Q50"] and site["Q95"] is not None:
                shares = [c.get("share") for c in site["channels"]] if site["channels"] else []
                Bm = [c["B"] for c in site["channels"]] or [site["B"]]
                for ci, dc in enumerate(dch):
                    if dc.get("S_reach") is None or dc.get("flat"):
                        continue
                    if len(dch) == 1:
                        f = 1.0
                    elif ci < len(shares) and shares[ci] is not None:
                        f = shares[ci] / 100
                    else:      # side by side at the same level: flow in proportion to width (wide-channel Manning)
                        f = Bm[ci] / sum(Bm) if ci < len(Bm) and sum(Bm) else 0
                    if f <= 0:
                        continue
                    prof = section_profile(dc, f, site, n_mid)
                    for p in prof:
                        p["channel"] = ci + 1
                    site["profile"] += prof
                    # places ruled out on the website (rocks, a weir): the zone and its velocity come from elsewhere
                    excl = [d for c_, d in (edits.get(site["id"]) or {}).get("zone_excluded", []) if c_ == ci + 1]
                    best = best_section(prof, excluded=excl)
                    zi = next((k for k, z in enumerate(site["zones"]) if z["channel"] == ci + 1), None)
                    if best:
                        # bank angles around the zone (median within +/- 30 m): indicator only
                        near = [p["bank"] for p in prof if abs(p["d"] - best["d"]) <= 30 and p["bank"]]
                        zb = [None if not v else round(float(np.median(v)), 1)
                              for v in ([b[i] for b in near if b[i] is not None] for i in (0, 1))]
                        z = {"channel": ci + 1, "d": best["d"], "width": best["B"], "S": best["S"], "bank_deg": zb,
                             "S_range": best["S_range"], "h95": best["h95"], "v50": best["v50"],
                             "basis": "fastest cross-section by Manning with the local slope"}
                        if zi is None:
                            site["zones"].append(z)
                        else:
                            site["zones"][zi] = z
        has_data = all(site[k] for k in ("Q50", "B", "S")) and site["Q95"] is not None
        zone_of = lambda ci: next((z for z in site["zones"] if z["channel"] == ci + 1 and "S" in z), None)
        site["mc_basis"] = "median width over the reach, one slope"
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
                    zc = zone_of(i)
                    if zc:
                        sub.update(B=zc["width"], S=zc["S"], S_range=zc["S_range"])
                    m = monte_carlo(sub, np.random.default_rng(CONFIG["seed"] + i))
                    c["P_suitable"] = round(m["P_suitable"], 3)
                    c["P_velocity"] = round(m["P_velocity"], 3)
                    if best is None or m["P_suitable"] > best[1]["P_suitable"]:
                        best = (i, m)
                mc = best[1]
                site["B"] = site["channels"][best[0]]["B"]
                zc = zone_of(best[0])
                if zc:
                    site.update(B=zc["width"], S=zc["S"], S_range=zc["S_range"])
                    site["mc_basis"] = f"zone section {zc['d']} m along the river (its own width and slope)"
                site["B_source"] += f" (best: channel {best[0] + 1})"
            else:
                zc = zone_of(0) if len(chans) == 1 else None
                if zc:
                    # the zone's own cross-section: its width and local water-surface slope
                    site.update(B=zc["width"], S=zc["S"], S_range=zc["S_range"])
                    site["mc_basis"] = f"zone section {zc['d']} m along the river (its own width and slope)"
                mc = monte_carlo(site, rng)
        else:
            ps, qs, dc_src, mc = [], [], "", None

        # second depth estimate from the turbine flow (tailrace built for Q_design)
        tr = tailrace_estimate(site, np.random.default_rng(CONFIG["seed"] + 7)) if mc else None
        # step 3 for every plant: a local bed profile decides if there is one; otherwise the more favourable of
        # Manning (mean depth over the width) and the tailrace estimate, so Manning alone never removes a plant
        p_man = mc["P_depth"] if mc else None
        tier = None
        if mc is None:
            p_depth_best, depth_basis = None, ""
        elif site["depth_data"]:
            p_depth_best, depth_basis = mc["P_depth"], "local bed profile"
        elif tr:
            p_depth_best = max(p_man, tr["P_depth"])
            depth_basis = (f"P(depth) = {p_man:.2f} (Manning) / {tr['P_depth']:.2f} (tailrace) – "
                           f"{'tailrace' if tr['P_depth'] >= p_man else 'Manning'} estimate decides")
        else:
            p_depth_best, depth_basis = None, f"P(depth) = {p_man:.2f} (Manning); no head, so no tailrace estimate – needs head data"
        p_best = (p_depth_best * mc["P_velocity"]) if p_depth_best is not None else None
        imp, imp_txt = impoundment(site, start if (moved or is_auto) else 0.0) if has_data else (False, "")
        site["impounded_downstream"] = imp
        if imp_txt and not imp:
            warnings_imp = "SWORD shows a " + imp_txt + " – too far/steep to impound the 1 km zone, check on the satellite image."
        else:
            warnings_imp = ""

        if site["type"] not in s1["allowed_types"] or site["capacity_mw"] < s1["min_capacity_mw"]:
            step, k, reason = 1, "not_assessed", f"Type {site['type']}, {site['capacity_mw']:.0f} MW outside the selection"
        elif site.get("sword_status", "ok") not in ("ok", "osm"):
            step, k, reason = 1, "not_assessed", f"No geometry: {site['sword_status']}"
        elif site.get("narrow") and not has_data:
            # kept, not removed: the team draws these outlets by hand on the satellite image
            step, k, tier = None, "uncertain", "draw_outlet"
            missing = [w for w, ok in (("width (no water area in OpenStreetMap – set the banks)", site["B"]),
                                       ("flow (no SMHI station on this river near the plant)", site["Q50"])) if not ok]
            reason = TIER_TEXT[tier] + ("; missing " + " and ".join(missing) if missing else "")
        elif not has_data:
            step, k, reason = 1, "not_assessed", "No flow data (no usable SMHI station)"
        elif imp:
            step, k, reason = 2, "unsuitable", "Impounded: " + imp_txt
        elif p_depth_best is not None and p_depth_best < cut:
            step, k = 3, "unsuitable"
            reason = (f"P(depth) = {mc['P_depth']:.2f} (local bed profile)" if site["depth_data"] else
                      f"P(depth) = {p_man:.2f} (Manning) / {tr['P_depth']:.2f} (tailrace)")
        elif mc["P_velocity"] < cut:
            step, k, reason = 4, "unsuitable", f"P(velocity) = {mc['P_velocity']:.2f}"
        elif not site["depth_data"]:
            # Step 5 without a bed profile: P(suitable) with the same best-case depth as step 3. It can say
            # unsuitable (fails jointly), never suitable (an estimate is not a measurement).
            if p_best is not None and p_best < cut:
                step, k = None, "unsuitable"
                reason = (f"P(suitable) at best {p_best:.2f} = P(depth) {p_depth_best:.2f} (best estimate) "
                          f"x P(velocity) {mc['P_velocity']:.2f}")
            else:
                step, k = None, "uncertain"
                tier = ("needs_data" if p_best is None else "promising" if p_best >= PROMISING_P else "open")
                reason = (f"{TIER_TEXT[tier]}; P(velocity) = {mc['P_velocity']:.2f}; {depth_basis}"
                          + (f"; best-case P(suitable) = {p_best:.2f}" if p_best is not None else ""))
        else:
            step, k = None, classify(mc["P_suitable"])
            reason = f"P(suitable) = {mc['P_suitable']:.2f}"

        # P(suitable) set by hand on the website (e.g. 0 where the outlet is a submerged tunnel): overrides the class
        p_set = (edits.get(site["id"]) or {}).get("p_suitable")
        site["p_manual"] = None
        if isinstance(p_set, dict) and p_set.get("p") is not None:
            pm = min(max(float(p_set["p"]), 0.0), 1.0)
            site["p_manual"] = {"p": pm, "note": p_set.get("note", ""), "by": (edits.get(site["id"]) or {}).get("by", ""),
                                "computed": {"class": k, "reason": reason}}
            step, k, tier = None, classify(pm), None
            reason = (f"P(suitable) = {pm:.2f} set by hand" + (f" ({site['p_manual']['by']})" if site["p_manual"]["by"] else "")
                      + (f": {p_set['note']}" if p_set.get("note") else "") + f" – the screening gave: {site['p_manual']['computed']['reason']}")
        p_w = (p_width_ok(site["B"], site.get("B_rel") or CONFIG["uncertainty"]["B_rel"], CONFIG["soft"]["max_width_m"])
               if mc is not None else None)
        nxt = None
        if mc is not None and k == "uncertain":
            nxt = choose_next(mc, tier)

        # "promising to measure" score
        promise = round(tr["P_depth"] * mc["P_velocity"], 3) if (tr and mc and k == "uncertain") else None

        warnings = [warnings_imp] if warnings_imp else []
        if site.get("narrow") and not outlet_checked:
            warnings.append("River narrower than SWORD holds: the line is the OpenStreetMap waterway nearest the plant. "
                            "It can be the old riverbed beside a tailrace that OSM lacks – check it on the satellite "
                            "images (several years) and move the release point and banks to where the water leaves the plant.")
        if imp and site.get("outlet_source", "").startswith("nearest"):
            warnings.append("Impoundment rests on a SWORD outlet that is only the nearest point to the JRC coordinate – if the real outlet is further down, move the release point and the test is redone.")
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
        if dem_warn:
            warnings.append(dem_warn)
        if site["S"] and site["S"] >= 0.01 and not site.get("S_source", "").startswith("Lantm"):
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
            "depth_basis": depth_basis or "not assessed",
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
            "profile": site["profile"],
            "S_range": site["S_range"],
            "banks": site["banks"],
            "mc_basis": site["mc_basis"],
            "edited_at": site["edited_at"],
            "removed_at_step": step,
            "class": k,
            "reason": reason,
            "next_measurement": nxt,
            "tier": tier if k == "uncertain" else None,
            "p_manual": site["p_manual"],
            "P_best": round(p_best, 3) if p_best is not None else None,
            "P_width": round(p_w, 3) if p_w is not None else None,
            "soft_score": round(p_best * p_w * site["bed_factor"], 3) if (p_best is not None and p_w is not None) else None,
            "bed_factor": site["bed_factor"],
            "bed_group": site["bed_group"],
            "n_range": site["n_range"],
            "deposits": (sgu.get(site["id"]) or {}).get("text"),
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

    # Soft criterion: width at most soft.max_width_m. Not a cut: remaining plants are ranked by
    # P(suitable at best) x P(width <= max); plants without a tailrace estimate follow, ordered by P(width).
    soft = [s for s in out_sites if s["class"] in ("suitable", "uncertain") and s["P_width"] is not None]
    soft.sort(key=lambda s: (s["soft_score"] is None, -(s["soft_score"] or 0), -s["P_width"], len(s["warnings"])))
    for i, s in enumerate(soft, 1):
        s["soft_rank"] = i

    # Ranking "where do we go first?": remaining suitable and uncertain sites
    rank_order = {"suitable": 0, "uncertain": 1}
    ranked = sorted((s for s in out_sites if s["class"] in rank_order),
                    key=lambda s: (rank_order[s["class"]], s["mc"] is None, len(s["warnings"]),   # narrow rivers still to draw last
                                   -round((s["mc"] or {}).get("P_suitable", 0), 2),
                                   (s["mc"] or {}).get("P_velocity", 0) < 0.5, -(s["mc"] or {}).get("h95_nominal", 0)))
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
    print(f"Soft ranking, width <= {CONFIG['soft']['max_width_m']} m:")
    for s in soft:
        print(f"  {s['soft_rank']:>2}. {s['name']:<24} score {s['soft_score'] if s['soft_score'] is not None else '-':<6} "
              f"P(depth x velocity) {s['P_best'] if s['P_best'] is not None else '-'}  P(width) {s['P_width']:.2f}  B {s['B']}")
    print("Promising to measure:")
    for s in promising:
        t = s["tailrace"]
        print(f"  {s['promise_rank']:>2}. {s['name']:<24} promise {s['promise']:.2f}  h_tail {t['h_nominal']:.1f} m "
              f"({t['h_p05_p95'][0]:.1f}-{t['h_p05_p95'][1]:.1f})  Qd {t['Q_design']:.0f}  H {t['head_m']} ({t['head_source']})  B {s['B']}")
    print(collections.Counter((s["removed_at_step"], s["class"]) for s in out_sites))


if __name__ == "__main__":
    main()
