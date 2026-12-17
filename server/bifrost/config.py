"""Innstillinger, styrt med miljøvariabler (se .env.example)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _env(name: str, default: str) -> str:
    return os.environ.get(name, default)


# Sirkler (lat, lon, radius i nautiske mil, maks 250) som dekker fastlandet,
# Nordsjøen, Norskehavet, Barentshavet og Svalbard. Overlapp er bevisst.
DEFAULT_AREAS: list[tuple[float, float, int]] = [
    (57.5, 3.0, 200),    # sørlige Nordsjøen (Ekofisk-området)
    (59.5, 6.5, 200),    # Sørlandet/Vestlandet sør, Oslo
    (60.5, 2.5, 200),    # nordlige Nordsjøen (Oseberg/Troll/Snorre)
    (60.5, 11.0, 200),   # Østlandet
    (63.0, 5.0, 220),    # Haltenbanken/Norskehavet sør
    (63.5, 11.5, 200),   # Trøndelag
    (66.5, 8.0, 230),    # Norskehavet nord, Helgeland
    (68.5, 15.5, 220),   # Nordland/Lofoten
    (70.0, 22.0, 230),   # Troms/Finnmark vest
    (70.5, 29.0, 200),   # Finnmark øst
    (72.5, 21.0, 250),   # Barentshavet (Goliat/Johan Castberg)
    (78.0, 16.0, 250),   # Svalbard
]


def _parse_areas(raw: str) -> list[tuple[float, float, int]]:
    out = []
    for part in raw.split(";"):
        part = part.strip()
        if not part:
            continue
        lat, lon, r = part.split(",")
        out.append((float(lat), float(lon), min(250, int(float(r)))))
    return out


@dataclass
class Settings:
    data_dir: Path = field(default_factory=lambda: Path(_env("BIFROST_DATA_DIR", "./data")))
    static_dir: Path = field(default_factory=lambda: Path(_env("BIFROST_STATIC_DIR", "../web/dist")))
    # ADS-B-kilder i prioritert rekkefølge. Alle bruker samme v2-format (/point/lat/lon/radius_nm).
    adsb_sources: list[str] = field(default_factory=lambda: [
        s.strip() for s in _env(
            "BIFROST_ADSB_SOURCES",
            "https://api.adsb.lol/v2,https://api.airplanes.live/v2,https://opendata.adsb.fi/api/v2",
        ).split(",") if s.strip()
    ])
    # adsb.fi bruker /lat/{lat}/lon/{lon}/dist/{nm} i stedet for /point/...
    poll_interval_s: float = field(default_factory=lambda: float(_env("BIFROST_POLL_INTERVAL", "15")))
    request_spacing_s: float = field(default_factory=lambda: float(_env("BIFROST_REQUEST_SPACING", "1.1")))
    history_hours: float = field(default_factory=lambda: float(_env("BIFROST_HISTORY_HOURS", "24")))
    areas: list[tuple[float, float, int]] = field(default_factory=lambda: (
        _parse_areas(os.environ["BIFROST_AREAS"]) if os.environ.get("BIFROST_AREAS") else list(DEFAULT_AREAS)
    ))
    collector_enabled: bool = field(default_factory=lambda: _env("BIFROST_COLLECTOR", "1") == "1")
    celestrak_url: str = field(default_factory=lambda: _env(
        "BIFROST_CELESTRAK_URL", "https://celestrak.org/NORAD/elements/gp.php"))
    tle_groups: list[str] = field(default_factory=lambda: [
        g.strip() for g in _env("BIFROST_TLE_GROUPS", "visual,stations,starlink,oneweb").split(",") if g.strip()
    ])
    tle_refresh_h: float = field(default_factory=lambda: float(_env("BIFROST_TLE_REFRESH_H", "6")))
    installations_url: str = field(default_factory=lambda: _env(
        "BIFROST_INSTALLATIONS_URL",
        "https://factmaps.sodir.no/api/rest/services/Factmaps/FactMapsWGS84/OGCFeatureServer/collections/304/items",
    ))
    user_agent: str = field(default_factory=lambda: _env(
        "BIFROST_USER_AGENT", "Bifrost/0.1 (privat himmelkart, ikke-kommersielt)"))


settings = Settings()
