"""Bygger data/sites.csv för alla svenska kraftverk i JRC.

1. Kopplar varje kraftverk till närmaste SWORD-nod och följer älven nedströms
   (förbi kraftverkets egen damm) -> utlopp, bredd B, lutning S, vattenståndsvariation,
   dämning nedströms.
2. Uppskattar Q50/Q95 från SMHI:s uppmätta dygnsvattenföring vid en station i samma
   älvsystem, skalad med kvoten av avrinningsområdenas storlek (SWORD facc).

Kör:  python pipeline/build_sites.py <sökväg till sword_EU_v17c.gpkg>
"""
from __future__ import annotations

import csv
import json
import math
import sqlite3
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
JRC_CSV = ROOT / "data" / "jrc_se.csv"
SITES_CSV = ROOT / "data" / "sites.csv"
GEOM_JSON = ROOT / "docs" / "data" / "geometry.json"
MANUAL_CSV = ROOT / "data" / "utlopp_manuellt.csv"   # jrc_id,lat,lon,kommentar
SMHI_DIR = ROOT / "data" / "smhi"
SMHI_API = "https://opendata-download-hydroobs.smhi.se/api/version/1.0/parameter/1"
BBOX = (55.0, 69.5, 10.5, 24.5)  # lat_min, lat_max, lon_min, lon_max

SNAP_MAX_M = 3000          # kraftverk -> närmaste SWORD-nod
OWN_DAM_SEARCH_M = 3000    # sök kraftverkets egen damm så här långt nedströms
WINDOW_M = 1000            # sträckan som bedöms
LAKE_NEAR_M = 2000         # sjö/magasin så här nära utloppet => dämning
DAM_NEAR_M = 15000         # nästa damm så här nära utloppet => dämning
FLOW_YEARS = (1995, 2024)  # period för varaktighetskurvan (reglerad tid)
FILL = -9999
YEARS_MS = 1104537600000   # stationen måste ha data efter 2005-01-01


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
            lst.sort(key=lambda n: -n["dist_out"])  # uppströms -> nedströms
        self.lat = np.array([n["y"] for n in self.nodes])
        self.lon = np.array([n["x"] for n in self.nodes])

    def nearest(self, lat, lon, k=1):
        d = (self.lat - lat) ** 2 + ((self.lon - lon) * math.cos(math.radians(lat))) ** 2
        idx = np.argsort(d)[:k]
        return [(self.nodes[i], hav(lat, lon, self.nodes[i]["y"], self.nodes[i]["x"])) for i in idx]

    def path_reaches(self, rid):
        """Alla sträckor från rid ned till havet (huvudfåra)."""
        if not hasattr(self, "_paths"):
            self._paths = {}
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
        """Noder nedströms från node (inklusive), upp till max_m längs dist_out."""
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
    """manual=True: (lat, lon) är ett kontrollerat utlopp – ingen sökning efter egen damm."""
    cands = sword.nearest(lat, lon, k=1)
    node, dist = cands[0]
    if dist > SNAP_MAX_M:
        return {"sword_status": f"ingen SWORD-älv inom {SNAP_MAX_M / 1000:.0f} km (älven < 30 m bred?)"}
    path = sword.downstream(node, OWN_DAM_SEARCH_M + WINDOW_M + DAM_NEAR_M)
    if not path:
        return {"sword_status": "ingen nedströmsväg i SWORD"}
    # kraftverkets egen damm: första hindret nära startpunkten; utloppet = första noden efter det
    start, dam_found = 0, False
    for i, n in enumerate(path):
        if manual:
            break
        if node["dist_out"] - n["dist_out"] > OWN_DAM_SEARCH_M:
            break
        if is_obstruction(n, sword):
            start, dam_found = i + 1, True
            while start < len(path) and is_obstruction(path[start], sword):
                start += 1
            break
    if start >= len(path):
        return {"sword_status": "utloppet ligger vid SWORD-nätets slut"}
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
    S_swot = float(np.median(swot)) if swot else None  # endast som jämförelse: orimliga värden förekommer
    S = min(max(S_dem, 1e-5), 0.02) if S_dem is not None else None
    names = [n["river_name"] for n in window if n["river_name"] and n["river_name"] != "NODATA"]
    return {
        "sword_status": "ok",
        "utlopp_kalla": "manuellt" if manual else ("SWORD (efter egen damm)" if dam_found else "närmaste SWORD-punkt (ingen damm i SWORD)"),
        "sword_typ": sword.reaches.get(outlet["reach_id"], {}).get("type"),
        "sword_opalitlig": int(any(sword.reaches.get(r, {}).get("type") in (5, 6) for r in reach_ids)),
        "sword_node": outlet["node_id"],
        "sword_snap_m": round(dist),
        "utlopp_lat": round(outlet["y"], 5),
        "utlopp_lon": round(outlet["x"], 5),
        "utlopp_fran_snap_m": round(node["dist_out"] - d_out),
        "facc_km2": outlet["facc"],
        "network": outlet["network"],
        "B": round(float(np.median(widths)), 1) if widths else None,
        "B_max": max((n["max_width"] or 0) for n in window) or None,
        "n_kanaler": max((n["n_chan_max"] or 1) for n in window),
        "S": S if S and S > 0 else 1e-5,
        "S_kalla": "MERIT DEM (SWORD)" if S_dem else "saknas",
        "S_swot": S_swot,
        "path": sword.path_reaches(outlet["reach_id"]),
        "S_dem": S_dem,
        "wse_range_swot_m": round(float(np.median(wse_range)), 2) if wse_range else None,
        "sjo_inom_m": round(lake) if lake is not None else ("0" if lake_in_window else None),
        "damm_inom_m": round(dam) if dam is not None else None,
        "dammning_nedstroms": int(lake is not None or lake_in_window or dam is not None),
        "sword_alv": names[0] if names else "",
        "geom": {
            "snap": [round(node["y"], 5), round(node["x"], 5)],
            "fore": [[round(n["y"], 5), round(n["x"], 5)] for n in path[:start + 1]],
            "window": [[round(n["y"], 5), round(n["x"], 5), round(n["width"] or 0, 1)] for n in window],
            "next": [[round(n["y"], 5), round(n["x"], 5)] for n in path[start:]
                     if WINDOW_M <= d_out - n["dist_out"] <= WINDOW_M + 3000],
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
        time.sleep(0.5)  # snällt mot API:et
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
    """Stationer som ligger på en SWORD-älv med rimligt lika avrinningsområde."""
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
            out.append({"id": s["id"], "namn": s["name"], "alv": s.get("catchmentName", ""), "area_smhi": area,
                        "facc": best[0]["facc"], "network": best[0]["network"], "lat": lat, "lon": lon,
                        "reach_id": best[0]["reach_id"], "path": set(sword.path_reaches(best[0]["reach_id"])),
                        "aktiv": s.get("active", False)})
    return out


def pick_station(site, stations):
    """Station på samma flodväg (upp- eller nedströms) med avrinningsområde inom faktor 2."""
    site_path = set(site["path"])
    same = [s for s in stations
            if (s["reach_id"] in site_path or site["path"][0] in s["path"])
            and 0.5 <= site["facc_km2"] / s["facc"] <= 2.0]
    if not same:
        return None
    return min(same, key=lambda s: (abs(math.log(site["facc_km2"] / s["facc"])),
                                    hav(site["utlopp_lat"], site["utlopp_lon"], s["lat"], s["lon"])))


def station_at_plant(lat, lon, site, all_stations):
    """SMHI-station vid själva kraftverket (inom 3 km, ofta 'X KRV'), med stort avrinningsområde."""
    best = None
    for s in all_stations:
        d = min(hav(lat, lon, s["latitude"], s["longitude"]),
                hav(site["utlopp_lat"], site["utlopp_lon"], s["latitude"], s["longitude"]))
        if (d <= 3000 and (s.get("catchmentSize") or 0) > 200 and (s.get("to") or 0) > YEARS_MS
                and (best is None or d < best[1])):
            best = (s, d)
    if not best:
        return None
    s = best[0]
    return {"id": s["id"], "namn": s["name"], "alv": s.get("catchmentName", ""), "facc": site["facc_km2"]}


def pick_station_path(site, stations):
    """Som pick_station men utan gräns för skalningen."""
    site_path = set(site["path"])
    same = [s for s in stations if (s["reach_id"] in site_path or site["path"][0] in s["path"])
            and 0.2 <= site["facc_km2"] / s["facc"] <= 5]
    return min(same, key=lambda s: abs(math.log(site["facc_km2"] / s["facc"])), default=None)


def pick_station_regional(site, stations):
    """Närmaste station med avrinningsområde inom faktor 2 (specifik avrinning)."""
    ok = [s for s in stations if 0.5 <= site["facc_km2"] / s["facc"] <= 2]
    return min(ok, key=lambda s: hav(site["utlopp_lat"], site["utlopp_lon"], s["lat"], s["lon"]), default=None)


def clean_name(raw):
    """'Harsprånget Harspranget G1 - Harspranget' -> 'Harsprånget'."""
    import unicodedata
    norm = lambda w: unicodedata.normalize("NFKD", w).encode("ascii", "ignore").decode().lower()
    name = raw.split(" Hydro")[0].strip()
    words = name.split()
    if len(words) > 1 and norm(words[1]) == norm(words[0]):
        return words[0]
    return name


# ------------------------------------------------------------------ main
def main():
    gpkg = sys.argv[1]
    print("Läser SWORD ...")
    sword = Sword(gpkg)
    print(f"  {len(sword.nodes)} noder i Sverige-boxen")
    all_stations = smhi_stations()
    stations = snap_stations(sword, all_stations)
    print(f"  {len(stations)} SMHI-stationer kopplade till SWORD")
    with JRC_CSV.open(encoding="utf-8") as f:
        jrc = list(csv.DictReader(f))

    rows, used, geometry = [], {}, {}
    manual = {}
    if MANUAL_CSV.exists():
        with MANUAL_CSV.open(encoding="utf-8") as f:
            for m in csv.DictReader(f):
                if m.get("lat") and m.get("lon"):
                    manual[m["jrc_id"].strip()] = (float(m["lat"]), float(m["lon"]))
        print(f"  {len(manual)} manuellt kontrollerade utlopp")
    for j in jrc:
        lat, lon = float(j["lat"]), float(j["lon"])
        man = manual.get(j["id"])
        a = analyse_site(sword, man[0], man[1], manual=True) if man else analyse_site(sword, lat, lon)
        st, q50, q95, qsrc, qrel, qniva = None, None, None, "saknas", None, ""
        if a.get("sword_status") == "ok" and a.get("facc_km2"):
            near = station_at_plant(lat, lon, a, all_stations)
            for niva, finder in (("station vid kraftverket", lambda *_: near), ("samma älv", pick_station), ("samma älv, stor skalning", pick_station_path),
                                 ("regional (specifik avrinning)", pick_station_regional)):
                st = finder(a, stations)
                if not st:
                    continue
                if st["id"] not in used:
                    used[st["id"]] = smhi_series(st["id"])
                ser = used[st["id"]]
                if len(ser) < 365 * 5:
                    continue
                k = 1.0 if niva == "station vid kraftverket" else a["facc_km2"] / st["facc"]
                q50, q95 = float(np.percentile(ser, 50)) * k, float(np.percentile(ser, 5)) * k
                qsrc = f"SMHI {st['namn']} ({st['id']}) × {k:.2f}"
                qniva = niva
                qrel = 0.10 if niva == "station vid kraftverket" else 0.15 if niva == "samma älv" and 0.8 <= k <= 1.25 else 0.25 if niva.startswith("samma") else 0.40
                break
        free = a.get("dammning_nedstroms") == 0
        if j["type"] not in ("HROR", "HDAM") or float(j["installed_capacity_MW"] or 0) < 10:
            rel, motiv = "D", "Utanför urvalet (typ eller effekt)"
        elif a.get("sword_status") != "ok":
            rel, motiv = "D", "Saknar geometri: älven finns inte i SWORD (< 30 m bred)"
        elif not free:
            rel, motiv = "C", "SWORD visar sjö/magasin eller damm strax nedströms"
        elif q50 and q50 >= 150:
            rel, motiv = "A", f"Fri sträcka nedströms och stort flöde (Q50 ≈ {q50:.0f} m³/s)"
        else:
            rel, motiv = "B", "Fri sträcka nedströms men litet eller okänt flöde"
        name = clean_name(j["name"])
        if a.get("geom"):
            geometry[j["id"].lower()] = {**a["geom"], "jrc": [lat, lon]}
        rows.append({
            "id": j["id"].lower(), "jrc_id": j["id"], "namn": name, "alv": a.get("sword_alv") or (st["alv"].title() if st else ""),
            "lat": a.get("utlopp_lat", lat), "lon": a.get("utlopp_lon", lon), "jrc_lat": lat, "jrc_lon": lon,
            "effekt_mw": float(j["installed_capacity_MW"] or 0), "typ": j["type"],
            "dammning_nedstroms": a.get("dammning_nedstroms", ""),
            "Q50": round(q50, 1) if q50 is not None else "", "Q95": round(q95, 1) if q95 is not None else "",
            "B": a.get("B") or "", "S": a.get("S") or "",
            "kalla": "SWORD+SMHI" if q50 is not None and a.get("B") else "ofullstandig",
            "flode_kalla": qsrc, "S_kalla": a.get("S_kalla", ""),
            "sword_status": a.get("sword_status", ""), "sword_node": a.get("sword_node", ""),
            "facc_km2": a.get("facc_km2", ""), "B_max": a.get("B_max", ""), "n_kanaler": a.get("n_kanaler", ""),
            "wse_range_swot_m": a.get("wse_range_swot_m", ""), "sjo_inom_m": a.get("sjo_inom_m", ""),
            "damm_inom_m": a.get("damm_inom_m", ""), "utlopp_fran_snap_m": a.get("utlopp_fran_snap_m", ""),
            "utlopp_kalla": a.get("utlopp_kalla", ""), "sword_typ": a.get("sword_typ", ""),
            "sword_opalitlig": a.get("sword_opalitlig", ""),
            "djupdata": "", "Q_rel": qrel or "", "flode_niva": qniva,
            "relevans": rel, "relevans_motiv": motiv,
            "kommentar": ("JRC-koordinaten flyttad till SWORD-utloppet; kontrollera på flygfoto"
                          if a.get("sword_status") == "ok" else a.get("sword_status", "")),
        })

    GEOM_JSON.write_text(json.dumps(geometry, separators=(",", ":")), encoding="utf-8")
    with SITES_CSV.open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=rows[0].keys(), lineterminator="\n")
        w.writeheader()
        w.writerows(rows)
    ok = sum(r["sword_status"] == "ok" for r in rows)
    qok = sum(r["Q50"] != "" for r in rows)
    print(f"{len(rows)} kraftverk -> {SITES_CSV.relative_to(ROOT)}: SWORD ok {ok}, flöde {qok}, "
          f"dämning {sum(r['dammning_nedstroms'] == 1 for r in rows)}, stationer hämtade {len(used)}")


if __name__ == "__main__":
    main()
