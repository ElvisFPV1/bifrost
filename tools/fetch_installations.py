#!/usr/bin/env python3
"""Henter offshoreinnretninger fra Sokkeldirektoratet (Factmaps, NLOD) og lagrer dem som statisk GeoJSON.

Kjøres i GitHub Actions ved hver bygging (og daglig), fordi Factmaps ikke tillater kall direkte fra nettleseren.
Utdata: web/public/data/installations.json
"""
import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

BASE = "https://factmaps.sodir.no/api/rest/services/Factmaps/FactMapsWGS84/OGCFeatureServer/collections/304/items"
OUT = Path(__file__).resolve().parent.parent / "web" / "public" / "data" / "installations.json"
KEEP = ("fclName", "fclKind", "fclPhase", "fclFunctions", "fclCurrentOperatorName", "fclBelongsToName",
        "fclSurface", "fclFixedOrMoveable", "fclWaterDepth", "fclStartupDate", "fclFactPageUrl", "fclNpdidFacility")
GONE = ("REMOVED", "DISPOSAL COMPLETED", "ABANDONED IN PLACE", "DECOMMISSIONED")


def get(params: dict) -> dict:
    url = BASE + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": "Bifrost (github.com/ElvisFPV1/bifrost)", "Accept": "application/geo+json, application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def main() -> int:
    feats, offset, page = [], 0, 1000
    while True:
        js = get({"f": "json", "limit": page, "offset": offset})
        batch = js.get("features", [])
        feats.extend(batch)
        if len(batch) < page:
            break
        offset += page
    out = []
    for f in feats:
        g, p = f.get("geometry"), f.get("properties") or {}
        if not g or g.get("type") != "Point":
            continue
        if p.get("fclSurface") not in (None, "Y"):
            continue  # havbunnsinnretninger er ikke synlige
        if str(p.get("fclPhase", "")).upper() in GONE:
            continue
        props = {k: p.get(k) for k in KEEP if k in p} or p
        out.append({"type": "Feature", "geometry": g, "properties": props})
    if not out:
        print("ingen innretninger funnet – beholder eventuell gammel fil", file=sys.stderr)
        return 1
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"type": "FeatureCollection", "attribution": "Sokkeldirektoratet (NLOD)", "features": out},
                              ensure_ascii=False, separators=(",", ":")))
    print(f"{len(out)} innretninger (av {len(feats)}) -> {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
