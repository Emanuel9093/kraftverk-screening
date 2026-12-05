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
data/manual_outlets.csv   optional verified outlets for build_sites.py (jrc_id,lat,lon,comment)
data/smhi/                cached SMHI discharge series (CC BY 4.0)
data/shype/<id>.csv       optional: S-HYPE daily series from Vattenwebb (date;Q)
pipeline/config.json      criteria, uncertainty ranges, class limits
pipeline/fetch_jrc.py     downloads the Swedish plants from JRC
pipeline/build_sites.py   JRC + SWORD + SMHI -> data/sites.csv and docs/data/geometry.json
pipeline/fetch_dem.py     Lantmäteriet ground model -> water-surface level and slope per cross-section (docs/data/dem_profiles.json)
pipeline/screening.py     Manning + Monte Carlo + sensitivity -> docs/data/results.json
docs/                     the website (index.html, app.js, style.css, data/)
docs/data/edits.json      edits saved from the website (moved reach, banks, zone) – read by screening.py
DATA_SOURCES.md           review and ranking of the data sources
```

## Run

```
pip install numpy
# SWORD v17c: download SWORD_v17c_gpkg.zip from https://zenodo.org/records/22259077 and unzip gpkg/sword_EU_v17c.gpkg
python pipeline/build_sites.py <path>/sword_EU_v17c.gpkg   # all 147 plants, SWORD + SMHI (cached in data/smhi/)
python pipeline/narrow_sites.py                          # rivers < 30 m (not in SWORD): line, width, flow from OSM + SMHI
python pipeline/osm_channels.py                          # automatic channels from OpenStreetMap (cached in data/osm/)
$env:LM_USER = "..."; $env:LM_PASSWORD = "..."          # Geotorget login with access to Markhöjdmodell Nedladdning
python pipeline/fetch_dem.py                             # water-surface slope per cross-section (cached in data/dem/)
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

1. Selection and data (type, river in SWORD, flow available; no capacity limit – the criteria depend on flow, not MW)
2. Downstream impoundment: a lake/dam within the backwater length ≈ 10 m / slope (1.5–15 km, from the release point; `impoundment` in config.json) removes the plant
3. Depth criterion: removed if P(depth ≥ 5 m) < 0.2 – local bed profile if any, else the more favourable of Manning and the tailrace estimate (no head: not removed, needs head data)
4. Velocity criterion: removed if P(v(Q50) > 1.3 m/s) < 0.2
5. Classification: P > 0.8 suitable, < 0.2 unsuitable, otherwise uncertain
6. Next measurement: first-order sensitivity index per parameter (B, S, Q, n, local depth, local velocity)

## Deposits beside the river (SGU)

`pipeline/fetch_sgu.py` reads the SGU soil map (jordarter 1:25 000-1:100 000, layer "Jordart, grundlager") on the
centreline and both banks at each SWORD node of the 1 km reach and writes `data/sgu_deposits.json` (every point) and
`docs/data/sgu_summary.json` (share per deposit for the website: factsheet row and table column "Bank deposit").
It shows the banks, not the bed, and has no coverage for a few northern plants. Two uses (`bed` and `soft.bed_penalty`
in config.json): where one group (coarse = bedrock/till/gravel, sand, silt/clay) is at least 60 % of the bank points, the
Monte Carlo draws Manning n from a narrower range (coarse 0.03-0.05, sand 0.02-0.035, silt/clay 0.02-0.03) instead of
0.025-0.05; and the soft score is multiplied by a bed factor 1 - 0.5 x (share of sand and silt/clay), since a bed that can
scour and fill in will not hold a 5 m deep, 1.3 m/s zone for long.

## Soft width criterion

Not a step and nothing is removed. The remaining plants are ranked by score = best-case P(suitable)
(P(depth) from step 3 × P(velocity)) × P(width ≤ 70 m), where the width is the one used in the Monte Carlo
(the zone cross-section if one is set) with its uncertainty. Plants without a tailrace estimate come last,
ordered by P(width). The limit is `soft.max_width_m` in `pipeline/config.json`. Shown in the sidebar panel
"Scoreboard" (which replaces the separate "Promising to measure" list) and in the table columns "P(width ok)" and "Soft score".

## Promising to measure (second depth estimate)

Open data cannot show a 5 m deep zone, so every site is at best uncertain. As a second, independent estimate
the screening uses the fact that a tailrace is built for the turbine flow: Q_design = P / (ρ g H η)
(P from JRC, head H from data/heads.csv (published heads), else the JRC dam height, else the SWORD water-surface drop, η = 0.9; capped at
2.5 × Q50 when the head is evidently too low), and its depth ≈ Q_design / (B · v) with v = 1–2 m/s.
Uncertain sites are ordered by P(depth ≥ 5 m) × P(velocity) in "Promising to measure" – the short list for
echo-sounder surveys or for asking the power companies for bed profiles. Correct the widths on the website
first: the estimate scales with 1/B.

## Correcting an outlet

SWORD has no dam for about half of the plants, and some reaches are marked unreliable (type 5).
Drag the reach into place on the website (see below). For a reach that SWORD gets completely wrong, a
verified outlet can also be added to `data/manual_outlets.csv` and `build_sites.py` rerun with the SWORD file;
the outlet is then snapped to the nearest SWORD point without searching for the plant's own dam.

## Narrow rivers (not in SWORD)

SWORD holds only rivers wider than about 30 m, but the team is interested in small outlets (20–30 m ideal,
at most 70 m). `pipeline/narrow_sites.py` gives these plants a river line from OpenStreetMap: the river or
canal nearest the plant, traced 4 km downstream along the waterway direction, with the width between the
mapped water edges every 50 m, a lake check and flow from an SMHI station on the same line near the plant.
The line goes into `docs/data/geometry.json` (marked `"src": "osm"`) and the rest into `data/narrow_sites.json`.
Run it after `build_sites.py`, which rewrites geometry.json.

The plants are no longer removed in step 1. With width and flow they go through the steps like the others,
with an assumed slope range (0.0005–0.01) until the ground model gives one. Without them they stay as
"Uncertain – narrow river, draw the outlet". The OSM line can be the old riverbed beside a tailrace that
OSM lacks, so check it on the satellite image and draw the outlet and banks with the reach tools.

## Satellite images from several years

On the website the "Satellite image" box under the layer buttons (shown when Satellite is on) switches between
the latest Esri image, the Esri World Imagery Wayback archive (newest release of each year since 2014, with
the date the photo at the map centre was taken; years that reuse an older photo are marked) and Sentinel-2
cloud-free summer mosaics 2016–2024 from EOX (10 m pixels, CC BY-NC-SA). A photo taken at low flow shows the
bed, the banks and the real outlet channel.

## Reach tools on the website

Everything is done on the website. Open a plant and show its outlet on the satellite map; the panel
"Reach tools" lets you:

- drag the **release point** (✥) along the river to where the water actually leaves the plant – e.g. the
  tunnel mouth far below the dam. The reach follows the SWORD centreline from there; the SWORD outlet stays
  as a fixed point. No open dataset gives the release point: JRC marks the station or dam, SWORD follows the
  old riverbed and only 14 tailraces are tagged in OpenStreetMap in Sweden;
- drag the yellow area to shift the reach sideways onto the river;
- measure every 30 m by default (or 100, 50, 25, 10 m or the SWORD nodes) instead of the ~200 m SWORD nodes, with the width shown at each cross-section;
- drag the dot at either end of a cross-section onto the bank – the other bank stays where it is – drag the
  middle dot to move the whole channel sideways, or click it to type a width;
- **+ Add channel** where the water runs in two or more channels with land between (e.g. tailrace and old
  riverbed, as below Rusfors). Each channel has its own release point and banks; click a dashed channel to edit
  it. Without flow shares the channels are assumed to have the same water level: at each cross-section the widths of
  the channels side by side are added (land excluded) and B is the median over the reach. With a share of the flow (%) per channel, each channel is assessed with
  its share and the best channel counts; channels left on auto split the rest. SWORD shows several channels in
  the reach for 27 plants – they get a warning until they are split;
- **Automatic channels:** when a plant without edits is opened, every water strip along the reach in OpenStreetMap
  (the Map layer, fetched from Overpass) becomes its own channel with banks on the water edge. Cross-sections every
  10 m are linked where their water intervals overlap; where a strip splits or merges it ends and the next strips
  start, so channels never overlap and short side channels get their own start and length. Check them against the
  satellite image and drag the banks where they differ; **Detect channels from map (OSM)** reruns it;
- place a 10 × 20 m zone, drag it, rotate it or align it with the flow, and see whether it fits inside the reach;
- **Save for everyone.** The edit is committed to `docs/data/edits.json` on GitHub with your own token
  (fine-grained, this repository only, Contents: read and write; it is kept only in your browser).
  The GitHub Action `.github/workflows/pages.yml` then reruns `screening.py` and republishes the site –
  new class and ranking appear after about 2 minutes. Unsaved changes are kept as a draft in the browser.

Reservoirs: where the SWORD reach is more than 1.8 × wider (and > 150 m) than the river 1–2.5 km further
down, `build_sites.py` treats it as the reservoir above the dam and moves the outlet to where the width drops
(Rusfors, Sveg); the site gets a warning to check it on the satellite image.

How the edits enter the screening: a moved reach moves the outlet and counts as a checked outlet (no
"SWORD has no dam" penalty). Banks set on the website replace SWORD nodes within 50 m; each bank is linear
in between, and the width B is the median over the 1 km reach sampled every 10 m. With 3 or more banks set,
the width counts as measured and its uncertainty drops to ±10 %.

Because the website commits to `main`, run `git pull` before pushing local changes.

## Publishing

GitHub Pages is built by the Action `.github/workflows/pages.yml` on every push to `main` (it reruns
`screening.py` and publishes `docs/`).

## Bed survey and flow model (`pipeline/flow_model.py`)

Echo-sounder soundings go in `data/soundings/<site_id>.csv` as `lat,lon,depth_m[,wl_m]` (depth below the water
surface at the survey). Until real surveys exist, `synth` makes a **made-up bed** in that format (deeper where the
channel is narrow, pools and riffles, a thalweg swinging across, a scour hole below the release point);
`--max-depth` scales it for scenarios.

`run` grids the soundings onto a channel-aligned grid and solves the 2D depth-averaged shallow-water equations
with finite volumes/differences (Rusanov fluxes, well-balanced bed, Manning friction) to steady state at Q95 and
Q50, adds a log-law vertical velocity profile, and searches every 10 × 20 m position for depth ≥ 5 m at Q95 and
velocity > 1.3 m/s at Q50. Output `docs/data/flow/<site_id>.json` is shown in 3D on `flow.html`: bed coloured by
depth or velocity, water surface, particles carried by the steady flow, and the five best positions.

```
python pipeline/flow_model.py synth h48 --max-depth 14
python pipeline/flow_model.py run h48
```

Limits: bends are straightened, so secondary currents are missing; with a made-up bed the result only shows the
method.
