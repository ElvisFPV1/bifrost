// Bifrost ADS-B-proxy (Vercel-funksjon).
// GET /v2/point/{lat}/{lon}/{radius_nm} -> adsb.lol (reserve: adsb.fi, adsb.one, OpenSky), med CORS.
// Trengs fordi flykildene ikke tillater kall rett fra nettleseren. Vercels CDN mellomlagrer svar i 4 s.

import { UA, UPSTREAMS, fetchPoint } from "../lib/upstreams.js";
import { ALLOWED_ORIGINS, setCors } from "../lib/cors.js";

export default async function handler(req, res) {
  const origin = setCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") return res.status(405).json({ error: "bare GET" });

  const q = req.query || {};
  if (q.probe !== undefined) {
    const out = {};
    for (const up of UPSTREAMS) {
      try {
        const r = await fetch(up.url(60, 10.75, 100), { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8000) });
        out[up.name] = `${r.status} ${(await r.text()).slice(0, 60)}`;
      } catch (e) { out[up.name] = `FEIL ${e.message}`; }
    }
    return res.status(200).json(out);
  }
  if (q.lat === undefined) {
    return res.status(200).json({ ok: true, service: "bifrost-adsb", usage: "/v2/point/{lat}/{lon}/{radius_nm}", history: "/api/history?status=1" });
  }
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return res.status(403).json({ error: "ukjent opphav" });

  let lat = Number(q.lat), lon = Number(q.lon), r = Number(q.r ?? 250);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return res.status(400).json({ error: "ugyldig posisjon" });
  }
  r = Math.min(250, Math.max(1, Math.round(Number.isFinite(r) ? r : 250)));

  try {
    const { body, upstream } = await fetchPoint(lat, lon, r);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "public, s-maxage=4, stale-while-revalidate=4");
    res.setHeader("x-bifrost-upstream", upstream);
    return res.status(200).send(body);
  } catch (e) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(502).json({ error: e.message, details: e.details ?? [] });
  }
}
