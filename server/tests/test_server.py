import asyncio
import gzip
import json
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from bifrost.cache import FileCache
from bifrost.collector import Collector, parse_response, point_url
from bifrost.config import Settings
from bifrost.db import Store
from bifrost.app import create_app


def ac(hexid, lat, lon, alt=35000, seen_pos=1.0, **kw):
    d = {"hex": hexid, "lat": lat, "lon": lon, "alt_baro": alt, "alt_geom": alt + 200 if isinstance(alt, int) else None,
         "gs": 450.0, "track": 90.0, "flight": "SAS123  ", "r": "LN-RKF", "t": "A20N", "seen_pos": seen_pos,
         "type": "adsb_icao"}
    d.update(kw)
    return d


@pytest.fixture
def cfg(tmp_path):
    s = Settings()
    s.data_dir = tmp_path
    s.static_dir = tmp_path / "nostatic"
    s.collector_enabled = False
    s.adsb_sources = ["https://primary.test/v2", "https://backup.test/v2"]
    s.areas = [(60.0, 5.0, 200), (63.0, 10.0, 200)]
    s.request_spacing_s = 0
    s.celestrak_url = "http://127.0.0.1:9/gp"
    s.installations_url = "http://127.0.0.1:9/items"
    return s


def test_point_url():
    assert point_url("https://api.adsb.lol/v2", 60, 5, 200) == "https://api.adsb.lol/v2/point/60.0000/5.0000/200"
    assert point_url("https://opendata.adsb.fi/api/v2/", 60, 5, 200).endswith("/lat/60.0000/lon/5.0000/dist/200")


def test_parse_response_ms_and_fallback_key():
    now = time.time()
    t, a = parse_response({"now": now * 1000, "ac": [1]})
    assert abs(t - now) < 1 and a == [1]
    t, a = parse_response({"now": now, "aircraft": [2]})
    assert abs(t - now) < 1 and a == [2]


def test_ingest_dedupe_ground_and_stale(tmp_path):
    st = Store(tmp_path / "x.sqlite")
    now = time.time()
    rows = [ac("47A1B2", 60.1, 5.1), ac("47a1b2", 60.1, 5.1), ac("abc123", 60.2, 5.2, alt="ground"),
            ac("old111", 60.3, 5.3, seen_pos=500), {"hex": "nopos"}]
    assert st.ingest(now, rows) == 2
    assert st.ingest(now, rows) == 0  # samme sekund -> ingen duplikat
    res = st.samples(int(now) - 10, int(now) + 10, 60.0, 5.0, 100)
    by = {s[0]: s for s in res["samples"]}
    assert set(by) == {"47a1b2", "abc123"}
    assert by["47a1b2"][4] == 35200  # geometrisk høyde foretrekkes
    assert by["abc123"][4] is None   # på bakken
    assert by["47a1b2"][8] == "SAS123"
    assert res["aircraft"]["47a1b2"]["reg"] == "LN-RKF"


def test_samples_radius_filter_and_prune(tmp_path):
    st = Store(tmp_path / "x.sqlite")
    now = time.time()
    st.ingest(now, [ac("near01", 60.0, 5.0), ac("far001", 64.0, 5.0)])
    st.ingest(now - 90000, [ac("old001", 60.0, 5.0, seen_pos=0)])
    res = st.samples(int(now) - 100000, int(now) + 5, 60.0, 5.0, 200)
    assert {s[0] for s in res["samples"]} == {"near01", "old001"}
    assert st.prune(now - 86400) == 1
    assert st.stats()["positions"] == 2


def test_collector_fallback_to_backup(cfg):
    st = Store(cfg.data_dir / "c.sqlite")
    calls = []

    def handler(req: httpx.Request):
        calls.append(str(req.url))
        if req.url.host == "primary.test":
            return httpx.Response(503)
        return httpx.Response(200, json={"now": time.time() * 1000, "ac": [ac("aaa111", 60, 5)]})

    async def go():
        col = Collector(cfg, st)
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            n = await col.run_cycle(client)
        return col, n

    col, n = asyncio.run(go())
    assert n == 1
    assert len(calls) == 4  # 2 områder x (primær feiler + reserve)
    assert col.status["https://primary.test/v2"].errors == 2
    assert col.status["https://backup.test/v2"].ok == 2
    assert st.stats()["positions"] == 1


def test_filecache_keeps_old_copy_on_error(tmp_path):
    c = FileCache(tmp_path / "t.json.gz", max_age_s=0)

    async def ok():
        return [{"a": 1}]

    async def fail():
        raise RuntimeError("nede")

    assert json.loads(gzip.decompress(asyncio.run(c.get(ok)))) == [{"a": 1}]
    assert json.loads(gzip.decompress(asyncio.run(c.get(fail)))) == [{"a": 1}]
    assert "nede" in c.last_error


def test_api_endpoints(cfg):
    app = create_app(cfg)
    now = time.time()
    app.state.store.ingest(now, [ac("4ca123", 60.0, 5.0)])
    with TestClient(app) as cl:
        h = cl.get("/api/health").json()
        assert h["db"]["positions"] == 1
        r = cl.get("/api/aircraft/samples", params={"lat": 60, "lon": 5, "from": int(now) - 60, "to": int(now) + 60})
        assert r.status_code == 200 and r.json()["samples"][0][0] == "4ca123"
        assert cl.get("/api/aircraft/samples", params={"lat": 60, "lon": 5, "from": 0, "to": int(now)}).status_code == 400
        t = cl.get("/api/aircraft/track/4CA123", params={"from": int(now) - 60, "to": int(now) + 60}).json()
        assert len(t["points"]) == 1
        assert cl.get("/api/aircraft/track/bad!", params={"from": 0, "to": 1}).status_code == 400
        assert cl.get("/api/tle").status_code in (200, 503)


def test_api_serves_gzip_cache(cfg):
    (cfg.data_dir / "tle.json.gz").write_bytes(gzip.compress(b'[{"OBJECT_NAME":"ISS"}]'))
    app = create_app(cfg)
    with TestClient(app) as cl:
        r = cl.get("/api/tle")
        assert r.status_code == 200 and r.json()[0]["OBJECT_NAME"] == "ISS"
