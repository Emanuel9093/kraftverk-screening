# Data sources – review and ranking

All 147 Swedish hydropower plants in JRC are included. Flow comes from SMHI's open API for measured
discharge (stations, often at the plant itself, 1995–2024). Geometry and impoundment come from SWORD v17c
(`sword_EU_v17c.gpkg`, sha256 verified against the Zenodo record).

Run `python pipeline/build_sites.py <path to sword_EU_v17c.gpkg>` and then `python pipeline/screening.py`.

Current result: 55 outside the selection or without data, 47 impounded downstream, 18 too slow and
27 uncertain (all lack local depth data → echo sounder as next measurement).

## Ranking by relevance for the criteria

| # | Source | Supports | Limitations we found |
|---|---|---|---|
| 1 | **SMHI measured discharge** (opendata-download-hydroobs.smhi.se) | Q50, Q95 and the flow duration curve, which both criteria depend on. Measured, not modelled. 697 stations with catchment area; many are at the plants ("KRV"). | Daily values miss short-term regulation. Some plants have no usable station, so the flow is scaled from another station. A station may measure spill in the natural channel rather than the release. CC BY 4.0. |
| 1b | **SMHI S-HYPE** (vattenwebb.smhi.se/nadia) | Modelled daily flow per sub-catchment since 1985 – a cross-check where no station exists. | Model. Downloaded through a form per SUBID; we found no documented API and no lookup from coordinate to SUBID. Not used automatically. |
| 2 | **SWORD v17c** (zenodo.org/records/22259077) | Width, water-surface elevation and its variation, slope (per ~10 km reach), nodes every ~200 m, dam flags `obstr_type`, `lakeflag`/`type` (reservoir), topology (direction). Gives B, S, water-level variation and downstream impoundment. | Only rivers ≥ 30 m wide (51 of 147 plants are not covered). Slope at reach level. No depth. Dams missing for about half the plants. Some reaches are marked unreliable (type 5) with the centreline off by ~100 m. Only a global file (gpkg 4.2 GB). CC BY 4.0. |
| 3 | **JRC Hydropower Database** (`data/jrc_se.csv`) | The selection (step 1): 147 Swedish plants. Types: HDAM 126, HROR 19, HPHS 2. 137 plants are ≥ 10 MW. | The coordinate points to the station or dam. **Lilla Edet, Ljusne and Forshaga are missing.** Dam height is missing for 75 plants, volume for 83 and annual generation for 69. No flow, no head. Juktan is listed as HDAM. |
| 3b | **Lantmäteriet Markhöjdmodell, grid 1 m** (STAC: api.lantmateriet.se/stac-hojd/v1, collection `dtm-cog`) | Water-surface level along every channel on the survey day (laser does not reach the bed), so the water-surface slope S per cross-section over a 200 m window instead of one 90 m MERIT value per reach. Survey date and height uncertainty (about 0.1 m) per area in the tile metadata. | The level is for one unknown flow on the survey day. Lakes and still water are set to one level. The fall over 30 m is within the noise, so slope needs ~200 m. Data needs a Geotorget account with access to Markhöjdmodell Nedladdning (open data); the search and metadata are public. |
| 4 | **Copernicus EU-Hydro** | Water surfaces and network: width at the outlet and flow direction, with finer detail than SWORD. | The site returned HTTP 503 when we checked. Overlaps SWORD. No depth, no slope. |

## What the data can support

| Need | Source | Status |
|---|---|---|
| Flow regime | SMHI stations (S-HYPE as cross-check) | ✓ measured, scaled |
| Downstream impoundment | SWORD + JRC cascade | ✓ |
| Width | SWORD / EU-Hydro | ✓ coarse for narrow channels |
| Slope | Lantmäteriet ground model (water surface on the survey day), else SWORD/MERIT | ✓ per cross-section where fetched |
| Water-level variation | SWORD (wse_var, SWOT percentiles) | ~ |
| Depth in a 10 × 20 m zone | – | ✕ echo sounder |
| Velocity distribution | – | ✕ ADCP |
| Within-day release | power company | ✕ |

Consequence: without a local bed profile a site is classed as at best **uncertain** (column `depth_data` in `data/sites.csv`).

## Relevance groups (automatic, in `data/sites.csv`)

- **A – investigate first:** free-flowing reach downstream and large flow (Q50 ≥ 150 m³/s).
- **B – next:** free-flowing reach downstream but smaller or unknown flow.
- **C – impounded downstream:** SWORD shows a lake/reservoir within 2 km or a dam within 15 km.
- **D – outside the selection:** pumped storage, below 10 MW, or the river is not in SWORD.

The automatic impoundment check can miss cases (for example Krångede, where Gammelänge lies downstream
but is not flagged), so the top of the list should be checked on aerial imagery.
