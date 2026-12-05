"""Bed survey import, a synthetic (made-up) bed, and a finite-difference flow model for one channel.

No real echo-sounder data exists yet, so `synth` makes a plausible bed and writes it as a survey file in the
import format below; `run` then works the same on synthetic or real soundings.

Survey import format (data/soundings/<site_id>.csv, one row per sounding, as an echo sounder exports it):

    lat,lon,depth_m[,wl_m]
    63.85123,20.05211,6.4

depth_m is the depth below the water surface at the time of the survey. Optional wl_m is the water level
then (m, any datum) – without it the water level is taken as flat along the reach at the survey.

Flow model (finite differences on a channel-aligned grid, s along the flow, n across):
  * 2D depth-averaged shallow-water (Saint-Venant) equations, Rusanov fluxes, Manning bed friction treated
    semi-implicitly, run to steady state for a given flow Q. Inflow Q at the upstream end spread by
    conveyance, normal depth at the downstream end, banks are walls.
  * 3D velocity: a logarithmic profile over the depth at every cell, u(z) = u* / kappa * ln(z / z0), scaled
    to the depth-averaged velocity. A full 3D Navier-Stokes model needs the same bed and gives the vertical
    profile and secondary currents in bends, but at this scale it hardly changes depth and depth-averaged
    velocity, which is what the 10 x 20 m criterion asks for.
  * The 10 x 20 m zone (20 m along the flow): every position where depth >= 5 m at Q95 and depth-averaged
    velocity > 1.3 m/s at Q50 in the whole zone.

Channel bends are ignored (the s,n grid is straightened); the bed is kept where it is.

    python pipeline/flow_model.py synth <site_id> [--channel N] [--seed S] [--max-depth M]
    python pipeline/flow_model.py run <site_id> [--channel N] [--dx 4]
"""
import csv
import json
import math
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
from screening import river_line  # noqa: E402

GEOM = ROOT / "docs" / "data" / "geometry.json"
RESULTS = ROOT / "docs" / "data" / "results.json"
EDITS = ROOT / "docs" / "data" / "edits.json"
AUTO = ROOT / "docs" / "data" / "auto_channels.json"
SOUND_DIR = ROOT / "data" / "soundings"
OUT_DIR = ROOT / "docs" / "data" / "flow"
G, KAPPA = 9.81, 0.41
ZONE_L, ZONE_W, MIN_DEPTH, MIN_VEL = 20.0, 10.0, 5.0, 1.3


# ---------------------------------------------------------------- geometry: channel along the SWORD line
class Channel:
    def __init__(self, site_id, ch_index=None):
        geom = json.loads(GEOM.read_text(encoding="utf-8"))[site_id]
        edits = json.loads(EDITS.read_text(encoding="utf-8")) if EDITS.exists() else {}
        auto = json.loads(AUTO.read_text(encoding="utf-8")) if AUTO.exists() else {}
        rec = edits.get(site_id) or auto.get(site_id)
        if not rec:
            raise SystemExit(f"{site_id}: no channel (edit it on the website or run osm_channels.py)")
        chans = rec.get("channels") or [rec]
        if ch_index is None:   # the longest channel
            ch_index = max(range(len(chans)), key=lambda i: chans[i].get("len") or 1e9)
        c = chans[ch_index]
        self.index, self.n_channels = ch_index, len(chans)
        pts, D, reach = river_line(geom)
        self.o = pts[0]
        kx = 111320 * math.cos(math.radians(self.o[0]))
        self.kx = kx
        self.xy = np.array([((p[1] - self.o[1]) * kx, (p[0] - self.o[0]) * 111320) for p in pts])
        self.D = np.array(D)
        off = c.get("off") or [0, 0]
        self.xy = self.xy + np.array(off)
        self.s0 = float(c.get("start") or 0)
        self.s1 = min(self.s0 + float(c.get("len") or reach), self.D[-1])
        w = sorted(c.get("widths") or [])
        if len(w) < 2:
            raise SystemExit(f"{site_id}: channel {ch_index + 1} has fewer than 2 bank positions")
        self.wd = np.array([p[0] for p in w], float)
        self.wl = np.array([p[1] for p in w], float)
        self.wr = np.array([p[2] for p in w], float)

    def banks(self, s):
        return np.interp(s, self.wd, self.wl), np.interp(s, self.wd, self.wr)   # left, right half-widths

    def frame(self, s):
        """Point on the line and left normal at distance s."""
        x = np.interp(s, self.D, self.xy[:, 0])
        y = np.interp(s, self.D, self.xy[:, 1])
        xa, ya = np.interp(s - 5, self.D, self.xy[:, 0]), np.interp(s - 5, self.D, self.xy[:, 1])
        xb, yb = np.interp(s + 5, self.D, self.xy[:, 0]), np.interp(s + 5, self.D, self.xy[:, 1])
        ux, uy = xb - xa, yb - ya
        n = np.hypot(ux, uy) + 1e-9
        return x, y, -uy / n, ux / n

    def sn_to_ll(self, s, n):
        x, y, nx, ny = self.frame(s)
        X, Y = x + nx * n, y + ny * n
        return self.o[0] + Y / 111320, self.o[1] + X / self.kx

    def ll_to_sn(self, lat, lon):
        X, Y = (lon - self.o[1]) * self.kx, (lat - self.o[0]) * 111320
        a, b = self.xy[:-1], self.xy[1:]
        d = b - a
        L2 = (d ** 2).sum(1) + 1e-9
        t = np.clip(((X - a[:, 0]) * d[:, 0] + (Y - a[:, 1]) * d[:, 1]) / L2, 0, 1)
        px, py = a[:, 0] + d[:, 0] * t, a[:, 1] + d[:, 1] * t
        dist = np.hypot(X - px, Y - py)
        k = int(np.argmin(dist))
        s = self.D[k] + (self.D[k + 1] - self.D[k]) * t[k]
        side = np.sign(d[k, 0] * (Y - py[k]) - d[k, 1] * (X - px[k]))   # + = left
        return s, side * dist[k]


def site_info(site_id):
    r = json.loads(RESULTS.read_text(encoding="utf-8"))
    return next(s for s in r["sites"] if s["id"] == site_id)


def channel_share(site, ch):
    """Share of the flow in this channel: its width over the summed width of all channels (no shares set)."""
    chs = site.get("channels") or []
    if len(chs) < 2:
        return 1.0
    sh = chs[ch.index].get("share")
    if sh is not None:
        return sh / 100
    tot = sum(c["B"] for c in chs if c.get("B"))
    return (chs[ch.index]["B"] or 0) / tot if tot else 1.0


# ---------------------------------------------------------------- synthetic bed, written as a survey file
def synth(site_id, ch_index=None, seed=1, max_depth=None):
    ch = Channel(site_id, ch_index)
    site = site_info(site_id)
    rng = np.random.default_rng(seed)
    q = site["Q50"] * channel_share(site, ch)
    S, n_man = max(site.get("S") or 5e-4, 1e-5), 0.035
    ss = np.arange(ch.s0, ch.s1, 1.0)
    L, R = ch.banks(ss)
    B = np.maximum(L + R, 2)
    Bm = float(np.median(B))
    h_mean = (q * n_man / (Bm * math.sqrt(S))) ** 0.6           # Manning normal depth at Q50, wide channel
    # thalweg depth: deeper where narrow (same flow through less width), pools and riffles ~ 5-7 widths apart,
    # thalweg swinging across the channel, plus a scour hole below the release point
    wave = 2 * math.pi / (6 * Bm)
    phase = rng.uniform(0, 2 * math.pi)
    hmax = 1.6 * h_mean * (Bm / B) ** 0.7 * (1 + 0.25 * np.sin(wave * (ss - ch.s0) + phase))
    hmax *= 1 + 0.6 * np.exp(-((ss - ch.s0) / (1.5 * Bm)) ** 2)
    if max_depth:   # scenario: scale the bed so the deepest point is max_depth (e.g. the tailrace estimate)
        hmax *= max_depth / hmax.max()
    swing = 0.3 * np.sin(wave * (ss - ch.s0) / 2 + phase)        # thalweg position, share of the half-width
    rows = []
    # boat transects every 15 m with a sounding every 2 m, as a survey would be done
    for i in range(0, len(ss), 15):
        s, l, r = ss[i], L[i], R[i]
        mid, half = (l - r) / 2, (l + r) / 2
        for n in np.arange(-r + 1, l - 1, 2.0):
            u = (n - mid) / half - swing[i]                     # -1 .. 1 across, 0 at the thalweg
            shape = max(0.0, 1 - min(1.0, abs(u)) ** 2) ** 0.6
            depth = 0.3 + (hmax[i] - 0.3) * shape
            depth *= 1 + 0.05 * rng.standard_normal()           # bed roughness + echo-sounder noise
            lat, lon = ch.sn_to_ll(s, n)
            rows.append((round(lat, 7), round(lon, 7), round(max(depth, 0.2), 2)))
    SOUND_DIR.mkdir(parents=True, exist_ok=True)
    f = SOUND_DIR / f"{site_id}_synthetic.csv"
    with open(f, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["lat", "lon", "depth_m"])
        w.writerows(rows)
    print(f"{site['name']}: channel {ch.index + 1}/{ch.n_channels}, {len(rows)} made-up soundings "
          f"(Q50 in channel {q:.0f} m3/s, mean depth {h_mean:.1f} m, deepest {hmax.max():.1f} m) -> {f.relative_to(ROOT)}")
    return f


# ---------------------------------------------------------------- import soundings onto the grid
def load_soundings(site_id):
    for name in (f"{site_id}.csv", f"{site_id}_synthetic.csv"):
        f = SOUND_DIR / name
        if f.exists():
            with open(f, encoding="utf-8") as fh:
                rows = list(csv.DictReader(fh))
            return f, rows
    raise SystemExit(f"no survey in {SOUND_DIR.relative_to(ROOT)} for {site_id} (run: flow_model.py synth {site_id})")


def grid_bed(ch, rows, dx):
    """Bed elevation (water surface at the survey = 0, so bed = -depth) on the s,n grid; inverse distance from
    the nearest soundings; cells outside the banks are dry."""
    pts = []
    for r in rows:
        s, n = ch.ll_to_sn(float(r["lat"]), float(r["lon"]))
        wl = float(r["wl_m"]) if r.get("wl_m") not in (None, "") else 0.0
        pts.append((s, n, wl - float(r["depth_m"])))
    P = np.array(pts)
    s = np.arange(ch.s0 + dx / 2, ch.s1, dx)
    L, R = ch.banks(s)
    nmin, nmax = float(-R.max()), float(L.max())
    n = np.arange(nmin + dx / 2, nmax, dx)
    S2, N2 = np.meshgrid(s, n, indexing="ij")
    wet = (N2 <= L[:, None]) & (N2 >= -R[:, None])
    zb = np.full(S2.shape, np.nan)
    from bisect import bisect_left
    order = np.argsort(P[:, 0])
    Ps = P[order]
    radius = max(4 * dx, 20.0)
    for i in range(len(s)):
        a, b = bisect_left(Ps[:, 0].tolist(), s[i] - radius), bisect_left(Ps[:, 0].tolist(), s[i] + radius)
        near = Ps[a:b]
        if not len(near):
            continue
        for j in np.nonzero(wet[i])[0]:
            d2 = (near[:, 0] - s[i]) ** 2 + (near[:, 1] - n[j]) ** 2
            k = np.argsort(d2)[:6]
            wgt = 1 / (d2[k] + 1.0)
            zb[i, j] = float((near[k, 2] * wgt).sum() / wgt.sum())
    wet &= ~np.isnan(zb)
    zb = np.where(wet, zb, 0.0)
    return s, n, zb, wet


# ---------------------------------------------------------------- 2D shallow-water solver
def solve(zb, wet, dx, Q, S_bed, n_man=0.035, t_end=None, log=True):
    """Steady depth-averaged flow. zb: bed elevation relative to the survey water level (flat), along s
    (axis 0, downstream) and n (axis 1). The bed is tilted by S_bed along s so the water runs downhill."""
    ns, nn = zb.shape
    z = zb - S_bed * dx * np.arange(ns)[:, None]                  # bed with the river slope
    # downstream water level: the level at which the last section carries Q (Manning on its actual bed)
    last = wet[-1]

    def q_of(wl, zrow, m):
        h = np.clip(wl - zrow[m], 0, None)
        return (dx * h ** (5 / 3) * math.sqrt(S_bed) / n_man).sum()
    # a single section can be a pool or a riffle, so take the water surface parallel to the bed slope at the
    # height where the sections carry Q on average (uniform flow over the reach), and hold it at the outlet
    tilt = S_bed * dx * np.arange(ns)
    lo, hi = float(zb[wet].min()), float(zb[wet].max()) + 20
    for _ in range(60):
        mid = (lo + hi) / 2
        qm = np.mean([q_of(mid - tilt[i], z[i], wet[i]) for i in range(ns) if wet[i].any()])
        lo, hi = (mid, hi) if qm < Q else (lo, mid)
    wl_out = (lo + hi) / 2 - tilt[-1]
    # initial state: water level falling with the slope towards the outlet value
    wl0 = wl_out + S_bed * dx * (ns - 1 - np.arange(ns))[:, None]
    h = np.where(wet, np.clip(wl0 - z, 0.05, None), 0.0)
    hu = np.zeros_like(h)
    hv = np.zeros_like(h)
    # inflow spread by conveyance across the first section
    k0 = np.where(wet[0], h[0] ** (5 / 3), 0)
    q_in = Q * k0 / (k0.sum() * dx + 1e-9)
    if t_end is None:   # about six passages of the water through the reach
        u_mean = Q / (wet[0].sum() * dx * max(float(h[0][wet[0]].mean()), 0.5))
        t_end = 6 * ns * dx / max(u_mean, 0.3)
    t, it, eps = 0.0, 0, 1e-3
    while t < t_end:
        hs = np.maximum(h, eps)
        u, v = hu / hs, hv / hs
        c = np.sqrt(G * hs)
        dt = 0.4 * dx / float(np.max((np.abs(u) + c)[wet]) + np.max((np.abs(v) + c)[wet]))
        dh, dhu, dhv = np.zeros_like(h), np.zeros_like(h), np.zeros_like(h)
        # faces along s
        F0, F1, F2, Sa, Sb = _rusanov(h[:-1], h[1:], hu[:-1], hu[1:], hv[:-1], hv[1:], z[:-1], z[1:], eps)
        face = wet[:-1] & wet[1:]
        F0, F1, F2, Sa, Sb = [np.where(face, f, 0) for f in (F0, F1, F2, Sa, Sb)]
        dh[:-1] -= F0; dh[1:] += F0
        dhu[:-1] -= F1 + Sa; dhu[1:] += F1 + Sb
        dhv[:-1] -= F2; dhv[1:] += F2
        wa, wb = wet[:-1] & ~wet[1:], ~wet[:-1] & wet[1:]          # wet cell against a dry one: wall
        dhu[:-1] -= np.where(wa, 0.5 * G * h[:-1] ** 2, 0)
        dhu[1:] += np.where(wb, 0.5 * G * h[1:] ** 2, 0)
        # faces along n (normal momentum hv, tangential hu)
        G0, G1, G2, Ta, Tb = _rusanov(h[:, :-1], h[:, 1:], hv[:, :-1], hv[:, 1:], hu[:, :-1], hu[:, 1:], z[:, :-1], z[:, 1:], eps)
        face = wet[:, :-1] & wet[:, 1:]
        G0, G1, G2, Ta, Tb = [np.where(face, f, 0) for f in (G0, G1, G2, Ta, Tb)]
        dh[:, :-1] -= G0; dh[:, 1:] += G0
        dhv[:, :-1] -= G1 + Ta; dhv[:, 1:] += G1 + Tb
        dhu[:, :-1] -= G2; dhu[:, 1:] += G2
        wa, wb = wet[:, :-1] & ~wet[:, 1:], ~wet[:, :-1] & wet[:, 1:]
        dhv[:, :-1] -= np.where(wa, 0.5 * G * h[:, :-1] ** 2, 0)
        dhv[:, 1:] += np.where(wb, 0.5 * G * h[:, 1:] ** 2, 0)
        # upstream end: inflow; the outer edges across n are banks (walls)
        dh[0] += np.where(wet[0], q_in, 0)
        dhu[0] += np.where(wet[0], q_in ** 2 / np.maximum(h[0], eps) + 0.5 * G * h[0] ** 2, 0)
        dhv[:, 0] += np.where(wet[:, 0], 0.5 * G * h[:, 0] ** 2, 0)
        dhv[:, -1] -= np.where(wet[:, -1], 0.5 * G * h[:, -1] ** 2, 0)
        # downstream end: outflow with the water level held at wl_out
        hout = np.where(wet[-1], np.clip(wl_out - z[-1], 0, None), 0)
        uo = np.where(wet[-1], np.maximum(hu[-1], 0) / np.maximum(h[-1], eps), 0)
        dh[-1] -= hout * uo
        dhu[-1] -= hout * uo ** 2 + 0.5 * G * hout ** 2
        h_new = np.where(wet, np.maximum(h + dt / dx * dh, 0), 0)
        hu_new = hu + dt / dx * dhu
        hv_new = hv + dt / dx * dhv
        # Manning friction, semi-implicit
        hs = np.maximum(h_new, eps)
        speed = np.sqrt(hu_new ** 2 + hv_new ** 2) / hs
        cf = G * n_man ** 2 * speed / hs ** (4 / 3)
        hu = np.where(h_new > eps, hu_new / (1 + dt * cf), 0)
        hv = np.where(h_new > eps, hv_new / (1 + dt * cf), 0)
        h = h_new
        t += dt
        it += 1
        if log and it % 2000 == 0:
            print(f"    t {t:6.0f} s  Q out {float((hout * uo).sum() * dx):6.1f} / {Q:.1f} m3/s")
    hs = np.maximum(h, eps)
    return h, np.where(wet, hu / hs, 0), np.where(wet, hv / hs, 0), z


def _rusanov(ha, hb, hua, hub, hva, hvb, za, zb_, eps):
    """Rusanov flux between neighbouring cells a, b (normal momentum hu, tangential hv) with hydrostatic
    reconstruction (Audusse et al. 2004) so a lake at rest stays at rest over an uneven bed."""
    zf = np.maximum(za, zb_)
    hA = np.maximum(0, ha + za - zf)
    hB = np.maximum(0, hb + zb_ - zf)
    uA = np.where(ha > eps, hua / np.maximum(ha, eps), 0)
    uB = np.where(hb > eps, hub / np.maximum(hb, eps), 0)
    vA = np.where(ha > eps, hva / np.maximum(ha, eps), 0)
    vB = np.where(hb > eps, hvb / np.maximum(hb, eps), 0)
    sp = np.maximum(np.abs(uA) + np.sqrt(G * hA), np.abs(uB) + np.sqrt(G * hB))
    F0 = 0.5 * (hA * uA + hB * uB) - 0.5 * sp * (hB - hA)
    F1 = 0.5 * (hA * uA ** 2 + 0.5 * G * hA ** 2 + hB * uB ** 2 + 0.5 * G * hB ** 2) - 0.5 * sp * (hB * uB - hA * uA)
    F2 = 0.5 * (hA * uA * vA + hB * uB * vB) - 0.5 * sp * (hB * vB - hA * vA)
    Sa = 0.5 * G * (ha ** 2 - hA ** 2)
    Sb = 0.5 * G * (hb ** 2 - hB ** 2)
    return F0, F1, F2, Sa, Sb


# ---------------------------------------------------------------- 3D profile and the 10 x 20 m zone
def log_profile(U, h, z_rel, z0=0.01):
    """Velocity at height z_rel * h above the bed for depth-averaged velocity U (log law)."""
    h = np.maximum(h, 0.05)
    ustar = U * KAPPA / (np.log(h / z0) - 1)
    return ustar / KAPPA * np.log(np.maximum(z_rel * h, z0 * 1.01) / z0)


def zones(s, n, h95, U50, wet, dx):
    nl, nw = max(1, math.ceil(ZONE_L / dx - 1e-9)), max(1, math.ceil(ZONE_W / dx - 1e-9))
    ok = wet & (h95 >= MIN_DEPTH) & (U50 > MIN_VEL)
    found = []
    for i in range(0, len(s) - nl + 1):
        for j in range(0, len(n) - nw + 1):
            if ok[i:i + nl, j:j + nw].all():
                found.append((i, j, float(h95[i:i + nl, j:j + nw].min()), float(U50[i:i + nl, j:j + nw].min())))
    return found, ok


def run(site_id, ch_index=None, dx=4.0):
    ch = Channel(site_id, ch_index)
    site = site_info(site_id)
    f, rows = load_soundings(site_id)
    s, n, zb, wet = grid_bed(ch, rows, dx)
    share = channel_share(site, ch)
    S = max(site.get("S") or 5e-4, 1e-5)
    print(f"{site['name']}: channel {ch.index + 1}/{ch.n_channels}, survey {f.name} ({len(rows)} soundings), "
          f"grid {len(s)} x {len(n)} cells of {dx:g} m, flow share {share:.0%}")
    res = {}
    for key in ("Q95", "Q50"):
        Q = site[key] * share
        print(f"  {key} = {Q:.0f} m3/s")
        h, u, v, z = solve(zb, wet, dx, Q, S)
        res[key] = (h, np.hypot(u, v), u, v, z)
    h95, U50 = res["Q95"][0], res["Q50"][1]
    found, ok = zones(s, n, h95, U50, wet, dx)
    best = max(found, key=lambda t: (t[2] >= MIN_DEPTH) * t[3] + t[2] * 0.01) if found else None
    hw = h95[wet]
    print(f"  depth at Q95: median {np.median(hw):.1f} m, max {hw.max():.1f} m; "
          f"velocity at Q50: median {np.median(U50[wet]):.2f} m/s, max {U50[wet].max():.2f} m/s")
    print(f"  cells meeting both criteria: {ok.sum()} of {wet.sum()}; 10 x 20 m zones that fit: {len(found)}")
    # output for the website: cells as [lat, lon, depth Q95, velocity Q50, bottom/surface velocity Q50]
    cells = []
    for i in range(len(s)):
        for j in range(len(n)):
            if wet[i, j]:
                lat, lon = ch.sn_to_ll(s[i], n[j])
                U, h = U50[i, j], res["Q50"][0][i, j]
                cells.append([round(float(lat), 6), round(float(lon), 6), round(float(h95[i, j]), 2), round(float(U), 2),
                              round(float(log_profile(U, h, 0.1)), 2), round(float(log_profile(U, h, 0.95)), 2)])
    out = {
        "site": site_id, "name": site["name"], "channel": ch.index + 1, "survey": f.name,
        "synthetic": f.name.endswith("_synthetic.csv"), "dx": dx,
        "Q95": round(site["Q95"] * share, 1), "Q50": round(site["Q50"] * share, 1), "S": S, "n_manning": 0.035,
        "cells": cells,
        "zones": [],
        "columns": ["lat", "lon", "depth_Q95_m", "U_Q50_m_s", "u_near_bed_Q50", "u_near_surface_Q50"],
    }
    nl, nw = math.ceil(ZONE_L / dx - 1e-9), math.ceil(ZONE_W / dx - 1e-9)
    for i, j, hmin, umin in sorted(found, key=lambda t: -t[3])[:20]:
        sc, nc = s[i] + (nl - 1) * dx / 2, n[j] + (nw - 1) * dx / 2
        lat, lon = ch.sn_to_ll(sc, nc)
        x, y, nx_, ny_ = ch.frame(sc)
        out["zones"].append({"c": [round(float(lat), 6), round(float(lon), 6)], "angle": round(math.degrees(math.atan2(-nx_, ny_)), 1),
                             "min_depth_Q95": round(hmin, 2), "min_U_Q50": round(umin, 2)})
    # regular s,n grid for the 3D view: bed, water surface and velocity at Q50 and Q95 (straightened channel)
    r1 = lambda a: [round(float(x), 2) for x in a.ravel()]
    zb_t = res["Q50"][4]
    out["grid"] = {"ns": len(s), "nn": len(n), "dx": dx, "s0": float(s[0]), "n0": float(n[0]),
                   "wet": [int(x) for x in wet.ravel()], "bed": r1(zb_t)}
    for key in ("Q50", "Q95"):
        h, U, u, v, zz = res[key]
        out["grid"][key] = {"wl": r1(np.where(wet, h + zz, zz)), "u": r1(u), "v": r1(v)}
    # best 10 x 20 m positions by margin to the criteria, min over the zone of min(depth/5, velocity/1.3);
    # >= 1 means the zone meets both. Non-overlapping, best 5.
    nl, nw = math.ceil(ZONE_L / dx - 1e-9), math.ceil(ZONE_W / dx - 1e-9)
    marg = np.where(wet, np.minimum(h95 / MIN_DEPTH, U50 / MIN_VEL), -1)
    cand = []
    for i in range(len(s) - nl + 1):
        for j in range(len(n) - nw + 1):
            m = float(marg[i:i + nl, j:j + nw].min())
            if m > 0:
                cand.append((m, i, j))
    cand.sort(reverse=True)
    taken = np.zeros_like(wet)
    out["best"] = []
    for m, i, j in cand:
        if taken[i:i + nl, j:j + nw].any():
            continue
        taken[max(0, i - nl):i + 2 * nl, max(0, j - nw):j + 2 * nw] = True
        out["best"].append({"i": i, "j": j, "li": nl, "lj": nw, "margin": round(m, 2), "ok": m >= 1,
                            "min_depth_Q95": round(float(h95[i:i + nl, j:j + nw].min()), 2),
                            "min_U_Q50": round(float(U50[i:i + nl, j:j + nw].min()), 2)})
        if len(out["best"]) == 5:
            break
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    fo = OUT_DIR / f"{site_id}.json"
    fo.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    idx = OUT_DIR / "index.json"
    lst = json.loads(idx.read_text(encoding="utf-8")) if idx.exists() else {}
    lst[site_id] = {"name": site["name"], "channel": ch.index + 1, "synthetic": out["synthetic"], "zones_ok": len(found)}
    idx.write_text(json.dumps(lst, ensure_ascii=False), encoding="utf-8")
    print(f"  -> {fo.relative_to(ROOT)}" + (f"; best zone: depth >= {best[2]:.1f} m, velocity >= {best[3]:.2f} m/s" if best else ""))
    return out


def main():
    a = sys.argv[1:]
    if len(a) < 2 or a[0] not in ("synth", "run"):
        print(__doc__)
        return
    opt = lambda k, d=None, t=str: t(a[a.index(k) + 1]) if k in a else d
    ch = opt("--channel", None, int)
    ch = ch - 1 if ch else None
    if a[0] == "synth":
        synth(a[1], ch, opt("--seed", 1, int), opt("--max-depth", None, float))
    else:
        run(a[1], ch, opt("--dx", 4.0, float))


if __name__ == "__main__":
    main()
