// Bifrost ADS-B-proxy (Cloudflare Worker).
// Videresender GET /v2/point/{lat}/{lon}/{radius_nm} til adsb.lol (reserve: adsb.fi) og legger på CORS,
// fordi flykildene ikke tillater kall direkte fra nettleseren. Svar mellomlagres noen sekunder,
// så flere brukere på samme sted deler ett kall mot kilden.

const ALLOWED_ORIGINS = [
  "https://elvisfpv1.github.io",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
];

const UPSTREAMS = [
  { name: "adsb.lol", url: (lat, lon, r) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${r}` },
  { name: "adsb.one", url: (lat, lon, r) => `https://api.adsb.one/v2/point/${lat}/${lon}/${r}` },
  { name: "adsb.fi", url: (lat, lon, r) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${r}` },
  { name: "opensky", url: (lat, lon, r) => openskyUrl(lat, lon, r), convert: openskyToV2 },
];

// OpenSky gir et annet format; vi gjør det om til readsb v2 så nettsiden ikke merker forskjell.
function openskyUrl(lat, lon, r) {
  const dLat = r / 60, dLon = r / (60 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  const q = `lamin=${(+lat - dLat).toFixed(2)}&lamax=${(+lat + dLat).toFixed(2)}&lomin=${(+lon - dLon).toFixed(2)}&lomax=${(+lon + dLon).toFixed(2)}&extended=1`;
  return `https://opensky-network.org/api/states/all?${q}`;
}
const OSKY_CAT = { 2: "A1", 3: "A2", 4: "A3", 5: "A4", 6: "A5", 7: "A6", 8: "A7", 9: "B1", 10: "B2", 12: "B4", 14: "B6" };
function openskyToV2(js) {
  const now = (js.time || Date.now() / 1000);
  const ac = (js.states || []).filter((s) => s[5] != null && s[6] != null).map((s) => ({
    hex: s[0], flight: (s[1] || "").trim(), lat: s[6], lon: s[5],
    alt_baro: s[8] ? "ground" : s[7] != null ? Math.round(s[7] / 0.3048) : undefined,
    alt_geom: s[13] != null ? Math.round(s[13] / 0.3048) : undefined,
    gs: s[9] != null ? s[9] * 1.943844 : undefined, track: s[10] ?? undefined,
    baro_rate: s[11] != null ? Math.round(s[11] * 196.85) : undefined,
    seen_pos: s[3] ? Math.max(0, now - s[3]) : 30, category: OSKY_CAT[s[17]], type: "opensky",
  }));
  return { ac, now: now * 1000, msg: "No error" };
}

const CACHE_SECONDS = 4;

function cors(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Expose-Headers": "x-bifrost-upstream, x-bifrost-cache",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(body, status, origin, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...cors(origin), ...extra },
  });
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method !== "GET") return json({ error: "bare GET" }, 405, origin);
    if (url.pathname === "/probe") {
      const res = {};
      for (const up of UPSTREAMS) {
        try {
          const r = await fetch(up.url("60.00", "10.75", 100), { headers: { "User-Agent": "Bifrost/0.2" }, signal: AbortSignal.timeout(8000) });
          res[up.name] = `${r.status} ${(await r.text()).slice(0, 80)}`;
        } catch (e) { res[up.name] = `FEIL ${e.message}`; }
      }
      return json(res, 200, origin);
    }
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ ok: true, service: "bifrost-adsb", upstreams: UPSTREAMS.map((u) => u.name) }, 200, origin);
    }
    // Bare tillatte nettsider (eller verktøy uten Origin, f.eks. curl for feilsøking)
    if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "ukjent opphav" }, 403, origin);

    const m = url.pathname.match(/^\/v2\/point\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
    if (!m) return json({ error: "bruk /v2/point/{lat}/{lon}/{radius_nm}" }, 404, origin);
    let lat = Number(m[1]), lon = Number(m[2]), r = Number(m[3]);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({ error: "ugyldig posisjon" }, 400, origin);
    // Rund av til 0,25° så nærliggende brukere treffer samme mellomlager
    lat = (Math.round(lat * 4) / 4).toFixed(2);
    lon = (Math.round(lon * 4) / 4).toFixed(2);
    r = Math.min(250, Math.max(1, Math.round(r)));

    const cache = caches.default;
    const cacheKey = new Request(`https://bifrost-cache.internal/${lat}/${lon}/${r}`);
    const hit = await cache.match(cacheKey);
    if (hit) {
      const h = new Headers(hit.headers);
      for (const [k, v] of Object.entries(cors(origin))) h.set(k, v);
      h.set("x-bifrost-cache", "hit");
      return new Response(hit.body, { status: 200, headers: h });
    }

    const errors = [];
    for (const up of UPSTREAMS) {
      try {
        const resp = await fetch(up.url(lat, lon, r), {
          headers: { "User-Agent": "Bifrost/0.2 (privat himmelkart, ikke-kommersielt)", Accept: "application/json" },
          signal: AbortSignal.timeout(8000),
        });
        if (!resp.ok) {
          const txt = (await resp.text()).replace(/\s+/g, " ").slice(0, 160);
          throw new Error(`HTTP ${resp.status} ${txt}`);
        }
        let body = await resp.text();
        if (!body.startsWith("{")) throw new Error("ikke JSON");
        if (up.convert) body = JSON.stringify(up.convert(JSON.parse(body)));
        const out = new Response(body, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
            "x-bifrost-upstream": up.name,
          },
        });
        ctx.waitUntil(cache.put(cacheKey, out.clone()));
        const h = new Headers(out.headers);
        for (const [k, v] of Object.entries(cors(origin))) h.set(k, v);
        h.set("x-bifrost-cache", "miss");
        return new Response(out.body, { status: 200, headers: h });
      } catch (e) {
        errors.push(`${up.name}: ${e.message}`);
      }
    }
    return json({ error: "ingen flykilde svarte", details: errors }, 502, origin);
  },
};
