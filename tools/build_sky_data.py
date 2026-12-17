#!/usr/bin/env python3
"""Bygger kompakte himmeldata for frontenden fra d3-celestial (BSD-3, Olaf Frohn).

Kilder (lastes ned til data-raw/):
  https://github.com/ofrohn/d3-celestial/tree/master/data
    stars.6.json, starnames.json, constellations.json, constellations.lines.json

Utdata:
  web/public/data/stars.json          [[ra_deg, dec_deg, mag, bv, hip, name, bayer, con], ...]
  web/public/data/constellations.json {"lines": {abbr: [[[ra,dec],...],...]}, "names": {abbr: [name, ra, dec]}}
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data-raw"
OUT = ROOT / "web" / "public" / "data"
MAG_LIMIT = 6.0


def ra(lon: float) -> float:
    return round(lon % 360.0, 4)


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    stars = json.loads((RAW / "stars.6.json").read_text())
    names = json.loads((RAW / "starnames.json").read_text())

    rows = []
    for f in stars["features"]:
        mag = f["properties"]["mag"]
        if mag is None or mag > MAG_LIMIT:
            continue
        lon, dec = f["geometry"]["coordinates"]
        sid = str(f["id"])
        n = names.get(sid, {})
        bv = f["properties"].get("bv")
        try:
            bv = round(float(bv), 2)
        except (TypeError, ValueError):
            bv = 0.6
        rows.append([
            ra(lon), round(dec, 4), round(mag, 2), bv, f["id"],
            n.get("name", ""), n.get("bayer", ""), n.get("c", ""),
        ])
    rows.sort(key=lambda r: r[2])
    (OUT / "stars.json").write_text(json.dumps(rows, ensure_ascii=False, separators=(",", ":")))

    lines_src = json.loads((RAW / "constellations.lines.json").read_text())
    cons_src = json.loads((RAW / "constellations.json").read_text())
    lines = {}
    for f in lines_src["features"]:
        lines[f["id"]] = [[[ra(p[0]), round(p[1], 3)] for p in seg] for seg in f["geometry"]["coordinates"]]
    cnames = {}
    for f in cons_src["features"]:
        lon, dec = f["geometry"]["coordinates"]
        cnames[f["id"]] = [f["properties"]["name"], ra(lon), round(dec, 2)]
    (OUT / "constellations.json").write_text(
        json.dumps({"lines": lines, "names": cnames}, ensure_ascii=False, separators=(",", ":"))
    )
    print(f"stjerner: {len(rows)}  stjernebilder: {len(lines)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
