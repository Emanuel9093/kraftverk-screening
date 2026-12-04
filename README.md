# Screening av kraftverksutlopp – "nästa mätning"

Statisk hemsida (GitHub Pages) som visar svenska vattenkraftverk på en karta, vilka som
sorteras bort i varje steg, P(lämplig) från Monte Carlo och rekommenderad nästa mätning.

## Struktur

```
data/sites.csv          indata per anläggning (en rad per kraftverk)
data/shype/<id>.csv     valfritt: S-HYPE-dygnsserie från Vattenwebb (datum;Q)
pipeline/config.json    kriterier, osäkerhetsintervall, klassgränser
pipeline/screening.py   beräkningen -> docs/data/results.json
pipeline/fetch_jrc.py   hämtar svenska kraftverk ur JRC Hydropower Database
pipeline/build_sites.py JRC + SWORD + SMHI -> data/sites.csv
data/smhi/              cachade SMHI-serier (CC BY 4.0)
data/utlopp_manuellt.csv kontrollerade utlopp (jrc_id,lat,lon,kommentar) – klicka på satellitkartan för att få en rad
docs/                   hemsidan (index.html, app.js, style.css, data/results.json)
```

## Kör

```
pip install numpy
# SWORD v17c: ladda ner SWORD_v17c_gpkg.zip från https://zenodo.org/records/22259077 och packa upp gpkg/sword_EU_v17c.gpkg
python pipeline/build_sites.py <sökväg>/sword_EU_v17c.gpkg   # alla 147 kraftverk, SWORD + SMHI (cachas i data/smhi/)
python pipeline/screening.py
python -m http.server 8000 -d docs     # öppna http://localhost:8000
```

## Kolumner i data/sites.csv

| kolumn | betydelse |
|---|---|
| id | unikt id, också filnamn för S-HYPE-serien |
| lat, lon | utloppets koordinat (JRC pekar ofta på dammen – kontrollera på flygfoto) |
| effekt_mw, typ | ur JRC; typ ROR = strömkraft, HDAM = magasin, HPHS = pumpkraft |
| dammning_nedstroms | 1 om nästa magasin börjar direkt nedströms |
| Q50, Q95 | m³/s; skrivs över om data/shype/<id>.csv finns |
| B | fårans bredd vid utloppet (m), EU-Hydro/Sentinel-2 |
| S | lutning (m/m), Copernicus DEM/Lantmäteriet |
| kalla | `uppskattning` visar demobannern på sidan |

## Stegen

1. Urval ur JRC (typ, minsta effekt)
2. Dämning nedströms
3. Djupkriterium: bort om P(h(Q95) ≥ 5 m) < 0,2
4. Hastighetskriterium: bort om P(v(Q50) > 1,3 m/s) < 0,2
5. Klassning: P > 0,8 lämplig, < 0,2 olämplig, annars osäker
6. Nästa mätning: förstaordningens känslighetsindex per parameter (B, S, Q, n)

## Publicera på GitHub Pages

Pusha repot och välj *Settings → Pages → Deploy from branch → main, /docs*.

## Rätta ett utlopp

SWORD saknar dammen för ungefär hälften av kraftverken, och vissa sträckor är märkta som opålitliga (type 5).
Öppna kraftverket på sidan, klicka på det verkliga utloppet i satellitbilden, kopiera raden till
`data/utlopp_manuellt.csv` och kör `build_sites.py` + `screening.py` igen. Utloppet kopplas då till närmaste
SWORD-punkt utan sökning efter egen damm. Mittlinjen följer fortfarande SWORD.
