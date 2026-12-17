// Bifrost ADS-B-proxy (Vercel-funksjon).
// GET /v2/point/{lat}/{lon}/{radius_nm} -> adsb.lol (reserve: adsb.fi, adsb.one, OpenSky), med CORS.
// Trengs fordi flykildene ikke tillater kall rett fra nettleseren. Vercels CDN mellomlagrer svar i 4 s.

const ALLOWED_ORIGINS = [
  "https://elvisfpv1.github.io",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
];

const UA = "Bifrost/0.2 (privat himmelkart, github.com/ElvisFPV1/bifrost)";

const OSKY_CAT = { 2: "A1", 3: "A2", 4: "A3", 5: "A4", 6: "A5", 7: "A6", 8: "A7", 9: "B1", 10: "B2", 12: "B4", 14: "B6" };

const UPSTREAMS = [
  { name: "adsb.lol", url: (lat, lon, r) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${r}` },
  { name: "adsb.fi", url: (lat, lon, r) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${r}` },
  { name: "adsb.one", url: (lat, lon, r) => `https://api.adsb.one/v2/point/${lat}/${lon}/${r}` },
  {
    name: "opensky",
    url: (lat, lon, r) => {
      const dLat = r / 60, dLon = r / (60 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
      return `https://opensky-network.org/api/states/all?lamin=${(lat - dLat).toFixed(2)}&lamax=${(lat + dLat).toFixed(2)}&lomin=${(lon - dLon).toFixed(2)}&lomax=${(lon + dLon).toFixed(2)}&extended=1`;
    },
    convert: (js) => {
      const now = js.time || Date.now() / 1000;
      const ac = (js.states || []).filter((s) => s[5] != null && s[6] != null).map((s) => ({
        hex: s[0], flight: (s[1] || "").trim(), lat: s[6], lon: s[5],
        alt_baro: s[8] ? "ground" : s[7] != null ? Math.round(s[7] / 0.3048) : undefined,
        alt_geom: s[13] != null ? Math.round(s[13] / 0.3048) : undefined,
        gs: s[9] != null ? s[9] * 1.943844 : undefined, track: s[10] ?? undefined,
        baro_rate: s[11] != null ? Math.round(s[11] * 196.85) : undefined,
        seen_pos: s[3] ? Math.max(0, now - s[3]) : 30, category: OSKY_CAT[s[17]], type: "opensky",
      }));
      return { ac, now: now * 1000, msg: "No error" };
    },
  },
];

function setCors(req, res) {
  const origin = req.headers.origin || "";
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]);
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Expose-Headers", "x-bifrost-upstream");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Vary", "Origin");
  return origin;
}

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
    return res.status(200).json({ ok: true, service: "bifrost-adsb", usage: "/v2/point/{lat}/{lon}/{radius_nm}" });
  }
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return res.status(403).json({ error: "ukjent opphav" });

  let lat = Number(q.lat), lon = Number(q.lon), r = Number(q.r ?? 250);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return res.status(400).json({ error: "ugyldig posisjon" });
  }
  r = Math.min(250, Math.max(1, Math.round(Number.isFinite(r) ? r : 250)));

  const errors = [];
  for (const up of UPSTREAMS) {
    try {
      const resp = await fetch(up.url(lat, lon, r), {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      let body = await resp.text();
      if (!body.startsWith("{")) throw new Error("ikke JSON");
      if (up.convert) body = JSON.stringify(up.convert(JSON.parse(body)));
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "public, s-maxage=4, stale-while-revalidate=4");
      res.setHeader("x-bifrost-upstream", up.name);
      return res.status(200).send(body);
    } catch (e) {
      errors.push(`${up.name}: ${e.message}`);
    }
  }
  res.setHeader("Cache-Control", "no-store");
  return res.status(502).json({ error: "ingen flykilde svarte", details: errors });
}
