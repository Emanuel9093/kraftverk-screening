"""Builds data/sites.csv for every Swedish hydropower plant in JRC.

1. Snaps each plant to the nearest SWORD node and follows the river downstream
   (past the plant's own dam) -> outlet, width B, slope S, water-level variation,
   downstream impoundment.
2. Estimates Q50/Q95 from SMHI's measured daily discharge at a station on the same
   river, scaled by the ratio of catchment areas (SWORD facc).

Run:  python pipeline/build_sites.py <path to sword_EU_v17c.gpkg>
"""
from __future__ import annotations

import csv
import json
import math
import sqlite3
import sys
import time
import unicodedata
import urllib.request
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
JRC_CSV = ROOT / "data" / "jrc_se.csv"
SITES_CSV = ROOT / "data" / "sites.csv"
GEOM_JSON = ROOT / "docs" / "data" / "geometry.json"
MANUAL_CSV = ROOT / "data" / "manual_outlets.csv"   # jrc_id,lat,lon,comment
SMHI_DIR = ROOT / "data" / "smhi"
SMHI_API = "https://opendata-download-hydroobs.smhi.se/api/version/1.0/parameter/1"
BBOX = (55.0, 69.5, 10.5, 24.5)  # lat_min, lat_max, lon_min, lon_max

SNAP_MAX_M = 3000          # plant -> nearest SWORD node
OWN_DAM_SEARCH_M = 3000    # search for the plant's own dam this far downstream
WINDOW_M = 1000            # the reach that is assessed
LAKE_NEAR_M = 2000         # lake/reservoir this close to the outlet => impounded
DAM_NEAR_M = 15000         # next dam this close to the outlet => impounded
RESERVOIR_RATIO = 1.8      # reach median width > this × the width 1–2.5 km further down => reservoir above the dam
RESERVOIR_MIN_W = 150      # ... and wider than this (m)
RESERVOIR_SEARCH_M = 2500  # look this far for the width drop at the dam
FLOW_YEARS = (1995, 2024)  # period for the duration curve (regulated era)
FILL = -9999
YEARS_MS = 1104537600000   # station must have data after 2005-01-01


def hav(lat1, lon1, lat2, lon2):
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


# ------------------------------------------------------------------ SWORD
class Sword:
    def __init__(self, gpkg):
        c = sqlite3.connect(gpkg)
        lat0, lat1, lon0, lon1 = BBOX
        q = "where y between ? and ? and x between ? and ?"
        ncols = ["node_id", "x", "y", "reach_id", "width", "max_width", "wse", "wse_var", "facc", "dist_out",
                 "lakeflag", "obstr_type", "n_chan_max", "network", "wse_obs_p10", "wse_obs_p90", "river_name"]
        rcols = ["reach_id", "slope", "type", "lakeflag", "obstr_type", "rch_id_dn_main", "rch_id_dn_1",
                 "reach_length", "slope_obs_p50", "slope_obs_reliable", "low_slope_flag", "river_name"]
        self.nodes = [dict(zip(ncols, r)) for r in c.execute(f"select {','.join(ncols)} from nodes {q}", (lat0, lat1, lon0, lon1))]
        self.reaches = {r[0]: dict(zip(rcols, r)) for r in c.execute(f"select {','.join(rcols)} from reaches", ())}
        self.by_reach = {}
        for n in self.nodes:
            self.by_reach.setdefault(n["reach_id"], []).append(n)
        for lst in self.by_reach.values():
            lst.sort(key=lambda n: -n["dist_out"])  # upstream -> downstream
        self.lat = np.array([n["y"] for n in self.nodes])
        self.lon = np.array([n["x"] for n in self.nodes])
        self._paths = {}

    def nearest(self, lat, lon, k=1):
        d = (self.lat - lat) ** 2 + ((self.lon - lon) * math.cos(math.radians(lat))) ** 2
        idx = np.argsort(d)[:k]
        return [(self.nodes[i], hav(lat, lon, self.nodes[i]["y"], self.nodes[i]["x"])) for i in idx]

    def path_reaches(self, rid):
        """All reaches from rid down to the sea (main channel)."""
        if rid in self._paths:
            return self._paths[rid]
        out, seen, cur = [], set(), rid
        while cur and cur != FILL and cur not in seen:
            seen.add(cur)
            out.append(cur)
            r = self.reaches.get(cur, {})
            cur = r.get("rch_id_dn_main") or r.get("rch_id_dn_1")
        self._paths[rid] = out
        return out

    def downstream(self, node, max_m):
        """Nodes downstream of node (inclusive), up to max_m along dist_out."""
        out, d0 = [], node["dist_out"]
        rid, seen = node["reach_id"], set()
        while rid and rid not in seen and rid in self.by_reach:
            seen.add(rid)
            for n in self.by_reach[rid]:
                if n["dist_out"] <= d0 + 1 and d0 - n["dist_out"] <= max_m:
                    out.append(n)
            if out and d0 - out[-1]["dist_out"] >= max_m:
                break
            r = self.reaches.get(rid, {})
            nxt = r.get("rch_id_dn_main") or r.get("rch_id_dn_1")
            rid = nxt if nxt and nxt != FILL else None
        return out


def is_obstruction(n, sword):
    r = sword.reaches.get(n["reach_id"], {})
    return n["obstr_type"] in (1, 2, 3) or r.get("type") == 4


def is_lake(n, sword):
    r = sword.reaches.get(n["reach_id"], {})
    return n["lakeflag"] == 1 or r.get("type") == 3


def analyse_site(sword, lat, lon, manual=False):
    """manual=True: (lat, lon) is a verified outlet – no search for the plant's own dam."""
    node, dist = sword.nearest(lat, lon, k=1)[0]
    if dist > SNAP_MAX_M:
        return {"sword_status": f"no SWORD river within {SNAP_MAX_M / 1000:.0f} km (river < 30 m wide?)"}
    path = sword.downstream(node, OWN_DAM_SEARCH_M + WINDOW_M + DAM_NEAR_M)
    if not path:
        return {"sword_status": "no downstream path in SWORD"}
    # the plant's own dam: first obstruction near the start point; outlet = first node after it
    start, dam_found = 0, False
    for i, n in enumerate(path):
        if manual or node["dist_out"] - n["dist_out"] > OWN_DAM_SEARCH_M:
            break
        if is_obstruction(n, sword):
            start, dam_found = i + 1, True
            while start < len(path) and is_obstruction(path[start], sword):
                start += 1
            break
    if start >= len(path):
        return {"sword_status": "outlet lies at the end of the SWORD network"}
    # A reach much wider than the river further down lies in the reservoir above the dam (SWORD often has no
    # dam flag there): move the outlet to where the width drops and stays down.
    reservoir = ""
    if not manual:
        d0 = path[start]["dist_out"]
        ahead = [n for n in path[start:] if d0 - n["dist_out"] <= 4000]
        w = [n["width"] or 0 for n in ahead]
        dd = [d0 - n["dist_out"] for n in ahead]
        win = [x for x, d in zip(w, dd) if d <= WINDOW_M and x > 0]
        dn = [x for x, d in zip(w, dd) if WINDOW_M < d <= RESERVOIR_SEARCH_M and x > 0]
        if win and dn and np.median(win) > max(RESERVOIR_RATIO * np.median(dn), RESERVOIR_MIN_W):
            lim = 1.5 * float(np.median(dn))
            drop = next((i for i in range(len(ahead) - 2)
                         if dd[i] <= RESERVOIR_SEARCH_M and all(0 < w[i + j] <= lim for j in range(3))), None)
            if drop:
                start += drop
                reservoir = f"moved {dd[drop]:.0f} m past a reservoir (SWORD width drops from {np.median(win):.0f} to {np.median(dn):.0f} m)"
            else:
                reservoir = f"reach looks like a reservoir (SWORD width {np.median(win):.0f} m vs {np.median(dn):.0f} m further down)"
    outlet = path[start]
    d_out = outlet["dist_out"]
    window = [n for n in path[start:] if d_out - n["dist_out"] <= WINDOW_M]
    beyond = [n for n in path[start:] if d_out - n["dist_out"] > 0]
    lake = next((d_out - n["dist_out"] for n in beyond if is_lake(n, sword) and d_out - n["dist_out"] <= LAKE_NEAR_M), None)
    dam = next((d_out - n["dist_out"] for n in beyond if is_obstruction(n, sword) and d_out - n["dist_out"] <= DAM_NEAR_M), None)
    lake_in_window = any(is_lake(n, sword) for n in window)

    widths = [n["width"] for n in window if n["width"] and n["width"] > 0]
    reach_ids = list(dict.fromkeys(n["reach_id"] for n in window))
    slopes = [sword.reaches[r]["slope"] for r in reach_ids if r in sword.reaches and sword.reaches[r]["slope"] not in (None, FILL)]
    swot = [sword.reaches[r]["slope_obs_p50"] for r in reach_ids
            if r in sword.reaches and sword.reaches[r]["slope_obs_reliable"] == 1 and (sword.reaches[r]["slope_obs_p50"] or 0) > 0]
    wse_range = [n["wse_obs_p90"] - n["wse_obs_p10"] for n in window
                 if n["wse_obs_p90"] not in (None, FILL) and n["wse_obs_p10"] not in (None, FILL)]
    S_dem = max(float(np.median(slopes)), 0.0) / 1000 if slopes else None   # m/km -> m/m
    S_swot = float(np.median(swot)) if swot else None  # comparison only: implausible values occur
    S = min(max(S_dem, 1e-5), 0.02) if S_dem is not None else None
    # head: highest SWORD water surface upstream near the plant (reservoir) minus the water surface at the outlet
    ok = lambda v: v is not None and v != FILL and v > -100
    up = [n["wse"] for n, dd in sword.nearest(lat, lon, k=60)
          if dd <= 3000 and n["network"] == node["network"] and n["dist_out"] >= node["dist_out"] - 1 and ok(n["wse"])]
    down = [n["wse"] for n in window[:3] if ok(n["wse"])]
    head_sword = round(max(up) - float(np.median(down)), 1) if up and down else None
    names = [n["river_name"] for n in window if n["river_name"] and n["river_name"] != "NODATA"]
    return {
        "sword_status": "ok",
        "outlet_source": "manual" if manual else ("SWORD, " + reservoir if reservoir.startswith("moved") else
                          "SWORD (below own dam)" if dam_found else "nearest SWORD point (no dam in SWORD)"),
        "reservoir_flag": reservoir,
        "sword_type": sword.reaches.get(outlet["reach_id"], {}).get("type"),
        "sword_unreliable": int(any(sword.reaches.get(r, {}).get("type") in (5, 6) for r in reach_ids)),
        "sword_node": outlet["node_id"],
        "outlet_lat": round(outlet["y"], 5),
        "outlet_lon": round(outlet["x"], 5),
        "outlet_from_snap_m": round(node["dist_out"] - d_out),
        "head_sword_m": head_sword,
        "facc_km2": outlet["facc"],
        "network": outlet["network"],
        "B": round(float(np.median(widths)), 1) if widths else None,
        "B_max": max((n["max_width"] or 0) for n in window) or None,
        "n_channels": max((n["n_chan_max"] or 1) for n in window),
        "S": S if S and S > 0 else 1e-5,
        "S_source": "MERIT DEM (SWORD)" if S_dem else "missing",
        "S_swot": S_swot,
        "path": sword.path_reaches(outlet["reach_id"]),
        "wse_range_swot_m": round(float(np.median(wse_range)), 2) if wse_range else None,
        "lake_within_m": round(lake) if lake is not None else ("0" if lake_in_window else None),
        "dam_within_m": round(dam) if dam is not None else None,
        "impounded_downstream": int(lake is not None or lake_in_window or dam is not None),
        "sword_river": names[0] if names else "",
        "geom": {
            "snap": [round(node["y"], 5), round(node["x"], 5)],
            "fore": [[round(n["y"], 5), round(n["x"], 5), round(n["width"] or 0, 1)] for n in path[:start + 1]],
            "window": [[round(n["y"], 5), round(n["x"], 5), round(n["width"] or 0, 1)] for n in window],
            "next": [[round(n["y"], 5), round(n["x"], 5), round(n["width"] or 0, 1)] for n in path[start:]
                     if WINDOW_M < d_out - n["dist_out"] <= WINDOW_M + 3000],
        },
    }


# ------------------------------------------------------------------ SMHI
def http_json(url):
    with urllib.request.urlopen(url, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def smhi_stations():
    SMHI_DIR.mkdir(parents=True, exist_ok=True)
    f = SMHI_DIR / "stations.json"
    if not f.exists():
        f.write_text(json.dumps(http_json(SMHI_API + ".json")["station"], ensure_ascii=False), encoding="utf-8")
    return json.loads(f.read_text(encoding="utf-8"))


def smhi_series(sid):
    f = SMHI_DIR / f"{sid}.csv"
    if not f.exists():
        url = f"{SMHI_API}/station/{sid}/period/corrected-archive/data.csv"
        with urllib.request.urlopen(url, timeout=120) as r:
            f.write_bytes(r.read())
        time.sleep(0.5)  # be gentle with the API
    vals = []
    for line in f.read_text(encoding="utf-8-sig", errors="ignore").splitlines():
        p = line.split(";")
        if len(p) >= 2 and len(p[0]) == 10 and p[0][4] == "-":
            try:
                y = int(p[0][:4])
                if FLOW_YEARS[0] <= y <= FLOW_YEARS[1]:
                    vals.append(float(p[1]))
            except ValueError:
                pass
    return np.array(vals)


def snap_stations(sword, stations):
    """Stations that lie on a SWORD river with a reasonably similar catchment area."""
    out = []
    for s in stations:
        lat, lon, area = s["latitude"], s["longitude"], s.get("catchmentSize") or 0
        if not (BBOX[0] <= lat <= BBOX[1] and BBOX[2] <= lon <= BBOX[3]) or area <= 0 or (s.get("to") or 0) < YEARS_MS:
            continue
        best = None
        for n, d in sword.nearest(lat, lon, k=15):
            if d > 2000 or not n["facc"] or n["facc"] <= 0:
                continue
            ratio = n["facc"] / area
            if 1 / 3 <= ratio <= 3.0 and (best is None or abs(math.log(ratio)) < abs(math.log(best[0]["facc"] / area))):
                best = (n, d)
        if best:
            out.append({"id": s["id"], "name": s["name"], "river": s.get("catchmentName", ""), "area_smhi": area,
                        "facc": best[0]["facc"], "network": best[0]["network"], "lat": lat, "lon": lon,
                        "reach_id": best[0]["reach_id"], "path": set(sword.path_reaches(best[0]["reach_id"]))})
    return out


def pick_station(site, stations):
    """Station on the same river path (up- or downstream) with catchment area within a factor of 2."""
    site_path = set(site["path"])
    same = [s for s in stations
            if (s["reach_id"] in site_path or site["path"][0] in s["path"])
            and 0.5 <= site["facc_km2"] / s["facc"] <= 2.0]
    if not same:
        return None
    return min(same, key=lambda s: (abs(math.log(site["facc_km2"] / s["facc"])),
                                    hav(site["outlet_lat"], site["outlet_lon"], s["lat"], s["lon"])))


def station_at_plant(lat, lon, site, all_stations):
    """SMHI station at the plant itself (within 3 km, often named 'X KRV'), with a large catchment."""
    best = None
    for s in all_stations:
        d = min(hav(lat, lon, s["latitude"], s["longitude"]),
                hav(site["outlet_lat"], site["outlet_lon"], s["latitude"], s["longitude"]))
        if (d <= 3000 and (s.get("catchmentSize") or 0) > 200 and (s.get("to") or 0) > YEARS_MS
                and (best is None or d < best[1])):
            best = (s, d)
    if not best:
        return None
    s = best[0]
    return {"id": s["id"], "name": s["name"], "river": s.get("catchmentName", ""), "facc": site["facc_km2"]}


def pick_station_path(site, stations):
    """Like pick_station but allowing larger scaling (factor 0.2–5)."""
    site_path = set(site["path"])
    same = [s for s in stations if (s["reach_id"] in site_path or site["path"][0] in s["path"])
            and 0.2 <= site["facc_km2"] / s["facc"] <= 5]
    return min(same, key=lambda s: abs(math.log(site["facc_km2"] / s["facc"])), default=None)


def pick_station_regional(site, stations):
    """Nearest station with catchment area within a factor of 2 (specific runoff)."""
    ok = [s for s in stations if 0.5 <= site["facc_km2"] / s["facc"] <= 2]
    return min(ok, key=lambda s: hav(site["outlet_lat"], site["outlet_lon"], s["lat"], s["lon"]), default=None)


def clean_name(raw):
    """'Harsprånget Harspranget G1 - Harspranget' -> 'Harsprånget'."""
    norm = lambda w: unicodedata.normalize("NFKD", w).encode("ascii", "ignore").decode().lower()
    name = raw.split(" Hydro")[0].strip()
    words = name.split()
    if len(words) > 1 and norm(words[1]) == norm(words[0]):
        return words[0]
    return name


# ------------------------------------------------------------------ main
FLOW_FINDERS = [
    ("station at the plant", None),
    ("same river", pick_station),
    ("same river, large scaling", pick_station_path),
    ("regional (specific runoff)", pick_station_regional),
]


def main():
    gpkg = sys.argv[1]
    print("Reading SWORD ...")
    sword = Sword(gpkg)
    print(f"  {len(sword.nodes)} nodes in the Sweden box")
    all_stations = smhi_stations()
    stations = snap_stations(sword, all_stations)
    print(f"  {len(stations)} SMHI stations snapped to SWORD")
    with JRC_CSV.open(encoding="utf-8") as f:
        jrc = list(csv.DictReader(f))

    manual = {}
    if MANUAL_CSV.exists():
        with MANUAL_CSV.open(encoding="utf-8") as f:
            for m in csv.DictReader(f):
                if m.get("lat") and m.get("lon"):
                    manual[m["jrc_id"].strip()] = (float(m["lat"]), float(m["lon"]))
        print(f"  {len(manual)} manually verified outlets")

    rows, used, geometry = [], {}, {}
    for j in jrc:
        lat, lon = float(j["lat"]), float(j["lon"])
        man = manual.get(j["id"])
        a = analyse_site(sword, man[0], man[1], manual=True) if man else analyse_site(sword, lat, lon)
        st, q50, q95, qsrc, qrel, qlevel = None, None, None, "missing", None, ""
        if a.get("sword_status") == "ok" and a.get("facc_km2"):
            near = station_at_plant(lat, lon, a, all_stations)
            for level, finder in FLOW_FINDERS:
                st = near if finder is None else finder(a, stations)
                if not st:
                    continue
                if st["id"] not in used:
                    used[st["id"]] = smhi_series(st["id"])
                ser = used[st["id"]]
                if len(ser) < 365 * 5:
                    continue
                k = 1.0 if finder is None else a["facc_km2"] / st["facc"]
                q50, q95 = float(np.percentile(ser, 50)) * k, float(np.percentile(ser, 5)) * k
                qsrc = f"SMHI {st['name']} ({st['id']}) × {k:.2f}"
                qlevel = level
                qrel = (0.10 if finder is None else 0.15 if level == "same river" and 0.8 <= k <= 1.25
                        else 0.25 if level.startswith("same") else 0.40)
                break
        free = a.get("impounded_downstream") == 0
        if j["type"] not in ("HROR", "HDAM") or float(j["installed_capacity_MW"] or 0) < 10:
            rel, why = "D", "Outside the selection (type or capacity)"
        elif a.get("sword_status") != "ok":
            rel, why = "D", "No geometry: the river is not in SWORD (< 30 m wide)"
        elif not free:
            rel, why = "C", "SWORD shows a lake/reservoir or dam just downstream"
        elif q50 and q50 >= 150:
            rel, why = "A", f"Free-flowing reach downstream and large flow (Q50 ≈ {q50:.0f} m³/s)"
        else:
            rel, why = "B", "Free-flowing reach downstream but small or unknown flow"
        if a.get("geom"):
            geometry[j["id"].lower()] = {**a["geom"], "jrc": [lat, lon]}
        rows.append({
            "id": j["id"].lower(), "jrc_id": j["id"], "name": clean_name(j["name"]),
            "river": a.get("sword_river") or (st["river"].title() if st else ""),
            "lat": a.get("outlet_lat", lat), "lon": a.get("outlet_lon", lon), "jrc_lat": lat, "jrc_lon": lon,
            "capacity_mw": float(j["installed_capacity_MW"] or 0), "type": j["type"],
            "impounded_downstream": a.get("impounded_downstream", ""),
            "Q50": round(q50, 1) if q50 is not None else "", "Q95": round(q95, 1) if q95 is not None else "",
            "B": a.get("B") or "", "S": a.get("S") or "",
            "source": "SWORD+SMHI" if q50 is not None and a.get("B") else "incomplete",
            "flow_source": qsrc, "S_source": a.get("S_source", ""),
            "sword_status": a.get("sword_status", ""), "sword_node": a.get("sword_node", ""),
            "facc_km2": a.get("facc_km2", ""),
            "head_sword_m": a.get("head_sword_m") if a.get("head_sword_m") is not None else "",
            "dam_height_m": j.get("dam_height_m") if j.get("dam_height_m") not in (None, "nan") else "",
            "annual_gwh": j.get("avg_annual_generation_GWh") if j.get("avg_annual_generation_GWh") not in (None, "nan") else "", "B_max": a.get("B_max", ""), "n_channels": a.get("n_channels", ""),
            "wse_range_swot_m": a.get("wse_range_swot_m", ""), "lake_within_m": a.get("lake_within_m", ""),
            "dam_within_m": a.get("dam_within_m", ""), "outlet_from_snap_m": a.get("outlet_from_snap_m", ""),
            "outlet_source": a.get("outlet_source", ""), "sword_type": a.get("sword_type", ""),
            "sword_unreliable": a.get("sword_unreliable", ""), "reservoir_flag": a.get("reservoir_flag", ""),
            "depth_data": "", "Q_rel": qrel or "", "flow_level": qlevel,
            "relevance": rel, "relevance_reason": why,
            "comment": ("JRC coordinate moved to the SWORD outlet; check on aerial imagery"
                        if a.get("sword_status") == "ok" else a.get("sword_status", "")),
        })

    GEOM_JSON.write_text(json.dumps(geometry, separators=(",", ":")), encoding="utf-8")
    with SITES_CSV.open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=rows[0].keys(), lineterminator="\n")
        w.writeheader()
        w.writerows(rows)
    ok = sum(r["sword_status"] == "ok" for r in rows)
    qok = sum(r["Q50"] != "" for r in rows)
    print(f"{len(rows)} plants -> {SITES_CSV.relative_to(ROOT)}: SWORD ok {ok}, flow {qok}, "
          f"impounded {sum(r['impounded_downstream'] == 1 for r in rows)}, stations fetched {len(used)}")


if __name__ == "__main__":
    main()
