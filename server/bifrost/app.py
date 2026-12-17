"""Bifrost API: flyhistorikk, satellittbaner, innretninger og frontenden."""
from __future__ import annotations

import asyncio
import logging
import mimetypes
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from .cache import FileCache, fetch_installations, fetch_tle
from .collector import Collector
from .config import Settings, settings as default_settings
from .db import Store

log = logging.getLogger("bifrost")
mimetypes.add_type("text/javascript", ".mjs")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
MAX_WINDOW_S = 3 * 3600


def create_app(cfg: Settings | None = None) -> FastAPI:
    cfg = cfg or default_settings
    store = Store(cfg.data_dir / "bifrost.sqlite")
    collector = Collector(cfg, store)
    tle_cache = FileCache(cfg.data_dir / "tle.json.gz", cfg.tle_refresh_h * 3600)
    inst_cache = FileCache(cfg.data_dir / "installations.json.gz", 7 * 24 * 3600)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if cfg.collector_enabled:
            collector.start()
            # Varm opp cachene i bakgrunnen
            asyncio.create_task(tle_cache.get(lambda: fetch_tle(cfg)))
            asyncio.create_task(inst_cache.get(lambda: fetch_installations(cfg)))
        yield
        if cfg.collector_enabled:
            await collector.stop()
        store.close()

    app = FastAPI(title="Bifrost", lifespan=lifespan)
    app.add_middleware(GZipMiddleware, minimum_size=2048)
    app.state.store = store
    app.state.collector = collector

    @app.get("/api/health")
    async def health():
        return {
            "time": time.time(),
            "db": await asyncio.to_thread(store.stats),
            "collector": collector.describe() if cfg.collector_enabled else "deaktivert",
            "tle_age_s": tle_cache.age(), "tle_error": tle_cache.last_error,
            "installations_age_s": inst_cache.age(), "installations_error": inst_cache.last_error,
            "history_hours": cfg.history_hours,
        }

    @app.get("/api/aircraft/samples")
    async def aircraft_samples(
        lat: float = Query(..., ge=-90, le=90),
        lon: float = Query(..., ge=-180, le=180),
        t_from: int = Query(..., alias="from"),
        t_to: int = Query(..., alias="to"),
        radius_km: float = Query(450, gt=0, le=800),
    ):
        if t_to < t_from or t_to - t_from > MAX_WINDOW_S:
            raise HTTPException(400, f"ugyldig tidsvindu (maks {MAX_WINDOW_S} s)")
        data = await asyncio.to_thread(store.samples, t_from, t_to, lat, lon, radius_km)
        data["server_time"] = time.time()
        return data

    @app.get("/api/aircraft/track/{hexid}")
    async def aircraft_track(hexid: str, t_from: int = Query(..., alias="from"),
                             t_to: int = Query(..., alias="to")):
        if not (1 <= len(hexid) <= 8) or not all(c in "0123456789abcdefABCDEF~" for c in hexid):
            raise HTTPException(400, "ugyldig hex")
        return {"hex": hexid.lower(), "fields": ["ts", "lat", "lon", "alt_ft", "gs_kt", "track"],
                "points": await asyncio.to_thread(store.track, hexid, t_from, t_to)}

    def _gz(data: bytes | None, what: str, request: Request, max_age: int) -> Response:
        if data is None:
            return JSONResponse({"error": f"{what} er ikke tilgjengelig ennå"}, status_code=503)
        headers = {"Cache-Control": f"public, max-age={max_age}", "Vary": "Accept-Encoding"}
        if "gzip" in request.headers.get("accept-encoding", ""):
            headers["Content-Encoding"] = "gzip"
            return Response(data, media_type="application/json", headers=headers)
        import gzip as _g
        return Response(_g.decompress(data), media_type="application/json", headers=headers)

    @app.get("/api/tle")
    async def tle(request: Request):
        return _gz(await tle_cache.get(lambda: fetch_tle(cfg)), "satellittdata", request, 3600)

    @app.get("/api/installations")
    async def installations(request: Request):
        return _gz(await inst_cache.get(lambda: fetch_installations(cfg)), "innretninger", request, 86400)

    # ---------- frontend ----------
    static = cfg.static_dir
    if static.exists() and (static / "index.html").exists():
        app.mount("/assets", StaticFiles(directory=static / "assets"), name="assets")
        if (static / "data").exists():
            app.mount("/data", StaticFiles(directory=static / "data"), name="data")

        @app.get("/{path:path}")
        async def spa(path: str):
            f = (static / path).resolve()
            if path and f.is_file() and static.resolve() in f.parents:
                return FileResponse(f)
            return FileResponse(static / "index.html")

    return app


app = create_app()
