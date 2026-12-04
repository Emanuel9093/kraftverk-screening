# Hydropower outlet screening – "next measurement"

A static website (GitHub Pages) that shows every Swedish hydropower plant in the JRC database on a map,
which plants are removed at each screening step, P(suitable) from a Monte Carlo analysis and the
recommended next measurement.

Live site: https://emanuel9093.github.io/kraftverk-screening/

**The question:** within 1 km downstream of the plant outlet, is there a contiguous zone of at least
10 m × 20 m where (1) water depth is at least 5 m at low water (Q95) and (2) depth-averaged velocity
exceeds 1.3 m/s at least 50 % of the time (Q50)?

## Structure

```
data/jrc_se.csv           Swedish plants from the JRC Hydropower Database (147)
data/sites.csv            input per plant, built by build_sites.py (one row per plant)
data/manual_outlets.csv   verified outlets (jrc_id,lat,lon,comment) – click the satellite map to get a row
data/manual_widths.csv    widths measured on satellite imagery (jrc_id,dist_m,width_m,comment) – read by screening.py
data/smhi/                cached SMHI discharge series (CC BY 4.0)
data/shype/<id>.csv       optional: S-HYPE daily series from Vattenwebb (date;Q)
pipeline/config.json      criteria, uncertainty ranges, class limits
pipeline/fetch_jrc.py     downloads the Swedish plants from JRC
pipeline/build_sites.py   JRC + SWORD + SMHI -> data/sites.csv and docs/data/geometry.json
pipeline/screening.py     Manning + Monte Carlo + sensitivity -> docs/data/results.json
docs/                     the website (index.html, app.js, style.css, data/)
DATA_SOURCES.md           review and ranking of the data sources
```

## Run

```
pip install numpy
# SWORD v17c: download SWORD_v17c_gpkg.zip from https://zenodo.org/records/22259077 and unzip gpkg/sword_EU_v17c.gpkg
python pipeline/build_sites.py <path>/sword_EU_v17c.gpkg   # all 147 plants, SWORD + SMHI (cached in data/smhi/)
python pipeline/screening.py
python -m http.server 8000 -d docs                         # open http://localhost:8000
```

## Key columns in data/sites.csv

| column | meaning |
|---|---|
| id, jrc_id, name | identifiers from JRC |
| lat, lon | outlet coordinate (SWORD node below the plant's dam, or a manual outlet) |
| jrc_lat, jrc_lon | original JRC coordinate (often the dam or station) |
| capacity_mw, type | from JRC; HROR = run-of-river, HDAM = reservoir, HPHS = pumped storage |
| impounded_downstream | 1 if SWORD shows a lake/reservoir within 2 km or a dam within 15 km downstream |
| Q50, Q95 | m³/s from SMHI measured discharge 1995–2024, scaled to the plant |
| Q_rel | flow uncertainty used in the Monte Carlo (depends on how the flow was estimated) |
| B, S | channel width (m, median over 1 km) and slope (m/m) from SWORD |
| outlet_source | manual, SWORD (below own dam), or nearest SWORD point (no dam in SWORD) |
| sword_unreliable | 1 if SWORD marks the reach as unreliable (type 5/6) |
| depth_data | empty = no local bed profile, so the class is at best uncertain |
| relevance | A investigate first, B next, C impounded downstream, D outside the selection |

## Steps

1. Selection and data (type, capacity ≥ 10 MW, river in SWORD, flow available)
2. Downstream impoundment
3. Depth criterion: removed if P(h(Q95) ≥ 5 m) < 0.2 – only where a local bed profile exists
4. Velocity criterion: removed if P(v(Q50) > 1.3 m/s) < 0.2
5. Classification: P > 0.8 suitable, < 0.2 unsuitable, otherwise uncertain
6. Next measurement: first-order sensitivity index per parameter (B, S, Q, n, local depth, local velocity)

## Correcting an outlet

SWORD has no dam for about half of the plants, and some reaches are marked unreliable (type 5).
Open the plant on the website, click the real outlet on the satellite image, copy the row into
`data/manual_outlets.csv` and rerun `build_sites.py` and `screening.py`. The outlet is then snapped to
the nearest SWORD point without searching for the plant's own dam. The centreline still follows SWORD.

## Reach tools on the website

Open a plant and show its outlet on the satellite map. The panel "Reach tools" lets you:

- drag the yellow 1 km reach (or its ✥ handle) onto the river; the SWORD outlet stays as a fixed point,
  and "Copy outlet row" gives a line for `data/manual_outlets.csv`;
- measure every 100, 50, 25 or 10 m instead of the ~200 m SWORD nodes; the width is shown at each
  cross-section, interpolated between SWORD nodes, and can be set by clicking a measurement point;
- place a 10 × 20 m zone, drag it, rotate it or align it with the flow, and see whether it fits inside the reach.

Edits are kept in the browser (localStorage) per plant until they are copied into the data files:

- **Widths:** "Copy width rows" gives the rows for `data/manual_widths.csv` (replace the plant's old rows),
  then run `python pipeline/screening.py` – no SWORD file needed. `dist_m` is the distance downstream of
  the outlet along the reach. Manual widths replace SWORD nodes within 50 m; the width B is the median of
  the profile sampled every 10 m over the 1 km reach. With 3 or more manual widths the width counts as
  measured and its uncertainty drops from ±20–50 % to ±10 %.
- **Outlet:** "Copy outlet row" gives the row for `data/manual_outlets.csv`; this needs `build_sites.py`
  (and the SWORD file) followed by `screening.py`.

## Publishing

GitHub Pages is served from `main`, folder `/docs`.
