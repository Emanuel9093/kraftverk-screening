# Datakällor – genomgång och rangordning (2026-12-04)

> **Uppdatering:** alla 147 svenska JRC-kraftverk är nu med. Flödet kommer från SMHI:s öppna API för uppmätt vattenföring
> (stationer, ofta vid kraftverket, 1995–2024). Geometri och dämning kommer från SWORD v17c (`sword_EU_v17c.gpkg`, sha256 kontrollerad).
> Kör `python pipeline/build_sites.py <sökväg till sword_EU_v17c.gpkg>` och sedan `python pipeline/screening.py`.
> Resultat: 55 utanför urvalet eller utan data, 47 med dämning nedströms, 18 för långsamma och 27 osäkra (alla saknar lokalt djupunderlag → ekolod).

## Rangordning efter relevans för kriterierna

| # | Källa | Stöder | Begränsningar vi sett |
|---|---|---|---|
| 1 | **SMHI S-HYPE** (vattenwebb.smhi.se/nadia) | Q50, Q95 och varaktighetskurva, som båda kriterierna bygger på. Det enda öppna flödesunderlaget. | Modellerat dygnsflöde från 1985. Ingen korttidsreglering. Laddas ner via formulär per SUBID; vi hittade inget dokumenterat API och ingen uppslagning från koordinat till SUBID. CC BY 4.0. |
| 2 | **SWORD v17c** (zenodo.org/records/22259077) | Bredd, vattenyta + variation, lutning (per ~10 km-sträcka), noder var ~200 m, dammflaggor `obstr_type`, `lakeflag`/`type` (magasin), topologi (riktning). Ger B, S, vattenståndsvariation och dämning nedströms. | Bara älvar ≥ 30 m. Lutning på sträcknivå. Inget djup. Bara global fil (gpkg 4,2 GB, parquet 3,7 GB), ingen Europa-fil. CC BY 4.0. |
| 3 | **JRC Hydropower Database** (`data/jrc_se.csv`) | Urvalet (steg 1): 147 svenska verk. Typer: HDAM 126, HROR 19, HPHS 2. 137 verk har ≥ 10 MW. | Koordinaten pekar på stationen. **Lilla Edet, Ljusne och Forshaga saknas.** Dammhöjd saknas för 75 verk, volym för 83 och årsproduktion för 69. Inget flöde, ingen fallhöjd. Juktan står som HDAM. |
| 4 | **Copernicus EU-Hydro** | Vattenytor och nät: bredd vid utloppet och flödesriktning, med finare detalj än SWORD. | Sidan gav HTTP 503 vid kontrollen. Överlappar SWORD. Inget djup, ingen lutning. |

## Vad datan räcker till

| Behov | Underlag | Status |
|---|---|---|
| Flödesregim | S-HYPE | ✓ (modellerat) |
| Dämning nedströms | SWORD + JRC-kaskad | ✓ |
| Bredd | SWORD / EU-Hydro | ✓ (grovt för smala kanaler) |
| Lutning | SWORD / DEM | ~ |
| Vattenståndsvariation | SWORD (wse_var, SWOT-percentiler) | ~ |
| Djup i en 10 × 20 m-zon | – | ✕ ekolod |
| Hastighetsfördelning | – | ✕ ADCP |
| Tappning inom dygnet | kraftbolaget | ✕ |

Följd: utan lokal bottenprofil klassas en anläggning som högst **osäker** (kolumnen `djupdata` i `data/sites.csv`).

## Kandidater efter relevans (`data/sites.csv`)

- **A – undersök först:** nedersta verket i en stor älv, med fri sträcka nedströms. Stornorrfors, Bergeforsen, Boden, Älvkarleby, Sollefteå.
- **B – därefter:** nedersta verket men mindre flöde. Kvistforsen, Viforsen.
- **C – dämning nedströms:** Hojum, Krångede, Hammarforsen, Harsprånget, Porjus.
- **D – utanför urvalet:** Kymmen (pumpkraft), Leringsforsen (< 10 MW).

Grupperingen bygger på JRC (id, koordinat, effekt, typ) och vår egen bedömning av var verken ligger i kaskaden. Den ska kontrolleras mot SWORD:s `obstr_type`/`lakeflag`. Q50, Q95, B och S är fortfarande uppskattningar tills S-HYPE- och SWORD-data är inlästa.
