"""SQLite-lagring av flyposisjoner (rullerende vindu, standard 24 timer)."""
from __future__ import annotations

import math
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterable

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS pos (
    hex   TEXT    NOT NULL,
    ts    INTEGER NOT NULL,          -- unix-sekunder for posisjonen
    lat   REAL    NOT NULL,
    lon   REAL    NOT NULL,
    alt   INTEGER,                   -- fot, geometrisk høyde hvis kjent, ellers barometrisk; NULL = på bakken
    alt_baro INTEGER,
    gs    REAL,                      -- knop
    trk   REAL,                      -- grader
    vr    INTEGER,                   -- fot/min
    flight TEXT,
    src   TEXT,                      -- adsb_icao, mlat, tisb_...
    PRIMARY KEY (hex, ts)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS pos_ts ON pos(ts);
CREATE TABLE IF NOT EXISTS aircraft (
    hex    TEXT PRIMARY KEY,
    reg    TEXT,
    type   TEXT,
    descr  TEXT,
    owner  TEXT,
    cat    TEXT,
    mil    INTEGER DEFAULT 0,
    updated INTEGER
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
"""

EARTH_R_KM = 6371.0


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_R_KM * math.asin(min(1.0, math.sqrt(a)))


def _int(v: Any) -> int | None:
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _float(v: Any) -> float | None:
    try:
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


class Store:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._conn.executescript(SCHEMA)

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    # ---------- skriving ----------
    def ingest(self, now_s: float, aircraft: Iterable[dict], max_age_s: float = 60) -> int:
        """Lagrer posisjoner fra et readsb/v2-svar. Returnerer antall nye rader."""
        pos_rows = []
        ac_rows = []
        for a in aircraft:
            hexid = str(a.get("hex", "")).lower().strip()
            lat, lon = _float(a.get("lat")), _float(a.get("lon"))
            if not hexid or lat is None or lon is None:
                continue
            seen_pos = _float(a.get("seen_pos"))
            if seen_pos is None:
                seen_pos = _float(a.get("seen")) or 0.0
            if seen_pos > max_age_s:
                continue
            ts = int(round(now_s - seen_pos))
            alt_baro_raw = a.get("alt_baro")
            on_ground = alt_baro_raw == "ground"
            alt_baro = None if on_ground else _int(alt_baro_raw)
            alt_geom = None if on_ground else _int(a.get("alt_geom"))
            alt = None if on_ground else (alt_geom if alt_geom is not None else alt_baro)
            flight = (a.get("flight") or "").strip() or None
            pos_rows.append((
                hexid, ts, round(lat, 5), round(lon, 5), alt, alt_baro,
                _float(a.get("gs")), _float(a.get("track") if a.get("track") is not None else a.get("true_heading")),
                _int(a.get("baro_rate") if a.get("baro_rate") is not None else a.get("geom_rate")),
                flight, a.get("type"),
            ))
            db_flags = _int(a.get("dbFlags")) or 0
            ac_rows.append((
                hexid, a.get("r"), a.get("t"), a.get("desc"), a.get("ownOp"), a.get("category"),
                1 if db_flags & 1 else 0, int(now_s),
            ))
        if not pos_rows:
            return 0
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("BEGIN")
            before = self._conn.total_changes
            cur.executemany("INSERT OR IGNORE INTO pos VALUES (?,?,?,?,?,?,?,?,?,?,?)", pos_rows)
            inserted = self._conn.total_changes - before
            cur.executemany(
                """INSERT INTO aircraft(hex,reg,type,descr,owner,cat,mil,updated) VALUES (?,?,?,?,?,?,?,?)
                   ON CONFLICT(hex) DO UPDATE SET
                     reg=COALESCE(excluded.reg,reg), type=COALESCE(excluded.type,type),
                     descr=COALESCE(excluded.descr,descr), owner=COALESCE(excluded.owner,owner),
                     cat=COALESCE(excluded.cat,cat), mil=MAX(mil,excluded.mil), updated=excluded.updated""",
                ac_rows,
            )
            cur.execute("COMMIT")
        return inserted

    def prune(self, older_than_s: float) -> int:
        with self._lock:
            cur = self._conn.execute("DELETE FROM pos WHERE ts < ?", (int(older_than_s),))
            n = cur.rowcount
            self._conn.execute(
                "DELETE FROM aircraft WHERE hex NOT IN (SELECT DISTINCT hex FROM pos) AND updated < ?",
                (int(older_than_s),),
            )
        return n

    def set_meta(self, k: str, v: str) -> None:
        with self._lock:
            self._conn.execute("INSERT OR REPLACE INTO meta VALUES (?,?)", (k, v))

    # ---------- lesing ----------
    def get_meta(self) -> dict[str, str]:
        with self._lock:
            return dict(self._conn.execute("SELECT k, v FROM meta").fetchall())

    def stats(self) -> dict[str, Any]:
        with self._lock:
            n, tmin, tmax = self._conn.execute("SELECT COUNT(*), MIN(ts), MAX(ts) FROM pos").fetchone()
            nac = self._conn.execute("SELECT COUNT(*) FROM aircraft").fetchone()[0]
        return {"positions": n, "aircraft": nac, "oldest": tmin, "newest": tmax}

    def samples(self, t_from: int, t_to: int, lat: float, lon: float, radius_km: float,
                limit: int = 400_000) -> dict[str, Any]:
        dlat = radius_km / 111.0
        dlon = radius_km / (111.0 * max(0.05, math.cos(math.radians(lat))))
        with self._lock:
            rows = self._conn.execute(
                """SELECT hex, ts, lat, lon, alt, gs, trk, vr, flight, src FROM pos
                   WHERE ts BETWEEN ? AND ? AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?
                   ORDER BY hex, ts LIMIT ?""",
                (t_from, t_to, lat - dlat, lat + dlat, lon - dlon, lon + dlon, limit),
            ).fetchall()
            hexes = sorted({r[0] for r in rows})
            info: dict[str, dict] = {}
            for i in range(0, len(hexes), 500):
                chunk = hexes[i:i + 500]
                q = "SELECT hex, reg, type, descr, owner, cat, mil FROM aircraft WHERE hex IN (%s)" % (
                    ",".join("?" * len(chunk)))
                for h, reg, typ, descr, owner, cat, mil in self._conn.execute(q, chunk):
                    info[h] = {"reg": reg, "type": typ, "desc": descr, "owner": owner, "cat": cat, "mil": bool(mil)}
        samples = [list(r) for r in rows if haversine_km(lat, lon, r[2], r[3]) <= radius_km]
        used = {s[0] for s in samples}
        return {
            "from": t_from, "to": t_to,
            "fields": ["hex", "ts", "lat", "lon", "alt_ft", "gs_kt", "track", "vrate_fpm", "flight", "src"],
            "samples": samples,
            "aircraft": {h: v for h, v in info.items() if h in used},
            "truncated": len(rows) >= limit,
        }

    def track(self, hexid: str, t_from: int, t_to: int) -> list[list]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT ts, lat, lon, alt, gs, trk FROM pos WHERE hex=? AND ts BETWEEN ? AND ? ORDER BY ts",
                (hexid.lower(), t_from, t_to),
            ).fetchall()
        return [list(r) for r in rows]


def now() -> float:
    return time.time()
