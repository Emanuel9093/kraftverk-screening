"""Hämtar JRC Hydropower Database och sparar de svenska kraftverken i data/jrc_se.csv.

Källa: https://github.com/energy-modelling-toolkit/hydro-power-database
Kör:   python pipeline/fetch_jrc.py
Raderna i jrc_se.csv kan sedan kopieras in i data/sites.csv (komplettera Q50, Q95, B, S,
dammning_nedstroms och flytta koordinaten till utloppet efter kontroll på flygfoto).
"""
import csv
import io
import urllib.request
from pathlib import Path

URL = ("https://raw.githubusercontent.com/energy-modelling-toolkit/hydro-power-database/"
       "master/data/jrc-hydro-power-plant-database.csv")
OUT = Path(__file__).resolve().parent.parent / "data" / "jrc_se.csv"


def main():
    text = urllib.request.urlopen(URL, timeout=60).read().decode("utf-8")
    rows = [r for r in csv.DictReader(io.StringIO(text)) if r.get("country_code") == "SE"]
    if not rows:
        raise SystemExit("Inga svenska rader hittades – kontrollera kolumnnamnen i källfilen.")
    with OUT.open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=rows[0].keys())
        w.writeheader()
        w.writerows(rows)
    print(f"{len(rows)} svenska kraftverk -> {OUT}")


if __name__ == "__main__":
    main()
