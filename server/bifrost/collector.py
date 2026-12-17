"""Henter ADS-B-data fra åpne kilder og lagrer dem i Store."""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field

import httpx

from .config import Settings
from .db import Store

log = logging.getLogger("bifrost.collector")


def point_url(base: str, lat: float, lon: float, radius_nm: int) -> str:
    base = base.rstrip("/")
    if "adsb.fi" in base:
        return f"{base}/lat/{lat:.4f}/lon/{lon:.4f}/dist/{radius_nm}"
    return f"{base}/point/{lat:.4f}/{lon:.4f}/{radius_nm}"


def parse_response(js: dict) -> tuple[float, list[dict]]:
    """Returnerer (tidspunkt i unix-sek, liste med fly) fra et v2-lignende svar."""
    raw = js.get("now") or js.get("ctime")
    try:
        now_s = float(raw)
        if now_s > 1e11:  # millisekunder
            now_s /= 1000.0
    except (TypeError, ValueError):
        now_s = time.time()
    # Upålitelig klokke hos kilden? Bruk vår egen hvis avviket er stort.
    if abs(now_s - time.time()) > 300:
        now_s = time.time()
    ac = js.get("ac")
    if ac is None:
        ac = js.get("aircraft", [])
    return now_s, ac or []


@dataclass
class SourceStatus:
    ok: int = 0
    errors: int = 0
    last_error: str | None = None
    last_ok: float | None = None


@dataclass
class Collector:
    settings: Settings
    store: Store
    status: dict[str, SourceStatus] = field(default_factory=dict)
    last_cycle: float | None = None
    last_cycle_aircraft: int = 0
    _task: asyncio.Task | None = None
    _stop: asyncio.Event = field(default_factory=asyncio.Event)

    async def fetch_area(self, client: httpx.AsyncClient, lat: float, lon: float, r: int) -> list[dict] | None:
        for base in self.settings.adsb_sources:
            st = self.status.setdefault(base, SourceStatus())
            try:
                resp = await client.get(point_url(base, lat, lon, r))
                if resp.status_code == 429:
                    raise httpx.HTTPStatusError("429 rate limit", request=resp.request, response=resp)
                resp.raise_for_status()
                now_s, ac = parse_response(resp.json())
                self.store.ingest(now_s, ac)
                st.ok += 1
                st.last_ok = time.time()
                return ac
            except Exception as e:  # noqa: BLE001 - prøv neste kilde
                st.errors += 1
                st.last_error = f"{type(e).__name__}: {e}"[:300]
                log.warning("kilde %s feilet for (%s,%s): %s", base, lat, lon, st.last_error)
        return None

    async def run_cycle(self, client: httpx.AsyncClient) -> int:
        seen: set[str] = set()
        for i, (lat, lon, r) in enumerate(self.settings.areas):
            if self._stop.is_set():
                break
            ac = await self.fetch_area(client, lat, lon, r)
            if ac:
                seen.update(str(a.get("hex", "")).lower() for a in ac)
            if i < len(self.settings.areas) - 1:
                await asyncio.sleep(self.settings.request_spacing_s)
        self.last_cycle = time.time()
        self.last_cycle_aircraft = len(seen)
        return len(seen)

    async def run(self) -> None:
        headers = {"User-Agent": self.settings.user_agent, "Accept": "application/json"}
        last_prune = 0.0
        async with httpx.AsyncClient(timeout=15, headers=headers, follow_redirects=True) as client:
            while not self._stop.is_set():
                start = time.monotonic()
                try:
                    await self.run_cycle(client)
                except Exception:  # noqa: BLE001
                    log.exception("syklus feilet")
                if time.time() - last_prune > 600:
                    cutoff = time.time() - self.settings.history_hours * 3600
                    n = await asyncio.to_thread(self.store.prune, cutoff)
                    log.info("slettet %d gamle posisjoner", n)
                    last_prune = time.time()
                wait = max(0.5, self.settings.poll_interval_s - (time.monotonic() - start))
                try:
                    await asyncio.wait_for(self._stop.wait(), timeout=wait)
                except asyncio.TimeoutError:
                    pass

    def start(self) -> None:
        self._task = asyncio.create_task(self.run(), name="adsb-collector")

    async def stop(self) -> None:
        self._stop.set()
        if self._task:
            await self._task

    def describe(self) -> dict:
        return {
            "last_cycle": self.last_cycle,
            "aircraft_last_cycle": self.last_cycle_aircraft,
            "sources": {k: vars(v) for k, v in self.status.items()},
        }
