"""Screening av vattenkraftverk med Monte Carlo och "nästa mätning".

Läser data/sites.csv (+ valfria S-HYPE-serier i data/shype/<id>.csv),
kör stegen i trattmodellen och skriver docs/data/results.json som hemsidan läser.

Kör:  python pipeline/screening.py
"""
from __future__ import annotations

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

PARAMS = ["B", "S", "Q", "n", "kh", "kv"]
NASTA_MATNING = {
    "B": "Ekolod eller ADCP-mätning av bottenprofilen (djup/bredd)",
    "S": "Vattenytans lutning med GNSS (eller SWOT-satellit)",
    "Q": "Tappningsdata från kraftbolaget",
    "n": "ADCP-mätning av hastighetsfältet (lokal hastighet)",
    "kh": "Ekolod/multibeam: finns en 10 × 20 m-zon djupare än medeldjupet?",
    "kv": "ADCP-mätning av hastighetsfältet i den djupaste fåran",
}
STEG = [
    {"nr": 1, "namn": "Urval och data", "beskrivning": "Alla 147 svenska kraftverk i JRC. Bort: pumpkraft, under 10 MW, älv som saknas i SWORD (< 30 m bred) eller saknat flöde."},
    {"nr": 2, "namn": "Dämning nedströms", "beskrivning": "SWORD visar sjö/magasin inom 2 km eller damm inom 15 km nedströms utloppet: djupt men långsamt, Manning med terränglutning gäller inte."},
    {"nr": 3, "namn": "Djupkriterium", "beskrivning": "Bortsorteras om P(h(Q95) ≥ 5 m) < 0,2 – men bara där lokal bottenprofil finns. Utan djupdata kan kriteriet inte avgöras och anläggningen går vidare som osäker."},
    {"nr": 4, "namn": "Hastighetskriterium", "beskrivning": "Bortsorteras om P(v(Q50) > 1,3 m/s) < 0,2."},
    {"nr": 5, "namn": "Klassning", "beskrivning": "P(lämplig) > 0,8 lämplig, < 0,2 olämplig, däremellan osäker. Saknas lokalt djupunderlag blir klassen högst osäker."},
    {"nr": 6, "namn": "Nästa mätning", "beskrivning": "Känslighetsanalys för osäkra anläggningar pekar ut mätningen."},
]


# ---------------------------------------------------------------- hydraulik
def manning_q(h, B, S, n):
    """Flöde i rektangulär fåra enligt Manning."""
    A = B * h
    R = A / (B + 2 * h)
    return (1.0 / n) * A * R ** (2.0 / 3.0) * np.sqrt(S)


def solve_depth(Q, B, S, n, iters=60):
    """Löser h ur Mannings ekvation med bisektion (vektoriserad)."""
    Q, B, S, n = np.broadcast_arrays(*(np.asarray(x, dtype=float) for x in (Q, B, S, n)))
    lo = np.full(Q.shape, 1e-4)
    hi = np.full(Q.shape, 200.0)
    for _ in range(iters):
        mid = 0.5 * (lo + hi)
        too_small = manning_q(mid, B, S, n) < Q
        lo = np.where(too_small, mid, lo)
        hi = np.where(too_small, hi, mid)
    return 0.5 * (lo + hi)


# ---------------------------------------------------------------- flöde
def read_series(path: Path) -> np.ndarray | None:
    """Läser en S-HYPE/Vattenwebb-export: sista talet på varje rad tolkas som Q."""
    if not path.exists():
        return None
    vals = []
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        nums = re.findall(r"-?\d+(?:[.,]\d+)?", line.split(";")[-1] if ";" in line else line.split(",")[-1])
        if nums and re.match(r"^\s*\d{4}-\d{2}-\d{2}", line):
            vals.append(float(nums[-1].replace(",", ".")))
    return np.array(vals) if vals else None


def duration_curve(site, series):
    """Varaktighetskurva: (överskridandeandel %, Q). Lognormal approximation om serie saknas."""
    ps = list(range(1, 100, 2))
    if series is not None:
        qs = [float(np.percentile(series, 100 - p)) for p in ps]
        return ps, qs, "S-HYPE"
    q50, q95 = site["Q50"], site["Q95"]
    sigma = (math.log(q50) - math.log(q95)) / NormalDist().inv_cdf(0.95)
    qs = [math.exp(math.log(q50) + sigma * NormalDist().inv_cdf(1 - p / 100)) for p in ps]
    return ps, qs, "approximation (lognormal genom Q50 och Q95)"


# ---------------------------------------------------------------- känslighet
def first_order_index(x, y, bins=20):
    """Andel av Var(Y) som försvinner om x vore känd exakt: Var(E[Y|x]) / Var(Y)."""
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
    u = dict(CONFIG["osakerhet"])
    if site.get("Q_rel"):
        u["Q_rel"] = site["Q_rel"]
    if site.get("B_rel"):
        u["B_rel"] = site["B_rel"]
    N = CONFIG["n_draws"]
    draws = {
        "n": rng.uniform(*u["n"], N),
        "B": site["B"] * rng.uniform(1 - u["B_rel"], 1 + u["B_rel"], N),
        "S": site["S"] * rng.uniform(1 - u["S_rel"], 1 + u["S_rel"], N),
        "Q": rng.uniform(1 - u["Q_rel"], 1 + u["Q_rel"], N),  # gemensam faktor för Q50 och Q95
        # lokal zon (10 x 20 m) i djupaste fåran jämfört med tvärsnittets medelvärde
        "kh": rng.uniform(*u["k_djup"], N),
        "kv": rng.uniform(*u["k_hastighet"], N),
    }
    h95 = solve_depth(site["Q95"] * draws["Q"], draws["B"], draws["S"], draws["n"]) * draws["kh"]
    h50 = solve_depth(site["Q50"] * draws["Q"], draws["B"], draws["S"], draws["n"])
    v50 = site["Q50"] * draws["Q"] / (draws["B"] * h50) * draws["kv"]

    k = CONFIG["kriterier"]
    ok_h = h95 >= k["min_djup_m"]
    ok_v = v50 > k["min_hastighet_ms"]
    ok = (ok_h & ok_v).astype(float)

    # Känslighet på "klarar båda"; om utfallet saknar spridning används hastighetskriteriet.
    y = ok if ok.var() > 0 else ok_v.astype(float)
    sens = {p: first_order_index(draws[p], y) for p in PARAMS}
    tot = sum(sens.values())
    n_mid = sum(CONFIG["osakerhet"]["n"]) / 2
    h95_nom = float(solve_depth(site["Q95"], site["B"], site["S"], n_mid))
    h50_nom = float(solve_depth(site["Q50"], site["B"], site["S"], n_mid))
    return {
        "P_djup": float(ok_h.mean()),
        "P_hastighet": float(ok_v.mean()),
        "P_lamplig": float(ok.mean()),
        "h95_nominell": h95_nom,
        "v50_nominell": site["Q50"] / (site["B"] * h50_nom),
        "h95_p05_p95": [float(np.percentile(h95, 5)), float(np.percentile(h95, 95))],
        "v50_p05_p95": [float(np.percentile(v50, 5)), float(np.percentile(v50, 95))],
        "kanslighet": {p: (sens[p] / tot if tot > 0 else 0.0) for p in PARAMS},
        "kanslighet_ra": sens,
        "kanslighet_avser": "båda kriterierna" if ok.var() > 0 else "hastighetskriteriet",
    }


def klass(p):
    g = CONFIG["klassgranser"]
    return "lamplig" if p > g["lamplig"] else "olamplig" if p < g["olamplig"] else "osaker"


# ---------------------------------------------------------------- huvudflöde
def load_sites():
    with SITES_CSV.open(encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    for r in rows:
        for key in ("lat", "lon", "effekt_mw", "Q50", "Q95", "B", "S", "Q_rel"):
            v = (r.get(key) or "").strip()
            r[key] = float(v) if v else None
        r["dammning_nedstroms"] = r["dammning_nedstroms"].strip() == "1"
        r["djupdata"] = (r.get("djupdata") or "").strip()
    return rows


def main():
    rng = np.random.default_rng(CONFIG["seed"])
    out_sites = []
    s1 = CONFIG["steg1"]
    cut = CONFIG["bortsortering_per_kriterium"]

    for site in load_sites():
        series = read_series(SHYPE_DIR / f"{site['id']}.csv")
        if series is not None:
            site["Q50"] = float(np.percentile(series, 50))
            site["Q95"] = float(np.percentile(series, 5))
            site["kalla_flode"] = "S-HYPE"
        else:
            site["kalla_flode"] = site.get("flode_kalla") or site.get("kalla", "")
        # osäkrare geometri där SWORD-läget är opålitligt eller utloppet inte är verifierat
        geo_flags = int(site.get("sword_opalitlig") == "1") + int(site.get("utlopp_kalla", "").startswith("närmaste"))
        site["B_rel"] = CONFIG["osakerhet"]["B_rel"] + 0.15 * geo_flags if site.get("utlopp_kalla") != "manuellt" else None
        has_data = all(site[k] for k in ("Q50", "B", "S")) and site["Q95"] is not None
        if has_data:
            site["Q95"] = max(site["Q95"], 0.01)
            ps, qs, dc_src = duration_curve(site, series)
            mc = monte_carlo(site, rng)
        else:
            ps, qs, dc_src, mc = [], [], "", None

        if site["typ"] not in s1["tillatna_typer"] or site["effekt_mw"] < s1["min_effekt_mw"]:
            steg, k, skal = 1, "ej_bedomd", f"Typ {site['typ']}, {site['effekt_mw']:.0f} MW utanför urvalet"
        elif site.get("sword_status", "ok") != "ok":
            steg, k, skal = 1, "ej_bedomd", f"Saknar geometri: {site['sword_status']}"
        elif not has_data:
            steg, k, skal = 1, "ej_bedomd", "Saknar flöde (ingen användbar SMHI-station)"
        elif site["dammning_nedstroms"]:
            steg, k, skal = 2, "olamplig", "Magasin direkt nedströms (dämning)"
        elif site["djupdata"] and mc["P_djup"] < cut:
            steg, k, skal = 3, "olamplig", f"P(djup) = {mc['P_djup']:.2f}"
        elif mc["P_hastighet"] < cut:
            steg, k, skal = 4, "olamplig", f"P(hastighet) = {mc['P_hastighet']:.2f}"
        elif not site["djupdata"]:
            # Utan lokalt djupunderlag kan djupkriteriet inte avgöras: klassas som osäker.
            steg, k = None, "osaker"
            skal = (f"P(hastighet) = {mc['P_hastighet']:.2f}; djupet saknar lokalt underlag "
                    f"(Manning ger medeldjup {mc['h95_nominell']:.1f} m vid Q95 över hela bredden)")
        else:
            steg, k = None, klass(mc["P_lamplig"])
            skal = f"P(lämplig) = {mc['P_lamplig']:.2f}"

        nasta = None
        if mc is None:
            pass
        elif k == "osaker" and not site["djupdata"]:
            nasta = {"parameter": "kh", "matning": NASTA_MATNING["kh"],
                     "darfor": "Djupkriteriet kan inte bedömas utan bottenprofil."}
        elif k == "osaker":
            dom = max(mc["kanslighet"], key=mc["kanslighet"].get)
            nasta = {"parameter": dom, "matning": NASTA_MATNING[dom],
                     "darfor": "Störst andel av osäkerheten i känslighetsanalysen."}
        if nasta and mc:
            ranked_par = sorted((p for p in PARAMS if p != nasta["parameter"]),
                                key=lambda p: -mc["kanslighet"][p])
            if mc["kanslighet"][ranked_par[0]] > 0:
                nasta["darefter"] = {"parameter": ranked_par[0], "matning": NASTA_MATNING[ranked_par[0]]}

        varningar = []
        if site.get("utlopp_kalla", "").startswith("närmaste"):
            varningar.append("SWORD saknar kraftverkets damm – utloppet är bara närmaste SWORD-punkt till JRC-koordinaten. Kontrollera på satellitbilden och rätta i data/utlopp_manuellt.csv.")
        if site.get("sword_opalitlig") == "1":
            varningar.append("SWORD märker sträckan som opålitlig (type 5/6) – mittlinje och bredd kan ligga 100 m eller mer fel.")
        if site.get("sword_typ") == "3":
            varningar.append("SWORD klassar sträckan som sjö på älven – djupt men troligen långsamt.")
        if site["S"] and site["S"] >= 0.01:
            varningar.append("Mycket brant sträcka i SWORD – utloppet kan ligga i en tunnel/kanal medan SWORD följer en torrlagd naturfåra.")
        if site["Q95"] is not None and site["Q50"] and site["Q95"] < 0.05 * site["Q50"]:
            varningar.append("Q95 nära noll – stationen kan mäta spill i naturfåran, inte tappningen.")
        if site.get("flode_niva", "").startswith("regional"):
            varningar.append("Flödet skattat från station i annat älvsystem (specifik avrinning).")
        out_sites.append({
            "varningar": varningar,
            **{key: site[key] for key in ("id", "namn", "alv", "lat", "lon", "effekt_mw", "typ",
                                           "dammning_nedstroms", "Q50", "Q95", "B", "S", "kommentar",
                                           "jrc_id", "relevans", "relevans_motiv", "djupdata")},
            "djup_underlag": "lokal bottenprofil" if site["djupdata"] else "saknas (endast Manning)",
            **{key: site.get(key, "") for key in ("flode_kalla", "flode_niva", "S_kalla", "wse_range_swot_m",
                                                   "sjo_inom_m", "damm_inom_m", "facc_km2", "n_kanaler",
                                                   "jrc_lat", "jrc_lon", "sword_status", "utlopp_kalla",
                                                   "sword_opalitlig", "sword_typ")},
            "B_rel": site.get("B_rel"),
            "kalla_flode": site["kalla_flode"],
            "bortsorterad_i_steg": steg,
            "klass": k,
            "skal": skal,
            "nasta_matning": nasta,
            "mc": mc,
            "varaktighet": {"overskridande_pct": ps, "Q": qs, "kalla": dc_src},
        })

    # Ranking "vart åker vi först?": kvarvarande anläggningar, lämpliga och osäkra efter P
    rank_order = {"lamplig": 0, "osaker": 1}
    ranked = sorted((s for s in out_sites if s["klass"] in rank_order),
                    key=lambda s: (rank_order[s["klass"]], len(s["varningar"]), -round(s["mc"]["P_lamplig"], 2),
                                   s["mc"]["P_hastighet"] < 0.5, -s["mc"]["h95_nominell"]))
    for i, s in enumerate(ranked, 1):
        s["rank"] = i

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({
        "genererad": date.today().isoformat(),
        "config": CONFIG,
        "steg": STEG,
        "nasta_matning_karta": NASTA_MATNING,
        "sites": out_sites,
    }, ensure_ascii=False, indent=1), encoding="utf-8")

    print(f"{len(out_sites)} anläggningar -> {OUT.relative_to(ROOT)}")
    for s in out_sites:
        print(f"  {s['namn']:<28} steg={s['bortsorterad_i_steg'] or '-':<2} {s['klass']:<10} {s['skal']}"
              + (f"  -> {s['nasta_matning']['parameter']}" if s["nasta_matning"] else "")) if s["klass"] in ("osaker", "lamplig") else None
    import collections
    print(collections.Counter((s["bortsorterad_i_steg"], s["klass"]) for s in out_sites))


if __name__ == "__main__":
    main()
