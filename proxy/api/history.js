// Flyhistorikk (Vercel-funksjon), lagret av api/collect.js.
//
// GET /api/history?h={time}&lat={lat}&lon={lon}&r={nm}
//   h   = Math.floor(unix_sekunder / 3600), høyst HISTORY_HOURS bakover
//   Svar: { h, complete, snaps: [{ t, ac: [rad …] }], info: { hex: [kallesignal, reg, type, beskr., operatør, kat., mil] } }
//   Bare fly innen r nm (standard 260, maks 300) fra lat/lon tas med.
//   Ferdige timer mellomlagres i Vercels CDN i ett døgn, inneværende time i 60 s.
// GET /api/history?status=1  -> siste innsamling og antall bilder per time.

import { ALLOWED_ORIGINS, setCors } from "../lib/cors.js";
import { pipeline, redisConfig } from "../lib/redis.js";
import { HISTORY_HOURS, distNm, hourOf, infoKey, snapKey } from "../lib/history.js";

export default async function handler(req, res) {
  const origin = setCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") return res.status(405).json({ error: "bare GET" });

  if (!redisConfig()) {
    res.setHeader("Cache-Control", "public, s-maxage=300");
    return res.status(503).json({ error: "not_configured", message: "Flyhistorikk er ikke satt opp ennå" });
  }

  const q = req.query || {};
  const nowH = hourOf(Date.now() / 1000);

  if (q.status !== undefined) {
    const hours = Array.from({ length: HISTORY_HOURS + 1 }, (_, i) => nowH - i);
    const out = await pipeline([["GET", "meta:last"], ["GET", "meta:last_error"], ...hours.map((h) => ["LLEN", snapKey(h)])]);
    const [last, lastErr, ...lens] = out;
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      configured: true,
      last: last ? JSON.parse(last) : null,
      last_error: lastErr ? JSON.parse(lastErr) : null,
      snapshots_per_hour: Object.fromEntries(hours.map((h, i) => [new Date(h * 3600e3).toISOString().slice(0, 13) + "Z", lens[i]])),
    });
  }

  if (origin && !ALLOWED_ORIGINS.includes(origin)) return res.status(403).json({ error: "ukjent opphav" });

  const h = Number(q.h);
  const lat = Number(q.lat), lon = Number(q.lon);
  let r = Number(q.r ?? 260);
  if (!Number.isInteger(h) || h > nowH || h < nowH - HISTORY_HOURS) {
    return res.status(400).json({ error: `h må være et heltall mellom ${nowH - HISTORY_HOURS} og ${nowH}` });
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return res.status(400).json({ error: "ugyldig posisjon" });
  }
  r = Math.min(300, Math.max(10, Number.isFinite(r) ? r : 260));

  const [rawSnaps, rawInfo] = await pipeline([["LRANGE", snapKey(h), "0", "-1"], ["HGETALL", infoKey(h)]]);

  // Hvilke fly er innenfor radius? Avgjøres per fly (hvis flyet er innenfor én gang, tas hele sporet med).
  const snaps = (rawSnaps ?? []).map((s) => JSON.parse(s));
  const keep = new Set();
  for (const s of snaps) {
    for (const row of s.ac) {
      const hex = row[0];
      if (keep.has(hex)) continue;
      if (distNm(lat, lon, row[2], row[3]) <= r) keep.add(hex);
    }
  }
  const out = snaps.map((s) => ({ t: s.t, ac: s.ac.filter((row) => keep.has(row[0])) }));

  const info = {};
  // HGETALL over REST gir en flat liste [felt, verdi, felt, verdi, …]
  const flat = Array.isArray(rawInfo) ? rawInfo : Object.entries(rawInfo ?? {}).flat();
  for (let i = 0; i + 1 < flat.length; i += 2) {
    if (keep.has(flat[i])) {
      try { info[flat[i]] = JSON.parse(flat[i + 1]); } catch { /* hopp over */ }
    }
  }

  // Timen regnes som ferdig først 2 min etter at den er over (en innsamling kan pågå).
  const complete = h < hourOf(Date.now() / 1000 - 120);
  res.setHeader("Cache-Control", complete ? "public, s-maxage=86400" : "public, s-maxage=60, stale-while-revalidate=30");
  return res.status(200).json({ h, complete, snaps: out, info });
}
