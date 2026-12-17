"""Mellomlagring av satellittbaner (CelesTrak) og offshoreinstallasjoner (Sodir)."""
from __future__ import annotations

import asyncio
import gzip
import json
import logging
import time
from pathlib import Path
from typing import Any

import httpx

from .config import Settings

log = logging.getLogger("bifrost.cache")


class FileCache:
    """Henter en ressurs, lagrer den gzippet på disk, og fornyer den etter max_age."""

    def __init__(self, path: Path, max_age_s: float):
        self.path = path
        self.max_age_s = max_age_s
        self._lock = asyncio.Lock()
        self.last_error: str | None = None

    def age(self) -> float | None:
        return time.time() - self.path.stat().st_mtime if self.path.exists() else None

    def read_gz(self) -> bytes | None:
        return self.path.read_bytes() if self.path.exists() else None

    async def get(self, fetch) -> bytes | None:
        age = self.age()
        if age is not None and age < self.max_age_s:
            return self.read_gz()
        async with self._lock:
            age = self.age()
            if age is not None and age < self.max_age_s:
                return self.read_gz()
            try:
                data = await fetch()
                self.path.parent.mkdir(parents=True, exist_ok=True)
                tmp = self.path.with_suffix(".tmp")
                tmp.write_bytes(gzip.compress(json.dumps(data, separators=(",", ":")).encode()))
                tmp.replace(self.path)
                self.last_error = None
            except Exception as e:  # noqa: BLE001 - lever gammel kopi hvis vi har en
                self.last_error = f"{type(e).__name__}: {e}"[:300]
                log.warning("kunne ikke fornye %s: %s", self.path.name, self.last_error)
            return self.read_gz()


async def fetch_tle(settings: Settings) -> list[dict[str, Any]]:
    """Henter OMM/JSON for alle grupper og slår dem sammen (unik NORAD-id)."""
    out: dict[int, dict] = {}
    headers = {"User-Agent": settings.user_agent}
    async with httpx.AsyncClient(timeout=60, headers=headers, follow_redirects=True) as client:
        for group in settings.tle_groups:
            r = await client.get(settings.celestrak_url, params={"GROUP": group, "FORMAT": "json"})
            r.raise_for_status()
            for o in r.json():
                nid = int(o["NORAD_CAT_ID"])
                if nid in out:
                    out[nid]["GROUPS"].append(group)
                else:
                    o["GROUPS"] = [group]
                    out[nid] = o
            await asyncio.sleep(1)
    if not out:
        raise RuntimeError("tomt TLE-svar")
    return list(out.values())


async def fetch_installations(settings: Settings) -> dict[str, Any]:
    """Henter innretninger fra Sodir sin OGC Feature-tjeneste som GeoJSON (med paginering)."""
    feats: list[dict] = []
    headers = {"User-Agent": settings.user_agent}
    async with httpx.AsyncClient(timeout=60, headers=headers, follow_redirects=True) as client:
        offset, page = 0, 1000
        while True:
            r = await client.get(settings.installations_url,
                                 params={"f": "json", "limit": page, "offset": offset})
            r.raise_for_status()
            js = r.json()
            batch = js.get("features", [])
            feats.extend(batch)
            if len(batch) < page:
                break
            offset += page
    keep = ("fclName", "fclKind", "fclPhase", "fclFunctions", "fclCurrentOperatorName",
            "fclBelongsToName", "fclSurface", "fclFixedOrMoveable", "fclWaterDepth",
            "fclStartupDate", "fclFactPageUrl", "fclNpdidFacility")
    slim = []
    for f in feats:
        p = f.get("properties") or {}
        g = f.get("geometry")
        if not g or g.get("type") != "Point":
            continue
        if p.get("fclSurface") not in (None, "Y"):
            continue  # hopp over havbunnsinnretninger
        if str(p.get("fclPhase", "")).upper() in ("REMOVED", "DISPOSAL COMPLETED", "ABANDONED IN PLACE"):
            continue
        slim.append({"type": "Feature", "geometry": g, "properties": {k: p.get(k) for k in keep}})
    if not slim:
        raise RuntimeError("ingen innretninger i svaret")
    return {"type": "FeatureCollection", "features": slim,
            "attribution": "Sokkeldirektoratet (NLOD)"}
