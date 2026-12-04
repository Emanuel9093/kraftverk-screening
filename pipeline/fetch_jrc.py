"""Downloads the JRC Hydropower Database and saves the Swedish plants to data/jrc_se.csv.

Source: https://github.com/energy-modelling-toolkit/hydro-power-database
Run:    python pipeline/fetch_jrc.py
Then run pipeline/build_sites.py to add SWORD geometry and SMHI flow for every plant.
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
        raise SystemExit("No Swedish rows found – check the column names in the source file.")
    rows.sort(key=lambda r: -float(r["installed_capacity_MW"] or 0))
    with OUT.open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=rows[0].keys(), lineterminator="\n")
        w.writeheader()
        w.writerows(rows)
    print(f"{len(rows)} Swedish plants -> {OUT}")


if __name__ == "__main__":
    main()
